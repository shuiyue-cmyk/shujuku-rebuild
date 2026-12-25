/**
 * infra/sqlite/schema-hydrator.ts — Deterministic `TableCatalog` <-> SQLite bridge.
 *
 * Pure catalog hydration and extraction without any chat-message or host coupling.
 * Stores catalog metadata in internal `_udb_catalog_meta` and `_udb_sheet_meta` tables.
 */

import type { ISqliteEngine, Logger, SqlCellValue } from '../../core/contracts';
import { NOOP_LOGGER } from '../../core/contracts';
import {
  mapSqlColumnIdentifiers,
  quoteSqlIdentifier,
  resolvePhysicalTableNames,
} from '../../core/sheet-identity';
import {
  downgradeRowIdPrimaryKeyForLegacyReplay,
  generateFallbackDDL,
  matchesDDLColumnHeader,
  parseDDLColumnComments,
  rebindCreateTableName,
} from '../../core/sql-ddl';
import { normalizeSqlStructure } from '../../core/sql-normalizer';
import { isSheetKey } from '../../core/table-model';
import type {
  SheetExportConfig,
  SheetSourceData,
  SheetUpdateConfig,
  TableCatalog,
  TableCellValue,
  TableMate,
  TableRow,
  TableSheet,
} from '../../core/table-model';

export const UDB_SHEET_META_TABLE = '_udb_sheet_meta';
export const UDB_CATALOG_META_TABLE = '_udb_catalog_meta';
const MATE_META_KEY = 'mate';

const CREATE_SHEET_META_SQL = `
CREATE TABLE IF NOT EXISTS ${UDB_SHEET_META_TABLE} (
  sheet_key TEXT PRIMARY KEY,
  uid TEXT NOT NULL,
  name TEXT NOT NULL,
  physical_table_name TEXT NOT NULL,
  order_no INTEGER NOT NULL,
  ddl TEXT,
  source_data_json TEXT NOT NULL,
  update_config_json TEXT NOT NULL,
  export_config_json TEXT NOT NULL,
  content_header_json TEXT NOT NULL,
  seed_rows_json TEXT,
  extra_json TEXT,
  row_order_json TEXT
);`.trim();

const SHEET_META_OPTIONAL_COLUMNS: readonly string[] = [
  'seed_rows_json',
  'extra_json',
  'row_order_json',
];

/** Column names present in the sheet-meta table (existing DBs may predate optional columns). */
function existingSheetMetaColumns(engine: ISqliteEngine): Set<string> {
  const result = engine.query(`PRAGMA table_info(${quoteSqlIdentifier(UDB_SHEET_META_TABLE)});`);
  return new Set(result.values.map(row => String(row[1] ?? '')));
}

/** Adds optional meta columns to pre-existing `_udb_sheet_meta` tables in place. */
function ensureSheetMetaColumns(engine: ISqliteEngine, present: ReadonlySet<string>): void {
  for (const column of SHEET_META_OPTIONAL_COLUMNS) {
    if (!present.has(column)) {
      engine.run(`ALTER TABLE ${quoteSqlIdentifier(UDB_SHEET_META_TABLE)} ADD COLUMN ${quoteSqlIdentifier(column)} TEXT;`);
    }
  }
}

const KNOWN_SHEET_META_KEYS: ReadonlySet<string> = new Set([
  'uid',
  'name',
  'sourceData',
  'content',
  'updateConfig',
  'exportConfig',
  'orderNo',
  'seedRows',
]);

function extractSheetExtraFields(sheet: TableSheet): Record<string, unknown> | null {
  const raw = sheet as unknown as Record<string, unknown>;
  const extra: Record<string, unknown> = {};
  let hasExtra = false;
  for (const key of Object.keys(raw)) {
    if (KNOWN_SHEET_META_KEYS.has(key)) continue;
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
    const value = raw[key];
    if (value === undefined) continue;
    extra[key] = value;
    hasExtra = true;
  }
  return hasExtra ? extra : null;
}

const CREATE_CATALOG_META_SQL = `
CREATE TABLE IF NOT EXISTS ${UDB_CATALOG_META_TABLE} (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL
);`.trim();

export interface HydrateOptions {
  /**
   * Downgrade leading `row_id INTEGER PRIMARY KEY [AUTOINCREMENT]` to `row_id INTEGER`
   * for legacy replay compatibility. Defaults to `false`.
   */
  readonly legacyReplayMode?: boolean;
  /**
   * Drop all existing non-sqlite tables before hydrating to guarantee a clean snapshot.
   * Defaults to `true`.
   */
  readonly clearExisting?: boolean;
  readonly logger?: Logger;
}

export interface HydratedSheetInfo {
  readonly sheetKey: string;
  readonly physicalTableName: string;
  readonly effectiveDdl: string;
  readonly usedFallbackDdl: boolean;
  readonly rowCount: number;
}

export interface HydrateResult {
  readonly sheets: readonly HydratedSheetInfo[];
  readonly physicalTableNames: ReadonlyMap<string, string>;
  readonly totalRowsInserted: number;
  readonly diagnostics: readonly string[];
}

interface ColumnPair {
  readonly headerIndex: number;
  readonly sqlName: string;
  readonly isRowId: boolean;
}

function toErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

function normalizeHeaderRow(sheet: TableSheet): TableRow {
  const firstRow = sheet.content[0];
  if (!Array.isArray(firstRow) || firstRow.length === 0) {
    return ['row_id'];
  }
  return firstRow.map(cell => (cell === undefined ? null : cell));
}

function isEmptyRowIdCell(value: TableCellValue | undefined): boolean {
  return value === null || value === undefined || (typeof value === 'string' && value.trim() === '');
}

/**
 * Legacy repairs applied to *copies* of a sheet's header+rows before INSERT
 * (port of baseline `d681465c` canonical-row-normalizer semantics):
 * - exact trailing `'auto_merged'` cell created by the old merge writer;
 * - orphan identity column (`row_id` header followed by an empty placeholder
 *   column with trailing values shifted one cell right);
 * - empty/duplicate `row_id` values renumbered to unused ids so PK inserts
 *   cannot collide and no business row is lost.
 */
export function repairSheetRowsForHydration(
  headersIn: readonly TableCellValue[],
  rowsIn: readonly (readonly TableCellValue[])[],
): { headers: TableRow; rows: TableRow[] } {
  const headers: TableRow = headersIn.map(cell => (cell === undefined ? null : cell));
  const rows: TableRow[] = rowsIn.map(row => row.map(cell => (cell === undefined ? null : cell)));

  for (const row of rows) {
    if (row.length === headers.length + 1 && row[row.length - 1] === 'auto_merged') {
      row.pop();
    }
  }

  const headerProbe = headers[0];
  const orphanCell = headers.length >= 2 ? headers[1] : undefined;
  if (
    headers.length >= 2 &&
    typeof headerProbe === 'string' &&
    headerProbe === 'row_id' &&
    (orphanCell === null || orphanCell === undefined || (typeof orphanCell === 'string' && orphanCell.trim() === ''))
  ) {
    const fullWidthRows = rows.filter(row => row.length === headers.length);
    const ambiguous = fullWidthRows.some(row => !isEmptyRowIdCell(row[1]) && !isEmptyRowIdCell(row[row.length - 1]));
    if (!ambiguous) {
      for (const row of fullWidthRows) {
        if (!isEmptyRowIdCell(row[1])) {
          row.pop();
        } else {
          row.splice(1, 1);
        }
      }
      headers.splice(1, 1);
    }
  }

  const usedIds = new Set<string>();
  let maxNumericId = 0;
  for (const row of rows) {
    if (isEmptyRowIdCell(row[0])) continue;
    const id = String(row[0]).trim();
    usedIds.add(id);
    if (/^\d+$/.test(id)) {
      maxNumericId = Math.max(maxNumericId, Number(id));
    }
  }
  let nextId = maxNumericId + 1;
  const allocateId = (): string => {
    while (usedIds.has(String(nextId))) {
      nextId += 1;
    }
    const assigned = String(nextId);
    usedIds.add(assigned);
    nextId += 1;
    return assigned;
  };
  const seenIds = new Set<string>();
  for (const row of rows) {
    if (isEmptyRowIdCell(row[0])) {
      const assigned = allocateId();
      row[0] = /^\d+$/.test(assigned) ? Number(assigned) : assigned;
      seenIds.add(assigned);
      continue;
    }
    const id = String(row[0]).trim();
    if (seenIds.has(id)) {
      const assigned = allocateId();
      row[0] = /^\d+$/.test(assigned) ? Number(assigned) : assigned;
      seenIds.add(assigned);
    } else {
      seenIds.add(id);
      row[0] = id;
    }
  }

  return { headers, rows };
}

interface EngineRunMany {
  runMany(sql: string, paramsList: readonly (readonly SqlCellValue[])[]): number;
}

function hasRunMany(engine: ISqliteEngine): engine is ISqliteEngine & EngineRunMany {
  return typeof (engine as { runMany?: unknown }).runMany === 'function';
}

function normalizeCellForSql(value: TableCellValue | undefined, isRowId: boolean): SqlCellValue {
  if (value === null || value === undefined) {
    return null;
  }
  if (isRowId) {
    if (typeof value === 'number') {
      return Number.isFinite(value) ? value : null;
    }
    const trimmed = String(value).trim();
    if (!trimmed) return null;
    if (/^-?\d+$/.test(trimmed)) {
      return Number(trimmed);
    }
    return trimmed;
  }
  return value;
}

function sqlValueToTableCell(value: SqlCellValue | undefined): TableCellValue {
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value === 'string' || typeof value === 'number') {
    return value;
  }
  // Uint8Array fallback: decode UTF-8 string cleanly.
  if (typeof TextDecoder === 'function') {
    return new TextDecoder('utf-8', { fatal: false }).decode(value);
  }
  return Array.from(value, b => b.toString(16).padStart(2, '0')).join('');
}

function isRowIdHeader(header: TableCellValue | undefined, index: number): boolean {
  if (index !== 0) return false;
  if (header === null || header === undefined) return true;
  const text = String(header).trim().toLowerCase();
  return text === 'row_id' || text === '行号';
}

/**
 * Aligns sheet header positions with actual SQLite physical column names.
 * Prefers exact DDL comment/name matching, then deterministic identifier mapping,
 * then positional alignment for any remaining unmapped columns.
 */
function resolveColumnPairs(
  headers: readonly (string | number | null)[],
  physicalColumns: readonly string[],
  ddl?: string,
): ColumnPair[] {
  const comments = ddl ? parseDDLColumnComments(ddl) : new Map<string, string>();
  const physicalLower = new Map<string, string>();
  for (const col of physicalColumns) {
    physicalLower.set(col.toLowerCase(), col);
  }

  const usedSql = new Set<string>();
  const pairs: ColumnPair[] = [];
  const mappedHeaderIndices = new Set<number>();

  // Pass 1: Match via explicit DDL comments or exact column names.
  for (let i = 0; i < headers.length; i += 1) {
    const header = headers[i];
    const headerText = header === null || header === undefined ? '' : String(header).trim();

    if (isRowIdHeader(header, i)) {
      const rowIdCol = physicalLower.get('row_id');
      if (rowIdCol && !usedSql.has(rowIdCol)) {
        usedSql.add(rowIdCol);
        mappedHeaderIndices.add(i);
        pairs.push({ headerIndex: i, sqlName: rowIdCol, isRowId: true });
        continue;
      }
    }

    if (!headerText) continue;

    for (const col of physicalColumns) {
      if (usedSql.has(col)) continue;
      const comment = comments.get(col) ?? null;
      if (matchesDDLColumnHeader(col, comment, headerText)) {
        usedSql.add(col);
        mappedHeaderIndices.add(i);
        pairs.push({ headerIndex: i, sqlName: col, isRowId: col.toLowerCase() === 'row_id' });
        break;
      }
    }
  }

  // Pass 2: Match remaining headers via deterministic vnext identifier mapping (fallback DDL).
  if (mappedHeaderIndices.size < headers.length) {
    const { mappings } = mapSqlColumnIdentifiers(headers);
    for (const mapping of mappings) {
      if (mappedHeaderIndices.has(mapping.index)) continue;
      const matched = physicalLower.get(mapping.sqlName.toLowerCase());
      if (matched && !usedSql.has(matched)) {
        usedSql.add(matched);
        mappedHeaderIndices.add(mapping.index);
        pairs.push({
          headerIndex: mapping.index,
          sqlName: matched,
          isRowId: mapping.isRowId || matched.toLowerCase() === 'row_id',
        });
      }
    }
  }

  // Pass 3: Positional alignment when counts align cleanly.
  if (mappedHeaderIndices.size < headers.length) {
    for (let i = 0; i < headers.length; i += 1) {
      if (mappedHeaderIndices.has(i)) continue;
      const candidate = physicalColumns[i];
      if (candidate && !usedSql.has(candidate)) {
        usedSql.add(candidate);
        mappedHeaderIndices.add(i);
        pairs.push({
          headerIndex: i,
          sqlName: candidate,
          isRowId: i === 0 && candidate.toLowerCase() === 'row_id',
        });
      }
    }
  }

  return pairs;
}

function buildEffectiveSheetDdl(
  sheetKey: string,
  sheet: TableSheet,
  physicalTableName: string,
  headers: readonly TableCellValue[],
  legacyReplayMode: boolean,
  diagnostics: string[],
): { ddl: string; usedFallback: boolean } {
  const rawDdl = sheet.sourceData.ddl?.trim();
  let effectiveDdl: string;
  let usedFallback = false;

  if (rawDdl) {
    try {
      const normalized = normalizeSqlStructure(rawDdl);
      effectiveDdl = rebindCreateTableName(normalized, physicalTableName);
    } catch (error) {
      diagnostics.push(
        `Sheet ${sheetKey} (${sheet.name}): failed to rebind explicit DDL (${toErrorMessage(error)}); using fallback DDL.`,
      );
      effectiveDdl = generateFallbackDDL(physicalTableName, headers, sheet.name);
      usedFallback = true;
    }
  } else {
    effectiveDdl = generateFallbackDDL(physicalTableName, headers, sheet.name);
    usedFallback = true;
  }

  if (legacyReplayMode) {
    effectiveDdl = downgradeRowIdPrimaryKeyForLegacyReplay(effectiveDdl);
  }

  return { ddl: effectiveDdl, usedFallback };
}

function extractSheetEntries(catalog: TableCatalog): Array<[string, TableSheet]> {
  const entries: Array<[string, TableSheet]> = [];
  for (const key of Object.keys(catalog)) {
    if (!isSheetKey(key)) continue;
    const value = catalog[key];
    if (value && typeof value === 'object' && 'content' in value) {
      entries.push([key, value as TableSheet]);
    }
  }
  entries.sort((a, b) => {
    const orderDiff = (a[1].orderNo ?? 0) - (b[1].orderNo ?? 0);
    if (orderDiff !== 0) return orderDiff;
    return a[0].localeCompare(b[0]);
  });
  return entries;
}

/**
 * Hydrates a complete `TableCatalog` into an open `ISqliteEngine` inside a single transaction.
 * Fails loudly with `PhysicalTableNameCollisionError` if any sheets collide on physical name.
 */
export function hydrateCatalogToSqlite(
  engine: ISqliteEngine,
  catalog: TableCatalog,
  options: HydrateOptions = {},
): HydrateResult {
  const logger = options.logger ?? NOOP_LOGGER;
  const clearExisting = options.clearExisting !== false;
  const legacyReplayMode = options.legacyReplayMode === true;

  // Fail loudly on any collision BEFORE mutating the database.
  const physicalTableNames = resolvePhysicalTableNames(catalog);
  const sheetEntries = extractSheetEntries(catalog);
  const diagnostics: string[] = [];
  const hydratedSheets: HydratedSheetInfo[] = [];
  let totalRowsInserted = 0;

  engine.transaction(() => {
    if (clearExisting) {
      const existingTables = engine.getTableNames(true);
      for (const tableName of existingTables) {
        engine.run(`DROP TABLE IF EXISTS ${quoteSqlIdentifier(tableName)};`);
      }
    }

    engine.run(CREATE_SHEET_META_SQL);
    engine.run(CREATE_CATALOG_META_SQL);
    ensureSheetMetaColumns(engine, existingSheetMetaColumns(engine));

    if (!clearExisting) {
      engine.run(`DELETE FROM ${UDB_SHEET_META_TABLE};`);
      engine.run(`DELETE FROM ${UDB_CATALOG_META_TABLE};`);
    }

    engine.run(
      `INSERT OR REPLACE INTO ${UDB_CATALOG_META_TABLE} (key, value_json) VALUES (?, ?);`,
      [MATE_META_KEY, JSON.stringify(catalog.mate)],
    );

    for (const [sheetKey, sheet] of sheetEntries) {
      const physicalTableName = physicalTableNames.get(sheetKey);
      if (!physicalTableName) {
        throw new Error(`Missing resolved physical table name for sheet: ${sheetKey}`);
      }

      const rawHeaders = normalizeHeaderRow(sheet);
      const { headers, rows: dataRows } = repairSheetRowsForHydration(rawHeaders, sheet.content.slice(1));
      const { ddl: effectiveDdl, usedFallback } = buildEffectiveSheetDdl(
        sheetKey,
        sheet,
        physicalTableName,
        headers,
        legacyReplayMode,
        diagnostics,
      );

      if (!clearExisting) {
        engine.run(`DROP TABLE IF EXISTS ${quoteSqlIdentifier(physicalTableName)};`);
      }
      engine.run(effectiveDdl);

      const physicalColumns = engine.getTableColumns(physicalTableName).map(c => c.name);
      const columnPairs = resolveColumnPairs(headers, physicalColumns, effectiveDdl);

      let rowCount = 0;
      if (dataRows.length > 0 && columnPairs.length > 0) {
        const quotedCols = columnPairs.map(pair => quoteSqlIdentifier(pair.sqlName)).join(', ');
        const placeholders = columnPairs.map(() => '?').join(', ');
        const insertSql = `INSERT INTO ${quoteSqlIdentifier(physicalTableName)} (${quotedCols}) VALUES (${placeholders});`;
        const paramsList = dataRows.map(row =>
          columnPairs.map(pair => normalizeCellForSql(row[pair.headerIndex], pair.isRowId)),
        );
        if (hasRunMany(engine)) {
          rowCount = engine.runMany(insertSql, paramsList);
        } else {
          for (const params of paramsList) {
            engine.run(insertSql, params);
            rowCount += 1;
          }
        }
      }

      totalRowsInserted += rowCount;
      hydratedSheets.push({
        sheetKey,
        physicalTableName,
        effectiveDdl,
        usedFallbackDdl: usedFallback,
        rowCount,
      });

      const originalDdl = sheet.sourceData.ddl ?? null;
      const rowOrderIds = dataRows.map(row => {
        const id = row[0];
        return id === null || id === undefined ? '' : String(id).trim();
      });
      engine.run(
        `INSERT INTO ${UDB_SHEET_META_TABLE} (
          sheet_key,
          uid,
          name,
          physical_table_name,
          order_no,
          ddl,
          source_data_json,
          update_config_json,
          export_config_json,
          content_header_json,
          seed_rows_json,
          extra_json,
          row_order_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);`,
        [
          sheetKey,
          sheet.uid,
          sheet.name,
          physicalTableName,
          sheet.orderNo,
          originalDdl,
          JSON.stringify(sheet.sourceData),
          JSON.stringify(sheet.updateConfig),
          JSON.stringify(sheet.exportConfig),
          JSON.stringify(headers),
          sheet.seedRows !== undefined ? JSON.stringify(sheet.seedRows) : null,
          JSON.stringify(extractSheetExtraFields(sheet)),
          JSON.stringify(rowOrderIds),
        ],
      );
    }
  });

  logger.debug(
    `[SQLite] Hydrated ${hydratedSheets.length} sheet(s), ${totalRowsInserted} row(s).`,
  );

  return {
    sheets: hydratedSheets,
    physicalTableNames,
    totalRowsInserted,
    diagnostics,
  };
}

/**
 * Queries all rows from a physical SQLite table and maps them back to the
 * sheet's header column order (preserving `row_id` at column 0 when present).
 */
export function querySheetRows(
  engine: ISqliteEngine,
  physicalTableName: string,
  headers: readonly (string | number | null)[],
  ddl?: string,
): TableRow[] {
  const columns = engine.getTableColumns(physicalTableName).map(c => c.name);
  if (columns.length === 0) {
    return [];
  }

  const hasRowId = columns.some(col => col.toLowerCase() === 'row_id');
  const orderClause = hasRowId ? ` ORDER BY ${quoteSqlIdentifier('row_id')} ASC` : '';
  const result = engine.query(`SELECT * FROM ${quoteSqlIdentifier(physicalTableName)}${orderClause};`);
  if (result.values.length === 0) {
    return [];
  }

  const resultColumnIndex = new Map<string, number>();
  result.columns.forEach((col, idx) => {
    resultColumnIndex.set(col, idx);
    resultColumnIndex.set(col.toLowerCase(), idx);
  });

  const pairs = resolveColumnPairs(headers, result.columns, ddl);
  const pairByHeaderIndex = new Map<number, number>();
  for (const pair of pairs) {
    const colIdx = resultColumnIndex.get(pair.sqlName) ?? resultColumnIndex.get(pair.sqlName.toLowerCase());
    if (colIdx !== undefined) {
      pairByHeaderIndex.set(pair.headerIndex, colIdx);
    }
  }

  const width = headers.length;
  return result.values.map(rawRow => {
    const row: TableRow = new Array<TableCellValue>(width).fill(null);
    for (let headerIdx = 0; headerIdx < width; headerIdx += 1) {
      const colIdx = pairByHeaderIndex.get(headerIdx);
      if (colIdx !== undefined) {
        row[headerIdx] = sqlValueToTableCell(rawRow[colIdx]);
      }
    }
    return row;
  });
}

/** Reorders extracted rows to the catalog order recorded at hydration time. */
function restoreRowOrder(rows: TableRow[], rowOrderRaw: SqlCellValue | undefined): TableRow[] {
  if (typeof rowOrderRaw !== 'string' || !rowOrderRaw.trim() || rows.length === 0) {
    return rows;
  }
  let order: unknown;
  try {
    order = JSON.parse(rowOrderRaw);
  } catch {
    return rows;
  }
  if (!Array.isArray(order)) return rows;

  const buckets = new Map<string, TableRow[]>();
  for (const row of rows) {
    const id = row[0] === null || row[0] === undefined ? '' : String(row[0]).trim();
    const bucket = buckets.get(id);
    if (bucket) {
      bucket.push(row);
    } else {
      buckets.set(id, [row]);
    }
  }

  const reordered: TableRow[] = [];
  for (const rawId of order) {
    const bucket = buckets.get(String(rawId).trim());
    const nextRow = bucket?.shift();
    if (nextRow) {
      reordered.push(nextRow);
    }
  }
  const placed = new Set<TableRow>(reordered);
  for (const row of rows) {
    if (!placed.has(row)) {
      reordered.push(row);
    }
  }
  return reordered.length === rows.length ? reordered : rows;
}

function parseJsonField<T>(raw: SqlCellValue | undefined, label: string): T {
  if (typeof raw !== 'string') {
    throw new Error(`Invalid SQLite metadata field "${label}": expected JSON string.`);
  }
  return JSON.parse(raw) as T;
}

/**
 * Reconstructs a complete `TableCatalog` from an initialized SQLite database
 * previously hydrated via `hydrateCatalogToSqlite`.
 */
export function extractCatalogFromSqlite(engine: ISqliteEngine): TableCatalog {
  if (!engine.tableExists(UDB_CATALOG_META_TABLE) || !engine.tableExists(UDB_SHEET_META_TABLE)) {
    throw new Error('SQLite database is missing UnbirthDB catalog metadata tables.');
  }

  const mateResult = engine.query(
    `SELECT value_json FROM ${UDB_CATALOG_META_TABLE} WHERE key = ? LIMIT 1;`,
    [MATE_META_KEY],
  );
  const mateRow = mateResult.values[0];
  if (!mateRow) {
    throw new Error('SQLite database is missing catalog "mate" metadata entry.');
  }

  const mate = parseJsonField<TableMate>(mateRow[0], 'mate');
  const catalog: TableCatalog = { mate };

  const presentColumns = existingSheetMetaColumns(engine);
  const optionalSelect = SHEET_META_OPTIONAL_COLUMNS
    .map(column => (presentColumns.has(column) ? column : `NULL AS ${column}`))
    .join(',\n      ');
  const metaResult = engine.query(
    `SELECT
      sheet_key,
      uid,
      name,
      physical_table_name,
      order_no,
      ddl,
      source_data_json,
      update_config_json,
      export_config_json,
      content_header_json,
      ${optionalSelect}
    FROM ${UDB_SHEET_META_TABLE}
    ORDER BY order_no ASC, sheet_key ASC;`,
  );

  for (const row of metaResult.values) {
    const sheetKey = String(row[0] ?? '');
    const uid = String(row[1] ?? '');
    const name = String(row[2] ?? '');
    const physicalTableName = String(row[3] ?? '');
    const orderNo = Number(row[4] ?? 0);
    const rawDdl = typeof row[5] === 'string' && row[5].trim() ? row[5] : undefined;

    const sourceData = parseJsonField<SheetSourceData>(row[6], `${sheetKey}.source_data_json`);
    if (rawDdl !== undefined) {
      sourceData.ddl = rawDdl;
    }

    const updateConfig = parseJsonField<SheetUpdateConfig>(row[7], `${sheetKey}.update_config_json`);
    const exportConfig = parseJsonField<SheetExportConfig>(row[8], `${sheetKey}.export_config_json`);
    const headerRow = parseJsonField<TableRow>(row[9], `${sheetKey}.content_header_json`);

    let effectiveDdl: string | undefined;
    if (rawDdl) {
      try {
        effectiveDdl = rebindCreateTableName(normalizeSqlStructure(rawDdl), physicalTableName);
      } catch {
        effectiveDdl = rawDdl;
      }
    }

    const queriedRows = querySheetRows(engine, physicalTableName, headerRow, effectiveDdl);
    const dataRows = restoreRowOrder(queriedRows, row[12]);
    const sheet: TableSheet = {
      uid,
      name,
      sourceData,
      content: [headerRow.slice(), ...dataRows],
      updateConfig,
      exportConfig,
      orderNo,
    };

    const seedRowsRaw = row[10];
    if (typeof seedRowsRaw === 'string' && seedRowsRaw.trim()) {
      try {
        const parsedSeedRows: unknown = JSON.parse(seedRowsRaw);
        if (Array.isArray(parsedSeedRows)) {
          sheet.seedRows = parsedSeedRows as TableRow[];
        }
      } catch {
        // Corrupt seed metadata must not break catalog extraction.
      }
    }

    const extraRaw = row[11];
    if (typeof extraRaw === 'string' && extraRaw.trim()) {
      try {
        const parsedExtra: unknown = JSON.parse(extraRaw);
        if (parsedExtra !== null && typeof parsedExtra === 'object' && !Array.isArray(parsedExtra)) {
          const target = sheet as unknown as Record<string, unknown>;
          for (const key of Object.keys(parsedExtra as Record<string, unknown>)) {
            if (KNOWN_SHEET_META_KEYS.has(key)) continue;
            if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
            target[key] = (parsedExtra as Record<string, unknown>)[key];
          }
        }
      } catch {
        // Corrupt extra metadata must not break catalog extraction.
      }
    }

    catalog[sheetKey] = sheet;
  }

  return catalog;
}
