/**
 * infra/sqlite/sql-js-types.d.ts — Ambient types for sql.js engine imports.
 *
 * Keeps `tsconfig.vnext.json` self-contained without depending on legacy `@types/sql-js`,
 * while remaining structurally compatible with `tsconfig.json` interface merging.
 */

interface SqlJsInitConfig {
  locateFile?: (filename: string) => string;
  wasmBinary?: Uint8Array;
}

declare global {
  // Injected at Rollup bundle time via @rollup/plugin-replace for single-file distribution.
  var __ACU_SQLITE_WASM_BASE64__: string | undefined;
}

interface SqlJsQueryExecResult {
  columns: string[];
  values: (string | number | Uint8Array | null)[][];
}

interface SqlJsStatement {
  bind(params?: (string | number | Uint8Array | null)[] | Record<string, string | number | Uint8Array | null>): boolean;
  step(): boolean;
  get(params?: (string | number | Uint8Array | null)[] | Record<string, string | number | Uint8Array | null>): (string | number | Uint8Array | null)[];
  getAsObject(params?: (string | number | Uint8Array | null)[] | Record<string, string | number | Uint8Array | null>): Record<string, string | number | Uint8Array | null>;
  getColumnNames(): string[];
  run(params?: (string | number | Uint8Array | null)[] | Record<string, string | number | Uint8Array | null>): void;
  reset(): void;
  free(): boolean;
  freemem(): void;
}

interface SqlJsStatementIterator {
  next(): { done: true; value: undefined } | { done: false; value: SqlJsStatement };
  getRemainingSQL(): string;
}

interface SqlJsDatabase {
  exec(
    sql: string,
    params?: (string | number | Uint8Array | null)[] | Record<string, string | number | Uint8Array | null>,
  ): SqlJsQueryExecResult[];
  run(
    sql: string,
    params?: (string | number | Uint8Array | null)[] | Record<string, string | number | Uint8Array | null>,
  ): SqlJsDatabase;
  prepare(sql: string): SqlJsStatement;
  iterateStatements(sql: string): SqlJsStatementIterator;
  getRowsModified(): number;
  export(): Uint8Array;
  close(): void;
}

interface SqlJsStatic {
  Database: new (data?: ArrayLike<number> | Buffer | null) => SqlJsDatabase;
}

declare module 'sql.js/dist/sql-wasm.js' {
  interface SqlJsConfig {
    wasmBinary?: Uint8Array;
    locateFile?: (file: string) => string;
  }
  function initSqlJs(config?: SqlJsConfig): Promise<SqlJsStatic>;
  export default initSqlJs;
}

declare module 'sql.js/dist/sql-asm-memory-growth.js' {
  interface SqlJsConfig {
    wasmBinary?: Uint8Array;
    locateFile?: (file: string) => string;
  }
  function initSqlJs(config?: SqlJsConfig): Promise<SqlJsStatic>;
  export default initSqlJs;
}

declare module '__ACU_SQLITE_ENGINE_IMPORT__' {
  interface SqlJsConfig {
    wasmBinary?: Uint8Array;
    locateFile?: (file: string) => string;
  }
  function initSqlJs(config?: SqlJsConfig): Promise<SqlJsStatic>;
  export default initSqlJs;
}
