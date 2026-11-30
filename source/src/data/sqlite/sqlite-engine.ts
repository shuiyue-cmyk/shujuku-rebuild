
import initSqlJs from '__ACU_SQLITE_ENGINE_IMPORT__';
import {
  logDebug_ACU,
  logError_ACU
} from '../../shared/utils';
import {
  resolveSqlWasmUrl_ACU
} from './sql-wasm-locator';

export interface ColumnInfo {
  cid: number;
  name: string;
  type: string;
  notnull: boolean;
  dflt_value: string | null;
  pk: boolean;
}

export interface QueryResult {
  columns: string[];
  values: SqlJsValueType[][];
}

export interface SqliteQueryOptions_ACU {
  suppressErrorLog?: boolean;
  readOnly?: boolean;
}

export interface MutationResult {
  changes: number;
}

export interface BatchResult<T = void> {
  totalChanges: number;
  finalizeResult?: T;
}

export class SqliteRuntimeUnavailableError_ACU extends Error {
  readonly cause?: unknown;
  constructor(message: string, cause?: unknown) {
    super(message);
    this.name = 'SqliteRuntimeUnavailableError_ACU';
    this.cause = cause;
  }
}

// 数据库实例隔离存放数据，SQLite 运行时可以共用，避免每次回放都解码和初始化引擎。
let sharedSqlJsRuntime_ACU: SqlJsStatic | null = null;
let sharedSqlJsInitPromise_ACU: Promise<SqlJsStatic> | null = null;

export function resetSqliteRuntimeCacheForTests_ACU(): void {
  sharedSqlJsRuntime_ACU = null;
  sharedSqlJsInitPromise_ACU = null;
}

export class SqliteEngine {
  private db: SqlJsDatabase | null = null;
  private sqlJs: SqlJsStatic | null = null;

  get isReady(): boolean {
    return this.db !== null;
  }

  private buildInitConfig_ACU(): Parameters<typeof initSqlJs>[0] {
    const config: Parameters<typeof initSqlJs>[0] = {
      locateFile: (file: string) => resolveSqlWasmUrl_ACU(file),
    };
    const inlineBase64 = (globalThis as any).__ACU_SQLITE_WASM_BASE64__;
    if (typeof inlineBase64 === 'string' && inlineBase64.length > 0) {
      try {
        config.wasmBinary = decodeInlineWasmBase64_ACU(inlineBase64);
        logDebug_ACU(`[SQLite引擎] 使用内联 wasmBinary (${config.wasmBinary.byteLength} bytes)`);
      } catch (e: any) {
        throw new SqliteRuntimeUnavailableError_ACU(
          `内联 wasm base64 解码失败: ${e?.message || String(e)}`,
          e,
        );
      }
      return config;
    }
    const engineName = String((globalThis as any).__ACU_SQLITE_ENGINE__ ?? '').toLowerCase();
    if (engineName === 'wasm') {
      throw new SqliteRuntimeUnavailableError_ACU(
        'wasm 引擎缺少内联 wasm（globalThis.__ACU_SQLITE_WASM_BASE64__ 未注入）。' +
        '单文件产物必须由构建期注入 base64 wasm；请检查 rollup replace 配置。',
      );
    }
    return config;
  }


  private async initializeRuntime(): Promise<SqlJsStatic> {
    if (this.sqlJs) return this.sqlJs;
    if (sharedSqlJsRuntime_ACU) {
      this.sqlJs = sharedSqlJsRuntime_ACU;
      return this.sqlJs;
    }

    if (typeof initSqlJs !== 'function') {
      throw new SqliteRuntimeUnavailableError_ACU(
        'sql.js 引擎未加载：initSqlJs 函数不存在。' +
        '请检查构建产物是否正确打包 sql-wasm.js 与内联 wasm（base64），' +
        '或 CDN 是否可达。'
      );
    }

    if (!sharedSqlJsInitPromise_ACU) {
      sharedSqlJsInitPromise_ACU = (async () => {
        try {
          logDebug_ACU('[SQLite引擎] 正在初始化 sql.js...');
          const runtime = await initSqlJs(this.buildInitConfig_ACU());
          logDebug_ACU('[SQLite引擎] sql.js 初始化成功');
          return runtime;
        } catch (e: any) {
          logError_ACU('[SQLite引擎] sql.js 初始化失败:', e?.message || String(e));
          throw new SqliteRuntimeUnavailableError_ACU(
            `sql.js 初始化失败: ${e?.message || String(e)}`,
            e,
          );
        }
      })();
    }

    const pending = sharedSqlJsInitPromise_ACU;
    try {
      const runtime = await pending;
      sharedSqlJsRuntime_ACU = runtime;
      this.sqlJs = runtime;
    } catch (error) {
      if (sharedSqlJsInitPromise_ACU === pending) sharedSqlJsInitPromise_ACU = null;
      throw error;
    }
    return this.sqlJs;
  }

  async init(): Promise<void> {
    this.dispose();

    this.sqlJs = await this.initializeRuntime();

    this.db = new this.sqlJs.Database();
    logDebug_ACU('[SQLite引擎] 内存数据库已创建');

    this.db.run('PRAGMA foreign_keys = ON;');
  }

  query(sql: string, params?: SqlJsBindParams, options: SqliteQueryOptions_ACU = {}): QueryResult {
    this._ensureDb();
    try {
      const results = options.readOnly === true ? this._execReadOnly(sql, params) : this.db!.exec(sql, params);
      if (results.length === 0) {
        return { columns: [], values: [] };
      }
      return {
        columns: results[0].columns,
        values: results[0].values,
      };
    } catch (e: any) {
      if (options.suppressErrorLog !== true) {
        const message = e?.message || String(e);
        if (/no such table/i.test(message)) {
          logDebug_ACU('[SQLite引擎] query 命中未建表（预期时序）:', sql.substring(0, 200), '| 错误:', message);
        }
      }
      throw e;
    }
  }

  private _execReadOnly(sql: string, params?: SqlJsBindParams): SqlJsQueryExecResult[] {
    const db = this.db!;
    const iterator = db.iterateStatements(sql);
    const first = iterator.next();
    if (!first.done) first.value.free();
    const second = first.done ? first : iterator.next();
    if (!second.done) {
      second.value.free();
      throw new Error('只读查询只允许单条语句');
    }
    const previous = Number(db.exec('PRAGMA query_only;')[0]?.values[0]?.[0] ?? 0);
    db.run('PRAGMA query_only = 1;');
    try {
      return db.exec(sql, params);
    } finally {
      db.run(`PRAGMA query_only = ${previous ? 1 : 0};`);
    }
  }

  run(sql: string, params?: SqlJsBindParams): MutationResult {
    this._ensureDb();
    try {
      this.db!.run(sql, params);
      return { changes: this.db!.getRowsModified() };
    } catch (e: any) {
      throw e;
    }
  }

  runBatch(statements: string[], paramsList?: (SqlJsBindParams | undefined)[]): BatchResult {
    this._ensureDb();
    if (statements.length === 0) return { totalChanges: 0 };
    logDebug_ACU(`[SQLite引擎] runBatch: 执行 ${statements.length} 条语句`);

    let totalChanges = 0;
    try {
      this.db!.run('BEGIN TRANSACTION;');
      for (let i = 0; i < statements.length; i++) {
        const stmt = statements[i].trim();
        if (!stmt) continue;
        try {
          this.db!.run(stmt, paramsList?.[i]);
          totalChanges += this.db!.getRowsModified();
        } catch (e: any) {
          try { this.db!.run('ROLLBACK;'); } catch (_) {  }
          const errMsg = e?.message || String(e);
          throw new Error(`第 ${i + 1} 条语句失败: ${stmt} → ${errMsg}`);
        }
      }
      this.db!.run('COMMIT;');
      logDebug_ACU(`[SQLite引擎] runBatch: 事务提交成功, 共影响 ${totalChanges} 行`);
      return { totalChanges };
    } catch (e: any) {
      if (e.message && e.message.startsWith('第 ')) throw e;
      try { this.db!.run('ROLLBACK;'); } catch (_) {  }
      throw e;
    }
  }

  runBatchWithFinalize<T>(
    statements: string[],
    paramsList: (SqlJsBindParams | undefined)[] | undefined,
    finalize: () => T,
  ): BatchResult<T> {
    this._ensureDb();
    if (statements.length === 0) {
      return { totalChanges: 0, finalizeResult: finalize() };
    }
    logDebug_ACU(`[SQLite引擎] runBatchWithFinalize: 执行 ${statements.length} 条语句`);

    let totalChanges = 0;
    try {
      this.db!.run('BEGIN TRANSACTION;');
      for (let i = 0; i < statements.length; i++) {
        const stmt = statements[i].trim();
        if (!stmt) continue;
        try {
          this.db!.run(stmt, paramsList?.[i]);
          totalChanges += this.db!.getRowsModified();
        } catch (e: any) {
          const errMsg = e?.message || String(e);
          const uniqueMatch = errMsg.match(/UNIQUE constraint failed:\s*(.+)/i);
          if (uniqueMatch) {
            const conflictedColumns = uniqueMatch[1].trim();
            throw new Error(
              `第 ${i + 1} 条语句失败: ${stmt} → ${errMsg}；` +
              `冲突来源：本批次前序语句或 seedRows reseed 与 AI INSERT 命中同一 UNIQUE 键（${conflictedColumns}）。` +
              `建议：检查是否重复初始化同一业务键；若为 AI 初始化请改为 UPDATE 既有行，若为系统 seed 请确认提交链 dataMode（replace/merge 不应 reseed）。`,
            );
          }
          throw new Error(`第 ${i + 1} 条语句失败: ${stmt} → ${errMsg}`);
        }
      }

      const finalizeResult = finalize();
      this.db!.run('COMMIT;');
      logDebug_ACU(`[SQLite引擎] runBatchWithFinalize: 事务提交成功, 共影响 ${totalChanges} 行`);
      return { totalChanges, finalizeResult };
    } catch (e: any) {
      try { this.db!.run('ROLLBACK;'); } catch (_) {  }
      throw e;
    }
  }

  getTableNames(): string[] {
    this._ensureDb();
    const result = this.query(
      "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_acu_%' ORDER BY name;"
    );
    return result.values.map(row => String(row[0]));
  }

  getAllTableNames(): string[] {
    this._ensureDb();
    const result = this.query(
      "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name;"
    );
    return result.values.map(row => String(row[0]));
  }

  getTableInfo(tableName: string): ColumnInfo[] {
    this._ensureDb();
    if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(tableName)) {
      throw new Error(`非法表名: ${tableName}`);
    }
    const result = this.query(`PRAGMA table_info(${tableName});`);
    return result.values.map(row => ({
      cid: Number(row[0]),
      name: String(row[1]),
      type: String(row[2]),
      notnull: row[3] === 1,
      dflt_value: row[4] != null ? String(row[4]) : null,
      pk: row[5] === 1,
    }));
  }

  getTableDDL(tableName: string): string | null {
    this._ensureDb();
    if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(tableName)) {
      throw new Error(`非法表名: ${tableName}`);
    }
    const result = this.query(
      "SELECT sql FROM sqlite_master WHERE type='table' AND name=?;",
      [tableName]
    );
    if (result.values.length === 0) return null;
    return String(result.values[0][0]);
  }

  dispose(): void {
    if (this.db) {
      logDebug_ACU('[SQLite引擎] 正在销毁数据库实例...');
      try { this.db.close(); } catch (_) {  }
      this.db = null;
    }
  }

  exportBinary(): Uint8Array {
    this._ensureDb();
    return this.db!.export();
  }

  async loadFromBinary(data: Uint8Array): Promise<void> {
    logDebug_ACU(`[SQLite引擎] 从二进制数据恢复数据库 (${data.byteLength} bytes)`);
    this.sqlJs = await this.initializeRuntime();
    const nextDb = new this.sqlJs.Database(data);
    try {
      nextDb.run('PRAGMA foreign_keys = ON;');
      nextDb.exec('SELECT count(*) FROM sqlite_master');
    } catch (error) {
      nextDb.close();
      throw error;
    }
    this.dispose();
    this.db = nextDb;
    logDebug_ACU('[SQLite引擎] 数据库恢复完成');
  }

  private _ensureDb(): void {
    if (!this.db) {
      throw new Error('SqliteEngine 未初始化，请先调用 init()');
    }
  }
}

function decodeInlineWasmBase64_ACU(base64: string): Uint8Array {
  const globalAtob = (globalThis as any).atob as ((input: string) => string) | undefined;
  if (typeof globalAtob === 'function') {
    const binary = globalAtob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  }
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const lookup = new Map<string, number>();
  for (let i = 0; i < chars.length; i++) lookup.set(chars[i], i);
  const clean = base64.replace(/=+$/, '');
  const bytes: number[] = [];
  for (let i = 0; i < clean.length; i += 4) {
    const a = lookup.get(clean[i]) ?? 0;
    const b = lookup.get(clean[i + 1]) ?? 0;
    const c = lookup.get(clean[i + 2]) ?? 0;
    const d = lookup.get(clean[i + 3]) ?? 0;
    bytes.push((a << 2) | (b >> 4));
    if (i + 2 < clean.length) bytes.push(((b & 15) << 4) | (c >> 2));
    if (i + 3 < clean.length) bytes.push(((c & 3) << 6) | d);
  }
  return new Uint8Array(bytes);
}

