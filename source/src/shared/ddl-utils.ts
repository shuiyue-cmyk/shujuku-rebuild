
import { logWarn_ACU } from './utils';
import { mapSqlColumnIdentifiers_ACU } from './sql-identifier-mapper';
import type { Sheet_ACU } from './models/table-data';


export function parseDDLTableName(ddl: string): string | null {
  const bounds = findCreateTableDefinitionBounds_ACU(String(ddl || ''));
  return bounds?.tableName || null;
}

export function rebindCreateTableName_ACU(ddl: string, tableName: string): string {
  const value = String(ddl || '');
  const replacement = String(tableName || '').trim();
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(replacement)) {
    throw new Error(`无效的 SQLite runtime 表名：${replacement || '(empty)'}`);
  }
  const bounds = findCreateTableDefinitionBounds_ACU(value);
  if (!bounds) throw new Error('无法解析 CREATE TABLE 语句，不能重绑定 runtime 表名。');
  return `${value.slice(0, bounds.tableNameStart)}${replacement}${value.slice(bounds.tableNameEnd)}`;
}

export function parseDDLChineseName(ddl: string): string | null {
  if (!ddl) return null;
  const firstLine = ddl.split('\n')[0];
  const match = firstLine.match(/--\s*(.+?)\s*$/);
  return match ? match[1].trim() : null;
}

export function parseDDLColumnNames(ddl: string): string[] {
  if (!ddl) return [];
  const columns: string[] = [];

  const body = getCreateTableDefinitionBody_ACU(ddl);
  if (body === null) return [];
  const lines = splitColumnDefinitions(body);

  for (const line of lines) {
    const withoutComments = stripSqlLineComments_ACU(line).trim();
    if (!withoutComments) continue;
    if (/^(?:PRIMARY\s+KEY|FOREIGN\s+KEY|UNIQUE|CHECK|CONSTRAINT)\b/i.test(withoutComments)) continue;
    const colMatch = withoutComments.match(/^([^\s,()]+)/);
    if (colMatch) {
      columns.push(colMatch[1]);
    }
  }

  return columns;
}

export function parseDDLColumnComments(ddl: string): Map<string, string> {
  const comments = new Map<string, string>();
  if (!ddl) return comments;

  const body = getCreateTableDefinitionBody_ACU(ddl);
  if (body === null) return comments;
  for (const line of scanDdlBodyLines_ACU(body)) {
    if (!line.owner || line.commentStart < 0) continue;
    const comment = readDdlLineComment_ACU(body, line);
    if (comment) comments.set(line.owner, comment);
  }

  return comments;
}

interface DdlBodyLine_ACU {
  start: number;
  end: number;
  owner: string | null;
  commentStart: number;
}

function scanDdlBodyLines_ACU(body: string): DdlBodyLine_ACU[] {
  const lines: DdlBodyLine_ACU[] = [];
  let lineStart = 0;
  let owner: string | null = null;
  let commentStart = -1;
  let depth = 0;
  let quote: "'" | '"' | '`' | '[' | null = null;
  let inBlockComment = false;
  let expectDefinition = true;
  const finishLine = (end: number) => {
    lines.push({ start: lineStart, end, owner, commentStart });
    lineStart = end + 1;
    owner = null;
    commentStart = -1;
  };
  for (let index = 0; index < body.length; index += 1) {
    const char = body[index];
    if (char === '\n' && !quote) {
      finishLine(index);
      continue;
    }
    if (quote) {
      if (quote === '[' ? char === ']' : char === quote) {
        if (quote !== '[' && body[index + 1] === quote) index += 1;
        else quote = null;
      }
      continue;
    }
    if (inBlockComment) {
      if (char === '*' && body[index + 1] === '/') { inBlockComment = false; index += 1; }
      continue;
    }
    if (char === '-' && body[index + 1] === '-') {
      commentStart = index;
      const newline = body.indexOf('\n', index);
      index = (newline < 0 ? body.length : newline) - 1;
      continue;
    }
    if (char === '/' && body[index + 1] === '*') { inBlockComment = true; index += 1; continue; }
    if (expectDefinition && depth === 0 && !/[\s,]/.test(char)) {
      let tokenEnd = index;
      if (char === "'" || char === '"' || char === '`' || char === '[') {
        const close = char === '[' ? ']' : char;
        tokenEnd = body.indexOf(close, index + 1);
        tokenEnd = tokenEnd < 0 ? body.length : tokenEnd + 1;
      } else {
        while (tokenEnd < body.length && !/[\s,()]/.test(body[tokenEnd])) tokenEnd += 1;
      }
      owner = body.slice(index, tokenEnd);
      expectDefinition = false;
    }
    if (char === "'" || char === '"' || char === '`' || char === '[') { quote = char; continue; }
    if (char === '(') depth += 1;
    else if (char === ')') depth = Math.max(0, depth - 1);
    else if (char === ',' && depth === 0) expectDefinition = true;
  }
  finishLine(body.length);
  return lines;
}

function readDdlLineComment_ACU(body: string, line: DdlBodyLine_ACU): string {
  return body.slice(line.commentStart + 2, line.end).trim().replace(/\s*,\s*$/, '').trim();
}

export function buildColumnNameMap(ddl: string): {
  sqlToChinese: Map<string, string>;
  chineseToSql: Map<string, string>;
} {
  const comments = parseDDLColumnComments(ddl);
  const sqlToChinese = new Map<string, string>();
  const chineseToSql = new Map<string, string>();

  for (const [colName, comment] of comments) {
    sqlToChinese.set(colName, comment);
    chineseToSql.set(comment, colName);
  }

  return { sqlToChinese, chineseToSql };
}

export type DDLSafeDefaultLiteral_ACU =
  | { kind: 'null'; sql: 'NULL'; value: null }
  | { kind: 'integer'; sql: string; value: number }
  | { kind: 'real'; sql: string; value: number }
  | { kind: 'string'; sql: string; value: string }
  | { kind: 'blob'; sql: string; value: string }
  | { kind: 'boolean'; sql: 'TRUE' | 'FALSE'; value: boolean };

export interface DDLColumnInfo_ACU {
  index: number;
  sqlName: string;
  declaredType: string | null;
  comment: string | null;
  normalizedDefinition: string;
  isPrimaryKey: boolean;
  isNotNull: boolean;
  hasDefault: boolean;
  defaultExpression: string | null;
}

export function parseDDLColumnInfos_ACU(ddl: string): DDLColumnInfo_ACU[] {
  const columnNames = parseDDLColumnNames(ddl);
  const comments = parseDDLColumnComments(ddl);
  const body = getCreateTableDefinitionBody_ACU(ddl);
  const definitions = body === null ? [] : splitColumnDefinitions(body);
  const definitionsByName = new Map<string, string>();
  for (const definition of definitions) {
    const withoutComments = stripSqlLineComments_ACU(definition).trim();
    const nameMatch = withoutComments.match(/^([^\s,()]+)/);
    if (nameMatch) definitionsByName.set(nameMatch[1], withoutComments);
  }
  return columnNames.map((sqlName, index) => {
    const rawComment = comments.get(sqlName);
    const comment = typeof rawComment === 'string' && rawComment.trim() ? rawComment.trim() : null;
    const definition = definitionsByName.get(sqlName) || '';
    const tokens = extractTopLevelSqlTokens_ACU(definition);
    const defaultExpression = extractDDLDefaultExpression_ACU(definition);
    return {
      index,
      sqlName,
      declaredType: tokens[1] || null,
      comment,
      normalizedDefinition: definition.replace(/\s+/g, ' ').trim(),
      isPrimaryKey: hasSequentialTokens_ACU(tokens, 'PRIMARY', 'KEY'),
      isNotNull: hasSequentialTokens_ACU(tokens, 'NOT', 'NULL'),
      hasDefault: defaultExpression !== null,
      defaultExpression,
    };
  });
}

export interface SheetColumnProjectionItem_ACU {
  sourceIndex: number;
  physicalName: string;
  header: string;
  hidden: boolean;
}

export const RUNTIME_EFFECTIVE_SCHEMA_KEY_ACU = '_acu_runtimeEffectiveSchema';

export function copyRuntimeEffectiveSchemaDescriptor_ACU(
  source: unknown,
  target: Record<string, unknown>,
): void {
  if (!source || (typeof source !== 'object' && typeof source !== 'function')) return;
  const sourceObject = source as Record<string, unknown>;
  if (!Object.prototype.hasOwnProperty.call(sourceObject, RUNTIME_EFFECTIVE_SCHEMA_KEY_ACU)) return;
  const descriptor = Object.getOwnPropertyDescriptor(sourceObject, RUNTIME_EFFECTIVE_SCHEMA_KEY_ACU);
  if (!descriptor) return;
  Object.defineProperty(target, RUNTIME_EFFECTIVE_SCHEMA_KEY_ACU, {
    ...descriptor,
    enumerable: false,
  });
}

export function getRuntimeEffectiveSchema_ACU(sheet: unknown): unknown {
  if (!sheet || (typeof sheet !== 'object' && typeof sheet !== 'function')) return undefined;
  const value = (sheet as Record<string, unknown>)[RUNTIME_EFFECTIVE_SCHEMA_KEY_ACU];
  return value;
}

const DDL_COLUMN_MEMO_LIMIT_ACU = 128;
const ddlColumnMemo_ACU = new Map<string, DDLColumnInfo_ACU[]>();

export function __resetSheetColumnProjectionMemoForTests_ACU(): void {
  ddlColumnMemo_ACU.clear();
}

function resolveDdlColumnsMemoized_ACU(ddl: string): DDLColumnInfo_ACU[] {
  if (!ddl) return [];
  const hit = ddlColumnMemo_ACU.get(ddl);
  if (hit) {
    return hit;
  }
  const parsed = parseDDLColumnInfos_ACU(ddl);
  if (ddlColumnMemo_ACU.size >= DDL_COLUMN_MEMO_LIMIT_ACU) ddlColumnMemo_ACU.clear();
  ddlColumnMemo_ACU.set(ddl, parsed);
  return parsed;
}

export function getSheetColumnProjection_ACU(sheet: Sheet_ACU): {
  columns: SheetColumnProjectionItem_ACU[];
  visibleColumns: SheetColumnProjectionItem_ACU[];
  hiddenPhysicalColumns: string[];
} {
  const headers = Array.isArray(sheet?.content?.[0])
    ? sheet.content[0].map(value => String(value ?? ''))
    : [];
  const ddlColumns = resolveDdlColumnsMemoized_ACU(String(sheet?.sourceData?.ddl || ''));
  const rawHidden = sheet?.sourceData?.hiddenPhysicalColumns;
  if (rawHidden !== undefined && !Array.isArray(rawHidden)) {
    throw new Error('hiddenPhysicalColumns 必须是 physical column 字符串数组。');
  }
  const hidden = (rawHidden || []).map(value => String(value ?? '').trim()).filter(Boolean);
  const hiddenCanonical = hidden.map(value => value.toLowerCase());
  if (new Set(hiddenCanonical).size !== hiddenCanonical.length) {
    throw new Error('hiddenPhysicalColumns 包含大小写不敏感的重复 physical column。');
  }
  if (hiddenCanonical.includes('row_id')) throw new Error('row_id 不允许隐藏。');
  const canMapByIndex = ddlColumns.length === headers.length;
  if (hidden.length > 0 && !canMapByIndex && ddlColumns.length > 0) {
    logWarn_ACU('[SheetProjection] DDL 与 content[0] 列数不一致，隐藏列按表头名匹配。');
  }
  const physicalNames = canMapByIndex
    ? ddlColumns.map(column => column.sqlName)
    : headers;
  const physicalCanonical = new Set([
    ...physicalNames.map(value => value.toLowerCase()),
    ...(canMapByIndex ? [] : ddlColumns.map(column => column.sqlName.toLowerCase())),
  ]);
  const unknown = hidden.filter(value => !physicalCanonical.has(value.toLowerCase()));
  if (unknown.length > 0) {
    throw new Error(`hiddenPhysicalColumns 指向不存在的 physical column「${unknown.join('、')}」。`);
  }
  const hiddenSet = new Set(hiddenCanonical);
  const columns = headers.map((header, sourceIndex): SheetColumnProjectionItem_ACU => {
    const physicalName = physicalNames[sourceIndex] || header;
    const ddlName = canMapByIndex ? '' : (ddlColumns[sourceIndex]?.sqlName || '');
    const hidden = hiddenSet.has(physicalName.toLowerCase())
      || (!!ddlName && hiddenSet.has(ddlName.toLowerCase()))
      || (!!header && hiddenSet.has(String(header).toLowerCase()));
    return { sourceIndex, physicalName, header, hidden };
  });
  return {
    columns,
    visibleColumns: columns.filter(column => !column.hidden),
    hiddenPhysicalColumns: hidden,
  };
}

export function projectSheetDDLForVisibleColumns_ACU(sheet: Sheet_ACU, ddlOverride?: string): string {
  const ddl = String(ddlOverride || sheet?.sourceData?.ddl || '');
  const projection = getSheetColumnProjection_ACU(sheet);
  if (projection.hiddenPhysicalColumns.length === 0) return ddl;
  const bounds = findCreateTableDefinitionBounds_ACU(ddl);
  const infos = resolveDdlColumnsMemoized_ACU(ddl);
  if (!bounds || infos.length !== projection.columns.length) {
    throw new Error('无法为隐藏列构建安全的可见 DDL 投影。');
  }
  const visibleIndexes = new Set(projection.visibleColumns.map(column => column.sourceIndex));
  const visible = infos.filter(info => visibleIndexes.has(info.index));
  if (visible.length === 0 || infos[0]?.sqlName.toLowerCase() !== 'row_id') {
    throw new Error('可见 DDL 投影必须保留 row_id。');
  }
  const body = visible
    .map((info, index) => {
      const comma = index < visible.length - 1 ? ',' : '';
      const comment = info.comment ? ` -- ${info.comment}` : '';
      return `  ${info.normalizedDefinition}${comma}${comment}`;
    })
    .join('\n');
  return `${ddl.slice(0, bounds.openingIndex + 1)}\n${body}\n${ddl.slice(bounds.closingIndex)}`;
}

export function downgradeRowIdPrimaryKeyForLegacyReplay_ACU(ddl: string): string {
  const value = String(ddl || '');
  const bounds = findCreateTableDefinitionBounds_ACU(value);
  if (!bounds) throw new Error('无法解析 CREATE TABLE 语句，不能降级 row_id 主键。');
  if (/\bWITHOUT\s+ROWID\b/i.test(parseDDLTableSuffix_ACU(value))) {
    throw new Error('SPv7.9 旧语义 SQL 回放不支持 WITHOUT ROWID 表。');
  }
  const body = value.slice(bounds.openingIndex + 1, bounds.closingIndex);
  const definitions = splitColumnDefinitions(body);
  if (definitions.length === 0) throw new Error('DDL 缺少可降级的 row_id 列。');

  const first = definitions[0];
  const leadingTriviaEnd = skipSqlTrivia_ACU(first, 0);
  const leadingTrivia = first.slice(0, leadingTriviaEnd);
  const firstBody = first.slice(leadingTriviaEnd);
  const commentIndex = findSqlLineCommentStart_ACU(firstBody);
  const definition = (commentIndex < 0 ? firstBody : firstBody.slice(0, commentIndex));
  const comment = commentIndex < 0 ? '' : firstBody.slice(commentIndex);
  const match = definition.match(/^(\s*)((?:"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[(?:[^\]]|\]\])*\]|[A-Za-z_][A-Za-z0-9_]*))(\s+INTEGER\b)([\s\S]*)$/i);
  if (!match || canonicalSqlIdentifier_ACU(match[2]) !== 'row_id') {
    throw new Error('SPv7.9 旧语义 SQL 回放缺少首列 row_id INTEGER PRIMARY KEY。');
  }
  const tail = match[4];
  if (!/\bPRIMARY\s+KEY\b/i.test(tail)) {
    throw new Error('SPv7.9 旧语义 SQL 回放缺少可降级的 row_id PRIMARY KEY 约束。');
  }
  const downgradedTail = tail
    .replace(/\s+PRIMARY\s+KEY\b/i, '')
    .replace(/\s+AUTOINCREMENT\b/i, '');
  if (/\b(?:PRIMARY\s+KEY|AUTOINCREMENT)\b/i.test(downgradedTail)) {
    throw new Error('SPv7.9 旧语义 SQL 回放无法安全降级 row_id 约束。');
  }
  definitions[0] = `${leadingTrivia}${match[1]}${match[2]}${match[3]}${downgradedTail}${comment}`;
  const next = `${value.slice(0, bounds.openingIndex + 1)}${definitions.join(',')}${value.slice(bounds.closingIndex)}`;
  const columns = parseDDLColumnInfos_ACU(next);
  const firstColumn = columns[0];
  if (!firstColumn || canonicalSqlIdentifier_ACU(firstColumn.sqlName) !== 'row_id'
    || firstColumn.declaredType !== 'INTEGER' || firstColumn.isPrimaryKey
    || parseDDLTableName(next) !== bounds.tableName) {
    throw new Error('SPv7.9 旧语义 SQL 回放生成的降级 DDL 未通过结构校验。');
  }
  return next;
}

export function projectSheetRowToVisibleColumns_ACU(sheet: Sheet_ACU, row: readonly unknown[]): unknown[] {
  return getSheetColumnProjection_ACU(sheet).visibleColumns.map(column => row[column.sourceIndex]);
}

export function projectSheetHeadersToVisibleColumns_ACU(sheet: Sheet_ACU): string[] {
  return getSheetColumnProjection_ACU(sheet).visibleColumns.map(column => column.header);
}

export function parseDDLSafeDefaultLiteral_ACU(expression: string | null | undefined): DDLSafeDefaultLiteral_ACU | null {
  const value = String(expression || '').trim();
  if (!value) return null;
  if (/^NULL$/i.test(value)) return { kind: 'null', sql: 'NULL', value: null };
  if (/^TRUE$/i.test(value)) return { kind: 'boolean', sql: 'TRUE', value: true };
  if (/^FALSE$/i.test(value)) return { kind: 'boolean', sql: 'FALSE', value: false };
  if (/^X'(?:[0-9A-F]{2})*'$/i.test(value)) return { kind: 'blob', sql: value.toUpperCase(), value: value.slice(2, -1).toUpperCase() };
  if (/^[+-]?\d+$/.test(value)) {
    const numeric = Number(value);
    return Number.isSafeInteger(numeric) ? { kind: 'integer', sql: value, value: numeric } : null;
  }
  if (/^[+-]?(?:\d+\.\d*|\d*\.\d+)(?:[eE][+-]?\d+)?$|^[+-]?\d+[eE][+-]?\d+$/.test(value)) {
    const numeric = Number(value);
    return Number.isFinite(numeric) ? { kind: 'real', sql: value, value: numeric } : null;
  }
  if (value.startsWith("'") && value.endsWith("'")) {
    const inner = value.slice(1, -1);
    if (!/(^|[^'])'(?!')/.test(inner)) return { kind: 'string', sql: value, value: inner.replace(/''/g, "'") };
  }
  return null;
}

function extractDDLDefaultExpression_ACU(definition: string): string | null {
  const value = stripSqlLineComments_ACU(definition);
  let quote: "'" | '"' | '`' | '[' | null = null;
  let depth = 0;
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index];
    if (quote) {
      if (char === (quote === '[' ? ']' : quote)) {
        if (quote !== '[' && value[index + 1] === quote) index += 1;
        else quote = null;
      }
      continue;
    }
    if (char === "'" || char === '"' || char === '`' || char === '[') { quote = char; continue; }
    if (char === '(') { depth += 1; continue; }
    if (char === ')') { depth = Math.max(0, depth - 1); continue; }
    if (depth !== 0 || value.slice(index, index + 7).toUpperCase() !== 'DEFAULT') continue;
    if (/[A-Z0-9_$]/i.test(value[index - 1] || '') || /[A-Z0-9_$]/i.test(value[index + 7] || '')) continue;
    const start = skipSqlTrivia_ACU(value, index + 7);
    const parsed = consumeDefaultLiteralToken_ACU(value, start);
    return parsed?.token || value.slice(start).trim() || null;
  }
  return null;
}

function consumeDefaultLiteralToken_ACU(value: string, start: number): { token: string; end: number } | null {
  if (value[start] === "'") {
    let index = start + 1;
    while (index < value.length) {
      if (value[index] === "'") {
        if (value[index + 1] === "'") { index += 2; continue; }
        return { token: value.slice(start, index + 1), end: index + 1 };
      }
      index += 1;
    }
    return null;
  }
  const blob = value.slice(start).match(/^X'(?:[0-9A-F]{2})*'/i);
  if (blob) return { token: blob[0], end: start + blob[0].length };
  const scalar = value.slice(start).match(/^(?:NULL|TRUE|FALSE|[+-]?(?:\d+\.\d*|\d*\.\d+|\d+)(?:[eE][+-]?\d+)?)/i);
  return scalar ? { token: scalar[0], end: start + scalar[0].length } : null;
}

function hasSequentialTokens_ACU(tokens: string[], first: string, second: string): boolean {
  return tokens.some((token, index) => token === first && tokens[index + 1] === second);
}

export function normalizeDDLForSchemaDescriptor_ACU(ddl: string): string {
  return stripSqlLineComments_ACU(String(ddl || '')).replace(/\s+/g, ' ').trim();
}

export function parseDDLTableConstraints_ACU(ddl: string): string[] {
  const body = getCreateTableDefinitionBody_ACU(ddl);
  if (body === null) return [];
  return splitColumnDefinitions(body)
    .map(definition => stripSqlLineComments_ACU(definition).replace(/\s+/g, ' ').trim())
    .filter(definition => /^(?:PRIMARY\s+KEY|FOREIGN\s+KEY|UNIQUE|CHECK|CONSTRAINT)\b/i.test(definition));
}

export function parseDDLTableSuffix_ACU(ddl: string): string {
  const value = String(ddl || '');
  const bounds = findCreateTableDefinitionBounds_ACU(value);
  return bounds
    ? stripSqlLineComments_ACU(value.slice(bounds.closingIndex + 1)).replace(/;\s*$/, '').replace(/\s+/g, ' ').trim()
    : '';
}

function getCreateTableDefinitionBody_ACU(ddl: string): string | null {
  const value = String(ddl || '');
  const bounds = findCreateTableDefinitionBounds_ACU(value);
  return bounds ? value.slice(bounds.openingIndex + 1, bounds.closingIndex) : null;
}

function findCreateTableDefinitionBounds_ACU(value: string): {
  tableName: string;
  tableNameStart: number;
  tableNameEnd: number;
  openingIndex: number;
  closingIndex: number;
} | null {
  let index = skipSqlTrivia_ACU(value, 0);
  index = consumeSqlKeyword_ACU(value, index, 'CREATE');
  if (index < 0) return null;
  index = consumeSqlKeyword_ACU(value, skipSqlTrivia_ACU(value, index), 'TABLE');
  if (index < 0) return null;
  index = skipSqlTrivia_ACU(value, index);
  const afterIf = consumeSqlKeyword_ACU(value, index, 'IF');
  if (afterIf >= 0) {
    const afterNot = consumeSqlKeyword_ACU(value, skipSqlTrivia_ACU(value, afterIf), 'NOT');
    const afterExists = afterNot < 0 ? -1 : consumeSqlKeyword_ACU(value, skipSqlTrivia_ACU(value, afterNot), 'EXISTS');
    if (afterExists < 0) return null;
    index = skipSqlTrivia_ACU(value, afterExists);
  }
  const tableNameStart = index;
  const tableNameEnd = skipSqlIdentifier_ACU(value, index);
  if (tableNameEnd <= tableNameStart) return null;
  index = tableNameEnd;
  index = skipSqlTrivia_ACU(value, index);
  if (value[index] !== '(') return null;
  const openingIndex = index;
  let depth = 0;
  let quote: "'" | '"' | '`' | '[' | null = null;
  for (; index < value.length; index += 1) {
    const char = value[index];
    if (quote) {
      if (quote === '[') {
        if (char === ']') {
          if (value[index + 1] === ']') index += 1;
          else quote = null;
        }
      } else if (char === quote) {
        if (value[index + 1] === quote) index += 1;
        else quote = null;
      }
      continue;
    }
    if (char === '-' && value[index + 1] === '-') {
      index = skipSqlTrivia_ACU(value, index);
      index -= 1;
      continue;
    }
    if (char === '/' && value[index + 1] === '*') {
      index = skipSqlTrivia_ACU(value, index);
      index -= 1;
      continue;
    }
    if (char === "'" || char === '"' || char === '`' || char === '[') {
      quote = char;
      continue;
    }
    if (char === '(') depth += 1;
    if (char === ')' && --depth === 0) {
      return { tableName: value.slice(tableNameStart, tableNameEnd), tableNameStart, tableNameEnd, openingIndex, closingIndex: index };
    }
  }
  return null;
}

function skipSqlTrivia_ACU(value: string, start: number): number {
  let index = start;
  while (index < value.length) {
    if (/\s/.test(value[index])) { index += 1; continue; }
    if (value[index] === '-' && value[index + 1] === '-') {
      index += 2;
      while (index < value.length && value[index] !== '\n' && value[index] !== '\r') index += 1;
      continue;
    }
    if (value[index] === '/' && value[index + 1] === '*') {
      const end = value.indexOf('*/', index + 2);
      if (end < 0) return value.length;
      index = end + 2;
      continue;
    }
    break;
  }
  return index;
}

function consumeSqlKeyword_ACU(value: string, start: number, keyword: string): number {
  const end = start + keyword.length;
  return value.slice(start, end).toUpperCase() === keyword && !/[A-Z0-9_$]/i.test(value[start - 1] || '') && !/[A-Z0-9_$]/i.test(value[end] || '') ? end : -1;
}

function skipSqlIdentifier_ACU(value: string, start: number): number {
  const quote = value[start];
  if (quote === '"' || quote === '`' || quote === '[') {
    const close = quote === '[' ? ']' : quote;
    let index = start + 1;
    while (index < value.length) {
      if (value[index] === close) {
        if (value[index + 1] === close) { index += 2; continue; }
        return index + 1;
      }
      index += 1;
    }
    return value.length;
  }
  let index = start;
  while (index < value.length && !/\s|\(/.test(value[index])) index += 1;
  return index;
}

function stripSqlLineComments_ACU(value: string): string {
  let result = '';
  let quote: "'" | '"' | '`' | '[' | null = null;
  let inBlockComment = false;
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index];
    if (inBlockComment) {
      if (char === '*' && value[index + 1] === '/') {
        inBlockComment = false;
        index += 1;
      } else if (char === '\n') {
        result += '\n';
      }
      continue;
    }
    if (quote) {
      result += char;
      if (quote === '[' ? char === ']' : char === quote) quote = null;
      continue;
    }
    if (char === "'" || char === '"' || char === '`' || char === '[') {
      quote = char;
      result += char;
      continue;
    }
    if (char === '/' && value[index + 1] === '*') {
      inBlockComment = true;
      index += 1;
      continue;
    }
    if (char === '-' && value[index + 1] === '-') {
      while (index < value.length && value[index] !== '\n') index += 1;
      if (index < value.length) result += '\n';
      continue;
    }
    result += char;
  }
  return result;
}

function extractTopLevelSqlTokens_ACU(definition: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let depth = 0;
  let quote: "'" | '"' | '`' | '[' | null = null;
  let inBlockComment = false;
  const flush = () => {
    if (current) tokens.push(current.toUpperCase());
    current = '';
  };
  for (let index = 0; index < definition.length; index += 1) {
    const char = definition[index];
    if (inBlockComment) {
      if (char === '*' && definition[index + 1] === '/') {
        inBlockComment = false;
        index += 1;
      }
      continue;
    }
    if (quote) {
      if (quote === '[' ? char === ']' : char === quote) quote = null;
      continue;
    }
    if (char === "'" || char === '"' || char === '`' || char === '[') {
      flush();
      quote = char;
      continue;
    }
    if (char === '/' && definition[index + 1] === '*') {
      flush();
      inBlockComment = true;
      index += 1;
      continue;
    }
    if (char === '(') {
      flush();
      depth += 1;
      continue;
    }
    if (char === ')') {
      flush();
      depth = Math.max(0, depth - 1);
      continue;
    }
    if (depth === 0 && /[A-Za-z0-9_]/.test(char)) {
      current += char;
    } else {
      flush();
    }
  }
  flush();
  return tokens;
}

function isAsciiOnly_ACU(value: string): boolean {
  return /^[\x00-\x7F]+$/.test(String(value || ''));
}

export function matchesDDLColumnHeader_ACU(sqlName: string, comment: string | null, header: string): boolean {
  if (!header) return false;
  return header === sqlName || (sqlName === 'row_id' && header === '行号') || (!!comment && header === comment);
}

function buildDDLHeaderMismatchMessage_ACU(index: number, ddlColumn: DDLColumnInfo_ACU, header: string): string {
  return ddlColumn.comment
    ? `第 ${index + 1} 列不匹配：DDL 列名为「${ddlColumn.sqlName}」，注释为「${ddlColumn.comment}」，表头为「${header}」`
    : `第 ${index + 1} 列不匹配：DDL 列名为「${ddlColumn.sqlName}」，表头为「${header}」`;
}


export function injectRowIdPrimaryKeyColumn_ACU(ddl: string): string {
  const value = String(ddl || '').trim();
  if (!value) throw new Error('无法在空 DDL 中注入 row_id。');
  const bounds = findCreateTableDefinitionBounds_ACU(value);
  if (!bounds) throw new Error('无法解析 CREATE TABLE 语句，不能注入 row_id。');
  const after = value.slice(bounds.openingIndex + 1);
  const injected = `\n  row_id INTEGER PRIMARY KEY, -- 行号`;
  const separator = after.startsWith('\n') || after.startsWith('\r') ? '' : '\n  ';
  return `${value.slice(0, bounds.openingIndex + 1)}${injected}${separator}${after}`;
}

export function validateDDLTextAgainstHeaders_ACU(
  ddlText: string,
  tableHeaders: string[],
): { valid: boolean; message: string } {
  const rawHeaders = Array.isArray(tableHeaders) ? tableHeaders : [];
  const trimmed = String(ddlText || '').trim();
  if (!trimmed) {
    return { valid: false, message: '⚠ DDL 为空' };
  }
  if (!/CREATE\s+TABLE/i.test(trimmed)) {
    return { valid: false, message: '✗ 不是有效的 CREATE TABLE 语句' };
  }

  const columnInfos = parseDDLColumnInfos_ACU(trimmed);
  const firstColumn = columnInfos[0];
  if (!firstColumn || firstColumn.sqlName.toLowerCase() !== 'row_id'
    || firstColumn.declaredType !== 'INTEGER' || !firstColumn.isPrimaryKey) {
    return { valid: false, message: '✗ 缺少 row_id INTEGER PRIMARY KEY 列（必须作为第一列）' };
  }

  if (rawHeaders.length === 0) {
    return { valid: false, message: '✗ 表头为空，无法校验 DDL' };
  }
  const firstRawHeader = rawHeaders[0];
  const isNullRowIdPlaceholder = firstRawHeader === null || firstRawHeader === undefined;
  const normalizedHeaders = rawHeaders.map((item) => String(item ?? '').normalize('NFKC').trim());
  const firstHeader = normalizedHeaders[0];
  const isRowIdHeader = firstHeader === 'row_id' || firstHeader === '行号' || isNullRowIdPlaceholder;
  if (!isRowIdHeader) {
    return { valid: false, message: '✗ 表头第一列必须为 row_id（或 行号 / 不可编辑的 row_id 占位）' };
  }
  const comparableHeaders = normalizedHeaders.slice(1);
  const seenCanonical = new Set<string>();
  const headerIssues: string[] = [];
  normalizedHeaders.forEach((header, index) => {
    if (index === 0) {
      if (header) seenCanonical.add(header.toLocaleLowerCase('en-US').replace(/\s+/g, ' '));
      return;
    }
    if (!header) {
      headerIssues.push(`第 ${index + 1} 列表头为空`);
      return;
    }
    const canonical = header.toLocaleLowerCase('en-US').replace(/\s+/g, ' ');
    if (seenCanonical.has(canonical)) {
      headerIssues.push(`第 ${index + 1} 列表头「${header}」重复`);
    }
    seenCanonical.add(canonical);
  });
  if (headerIssues.length > 0) {
    return { valid: false, message: `⚠ DDL 表头不合法：${headerIssues.join('；')}` };
  }

  const comparableColumns = columnInfos.filter((item) => item.sqlName.toLowerCase() !== 'row_id');
  const issues: string[] = [];

  if (comparableColumns.length !== comparableHeaders.length) {
    issues.push(`列数不匹配：DDL 有 ${comparableColumns.length} 列，表头有 ${comparableHeaders.length} 列`);
  }

  const compareLength = Math.min(comparableColumns.length, comparableHeaders.length);
  for (let index = 0; index < compareLength; index += 1) {
    const ddlColumn = comparableColumns[index];
    const header = comparableHeaders[index];
    const sqlNameIsAscii = isAsciiOnly_ACU(ddlColumn.sqlName);

    if (!matchesDDLColumnHeader_ACU(ddlColumn.sqlName, ddlColumn.comment, header)) {
      issues.push(buildDDLHeaderMismatchMessage_ACU(index, ddlColumn, header));
      continue;
    }

    if (!isAsciiOnly_ACU(header) && !sqlNameIsAscii) {
      issues.push(
        `第 ${index + 1} 列不匹配：表头为「${header}」时，DDL 物理列名必须使用英文/ASCII，当前 DDL 列名为「${ddlColumn.sqlName}」，注释为「${ddlColumn.comment}」`,
      );
    }
  }

  if (issues.length > 0) {
    return { valid: false, message: `⚠ DDL 列名与表头不完全匹配：${issues.join('；')}` };
  }

  return { valid: true, message: '✓ DDL 格式正确，列名与表头匹配' };
}

export function getDDLColumnNameByIndex(ddl: string, index: number): string | null {
  const columns = parseDDLColumnNames(ddl);
  if (index < 0 || index >= columns.length) return null;
  return columns[index];
}

export function removeDDLColumnAtIndex_ACU(ddl: string, sourceIndex: number): string {
  const value = String(ddl || '');
  const targetIndex = Math.trunc(Number(sourceIndex));
  const bounds = findCreateTableDefinitionBounds_ACU(value);
  if (!bounds) throw new Error('无法解析 CREATE TABLE 语句，不能安全删除列。');
  const columns = parseDDLColumnInfos_ACU(value);
  if (!Number.isInteger(targetIndex) || targetIndex < 0 || targetIndex >= columns.length) {
    throw new Error('目标列不在可解析的 DDL 列定义中。');
  }
  const target = columns[targetIndex];
  if (!target || target.sqlName.toLowerCase() === 'row_id') throw new Error('row_id 不允许删除。');

  const body = value.slice(bounds.openingIndex + 1, bounds.closingIndex);
  const hasTableConstraint = splitColumnDefinitions(body).some(definition =>
    /^(?:PRIMARY\s+KEY|FOREIGN\s+KEY|UNIQUE|CHECK|CONSTRAINT)\b/i.test(stripSqlLineComments_ACU(definition).trim()),
  );
  if (hasTableConstraint) throw new Error('DDL 含表级约束，不能安全自动删除列。');
  const lines = body.split('\n');
  const columnLines = lines.map((line, index) => {
    const withoutLineComment = stripSqlLineComments_ACU(line).trim();
    const name = withoutLineComment.match(/^([^\s,()]+)/)?.[1];
    return name ? { index, name } : null;
  }).filter((item): item is { index: number; name: string } => item !== null);
  if (columnLines.length !== columns.length) {
    throw new Error('DDL 含多行列定义或表级约束，不能安全自动删除列。');
  }
  const targetName = canonicalSqlIdentifier_ACU(target.sqlName);
  const targetLinePosition = columnLines.findIndex(item => canonicalSqlIdentifier_ACU(item.name) === targetName);
  if (targetLinePosition < 0) throw new Error(`无法定位 DDL 列定义「${target.sqlName}」。`);
  const targetLine = lines[columnLines[targetLinePosition].index];
  if (/\b(?:PRIMARY\s+KEY|UNIQUE|REFERENCES|CHECK|CONSTRAINT)\b/i.test(stripSqlLineComments_ACU(targetLine))) {
    throw new Error(`列「${target.sqlName}」带有约束，不能安全自动删除。`);
  }

  if (targetLinePosition === columnLines.length - 1 && targetLinePosition > 0) {
    const previousLineIndex = columnLines[targetLinePosition - 1].index;
    lines[previousLineIndex] = lines[previousLineIndex].replace(/,(\s*(?:--.*)?)$/, '$1');
  }
  lines.splice(columnLines[targetLinePosition].index, 1);
  const next = `${value.slice(0, bounds.openingIndex + 1)}${lines.join('\n')}${value.slice(bounds.closingIndex)}`;
  const validation = validateDDLTextAgainstHeaders_ACU(next, columns
    .filter((_, index) => index !== targetIndex)
    .map(column => column.sqlName.toLowerCase() === 'row_id' ? 'row_id' : (column.comment || column.sqlName)));
  if (!validation.valid) throw new Error(`删除列后的 DDL 非法：${validation.message}`);
  return next;
}

export function appendDDLColumn_ACU(ddl: string, header: string): string {
  const value = String(ddl || '');
  const displayName = String(header ?? '').normalize('NFKC').replace(/\s+/g, ' ').trim();
  if (!displayName) throw new Error('列名不能为空。');
  const bounds = findCreateTableDefinitionBounds_ACU(value);
  if (!bounds) throw new Error('无法解析 CREATE TABLE 语句，不能安全追加列。');
  const columns = parseDDLColumnInfos_ACU(value);
  const body = value.slice(bounds.openingIndex + 1, bounds.closingIndex);
  const hasTableConstraint = splitColumnDefinitions(body).some(definition =>
    /^(?:PRIMARY\s+KEY|FOREIGN\s+KEY|UNIQUE|CHECK|CONSTRAINT)\b/i.test(stripSqlLineComments_ACU(definition).trim()),
  );
  if (hasTableConstraint) throw new Error('DDL 含表级约束，不能安全自动追加列。');
  const lines = body.split('\n');
  const columnLineIndices = lines
    .map((line, index) => (/^([^\s,()]+)/.test(stripSqlLineComments_ACU(line).trim()) ? index : -1))
    .filter(index => index >= 0);
  if (!columnLineIndices.length || columnLineIndices.length !== columns.length) {
    throw new Error('DDL 含多行列定义，不能安全自动追加列。');
  }

  const usedNames = new Set(columns.map(column => canonicalSqlIdentifier_ACU(column.sqlName)));
  const baseName = mapSqlColumnIdentifiers_ACU(['row_id', displayName]).mappings[1]?.sqlName || 'col';
  let sqlName = baseName;
  for (let suffix = 2; usedNames.has(sqlName.toLowerCase()); suffix += 1) sqlName = `${baseName}_${suffix}`;

  const lastLineIndex = columnLineIndices[columnLineIndices.length - 1];
  const lastLine = lines[lastLineIndex];
  const lastCode = stripSqlLineComments_ACU(lastLine).replace(/\s+$/, '');
  if (!lastLine.startsWith(lastCode)) throw new Error('DDL 最后一列含块注释，不能安全自动追加列。');
  if (!lastCode.endsWith(',')) {
    lines[lastLineIndex] = `${lastCode},${lastLine.slice(lastCode.length)}`;
  }
  const indent = lastLine.match(/^\s*/)?.[0] ?? '  ';
  lines.splice(lastLineIndex + 1, 0, `${indent}${sqlName} TEXT -- ${displayName}`);
  const next = `${value.slice(0, bounds.openingIndex + 1)}${lines.join('\n')}${value.slice(bounds.closingIndex)}`;
  const validation = validateDDLTextAgainstHeaders_ACU(next, [
    ...columns.map(column => column.sqlName.toLowerCase() === 'row_id' ? 'row_id' : (column.comment || column.sqlName)),
    displayName,
  ]);
  if (!validation.valid) throw new Error(`追加列后的 DDL 非法：${validation.message}`);
  return next;
}

function canonicalSqlIdentifier_ACU(value: string): string {
  const raw = String(value || '').trim();
  if (raw.startsWith('"') && raw.endsWith('"')) return raw.slice(1, -1).replace(/""/g, '"').toLowerCase();
  if (raw.startsWith('`') && raw.endsWith('`')) return raw.slice(1, -1).replace(/``/g, '`').toLowerCase();
  if (raw.startsWith('[') && raw.endsWith(']')) return raw.slice(1, -1).replace(/]]/g, ']').toLowerCase();
  return raw.toLowerCase();
}

export function updateDDLColumnComment(ddl: string, columnName: string, newComment: string): string {
  if (!ddl || !columnName || !newComment) return ddl;

  const bounds = findCreateTableDefinitionBounds_ACU(ddl);
  if (!bounds) {
    logWarn_ACU(`[Schema] updateDDLColumnComment: 无法解析 CREATE TABLE，DDL 未修改`);
    return ddl;
  }
  const bodyOffset = bounds.openingIndex + 1;
  const body = ddl.slice(bodyOffset, bounds.closingIndex);
  const line = scanDdlBodyLines_ACU(body).find(item => item.owner === columnName);
  if (!line) {
    logWarn_ACU(`[Schema] updateDDLColumnComment: 未找到注释归属于列 "${columnName}" 的行，DDL 未修改`);
    return ddl;
  }

  let replacement: string;
  if (line.commentStart >= 0) {
    const trailingComma = /,\s*$/.test(body.slice(line.commentStart, line.end)) ? ',' : '';
    replacement = `${body.slice(line.start, line.commentStart)}-- ${newComment}${trailingComma}`;
  } else {
    const code = body.slice(line.start, line.end);
    const trailingCommaMatch = code.match(/^([\s\S]*?)(,\s*)$/);
    replacement = trailingCommaMatch
      ? `${trailingCommaMatch[1]}, -- ${newComment}`
      : `${code.trimEnd()} -- ${newComment}`;
    if (line.end === body.length) replacement += '\n';
  }

  const start = bodyOffset + line.start;
  const end = bodyOffset + line.end;
  return `${ddl.slice(0, start)}${replacement}${ddl.slice(end)}`;
}


function findSqlLineCommentStart_ACU(value: string): number {
  let quote: "'" | '"' | '`' | '[' | null = null;
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index];
    if (quote) {
      if (quote === '[' ? char === ']' : char === quote) {
        if (quote !== '[' && value[index + 1] === quote) index += 1;
        else quote = null;
      }
      continue;
    }
    if (char === "'" || char === '"' || char === '`' || char === '[') quote = char;
    else if (char === '-' && value[index + 1] === '-') return index;
  }
  return -1;
}

function splitColumnDefinitions(body: string): string[] {
  const results: string[] = [];
  let current = '';
  let depth = 0;
  let inLineComment = false;
  let inBlockComment = false;
  let quote: "'" | '"' | '`' | '[' | null = null;

  for (let i = 0; i < body.length; i++) {
    const char = body[i];

    if (quote) {
      current += char;
      if (quote === '[') {
        if (char === ']') quote = null;
        continue;
      }
      if (char === quote) {
        if (i + 1 < body.length && body[i + 1] === quote) {
          current += body[i + 1];
          i += 1;
        } else {
          quote = null;
        }
      }
      continue;
    }

    if (inBlockComment) {
      current += char;
      if (char === '*' && i + 1 < body.length && body[i + 1] === '/') {
        current += body[i + 1];
        i += 1;
        inBlockComment = false;
      }
      continue;
    }

    if (char === '/' && i + 1 < body.length && body[i + 1] === '*') {
      inBlockComment = true;
      current += char;
      continue;
    }

    if (!inLineComment && char === '-' && i + 1 < body.length && body[i + 1] === '-') {
      inLineComment = true;
      current += char;
      continue;
    }

    if (inLineComment && char === '\n') {
      inLineComment = false;
      current += char;
      continue;
    }

    if (inLineComment) {
      current += char;
      continue;
    }

    if (char === "'" || char === '"' || char === '`' || char === '[') {
      quote = char;
      current += char;
      continue;
    }

    if (char === '(') {
      depth++;
      current += char;
    } else if (char === ')') {
      depth--;
      current += char;
    } else if (char === ',' && depth === 0) {
      results.push(current);
      current = '';
    } else {
      current += char;
    }
  }

  if (current.trim()) {
    results.push(current);
  }

  return results;
}
