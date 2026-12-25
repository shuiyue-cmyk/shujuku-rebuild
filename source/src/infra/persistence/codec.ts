/**
 * infra/persistence/codec.ts — Lossless compact encoding, minimal diffing,
 * and resilient delta replay for `udb_v3` chat-message persistence.
 *
 * Zero mutable globals, zero host coupling, zero legacy dependencies.
 */

import {
  getSortedSheets,
  isSheetKey,
} from '../../core/table-model';
import type {
  GlobalInjectionConfig,
  PlacementConfig,
  SheetExportConfig,
  SheetSourceData,
  SheetUpdateConfig,
  TableCatalog,
  TableCellValue,
  TableMate,
  TableRow,
  TableSheet,
} from '../../core/table-model';
import type {
  DeltaComputationResult,
  UdbV3CompactCatalog,
  UdbV3CompactSheet,
  UdbV3DeltaPayload,
  UdbV3SheetDelta,
  UdbV3SheetMetaPatch,
} from './types';

const DEFAULT_PLACEMENT: PlacementConfig = {
  position: 'at_depth_as_system',
  depth: 2,
  order: 10000,
};

const DEFAULT_SOURCE_DATA: SheetSourceData = {
  note: '',
  initNode: '',
  deleteNode: '',
  updateNode: '',
  insertNode: '',
};

const DEFAULT_UPDATE_CONFIG: SheetUpdateConfig = {
  uiSentinel: -1,
  contextDepth: -1,
  updateFrequency: -1,
  batchSize: -1,
  skipFloors: -1,
};

const KNOWN_SHEET_KEYS = new Set<string>([
  'uid',
  'name',
  'sourceData',
  'content',
  'updateConfig',
  'exportConfig',
  'orderNo',
]);

/** Threshold below which row-change ratio heuristics do not escalate to snapshot. */
const LARGE_TABLE_ROW_THRESHOLD = 20;

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Pure recursive clone for JSON-compatible values (avoids Proxy issues). */
export function deepCloneValue<T>(value: T): T {
  if (value === null || value === undefined || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(item => deepCloneValue(item)) as unknown as T;
  }
  if (value instanceof Uint8Array) {
    return new Uint8Array(value) as unknown as T;
  }
  const cloned: Record<string, unknown> = {};
  for (const key of Object.keys(value as Record<string, unknown>)) {
    const entry = (value as Record<string, unknown>)[key];
    if (entry !== undefined) {
      // `__proto__` must become an own data property, never a prototype set.
      if (key === '__proto__') {
        Object.defineProperty(cloned, key, {
          value: deepCloneValue(entry),
          enumerable: true,
          writable: true,
          configurable: true,
        });
      } else {
        cloned[key] = deepCloneValue(entry);
      }
    }
  }
  return cloned as T;
}

/** Deterministic deep structural equality ignoring object key insertion order. */
export function canonicalEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) {
    return true;
  }
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') {
    return false;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) {
      return false;
    }
    for (let i = 0; i < a.length; i += 1) {
      if (!canonicalEqual(a[i], b[i])) {
        return false;
      }
    }
    return true;
  }
  const objA = a as Record<string, unknown>;
  const objB = b as Record<string, unknown>;
  const keysA = Object.keys(objA).filter(key => objA[key] !== undefined);
  const keysB = Object.keys(objB).filter(key => objB[key] !== undefined);
  if (keysA.length !== keysB.length) {
    return false;
  }
  for (const key of keysA) {
    if (!Object.prototype.hasOwnProperty.call(objB, key)) {
      return false;
    }
    if (!canonicalEqual(objA[key], objB[key])) {
      return false;
    }
  }
  return true;
}

function clonePlacement(placement: PlacementConfig): PlacementConfig {
  return {
    position: placement.position,
    depth: placement.depth,
    order: placement.order,
  };
}

/** Per-table fixed worldbook placement defaults (legacy `d681465c` parity). */
export interface FixedPlacementDefaults {
  readonly entry: PlacementConfig;
  readonly index: PlacementConfig;
}

const SUMMARY_FIXED_ENTRY_PLACEMENT: PlacementConfig = {
  position: 'at_depth_as_system',
  depth: 9999,
  order: 99987,
};
const SUMMARY_FIXED_INDEX_PLACEMENT: PlacementConfig = {
  position: 'at_depth_as_system',
  depth: 9999,
  order: 99988,
};
const OUTLINE_FIXED_ENTRY_PLACEMENT: PlacementConfig = {
  position: 'at_depth_as_system',
  depth: 9998,
  order: 99985,
};
const OUTLINE_FIXED_INDEX_PLACEMENT: PlacementConfig = {
  position: 'at_depth_as_system',
  depth: 9998,
  order: 99986,
};
const IMPORTANT_PERSONS_FIXED_ENTRY_PLACEMENT: PlacementConfig = {
  position: 'at_depth_as_system',
  depth: 10000,
  order: 99983,
};
const IMPORTANT_PERSONS_FIXED_INDEX_PLACEMENT: PlacementConfig = {
  position: 'at_depth_as_system',
  depth: 10000,
  order: 99984,
};
const GLOBAL_FIXED_ENTRY_PLACEMENT: PlacementConfig = {
  position: 'before_character_definition',
  depth: 2,
  order: 99981,
};
const GLOBAL_FIXED_INDEX_PLACEMENT: PlacementConfig = {
  position: 'before_character_definition',
  depth: 2,
  order: 99982,
};
const GENERIC_FIXED_ENTRY_PLACEMENT: PlacementConfig = {
  position: 'at_depth_as_system',
  depth: 2,
  order: 99990,
};
const GENERIC_FIXED_INDEX_PLACEMENT: PlacementConfig = {
  position: 'at_depth_as_system',
  depth: 2,
  order: 99991,
};

function isSpecialFixedPlacementTableName(normalizedName: string): boolean {
  return (
    normalizedName === '总结表'
    || normalizedName === '纪要表'
    || normalizedName === '总体大纲'
    || normalizedName === '大纲表'
    || normalizedName === '重要人物表'
    || normalizedName === '全局数据表'
    || normalizedName === '全局表'
  );
}

/**
 * Legacy `d681465c` `getFixedPlacementDefaultsForTable_ACU` mapping, extended
 * with `纪要表` (its shipped fixed defaults are the summary pair 99987/99988)
 * and `大纲表` (treated as an outline sheet by the injection engine).
 * Generic tables fall back to the legacy 99990/99991 fixed pair.
 */
export function getFixedPlacementDefaultsForTable(tableName: string): FixedPlacementDefaults {
  const name = tableName.trim();
  if (name === '总结表' || name === '纪要表') {
    return {
      entry: clonePlacement(SUMMARY_FIXED_ENTRY_PLACEMENT),
      index: clonePlacement(SUMMARY_FIXED_INDEX_PLACEMENT),
    };
  }
  if (name === '总体大纲' || name === '大纲表') {
    return {
      entry: clonePlacement(OUTLINE_FIXED_ENTRY_PLACEMENT),
      index: clonePlacement(OUTLINE_FIXED_INDEX_PLACEMENT),
    };
  }
  if (name === '重要人物表') {
    return {
      entry: clonePlacement(IMPORTANT_PERSONS_FIXED_ENTRY_PLACEMENT),
      index: clonePlacement(IMPORTANT_PERSONS_FIXED_INDEX_PLACEMENT),
    };
  }
  if (name === '全局数据表' || name === '全局表') {
    return {
      entry: clonePlacement(GLOBAL_FIXED_ENTRY_PLACEMENT),
      index: clonePlacement(GLOBAL_FIXED_INDEX_PLACEMENT),
    };
  }
  return {
    entry: clonePlacement(GENERIC_FIXED_ENTRY_PLACEMENT),
    index: clonePlacement(GENERIC_FIXED_INDEX_PLACEMENT),
  };
}

/** Legacy `d681465c` global injection defaults (99981 readable / 99980 wrapper). */
export function getDefaultGlobalInjectionConfig(): GlobalInjectionConfig {
  return {
    readableEntryPlacement: clonePlacement(GLOBAL_FIXED_ENTRY_PLACEMENT),
    wrapperPlacement: {
      position: 'before_character_definition',
      depth: 2,
      order: 99980,
    },
  };
}

/**
 * Resolves a possibly partial placement against `fallback`, field by field.
 * Present fields are honored verbatim; only missing/invalid fields are
 * filled from the fallback.
 */
function resolvePlacementConfig(raw: unknown, fallback: PlacementConfig): PlacementConfig {
  if (!isPlainObject(raw)) return clonePlacement(fallback);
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

function cloneRow(row: readonly TableCellValue[]): TableRow {
  return row.map(cell => (cell === undefined ? null : cell));
}

function cloneMate(mate: TableMate): TableMate {
  return deepCloneValue(mate);
}

/**
 * Codec-internal export defaults used for compact encode/decode symmetry.
 *
 * Special legacy tables (`全局数据表`/`全局表`, `总结表`/`纪要表`, `总体大纲`/
 * `大纲表`, `重要人物表`) use their exact `d681465c` fixed placement pair and
 * the `${tableName}-索引` extra-index name, so template sheets compact away
 * those fields and legacy frames missing them decode to the legacy values.
 * Generic tables deliberately keep the core factory defaults (flat
 * `at_depth_as_system`/2/10000 placements, empty extra-index name) so sheets
 * minted by `createEmptySheet` round-trip losslessly; the injection engine
 * still resolves missing generic fixed placements against the legacy
 * 99990/99991 pair at render time.
 */
export function buildDefaultExportConfig(sheetName: string): SheetExportConfig {
  const normalizedName = sheetName.trim();
  const isSpecial = isSpecialFixedPlacementTableName(normalizedName);
  const fixedDefaults = getFixedPlacementDefaultsForTable(normalizedName);
  return {
    enabled: false,
    splitByRow: false,
    entryName: sheetName,
    entryType: 'constant',
    keywords: '',
    preventRecursion: true,
    injectionTemplate: '',
    extraIndexEnabled: false,
    extraIndexEntryName: isSpecial ? `${normalizedName || '表格'}-索引` : '',
    extraIndexColumns: [],
    extraIndexColumnModes: {},
    extraIndexInjectionTemplate: '',
    entryPlacement: clonePlacement(DEFAULT_PLACEMENT),
    extraIndexPlacement: clonePlacement(DEFAULT_PLACEMENT),
    fixedEntryPlacement: isSpecial
      ? fixedDefaults.entry
      : clonePlacement(DEFAULT_PLACEMENT),
    fixedIndexPlacement: isSpecial
      ? fixedDefaults.index
      : clonePlacement(DEFAULT_PLACEMENT),
  };
}

function compactObjectAgainstDefaults(
  source: Record<string, unknown>,
  defaults: Record<string, unknown>,
  omitKeys?: ReadonlySet<string>,
): Record<string, unknown> | undefined {
  const result: Record<string, unknown> = {};
  let hasEntries = false;

  for (const key of Object.keys(source)) {
    if (omitKeys?.has(key)) continue;
    const value = source[key];
    if (value === undefined) continue;
    const hasDefault = Object.prototype.hasOwnProperty.call(defaults, key);
    if (hasDefault && canonicalEqual(value, defaults[key])) {
      continue;
    }
    result[key] = deepCloneValue(value);
    hasEntries = true;
  }

  return hasEntries ? result : undefined;
}

function extractSheetExtra(sheet: TableSheet): Record<string, unknown> | undefined {
  const raw = sheet as unknown as Record<string, unknown>;
  const extra: Record<string, unknown> = {};
  let hasExtra = false;

  for (const key of Object.keys(raw)) {
    if (KNOWN_SHEET_KEYS.has(key)) continue;
    const value = raw[key];
    if (value === undefined) continue;
    extra[key] = deepCloneValue(value);
    hasExtra = true;
  }

  return hasExtra ? extra : undefined;
}

function encodeSheetCompact(sheetKey: string, sheet: TableSheet): UdbV3CompactSheet {
  const headerSource = sheet.content[0];
  const headers: TableCellValue[] = Array.isArray(headerSource) ? cloneRow(headerSource) : [];
  const rows: TableCellValue[][] = sheet.content.slice(1).map(row => cloneRow(row));

  const hoistedDdl =
    typeof sheet.sourceData.ddl === 'string' && sheet.sourceData.ddl.length > 0
      ? sheet.sourceData.ddl
      : undefined;

  const sourceOmit = hoistedDdl !== undefined ? new Set<string>(['ddl']) : undefined;
  const compactSource = compactObjectAgainstDefaults(
    sheet.sourceData as unknown as Record<string, unknown>,
    DEFAULT_SOURCE_DATA as unknown as Record<string, unknown>,
    sourceOmit,
  ) as Partial<SheetSourceData> | undefined;

  const compactUpdate = compactObjectAgainstDefaults(
    sheet.updateConfig as unknown as Record<string, unknown>,
    DEFAULT_UPDATE_CONFIG as unknown as Record<string, unknown>,
  ) as Partial<SheetUpdateConfig> | undefined;

  const defaultExport = buildDefaultExportConfig(sheet.name);
  const compactExport = compactObjectAgainstDefaults(
    sheet.exportConfig as unknown as Record<string, unknown>,
    defaultExport as unknown as Record<string, unknown>,
  ) as Partial<SheetExportConfig> | undefined;

  const extra = extractSheetExtra(sheet);

  const compact: {
    sheetKey: string;
    uid: string;
    name: string;
    orderNo?: number;
    headers: TableCellValue[];
    rows: TableCellValue[][];
    ddl?: string;
    sourceData?: Partial<SheetSourceData>;
    updateConfig?: Partial<SheetUpdateConfig>;
    exportConfig?: Partial<SheetExportConfig>;
    extra?: Record<string, unknown>;
  } = {
    sheetKey,
    uid: sheet.uid,
    name: sheet.name,
    headers,
    rows,
  };

  if (sheet.orderNo !== 0 && sheet.orderNo !== undefined) {
    compact.orderNo = sheet.orderNo;
  }
  if (hoistedDdl !== undefined) {
    compact.ddl = hoistedDdl;
  }
  if (compactSource !== undefined) {
    compact.sourceData = compactSource;
  }
  if (compactUpdate !== undefined) {
    compact.updateConfig = compactUpdate;
  }
  if (compactExport !== undefined) {
    compact.exportConfig = compactExport;
  }
  if (extra !== undefined) {
    compact.extra = extra;
  }

  return compact;
}

function decodeSheetCompact(compact: UdbV3CompactSheet): TableSheet {
  const sourceData: SheetSourceData = {
    ...DEFAULT_SOURCE_DATA,
    ...(compact.sourceData ? deepCloneValue(compact.sourceData) : {}),
  };
  if (compact.ddl !== undefined) {
    sourceData.ddl = compact.ddl;
  }

  const updateConfig: SheetUpdateConfig = {
    ...DEFAULT_UPDATE_CONFIG,
    ...(compact.updateConfig ? deepCloneValue(compact.updateConfig) : {}),
  };

  const defaultExport = buildDefaultExportConfig(compact.name);
  const rawExport = compact.exportConfig ? deepCloneValue(compact.exportConfig) : {};
  const exportConfig: SheetExportConfig = {
    ...defaultExport,
    ...rawExport,
    // Fill only missing placement fields from the per-table defaults;
    // explicit compact placements are honored verbatim (field by field).
    entryPlacement: resolvePlacementConfig(
      (rawExport as Partial<SheetExportConfig>)['entryPlacement'],
      defaultExport.entryPlacement,
    ),
    extraIndexPlacement: resolvePlacementConfig(
      (rawExport as Partial<SheetExportConfig>)['extraIndexPlacement'],
      defaultExport.extraIndexPlacement,
    ),
    fixedEntryPlacement: resolvePlacementConfig(
      (rawExport as Partial<SheetExportConfig>)['fixedEntryPlacement'],
      defaultExport.fixedEntryPlacement,
    ),
    fixedIndexPlacement: resolvePlacementConfig(
      (rawExport as Partial<SheetExportConfig>)['fixedIndexPlacement'],
      defaultExport.fixedIndexPlacement,
    ),
  };

  const headers = cloneRow(compact.headers);
  const dataRows = compact.rows.map(row => cloneRow(row));

  const sheet: TableSheet = {
    uid: compact.uid,
    name: compact.name,
    sourceData,
    content: [headers, ...dataRows],
    updateConfig,
    exportConfig,
    orderNo: compact.orderNo ?? 0,
  };

  if (compact.extra && isPlainObject(compact.extra)) {
    const target = sheet as unknown as Record<string, unknown>;
    for (const key of Object.keys(compact.extra)) {
      if (KNOWN_SHEET_KEYS.has(key)) continue;
      target[key] = deepCloneValue(compact.extra[key]);
    }
  }

  return sheet;
}

/**
 * Losslessly encodes all `sheet_*` entries in a `TableCatalog` (sorted via
 * `getSortedSheets`) into a compact `UdbV3CompactCatalog`.
 */
export function encodeCatalogCompact(catalog: TableCatalog): UdbV3CompactCatalog {
  const sorted = getSortedSheets(catalog);
  const sheets = sorted.map(({ sheetKey, sheet }) => encodeSheetCompact(sheetKey, sheet));
  return {
    mate: cloneMate(catalog.mate),
    sheets,
  };
}

/**
 * Losslessly reconstructs a full `TableCatalog` with cloned `TableSheet` entries
 * and `mate` from a `UdbV3CompactCatalog`.
 */
export function decodeCatalogCompact(compact: UdbV3CompactCatalog): TableCatalog {
  const catalog: TableCatalog = {
    mate: cloneMate(compact.mate),
  };
  for (const compactSheet of compact.sheets) {
    // Corrupt frames must never overwrite `mate` or pollute prototypes.
    if (!isSheetKey(compactSheet.sheetKey)) continue;
    catalog[compactSheet.sheetKey] = decodeSheetCompact(compactSheet);
  }
  return catalog;
}

function getSheetMap(catalog: TableCatalog): Map<string, TableSheet> {
  const map = new Map<string, TableSheet>();
  for (const key of Object.keys(catalog)) {
    if (!isSheetKey(key)) continue;
    const entry = catalog[key];
    if (entry && typeof entry === 'object' && 'content' in entry) {
      map.set(key, entry as TableSheet);
    }
  }
  return map;
}

function extractStableRowId(row: readonly TableCellValue[] | undefined): string | null {
  if (!row || row.length === 0) return null;
  const raw = row[0];
  if (raw === null || raw === undefined) return null;
  const id = String(raw).trim();
  return id.length > 0 ? id : null;
}

function indexRowsById(
  rows: readonly TableRow[],
): { ok: true; map: Map<string, TableRow>; ids: string[] } | { ok: false } {
  const map = new Map<string, TableRow>();
  const ids: string[] = [];
  for (const row of rows) {
    const id = extractStableRowId(row);
    if (id === null || map.has(id)) {
      return { ok: false };
    }
    map.set(id, row);
    ids.push(id);
  }
  return { ok: true, map, ids };
}

type ObjectDiffResult =
  | { readonly status: 'unchanged' }
  | { readonly status: 'patch'; readonly patch: Record<string, unknown> }
  | { readonly status: 'deleted_key' };

function diffConfigObject(
  prev: Record<string, unknown>,
  next: Record<string, unknown>,
  ignoreKeys?: ReadonlySet<string>,
): ObjectDiffResult {
  const patch: Record<string, unknown> = {};
  let hasChanges = false;

  for (const key of Object.keys(prev)) {
    if (ignoreKeys?.has(key)) continue;
    if (prev[key] === undefined) continue;
    if (!Object.prototype.hasOwnProperty.call(next, key) || next[key] === undefined) {
      return { status: 'deleted_key' };
    }
  }

  for (const key of Object.keys(next)) {
    if (ignoreKeys?.has(key)) continue;
    const nextValue = next[key];
    if (nextValue === undefined) continue;
    const prevValue = prev[key];
    if (!canonicalEqual(prevValue, nextValue)) {
      patch[key] = deepCloneValue(nextValue);
      hasChanges = true;
    }
  }

  return hasChanges ? { status: 'patch', patch } : { status: 'unchanged' };
}

function diffMate(
  prev: TableMate,
  next: TableMate,
):
  | { readonly status: 'unchanged' }
  | {
      readonly status: 'patch';
      readonly patch: Partial<TableMate> & {
        readonly globalInjectionConfig?: GlobalInjectionConfig;
      };
    }
  | { readonly status: 'deleted_key' } {
  const result = diffConfigObject(
    prev as unknown as Record<string, unknown>,
    next as unknown as Record<string, unknown>,
  );
  if (result.status !== 'patch') {
    return result;
  }
  return {
    status: 'patch',
    patch: result.patch as Partial<TableMate> & {
      readonly globalInjectionConfig?: GlobalInjectionConfig;
    },
  };
}

function computeNaturalOrderAfterApply(
  prevIds: readonly string[],
  deleteSet: ReadonlySet<string>,
  upsertIds: readonly string[],
): string[] {
  const surviving = prevIds.filter(id => !deleteSet.has(id));
  const survivingSet = new Set(surviving);
  for (const id of upsertIds) {
    if (!survivingSet.has(id)) {
      surviving.push(id);
      survivingSet.add(id);
    }
  }
  return surviving;
}

/**
 * Computes a deterministic minimal row-level delta between `previous` and `next`.
 * Escalates to `{ status: 'requires_snapshot' }` on schema/header/ddl changes,
 * unstable row IDs, full-catalog drop, deleted optional config keys, or when a
 * large rewrite would not save space over a compact snapshot.
 */
export function computeCatalogDelta(
  previous: TableCatalog,
  next: TableCatalog,
): DeltaComputationResult {
  const prevSheets = getSheetMap(previous);
  const nextSheets = getSheetMap(next);

  const allSheetKeys = Array.from(new Set([...prevSheets.keys(), ...nextSheets.keys()])).sort();
  const droppedSheetKeys: string[] = [];
  const addedSheetKeys: string[] = [];
  const changedSheetKeySet = new Set<string>();

  for (const key of allSheetKeys) {
    const inPrev = prevSheets.has(key);
    const inNext = nextSheets.has(key);
    if (inPrev && !inNext) {
      droppedSheetKeys.push(key);
      changedSheetKeySet.add(key);
    } else if (!inPrev && inNext) {
      addedSheetKeys.push(key);
      changedSheetKeySet.add(key);
    }
  }

  // Track any structural change keys before escalating.
  const collectChangedKeysForEscalation = (): string[] => {
    const keys = new Set<string>(changedSheetKeySet);
    for (const key of allSheetKeys) {
      const prevSheet = prevSheets.get(key);
      const nextSheet = nextSheets.get(key);
      if (!prevSheet || !nextSheet) continue;
      if (!canonicalEqual(prevSheet, nextSheet)) {
        keys.add(key);
      }
    }
    return Array.from(keys).sort();
  };

  if (prevSheets.size > 0 && nextSheets.size === 0) {
    return {
      status: 'requires_snapshot',
      reason: 'all_sheets_dropped',
      changedSheetKeys: collectChangedKeysForEscalation(),
    };
  }

  const mateDiff = diffMate(previous.mate, next.mate);
  if (mateDiff.status === 'deleted_key') {
    return {
      status: 'requires_snapshot',
      reason: 'mate_key_deleted',
      changedSheetKeys: collectChangedKeysForEscalation(),
    };
  }

  const sheetDeltas: UdbV3SheetDelta[] = [];
  let prevTotalRows = 0;
  let nextTotalRows = 0;
  let totalChangedRows = 0;

  for (const sheetKey of allSheetKeys) {
    const prevSheet = prevSheets.get(sheetKey);
    const nextSheet = nextSheets.get(sheetKey);
    if (!prevSheet || !nextSheet) {
      if (prevSheet) prevTotalRows += Math.max(0, prevSheet.content.length - 1);
      if (nextSheet) nextTotalRows += Math.max(0, nextSheet.content.length - 1);
      continue;
    }

    const prevHeaders = Array.isArray(prevSheet.content[0]) ? prevSheet.content[0] : [];
    const nextHeaders = Array.isArray(nextSheet.content[0]) ? nextSheet.content[0] : [];
    if (!canonicalEqual(prevHeaders, nextHeaders)) {
      return {
        status: 'requires_snapshot',
        reason: `headers_changed:${sheetKey}`,
        changedSheetKeys: collectChangedKeysForEscalation(),
      };
    }

    if (prevSheet.sourceData.ddl !== nextSheet.sourceData.ddl) {
      return {
        status: 'requires_snapshot',
        reason: `ddl_changed:${sheetKey}`,
        changedSheetKeys: collectChangedKeysForEscalation(),
      };
    }

    if (
      prevSheet.uid !== nextSheet.uid ||
      !canonicalEqual(extractSheetExtra(prevSheet), extractSheetExtra(nextSheet))
    ) {
      return {
        status: 'requires_snapshot',
        reason: `sheet_identity_or_extra_changed:${sheetKey}`,
        changedSheetKeys: collectChangedKeysForEscalation(),
      };
    }

    const prevDataRows = prevSheet.content.slice(1);
    const nextDataRows = nextSheet.content.slice(1);
    prevTotalRows += prevDataRows.length;
    nextTotalRows += nextDataRows.length;

    const prevIndex = indexRowsById(prevDataRows);
    const nextIndex = indexRowsById(nextDataRows);
    if (!prevIndex.ok || !nextIndex.ok) {
      return {
        status: 'requires_snapshot',
        reason: `unstable_row_id:${sheetKey}`,
        changedSheetKeys: collectChangedKeysForEscalation(),
      };
    }

    const upsertRows: TableCellValue[][] = [];
    const upsertIds: string[] = [];
    for (const id of nextIndex.ids) {
      const nextRow = nextIndex.map.get(id);
      if (!nextRow) continue;
      const prevRow = prevIndex.map.get(id);
      if (!prevRow || !canonicalEqual(prevRow, nextRow)) {
        upsertRows.push(cloneRow(nextRow));
        upsertIds.push(id);
      }
    }

    const deleteRowIds: string[] = [];
    const deleteSet = new Set<string>();
    for (const id of prevIndex.ids) {
      if (!nextIndex.map.has(id)) {
        deleteRowIds.push(id);
        deleteSet.add(id);
      }
    }

    const naturalOrder = computeNaturalOrderAfterApply(prevIndex.ids, deleteSet, upsertIds);
    const needsRowOrder = !canonicalEqual(naturalOrder, nextIndex.ids);

    // Metadata diff (excluding ddl, already checked above).
    const metaPatch: {
      name?: string;
      orderNo?: number;
      sourceData?: Partial<SheetSourceData>;
      updateConfig?: Partial<SheetUpdateConfig>;
      exportConfig?: Partial<SheetExportConfig>;
    } = {};
    let hasMetaPatch = false;

    if (prevSheet.name !== nextSheet.name) {
      metaPatch.name = nextSheet.name;
      hasMetaPatch = true;
    }
    if (prevSheet.orderNo !== nextSheet.orderNo) {
      metaPatch.orderNo = nextSheet.orderNo;
      hasMetaPatch = true;
    }

    const sourceDiff = diffConfigObject(
      prevSheet.sourceData as unknown as Record<string, unknown>,
      nextSheet.sourceData as unknown as Record<string, unknown>,
      new Set<string>(['ddl']),
    );
    if (sourceDiff.status === 'deleted_key') {
      return {
        status: 'requires_snapshot',
        reason: `source_data_key_deleted:${sheetKey}`,
        changedSheetKeys: collectChangedKeysForEscalation(),
      };
    }
    if (sourceDiff.status === 'patch') {
      metaPatch.sourceData = sourceDiff.patch as Partial<SheetSourceData>;
      hasMetaPatch = true;
    }

    const updateDiff = diffConfigObject(
      prevSheet.updateConfig as unknown as Record<string, unknown>,
      nextSheet.updateConfig as unknown as Record<string, unknown>,
    );
    if (updateDiff.status === 'deleted_key') {
      return {
        status: 'requires_snapshot',
        reason: `update_config_key_deleted:${sheetKey}`,
        changedSheetKeys: collectChangedKeysForEscalation(),
      };
    }
    if (updateDiff.status === 'patch') {
      metaPatch.updateConfig = updateDiff.patch as Partial<SheetUpdateConfig>;
      hasMetaPatch = true;
    }

    const exportDiff = diffConfigObject(
      prevSheet.exportConfig as unknown as Record<string, unknown>,
      nextSheet.exportConfig as unknown as Record<string, unknown>,
    );
    if (exportDiff.status === 'deleted_key') {
      return {
        status: 'requires_snapshot',
        reason: `export_config_key_deleted:${sheetKey}`,
        changedSheetKeys: collectChangedKeysForEscalation(),
      };
    }
    if (exportDiff.status === 'patch') {
      metaPatch.exportConfig = exportDiff.patch as Partial<SheetExportConfig>;
      hasMetaPatch = true;
    }

    totalChangedRows += upsertRows.length + deleteRowIds.length;

    if (upsertRows.length > 0 || deleteRowIds.length > 0 || needsRowOrder || hasMetaPatch) {
      const sheetDelta: {
        sheetKey: string;
        upsertRows?: TableCellValue[][];
        deleteRowIds?: string[];
        rowOrder?: string[];
        metaPatch?: UdbV3SheetMetaPatch;
      } = { sheetKey };

      if (upsertRows.length > 0) sheetDelta.upsertRows = upsertRows;
      if (deleteRowIds.length > 0) sheetDelta.deleteRowIds = deleteRowIds;
      if (needsRowOrder) sheetDelta.rowOrder = nextIndex.ids.slice();
      if (hasMetaPatch) sheetDelta.metaPatch = metaPatch;

      sheetDeltas.push(sheetDelta);
      changedSheetKeySet.add(sheetKey);
    }
  }

  const addedSheets: UdbV3CompactSheet[] = [];
  if (addedSheetKeys.length > 0) {
    const addedEntries = addedSheetKeys
      .map(key => {
        const sheet = nextSheets.get(key);
        return sheet ? { sheetKey: key, sheet } : null;
      })
      .filter((entry): entry is { sheetKey: string; sheet: TableSheet } => entry !== null);

    addedEntries.sort((a, b) => {
      const orderDiff = (a.sheet.orderNo ?? 0) - (b.sheet.orderNo ?? 0);
      if (orderDiff !== 0) return orderDiff;
      return a.sheetKey.localeCompare(b.sheetKey);
    });

    for (const entry of addedEntries) {
      addedSheets.push(encodeSheetCompact(entry.sheetKey, entry.sheet));
    }
  }

  if (
    sheetDeltas.length === 0 &&
    addedSheets.length === 0 &&
    droppedSheetKeys.length === 0 &&
    mateDiff.status === 'unchanged'
  ) {
    return { status: 'noop' };
  }

  const delta: {
    sheets?: UdbV3SheetDelta[];
    addedSheets?: UdbV3CompactSheet[];
    droppedSheetKeys?: string[];
    matePatch?: Partial<TableMate> & {
      readonly globalInjectionConfig?: GlobalInjectionConfig;
    };
  } = {};
  if (sheetDeltas.length > 0) delta.sheets = sheetDeltas;
  if (addedSheets.length > 0) delta.addedSheets = addedSheets;
  if (droppedSheetKeys.length > 0) delta.droppedSheetKeys = droppedSheetKeys;
  if (mateDiff.status === 'patch') delta.matePatch = mateDiff.patch;

  const changedSheetKeys = Array.from(changedSheetKeySet).sort();

  const maxTotalRows = Math.max(prevTotalRows, nextTotalRows);
  if (maxTotalRows >= LARGE_TABLE_ROW_THRESHOLD && totalChangedRows > maxTotalRows / 2) {
    const deltaSize = JSON.stringify(delta).length;
    const snapSize = JSON.stringify(encodeCatalogCompact(next)).length;
    if (deltaSize >= snapSize * 0.85) {
      return {
        status: 'requires_snapshot',
        reason: 'delta_not_smaller_than_snapshot',
        changedSheetKeys,
      };
    }
  }

  return {
    status: 'delta',
    delta,
    changedSheetKeys,
  };
}

/**
 * Immutably applies a `UdbV3DeltaPayload` to a cloned copy of `base`.
 * Resilient against missing intermediate delta floors (deleting absent row IDs
 * is a no-op; upserting works whether the row already exists or not; rowOrder
 * ignores missing IDs and preserves unmentioned rows).
 */
export function applyDeltaToCatalog(base: TableCatalog, delta: UdbV3DeltaPayload): TableCatalog {
  const next = deepCloneValue(base);

  if (delta.droppedSheetKeys) {
    for (const sheetKey of delta.droppedSheetKeys) {
      if (!isSheetKey(sheetKey)) continue;
      delete next[sheetKey];
    }
  }

  if (delta.addedSheets) {
    for (const compactSheet of delta.addedSheets) {
      if (!isSheetKey(compactSheet.sheetKey)) continue;
      next[compactSheet.sheetKey] = decodeSheetCompact(compactSheet);
    }
  }

  if (delta.matePatch) {
    next.mate = {
      ...next.mate,
      ...deepCloneValue(delta.matePatch),
    };
  }

  if (delta.sheets) {
    for (const sheetDelta of delta.sheets) {
      if (!isSheetKey(sheetDelta.sheetKey)) continue;
      const entry = next[sheetDelta.sheetKey];
      if (!entry || typeof entry !== 'object' || !('content' in entry)) {
        continue;
      }
      const sheet = entry as TableSheet;
      const headerRow: TableRow = Array.isArray(sheet.content[0])
        ? cloneRow(sheet.content[0])
        : ['row_id'];
      let dataRows: TableRow[] = sheet.content.slice(1).map(row => cloneRow(row));

      if (sheetDelta.deleteRowIds && sheetDelta.deleteRowIds.length > 0) {
        const deleteSet = new Set(sheetDelta.deleteRowIds.map(id => String(id).trim()));
        dataRows = dataRows.filter(row => {
          const id = extractStableRowId(row);
          return id === null || !deleteSet.has(id);
        });
      }

      if (sheetDelta.upsertRows && sheetDelta.upsertRows.length > 0) {
        const indexById = new Map<string, number>();
        for (let i = 0; i < dataRows.length; i += 1) {
          const id = extractStableRowId(dataRows[i]);
          if (id !== null && !indexById.has(id)) {
            indexById.set(id, i);
          }
        }
        for (const rawRow of sheetDelta.upsertRows) {
          const clonedRow = cloneRow(rawRow);
          const id = extractStableRowId(clonedRow);
          const existingIndex = id !== null ? indexById.get(id) : undefined;
          if (existingIndex !== undefined) {
            dataRows[existingIndex] = clonedRow;
          } else {
            dataRows.push(clonedRow);
            if (id !== null) {
              indexById.set(id, dataRows.length - 1);
            }
          }
        }
      }

      if (sheetDelta.rowOrder && sheetDelta.rowOrder.length > 0) {
        const buckets = new Map<string, TableRow[]>();
        const keylessRows: TableRow[] = [];
        for (const row of dataRows) {
          const id = extractStableRowId(row);
          if (id === null) {
            keylessRows.push(row);
            continue;
          }
          const bucket = buckets.get(id);
          if (bucket) {
            bucket.push(row);
          } else {
            buckets.set(id, [row]);
          }
        }

        const reordered: TableRow[] = [];
        for (const rawId of sheetDelta.rowOrder) {
          const id = String(rawId).trim();
          const bucket = buckets.get(id);
          if (bucket && bucket.length > 0) {
            const popped = bucket.shift();
            if (popped) {
              reordered.push(popped);
            }
          }
        }

        // Preserve any unmentioned surviving rows in their original relative order.
        for (const row of dataRows) {
          const id = extractStableRowId(row);
          if (id === null) continue;
          const bucket = buckets.get(id);
          if (bucket && bucket.length > 0) {
            const shifted = bucket.shift();
            if (shifted) {
              reordered.push(shifted);
            }
          }
        }
        for (const row of keylessRows) {
          reordered.push(row);
        }

        dataRows = reordered;
      }

      sheet.content = [headerRow, ...dataRows];

      if (sheetDelta.metaPatch) {
        const patch = sheetDelta.metaPatch;
        if (patch.name !== undefined) {
          sheet.name = patch.name;
        }
        if (patch.orderNo !== undefined) {
          sheet.orderNo = patch.orderNo;
        }
        if (patch.sourceData !== undefined) {
          sheet.sourceData = {
            ...sheet.sourceData,
            ...deepCloneValue(patch.sourceData),
          };
        }
        if (patch.updateConfig !== undefined) {
          sheet.updateConfig = {
            ...sheet.updateConfig,
            ...deepCloneValue(patch.updateConfig),
          };
        }
        if (patch.exportConfig !== undefined) {
          sheet.exportConfig = {
            ...sheet.exportConfig,
            ...deepCloneValue(patch.exportConfig),
          };
        }
      }
    }
  }

  return next;
}
