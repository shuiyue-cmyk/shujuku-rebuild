/**
 * Thin synchronous wrapper around a sql.js in-memory Database.
 *
 * The sql.js runtime is initialized lazily once and shared (see wasm-locator);
 * only the Database instance belongs to this engine and is disposed on close/reset.
 * The SQLite database is a disposable projection and is never persisted directly.
 */
import { logDebug } from '../../core/utils/logger';
import { quoteSqlIdent } from '../../core/utils/sql-utils';
import { initSqlJsCached } from './wasm-locator';

export { SqliteRuntimeUnavailableError } from './wasm-locator';

export type SqlValue = string | number | Uint8Array | null;
export type SqlBindParams = SqlValue[] | Record<string, SqlValue>;

export interface SqlQueryResult {
  columns: string[];
  values: SqlValue[][];
}

export interface SqliteQueryOptions {
  /** Allow one statement only and execute under `PRAGMA query_only = 1`. */
  readOnly?: boolean;
}

export interface SqlMutationResult {
  changes: number;
}

export interface SqlBatchResult<T = void> {
  totalChanges: number;
  finalizeResult?: T;
}

export interface SqliteColumnInfo {
  cid: number;
  name: string;
  type: string;
  notNull: boolean;
  defaultValue: string | null;
  primaryKey: boolean;
}

/** Error raised when a batch statement fails; message never embeds the statement SQL. */
export class SqliteStatementError extends Error {
  /** Zero-based index into the batch statement list. */
  readonly statementIndex: number;
  readonly cause?: unknown;

  constructor(statementIndex: number, message: string, cause?: unknown) {
    super(message);
    this.name = 'SqliteStatementError';
    this.statementIndex = statementIndex;
    this.cause = cause;
  }
}

const IDENTIFIER_PATTERN = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
const BATCH_SAVEPOINT = '_acu_batch';

/** Contract for consumers that query/mutate the SQLite projection (mocked in tests). */
export interface SqliteEngineLike {
  open(binary?: Uint8Array): Promise<void>;
  close(): void;
  isOpen(): boolean;
  reset(): Promise<void>;
  exec(sql: string, params?: SqlBindParams): SqlMutationResult;
  query(sql: string, params?: SqlBindParams, options?: SqliteQueryOptions): SqlQueryResult;
  runBatch(statements: string[], paramsList?: Array<SqlBindParams | undefined>): SqlBatchResult;
  runBatchWithFinalize<T>(
    statements: string[],
    paramsList: Array<SqlBindParams | undefined> | undefined,
    finalize: () => T,
  ): SqlBatchResult<T>;
  transaction<T>(fn: () => T): T;
  exportBinary(): Uint8Array;
  listTables(): string[];
  getTableColumns(tableName: string): string[];
  getTableColumnInfo(tableName: string): SqliteColumnInfo[];
  getTableDdl(tableName: string): string | null;
}

function readTotalChanges(db: SqlJsDatabase): number {
  const result = db.exec('SELECT total_changes()');
  return Number(result[0]?.values[0]?.[0] ?? 0);
}

export class SqliteEngine implements SqliteEngineLike {
  private db: SqlJsDatabase | null = null;

  /** Opens a new database (empty, or loaded from an exported SQLite binary). */
  async open(binary?: Uint8Array): Promise<void> {
    const runtime = await initSqlJsCached();
    let nextDb: SqlJsDatabase | null = null;
    try {
      nextDb = binary ? new runtime.Database(binary) : new runtime.Database();
      nextDb.run('PRAGMA foreign_keys = ON;');
      // sql.js reads the header lazily; force a schema read so corrupt binaries fail here
      // before the current database is discarded.
      nextDb.exec('SELECT count(*) FROM sqlite_master;');
    } catch (error) {
      try {
        nextDb?.close();
      } catch {
        // Keep the original load error.
      }
      throw error;
    }
    this.close();
    this.db = nextDb;
    logDebug(binary ? `[SQLite引擎] 从二进制恢复数据库 (${binary.byteLength} bytes)` : '[SQLite引擎] 内存数据库已创建');
  }

  close(): void {
    if (!this.db) return;
    logDebug('[SQLite引擎] 正在销毁数据库实例...');
    try {
      this.db.close();
    } catch {
      // Ignore close errors; the instance is being discarded.
    }
    this.db = null;
  }

  isOpen(): boolean {
    return this.db !== null;
  }

  /** Closes the current database and re-opens a clean, empty one. */
  async reset(): Promise<void> {
    this.close();
    await this.open();
  }

  /** Runs a single write/DDL statement and reports the affected row count. */
  exec(sql: string, params?: SqlBindParams): SqlMutationResult {
    const db = this.requireDb();
    db.run(sql, params);
    return { changes: db.getRowsModified() };
  }

  /** Runs a query and returns the first result set. */
  query(sql: string, params?: SqlBindParams, options: SqliteQueryOptions = {}): SqlQueryResult {
    const db = this.requireDb();
    const results = options.readOnly === true
      ? this.execReadOnly(db, sql, params)
      : db.exec(sql, params);
    if (results.length === 0) return { columns: [], values: [] };
    return { columns: results[0].columns, values: results[0].values };
  }

  /** Executes all statements atomically using savepoint `_acu_batch`. */
  runBatch(statements: string[], paramsList?: Array<SqlBindParams | undefined>): SqlBatchResult {
    this.requireDb();
    if (statements.length === 0) return { totalChanges: 0 };
    const { totalChanges } = this.executeBatch(statements, paramsList, null);
    return { totalChanges };
  }

  /**
   * Like `runBatch`, but runs `finalize` inside the savepoint before release.
   * The finalize callback can read uncommitted rows; throwing from it rolls back the batch.
   */
  runBatchWithFinalize<T>(
    statements: string[],
    paramsList: Array<SqlBindParams | undefined> | undefined,
    finalize: () => T,
  ): SqlBatchResult<T> {
    this.requireDb();
    if (statements.length === 0) {
      return { totalChanges: 0, finalizeResult: finalize() };
    }
    return this.executeBatch(statements, paramsList, finalize);
  }

  /** Runs `fn` inside BEGIN/COMMIT; any thrown error rolls the transaction back. */
  transaction<T>(fn: () => T): T {
    const db = this.requireDb();
    db.run('BEGIN');
    try {
      const result = fn();
      db.run('COMMIT');
      return result;
    } catch (error) {
      try {
        db.run('ROLLBACK');
      } catch {
        // Preserve the original error.
      }
      throw error;
    }
  }

  exportBinary(): Uint8Array {
    return this.requireDb().export();
  }

  /** Lists user tables; sqlite internals and `_acu_` system tables are excluded. */
  listTables(): string[] {
    const result = this.query("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name;");
    return result.values
      .map((row) => String(row[0]))
      .filter((name) => !name.startsWith('sqlite_') && !name.startsWith('_acu_'));
  }

  getTableColumns(tableName: string): string[] {
    return this.getTableColumnInfo(tableName).map((column) => column.name);
  }

  getTableColumnInfo(tableName: string): SqliteColumnInfo[] {
    this.requireDb();
    this.assertValidTableName(tableName);
    const result = this.query(`PRAGMA table_info(${quoteSqlIdent(tableName)});`);
    return result.values.map((row) => ({
      cid: Number(row[0]),
      name: String(row[1]),
      type: String(row[2]),
      notNull: row[3] === 1,
      defaultValue: row[4] != null ? String(row[4]) : null,
      primaryKey: row[5] === 1,
    }));
  }

  /** Returns the stored CREATE TABLE statement, or null when the table does not exist. */
  getTableDdl(tableName: string): string | null {
    this.requireDb();
    this.assertValidTableName(tableName);
    const result = this.query(
      "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?;",
      [tableName],
    );
    if (result.values.length === 0) return null;
    const sql = result.values[0][0];
    return sql == null ? null : String(sql);
  }

  private requireDb(): SqlJsDatabase {
    if (!this.db) throw new Error('SqliteEngine 未初始化，请先调用 open()');
    return this.db;
  }

  private assertValidTableName(tableName: string): void {
    if (!IDENTIFIER_PATTERN.test(tableName)) throw new Error(`非法表名: ${tableName}`);
  }

  private execReadOnly(db: SqlJsDatabase, sql: string, params?: SqlBindParams): SqlJsQueryExecResult[] {
    const iterator = db.iterateStatements(sql);
    let statementCount = 0;
    for (;;) {
      const step = iterator.next();
      if (step.done) break;
      step.value.free();
      statementCount += 1;
    }
    if (statementCount > 1) throw new Error('只读查询只允许单条语句');
    const previous = Number(db.exec('PRAGMA query_only;')[0]?.values[0]?.[0] ?? 0);
    db.run('PRAGMA query_only = 1;');
    try {
      return db.exec(sql, params);
    } finally {
      db.run(`PRAGMA query_only = ${previous ? 1 : 0};`);
    }
  }

  private executeBatch<T>(
    statements: string[],
    paramsList: Array<SqlBindParams | undefined> | undefined,
    finalize: (() => T) | null,
  ): { totalChanges: number; finalizeResult?: T } {
    const db = this.requireDb();
    logDebug(`[SQLite引擎] runBatch: 执行 ${statements.length} 条语句`);
    const initialChanges = readTotalChanges(db);
    db.run(`SAVEPOINT ${BATCH_SAVEPOINT}`);
    try {
      for (let index = 0; index < statements.length; index += 1) {
        const statement = statements[index].trim();
        if (!statement) continue;
        try {
          db.run(statement, paramsList?.[index]);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          throw new SqliteStatementError(index, `第 ${index + 1} 条语句失败: ${message}`, error);
        }
      }
      const totalChanges = readTotalChanges(db) - initialChanges;
      if (!finalize) {
        db.run(`RELEASE ${BATCH_SAVEPOINT}`);
        return { totalChanges };
      }
      const finalizeResult = finalize();
      db.run(`RELEASE ${BATCH_SAVEPOINT}`);
      return { totalChanges, finalizeResult };
    } catch (error) {
      try {
        db.run(`ROLLBACK TO ${BATCH_SAVEPOINT}; RELEASE ${BATCH_SAVEPOINT}`);
      } catch {
        // Preserve the original error.
      }
      throw error;
    }
  }
}
