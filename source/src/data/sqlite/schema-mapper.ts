/**
 * Sheet <-> SQLite schema mapping.
 *
 * Physical table and column names are deterministic functions of the persisted
 * display names so that hydrate, SQL normalization and export always agree.
 * Persisted headers and `row_id` stay in their source column positions.
 */
import { pinyin } from 'pinyin-pro';
import { isTableSheet, type SqlValue, type TableCellValue, type TableRow, type TableSheet, type TableDatabase, type TableSqlBindValue } from '../../core/types/table';
import { isStandaloneCreateTableDdl, parseDdlColumns, quoteSqlIdent, type DdlColumn } from '../../core/utils/sql-utils';
import { normalizeConstrainedValue, normalizeSqlStructure } from './sql-normalizer';

const MAX_IDENTIFIER_LENGTH = 48;
const RESERVED_TABLE_PREFIXES = ['sqlite_', '_acu_'];

export type SheetDdlSource = 'authored' | 'fallback_missing' | 'fallback_invalid';

export interface SheetColumnMapping {
  /** Index in the persisted `content` rows (`0` is always `row_id`). */
  sourceIndex: number;
  displayName: string;
  sqlName: string;
  declaredType: string | null;
  isRowId: boolean;
  /** Primary key / NOT NULL without DEFAULT: every insert row must supply a value. */
  required: boolean;
  hasDefault: boolean;
}

export interface SheetSqlMapping {
  sheetKey: string;
  uid: string;
  name: string;
  tableName: string;
  /** Effective header row aligned with `sourceWidth`. */
  headers: TableRow;
  sourceWidth: number;
  /** Physical columns in DDL order; the first entry is always `row_id`. */
  columns: readonly SheetColumnMapping[];
  ddl: string;
  ddlSource: SheetDdlSource;
  diagnostics: readonly string[];
  /** Raw table-level aliases (display name, uid, sheetKey, authored DDL name, declared aliases). */
  tableAliases: readonly string[];
  /** Physical column name -> raw aliases (header, DDL comment, declared names, pinyin slug). */
  columnAliases: Readonly<Record<string, readonly string[]>>;
}

export interface SheetMappingOptions {
  sheetKey?: string;
  /** Override the algorithm-derived physical table name (e.g. a stored metadata name). */
  tableName?: string;
  /** Ignore `sourceData.ddl` and build the all-TEXT fallback schema (runtime DDL retry). */
  forceFallbackDdl?: boolean;
}

export interface PhysicalTableNameCollision {
  physicalTableName: string;
  sheetKeys: string[];
  sheetNames: string[];
}

export class PhysicalTableNameCollisionError extends Error {
  readonly collisions: PhysicalTableNameCollision[];

  constructor(collisions: PhysicalTableNameCollision[]) {
    const detail = collisions
      .map(item => `「${item.physicalTableName}」← ${item.sheetNames.map((name, index) => `「${name}」(${item.sheetKeys[index]})`).join(' / ')}`)
      .join('；');
    super(`SQLite 物理表名冲突：表名规范化后重名，请重命名其中一张表。冲突：${detail}`);
    this.name = 'PhysicalTableNameCollisionError';
    this.collisions = collisions;
  }
}

const SQLITE_KEYWORDS = new Set([
  'abort', 'action', 'add', 'after', 'all', 'alter', 'analyze', 'and', 'as', 'asc', 'attach',
  'autoincrement', 'before', 'begin', 'between', 'by', 'cascade', 'case', 'cast', 'check',
  'collate', 'column', 'commit', 'conflict', 'constraint', 'create', 'cross', 'current_date',
  'current', 'current_time', 'current_timestamp', 'database', 'default', 'deferrable', 'deferred', 'delete',
  'desc', 'detach', 'distinct', 'drop', 'each', 'else', 'end', 'escape', 'except', 'exclude',
  'exclusive', 'exists', 'explain', 'fail', 'filter', 'first', 'following', 'for', 'foreign',
  'from', 'full', 'generated', 'glob', 'group', 'groups', 'having', 'if', 'ignore', 'immediate', 'in',
  'index', 'indexed', 'initially', 'inner', 'insert', 'instead', 'intersect', 'into', 'is',
  'isnull', 'join', 'key', 'last', 'left', 'like', 'limit', 'match', 'materialized', 'natural', 'no', 'not',
  'nothing', 'notnull', 'null', 'nulls', 'of', 'offset', 'on', 'or', 'order', 'others', 'outer',
  'over', 'partition', 'plan', 'pragma', 'preceding', 'primary', 'query', 'raise', 'range',
  'recursive', 'references', 'regexp', 'reindex', 'release', 'rename', 'replace', 'restrict',
  'returning', 'right', 'rollback', 'row', 'rowid', 'rows', 'savepoint', 'select', 'set', 'table', 'temp',
  'temporary', 'then', 'ties', 'to', 'transaction', 'trigger', 'unbounded', 'union', 'unique',
  'update', 'using', 'vacuum', 'values', 'view', 'virtual', 'when', 'where', 'window', 'with',
  'without',
]);

export function canonicalizeSqlName(value: unknown): string {
  return String(value ?? '').normalize('NFKC').trim().replace(/\s+/g, ' ').toLocaleLowerCase('en-US');
}

/** Deterministic ASCII slug of a display name using the locked pinyin dictionary. */
export function toAsciiSlug(value: unknown, maxLength = MAX_IDENTIFIER_LENGTH): string {
  const canonical = canonicalizeSqlName(value);
  if (!canonical) return '';
  const romanized = pinyin(canonical, {
    toneType: 'none',
    traditional: true,
    v: true,
    separator: '_',
    nonZh: 'consecutive',
  });
  return romanized.normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, Math.max(1, maxLength))
    .replace(/_+$/g, '');
}

/** Physical table name derived from the sheet display name, never from the authored DDL name. */
export function derivePhysicalTableName(sheet: Pick<TableSheet, 'name'> | null | undefined, sheetKey?: string): string {
  const displaySlug = toAsciiSlug(sheet?.name).replace(/_/g, '');
  const keySlug = displaySlug ? '' : toAsciiSlug(String(sheetKey ?? '').replace(/^sheet_/, '')).replace(/_/g, '');
  let candidate = (displaySlug || keySlug || 'sheet').slice(0, MAX_IDENTIFIER_LENGTH);
  if (/^[0-9]/.test(candidate) || RESERVED_TABLE_PREFIXES.some(prefix => candidate.toLowerCase().startsWith(prefix))) {
    candidate = `table_${candidate}`;
  }
  return candidate.slice(0, MAX_IDENTIFIER_LENGTH) || 'table_sheet';
}

export function detectPhysicalTableNameCollisions(database: TableDatabase | Record<string, unknown> | null | undefined): PhysicalTableNameCollision[] {
  if (!database || typeof database !== 'object') return [];
  const record = database as Record<string, unknown>;
  const ownerBySlug = new Map<string, { sheetKey: string; base: string; sheetName: string }>();
  const groups = new Map<string, { physicalTableName: string; sheetKeys: string[]; sheetNames: string[] }>();
  for (const sheetKey of Object.keys(record).filter(key => key.startsWith('sheet_')).sort()) {
    const sheet = record[sheetKey];
    if (!isTableSheet(sheet)) continue;
    const base = derivePhysicalTableName(sheet, sheetKey);
    const slug = base.toLowerCase();
    const owner = ownerBySlug.get(slug);
    if (!owner) {
      ownerBySlug.set(slug, { sheetKey, base, sheetName: String(sheet.name || sheetKey) });
      continue;
    }
    const group = groups.get(slug) || { physicalTableName: owner.base, sheetKeys: [owner.sheetKey], sheetNames: [owner.sheetName] };
    group.sheetKeys.push(sheetKey);
    group.sheetNames.push(String(sheet.name || sheetKey));
    groups.set(slug, group);
  }
  return [...groups.values()];
}

export function resolvePhysicalTableNames(database: TableDatabase | Record<string, unknown> | null | undefined): Map<string, string> {
  if (!database || typeof database !== 'object') return new Map();
  const record = database as Record<string, unknown>;
  const result = new Map<string, string>();
  for (const sheetKey of Object.keys(record).filter(key => key.startsWith('sheet_')).sort()) {
    const sheet = record[sheetKey];
    if (!isTableSheet(sheet)) continue;
    result.set(sheetKey, derivePhysicalTableName(sheet, sheetKey));
  }
  const collisions = detectPhysicalTableNameCollisions(database);
  if (collisions.length > 0) throw new PhysicalTableNameCollisionError(collisions);
  return result;
}

function toColumnSqlBase(displayName: string, index: number): string {
  const slug = toAsciiSlug(displayName);
  const normalized = slug.replace(/^\d+/, match => `col_${match}`);
  if (normalized === 'row_id' || SQLITE_KEYWORDS.has(normalized)) return `col_${normalized}`;
  return normalized || `col_${index + 1}`;
}

function readSheetHeaders(sheet: TableSheet): TableRow {
  const headerRow = Array.isArray(sheet?.content) && Array.isArray(sheet.content[0]) ? sheet.content[0] : null;
  if (!headerRow || headerRow.length === 0) return [];
  return headerRow.map(cell => (cell === null || cell === undefined ? null : String(cell)));
}

function isRowIdPlaceholder(header: TableCellValue, index: number): boolean {
  if (index !== 0) return false;
  if (header === null || header === undefined) return true;
  const canonical = canonicalizeSqlName(header);
  return canonical === 'row_id' || canonical === '行号';
}

function buildFallbackColumns(headers: TableRow): SheetColumnMapping[] {
  if (headers.length === 0) {
    return [{ sourceIndex: 0, displayName: 'row_id', sqlName: 'row_id', declaredType: 'INTEGER', isRowId: true, required: true, hasDefault: false }];
  }
  if (!isRowIdPlaceholder(headers[0], 0)) {
    throw new Error('fallback DDL 需要首列表头为 row_id，且所有表头必须唯一且非空');
  }
  const columns: SheetColumnMapping[] = [];
  const usedSqlNames = new Set<string>();
  const seenCanonical = new Set<string>();
  headers.forEach((header, index) => {
    const raw = header === null || header === undefined ? '' : String(header);
    const display = raw.normalize('NFKC').trim();
    const canonical = canonicalizeSqlName(display);
    const rowId = isRowIdPlaceholder(header, index);
    if (rowId) {
      usedSqlNames.add('row_id');
      seenCanonical.add('row_id');
      columns.push({
        sourceIndex: 0,
        displayName: display || 'row_id',
        sqlName: 'row_id',
        declaredType: 'INTEGER',
        isRowId: true,
        required: true,
        hasDefault: false,
      });
      return;
    }
    if (!canonical) {
      throw new Error(`fallback DDL 表头不合法：第 ${index + 1} 列为空`);
    }
    if (canonical === 'row_id') {
      throw new Error(`fallback DDL 表头不合法：第 ${index + 1} 列「${raw}」重复使用保留列名 row_id`);
    }
    if (seenCanonical.has(canonical)) {
      throw new Error(`fallback DDL 表头不合法：第 ${index + 1} 列「${raw}」重复`);
    }
    seenCanonical.add(canonical);
    const base = toColumnSqlBase(display, index);
    let sqlName = base;
    let suffix = 2;
    while (usedSqlNames.has(sqlName.toLowerCase())) {
      sqlName = `${base}_${suffix}`;
      suffix += 1;
    }
    usedSqlNames.add(sqlName.toLowerCase());
    columns.push({
      sourceIndex: index,
      displayName: display || raw,
      sqlName,
      declaredType: 'TEXT',
      isRowId: false,
      required: false,
      hasDefault: false,
    });
  });
  return columns;
}

function withCommaBeforeComment(line: string): string {
  const commentStart = line.indexOf('--');
  if (commentStart < 0) return `${line},`;
  return `${line.slice(0, commentStart).trimEnd()}, ${line.slice(commentStart)}`;
}

function buildFallbackDdl(tableName: string, columns: readonly SheetColumnMapping[]): string {
  const lines = columns.map(column => {
    if (column.isRowId) return '  row_id INTEGER PRIMARY KEY -- 行号';
    const comment = String(column.displayName ?? '').replace(/[\r\n]+/g, ' ').trim();
    return `  ${quoteSqlIdent(column.sqlName)} TEXT${comment ? ` -- ${comment}` : ''}`;
  });
  const formatted = lines.map((line, index) => (index < lines.length - 1 ? withCommaBeforeComment(line) : line));
  return `CREATE TABLE ${quoteSqlIdent(tableName)} (\n${formatted.join('\n')}\n);`;
}

function skipSqlTrivia(sql: string, start: number): number {
  let index = start;
  while (index < sql.length) {
    if (/\s/.test(sql[index])) {
      index += 1;
      continue;
    }
    if (sql[index] === '-' && sql[index + 1] === '-') {
      index += 2;
      while (index < sql.length && sql[index] !== '\n' && sql[index] !== '\r') index += 1;
      continue;
    }
    if (sql[index] === '/' && sql[index + 1] === '*') {
      const end = sql.indexOf('*/', index + 2);
      if (end < 0) return sql.length;
      index = end + 2;
      continue;
    }
    break;
  }
  return index;
}

function matchSqlKeyword(sql: string, start: number, keyword: string): number {
  const end = start + keyword.length;
  if (sql.slice(start, end).toUpperCase() !== keyword) return -1;
  if (/[A-Z0-9_$]/i.test(sql[start - 1] ?? '') || /[A-Z0-9_$]/i.test(sql[end] ?? '')) return -1;
  return end;
}

function readIdentifierToken(sql: string, start: number): { start: number; end: number } | null {
  if (start >= sql.length) return null;
  const opener = sql[start];
  if (opener === '"' || opener === '`' || opener === '[') {
    const close = opener === '[' ? ']' : opener;
    const allowDoubled = opener !== '[';
    let index = start + 1;
    while (index < sql.length) {
      if (sql[index] === close) {
        if (allowDoubled && sql[index + 1] === close) {
          index += 2;
          continue;
        }
        return { start, end: index + 1 };
      }
      index += 1;
    }
    return { start, end: sql.length };
  }
  let end = start;
  while (end < sql.length && !/[\s,(]/.test(sql[end])) end += 1;
  return end > start ? { start, end } : null;
}

function findCreateTableNameBounds(sql: string): { start: number; end: number } | null {
  let index = skipSqlTrivia(sql, 0);
  index = matchSqlKeyword(sql, index, 'CREATE');
  if (index < 0) return null;
  index = skipSqlTrivia(sql, index);
  const afterTemp = matchSqlKeyword(sql, index, 'TEMP');
  const afterTemporary = afterTemp < 0 ? matchSqlKeyword(sql, index, 'TEMPORARY') : afterTemp;
  if (afterTemporary >= 0) index = skipSqlTrivia(sql, afterTemporary);
  index = matchSqlKeyword(sql, index, 'TABLE');
  if (index < 0) return null;
  index = skipSqlTrivia(sql, index);
  const afterIf = matchSqlKeyword(sql, index, 'IF');
  if (afterIf >= 0) {
    const afterNot = matchSqlKeyword(sql, skipSqlTrivia(sql, afterIf), 'NOT');
    const afterExists = afterNot < 0 ? -1 : matchSqlKeyword(sql, skipSqlTrivia(sql, afterNot), 'EXISTS');
    if (afterExists < 0) return null;
    index = skipSqlTrivia(sql, afterExists);
  }
  return readIdentifierToken(sql, index);
}

export function rebindCreateTableName(ddl: string, tableName: string): string {
  const bounds = findCreateTableNameBounds(ddl);
  if (!bounds) throw new Error('无法解析 CREATE TABLE 语句，不能重绑定 runtime 表名。');
  return `${ddl.slice(0, bounds.start)}${quoteSqlIdent(tableName)}${ddl.slice(bounds.end)}`;
}

function matchesDdlColumnHeader(column: DdlColumn, header: string): boolean {
  if (!header) return false;
  if (header === column.name) return true;
  if (column.comment && header === column.comment.trim()) return true;
  return false;
}

interface AuthoredColumnsResult {
  columns: SheetColumnMapping[];
  headers: TableRow;
  comments: Map<string, string>;
}

function buildAuthoredColumns(sheet: TableSheet, ddlColumns: readonly DdlColumn[], rawHeaders: TableRow): AuthoredColumnsResult {
  let headers = rawHeaders;
  if (headers.length === 0) {
    headers = ddlColumns.map((column, index) => (index === 0 && column.name === 'row_id' ? 'row_id' : (column.comment?.trim() || column.name)));
  }
  const normalizedHeaders = headers.map(header => (header === null || header === undefined ? '' : String(header).trim()));
  const seenHeaders = new Set<string>();
  for (const header of normalizedHeaders) {
    if (!header) continue;
    if (seenHeaders.has(header)) throw new Error('snapshot 表头存在重复列，无法安全 hydrate');
    seenHeaders.add(header);
  }

  const usedSourceIndexes = new Set<number>();
  const columns: SheetColumnMapping[] = [];
  const comments = new Map<string, string>();

  ddlColumns.forEach((ddlColumn, ddlIndex) => {
    const isRowId = ddlIndex === 0 && ddlColumn.name === 'row_id';
    const candidates: number[] = [];
    if (isRowId) {
      const firstHeader = headers[0];
      const firstText = normalizedHeaders[0];
      if (firstHeader === null || firstHeader === undefined
        || firstText === 'row_id' || firstText === '行号' || firstText.toLowerCase() === 'row_id') {
        candidates.push(0);
      }
    } else {
      normalizedHeaders.forEach((header, headerIndex) => {
        if (!header) return;
        if (matchesDdlColumnHeader(ddlColumn, header)) candidates.push(headerIndex);
      });
    }
    if (candidates.length > 1) {
      throw new Error(`DDL 列「${ddlColumn.name}」匹配到多个表头，无法安全 hydrate`);
    }
    if (candidates.length === 1) {
      const sourceIndex = candidates[0];
      if (usedSourceIndexes.has(sourceIndex)) {
        throw new Error(`表头「${normalizedHeaders[sourceIndex]}」被多个 DDL 列使用，无法安全 hydrate`);
      }
      usedSourceIndexes.add(sourceIndex);
      const rawHeader = headers[sourceIndex];
      const sqlName = isRowId ? 'row_id' : ddlColumn.name;
      columns.push({
        sourceIndex,
        displayName: rawHeader === null || rawHeader === undefined ? (isRowId ? 'row_id' : '') : String(rawHeader),
        sqlName,
        declaredType: ddlColumn.declaredType,
        isRowId,
        required: isRowId || (ddlColumn.isNotNull && !ddlColumn.hasDefault),
        hasDefault: ddlColumn.hasDefault,
      });
      if (ddlColumn.comment?.trim()) comments.set(sqlName, ddlColumn.comment.trim());
      return;
    }
    const required = isRowId || (ddlColumn.isNotNull && !ddlColumn.hasDefault);
    if (required) {
      throw new Error(`缺少必需 DDL 列「${ddlColumn.name}」对应的表头，无法安全 hydrate`);
    }
  });

  const dataRows = Array.isArray(sheet.content) ? sheet.content.slice(1) : [];
  for (let index = 0; index < headers.length; index += 1) {
    if (usedSourceIndexes.has(index)) continue;
    const hasValue = dataRows.some(row => Array.isArray(row) && row[index] !== null && row[index] !== undefined && row[index] !== '');
    if (hasValue) {
      throw new Error(`表头「${normalizedHeaders[index] || `第 ${index + 1} 列`}」没有对应的 DDL 列，拒绝丢弃非空数据`);
    }
  }

  return { columns, headers, comments };
}

function computeLenientHeaderSqlNames(headers: TableRow): string[] {
  const used = new Set<string>();
  return headers.map((header, index) => {
    if (isRowIdPlaceholder(header, index)) {
      used.add('row_id');
      return 'row_id';
    }
    const raw = header === null || header === undefined ? '' : String(header);
    const display = raw.normalize('NFKC').trim();
    if (!display) return '';
    const base = toColumnSqlBase(display, index);
    let candidate = base;
    let suffix = 2;
    while (used.has(candidate.toLowerCase())) {
      candidate = `${base}_${suffix}`;
      suffix += 1;
    }
    used.add(candidate.toLowerCase());
    return candidate;
  });
}

function buildColumnAliases(
  sheet: TableSheet,
  columns: readonly SheetColumnMapping[],
  headers: TableRow,
  comments: ReadonlyMap<string, string>,
): Record<string, string[]> {
  const result: Record<string, string[]> = {};
  const seen = new Map<string, Set<string>>();
  const add = (sqlName: string, alias: unknown): void => {
    const text = String(alias ?? '').trim();
    if (!text) return;
    if (!result[sqlName]) {
      result[sqlName] = [];
      seen.set(sqlName, new Set());
    }
    if (seen.get(sqlName)!.has(text)) return;
    seen.get(sqlName)!.add(text);
    result[sqlName].push(text);
  };

  const columnBySourceIndex = new Map<number, SheetColumnMapping>();
  for (const column of columns) {
    columnBySourceIndex.set(column.sourceIndex, column);
    add(column.sqlName, column.sqlName);
    if (column.isRowId) {
      add(column.sqlName, 'row_id');
      add(column.sqlName, '行号');
    }
    if (column.displayName) add(column.sqlName, column.displayName);
    const header = headers[column.sourceIndex];
    if (header !== null && header !== undefined) add(column.sqlName, header);
    const comment = comments.get(column.sqlName);
    if (comment) add(column.sqlName, comment);
  }

  const slugNames = computeLenientHeaderSqlNames(headers);
  slugNames.forEach((slug, sourceIndex) => {
    if (!slug) return;
    const column = columnBySourceIndex.get(sourceIndex);
    if (!column) return;
    if (slug !== column.sqlName) add(column.sqlName, slug);
  });

  const identityToSql = new Map<string, string>();
  const ambiguousIdentities = new Set<string>();
  const registerIdentity = (identity: unknown, sqlName: string): void => {
    const key = canonicalizeSqlName(identity);
    if (!key || ambiguousIdentities.has(key)) return;
    const existing = identityToSql.get(key);
    if (existing && existing !== sqlName) {
      identityToSql.delete(key);
      ambiguousIdentities.add(key);
      return;
    }
    identityToSql.set(key, sqlName);
  };
  for (const column of columns) {
    registerIdentity(column.sqlName, column.sqlName);
    if (column.displayName) registerIdentity(column.displayName, column.sqlName);
  }
  const declaredAliases = sheet.sourceData?.columnAliases;
  if (declaredAliases && typeof declaredAliases === 'object' && !Array.isArray(declaredAliases)) {
    for (const [sourceColumn, historicalAliases] of Object.entries(declaredAliases)) {
      const target = identityToSql.get(canonicalizeSqlName(sourceColumn));
      if (!target || !Array.isArray(historicalAliases)) continue;
      for (const alias of historicalAliases) add(target, alias);
    }
  }
  return result;
}

function buildTableAliases(
  sheet: TableSheet,
  tableName: string,
  options: SheetMappingOptions,
  authoredTableName: string | null,
): string[] {
  const aliases: string[] = [];
  const seen = new Set<string>();
  const add = (value: unknown): void => {
    const text = String(value ?? '').trim();
    if (!text || seen.has(text)) return;
    seen.add(text);
    aliases.push(text);
  };
  add(tableName);
  add(sheet.name);
  add(sheet.uid);
  add(options.sheetKey);
  add(authoredTableName);
  const declared = sheet.sourceData?.tableAliases;
  if (Array.isArray(declared)) declared.forEach(add);
  return aliases;
}

export function buildSheetMapping(sheet: TableSheet, options: SheetMappingOptions = {}): SheetSqlMapping {
  if (!isTableSheet(sheet)) throw new Error('buildSheetMapping 需要有效的 TableSheet。');
  const sheetKey = String(options.sheetKey ?? '');
  const tableName = String(options.tableName ?? '').trim() || derivePhysicalTableName(sheet, sheetKey);
  const initialHeaders = readSheetHeaders(sheet);
  const authoredRaw = typeof sheet.sourceData?.ddl === 'string' ? sheet.sourceData.ddl.trim() : '';
  const diagnostics: string[] = [];

  let columns: SheetColumnMapping[];
  let headers: TableRow;
  let ddl: string;
  let ddlSource: SheetDdlSource;
  let authoredTableName: string | null = null;
  let comments = new Map<string, string>();

  let parsedAuthored: { ddl: string; tableName: string; columns: DdlColumn[] } | null = null;
  if (authoredRaw && options.forceFallbackDdl !== true) {
    const normalizedDdl = normalizeSqlStructure(authoredRaw);
    const parsed = parseDdlColumns(normalizedDdl);
    const first = parsed.columns[0];
    if (!isStandaloneCreateTableDdl(normalizedDdl)) {
      diagnostics.push('显式 DDL 必须且只能包含一条 CREATE TABLE 语句，已使用通用 TEXT 表结构。');
    } else if (parsed.tableName && first && first.name === 'row_id' && first.declaredType === 'INTEGER' && first.isPrimaryKey) {
      parsedAuthored = { ddl: normalizedDdl, tableName: parsed.tableName, columns: parsed.columns };
    } else {
      diagnostics.push('显式 DDL 缺少首列 row_id INTEGER PRIMARY KEY，已使用通用 TEXT 表结构。');
    }
  } else if (!authoredRaw && options.forceFallbackDdl !== true) {
    diagnostics.push('DDL 缺失，已使用通用 TEXT 表结构。');
  } else if (options.forceFallbackDdl === true) {
    diagnostics.push('已按请求忽略显式 DDL，使用通用 TEXT 表结构。');
  }

  if (parsedAuthored) {
    authoredTableName = parsedAuthored.tableName;
    const authored = buildAuthoredColumns(sheet, parsedAuthored.columns, initialHeaders);
    columns = authored.columns;
    headers = authored.headers;
    comments = authored.comments;
    ddl = rebindCreateTableName(parsedAuthored.ddl, tableName);
    ddlSource = 'authored';
  } else {
    headers = initialHeaders.length > 0 ? initialHeaders : ['row_id'];
    columns = buildFallbackColumns(headers);
    ddl = buildFallbackDdl(tableName, columns);
    ddlSource = authoredRaw ? 'fallback_invalid' : 'fallback_missing';
  }

  const columnAliases = buildColumnAliases(sheet, columns, headers, comments);
  const tableAliases = buildTableAliases(sheet, tableName, options, authoredTableName);

  return {
    sheetKey,
    uid: String(sheet.uid || sheetKey),
    name: String(sheet.name || sheetKey),
    tableName,
    headers,
    sourceWidth: headers.length,
    columns,
    ddl,
    ddlSource,
    diagnostics,
    tableAliases,
    columnAliases,
  };
}

export function buildCreateTableDdl(sheet: TableSheet, options: SheetMappingOptions = {}): string {
  return buildSheetMapping(sheet, options).ddl;
}

export function buildSheetMappings(database: TableDatabase): SheetSqlMapping[] {
  const physicalNames = resolvePhysicalTableNames(database);
  const mappings: SheetSqlMapping[] = [];
  const entries = Object.keys(database || {})
    .filter(key => key.startsWith('sheet_'))
    .sort()
    .map(sheetKey => ({ sheetKey, sheet: (database as Record<string, unknown>)[sheetKey] }))
    .filter((entry): entry is { sheetKey: string; sheet: TableSheet } => isTableSheet(entry.sheet));
  entries.sort((left, right) => {
    const leftOrder = Number.isFinite(left.sheet.orderNo) ? left.sheet.orderNo : Number.POSITIVE_INFINITY;
    const rightOrder = Number.isFinite(right.sheet.orderNo) ? right.sheet.orderNo : Number.POSITIVE_INFINITY;
    if (leftOrder !== rightOrder) return leftOrder - rightOrder;
    return left.sheetKey.localeCompare(right.sheetKey);
  });
  for (const { sheetKey, sheet } of entries) {
    mappings.push(buildSheetMapping(sheet, { sheetKey, tableName: physicalNames.get(sheetKey) }));
  }
  return mappings;
}

export interface MapRowOptions {
  rowNumber?: number;
}

function isIntegerAffinity(declaredType: string | null): boolean {
  return !!declaredType && /^(?:INT|INTEGER|TINYINT|SMALLINT|MEDIUMINT|BIGINT|UNSIGNED BIG INT|INT2|INT8)$/i.test(declaredType.trim());
}

export function mapRowToSqlValues(row: TableRow, mapping: SheetSqlMapping, options: MapRowOptions = {}): TableSqlBindValue[] {
  const values: TableSqlBindValue[] = [];
  for (const column of mapping.columns) {
    const raw = column.sourceIndex < row.length ? row[column.sourceIndex] : null;
    if (raw === null || raw === undefined) {
      if (column.required) {
        throw new Error(`第 ${options.rowNumber ?? 0} 行缺少必需列「${column.sqlName}」的值`);
      }
      values.push(null);
      continue;
    }
    const text = typeof raw === 'string' ? raw : String(raw);
    const normalized = normalizeConstrainedValue(column.sqlName, text);
    if (normalized === null) {
      values.push(null);
      continue;
    }
    if (isIntegerAffinity(column.declaredType) && /^-?\d+$/.test(normalized)) {
      const numeric = Number(normalized);
      if (Number.isSafeInteger(numeric) && String(numeric) === normalized) {
        values.push(numeric);
        continue;
      }
    }
    values.push(normalized);
  }
  return values;
}

function sqlValueToCell(value: SqlValue | undefined): TableCellValue {
  if (value === null || value === undefined) return null;
  if (value instanceof Uint8Array) return '[BLOB]';
  return String(value);
}

/**
 * Maps one SQLite result row back to a persisted `content` row.
 * When `sqlColumns` is provided the values are matched by column name;
 * otherwise the row is assumed to follow `mapping.columns` order.
 */
export function mapSqlRowToTableRow(
  row: readonly SqlValue[],
  mapping: SheetSqlMapping,
  sqlColumns?: readonly string[],
): TableRow {
  const result: TableRow = new Array(mapping.sourceWidth).fill(null);
  const indexByColumn = sqlColumns && sqlColumns.length > 0
    ? new Map(sqlColumns.map((name, index) => [String(name).toLowerCase(), index]))
    : null;
  mapping.columns.forEach((column, columnIndex) => {
    const valueIndex = indexByColumn ? indexByColumn.get(column.sqlName.toLowerCase()) : columnIndex;
    if (valueIndex === undefined || valueIndex < 0 || valueIndex >= row.length) return;
    if (column.sourceIndex < 0 || column.sourceIndex >= result.length) return;
    result[column.sourceIndex] = sqlValueToCell(row[valueIndex]);
  });
  return result;
}
