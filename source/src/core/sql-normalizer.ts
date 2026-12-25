/**
 * core/sql-normalizer.ts — SQL structure normalization, statement splitting,
 * and read-only SQL validation.
 *
 * Full semantic parity with legacy sql-normalizer.ts, sql-statement-splitter.ts,
 * and read-only-sql-validation.ts (extended with BEGIN...END block tracking and
 * standalone VALUES support).
 *
 * Zero global mutable state, zero dependencies outside core.
 */

// ─── Fullwidth Structure Normalization ──────────────────────────────────────

const FULLWIDTH_TO_ASCII: Readonly<Record<string, string>> = {
  '＝': '=',
  '＞': '>',
  '＜': '<',
  '＋': '+',
  '－': '-',
  '＊': '*',
  '／': '/',
  '（': '(',
  '）': ')',
  '，': ',',
  '；': ';',
  '\u3000': ' ',
};

const FULLWIDTH_KEYS = Object.keys(FULLWIDTH_TO_ASCII);

function readSqlProtectedEnd(sql: string, index: number): number {
  const char = sql[index]!;
  if (char === '-' && sql[index + 1] === '-') {
    const end = sql.indexOf('\n', index + 2);
    return end < 0 ? sql.length : end;
  }
  if (char === '/' && sql[index + 1] === '*') {
    const end = sql.indexOf('*/', index + 2);
    return end < 0 ? sql.length : end + 2;
  }
  if (char !== "'" && char !== '"' && char !== '`' && char !== '[') {
    return index;
  }
  const close = char === '[' ? ']' : char;
  for (let end = index + 1; end < sql.length; end += 1) {
    if (sql[end] !== close) continue;
    if (close !== ']' && sql[end + 1] === close) {
      end += 1;
    } else if (close === ']' && sql[end + 1] === ']') {
      end += 1;
    } else {
      return end + 1;
    }
  }
  return sql.length;
}

/**
 * Repairs quote lookalikes models sometimes emit around SQL string values
 * (restored from baseline `normalizeSqlQuoteLookalikes_ACU`):
 * - zero-width characters are always dropped;
 * - `\'` is an escaped quote inside a string (rewritten to SQL `''`) when a
 *   bare `'` exists elsewhere, otherwise it was meant as the delimiter;
 * - curly/fullwidth single quotes (‘ ’ ＇) become `'` only when the text has
 *   no ASCII `'` at all, so legitimate curly quotes inside real string
 *   literals are never rewritten;
 * - curly/fullwidth double quotes (“ ” ＂) become `'` only when the text has
 *   neither ASCII `'` nor curly single quotes to serve as delimiters.
 */
export function normalizeSqlQuoteLookalikes(text: string): string {
  if (!text) return text;
  let next = text.replace(/[\u200B-\u200D\uFEFF]/g, '');
  const bare = next.replace(/\\'/g, '').includes("'");
  next = next.replace(/\\'/g, bare ? "''" : "'");
  if (!next.includes("'")) {
    if (/[‘’＇]/.test(next)) {
      next = next.replace(/[‘’＇]/g, "'");
    } else if (/[“”＂]/.test(next)) {
      next = next.replace(/[“”＂]/g, "'");
    }
  }
  return next;
}

/**
 * Removes trailing unmatched extra `)` characters (restored from baseline
 * `normalizeSqlParenBalance_ACU`): models occasionally emit one too many
 * closing parens, e.g. `VALUES ('a'))`. Only surplus right parens outside
 * string literals are stripped, and only from the tail of the statement.
 */
export function normalizeSqlParenBalance(text: string): string {
  let depth = 0;
  let surplus = 0;
  let quoted = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]!;
    if (char === "'") {
      if (quoted && text[index + 1] === "'") {
        index += 1;
        continue;
      }
      quoted = !quoted;
      continue;
    }
    if (quoted) continue;
    if (char === '(') {
      depth += 1;
    } else if (char === ')') {
      if (depth > 0) depth -= 1;
      else surplus += 1;
    }
  }
  let result = text.trimEnd();
  while (surplus > 0 && result.endsWith(')')) {
    result = result.slice(0, -1).trimEnd();
    surplus -= 1;
  }
  return result;
}

/**
 * Converts fullwidth SQL structural characters (operators, parens, commas,
 * semicolons, ideographic spaces) to ASCII outside strings, quoted identifiers,
 * and comments. String literals and comments are preserved byte-for-byte.
 */
export function normalizeSqlStructure(sql: string): string {
  if (!sql || typeof sql !== 'string') return sql;
  if (!FULLWIDTH_KEYS.some(ch => sql.includes(ch))) return sql;

  const result: string[] = [];
  for (let index = 0; index < sql.length; ) {
    const protectedEnd = readSqlProtectedEnd(sql, index);
    if (protectedEnd > index) {
      result.push(sql.slice(index, protectedEnd));
      index = protectedEnd;
    } else {
      const ch = sql[index]!;
      result.push(FULLWIDTH_TO_ASCII[ch] ?? ch);
      index += 1;
    }
  }
  return result.join('');
}

// ─── Constrained Field Value Normalization (code_index) ─────────────────────

/**
 * NFKC-normalizes a value (fullwidth alphanumerics → halfwidth), falling back
 * to a manual fullwidth→halfwidth mapping when `String.prototype.normalize`
 * is unavailable. Restored from baseline sql-normalizer.
 */
function nfkcNormalizeValue(str: string): string {
  if (typeof str.normalize === 'function') {
    return str.normalize('NFKC');
  }
  let result = '';
  for (const ch of str) {
    const code = ch.codePointAt(0)!;
    if (code >= 0xff10 && code <= 0xff19) {
      result += String.fromCodePoint(code - 0xff10 + 0x30);
    } else if (code >= 0xff21 && code <= 0xff3a) {
      result += String.fromCodePoint(code - 0xff21 + 0x41);
    } else if (code >= 0xff41 && code <= 0xff5a) {
      result += String.fromCodePoint(code - 0xff41 + 0x61);
    } else if (code === 0x3000) {
      result += ' ';
    } else {
      result += ch;
    }
  }
  return result;
}

type ConstrainedValueNormalizer = (value: string) => string;

/**
 * Whitelist of constrained columns and their value normalizers.
 * `code_index`: trim + NFKC + uppercase (target pattern `AM[0-9]{4}`).
 * No zero-padding, truncation, or prefix rewriting is performed — values that
 * still violate the column constraint are left for SQLite CHECK to reject.
 */
const FIELD_NORMALIZERS: Readonly<Record<string, ConstrainedValueNormalizer>> = {
  code_index: (value: string): string => nfkcNormalizeValue(value.trim()).toUpperCase(),
};

/** Returns true when `columnName` (case-insensitive) has a registered value normalizer. */
export function getNormalizedColumnNames(): string[] {
  return Object.keys(FIELD_NORMALIZERS);
}

/**
 * Normalizes a single constrained-field value. Non-whitelisted columns return
 * the value unchanged; `null`/`undefined` pass through as `null`.
 */
export function normalizeConstrainedValue(
  columnName: string,
  value: string | null | undefined,
): string | null {
  if (value === null || value === undefined) return null;
  if (!columnName) return value;
  const normalizer = FIELD_NORMALIZERS[columnName.toLowerCase()];
  if (!normalizer) return value;
  return normalizer(value);
}

const SQL_IDENTIFIER_TOKEN = '(?:[\\w]+|"(?:[^"]|"")*"|`(?:[^`]|``)*`|\\[[^\\]]+\\])';
const INSERT_VALUES_PATTERN = new RegExp(
  `^(INSERT\\s+(?:OR\\s+\\w+\\s+)?INTO\\s+${SQL_IDENTIFIER_TOKEN}\\s*)\\((.+?)\\)(\\s*VALUES\\s*)\\((.+)\\)(\\s*;?\\s*)$`,
  'is',
);
const UPDATE_SET_PATTERN = new RegExp(
  `^UPDATE\\s+(?:OR\\s+\\w+\\s+)?${SQL_IDENTIFIER_TOKEN}\\s+SET\\s+`,
  'i',
);
const SQL_ASSIGNMENT_PATTERN = new RegExp(`^(\\s*${SQL_IDENTIFIER_TOKEN}\\s*)=\\s*(.+)$`, 's');

function decodeIdentifierToken(token: string): string {
  const text = token.trim();
  if (text.length >= 2 && ((text[0] === '"' && text[text.length - 1] === '"') || (text[0] === '`' && text[text.length - 1] === '`'))) {
    const quote = text[0];
    return text.slice(1, -1).split(quote + quote).join(quote);
  }
  if (text.length >= 2 && text[0] === '[' && text[text.length - 1] === ']') {
    return text.slice(1, -1).split(']]').join(']');
  }
  return text;
}

/**
 * Collects indexes of top-level (paren depth 0, outside protected spans)
 * characters plus the paren-balance verdict. Scanning stops at the first
 * unmatched `)` (indexes collected up to that point are kept).
 */
function collectTopLevelSqlIndexes(sql: string): { readonly indexes: number[]; readonly balanced: boolean } {
  const indexes: number[] = [];
  let depth = 0;
  for (let index = 0; index < sql.length; index += 1) {
    const protectedEnd = readSqlProtectedEnd(sql, index);
    if (protectedEnd > index) {
      index = protectedEnd - 1;
    } else if (sql[index] === '(') {
      depth += 1;
    } else if (sql[index] === ')') {
      depth -= 1;
      if (depth < 0) return { indexes, balanced: false };
    } else if (depth === 0) {
      indexes.push(index);
    }
  }
  return { indexes, balanced: depth === 0 };
}

function findSqlTailStart(sql: string): number {
  const tail = /\s+(?:WHERE|RETURNING|ORDER\s+BY|LIMIT)\b/iy;
  for (const index of collectTopLevelSqlIndexes(sql).indexes) {
    if (sql[index] === ';') return index;
    if (!/\s/.test(sql[index]!)) continue;
    tail.lastIndex = index;
    if (tail.test(sql)) return index;
  }
  return sql.length;
}

function splitValueList(sql: string): string[] | null {
  const values: string[] = [];
  let start = 0;
  const { indexes, balanced } = collectTopLevelSqlIndexes(sql);
  for (const index of indexes) {
    if (sql[index] === ';') return null;
    if (sql[index] !== ',') continue;
    values.push(sql.slice(start, index).trim());
    start = index + 1;
  }
  values.push(sql.slice(start).trim());
  return balanced && values.every(Boolean) ? values : null;
}

function isQuotedSqlString(value: string): boolean {
  return /^'(?:[^']|'')*'$/.test(value);
}

function tryNormalizeInsertValues(sql: string, normalizedCols: readonly string[]): string {
  const insertMatch = INSERT_VALUES_PATTERN.exec(sql);
  if (!insertMatch) return sql;
  const prefix = insertMatch[1]!;
  const columnsStr = insertMatch[2]!;
  const valuesKeyword = insertMatch[3]!;
  const valuesStr = insertMatch[4]!;
  const suffix = insertMatch[5]!;
  const columns = splitValueList(columnsStr)?.map(column => column.trim()) ?? [];
  if (columns.length === 0) return sql;
  const values = splitValueList(valuesStr);
  if (!values || values.length !== columns.length) return sql;

  let hasChange = false;
  const normalizedValues: string[] = [];
  for (let i = 0; i < columns.length; i += 1) {
    const colName = decodeIdentifierToken(columns[i]!);
    const rawValue = values[i]!.trim();
    if (normalizedCols.includes(colName.toLowerCase()) && isQuotedSqlString(rawValue)) {
      const innerValue = rawValue.slice(1, -1).replace(/''/g, "'");
      const normalizedInner = normalizeConstrainedValue(colName, innerValue);
      if (normalizedInner !== null && normalizedInner !== innerValue) {
        hasChange = true;
        normalizedValues.push(`'${normalizedInner.replace(/'/g, "''")}'`);
      } else {
        normalizedValues.push(rawValue);
      }
    } else {
      normalizedValues.push(rawValue);
    }
  }
  if (!hasChange) return sql;
  return `${prefix}(${columns.join(', ')})${valuesKeyword}(${normalizedValues.join(', ')})${suffix}`;
}

function tryNormalizeUpdateValues(sql: string, normalizedCols: readonly string[]): string {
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
    const colName = decodeIdentifierToken(assignMatch[1]!.trim());
    const rawValue = assignMatch[2]!.trim();
    if (normalizedCols.includes(colName.toLowerCase()) && isQuotedSqlString(rawValue)) {
      const innerValue = rawValue.slice(1, -1).replace(/''/g, "'");
      const normalizedInner = normalizeConstrainedValue(colName, innerValue);
      if (normalizedInner !== null && normalizedInner !== innerValue) {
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

/**
 * Normalizes constrained-field values (currently `code_index`: NFKC +
 * uppercase) inside a single INSERT/UPDATE statement. Call after
 * `normalizeSqlStructure`. Statements that cannot be safely parsed into
 * column/value pairs are returned unchanged.
 */
export function normalizeStatementValues(sql: string): string {
  if (!sql || typeof sql !== 'string') return sql;
  const normalizedCols = getNormalizedColumnNames();
  if (normalizedCols.length === 0) return sql;
  const inserted = tryNormalizeInsertValues(sql, normalizedCols);
  if (inserted !== sql) return inserted;
  return tryNormalizeUpdateValues(sql, normalizedCols);
}

// ─── Statement Splitter ─────────────────────────────────────────────────────

export interface SplitSqlStatementsOptions {
  /** Throw when a string literal or quoted identifier is unterminated. Defaults to false. */
  readonly strictQuotes?: boolean;
}

function isWordChar(ch: string | undefined): boolean {
  return ch !== undefined && /[A-Za-z0-9_$]/.test(ch);
}

function matchKeywordAt(source: string, index: number, keyword: string): boolean {
  if (isWordChar(source[index - 1])) return false;
  const end = index + keyword.length;
  if (end > source.length) return false;
  if (isWordChar(source[end])) return false;
  return source.slice(index, end).toUpperCase() === keyword;
}

/**
 * Splits multi-statement SQL into individual trimmed non-empty statements,
 * respecting single-quoted strings, quoted identifiers (`"..."`, `` `...` ``,
 * `[...]`), `--` line comments, `/* ... *\/` block comments, and nested
 * `BEGIN ... END` blocks (including `CASE ... END` inside them).
 *
 * Comments are stripped following SQLite whitespace semantics so comment-only
 * segments do not yield spurious statements.
 */
export function splitSqlStatements(
  sql: string,
  options: SplitSqlStatementsOptions = {},
): string[] {
  const source = String(sql ?? '');
  const statements: string[] = [];
  let current = '';
  let quote: string | null = null;
  let beginDepth = 0;
  // Stack of block kinds opened inside BEGIN blocks so CASE...END does not close BEGIN
  const blockStack: Array<'BEGIN' | 'CASE'> = [];

  const pushCurrent = (): void => {
    const trimmed = current.trim();
    if (trimmed) {
      statements.push(trimmed);
    }
    current = '';
  };

  for (let index = 0; index < source.length; index += 1) {
    const char = source[index]!;
    const next = source[index + 1];

    if (quote) {
      current += char;
      if (char === quote) {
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

    if (char === 'B' || char === 'b') {
      if (matchKeywordAt(source, index, 'BEGIN')) {
        // Standalone `BEGIN [DEFERRED|IMMEDIATE|EXCLUSIVE] [TRANSACTION];` starts a transaction, not a compound block
        const afterBegin = source
          .slice(index + 5)
          .match(/^\s*(?:(?:DEFERRED|IMMEDIATE|EXCLUSIVE)\s+)?(?:TRANSACTION\s*)?(?:;|$)/i);
        const isTriggerOrCompound = !afterBegin;
        if (isTriggerOrCompound) {
          blockStack.push('BEGIN');
          beginDepth += 1;
        }
        current += source.slice(index, index + 5);
        index += 4;
        continue;
      }
    }

    if (char === 'C' || char === 'c') {
      if (beginDepth > 0 && matchKeywordAt(source, index, 'CASE')) {
        blockStack.push('CASE');
        current += source.slice(index, index + 4);
        index += 3;
        continue;
      }
    }

    if (char === 'E' || char === 'e') {
      if (beginDepth > 0 && matchKeywordAt(source, index, 'END')) {
        const top = blockStack.pop();
        if (top === 'BEGIN') {
          beginDepth = Math.max(0, beginDepth - 1);
        }
        current += source.slice(index, index + 3);
        index += 2;
        continue;
      }
    }

    if (char === ';' && beginDepth === 0) {
      pushCurrent();
      continue;
    }

    current += char;
  }

  if (quote && options.strictQuotes) {
    throw new Error('Unterminated SQL string literal or quoted identifier');
  }

  pushCurrent();
  return statements;
}

// ─── Read-Only SQL Validation ───────────────────────────────────────────────

export interface ReadOnlySqlValidationResult {
  readonly valid: boolean;
  readonly reason?: string;
}

const FORBIDDEN_SQL_KEYWORDS: ReadonlySet<string> = new Set([
  'ALTER', 'ANALYZE', 'ATTACH', 'BEGIN', 'COMMIT', 'CREATE', 'DELETE', 'DETACH',
  'DROP', 'INSERT', 'REINDEX', 'RELEASE', 'ROLLBACK', 'SAVEPOINT',
  'TRUNCATE', 'UPDATE', 'VACUUM',
]);

const ALLOWED_PRAGMAS: ReadonlySet<string> = new Set([
  'table_info',
  'table_xinfo',
  'index_list',
  'index_info',
  'index_xinfo',
  'foreign_key_list',
]);

function stripSqlCommentsOnly(sql: string): string {
  let result = '';
  let index = 0;
  while (index < sql.length) {
    const char = sql[index]!;
    const next = sql[index + 1];

    if (char === '-' && next === '-') {
      index += 2;
      while (index < sql.length && sql[index] !== '\n') index += 1;
      result += ' ';
      continue;
    }
    if (char === '/' && next === '*') {
      index += 2;
      while (index < sql.length && !(sql[index] === '*' && sql[index + 1] === '/')) index += 1;
      index = Math.min(sql.length, index + 2);
      result += ' ';
      continue;
    }
    if (char === '[') {
      const start = index;
      index += 1;
      while (index < sql.length && sql[index] !== ']') index += 1;
      index = Math.min(sql.length, index + 1);
      result += sql.slice(start, index);
      continue;
    }
    if (char === "'" || char === '"' || char === '`') {
      const quote = char;
      const start = index;
      index += 1;
      while (index < sql.length) {
        if (sql[index] === quote) {
          if (sql[index + 1] === quote) {
            index += 2;
            continue;
          }
          index += 1;
          break;
        }
        index += 1;
      }
      result += sql.slice(start, index);
      continue;
    }
    result += char;
    index += 1;
  }
  return result;
}

/** Replaces comments, string literals, and quoted identifiers with spaces. */
export function stripSqlCommentsAndStrings(sql: string): string {
  let result = '';
  let index = 0;
  while (index < sql.length) {
    const char = sql[index]!;
    const next = sql[index + 1];

    if (char === '-' && next === '-') {
      index += 2;
      while (index < sql.length && sql[index] !== '\n') index += 1;
      result += ' ';
      continue;
    }
    if (char === '/' && next === '*') {
      index += 2;
      while (index < sql.length && !(sql[index] === '*' && sql[index + 1] === '/')) index += 1;
      index = Math.min(sql.length, index + 2);
      result += ' ';
      continue;
    }
    if (char === '[') {
      index += 1;
      while (index < sql.length && sql[index] !== ']') index += 1;
      index = Math.min(sql.length, index + 1);
      result += ' ';
      continue;
    }
    if (char === "'" || char === '"' || char === '`') {
      const quote = char;
      index += 1;
      while (index < sql.length) {
        if (sql[index] === quote) {
          if (sql[index + 1] === quote) {
            index += 2;
            continue;
          }
          index += 1;
          break;
        }
        index += 1;
      }
      result += ' ';
      continue;
    }
    result += char;
    index += 1;
  }
  return result;
}

function hasMultipleStatements(sql: string): boolean {
  const stripped = stripSqlCommentsAndStrings(sql).trim();
  const withoutTrailingTerminator = stripped.replace(/;\s*$/, '');
  return withoutTrailingTerminator.includes(';');
}

function withMainStatementIsRead(normalized: string): boolean {
  let depth = 0;
  const tokens = normalized.toUpperCase().match(/[A-Z_]+|[()]/g) ?? [];
  for (const token of tokens) {
    if (token === '(') {
      depth += 1;
      continue;
    }
    if (token === ')') {
      depth = Math.max(0, depth - 1);
      continue;
    }
    if (depth > 0) continue;
    if (token === 'SELECT' || token === 'VALUES') return true;
    if (token === 'INSERT' || token === 'UPDATE' || token === 'DELETE' || token === 'REPLACE') {
      return false;
    }
  }
  return false;
}

/**
 * Validates that `sql` is a single read-only SQLite query suitable for
 * template variable evaluation or untrusted read endpoints.
 */
export function validateReadOnlySql(sql: unknown): ReadOnlySqlValidationResult {
  const source = String(sql ?? '').trim();
  if (!source) return { valid: false, reason: 'empty_sql' };
  if (hasMultipleStatements(source)) return { valid: false, reason: 'multiple_statements' };

  const normalized = stripSqlCommentsAndStrings(source).replace(/;\s*$/, '').trim();
  if (!normalized) return { valid: false, reason: 'empty_sql' };

  const tokens = normalized.toUpperCase().match(/[A-Z_]+/g) ?? [];
  if (tokens.some(token => FORBIDDEN_SQL_KEYWORDS.has(token))) {
    return { valid: false, reason: 'write_or_maintenance_statement' };
  }

  // PRAGMA check: must match read-only whitelist, require an argument, and forbid `=`
  // Note: quoted table names inside PRAGMA table_info('foo') are replaced with spaces
  // by stripSqlCommentsAndStrings, so strip comments only when verifying the argument.
  const withoutCommentsOnly = stripSqlCommentsOnly(source).replace(/;\s*$/, '').trim();
  const pragmaMatch = normalized.match(/^PRAGMA\s+([A-Za-z_][\w]*)\s*(?:\(([^)]*)\))?\s*$/i);
  if (pragmaMatch) {
    const pragmaName = pragmaMatch[1]!.toLowerCase();
    if (!ALLOWED_PRAGMAS.has(pragmaName)) {
      return { valid: false, reason: 'pragma_not_allowed' };
    }
    if (/=/.test(normalized)) {
      return { valid: false, reason: 'pragma_assignment_not_allowed' };
    }
    const rawArgMatch = withoutCommentsOnly.match(/^PRAGMA\s+[A-Za-z_][\w]*\s*\(([^)]*)\)\s*$/i);
    if (!rawArgMatch || !rawArgMatch[1]!.trim()) {
      return { valid: false, reason: 'pragma_argument_required' };
    }
    return { valid: true };
  }

  if (/^PRAGMA\b/i.test(normalized)) {
    const nameMatch = normalized.match(/^PRAGMA\s+([A-Za-z_][\w]*)/i);
    const pragmaName = nameMatch ? nameMatch[1]!.toLowerCase() : '';
    if (!ALLOWED_PRAGMAS.has(pragmaName)) {
      return { valid: false, reason: 'pragma_not_allowed' };
    }
    return /=/i.test(normalized)
      ? { valid: false, reason: 'pragma_assignment_not_allowed' }
      : { valid: false, reason: 'pragma_argument_required' };
  }

  const body = normalized.replace(/^EXPLAIN\s+(?:QUERY\s+PLAN\s+)?/i, '');
  if (/^WITH\b/i.test(body)) {
    return withMainStatementIsRead(body)
      ? { valid: true }
      : { valid: false, reason: 'statement_not_read_only' };
  }
  if (/^(?:SELECT|VALUES)\b/i.test(body)) {
    return { valid: true };
  }

  return { valid: false, reason: 'statement_not_read_only' };
}

export function isReadOnlySqlStatement(sql: unknown): boolean {
  return validateReadOnlySql(sql).valid;
}
