/**
 * infra/sqlite/index.ts — Public barrel for SQLite infrastructure modules.
 */

export {
  clearCachedGlobalInlineWasmForTests,
  decodeGlobalInlineWasmBinary,
  decodeInlineWasmBase64,
  decodeInlineWasmBinary,
  resolveSqlWasmUrl,
} from './wasm-locator';
export type {
  DecodeInlineWasmOptions,
  WasmLocationLike,
  WasmLocatorOptions,
} from './wasm-locator';

export {
  ReadOnlySqlError,
  SqliteEngine,
  SqliteRuntimeUnavailableError,
} from './sqlite-engine';
export type { SqliteEngineOptions } from './sqlite-engine';

export {
  UDB_CATALOG_META_TABLE,
  UDB_SHEET_META_TABLE,
  extractCatalogFromSqlite,
  hydrateCatalogToSqlite,
  querySheetRows,
  repairSheetRowsForHydration,
} from './schema-hydrator';
export type {
  HydrateOptions,
  HydrateResult,
  HydratedSheetInfo,
} from './schema-hydrator';
