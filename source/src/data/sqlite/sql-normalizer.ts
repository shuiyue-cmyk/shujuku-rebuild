/**
 * SQL normalization and AI SQL preparation.
 *
 * Structure punctuation is normalized outside literals/comments, aliases in AI
 * statements are rebound to mapped physical identifiers through a token pass,
 * and mutations are checked by `validateRestrictedSqlDml`.
 */
import type { SheetSqlMapping } from './schema-mapper';
import { quoteSqlIdent, splitSqlStatements, validateRestrictedSqlDml } from '../../core/utils/sql-utils';

// ── Structure normalization ───────────────────────────────────────

const FULLWIDTH_TO_ASCII: Record<string, string> = {
  '＝': '=', '＞': '>', '＜': '<', '＋': '+', '－': '-', '＊': '*', '／': '/',
  '（': '(', '）': ')', '，': ',', '；': ';', '\u3000': ' ',
};

function readSqlProtectedEnd(sql: string, index: number): number {
  const char = sql[index];
  if (sql.startsWith('--', index)) {
    const end = sql.indexOf('\n', index + 2);
    return end < 0 ? sql.length : end;
  }
  if (sql.startsWith('/*', index)) {
    const end = sql.indexOf('*/', index + 2);
    return end < 0 ? sql.length : end + 2;
  }
  if (char !== "'" && char !== '"' && char !== '`' && char !== '[') return index;
  const close = char === '[' ? ']' : char;
  for (let end = index + 1; end < sql.length; end += 1) {
    if (sql[end] !== close) continue;
    if (close !== ']' && sql[end + 1] === close) end += 1;
    else return end + 1;
  }
  return sql.length;
}

/** Converts full-width structural punctuation only outside quotes and comments. */
export function normalizeSqlStructure(sql: string): string {
  if (!sql || typeof sql !== 'string') return sql;
  const needsNormalization = Object.keys(FULLWIDTH_TO_ASCII).some(char => sql.includes(char));
  if (!needsNormalization) return sql;
  const result: string[] = [];
  for (let index = 0; index < sql.length;) {
    const protectedEnd = readSqlProtectedEnd(sql, index);
    if (protectedEnd > index) {
      result.push(sql.slice(index, protectedEnd));
      index = protectedEnd;
    } else {
      result.push(FULLWIDTH_TO_ASCII[sql[index]] ?? sql[index]);
      index += 1;
    }
  }
  return result.join('');
}

// ── Constrained values ────────────────────────────────────────────

type ValueNormalizer = (value: string) => string;

const FIELD_NORMALIZERS: Record<string, ValueNormalizer> = {
  code_index: (value: string): string => value.trim().normalize('NFKC').toUpperCase(),
};

export function normalizeConstrainedValue(columnName: string, value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  if (!columnName) return String(value);
  const normalizer = FIELD_NORMALIZERS[String(columnName).toLowerCase()];
  if (!normalizer) return String(value);
  return normalizer(String(value));
}

export function getNormalizedColumnNames(): string[] {
  return Object.keys(FIELD_NORMALIZERS);
}

const SQL_IDENTIFIER = '(?:[\\w]+|"(?:[^"]|"")*"|`(?:[^`]|``)*`|\\[[^\\]]+\\])';
const INSERT_VALUES_PATTERN = new RegExp(
  '^(INSERT(?:\\s+OR\\s+(?:ROLLBACK|ABORT|FAIL|IGNORE|REPLACE))?\\s+INTO\\s+' + SQL_IDENTIFIER + '\\s*)\\((.+?)\\)(\\s*VALUES\\s*)\\((.+)\\)(\\s*;?\\s*)$', 'is',
);
const UPDATE_SET_PATTERN = new RegExp('^UPDATE\\s+' + SQL_IDENTIFIER + '\\s+SET\\s+', 'i');
const SQL_ASSIGNMENT_PATTERN = new RegExp('^(\\s*' + SQL_IDENTIFIER + '\\s*)=\\s*(.+)$', 's');

function decodeSqlIdentifierValue(value: unknown): string {
  const text = String(value ?? '').trim();
  if (text.length >= 2 && ((text[0] === '"' && text[text.length - 1] === '"') || (text[0] === '`' && text[text.length - 1] === '`'))) {
    return text.slice(1, -1).split(text[0] + text[0]).join(text[0]);
  }
  if (text.length >= 2 && text[0] === '[' && text[text.length - 1] === ']') return text.slice(1, -1).split(']]').join(']');
  return text;
}

function isQuotedString(value: string): boolean {
  return /^'(?:[^']|'')*'$/.test(value);
}

function* scanTopLevelSql(sql: string): Generator<number, boolean> {
  let depth = 0;
  for (let index = 0; index < sql.length; index += 1) {
    const protectedEnd = readSqlProtectedEnd(sql, index);
    if (protectedEnd > index) {
      index = protectedEnd - 1;
    } else if (sql[index] === '(') {
      depth += 1;
    } else if (sql[index] === ')') {
      depth -= 1;
      if (depth < 0) return false;
    } else if (depth === 0) {
      yield index;
    }
  }
  return depth === 0;
}

function findSqlTailStart(sql: string): number {
  const tail = /\s+(?:WHERE|RETURNING|ORDER\s+BY|LIMIT)\b/iy;
  for (const index of scanTopLevelSql(sql)) {
    if (sql[index] === ';') return index;
    if (!/\s/.test(sql[index])) continue;
    tail.lastIndex = index;
    if (tail.test(sql)) return index;
  }
  return sql.length;
}

function splitValueList(sql: string): string[] | null {
  const values: string[] = [];
  let start = 0;
  const positions = scanTopLevelSql(sql);
  let position = positions.next();
  for (; position.done === false; position = positions.next()) {
    const index = position.value;
    if (sql[index] === ';') return null;
    if (sql[index] !== ',') continue;
    values.push(sql.slice(start, index).trim());
    start = index + 1;
  }
  values.push(sql.slice(start).trim());
  return position.value && values.every(Boolean) ? values : null;
}

function splitInsertTuples(valuesStr: string): string[] | null {
  const tuples: string[] = [];
  let index = 0;
  while (index < valuesStr.length) {
    const start = index;
    let end = -1;
    let depth = 0;
    while (index < valuesStr.length) {
      const protectedEnd = readSqlProtectedEnd(valuesStr, index);
      if (protectedEnd > index) {
        index = protectedEnd;
        continue;
      }
      const char = valuesStr[index];
      if (char === '(') depth += 1;
      else if (char === ')') {
        if (depth === 0) {
          end = index;
          index += 1;
          break;
        }
        depth -= 1;
      }
      index += 1;
    }
    if (end < 0) {
      if (depth !== 0) return null;
      tuples.push(valuesStr.slice(start));
      break;
    }
    tuples.push(valuesStr.slice(start, end));
    while (index < valuesStr.length && /\s/.test(valuesStr[index])) index += 1;
    if (index >= valuesStr.length) break;
    if (valuesStr[index] !== ',') return null;
    index += 1;
    while (index < valuesStr.length && /\s/.test(valuesStr[index])) index += 1;
    if (valuesStr[index] !== '(') return null;
    index += 1;
  }
  return tuples.length > 0 ? tuples : null;
}

function normalizeInsertValues(sql: string, normalizedCols: string[]): string {
  const match = INSERT_VALUES_PATTERN.exec(sql);
  if (!match) return sql;
  const [, prefix, columnsStr, valuesKeyword, valuesStr, suffix] = match;
  const columns = splitValueList(columnsStr)?.map(column => column.trim()) ?? [];
  if (columns.length === 0) return sql;
  const tuples = splitInsertTuples(valuesStr);
  if (!tuples) return sql;
  let hasChange = false;
  const normalizedTuples: string[] = [];
  for (const tuple of tuples) {
    const values = splitValueList(tuple);
    if (!values || values.length !== columns.length) return sql;
    const normalizedValues: string[] = [];
    for (let index = 0; index < columns.length; index += 1) {
      const columnName = decodeSqlIdentifierValue(columns[index]);
      const rawValue = values[index].trim();
      if (normalizedCols.includes(columnName.toLowerCase()) && isQuotedString(rawValue)) {
        const inner = rawValue.slice(1, -1).replace(/''/g, "'");
        const normalizedInner = normalizeConstrainedValue(columnName, inner);
        if (normalizedInner !== inner && normalizedInner !== null) {
          hasChange = true;
          normalizedValues.push(`'${normalizedInner.replace(/'/g, "''")}'`);
        } else {
          normalizedValues.push(rawValue);
        }
      } else {
        normalizedValues.push(rawValue);
      }
    }
    normalizedTuples.push(`(${normalizedValues.join(', ')})`);
  }
  if (!hasChange) return sql;
  return `${prefix}(${columns.join(', ')})${valuesKeyword}${normalizedTuples.join(', ')}${suffix}`;
}

function normalizeUpdateValues(sql: string, normalizedCols: string[]): string {
  const updateMatch = UPDATE_SET_PATTERN.exec(sql);
  if (!updateMatch) return sql;
  const prefix = updateMatch[0];
  const body = sql.slice(prefix.length);
  const splitAt = findSqlTailStart(body);
  const suffix = body.slice(splitAt);
  const assignments = splitValueList(body.slice(0, splitAt));
  if (!assignments) return sql;
  let hasChange = false;
  const normalizedAssignments: string[] = [];
  for (const assignment of assignments) {
    const assignMatch = SQL_ASSIGNMENT_PATTERN.exec(assignment);
    if (!assignMatch) {
      normalizedAssignments.push(assignment);
      continue;
    }
    const columnName = decodeSqlIdentifierValue(assignMatch[1].trim());
    const rawValue = assignMatch[2].trim();
    if (normalizedCols.includes(columnName.toLowerCase()) && isQuotedString(rawValue)) {
      const inner = rawValue.slice(1, -1).replace(/''/g, "'");
      const normalizedInner = normalizeConstrainedValue(columnName, inner);
      if (normalizedInner !== inner && normalizedInner !== null) {
        hasChange = true;
        normalizedAssignments.push(`${assignMatch[1]}= '${normalizedInner.replace(/'/g, "''")}'`);
      } else {
        normalizedAssignments.push(assignment);
      }
    } else {
      normalizedAssignments.push(assignment);
    }
  }
  if (!hasChange) return sql;
  return `${prefix}${normalizedAssignments.join(', ')}${suffix}`;
}

/** Normalizes whitelisted constrained column values inside INSERT/UPDATE statements. */
export function normalizeStatementValues(sql: string): string {
  if (!sql || typeof sql !== 'string') return sql;
  const normalizedCols = getNormalizedColumnNames();
  if (normalizedCols.length === 0) return sql;
  const inserted = normalizeInsertValues(sql, normalizedCols);
  if (inserted !== sql) return inserted;
  return normalizeUpdateValues(sql, normalizedCols);
}

// ── Tokenizer ─────────────────────────────────────────────────────

type SqlTokenQuote = '"' | '`' | '[' | null;

interface SqlToken {
  start: number;
  end: number;
  /** Decoded identifier text (quotes removed). */
  value: string;
  raw: string;
  quote: SqlTokenQuote;
  depth: number;
  commaBefore: boolean;
}

const SQL_KEYWORDS = new Set([
  'abort', 'action', 'add', 'after', 'all', 'alter', 'analyze', 'and', 'as', 'asc', 'attach',
  'autoincrement', 'before', 'begin', 'between', 'by', 'cascade', 'case', 'cast', 'check',
  'collate', 'column', 'commit', 'conflict', 'constraint', 'create', 'cross', 'current_date',
  'current', 'current_time', 'current_timestamp', 'database', 'default', 'deferrable', 'deferred', 'delete',
  'desc', 'detach', 'distinct', 'do', 'drop', 'each', 'else', 'end', 'escape', 'except', 'exclude',
  'exclusive', 'exists', 'explain', 'fail', 'false', 'filter', 'first', 'following', 'for', 'foreign',
  'from', 'full', 'generated', 'glob', 'group', 'groups', 'having', 'if', 'ignore', 'immediate', 'in',
  'index', 'indexed', 'initially', 'inner', 'insert', 'instead', 'intersect', 'into', 'is',
  'isnull', 'join', 'key', 'last', 'left', 'like', 'limit', 'match', 'materialized', 'natural', 'no', 'not',
  'nothing', 'notnull', 'null', 'nulls', 'of', 'offset', 'on', 'or', 'order', 'others', 'outer',
  'over', 'partition', 'plan', 'pragma', 'preceding', 'primary', 'query', 'raise', 'range',
  'recursive', 'references', 'regexp', 'reindex', 'release', 'rename', 'replace', 'restrict',
  'returning', 'right', 'rollback', 'row', 'rowid', 'rows', 'savepoint', 'select', 'set', 'table', 'temp',
  'temporary', 'then', 'ties', 'to', 'transaction', 'trigger', 'true', 'unbounded', 'union', 'unique',
  'update', 'using', 'vacuum', 'values', 'view', 'virtual', 'when', 'where', 'window', 'with',
  'without',
]);

function canonicalizeIdentifier(value: unknown): string {
  return String(value ?? '').normalize('NFKC').trim().replace(/\s+/g, ' ').toLocaleLowerCase('en-US');
}

function isSqlWordStart(char: string): boolean {
  return /^[A-Za-z_\u0080-\uFFFF]$/.test(char);
}

function isSqlWordPart(char: string): boolean {
  return /^[A-Za-z0-9_$\u0080-\uFFFF]$/.test(char);
}

function tokenizeSql(statement: string): SqlToken[] {
  const result: SqlToken[] = [];
  const commaDepths = new Set<number>();
  let index = 0;
  let depth = 0;
  while (index < statement.length) {
    const char = statement[index];
    const next = statement[index + 1];
    if (char === '-' && next === '-') {
      index += 2;
      while (index < statement.length && statement[index] !== '\n' && statement[index] !== '\r') index += 1;
      continue;
    }
    if (char === '/' && next === '*') {
      const end = statement.indexOf('*/', index + 2);
      if (end < 0) throw new Error('SQL 块注释未闭合');
      index = end + 2;
      continue;
    }
    if (char === "'") {
      const start = index;
      index += 1;
      let closed = false;
      while (index < statement.length) {
        if (statement[index] !== "'") {
          index += 1;
        } else if (statement[index + 1] === "'") {
          index += 2;
        } else {
          index += 1;
          closed = true;
          break;
        }
      }
      if (!closed) throw new Error('SQL 字符串字面量未闭合');
      if (index <= start) index = start + 1;
      continue;
    }
    if (char === ',') {
      commaDepths.add(depth);
      index += 1;
      continue;
    }
    if (char === '(') {
      commaDepths.delete(depth);
      depth += 1;
      index += 1;
      continue;
    }
    if (char === ')') {
      depth = Math.max(0, depth - 1);
      index += 1;
      continue;
    }
    if (char === '"' || char === '`' || char === '[') {
      const opener = char as '"' | '`' | '[';
      const close = opener === '[' ? ']' : opener;
      const start = index;
      let value = '';
      index += 1;
      let closed = false;
      while (index < statement.length) {
        if (statement[index] !== close) {
          value += statement[index];
          index += 1;
        } else if (opener !== '[' && statement[index + 1] === close) {
          value += close;
          index += 2;
        } else {
          index += 1;
          closed = true;
          break;
        }
      }
      if (!closed) throw new Error('SQL 标识符引号未闭合');
      result.push({
        start,
        end: index,
        value,
        raw: statement.slice(start, index),
        quote: opener,
        depth,
        commaBefore: commaDepths.delete(depth),
      });
      continue;
    }
    if (isSqlWordStart(char)) {
      const start = index;
      index += 1;
      while (index < statement.length && isSqlWordPart(statement[index])) index += 1;
      const value = statement.slice(start, index);
      result.push({
        start,
        end: index,
        value,
        raw: value,
        quote: null,
        depth,
        commaBefore: commaDepths.delete(depth),
      });
      continue;
    }
    index += 1;
  }
  return result;
}

function isKeyword(token: SqlToken | undefined, keyword: string): boolean {
  return !!token && token.quote === null && token.value.toUpperCase() === keyword;
}

function isKeywordToken(token: SqlToken | undefined): boolean {
  return !!token && token.quote === null && SQL_KEYWORDS.has(token.value.toLowerCase());
}

function isDotBetween(statement: string, left: SqlToken, right: SqlToken): boolean {
  return /^\s*\.\s*$/.test(statement.slice(left.end, right.start));
}

function formatIdentifierForToken(value: string, quote: SqlTokenQuote): string {
  if (quote === '"') return `"${value.replace(/"/g, '""')}"`;
  if (quote === '`') return `\`${value.replace(/`/g, '``')}\``;
  if (quote === '[') return `[${value.replace(/]/g, ']]')}]`;
  if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(value) && !SQL_KEYWORDS.has(value.toLowerCase())) return value;
  return quoteSqlIdent(value);
}

// ── Alias registries ──────────────────────────────────────────────

interface TableAliasRegistry {
  byAlias: Map<string, string>;
  conflicts: Set<string>;
  byTableName: Map<string, SheetSqlMapping>;
}

function buildTableAliasRegistry(mappings: readonly SheetSqlMapping[]): TableAliasRegistry {
  const byAlias = new Map<string, string>();
  const conflicts = new Set<string>();
  const byTableName = new Map<string, SheetSqlMapping>();
  const record = (aliasRaw: unknown, tableName: string): void => {
    const key = canonicalizeIdentifier(aliasRaw);
    if (!key) return;
    if (conflicts.has(key)) return;
    const existing = byAlias.get(key);
    if (existing && existing.toLowerCase() !== tableName.toLowerCase()) {
      byAlias.delete(key);
      conflicts.add(key);
      return;
    }
    byAlias.set(key, tableName);
  };
  for (const mapping of mappings) {
    const tableName = String(mapping?.tableName ?? '');
    if (!tableName) continue;
    byTableName.set(tableName.toLowerCase(), mapping);
    record(tableName, tableName);
  }
  for (const mapping of mappings) {
    const tableName = String(mapping?.tableName ?? '');
    if (!tableName) continue;
    for (const alias of mapping.tableAliases || []) record(alias, tableName);
    record(mapping.name, tableName);
    record(mapping.uid, tableName);
    record(mapping.sheetKey, tableName);
  }
  return { byAlias, conflicts, byTableName };
}

interface ColumnAliasRegistry {
  aliasToSql: Map<string, string>;
  conflicts: Set<string>;
}

function buildColumnAliasRegistry(mapping: SheetSqlMapping): ColumnAliasRegistry {
  const aliasToSql = new Map<string, string>();
  const conflicts = new Set<string>();
  const record = (aliasRaw: unknown, sqlName: string): void => {
    const key = canonicalizeIdentifier(aliasRaw);
    if (!key) return;
    if (conflicts.has(key)) return;
    const existing = aliasToSql.get(key);
    if (existing && existing.toLowerCase() !== sqlName.toLowerCase()) {
      aliasToSql.delete(key);
      conflicts.add(key);
      return;
    }
    aliasToSql.set(key, sqlName);
  };
  const columns = Array.isArray(mapping.columns) ? mapping.columns : [];
  for (const column of columns) record(column.sqlName, column.sqlName);
  for (const column of columns) {
    if (column.isRowId || column.sqlName.toLowerCase() === 'row_id') {
      record('row_id', column.sqlName);
      record('行号', column.sqlName);
    }
    if (column.displayName) record(column.displayName, column.sqlName);
    const header = mapping.headers?.[column.sourceIndex];
    if (typeof header === 'string') record(header, column.sqlName);
  }
  const physicalNames = new Map(columns.map(column => [column.sqlName.toLowerCase(), column.sqlName]));
  for (const [sqlName, aliases] of Object.entries(mapping.columnAliases || {})) {
    const target = physicalNames.get(String(sqlName).toLowerCase());
    if (!target || !Array.isArray(aliases)) continue;
    for (const alias of aliases) record(alias, target);
  }
  return { aliasToSql, conflicts };
}

// ── CTE detection ─────────────────────────────────────────────────

function collectCteNames(tokens: readonly SqlToken[], startIndex = 0): { names: Set<string>; declarationIndices: Set<number> } {
  const names = new Set<string>();
  const declarationIndices = new Set<number>();
  for (let index = startIndex; index < tokens.length; index += 1) {
    if (!isKeyword(tokens[index], 'WITH')) continue;
    const depth = tokens[index].depth;
    let cursor = index + 1;
    if (isKeyword(tokens[cursor], 'RECURSIVE')) {
      declarationIndices.add(cursor);
      cursor += 1;
    }
    while (cursor < tokens.length) {
      const name = tokens[cursor];
      if (!name || name.depth !== depth) break;
      if (isKeywordToken(name)) break;
      names.add(canonicalizeIdentifier(name.value));
      declarationIndices.add(cursor);
      cursor += 1;
      if (tokens[cursor] && tokens[cursor].depth === depth + 1) {
        const listDepth = tokens[cursor].depth;
        while (tokens[cursor] && tokens[cursor].depth >= listDepth) {
          if (tokens[cursor].depth === listDepth) declarationIndices.add(cursor);
          cursor += 1;
        }
      }
      if (!isKeyword(tokens[cursor], 'AS')) break;
      declarationIndices.add(cursor);
      cursor += 1;
      if (isKeyword(tokens[cursor], 'NOT') && isKeyword(tokens[cursor + 1], 'MATERIALIZED')) {
        declarationIndices.add(cursor);
        declarationIndices.add(cursor + 1);
        cursor += 2;
      } else if (isKeyword(tokens[cursor], 'MATERIALIZED')) {
        declarationIndices.add(cursor);
        cursor += 1;
      }
      if (!tokens[cursor] || tokens[cursor].depth !== depth + 1) break;
      const bodyDepth = tokens[cursor].depth;
      while (tokens[cursor] && tokens[cursor].depth >= bodyDepth) cursor += 1;
      if (tokens[cursor] && tokens[cursor].depth === depth && tokens[cursor].commaBefore) {
        cursor += 1;
        continue;
      }
      break;
    }
  }
  return { names, declarationIndices };
}

// ── Mapped identifier resolution ──────────────────────────────────

export function resolveMappedSqlIdentifiers(statement: string, mappings: readonly SheetSqlMapping[]): string {
  if (!mappings || mappings.length === 0) return statement;
  const tokens = tokenizeSql(statement);
  if (tokens.length === 0) return statement;

  const tableRegistry = buildTableAliasRegistry(mappings);
  const columnRegistries = new Map<string, ColumnAliasRegistry>();
  const getColumnRegistry = (mapping: SheetSqlMapping): ColumnAliasRegistry => {
    const key = String(mapping.tableName ?? '').toLowerCase();
    let registry = columnRegistries.get(key);
    if (!registry) {
      registry = buildColumnAliasRegistry(mapping);
      columnRegistries.set(key, registry);
    }
    return registry;
  };

  const replacements = new Map<number, { end: number; value: string }>();
  const schedule = (token: SqlToken, target: string): void => {
    if (!target || token.value === target) return;
    replacements.set(token.start, { end: token.end, value: formatIdentifierForToken(target, token.quote) });
  };

  const { names: cteNames, declarationIndices: cteDeclarationIndices } = collectCteNames(tokens);
  const excluded = new Set<number>(cteDeclarationIndices);
  const referencedMappings: SheetSqlMapping[] = [];
  const declaredAliasMapping = new Map<string, SheetSqlMapping>();
  const qualifierMapping = new Map<string, SheetSqlMapping>();

  const addReferencedMapping = (mapping: SheetSqlMapping | undefined): void => {
    if (mapping && !referencedMappings.includes(mapping)) referencedMappings.push(mapping);
  };

  interface TableRefInfo {
    targetToken: SqlToken;
    mapping: SheetSqlMapping | undefined;
    nextIndex: number;
  }

  const resolveTableReference = (keywordTokenIndex: number, startIndex: number): TableRefInfo | null => {
    const keywordDepth = tokens[keywordTokenIndex].depth;
    const first = tokens[startIndex];
    if (!first || first.depth !== keywordDepth) return null;
    if (isKeywordToken(first)) return null;
    const chain: number[] = [startIndex];
    let cursor = startIndex;
    while (tokens[cursor + 1] && tokens[cursor + 1].depth === keywordDepth && isDotBetween(statement, tokens[cursor], tokens[cursor + 1])) {
      cursor += 1;
      chain.push(cursor);
    }
    const targetToken = tokens[cursor];
    const key = canonicalizeIdentifier(targetToken.value);
    if (cteNames.has(key) || isKeywordToken(targetToken) && targetToken.quote === null) {
      chain.forEach(index => excluded.add(index));
      return { targetToken, mapping: undefined, nextIndex: cursor + 1 };
    }
    chain.forEach(index => excluded.add(index));
    if (tableRegistry.conflicts.has(key)) {
      throw new Error(`SQL 表名「${targetToken.raw}」存在歧义，无法安全解析。`);
    }
    const physical = tableRegistry.byAlias.get(key);
    let mapping: SheetSqlMapping | undefined;
    if (physical) {
      schedule(targetToken, physical);
      mapping = tableRegistry.byTableName.get(physical.toLowerCase());
      addReferencedMapping(mapping);
    }
    let nextIndex = cursor + 1;
    const next = tokens[nextIndex];
    if (next && next.depth === keywordDepth) {
      if (isKeyword(next, 'AS')) {
        const alias = tokens[nextIndex + 1];
        if (alias && alias.depth === keywordDepth && (alias.quote !== null || !isKeywordToken(alias))) {
          excluded.add(nextIndex);
          excluded.add(nextIndex + 1);
          if (mapping) {
            declaredAliasMapping.set(canonicalizeIdentifier(alias.value), mapping);
            qualifierMapping.set(canonicalizeIdentifier(alias.value), mapping);
          }
          nextIndex += 2;
        }
      } else if (!next.commaBefore && (next.quote !== null || !isKeywordToken(next))) {
        excluded.add(nextIndex);
        if (mapping) {
          declaredAliasMapping.set(canonicalizeIdentifier(next.value), mapping);
          qualifierMapping.set(canonicalizeIdentifier(next.value), mapping);
        }
        nextIndex += 1;
      }
    }
    return { targetToken, mapping, nextIndex };
  };

  const resolveColumnForMappings = (token: SqlToken, candidateMappings: readonly SheetSqlMapping[]): string | null => {
    if (token.quote === null && isKeywordToken(token)) return null;
    const key = canonicalizeIdentifier(token.value);
    if (!key) return null;
    const targets = new Set<string>();
    for (const mapping of candidateMappings) {
      const registry = getColumnRegistry(mapping);
      if (registry.conflicts.has(key)) {
        throw new Error(`SQL 列名「${token.raw}」存在歧义，无法安全解析。`);
      }
      const target = registry.aliasToSql.get(key);
      if (target) targets.add(target);
    }
    if (targets.size === 0) return null;
    if (targets.size > 1) {
      throw new Error(`SQL 列名「${token.raw}」在多个表中存在歧义，无法安全解析。`);
    }
    return [...targets][0];
  };

  const insertColumnListIndices: number[] = [];
  // Maps an INSERT column-list token to its target table mapping.
  const insertColumnListTarget = new Map<number, SheetSqlMapping>();

  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (isKeyword(token, 'FROM') || isKeyword(token, 'JOIN')) {
      resolveTableReference(index, index + 1);
    } else if (isKeyword(token, 'INTO')) {
      const ref = resolveTableReference(index, index + 1);
      if (ref && ref.mapping) {
        const next = tokens[ref.nextIndex];
        const previous = tokens[ref.nextIndex - 1];
        if (next && previous && next.depth === token.depth + 1 && /^\s*\(\s*$/.test(statement.slice(previous.end, next.start))) {
          const columnDepth = next.depth;
          let cursor = ref.nextIndex;
          while (cursor < tokens.length && tokens[cursor].depth >= columnDepth) {
            if (tokens[cursor].depth === columnDepth) {
              insertColumnListIndices.push(cursor);
              insertColumnListTarget.set(cursor, ref.mapping);
              excluded.add(cursor);
            }
            cursor += 1;
          }
        }
      }
    } else if (isKeyword(token, 'UPDATE')) {
      let start = index + 1;
      if (isKeyword(tokens[start], 'OR')) start += 2;
      resolveTableReference(index, start);
    } else if (isKeyword(token, 'TABLE')) {
      // `DROP/ALTER/CREATE TABLE` are rejected elsewhere; no rebind.
    }
  }

  for (const index of insertColumnListIndices) {
    const token = tokens[index];
    const mapping = insertColumnListTarget.get(index);
    if (!mapping) continue;
    const target = resolveColumnForMappings(token, [mapping]);
    if (target) schedule(token, target);
  }

  // INSERT ... VALUES payload contains literals/functions only; leave identifiers untouched.
  let valuesKeywordEnd = -1;
  let valuesStopStart = Number.POSITIVE_INFINITY;
  let hasValuesRange = false;
  const firstToken = tokens[0];
  let actionIndex = 0;
  if (isKeyword(firstToken, 'WITH')) {
    actionIndex = tokens.findIndex((token, index) => index > 0 && token.depth === 0
      && (isKeyword(token, 'INSERT') || isKeyword(token, 'REPLACE') || isKeyword(token, 'UPDATE')
        || isKeyword(token, 'DELETE') || isKeyword(token, 'SELECT')));
  }
  const actionToken = tokens[actionIndex];
  if (isKeyword(actionToken, 'INSERT') || isKeyword(actionToken, 'REPLACE')) {
    const actionDepth = actionToken.depth;
    const valuesIndex = tokens.findIndex((token, index) => index > actionIndex && token.depth === actionDepth && isKeyword(token, 'VALUES'));
    if (valuesIndex >= 0) {
      hasValuesRange = true;
      valuesKeywordEnd = tokens[valuesIndex].end;
      const stopIndex = tokens.findIndex((token, index) => index > valuesIndex && token.depth === actionDepth
        && (isKeyword(token, 'ON') || isKeyword(token, 'RETURNING')));
      valuesStopStart = stopIndex >= 0 ? tokens[stopIndex].start : Number.POSITIVE_INFINITY;
    }
  }

  for (let index = 0; index < tokens.length; index += 1) {
    if (excluded.has(index)) continue;
    const token = tokens[index];
    if (token.quote === null && isKeywordToken(token)) continue;
    if (hasValuesRange && token.start > valuesKeywordEnd && token.start < valuesStopStart) continue;
    if (isKeyword(tokens[index - 1], 'AS')) continue;
    if (statement.slice(token.end).match(/^\s*\(/)) continue;

    const next = tokens[index + 1];
    if (next && next.depth === token.depth && isDotBetween(statement, token, next)) {
      const key = canonicalizeIdentifier(token.value);
      excluded.add(index);
      if (declaredAliasMapping.has(key)) continue;
      if (cteNames.has(key)) continue;
      if (tableRegistry.conflicts.has(key)) {
        throw new Error(`SQL 表名「${token.raw}」存在歧义，无法安全解析。`);
      }
      const physical = tableRegistry.byAlias.get(key);
      if (physical) {
        schedule(token, physical);
        const mapping = tableRegistry.byTableName.get(physical.toLowerCase());
        if (mapping) qualifierMapping.set(key, mapping);
      }
      continue;
    }

    const previous = tokens[index - 1];
    const qualified = previous && previous.depth === token.depth && isDotBetween(statement, previous, token);
    let candidateMappings: readonly SheetSqlMapping[];
    if (qualified) {
      const qualifierKey = canonicalizeIdentifier(previous.value);
      const mapping = qualifierMapping.get(qualifierKey);
      if (mapping) {
        candidateMappings = [mapping];
      } else if (declaredAliasMapping.has(qualifierKey)) {
        candidateMappings = [declaredAliasMapping.get(qualifierKey)!];
      } else if (cteNames.has(qualifierKey)) {
        continue;
      } else {
        candidateMappings = referencedMappings;
      }
    } else {
      candidateMappings = referencedMappings;
    }
    if (candidateMappings.length === 0) continue;
    const target = resolveColumnForMappings(token, candidateMappings);
    if (target) schedule(token, target);
  }

  if (replacements.size === 0) return statement;
  let result = statement;
  const ordered = [...replacements.entries()].sort((left, right) => right[0] - left[0]);
  for (const [start, { end, value }] of ordered) {
    result = `${result.slice(0, start)}${value}${result.slice(end)}`;
  }
  return result;
}

// ── AI SQL preparation ────────────────────────────────────────────

export interface NormalizeAiSqlOptions {
  /** Validate resolved statements with `validateRestrictedSqlDml` (default true). */
  validateDml?: boolean;
  allowSchemaStatements?: boolean;
  /** Throw instead of returning `valid: false` on errors. */
  strict?: boolean;
}

export interface NormalizeAiSqlResult {
  statements: string[];
  rawStatements: string[];
  errors: string[];
  valid: boolean;
}

function stripMarkdownFences(sql: string): string {
  const text = String(sql ?? '');
  const fencePattern = /```[ \t]*([A-Za-z0-9_-]*)[ \t]*\r?\n([\s\S]*?)```/g;
  const sqlBlocks: string[] = [];
  const otherBlocks: string[] = [];
  let match: RegExpExecArray | null;
  while ((match = fencePattern.exec(text)) !== null) {
    const language = match[1].trim().toLowerCase();
    const content = match[2].trim();
    if (!content) continue;
    if (!language || language === 'sql' || language === 'sqlite') sqlBlocks.push(content);
    else otherBlocks.push(content);
  }
  if (sqlBlocks.length > 0) return sqlBlocks.join('\n');
  if (otherBlocks.length > 0) return otherBlocks.join('\n');
  return text.replace(/```(?:sql|sqlite)?/gi, '').trim();
}

export function normalizeAiSql(
  sql: string,
  mappings: readonly SheetSqlMapping[],
  options: NormalizeAiSqlOptions = {},
): NormalizeAiSqlResult {
  const cleaned = normalizeSqlStructure(stripMarkdownFences(sql));
  let rawStatements: string[];
  try {
    rawStatements = splitSqlStatements(cleaned, { strictQuotes: true });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (options.strict) throw new Error(message);
    return { statements: [], rawStatements: [], errors: [message], valid: false };
  }
  const statements: string[] = [];
  const errors: string[] = [];
  rawStatements.forEach((statement, index) => {
    try {
      const resolved = resolveMappedSqlIdentifiers(statement, mappings);
      const normalized = normalizeStatementValues(resolved).trim();
      if (normalized) statements.push(normalized);
    } catch (error) {
      errors.push(`第 ${index + 1} 条语句：${error instanceof Error ? error.message : String(error)}`);
    }
  });
  if (errors.length === 0 && options.validateDml !== false && statements.length > 0) {
    const validation = validateRestrictedSqlDml(statements.join(';\n'), {
      allowSchemaStatements: options.allowSchemaStatements === true,
    });
    if (!validation.valid) errors.push(...validation.errors);
  }
  const valid = errors.length === 0;
  if (!valid && options.strict) throw new Error(errors.join('；'));
  return { statements, rawStatements, errors, valid };
}

function qualifiedTailToken(statement: string, tokens: readonly SqlToken[], startIndex: number): SqlToken | undefined {
  let index = startIndex;
  let token = tokens[index];
  if (!token) return undefined;
  while (tokens[index + 1] && tokens[index + 1].depth === token.depth && isDotBetween(statement, token, tokens[index + 1])) {
    index += 1;
    token = tokens[index];
  }
  return token;
}

/** Extracts mutation target table names (INSERT/REPLACE/UPDATE/DELETE) from statements. */
export function extractMutationTableNames(statements: readonly string[]): string[] {
  const names: string[] = [];
  for (const statement of statements) {
    if (typeof statement !== 'string' || !statement.trim()) continue;
    try {
      const tokens = tokenizeSql(statement);
      if (tokens.length === 0) continue;
      let actionIndex = 0;
      if (isKeyword(tokens[0], 'WITH')) {
        actionIndex = tokens.findIndex((token, index) => index > 0 && token.depth === 0
          && (isKeyword(token, 'INSERT') || isKeyword(token, 'REPLACE') || isKeyword(token, 'UPDATE') || isKeyword(token, 'DELETE')));
      }
      const action = tokens[actionIndex];
      if (!action || action.quote !== null) continue;
      const upper = action.value.toUpperCase();
      let target: SqlToken | undefined;
      if (upper === 'INSERT' || upper === 'REPLACE') {
        let cursor = actionIndex + 1;
        if (upper === 'INSERT' && isKeyword(tokens[cursor], 'OR')) cursor += 2;
        if (isKeyword(tokens[cursor], 'INTO')) target = qualifiedTailToken(statement, tokens, cursor + 1);
      } else if (upper === 'UPDATE') {
        let cursor = actionIndex + 1;
        if (isKeyword(tokens[cursor], 'OR')) cursor += 2;
        if (!isKeyword(tokens[cursor], 'SET')) target = qualifiedTailToken(statement, tokens, cursor);
      } else if (upper === 'DELETE') {
        if (isKeyword(tokens[actionIndex + 1], 'FROM')) target = qualifiedTailToken(statement, tokens, actionIndex + 2);
      }
      if (target) names.push(target.value);
    } catch {
      // Malformed statements are reported by normalizeAiSql/evaluate boundaries.
    }
  }
  return names;
}

export function mapTableNamesToSheetKeys(tableNames: readonly string[], mappings: readonly SheetSqlMapping[]): string[] {
  if (!tableNames || tableNames.length === 0 || !mappings || mappings.length === 0) return [];
  const registry = buildTableAliasRegistry(mappings);
  const keys: string[] = [];
  for (const rawName of tableNames) {
    const key = canonicalizeIdentifier(rawName);
    if (!key || registry.conflicts.has(key)) continue;
    const physical = registry.byAlias.get(key);
    if (!physical) continue;
    const mapping = registry.byTableName.get(physical.toLowerCase());
    const sheetKey = mapping?.sheetKey;
    if (sheetKey && !keys.includes(sheetKey)) keys.push(sheetKey);
  }
  return keys;
}
