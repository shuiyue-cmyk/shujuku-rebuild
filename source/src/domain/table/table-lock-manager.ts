/**
 * domain/table/table-lock-manager.ts — Identity-based v2 table lock engine.
 *
 * Replaces legacy positional index locks `{ rows, cols, cells: 'r:c' }` with
 * stable identity locks `{ v: 2, rowIds, colNames, cells: [rowId, colName][] }`,
 * while providing index views for UI compatibility and diff-level enforcement.
 *
 * Pure functions only. Zero global mutable state, zero legacy imports.
 */

import {
  isSheetKey,
  type TableCatalog,
  type TableCellValue,
  type TableRow,
  type TableSheet,
} from '../../core/table-model';
import type { RevertedLockItem, TableLockBucket } from '../contracts';
import { cloneCatalogPreservingExtras, cloneSheetPreservingExtras } from './sheet-extras';
import { getSummaryIndexColumnIndex, isSummaryOrChronicleSheet } from './summary-timeline';

const CELL_LOCK_SEPARATOR = '\u0000';

/** Returns a collision-free internal key for a `[rowId, colName]` cell pair. */
export function makeCellLockKey(rowId: string, colName: string): string {
  return `${rowId}${CELL_LOCK_SEPARATOR}${colName}`;
}

export function emptyLockBucket(): TableLockBucket {
  return { v: 2, rowIds: [], colNames: [], cells: [] };
}

export function isLockBucketEmpty(bucket: TableLockBucket): boolean {
  return bucket.rowIds.length === 0 && bucket.colNames.length === 0 && bucket.cells.length === 0;
}

/**
 * Computes the deterministic storage scope key for a chat + isolation pair.
 */
export function getLockScopeKey(chatId: string | null, isolationKey: string): string {
  const safeChatId = (chatId ?? '').trim() || 'default';
  const safeIsolation = isolationKey ?? '';
  return `${safeChatId}::${safeIsolation}`;
}

function rowIdAtDataIndex(content: readonly (readonly TableCellValue[])[], rowIndex: number): string | null {
  if (!Number.isInteger(rowIndex) || rowIndex < 0) return null;
  const row = content[rowIndex + 1];
  if (!Array.isArray(row)) return null;
  const raw = row[0];
  if (raw === null || raw === undefined) return null;
  const id = String(raw).trim();
  return id.length > 0 ? id : null;
}

function colNameAtDataIndex(content: readonly (readonly TableCellValue[])[], colIndex: number): string | null {
  if (!Number.isInteger(colIndex) || colIndex < 0) return null;
  const headers = content[0];
  if (!Array.isArray(headers)) return null;
  const header = headers[colIndex + 1];
  if (header === null || header === undefined) return null;
  const name = String(header);
  return name.length > 0 ? name : null;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function mergeLegacyBucket(
  raw: Record<string, unknown>,
  content: readonly (readonly TableCellValue[])[],
  rowIds: string[],
  rowIdSeen: Set<string>,
  colNames: string[],
  colNameSeen: Set<string>,
  cells: [string, string][],
  cellSeen: Set<string>,
): void {
  if (Array.isArray(raw.rows)) {
    for (const rawIndex of raw.rows) {
      const idx = Number(rawIndex);
      if (!Number.isInteger(idx)) continue;
      const rowId = rowIdAtDataIndex(content, idx);
      if (rowId && !rowIdSeen.has(rowId)) {
        rowIdSeen.add(rowId);
        rowIds.push(rowId);
      }
    }
  }

  if (Array.isArray(raw.cols)) {
    for (const rawIndex of raw.cols) {
      const idx = Number(rawIndex);
      if (!Number.isInteger(idx)) continue;
      const colName = colNameAtDataIndex(content, idx);
      if (colName && !colNameSeen.has(colName)) {
        colNameSeen.add(colName);
        colNames.push(colName);
      }
    }
  }

  if (Array.isArray(raw.cells)) {
    for (const rawKey of raw.cells) {
      if (typeof rawKey !== 'string') continue;
      const match = /^(\d+):(\d+)$/.exec(rawKey.trim());
      if (!match) continue;
      const rowId = rowIdAtDataIndex(content, Number(match[1]));
      const colName = colNameAtDataIndex(content, Number(match[2]));
      if (!rowId || !colName) continue;
      const key = makeCellLockKey(rowId, colName);
      if (cellSeen.has(key)) continue;
      cellSeen.add(key);
      cells.push([rowId, colName]);
    }
  }
}

/**
 * Normalizes any lock bucket payload into canonical v2 identity format.
 * Automatically migrates legacy index-based `{ rows: number[], cols: number[], cells: 'r:c'[] }`
 * buckets (including v2 buckets carrying a preserved `legacy` field) using `sheet.content`
 * when provided.
 */
export function normalizeLockBucket(raw: unknown, sheet?: TableSheet): TableLockBucket {
  if (!isPlainRecord(raw)) {
    return emptyLockBucket();
  }

  // v2 identity-based bucket
  if (raw.v === 2) {
    const rowIdSeen = new Set<string>();
    const rowIds: string[] = [];
    if (Array.isArray(raw.rowIds)) {
      for (const item of raw.rowIds) {
        if (item === null || item === undefined) continue;
        const id = String(item).trim();
        if (id && !rowIdSeen.has(id)) {
          rowIdSeen.add(id);
          rowIds.push(id);
        }
      }
    }

    const colNameSeen = new Set<string>();
    const colNames: string[] = [];
    if (Array.isArray(raw.colNames)) {
      for (const item of raw.colNames) {
        if (item === null || item === undefined) continue;
        const name = String(item);
        if (name && !colNameSeen.has(name)) {
          colNameSeen.add(name);
          colNames.push(name);
        }
      }
    }

    const cellSeen = new Set<string>();
    const cells: [string, string][] = [];
    if (Array.isArray(raw.cells)) {
      for (const item of raw.cells) {
        if (!Array.isArray(item) || item.length < 2) continue;
        const rowId = item[0] === null || item[0] === undefined ? '' : String(item[0]).trim();
        const colName = item[1] === null || item[1] === undefined ? '' : String(item[1]);
        if (!rowId || !colName) continue;
        const key = makeCellLockKey(rowId, colName);
        if (cellSeen.has(key)) continue;
        cellSeen.add(key);
        cells.push([rowId, colName]);
      }
    }

    if (isPlainRecord(raw.legacy)) {
      const content = sheet?.content;
      if (Array.isArray(content) && Array.isArray(content[0])) {
        mergeLegacyBucket(raw.legacy, content, rowIds, rowIdSeen, colNames, colNameSeen, cells, cellSeen);
      } else {
        const preservedLegacy = {
          rows: Array.isArray(raw.legacy.rows)
            ? raw.legacy.rows.filter((x): x is number => typeof x === 'number' && Number.isInteger(x) && x >= 0)
            : [],
          cols: Array.isArray(raw.legacy.cols)
            ? raw.legacy.cols.filter((x): x is number => typeof x === 'number' && Number.isInteger(x) && x >= 0)
            : [],
          cells: Array.isArray(raw.legacy.cells)
            ? raw.legacy.cells.filter((x): x is string => typeof x === 'string' && /^\d+:\d+$/.test(x.trim()))
            : [],
        };
        if (
          preservedLegacy.rows.length > 0 ||
          preservedLegacy.cols.length > 0 ||
          preservedLegacy.cells.length > 0
        ) {
          return { v: 2, rowIds, colNames, cells, legacy: preservedLegacy } as TableLockBucket;
        }
      }
    }

    return { v: 2, rowIds, colNames, cells };
  }

  // Legacy index-based bucket migration (requires sheet.content to resolve identities)
  const content = sheet?.content;
  if (!Array.isArray(content) || !Array.isArray(content[0])) {
    return emptyLockBucket();
  }

  const rowIdSeen = new Set<string>();
  const rowIds: string[] = [];
  const colNameSeen = new Set<string>();
  const colNames: string[] = [];
  const cellSeen = new Set<string>();
  const cells: [string, string][] = [];
  mergeLegacyBucket(raw, content, rowIds, rowIdSeen, colNames, colNameSeen, cells, cellSeen);

  return { v: 2, rowIds, colNames, cells };
}

export interface ResolvedSheetLockState {
  readonly rowIds: ReadonlySet<string>;
  readonly colNames: ReadonlySet<string>;
  readonly cellKeys: ReadonlySet<string>;
  readonly cells: readonly (readonly [string, string])[];
  /** 0-based data row indices (`content[idx + 1]`). */
  readonly rows: ReadonlySet<number>;
  /** 0-based data column indices (`content[0][idx + 1]`, excluding `row_id`). */
  readonly cols: ReadonlySet<number>;
  /** `"rowIndex:colIndex"` keys aligned with `rows` and `cols`. */
  readonly cellIndices: ReadonlySet<string>;
  readonly hasAny: boolean;
}

/**
 * Resolves a v2 lock bucket into both stable identity sets and current
 * sheet-relative index sets for UI compatibility.
 */
export function resolveLockStateForSheet(
  bucket: TableLockBucket,
  sheet: TableSheet,
): ResolvedSheetLockState {
  const normalized = normalizeLockBucket(bucket, sheet);
  const rowIds = new Set<string>(normalized.rowIds);
  const colNames = new Set<string>(normalized.colNames);
  const cellKeys = new Set<string>();
  const cells: (readonly [string, string])[] = [];

  for (const [rowId, colName] of normalized.cells) {
    cellKeys.add(makeCellLockKey(rowId, colName));
    cells.push([rowId, colName]);
  }

  const rowIndexById = new Map<string, number>();
  const colIndexByName = new Map<string, number>();

  const headers = sheet.content[0];
  if (Array.isArray(headers)) {
    for (let c = 1; c < headers.length; c += 1) {
      const header = headers[c];
      if (header !== null && header !== undefined) {
        const name = String(header);
        if (name && !colIndexByName.has(name)) {
          colIndexByName.set(name, c - 1);
        }
      }
    }
  }

  for (let r = 1; r < sheet.content.length; r += 1) {
    const row = sheet.content[r];
    if (!Array.isArray(row)) continue;
    const rawId = row[0];
    if (rawId === null || rawId === undefined) continue;
    const id = String(rawId).trim();
    if (id && !rowIndexById.has(id)) {
      rowIndexById.set(id, r - 1);
    }
  }

  const rows = new Set<number>();
  for (const rowId of rowIds) {
    const idx = rowIndexById.get(rowId);
    if (idx !== undefined) rows.add(idx);
  }

  const cols = new Set<number>();
  for (const colName of colNames) {
    const idx = colIndexByName.get(colName);
    if (idx !== undefined) cols.add(idx);
  }

  const cellIndices = new Set<string>();
  for (const [rowId, colName] of cells) {
    const rowIdx = rowIndexById.get(rowId);
    const colIdx = colIndexByName.get(colName);
    if (rowIdx !== undefined && colIdx !== undefined) {
      cellIndices.add(`${rowIdx}:${colIdx}`);
    }
  }

  const hasAny = rowIds.size > 0 || colNames.size > 0 || cells.length > 0;
  return { rowIds, colNames, cellKeys, cells, rows, cols, cellIndices, hasAny };
}

export interface EnforceLocksResult {
  readonly catalog: TableCatalog;
  readonly violationsBlocked: number;
  readonly revertedLockItems: readonly RevertedLockItem[];
}

function normalizeRowId(row: readonly TableCellValue[] | undefined): string | null {
  if (!Array.isArray(row) || row.length === 0) return null;
  const raw = row[0];
  if (raw === null || raw === undefined) return null;
  const id = String(raw).trim();
  return id.length > 0 ? id : null;
}

function cellsEqual(a: TableCellValue | undefined, b: TableCellValue | undefined): boolean {
  const normA = a === undefined ? null : a;
  const normB = b === undefined ? null : b;
  return Object.is(normA, normB);
}

function buildHeaderIndexMap(headers: readonly TableCellValue[]): Map<string, number> {
  const map = new Map<string, number>();
  for (let c = 1; c < headers.length; c += 1) {
    const raw = headers[c];
    if (raw === null || raw === undefined) continue;
    const name = String(raw);
    if (name && !map.has(name)) {
      map.set(name, c);
    }
  }
  return map;
}

function alignRowToHeaders(
  sourceRow: readonly TableCellValue[],
  sourceHeaderMap: ReadonlyMap<string, number>,
  targetHeaders: readonly TableCellValue[],
): TableRow {
  const aligned: TableRow = new Array<TableCellValue>(targetHeaders.length).fill(null);
  aligned[0] = sourceRow[0] ?? null;
  for (let c = 1; c < targetHeaders.length; c += 1) {
    const header = targetHeaders[c];
    if (header === null || header === undefined) continue;
    const srcIdx = sourceHeaderMap.get(String(header));
    if (srcIdx !== undefined) {
      aligned[c] = sourceRow[srcIdx] ?? null;
    }
  }
  return aligned;
}

function isNonEmptyCell(value: TableCellValue | undefined): boolean {
  if (value === null || value === undefined) return false;
  if (typeof value === 'number') return Number.isFinite(value);
  return value.trim().length > 0;
}

/**
 * Enforces identity-based v2 locks and summary special-index locks across a
 * `previous -> candidate` catalog diff.
 *
 * - Restores locked rows (preventing deletion or cell overwrite).
 * - Restores locked columns (preventing cell changes on existing rows).
 * - Restores locked cells `[rowId, colName]` (preventing overwrite or deletion).
 * - Protects the summary index column when `specialIndexLocks[sheetKey]` is `true`.
 */
export function enforceLocksOnCatalogDiff(
  previous: TableCatalog,
  candidate: TableCatalog,
  locksBySheetKey: Readonly<Record<string, TableLockBucket>>,
  specialIndexLocks?: Readonly<Record<string, boolean>>,
): EnforceLocksResult {
  const nextCatalog = cloneCatalogPreservingExtras(candidate);
  let violationsBlocked = 0;
  const revertedLockItems: RevertedLockItem[] = [];

  for (const sheetKey of Object.keys(previous)) {
    if (!isSheetKey(sheetKey)) continue;
    const prevEntry = previous[sheetKey];
    if (!prevEntry || typeof prevEntry !== 'object' || !('content' in prevEntry)) continue;
    const prevSheet = prevEntry as TableSheet;

    const bucket = normalizeLockBucket(locksBySheetKey[sheetKey], prevSheet);
    const specialLocked =
      specialIndexLocks?.[sheetKey] !== false && isSummaryOrChronicleSheet(prevSheet);
    const prevSummaryColIdx = specialLocked ? getSummaryIndexColumnIndex(prevSheet) : -1;

    if (isLockBucketEmpty(bucket) && prevSummaryColIdx < 1) {
      continue;
    }

    const prevHeaders = prevSheet.content[0] ?? ['row_id'];
    const prevHeaderMap = buildHeaderIndexMap(prevHeaders);
    const prevRowById = new Map<string, TableRow>();
    for (let r = 1; r < prevSheet.content.length; r += 1) {
      const row = prevSheet.content[r];
      const id = normalizeRowId(row);
      if (id && row && !prevRowById.has(id)) {
        prevRowById.set(id, row);
      }
    }

    const protectedRowIds = new Set<string>(bucket.rowIds);
    const cellProtectedRowIds = new Set<string>();
    for (const [rowId] of bucket.cells) {
      cellProtectedRowIds.add(rowId);
    }

    const candEntry = nextCatalog[sheetKey];
    if (!candEntry || typeof candEntry !== 'object' || !('content' in candEntry)) {
      // Sheet was dropped: restore sheet if it contains any locked rows or locked cells.
      const rowsToRestore: TableRow[] = [];
      for (const [id, prevRow] of prevRowById.entries()) {
        if (protectedRowIds.has(id) || cellProtectedRowIds.has(id)) {
          rowsToRestore.push(prevRow.slice());
          violationsBlocked += 1;
          revertedLockItems.push({
            sheetKey,
            sheetName: prevSheet.name,
            kind: protectedRowIds.has(id) ? 'row' : 'cell',
            target: id,
          });
        }
      }
      if (rowsToRestore.length > 0) {
        const restoredSheet = cloneSheetPreservingExtras(prevSheet);
        restoredSheet.content = [prevHeaders.slice(), ...rowsToRestore];
        nextCatalog[sheetKey] = restoredSheet;
      }
      continue;
    }

    const candSheet = candEntry as TableSheet;
    const candHeaders = candSheet.content[0] ?? ['row_id'];
    const candHeaderMap = buildHeaderIndexMap(candHeaders);
    const candRowIndexById = new Map<string, number>();

    for (let r = 1; r < candSheet.content.length; r += 1) {
      const id = normalizeRowId(candSheet.content[r]);
      if (id && !candRowIndexById.has(id)) {
        candRowIndexById.set(id, r);
      }
    }

    const restoredRowIds = new Set<string>();

    // 1. Locked rows: prevent deletion and restore any modified cell values.
    for (const rowId of protectedRowIds) {
      const prevRow = prevRowById.get(rowId);
      if (!prevRow) continue;

      const candIdx = candRowIndexById.get(rowId);
      if (candIdx === undefined) {
        const aligned = alignRowToHeaders(prevRow, prevHeaderMap, candHeaders);
        candRowIndexById.set(rowId, candSheet.content.length);
        candSheet.content.push(aligned);
        restoredRowIds.add(rowId);
        violationsBlocked += 1;
        revertedLockItems.push({
          sheetKey,
          sheetName: prevSheet.name,
          kind: 'row',
          target: rowId,
        });
        continue;
      }

      const candRow = candSheet.content[candIdx]!;
      while (candRow.length < candHeaders.length) {
        candRow.push(null);
      }
      for (let c = 1; c < candHeaders.length; c += 1) {
        const header = candHeaders[c];
        if (header === null || header === undefined) continue;
        const prevColIdx = prevHeaderMap.get(String(header));
        if (prevColIdx === undefined) continue;
        if (!cellsEqual(prevRow[prevColIdx], candRow[c])) {
          candRow[c] = prevRow[prevColIdx] ?? null;
          violationsBlocked += 1;
          revertedLockItems.push({
            sheetKey,
            sheetName: prevSheet.name,
            kind: 'row',
            target: rowId,
          });
        }
      }
      restoredRowIds.add(rowId);
    }

    // 2. Locked columns: prevent cell changes on existing rows.
    const lockedColSet = new Set<string>(bucket.colNames);
    for (const colName of lockedColSet) {
      const prevColIdx = prevHeaderMap.get(colName);
      const candColIdx = candHeaderMap.get(colName);
      if (prevColIdx === undefined || candColIdx === undefined) continue;

      for (const [rowId, prevRow] of prevRowById.entries()) {
        if (restoredRowIds.has(rowId)) continue;
        const candIdx = candRowIndexById.get(rowId);
        if (candIdx === undefined) continue;
        const candRow = candSheet.content[candIdx]!;
        while (candRow.length <= candColIdx) {
          candRow.push(null);
        }
        if (!cellsEqual(prevRow[prevColIdx], candRow[candColIdx])) {
          candRow[candColIdx] = prevRow[prevColIdx] ?? null;
          violationsBlocked += 1;
          revertedLockItems.push({
            sheetKey,
            sheetName: prevSheet.name,
            kind: 'col',
            target: colName,
          });
        }
      }
    }

    // 3. Locked cells: prevent cell overwrite or deletion of rows holding a locked cell.
    for (const [rowId, colName] of bucket.cells) {
      if (restoredRowIds.has(rowId)) continue;
      const prevRow = prevRowById.get(rowId);
      if (!prevRow) continue;
      const prevColIdx = prevHeaderMap.get(colName);
      const candColIdx = candHeaderMap.get(colName);
      if (prevColIdx === undefined || candColIdx === undefined) continue;

      const candIdx = candRowIndexById.get(rowId);
      if (candIdx === undefined) {
        const aligned = alignRowToHeaders(prevRow, prevHeaderMap, candHeaders);
        candRowIndexById.set(rowId, candSheet.content.length);
        candSheet.content.push(aligned);
        restoredRowIds.add(rowId);
        violationsBlocked += 1;
        revertedLockItems.push({
          sheetKey,
          sheetName: prevSheet.name,
          kind: 'cell',
          target: `${rowId}:${colName}`,
        });
        continue;
      }

      if (lockedColSet.has(colName)) continue;
      const candRow = candSheet.content[candIdx]!;
      while (candRow.length <= candColIdx) {
        candRow.push(null);
      }
      if (!cellsEqual(prevRow[prevColIdx], candRow[candColIdx])) {
        candRow[candColIdx] = prevRow[prevColIdx] ?? null;
        violationsBlocked += 1;
        revertedLockItems.push({
          sheetKey,
          sheetName: prevSheet.name,
          kind: 'cell',
          target: `${rowId}:${colName}`,
        });
      }
    }

    // 4. Special summary index column lock: protect existing non-empty index codes.
    if (prevSummaryColIdx >= 1) {
      const summaryHeader = prevHeaders[prevSummaryColIdx];
      const summaryColName =
        summaryHeader !== null && summaryHeader !== undefined ? String(summaryHeader) : '';
      const candSummaryColIdx = summaryColName ? candHeaderMap.get(summaryColName) : undefined;
      if (candSummaryColIdx !== undefined && !lockedColSet.has(summaryColName)) {
        for (const [rowId, prevRow] of prevRowById.entries()) {
          if (restoredRowIds.has(rowId)) continue;
          const prevVal = prevRow[prevSummaryColIdx];
          if (!isNonEmptyCell(prevVal)) continue;
          const candIdx = candRowIndexById.get(rowId);
          if (candIdx === undefined) continue;
          const candRow = candSheet.content[candIdx]!;
          while (candRow.length <= candSummaryColIdx) {
            candRow.push(null);
          }
          if (!cellsEqual(prevVal, candRow[candSummaryColIdx])) {
            candRow[candSummaryColIdx] = prevVal ?? null;
            violationsBlocked += 1;
            revertedLockItems.push({
              sheetKey,
              sheetName: prevSheet.name,
              kind: 'special_index',
              target: `${rowId}:${summaryColName}`,
            });
          }
        }
      }
    }
  }

  return { catalog: nextCatalog, violationsBlocked, revertedLockItems };
}
