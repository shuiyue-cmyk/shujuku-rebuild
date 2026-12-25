/**
 * app/api/helpers.ts — Pure internal helpers shared across public API modules.
 *
 * Zero global mutable state, zero side-effect imports, zero legacy imports.
 * ES2020-compatible so both root `tsconfig.json` and `tsconfig.vnext.json` pass.
 */

import type { SqlCellValue } from '../../core/contracts';
import {
  mapSqlColumnIdentifiers,
  resolvePhysicalTableNames,
} from '../../core/sheet-identity';
import { parseDDLColumnComments, parseDDLColumnNames, parseDDLTableName } from '../../core/sql-ddl';
import {
  deepCloneTableCatalog,
  isSheetKey,
  type TableCatalog,
  type TableCellValue,
  type TableRow,
  type TableSheet,
} from '../../core/table-model';
import type { UdbAppServices } from '../contracts';

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function toErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return String(error);
}

export function toBooleanOption(value: unknown): boolean {
  if (value === true || value === 1) return true;
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    return normalized === 'true' || normalized === '1' || normalized === 'yes';
  }
  return false;
}

export function toSqlCellValue(value: unknown): SqlCellValue {
  if (value === undefined || value === null) return null;
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : String(value);
  }
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (value instanceof Uint8Array) return value;
  return String(value);
}

export function toTableCellValue(value: unknown): TableCellValue {
  if (value === undefined || value === null) return null;
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : String(value);
  }
  if (typeof value === 'boolean') return value ? 1 : 0;
  return String(value);
}

export function normalizeSqlParams(value: unknown, methodName: string): SqlCellValue[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) {
    throw new Error(`${methodName}: params must be an array.`);
  }
  return value.map(item => toSqlCellValue(item));
}

export function quoteSqlBacktick(identifier: string): string {
  return `\`${String(identifier).replace(/`/g, '``')}\``;
}

export function sqlLiteral(value: SqlCellValue): string {
  if (value === null || value === undefined) return 'NULL';
  if (typeof value === 'number') {
    return Number.isFinite(value) ? String(value) : `'${String(value)}'`;
  }
  if (value instanceof Uint8Array) {
    let hex = '';
    for (let i = 0; i < value.length; i += 1) {
      hex += (value[i] ?? 0).toString(16).padStart(2, '0');
    }
    return `X'${hex}'`;
  }
  return `'${String(value).replace(/'/g, "''")}'`;
}

/**
 * Safely binds positional `?` placeholders outside SQL strings, quoted identifiers,
 * and comments into literal SQL expressions so parameterized DML can be forwarded
 * to `ITableDomain.executeRawSql`.
 */
export function bindSqlParamsToLiterals(sql: string, params: readonly SqlCellValue[] | undefined): string {
  if (!params || params.length === 0) return sql;
  let paramIdx = 0;
  let result = '';
  let quote: "'" | '"' | '`' | '[' | null = null;
  let inLineComment = false;
  let inBlockComment = false;

  for (let i = 0; i < sql.length; i += 1) {
    const ch = sql[i]!;
    const next = sql[i + 1];

    if (inLineComment) {
      result += ch;
      if (ch === '\n') inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      result += ch;
      if (ch === '*' && next === '/') {
        result += next;
        i += 1;
        inBlockComment = false;
      }
      continue;
    }
    if (quote) {
      result += ch;
      if (quote === '[') {
        if (ch === ']') {
          if (next === ']') {
            result += next;
            i += 1;
          } else {
            quote = null;
          }
        }
      } else if (ch === quote) {
        if (next === quote) {
          result += next;
          i += 1;
        } else {
          quote = null;
        }
      }
      continue;
    }
    if (ch === '-' && next === '-') {
      inLineComment = true;
      result += '--';
      i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      inBlockComment = true;
      result += '/*';
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`' || ch === '[') {
      quote = ch;
      result += ch;
      continue;
    }
    if (ch === '?') {
      const value = paramIdx < params.length ? (params[paramIdx] ?? null) : null;
      paramIdx += 1;
      result += sqlLiteral(value);
      continue;
    }
    result += ch;
  }

  return result;
}

export function getActiveIsolationCode(services: UdbAppServices): string {
  const session = services.table.getSessionState();
  if (session.isolationKey) return session.isolationKey;
  return services.settings.getActiveIsolationCode();
}

export interface ResolvedSheetTarget {
  readonly sheetKey: string;
  readonly sheet: TableSheet;
  readonly physicalTableName: string;
}

function getSheetFromCatalog(catalog: TableCatalog, sheetKey: string): TableSheet | null {
  if (!isSheetKey(sheetKey)) return null;
  const candidate = catalog[sheetKey];
  if (candidate && typeof candidate === 'object' && 'content' in candidate) {
    return candidate as TableSheet;
  }
  return null;
}

/**
 * Resolves a table target by:
 * 1. Exact `sheetKey` (`sheet_*`)
 * 2. Exact display `sheet.name` (e.g. Chinese table name)
 * 3. Exact runtime physical SQLite table name
 * 4. Unique DDL `CREATE TABLE` name alias
 * 5. Unique case-insensitive physical/DDL name match
 */
export function resolveSheetTarget(
  catalog: TableCatalog | null | undefined,
  tableNameOrSheetKey: string,
): ResolvedSheetTarget | null {
  if (!catalog) return null;
  const input = String(tableNameOrSheetKey ?? '').trim();
  if (!input) return null;

  let physicalMap: ReadonlyMap<string, string>;
  try {
    physicalMap = resolvePhysicalTableNames(catalog);
  } catch {
    physicalMap = new Map<string, string>();
  }

  const getPhysical = (sheetKey: string): string => physicalMap.get(sheetKey) ?? sheetKey;

  // 1. Exact sheetKey
  const byKey = getSheetFromCatalog(catalog, input);
  if (byKey) {
    return { sheetKey: input, sheet: byKey, physicalTableName: getPhysical(input) };
  }

  const keys = Object.keys(catalog).filter(isSheetKey);

  // 2. Exact display name
  for (const sheetKey of keys) {
    const sheet = getSheetFromCatalog(catalog, sheetKey);
    if (sheet && sheet.name === input) {
      return { sheetKey, sheet, physicalTableName: getPhysical(sheetKey) };
    }
  }

  // 3. Exact runtime physical table name
  for (const sheetKey of keys) {
    const sheet = getSheetFromCatalog(catalog, sheetKey);
    const physical = physicalMap.get(sheetKey);
    if (sheet && physical && physical === input) {
      return { sheetKey, sheet, physicalTableName: physical };
    }
  }

  // 4. Unique DDL table name alias
  const ddlMatches: ResolvedSheetTarget[] = [];
  for (const sheetKey of keys) {
    const sheet = getSheetFromCatalog(catalog, sheetKey);
    if (!sheet) continue;
    const ddlName = sheet.sourceData.ddl ? parseDDLTableName(sheet.sourceData.ddl) : null;
    if (ddlName && ddlName === input) {
      ddlMatches.push({ sheetKey, sheet, physicalTableName: getPhysical(sheetKey) });
    }
  }
  if (ddlMatches.length === 1) {
    return ddlMatches[0]!;
  }

  // 5. Unique case-insensitive fallback on physical name / DDL name / display name
  const lower = input.toLowerCase();
  const ciMatches: ResolvedSheetTarget[] = [];
  for (const sheetKey of keys) {
    const sheet = getSheetFromCatalog(catalog, sheetKey);
    if (!sheet) continue;
    const physical = getPhysical(sheetKey);
    const ddlName = sheet.sourceData.ddl ? parseDDLTableName(sheet.sourceData.ddl) : null;
    if (
      sheet.name.toLowerCase() === lower ||
      physical.toLowerCase() === lower ||
      (ddlName !== null && ddlName.toLowerCase() === lower)
    ) {
      ciMatches.push({ sheetKey, sheet, physicalTableName: physical });
    }
  }
  if (ciMatches.length === 1) {
    return ciMatches[0]!;
  }

  return null;
}

export interface SheetColumnAliasEntry {
  readonly headerIndex: number;
  readonly displayName: string;
  readonly sqlName: string;
  readonly isRowId: boolean;
}

export interface SheetColumnIndex {
  readonly entries: readonly SheetColumnAliasEntry[];
  readonly aliasToEntry: ReadonlyMap<string, SheetColumnAliasEntry>;
}

/**
 * Builds an alias lookup map for a sheet's columns using headers, mapped SQL identifiers,
 * and optional DDL column comments / names.
 */
export function buildSheetColumnIndex(sheet: TableSheet): SheetColumnIndex {
  const headers: readonly TableCellValue[] = sheet.content[0] ?? ['row_id'];
  const { mappings } = mapSqlColumnIdentifiers(headers);
  const entries: SheetColumnAliasEntry[] = [];
  const aliasToEntry = new Map<string, SheetColumnAliasEntry>();

  const registerAlias = (alias: string, entry: SheetColumnAliasEntry): void => {
    const trimmed = alias.trim();
    if (!trimmed) return;
    if (!aliasToEntry.has(trimmed)) {
      aliasToEntry.set(trimmed, entry);
    }
    const lower = trimmed.toLowerCase();
    if (!aliasToEntry.has(lower)) {
      aliasToEntry.set(lower, entry);
    }
  };

  const ddl = sheet.sourceData.ddl ?? '';
  const ddlColNames = ddl ? parseDDLColumnNames(ddl) : [];
  const ddlComments = ddl ? parseDDLColumnComments(ddl) : new Map<string, string>();

  for (let i = 0; i < headers.length; i += 1) {
    const mapping = mappings[i];
    const rawHeader = headers[i];
    const displayName = rawHeader !== null && rawHeader !== undefined ? String(rawHeader) : (i === 0 ? 'row_id' : '');
    const sqlName = mapping?.sqlName ?? (i === 0 ? 'row_id' : `col_${i + 1}`);
    const isRowId = i === 0 || mapping?.isRowId === true;
    const entry: SheetColumnAliasEntry = {
      headerIndex: i,
      displayName,
      sqlName,
      isRowId,
    };
    entries.push(entry);

    registerAlias(displayName, entry);
    registerAlias(sqlName, entry);
    if (isRowId) {
      registerAlias('row_id', entry);
      registerAlias('行号', entry);
    }
    const ddlCol = ddlColNames[i];
    if (ddlCol) {
      registerAlias(ddlCol, entry);
      const comment = ddlComments.get(ddlCol);
      if (comment) {
        registerAlias(comment, entry);
      }
    }
  }

  return { entries, aliasToEntry };
}

export function resolveColumnEntry(
  sheet: TableSheet,
  colIdentifier: string | number,
): SheetColumnAliasEntry | null {
  const index = buildSheetColumnIndex(sheet);
  if (typeof colIdentifier === 'number') {
    if (!Number.isInteger(colIdentifier) || colIdentifier < 0 || colIdentifier >= index.entries.length) {
      return null;
    }
    return index.entries[colIdentifier] ?? null;
  }

  const raw = String(colIdentifier ?? '').trim();
  if (!raw) return null;

  // Match exact alias first (handles numeric-named columns if any)
  const direct = index.aliasToEntry.get(raw) ?? index.aliasToEntry.get(raw.toLowerCase());
  if (direct) return direct;

  // Fallback to integer header index string
  if (/^\d+$/.test(raw)) {
    const numeric = Number(raw);
    if (Number.isInteger(numeric) && numeric >= 0 && numeric < index.entries.length) {
      return index.entries[numeric] ?? null;
    }
  }

  return null;
}

export function isPlainCatalogObject(value: unknown): value is TableCatalog {
  if (!isPlainRecord(value)) return false;
  if ('mate' in value && value['mate'] !== undefined) {
    return isPlainRecord(value['mate']);
  }
  return Object.keys(value).some(isSheetKey);
}

export function createMinimalCatalogFromRaw(raw: Record<string, unknown>): TableCatalog {
  const existingMate = isPlainRecord(raw['mate']) ? raw['mate'] : null;
  const globalInj = existingMate && isPlainRecord(existingMate['globalInjectionConfig'])
    ? existingMate['globalInjectionConfig']
    : null;
  const defaultPlacement = { position: 'at_depth_as_system', depth: 2, order: 10000 };

  const readPlacement = (value: unknown) => {
    if (!isPlainRecord(value)) return { ...defaultPlacement };
    return {
      position: typeof value['position'] === 'string' ? value['position'] : defaultPlacement.position,
      depth: typeof value['depth'] === 'number' && Number.isFinite(value['depth']) ? value['depth'] : defaultPlacement.depth,
      order: typeof value['order'] === 'number' && Number.isFinite(value['order']) ? value['order'] : defaultPlacement.order,
    };
  };

  const catalog: TableCatalog = {
    mate: {
      type: typeof existingMate?.['type'] === 'string' ? existingMate['type'] : 'chatSheets',
      version: typeof existingMate?.['version'] === 'number' && Number.isFinite(existingMate['version']) ? existingMate['version'] : 1,
      updateConfigUiSentinel:
        typeof existingMate?.['updateConfigUiSentinel'] === 'number' && Number.isFinite(existingMate['updateConfigUiSentinel'])
          ? existingMate['updateConfigUiSentinel']
          : -1,
      globalInjectionConfig: {
        readableEntryPlacement: readPlacement(globalInj?.['readableEntryPlacement']),
        wrapperPlacement: readPlacement(globalInj?.['wrapperPlacement']),
      },
    },
  };

  for (const key of Object.keys(raw)) {
    if (!isSheetKey(key)) continue;
    const sheet = raw[key];
    if (isPlainRecord(sheet) && Array.isArray(sheet['content'])) {
      catalog[key] = sheet as unknown as TableSheet;
    }
  }

  return deepCloneTableCatalog(catalog);
}

export function deepClonePlainValue<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value;
  return JSON.parse(JSON.stringify(value)) as T;
}

export function buildEmptyRow(length: number): TableRow {
  const row: TableRow = [];
  for (let i = 0; i < length; i += 1) {
    row.push(null);
  }
  return row;
}
