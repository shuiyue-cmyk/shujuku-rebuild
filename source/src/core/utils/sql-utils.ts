import { pinyin } from 'pinyin-pro';

// ── SQL statement splitting ───────────────────────────────────────

export interface SplitSqlStatementsOptions {
  /** Reject an unterminated string literal instead of keeping the remaining text. */
  strictQuotes?: boolean;
}

export interface SqlScanResult {
  statements: string[];
  openQuote: boolean;
}

/**
 * Splits SQL into statements on top-level semicolons.
 * Single quotes, double quotes, backticks, bracket identifiers and both
 * comment forms are stripped or ignored according to SQLite rules so that
 * write-time splitting and replay-time splitting always agree.
 */
export function scanSqlStatements(sql: string): SqlScanResult {
  const source = String(sql ?? '');
  const statements: string[] = [];
  let current = '';
  let quote: string | null = null;
  const pushCurrent = (): void => {
    const trimmed = current.trim();
    if (trimmed) statements.push(trimmed);
    current = '';
  };

  for (let index = 0; index < source.length; index += 1) {
    const char = source[index];
    const next = source[index + 1];

    if (quote) {
      current += char;
      if (char === quote) {
        // Bracket identifiers have no escape form; the others double the quote.
        if (quote !== ']' && next === quote) {
          current += next;
          index += 1;
        } else {
          quote = null;
        }
      }
      continue;
    }

    if (char === '-' && next === '-') {
      const lineEnd = source.indexOf('\n', index + 2);
      if (lineEnd === -1) break;
      current += '\n';
      index = lineEnd;
      continue;
    }
    if (char === '/' && next === '*') {
      const commentEnd = source.indexOf('*/', index + 2);
      current += ' ';
      if (commentEnd === -1) break;
      index = commentEnd + 1;
      continue;
    }
    if (char === "'" || char === '"' || char === '`') {
      quote = char;
      current += char;
      continue;
    }
    if (char === '[') {
      quote = ']';
      current += char;
      continue;
    }
    if (char === ';') {
      pushCurrent();
      continue;
    }
    current += char;
  }

  pushCurrent();
  return { statements, openQuote: quote !== null };
}

export function splitSqlStatements(sql: string, options: SplitSqlStatementsOptions = {}): string[] {
  const { statements, openQuote } = scanSqlStatements(sql);
  if (openQuote && options.strictQuotes) throw new Error('SQL 字符串字面量未闭合');
  return statements;
}

// ── Restricted DML validation ─────────────────────────────────────

export interface RestrictedSqlValidationOptions {
  /** Schema migrations legitimately create/alter/drop tables and inspect pragmas. */
  allowSchemaStatements?: boolean;
}

export interface RestrictedSqlValidationResult {
  valid: boolean;
  errors: string[];
  statements: string[];
}

interface SqlWord {
  upper: string;
  depth: number;
}

const DML_KEYWORDS = new Set(['SELECT', 'INSERT', 'UPDATE', 'DELETE']);
const SCHEMA_KEYWORDS = new Set(['CREATE', 'DROP', 'ALTER', 'PRAGMA', 'REINDEX', 'ANALYZE']);
const ALWAYS_FORBIDDEN_KEYWORDS = new Set([
  'ATTACH', 'DETACH', 'VACUUM', 'BEGIN', 'COMMIT', 'ROLLBACK', 'SAVEPOINT', 'RELEASE', 'LOAD_EXTENSION',
]);
const DESTRUCTIVE_KEYWORDS = new Set(['DROP', 'ALTER', 'CREATE', 'PRAGMA', 'REINDEX', 'ANALYZE', 'TRUNCATE']);

function tokenizeSqlWords(statement: string): SqlWord[] {
  const words: SqlWord[] = [];
  let depth = 0;
  let quote: string | null = null;
  let index = 0;

  while (index < statement.length) {
    const char = statement[index];
    const next = statement[index + 1];

    if (quote) {
      if (char === quote) {
        if (quote !== ']' && next === quote) {
          index += 2;
          continue;
        }
        quote = null;
      }
      index += 1;
      continue;
    }
    if (char === '-' && next === '-') {
      const lineEnd = statement.indexOf('\n', index + 2);
      index = lineEnd === -1 ? statement.length : lineEnd + 1;
      continue;
    }
    if (char === '/' && next === '*') {
      const commentEnd = statement.indexOf('*/', index + 2);
      index = commentEnd === -1 ? statement.length : commentEnd + 2;
      continue;
    }
    if (char === "'" || char === '"' || char === '`') {
      quote = char;
      index += 1;
      continue;
    }
    if (char === '[') {
      quote = ']';
      index += 1;
      continue;
    }
    if (char === '(') {
      depth += 1;
      index += 1;
      continue;
    }
    if (char === ')') {
      depth = Math.max(0, depth - 1);
      index += 1;
      continue;
    }
    if (/[A-Za-z_]/.test(char)) {
      let end = index + 1;
      while (end < statement.length && /[A-Za-z0-9_$]/.test(statement[end])) end += 1;
      words.push({ upper: statement.slice(index, end).toUpperCase(), depth });
      index = end;
      continue;
    }
    index += 1;
  }
  return words;
}

function validateSingleStatement(statement: string, allowSchema: boolean): string | null {
  const words = tokenizeSqlWords(statement);
  if (words.length === 0) return null;
  const first = words[0].upper;

  if (first === 'WITH') {
    const mainVerb = words.slice(1).find((word) => word.depth === 0
      && (DML_KEYWORDS.has(word.upper) || SCHEMA_KEYWORDS.has(word.upper) || word.upper === 'REPLACE' || word.upper === 'VALUES'));
    if (!mainVerb || !DML_KEYWORDS.has(mainVerb.upper)) {
      return `不允许的语句类型：WITH ${mainVerb ? mainVerb.upper : '(未知)'}`;
    }
  } else if (DML_KEYWORDS.has(first)) {
    // Allowed DML statement.
  } else if (allowSchema && SCHEMA_KEYWORDS.has(first)) {
    // Allowed schema migration statement.
  } else {
    return `不允许的语句类型：${first}`;
  }

  const allowedDestructive = allowSchema;
  for (const word of words) {
    if (ALWAYS_FORBIDDEN_KEYWORDS.has(word.upper)) return `禁止的 SQL 关键字：${word.upper}`;
    if (!allowedDestructive && DESTRUCTIVE_KEYWORDS.has(word.upper)) {
      return `禁止的 SQL 关键字：${word.upper}`;
    }
  }
  return null;
}

/**
 * Validates that every statement is read-only/DML SQL and contains no
 * destructive DDL, file/pragma access, vacuum, or transaction control.
 */
export function validateRestrictedSqlDml(
  sql: string,
  options: RestrictedSqlValidationOptions = {},
): RestrictedSqlValidationResult {
  let statements: string[];
  try {
    statements = splitSqlStatements(sql, { strictQuotes: true });
  } catch (error) {
    return { valid: false, errors: [error instanceof Error ? error.message : String(error)], statements: [] };
  }

  const allowSchema = options.allowSchemaStatements === true;
  const errors: string[] = [];
  statements.forEach((statement, index) => {
    const error = validateSingleStatement(statement, allowSchema);
    if (error) errors.push(`第 ${index + 1} 条语句：${error}`);
  });
  return { valid: errors.length === 0, errors, statements };
}

// ── Deterministic SQLite identifiers ──────────────────────────────

const MAX_SQL_IDENTIFIER_LENGTH = 48;

const SQLITE_RESERVED_IDENTIFIERS = new Set([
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

function canonicalizeIdentifierSource(value: unknown): string {
  return String(value ?? '').normalize('NFKC').trim().replace(/\s+/g, ' ').toLocaleLowerCase('en-US');
}

function fnv1aBase36(text: string): string {
  let hash = 2166136261;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

function slugifyIdentifier(value: string): string {
  const romanized = pinyin(value, {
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
    .slice(0, MAX_SQL_IDENTIFIER_LENGTH)
    .replace(/_+$/g, '');
}

/**
 * Maps any display name (including Chinese/Unicode) to a deterministic,
 * SQLite-safe ASCII identifier. Reserved words, leading digits and reserved
 * prefixes are prefixed with `col_`.
 */
export function toSqlIdentifier(raw: string): string {
  const canonical = canonicalizeIdentifierSource(raw);
  if (!canonical) return 'col';
  const slug = slugifyIdentifier(canonical);
  if (!slug) return `col_${fnv1aBase36(canonical)}`;
  if (/^[0-9]/.test(slug) || slug === 'row_id' || SQLITE_RESERVED_IDENTIFIERS.has(slug)
    || slug.startsWith('sqlite_') || canonical.startsWith('_acu_')) {
    return `col_${slug}`;
  }
  return slug;
}

export function quoteSqlIdent(ident: string): string {
  return `"${String(ident ?? '').replace(/"/g, '""')}"`;
}

// ── DDL column parsing ────────────────────────────────────────────

export interface DdlColumn {
  name: string;
  declaredType: string | null;
  comment: string | null;
  definition: string;
  isPrimaryKey: boolean;
  isNotNull: boolean;
  hasDefault: boolean;
  defaultExpression: string | null;
}

export interface ParsedDdl {
  tableName: string | null;
  columns: DdlColumn[];
}

interface SqlBounds {
  tableName: string;
  openingIndex: number;
  closingIndex: number;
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

function readSqlIdentifierToken(sql: string, start: number): { raw: string; end: number } | null {
  if (start >= sql.length) return null;
  const opener = sql[start];
  if (opener === '"' || opener === '`' || opener === '[') {    const close = opener === '[' ? ']' : opener;
    const allowDoubled = opener !== '[';
    let index = start + 1;
    while (index < sql.length) {
      if (sql[index] === close) {
        if (allowDoubled && sql[index + 1] === close) {
          index += 2;
          continue;
        }
        return { raw: sql.slice(start, index + 1), end: index + 1 };
      }
      index += 1;
    }
    return { raw: sql.slice(start), end: sql.length };
  }
  let end = start;
  while (end < sql.length && !/[\s,(]/.test(sql[end])) end += 1;
  return end > start ? { raw: sql.slice(start, end), end } : null;
}

function unquoteSqlIdentifier(raw: string): string {
  const text = raw.trim();
  if (text.startsWith('"') && text.endsWith('"') && text.length >= 2) return text.slice(1, -1).replace(/""/g, '"');
  if (text.startsWith('`') && text.endsWith('`') && text.length >= 2) return text.slice(1, -1).replace(/``/g, '`');
  if (text.startsWith('[') && text.endsWith(']') && text.length >= 2) return text.slice(1, -1).replace(/\]\]/g, ']');
  return text;
}

function findCreateTableBounds(sql: string): SqlBounds | null {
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
  const token = readSqlIdentifierToken(sql, index);
  if (!token) return null;
  index = skipSqlTrivia(sql, token.end);
  if (sql[index] !== '(') return null;

  const openingIndex = index;
  let depth = 0;
  let quote: string | null = null;
  for (; index < sql.length; index += 1) {
    const char = sql[index];
    if (quote) {
      if (quote === ']' ? char === ']' : char === quote) {
        if (quote !== ']' && sql[index + 1] === quote) index += 1;
        else quote = null;
      }
      continue;
    }
    if (char === '-' && sql[index + 1] === '-') {
      index = skipSqlTrivia(sql, index) - 1;
      continue;
    }
    if (char === '/' && sql[index + 1] === '*') {
      index = skipSqlTrivia(sql, index) - 1;
      continue;
    }
    if (char === "'" || char === '"' || char === '`') {
      quote = char;
      continue;
    }
    if (char === '[') {
      quote = ']';
      continue;
    }
    if (char === '(') depth += 1;
    if (char === ')' && --depth === 0) {
      return { tableName: unquoteSqlIdentifier(token.raw), openingIndex, closingIndex: index };
    }
  }
  return null;
}

interface DefinitionChunk {
  start: number;
  text: string;
}

interface LineComment {
  offset: number;
  line: number;
  text: string;
}

function splitDefinitionChunks(body: string): { chunks: DefinitionChunk[]; comments: LineComment[] } {
  const chunks: DefinitionChunk[] = [];
  const comments: LineComment[] = [];
  let chunkStart = 0;
  let depth = 0;
  let quote: string | null = null;

  const lineAt = (offset: number): number => {
    let count = 0;
    for (let index = 0; index < offset; index += 1) if (body[index] === '\n') count += 1;
    return count;
  };

  for (let index = 0; index < body.length; index += 1) {
    const char = body[index];
    if (quote) {
      if (char === quote) {
        if (quote !== ']' && body[index + 1] === quote) index += 1;
        else quote = null;
      }
      continue;
    }
    if (char === '-' && body[index + 1] === '-') {
      const lineEnd = body.indexOf('\n', index + 2);
      const end = lineEnd === -1 ? body.length : lineEnd;
      comments.push({
        offset: index,
        line: lineAt(index),
        text: body.slice(index + 2, end).trim().replace(/\s*,\s*$/, '').trim(),
      });
      index = end - 1;
      continue;
    }
    if (char === '/' && body[index + 1] === '*') {
      const blockEnd = body.indexOf('*/', index + 2);
      index = blockEnd === -1 ? body.length : blockEnd + 1;
      continue;
    }
    if (char === "'" || char === '"' || char === '`') {
      quote = char;
      continue;
    }
    if (char === '[') {
      quote = ']';
      continue;
    }
    if (char === '(') depth += 1;
    else if (char === ')') depth = Math.max(0, depth - 1);
    else if (char === ',' && depth === 0) {
      chunks.push({ start: chunkStart, text: body.slice(chunkStart, index) });
      chunkStart = index + 1;
    }
  }
  chunks.push({ start: chunkStart, text: body.slice(chunkStart) });
  return { chunks, comments };
}

function stripSqlComments(text: string): string {
  let result = '';
  let quote: string | null = null;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (quote) {
      result += char;
      if (char === quote) {
        if (quote !== ']' && text[index + 1] === quote) {
          result += text[index + 1];
          index += 1;
        } else {
          quote = null;
        }
      }
      continue;
    }
    if (char === "'" || char === '"' || char === '`') {
      quote = char;
      result += char;
      continue;
    }
    if (char === '[') {
      quote = ']';
      result += char;
      continue;
    }
    if (char === '/' && text[index + 1] === '*') {
      const end = text.indexOf('*/', index + 2);
      if (end < 0) break;
      result += ' ';
      index = end + 1;
      continue;
    }
    if (char === '-' && text[index + 1] === '-') {
      const lineEnd = text.indexOf('\n', index + 2);
      if (lineEnd < 0) break;
      result += '\n';
      index = lineEnd;
      continue;
    }
    result += char;
  }
  return result;
}

function extractUppercaseWords(text: string): string[] {
  const words: string[] = [];
  let current = '';
  let depth = 0;
  let quote: string | null = null;
  const flush = (): void => {
    if (current) words.push(current.toUpperCase());
    current = '';
  };
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (quote) {
      if (quote === '[' ? char === ']' : char === quote) {
        if (quote !== '[' && text[index + 1] === quote) index += 1;
        else quote = null;
      }
      continue;
    }
    if (char === "'" || char === '"' || char === '`' || char === '[') {
      flush();
      quote = char;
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
    if (depth === 0 && /[A-Za-z0-9_$]/.test(char)) {
      current += char;
    } else {
      flush();
    }
  }
  flush();
  return words;
}

function hasSequentialWords(words: readonly string[], first: string, second: string): boolean {
  return words.some((word, index) => word === first && words[index + 1] === second);
}

function extractDefaultExpression(code: string): string | null {
  let quote: string | null = null;
  let depth = 0;
  for (let index = 0; index < code.length; index += 1) {
    const char = code[index];
    if (quote) {
      if (quote === '[' ? char === ']' : char === quote) {
        if (quote !== '[' && code[index + 1] === quote) index += 1;
        else quote = null;
      }
      continue;
    }
    if (char === "'" || char === '"' || char === '`' || char === '[') {
      quote = char;
      continue;
    }
    if (char === '(') {
      depth += 1;
      continue;
    }
    if (char === ')') {
      depth = Math.max(0, depth - 1);
      continue;
    }
    if (depth !== 0 || code.slice(index, index + 7).toUpperCase() !== 'DEFAULT') continue;
    if (/[A-Z0-9_$]/i.test(code[index - 1] ?? '') || /[A-Z0-9_$]/i.test(code[index + 7] ?? '')) continue;
    const start = skipSqlTrivia(code, index + 7);
    return readDefaultToken(code, start);
  }
  return null;
}

function readDefaultToken(code: string, start: number): string | null {
  if (start >= code.length) return null;
  if (code[start] === "'") {
    let index = start + 1;
    while (index < code.length) {
      if (code[index] === "'") {
        if (code[index + 1] === "'") {
          index += 2;
          continue;
        }
        return code.slice(start, index + 1);
      }
      index += 1;
    }
    return null;
  }
  if (code[start] === '(') {
    let depth = 0;
    let quote: string | null = null;
    for (let index = start; index < code.length; index += 1) {
      const char = code[index];
      if (quote) {
        if (char === quote) {
          if (code[index + 1] === quote) index += 1;
          else quote = null;
        }
        continue;
      }
      if (char === "'" || char === '"') {
        quote = char;
        continue;
      }
      if (char === '(') depth += 1;
      if (char === ')' && --depth === 0) return code.slice(start, index + 1);
    }
    return code.slice(start).trim() || null;
  }
  const literal = code.slice(start).match(/^(?:X'(?:[0-9A-F]{2})*'|NULL|TRUE|FALSE|[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)/i);
  if (literal) return literal[0];
  const word = code.slice(start).match(/^[A-Za-z_][A-Za-z0-9_]*/);
  return word ? word[0] : null;
}

/** True when the text is one CREATE TABLE statement (table options, trailing semicolons/comments allowed). */
export function isStandaloneCreateTableDdl(ddl: string): boolean {
  const sql = String(ddl ?? '');
  const bounds = findCreateTableBounds(sql);
  if (!bounds) return false;
  let index = bounds.closingIndex + 1;
  for (;;) {
    index = skipSqlTrivia(sql, index);
    if (index >= sql.length) return true;
    if (sql[index] === ';' || sql[index] === ',') {
      index += 1;
      continue;
    }
    const without = matchSqlKeyword(sql, index, 'WITHOUT');
    if (without >= 0) {
      const rowidEnd = matchSqlKeyword(sql, skipSqlTrivia(sql, without), 'ROWID');
      if (rowidEnd < 0) return false;
      index = rowidEnd;
      continue;
    }
    const strict = matchSqlKeyword(sql, index, 'STRICT');
    if (strict >= 0) {
      index = strict;
      continue;
    }
    return false;
  }
}

/**
 * Extracts the CREATE TABLE name and top-level column definitions.
 * Table-level constraints are skipped; column comments are attached from
 * same-line `--` comments outside literals.
 */
export function parseDdlColumns(ddl: string): ParsedDdl {
  const sql = String(ddl ?? '');
  const bounds = findCreateTableBounds(sql);
  if (!bounds) return { tableName: null, columns: [] };

  const body = sql.slice(bounds.openingIndex + 1, bounds.closingIndex);
  const { chunks, comments } = splitDefinitionChunks(body);

  interface PendingColumn {
    column: DdlColumn | null;
    startOffset: number;
    startLine: number;
  }
  const pending: PendingColumn[] = [];
  let scannedOffset = 0;
  let currentLine = 0;
  for (const chunk of chunks) {
    const leading = skipSqlTrivia(chunk.text, 0);
    const rawStart = chunk.start + leading;
    while (scannedOffset < rawStart) {
      if (body[scannedOffset] === '\n') currentLine += 1;
      scannedOffset += 1;
    }
    const line = currentLine;
    const code = stripSqlComments(chunk.text).trim();
    if (!code) continue;
    if (/^(?:PRIMARY\s+KEY|FOREIGN\s+KEY|UNIQUE|CHECK|CONSTRAINT)\b/i.test(code)) {
      pending.push({ column: null, startOffset: rawStart, startLine: line });
      continue;
    }
    const nameMatch = code.match(/^("(?:[^"]|"")*"|`(?:[^`]|``)*`|\[(?:[^\]]|\]\])*\]|[^\s,()]+)/);
    if (!nameMatch) continue;
    const rawName = nameMatch[1];
    const name = unquoteSqlIdentifier(rawName);
    const rest = code.slice(rawName.length).trim();
    const declaredTypeMatch = rest.match(/^([A-Za-z_][A-Za-z0-9_]*)/);
    const words = extractUppercaseWords(code);
    const defaultExpression = extractDefaultExpression(code);
    const column: DdlColumn = {
      name,
      declaredType: declaredTypeMatch ? declaredTypeMatch[1].toUpperCase() : null,
      comment: null,
      definition: code.replace(/\s+/g, ' ').trim(),
      isPrimaryKey: hasSequentialWords(words, 'PRIMARY', 'KEY'),
      isNotNull: hasSequentialWords(words, 'NOT', 'NULL'),
      hasDefault: defaultExpression !== null,
      defaultExpression,
    };
    pending.push({ column, startOffset: rawStart, startLine: line });
  }

  for (const comment of comments) {
    let owner: PendingColumn | null = null;
    for (const candidate of pending) {
      if (candidate.startLine === comment.line && candidate.startOffset < comment.offset) owner = candidate;
      else if (candidate.startLine > comment.line) break;
    }
    if (owner?.column && comment.text) owner.column.comment = comment.text;
  }

  return {
    tableName: bounds.tableName,
    columns: pending.map((item) => item.column).filter((column): column is DdlColumn => column !== null),
  };
}
