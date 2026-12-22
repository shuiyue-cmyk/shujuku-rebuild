/**
 * Pure immutable CRUD operations on `TableDatabase`.
 *
 * Every operation returns a new database value; input sheets/content are never
 * mutated. Row widths always stay aligned with the sheet header and row IDs are
 * allocated through the stable monotonic allocator.
 */
import { ROW_ID_COLUMN } from '../../core/constants';
import {
  isTableSheet,
  type RowPatch,
  type TableCellValue,
  type TableDatabase,
  type TableDiff,
  type TableRow,
  type TableSheet,
  type TableSheetDiff,
} from '../../core/types/table';
import { deepClone } from '../../core/utils/json';
import { RowIdAllocator } from './row-id-allocator';
import {
  normalizeCellValue,
  normalizeHeaderRow,
  normalizeSheet,
} from './row-normalizer';
import {
  allocateStableSheetKeys,
  buildStableSheetKeyCandidate,
} from './sheet-identity';

export type RowInput = TableRow | Record<string, TableCellValue | number | boolean | undefined>;

export interface InsertRowOptions {
  rowId?: TableCellValue | string | number;
  /** 1-based content index; defaults to append after the last row. */
  index?: number;
}

export interface UpsertRowOptions {
  rowId?: TableCellValue | string | number;
}

export interface AddSheetOptions {
  sheetKey?: string;
  orderNo?: number;
}

export type CheckpointValidationIssueType =
  | 'checkpoint_not_object'
  | 'invalid_checkpoint_kind'
  | 'invalid_created_at'
  | 'invalid_data'
  | 'missing_sheet'
  | 'invalid_sheet_key'
  | 'sheet_key_mismatch'
  | 'invalid_sheet'
  | 'invalid_content'
  | 'invalid_header'
  | 'invalid_row'
  | 'row_width_mismatch'
  | 'empty_row_id'
  | 'duplicate_row_id';

export interface CheckpointValidationIssue {
  type: CheckpointValidationIssueType;
  sheetKey?: string;
  rowIndex?: number;
  rowId?: string;
}

export interface CheckpointValidationResult {
  valid: boolean;
  issues: CheckpointValidationIssue[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasOwn(record: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

function valuesEqual(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (typeof left === 'number' && typeof right === 'number' && Number.isNaN(left) && Number.isNaN(right)) return true;
  if (left === null || right === null || typeof left !== 'object' || typeof right !== 'object') return false;
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
    return left.every((item, index) => valuesEqual(item, right[index]));
  }
  const leftRecord = left as Record<string, unknown>;
  const rightRecord = right as Record<string, unknown>;
  const leftKeys = Object.keys(leftRecord).filter(key => leftRecord[key] !== undefined);
  const rightKeys = Object.keys(rightRecord).filter(key => rightRecord[key] !== undefined);
  if (leftKeys.length !== rightKeys.length) return false;
  return leftKeys.every(key => hasOwn(rightRecord, key) && valuesEqual(leftRecord[key], rightRecord[key]));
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

function getSheet(database: TableDatabase, sheetKey: string): TableSheet {
  const sheet = (database as Record<string, unknown>)[sheetKey];
  if (!isRecord(sheet)) throw new Error(`表不存在：${sheetKey}`);
  return sheet as unknown as TableSheet;
}

function withSheet(database: TableDatabase, sheetKey: string, sheet: TableSheet): TableDatabase {
  return { ...database, [sheetKey]: sheet } as TableDatabase;
}

function ensureHeader(sheet: TableSheet): TableRow {
  const content = Array.isArray(sheet.content) ? sheet.content : [];
  const headerResult = normalizeHeaderRow(content[0]);
  const header = headerResult.header;
  if (headerResult.prependedIdentity) {
    for (let index = 1; index < content.length; index += 1) {
      const row = content[index];
      if (Array.isArray(row)) row.unshift(null);
    }
  }
  sheet.content = [header, ...content.slice(1).filter((row): row is TableRow => Array.isArray(row))];
  return header;
}

function readRecordValue(record: Record<string, unknown>, header: TableRow, index: number): unknown {
  const name = String(header[index] ?? '').trim();
  if (name && hasOwn(record, name)) return record[name];
  if (!name) return undefined;
  for (const key of Object.keys(record)) {
    if (key.trim().toLocaleLowerCase('en-US') === name.toLocaleLowerCase('en-US')) return record[key];
  }
  return undefined;
}

function buildRowCells(
  header: TableRow,
  input: RowInput,
  rowId: string | null,
  baseRow?: TableRow,
): TableRow {
  const width = Math.max(1, header.length);
  const cells: TableRow = new Array(width).fill(null);
  if (baseRow) {
    for (let index = 0; index < width; index += 1) {
      cells[index] = index < baseRow.length ? normalizeCellValue(baseRow[index]) : null;
    }
  }
  if (Array.isArray(input)) {
    for (let index = 0; index < width; index += 1) {
      cells[index] = index < input.length ? normalizeCellValue(input[index]) : (baseRow ? cells[index] : null);
    }
    if (rowId) cells[0] = rowId;
    return cells;
  }
  const record = isRecord(input) ? input : {};
  if (hasOwn(record, ROW_ID_COLUMN)) {
    const explicit = normalizeCellValue(record[ROW_ID_COLUMN]);
    cells[0] = rowId ?? explicit;
  } else if (rowId) {
    cells[0] = rowId;
  }
  for (let index = 1; index < width; index += 1) {
    const value = readRecordValue(record, header, index);
    if (value !== undefined) cells[index] = normalizeCellValue(value);
  }
  if (rowId) cells[0] = rowId;
  return cells;
}

function readInputRowId(input: RowInput): string | null {
  if (Array.isArray(input)) return normalizeCellValue(input[0]);
  if (isRecord(input) && hasOwn(input, ROW_ID_COLUMN)) return normalizeCellValue(input[ROW_ID_COLUMN]);
  return null;
}

function findRowIndex(content: TableRow[], rowId: string): number {
  for (let index = 1; index < content.length; index += 1) {
    const row = content[index];
    if (Array.isArray(row) && String(row[0] ?? '').trim() === rowId) return index;
  }
  return -1;
}

export function insertRow(
  database: TableDatabase,
  sheetKey: string,
  input: RowInput,
  options: InsertRowOptions = {},
): TableDatabase {
  const sheet = cloneSheet(getSheet(database, sheetKey));
  const header = ensureHeader(sheet);
  const content = sheet.content;
  const explicitRowId = options.rowId !== undefined ? normalizeCellValue(options.rowId) : readInputRowId(input);
  const allocator = new RowIdAllocator(content, { skipHeader: true });
  const rowId = allocator.ensure(explicitRowId);
  if (findRowIndex(content, rowId) >= 0) throw new Error(`row_id 已存在：${sheetKey}/${rowId}`);
  const cells = buildRowCells(header, input, rowId);
  const insertAt = Number.isInteger(options.index)
    ? Math.max(1, Math.min(content.length, Math.trunc(Number(options.index))))
    : content.length;
  content.splice(insertAt, 0, cells);
  return withSheet(database, sheetKey, sheet);
}

export function updateRow(
  database: TableDatabase,
  sheetKey: string,
  rowId: string,
  patch: RowInput,
): TableDatabase {
  const sheet = cloneSheet(getSheet(database, sheetKey));
  const header = ensureHeader(sheet);
  const content = sheet.content;
  const targetId = String(rowId ?? '').trim();
  if (!targetId) throw new Error('updateRow 需要 row_id');
  const rowIndex = findRowIndex(content, targetId);
  if (rowIndex < 0) throw new Error(`行不存在：${sheetKey}/${targetId}`);
  const existing = content[rowIndex];
  const cells = buildRowCells(header, patch, targetId, Array.isArray(patch) ? undefined : existing);
  cells[0] = targetId;
  content[rowIndex] = cells;
  return withSheet(database, sheetKey, sheet);
}

export function deleteRow(database: TableDatabase, sheetKey: string, rowId: string): TableDatabase {
  const sheet = cloneSheet(getSheet(database, sheetKey));
  const header = ensureHeader(sheet);
  void header;
  const content = sheet.content;
  const targetId = String(rowId ?? '').trim();
  const nextContent = content.filter((row, index) => {
    if (index === 0 || !Array.isArray(row)) return true;
    return String(row[0] ?? '').trim() !== targetId;
  });
  if (nextContent.length === content.length) return database;
  sheet.content = nextContent;
  return withSheet(database, sheetKey, sheet);
}

export function upsertRow(
  database: TableDatabase,
  sheetKey: string,
  input: RowInput,
  options: UpsertRowOptions = {},
): TableDatabase {
  const sheet = cloneSheet(getSheet(database, sheetKey));
  const header = ensureHeader(sheet);
  const content = sheet.content;
  const explicitRowId = options.rowId !== undefined ? normalizeCellValue(options.rowId) : readInputRowId(input);
  const existingIndex = explicitRowId ? findRowIndex(content, explicitRowId) : -1;
  if (existingIndex >= 0 && explicitRowId) {
    const cells = buildRowCells(header, input, explicitRowId);
    cells[0] = explicitRowId;
    content[existingIndex] = cells;
    return withSheet(database, sheetKey, sheet);
  }
  const allocator = new RowIdAllocator(content, { skipHeader: true });
  const rowId = allocator.ensure(explicitRowId);
  const cells = buildRowCells(header, input, rowId);
  cells[0] = rowId;
  content.push(cells);
  return withSheet(database, sheetKey, sheet);
}

function nextOrderNo(database: TableDatabase): number {
  let max = -1;
  for (const [sheetKey, value] of Object.entries(database)) {
    if (!sheetKey.startsWith('sheet_') || !isRecord(value)) continue;
    const orderNo = Number(value.orderNo);
    if (Number.isFinite(orderNo)) max = Math.max(max, orderNo);
  }
  return max + 1;
}

function allocateSheetKey(database: TableDatabase, sheet: TableSheet): string {
  const direct = buildStableSheetKeyCandidate(sheet.name);
  if (direct && !hasOwn(database, direct)) return direct;
  const reserved = Object.keys(database)
    .filter(key => key.startsWith('sheet_'))
    .map(sheetKey => ({ canonicalName: '', sheetKey }));
  const allocation = allocateStableSheetKeys([sheet.name], { existing: reserved });
  const key = allocation.keys[0];
  if (!key) throw new Error('无法为新表生成 sheetKey：表名为空');
  if (hasOwn(database, key)) throw new Error(`sheetKey 已存在：${key}`);
  return key;
}

export function addSheet(
  database: TableDatabase,
  sheet: TableSheet,
  options: AddSheetOptions = {},
): TableDatabase {
  if (!isRecord(sheet)) throw new Error('addSheet 需要有效的表对象');
  let sheetKey = options.sheetKey;
  if (sheetKey !== undefined) {
    if (typeof sheetKey !== 'string' || !sheetKey.startsWith('sheet_')) throw new Error(`非法 sheetKey：${String(sheetKey)}`);
    if (hasOwn(database, sheetKey)) throw new Error(`sheetKey 已存在：${sheetKey}`);
  } else {
    sheetKey = allocateSheetKey(database, sheet);
  }
  const normalized = normalizeSheet(
    {
      ...deepClone(sheet),
      uid: typeof sheet.uid === 'string' && sheet.uid ? sheet.uid : sheetKey,
      name: typeof sheet.name === 'string' && sheet.name.trim() ? sheet.name : sheetKey,
      orderNo: options.orderNo !== undefined
        ? options.orderNo
        : (Number.isFinite(sheet.orderNo) ? sheet.orderNo : nextOrderNo(database)),
      content: Array.isArray(sheet.content) ? deepClone(sheet.content) : [[ROW_ID_COLUMN]],
    } as TableSheet,
    sheetKey,
    { autoNumber: 'off' },
  ).sheet;
  return withSheet(database, sheetKey, normalized);
}

export function removeSheet(database: TableDatabase, sheetKey: string): TableDatabase {
  if (!hasOwn(database, sheetKey) || !isRecord((database as Record<string, unknown>)[sheetKey])) {
    throw new Error(`表不存在：${sheetKey}`);
  }
  const next: Record<string, unknown> = { ...(database as Record<string, unknown>) };
  delete next[sheetKey];
  return next as TableDatabase;
}

export function renameSheet(database: TableDatabase, sheetKey: string, newName: string): TableDatabase {
  const name = String(newName ?? '').trim();
  if (!name) throw new Error('表名不能为空');
  const sheet = cloneSheet(getSheet(database, sheetKey));
  sheet.name = name;
  return withSheet(database, sheetKey, sheet);
}

function collectMetaChanges(
  previous: TableSheet,
  next: TableSheet,
): TableSheetDiff['metaChanged'] | undefined {
  const fields = ['name', 'orderNo', 'updateConfig', 'exportConfig', 'sourceData'] as const;
  const changed: Record<string, unknown> = {};
  for (const field of fields) {
    if (valuesEqual(previous[field], next[field])) continue;
    changed[field] = deepClone(next[field]);
  }
  return Object.keys(changed).length > 0 ? (changed as TableSheetDiff['metaChanged']) : undefined;
}

function canDiffRows(previous: TableSheet, next: TableSheet): boolean {
  if (previous.uid !== next.uid) return false;
  const prevHeader = previous.content?.[0];
  const nextHeader = next.content?.[0];
  if (!Array.isArray(prevHeader) || !Array.isArray(nextHeader) || prevHeader.length !== nextHeader.length) return false;
  if (prevHeader[0] !== ROW_ID_COLUMN || nextHeader[0] !== ROW_ID_COLUMN) return false;
  if (!valuesEqual(prevHeader, nextHeader)) return false;
  return true;
}

function indexRows(content: TableRow[]): Map<string, TableRow> | null {
  const map = new Map<string, TableRow>();
  for (let index = 1; index < content.length; index += 1) {
    const row = content[index];
    if (!Array.isArray(row) || row.length !== content[0].length) return null;
    const rowId = String(row[0] ?? '').trim();
    if (!rowId || rowId !== row[0] || map.has(rowId)) return null;
    map.set(rowId, row);
  }
  return map;
}

function diffSheet(sheetKey: string, previous: TableSheet, next: TableSheet): TableSheetDiff | null {
  const metaChanged = collectMetaChanges(previous, next);
  const structureChanged = !canDiffRows(previous, next);
  const patches: RowPatch[] = [];
  if (!structureChanged) {
    const prevRows = indexRows(previous.content);
    const nextRows = indexRows(next.content);
    if (!prevRows || !nextRows) {
      return {
        sheetKey,
        status: 'changed',
        patches: [],
        ...(metaChanged ? { metaChanged } : {}),
        structureChanged: true,
      };
    }
    for (const [rowId, row] of nextRows) {
      const prevRow = prevRows.get(rowId);
      if (!prevRow || !valuesEqual(prevRow, row)) {
        patches.push({ kind: 'row_upsert', sheetKey, rowId, cells: deepClone(row) });
      }
    }
    for (const rowId of prevRows.keys()) {
      if (!nextRows.has(rowId)) patches.push({ kind: 'row_delete', sheetKey, rowId });
    }
  }
  if (!structureChanged && patches.length === 0 && !metaChanged) return null;
  return {
    sheetKey,
    status: 'changed',
    patches,
    ...(metaChanged ? { metaChanged } : {}),
    ...(structureChanged ? { structureChanged: true } : {}),
  };
}

export function diffDatabases(
  previous: TableDatabase | null | undefined,
  next: TableDatabase | null | undefined,
): TableDiff {
  const prev = (previous && typeof previous === 'object' ? previous : {}) as Record<string, unknown>;
  const nxt = (next && typeof next === 'object' ? next : {}) as Record<string, unknown>;
  const prevKeys = Object.keys(prev).filter(key => key.startsWith('sheet_') && isRecord(prev[key]));
  const nextKeys = Object.keys(nxt).filter(key => key.startsWith('sheet_') && isRecord(nxt[key]));
  const prevSet = new Set(prevKeys);
  const nextSet = new Set(nextKeys);
  const sheets: TableSheetDiff[] = [];
  const changedSheetKeys: string[] = [];
  const addedSheetKeys: string[] = [];
  const removedSheetKeys: string[] = [];

  for (const sheetKey of nextKeys) {
    if (!prevSet.has(sheetKey)) {
      addedSheetKeys.push(sheetKey);
      sheets.push({ sheetKey, status: 'added', patches: [], structureChanged: true });
    }
  }
  for (const sheetKey of prevKeys) {
    if (!nextSet.has(sheetKey)) {
      removedSheetKeys.push(sheetKey);
      sheets.push({ sheetKey, status: 'removed', patches: [], structureChanged: true });
    }
  }
  for (const sheetKey of prevKeys) {
    if (!nextSet.has(sheetKey)) continue;
    const previousSheet = prev[sheetKey] as TableSheet;
    const nextSheet = nxt[sheetKey] as TableSheet;
    const diff = diffSheet(sheetKey, previousSheet, nextSheet);
    if (!diff) continue;
    changedSheetKeys.push(sheetKey);
    sheets.push(diff);
  }
  return {
    sheets,
    changedSheetKeys,
    addedSheetKeys,
    removedSheetKeys,
    hasChanges: sheets.length > 0,
  };
}

function addIssue(
  issues: CheckpointValidationIssue[],
  type: CheckpointValidationIssueType,
  details: Omit<CheckpointValidationIssue, 'type'> = {},
): void {
  issues.push({ type, ...details });
}

function validateSheetValue(
  sheet: unknown,
  sheetKey: string,
  issues: CheckpointValidationIssue[],
): void {
  if (!sheetKey.startsWith('sheet_')) {
    addIssue(issues, 'invalid_sheet_key', { sheetKey });
    return;
  }
  if (!isRecord(sheet)) {
    addIssue(issues, 'invalid_sheet', { sheetKey });
    return;
  }
  const content = sheet.content;
  if (!Array.isArray(content)) {
    addIssue(issues, 'invalid_content', { sheetKey });
    return;
  }
  const header = content[0];
  if (!Array.isArray(header) || header.length === 0 || header[0] !== ROW_ID_COLUMN) {
    addIssue(issues, 'invalid_header', { sheetKey, rowIndex: 0 });
    return;
  }
  const seen = new Set<string>();
  for (let rowIndex = 1; rowIndex < content.length; rowIndex += 1) {
    const row = content[rowIndex];
    if (!Array.isArray(row)) {
      addIssue(issues, 'invalid_row', { sheetKey, rowIndex });
      continue;
    }
    const rawRowId = row[0];
    if (rawRowId === null || rawRowId === undefined || String(rawRowId).trim() === '') {
      addIssue(issues, 'empty_row_id', { sheetKey, rowIndex });
      continue;
    }
    const rowId = String(rawRowId).trim();
    if (row.length !== header.length) {
      addIssue(issues, 'row_width_mismatch', { sheetKey, rowIndex, rowId });
    }
    if (seen.has(rowId)) {
      addIssue(issues, 'duplicate_row_id', { sheetKey, rowIndex, rowId });
      continue;
    }
    seen.add(rowId);
  }
}

function validateDataValue(data: unknown, issues: CheckpointValidationIssue[]): void {
  if (!isRecord(data)) {
    addIssue(issues, 'invalid_data');
    return;
  }
  const sheets = Object.entries(data).filter(([key]) => key.startsWith('sheet_'));
  if (sheets.length === 0) {
    addIssue(issues, 'missing_sheet');
    return;
  }
  for (const [sheetKey, sheet] of sheets) validateSheetValue(sheet, sheetKey, issues);
}

/** Validates a V2 full/sheet checkpoint or a raw database snapshot. */
export function validateCheckpoint(checkpoint: unknown): CheckpointValidationResult {
  const issues: CheckpointValidationIssue[] = [];
  if (!isRecord(checkpoint)) {
    addIssue(issues, 'checkpoint_not_object');
    return { valid: false, issues };
  }
  const kind = checkpoint.kind;
  if (kind === undefined && (hasOwn(checkpoint, 'mate') || Object.keys(checkpoint).some(key => key.startsWith('sheet_')))) {
    validateDataValue(checkpoint, issues);
    return { valid: issues.length === 0, issues };
  }
  if (kind !== 'full' && kind !== 'sheet_full') {
    addIssue(issues, 'invalid_checkpoint_kind');
    return { valid: false, issues };
  }
  if (!Number.isFinite(checkpoint.createdAt) || Number(checkpoint.createdAt) < 0) {
    addIssue(issues, 'invalid_created_at');
  }
  if (kind === 'full') {
    validateDataValue(checkpoint.data, issues);
  } else {
    const sheetKey = typeof checkpoint.sheetKey === 'string' ? checkpoint.sheetKey : '';
    if (!sheetKey.startsWith('sheet_')) {
      addIssue(issues, 'invalid_sheet_key', { sheetKey });
    } else {
      validateSheetValue(checkpoint.data, sheetKey, issues);
    }
  }
  return { valid: issues.length === 0, issues };
}

export function isCanonicalSheet(sheet: unknown): sheet is TableSheet {
  return isTableSheet(sheet) && validateCheckpoint({ kind: 'sheet_full', createdAt: 0, sheetKey: 'sheet_check', data: sheet }).valid;
}
