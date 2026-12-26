/**
 * app/api/sql-public-api.ts — Public SQL query & mutation facade for `AutoCardUpdaterAPI`.
 *
 * Strictly delegates read-only queries to `services.table.queryReadOnly(...)`
 * (guaranteeing `PRAGMA query_only = ON` and single-statement validation) and
 * gates the 3 sync read methods behind property getters returning `undefined`
 * whenever `services.table.isSqlReadReady()` is `false`.
 *
 * Zero global mutable state, zero side-effect imports, zero legacy imports.
 */

import type { QueryResult, SqlCellValue } from '../../core/contracts';
import { resolvePhysicalTableNames } from '../../core/sheet-identity';
import { parseDDLTableName } from '../../core/sql-ddl';
import {
  isReadOnlySqlStatement,
  splitSqlStatements,
} from '../../core/sql-normalizer';
import { extractCatalogFromSqlite } from '../../infra/sqlite/schema-hydrator';
import { getSortedSheets, type TableCatalog, type TableSheet } from '../../core/table-model';
import {
  RUNTIME_GATED_SQL_READ_METHODS,
  type PublicApiMethod,
  type PublicSqlError,
  type UdbAppServices,
} from '../contracts';
import {
  bindSqlParamsToLiterals,
  buildSheetColumnIndex,
  isPlainRecord,
  logPublicApiError,
  normalizeSqlParams,
  quoteSqlBacktick,
  resolveColumnEntry,
  resolveSheetTarget,
  toBooleanOption,
  toErrorMessage,
  toSqlCellValue,
} from './helpers';

export interface PublicSqlQueryResult {
  readonly columns: readonly string[];
  readonly values: readonly (readonly SqlCellValue[])[];
  readonly rows: Record<string, SqlCellValue>[];
  readonly sql?: string;
  readonly limit?: number;
  readonly offset?: number;
}

export interface PublicSqlMutationResult {
  readonly changes: number;
  readonly errors: string[];
  readonly saved?: boolean;
  readonly messageIndex?: number;
}

export interface PublicSqlBatchResult extends PublicSqlMutationResult {
  readonly success: boolean;
  readonly modifiedKeys: string[];
  readonly appliedEdits: number;
}

export type PublicSqlExecutionResult =
  | { readonly type: 'query'; readonly result: PublicSqlQueryResult }
  | { readonly type: 'mutation'; readonly result: PublicSqlMutationResult };

interface ParsedSqlArgs {
  readonly sql: string;
  readonly params?: SqlCellValue[];
  readonly skipNotify: boolean;
  readonly skipChatSave: boolean;
  readonly enforceLocks: boolean;
  readonly strictDml: boolean;
  readonly limit?: number;
  readonly offset?: number;
  readonly targetSheetKeys?: string[];
  readonly updateGroupKeys?: string[];
  readonly trackingSheetKeys?: string[];
}

export type PublicSqlErrorCode =
  | 'runtime_not_ready'
  | 'alias_conflict'
  | 'table_not_found'
  | 'column_not_resolved'
  | 'read_only_violation'
  | 'sql_error';

/** Legacy `getLastSqlApiError()` shape: `{ method, code, message, at }` (+ compat `timestamp`/`sql`). */
export interface PublicSqlErrorCompat extends PublicSqlError {
  readonly code: PublicSqlErrorCode;
  readonly at: number;
}

function classifySqlError(error: unknown): PublicSqlErrorCode {
  const message = toErrorMessage(error);
  if (/runtime is not ready|not ready/i.test(message)) return 'runtime_not_ready';
  if (/table not found|no such table/i.test(message)) return 'table_not_found';
  if (/unknown column|no such column|column not/i.test(message)) return 'column_not_resolved';
  if (/only single read-only|read-only/i.test(message)) return 'read_only_violation';
  if (/alias/i.test(message)) return 'alias_conflict';
  return 'sql_error';
}

const STRICT_DML_ALLOWED_ACTIONS: ReadonlySet<string> = new Set([
  'INSERT',
  'REPLACE',
  'UPDATE',
  'DELETE',
]);

function stripCommentsAndStrings(sql: string): string {
  let out = '';
  let quote: string | null = null;
  let inLine = false;
  let inBlock = false;
  for (let i = 0; i < sql.length; i += 1) {
    const ch = sql[i]!;
    const next = sql[i + 1];
    if (inLine) {
      if (ch === '\n') {
        inLine = false;
        out += ' ';
      }
      continue;
    }
    if (inBlock) {
      if (ch === '*' && next === '/') {
        inBlock = false;
        i += 1;
        out += ' ';
      }
      continue;
    }
    if (quote) {
      if (ch === quote) {
        if (next === quote) i += 1;
        else quote = null;
      }
      out += ' ';
      continue;
    }
    if (ch === '-' && next === '-') {
      inLine = true;
      i += 1;
      out += ' ';
      continue;
    }
    if (ch === '/' && next === '*') {
      inBlock = true;
      i += 1;
      out += ' ';
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      out += ' ';
      continue;
    }
    out += ch;
  }
  return out;
}

function assertStrictDmlWhitelist(sql: string, methodName: string): void {
  for (const statement of splitSqlStatements(sql)) {
    const firstToken = stripCommentsAndStrings(statement).trim().split(/\s+/)[0] ?? '';
    const action = firstToken.toUpperCase();
    if (!STRICT_DML_ALLOWED_ACTIONS.has(action)) {
      throw new Error(
        `${methodName}: strictDml allows only INSERT, REPLACE, UPDATE, DELETE statements; received "${firstToken || '(empty)'}".`,
      );
    }
  }
}

function normalizeLimit(value: unknown, fallback?: number): number | undefined {
  if (value === undefined || value === null || value === '') return fallback;
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0) return fallback;
  return Math.min(1000, Math.trunc(num));
}

function normalizeOffset(value: unknown): number {
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? Math.trunc(num) : 0;
}

function normalizeSheetKeyList(
  value: unknown,
  methodName: string,
  fieldName: string,
): string[] | undefined {
  if (value === undefined) return undefined;
  if (value === null) return undefined;
  const rawValues = Array.isArray(value) ? value : [value];
  const keys = rawValues
    .map(item => String(item ?? '').trim())
    .filter(Boolean);
  if (!Array.isArray(value) && keys.length === 0) {
    throw new Error(`${methodName}: ${fieldName} must contain at least one sheet key when provided.`);
  }
  return [...new Set(keys)];
}

function parseSqlArgs(
  sqlOrOptions: unknown,
  params: unknown,
  options: unknown,
  methodName: string,
): ParsedSqlArgs {
  const objArgs = isPlainRecord(sqlOrOptions) ? sqlOrOptions : null;
  const rawSql = objArgs
    ? (objArgs['sql'] ?? objArgs['statement'] ?? objArgs['query'])
    : sqlOrOptions;
  const sql = String(rawSql ?? '').trim();
  if (!sql) {
    throw new Error(`${methodName}: sql is required.`);
  }

  const optSource = objArgs ?? (isPlainRecord(options) ? options : null);
  const rawParams = objArgs ? objArgs['params'] : params;
  const normalizedParams = normalizeSqlParams(rawParams, methodName);
  const limit = normalizeLimit(optSource?.['limit']);
  const offset = optSource?.['offset'] !== undefined ? normalizeOffset(optSource['offset']) : undefined;
  const targetSheetKeys = normalizeSheetKeyList(
    optSource?.['targetSheetKeys'] ?? optSource?.['sheetKeys'] ?? optSource?.['targetSheets'],
    methodName,
    'targetSheetKeys',
  );
  const updateGroupKeys = normalizeSheetKeyList(
    optSource?.['updateGroupKeys'] ?? optSource?.['groupKeys'],
    methodName,
    'updateGroupKeys',
  );
  const trackingSheetKeys = normalizeSheetKeyList(
    optSource?.['trackingSheetKeys'] ?? optSource?.['trackingKeys'],
    methodName,
    'trackingSheetKeys',
  );

  return {
    sql,
    ...(normalizedParams !== undefined ? { params: normalizedParams } : {}),
    skipNotify: toBooleanOption(
      optSource?.['skipNotify'] ??
        optSource?.['silent'] ??
        optSource?.['isSilent'] ??
        optSource?.['suppressNotify'] ??
        optSource?.['suppressNotification'],
    ),
    skipChatSave: toBooleanOption(
      optSource?.['skipChatSave'] ?? optSource?.['skipSave'] ?? optSource?.['isImportMode'],
    ),
    enforceLocks: optSource?.['enforceLocks'] !== false,
    strictDml: optSource?.['strictDml'] === true,
    ...(limit !== undefined ? { limit } : {}),
    ...(offset !== undefined ? { offset } : {}),
    ...(targetSheetKeys !== undefined ? { targetSheetKeys } : {}),
    ...(updateGroupKeys !== undefined ? { updateGroupKeys } : {}),
    ...(trackingSheetKeys !== undefined ? { trackingSheetKeys } : {}),
  };
}

/** Removes SQL comments while preserving quoted identifiers verbatim. */
function stripSqlCommentsOnly(sql: string): string {
  let out = '';
  let quote: string | null = null;
  let inLine = false;
  let inBlock = false;
  for (let i = 0; i < sql.length; i += 1) {
    const ch = sql[i]!;
    const next = sql[i + 1];
    if (inLine) {
      if (ch === '\n') {
        inLine = false;
        out += '\n';
      }
      continue;
    }
    if (inBlock) {
      if (ch === '*' && next === '/') {
        inBlock = false;
        i += 1;
      }
      continue;
    }
    if (quote) {
      out += ch;
      if (ch === quote) {
        if (quote !== ']' && next === quote) {
          out += next;
          i += 1;
        } else {
          quote = null;
        }
      }
      continue;
    }
    if (ch === '-' && next === '-') {
      inLine = true;
      out += ' ';
      continue;
    }
    if (ch === '/' && next === '*') {
      inBlock = true;
      out += ' ';
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
    } else if (ch === '[') {
      quote = ']';
    }
    out += ch;
  }
  return out;
}

function stripSqlIdentifier(token: string): string {
  return token
    .trim()
    .replace(/^[`"\[]/, '')
    .replace(/[`"\]]$/, '')
    .replace(/[,;()]+$/, '')
    .trim();
}

/**
 * Enforces legacy `targetSheetKeys`: extracts each statement's mutation
 * target table (INSERT/REPLACE INTO, UPDATE, DELETE FROM), resolves it to a
 * sheetKey, and reports a violation when a resolved target sheet is outside
 * the allowed set. Unresolvable identifiers are left to the domain layer.
 */
function findTargetSheetViolation(
  sql: string,
  catalog: TableCatalog | null,
  targetSheetKeys: readonly string[],
): string | null {
  if (!catalog || targetSheetKeys.length === 0) return null;
  const allowed = new Set(targetSheetKeys);
  let physicalByKey: ReadonlyMap<string, string>;
  try {
    physicalByKey = resolvePhysicalTableNames(catalog);
  } catch {
    return null;
  }
  const aliasToPhysical = buildTableAliasLookup(catalog);
  const physicalToSheetKey = new Map<string, string>();
  for (const [sheetKey, physical] of physicalByKey.entries()) {
    physicalToSheetKey.set(physical.toLowerCase(), sheetKey);
  }
  const sheets = getSortedSheets(catalog);
  const resolveToken = (rawToken: string): string | null => {
    const token = stripSqlIdentifier(rawToken);
    if (!token) return null;
    if (physicalToSheetKey.has(token.toLowerCase())) {
      return physicalToSheetKey.get(token.toLowerCase()) ?? null;
    }
    const physical = aliasToPhysical.get(token.toLowerCase());
    if (physical && physicalToSheetKey.has(physical.toLowerCase())) {
      return physicalToSheetKey.get(physical.toLowerCase()) ?? null;
    }
    const byName = sheets.find(sheet => sheet.sheet.name.toLowerCase() === token.toLowerCase());
    return byName ? byName.sheetKey : null;
  };

  for (const statement of splitSqlStatements(sql)) {
    const cleaned = stripSqlCommentsOnly(statement).trim();
    const match =
      cleaned.match(/^(?:INSERT|REPLACE)\s+INTO\s+([^\s(]+)/i)
      ?? cleaned.match(/^UPDATE\s+(?:OR\s+\w+\s+)?([^\s]+)/i)
      ?? cleaned.match(/^DELETE\s+FROM\s+([^\s]+)/i);
    if (!match) continue;
    const resolved = resolveToken(match[1] ?? '');
    if (resolved && !allowed.has(resolved)) {
      return `targetSheetKeys does not include sheet "${resolved}" targeted by this statement.`;
    }
  }
  return null;
}

function buildTableAliasLookup(catalog: TableCatalog | null): Map<string, string> {
  const map = new Map<string, string>();
  if (!catalog) return map;

  let physicalByKey: ReadonlyMap<string, string>;
  try {
    physicalByKey = resolvePhysicalTableNames(catalog);
  } catch {
    return map;
  }

  const register = (alias: string | null | undefined, physical: string): void => {
    const trimmed = String(alias ?? '').trim();
    if (!trimmed || trimmed === physical) return;
    const key = trimmed.toLowerCase();
    if (!map.has(key)) {
      map.set(key, physical);
    }
  };

  for (const { sheetKey, sheet } of getSortedSheets(catalog)) {
    const physical = physicalByKey.get(sheetKey);
    if (!physical) continue;
    register(sheetKey, physical);
    register(sheet.name, physical);
    const ddlName = sheet.sourceData.ddl ? parseDDLTableName(sheet.sourceData.ddl) : null;
    register(ddlName, physical);
    if (Array.isArray(sheet.sourceData.tableAliases)) {
      for (const alias of sheet.sourceData.tableAliases) {
        register(alias, physical);
      }
    }
  }
  return map;
}

/**
 * Rewrites unambiguous table aliases (DDL table name, Chinese display name,
 * `tableAliases`, `sheetKey`) after FROM / JOIN / INTO / UPDATE clauses to the
 * active SQLite physical table name while leaving string literals and comments untouched.
 */
function rewriteTableAliasesInSql(sql: string, catalog: TableCatalog | null): string {
  const aliasMap = buildTableAliasLookup(catalog);
  if (aliasMap.size === 0) return sql;

  const TABLE_CONTEXT_KEYWORDS = new Set(['FROM', 'JOIN', 'INTO', 'UPDATE']);
  let result = '';
  let i = 0;
  let expectTableName = false;

  while (i < sql.length) {
    const ch = sql[i]!;
    const next = sql[i + 1];

    // Single-line comment
    if (ch === '-' && next === '-') {
      const start = i;
      i += 2;
      while (i < sql.length && sql[i] !== '\n') i += 1;
      result += sql.slice(start, i);
      continue;
    }
    // Block comment
    if (ch === '/' && next === '*') {
      const start = i;
      i += 2;
      while (i < sql.length && !(sql[i] === '*' && sql[i + 1] === '/')) i += 1;
      i = Math.min(sql.length, i + 2);
      result += sql.slice(start, i);
      continue;
    }
    // Single-quoted string literal (never rewrite)
    if (ch === "'") {
      const start = i;
      i += 1;
      while (i < sql.length) {
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") {
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      result += sql.slice(start, i);
      expectTableName = false;
      continue;
    }
    // Whitespace preserves expectTableName
    if (/\s/.test(ch)) {
      result += ch;
      i += 1;
      continue;
    }
    // Quoted identifier ("...", `...`, [...])
    if (ch === '"' || ch === '`' || ch === '[') {
      const closeChar = ch === '[' ? ']' : ch;
      const start = i;
      i += 1;
      let inner = '';
      while (i < sql.length) {
        if (sql[i] === closeChar) {
          if (closeChar !== ']' && sql[i + 1] === closeChar) {
            inner += closeChar;
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        inner += sql[i]!;
        i += 1;
      }
      if (expectTableName) {
        const mapped = aliasMap.get(inner.trim().toLowerCase());
        result += mapped ? quoteSqlBacktick(mapped) : sql.slice(start, i);
        expectTableName = false;
      } else {
        result += sql.slice(start, i);
      }
      continue;
    }
    // Unquoted identifier or keyword (ASCII or Unicode e.g. Chinese table name)
    if (/[A-Za-z0-9_\u00A0-\uFFFF]/.test(ch)) {
      const start = i;
      while (i < sql.length && /[A-Za-z0-9_\u00A0-\uFFFF]/.test(sql[i]!)) {
        i += 1;
      }
      const token = sql.slice(start, i);
      const upper = token.toUpperCase();
      if (expectTableName) {
        const mapped = aliasMap.get(token.toLowerCase());
        result += mapped ? quoteSqlBacktick(mapped) : token;
        expectTableName = false;
      } else {
        result += token;
        if (TABLE_CONTEXT_KEYWORDS.has(upper)) {
          expectTableName = true;
        }
      }
      continue;
    }

    result += ch;
    if (ch !== ',') {
      expectTableName = false;
    }
    i += 1;
  }

  return result;
}

// ─── Column alias rewriting (PR-30) ─────────────────────────────────────────
// Master (`sql-read-resolver.ts` / `sql-mutation-table-rebind.ts`) rebinds
// display-name / DDL-comment column aliases to physical SQLite columns for
// both reads and writes. This is a scoped tokenizer pass: string literals and
// comments are preserved verbatim, output aliases after AS (and implicit
// projection aliases) are never rewritten, qualified references resolve
// through their table qualifier, and ambiguous unqualified aliases (mapping
// to different physical columns in the statement's tables) are left alone.

interface ColumnRewriteToken {
  readonly start: number;
  readonly end: number;
  readonly kind: 'ident' | 'quoted' | 'string' | 'comment' | 'number' | 'punct';
  readonly value: string;
  readonly depth: number;
  readonly stmt: number;
}

const COLUMN_REWRITE_KEYWORDS: ReadonlySet<string> = new Set([
  'SELECT', 'FROM', 'WHERE', 'GROUP', 'BY', 'HAVING', 'ORDER', 'LIMIT', 'OFFSET',
  'JOIN', 'LEFT', 'RIGHT', 'FULL', 'INNER', 'CROSS', 'OUTER', 'NATURAL', 'ON', 'USING',
  'AS', 'AND', 'OR', 'NOT', 'IN', 'IS', 'NULL', 'LIKE', 'GLOB', 'MATCH', 'REGEXP',
  'ESCAPE', 'BETWEEN', 'CASE', 'WHEN', 'THEN', 'ELSE', 'END', 'ASC', 'DESC',
  'COLLATE', 'DISTINCT', 'ALL', 'UNION', 'EXCEPT', 'INTERSECT', 'WITH', 'RECURSIVE',
  'INSERT', 'INTO', 'VALUES', 'UPDATE', 'SET', 'DELETE', 'REPLACE', 'RETURNING',
  'CONFLICT', 'DO', 'NOTHING', 'EXCLUDED', 'TRUE', 'FALSE', 'CURRENT_DATE',
  'CURRENT_TIME', 'CURRENT_TIMESTAMP', 'OVER', 'PARTITION', 'WINDOW', 'FILTER',
  'MATERIALIZED', 'INDEXED', 'OR',
]);

const TABLE_ALIAS_STOP_WORDS: ReadonlySet<string> = new Set([
  'ON', 'USING', 'JOIN', 'LEFT', 'RIGHT', 'FULL', 'INNER', 'CROSS', 'OUTER',
  'NATURAL', 'INDEXED', 'NOT', 'WHERE', 'GROUP', 'HAVING', 'ORDER', 'LIMIT',
  'OFFSET', 'UNION', 'EXCEPT', 'INTERSECT', 'WINDOW', 'RETURNING', 'VALUES',
  'SET', 'ASC', 'DESC',
]);

function tokenizeForColumnRewrite(sql: string): ColumnRewriteToken[] {
  const tokens: ColumnRewriteToken[] = [];
  let depth = 0;
  let stmt = 0;
  let i = 0;
  const isWordStart = (ch: string): boolean => /^[A-Za-z_\u0080-\uFFFF]$/.test(ch);
  const isWordPart = (ch: string): boolean => /^[A-Za-z0-9_$\u0080-\uFFFF]$/.test(ch);
  while (i < sql.length) {
    const ch = sql[i]!;
    const next = sql[i + 1];
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === '-' && next === '-') {
      const start = i;
      i += 2;
      while (i < sql.length && sql[i] !== '\n') i += 1;
      tokens.push({ start, end: i, kind: 'comment', value: sql.slice(start, i), depth, stmt });
      continue;
    }
    if (ch === '/' && next === '*') {
      const start = i;
      const close = sql.indexOf('*/', i + 2);
      i = close < 0 ? sql.length : close + 2;
      tokens.push({ start, end: i, kind: 'comment', value: sql.slice(start, i), depth, stmt });
      continue;
    }
    if (ch === "'") {
      const start = i;
      i += 1;
      while (i < sql.length) {
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") {
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      tokens.push({ start, end: i, kind: 'string', value: sql.slice(start, i), depth, stmt });
      continue;
    }
    if (ch === '"' || ch === '`' || ch === '[') {
      const closeChar = ch === '[' ? ']' : ch;
      const start = i;
      i += 1;
      let inner = '';
      while (i < sql.length) {
        if (sql[i] === closeChar) {
          if (sql[i + 1] === closeChar) {
            inner += closeChar;
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        inner += sql[i]!;
        i += 1;
      }
      tokens.push({ start, end: i, kind: 'quoted', value: inner, depth, stmt });
      continue;
    }
    if (isWordStart(ch)) {
      const start = i;
      i += 1;
      while (i < sql.length && isWordPart(sql[i]!)) i += 1;
      tokens.push({ start, end: i, kind: 'ident', value: sql.slice(start, i), depth, stmt });
      continue;
    }
    if (/[0-9]/.test(ch)) {
      const start = i;
      i += 1;
      while (i < sql.length && /[0-9.]/.test(sql[i]!)) i += 1;
      tokens.push({ start, end: i, kind: 'number', value: sql.slice(start, i), depth, stmt });
      continue;
    }
    const tokenDepth = ch === ')' ? Math.max(0, depth - 1) : depth;
    tokens.push({ start: i, end: i + 1, kind: 'punct', value: ch, depth: tokenDepth, stmt });
    if (ch === '(') depth += 1;
    else if (ch === ')') depth = tokenDepth;
    else if (ch === ';' && tokenDepth === 0) stmt += 1;
    i += 1;
  }
  return tokens;
}

interface ColumnRewriteRegistry {
  readonly byPhysicalLower: ReadonlyMap<string, ReadonlyMap<string, string>>;
  readonly physicalByLower: ReadonlyMap<string, string>;
  readonly globalByAliasLower: ReadonlyMap<string, ReadonlySet<string>>;
}

function buildColumnRewriteRegistry(catalog: TableCatalog | null): ColumnRewriteRegistry | null {
  if (!catalog) return null;
  let physicalMap: ReadonlyMap<string, string>;
  try {
    physicalMap = resolvePhysicalTableNames(catalog);
  } catch {
    return null;
  }
  const byPhysicalLower = new Map<string, Map<string, string>>();
  const physicalByLower = new Map<string, string>();
  const globalByAliasLower = new Map<string, Set<string>>();
  for (const { sheetKey, sheet } of getSortedSheets(catalog)) {
    const physical = physicalMap.get(sheetKey);
    if (!physical) continue;
    const index = buildSheetColumnIndex(sheet);
    const aliasMap = new Map<string, string>();
    for (const [alias, entry] of index.aliasToEntry.entries()) {
      const key = alias.trim().toLowerCase();
      if (key && !aliasMap.has(key)) {
        aliasMap.set(key, entry.sqlName);
      }
    }
    // Declared historical display aliases (`sourceData.columnAliases` keys
    // are physical column names): register only when unambiguous.
    const declared = sheet.sourceData.columnAliases;
    if (declared) {
      for (const [colKey, aliases] of Object.entries(declared)) {
        if (!Array.isArray(aliases)) continue;
        const trimmedKey = colKey.trim();
        const entry = index.entries.find(
          candidate =>
            candidate.sqlName.toLowerCase() === trimmedKey.toLowerCase() ||
            candidate.displayName === trimmedKey,
        );
        if (!entry) continue;
        for (const alias of aliases) {
          const key = String(alias ?? '').trim().toLowerCase();
          if (key && !aliasMap.has(key)) {
            aliasMap.set(key, entry.sqlName);
          }
        }
      }
    }
    byPhysicalLower.set(physical.toLowerCase(), aliasMap);
    physicalByLower.set(physical.toLowerCase(), physical);
    for (const [aliasLower, sqlName] of aliasMap.entries()) {
      let set = globalByAliasLower.get(aliasLower);
      if (!set) {
        set = new Set<string>();
        globalByAliasLower.set(aliasLower, set);
      }
      set.add(sqlName);
    }
  }
  if (byPhysicalLower.size === 0) return null;
  return { byPhysicalLower, physicalByLower, globalByAliasLower };
}

function formatRewrittenIdentifier(sqlName: string, token: ColumnRewriteToken): string {
  if (token.kind === 'quoted') return quoteSqlBacktick(sqlName);
  return /^[A-Za-z_][A-Za-z0-9_$]*$/.test(sqlName) ? sqlName : quoteSqlBacktick(sqlName);
}

function rewriteColumnAliasesInSql(sql: string, catalog: TableCatalog | null): string {
  const registry = buildColumnRewriteRegistry(catalog);
  if (!registry) return sql;
  const tableAliasMap = buildTableAliasLookup(catalog);
  const meaningful = tokenizeForColumnRewrite(sql).filter(token => token.kind !== 'comment');
  if (meaningful.length === 0) return sql;

  const isIdentLike = (idx: number): boolean => {
    const tok = meaningful[idx];
    return tok !== undefined && (tok.kind === 'ident' || tok.kind === 'quoted');
  };
  const upperAt = (idx: number): string => {
    const tok = meaningful[idx];
    return tok && tok.kind === 'ident' ? tok.value.toUpperCase() : '';
  };
  const isKwAt = (idx: number, kw: string): boolean => upperAt(idx) === kw;
  const isPunctAt = (idx: number, ch: string): boolean => {
    const tok = meaningful[idx];
    return tok !== undefined && tok.kind === 'punct' && tok.value === ch;
  };
  const findMatchingParen = (openIdx: number): number => {
    let level = 0;
    for (let j = openIdx; j < meaningful.length; j += 1) {
      const tok = meaningful[j]!;
      if (tok.kind !== 'punct') continue;
      if (tok.value === '(') level += 1;
      else if (tok.value === ')') {
        level -= 1;
        if (level === 0) return j;
      }
    }
    return -1;
  };
  const qualifiedTailIdx = (idx: number): number => {
    let tail = idx;
    while (isPunctAt(tail + 1, '.') && isIdentLike(tail + 2)) {
      tail += 2;
    }
    return tail;
  };
  const resolvePhysicalForToken = (tok: ColumnRewriteToken): string | null => {
    const lower = tok.value.toLowerCase();
    const mapped = tableAliasMap.get(lower);
    if (mapped) return mapped;
    return registry.physicalByLower.get(lower) ?? null;
  };

  const protectedStarts = new Set<number>();
  const stmtTables = new Map<number, Set<string>>();
  const queryAliasByStmt = new Map<number, Map<string, string | null>>();
  const virtualByStmt = new Map<number, Set<string>>();
  const tablesFor = (stmt: number): Set<string> => {
    let set = stmtTables.get(stmt);
    if (!set) {
      set = new Set<string>();
      stmtTables.set(stmt, set);
    }
    return set;
  };
  const setQueryAlias = (stmt: number, aliasLower: string, physicalLower: string | null): void => {
    let map = queryAliasByStmt.get(stmt);
    if (!map) {
      map = new Map<string, string | null>();
      queryAliasByStmt.set(stmt, map);
    }
    map.set(aliasLower, physicalLower);
    if (physicalLower === null) {
      let set = virtualByStmt.get(stmt);
      if (!set) {
        set = new Set<string>();
        virtualByStmt.set(stmt, set);
      }
      set.add(aliasLower);
    }
  };

  const handleTableAt = (tableIdx: number, contextTok: ColumnRewriteToken, allowAlias: boolean): void => {
    const head = meaningful[tableIdx];
    if (!head) return;
    if (head.kind === 'punct' && head.value === '(') {
      const close = findMatchingParen(tableIdx);
      if (close < 0) return;
      let aliasIdx = close + 1;
      if (isKwAt(aliasIdx, 'AS')) aliasIdx += 1;
      const aliasTok = meaningful[aliasIdx];
      if (
        aliasTok && isIdentLike(aliasIdx) && aliasTok.depth === contextTok.depth
        && !(aliasTok.kind === 'ident' && TABLE_ALIAS_STOP_WORDS.has(aliasTok.value.toUpperCase()))
      ) {
        protectedStarts.add(aliasTok.start);
        setQueryAlias(head.stmt, aliasTok.value.toLowerCase(), null);
      }
      return;
    }
    if (!isIdentLike(tableIdx)) return;
    const tailIdx = qualifiedTailIdx(tableIdx);
    const tailTok = meaningful[tailIdx]!;
    protectedStarts.add(tailTok.start);
    const physical = resolvePhysicalForToken(tailTok);
    const physicalLower = physical ? physical.toLowerCase() : null;
    if (physicalLower) {
      tablesFor(head.stmt).add(physicalLower);
    }
    if (!allowAlias) return;
    let aliasIdx = tailIdx + 1;
    if (isKwAt(aliasIdx, 'AS')) aliasIdx += 1;
    const aliasTok = meaningful[aliasIdx];
    if (
      aliasTok && isIdentLike(aliasIdx) && aliasTok.depth === contextTok.depth
      && !(aliasTok.kind === 'ident' && TABLE_ALIAS_STOP_WORDS.has(aliasTok.value.toUpperCase()))
    ) {
      protectedStarts.add(aliasTok.start);
      setQueryAlias(head.stmt, aliasTok.value.toLowerCase(), physicalLower);
    }
  };

  // ── Prescan: statement table scopes, query aliases, CTE/derived names ──
  for (let i = 0; i < meaningful.length; i += 1) {
    const tok = meaningful[i]!;
    if (tok.kind !== 'ident') continue;
    const upper = tok.value.toUpperCase();
    if (upper === 'WITH') {
      let j = i + 1;
      if (isKwAt(j, 'RECURSIVE')) j += 1;
      let guard = 0;
      while (guard < 64) {
        guard += 1;
        const nameTok = meaningful[j];
        if (!nameTok || !isIdentLike(j) || nameTok.depth !== tok.depth) break;
        protectedStarts.add(nameTok.start);
        setQueryAlias(tok.stmt, nameTok.value.toLowerCase(), null);
        j += 1;
        if (isPunctAt(j, '(')) {
          const close = findMatchingParen(j);
          if (close < 0) break;
          if (isKwAt(close + 1, 'AS')) {
            for (let k = j + 1; k < close; k += 1) {
              protectedStarts.add(meaningful[k]!.start);
            }
          }
          j = close + 1;
        }
        if (!isKwAt(j, 'AS')) break;
        j += 1;
        if (isKwAt(j, 'MATERIALIZED')) j += 1;
        else if (isKwAt(j, 'NOT') && isKwAt(j + 1, 'MATERIALIZED')) j += 2;
        if (!isPunctAt(j, '(')) break;
        const close = findMatchingParen(j);
        if (close < 0) break;
        j = close + 1;
        if (isPunctAt(j, ',') && meaningful[j]!.depth === tok.depth) {
          j += 1;
          continue;
        }
        break;
      }
      continue;
    }
    if (upper === 'FROM' || upper === 'JOIN') {
      handleTableAt(i + 1, tok, true);
    } else if (upper === 'INTO') {
      handleTableAt(i + 1, tok, false);
    } else if (upper === 'UPDATE' && tok.depth === 0) {
      const prev = meaningful[i - 1];
      const isStatementStart = prev === undefined
        || (prev.kind === 'punct' && (prev.value === ';' || prev.value === ')'));
      if (isStatementStart) {
        let targetIdx = i + 1;
        if (isKwAt(targetIdx, 'OR')) targetIdx += 2;
        handleTableAt(targetIdx, tok, true);
      }
    }
  }

  // ── Rewrite pass ──
  const replacements = new Map<number, string>();
  for (let i = 0; i < meaningful.length; i += 1) {
    const tok = meaningful[i]!;
    if (tok.kind !== 'ident' && tok.kind !== 'quoted') continue;
    if (protectedStarts.has(tok.start)) continue;
    const lower = tok.value.toLowerCase();
    if (!lower) continue;
    const prev = meaningful[i - 1];
    const next = meaningful[i + 1];

    // Qualifier position (`t.col`, `物理表.col`): rewrite a table-name
    // qualifier to its physical name (query-defined aliases stay as-is).
    if (next && next.kind === 'punct' && next.value === '.') {
      const queryAlias = queryAliasByStmt.get(tok.stmt)?.get(lower);
      const isVirtual = virtualByStmt.get(tok.stmt)?.has(lower) === true;
      if (queryAlias === undefined && !isVirtual) {
        const mapped = resolvePhysicalForToken(tok);
        if (mapped && mapped !== tok.value) {
          replacements.set(tok.start, formatRewrittenIdentifier(mapped, tok));
        }
      }
      continue;
    }

    // Qualified column (`qualifier.col`).
    if (prev && prev.kind === 'punct' && prev.value === '.') {
      const qual = meaningful[i - 2];
      if (!qual || (qual.kind !== 'ident' && qual.kind !== 'quoted')) continue;
      const qualLower = qual.value.toLowerCase();
      let physicalLower: string | null = null;
      const queryAlias = queryAliasByStmt.get(tok.stmt)?.get(qualLower);
      if (queryAlias !== undefined) {
        physicalLower = queryAlias;
      } else if (!virtualByStmt.get(tok.stmt)?.has(qualLower)) {
        const mapped = resolvePhysicalForToken(qual);
        physicalLower = mapped ? mapped.toLowerCase() : null;
      }
      if (!physicalLower) continue;
      const mappedCol = registry.byPhysicalLower.get(physicalLower)?.get(lower);
      if (mappedCol && mappedCol.toLowerCase() !== lower) {
        replacements.set(tok.start, formatRewrittenIdentifier(mappedCol, tok));
      }
      continue;
    }

    if (tok.kind === 'ident' && COLUMN_REWRITE_KEYWORDS.has(lower.toUpperCase())) continue;
    if (next && next.kind === 'punct' && next.value === '(') continue;
    if (prev && prev.kind === 'ident' && prev.value.toUpperCase() === 'AS') continue;
    // Implicit projection alias (`SELECT xing_ming 姓名`): a value-bearing
    // previous token means this token declares an output alias.
    if (prev) {
      const prevIsValue = prev.kind === 'ident' || prev.kind === 'quoted' || prev.kind === 'string'
        || prev.kind === 'number' || (prev.kind === 'punct' && prev.value === ')');
      if (prevIsValue) {
        const prevIsKeyword = prev.kind === 'ident' && COLUMN_REWRITE_KEYWORDS.has(prev.value.toUpperCase());
        if (!prevIsKeyword) continue;
      }
    }

    const scope = stmtTables.get(tok.stmt);
    const candidates = new Set<string>();
    if (scope) {
      for (const physicalLower of scope) {
        const mapped = registry.byPhysicalLower.get(physicalLower)?.get(lower);
        if (mapped) candidates.add(mapped);
      }
    }
    if (candidates.size === 0) {
      const global = registry.globalByAliasLower.get(lower);
      if (global) {
        for (const mapped of global) candidates.add(mapped);
      }
    }
    if (candidates.size === 1) {
      const [mapped] = candidates;
      if (mapped && mapped.toLowerCase() !== lower) {
        replacements.set(tok.start, formatRewrittenIdentifier(mapped, tok));
      }
    }
  }

  if (replacements.size === 0) return sql;
  const ordered = [...replacements.entries()].sort((a, b) => b[0] - a[0]);
  let result = sql;
  for (const [start, replacement] of ordered) {
    const tok = meaningful.find(candidate => candidate.start === start);
    if (!tok) continue;
    result = `${result.slice(0, tok.start)}${replacement}${result.slice(tok.end)}`;
  }
  return result;
}

function resolveSqlForPublicApi(sql: string, catalog: TableCatalog | null): string {
  return rewriteColumnAliasesInSql(rewriteTableAliasesInSql(sql, catalog), catalog);
}

function toPublicQueryResult(
  result: QueryResult,
  meta: { sql?: string; limit?: number; offset?: number } = {},
): PublicSqlQueryResult {
  const rows: Record<string, SqlCellValue>[] = result.values.map(row => {
    const record: Record<string, SqlCellValue> = {};
    for (let i = 0; i < result.columns.length; i += 1) {
      const colName = result.columns[i]!;
      record[colName] = row[i] ?? null;
    }
    return record;
  });

  return {
    columns: result.columns,
    values: result.values,
    rows,
    ...(meta.sql !== undefined ? { sql: meta.sql } : {}),
    ...(meta.limit !== undefined ? { limit: meta.limit } : {}),
    ...(meta.offset !== undefined ? { offset: meta.offset } : {}),
  };
}

function buildLimitedReadSql(
  sql: string,
  params: readonly SqlCellValue[] | undefined,
  limit?: number,
  offset = 0,
): { sql: string; params?: readonly SqlCellValue[] } {
  if (limit === undefined) {
    return params !== undefined ? { sql, params } : { sql };
  }
  const trimmed = sql.trim().replace(/;+\s*$/, '');
  if (!/^(?:SELECT|WITH)\b/i.test(trimmed)) {
    return params !== undefined ? { sql, params } : { sql };
  }
  return {
    sql: `SELECT * FROM (${trimmed}) AS udb_query LIMIT ? OFFSET ?`,
    params: [...(params ?? []), limit, offset],
  };
}

function resolveSqlColumnForQuery(sheet: TableSheet, columnName: string): string {
  const raw = String(columnName ?? '').trim();
  if (!raw) {
    throw new Error('queryTableRows: column name must not be empty.');
  }
  if (raw === '*') return '*';
  const entry = resolveColumnEntry(sheet, raw);
  if (!entry) {
    throw new Error(`queryTableRows: unknown column "${raw}".`);
  }
  return entry.sqlName;
}

function buildQueryTableRowsSql(
  services: UdbAppServices,
  options: Record<string, unknown>,
): { sql: string; params: SqlCellValue[]; limit: number; offset: number } {
  const targetName = String(
    options['sheetKey'] ?? options['tableName'] ?? options['table'] ?? '',
  ).trim();
  if (!targetName) {
    throw new Error('queryTableRows: tableName or sheetKey is required.');
  }

  const catalog = services.table.getCatalog();
  const target = resolveSheetTarget(catalog, targetName);
  if (!target) {
    throw new Error(`queryTableRows: table not found: "${targetName}".`);
  }

  const rawColumns = Array.isArray(options['columns']) && options['columns'].length > 0
    ? options['columns']
    : ['*'];
  const columnsSql = rawColumns.includes('*')
    ? '*'
    : rawColumns
        .map(col => quoteSqlBacktick(resolveSqlColumnForQuery(target.sheet, String(col))))
        .join(', ');

  const params: SqlCellValue[] = [];
  const clauses: string[] = [];

  const where = options['where'];
  if (isPlainRecord(where)) {
    for (const [col, val] of Object.entries(where)) {
      const sqlCol = quoteSqlBacktick(resolveSqlColumnForQuery(target.sheet, col));
      if (Array.isArray(val)) {
        if (val.length === 0) {
          clauses.push('1 = 0');
        } else {
          clauses.push(`${sqlCol} IN (${val.map(() => '?').join(', ')})`);
          for (const item of val) {
            params.push(toSqlCellValue(item));
          }
        }
      } else if (val === null || val === undefined) {
        clauses.push(`${sqlCol} IS NULL`);
      } else {
        clauses.push(`${sqlCol} = ?`);
        params.push(toSqlCellValue(val));
      }
    }
  }

  // Optional direct params override only if caller passed custom raw where string
  const extraParams = options['params'];
  if (Array.isArray(extraParams) && !isPlainRecord(where)) {
    for (const item of extraParams) {
      params.push(toSqlCellValue(item));
    }
  }

  const whereSql = clauses.length > 0 ? ` WHERE ${clauses.join(' AND ')}` : '';

  let orderSql = '';
  const rawOrder = options['orderBy'] ?? options['order'];
  if (rawOrder !== undefined && rawOrder !== null && rawOrder !== '') {
    const orderItems = Array.isArray(rawOrder) ? rawOrder : [rawOrder];
    const parts: string[] = [];
    for (const item of orderItems) {
      if (typeof item === 'string') {
        const sqlCol = resolveSqlColumnForQuery(target.sheet, item);
        parts.push(`${quoteSqlBacktick(sqlCol)} ASC`);
      } else if (isPlainRecord(item) && typeof item['column'] === 'string') {
        const sqlCol = resolveSqlColumnForQuery(target.sheet, item['column']);
        const dir = String(item['direction'] ?? 'ASC').toUpperCase() === 'DESC' ? 'DESC' : 'ASC';
        parts.push(`${quoteSqlBacktick(sqlCol)} ${dir}`);
      }
    }
    if (parts.length > 0) {
      orderSql = ` ORDER BY ${parts.join(', ')}`;
    }
  }

  const limit = normalizeLimit(options['limit'], 100) ?? 100;
  const offset = normalizeOffset(options['offset']);
  const colIndex = buildSheetColumnIndex(target.sheet);
  void colIndex;

  const sql = `SELECT ${columnsSql} FROM ${quoteSqlBacktick(target.physicalTableName)}${whereSql}${orderSql} LIMIT ? OFFSET ?`;
  params.push(limit, offset);

  return { sql, params, limit, offset };
}

/**
 * Installs non-configurable enumerable getters on `target` for all
 * `RUNTIME_GATED_SQL_READ_METHODS` (`executeSqlQuery`, `querySql`, `queryTableRows`).
 * Returns `undefined` whenever `isReady()` is `false`, guaranteeing external scripts
 * never mistake an unready/switching runtime for queryable.
 */
export function installRuntimeGatedSqlReadApi(
  target: Record<string, unknown>,
  sqlApi: Record<string, PublicApiMethod>,
  isReady: () => boolean,
): void {
  for (const methodName of RUNTIME_GATED_SQL_READ_METHODS) {
    const method = sqlApi[methodName];
    if (typeof method !== 'function') {
      throw new Error(`[SQL API] Missing runtime-gated method: ${methodName}`);
    }
    Object.defineProperty(target, methodName, {
      configurable: false,
      enumerable: true,
      get(): PublicApiMethod | undefined {
        return isReady() ? method : undefined;
      },
    });
  }
}

export interface SqlPublicApiOptions {
  /**
   * When provided (full `createAutoCardUpdaterApi` wiring), the table
   * bundle's domain-event suppression runner. Its presence means domain
   * `onTableUpdated` events are already forwarded to registered callbacks,
   * so this facade must NOT also notify manually (PR-38: exactly one
   * callback per mutation, zero when `skipNotify`).
   */
  readonly suppressNotifyRun?: <T>(fn: () => Promise<T>) => Promise<T>;
}

export function createSqlPublicApi(
  services: UdbAppServices,
  notifyTableUpdate: (persisted: boolean) => void,
  options?: SqlPublicApiOptions,
): Record<string, PublicApiMethod> {
  const domainEventsForwarded = options?.suppressNotifyRun !== undefined;
  const runWithNotifySuppression = async <T>(suppress: boolean, fn: () => Promise<T>): Promise<T> => {
    if (!suppress || !options?.suppressNotifyRun) return fn();
    return options.suppressNotifyRun(fn);
  };
  const notifyAfterMutation = (skipNotify: boolean, persisted: boolean): void => {
    if (skipNotify || domainEventsForwarded) return;
    notifyTableUpdate(persisted);
  };
  let lastSqlError: PublicSqlErrorCompat | null = null;

  // Legacy contract: `getLastSqlApiError()` records READ errors only, shaped
  // `{ method, code, message, at }` (with `timestamp` kept as a compat alias).
  const captureError = (method: string, error: unknown, sql?: string): void => {
    const now = Date.now();
    lastSqlError = {
      method,
      code: classifySqlError(error),
      message: toErrorMessage(error),
      at: now,
      timestamp: now,
      ...(sql !== undefined ? { sql: sql.slice(0, 500) } : {}),
    };
  };

  const executeReadInternal = (
    method: string,
    sqlOrOptions: unknown,
    params?: unknown,
    options?: unknown,
  ): PublicSqlQueryResult | null => {
    let attemptedSql: string | undefined;
    try {
      const args = parseSqlArgs(sqlOrOptions, params, options, method);
      attemptedSql = args.sql;
      if (!isReadOnlySqlStatement(args.sql)) {
        throw new Error(`${method}: only single read-only SELECT/PRAGMA/EXPLAIN/WITH/VALUES statements are allowed.`);
      }
      const resolvedSql = resolveSqlForPublicApi(args.sql, services.table.getCatalog());
      const query = buildLimitedReadSql(resolvedSql, args.params, args.limit, args.offset ?? 0);
      const result = services.table.queryReadOnly(query.sql, query.params);
      return toPublicQueryResult(result, {
        sql: query.sql,
        ...(args.limit !== undefined ? { limit: args.limit } : {}),
        // PR-30: master always reports `offset` (0 when omitted).
        offset: args.offset ?? 0,
      });
    } catch (error) {
      captureError(method, error, attemptedSql);
      return null;
    }
  };

  interface RawSqlExtraOptions {
    skipChatSave?: boolean;
    targetSheetKeys?: readonly string[];
    updateGroupKeys?: readonly string[];
    trackingSheetKeys?: readonly string[];
  }

  interface RuntimeOnlySqlResult {
    readonly changes: number;
    readonly statementsExecuted: number;
    readonly changedSheetKeys: string[];
    readonly messageIndex?: number;
  }

  /**
   * `skipChatSave` path (PR-34/PR-38): run statements directly against the
   * live SQLite runtime, export the mutated catalog, and reload the domain
   * session from a slot committed to the in-memory chat WITHOUT calling
   * `host.saveChat()`. The domain is notified exactly once here
   * (`persisted: false`) unless `skipNotify` suppresses it.
   */
  const executeRuntimeOnlySql = async (statements: readonly string[]): Promise<RuntimeOnlySqlResult> => {
    const previousCatalog = services.table.getCatalog();
    const engine = services.sqliteEngine;
    let changes = 0;
    engine.transaction(() => {
      for (const statement of statements) {
        const trimmed = statement.trim();
        if (!trimmed) continue;
        const res = engine.run(trimmed);
        changes += res.changes;
      }
    });
    const nextCatalog = extractCatalogFromSqlite(engine);
    const changedSheetKeys: string[] = [];
    for (const { sheetKey } of getSortedSheets(nextCatalog)) {
      const before = previousCatalog ? JSON.stringify(previousCatalog[sheetKey] ?? null) : null;
      const after = JSON.stringify(nextCatalog[sheetKey] ?? null);
      if (before !== after) changedSheetKeys.push(sheetKey);
    }
    const chat = services.host.getChat();
    const targetIndex = chat.length > 0 ? chat.length - 1 : 0;
    const isolationKey = services.table.getSessionState().isolationKey || services.settings.getActiveIsolationCode();
    const commit = services.persistence.commitSlot(chat, targetIndex, isolationKey, nextCatalog, {
      source: 'import',
      previousCatalog: previousCatalog ?? undefined,
      forceSnapshot: true,
      skipIfUnchanged: false,
    });
    await services.table.loadChatSession(isolationKey);
    return {
      changes,
      statementsExecuted: statements.filter(statement => statement.trim().length > 0).length,
      changedSheetKeys,
      ...(commit.written ? { messageIndex: commit.messageIndex } : {}),
    };
  };

  const executeSqlMutationImpl = async (
    sqlOrOptions: unknown,
    params?: unknown,
    options?: unknown,
  ): Promise<PublicSqlMutationResult> => {
    try {
      const args = parseSqlArgs(sqlOrOptions, params, options, 'executeSqlMutation');
      if (args.strictDml) {
        assertStrictDmlWhitelist(args.sql, 'executeSqlMutation');
      }
      if (args.targetSheetKeys && args.targetSheetKeys.length > 0) {
        const violation = findTargetSheetViolation(
          args.sql,
          services.table.getCatalog(),
          args.targetSheetKeys,
        );
        if (violation) {
          return { changes: 0, errors: [violation] };
        }
      }
      const resolvedSql = resolveSqlForPublicApi(args.sql, services.table.getCatalog());
      const boundSql = bindSqlParamsToLiterals(resolvedSql, args.params);
      if (args.skipChatSave) {
        const runtimeResult = await executeRuntimeOnlySql(splitSqlStatements(boundSql));
        if (!args.skipNotify) {
          notifyTableUpdate(false);
        }
        return { changes: runtimeResult.changes, errors: [] };
      }
      const extraOptions: RawSqlExtraOptions = {
        ...(args.targetSheetKeys ? { targetSheetKeys: args.targetSheetKeys } : {}),
        ...(args.updateGroupKeys ? { updateGroupKeys: args.updateGroupKeys } : {}),
        ...(args.trackingSheetKeys ? { trackingSheetKeys: args.trackingSheetKeys } : {}),
      };
      // PR-38: the domain emits `onTableUpdated` from `executeRawSql`; in the
      // full wiring that event is forwarded once to registered callbacks, so
      // no manual notify here (and `skipNotify` suppresses the forwarding).
      const result = await runWithNotifySuppression(args.skipNotify, () => services.table.executeRawSql(boundSql, {
        source: 'raw_sql',
        enforceLocks: args.enforceLocks,
        ...(extraOptions as Record<string, unknown>),
      } as Parameters<typeof services.table.executeRawSql>[1]));
      if (!result.ok) {
        const message = result.error ?? 'executeSqlMutation failed';
        logPublicApiError('executeSqlMutation', message);
        return { changes: result.totalChanges, errors: [message] };
      }
      const saved = result.commitResult?.written === true;
      notifyAfterMutation(args.skipNotify, saved);
      return {
        changes: result.totalChanges,
        errors: [],
        saved,
        ...(result.commitResult ? { messageIndex: result.commitResult.messageIndex } : {}),
      };
    } catch (error) {
      const message = toErrorMessage(error);
      logPublicApiError('executeSqlMutation', message);
      return { changes: 0, errors: [message] };
    }
  };

  const executeSqlBatchImpl = async (
    sqlOrOptions: unknown,
    options?: unknown,
  ): Promise<PublicSqlBatchResult> => {
    try {
      const args = parseSqlArgs(sqlOrOptions, undefined, options, 'executeSqlBatch');
      if (args.params && args.params.length > 0) {
        throw new Error(
          'executeSqlBatch: params are not supported for batch SQL. Use literal multi-statement SQL or executeSqlMutation.',
        );
      }
      const cleanedSql = args.sql.replace(/<!--|-->/g, '');
      if (args.strictDml) {
        assertStrictDmlWhitelist(cleanedSql, 'executeSqlBatch');
      }
      if (args.targetSheetKeys && args.targetSheetKeys.length > 0) {
        const violation = findTargetSheetViolation(
          cleanedSql,
          services.table.getCatalog(),
          args.targetSheetKeys,
        );
        if (violation) {
          return {
            success: false,
            modifiedKeys: [],
            appliedEdits: 0,
            changes: 0,
            errors: [violation],
          };
        }
      }
      const resolvedSql = resolveSqlForPublicApi(cleanedSql, services.table.getCatalog());
      if (args.skipChatSave) {
        const runtimeResult = await executeRuntimeOnlySql(splitSqlStatements(resolvedSql));
        if (!args.skipNotify) {
          notifyTableUpdate(false);
        }
        return {
          success: true,
          modifiedKeys: runtimeResult.changedSheetKeys.slice(),
          appliedEdits: runtimeResult.statementsExecuted,
          changes: runtimeResult.changes,
          errors: [],
          saved: false,
          ...(runtimeResult.messageIndex !== undefined ? { messageIndex: runtimeResult.messageIndex } : {}),
        };
      }
      const extraOptions: RawSqlExtraOptions = {
        ...(args.targetSheetKeys ? { targetSheetKeys: args.targetSheetKeys } : {}),
        ...(args.updateGroupKeys ? { updateGroupKeys: args.updateGroupKeys } : {}),
        ...(args.trackingSheetKeys ? { trackingSheetKeys: args.trackingSheetKeys } : {}),
      };
      const result = await runWithNotifySuppression(args.skipNotify, () => services.table.executeRawSql(resolvedSql, {
        source: 'raw_sql',
        enforceLocks: args.enforceLocks,
        ...(extraOptions as Record<string, unknown>),
      } as Parameters<typeof services.table.executeRawSql>[1]));
      if (!result.ok) {
        const message = result.error ?? 'executeSqlBatch failed';
        logPublicApiError('executeSqlBatch', message);
        return {
          success: false,
          modifiedKeys: [],
          appliedEdits: 0,
          changes: result.totalChanges,
          errors: [message],
        };
      }
      const saved = result.commitResult?.written === true;
      notifyAfterMutation(args.skipNotify, saved);
      return {
        success: true,
        modifiedKeys: result.changedSheetKeys.slice(),
        appliedEdits: result.statementsExecuted,
        changes: result.totalChanges,
        errors: [],
        saved,
        ...(result.commitResult ? { messageIndex: result.commitResult.messageIndex } : {}),
      };
    } catch (error) {
      const message = toErrorMessage(error);
      logPublicApiError('executeSqlBatch', message);
      return {
        success: false,
        modifiedKeys: [],
        appliedEdits: 0,
        changes: 0,
        errors: [message],
      };
    }
  };

  return {
    getLastSqlApiError(): PublicSqlErrorCompat | null {
      return lastSqlError ? { ...lastSqlError } : null;
    },

    executeSqlQuery(sqlOrOptions: unknown, params?: unknown, options?: unknown): PublicSqlQueryResult | null {
      return executeReadInternal('executeSqlQuery', sqlOrOptions, params, options);
    },

    querySql(sqlOrOptions: unknown, params?: unknown, options?: unknown): PublicSqlQueryResult | null {
      return executeReadInternal('querySql', sqlOrOptions, params, options);
    },

    queryTableRows(options?: unknown): PublicSqlQueryResult | null {
      let attemptedSql: string | undefined;
      try {
        if (!isPlainRecord(options)) {
          throw new Error('queryTableRows: options must be an object.');
        }
        const query = buildQueryTableRowsSql(services, options);
        attemptedSql = query.sql;
        const result = services.table.queryReadOnly(query.sql, query.params);
        return toPublicQueryResult(result, {
          sql: query.sql,
          limit: query.limit,
          offset: query.offset,
        });
      } catch (error) {
        captureError('queryTableRows', error, attemptedSql);
        return null;
      }
    },

    executeSqlMutation: executeSqlMutationImpl,
    executeSqlBatch: executeSqlBatchImpl,

    async executeSql(
      sqlOrOptions: unknown,
      params?: unknown,
      options?: unknown,
    ): Promise<PublicSqlExecutionResult | null> {
      let attemptedSql: string | undefined;
      try {
        const args = parseSqlArgs(sqlOrOptions, params, options, 'executeSql');
        attemptedSql = args.sql;
        if (isReadOnlySqlStatement(args.sql)) {
          const queryResult = executeReadInternal('executeSql', sqlOrOptions, params, options);
          return queryResult ? { type: 'query', result: queryResult } : null;
        }
        const mutation = await executeSqlMutationImpl(sqlOrOptions, params, options);
        return { type: 'mutation', result: mutation };
      } catch (error) {
        captureError('executeSql', error, attemptedSql);
        return null;
      }
    },
  };
}
