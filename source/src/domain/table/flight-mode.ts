/**
 * domain/table/flight-mode.ts — Pure flight-mode state, validation, big-summary
 * sheet builder, hidden chronicle row tracking, and read-only visibility projection.
 *
 * Zero global mutable state, zero side-effect imports, zero legacy imports.
 */

import {
  getSortedSheets,
  isSheetKey,
  type PlacementConfig,
  type SheetExportConfig,
  type SheetUpdateConfig,
  type TableCatalog,
  type TableSheet,
} from '../../core/table-model';
import { deepCloneValue, isPlainObject } from '../../infra/persistence/codec';
import { cloneCatalogPreservingExtras, cloneSheetPreservingExtras } from './sheet-extras';

export const FLIGHT_MODE_BIG_SUMMARY_SHEET_KEY = 'sheet_acu_flight_big_summary';
export const FLIGHT_MODE_BIG_SUMMARY_SHEET_NAME = '大总结';
export const FLIGHT_MODE_CHRONICLE_SHEET_NAME = '纪要表';
export const FLIGHT_MODE_MAX_VISIBLE_CHRONICLE_ROWS = 15;
export const FLIGHT_MODE_META_FIELD = 'flightModeByIsolationKey';

const BIG_SUMMARY_ENTRY_PLACEMENT: PlacementConfig = {
  position: 'at_depth_as_system',
  depth: 1000,
  order: 10010,
};

export interface FlightModeArchive {
  readonly chronicleExportConfig?: SheetExportConfig;
  readonly templateCatalog?: TableCatalog;
  /**
   * Legacy `d681465c` archive shape: a template scope object
   * (`{ templateStr, presetName }`), a JSON template string, or a raw catalog.
   * Parsed by {@link parseLegacyFlightTemplateCatalog} on disable.
   */
  readonly templateScope?: unknown;
  /** Legacy flag: no chat-level template scope existed when flight mode was enabled. */
  readonly templateScopeWasAbsent?: boolean;
  /** Legacy fingerprint of the effective template right after enabling. */
  readonly enabledTemplateStr?: string;
  /** vnext fingerprint (see {@link fingerprintFlightTemplateDefinitions}) recorded at enable time. */
  readonly enabledTemplateFingerprint?: string;
}

export interface FlightModeState {
  readonly enabled: boolean;
  readonly enabledAt: number;
  readonly hiddenRowIds: readonly string[];
  readonly bigSummarySheetKey: string;
  readonly archive?: FlightModeArchive;
}

export interface FlightModeEnableCheck {
  readonly canEnable: boolean;
  readonly visibleChronicleRowCount: number;
  readonly reason?: 'chronicle_not_found' | 'too_many_visible_chronicle_rows' | 'big_summary_sheet_key_conflict';
}

export type FlightModeTransitionReason =
  | 'already_enabled'
  | 'already_disabled'
  | 'chronicle_not_found'
  | 'too_many_visible_chronicle_rows'
  | 'big_summary_sheet_key_conflict'
  | 'catalog_unavailable'
  | 'restore_archive_missing'
  | 'template_scope_changed'
  | 'commit_failed'
  | 'state_persist_failed';

export interface FlightModeTransitionResult {
  readonly ok: boolean;
  readonly state: FlightModeState;
  readonly reason?: FlightModeTransitionReason;
  readonly visibleCount?: number;
}

function normalizeHiddenRowIds(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const ids = new Set<string>();
  for (const raw of value) {
    if (raw === null || raw === undefined) continue;
    const id = String(raw).trim();
    if (id) ids.add(id);
  }
  return Array.from(ids);
}

/**
 * Normalizes untrusted flight-mode metadata into a clean `FlightModeState`.
 */
export function normalizeFlightModeState(value: unknown): FlightModeState {
  const raw = isPlainObject(value) ? value : {};
  const enabledAtRaw = Number(raw['enabledAt']);
  const bigSummaryKeyRaw =
    typeof raw['bigSummarySheetKey'] === 'string' ? raw['bigSummarySheetKey'].trim() : '';
  const archiveRaw = raw['archive'];

  const state: {
    enabled: boolean;
    enabledAt: number;
    hiddenRowIds: string[];
    bigSummarySheetKey: string;
    archive?: FlightModeArchive;
  } = {
    enabled: raw['enabled'] === true,
    enabledAt: Number.isFinite(enabledAtRaw) ? Math.max(0, Math.trunc(enabledAtRaw)) : 0,
    hiddenRowIds: normalizeHiddenRowIds(raw['hiddenRowIds']),
    bigSummarySheetKey: bigSummaryKeyRaw || FLIGHT_MODE_BIG_SUMMARY_SHEET_KEY,
  };

  if (isPlainObject(archiveRaw)) {
    state.archive = deepCloneValue(archiveRaw) as unknown as FlightModeArchive;
  }

  return state;
}

function canonicalStringify(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'null';
  if (typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map(item => canonicalStringify(item)).join(',')}]`;
  }
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    return `{${keys
      .filter(key => record[key] !== undefined)
      .map(key => `${JSON.stringify(key)}:${canonicalStringify(record[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(String(value));
}

/**
 * Fingerprints only sheet *definitions* (name/uid/orderNo, headers, DDL &
 * sourceData guidance, update/export configs) — never row data. Used to
 * detect template edits made while flight mode was enabled without false
 * triggering on ordinary row inserts.
 */
export function fingerprintFlightTemplateDefinitions(catalog: TableCatalog | null | undefined): string {
  if (!catalog || typeof catalog !== 'object') return '';
  const parts: string[] = [];
  for (const { sheetKey, sheet } of getSortedSheets(catalog)) {
    const headers = Array.isArray(sheet.content) && Array.isArray(sheet.content[0])
      ? sheet.content[0]
      : ['row_id'];
    parts.push(canonicalStringify({
      sheetKey,
      uid: sheet.uid,
      name: sheet.name,
      orderNo: sheet.orderNo,
      headers,
      sourceData: sheet.sourceData,
      updateConfig: sheet.updateConfig,
      exportConfig: sheet.exportConfig,
    }));
  }
  return parts.join('\n');
}

/** Legacy `d681465c` global injection defaults (mate.js / injection-engine-config). */
const LEGACY_GLOBAL_READABLE_ENTRY_PLACEMENT: PlacementConfig = {
  position: 'before_character_definition',
  depth: 2,
  order: 99981,
};
const LEGACY_GLOBAL_WRAPPER_PLACEMENT: PlacementConfig = {
  position: 'before_character_definition',
  depth: 2,
  order: 99980,
};

function clonePlacementConfig(placement: PlacementConfig): PlacementConfig {
  return {
    position: placement.position,
    depth: placement.depth,
    order: placement.order,
  };
}

/**
 * Fills only missing fields of a raw placement from `fallback`; present
 * fields (including explicit legacy aliases) are honored verbatim.
 */
function resolvePlacementConfig(raw: unknown, fallback: PlacementConfig): PlacementConfig {
  if (!isPlainObject(raw)) return clonePlacementConfig(fallback);
  const positionRaw = raw['position'];
  const depthRaw = raw['depth'];
  const orderRaw = raw['order'];
  const depthValue = typeof depthRaw === 'number'
    ? depthRaw
    : (typeof depthRaw === 'string' && depthRaw.trim() !== '' ? Number(depthRaw) : Number.NaN);
  const orderValue = typeof orderRaw === 'number'
    ? orderRaw
    : (typeof orderRaw === 'string' && orderRaw.trim() !== '' ? Number(orderRaw) : Number.NaN);
  return {
    position: typeof positionRaw === 'string' && positionRaw.trim() !== ''
      ? positionRaw
      : fallback.position,
    depth: Number.isFinite(depthValue) ? depthValue : fallback.depth,
    order: Number.isFinite(orderValue) ? orderValue : fallback.order,
  };
}

/**
 * Parses a JSON template string, unwrapping legacy double-encoded payloads
 * (a JSON string that itself parses to the catalog object) up to 3 levels.
 */
function parseJsonCatalogText(text: string): unknown {
  let current: unknown = text;
  for (let depth = 0; depth < 3 && typeof current === 'string'; depth += 1) {
    const trimmed = current.trim();
    if (!trimmed) return null;
    try {
      current = JSON.parse(trimmed) as unknown;
    } catch {
      return null;
    }
  }
  return current;
}

function asCatalogLike(value: unknown): TableCatalog | null {
  if (!isPlainObject(value)) return null;
  let hasSheet = false;
  for (const key of Object.keys(value)) {
    if (!isSheetKey(key)) continue;
    const entry = value[key];
    if (isPlainObject(entry) && Array.isArray(entry['content'])) {
      hasSheet = true;
      break;
    }
  }
  if (!hasSheet) return null;
  const cloned = deepCloneValue(value) as unknown as TableCatalog;
  const catalogRecord = cloned as Record<string, unknown>;
  const mate = catalogRecord['mate'];
  if (!isPlainObject(mate)) {
    catalogRecord['mate'] = {
      type: 'chatSheets',
      version: 1,
      updateConfigUiSentinel: -1,
      globalInjectionConfig: {
        readableEntryPlacement: clonePlacementConfig(LEGACY_GLOBAL_READABLE_ENTRY_PLACEMENT),
        wrapperPlacement: clonePlacementConfig(LEGACY_GLOBAL_WRAPPER_PLACEMENT),
      },
    };
  } else {
    const rawGlobal = mate['globalInjectionConfig'];
    const globalRecord = isPlainObject(rawGlobal) ? rawGlobal : {};
    mate['globalInjectionConfig'] = {
      readableEntryPlacement: resolvePlacementConfig(
        globalRecord['readableEntryPlacement'],
        LEGACY_GLOBAL_READABLE_ENTRY_PLACEMENT,
      ),
      wrapperPlacement: resolvePlacementConfig(
        globalRecord['wrapperPlacement'],
        LEGACY_GLOBAL_WRAPPER_PLACEMENT,
      ),
    };
  }
  return cloneCatalogPreservingExtras(cloned);
}

/**
 * Resolves the pre-flight catalog archived at enable time, accepting both the
 * vnext `templateCatalog` shape and legacy `d681465c` shapes
 * (`templateScope` as `{ templateStr }`, a JSON string, or a raw catalog).
 * Returns `null` when no usable archive exists.
 */
export function parseLegacyFlightTemplateCatalog(
  archive: FlightModeArchive | undefined | null,
): TableCatalog | null {
  if (!archive || typeof archive !== 'object') return null;
  const direct = asCatalogLike(archive.templateCatalog);
  if (direct) return direct;

  const scope: unknown = archive.templateScope;
  if (typeof scope === 'string') {
    return asCatalogLike(parseJsonCatalogText(scope));
  }
  if (isPlainObject(scope)) {
    const templateStr = scope['templateStr'];
    if (typeof templateStr === 'string' && templateStr.trim()) {
      const parsed = asCatalogLike(parseJsonCatalogText(templateStr));
      if (parsed) return parsed;
      // fall through to catalog-like check
    }
    return asCatalogLike(scope);
  }
  return null;
}

/**
 * Reconstructs the fingerprint the catalog *should* have right after flight
 * mode was enabled from the archived pre-flight catalog: archived definitions
 * with the chronicle export rewritten (`constant` + no extra index, matching
 * enable-time behavior) plus the current big-summary definition. Compared
 * against the live fingerprint to detect template edits made during flight.
 */
export function fingerprintExpectedEnabledFlightTemplate(
  restoreCatalog: TableCatalog,
  currentCatalog: TableCatalog,
  bigSummarySheetKey: string,
): string {
  const expected = cloneCatalogPreservingExtras(restoreCatalog);
  const chronicleKey = findChronicleSheetKey(expected);
  const chronicle = chronicleKey ? getSheet(expected, chronicleKey) : null;
  if (chronicle) {
    chronicle.exportConfig = {
      ...chronicle.exportConfig,
      entryType: 'constant',
      extraIndexEnabled: false,
    };
  }
  const bigSummary = getSheet(currentCatalog, bigSummarySheetKey);
  const bigSummaryKey = bigSummarySheetKey && isSheetKey(bigSummarySheetKey)
    ? bigSummarySheetKey
    : FLIGHT_MODE_BIG_SUMMARY_SHEET_KEY;
  if (bigSummary) {
    expected[bigSummaryKey] = cloneSheetPreservingExtras(bigSummary);
  }
  return fingerprintFlightTemplateDefinitions(expected);
}

export function createDisabledFlightModeState(): FlightModeState {
  return {
    enabled: false,
    enabledAt: 0,
    hiddenRowIds: [],
    bigSummarySheetKey: FLIGHT_MODE_BIG_SUMMARY_SHEET_KEY,
  };
}

/**
 * Locates the chronicle sheet (`纪要表`) key within a catalog, if present.
 */
export function findChronicleSheetKey(
  catalog: TableCatalog | null | undefined,
): string | null {
  if (!catalog || typeof catalog !== 'object') return null;
  for (const { sheetKey, sheet } of getSortedSheets(catalog)) {
    if (sheet.name === FLIGHT_MODE_CHRONICLE_SHEET_NAME) {
      return sheetKey;
    }
  }
  return null;
}

function getSheet(
  catalog: TableCatalog | null | undefined,
  sheetKey: string | null,
): TableSheet | null {
  if (!catalog || !sheetKey || !isSheetKey(sheetKey)) return null;
  const entry = catalog[sheetKey];
  if (entry && typeof entry === 'object' && 'content' in entry) {
    return entry as TableSheet;
  }
  return null;
}

function collectRowContents(sheet: TableSheet | null): Map<string, string> {
  const contents = new Map<string, string>();
  if (!sheet || !Array.isArray(sheet.content)) return contents;
  for (let r = 1; r < sheet.content.length; r += 1) {
    const row = sheet.content[r];
    if (!Array.isArray(row)) continue;
    const raw = row[0];
    if (raw === null || raw === undefined) continue;
    const id = String(raw).trim();
    if (id && !contents.has(id)) {
      contents.set(id, JSON.stringify(row));
    }
  }
  return contents;
}

function collectRowIds(sheet: TableSheet | null): Set<string> {
  const ids = new Set<string>();
  if (!sheet || !Array.isArray(sheet.content)) return ids;
  for (let r = 1; r < sheet.content.length; r += 1) {
    const row = sheet.content[r];
    if (!Array.isArray(row)) continue;
    const raw = row[0];
    if (raw === null || raw === undefined) continue;
    const id = String(raw).trim();
    if (id) ids.add(id);
  }
  return ids;
}

/**
 * Counts visible (non-hidden) data rows in the chronicle sheet (`纪要表`).
 */
export function countVisibleChronicleRows(
  catalog: TableCatalog | null | undefined,
  hiddenRowIds: readonly string[],
): number {
  const chronicleKey = findChronicleSheetKey(catalog);
  const chronicle = getSheet(catalog, chronicleKey);
  if (!chronicle || !Array.isArray(chronicle.content)) return 0;
  const hidden = new Set(hiddenRowIds.map(id => id.trim()).filter(Boolean));
  let visible = 0;
  for (let r = 1; r < chronicle.content.length; r += 1) {
    const row = chronicle.content[r];
    if (!Array.isArray(row)) continue;
    const id = row[0] === null || row[0] === undefined ? '' : String(row[0]).trim();
    if (!hidden.has(id)) {
      visible += 1;
    }
  }
  return visible;
}

/**
 * True when `sheet` is the flight-generated `大总结` sheet itself (flight
 * uid + flight DDL / `总结` header), as opposed to a user custom sheet that
 * merely shares the display name.
 */
export function isFlightModeBigSummarySheet(sheet: TableSheet | null | undefined): boolean {
  if (!sheet || sheet.name !== FLIGHT_MODE_BIG_SUMMARY_SHEET_NAME) return false;
  if (sheet.uid !== FLIGHT_MODE_BIG_SUMMARY_SHEET_KEY) return false;
  const headers = Array.isArray(sheet.content) && Array.isArray(sheet.content[0]) ? sheet.content[0] : [];
  const ddl = typeof sheet.sourceData?.ddl === 'string' ? sheet.sourceData.ddl : '';
  return headers[1] === '总结' || headers[1] === '大总结' || ddl.includes('flight_big_summary');
}

/**
 * Finds a NON-flight custom sheet named `大总结` in `catalog`, if any.
 * Master refuses to enable flight mode in this case
 * (`big_summary_sheet_key_conflict`) instead of overwriting the custom
 * sheet's definition with the flight `flight_big_summary` schema.
 */
export function findNonFlightBigSummarySheet(
  catalog: TableCatalog | null | undefined,
): { readonly sheetKey: string; readonly sheet: TableSheet } | null {
  if (!catalog || typeof catalog !== 'object') return null;
  for (const { sheetKey, sheet } of getSortedSheets(catalog)) {
    if (sheet.name !== FLIGHT_MODE_BIG_SUMMARY_SHEET_NAME) continue;
    if (isFlightModeBigSummarySheet(sheet)) continue;
    // A sheet squatting on the flight sheet key is also a conflict.
    return { sheetKey, sheet };
  }
  return null;
}

/** Key-collision check: an unrelated sheet already occupies the flight key. */
export function hasFlightBigSummaryKeyCollision(
  catalog: TableCatalog | null | undefined,
): boolean {
  if (!catalog || typeof catalog !== 'object') return false;
  const occupant = getSheet(catalog, FLIGHT_MODE_BIG_SUMMARY_SHEET_KEY);
  if (!occupant) return false;
  return !isFlightModeBigSummarySheet(occupant);
}

/**
 * Builds the lightweight template-only archive stored in chat meta when
 * flight mode is enabled (P0-23): sheet definitions (headers, DDL/sourceData,
 * update/export configs, order) WITHOUT any live row data. The previous
 * implementation cloned the entire live catalog — rows included — into
 * meta, bloating the chat archive. Disable-time restore only needs the
 * definitions (current rows are overlaid by header alignment), so a
 * header-only shell is lossless for its purpose.
 */
export function buildLightweightFlightTemplateArchive(
  catalog: TableCatalog,
): TableCatalog {
  const shell = cloneCatalogPreservingExtras(catalog);
  for (const { sheetKey, sheet } of getSortedSheets(shell)) {
    const header = Array.isArray(sheet.content) && Array.isArray(sheet.content[0]) && sheet.content[0]!.length > 0
      ? sheet.content[0]!.slice()
      : ['row_id'];
    sheet.content = [header];
    delete sheet.seedRows;
    shell[sheetKey] = sheet;
  }
  return shell;
}

/** Alias for {@link buildLightweightFlightTemplateArchive}. */
export const createFlightTemplateShellArchive = buildLightweightFlightTemplateArchive;

/**
 * Validates whether flight mode can be enabled on `catalog` given current state.
 */
export function canEnableFlightMode(
  catalog: TableCatalog | null | undefined,
  state: FlightModeState,
): FlightModeEnableCheck {
  const chronicleKey = findChronicleSheetKey(catalog);
  if (!chronicleKey) {
    return {
      canEnable: false,
      visibleChronicleRowCount: 0,
      reason: 'chronicle_not_found',
    };
  }
  const visibleCount = countVisibleChronicleRows(catalog, state.hiddenRowIds);
  if (visibleCount > FLIGHT_MODE_MAX_VISIBLE_CHRONICLE_ROWS) {
    return {
      canEnable: false,
      visibleChronicleRowCount: visibleCount,
      reason: 'too_many_visible_chronicle_rows',
    };
  }
  // Master parity: a pre-existing custom 「大总结」sheet blocks enabling —
  // its definition must never be overwritten by the flight big-summary sheet.
  if (findNonFlightBigSummarySheet(catalog) || hasFlightBigSummaryKeyCollision(catalog)) {
    return {
      canEnable: false,
      visibleChronicleRowCount: visibleCount,
      reason: 'big_summary_sheet_key_conflict',
    };
  }
  return {
    canEnable: true,
    visibleChronicleRowCount: visibleCount,
  };
}

function nextOrderNo(catalog: TableCatalog): number {
  const sheets = getSortedSheets(catalog);
  if (sheets.length === 0) return 0;
  let maxOrder = 0;
  for (const { sheet } of sheets) {
    if (Number.isFinite(sheet.orderNo) && sheet.orderNo > maxOrder) {
      maxOrder = sheet.orderNo;
    }
  }
  return maxOrder + 1;
}

function clonePlacement(placement: PlacementConfig): PlacementConfig {
  return {
    position: placement.position,
    depth: placement.depth,
    order: placement.order,
  };
}

/**
 * Builds the immutable append-only `大总结` sheet definition aligned with `d681465c`
 * (`big-summary-sheet-def.ts`): the 2-column `['row_id', '总结']` schema backed
 * by `flight_big_summary.summary_text`.
 *
 * Backward compatibility: catalogs persisted by earlier rewrite builds may
 * already contain a 3-column `['row_id', '时间跨度', '大总结']` big-summary
 * sheet. Row identity in this module is always column 0 (`row_id`), and
 * insert detection compares whole rows, so both the legacy 2-column and the
 * interim 3-column shapes are read/hidden correctly without migration.
 */
export function buildFlightModeBigSummarySheet(
  chronicleSheet: TableSheet,
  catalog: TableCatalog,
): TableSheet {
  const updateConfig: SheetUpdateConfig = deepCloneValue(chronicleSheet.updateConfig);
  const exportConfig: SheetExportConfig = {
    enabled: true,
    splitByRow: false,
    entryName: FLIGHT_MODE_BIG_SUMMARY_SHEET_NAME,
    entryType: 'constant',
    keywords: '',
    preventRecursion: true,
    injectionTemplate: '<大总结>\n$1\n</大总结>',
    extraIndexEnabled: false,
    extraIndexEntryName: `${FLIGHT_MODE_BIG_SUMMARY_SHEET_NAME}-索引`,
    extraIndexColumns: [],
    extraIndexColumnModes: {},
    extraIndexInjectionTemplate: '',
    entryPlacement: clonePlacement(BIG_SUMMARY_ENTRY_PLACEMENT),
    extraIndexPlacement: clonePlacement(BIG_SUMMARY_ENTRY_PLACEMENT),
    fixedEntryPlacement: clonePlacement(BIG_SUMMARY_ENTRY_PLACEMENT),
    fixedIndexPlacement: clonePlacement(BIG_SUMMARY_ENTRY_PLACEMENT),
    injectIntoWorldbook: true,
  };

  return {
    uid: FLIGHT_MODE_BIG_SUMMARY_SHEET_KEY,
    name: FLIGHT_MODE_BIG_SUMMARY_SHEET_NAME,
    sourceData: {
      note: `大总结是按阶段追加、不可变的历史记录：每一行总结对应一个已完成的纪要阶段，已有行只能读取用于承接上下文，禁止修改或删除。仅当当前仍可见的纪要达到 ${FLIGHT_MODE_MAX_VISIBLE_CHRONICLE_ROWS} 条时才允许新增一行大总结；少于 ${FLIGHT_MODE_MAX_VISIBLE_CHRONICLE_ROWS} 条时禁止新增。新增行必须完整归纳当前纪要表中全部可见纪要，不得只总结最新若干条、不得只抽取重点、不得遗漏会改变整体脉络的事实；必须与此前已有大总结在时间顺序、因果、人物状态与阶段演进上保持逻辑连贯，不得与既有总结矛盾或割裂叙事。新增后系统会隐藏当时已归纳的纪要。不要填写纪要引用范围。`,
      initNode: `无需初始化；当前可见纪要未达到 ${FLIGHT_MODE_MAX_VISIBLE_CHRONICLE_ROWS} 条时，不得以初始化为由插入首行。`,
      deleteNode: '禁止删除任何已有大总结。',
      updateNode: '禁止修改任何已有大总结；已有大总结是不可变的历史阶段记录。',
      insertNode: `仅当当前可见纪要达到 ${FLIGHT_MODE_MAX_VISIBLE_CHRONICLE_ROWS} 条时，基于当前纪要表全部可见内容新增一行完整总结，并确保与此前大总结逻辑连贯；少于 ${FLIGHT_MODE_MAX_VISIBLE_CHRONICLE_ROWS} 条时禁止新增。无需写纪要引用范围。`,
      ddl: `CREATE TABLE flight_big_summary ( -- ${FLIGHT_MODE_BIG_SUMMARY_SHEET_NAME}\n  row_id INTEGER PRIMARY KEY, -- 行号\n  summary_text TEXT NOT NULL -- 总结\n);`,
    },
    content: [['row_id', '总结']],
    updateConfig,
    exportConfig,
    orderNo: nextOrderNo(catalog),
  };
}

/**
 * Computes updated `hiddenRowIds` when a new row is inserted into `大总结`.
 * Only hides chronicle rows that existed before the write and still exist after,
 * preserving chronicle rows newly inserted in the same round.
 * Returns `null` when no flight-mode metadata update is needed.
 */
export function getHiddenChronicleRowIdsAfterBigSummaryInsert(
  beforeCatalog: TableCatalog | null | undefined,
  afterCatalog: TableCatalog | null | undefined,
  state: FlightModeState,
): string[] | null {
  if (!state.enabled) return null;
  const bigSummaryKey = state.bigSummarySheetKey.trim();
  if (!bigSummaryKey) return null;

  const beforeBig = getSheet(beforeCatalog, bigSummaryKey);
  const afterBig = getSheet(afterCatalog, bigSummaryKey);
  if (!afterBig) return null;

  const beforeBigRows = collectRowContents(beforeBig);
  const afterBigRows = collectRowContents(afterBig);
  let hasInsertedSummaryRow = false;
  for (const [id, content] of afterBigRows) {
    // A summary row counts as newly written when its id is new OR when the
    // same id was deleted and re-inserted with different content in this
    // round (id-only detection would miss that sequence).
    if (!beforeBigRows.has(id) || beforeBigRows.get(id) !== content) {
      hasInsertedSummaryRow = true;
      break;
    }
  }
  if (!hasInsertedSummaryRow) return null;

  const beforeChronicleKey = findChronicleSheetKey(beforeCatalog);
  const afterChronicleKey = findChronicleSheetKey(afterCatalog);
  if (!afterChronicleKey) return null;

  const beforeChronicleIds = collectRowIds(getSheet(beforeCatalog, beforeChronicleKey));
  const afterChronicleIds = collectRowIds(getSheet(afterCatalog, afterChronicleKey));

  const hidden = new Set(state.hiddenRowIds.map(id => id.trim()).filter(Boolean));
  for (const id of beforeChronicleIds) {
    if (afterChronicleIds.has(id)) {
      hidden.add(id);
    }
  }
  return Array.from(hidden).sort();
}

/**
 * Pure visibility projection for prompts and worldbook export.
 * Filters hidden chronicle row IDs out of `纪要表` without mutating `catalog`.
 */
export function filterFlightModeHiddenRows(
  catalog: TableCatalog,
  hiddenRowIds: readonly string[],
): TableCatalog {
  if (!hiddenRowIds || hiddenRowIds.length === 0) {
    return catalog;
  }

  const hidden = new Set(hiddenRowIds.map(id => id.trim()).filter(Boolean));
  if (hidden.size === 0) {
    return catalog;
  }

  const chronicleKey = findChronicleSheetKey(catalog);
  const chronicle = getSheet(catalog, chronicleKey);
  if (!chronicleKey || !chronicle || !Array.isArray(chronicle.content) || chronicle.content.length <= 1) {
    return catalog;
  }

  const header = chronicle.content[0]!;
  const visibleRows = chronicle.content.slice(1).filter(row => {
    if (!Array.isArray(row)) return true;
    const rawId = row[0];
    const id = rawId === null || rawId === undefined ? '' : String(rawId).trim();
    return !hidden.has(id);
  });

  if (visibleRows.length === chronicle.content.length - 1) {
    return catalog;
  }

  const filteredChronicle = cloneSheetPreservingExtras(chronicle);
  filteredChronicle.content = [header.slice(), ...visibleRows.map(r => r.slice())];

  return {
    ...catalog,
    [chronicleKey]: filteredChronicle,
  };
}
