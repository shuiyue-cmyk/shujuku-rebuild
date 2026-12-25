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
import { decodeInlineWasmBinary, resolveSqlWasmUrl } from './wasm-locator';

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
   * `wasmBinary` and `sqlJsLoader` are not provided. Defaults to `false`.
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

    if (this.options.sqlJsLoader) {
      try {
        const runtime = await this.options.sqlJsLoader();
        this.sqlJs = runtime;
        return runtime;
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

    try {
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
      } else if (this.options.allowGlobalWasmBase64 === true) {
        const decoded = await decodeInlineWasmBinary(undefined, {
          allowGlobalFallback: true,
          logger: this.logger,
        });
        if (decoded) {
          config.wasmBinary = decoded;
        }
      }

      const runtime = await initSqlJs(config);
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
    const rowidResult = db.exec('SELECT last_insert_rowid();');
    const rawRowid = rowidResult[0]?.values[0]?.[0];
    const lastInsertRowid =
      typeof rawRowid === 'number' && Number.isFinite(rawRowid) ? rawRowid : undefined;

    if (lastInsertRowid !== undefined) {
      return { changes, lastInsertRowid };
    }
    return { changes };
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
          throw new Error(`Statement #${i + 1} failed: ${stmt} -> ${toErrorMessage(error)}`);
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
