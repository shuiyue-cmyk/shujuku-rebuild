/**
 * Headless database visualizer editor service.
 *
 * Owns a deep-cloned editing draft derived from a persisted `TableDatabase`,
 * a baseline for diffing, and a bounded snapshot-based undo/redo history.
 * No Vue/Pinia/DOM dependencies: presentation code consumes view models,
 * editing commands, search, diff summary and import/export helpers.
 */

import {
  MAX_SHEET_SLUG_LENGTH,
  SHEET_KEY_PREFIX,
} from '../../core/constants';
import { DEFAULT_MATE_CONFIG } from '../../core/defaults/templates';
import type {
  VisualizerLockDraft,
  VisualizerSheetSummary,
  VisualizerTableCell,
  VisualizerTableColumn,
  VisualizerTableRow,
  VisualizerTableViewModel,
} from '../../core/types/assistant';
import {
  isTableMate,
  isTableSheet,
  type PlacementConfig,
  type SheetExportConfig,
  type SheetSourceData,
  type SheetUpdateConfig,
  type TableCellValue,
  type TableDatabase,
  type TableRow,
  type TableSheet,
} from '../../core/types/table';
import { deepClone, deepMerge, isPlainObject, stableStringify } from '../../core/utils/json';
import { parseDdlColumns } from '../../core/utils/sql-utils';
import { buildCreateTableDdl, derivePhysicalTableName, toAsciiSlug } from '../../data/sqlite/schema-mapper';

// ── Contracts ───────────────────────────────────────────────────────────────

/** Legacy-compatible prefix for unsaved rows created in the editor. */
export const VISUALIZER_TEMP_ROW_PREFIX = '__acu_vis_tmp_row_';
export const DEFAULT_VISUALIZER_UNDO_LIMIT = 50;

export interface VisualizerServiceOptions {
  undoLimit?: number;
  now?: () => number;
  tempRowIdFactory?: () => string;
  lockDrafts?: Record<string, VisualizerLockDraft>;
  templateSheetKeys?: readonly string[];
  readonlySheetKeys?: readonly string[];
}

export interface VisualizerColumnStat {
  columnKey: string;
  header: string;
  columnIndex: number;
  totalCount: number;
  nonEmptyCount: number;
  emptyCount: number;
  distinctCount: number;
  maxLength: number;
}

export interface VisualizerTableView extends VisualizerTableViewModel {
  /** Business headers (excluding the leading `row_id` column). */
  headers: string[];
  dirty: boolean;
  columnStats: VisualizerColumnStat[];
  rowLocks: number[];
  columnLocks: number[];
  cellLocks: string[];
}

export interface VisualizerColumnRename {
  columnIndex: number;
  from: string;
  to: string;
}

export interface VisualizerModifiedSheetSummary {
  sheetKey: string;
  sheetName: string;
  rowsAdded: number;
  rowsRemoved: number;
  rowsUpdated: number;
  columnsAdded: string[];
  columnsRemoved: string[];
  columnsRenamed: VisualizerColumnRename[];
  columnsReordered: boolean;
  metaChanged: string[];
}

export interface VisualizerSheetRef {
  sheetKey: string;
  name: string;
  rowCount: number;
  columnCount: number;
}

export interface VisualizerChangeSummary {
  hasChanges: boolean;
  dirtySheetKeys: string[];
  addedSheets: VisualizerSheetRef[];
  removedSheets: VisualizerSheetRef[];
  renamedSheets: Array<{ sheetKey: string; beforeName: string; afterName: string }>;
  reorderedSheets: boolean;
  modifiedSheets: VisualizerModifiedSheetSummary[];
  totals: {
    sheetsAdded: number;
    sheetsRemoved: number;
    sheetsRenamed: number;
    sheetsModified: number;
    rowsAdded: number;
    rowsRemoved: number;
    rowsUpdated: number;
  };
}

export interface VisualizerSearchOptions {
  /** Restrict search to one sheet (default: all sheets). */
  sheetKey?: string;
  /** Restrict search to these business headers (default: all columns). */
  columns?: readonly string[];
  caseSensitive?: boolean;
  useRegex?: boolean;
  matchMode?: 'contains' | 'exact';
  includeTemporaryRows?: boolean;
  offset?: number;
  limit?: number;
}

export interface VisualizerSearchMatch {
  sheetKey: string;
  sheetName: string;
  rowId: string;
  /** Zero-based data row index within the sheet. */
  rowIndex: number;
  matchedColumns: string[];
  cells: Record<string, string>;
  isTemporary: boolean;
}

export interface VisualizerSearchResult {
  matches: VisualizerSearchMatch[];
  totalMatches: number;
  scannedRowCount: number;
  sheetsSearched: number;
  error?: string;
}

export interface VisualizerInsertRowOptions {
  rowId?: string;
  values?: TableCellValue[] | Record<string, TableCellValue>;
  /** Zero-based data row insert index (default: append). */
  at?: number;
}

export interface VisualizerAddSheetInput {
  name: string;
  key?: string;
  headers?: string[];
  content?: TableRow[];
  sourceData?: Partial<SheetSourceData>;
  updateConfig?: Partial<SheetUpdateConfig>;
  exportConfig?: Partial<SheetExportConfig>;
}

export interface VisualizerDdlValidation {
  valid: boolean;
  empty: boolean;
  tableName: string | null;
  columnNames: string[];
  issues: string[];
}

export interface VisualizerCsvExportOptions {
  includeHeader?: boolean;
  includeRowId?: boolean;
  columns?: readonly string[];
  lineEnding?: '\r\n' | '\n';
}

export interface VisualizerMarkdownExportOptions {
  includeRowId?: boolean;
  columns?: readonly string[];
}

export interface VisualizerGridImportOptions {
  mode?: 'replace' | 'append';
  hasHeader?: boolean;
  adoptHeaders?: boolean;
}

export interface VisualizerJsonImportOptions {
  /** Database imports: replace the whole draft or upsert imported sheets. */
  mode?: 'replace' | 'merge';
  /** Target key override for single-sheet payloads. */
  targetSheetKey?: string;
}

export interface VisualizerImportResult {
  ok: boolean;
  error?: string;
  importedSheetKeys: string[];
  importedRowCount?: number;
}

export interface VisualizerSheetJson {
  sheetKey: string;
  sheet: TableSheet;
}

// ── Internal state & helpers ────────────────────────────────────────────────

interface DraftState {
  database: TableDatabase;
  sheetOrder: string[];
  deletedSheetKeys: string[];
  selectedSheetKey: string | null;
}

const DEFAULT_UPDATE_CONFIG: SheetUpdateConfig = {
  uiSentinel: -1,
  contextDepth: -1,
  updateFrequency: -1,
  batchSize: -1,
  skipFloors: -1,
  sendLatestRows: -1,
};

const DEFAULT_ENTRY_PLACEMENT: PlacementConfig = { position: 'at_depth_as_system', depth: 2, order: 10000 };
const DEFAULT_EXTRA_INDEX_PLACEMENT: PlacementConfig = { position: 'at_depth_as_system', depth: 2, order: 10010 };
const DEFAULT_FIXED_ENTRY_PLACEMENT: PlacementConfig = { position: 'before_char', depth: 2, order: 99981 };
const DEFAULT_FIXED_INDEX_PLACEMENT: PlacementConfig = { position: 'before_char', depth: 2, order: 99980 };

const EMPTY_LOCK: VisualizerLockDraft = { rows: [], cols: [], cells: [], specialIndexLocked: true };

function createDefaultExportConfig(tableName: string): SheetExportConfig {
  return {
    enabled: false,
    splitByRow: false,
    entryName: tableName,
    entryType: 'constant',
    keywords: '',
    preventRecursion: true,
    injectionTemplate: '',
    extraIndexEnabled: false,
    extraIndexEntryName: `${tableName || '表格'}-索引`,
    extraIndexColumns: [],
    extraIndexColumnModes: {},
    extraIndexInjectionTemplate: '',
    sqlInjectionTemplate: '',
    entryPlacement: { ...DEFAULT_ENTRY_PLACEMENT },
    extraIndexPlacement: { ...DEFAULT_EXTRA_INDEX_PLACEMENT },
    fixedEntryPlacement: { ...DEFAULT_FIXED_ENTRY_PLACEMENT },
    fixedIndexPlacement: { ...DEFAULT_FIXED_INDEX_PLACEMENT },
  };
}

function canonicalizeName(value: unknown): string {
  return String(value ?? '').normalize('NFKC').trim().replace(/\s+/g, ' ').toLocaleLowerCase('en-US');
}

function stableHash(value: string): string {
  let hash = 0xcbf29ce484222325n;
  for (const char of value) {
    hash ^= BigInt(char.codePointAt(0)!);
    hash = BigInt.asUintN(64, hash * 0x100000001b3n);
  }
  return hash.toString(16).padStart(16, '0').slice(0, 10);
}

function isTemporaryRowId(rowId: unknown): boolean {
  return String(rowId ?? '').startsWith(VISUALIZER_TEMP_ROW_PREFIX);
}

function businessIndexToSourceIndex(columnIndex: number): number {
  return Math.trunc(columnIndex) + 1;
}

function readRawHeaderRow(sheet: TableSheet): TableCellValue[] {
  const content = Array.isArray(sheet.content) ? sheet.content : [];
  return Array.isArray(content[0]) ? content[0] : [];
}

function readRawHeaders(sheet: TableSheet): string[] {
  return readRawHeaderRow(sheet).slice(1).map(cell => String(cell ?? ''));
}

function displayHeader(raw: string, index: number): string {
  return raw.trim() || `列${index + 1}`;
}

function businessHeaders(sheet: TableSheet): string[] {
  return readRawHeaders(sheet).map((raw, index) => displayHeader(raw, index));
}

function readDataRows(sheet: TableSheet): TableRow[] {
  const content = Array.isArray(sheet.content) ? sheet.content : [];
  return content.slice(1).map(row => (Array.isArray(row) ? row : [String(row ?? '')]));
}

function cellToText(value: unknown): string {
  return value === null || value === undefined ? '' : String(value);
}

function normalizeCellValue(value: TableCellValue | undefined): TableCellValue {
  if (value === null) return null;
  if (value === undefined) return '';
  return String(value);
}

function normalizeRowCells(row: TableRow): TableCellValue[] {
  return row.map(cell => (cell === null ? null : String(cell ?? '')));
}

function rowsEqual(left: TableRow, right: TableRow): boolean {
  const a = normalizeRowCells(left);
  const b = normalizeRowCells(right);
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index += 1) {
    if (a[index] !== b[index]) return false;
  }
  return true;
}

function rowIdAt(row: TableRow | undefined, index: number): string {
  const id = String(row?.[0] ?? '').trim();
  return id || `#${index}`;
}

function compareSheetOrder(leftSheet: TableSheet, leftKey: string, rightSheet: TableSheet, rightKey: string): number {
  const leftOrder = Number.isFinite(leftSheet.orderNo) ? leftSheet.orderNo : Number.POSITIVE_INFINITY;
  const rightOrder = Number.isFinite(rightSheet.orderNo) ? rightSheet.orderNo : Number.POSITIVE_INFINITY;
  if (leftOrder !== rightOrder) return leftOrder - rightOrder;
  return leftKey.localeCompare(rightKey);
}

function listValidSheetKeys(database: TableDatabase, preferredOrder: readonly string[] = []): string[] {
  const present = new Map<string, TableSheet>();
  for (const key of Object.keys(database)) {
    if (!key.startsWith(SHEET_KEY_PREFIX)) continue;
    const sheet = database[key];
    if (isTableSheet(sheet)) present.set(key, sheet);
  }
  const ordered: string[] = [];
  for (const key of preferredOrder) {
    if (present.has(key) && !ordered.includes(key)) ordered.push(key);
  }
  const missing = [...present.keys()]
    .filter(key => !ordered.includes(key))
    .sort((left, right) => compareSheetOrder(present.get(left)!, left, present.get(right)!, right));
  return [...ordered, ...missing];
}

function applyOrderNumbers(database: TableDatabase, order: readonly string[]): void {
  order.forEach((key, index) => {
    const sheet = database[key];
    if (isTableSheet(sheet)) sheet.orderNo = index;
  });
}

function normalizeDatabase(input: TableDatabase | Record<string, unknown> | null | undefined): {
  database: TableDatabase;
  sheetOrder: string[];
} {
  const source = isPlainObject(input) ? (input as Record<string, unknown>) : null;
  const database = (source ? deepClone(source) : { mate: deepClone(DEFAULT_MATE_CONFIG) }) as TableDatabase;
  const mate = database.mate;
  if (!isTableMate(mate)) {
    database.mate = deepClone(DEFAULT_MATE_CONFIG);
  } else if (!Number.isFinite(mate.updateConfigUiSentinel)) {
    mate.updateConfigUiSentinel = DEFAULT_MATE_CONFIG.updateConfigUiSentinel;
  }

  const entries: Array<{ key: string; sheet: TableSheet }> = [];
  for (const key of Object.keys(database)) {
    if (!key.startsWith(SHEET_KEY_PREFIX)) continue;
    const sheet = database[key];
    if (isTableSheet(sheet)) entries.push({ key, sheet });
  }
  entries.sort((left, right) => compareSheetOrder(left.sheet, left.key, right.sheet, right.key));
  entries.forEach((entry, index) => {
    entry.sheet.orderNo = index;
  });
  return { database, sheetOrder: entries.map(entry => entry.key) };
}

function cloneDraft(draft: DraftState): DraftState {
  return {
    database: deepClone(draft.database),
    sheetOrder: [...draft.sheetOrder],
    deletedSheetKeys: [...draft.deletedSheetKeys],
    selectedSheetKey: draft.selectedSheetKey,
  };
}

function draftFingerprint(draft: DraftState): string {
  return stableStringify({
    database: draft.database,
    sheetOrder: draft.sheetOrder,
    deletedSheetKeys: draft.deletedSheetKeys,
  });
}

function validateImportedSheet(sheet: TableSheet): string | null {
  const content = sheet.content;
  if (!Array.isArray(content)) return '导入表格缺少有效的 content 数组。';
  if (content.length === 0) return null;
  const header = content[0];
  if (!Array.isArray(header) || header.length === 0) return '导入表格缺少表头行。';
  if (String(header[0] ?? '').trim().toLowerCase() !== 'row_id') return '导入表格表头首列必须是 row_id。';
  const seenHeaders = new Set<string>();
  for (let index = 1; index < header.length; index += 1) {
    const label = displayHeader(String(header[index] ?? ''), index - 1);
    const canonical = canonicalizeName(label);
    if (canonical === 'row_id') return '导入表格不能使用保留列名 row_id。';
    if (seenHeaders.has(canonical)) return `导入表格存在重复列名「${label}」。`;
    seenHeaders.add(canonical);
  }
  const seenRowIds = new Set<string>();
  for (let index = 1; index < content.length; index += 1) {
    const row = content[index];
    if (!Array.isArray(row)) return `导入表格第 ${index + 1} 行格式无效。`;
    const rowId = String(row[0] ?? '').trim();
    if (!rowId) return `导入表格第 ${index + 1} 行缺少 row_id。`;
    if (seenRowIds.has(rowId)) return `导入表格存在重复 row_id「${rowId}」。`;
    seenRowIds.add(rowId);
  }
  return null;
}

function stripUndefinedEntries<T extends Record<string, unknown>>(patch: T): Partial<T> {
  const result: Record<string, unknown> = {};
  for (const key of Object.keys(patch)) {
    if (patch[key] !== undefined) result[key] = patch[key];
  }
  return result as Partial<T>;
}

function ensureSheetContent(sheet: TableSheet): TableRow[] {
  if (!Array.isArray(sheet.content)) sheet.content = [];
  if (!Array.isArray(sheet.content[0])) sheet.content[0] = ['row_id'];
  return sheet.content;
}

function padRowToLength(row: TableRow, length: number): TableRow {
  while (row.length < length) row.push('');
  return row;
}

// ── CSV (RFC 4180) & Markdown table helpers ────────────────────────────────

function escapeCsvField(value: string): string {
  if (/[",\r\n]/.test(value)) return `"${value.replace(/"/g, '""')}"`;
  return value;
}

/** Formats a matrix as RFC 4180 CSV (CRLF by default, minimal quoting). */
export function formatCsv(rows: readonly (readonly string[])[], options: { lineEnding?: '\r\n' | '\n' } = {}): string {
  const lineEnding = options.lineEnding ?? '\r\n';
  return rows.map(row => {
    if (row.length === 1 && String(row[0] ?? '') === '') return '""';
    return row.map(cell => escapeCsvField(String(cell ?? ''))).join(',');
  }).join(lineEnding);
}

/** Parses RFC 4180 CSV (quoted fields, doubled quotes, embedded newlines, BOM tolerant). */
export function parseCsv(text: string): string[][] {
  const source = String(text ?? '').replace(/^\uFEFF/, '');
  if (!source) return [];
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  let fieldStartedQuoted = false;

  for (let index = 0; index < source.length; index += 1) {
    const char = source[index];
    if (inQuotes) {
      if (char === '"') {
        if (source[index + 1] === '"') {
          field += '"';
          index += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += char;
      }
      continue;
    }
    if (char === '"' && field === '' && !fieldStartedQuoted) {
      inQuotes = true;
      fieldStartedQuoted = true;
      continue;
    }
    if (char === ',') {
      row.push(field);
      field = '';
      fieldStartedQuoted = false;
      continue;
    }
    if (char === '\r' || char === '\n') {
      if (char === '\r' && source[index + 1] === '\n') index += 1;
      if (row.length > 0 || field !== '' || fieldStartedQuoted) {
        row.push(field);
        rows.push(row);
      }
      row = [];
      field = '';
      fieldStartedQuoted = false;
      continue;
    }
    field += char;
  }
  if (field !== '' || fieldStartedQuoted || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

function escapeMarkdownCell(value: string): string {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\|/g, '\\|')
    .replace(/\r\n|\r|\n/g, '<br>');
}

/** Formats a matrix as a Markdown table; `rows[0]` is treated as the header row. */
export function formatMarkdownTable(rows: readonly (readonly string[])[]): string {
  if (rows.length === 0) return '';
  const header = rows[0].map(cell => escapeMarkdownCell(String(cell ?? '')));
  const lines = [`| ${header.join(' | ')} |`, `| ${header.map(() => '---').join(' | ')} |`];
  for (let index = 1; index < rows.length; index += 1) {
    const cells = rows[index].map(cell => escapeMarkdownCell(String(cell ?? '')));
    lines.push(`| ${cells.join(' | ')} |`);
  }
  return lines.join('\n');
}

function isEscapedAt(text: string, index: number): boolean {
  let backslashes = 0;
  for (let cursor = index - 1; cursor >= 0 && text[cursor] === '\\'; cursor -= 1) backslashes += 1;
  return backslashes % 2 === 1;
}

function splitMarkdownRow(rawLine: string): string[] {
  let content = rawLine.trim();
  if (content.startsWith('|')) content = content.slice(1);
  if (content.endsWith('|') && !isEscapedAt(content, content.length - 1)) content = content.slice(0, -1);

  const cells: string[] = [];
  let current = '';
  for (let index = 0; index < content.length; index += 1) {
    const char = content[index];
    if (char === '\\' && index + 1 < content.length && (content[index + 1] === '|' || content[index + 1] === '\\')) {
      current += content[index + 1];
      index += 1;
      continue;
    }
    if (char === '|') {
      cells.push(current);
      current = '';
      continue;
    }
    current += char;
  }
  cells.push(current);
  return cells.map(cell => cell
    .trim()
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&'));
}

function isMarkdownSeparatorRow(cells: readonly string[]): boolean {
  return cells.length > 0 && cells.every(cell => /^:?-{3,}:?$/.test(cell.trim()));
}

/** Parses a Markdown pipe table into rows; the separator row is removed. */
export function parseMarkdownTable(text: string): string[][] {
  const lines = String(text ?? '').replace(/\r\n?/g, '\n').split('\n');
  const grid: string[][] = [];
  let separatorConsumed = false;
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('```') || !line.includes('|')) continue;
    const cells = splitMarkdownRow(line);
    if (grid.length === 1 && !separatorConsumed && isMarkdownSeparatorRow(cells)) {
      separatorConsumed = true;
      continue;
    }
    grid.push(cells);
  }
  return grid;
}

interface HeaderDiff {
  added: string[];
  removed: string[];
  renamed: VisualizerColumnRename[];
  reordered: boolean;
}

function diffHeaders(baseHeaders: readonly string[], draftHeaders: readonly string[]): HeaderDiff {
  if (baseHeaders.length === draftHeaders.length && baseHeaders.every((header, index) => header === draftHeaders[index])) {
    return { added: [], removed: [], renamed: [], reordered: false };
  }
  const baseSet = new Set(baseHeaders);
  const draftSet = new Set(draftHeaders);
  const addedSet = new Set(draftHeaders.filter(header => !baseSet.has(header)));
  const removedSet = new Set(baseHeaders.filter(header => !draftSet.has(header)));

  const renamed: VisualizerColumnRename[] = [];
  const sharedLength = Math.min(baseHeaders.length, draftHeaders.length);
  for (let index = 0; index < sharedLength; index += 1) {
    const from = baseHeaders[index];
    const to = draftHeaders[index];
    if (from === to) continue;
    if (draftSet.has(from) || baseSet.has(to)) continue;
    renamed.push({ columnIndex: index, from, to });
    addedSet.delete(to);
    removedSet.delete(from);
  }
  const added = [...addedSet];
  const removed = [...removedSet];

  let reordered = false;
  if (baseHeaders.length === draftHeaders.length) {
    let sameMultiset = draftHeaders.every(header => baseSet.has(header));
    if (sameMultiset && baseHeaders.length !== draftSet.size) sameMultiset = false;
    reordered = sameMultiset;
    if (reordered) renamed.length = 0;
  }
  return { added, removed, renamed, reordered };
}

function diffSheetMeta(baseSheet: TableSheet, draftSheet: TableSheet): string[] {
  const changed: string[] = [];
  if (baseSheet.name !== draftSheet.name) changed.push('name');
  if (baseSheet.orderNo !== draftSheet.orderNo) changed.push('orderNo');

  const baseSource: Record<string, unknown> = { ...(baseSheet.sourceData ?? {}) };
  const draftSource: Record<string, unknown> = { ...(draftSheet.sourceData ?? {}) };
  delete baseSource.ddl;
  delete draftSource.ddl;
  if (stableStringify(baseSource) !== stableStringify(draftSource)) changed.push('sourceData');
  if (String(baseSheet.sourceData?.ddl ?? '') !== String(draftSheet.sourceData?.ddl ?? '')) changed.push('ddl');
  if (stableStringify(baseSheet.updateConfig) !== stableStringify(draftSheet.updateConfig)) changed.push('updateConfig');
  if (stableStringify(baseSheet.exportConfig) !== stableStringify(draftSheet.exportConfig)) changed.push('exportConfig');

  const skip = new Set(['name', 'orderNo', 'sourceData', 'updateConfig', 'exportConfig', 'content']);
  const extraKeys = new Set([...Object.keys(baseSheet), ...Object.keys(draftSheet)]);
  for (const key of extraKeys) {
    if (skip.has(key)) continue;
    const left = (baseSheet as unknown as Record<string, unknown>)[key];
    const right = (draftSheet as unknown as Record<string, unknown>)[key];
    if (stableStringify(left) !== stableStringify(right)) changed.push(key);
  }
  return changed;
}

function createEmptySummary(): VisualizerChangeSummary {
  return {
    hasChanges: false,
    dirtySheetKeys: [],
    addedSheets: [],
    removedSheets: [],
    renamedSheets: [],
    reorderedSheets: false,
    modifiedSheets: [],
    totals: {
      sheetsAdded: 0,
      sheetsRemoved: 0,
      sheetsRenamed: 0,
      sheetsModified: 0,
      rowsAdded: 0,
      rowsRemoved: 0,
      rowsUpdated: 0,
    },
  };
}

function summarizeSheetRef(sheetKey: string, sheet: TableSheet): VisualizerSheetRef {
  return {
    sheetKey,
    name: String(sheet.name || sheetKey),
    rowCount: readDataRows(sheet).length,
    columnCount: businessHeaders(sheet).length,
  };
}

function cloneLockDraft(lock: VisualizerLockDraft | undefined): VisualizerLockDraft {
  if (!lock) return { ...EMPTY_LOCK, rows: [], cols: [], cells: [] };
  return {
    rows: Array.isArray(lock.rows) ? lock.rows.map(Number).filter(Number.isFinite) : [],
    cols: Array.isArray(lock.cols) ? lock.cols.map(Number).filter(Number.isFinite) : [],
    cells: Array.isArray(lock.cells) ? lock.cells.map(String) : [],
    specialIndexLocked: lock.specialIndexLocked !== false,
  };
}

function sanitizeDdlComment(value: string): string {
  return String(value ?? '').replace(/[\r\n]+/g, ' ').trim();
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function formatDdlIdentifier(name: string): string {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) ? name : `"${name.replace(/"/g, '""')}"`;
}

function findDdlClosingLineIndex(lines: string[]): number {
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    if (/^\)\s*;?\s*(?:--.*)?$/i.test(lines[index].trim())) return index;
  }
  return -1;
}

function findDdlColumnLineIndexes(lines: string[], columnNames: readonly string[]): number[] | null {
  const indexes: number[] = [];
  let searchFrom = 0;
  for (const name of columnNames) {
    const escaped = escapeRegExp(name);
    const pattern = new RegExp(`^(?:"${escaped}"|\`${escaped}\`|\\[${escaped}\\]|${escaped})(?=[\\s,(])`, 'i');
    let found = -1;
    for (let index = searchFrom; index < lines.length; index += 1) {
      const trimmed = lines[index].trim();
      if (!trimmed || trimmed.startsWith('--')) continue;
      if (pattern.test(trimmed)) {
        found = index;
        break;
      }
    }
    if (found < 0) return null;
    indexes.push(found);
    searchFrom = found + 1;
  }
  return indexes;
}

function ensureDdlTrailingComma(line: string): string {
  const commentIndex = line.indexOf('--');
  const before = commentIndex >= 0 ? line.slice(0, commentIndex) : line;
  const comment = commentIndex >= 0 ? line.slice(commentIndex) : '';
  if (before.trimEnd().endsWith(',')) return line;
  const trimmed = before.trimEnd();
  return comment ? `${trimmed}, ${comment}` : `${trimmed},`;
}

function removeDdlTrailingComma(line: string): string {
  return line.replace(/,(\s*(?:--.*)?)$/, '$1');
}

function replaceDdlColumnComment(line: string, header: string): string {
  const commentIndex = line.indexOf('--');
  const head = commentIndex >= 0 ? line.slice(0, commentIndex).trimEnd() : line.trimEnd();
  return `${head} -- ${sanitizeDdlComment(header)}`;
}

function readDdlColumnLayout(sheet: TableSheet, expectedColumnCount: number): {
  lines: string[];
  columnNames: string[];
  columnLineIndexes: number[];
  lineEnding: string;
} | null {
  const raw = typeof sheet.sourceData?.ddl === 'string' ? sheet.sourceData.ddl : '';
  const ddl = raw.trim();
  if (!ddl) return null;
  try {
    const parsed = parseDdlColumns(ddl);
    if (!parsed.tableName || parsed.columns.length === 0) return null;
    if (parsed.columns.length !== expectedColumnCount) return null;
    if (parsed.columns[0].name.toLowerCase() !== 'row_id') return null;
    const lines = ddl.split(/\r?\n/);
    const columnNames = parsed.columns.map(column => column.name);
    const columnLineIndexes = findDdlColumnLineIndexes(lines, columnNames);
    if (!columnLineIndexes) return null;
    return { lines, columnNames, columnLineIndexes, lineEnding: raw.includes('\r\n') ? '\r\n' : '\n' };
  } catch {
    return null;
  }
}

function hasFollowingDdlClause(lines: string[], lastColumnLine: number): boolean {
  const closingLine = findDdlClosingLineIndex(lines);
  if (closingLine <= lastColumnLine) return false;
  return lines.slice(lastColumnLine + 1, closingLine).some(line => {
    const trimmed = line.trim();
    return trimmed !== '' && !trimmed.startsWith('--');
  });
}

function appendDdlColumnLine(
  lines: string[],
  columnLineIndexes: number[],
  lineBody: string,
): void {
  const lastColumnLine = columnLineIndexes[columnLineIndexes.length - 1];
  const followingClause = hasFollowingDdlClause(lines, lastColumnLine);
  lines[lastColumnLine] = ensureDdlTrailingComma(lines[lastColumnLine]);
  lines.splice(lastColumnLine + 1, 0, followingClause ? ensureDdlTrailingComma(lineBody) : lineBody);
}

function allocateDdlColumnName(columnNames: readonly string[], header: string, fallbackIndex: number): string {
  const existing = new Set(columnNames.map(name => name.toLowerCase()));
  const base = (toAsciiSlug(header, 48) || `col_${fallbackIndex + 1}`).toLowerCase();
  let candidate = base === 'row_id' ? `col_${base}` : base;
  let suffix = 2;
  while (existing.has(candidate.toLowerCase())) {
    candidate = `${base}_${suffix}`;
    suffix += 1;
  }
  return candidate;
}

function syncDdlAfterColumnAdd(sheet: TableSheet, businessIndex: number, header: string, previousHeaderCount: number): void {
  const layout = readDdlColumnLayout(sheet, previousHeaderCount + 1);
  if (!layout) return;
  const sqlName = allocateDdlColumnName(layout.columnNames, header, businessIndex);
  const comment = sanitizeDdlComment(header);
  const lineBody = `  ${formatDdlIdentifier(sqlName)} TEXT${comment ? ` -- ${comment}` : ''}`;
  const ddlColumnIndex = businessIndex + 1;
  if (ddlColumnIndex < layout.columnLineIndexes.length) {
    const targetLine = layout.columnLineIndexes[ddlColumnIndex];
    layout.lines.splice(targetLine, 0, ensureDdlTrailingComma(lineBody));
  } else {
    appendDdlColumnLine(layout.lines, layout.columnLineIndexes, lineBody);
  }
  sheet.sourceData.ddl = layout.lines.join(layout.lineEnding);
}

function syncDdlAfterColumnRename(sheet: TableSheet, businessIndex: number, header: string, previousHeaderCount: number): void {
  const layout = readDdlColumnLayout(sheet, previousHeaderCount + 1);
  if (!layout) return;
  const lineIndex = layout.columnLineIndexes[businessIndex + 1];
  layout.lines[lineIndex] = replaceDdlColumnComment(layout.lines[lineIndex], header);
  sheet.sourceData.ddl = layout.lines.join(layout.lineEnding);
}

function syncDdlAfterColumnDelete(sheet: TableSheet, businessIndex: number, previousHeaderCount: number): void {
  const layout = readDdlColumnLayout(sheet, previousHeaderCount + 1);
  if (!layout) return;
  const lineIndex = layout.columnLineIndexes[businessIndex + 1];
  const removingLast = businessIndex === previousHeaderCount - 1;
  layout.lines.splice(lineIndex, 1);
  if (removingLast && businessIndex > 0) {
    const previousLine = layout.columnLineIndexes[businessIndex];
    if (!hasFollowingDdlClause(layout.lines, previousLine)) {
      layout.lines[previousLine] = removeDdlTrailingComma(layout.lines[previousLine]);
    }
  }
  sheet.sourceData.ddl = layout.lines.join(layout.lineEnding);
}

function syncDdlHeadersForAdopt(sheet: TableSheet, previousHeaders: readonly string[], nextHeaders: readonly string[]): void {
  if (previousHeaders.length === nextHeaders.length
    && previousHeaders.every((header, index) => header === nextHeaders[index])) {
    return;
  }
  const layout = readDdlColumnLayout(sheet, previousHeaders.length + 1);
  if (!layout) return;
  const commonCount = Math.min(previousHeaders.length, nextHeaders.length);
  for (let index = 0; index < commonCount; index += 1) {
    const lineIndex = layout.columnLineIndexes[index + 1];
    layout.lines[lineIndex] = replaceDdlColumnComment(layout.lines[lineIndex], nextHeaders[index]);
  }
  if (nextHeaders.length < previousHeaders.length) {
    for (let index = previousHeaders.length; index > nextHeaders.length; index -= 1) {
      layout.lines.splice(layout.columnLineIndexes[index], 1);
    }
    const lastRemainingLine = nextHeaders.length > 0
      ? layout.columnLineIndexes[nextHeaders.length]
      : layout.columnLineIndexes[0];
    if (!hasFollowingDdlClause(layout.lines, lastRemainingLine)) {
      layout.lines[lastRemainingLine] = removeDdlTrailingComma(layout.lines[lastRemainingLine]);
    }
  } else if (nextHeaders.length > previousHeaders.length) {
    for (let index = previousHeaders.length; index < nextHeaders.length; index += 1) {
      const header = nextHeaders[index];
      const sqlName = allocateDdlColumnName(layout.columnNames, header, index);
      layout.columnNames.push(sqlName);
      const comment = sanitizeDdlComment(header);
      const lineBody = `  ${formatDdlIdentifier(sqlName)} TEXT${comment ? ` -- ${comment}` : ''}`;
      appendDdlColumnLine(layout.lines, layout.columnLineIndexes, lineBody);
      const insertedLine = layout.columnLineIndexes[layout.columnLineIndexes.length - 1] + 1;
      layout.columnLineIndexes.push(insertedLine);
    }
  }
  sheet.sourceData.ddl = layout.lines.join(layout.lineEnding);
}

function renameExtraIndexColumn(sheet: TableSheet, previousName: string, nextName: string): void {
  const config = sheet.exportConfig;
  if (!config || !previousName || previousName === nextName) return;
  if (Array.isArray(config.extraIndexColumns) && config.extraIndexColumns.includes(previousName)) {
    config.extraIndexColumns = [...new Set(config.extraIndexColumns.map(name => (name === previousName ? nextName : name)))];
  }
  const modes = config.extraIndexColumnModes;
  if (modes && Object.prototype.hasOwnProperty.call(modes, previousName)) {
    const nextModes = { ...modes };
    if (!Object.prototype.hasOwnProperty.call(nextModes, nextName)) nextModes[nextName] = nextModes[previousName];
    delete nextModes[previousName];
    config.extraIndexColumnModes = nextModes;
  }
}

// ── Service ─────────────────────────────────────────────────────────────────

export class VisualizerService {
  private readonly undoLimit: number;
  private readonly now: () => number;
  private readonly tempRowIdFactory: (() => string) | null;
  private lockDrafts: Record<string, VisualizerLockDraft> = {};
  private templateSheetKeys: Set<string>;
  private readonlySheetKeys: Set<string>;

  private baselineDatabase: TableDatabase | null = null;
  private baselineOrder: string[] = [];
  private draft: DraftState | null = null;
  private undoStack: DraftState[] = [];
  private redoStack: DraftState[] = [];

  constructor(options: VisualizerServiceOptions = {}) {
    const configuredLimit = options.undoLimit === undefined ? DEFAULT_VISUALIZER_UNDO_LIMIT : Math.trunc(options.undoLimit);
    this.undoLimit = Number.isFinite(configuredLimit) ? Math.max(0, configuredLimit) : DEFAULT_VISUALIZER_UNDO_LIMIT;
    this.now = options.now ?? (() => Date.now());
    this.tempRowIdFactory = options.tempRowIdFactory ?? null;
    this.templateSheetKeys = new Set(options.templateSheetKeys ?? []);
    this.readonlySheetKeys = new Set(options.readonlySheetKeys ?? []);
    if (options.lockDrafts) {
      for (const key of Object.keys(options.lockDrafts)) {
        this.lockDrafts[key] = cloneLockDraft(options.lockDrafts[key]);
      }
    }
  }

  // ── Session lifecycle ─────────────────────────────────────────────────────

  get isLoaded(): boolean {
    return this.draft !== null;
  }

  get canUndo(): boolean {
    return this.undoStack.length > 0;
  }

  get canRedo(): boolean {
    return this.redoStack.length > 0;
  }

  get undoDepth(): number {
    return this.undoStack.length;
  }

  get redoDepth(): number {
    return this.redoStack.length;
  }

  /** Loads a database as both baseline and draft, resetting history. */
  load(database: TableDatabase | Record<string, unknown> | null | undefined): void {
    const normalized = normalizeDatabase(database);
    this.baselineDatabase = normalized.database;
    this.baselineOrder = [...normalized.sheetOrder];
    this.draft = {
      database: deepClone(normalized.database),
      sheetOrder: [...normalized.sheetOrder],
      deletedSheetKeys: [],
      selectedSheetKey: normalized.sheetOrder[0] ?? null,
    };
    this.undoStack = [];
    this.redoStack = [];
  }

  /** Deep clone of the current draft database. */
  getDatabase(): TableDatabase {
    return deepClone(this.requireDraft().database);
  }

  getSelectedSheetKey(): string | null {
    return this.draft?.selectedSheetKey ?? null;
  }

  selectSheet(sheetKey: string): boolean {
    const draft = this.draft;
    if (!draft) return false;
    const sheet = draft.database[sheetKey];
    if (!sheetKey.startsWith(SHEET_KEY_PREFIX) || !isTableSheet(sheet)) return false;
    draft.selectedSheetKey = sheetKey;
    return true;
  }

  setLockDrafts(drafts: Record<string, VisualizerLockDraft>): void {
    const next: Record<string, VisualizerLockDraft> = {};
    for (const key of Object.keys(drafts ?? {})) next[key] = cloneLockDraft(drafts[key]);
    this.lockDrafts = next;
  }

  /** Promotes the draft to the new baseline and clears history. Returns the snapshot. */
  commit(): TableDatabase {
    const draft = this.requireDraft();
    const baselineDatabase = deepClone(draft.database);
    const order = listValidSheetKeys(baselineDatabase, draft.sheetOrder);
    this.baselineDatabase = baselineDatabase;
    this.baselineOrder = order;
    const nextDraft = cloneDraft(draft);
    nextDraft.sheetOrder = order;
    nextDraft.deletedSheetKeys = [];
    this.draft = nextDraft;
    this.undoStack = [];
    this.redoStack = [];
    return deepClone(baselineDatabase);
  }

  /** Restores the draft from the baseline and clears history. */
  discardChanges(): boolean {
    if (!this.draft || !this.baselineDatabase) return false;
    const hadChanges = this.hasPendingChanges();
    const restored = deepClone(this.baselineDatabase);
    const order = listValidSheetKeys(restored, this.baselineOrder);
    const previousSelected = this.draft.selectedSheetKey;
    const selectedSheetKey = previousSelected && order.includes(previousSelected) ? previousSelected : (order[0] ?? null);
    this.draft = {
      database: restored,
      sheetOrder: order,
      deletedSheetKeys: [],
      selectedSheetKey,
    };
    this.undoStack = [];
    this.redoStack = [];
    return hadChanges;
  }

  undo(): boolean {
    if (!this.draft || this.undoStack.length === 0) return false;
    const previous = this.undoStack.pop()!;
    this.redoStack.push(cloneDraft(this.draft));
    this.trimStack(this.redoStack);
    this.draft = previous;
    this.ensureSelectedSheet();
    return true;
  }

  redo(): boolean {
    if (!this.draft || this.redoStack.length === 0) return false;
    const next = this.redoStack.pop()!;
    this.undoStack.push(cloneDraft(this.draft));
    this.trimStack(this.undoStack);
    this.draft = next;
    this.ensureSelectedSheet();
    return true;
  }

  private trimStack(stack: DraftState[]): void {
    if (this.undoLimit <= 0) {
      stack.length = 0;
      return;
    }
    if (stack.length > this.undoLimit) stack.splice(0, stack.length - this.undoLimit);
  }

  private ensureSelectedSheet(): void {
    const draft = this.draft;
    if (!draft) return;
    const order = listValidSheetKeys(draft.database, draft.sheetOrder);
    if (!draft.selectedSheetKey || !order.includes(draft.selectedSheetKey)) {
      draft.selectedSheetKey = order[0] ?? null;
    }
  }

  private requireDraft(): DraftState {
    if (!this.draft) throw new Error('可视化编辑器尚未载入表格数据。');
    return this.draft;
  }

  private requireSheet(database: TableDatabase, sheetKey: string): TableSheet {
    const sheet = database[sheetKey];
    if (!sheetKey || !sheetKey.startsWith(SHEET_KEY_PREFIX) || !isTableSheet(sheet)) {
      throw new Error(`表格「${sheetKey || '(空)'}」不存在。`);
    }
    return sheet;
  }

  private runMutation<T>(mutator: (draft: DraftState) => T): { result: T; changed: boolean } {
    const current = this.requireDraft();
    const beforeFingerprint = draftFingerprint(current);
    const next = cloneDraft(current);
    const result = mutator(next);
    if (draftFingerprint(next) === beforeFingerprint) return { result, changed: false };
    this.undoStack.push(cloneDraft(current));
    this.trimStack(this.undoStack);
    this.redoStack = [];
    this.draft = next;
    return { result, changed: true };
  }

  // ── View models ───────────────────────────────────────────────────────────

  /** Ordered sheet view models, ordered by draft `sheetOrder`. */
  getTableViews(): VisualizerTableView[] {
    const draft = this.draft;
    if (!draft) return [];
    const order = listValidSheetKeys(draft.database, draft.sheetOrder);
    return order.map(sheetKey => this.buildTableView(draft, sheetKey));
  }

  getTableViewModel(sheetKey: string): VisualizerTableView | null {
    const draft = this.draft;
    if (!draft) return null;
    const sheet = draft.database[sheetKey];
    if (!sheetKey.startsWith(SHEET_KEY_PREFIX) || !isTableSheet(sheet)) return null;
    return this.buildTableView(draft, sheetKey);
  }

  getSheetSummaries(): VisualizerSheetSummary[] {
    return this.getTableViews().map(view => ({
      key: view.sheetKey,
      name: view.sheetName,
      rowCount: view.rowCount,
      columnCount: view.columnCount,
    }));
  }

  private buildTableView(draft: DraftState, sheetKey: string): VisualizerTableView {
    const sheet = draft.database[sheetKey] as TableSheet;
    const headers = readRawHeaders(sheet);
    const displayHeaders = headers.map((raw, index) => displayHeader(raw, index));
    const rows = readDataRows(sheet);
    const lock = this.lockDrafts[sheetKey] ?? EMPTY_LOCK;
    const rowLockSet = new Set(lock.rows);
    const colLockSet = new Set(lock.cols);
    const cellLockSet = new Set(lock.cells);
    const isTemplate = this.templateSheetKeys.has(sheetKey);
    const readonly = this.readonlySheetKeys.has(sheetKey);

    const columns: VisualizerTableColumn[] = displayHeaders.map((label, index) => {
      const locked = colLockSet.has(index);
      return { index, key: label, label, editable: !readonly && !locked, locked };
    });

    const viewRows: VisualizerTableRow[] = rows.map((row, rowIndex) => {
      const rowId = String(row?.[0] ?? '').trim();
      const rowLocked = rowLockSet.has(rowIndex);
      const cells: VisualizerTableCell[] = displayHeaders.map((label, columnIndex) => {
        const locked = rowLocked || colLockSet.has(columnIndex) || cellLockSet.has(`${rowIndex}:${columnIndex}`);
        return {
          rowId,
          columnKey: label,
          columnIndex,
          value: cellToText(row?.[columnIndex + 1]),
          locked,
        };
      });
      const viewRow: VisualizerTableRow = { rowId, cells };
      if (isTemporaryRowId(rowId)) viewRow.isTemporary = true;
      if (rowLocked) viewRow.locked = true;
      return viewRow;
    });

    const columnStats: VisualizerColumnStat[] = displayHeaders.map((label, columnIndex) => {
      const distinct = new Set<string>();
      let nonEmptyCount = 0;
      let maxLength = 0;
      for (const row of rows) {
        const text = cellToText(row?.[columnIndex + 1]);
        if (text.trim() !== '') nonEmptyCount += 1;
        distinct.add(text);
        if (text.length > maxLength) maxLength = text.length;
      }
      return {
        columnKey: label,
        header: label,
        columnIndex,
        totalCount: rows.length,
        nonEmptyCount,
        emptyCount: rows.length - nonEmptyCount,
        distinctCount: distinct.size,
        maxLength,
      };
    });

    const baselineSheet = this.baselineDatabase?.[sheetKey];
    const dirty = !isTableSheet(baselineSheet) || stableStringify(baselineSheet) !== stableStringify(sheet);

    return {
      sheetKey,
      sheetName: String(sheet.name || sheetKey),
      headers: displayHeaders,
      columns,
      rows: viewRows,
      rowCount: rows.length,
      columnCount: displayHeaders.length,
      isTemplate,
      readonly,
      dirty,
      columnStats,
      rowLocks: [...lock.rows].sort((left, right) => left - right),
      columnLocks: [...lock.cols].sort((left, right) => left - right),
      cellLocks: [...lock.cells].sort(),
    };
  }

  // ── Search ────────────────────────────────────────────────────────────────

  searchRows(query: string, options: VisualizerSearchOptions = {}): VisualizerSearchResult {
    const emptyResult = (error?: string): VisualizerSearchResult => ({
      matches: [],
      totalMatches: 0,
      scannedRowCount: 0,
      sheetsSearched: 0,
      ...(error ? { error } : {}),
    });
    const text = String(query ?? '');
    if (!text) return emptyResult();
    const draft = this.draft;
    if (!draft) return emptyResult();

    const caseSensitive = options.caseSensitive === true;
    const matchMode = options.matchMode ?? 'contains';
    let matcher: (cell: string) => boolean;
    if (options.useRegex) {
      let pattern: RegExp;
      try {
        pattern = new RegExp(text, caseSensitive ? '' : 'i');
      } catch (error) {
        return emptyResult(`无效的正则表达式：${error instanceof Error ? error.message : String(error)}`);
      }
      matcher = cell => pattern.test(cell);
    } else {
      const target = caseSensitive ? text : text.toLowerCase();
      matcher = cell => {
        const candidate = caseSensitive ? cell : cell.toLowerCase();
        return matchMode === 'exact' ? candidate === target : candidate.includes(target);
      };
    }

    const order = listValidSheetKeys(draft.database, draft.sheetOrder);
    const sheetKeys = options.sheetKey
      ? order.filter(key => key === options.sheetKey)
      : order;
    const columnFilter = options.columns ? new Set(options.columns.map(column => String(column).trim())) : null;
    const includeTemporaryRows = options.includeTemporaryRows !== false;

    const allMatches: VisualizerSearchMatch[] = [];
    let scannedRowCount = 0;
    let sheetsSearched = 0;

    for (const sheetKey of sheetKeys) {
      const sheet = draft.database[sheetKey];
      if (!isTableSheet(sheet)) continue;
      sheetsSearched += 1;
      const headers = businessHeaders(sheet);
      const columnsToSearch = headers
        .map((header, index) => ({ header, index }))
        .filter(column => !columnFilter || columnFilter.has(column.header));
      if (columnsToSearch.length === 0) continue;
      const rows = readDataRows(sheet);
      for (let rowIndex = 0; rowIndex < rows.length; rowIndex += 1) {
        const row = rows[rowIndex];
        const rowId = String(row?.[0] ?? '').trim();
        const temporary = isTemporaryRowId(rowId);
        if (temporary && !includeTemporaryRows) continue;
        scannedRowCount += 1;
        const matchedColumns: string[] = [];
        for (const column of columnsToSearch) {
          if (matcher(cellToText(row?.[column.index + 1]))) matchedColumns.push(column.header);
        }
        if (matchedColumns.length === 0) continue;
        const cells: Record<string, string> = {};
        headers.forEach((header, index) => {
          cells[header] = cellToText(row?.[index + 1]);
        });
        allMatches.push({
          sheetKey,
          sheetName: String(sheet.name || sheetKey),
          rowId,
          rowIndex,
          matchedColumns,
          cells,
          isTemporary: temporary,
        });
      }
    }

    const totalMatches = allMatches.length;
    const offset = Math.max(0, Math.trunc(Number(options.offset ?? 0)) || 0);
    const limit = options.limit === undefined ? undefined : Math.max(0, Math.trunc(Number(options.limit)) || 0);
    const matches = limit === undefined
      ? allMatches.slice(offset)
      : allMatches.slice(offset, offset + limit);
    return { matches, totalMatches, scannedRowCount, sheetsSearched };
  }

  // ── Diff summary ──────────────────────────────────────────────────────────

  hasPendingChanges(): boolean {
    return this.getPendingChangesSummary().hasChanges;
  }

  getPendingChangesSummary(): VisualizerChangeSummary {
    const summary = createEmptySummary();
    const draft = this.draft;
    const baseline = this.baselineDatabase;
    if (!draft || !baseline) return summary;

    const baseOrder = listValidSheetKeys(baseline, this.baselineOrder);
    const draftOrder = listValidSheetKeys(draft.database, draft.sheetOrder);
    const baseKeys = new Set(baseOrder);
    const draftKeys = new Set(draftOrder);

    for (const sheetKey of baseOrder) {
      if (draftKeys.has(sheetKey)) continue;
      const baseSheet = baseline[sheetKey] as TableSheet;
      summary.removedSheets.push(summarizeSheetRef(sheetKey, baseSheet));
    }

    for (const sheetKey of draftOrder) {
      const draftSheet = draft.database[sheetKey] as TableSheet;
      if (!baseKeys.has(sheetKey)) {
        summary.addedSheets.push(summarizeSheetRef(sheetKey, draftSheet));
        summary.dirtySheetKeys.push(sheetKey);
        continue;
      }
      const baseSheet = baseline[sheetKey] as TableSheet;
      if (stableStringify(baseSheet) === stableStringify(draftSheet)) continue;

      const metaChanged = diffSheetMeta(baseSheet, draftSheet);
      const baseHeaders = businessHeaders(baseSheet);
      const draftHeaders = businessHeaders(draftSheet);
      const headerDiff = diffHeaders(baseHeaders, draftHeaders);

      const baseRows = readDataRows(baseSheet);
      const draftRows = readDataRows(draftSheet);
      const baseById = new Map<string, TableRow>();
      baseRows.forEach((row, index) => baseById.set(rowIdAt(row, index), row));
      const draftById = new Map<string, TableRow>();
      draftRows.forEach((row, index) => draftById.set(rowIdAt(row, index), row));

      let rowsAdded = 0;
      let rowsRemoved = 0;
      let rowsUpdated = 0;
      for (const [rowId, row] of draftById) {
        const previous = baseById.get(rowId);
        if (!previous) rowsAdded += 1;
        else if (!rowsEqual(previous, row)) rowsUpdated += 1;
      }
      for (const rowId of baseById.keys()) {
        if (!draftById.has(rowId)) rowsRemoved += 1;
      }

      summary.modifiedSheets.push({
        sheetKey,
        sheetName: String(draftSheet.name || sheetKey),
        rowsAdded,
        rowsRemoved,
        rowsUpdated,
        columnsAdded: headerDiff.added,
        columnsRemoved: headerDiff.removed,
        columnsRenamed: headerDiff.renamed,
        columnsReordered: headerDiff.reordered,
        metaChanged,
      });
      summary.dirtySheetKeys.push(sheetKey);
      if (baseSheet.name !== draftSheet.name) {
        summary.renamedSheets.push({
          sheetKey,
          beforeName: String(baseSheet.name || sheetKey),
          afterName: String(draftSheet.name || sheetKey),
        });
      }
    }

    const survivingBaseOrder = baseOrder.filter(sheetKey => draftKeys.has(sheetKey));
    const survivingDraftOrder = draftOrder.filter(sheetKey => baseKeys.has(sheetKey));
    summary.reorderedSheets = survivingBaseOrder.join('\u0000') !== survivingDraftOrder.join('\u0000');
    summary.hasChanges = summary.addedSheets.length > 0
      || summary.removedSheets.length > 0
      || summary.modifiedSheets.length > 0
      || summary.reorderedSheets;

    summary.totals = {
      sheetsAdded: summary.addedSheets.length,
      sheetsRemoved: summary.removedSheets.length,
      sheetsRenamed: summary.renamedSheets.length,
      sheetsModified: summary.modifiedSheets.length,
      rowsAdded: summary.modifiedSheets.reduce((total, item) => total + item.rowsAdded, 0),
      rowsRemoved: summary.modifiedSheets.reduce((total, item) => total + item.rowsRemoved, 0),
      rowsUpdated: summary.modifiedSheets.reduce((total, item) => total + item.rowsUpdated, 0),
    };
    return summary;
  }

  // ── Internal lookups ──────────────────────────────────────────────────────

  private resolveColumnIndex(sheet: TableSheet, columnRef: string | number): number {
    const headers = businessHeaders(sheet);
    if (typeof columnRef === 'number') {
      const index = Math.trunc(columnRef);
      if (!Number.isFinite(index) || index < 0 || index >= headers.length) {
        throw new Error(`列索引 ${String(columnRef)} 超出范围。`);
      }
      return index;
    }
    const target = String(columnRef ?? '').trim();
    const index = headers.findIndex(header => header === target);
    if (index < 0) throw new Error(`列「${target || '(空)'}」不存在。`);
    return index;
  }

  private findRowContentIndex(sheet: TableSheet, rowId: string): number {
    const content = Array.isArray(sheet.content) ? sheet.content : [];
    const target = String(rowId ?? '').trim();
    for (let index = 1; index < content.length; index += 1) {
      const row = content[index];
      if (Array.isArray(row) && String(row[0] ?? '').trim() === target) return index;
    }
    return -1;
  }

  private collectRowIds(sheet: TableSheet): Set<string> {
    const ids = new Set<string>();
    for (const row of readDataRows(sheet)) {
      const id = String(row?.[0] ?? '').trim();
      if (id) ids.add(id);
    }
    return ids;
  }

  private createTempRowId(used: Set<string>): string {
    const defaultFactory = (): string => `${VISUALIZER_TEMP_ROW_PREFIX}${this.now()}_${Math.random().toString(36).slice(2, 10)}`;
    const factory = this.tempRowIdFactory ?? defaultFactory;
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const candidate = String(factory() ?? '').trim();
      if (candidate && !used.has(candidate)) return candidate;
    }
    let fallback = `${VISUALIZER_TEMP_ROW_PREFIX}${this.now()}_${used.size}`;
    let suffix = 1;
    while (used.has(fallback)) {
      fallback = `${VISUALIZER_TEMP_ROW_PREFIX}${this.now()}_${used.size}_${suffix}`;
      suffix += 1;
    }
    return fallback;
  }

  private allocateSheetKey(name: string, database: TableDatabase): string {
    const existing = new Set<string>();
    for (const key of Object.keys(database)) {
      if (key.startsWith(SHEET_KEY_PREFIX)) existing.add(key.toLowerCase());
    }
    const slug = derivePhysicalTableName({ name })
      .slice(0, MAX_SHEET_SLUG_LENGTH)
      .replace(/_+$/g, '') || 'table';
    const bare = `${SHEET_KEY_PREFIX}${slug}`;
    if (!existing.has(bare.toLowerCase())) return bare;
    const prefixLength = Math.max(1, MAX_SHEET_SLUG_LENGTH - 11);
    const shortSlug = slug.slice(0, prefixLength).replace(/_+$/g, '') || 'table';
    const hashed = `${SHEET_KEY_PREFIX}${shortSlug}_${stableHash(canonicalizeName(name) || name)}`;
    if (!existing.has(hashed.toLowerCase())) return hashed;
    let counter = 2;
    while (existing.has(`${hashed}_${counter}`.toLowerCase())) counter += 1;
    return `${hashed}_${counter}`;
  }

  // ── Row editing ───────────────────────────────────────────────────────────

  editCell(sheetKey: string, rowId: string, columnRef: string | number, value: TableCellValue): boolean {
    return this.runMutation(draft => {
      const sheet = this.requireSheet(draft.database, sheetKey);
      const content = ensureSheetContent(sheet);
      const rowContentIndex = this.findRowContentIndex(sheet, rowId);
      if (rowContentIndex < 0) return false;
      const columnIndex = this.resolveColumnIndex(sheet, columnRef);
      const columnCount = businessHeaders(sheet).length;
      const row = content[rowContentIndex];
      padRowToLength(row, columnCount + 1);
      const sourceIndex = businessIndexToSourceIndex(columnIndex);
      const current = row[sourceIndex] === undefined ? '' : row[sourceIndex];
      const next = normalizeCellValue(value);
      if (current === next) return false;
      row[sourceIndex] = next;
      return true;
    }).changed;
  }

  insertRow(sheetKey: string, options: VisualizerInsertRowOptions = {}): string {
    return this.runMutation(draft => {
      const sheet = this.requireSheet(draft.database, sheetKey);
      const content = ensureSheetContent(sheet);
      const headers = businessHeaders(sheet);
      const used = this.collectRowIds(sheet);

      let rowId: string;
      if (options.rowId !== undefined) {
        rowId = String(options.rowId ?? '').trim();
        if (!rowId) throw new Error('行标识不能为空。');
        if (used.has(rowId)) throw new Error(`行标识「${rowId}」已存在。`);
      } else {
        rowId = this.createTempRowId(used);
      }

      const row: TableRow = new Array(headers.length + 1).fill('');
      row[0] = rowId;
      const values = options.values;
      if (Array.isArray(values)) {
        const limit = Math.min(headers.length, values.length);
        for (let index = 0; index < limit; index += 1) row[index + 1] = normalizeCellValue(values[index]);
      } else if (values && typeof values === 'object') {
        for (const key of Object.keys(values)) {
          const columnIndex = this.resolveColumnIndex(sheet, key);
          row[columnIndex + 1] = normalizeCellValue(values[key]);
        }
      }

      const rowCount = Math.max(0, content.length - 1);
      let insertDataIndex = rowCount;
      if (options.at !== undefined) {
        const parsed = Math.trunc(Number(options.at));
        if (Number.isFinite(parsed)) insertDataIndex = Math.min(Math.max(parsed, 0), rowCount);
      }
      content.splice(insertDataIndex + 1, 0, row);
      return rowId;
    }).result;
  }

  deleteRow(sheetKey: string, rowId: string): boolean {
    return this.runMutation(draft => {
      const sheet = this.requireSheet(draft.database, sheetKey);
      const content = ensureSheetContent(sheet);
      const rowContentIndex = this.findRowContentIndex(sheet, rowId);
      if (rowContentIndex < 0) return false;
      content.splice(rowContentIndex, 1);
      return true;
    }).changed;
  }

  reorderRow(sheetKey: string, rowId: string, targetIndex: number): boolean {
    return this.runMutation(draft => {
      const sheet = this.requireSheet(draft.database, sheetKey);
      const content = ensureSheetContent(sheet);
      const rowContentIndex = this.findRowContentIndex(sheet, rowId);
      if (rowContentIndex < 0) return false;
      const rowCount = content.length - 1;
      if (rowCount <= 1) return false;
      const parsedTarget = Math.trunc(Number(targetIndex));
      if (!Number.isFinite(parsedTarget)) return false;
      const clamped = Math.min(Math.max(parsedTarget, 0), rowCount - 1);
      if (clamped === rowContentIndex - 1) return false;
      const [row] = content.splice(rowContentIndex, 1);
      content.splice(clamped + 1, 0, row);
      return true;
    }).changed;
  }

  // ── Column editing ────────────────────────────────────────────────────────

  addColumn(sheetKey: string, header: string, options: { at?: number } = {}): number {
    return this.runMutation(draft => {
      const sheet = this.requireSheet(draft.database, sheetKey);
      const nextHeader = String(header ?? '').trim();
      if (!nextHeader) throw new Error('列名不能为空。');
      const headers = businessHeaders(sheet);
      const nextCanonical = canonicalizeName(nextHeader);
      if (nextCanonical === 'row_id') throw new Error('列名不能使用保留名称 row_id。');
      if (headers.some(existing => canonicalizeName(existing) === nextCanonical)) {
        throw new Error(`列名「${nextHeader}」已存在。`);
      }
      const content = ensureSheetContent(sheet);
      let insertIndex = headers.length;
      if (options.at !== undefined) {
        const parsed = Math.trunc(Number(options.at));
        if (Number.isFinite(parsed)) insertIndex = Math.min(Math.max(parsed, 0), headers.length);
      }
      const sourceIndex = businessIndexToSourceIndex(insertIndex);
      content[0].splice(sourceIndex, 0, nextHeader);
      for (let rowIndex = 1; rowIndex < content.length; rowIndex += 1) {
        const row = content[rowIndex];
        if (!Array.isArray(row)) {
          content[rowIndex] = [String(row ?? '')];
        }
        const targetRow = content[rowIndex];
        padRowToLength(targetRow, sourceIndex);
        targetRow.splice(sourceIndex, 0, null);
      }
      syncDdlAfterColumnAdd(sheet, insertIndex, nextHeader, headers.length);
      return insertIndex;
    }).result;
  }

  renameColumn(sheetKey: string, columnRef: string | number, nextHeader: string): boolean {
    return this.runMutation(draft => {
      const sheet = this.requireSheet(draft.database, sheetKey);
      const nextName = String(nextHeader ?? '').trim();
      if (!nextName) throw new Error('列名不能为空。');
      const columnIndex = this.resolveColumnIndex(sheet, columnRef);
      const headers = businessHeaders(sheet);
      const nextCanonical = canonicalizeName(nextName);
      if (nextCanonical === 'row_id') throw new Error('列名不能使用保留名称 row_id。');
      for (let index = 0; index < headers.length; index += 1) {
        if (index === columnIndex) continue;
        if (canonicalizeName(headers[index]) === nextCanonical) {
          throw new Error(`列名「${nextName}」已存在。`);
        }
      }
      const content = ensureSheetContent(sheet);
      const sourceIndex = businessIndexToSourceIndex(columnIndex);
      const previousName = cellToText(content[0][sourceIndex]).trim() || headers[columnIndex];
      content[0][sourceIndex] = nextName;
      renameExtraIndexColumn(sheet, previousName, nextName);
      syncDdlAfterColumnRename(sheet, columnIndex, nextName, headers.length);
      return true;
    }).changed;
  }

  deleteColumn(sheetKey: string, columnRef: string | number): boolean {
    return this.runMutation(draft => {
      const sheet = this.requireSheet(draft.database, sheetKey);
      const columnIndex = this.resolveColumnIndex(sheet, columnRef);
      const headers = businessHeaders(sheet);
      const removedHeader = headers[columnIndex];
      const content = ensureSheetContent(sheet);
      const sourceIndex = businessIndexToSourceIndex(columnIndex);
      if (sourceIndex < content[0].length) content[0].splice(sourceIndex, 1);
      for (let rowIndex = 1; rowIndex < content.length; rowIndex += 1) {
        const row = content[rowIndex];
        if (Array.isArray(row) && row.length > sourceIndex) row.splice(sourceIndex, 1);
      }
      const exportConfig = sheet.exportConfig;
      if (exportConfig && typeof exportConfig === 'object') {
        if (Array.isArray(exportConfig.extraIndexColumns)) {
          exportConfig.extraIndexColumns = exportConfig.extraIndexColumns.filter(name => name !== removedHeader);
        }
        if (exportConfig.extraIndexColumnModes && Object.prototype.hasOwnProperty.call(exportConfig.extraIndexColumnModes, removedHeader)) {
          const nextModes = { ...exportConfig.extraIndexColumnModes };
          delete nextModes[removedHeader];
          exportConfig.extraIndexColumnModes = nextModes;
        }
      }
      syncDdlAfterColumnDelete(sheet, columnIndex, headers.length);
      return true;
    }).changed;
  }

  reorderColumn(sheetKey: string, columnRef: string | number, targetIndex: number): boolean {
    return this.runMutation(draft => {
      const sheet = this.requireSheet(draft.database, sheetKey);
      const columnIndex = this.resolveColumnIndex(sheet, columnRef);
      const headers = businessHeaders(sheet);
      if (headers.length <= 1) return false;
      const parsedTarget = Math.trunc(Number(targetIndex));
      if (!Number.isFinite(parsedTarget)) return false;
      const target = Math.min(Math.max(parsedTarget, 0), headers.length - 1);
      if (target === columnIndex) return false;
      const content = ensureSheetContent(sheet);
      const sourceIndex = businessIndexToSourceIndex(columnIndex);
      const targetSourceIndex = businessIndexToSourceIndex(target);
      const moveValue = (row: TableRow): void => {
        padRowToLength(row, headers.length + 1);
        const [value] = row.splice(sourceIndex, 1);
        row.splice(targetSourceIndex, 0, value === undefined ? '' : value);
      };
      moveValue(content[0]);
      for (let rowIndex = 1; rowIndex < content.length; rowIndex += 1) {
        const row = content[rowIndex];
        if (!Array.isArray(row)) content[rowIndex] = [String(row ?? '')];
        moveValue(content[rowIndex]);
      }
      return true;
    }).changed;
  }

  // ── Sheet / metadata editing ──────────────────────────────────────────────

  addSheet(input: VisualizerAddSheetInput): string {
    return this.runMutation(draft => {
      const name = String(input?.name ?? '').trim();
      if (!name) throw new Error('表名不能为空。');
      const nameCanonical = canonicalizeName(name);
      for (const key of listValidSheetKeys(draft.database, draft.sheetOrder)) {
        const existing = draft.database[key] as TableSheet;
        if (canonicalizeName(existing.name) === nameCanonical) {
          throw new Error(`表名「${name}」与现有表重复。`);
        }
      }

      let sheetKey: string;
      if (input.key !== undefined) {
        sheetKey = String(input.key ?? '').trim();
        if (!sheetKey.startsWith(SHEET_KEY_PREFIX)) throw new Error(`表键必须以 ${SHEET_KEY_PREFIX} 开头。`);
        if (draft.database[sheetKey] !== undefined) throw new Error(`表键「${sheetKey}」已存在。`);
      } else {
        sheetKey = this.allocateSheetKey(name, draft.database);
      }

      const normalizeHeaders = (values: readonly string[] | undefined, fallback: string[]): string[] => {
        const source = values && values.length > 0 ? values : fallback;
        return source.map((header, index) => String(header ?? '').trim() || `列${index + 1}`);
      };
      let contentRows: TableRow[];
      if (input.content !== undefined && Array.isArray(input.content)) {
        const cloned = deepClone(input.content) as TableRow[];
        if (cloned.length === 0) {
          contentRows = [['row_id', ...normalizeHeaders(input.headers, ['列1', '列2'])]];
        } else {
          const firstRow = Array.isArray(cloned[0]) ? cloned[0] : null;
          if (firstRow) {
            const headers = normalizeHeaders(firstRow.slice(1) as string[], ['列1', '列2']);
            contentRows = [
              ['row_id', ...headers],
              ...cloned.slice(1).map(row => (Array.isArray(row) ? row : [String(row ?? '')])),
            ];
          } else {
            contentRows = [['row_id', ...normalizeHeaders(input.headers, ['列1', '列2'])]];
          }
        }
      } else {
        contentRows = [['row_id', ...normalizeHeaders(input.headers, ['列1', '列2'])]];
      }

      const sourceData: SheetSourceData = {
        note: '新表格说明',
        initNode: '',
        deleteNode: '',
        updateNode: '',
        insertNode: '',
        ...deepClone(stripUndefinedEntries((input.sourceData ?? {}) as Record<string, unknown>)),
      } as SheetSourceData;
      const updateConfig: SheetUpdateConfig = {
        ...deepClone(DEFAULT_UPDATE_CONFIG),
        ...deepClone(stripUndefinedEntries((input.updateConfig ?? {}) as Record<string, unknown>)),
      } as SheetUpdateConfig;
      const baseExport = createDefaultExportConfig(name);
      const exportConfig = input.exportConfig
        ? (deepMerge(baseExport, deepClone(stripUndefinedEntries(input.exportConfig as Record<string, unknown>))) as SheetExportConfig)
        : baseExport;

      const sheet: TableSheet = {
        uid: sheetKey,
        name,
        sourceData,
        content: contentRows,
        updateConfig,
        exportConfig,
        orderNo: 0,
      };

      const seenHeaders = new Set<string>();
      for (const header of businessHeaders(sheet)) {
        const canonical = canonicalizeName(header);
        if (canonical === 'row_id') throw new Error('列名不能使用保留名称 row_id。');
        if (seenHeaders.has(canonical)) throw new Error(`列名「${header}」重复。`);
        seenHeaders.add(canonical);
      }

      if (!String(sourceData.ddl ?? '').trim()) {
        sourceData.ddl = buildCreateTableDdl(sheet, { sheetKey });
      }

      const order = listValidSheetKeys(draft.database, draft.sheetOrder);
      draft.database[sheetKey] = sheet;
      order.push(sheetKey);
      applyOrderNumbers(draft.database, order);
      draft.sheetOrder = order;
      draft.deletedSheetKeys = draft.deletedSheetKeys.filter(key => key !== sheetKey);
      draft.selectedSheetKey = sheetKey;
      return sheetKey;
    }).result;
  }

  renameSheet(sheetKey: string, name: string): boolean {
    return this.runMutation(draft => {
      const sheet = this.requireSheet(draft.database, sheetKey);
      const nextName = String(name ?? '').trim();
      if (!nextName) throw new Error('表名不能为空。');
      const nextCanonical = canonicalizeName(nextName);
      for (const key of listValidSheetKeys(draft.database, draft.sheetOrder)) {
        if (key === sheetKey) continue;
        const other = draft.database[key] as TableSheet;
        if (canonicalizeName(other.name) === nextCanonical) {
          throw new Error(`表名「${nextName}」与现有表重复。`);
        }
      }
      const previousName = String(sheet.name ?? '').trim();
      if (previousName === nextName) return false;
      sheet.name = nextName;

      const previousCanonical = canonicalizeName(previousName);
      if (previousCanonical && previousCanonical !== nextCanonical) {
        if (!sheet.sourceData || typeof sheet.sourceData !== 'object') {
          sheet.sourceData = {} as SheetSourceData;
        }
        const existingAliases = Array.isArray(sheet.sourceData.tableAliases) ? sheet.sourceData.tableAliases : [];
        const seen = new Set<string>();
        const merged = [...existingAliases.map(alias => String(alias ?? '').trim()), previousName].filter(alias => {
          const canonical = canonicalizeName(alias);
          if (!canonical || canonical === nextCanonical || seen.has(canonical)) return false;
          seen.add(canonical);
          return true;
        });
        if (merged.length > 0) sheet.sourceData.tableAliases = merged;
        else delete sheet.sourceData.tableAliases;
      }

      if (!sheet.exportConfig || typeof sheet.exportConfig !== 'object') {
        sheet.exportConfig = createDefaultExportConfig(nextName);
      }
      const config = sheet.exportConfig;
      if (!config.entryName || config.entryName === previousName) config.entryName = nextName;
      if (!config.extraIndexEntryName || config.extraIndexEntryName === `${previousName}-索引`) {
        config.extraIndexEntryName = `${nextName}-索引`;
      }
      return true;
    }).changed;
  }

  deleteSheet(sheetKey: string): boolean {
    return this.runMutation(draft => {
      const sheet = draft.database[sheetKey];
      if (!sheetKey.startsWith(SHEET_KEY_PREFIX) || !isTableSheet(sheet)) return false;
      delete draft.database[sheetKey];
      if (!draft.deletedSheetKeys.includes(sheetKey)) draft.deletedSheetKeys.push(sheetKey);
      draft.sheetOrder = listValidSheetKeys(draft.database, draft.sheetOrder);
      if (!draft.selectedSheetKey || !draft.sheetOrder.includes(draft.selectedSheetKey)) {
        draft.selectedSheetKey = draft.sheetOrder[0] ?? null;
      }
      return true;
    }).changed;
  }

  reorderSheet(sheetKey: string, targetIndex: number): boolean {
    return this.runMutation(draft => {
      const order = listValidSheetKeys(draft.database, draft.sheetOrder);
      const currentIndex = order.indexOf(sheetKey);
      if (currentIndex < 0 || order.length <= 1) return false;
      const parsedTarget = Math.trunc(Number(targetIndex));
      if (!Number.isFinite(parsedTarget)) return false;
      const target = Math.min(Math.max(parsedTarget, 0), order.length - 1);
      if (target === currentIndex) return false;
      const [moved] = order.splice(currentIndex, 1);
      order.splice(target, 0, moved);
      applyOrderNumbers(draft.database, order);
      draft.sheetOrder = order;
      return true;
    }).changed;
  }

  updateSourceData(sheetKey: string, patch: Partial<SheetSourceData>): boolean {
    return this.runMutation(draft => {
      const sheet = this.requireSheet(draft.database, sheetKey);
      if (!sheet.sourceData || typeof sheet.sourceData !== 'object') sheet.sourceData = {} as SheetSourceData;
      const target = sheet.sourceData as unknown as Record<string, unknown>;
      for (const key of Object.keys(patch)) {
        const value = (patch as Record<string, unknown>)[key];
        if (value === undefined) delete target[key];
        else target[key] = deepClone(value);
      }
      return true;
    }).changed;
  }

  setSheetDdl(sheetKey: string, ddl: string): boolean {
    return this.runMutation(draft => {
      const sheet = this.requireSheet(draft.database, sheetKey);
      if (!sheet.sourceData || typeof sheet.sourceData !== 'object') sheet.sourceData = {} as SheetSourceData;
      sheet.sourceData.ddl = String(ddl ?? '');
      return true;
    }).changed;
  }

  validateDdl(ddl: string, sheetKey?: string): VisualizerDdlValidation {
    const text = String(ddl ?? '');
    const issues: string[] = [];
    if (text.trim() === '') {
      return { valid: false, empty: true, tableName: null, columnNames: [], issues: ['DDL 为空。'] };
    }
    let tableName: string | null = null;
    let columnNames: string[] = [];
    let firstColumn: { name: string; declaredType: string | null; isPrimaryKey: boolean } | null = null;
    try {
      const parsed = parseDdlColumns(text);
      tableName = parsed.tableName;
      columnNames = parsed.columns.map(column => column.name);
      firstColumn = parsed.columns[0] ?? null;
    } catch (error) {
      issues.push(`DDL 解析失败：${error instanceof Error ? error.message : String(error)}`);
    }
    if (!/^\s*CREATE\s+TABLE\b/i.test(text)) issues.push('DDL 必须以 CREATE TABLE 开头。');
    if (!tableName) issues.push('未解析到表名。');
    if (columnNames.length === 0) {
      issues.push('DDL 中未解析到列定义。');
    } else if (!firstColumn
      || firstColumn.name.toLowerCase() !== 'row_id'
      || String(firstColumn.declaredType ?? '').toUpperCase() !== 'INTEGER'
      || !firstColumn.isPrimaryKey) {
      issues.push('首列必须是 row_id INTEGER PRIMARY KEY。');
    }
    if (sheetKey) {
      const sheet = this.draft?.database[sheetKey];
      if (isTableSheet(sheet) && columnNames.length > 0) {
        const expected = businessHeaders(sheet).length + 1;
        if (columnNames.length !== expected) {
          issues.push(`DDL 列数（${columnNames.length}）与表头列数（${expected}）不一致。`);
        }
      }
    }
    return { valid: issues.length === 0, empty: false, tableName, columnNames, issues };
  }

  updateUpdateConfig(sheetKey: string, patch: Partial<SheetUpdateConfig>): boolean {
    return this.runMutation(draft => {
      const sheet = this.requireSheet(draft.database, sheetKey);
      const current = sheet.updateConfig && typeof sheet.updateConfig === 'object'
        ? sheet.updateConfig
        : ({ ...DEFAULT_UPDATE_CONFIG } as SheetUpdateConfig);
      const clean = stripUndefinedEntries(patch as Record<string, unknown>);
      const next = { ...current, ...deepClone(clean) } as SheetUpdateConfig;
      if (!Object.prototype.hasOwnProperty.call(clean, 'uiSentinel')) next.uiSentinel = -1;
      sheet.updateConfig = next;
      return true;
    }).changed;
  }

  updateExportConfig(sheetKey: string, patch: Partial<SheetExportConfig>): boolean {
    return this.runMutation(draft => {
      const sheet = this.requireSheet(draft.database, sheetKey);
      const base = sheet.exportConfig && typeof sheet.exportConfig === 'object'
        ? sheet.exportConfig
        : createDefaultExportConfig(String(sheet.name || sheetKey));
      const clean = stripUndefinedEntries(patch as Record<string, unknown>);
      sheet.exportConfig = deepMerge(base, deepClone(clean)) as SheetExportConfig;
      return true;
    }).changed;
  }

  // ── Import / export ───────────────────────────────────────────────────────

  exportJson(sheetKey?: string | null, options: { pretty?: boolean } = {}): string {
    const draft = this.requireDraft();
    const indent = options.pretty === false ? 0 : 2;
    if (!sheetKey) return JSON.stringify(draft.database, null, indent);
    const sheet = this.requireSheet(draft.database, sheetKey);
    const payload: VisualizerSheetJson = { sheetKey, sheet };
    return JSON.stringify(payload, null, indent);
  }

  importJson(text: string, options: VisualizerJsonImportOptions = {}): VisualizerImportResult {
    if (!this.draft) return { ok: false, error: '可视化编辑器尚未载入表格数据。', importedSheetKeys: [] };
    const source = String(text ?? '').replace(/^\uFEFF/, '').trim();
    if (!source) return { ok: false, error: 'JSON 内容为空。', importedSheetKeys: [] };
    let parsed: unknown;
    try {
      parsed = JSON.parse(source);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { ok: false, error: `JSON 解析失败：${message}`, importedSheetKeys: [] };
    }

    if (isTableSheet(parsed)) {
      const key = String(options.targetSheetKey ?? '').trim()
        || (parsed.uid && parsed.uid.startsWith(SHEET_KEY_PREFIX) ? parsed.uid : this.allocateSheetKey(String(parsed.name || 'imported'), this.draft.database));
      return this.importSingleSheet(key, parsed);
    }
    if (isPlainObject(parsed) && typeof parsed.sheetKey === 'string' && isTableSheet(parsed.sheet)) {
      const key = String(options.targetSheetKey ?? parsed.sheetKey).trim();
      return this.importSingleSheet(key, parsed.sheet);
    }
    if (isPlainObject(parsed) && this.looksLikeDatabase(parsed)) {
      const sheetKeys = Object.keys(parsed).filter(key => key.startsWith(SHEET_KEY_PREFIX));
      for (const key of sheetKeys) {
        if (!isTableSheet(parsed[key])) {
          return { ok: false, error: `表「${key}」数据结构无效。`, importedSheetKeys: [] };
        }
      }
      if (sheetKeys.length === 0 && !isTableMate(parsed.mate)) {
        return { ok: false, error: '无法识别的 JSON 数据结构。', importedSheetKeys: [] };
      }
      return this.importDatabase(options.mode === 'merge' ? 'merge' : 'replace', parsed);
    }
    return { ok: false, error: '无法识别的 JSON 数据结构。', importedSheetKeys: [] };
  }

  private looksLikeDatabase(record: Record<string, unknown>): boolean {
    if (record.mate !== undefined) return true;
    return Object.keys(record).some(key => key.startsWith(SHEET_KEY_PREFIX));
  }

  private importSingleSheet(sheetKey: string, sheet: TableSheet): VisualizerImportResult {
    const key = String(sheetKey ?? '').trim();
    if (!key.startsWith(SHEET_KEY_PREFIX)) {
      return { ok: false, error: `表键必须以 ${SHEET_KEY_PREFIX} 开头。`, importedSheetKeys: [] };
    }
    const imported = deepClone(sheet) as TableSheet;
    imported.uid = key;
    const validationError = validateImportedSheet(imported);
    if (validationError) return { ok: false, error: validationError, importedSheetKeys: [] };
    this.runMutation(draft => {
      const order = listValidSheetKeys(draft.database, draft.sheetOrder);
      const existing = draft.database[key];
      if (key in draft.database && isTableSheet(existing)) {
        imported.orderNo = existing.orderNo;
        draft.database[key] = imported;
      } else {
        draft.database[key] = imported;
        order.push(key);
        applyOrderNumbers(draft.database, order);
        draft.sheetOrder = order;
        draft.selectedSheetKey = key;
      }
      draft.deletedSheetKeys = draft.deletedSheetKeys.filter(item => item !== key);
      return true;
    });
    return { ok: true, importedSheetKeys: [key], importedRowCount: readDataRows(imported).length };
  }

  private importDatabase(mode: 'replace' | 'merge', parsed: Record<string, unknown>): VisualizerImportResult {
    const normalized = normalizeDatabase(parsed);
    for (const key of normalized.sheetOrder) {
      const validationError = validateImportedSheet(normalized.database[key] as TableSheet);
      if (validationError) return { ok: false, error: `表「${key}」${validationError}`, importedSheetKeys: [] };
    }
    const importedRowCount = normalized.sheetOrder.reduce((total, key) => (
      total + readDataRows(normalized.database[key] as TableSheet).length
    ), 0);
    this.runMutation(draft => {
      if (mode === 'replace') {
        const importedKeys = new Set(normalized.sheetOrder);
        const baselineKeys = this.baselineDatabase
          ? listValidSheetKeys(this.baselineDatabase, this.baselineOrder)
          : [];
        draft.database = normalized.database;
        draft.sheetOrder = [...normalized.sheetOrder];
        draft.deletedSheetKeys = baselineKeys.filter(key => !importedKeys.has(key));
        if (!draft.selectedSheetKey || !draft.sheetOrder.includes(draft.selectedSheetKey)) {
          draft.selectedSheetKey = draft.sheetOrder[0] ?? null;
        }
        return true;
      }
      for (const sheetKey of normalized.sheetOrder) {
        const importedSheet = normalized.database[sheetKey] as TableSheet;
        const existing = draft.database[sheetKey];
        const copy = deepClone(importedSheet);
        if (isTableSheet(existing)) {
          copy.orderNo = existing.orderNo;
          draft.database[sheetKey] = copy;
        } else {
          const order = listValidSheetKeys(draft.database, draft.sheetOrder);
          draft.database[sheetKey] = copy;
          order.push(sheetKey);
          applyOrderNumbers(draft.database, order);
          draft.sheetOrder = order;
        }
        draft.deletedSheetKeys = draft.deletedSheetKeys.filter(key => key !== sheetKey);
      }
      return true;
    });
    return { ok: true, importedSheetKeys: [...normalized.sheetOrder], importedRowCount };
  }

  private buildExportData(sheetKey: string, options: { includeRowId?: boolean; columns?: readonly string[] }): {
    headers: string[];
    data: string[][];
  } {
    const draft = this.requireDraft();
    const sheet = this.requireSheet(draft.database, sheetKey);
    const allHeaders = businessHeaders(sheet);
    let columnIndices = allHeaders.map((_, index) => index);
    if (options.columns) {
      const seen = new Set<number>();
      columnIndices = [];
      for (const column of options.columns) {
        const index = allHeaders.indexOf(String(column).trim());
        if (index >= 0 && !seen.has(index)) {
          seen.add(index);
          columnIndices.push(index);
        }
      }
    }
    const includeRowId = options.includeRowId === true;
    const headers = [
      ...(includeRowId ? ['row_id'] : []),
      ...columnIndices.map(index => allHeaders[index]),
    ];
    const data = readDataRows(sheet).map(row => [
      ...(includeRowId ? [cellToText(row?.[0])] : []),
      ...columnIndices.map(index => cellToText(row?.[index + 1])),
    ]);
    return { headers, data };
  }

  exportCsv(sheetKey: string, options: VisualizerCsvExportOptions = {}): string {
    const { headers, data } = this.buildExportData(sheetKey, options);
    const matrix = options.includeHeader === false ? data : [headers, ...data];
    return formatCsv(matrix, { lineEnding: options.lineEnding });
  }

  exportMarkdown(sheetKey: string, options: VisualizerMarkdownExportOptions = {}): string {
    const { headers, data } = this.buildExportData(sheetKey, options);
    return formatMarkdownTable([headers, ...data]);
  }

  importCsv(sheetKey: string, text: string, options: VisualizerGridImportOptions = {}): VisualizerImportResult {
    if (!this.draft) return { ok: false, error: '可视化编辑器尚未载入表格数据。', importedSheetKeys: [] };
    if (!String(text ?? '').replace(/^\uFEFF/, '').trim()) {
      return { ok: false, error: 'CSV 内容为空。', importedSheetKeys: [] };
    }
    return this.importGrid(sheetKey, parseCsv(text), options);
  }

  importMarkdown(sheetKey: string, text: string, options: VisualizerGridImportOptions = {}): VisualizerImportResult {
    if (!this.draft) return { ok: false, error: '可视化编辑器尚未载入表格数据。', importedSheetKeys: [] };
    const grid = parseMarkdownTable(text);
    if (grid.length === 0) return { ok: false, error: 'Markdown 表格为空。', importedSheetKeys: [] };
    return this.importGrid(sheetKey, grid, { ...options, hasHeader: true });
  }

  private importGrid(sheetKey: string, grid: string[][], options: VisualizerGridImportOptions = {}): VisualizerImportResult {
    const draft = this.draft;
    if (!draft) return { ok: false, error: '可视化编辑器尚未载入表格数据。', importedSheetKeys: [] };
    const sheetCheck = draft.database[sheetKey];
    if (!sheetKey.startsWith(SHEET_KEY_PREFIX) || !isTableSheet(sheetCheck)) {
      return { ok: false, error: `表格「${sheetKey || '(空)'}」不存在。`, importedSheetKeys: [] };
    }
    const rowsGrid = grid.filter(row => Array.isArray(row));
    if (rowsGrid.length === 0) return { ok: false, error: '导入内容为空。', importedSheetKeys: [] };

    const mode = options.mode === 'append' ? 'append' : 'replace';
    const hasHeader = options.hasHeader !== false;
    const headerRow = hasHeader ? rowsGrid[0].map(cell => String(cell ?? '')) : null;
    const dataRows = hasHeader ? rowsGrid.slice(1) : rowsGrid;
    const importedHasRowId = !!headerRow && String(headerRow[0] ?? '').trim().toLowerCase() === 'row_id';
    const dataColumnOffset = importedHasRowId ? 1 : 0;
    const adoptHeaders = options.adoptHeaders === true && !!headerRow;
    let importedRowCount = 0;

    try {
      this.runMutation(current => {
        const sheet = this.requireSheet(current.database, sheetKey);
        const content = ensureSheetContent(sheet);
        const existingHeaders = businessHeaders(sheet);
        const usedIds = mode === 'append' ? this.collectRowIds(sheet) : new Set<string>();

        const allocateRowId = (rawRow: readonly string[]): string => {
          const proposed = importedHasRowId ? String(rawRow[0] ?? '').trim() : '';
          const rowId = proposed && !usedIds.has(proposed) ? proposed : this.createTempRowId(usedIds);
          usedIds.add(rowId);
          return rowId;
        };

        let targetHeaders: string[];
        let mapping: number[];
        let existingRowsRemapped: TableRow[] = [];

        if (adoptHeaders) {
          const rawTargetHeaders = importedHasRowId ? headerRow!.slice(1) : headerRow!;
          targetHeaders = rawTargetHeaders.map((cell, index) => String(cell ?? '').trim() || `列${index + 1}`);
          const seen = new Set<string>();
          for (const header of targetHeaders) {
            const canonical = canonicalizeName(header);
            if (canonical === 'row_id') throw new Error('导入表头不能使用保留列名 row_id。');
            if (seen.has(canonical)) throw new Error(`导入表头存在重复列名「${header}」。`);
            seen.add(canonical);
          }
          mapping = targetHeaders.map((_, index) => dataColumnOffset + index);
          if (mode === 'append') {
            const oldHeaders = existingHeaders;
            existingRowsRemapped = readDataRows(sheet).map(row => {
              const nextRow: TableRow = [String(row?.[0] ?? '')];
              targetHeaders.forEach(header => {
                const oldIndex = oldHeaders.indexOf(header);
                nextRow.push(oldIndex >= 0 ? normalizeCellValue(row?.[oldIndex + 1] as TableCellValue | undefined) : '');
              });
              return nextRow;
            });
          }
          content[0] = ['row_id', ...targetHeaders];
          syncDdlHeadersForAdopt(sheet, existingHeaders, targetHeaders);
        } else {
          targetHeaders = existingHeaders;
          const csvHeaderNames = headerRow
            ? headerRow.slice(dataColumnOffset).map(cell => String(cell ?? '').trim())
            : [];
          if (csvHeaderNames.length === 0) {
            mapping = targetHeaders.map((_, index) => dataColumnOffset + index);
          } else {
            const byName = targetHeaders.map(() => -1);
            const usedCsvColumns = new Set<number>();
            targetHeaders.forEach((header, targetIndex) => {
              const csvIndex = csvHeaderNames.findIndex((name, index) => name === header && !usedCsvColumns.has(index));
              if (csvIndex >= 0) {
                usedCsvColumns.add(csvIndex);
                byName[targetIndex] = csvIndex;
              }
            });
            const freeCsvColumns = csvHeaderNames
              .map((_, index) => index)
              .filter(index => !usedCsvColumns.has(index));
            let freeCursor = 0;
            mapping = byName.map(csvIndex => {
              if (csvIndex >= 0) return dataColumnOffset + csvIndex;
              if (freeCursor < freeCsvColumns.length) {
                const fallback = freeCsvColumns[freeCursor];
                freeCursor += 1;
                return dataColumnOffset + fallback;
              }
              return -1;
            });
          }
        }

        const newRows: TableRow[] = dataRows.map(rawRow => {
          const row: TableRow = new Array(targetHeaders.length + 1).fill('');
          row[0] = allocateRowId(rawRow);
          for (let columnIndex = 0; columnIndex < targetHeaders.length; columnIndex += 1) {
            const csvColumn = mapping[columnIndex];
            row[columnIndex + 1] = csvColumn >= 0 && csvColumn < rawRow.length
              ? normalizeCellValue(rawRow[csvColumn] as TableCellValue | undefined)
              : '';
          }
          return row;
        });

        if (mode === 'replace') {
          content.length = 1;
          content.push(...newRows);
        } else if (adoptHeaders) {
          content.length = 1;
          content.push(...existingRowsRemapped, ...newRows);
        } else {
          content.push(...newRows);
        }
        importedRowCount = newRows.length;
        return true;
      });
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
        importedSheetKeys: [],
      };
    }
    return { ok: true, importedSheetKeys: [sheetKey], importedRowCount };
  }
}




