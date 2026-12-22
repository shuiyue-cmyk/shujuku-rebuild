/**
 * Canonical row normalization for chat table sheets.
 *
 * Normalization is pure and idempotent: already-canonical sheets come back
 * unchanged (no value rewriting) so diff/delta encoding does not churn.
 */
import { ROW_ID_COLUMN, SUMMARY_TABLE_NAME_PRIORITY } from '../../core/constants';
import {
  isTableSheet,
  type TableCellValue,
  type TableDatabase,
  type TableRow,
  type TableSheet,
} from '../../core/types/table';
import { deepClone } from '../../core/utils/json';

const LEGACY_ROW_ID_HEADERS = new Set(['id', 'rowid', 'row-id', 'row_id', '行号']);
const AUTO_NUMBER_PATTERN = /^AM(\d+)$/i;

export type RowNormalizationIssueCode =
  | 'invalid_row'
  | 'empty_row_id'
  | 'duplicate_row_id'
  | 'row_padded'
  | 'row_truncated'
  | 'header_identity_aligned'
  | 'header_identity_inserted';

export interface RowNormalizationIssue {
  sheetKey: string;
  rowIndex: number;
  code: RowNormalizationIssueCode;
  detail?: string;
}

export interface RowNormalizationOptions {
  /** Empty `row_id` rows represent deleted rows and are dropped by default. */
  dropEmptyRowIds?: boolean;
  /** Summary/outline auto-numbering policy; `preserve` keeps valid existing codes. */
  autoNumber?: 'off' | 'preserve' | 'renumber';
}

export interface SheetNormalizationResult {
  sheet: TableSheet;
  changed: boolean;
  issues: RowNormalizationIssue[];
  removedRowIds: string[];
  changedRowIds: string[];
}

export interface TableNormalizationResult {
  database: TableDatabase;
  changedSheetKeys: string[];
  issues: RowNormalizationIssue[];
  removedRows: Array<{ sheetKey: string; rowIndex: number; rowId: string }>;
}

export interface AutoNumberingResult {
  sheet: TableSheet;
  changed: boolean;
  changedRowIds: string[];
}

export function isEmptyRowId(value: unknown): boolean {
  return value === null || value === undefined || String(value).trim() === '';
}

export function canonicalRowId(value: unknown): string | null {
  if (isEmptyRowId(value)) return null;
  return String(value).trim();
}

function isLegacyRowIdHeader(value: unknown): boolean {
  return typeof value === 'string' && LEGACY_ROW_ID_HEADERS.has(value.trim().toLowerCase());
}

/** Converts a persisted cell to the canonical `string | null` form. */
export function normalizeCellValue(value: unknown): TableCellValue {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed === '' ? null : trimmed;
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? String(value) : null;
  }
  if (typeof value === 'boolean' || typeof value === 'bigint') return String(value);
  if (typeof value === 'object') {
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  }
  const text = String(value).trim();
  return text === '' ? null : text;
}

export interface NormalizedHeader {
  header: TableRow;
  /** True when a real business label occupied column 0 and `row_id` was prepended. */
  prependedIdentity: boolean;
  changed: boolean;
}

/** Aligns a header row so that column 0 is always the canonical `row_id`. */
export function normalizeHeaderRow(rawHeader: unknown): NormalizedHeader {
  const source = Array.isArray(rawHeader) ? rawHeader : [];
  const normalized: TableRow = source.map((cell) => {
    if (cell === null || cell === undefined) return null;
    if (typeof cell === 'string') {
      const trimmed = cell.trim();
      return trimmed === '' ? null : trimmed;
    }
    return normalizeCellValue(cell);
  });

  if (normalized.length === 0) {
    return { header: [ROW_ID_COLUMN], prependedIdentity: false, changed: true };
  }

  const first = normalized[0];
  if (first === ROW_ID_COLUMN) {
    const changed = source.length !== normalized.length
      || source.some((cell, index) => cell !== normalized[index]);
    return { header: normalized, prependedIdentity: false, changed };
  }
  if (first === null || isLegacyRowIdHeader(first)) {
    normalized[0] = ROW_ID_COLUMN;
    return { header: normalized, prependedIdentity: false, changed: true };
  }
  normalized.unshift(ROW_ID_COLUMN);
  return { header: normalized, prependedIdentity: true, changed: true };
}

function rowsEqual(left: TableRow | undefined, right: TableRow | undefined): boolean {
  if (!left || !right || left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

function normalizeDataRows(
  rawRows: unknown[],
  sheetKey: string,
  headerWidth: number,
  options: { startIndex: number; prependIdentity: boolean; dropEmptyRowIds: boolean },
  issues: RowNormalizationIssue[],
  removedRowIds: string[],
  changedRowIds: string[],
): TableRow[] {
  const result: TableRow[] = [];
  const seen = new Set<string>();
  let nextAssignedId = 1;
  rawRows.forEach((rawRow, offset) => {
    const rowIndex = options.startIndex + offset;
    if (!Array.isArray(rawRow)) {
      issues.push({ sheetKey, rowIndex, code: 'invalid_row' });
      return;
    }
    const cells: TableCellValue[] = rawRow.map(normalizeCellValue);
    if (options.prependIdentity) cells.unshift(null);

    if (isEmptyRowId(cells[0])) {
      if (options.prependIdentity) {
        while (seen.has(String(nextAssignedId))) nextAssignedId += 1;
        cells[0] = String(nextAssignedId);
        nextAssignedId += 1;
        seen.add(cells[0]);
      } else if (options.dropEmptyRowIds) {
        issues.push({ sheetKey, rowIndex, code: 'empty_row_id' });
        return;
      } else {
        cells[0] = null;
      }
    } else {
      cells[0] = String(cells[0]).trim();
      if (seen.has(cells[0])) {
        issues.push({ sheetKey, rowIndex, code: 'duplicate_row_id', detail: cells[0] });
      } else {
        seen.add(cells[0]);
      }
    }

    if (cells.length < headerWidth) {
      issues.push({ sheetKey, rowIndex, code: 'row_padded' });
      while (cells.length < headerWidth) cells.push(null);
    } else if (cells.length > headerWidth) {
      issues.push({ sheetKey, rowIndex, code: 'row_truncated' });
      cells.length = headerWidth;
    }

    const original = rawRow as TableRow;
    if (!rowsEqual(original, cells) && cells[0] !== null) {
      changedRowIds.push(cells[0]);
    }
    result.push(cells);
  });
  return result;
}

export function isSummaryOrOutlineSheet(sheetOrName: TableSheet | string | null | undefined): boolean {
  const name = typeof sheetOrName === 'string' ? sheetOrName : sheetOrName?.name;
  const trimmed = String(name ?? '').trim();
  return (SUMMARY_TABLE_NAME_PRIORITY as readonly string[]).includes(trimmed);
}

/** Column index (in `content` coordinates) of the summary code column, or -1. */
export function findAutoNumberColumnIndex(sheet: Pick<TableSheet, 'content'>): number {
  const header = Array.isArray(sheet?.content?.[0]) ? sheet.content[0] : [];
  if (header.length <= 1) return -1;
  for (let index = 1; index < header.length; index += 1) {
    const cell = header[index];
    if (typeof cell === 'string' && /编码|索引/.test(cell)) return index;
  }
  return header.length - 1;
}

export function formatAutoNumberCode(value: number | string): string {
  if (typeof value === 'string' && AUTO_NUMBER_PATTERN.test(value.trim())) {
    const digits = value.trim().replace(/^AM/i, '');
    return `AM${digits.padStart(4, '0')}`;
  }
  const numeric = Math.max(1, Math.trunc(Number(value) || 1));
  return `AM${String(numeric).padStart(4, '0')}`;
}

function parseAutoNumberCode(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  const match = value.trim().match(AUTO_NUMBER_PATTERN);
  if (!match) return null;
  const numeric = Number(match[1]);
  return Number.isSafeInteger(numeric) && numeric > 0 ? numeric : null;
}

function cloneSheet(sheet: TableSheet): TableSheet {
  return {
    ...sheet,
    sourceData: deepClone(sheet.sourceData),
    updateConfig: deepClone(sheet.updateConfig),
    exportConfig: deepClone(sheet.exportConfig),
    content: (Array.isArray(sheet.content) ? sheet.content : []).map(row => (Array.isArray(row) ? [...row] : row)),
    ...(Array.isArray(sheet.seedRows)
      ? { seedRows: sheet.seedRows.map(row => (Array.isArray(row) ? [...row] : row)) }
      : {}),
  };
}

/**
 * Applies summary/outline auto-numbering while preserving existing valid codes.
 * Only rows whose code cell actually changes are reported, minimizing diff churn.
 */
export function applyAutoNumbering(
  sheet: TableSheet,
  options: { mode?: 'preserve' | 'renumber' } = {},
): AutoNumberingResult {
  const clone = cloneSheet(sheet);
  if (!isSummaryOrOutlineSheet(clone)) {
    return { sheet: clone, changed: false, changedRowIds: [] };
  }
  const content = clone.content;
  const columnIndex = findAutoNumberColumnIndex(clone);
  if (columnIndex < 0 || content.length <= 1) {
    return { sheet: clone, changed: false, changedRowIds: [] };
  }

  const mode = options.mode ?? 'preserve';
  let nextNumber = 1;
  if (mode === 'preserve') {
    let maxExisting = 0;
    for (let index = 1; index < content.length; index += 1) {
      const row = content[index];
      if (!Array.isArray(row)) continue;
      const parsed = parseAutoNumberCode(row[columnIndex]);
      if (parsed !== null && parsed > maxExisting) maxExisting = parsed;
    }
    nextNumber = maxExisting + 1;
  }

  let changed = false;
  const changedRowIds: string[] = [];
  for (let index = 1; index < content.length; index += 1) {
    const row = content[index];
    if (!Array.isArray(row)) continue;
    const current = row[columnIndex];
    let desired: string | null = null;
    if (mode === 'renumber') {
      desired = formatAutoNumberCode(index);
    } else if (isEmptyRowId(current)) {
      desired = formatAutoNumberCode(nextNumber);
      nextNumber += 1;
    }
    if (desired === null || desired === current) continue;
    row[columnIndex] = desired;
    changed = true;
    const rowId = canonicalRowId(row[0]);
    if (rowId) changedRowIds.push(rowId);
  }
  return { sheet: clone, changed, changedRowIds };
}

/** Normalizes one sheet's header, data rows, seed rows and optional auto-numbering. */
export function normalizeSheet(
  sheet: TableSheet,
  sheetKey: string,
  options: RowNormalizationOptions = {},
): SheetNormalizationResult {
  const issues: RowNormalizationIssue[] = [];
  const removedRowIds: string[] = [];
  const changedRowIds: string[] = [];
  const clone = cloneSheet(sheet);

  const headerResult = normalizeHeaderRow(clone.content[0]);
  const rawDataRows = Array.isArray(clone.content) ? clone.content.slice(1) : [];
  if (headerResult.changed) {
    issues.push({
      sheetKey,
      rowIndex: 0,
      code: headerResult.prependedIdentity ? 'header_identity_inserted' : 'header_identity_aligned',
    });
  }
  const dataRows = normalizeDataRows(
    rawDataRows,
    sheetKey,
    headerResult.header.length,
    {
      startIndex: 1,
      prependIdentity: headerResult.prependedIdentity,
      dropEmptyRowIds: options.dropEmptyRowIds !== false,
    },
    issues,
    removedRowIds,
    changedRowIds,
  );
  clone.content = [headerResult.header, ...dataRows];

  if (Array.isArray(clone.seedRows)) {
    clone.seedRows = normalizeDataRows(
      clone.seedRows,
      sheetKey,
      headerResult.header.length,
      {
        startIndex: 0,
        prependIdentity: headerResult.prependedIdentity,
        dropEmptyRowIds: false,
      },
      issues,
      removedRowIds,
      changedRowIds,
    );
  }

  let changed = headerResult.changed || changedRowIds.length > 0 || issues.some(issue => issue.code !== 'duplicate_row_id');
  const autoNumberMode = options.autoNumber ?? 'preserve';
  if (autoNumberMode !== 'off') {
    const autoNumbered = applyAutoNumbering(clone, { mode: autoNumberMode });
    if (autoNumbered.changed) {
      clone.content = autoNumbered.sheet.content;
      changed = true;
      for (const rowId of autoNumbered.changedRowIds) {
        if (!changedRowIds.includes(rowId)) changedRowIds.push(rowId);
      }
    }
  }

  return { sheet: clone, changed, issues, removedRowIds, changedRowIds };
}

/** Normalizes every `sheet_*` entry without mutating the input database. */
export function normalizeTableDatabase(
  database: TableDatabase,
  options: RowNormalizationOptions = {},
): TableNormalizationResult {
  const changedSheetKeys: string[] = [];
  const issues: RowNormalizationIssue[] = [];
  const removedRows: Array<{ sheetKey: string; rowIndex: number; rowId: string }> = [];
  const nextDatabase: TableDatabase = { ...database } as TableDatabase;

  for (const sheetKey of Object.keys(database || {})) {
    if (!sheetKey.startsWith('sheet_')) continue;
    const sheet = (database as Record<string, unknown>)[sheetKey];
    if (!isTableSheet(sheet)) continue;
    const result = normalizeSheet(sheet, sheetKey, options);
    if (result.changed) {
      nextDatabase[sheetKey] = result.sheet;
      changedSheetKeys.push(sheetKey);
    } else if (result.issues.some(issue => issue.code === 'duplicate_row_id')) {
      nextDatabase[sheetKey] = result.sheet;
    }
    issues.push(...result.issues);
    result.issues
      .filter(issue => issue.code === 'empty_row_id' || issue.code === 'invalid_row')
      .forEach(issue => removedRows.push({ sheetKey, rowIndex: issue.rowIndex, rowId: '' }));
  }
  return { database: nextDatabase, changedSheetKeys, issues, removedRows };
}
