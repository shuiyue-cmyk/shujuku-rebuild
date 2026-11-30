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

