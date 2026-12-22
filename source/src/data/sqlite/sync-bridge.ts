/**
 * JSON table database <-> in-memory SQLite projection bridge.
 *
 * The table JSON stays authoritative: load rebuilds the SQLite workspace from
 * scratch inside one transaction, export reconstructs the canonical database
 * from the template metadata plus the SQLite rows, and SQL mutations run
 * atomically inside a transaction so any SQL error rolls the workspace back.
 */
import {
  SQL_SHEET_META_TABLE,
  SQL_SQLITE_TABLE_PREFIX,
  SQL_SYSTEM_TABLE_PREFIX,
} from '../../core/constants';
import {
  getTableSheets,
  isTableSheet,
  type SheetExportConfig,
  type SheetSourceData,
  type SheetUpdateConfig,
  type SqlValue,
  type TableDatabase,
  type TableMate,
  type TableRow,
  type TableSheet,
  type TableSqlBindValue,
} from '../../core/types/table';
import { deepClone, safeJsonParse } from '../../core/utils/json';
import { logWarn } from '../../core/utils/logger';
import { quoteSqlIdent } from '../../core/utils/sql-utils';
import {
  buildSheetMapping,
  buildSheetMappings,
  mapRowToSqlValues,
  mapSqlRowToTableRow,
  type SheetSqlMapping,
} from './schema-mapper';
import {
  extractMutationTableNames,
  mapTableNamesToSheetKeys,
  normalizeAiSql,
} from './sql-normalizer';

/** Minimal SQLite executor contract consumed by the sync bridge. */
export interface SqliteExecutorLike {
  exec(sql: string, params?: TableSqlBindValue[]): void;
  query(sql: string, params?: TableSqlBindValue[]): { columns: string[]; values: SqlValue[][] };
  transaction<T>(fn: () => T): T;
  listTables(): string[];
}

export interface ApplySqlMutationsOptions {
  /** Enforce restricted DML safety through `validateRestrictedSqlDml` (default true). */
  validateDml?: boolean;
  allowSchemaStatements?: boolean;
  /** Mappings from a previous load; when omitted the database is reloaded before applying. */
  mappings?: readonly SheetSqlMapping[];
  /** Force reloading the projection even when mappings are supplied. */
  reload?: boolean;
}

export interface SqlMutationApplyResult {
  database: TableDatabase;
  affectedSheetKeys: string[];
  statements: string[];
}

const META_TABLE_DDL = `CREATE TABLE IF NOT EXISTS ${quoteSqlIdent(SQL_SHEET_META_TABLE)} (
  sheet_key TEXT PRIMARY KEY,
  uid TEXT NOT NULL,
  name TEXT NOT NULL,
  order_no INTEGER DEFAULT 0,
  source_data_json TEXT,
  update_config_json TEXT,
  export_config_json TEXT,
  physical_table_name TEXT
);`;

const INSERT_META_SQL = `INSERT OR REPLACE INTO ${quoteSqlIdent(SQL_SHEET_META_TABLE)} (sheet_key, uid, name, order_no, source_data_json, update_config_json, export_config_json, physical_table_name) VALUES (?, ?, ?, ?, ?, ?, ?, ?);`;

export function isUserTableName(name: string): boolean {
  const lower = String(name ?? '').trim().toLowerCase();
  if (!lower) return false;
  return !lower.startsWith(SQL_SYSTEM_TABLE_PREFIX) && !lower.startsWith(SQL_SQLITE_TABLE_PREFIX);
}

export function listUserTables(engine: SqliteExecutorLike): string[] {
  return (engine.listTables() || []).map(name => String(name)).filter(isUserTableName);
}

function withForeignKeysDisabled<T>(engine: SqliteExecutorLike, fn: () => T): T {
  let wasEnabled = false;
  try {
    const result = engine.query('PRAGMA foreign_keys;');
    wasEnabled = Number(result?.values?.[0]?.[0]) === 1;
  } catch {
    wasEnabled = false;
  }
  if (!wasEnabled) return fn();
  try {
    engine.exec('PRAGMA foreign_keys = OFF;');
  } catch {
    return fn();
  }
  try {
    return fn();
  } finally {
    try {
      engine.exec('PRAGMA foreign_keys = ON;');
    } catch {
      // Restoring the pragma is best-effort; the caller owns the engine lifetime.
    }
  }
}

function buildRowValues(sheet: TableSheet, mapping: SheetSqlMapping): TableSqlBindValue[][] {
  const content = Array.isArray(sheet.content) ? sheet.content : [];
  const rows: TableSqlBindValue[][] = [];
  for (let index = 1; index < content.length; index += 1) {
    const row = content[index];
    if (!Array.isArray(row)) continue;
    rows.push(mapRowToSqlValues(row as TableRow, mapping, { rowNumber: index }));
  }
  return rows;
}

export function loadDatabaseIntoSqlite(engine: SqliteExecutorLike, database: TableDatabase): SheetSqlMapping[] {
  const entries = getTableSheets(database);
  const sheetByKey = new Map(entries.map(entry => [entry.sheetKey, entry.sheet]));
  const mappings = buildSheetMappings(database);
  // Fail closed on header/row mapping problems before touching the engine.
  const preparedRows = mappings.map(mapping => buildRowValues(sheetByKey.get(mapping.sheetKey) as TableSheet, mapping));

  return withForeignKeysDisabled(engine, () => engine.transaction(() => {
    for (const tableName of listUserTables(engine)) {
      engine.exec(`DROP TABLE IF EXISTS ${quoteSqlIdent(tableName)};`);
    }
    engine.exec(`DROP TABLE IF EXISTS ${quoteSqlIdent(SQL_SHEET_META_TABLE)};`);
    engine.exec(META_TABLE_DDL);

    const effectiveMappings: SheetSqlMapping[] = [];
    mappings.forEach((initialMapping, index) => {
      const { sheetKey } = initialMapping;
      const sheet = sheetByKey.get(sheetKey) as TableSheet;
      let mapping = initialMapping;
      let dataRows = preparedRows[index];

      try {
        engine.exec(mapping.ddl);
      } catch (error) {
        // Runtime DDL fallback applies only to the CREATE TABLE statement; row,
        // constraint and mapping errors below are never hidden.
        if (mapping.ddlSource !== 'authored') throw error;
        const fallback = buildSheetMapping(sheet, { sheetKey, tableName: mapping.tableName, forceFallbackDdl: true });
        engine.exec(fallback.ddl);
        logWarn(`[SyncBridge] 显式 DDL 无法执行，已回退通用表结构: ${sheetKey} (${sheet.name})`);
        mapping = fallback;
        dataRows = buildRowValues(sheet, mapping);
      }

      const columnList = mapping.columns.map(column => quoteSqlIdent(column.sqlName)).join(', ');
      const placeholders = mapping.columns.map(() => '?').join(', ');
      const insertRowSql = `INSERT INTO ${quoteSqlIdent(mapping.tableName)} (${columnList}) VALUES (${placeholders});`;
      for (const values of dataRows) engine.exec(insertRowSql, values);

      engine.exec(INSERT_META_SQL, [
        sheetKey,
        mapping.uid || sheetKey,
        mapping.name || sheetKey,
        Number.isFinite(sheet.orderNo) ? sheet.orderNo : 0,
        JSON.stringify(sheet.sourceData ?? {}),
        JSON.stringify(sheet.updateConfig ?? {}),
        JSON.stringify(sheet.exportConfig ?? {}),
        mapping.tableName,
      ]);
      effectiveMappings.push(mapping);
    });
    return effectiveMappings;
  }));
}

interface StoredSheetMeta {
  sheetKey: string;
  uid: string;
  name: string;
  orderNo: number;
  sourceData: unknown;
  updateConfig: unknown;
  exportConfig: unknown;
  physicalTableName?: string;
}

function readSheetMeta(engine: SqliteExecutorLike): Map<string, StoredSheetMeta> {
  const metaByKey = new Map<string, StoredSheetMeta>();
  try {
    const result = engine.query(`SELECT * FROM ${quoteSqlIdent(SQL_SHEET_META_TABLE)};`);
    const columnIndex = new Map((result.columns || []).map((name, index) => [String(name).toLowerCase(), index]));
    const valueAt = (row: SqlValue[], column: string): SqlValue => {
      const index = columnIndex.get(column);
      return index === undefined ? null : row[index];
    };
    const parseJsonObject = (raw: unknown): Record<string, unknown> => {
      if (raw === null || raw === undefined) return {};
      const text = String(raw);
      if (!text) return {};
      const parsed = safeJsonParse<unknown>(text, null);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
    };
    for (const row of result.values || []) {
      const sheetKey = valueAt(row, 'sheet_key');
      if (sheetKey === null || sheetKey === undefined) continue;
      const key = String(sheetKey);
      const physical = valueAt(row, 'physical_table_name');
      metaByKey.set(key, {
        sheetKey: key,
        uid: String(valueAt(row, 'uid') ?? key),
        name: String(valueAt(row, 'name') ?? key),
        orderNo: Number(valueAt(row, 'order_no')) || 0,
        sourceData: parseJsonObject(valueAt(row, 'source_data_json')),
        updateConfig: parseJsonObject(valueAt(row, 'update_config_json')),
        exportConfig: parseJsonObject(valueAt(row, 'export_config_json')),
        physicalTableName: physical !== null && physical !== undefined && String(physical).trim() ? String(physical) : undefined,
      });
    }
  } catch {
    // The metadata table is optional when the template database is supplied.
  }
  return metaByKey;
}

function cloneMate(mate: TableMate | undefined): TableMate {
  if (mate && typeof mate === 'object') return deepClone(mate) as TableMate;
  return {
    type: 'chatSheets',
    version: 1,
    updateConfigUiSentinel: -1,
    globalInjectionConfig: {
      readableEntryPlacement: { position: '', depth: 0, order: 0 },
      wrapperPlacement: { position: '', depth: 0, order: 0 },
    },
  };
}

function cloneTemplateSheet(sheet: TableSheet): TableSheet {
  const clone = deepClone(sheet) as TableSheet;
  delete clone.seedRows;
  return clone;
}

export function exportSqliteToDatabase(
  engine: SqliteExecutorLike,
  templateDb: TableDatabase,
  mappings: readonly SheetSqlMapping[],
): TableDatabase {
  const templateSheets = new Map(getTableSheets(templateDb).map(entry => [entry.sheetKey, entry.sheet]));
  const mappingByKey = new Map<string, SheetSqlMapping>();
  for (const mapping of mappings) {
    if (mapping.sheetKey) mappingByKey.set(mapping.sheetKey, mapping);
  }
  const metaByKey = readSheetMeta(engine);
  const result: TableDatabase = { mate: cloneMate(templateDb?.mate) };

  const orderedKeys: string[] = [];
  for (const key of Object.keys(templateDb || {})) {
    if (key.startsWith('sheet_') && isTableSheet((templateDb as Record<string, unknown>)[key])) orderedKeys.push(key);
  }
  for (const mapping of mappings) {
    if (mapping.sheetKey && !orderedKeys.includes(mapping.sheetKey)) orderedKeys.push(mapping.sheetKey);
  }

  for (const sheetKey of orderedKeys) {
    const mapping = mappingByKey.get(sheetKey);
    const templateSheet = templateSheets.get(sheetKey);
    if (!mapping) {
      if (templateSheet) result[sheetKey] = cloneTemplateSheet(templateSheet);
      continue;
    }
    const meta = metaByKey.get(sheetKey);
    const queryResult = engine.query(`SELECT * FROM ${quoteSqlIdent(mapping.tableName)};`);
    const templateHeaders = templateSheet
      && Array.isArray(templateSheet.content)
      && Array.isArray(templateSheet.content[0])
      && templateSheet.content[0].length > 0
      ? templateSheet.content[0].map(cell => (cell === null || cell === undefined ? null : String(cell)))
      : mapping.headers;
    const headers: TableRow = [...templateHeaders];
    const resultColumns = queryResult.columns && queryResult.columns.length > 0 ? queryResult.columns : undefined;
    const rows = (queryResult.values || []).map(row => mapSqlRowToTableRow(row, mapping, resultColumns));
    const content: TableRow[] = [headers, ...rows];
    result[sheetKey] = {
      uid: templateSheet?.uid ?? meta?.uid ?? mapping.uid ?? sheetKey,
      name: templateSheet?.name ?? meta?.name ?? mapping.name ?? sheetKey,
      sourceData: deepClone(templateSheet?.sourceData ?? meta?.sourceData ?? {}) as SheetSourceData,
      content,
      updateConfig: deepClone(templateSheet?.updateConfig ?? meta?.updateConfig ?? {}) as SheetUpdateConfig,
      exportConfig: deepClone(templateSheet?.exportConfig ?? meta?.exportConfig ?? {}) as SheetExportConfig,
      orderNo: typeof templateSheet?.orderNo === 'number'
        ? templateSheet.orderNo
        : (typeof meta?.orderNo === 'number' ? meta.orderNo : 0),
    };
  }
  return result;
}

function computeAffectedSheetKeys(
  before: TableDatabase,
  after: TableDatabase,
  mappings: readonly SheetSqlMapping[],
  statements: readonly string[],
): string[] {
  const affected: string[] = [];
  const add = (sheetKey: string): void => {
    if (sheetKey && !affected.includes(sheetKey)) affected.push(sheetKey);
  };
  const targetNames = extractMutationTableNames(statements);
  for (const sheetKey of mapTableNamesToSheetKeys(targetNames, mappings)) add(sheetKey);
  for (const mapping of mappings) {
    const beforeSheet = (before as Record<string, unknown>)[mapping.sheetKey];
    const afterSheet = (after as Record<string, unknown>)[mapping.sheetKey];
    if (!isTableSheet(beforeSheet) || !isTableSheet(afterSheet)) continue;
    if (JSON.stringify(beforeSheet.content ?? []) !== JSON.stringify(afterSheet.content ?? [])) add(mapping.sheetKey);
  }
  return affected;
}

export function applySqlMutations(
  engine: SqliteExecutorLike,
  database: TableDatabase,
  sqlStatements: string | readonly string[],
  options: ApplySqlMutationsOptions = {},
): SqlMutationApplyResult {
  const reuseMappings = options.mappings && options.reload !== true;
  const mappings = reuseMappings ? [...options.mappings!] : loadDatabaseIntoSqlite(engine, database);
  const sourceText = typeof sqlStatements === 'string'
    ? sqlStatements
    : Array.isArray(sqlStatements)
      ? sqlStatements.map(item => String(item ?? '')).join(';\n')
      : String(sqlStatements ?? '');

  const normalized = normalizeAiSql(sourceText, mappings, {
    validateDml: options.validateDml !== false,
    allowSchemaStatements: options.allowSchemaStatements === true,
  });
  if (!normalized.valid) throw new Error(normalized.errors.join('；'));
  if (normalized.statements.length === 0) {
    return { database: deepClone(database), affectedSheetKeys: [], statements: [] };
  }

  engine.transaction(() => {
    for (const statement of normalized.statements) {
      engine.exec(statement);
    }
  });

  const updated = exportSqliteToDatabase(engine, database, mappings);
  const affectedSheetKeys = computeAffectedSheetKeys(database, updated, mappings, normalized.statements);
  return { database: updated, affectedSheetKeys, statements: normalized.statements };
}

export class SqliteSyncBridge {
  constructor(private readonly engine: SqliteExecutorLike) {}

  loadDatabaseIntoSqlite(database: TableDatabase): SheetSqlMapping[] {
    return loadDatabaseIntoSqlite(this.engine, database);
  }

  exportSqliteToDatabase(templateDb: TableDatabase, mappings: readonly SheetSqlMapping[]): TableDatabase {
    return exportSqliteToDatabase(this.engine, templateDb, mappings);
  }

  applySqlMutations(
    database: TableDatabase,
    sqlStatements: string | readonly string[],
    options?: ApplySqlMutationsOptions,
  ): SqlMutationApplyResult {
    return applySqlMutations(this.engine, database, sqlStatements, options);
  }
}
