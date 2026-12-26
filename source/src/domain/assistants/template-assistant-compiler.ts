/**
 * domain/assistants/template-assistant-compiler.ts — Clean vnext port of the
 * legacy Template Assistant draft compiler (service/template-assistant/
 * compiler.ts + the operation/draft types of service.ts at d681465c).
 *
 * Supports the full V1/V2 incremental operation set (add_sheet,
 * rename_sheet, delete_sheet, move_sheet, patch_sheet_source_data,
 * patch_sheet_update_config, patch_sheet_export_config,
 * patch_sheet_content, patch_sheet_schema, patch_sheet_locks,
 * patch_global_injection_config) and the V3 single-sheet full-replacement
 * protocol (replace_sheet semantics via result.action replace/create/delete).
 *
 * Zero untyped escapes, zero global mutable singletons. Pure functions
 * over the canonical TableCatalog; input catalogs are never mutated
 * (deep-cloned via cloneCatalogPreservingExtras).
 */

import {
  allocateStableSheetKeys,
  canonicalizeDisplayName,
  decodeSqlIdentifier,
  mapSqlColumnIdentifiers,
  toAsciiSlug,
} from '../../core/sheet-identity';
import {
  generateFallbackDDL,
  matchesDDLColumnHeader,
  parseDDLColumnComments,
  parseDDLColumnInfos,
  parseDDLColumnNames,
  parseDDLTableConstraints,
  parseDDLTableName,
  parseDDLTableSuffix,
} from '../../core/sql-ddl';
import {
  createEmptySheet,
  getSortedSheets,
  type GlobalInjectionConfig,
  type PlacementConfig,
  type SheetExportConfig,
  type SheetSourceData,
  type SheetUpdateConfig,
  type TableCatalog,
  type TableCellValue,
  type TableRow,
  type TableSheet,
} from '../../core/table-model';
import { cloneCatalogPreservingExtras } from '../table/sheet-extras';

// ─── Helpers ────────────────────────────────────────────────────────────────

type UnknownRecord = Record<string, unknown>;

function isRecord(value: unknown): value is UnknownRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function cloneUnknown<T>(value: T): T {
  if (value === undefined) return value;
  return JSON.parse(JSON.stringify(value)) as T;
}

function cloneRecord(value: UnknownRecord): UnknownRecord {
  return cloneUnknown(value);
}

function isSameValue(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function toCellValue(value: unknown): TableCellValue {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : String(value);
  if (typeof value === 'boolean') return String(value);
  return JSON.stringify(value);
}

function stringOrEmpty(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function listChangedLeafKeys(beforeValue: unknown, afterValue: unknown, prefix = ''): string[] {
  if (isRecord(beforeValue) && isRecord(afterValue)) {
    const keys = Array.from(new Set([...Object.keys(beforeValue), ...Object.keys(afterValue)])).sort();
    const out: string[] = [];
    for (const key of keys) {
      const nextPrefix = prefix ? `${prefix}.${key}` : key;
      if (!Object.prototype.hasOwnProperty.call(beforeValue, key)
        || !Object.prototype.hasOwnProperty.call(afterValue, key)) {
        out.push(nextPrefix);
        continue;
      }
      out.push(...listChangedLeafKeys(beforeValue[key], afterValue[key], nextPrefix));
    }
    return out;
  }
  return isSameValue(beforeValue, afterValue) ? [] : (prefix ? [prefix] : []);
}

function listPatchLeafKeys(patch: unknown, prefix = ''): string[] {
  if (!isRecord(patch)) return prefix ? [prefix] : [];
  const out: string[] = [];
  for (const key of Object.keys(patch)) {
    const nextPrefix = prefix ? `${prefix}.${key}` : key;
    const value = patch[key];
    if (isRecord(value)) {
      out.push(...listPatchLeafKeys(value, nextPrefix));
      continue;
    }
    out.push(nextPrefix);
  }
  return out;
}

/** Strict recursive patch: unknown target fields are hard errors (legacy semantics). */
function applyStrictPatch(target: UnknownRecord, patch: UnknownRecord, path = ''): void {
  for (const key of Object.keys(patch)) {
    if (!Object.prototype.hasOwnProperty.call(target, key)) {
      throw new Error(`patch 包含未知字段: ${path}${key}`);
    }
    const nextValue = patch[key];
    const currentValue = target[key];
    if (isRecord(nextValue)) {
      if (!isRecord(currentValue)) {
        throw new Error(`patch 目标不是对象，无法递归覆盖: ${path}${key}`);
      }
      applyStrictPatch(currentValue, nextValue, `${path}${key}.`);
      continue;
    }
    target[key] = cloneUnknown(nextValue);
  }
}

function assertHeadersUnique(headers: readonly string[]): void {
  const seen = new Set<string>();
  for (const header of headers) {
    const normalized = header.trim();
    if (!normalized) throw new Error('列名必须是非空字符串');
    if (normalized === 'row_id') throw new Error('列名不能为 row_id');
    if (seen.has(normalized)) throw new Error(`列名重复: ${normalized}`);
    seen.add(normalized);
  }
}

function assertNonEmptyColumnName(name: unknown, label: string): string {
  const normalized = typeof name === 'string' ? name.trim() : '';
  if (!normalized) throw new Error(`${label} 必须是非空字符串`);
  if (normalized === 'row_id') throw new Error(`${label} 不能为 row_id`);
  return normalized;
}

/**
 * Validates DDL text against a full header row (column 0 = row_id).
 * A DDL column matches its header when the decoded SQL identifier equals the
 * expected mapped SQL name, or (Chinese headers) the inline `-- 注释` matches.
 */
export function validateDDLTextAgainstHeaders(
  ddlText: string,
  headerRow: readonly TableCellValue[],
): { valid: boolean; message: string } {
  const trimmed = ddlText.trim();
  if (!trimmed) return { valid: false, message: 'DDL 不能为空' };
  const tableName = parseDDLTableName(trimmed);
  if (!tableName) return { valid: false, message: '无法解析 CREATE TABLE 表名' };
  const columns = parseDDLColumnNames(trimmed);
  if (columns.length === 0) return { valid: false, message: 'DDL 未声明任何列' };
  const comments = parseDDLColumnComments(trimmed);
  const mapped = mapSqlColumnIdentifiers(headerRow);
  if (mapped.diagnostics.length > 0) {
    const diag = mapped.diagnostics[0]!;
    return { valid: false, message: `表头非法: 列${diag.index + 1} "${diag.originalName}" (${diag.code})` };
  }
  if (columns.length !== mapped.mappings.length) {
    return {
      valid: false,
      message: `DDL 声明 ${columns.length} 列，但表头有 ${mapped.mappings.length} 列，必须逐列匹配`,
    };
  }
  for (let i = 0; i < columns.length; i += 1) {
    const rawColumn = columns[i]!;
    const sqlName = decodeSqlIdentifier(rawColumn);
    const header = String(headerRow[i] ?? (i === 0 ? 'row_id' : '')).trim();
    const expectedSql = mapped.mappings[i]?.sqlName ?? '';
    const comment = comments.get(rawColumn) ?? comments.get(sqlName) ?? null;
    const ok = sqlName.toLowerCase() === expectedSql.toLowerCase()
      || matchesDDLColumnHeader(sqlName, comment, header)
      || (i === 0 && sqlName.toLowerCase() === 'row_id');
    if (!ok) {
      return {
        valid: false,
        message: `DDL 第${i + 1}列 "${rawColumn}" 与表头 "${header}" 不匹配（期望物理列 "${expectedSql}"，中文表头须用英文物理列名 + \`-- ${header}\` 注释）`,
      };
    }
  }
  return { valid: true, message: '' };
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Best-effort: rewrite the inline comment of one physical DDL column (one column per line). */
export function updateDDLColumnComment(ddl: string, sqlColumn: string, newHeader: string): string {
  const target = decodeSqlIdentifier(sqlColumn).toLowerCase();
  const lines = ddl.split('\n');
  let changed = false;
  const out = lines.map((line) => {
    if (changed) return line;
    const trimmed = line.trim();
    const match = trimmed.match(/^("[^"]+"|`[^`]+`|\[[^\]]+\]|[A-Za-z_][A-Za-z0-9_]*)\b/);
    if (!match?.[1]) return line;
    if (decodeSqlIdentifier(match[1]).toLowerCase() !== target) return line;
    changed = true;
    const withoutComment = line.replace(/--.*$/, '').trimEnd().replace(/,(\s*)$/, '$1');
    const needsComma = /,\s*$/.test(line.replace(/--.*$/, ''));
    return `${withoutComment}${needsComma ? ',' : ''} -- ${newHeader.replace(/\s+/g, ' ')}`;
  });
  return changed ? out.join('\n') : ddl;
}

const DDL_LINE_IDENTIFIER_RE = /^("[^"]+"|`[^`]+`|\[[^\]]+\]|[A-Za-z_][A-Za-z0-9_]*)\b/;

function ddlLineColumnName(line: string): string | null {
  const match = line.trim().match(DDL_LINE_IDENTIFIER_RE);
  return match?.[1] ? decodeSqlIdentifier(match[1]).toLowerCase() : null;
}

function stripDDLLineTrailingComma(line: string): string {
  const commentIndex = line.indexOf('--');
  const head = commentIndex >= 0 ? line.slice(0, commentIndex) : line;
  const tail = commentIndex >= 0 ? line.slice(commentIndex) : '';
  return `${head.replace(/,(\s*)$/, '$1').trimEnd()}${tail ? ` ${tail.trimStart()}` : ''}`;
}

function ensureDDLLineTrailingComma(line: string): string {
  const commentIndex = line.indexOf('--');
  const head = commentIndex >= 0 ? line.slice(0, commentIndex) : line;
  const tail = commentIndex >= 0 ? line.slice(commentIndex) : '';
  const trimmedHead = head.trimEnd();
  if (trimmedHead.endsWith(',')) return line;
  return `${trimmedHead},${tail ? ` ${tail.trimStart()}` : ''}`;
}

interface RebuiltDDLColumn {
  readonly definition: string;
  readonly comment: string | null;
}

/**
 * Rebuilds a CREATE TABLE statement from parsed column definitions, table
 * constraints and suffix — preserving every parsed column definition verbatim
 * (types, NOT NULL, UNIQUE, DEFAULT, ...) instead of regenerating all-TEXT
 * fallback DDL. Used when line-based patching cannot locate the target column
 * (e.g. single-line DDL).
 */
function rebuildDDLPreservingDefinitions(
  ddl: string,
  columns: readonly RebuiltDDLColumn[],
): string | null {
  const tableName = parseDDLTableName(ddl);
  if (!tableName || columns.length === 0) return null;
  const constraints = parseDDLTableConstraints(ddl);
  const rawElements: Array<{ text: string; comment: string }> = columns.map((col) => ({
    text: col.definition.trim(),
    comment: col.comment ? col.comment.replace(/\s+/g, ' ') : '',
  }));
  for (const constraint of constraints) rawElements.push({ text: constraint, comment: '' });
  // Separator commas must precede the inline comment (fallback-DDL format):
  // `name TEXT, -- 姓名` — a comma after `--` would be swallowed by the comment.
  const body = rawElements
    .map((element, index) => {
      const comma = index < rawElements.length - 1 ? ',' : '';
      return `  ${element.text}${comma}${element.comment ? ` -- ${element.comment}` : ''}`;
    })
    .join('\n');
  const suffix = parseDDLTableSuffix(ddl);
  return `CREATE TABLE ${tableName} (\n${body}\n)${suffix ? ` ${suffix}` : ''};`;
}

function currentDDLColumns(ddl: string): RebuiltDDLColumn[] {
  const infos = parseDDLColumnInfos(ddl);
  return infos.map((info) => ({
    definition: info.normalizedDefinition || `${info.sqlName} TEXT`,
    comment: info.comment,
  }));
}

/**
 * Patches an existing custom DDL by appending one column definition, keeping
 * every existing column definition, inline comment and table constraint
 * verbatim. Returns null when the DDL cannot be patched safely (callers fall
 * back or fail closed). Baseline parity: `compiler.ts` at d681465c patched the
 * working DDL instead of regenerating it from headers.
 */
export function patchDDLForAddedColumn(ddl: string, displayHeader: string, sqlColumn: string): string | null {
  const target = decodeSqlIdentifier(sqlColumn).toLowerCase();
  if (!target || !ddl.trim()) return null;
  const existing = parseDDLColumnNames(ddl).map((name) => decodeSqlIdentifier(name).toLowerCase());
  if (existing.includes(target)) return null;
  const headerComment = displayHeader.replace(/[\r\n]+/g, ' ').trim();
  const lines = ddl.split('\n');
  if (lines.length >= 3) {
    const known = new Set(existing);
    let lastColumnLine = -1;
    for (let i = 0; i < lines.length; i += 1) {
      const owner = ddlLineColumnName(lines[i]!);
      if (owner && known.has(owner)) lastColumnLine = i;
    }
    if (lastColumnLine >= 0) {
      let constraintsFollow = false;
      for (let i = lastColumnLine + 1; i < lines.length; i += 1) {
        const trimmed = lines[i]!.trim();
        if (!trimmed || trimmed.startsWith(')')) break;
        constraintsFollow = true;
        break;
      }
      const out = lines.slice();
      out[lastColumnLine] = ensureDDLLineTrailingComma(out[lastColumnLine]!);
      const newLine = `  ${sqlColumn} TEXT${constraintsFollow ? ',' : ''}${headerComment ? ` -- ${headerComment}` : ''}`;
      out.splice(lastColumnLine + 1, 0, newLine);
      return out.join('\n');
    }
  }
  const columns = [...currentDDLColumns(ddl), { definition: `${sqlColumn} TEXT`, comment: headerComment || null }];
  return rebuildDDLPreservingDefinitions(ddl, columns);
}

/**
 * Patches an existing custom DDL by removing one column definition line,
 * preserving all other definitions/comments/constraints verbatim.
 * Returns null when the column cannot be located.
 */
export function patchDDLForDroppedColumn(ddl: string, sqlColumn: string): string | null {
  const target = decodeSqlIdentifier(sqlColumn).toLowerCase();
  if (!target || !ddl.trim()) return null;
  const lines = ddl.split('\n');
  if (lines.length >= 3) {
    const index = lines.findIndex((line) => ddlLineColumnName(line) === target);
    if (index >= 0) {
      const out = lines.slice();
      out.splice(index, 1);
      let nextNonEmpty = -1;
      for (let i = index; i < out.length; i += 1) {
        if (out[i]!.trim()) { nextNonEmpty = i; break; }
      }
      const nextIsClosing = nextNonEmpty >= 0 && out[nextNonEmpty]!.trim().startsWith(')');
      if (nextIsClosing) {
        for (let i = index - 1; i >= 0; i -= 1) {
          if (!out[i]!.trim()) continue;
          out[i] = stripDDLLineTrailingComma(out[i]!);
          break;
        }
      }
      return out.join('\n');
    }
  }
  const infos = parseDDLColumnInfos(ddl);
  if (!infos.some((info) => decodeSqlIdentifier(info.sqlName).toLowerCase() === target)) return null;
  const columns = currentDDLColumns(ddl).filter(
    (col) => decodeSqlIdentifier(col.definition.trim().split(/\s+/)[0] ?? '').toLowerCase() !== target,
  );
  if (columns.length === 0) return null;
  return rebuildDDLPreservingDefinitions(ddl, columns);
}

// ─── Operation & Draft Types (V1/V2/V3) ─────────────────────────────────────

export interface TemplateAssistantAddSheetOperation {
  readonly op: 'add_sheet';
  readonly sheetName: string;
  readonly headers: readonly string[];
  readonly insertAfterSheetKey?: string;
  readonly sourceData?: Readonly<Record<string, unknown>>;
  readonly updateConfig?: Readonly<Record<string, unknown>>;
  readonly exportConfig?: Readonly<Record<string, unknown>>;
  /** Example rows shown in the new sheet (business-width or full-width incl. row_id). */
  readonly exampleRows?: readonly (readonly TableCellValue[])[];
  /** Alias of exampleRows: seed rows for the new sheet. */
  readonly seedRows?: readonly (readonly TableCellValue[])[];
}

export interface TemplateAssistantRenameSheetOperation {
  readonly op: 'rename_sheet';
  readonly sheetKey: string;
  readonly newName: string;
}

export interface TemplateAssistantDeleteSheetOperation {
  readonly op: 'delete_sheet';
  readonly sheetKey: string;
}

export interface TemplateAssistantMoveSheetOperation {
  readonly op: 'move_sheet';
  readonly sheetKey: string;
  readonly beforeSheetKey?: string;
  readonly afterSheetKey?: string;
}

export interface TemplateAssistantPatchSheetSourceDataPatch {
  readonly note?: string;
  readonly initNode?: string;
  readonly insertNode?: string;
  readonly updateNode?: string;
  readonly deleteNode?: string;
}

export interface TemplateAssistantPatchSheetUpdateConfigPatch {
  readonly contextDepth?: number;
  readonly updateFrequency?: number;
  readonly batchSize?: number;
  readonly groupId?: number;
  readonly skipFloors?: number;
  readonly sendLatestRows?: number;
  readonly sendRowsSqlTemplate?: string;
}

export interface TemplateAssistantContentUpdateCell {
  readonly rowNumber: number;
  readonly columnName: string;
  readonly value: TableCellValue;
}

export type TemplateAssistantContentAddRow = Readonly<Record<string, TableCellValue>>;

export interface TemplateAssistantPatchSheetContentPatch {
  readonly updateCells?: readonly TemplateAssistantContentUpdateCell[];
  readonly addRows?: readonly TemplateAssistantContentAddRow[];
  readonly deleteRows?: readonly number[];
}

export interface TemplateAssistantSchemaRenameColumn {
  readonly from: string;
  readonly to: string;
}

export interface TemplateAssistantSchemaAddColumn {
  readonly name: string;
  readonly defaultValue?: TableCellValue;
}

export interface TemplateAssistantPatchSheetSchemaPatch {
  readonly renameColumns?: readonly TemplateAssistantSchemaRenameColumn[];
  readonly addColumns?: readonly TemplateAssistantSchemaAddColumn[];
  readonly deleteColumns?: readonly string[];
  readonly ddl?: string;
  readonly migrationIntent?: Readonly<Record<string, unknown>>;
}

export interface TemplateAssistantLockRowPatch {
  readonly rowNumber: number;
  readonly locked: boolean;
}

export interface TemplateAssistantLockColumnPatch {
  readonly columnName: string;
  readonly locked: boolean;
}

export interface TemplateAssistantLockCellPatch {
  readonly rowNumber: number;
  readonly columnName: string;
  readonly locked: boolean;
}

export interface TemplateAssistantPatchSheetLocksPatch {
  readonly rows?: readonly TemplateAssistantLockRowPatch[];
  readonly columns?: readonly TemplateAssistantLockColumnPatch[];
  readonly cells?: readonly TemplateAssistantLockCellPatch[];
  readonly specialIndexLocked?: boolean;
}

export interface TemplateAssistantPatchSheetSourceDataOperation {
  readonly op: 'patch_sheet_source_data';
  readonly sheetKey: string;
  readonly patch: TemplateAssistantPatchSheetSourceDataPatch;
}

export interface TemplateAssistantPatchSheetUpdateConfigOperation {
  readonly op: 'patch_sheet_update_config';
  readonly sheetKey: string;
  readonly patch: TemplateAssistantPatchSheetUpdateConfigPatch;
}

export interface TemplateAssistantPatchSheetExportConfigOperation {
  readonly op: 'patch_sheet_export_config';
  readonly sheetKey: string;
  readonly patch: Readonly<Record<string, unknown>>;
}

export interface TemplateAssistantPatchSheetContentOperation {
  readonly op: 'patch_sheet_content';
  readonly sheetKey: string;
  readonly patch: TemplateAssistantPatchSheetContentPatch;
}

export interface TemplateAssistantPatchSheetSchemaOperation {
  readonly op: 'patch_sheet_schema';
  readonly sheetKey: string;
  readonly patch: TemplateAssistantPatchSheetSchemaPatch;
}

export interface TemplateAssistantPatchSheetLocksOperation {
  readonly op: 'patch_sheet_locks';
  readonly sheetKey: string;
  readonly patch: TemplateAssistantPatchSheetLocksPatch;
}

export interface TemplateAssistantPatchGlobalInjectionConfigOperation {
  readonly op: 'patch_global_injection_config';
  readonly patch: Readonly<Record<string, unknown>>;
}

export type TemplateAssistantOperation =
  | TemplateAssistantAddSheetOperation
  | TemplateAssistantRenameSheetOperation
  | TemplateAssistantDeleteSheetOperation
  | TemplateAssistantMoveSheetOperation
  | TemplateAssistantPatchSheetSourceDataOperation
  | TemplateAssistantPatchSheetUpdateConfigOperation
  | TemplateAssistantPatchSheetExportConfigOperation
  | TemplateAssistantPatchSheetContentOperation
  | TemplateAssistantPatchSheetSchemaOperation
  | TemplateAssistantPatchSheetLocksOperation
  | TemplateAssistantPatchGlobalInjectionConfigOperation;

export const TEMPLATE_ASSISTANT_OPERATION_NAMES: readonly TemplateAssistantOperation['op'][] = [
  'add_sheet', 'rename_sheet', 'delete_sheet', 'move_sheet',
  'patch_sheet_source_data', 'patch_sheet_update_config', 'patch_sheet_export_config',
  'patch_sheet_content', 'patch_sheet_schema', 'patch_sheet_locks',
  'patch_global_injection_config',
];

interface TemplateAssistantBaseDraft {
  readonly protocolVersion: 1 | 2;
  readonly mode: 'modify_current_template_incremental';
  readonly baseFingerprint: string;
  readonly selectedSheetKey: string;
  readonly summary: string;
  readonly warnings: readonly string[];
  readonly operations: readonly TemplateAssistantOperation[];
}

export interface TemplateAssistantDraftV1 extends TemplateAssistantBaseDraft {
  readonly protocolVersion: 1;
}

export interface TemplateAssistantDraftV2 extends TemplateAssistantBaseDraft {
  readonly protocolVersion: 2;
  readonly requestId: string;
  readonly atomic: true;
}

/** V3 full-sheet contract as returned by the model (single action envelope). */
export interface TemplateAssistantFullSheetV3 {
  readonly name: string;
  readonly domain: string;
  readonly type: string;
  readonly enable: boolean;
  readonly required: boolean;
  readonly content: readonly (readonly unknown[])[];
  readonly sourceData: Readonly<Record<string, unknown>>;
  readonly updateConfig: Readonly<Record<string, unknown>>;
  readonly exportConfig: Readonly<Record<string, unknown>>;
  readonly hiddenPhysicalColumns?: unknown;
  readonly tableAliases?: unknown;
  readonly columnAliases?: unknown;
}

export type TemplateAssistantV3Result =
  | { readonly action: 'replace'; readonly sheetKey: string; readonly sheet: TemplateAssistantFullSheetV3 }
  | { readonly action: 'create'; readonly insertAfterSheetKey?: string; readonly sheet: TemplateAssistantFullSheetV3 }
  | { readonly action: 'delete'; readonly sheetKey: string };

export interface TemplateAssistantDraftV3 {
  readonly protocolVersion: 3;
  readonly mode: 'single_sheet_full_replace';
  readonly requestId: string;
  readonly baseFingerprint: string;
  readonly atomic: true;
  readonly selectedSheetKey: string;
  readonly summary: string;
  readonly warnings: readonly string[];
  readonly result: TemplateAssistantV3Result;
}

export type TemplateAssistantDraft = TemplateAssistantDraftV1 | TemplateAssistantDraftV2 | TemplateAssistantDraftV3;

export function isTemplateAssistantV3Draft(draft: unknown): draft is TemplateAssistantDraftV3 {
  return isRecord(draft) && draft['protocolVersion'] === 3;
}

export interface TemplateAssistantPriorTurn {
  readonly user: string;
  readonly assistant?: string;
}

// ─── Compile Result Types ───────────────────────────────────────────────────

export interface TemplateAssistantDiff {
  addedSheets: Array<{ sheetKey: string; name: string }>;
  deletedSheets: Array<{ sheetKey: string; name: string }>;
  renamedSheets: Array<{ sheetKey: string; beforeName: string; afterName: string }>;
  movedSheets: Array<{ sheetKey: string; name: string; fromIndex: number; toIndex: number }>;
  patchedSourceDataSheets: Array<{ sheetKey: string; name: string; keys: string[] }>;
  patchedUpdateConfigSheets: Array<{ sheetKey: string; name: string; keys: string[] }>;
  patchedExportConfigSheets: Array<{ sheetKey: string; name: string; keys: string[] }>;
  patchedContentSheets: Array<{ sheetKey: string; name: string; changes: string[] }>;
  patchedSchemaSheets: Array<{ sheetKey: string; name: string; changes: string[] }>;
  patchedLockSheets: Array<{ sheetKey: string; name: string; changes: string[] }>;
  globalInjectionChanged: boolean;
}

export interface TemplateAssistantHighRiskItem {
  readonly type: 'delete_sheet' | 'patch_global_injection_config' | 'patch_sheet_schema';
  readonly label: string;
}

export interface TemplateAssistantLockRowChange {
  readonly rowIndex: number;
  readonly locked: boolean;
}

export interface TemplateAssistantLockColumnChange {
  readonly colIndex: number;
  readonly locked: boolean;
}

export interface TemplateAssistantLockCellChange {
  readonly rowIndex: number;
  readonly colIndex: number;
  readonly locked: boolean;
}

export interface TemplateAssistantLockChange {
  readonly sheetKey: string;
  readonly rows: TemplateAssistantLockRowChange[];
  readonly columns: TemplateAssistantLockColumnChange[];
  readonly cells: TemplateAssistantLockCellChange[];
  specialIndexLocked?: boolean;
}

export interface TemplateAssistantCompileResult {
  readonly candidateData: TableCatalog;
  readonly orderedSheetKeys: string[];
  readonly deletedSheetKeys: string[];
  readonly focusSheetKey: string | null;
  readonly diff: TemplateAssistantDiff;
  readonly highRiskItems: TemplateAssistantHighRiskItem[];
  readonly lockChanges: TemplateAssistantLockChange[];
  readonly schemaMigrationIntents: Record<string, unknown>;
}

export interface TemplateAssistantV3RowIdGuardFinding {
  readonly code: 'row_id_set_reduction';
  readonly sheetKey: string;
  readonly missingRowIds: string[];
}

// ─── Sheet Helpers ──────────────────────────────────────────────────────────

function createEmptyDiff(): TemplateAssistantDiff {
  return {
    addedSheets: [], deletedSheets: [], renamedSheets: [], movedSheets: [],
    patchedSourceDataSheets: [], patchedUpdateConfigSheets: [], patchedExportConfigSheets: [],
    patchedContentSheets: [], patchedSchemaSheets: [], patchedLockSheets: [],
    globalInjectionChanged: false,
  };
}

function getSheet(catalog: TableCatalog, sheetKey: string): TableSheet {
  const sheet = catalog[sheetKey];
  if (!sheet || typeof sheet !== 'object' || !('content' in sheet)) {
    throw new Error(`找不到目标表: ${sheetKey}`);
  }
  return sheet as TableSheet;
}

function tryGetSheet(catalog: TableCatalog, sheetKey: string): TableSheet | null {
  const sheet = catalog[sheetKey];
  if (!sheet || typeof sheet !== 'object' || !('content' in sheet)) return null;
  return sheet as TableSheet;
}

function headerOffset(sheet: TableSheet): number {
  const first = sheet.content[0]?.[0];
  return first === null || first === undefined || canonicalizeDisplayName(first) === 'row_id' ? 1 : 0;
}

function businessHeaders(sheet: TableSheet): string[] {
  const row = sheet.content[0] ?? [];
  return row.slice(headerOffset(sheet)).map((cell) => String(cell ?? '').trim());
}

function fullHeaderRow(sheet: TableSheet): TableCellValue[] {
  const row = (sheet.content[0] ?? []).slice();
  if (headerOffset(sheet) === 0) row.unshift('row_id');
  if (row[0] === null || row[0] === undefined) row[0] = 'row_id';
  return row;
}

const SUMMARY_OR_OUTLINE_NAME_PATTERN = /纪要|大纲|总结|编年史|summary|chronicle|outline/i;

function isSummaryOrOutlineSheet(sheet: TableSheet): boolean {
  return SUMMARY_OR_OUTLINE_NAME_PATTERN.test(sheet.name);
}

function getBaseOrderedSheetKeys(catalog: TableCatalog, sheetOrder: readonly string[] | null | undefined): string[] {
  const existing = getSortedSheets(catalog).map((entry) => entry.sheetKey);
  const order = Array.isArray(sheetOrder) ? sheetOrder.filter((key) => existing.includes(key)) : [];
  for (const key of existing) {
    if (!order.includes(key)) order.push(key);
  }
  return order;
}

function createUniqueSheetKey(catalog: TableCatalog, sheetName: string): string {
  const canonicalName = canonicalizeDisplayName(sheetName);
  const existing: Array<{ sheetKey: string; canonicalName: string }> = [];
  for (const { sheetKey, sheet } of getSortedSheets(catalog)) {
    if (canonicalizeDisplayName(sheet.name) === canonicalName) {
      throw new Error(`add_sheet 的表名「${sheetName}」与现有表重复`);
    }
    existing.push({ sheetKey, canonicalName: sheet.name });
  }
  const allocation = allocateStableSheetKeys([sheetName], { existing });
  const key = allocation.keys[0];
  if (allocation.diagnostics.length > 0 || !key) {
    throw new Error(`add_sheet 无法为表「${sheetName}」生成稳定 key`);
  }
  return key;
}

function insertAfterAnchor(ordered: string[], newKey: string, insertAfterSheetKey?: string): void {
  if (!insertAfterSheetKey) {
    ordered.push(newKey);
    return;
  }
  const idx = ordered.indexOf(insertAfterSheetKey);
  if (idx === -1) throw new Error(`add_sheet 的 insertAfterSheetKey 不存在: ${insertAfterSheetKey}`);
  ordered.splice(idx + 1, 0, newKey);
}

function moveSheetAroundAnchor(ordered: string[], sheetKey: string, beforeSheetKey?: string, afterSheetKey?: string): void {
  const anchorCount = Number(!!beforeSheetKey) + Number(!!afterSheetKey);
  if (anchorCount !== 1) throw new Error('move_sheet 必须且只能提供 beforeSheetKey 或 afterSheetKey 之一');
  const fromIndex = ordered.indexOf(sheetKey);
  if (fromIndex === -1) throw new Error(`move_sheet 目标表不存在: ${sheetKey}`);
  const anchorKey = beforeSheetKey || afterSheetKey || '';
  if (anchorKey === sheetKey) throw new Error('move_sheet 不能以自身为锚点');
  if (!ordered.includes(anchorKey)) throw new Error(`move_sheet 锚点不存在: ${anchorKey}`);
  ordered.splice(fromIndex, 1);
  const nextAnchorIndex = ordered.indexOf(anchorKey);
  ordered.splice(beforeSheetKey ? nextAnchorIndex : nextAnchorIndex + 1, 0, sheetKey);
}

function assertPatchTargetsCurrentSheet(
  opName: string,
  opSheetKey: string,
  currentSheetKey: string | null | undefined,
  selectedSheetKey: string | null | undefined,
  protocolVersion: 1 | 2,
): void {
  if (protocolVersion !== 1) return;
  if (opSheetKey !== String(selectedSheetKey || '')) {
    throw new Error(`${opName} 的 sheetKey 必须与 draft.selectedSheetKey 一致`);
  }
  if (currentSheetKey && opSheetKey !== currentSheetKey) {
    throw new Error(`${opName} 只能修改当前选中表`);
  }
}

function createTempRowId(catalog: TableCatalog, extraSheet?: TableSheet): string {
  const existing = new Set<string>();
  const collect = (rows: readonly TableRow[]): void => {
    for (const row of rows.slice(1)) {
      const id = String(row[0] ?? '').trim();
      if (id) existing.add(id);
    }
  };
  for (const { sheet } of getSortedSheets(catalog)) collect(sheet.content);
  if (extraSheet) collect(extraSheet.content);
  let seq = 1;
  while (existing.has(`row_tmp_${seq}`)) seq += 1;
  return `row_tmp_${seq}`;
}

function buildDefaultSourceData(sheetName: string, headers: readonly string[]): SheetSourceData {
  const primaryHeader = headers.find((h) => /名称|姓名|标题|编号|代号|ID|id/.test(h)) || headers[0] || '首列';
  const combined = [sheetName, ...headers].join('|');
  if (/战利品|背包|物品|掉落|素材|装备|loot|inventory/i.test(combined)) {
    return {
      note: [
        `记录${sheetName || '该表'}中的物品或战利品条目，一行代表一种可被持续追踪的物品。优先使用「${primaryHeader}」定位同一条目，避免把同名物品重复新增成多行。`,
        ...headers.map((h, i) => `- 列${i + 1}: ${h} - 请记录该物品的对应信息，并保持同一物品长期使用同一行更新。`),
      ].join('\n'),
      initNode: '当剧情、设定或当前场景已经明确存在初始物品、掉落物或库存时，先初始化最基础的真实条目；如果没有明确信息，不要编造。',
      insertNode: '当出现当前表中还没有记录的新物品、新战利品或新掉落来源时新增一行。',
      updateNode: '当已有物品的数量、状态、类别、描述或来源发生变化时更新原有行；如果只是数量变化，优先更新数量，不要重复新增同名物品。',
      deleteNode: '当物品被完全移除、耗尽、拾取后不再追踪或明确失效时删除；如果只是数量减少，优先更新而不是删后重建。',
    };
  }
  return {
    note: [
      `记录${sheetName || '该表'}中的条目。默认按一行一个条目理解；优先使用「${primaryHeader}」作为稳定标识。如果这是单行配置表，请在说明中明确“此表有且仅有一行”。`,
      ...headers.map((h, i) => `- 列${i + 1}: ${h} - 请补充这一列记录的具体含义与约束。`),
    ].join('\n'),
    initNode: '当该表为空且剧情、设定或现有资料已经明确存在应记录的内容时，先初始化最基础的真实条目；如果没有明确信息，不要编造。',
    insertNode: '当出现当前表中不存在、且应被记录的新条目时新增一行；如果这是单行表，不要新增，改为更新现有行。',
    updateNode: '当已记录条目的状态、数量、描述或其他字段发生变化时更新对应行；如果这是单行表，始终更新现有行。',
    deleteNode: '当条目已明确失效、移除、耗尽或不应继续保留时删除；如果这是单行表，通常不要删除。',
  };
}

function asRecordTarget(value: object): UnknownRecord {
  return value as unknown as UnknownRecord;
}

function applyUpdateConfigRecord(sheet: TableSheet, record: UnknownRecord): void {
  const numericKeys = ['uiSentinel', 'contextDepth', 'updateFrequency', 'batchSize', 'skipFloors'] as const;
  const cfg = sheet.updateConfig;
  for (const key of numericKeys) {
    const v = record[key];
    if (typeof v === 'number' && Number.isFinite(v)) cfg[key] = v;
  }
  if (typeof record['sendRowsSqlTemplate'] === 'string') {
    cfg.sendRowsSqlTemplate = record['sendRowsSqlTemplate'] as string;
  }
  const target = asRecordTarget(cfg);
  for (const extraKey of ['groupId', 'sendLatestRows']) {
    if (extraKey in record) target[extraKey] = cloneUnknown(record[extraKey]);
  }
}

function buildNewSheet(
  op: TemplateAssistantAddSheetOperation,
  newKey: string,
  orderNo: number,
  catalogForTempIds: TableCatalog,
): TableSheet {
  const sheetName = op.sheetName.trim();
  if (!sheetName) throw new Error('add_sheet 缺少 sheetName');
  let business = op.headers.map((h) => String(h).trim()).filter(Boolean);
  if (business[0] !== undefined && canonicalizeDisplayName(business[0]) === 'row_id') {
    business = business.slice(1);
  }
  if (business.length === 0) throw new Error('add_sheet 至少需要一个表头');
  assertHeadersUnique(business);
  const fullHeaders: TableCellValue[] = ['row_id', ...business];

  const sheet = createEmptySheet({ uid: newKey, name: sheetName, headers: fullHeaders, orderNo });

  // sourceData defaults + strict patch (ddl forbidden here — generated below).
  const defaults = buildDefaultSourceData(sheetName, business);
  sheet.sourceData = { ...sheet.sourceData, ...defaults };
  if (op.sourceData) {
    const target = asRecordTarget(sheet.sourceData);
    // Remove ddl from the strict target view so sourceData.ddl is rejected.
    const savedDdl = target['ddl'];
    delete target['ddl'];
    applyStrictPatch(target, cloneRecord(op.sourceData), 'sourceData.');
    if (savedDdl !== undefined) target['ddl'] = savedDdl;
  }

  // updateConfig defaults (incl. legacy extras) + strict patch.
  const updateDefaults: UnknownRecord = {
    uiSentinel: -1, contextDepth: -1, updateFrequency: -1, batchSize: -1, skipFloors: -1,
    sendLatestRows: -1, groupId: -1,
  };
  if (op.updateConfig) {
    applyStrictPatch(updateDefaults, cloneRecord(op.updateConfig), 'updateConfig.');
  }
  applyUpdateConfigRecord(sheet, updateDefaults);
  sheet.updateConfig.uiSentinel = -1;

  // exportConfig defaults + strict patch.
  if (op.exportConfig) {
    const exportRecord = asRecordTarget(sheet.exportConfig);
    applyStrictPatch(exportRecord, cloneRecord(op.exportConfig), 'exportConfig.');
    sheet.exportConfig.entryName = sheet.exportConfig.entryName || sheetName;
  }

  // New sheets must carry a valid DDL (legacy v2 parity).
  const tableSlug = toAsciiSlug(sheetName) || newKey;
  const generatedDdl = generateFallbackDDL(tableSlug, fullHeaders, sheetName);
  const validation = validateDDLTextAgainstHeaders(generatedDdl, fullHeaders);
  if (!validation.valid) {
    throw new Error(`add_sheet 生成的 DDL 非法: ${validation.message}`);
  }
  sheet.sourceData.ddl = generatedDdl;

  // Example / seed rows.
  const exampleSource = op.exampleRows ?? op.seedRows ?? [];
  for (const rawRow of exampleSource) {
    let row: TableRow;
    if (rawRow.length === fullHeaders.length) {
      row = rawRow.map(toCellValue);
      if (!String(row[0] ?? '').trim()) row[0] = createTempRowId(catalogForTempIds, sheet);
    } else if (rawRow.length === business.length) {
      row = [createTempRowId(catalogForTempIds, sheet), ...rawRow.map(toCellValue)];
    } else {
      throw new Error(`add_sheet exampleRows 行宽(${rawRow.length})与表头行宽(${fullHeaders.length})不一致`);
    }
    sheet.content.push(row);
  }
  return sheet;
}

// ─── Content / Schema / Lock Patches ────────────────────────────────────────

function applySheetContentPatch(sheet: TableSheet, sheetKey: string, patch: TemplateAssistantPatchSheetContentPatch, catalog: TableCatalog): string[] {
  const offset = headerOffset(sheet);
  const headers = businessHeaders(sheet);
  const changes: string[] = [];

  for (let index = 0; index < (patch.updateCells?.length ?? 0); index += 1) {
    const cellPatch = patch.updateCells![index]!;
    const row = sheet.content[cellPatch.rowNumber];
    if (!row) throw new Error(`patch_sheet_content.updateCells[${index}] 指向不存在的行: ${cellPatch.rowNumber}`);
    const colIndex = headers.indexOf(cellPatch.columnName);
    if (colIndex === -1) throw new Error(`patch_sheet_content.updateCells[${index}] 指向不存在的列: ${cellPatch.columnName}`);
    row[colIndex + offset] = cellPatch.value;
    changes.push(`改单元格: 第${cellPatch.rowNumber}行.${cellPatch.columnName}`);
  }

  const deleteRows = Array.from(new Set(patch.deleteRows ?? [])).sort((a, b) => b - a);
  for (let index = 0; index < deleteRows.length; index += 1) {
    const rowNumber = deleteRows[index]!;
    if (!Number.isInteger(rowNumber) || rowNumber <= 0 || !sheet.content[rowNumber]) {
      throw new Error(`patch_sheet_content.deleteRows[${index}] 指向不存在的行: ${rowNumber}`);
    }
  }
  for (const rowNumber of deleteRows) sheet.content.splice(rowNumber, 1);
  if (deleteRows.length > 0) {
    changes.push(`删除 ${deleteRows.length} 行（第 ${[...deleteRows].sort((a, b) => a - b).join(', ')} 行）`);
  }

  const addRows = patch.addRows ?? [];
  for (let index = 0; index < addRows.length; index += 1) {
    const rowPatch = addRows[index]!;
    for (const columnName of Object.keys(rowPatch)) {
      if (!headers.includes(columnName)) {
        throw new Error(`patch_sheet_content.addRows[${index}] 包含未知列: ${columnName}`);
      }
    }
    const width = Math.max(sheet.content[0]?.length ?? 0, offset + headers.length);
    const newRow: TableRow = new Array<TableCellValue>(width).fill('');
    newRow[0] = createTempRowId(catalog, sheet);
    headers.forEach((header, headerIndex) => {
      if (Object.prototype.hasOwnProperty.call(rowPatch, header)) {
        newRow[headerIndex + offset] = rowPatch[header] ?? '';
      }
    });
    sheet.content.push(newRow);
  }
  if (addRows.length > 0) changes.push(`新增 ${addRows.length} 行`);
  void sheetKey;
  return changes;
}

function applySheetSchemaPatch(sheet: TableSheet, patch: TemplateAssistantPatchSheetSchemaPatch): { changes: string[]; highRiskLabels: string[] } {
  const offset = headerOffset(sheet);
  const headerRow = sheet.content[0] ?? ['row_id'];
  const renameColumns = patch.renameColumns ?? [];
  const addColumns = patch.addColumns ?? [];
  const deleteColumns = patch.deleteColumns ?? [];
  const nextDdl = typeof patch.ddl === 'string' ? patch.ddl.trim() : '';
  const changes: string[] = [];
  const highRiskLabels: string[] = [];
  const hasExistingDdl = typeof sheet.sourceData.ddl === 'string' && sheet.sourceData.ddl.trim() !== '';
  let workingDdl = hasExistingDdl ? String(sheet.sourceData.ddl) : '';
  let ddlCommentChanged = false;
  let ddlPatched = false;

  // Baseline parity (compiler.ts at d681465c): when the model does not supply
  // a replacement DDL, patch the existing custom DDL in place — append or
  // remove single column definitions — so custom types/constraints/comments
  // survive instead of being regenerated from headers.

  for (let index = 0; index < renameColumns.length; index += 1) {
    const renamePatch = renameColumns[index]!;
    const from = assertNonEmptyColumnName(renamePatch.from, `patch_sheet_schema.renameColumns[${index}].from`);
    const to = assertNonEmptyColumnName(renamePatch.to, `patch_sheet_schema.renameColumns[${index}].to`);
    const headers = businessHeaders(sheet);
    const colIndex = headers.indexOf(from);
    if (colIndex === -1) throw new Error(`patch_sheet_schema.renameColumns[${index}] 指向不存在的列: ${from}`);
    if (headers.includes(to) && from !== to) {
      throw new Error(`patch_sheet_schema.renameColumns[${index}] 目标列名已存在: ${to}`);
    }
    headerRow[colIndex + offset] = to;
    changes.push(`列改名: ${from} -> ${to}`);
    if (workingDdl) {
      const ddlColumns = parseDDLColumnNames(workingDdl);
      const ddlColumnName = ddlColumns[colIndex + offset];
      if (ddlColumnName && decodeSqlIdentifier(ddlColumnName).toLowerCase() !== 'row_id') {
        const updated = updateDDLColumnComment(workingDdl, ddlColumnName, to);
        if (updated !== workingDdl) {
          workingDdl = updated;
          ddlCommentChanged = true;
        }
      }
    }
  }

  const deleteEntries = deleteColumns.map((columnName, index) => ({
    name: assertNonEmptyColumnName(columnName, `patch_sheet_schema.deleteColumns[${index}]`),
  }));
  const deleteWithIndex = deleteEntries
    .map((item) => {
      const headers = businessHeaders(sheet);
      const colIndex = headers.indexOf(item.name);
      if (colIndex === -1) throw new Error(`patch_sheet_schema.deleteColumns 指向不存在的列: ${item.name}`);
      return { ...item, colIndex };
    })
    .sort((a, b) => b.colIndex - a.colIndex);
  for (const { name, colIndex } of deleteWithIndex) {
    const droppedSqlColumn = workingDdl ? parseDDLColumnNames(workingDdl)[colIndex + offset] : undefined;
    headerRow.splice(colIndex + offset, 1);
    for (const row of sheet.content.slice(1)) row.splice(colIndex + offset, 1);
    changes.push(`删除列: ${name}`);
    highRiskLabels.push(`删除列: ${sheet.name}.${name}`);
    if (!nextDdl && workingDdl && droppedSqlColumn) {
      const patched = patchDDLForDroppedColumn(workingDdl, droppedSqlColumn);
      if (!patched) throw new Error(`patch_sheet_schema.deleteColumns 无法在既有 DDL 中删除列: ${name}`);
      workingDdl = patched;
      ddlPatched = true;
    }
  }

  for (let index = 0; index < addColumns.length; index += 1) {
    const columnPatch = addColumns[index]!;
    const name = assertNonEmptyColumnName(columnPatch.name, `patch_sheet_schema.addColumns[${index}].name`);
    const headers = businessHeaders(sheet);
    if (headers.includes(name)) {
      throw new Error(`patch_sheet_schema.addColumns[${index}] 目标列名已存在: ${name}`);
    }
    headerRow.push(name);
    const defaultValue = columnPatch.defaultValue ?? '';
    for (const row of sheet.content.slice(1)) row.push(defaultValue);
    changes.push(`新增列: ${name}`);
    if (!nextDdl && workingDdl) {
      const mappings = mapSqlColumnIdentifiers(fullHeaderRow(sheet)).mappings;
      const sqlColumn = mappings[mappings.length - 1]?.sqlName ?? '';
      const patched = sqlColumn ? patchDDLForAddedColumn(workingDdl, name, sqlColumn) : null;
      if (!patched) throw new Error(`patch_sheet_schema.addColumns 无法在既有 DDL 中新增列: ${name}`);
      workingDdl = patched;
      ddlPatched = true;
    }
  }

  assertHeadersUnique(businessHeaders(sheet));

  if (nextDdl) {
    const validation = validateDDLTextAgainstHeaders(nextDdl, fullHeaderRow(sheet));
    if (!validation.valid) throw new Error(`patch_sheet_schema.ddl 非法: ${validation.message}`);
    sheet.sourceData.ddl = nextDdl;
    changes.push('DDL 已更新');
    highRiskLabels.push(`更新 DDL: ${sheet.name}`);
  } else if (workingDdl && (ddlCommentChanged || ddlPatched)) {
    const validation = validateDDLTextAgainstHeaders(workingDdl, fullHeaderRow(sheet));
    if (!validation.valid) throw new Error(`patch_sheet_schema 在既有 DDL 上增删列后 DDL 非法: ${validation.message}`);
    sheet.sourceData.ddl = workingDdl;
    changes.push(ddlPatched ? 'DDL 已更新' : 'DDL 注释已同步');
  }

  return { changes, highRiskLabels };
}

function applySheetLockPatch(sheet: TableSheet, sheetKey: string, patch: TemplateAssistantPatchSheetLocksPatch): { changes: string[]; lockChange: TemplateAssistantLockChange } {
  const headers = businessHeaders(sheet);
  const rowCount = Math.max(0, sheet.content.length - 1);
  const changes: string[] = [];
  const normalized: TemplateAssistantLockChange = { sheetKey, rows: [], columns: [], cells: [] };

  for (let index = 0; index < (patch.rows?.length ?? 0); index += 1) {
    const item = patch.rows![index]!;
    if (!Number.isInteger(item.rowNumber) || item.rowNumber <= 0 || item.rowNumber > rowCount) {
      throw new Error(`patch_sheet_locks.rows[${index}] 指向不存在的行: ${item.rowNumber}`);
    }
    normalized.rows.push({ rowIndex: item.rowNumber - 1, locked: item.locked });
    changes.push(`${item.locked ? '锁定' : '解锁'}第${item.rowNumber}行`);
  }
  for (let index = 0; index < (patch.columns?.length ?? 0); index += 1) {
    const item = patch.columns![index]!;
    const columnName = assertNonEmptyColumnName(item.columnName, `patch_sheet_locks.columns[${index}].columnName`);
    const colIndex = headers.indexOf(columnName);
    if (colIndex === -1) throw new Error(`patch_sheet_locks.columns[${index}] 指向不存在的列: ${columnName}`);
    normalized.columns.push({ colIndex, locked: item.locked });
    changes.push(`${item.locked ? '锁定' : '解锁'}列: ${columnName}`);
  }
  for (let index = 0; index < (patch.cells?.length ?? 0); index += 1) {
    const item = patch.cells![index]!;
    if (!Number.isInteger(item.rowNumber) || item.rowNumber <= 0 || item.rowNumber > rowCount) {
      throw new Error(`patch_sheet_locks.cells[${index}] 指向不存在的行: ${item.rowNumber}`);
    }
    const columnName = assertNonEmptyColumnName(item.columnName, `patch_sheet_locks.cells[${index}].columnName`);
    const colIndex = headers.indexOf(columnName);
    if (colIndex === -1) throw new Error(`patch_sheet_locks.cells[${index}] 指向不存在的列: ${columnName}`);
    normalized.cells.push({ rowIndex: item.rowNumber - 1, colIndex, locked: item.locked });
    changes.push(`${item.locked ? '锁定' : '解锁'}单元格: 第${item.rowNumber}行.${columnName}`);
  }
  if (patch.specialIndexLocked !== undefined) {
    if (!isSummaryOrOutlineSheet(sheet)) {
      throw new Error('patch_sheet_locks.specialIndexLocked 仅支持纪要/大纲类表格');
    }
    normalized.specialIndexLocked = patch.specialIndexLocked;
    changes.push(`${patch.specialIndexLocked ? '启用' : '关闭'}编码索引列特殊锁定`);
  }
  return { changes, lockChange: normalized };
}

function hasAnyLockChange(change: TemplateAssistantLockChange): boolean {
  return change.rows.length > 0 || change.columns.length > 0 || change.cells.length > 0
    || typeof change.specialIndexLocked === 'boolean';
}

// ─── V3 Normalization ───────────────────────────────────────────────────────

const V3_AUX_SOURCE_KEYS = ['hiddenPhysicalColumns', 'tableAliases', 'columnAliases'] as const;

function normalizePlacement(raw: unknown, fallback: PlacementConfig): PlacementConfig {
  if (!isRecord(raw)) return { ...fallback };
  return {
    position: typeof raw['position'] === 'string' ? raw['position'] as string : fallback.position,
    depth: typeof raw['depth'] === 'number' && Number.isFinite(raw['depth']) ? raw['depth'] as number : fallback.depth,
    order: typeof raw['order'] === 'number' && Number.isFinite(raw['order']) ? raw['order'] as number : fallback.order,
  };
}

function normalizeExportConfig(raw: UnknownRecord, base: SheetExportConfig): SheetExportConfig {
  const out: SheetExportConfig = {
    enabled: typeof raw['enabled'] === 'boolean' ? raw['enabled'] : base.enabled,
    splitByRow: typeof raw['splitByRow'] === 'boolean' ? raw['splitByRow'] : base.splitByRow,
    entryName: typeof raw['entryName'] === 'string' ? raw['entryName'] : base.entryName,
    entryType: typeof raw['entryType'] === 'string' ? raw['entryType'] : base.entryType,
    keywords: typeof raw['keywords'] === 'string' ? raw['keywords'] : base.keywords,
    preventRecursion: typeof raw['preventRecursion'] === 'boolean' ? raw['preventRecursion'] : base.preventRecursion,
    injectionTemplate: typeof raw['injectionTemplate'] === 'string' ? raw['injectionTemplate'] : base.injectionTemplate,
    extraIndexEnabled: typeof raw['extraIndexEnabled'] === 'boolean' ? raw['extraIndexEnabled'] : base.extraIndexEnabled,
    extraIndexEntryName: typeof raw['extraIndexEntryName'] === 'string' ? raw['extraIndexEntryName'] : base.extraIndexEntryName,
    extraIndexColumns: Array.isArray(raw['extraIndexColumns'])
      ? (raw['extraIndexColumns'] as unknown[]).map((v) => String(v ?? ''))
      : base.extraIndexColumns.slice(),
    extraIndexColumnModes: isRecord(raw['extraIndexColumnModes'])
      ? cloneRecord(raw['extraIndexColumnModes'] as UnknownRecord) as Record<string, string>
      : { ...base.extraIndexColumnModes },
    extraIndexInjectionTemplate: typeof raw['extraIndexInjectionTemplate'] === 'string'
      ? raw['extraIndexInjectionTemplate'] : base.extraIndexInjectionTemplate,
    entryPlacement: normalizePlacement(raw['entryPlacement'], base.entryPlacement),
    extraIndexPlacement: normalizePlacement(raw['extraIndexPlacement'], base.extraIndexPlacement),
    fixedEntryPlacement: normalizePlacement(raw['fixedEntryPlacement'], base.fixedEntryPlacement),
    fixedIndexPlacement: normalizePlacement(raw['fixedIndexPlacement'], base.fixedIndexPlacement),
  };
  if (typeof raw['sqlInjectionTemplate'] === 'string') out.sqlInjectionTemplate = raw['sqlInjectionTemplate'] as string;
  else if (base.sqlInjectionTemplate !== undefined) out.sqlInjectionTemplate = base.sqlInjectionTemplate;
  if (typeof raw['injectIntoWorldbook'] === 'boolean') out.injectIntoWorldbook = raw['injectIntoWorldbook'];
  else if (base.injectIntoWorldbook !== undefined) out.injectIntoWorldbook = base.injectIntoWorldbook;
  // Preserve untyped extras (e.g. groupId) present in the raw record.
  const target = asRecordTarget(out);
  for (const key of Object.keys(raw)) {
    if (!(key in target)) target[key] = cloneUnknown(raw[key]);
  }
  return out;
}

function normalizeV3FullSheet(rawSheet: unknown, targetSheetKey: string, orderNo: number): TableSheet {
  if (!isRecord(rawSheet)) throw new Error('v3 必须返回完整 sheet 对象');
  const requiredKeys = ['name', 'domain', 'type', 'enable', 'required', 'content', 'sourceData', 'updateConfig', 'exportConfig'];
  for (const key of requiredKeys) {
    if (!Object.prototype.hasOwnProperty.call(rawSheet, key)) {
      throw new Error(`v3 sheet 缺少必填字段: ${key}`);
    }
  }
  const name = typeof rawSheet['name'] === 'string' ? (rawSheet['name'] as string).trim() : '';
  if (!name) throw new Error('v3 sheet.name 必须是非空字符串');
  if (typeof rawSheet['domain'] !== 'string' || !(rawSheet['domain'] as string).trim()) {
    throw new Error('v3 sheet.domain 必须是非空字符串');
  }
  if (typeof rawSheet['type'] !== 'string' || !(rawSheet['type'] as string).trim()) {
    throw new Error('v3 sheet.type 必须是非空字符串');
  }
  if (typeof rawSheet['enable'] !== 'boolean') throw new Error('v3 sheet.enable 必须是布尔值');
  if (typeof rawSheet['required'] !== 'boolean') throw new Error('v3 sheet.required 必须是布尔值');

  const contentRaw = rawSheet['content'];
  if (!Array.isArray(contentRaw) || contentRaw.length === 0) {
    throw new Error('v3 sheet.content 必须是非空二维数组');
  }
  const headerRaw = contentRaw[0];
  if (!Array.isArray(headerRaw)) throw new Error('v3 sheet.content[0]（表头行）必须是数组');
  const headerRow = headerRaw.map((item) => String(item ?? '').trim());
  if (headerRow[0] !== 'row_id') throw new Error('v3 sheet.content[0][0] 必须为 row_id');
  const business = headerRow.slice(1);
  if (business.length === 0) throw new Error('v3 sheet 至少需要一个业务表头');
  assertHeadersUnique(business);

  const content: TableRow[] = contentRaw.map((row, index) => {
    if (!Array.isArray(row)) throw new Error(`v3 sheet.content[${index}] 必须是数组`);
    if (row.length !== headerRow.length) {
      throw new Error(`v3 sheet.content[${index}] 行宽(${row.length})与表头行宽(${headerRow.length})不一致`);
    }
    return row.map(toCellValue);
  });

  const sourceRaw = rawSheet['sourceData'];
  if (!isRecord(sourceRaw)) throw new Error('v3 sheet.sourceData 必须是对象');
  const ddlText = typeof sourceRaw['ddl'] === 'string' ? (sourceRaw['ddl'] as string).trim() : '';
  if (!ddlText) throw new Error('v3 replace/create 必须提供非空 sourceData.ddl');
  const ddlValidation = validateDDLTextAgainstHeaders(ddlText, headerRow);
  if (!ddlValidation.valid) throw new Error(`v3 sheet.sourceData.ddl 非法: ${ddlValidation.message}`);

  const updateRaw = rawSheet['updateConfig'];
  if (!isRecord(updateRaw)) throw new Error('v3 sheet.updateConfig 必须是对象');
  const exportRaw = rawSheet['exportConfig'];
  if (!isRecord(exportRaw)) throw new Error('v3 sheet.exportConfig 必须是对象');

  const rowIdSet = new Set<string>();
  for (const row of content.slice(1)) {
    const rowId = String(row[0] ?? '').trim();
    if (!rowId) throw new Error('v3 sheet 数据行 row_id 不能为空');
    if (rowIdSet.has(rowId)) throw new Error(`v3 sheet 数据行 row_id 重复: ${rowId}`);
    rowIdSet.add(rowId);
  }

  const base = createEmptySheet({ uid: targetSheetKey || 'sheet_new', name, headers: headerRow, orderNo });
  const sourceData: SheetSourceData = {
    note: stringOrEmpty(sourceRaw['note']),
    initNode: stringOrEmpty(sourceRaw['initNode']),
    deleteNode: stringOrEmpty(sourceRaw['deleteNode']),
    updateNode: stringOrEmpty(sourceRaw['updateNode']),
    insertNode: stringOrEmpty(sourceRaw['insertNode']),
    ddl: ddlText,
  };
  for (const auxKey of V3_AUX_SOURCE_KEYS) {
    if (auxKey in sourceRaw) {
      (sourceData as unknown as UnknownRecord)[auxKey] = cloneUnknown(sourceRaw[auxKey]);
    }
  }
  const sheet: TableSheet = {
    ...base,
    name,
    content,
    sourceData,
    exportConfig: normalizeExportConfig(exportRaw, base.exportConfig),
  };
  applyUpdateConfigRecord(sheet, updateRaw);
  // Preserve every other raw updateConfig extra verbatim.
  const updateTarget = asRecordTarget(sheet.updateConfig);
  for (const key of Object.keys(updateRaw)) {
    if (!(key in updateTarget)) updateTarget[key] = cloneUnknown(updateRaw[key]);
  }
  // Legacy full-sheet identity fields live as extras on the vnext sheet.
  const sheetRecord = asRecordTarget(sheet);
  sheetRecord['domain'] = rawSheet['domain'];
  sheetRecord['type'] = rawSheet['type'];
  sheetRecord['enable'] = rawSheet['enable'];
  sheetRecord['required'] = rawSheet['required'];
  return sheet;
}

function mergeLocalExtras(normalized: TableSheet, local: TableSheet): void {
  const localUpdate = asRecordTarget(local.updateConfig);
  const targetUpdate = asRecordTarget(normalized.updateConfig);
  for (const key of ['groupId', 'sendLatestRows', 'sendRowsSqlTemplate']) {
    if (!(key in targetUpdate) && key in localUpdate) {
      targetUpdate[key] = cloneUnknown(localUpdate[key]);
    }
  }
  const localExport = asRecordTarget(local.exportConfig);
  const targetExport = asRecordTarget(normalized.exportConfig);
  if (!('groupId' in targetExport) && 'groupId' in localExport) {
    targetExport['groupId'] = cloneUnknown(localExport['groupId']);
  }
}

// ─── Draft Validation / Parsing ─────────────────────────────────────────────

function requireString(value: unknown, path: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${path} 必须是非空字符串`);
  return value;
}

function validateOperationShape(raw: unknown, index: number): TemplateAssistantOperation {
  if (!isRecord(raw)) throw new Error(`operations[${index}] 必须是对象`);
  const opName = typeof raw['op'] === 'string' ? raw['op'] : '';
  if (!(TEMPLATE_ASSISTANT_OPERATION_NAMES as readonly string[]).includes(opName)) {
    throw new Error(`operations[${index}] 不支持的操作: ${opName || '(缺失 op)'}`);
  }
  // Structural checks that do not need the catalog; the compiler re-validates
  // against live sheet state (headers, rows, strict patch keys).
  if (opName.startsWith('patch_sheet_') || opName === 'rename_sheet' || opName === 'delete_sheet' || opName === 'move_sheet') {
    requireString(raw['sheetKey'], `operations[${index}].sheetKey`);
  }
  if (opName === 'rename_sheet') requireString(raw['newName'], `operations[${index}].newName`);
  if (opName === 'add_sheet') {
    requireString(raw['sheetName'], `operations[${index}].sheetName`);
    if (!Array.isArray(raw['headers']) || raw['headers'].length === 0) {
      throw new Error(`operations[${index}].headers 必须是非空数组`);
    }
  }
  if (opName.startsWith('patch_sheet_') || opName === 'patch_global_injection_config') {
    if (!isRecord(raw['patch'])) throw new Error(`operations[${index}].patch 必须是对象`);
  }
  if (opName === 'patch_sheet_content') {
    const patch = raw['patch'] as UnknownRecord;
    for (const key of Object.keys(patch)) {
      if (!['updateCells', 'addRows', 'deleteRows'].includes(key)) {
        throw new Error(`patch_sheet_content.patch 包含未知字段: ${key}`);
      }
    }
    const hasAny = ['updateCells', 'addRows', 'deleteRows'].some(
      (k) => Array.isArray(patch[k]) && (patch[k] as unknown[]).length > 0,
    );
    if (!hasAny) throw new Error('patch_sheet_content 至少需要 updateCells、addRows、deleteRows 之一');
  }
  if (opName === 'patch_sheet_schema') {
    const patch = raw['patch'] as UnknownRecord;
    for (const key of Object.keys(patch)) {
      if (!['renameColumns', 'addColumns', 'deleteColumns', 'ddl', 'migrationIntent'].includes(key)) {
        throw new Error(`patch_sheet_schema.patch 包含未知字段: ${key}`);
      }
    }
    const hasAny = ['renameColumns', 'addColumns', 'deleteColumns'].some(
      (k) => Array.isArray(patch[k]) && (patch[k] as unknown[]).length > 0,
    ) || typeof patch['ddl'] === 'string';
    if (!hasAny) throw new Error('patch_sheet_schema 至少需要 renameColumns、addColumns、deleteColumns、ddl 之一');
  }
  if (opName === 'patch_sheet_locks') {
    const patch = raw['patch'] as UnknownRecord;
    for (const key of Object.keys(patch)) {
      if (!['rows', 'columns', 'cells', 'specialIndexLocked'].includes(key)) {
        throw new Error(`patch_sheet_locks.patch 包含未知字段: ${key}`);
      }
    }
    const hasAny = ['rows', 'columns', 'cells'].some(
      (k) => Array.isArray(patch[k]) && (patch[k] as unknown[]).length > 0,
    ) || typeof patch['specialIndexLocked'] === 'boolean';
    if (!hasAny) throw new Error('patch_sheet_locks 至少需要 rows、columns、cells、specialIndexLocked 之一');
  }
  if (opName === 'patch_sheet_source_data' && isRecord(raw['patch'])
    && Object.prototype.hasOwnProperty.call(raw['patch'], 'ddl')) {
    throw new Error('patch_sheet_source_data 不能直接修改 ddl，请改用 patch_sheet_schema.ddl');
  }
  return cloneUnknown(raw) as unknown as TemplateAssistantOperation;
}

function validateV3Draft(raw: UnknownRecord): TemplateAssistantDraftV3 {
  if (raw['mode'] !== 'single_sheet_full_replace') {
    throw new Error('assistant draft.mode 非法（v3 必须为 single_sheet_full_replace）');
  }
  requireString(raw['requestId'], 'assistant draft.requestId');
  if (raw['atomic'] !== true) throw new Error('assistant draft.atomic 目前必须为 true');
  const result = raw['result'];
  if (!isRecord(result)) throw new Error('v3 draft.result 必须存在且为对象');
  const action = typeof result['action'] === 'string' ? result['action'] : '';
  if (action !== 'replace' && action !== 'create' && action !== 'delete') {
    throw new Error('v3 result.action 必须为 replace / create / delete 之一');
  }
  if (action === 'replace' || action === 'delete') {
    requireString(result['sheetKey'], 'v3 result.sheetKey');
  }
  if (action === 'replace' || action === 'create') {
    if (!isRecord(result['sheet'])) throw new Error('v3 result.sheet 必须是完整 sheet 对象');
    // Deep sheet checks happen in normalizeV3FullSheet during compile.
  }
  return cloneUnknown(raw) as unknown as TemplateAssistantDraftV3;
}

/** Validates an unknown AI draft object into a typed TemplateAssistantDraft. */
export function validateTemplateAssistantDraft(draft: unknown): TemplateAssistantDraft {
  if (!isRecord(draft)) throw new Error('assistant draft 必须是对象');
  const version = draft['protocolVersion'];
  if (version !== 1 && version !== 2 && version !== 3) {
    throw new Error('assistant draft.protocolVersion 必须为 1、2 或 3');
  }
  if (typeof draft['baseFingerprint'] !== 'string' || !(draft['baseFingerprint'] as string).trim()) {
    throw new Error('assistant draft.baseFingerprint 缺失');
  }
  if (typeof draft['selectedSheetKey'] !== 'string' || !(draft['selectedSheetKey'] as string).trim()) {
    throw new Error('assistant draft.selectedSheetKey 必须是非空字符串');
  }
  if (typeof draft['summary'] !== 'string') throw new Error('assistant draft.summary 必须是字符串');
  if (!Array.isArray(draft['warnings'])) throw new Error('assistant draft.warnings 必须是数组');

  if (version === 3) return validateV3Draft(draft);

  if (draft['mode'] !== 'modify_current_template_incremental') {
    throw new Error('assistant draft.mode 非法');
  }
  if (!Array.isArray(draft['operations'])) throw new Error('assistant draft.operations 必须是数组');
  if (version === 2) {
    requireString(draft['requestId'], 'assistant draft.requestId');
    if (draft['atomic'] !== true) throw new Error('assistant draft.atomic 目前必须为 true');
  }
  const operations = (draft['operations'] as unknown[]).map((op, i) => validateOperationShape(op, i));
  const normalized: UnknownRecord = {
    ...cloneRecord(draft),
    protocolVersion: version,
    operations,
  };
  return normalized as unknown as TemplateAssistantDraft;
}

function getLastTaggedDraftText(aiText: string): string {
  const matches = Array.from(aiText.matchAll(/<templateAssistantDraft>([\s\S]*?)<\/templateAssistantDraft>/g));
  const last = matches[matches.length - 1];
  if (!last?.[1]) throw new Error('AI 响应中未找到 <templateAssistantDraft> 标签');
  return last[1].trim();
}

function stripCodeFences(aiText: string): string {
  return aiText
    .replace(/```(?:json)?\s*/gi, '')
    .replace(/```/g, '')
    .trim();
}

function extractFallbackDraftJson(aiText: string): string {
  const candidates: number[] = [];
  for (let i = 0; i < aiText.length; i += 1) {
    if (aiText[i] === '{') candidates.push(i);
  }
  const parseable: string[] = [];
  for (const start of candidates) {
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < aiText.length; i += 1) {
      const ch = aiText[i]!;
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') inString = true;
      else if (ch === '{') depth += 1;
      else if (ch === '}') {
        depth -= 1;
        if (depth === 0) {
          const candidate = aiText.slice(start, i + 1);
          try {
            JSON.parse(candidate);
            parseable.push(candidate);
          } catch {
            // Not a standalone JSON object starting here; keep scanning.
          }
          break;
        }
      }
    }
  }
  // Prefer the outermost protocol-bearing draft object over inner fragments
  // (e.g. a single operation object inside the draft).
  const draftLike = parseable.find((candidate) => candidate.includes('"protocolVersion"'));
  if (draftLike) return draftLike;
  const first = parseable[0];
  if (first) return first;
  throw new Error('AI 响应中的 JSON 对象未闭合（缺少匹配的 } ）');
}

/** Parses an AI completion (tagged / fenced / bare JSON) into a validated draft. */
export function parseTemplateAssistantDraft(aiText: string): TemplateAssistantDraft {
  let jsonText: string;
  try {
    jsonText = getLastTaggedDraftText(aiText);
  } catch {
    try {
      jsonText = getLastTaggedDraftText(stripCodeFences(aiText));
    } catch {
      jsonText = extractFallbackDraftJson(aiText);
    }
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch (err) {
    throw new Error(`assistant draft JSON 解析失败: ${err instanceof Error ? err.message : '未知错误'}`);
  }
  return validateTemplateAssistantDraft(parsed);
}

// ─── V1/V2 Compile ──────────────────────────────────────────────────────────

export interface CompileTemplateAssistantDraftInput {
  readonly catalog?: TableCatalog;
  /** Legacy alias for catalog. */
  readonly tempData?: TableCatalog;
  readonly sheetOrder?: readonly string[] | null;
  readonly currentSheetKey?: string | null;
  readonly draft: unknown;
}

export function compileTemplateAssistantDraft(input: CompileTemplateAssistantDraftInput): TemplateAssistantCompileResult {
  const sourceCatalog = input.catalog ?? input.tempData;
  if (!sourceCatalog || typeof sourceCatalog !== 'object') throw new Error('缺少 tempData');
  const draft = validateTemplateAssistantDraft(input.draft);
  if (draft.protocolVersion === 3) {
    return compileTemplateAssistantDraftV3(sourceCatalog, input.sheetOrder, input.currentSheetKey, draft);
  }
  return compileTemplateAssistantDraftV12(sourceCatalog, input.sheetOrder, input.currentSheetKey, draft);
}

function compileTemplateAssistantDraftV12(
  tempData: TableCatalog,
  sheetOrder: readonly string[] | null | undefined,
  currentSheetKey: string | null | undefined,
  draft: TemplateAssistantDraftV1 | TemplateAssistantDraftV2,
): TemplateAssistantCompileResult {
  const protocolVersion = draft.protocolVersion;
  const candidateData = cloneCatalogPreservingExtras(tempData);
  const orderedSheetKeys = getBaseOrderedSheetKeys(candidateData, sheetOrder);
  const deletedSheetKeys: string[] = [];
  const highRiskItems: TemplateAssistantHighRiskItem[] = [];
  const lockChanges: TemplateAssistantLockChange[] = [];
  const schemaMigrationIntents: Record<string, unknown> = {};
  const diff = createEmptyDiff();
  let focusSheetKey: string | null = currentSheetKey || draft.selectedSheetKey || null;

  for (const op of draft.operations) {
    switch (op.op) {
      case 'add_sheet': {
        const newKey = createUniqueSheetKey(candidateData, op.sheetName);
        const newSheet = buildNewSheet(op, newKey, orderedSheetKeys.length, candidateData);
        candidateData[newKey] = newSheet;
        insertAfterAnchor(orderedSheetKeys, newKey, op.insertAfterSheetKey);
        focusSheetKey = newKey;
        diff.addedSheets.push({ sheetKey: newKey, name: newSheet.name });
        break;
      }
      case 'rename_sheet': {
        const sheet = getSheet(candidateData, op.sheetKey);
        const beforeName = sheet.name;
        const afterName = op.newName.trim();
        if (!afterName) throw new Error('rename_sheet 缺少 newName');
        sheet.name = afterName;
        if (sheet.exportConfig.entryName === beforeName) sheet.exportConfig.entryName = afterName;
        diff.renamedSheets.push({ sheetKey: op.sheetKey, beforeName, afterName });
        break;
      }
      case 'delete_sheet': {
        const sheet = getSheet(candidateData, op.sheetKey);
        const name = sheet.name || op.sheetKey;
        diff.deletedSheets.push({ sheetKey: op.sheetKey, name });
        if (!deletedSheetKeys.includes(op.sheetKey)) deletedSheetKeys.push(op.sheetKey);
        highRiskItems.push({ type: 'delete_sheet', label: `删除表: ${name}` });
        delete candidateData[op.sheetKey];
        const idx = orderedSheetKeys.indexOf(op.sheetKey);
        if (idx >= 0) orderedSheetKeys.splice(idx, 1);
        if (focusSheetKey === op.sheetKey) focusSheetKey = null;
        break;
      }
      case 'move_sheet': {
        const beforeIndex = orderedSheetKeys.indexOf(op.sheetKey);
        const sheet = getSheet(candidateData, op.sheetKey);
        moveSheetAroundAnchor(orderedSheetKeys, op.sheetKey, op.beforeSheetKey, op.afterSheetKey);
        const afterIndex = orderedSheetKeys.indexOf(op.sheetKey);
        if (beforeIndex !== afterIndex) {
          diff.movedSheets.push({ sheetKey: op.sheetKey, name: sheet.name || op.sheetKey, fromIndex: beforeIndex, toIndex: afterIndex });
        }
        break;
      }
      case 'patch_sheet_source_data': {
        assertPatchTargetsCurrentSheet(op.op, op.sheetKey, currentSheetKey, draft.selectedSheetKey, protocolVersion);
        const sheet = getSheet(candidateData, op.sheetKey);
        if (Object.prototype.hasOwnProperty.call(op.patch, 'ddl')) {
          throw new Error('patch_sheet_source_data 不能直接修改 ddl，请改用 patch_sheet_schema.ddl');
        }
        applyStrictPatch(asRecordTarget(sheet.sourceData), cloneRecord(op.patch as UnknownRecord));
        diff.patchedSourceDataSheets.push({ sheetKey: op.sheetKey, name: sheet.name, keys: listPatchLeafKeys(op.patch) });
        break;
      }
      case 'patch_sheet_update_config': {
        assertPatchTargetsCurrentSheet(op.op, op.sheetKey, currentSheetKey, draft.selectedSheetKey, protocolVersion);
        const sheet = getSheet(candidateData, op.sheetKey);
        const target = asRecordTarget(sheet.updateConfig);
        // Legacy extras (groupId/sendLatestRows/sendRowsSqlTemplate) are valid patch targets.
        for (const extra of ['groupId', 'sendLatestRows', 'sendRowsSqlTemplate']) {
          if (!(extra in target) && Object.prototype.hasOwnProperty.call(op.patch, extra)) {
            target[extra] = extra === 'sendRowsSqlTemplate' ? '' : -1;
          }
        }
        applyStrictPatch(target, cloneRecord(op.patch as UnknownRecord));
        sheet.updateConfig.uiSentinel = -1;
        diff.patchedUpdateConfigSheets.push({ sheetKey: op.sheetKey, name: sheet.name, keys: listPatchLeafKeys(op.patch) });
        break;
      }
      case 'patch_sheet_export_config': {
        assertPatchTargetsCurrentSheet(op.op, op.sheetKey, currentSheetKey, draft.selectedSheetKey, protocolVersion);
        const sheet = getSheet(candidateData, op.sheetKey);
        applyStrictPatch(asRecordTarget(sheet.exportConfig), cloneRecord(op.patch));
        diff.patchedExportConfigSheets.push({ sheetKey: op.sheetKey, name: sheet.name, keys: listPatchLeafKeys(op.patch) });
        break;
      }
      case 'patch_sheet_content': {
        assertPatchTargetsCurrentSheet(op.op, op.sheetKey, currentSheetKey, draft.selectedSheetKey, protocolVersion);
        const sheet = getSheet(candidateData, op.sheetKey);
        const changes = applySheetContentPatch(sheet, op.sheetKey, op.patch, candidateData);
        diff.patchedContentSheets.push({ sheetKey: op.sheetKey, name: sheet.name, changes });
        break;
      }
      case 'patch_sheet_schema': {
        assertPatchTargetsCurrentSheet(op.op, op.sheetKey, currentSheetKey, draft.selectedSheetKey, protocolVersion);
        const sheet = getSheet(candidateData, op.sheetKey);
        const schemaResult = applySheetSchemaPatch(sheet, op.patch);
        if (op.patch.migrationIntent !== undefined) {
          schemaMigrationIntents[op.sheetKey] = cloneUnknown(op.patch.migrationIntent);
        }
        diff.patchedSchemaSheets.push({ sheetKey: op.sheetKey, name: sheet.name, changes: schemaResult.changes });
        for (const label of schemaResult.highRiskLabels) {
          highRiskItems.push({ type: 'patch_sheet_schema', label });
        }
        break;
      }
      case 'patch_sheet_locks': {
        assertPatchTargetsCurrentSheet(op.op, op.sheetKey, currentSheetKey, draft.selectedSheetKey, protocolVersion);
        const sheet = getSheet(candidateData, op.sheetKey);
        const lockResult = applySheetLockPatch(sheet, op.sheetKey, op.patch);
        diff.patchedLockSheets.push({ sheetKey: op.sheetKey, name: sheet.name, changes: lockResult.changes });
        if (hasAnyLockChange(lockResult.lockChange)) lockChanges.push(lockResult.lockChange);
        break;
      }
      case 'patch_global_injection_config': {
        if (!candidateData.mate || typeof candidateData.mate !== 'object') {
          throw new Error('patch_global_injection_config 缺少 mate.globalInjectionConfig');
        }
        const before = JSON.stringify(candidateData.mate.globalInjectionConfig);
        applyStrictPatch(asRecordTarget(candidateData.mate.globalInjectionConfig), cloneRecord(op.patch));
        diff.globalInjectionChanged = JSON.stringify(candidateData.mate.globalInjectionConfig) !== before;
        if (diff.globalInjectionChanged) {
          highRiskItems.push({ type: 'patch_global_injection_config', label: '修改全局注入配置' });
        }
        break;
      }
    }
  }

  orderedSheetKeys.forEach((sheetKey, index) => {
    const sheet = tryGetSheet(candidateData, sheetKey);
    if (sheet) sheet.orderNo = index;
  });
  if (focusSheetKey && !tryGetSheet(candidateData, focusSheetKey)) {
    focusSheetKey = orderedSheetKeys[0] ?? null;
  }
  return {
    candidateData,
    orderedSheetKeys,
    deletedSheetKeys,
    focusSheetKey,
    diff,
    highRiskItems,
    lockChanges,
    schemaMigrationIntents,
  };
}

// ─── V3 Compile ─────────────────────────────────────────────────────────────

function compileTemplateAssistantDraftV3(
  tempData: TableCatalog,
  sheetOrder: readonly string[] | null | undefined,
  currentSheetKey: string | null | undefined,
  draft: TemplateAssistantDraftV3,
): TemplateAssistantCompileResult {
  const candidateData = cloneCatalogPreservingExtras(tempData);
  const orderedSheetKeys = getBaseOrderedSheetKeys(candidateData, sheetOrder);
  const deletedSheetKeys: string[] = [];
  const highRiskItems: TemplateAssistantHighRiskItem[] = [];
  const diff = createEmptyDiff();
  const result = draft.result;
  let focusSheetKey: string | null = null;

  if (result.action === 'replace') {
    const local = getSheet(candidateData, result.sheetKey);
    const beforeName = local.name || result.sheetKey;
    const normalized = normalizeV3FullSheet(result.sheet, result.sheetKey, orderedSheetKeys.indexOf(result.sheetKey));
    normalized.uid = local.uid || result.sheetKey;
    // Hidden columns / aliases live only locally; the model snapshot omits
    // them, so restore local values (or drop) instead of trusting the echo.
    for (const auxKey of V3_AUX_SOURCE_KEYS) {
      const localSource = asRecordTarget(local.sourceData);
      if (auxKey in localSource && localSource[auxKey] !== undefined) {
        asRecordTarget(normalized.sourceData)[auxKey] = cloneUnknown(localSource[auxKey]);
      } else {
        delete asRecordTarget(normalized.sourceData)[auxKey];
      }
    }
    mergeLocalExtras(normalized, local);
    const beforeDdl = String(local.sourceData.ddl ?? '');
    const afterDdl = String(normalized.sourceData.ddl ?? '');
    if (beforeDdl && afterDdl && beforeDdl !== afterDdl) {
      highRiskItems.push({ type: 'patch_sheet_schema', label: `更新 DDL: ${normalized.name || beforeName}` });
    }
    candidateData[result.sheetKey] = normalized;
    diff.patchedContentSheets.push({ sheetKey: result.sheetKey, name: normalized.name || beforeName, changes: ['单表完整替换'] });
    if (beforeDdl !== afterDdl) {
      diff.patchedSchemaSheets.push({ sheetKey: result.sheetKey, name: normalized.name || beforeName, changes: ['DDL 已更新'] });
    }
    if (beforeName !== normalized.name) {
      diff.renamedSheets.push({ sheetKey: result.sheetKey, beforeName, afterName: normalized.name });
    }
    focusSheetKey = result.sheetKey;
  } else if (result.action === 'create') {
    const probe = normalizeV3FullSheet(result.sheet, '', orderedSheetKeys.length);
    const newKey = createUniqueSheetKey(candidateData, probe.name);
    const normalized = normalizeV3FullSheet(result.sheet, newKey, orderedSheetKeys.length);
    normalized.uid = newKey;
    candidateData[newKey] = normalized;
    insertAfterAnchor(orderedSheetKeys, newKey, result.insertAfterSheetKey);
    diff.addedSheets.push({ sheetKey: newKey, name: normalized.name });
    focusSheetKey = newKey;
  } else {
    const local = getSheet(candidateData, result.sheetKey);
    const name = local.name || result.sheetKey;
    diff.deletedSheets.push({ sheetKey: result.sheetKey, name });
    deletedSheetKeys.push(result.sheetKey);
    highRiskItems.push({ type: 'delete_sheet', label: `删除表: ${name}` });
    delete candidateData[result.sheetKey];
    const idx = orderedSheetKeys.indexOf(result.sheetKey);
    if (idx >= 0) orderedSheetKeys.splice(idx, 1);
    focusSheetKey = String(currentSheetKey || '') === result.sheetKey
      ? (orderedSheetKeys[0] ?? null)
      : (String(currentSheetKey || '') || orderedSheetKeys[0] || null);
  }

  orderedSheetKeys.forEach((sheetKey, index) => {
    const sheet = tryGetSheet(candidateData, sheetKey);
    if (sheet) sheet.orderNo = index;
  });
  if (focusSheetKey && !tryGetSheet(candidateData, focusSheetKey)) {
    focusSheetKey = orderedSheetKeys[0] ?? null;
  }
  return {
    candidateData,
    orderedSheetKeys,
    deletedSheetKeys,
    focusSheetKey,
    diff,
    highRiskItems,
    lockChanges: [],
    schemaMigrationIntents: {},
  };
}

// ─── Cumulative Compile & Row-Id Guard ──────────────────────────────────────

export interface TemplateAssistantCumulativeCompileInput {
  readonly baselineData: TableCatalog;
  readonly baselineSheetOrder?: readonly string[] | null;
  readonly candidateData: TableCatalog;
  readonly candidateSheetOrder?: readonly string[] | null;
  readonly focusSheetKey?: string | null;
}

export function buildTemplateAssistantCumulativeCompileResult(
  input: TemplateAssistantCumulativeCompileInput,
): TemplateAssistantCompileResult {
  if (!input.baselineData) throw new Error('缺少 baselineData');
  if (!input.candidateData) throw new Error('缺少 candidateData');
  const candidateData = cloneCatalogPreservingExtras(input.candidateData);
  const baselineOrdered = getBaseOrderedSheetKeys(input.baselineData, input.baselineSheetOrder);
  const orderedSheetKeys = getBaseOrderedSheetKeys(candidateData, input.candidateSheetOrder);
  const baselineSet = new Set(baselineOrdered);
  const candidateSet = new Set(orderedSheetKeys);
  const deletedSheetKeys = baselineOrdered.filter((k) => !candidateSet.has(k));
  const addedSheetKeys = orderedSheetKeys.filter((k) => !baselineSet.has(k));
  const baselineCommon = baselineOrdered.filter((k) => candidateSet.has(k));
  const candidateCommon = orderedSheetKeys.filter((k) => baselineSet.has(k));
  const diff = createEmptyDiff();
  const highRiskItems: TemplateAssistantHighRiskItem[] = [];

  for (const sheetKey of addedSheetKeys) {
    const sheet = tryGetSheet(candidateData, sheetKey);
    diff.addedSheets.push({ sheetKey, name: sheet?.name || sheetKey });
  }
  for (const sheetKey of deletedSheetKeys) {
    const sheet = tryGetSheet(input.baselineData, sheetKey);
    const name = sheet?.name || sheetKey;
    diff.deletedSheets.push({ sheetKey, name });
    highRiskItems.push({ type: 'delete_sheet', label: `删除表: ${name}` });
  }
  baselineCommon.forEach((sheetKey, commonIndex) => {
    const before = tryGetSheet(input.baselineData, sheetKey);
    const after = tryGetSheet(candidateData, sheetKey);
    if (!before || !after) return;
    const beforeName = before.name || '';
    const afterName = after.name || '';
    if (beforeName !== afterName) {
      diff.renamedSheets.push({ sheetKey, beforeName, afterName });
    }
    const candidateCommonIndex = candidateCommon.indexOf(sheetKey);
    if (candidateCommonIndex !== commonIndex) {
      diff.movedSheets.push({
        sheetKey,
        name: afterName || beforeName || sheetKey,
        fromIndex: baselineOrdered.indexOf(sheetKey),
        toIndex: orderedSheetKeys.indexOf(sheetKey),
      });
    }
    const changedSource = listChangedLeafKeys(before.sourceData, after.sourceData);
    if (changedSource.length > 0) {
      diff.patchedSourceDataSheets.push({ sheetKey, name: afterName || beforeName || sheetKey, keys: changedSource });
    }
    const changedUpdate = listChangedLeafKeys(before.updateConfig, after.updateConfig);
    if (changedUpdate.length > 0) {
      diff.patchedUpdateConfigSheets.push({ sheetKey, name: afterName || beforeName || sheetKey, keys: changedUpdate });
    }
    const changedExport = listChangedLeafKeys(before.exportConfig, after.exportConfig);
    if (changedExport.length > 0) {
      diff.patchedExportConfigSheets.push({ sheetKey, name: afterName || beforeName || sheetKey, keys: changedExport });
    }
    if (!isSameValue(before.content, after.content)) {
      diff.patchedContentSheets.push({ sheetKey, name: afterName || beforeName || sheetKey, changes: ['内容已修改'] });
    }
    const beforeDdl = String(before.sourceData.ddl ?? '');
    const afterDdl = String(after.sourceData.ddl ?? '');
    if (beforeDdl !== afterDdl) {
      diff.patchedSchemaSheets.push({ sheetKey, name: afterName || beforeName || sheetKey, changes: ['DDL 已更新'] });
      highRiskItems.push({ type: 'patch_sheet_schema', label: `更新 DDL: ${afterName || beforeName || sheetKey}` });
    }
  });

  diff.globalInjectionChanged = !isSameValue(
    input.baselineData.mate?.globalInjectionConfig,
    candidateData.mate?.globalInjectionConfig,
  );
  if (diff.globalInjectionChanged) {
    highRiskItems.push({ type: 'patch_global_injection_config', label: '修改全局注入配置' });
  }

  orderedSheetKeys.forEach((sheetKey, index) => {
    const sheet = tryGetSheet(candidateData, sheetKey);
    if (sheet) sheet.orderNo = index;
  });

  let focusSheetKey = input.focusSheetKey ?? null;
  if (!focusSheetKey || !tryGetSheet(candidateData, focusSheetKey)) {
    focusSheetKey = orderedSheetKeys[0] ?? null;
  }
  return {
    candidateData,
    orderedSheetKeys,
    deletedSheetKeys,
    focusSheetKey,
    diff,
    highRiskItems,
    lockChanges: [],
    schemaMigrationIntents: {},
  };
}

function extractRowIds(catalog: TableCatalog, sheetKey: string): string[] {
  const sheet = tryGetSheet(catalog, sheetKey);
  if (!sheet) return [];
  return sheet.content.slice(1)
    .map((row) => String(row[0] ?? '').trim())
    .filter(Boolean);
}

/**
 * V3 row_id shrink guard: when a replace target silently loses baseline rows
 * (and the user did not explicitly ask to delete rows), report the missing
 * row_ids so the caller can require high-risk confirmation before applying.
 */
export function collectV3RowIdGuardFindings(
  baselineData: TableCatalog,
  candidateData: TableCatalog,
  sheetKey: string,
  userRequest: string,
): TemplateAssistantV3RowIdGuardFinding[] {
  if (!tryGetSheet(baselineData, sheetKey) || !tryGetSheet(candidateData, sheetKey)) return [];
  const baselineIds = extractRowIds(baselineData, sheetKey);
  const candidateIds = new Set(extractRowIds(candidateData, sheetKey));
  const missingRowIds = baselineIds.filter((id) => !candidateIds.has(id));
  if (missingRowIds.length === 0) return [];
  const explicitDeleteIntent = /删除|删掉|删去|移除|去掉|清除|drop|delete|remove/i.test(userRequest);
  if (explicitDeleteIntent) return [];
  return [{ code: 'row_id_set_reduction', sheetKey, missingRowIds }];
}

export function hasV3RowIdSetReduction(findings: readonly TemplateAssistantV3RowIdGuardFinding[]): boolean {
  return findings.length > 0;
}

// ─── Legacy _ACU Aliases ────────────────────────────────────────────────────

export const compileTemplateAssistantDraft_ACU = compileTemplateAssistantDraft;
export const buildTemplateAssistantCumulativeCompileResult_ACU = buildTemplateAssistantCumulativeCompileResult;
export const collectV3RowIdGuardFindings_ACU = collectV3RowIdGuardFindings;
export const hasV3RowIdSetReduction_ACU = hasV3RowIdSetReduction;
export const parseTemplateAssistantDraft_ACU = parseTemplateAssistantDraft;
export const validateTemplateAssistantDraft_ACU = validateTemplateAssistantDraft;
export const isTemplateAssistantV3Draft_ACU = isTemplateAssistantV3Draft;
export type TemplateAssistantOperation_ACU = TemplateAssistantOperation;
export type TemplateAssistantDraft_ACU = TemplateAssistantDraft;
export type TemplateAssistantCompileResult_ACU = TemplateAssistantCompileResult;
export type TemplateAssistantDiff_ACU = TemplateAssistantDiff;
export type TemplateAssistantLockChange_ACU = TemplateAssistantLockChange;
