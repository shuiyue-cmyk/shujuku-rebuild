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

  const usedPhysical = new Set<string>();
  for (let i = 0; i < headers.length; i += 1) {
    const mapping = mappings[i];
    const rawHeader = headers[i];
    const displayName = rawHeader !== null && rawHeader !== undefined ? String(rawHeader) : (i === 0 ? 'row_id' : '');
    const isRowId = i === 0 || mapping?.isRowId === true;
    let sqlName = mapping?.sqlName ?? (i === 0 ? 'row_id' : `col_${i + 1}`);
    // With an explicit DDL the physical SQLite columns are the DDL column
    // names, NOT the header pinyin slugs (schema-hydrator
    // `resolveColumnPairs` passes 1-3). Prefer the provably matched DDL
    // column so `sqlName` is the real physical name in both worlds.
    let matchedDdlCol: string | undefined;
    if (isRowId) {
      sqlName = 'row_id';
    } else if (ddlColNames.length > 0) {
      const available = (col: string): boolean => !usedPhysical.has(col.toLowerCase());
      matchedDdlCol = ddlColNames.find(
        col => available(col) && (col === displayName || ddlComments.get(col) === displayName),
      ) ?? ddlColNames.find(
        col => available(col) && col.toLowerCase() === sqlName.toLowerCase(),
      ) ?? (ddlColNames[i] && available(ddlColNames[i]!) ? ddlColNames[i] : undefined);
      if (matchedDdlCol) {
        sqlName = matchedDdlCol;
      }
    }
    usedPhysical.add(sqlName.toLowerCase());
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
    if (matchedDdlCol) {
      registerAlias(matchedDdlCol, entry);
      const comment = ddlComments.get(matchedDdlCol);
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

/**
 * A valid catalog sheet entry: a plain record whose `content[0]` is the
 * header row array. Entries failing this shape are silently dropped by
 * `createMinimalCatalogFromRaw`, so callers must not accept a catalog whose
 * valid-sheet count is zero (it would wipe live tables with an empty shell).
 */
export function isValidCatalogSheetEntry(value: unknown): boolean {
  if (!isPlainRecord(value)) return false;
  const content = value['content'];
  return Array.isArray(content) && content.length > 0 && Array.isArray(content[0]);
}

export function countValidCatalogSheets(value: unknown): number {
  if (!isPlainRecord(value)) return 0;
  let count = 0;
  for (const key of Object.keys(value)) {
    if (isSheetKey(key) && isValidCatalogSheetEntry(value[key])) {
      count += 1;
    }
  }
  return count;
}

export function isPlainCatalogObject(value: unknown): value is TableCatalog {
  if (!isPlainRecord(value)) return false;
  if ('mate' in value && value['mate'] !== undefined && !isPlainRecord(value['mate'])) {
    return false;
  }
  // Strict (PR-33): `{"mate":{}}` and catalogs whose every `sheet_*` entry is
  // malformed have zero valid sheets and must be rejected, never applied.
  return countValidCatalogSheets(value) > 0;
}

/**
 * Strict template-structure validation (PR-31/PR-32, master
 * `parseImportedTemplateData_ACU`): requires `mate.type === 'chatSheets'`,
 * at least one `sheet_*` entry, and every `sheet_*` entry to carry a
 * non-empty `name`, a header-row `content` array, and a `sourceData` record.
 * Returns a Chinese error message, or `null` when the template is valid.
 */
export function validateTemplateCatalogObject(value: unknown): string | null {
  if (!isPlainRecord(value)) {
    return '模板数据必须是 JSON 对象。';
  }
  const mate = value['mate'];
  if (!isPlainRecord(mate) || mate['type'] !== 'chatSheets') {
    return '缺少 "mate" 对象或 "type" 属性不正确。模板必须包含 `"mate": {"type": "chatSheets", ...}`。';
  }
  const sheetKeys = Object.keys(value).filter(isSheetKey);
  if (sheetKeys.length === 0) {
    return '模板中未找到任何表格数据 (缺少 "sheet_..." 键)。';
  }
  if (countValidCatalogSheets(value) === 0) {
    return '模板中没有任何有效的表格（sheet_* 条目缺少表头 content）。';
  }
  for (const key of sheetKeys) {
    const sheet = value[key];
    if (
      !isPlainRecord(sheet)
      || typeof sheet['name'] !== 'string'
      || !sheet['name'].trim()
      || !Array.isArray(sheet['content'])
      || !Array.isArray(sheet['content'][0])
      || !isPlainRecord(sheet['sourceData'])
    ) {
      return `表格 "${key}" 结构不完整，缺少 "name"、"content" 或 "sourceData" 关键属性。`;
    }
  }
  return null;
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

// ─── Public-API shared helpers (Wave 3 fixes) ───────────────────────────────

/**
 * Sanitized error logging for public API failures. Only the method name and
 * the error message are recorded — never payloads, credentials, or upstream
 * response bodies.
 */
export function logPublicApiError(method: string, error: unknown): void {
  try {
    console.error(`[AutoCardUpdaterAPI] ${method} failed: ${toErrorMessage(error)}`);
  } catch {
    // Logging must never throw into API return paths.
  }
}

/**
 * TT WebView2 can cancel a just-started blob download when the object URL is
 * revoked eagerly; keep the URL alive well past click initiation (>= 2000ms).
 */
export const JSON_DOWNLOAD_REVOKE_DELAY_MS = 3000;

interface HostWindowLike {
  readonly document?: Document;
  readonly parent?: HostWindowLike;
}

function resolveHostDocument(): Document | null {
  const globalWindow = (globalThis as { window?: HostWindowLike }).window;
  let current: HostWindowLike | undefined = globalWindow;
  let outermost: Document | null = null;
  const seen = new Set<HostWindowLike>();
  while (current && !seen.has(current)) {
    seen.add(current);
    const doc = current.document;
    if (doc && doc.body && typeof doc.createElement === 'function') {
      outermost = doc;
    }
    const parent = current.parent;
    if (!parent || parent === current) break;
    current = parent;
  }
  if (outermost) return outermost;
  const fallback = (globalThis as { document?: Document }).document;
  return fallback && typeof fallback.createElement === 'function' ? fallback : null;
}

/**
 * Triggers a JSON file download on the HOST document (TT embeds the extension
 * in an iframe; anchoring to the host document is what lets WebView2 start the
 * download) and revokes the object URL only after
 * `JSON_DOWNLOAD_REVOKE_DELAY_MS`. Returns `true` when the download click was
 * dispatched, otherwise the JSON string itself so callers can consume it.
 */
export function triggerJsonDownloadOrReturn(json: string, filename: string): boolean | string {
  const doc = resolveHostDocument();
  const urlApi = typeof URL !== 'undefined' ? URL : null;
  if (
    !doc
    || typeof Blob === 'undefined'
    || !urlApi
    || typeof urlApi.createObjectURL !== 'function'
  ) {
    return json;
  }
  try {
    const blob = new Blob([json], { type: 'application/json;charset=utf-8' });
    const href = urlApi.createObjectURL(blob);
    const link = doc.createElement('a');
    link.href = href;
    link.download = filename;
    doc.body.appendChild(link);
    try {
      link.click();
    } finally {
      if (typeof link.remove === 'function') {
        link.remove();
      } else if (doc.body && typeof doc.body.removeChild === 'function') {
        doc.body.removeChild(link);
      }
    }
    if (typeof urlApi.revokeObjectURL === 'function') {
      globalThis.setTimeout(() => urlApi.revokeObjectURL(href), JSON_DOWNLOAD_REVOKE_DELAY_MS);
    }
    return true;
  } catch {
    return json;
  }
}

export interface ManualSelectionState {
  readonly selectedTables: string[];
  readonly hasManualSelection: boolean;
}

/**
 * Shared instance state created by `createAutoCardUpdaterApi` and passed to
 * both the settings-preset facade (writer) and the table facade (reader via
 * `triggerUpdate`) so a just-set manual selection is visible synchronously
 * even while the settings write queue has not flushed yet.
 */
export interface PublicApiSharedState {
  manualSelection: ManualSelectionState | null;
}

function readStringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    .map(item => item.trim());
}

/**
 * Resolves the persisted manual table selection. The canonical runtime key is
 * `sections.manualUpdate` (`selectedKeys` / `hasSelection`, written by the
 * manual-fill UI composable); the legacy dead key `manualSelectedTables` is
 * only consulted as a compatibility fallback when `manualUpdate` is absent.
 */
export function resolvePersistedManualSelection(services: UdbAppServices): ManualSelectionState {
  const sections = services.settings.getActiveProfile().sections;
  const manualUpdate = sections['manualUpdate'];
  if (isPlainRecord(manualUpdate)) {
    const selected = readStringList(manualUpdate['selectedKeys'] ?? manualUpdate['selectedTables']);
    return {
      selectedTables: selected,
      hasManualSelection: manualUpdate['hasSelection'] === true,
    };
  }
  const legacy = sections['manualSelectedTables'];
  if (Array.isArray(legacy)) {
    const selected = readStringList(legacy);
    return { selectedTables: selected, hasManualSelection: selected.length > 0 };
  }
  if (isPlainRecord(legacy)) {
    return {
      selectedTables: readStringList(legacy['selectedTables']),
      hasManualSelection: legacy['hasManualSelection'] === true,
    };
  }
  return { selectedTables: [], hasManualSelection: false };
}

interface TemplateCatalogApplier {
  applyTemplateCatalog(
    templateCatalog: TableCatalog,
    options?: { preserveExistingRows?: boolean },
  ): Promise<unknown>;
}

/**
 * Applies a template catalog through TableDomain's unified catalog-replace
 * path (updates the in-memory catalog + revision, re-hydrates SQLite, commits
 * and emits) when the domain instance exposes it and the runtime is ready.
 * Returns `false` when unavailable/not-ready so callers can fall back.
 */
export async function applyTemplateCatalogToTable(
  services: UdbAppServices,
  catalog: TableCatalog,
  preserveExistingRows: boolean,
): Promise<boolean> {
  try {
    if (!services.table.isSqlReadReady()) return false;
    const candidate = services.table as unknown as Partial<TemplateCatalogApplier>;
    if (typeof candidate.applyTemplateCatalog !== 'function') return false;
    await candidate.applyTemplateCatalog(catalog, { preserveExistingRows });
    return true;
  } catch (error) {
    logPublicApiError('applyTemplateCatalog', error);
    return false;
  }
}

interface InjectionTargetResolver {
  resolveInjectionTarget(rawTarget?: string): Promise<string | null>;
}

/**
 * Resolves the worldbook injection target. Prefers the domain resolver (which
 * reads `worldbookConfig.injectionTarget` / `targetBook` and validates the
 * book actually exists); falls back to the same settings-based resolution for
 * domain stubs that do not implement it. Never falls back to the first book.
 */
export async function resolveConfiguredInjectionTarget(
  services: UdbAppServices,
): Promise<string | null> {
  if (!services.host.isWorldbookAvailable()) return null;
  const candidate = services.worldbook as unknown as Partial<InjectionTargetResolver>;
  if (typeof candidate.resolveInjectionTarget === 'function') {
    return candidate.resolveInjectionTarget();
  }
  const sections = services.settings.getActiveProfile().sections;
  const wbCfg = sections['worldbookConfig'];
  let configured = '';
  if (isPlainRecord(wbCfg)) {
    if (typeof wbCfg['injectionTarget'] === 'string' && wbCfg['injectionTarget'].trim()) {
      configured = wbCfg['injectionTarget'].trim();
    } else if (typeof wbCfg['targetBook'] === 'string' && wbCfg['targetBook'].trim()) {
      configured = wbCfg['targetBook'].trim();
    }
  }
  if (!configured && typeof sections['injectionTarget'] === 'string' && sections['injectionTarget'].trim()) {
    configured = sections['injectionTarget'].trim();
  }
  let bookName = configured;
  if (!bookName || bookName === 'character') {
    const binding = await services.host.getCharacterWorldbookBinding();
    bookName = binding.primary && binding.primary.trim() ? binding.primary.trim() : '';
  }
  if (!bookName) return null;
  const resolved = await services.host.resolveRawWorldbookName(bookName);
  return resolved && resolved.trim() ? resolved.trim() : null;
}
