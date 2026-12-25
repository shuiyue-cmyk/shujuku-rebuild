/**
 * infra/sqlite/sqlite-engine.ts — Clean-room SQLite engine implementing `ISqliteEngine`.
 *
 * Manages a single `sql.js` Database instance with ZERO global mutable state.
 * All configuration (custom loader, WASM binary, locateFile, logger) is injected
 * via constructor options.
 */

import initSqlJs from '__ACU_SQLITE_ENGINE_IMPORT__';
import type {
  BatchResult,
  ColumnInfo,
  ISqliteEngine,
  Logger,
  MutationResult,
  QueryResult,
  SqlCellValue,
  SqliteQueryOptions,
} from '../../core/contracts';
import { NOOP_LOGGER } from '../../core/contracts';
import { quoteSqlIdentifier } from '../../core/sheet-identity';
import { splitSqlStatements, validateReadOnlySql } from '../../core/sql-normalizer';
import { decodeGlobalInlineWasmBinary, resolveSqlWasmUrl } from './wasm-locator';

export class SqliteRuntimeUnavailableError extends Error {
  readonly causeError?: unknown;

  constructor(message: string, cause?: unknown) {
    super(message);
    this.name = 'SqliteRuntimeUnavailableError';
    if (cause !== undefined) {
      this.causeError = cause;
    }
  }
}

export class ReadOnlySqlError extends Error {
  readonly reason: string;
  readonly sql: string;

  constructor(reason: string, sql: string, message?: string) {
    super(message ?? `Read-only SQL rejected (${reason}): ${sql.slice(0, 160)}`);
    this.name = 'ReadOnlySqlError';
    this.reason = reason;
    this.sql = sql;
  }
}

export interface SqliteEngineOptions {
  /** Custom async loader returning a `SqlJsStatic` runtime. */
  readonly sqlJsLoader?: () => Promise<SqlJsStatic>;
  /** Pre-decoded WASM binary passed directly to `initSqlJs`. */
  readonly wasmBinary?: Uint8Array;
  /** Custom Emscripten `locateFile` callback. */
  readonly locateFile?: (file: string) => string;
  /**
   * Explicitly opt in to reading `globalThis.__ACU_SQLITE_WASM_BASE64__` when
   * `wasmBinary` and `sqlJsLoader` are not provided. Defaults to `true`
   * (set `false` to force the `locateFile` path); in `wasm` bundle mode a
   * missing inline binary fails loudly either way.
   */
  readonly allowGlobalWasmBase64?: boolean;
  /** Enforce `PRAGMA foreign_keys = ON` on open/init. Defaults to `true`. */
  readonly foreignKeys?: boolean;
  readonly logger?: Logger;
}

/**
 * Pure URL-to-path normalization for `file://` URLs returned by `resolveSqlWasmUrl`
 * when running inside Node.js where Emscripten's `fs.readFile` expects a filesystem path.
 */
function normalizeLocateFileTarget(rawUrl: string): string {
  if (!rawUrl.startsWith('file://')) {
    return rawUrl;
  }
  const withoutScheme = rawUrl.slice('file://'.length);
  // Windows file URL: file:///C:/path/to/sql-wasm.wasm
  if (/^\/[A-Za-z]:\//.test(withoutScheme)) {
    return decodeURIComponent(withoutScheme.slice(1));
  }
  return decodeURIComponent(withoutScheme);
}

function toErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

function toMutableParams(
  params?: readonly SqlCellValue[],
): SqlCellValue[] | undefined {
  if (!params || params.length === 0) return undefined;
  return params.slice();
}

// ─── Module-level shared sql.js runtime ─────────────────────────────────────
// Baseline `d681465c` shared one initialized runtime across all engines;
// without it every legacy-migration engine re-decoded the ~1.5MB inline WASM
// and re-ran `initSqlJs` (WebView stalls on multi-slot chats). The cache is
// keyed by loader/binary/locateFile identity; failures evict so retries work.

const sharedRuntimePromises = new Map<string, Promise<SqlJsStatic>>();
const sharedIdentityIds = new WeakMap<object, number>();
let sharedIdentitySeq = 0;

function identityId(value: object): number {
  const existing = sharedIdentityIds.get(value);
  if (existing !== undefined) return existing;
  sharedIdentitySeq += 1;
  sharedIdentityIds.set(value, sharedIdentitySeq);
  return sharedIdentitySeq;
}

function runtimeCacheKey(options: SqliteEngineOptions): string {
  const loaderPart = options.sqlJsLoader ? `loader:${identityId(options.sqlJsLoader)}` : 'loader:default';
  const wasmPart = options.wasmBinary ? `wasm:${identityId(options.wasmBinary)}` : 'wasm:none';
  const locatePart = options.locateFile ? `locate:${identityId(options.locateFile)}` : 'locate:default';
  const globalPart = options.allowGlobalWasmBase64 === false ? 'global:off' : 'global:on';
  return `${loaderPart}|${wasmPart}|${locatePart}|${globalPart}`;
}

function readInjectedEngineKind(): string | null {
  try {
    // Dot access is required so Rollup replace injects the engine kind in bundle builds.
    const kind = (globalThis as { __ACU_SQLITE_ENGINE__?: string }).__ACU_SQLITE_ENGINE__;
    return typeof kind === 'string' && kind.trim() ? kind.trim().toLowerCase() : null;
  } catch {
    return null;
  }
}

/**
 * Builds the readable batch-failure diagnostic (restored from baseline
 * `第 N 条语句失败: ... → ...` reporting, keeping the English `Statement #N
 * failed` prefix existing callers/tests match on). The raw SQLite message is
 * always preserved verbatim (e.g. `UNIQUE constraint failed: t.row_id`,
 * `datatype mismatch`); for UNIQUE conflicts an explicit Chinese explanation
 * and remedy are appended.
 */
function formatBatchStatementFailure(statementIndex: number, stmt: string, errMsg: string): string {
  const base = `Statement #${statementIndex} failed （第 ${statementIndex} 条语句失败）: ${stmt} -> ${errMsg}`;
  const uniqueMatch = /UNIQUE constraint failed:\s*(.+)/i.exec(errMsg);
  if (!uniqueMatch) return base;
  const conflictedColumns = uniqueMatch[1]!.trim();
  if (/(?:^|\.)row_id(?:\s|,|$)/i.test(conflictedColumns)) {
    return (
      `${base}；` +
      `唯一约束冲突（${conflictedColumns}）：该 row_id（行号）已存在，INSERT 与已有行主键重复。` +
      `建议：改用 UPDATE ... WHERE row_id = <该行号> 更新已有行，或改用 INSERT OR REPLACE INTO ... 并显式提供目标 row_id/唯一键；` +
      `若确为新增行，请不要手写 row_id，改为不填写该列、由系统分配新 row_id。`
    );
  }
  return (
    `${base}；` +
    `冲突来源：本批次前序语句或已有数据与本条语句命中同一 UNIQUE 键（${conflictedColumns}）。` +
    `建议：检查是否重复插入同一业务键；若该行已存在请改用 UPDATE 更新已有行，或改用 INSERT OR REPLACE ... 覆盖既有行。`
  );
}

export class SqliteEngine implements ISqliteEngine {
  private readonly options: SqliteEngineOptions;
  private readonly logger: Logger;
  private readonly foreignKeys: boolean;
  private sqlJs: SqlJsStatic | null = null;
  private db: SqlJsDatabase | null = null;
  private txDepth = 0;
  private savepointSeq = 0;

  constructor(options: SqliteEngineOptions = {}) {
    this.options = options;
    this.logger = options.logger ?? NOOP_LOGGER;
    this.foreignKeys = options.foreignKeys !== false;
  }

  get isOpen(): boolean {
    return this.db !== null;
  }

  private async ensureRuntime(): Promise<SqlJsStatic> {
    if (this.sqlJs) {
      return this.sqlJs;
    }

    const cacheKey = runtimeCacheKey(this.options);
    const cached = sharedRuntimePromises.get(cacheKey);
    if (cached) {
      try {
        this.sqlJs = await cached;
        return this.sqlJs;
      } catch {
        // Evicted below by the owning promise chain; fall through to rebuild.
      }
    }

    const buildPromise = (async (): Promise<SqlJsStatic> => {
      if (this.options.sqlJsLoader) {
        try {
          return await this.options.sqlJsLoader();
        } catch (error) {
          throw new SqliteRuntimeUnavailableError(
            `Custom sql.js loader failed: ${toErrorMessage(error)}`,
            error,
          );
        }
      }

      if (typeof initSqlJs !== 'function') {
        throw new SqliteRuntimeUnavailableError(
          'sql.js runtime unavailable: initSqlJs is not a function.',
        );
      }

      const locateFile =
        this.options.locateFile ??
        ((file: string) => {
          const resolved = resolveSqlWasmUrl(file, { logger: this.logger });
          return resolved ? normalizeLocateFileTarget(resolved) : file;
        });

      const config: { wasmBinary?: Uint8Array; locateFile: (file: string) => string } = {
        locateFile,
      };

      if (this.options.wasmBinary) {
        config.wasmBinary = this.options.wasmBinary;
      } else if (this.options.allowGlobalWasmBase64 !== false) {
        const decoded = await decodeGlobalInlineWasmBinary({
          logger: this.logger,
        });
        if (decoded) {
          config.wasmBinary = decoded;
        } else if (readInjectedEngineKind() === 'wasm') {
          // Single-file wasm builds must never silently degrade to a
          // network `locateFile` fetch (ambiguous 404s in WebView2).
          throw new SqliteRuntimeUnavailableError(
            'Inline SQLite WASM binary (__ACU_SQLITE_WASM_BASE64__) is missing in a wasm-engine bundle.',
          );
        }
      } else if (readInjectedEngineKind() === 'wasm' && !this.options.locateFile) {
        throw new SqliteRuntimeUnavailableError(
          'Inline SQLite WASM binary (__ACU_SQLITE_WASM_BASE64__) is missing in a wasm-engine bundle.',
        );
      }

      return (await initSqlJs(config)) as SqlJsStatic;
    })();

    const tracked = buildPromise.catch((error: unknown) => {
      if (sharedRuntimePromises.get(cacheKey) === tracked) {
        sharedRuntimePromises.delete(cacheKey);
      }
      throw error;
    });
    sharedRuntimePromises.set(cacheKey, tracked);

    try {
      const runtime = await tracked;
      this.sqlJs = runtime;
      return runtime;
    } catch (error) {
      if (error instanceof SqliteRuntimeUnavailableError) {
        throw error;
      }
      throw new SqliteRuntimeUnavailableError(
        `Failed to initialize sql.js runtime: ${toErrorMessage(error)}`,
        error,
      );
    }
  }

  private requireDb(): SqlJsDatabase {
    if (!this.db) {
      throw new Error('SqliteEngine is not open. Call init() or open() first.');
    }
    return this.db;
  }

  async init(): Promise<void> {
    await this.open();
  }

  async open(initialBytes?: Uint8Array): Promise<void> {
    const runtime = await this.ensureRuntime();
    const nextDb =
      initialBytes !== undefined
        ? new runtime.Database(initialBytes)
        : new runtime.Database();

    try {
      if (this.foreignKeys) {
        nextDb.run('PRAGMA foreign_keys = ON;');
      }
      if (initialBytes !== undefined) {
        // Force header/schema read immediately so corrupt payloads fail
        // before replacing an existing healthy database.
        nextDb.exec('SELECT count(*) FROM sqlite_master;');
      }
    } catch (error) {
      try {
        nextDb.close();
      } catch {
        // Preserve original open error.
      }
      throw error;
    }

    this.close();
    this.db = nextDb;
    this.txDepth = 0;
    this.savepointSeq = 0;
    this.logger.debug(
      initialBytes !== undefined
        ? `[SQLite] Database opened from ${initialBytes.byteLength} bytes.`
        : '[SQLite] Empty in-memory database opened.',
    );
  }

  exportBytes(): Uint8Array {
    return this.requireDb().export();
  }

  close(): void {
    if (this.db) {
      try {
        this.db.close();
      } catch {
        // Ignore close errors during teardown.
      }
      this.db = null;
    }
    this.txDepth = 0;
    this.savepointSeq = 0;
  }

  dispose(): void {
    this.close();
  }

  private queryReadOnly(
    db: SqlJsDatabase,
    sql: string,
    params?: readonly SqlCellValue[],
  ): QueryResult {
    const validation = validateReadOnlySql(sql);
    if (!validation.valid) {
      throw new ReadOnlySqlError(validation.reason ?? 'statement_not_read_only', sql);
    }

    // Engine-level single-statement check via SQLite parser iterator.
    const iterator = db.iterateStatements(sql);
    const first = iterator.next();
    if (!first.done) {
      first.value.free();
    }
    const second = first.done ? first : iterator.next();
    if (!second.done) {
      second.value.free();
      throw new ReadOnlySqlError('multiple_statements', sql);
    }

    const prevResult = db.exec('PRAGMA query_only;');
    const wasQueryOnly = Number(prevResult[0]?.values[0]?.[0] ?? 0) !== 0;

    db.run('PRAGMA query_only = ON;');
    try {
      const stmt = db.prepare(sql);
      try {
        const bindParams = toMutableParams(params);
        if (bindParams) {
          stmt.bind(bindParams);
        }
        const values: SqlCellValue[][] = [];
        let columns: string[] = [];
        while (stmt.step()) {
          if (columns.length === 0) {
            columns = stmt.getColumnNames();
          }
          values.push(stmt.get());
        }
        if (columns.length === 0) {
          columns = stmt.getColumnNames();
        }
        return { columns, values };
      } finally {
        stmt.free();
      }
    } finally {
      db.run(wasQueryOnly ? 'PRAGMA query_only = ON;' : 'PRAGMA query_only = OFF;');
    }
  }

  query(
    sql: string,
    params?: readonly SqlCellValue[],
    options: SqliteQueryOptions = {},
  ): QueryResult {
    const db = this.requireDb();
    try {
      if (options.readOnly === true) {
        return this.queryReadOnly(db, sql, params);
      }

      const results = db.exec(sql, toMutableParams(params));
      const first = results[0];
      if (!first) {
        return { columns: [], values: [] };
      }
      return {
        columns: first.columns,
        values: first.values,
      };
    } catch (error) {
      if (options.suppressErrorLog !== true) {
        this.logger.debug(`[SQLite] query failed: ${toErrorMessage(error)}`);
      }
      throw error;
    }
  }

  run(sql: string, params?: readonly SqlCellValue[]): MutationResult {
    const db = this.requireDb();
    db.run(sql, toMutableParams(params));
    const changes = db.getRowsModified();
    // `last_insert_rowid()` is only meaningful after INSERT/REPLACE; querying
    // it after every UPDATE/DELETE (stale value) doubles per-row cost in bulk
    // hydration paths for no benefit.
    let statementStart = sql;
    for (;;) {
      statementStart = statementStart.trimStart();
      if (statementStart.startsWith('--')) {
        const newline = statementStart.indexOf('\n');
        if (newline < 0) {
          statementStart = '';
          break;
        }
        statementStart = statementStart.slice(newline + 1);
        continue;
      }
      if (statementStart.startsWith('/*')) {
        const close = statementStart.indexOf('*/', 2);
        if (close < 0) {
          statementStart = '';
          break;
        }
        statementStart = statementStart.slice(close + 2);
        continue;
      }
      break;
    }
    if (!/^(?:INSERT|REPLACE)\b/i.test(statementStart)) {
      return { changes };
    }
    const rowidResult = db.exec('SELECT last_insert_rowid();');
    const rawRowid = rowidResult[0]?.values[0]?.[0];
    const lastInsertRowid =
      typeof rawRowid === 'number' && Number.isFinite(rawRowid) ? rawRowid : undefined;

    if (lastInsertRowid !== undefined) {
      return { changes, lastInsertRowid };
    }
    return { changes };
  }

  /**
   * Executes one prepared statement for many parameter rows (single
   * prepare/bind/reset loop, no per-row `last_insert_rowid` query).
   * Transaction management stays with the caller. Returns rows executed.
   */
  runMany(sql: string, paramsList: readonly (readonly SqlCellValue[])[]): number {
    const db = this.requireDb();
    if (paramsList.length === 0) {
      return 0;
    }
    const stmt = db.prepare(sql);
    let executed = 0;
    try {
      for (const params of paramsList) {
        const mutable = toMutableParams(params) ?? [];
        stmt.run(mutable);
        executed += 1;
      }
      return executed;
    } catch (error) {
      throw new Error(`runMany failed after ${executed} row(s): ${toErrorMessage(error)}`);
    } finally {
      stmt.free();
    }
  }

  runBatch(statements: readonly string[]): BatchResult {
    const db = this.requireDb();
    const normalizedStatements: string[] = [];

    for (const chunk of statements) {
      if (typeof chunk !== 'string') continue;
      const parts = splitSqlStatements(chunk);
      for (const part of parts) {
        if (part.trim().length > 0) {
          normalizedStatements.push(part);
        }
      }
    }

    if (normalizedStatements.length === 0) {
      return { totalChanges: 0, statementsExecuted: 0 };
    }

    return this.transaction(() => {
      const before = Number(db.exec('SELECT total_changes();')[0]?.values[0]?.[0] ?? 0);
      let executed = 0;

      for (let i = 0; i < normalizedStatements.length; i += 1) {
        const stmt = normalizedStatements[i]!;
        try {
          db.run(stmt);
          executed += 1;
        } catch (error) {
          throw new Error(formatBatchStatementFailure(i + 1, stmt, toErrorMessage(error)));
        }
      }

      const after = Number(db.exec('SELECT total_changes();')[0]?.values[0]?.[0] ?? 0);
      return {
        totalChanges: Math.max(0, after - before),
        statementsExecuted: executed,
      };
    });
  }

  transaction<T>(fn: () => T): T {
    const db = this.requireDb();
    const isOutermost = this.txDepth === 0;

    if (isOutermost) {
      db.run('BEGIN;');
      this.txDepth += 1;
      try {
        const result = fn();
        db.run('COMMIT;');
        return result;
      } catch (error) {
        try {
          db.run('ROLLBACK;');
        } catch {
          // Preserve original transaction error.
        }
        throw error;
      } finally {
        this.txDepth -= 1;
      }
    }

    this.savepointSeq += 1;
    const savepointName = `udb_sp_${this.savepointSeq}`;
    db.run(`SAVEPOINT ${savepointName};`);
    this.txDepth += 1;
    try {
      const result = fn();
      db.run(`RELEASE SAVEPOINT ${savepointName};`);
      return result;
    } catch (error) {
      try {
        db.run(`ROLLBACK TO SAVEPOINT ${savepointName};`);
      } catch {
        // Preserve original transaction error.
      }
      try {
        db.run(`RELEASE SAVEPOINT ${savepointName};`);
      } catch {
        // Preserve original transaction error.
      }
      throw error;
    } finally {
      this.txDepth -= 1;
    }
  }

  getTableNames(includeInternal = false): string[] {
    const sql = includeInternal
      ? "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name;"
      : "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_udb_%' AND name NOT LIKE '_acu_%' ORDER BY name;";
    const result = this.query(sql);
    return result.values.map(row => String(row[0] ?? ''));
  }

  getTableColumns(tableName: string): ColumnInfo[] {
    if (!tableName || !tableName.trim()) {
      throw new Error('Table name must be non-empty.');
    }
    const result = this.query(`PRAGMA table_info(${quoteSqlIdentifier(tableName)});`);
    return result.values.map(row => ({
      cid: Number(row[0] ?? 0),
      name: String(row[1] ?? ''),
      type: String(row[2] ?? ''),
      notnull: Number(row[3] ?? 0) !== 0,
      defaultValue: row[4] !== null && row[4] !== undefined ? String(row[4]) : null,
      pk: Number(row[5] ?? 0),
    }));
  }

  tableExists(tableName: string): boolean {
    if (!tableName) return false;
    const result = this.query(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1;",
      [tableName],
    );
    return result.values.length > 0;
  }
}
