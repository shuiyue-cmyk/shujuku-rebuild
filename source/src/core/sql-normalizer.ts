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
