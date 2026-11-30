
interface SqlJsInitConfig {
  locateFile?: (filename: string) => string;
  wasmBinary?: Uint8Array;
}

interface SqlJsStatic {
  Database: new (data?: ArrayLike<number> | Buffer | null) => SqlJsDatabase;
}

interface SqlJsQueryExecResult {
  columns: string[];
  values: SqlJsValueType[][];
}

interface SqlJsColumnInfo {
  cid: number;
  name: string;
  type: string;
  notnull: number;
  dflt_value: SqlJsValueType;
  pk: number;
}

type SqlJsValueType = string | number | Uint8Array | null;

type SqlJsBindParams = SqlJsValueType[] | Record<string, SqlJsValueType>;

interface SqlJsDatabase {
  exec(sql: string, params?: SqlJsBindParams): SqlJsQueryExecResult[];

  run(sql: string, params?: SqlJsBindParams): SqlJsDatabase;

  prepare(sql: string): SqlJsStatement;

  iterateStatements(sql: string): SqlJsStatementIterator;

  each(sql: string, callback: (row: Record<string, SqlJsValueType>) => void, done?: () => void): SqlJsDatabase;
  each(sql: string, params: SqlJsBindParams, callback: (row: Record<string, SqlJsValueType>) => void, done?: () => void): SqlJsDatabase;

  getRowsModified(): number;

  export(): Uint8Array;

  close(): void;

  create_function(name: string, func: (...args: SqlJsValueType[]) => SqlJsValueType): void;
}

interface SqlJsStatementIterator {
  next(): { done: true; value: undefined } | { done: false; value: SqlJsStatement };
  getRemainingSQL(): string;
}

interface SqlJsStatement {
  bind(params?: SqlJsBindParams): boolean;

  step(): boolean;

  get(params?: SqlJsBindParams): SqlJsValueType[];

  getAsObject(params?: SqlJsBindParams): Record<string, SqlJsValueType>;

  getColumnNames(): string[];

  run(params?: SqlJsBindParams): void;

  reset(): void;

  free(): boolean;

  freemem(): void;
}

declare function initSqlJs(config?: SqlJsInitConfig): Promise<SqlJsStatic>;

declare module 'sql.js/dist/sql-asm-memory-growth.js' {
  export default initSqlJs;
}

declare module 'sql.js/dist/sql-asm.js' {
  export default initSqlJs;
}

declare module 'sql.js' {
  export default initSqlJs;
}
