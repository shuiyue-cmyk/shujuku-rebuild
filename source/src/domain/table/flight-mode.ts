/**
 * domain/table/flight-mode.ts — Pure flight-mode state, validation, big-summary
 * sheet builder, hidden chronicle row tracking, and read-only visibility projection.
 *
 * Zero global mutable state, zero side-effect imports, zero legacy imports.
 */

import {
  deepCloneSheet,
  getSortedSheets,
  isSheetKey,
  type PlacementConfig,
  type SheetExportConfig,
  type SheetUpdateConfig,
  type TableCatalog,
  type TableSheet,
} from '../../core/table-model';
import { deepCloneValue, isPlainObject } from '../../infra/persistence/codec';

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
  readonly reason?: 'chronicle_not_found' | 'too_many_visible_chronicle_rows';
}

export type FlightModeTransitionReason =
  | 'already_enabled'
  | 'already_disabled'
  | 'chronicle_not_found'
  | 'too_many_visible_chronicle_rows'
  | 'catalog_unavailable'
  | 'restore_archive_missing';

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
 * Builds the immutable append-only `大总结` sheet definition aligned with `d681465c`.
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
      insertNode: `仅当当前可见纪要达到 ${FLIGHT_MODE_MAX_VISIBLE_CHRONICLE_ROWS} 条时，才允许插入一行覆盖全部可见纪要的新阶段大总结；严禁漏掉早期可见纪要。`,
      ddl: `CREATE TABLE big_summary (row_id INTEGER PRIMARY KEY, time_span TEXT, summary TEXT);`,
    },
    content: [['row_id', '时间跨度', '大总结']],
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

  const beforeBigIds = collectRowIds(beforeBig);
  const afterBigIds = collectRowIds(afterBig);
  let hasInsertedSummaryRow = false;
  for (const id of afterBigIds) {
    if (!beforeBigIds.has(id)) {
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

  const filteredChronicle = deepCloneSheet(chronicle);
  filteredChronicle.content = [header.slice(), ...visibleRows.map(r => r.slice())];

  return {
    ...catalog,
    [chronicleKey]: filteredChronicle,
  };
}
