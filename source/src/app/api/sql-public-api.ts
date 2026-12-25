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

export function createSqlPublicApi(
  services: UdbAppServices,
  notifyTableUpdate: (persisted: boolean) => void,
): Record<string, PublicApiMethod> {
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
      const resolvedSql = rewriteTableAliasesInSql(args.sql, services.table.getCatalog());
      const query = buildLimitedReadSql(resolvedSql, args.params, args.limit, args.offset ?? 0);
      const result = services.table.queryReadOnly(query.sql, query.params);
      return toPublicQueryResult(result, {
        sql: query.sql,
        ...(args.limit !== undefined ? { limit: args.limit } : {}),
        ...(args.offset !== undefined ? { offset: args.offset } : {}),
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
      const resolvedSql = rewriteTableAliasesInSql(args.sql, services.table.getCatalog());
      const boundSql = bindSqlParamsToLiterals(resolvedSql, args.params);
      const extraOptions: RawSqlExtraOptions = {
        ...(args.skipChatSave ? { skipChatSave: true } : {}),
        ...(args.targetSheetKeys ? { targetSheetKeys: args.targetSheetKeys } : {}),
        ...(args.updateGroupKeys ? { updateGroupKeys: args.updateGroupKeys } : {}),
        ...(args.trackingSheetKeys ? { trackingSheetKeys: args.trackingSheetKeys } : {}),
      };
      const result = await services.table.executeRawSql(boundSql, {
        source: 'raw_sql',
        enforceLocks: args.enforceLocks,
        ...(extraOptions as Record<string, unknown>),
      } as Parameters<typeof services.table.executeRawSql>[1]);
      if (!result.ok) {
        const message = result.error ?? 'executeSqlMutation failed';
        logPublicApiError('executeSqlMutation', message);
        return { changes: result.totalChanges, errors: [message] };
      }
      const saved = result.commitResult?.written === true;
      if (!args.skipNotify) {
        notifyTableUpdate(saved);
      }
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
      const resolvedSql = rewriteTableAliasesInSql(cleanedSql, services.table.getCatalog());
      const extraOptions: RawSqlExtraOptions = {
        ...(args.skipChatSave ? { skipChatSave: true } : {}),
        ...(args.targetSheetKeys ? { targetSheetKeys: args.targetSheetKeys } : {}),
        ...(args.updateGroupKeys ? { updateGroupKeys: args.updateGroupKeys } : {}),
        ...(args.trackingSheetKeys ? { trackingSheetKeys: args.trackingSheetKeys } : {}),
      };
      const result = await services.table.executeRawSql(resolvedSql, {
        source: 'raw_sql',
        enforceLocks: args.enforceLocks,
        ...(extraOptions as Record<string, unknown>),
      } as Parameters<typeof services.table.executeRawSql>[1]);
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
      if (!args.skipNotify) {
        notifyTableUpdate(saved);
      }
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
