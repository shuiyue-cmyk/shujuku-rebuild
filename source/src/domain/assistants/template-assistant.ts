/**
 * domain/assistants/template-assistant.ts — Schema-safe template proposal
 * compiler, AI-assisted change planner, and atomic catalog applier.
 *
 * Zero global mutable state, zero side-effect imports, zero legacy imports.
 */

import { NOOP_LOGGER, type Logger } from '../../core/contracts';
import {
  canonicalizeDisplayName,
  decodeSqlIdentifier,
  PhysicalTableNameCollisionError,
  mapSqlColumnIdentifiers,
  resolvePhysicalTableName,
  resolvePhysicalTableNames,
} from '../../core/sheet-identity';
import {
  generateFallbackDDL,
  parseDDLColumnNames,
  parseDDLTableName,
} from '../../core/sql-ddl';
import {
  createEmptySheet,
  getSortedSheets,
  isSheetKey,
  type TableCatalog,
  type TableCellValue,
  type TableRow,
  type TableSheet,
} from '../../core/table-model';
import { cloneCatalogPreservingExtras, cloneSheetPreservingExtras } from '../table/sheet-extras';
import type { IAiGateway, ITableDomain } from '../contracts';
import type {
  ITemplateAssistantDomain,
  TemplateChangeOperation,
  TemplateProposalCompileResult,
} from '../m5-contracts';
import {
  collectV3RowIdGuardFindings,
  compileTemplateAssistantDraft,
  parseTemplateAssistantDraft,
  patchDDLForAddedColumn,
  patchDDLForDroppedColumn,
  updateDDLColumnComment,
  validateDDLTextAgainstHeaders,
  type TemplateAssistantCompileResult,
  type TemplateAssistantDraft,
  type TemplateAssistantPriorTurn,
  type TemplateAssistantV3RowIdGuardFinding,
} from './template-assistant-compiler';
import { buildTemplateAssistantEmbeddedReferenceText } from './template-assistant-reference-docs';

// NOTE: compiler/reference-docs symbols are re-exported by the assistants
// barrel (index.ts) to avoid ambiguous star-export names.

export interface TemplateAssistantServiceOptions {
  readonly aiGateway?: IAiGateway;
  readonly tableDomain?: ITableDomain;
  readonly logger?: Logger;
}

/** Baseline (d681465c) default draft protocol: v3 single-sheet full replace. */
export const DEFAULT_TEMPLATE_ASSISTANT_PROTOCOL_VERSION = 3 as const;
/** Baseline default repair retries: one self-correction attempt on parse/validate/fingerprint/preflight failure. */
export const DEFAULT_TEMPLATE_ASSISTANT_MAX_REPAIR_RETRIES = 1;
/** Baseline transport attempts for transient 408/429/5xx/network failures. */
export const TEMPLATE_ASSISTANT_MAX_TRANSPORT_ATTEMPTS = 3;

export interface TemplateAssistantPromptSegment {
  readonly role: string;
  readonly content: string;
  readonly deletable?: boolean;
  readonly pinned?: boolean;
}

export interface SchemaMigrationPreflightInput {
  readonly baselineData: TableCatalog;
  readonly candidateData: TableCatalog;
  readonly intents: Readonly<Record<string, unknown>>;
}

export type SchemaMigrationPreflightHook = (
  input: SchemaMigrationPreflightInput,
) => readonly string[] | Promise<readonly string[]>;

export interface ProposeChangesFromAiOptions {
  readonly presetId?: string;
  readonly promptSegments?: readonly TemplateAssistantPromptSegment[];
  readonly anchorSheetKey?: string;
  /** Legacy draft protocol version: 1/2 = incremental ops, 3 = single-sheet full replace. Defaults to 3 (baseline). */
  readonly protocolVersion?: 1 | 2 | 3;
  /** Ordered prior conversation turns (user/assistant pairs) for multi-turn sessions. */
  readonly priorTurns?: readonly TemplateAssistantPriorTurn[];
  /** Flat role/content history alternative to priorTurns. */
  readonly history?: readonly { readonly role: 'user' | 'assistant'; readonly content: string }[];
  readonly sheetOrder?: readonly string[] | null;
  /**
   * Repair retries after parse/validation/fingerprint/preflight failure:
   * the error text is fed back to the model for one self-correction attempt.
   * Defaults to {@link DEFAULT_TEMPLATE_ASSISTANT_MAX_REPAIR_RETRIES} (1, baseline);
   * pass 0 to disable.
   */
  readonly maxRepairRetries?: number;
  /** Base delay (ms) for transport retry backoff. Defaults to 800 (baseline); tests may pass 0. */
  readonly retryBaseDelayMs?: number;
  /** Optional schema-migration preflight run against the compiled candidate before it is accepted/applied. */
  readonly schemaMigrationPreflight?: SchemaMigrationPreflightHook;
}

const VALID_OPERATION_KINDS: ReadonlySet<TemplateChangeOperation['kind']> = new Set([
  'add_sheet',
  'drop_sheet',
  'rename_sheet',
  'add_column',
  'drop_column',
  'rename_column',
  'update_ddl',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isTableCellValue(value: unknown): value is TableCellValue {
  return value === null || typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value));
}

function isValidOperationKind(value: unknown): value is TemplateChangeOperation['kind'] {
  return typeof value === 'string' && VALID_OPERATION_KINDS.has(value as TemplateChangeOperation['kind']);
}

function cloneOperation(op: TemplateChangeOperation): TemplateChangeOperation {
  const cloned: {
    kind: TemplateChangeOperation['kind'];
    sheetKey: string;
    sheetName?: string;
    columnName?: string;
    newColumnName?: string;
    ddl?: string;
    headers?: readonly TableCellValue[];
  } = {
    kind: op.kind,
    sheetKey: op.sheetKey,
  };
  if (op.sheetName !== undefined) cloned.sheetName = op.sheetName;
  if (op.columnName !== undefined) cloned.columnName = op.columnName;
  if (op.newColumnName !== undefined) cloned.newColumnName = op.newColumnName;
  if (op.ddl !== undefined) cloned.ddl = op.ddl;
  if (op.headers !== undefined) cloned.headers = op.headers.slice();
  return cloned;
}

function getSheetFromCatalog(catalog: TableCatalog, sheetKey: string): TableSheet | null {
  if (!isSheetKey(sheetKey)) return null;
  const entry = catalog[sheetKey];
  if (entry && typeof entry === 'object' && 'content' in entry) {
    return entry as TableSheet;
  }
  return null;
}

function getMaxOrderNo(catalog: TableCatalog): number {
  const sorted = getSortedSheets(catalog);
  let max = -1;
  for (const entry of sorted) {
    if (typeof entry.sheet.orderNo === 'number' && entry.sheet.orderNo > max) {
      max = entry.sheet.orderNo;
    }
  }
  return max;
}

function tryBuildFallbackDdl(sheetKey: string, sheet: TableSheet): string | null {
  const headers = sheet.content[0];
  if (!headers || headers.length === 0) return null;
  try {
    const physicalName = resolvePhysicalTableName(sheet.name, sheetKey);
    return generateFallbackDDL(physicalName, headers, sheet.name);
  } catch {
    return null;
  }
}

/**
 * AI-21: after a column add/drop/rename, prefer patching the sheet's existing
 * custom DDL in place (preserving custom types, constraints and comments).
 * Only when the patched DDL fails validation do we fall back to regenerating
 * fallback DDL from headers (previous behavior blindly overwrote always).
 */
function applyPatchedDdlOrFallback(
  sheetKey: string,
  sheet: TableSheet,
  patchedDdl: string | null,
  warnings: string[],
): void {
  const existing = sheet.sourceData.ddl;
  if (existing && existing.trim() && patchedDdl && patchedDdl !== existing) {
    // Comment-aware validation (compiler parity): a renamed Chinese header
    // keeps its English physical column and matches via the synced `-- 新表头`
    // comment, so custom definitions survive the rename.
    const check = validateDDLTextAgainstHeaders(patchedDdl, sheet.content[0] ?? []);
    if (check.valid) {
      sheet.sourceData.ddl = patchedDdl.trim();
      return;
    }
    warnings.push(`Sheet "${sheetKey}": custom DDL could not be patched in place; regenerated fallback DDL.`);
  } else if (existing && existing.trim() && patchedDdl === existing) {
    // Patch was a no-op (e.g. comment already correct): keep the existing DDL
    // only while it still validates against the new headers; otherwise the
    // column line could not be located (e.g. single-line DDL) and we regenerate.
    if (validateDDLTextAgainstHeaders(existing, sheet.content[0] ?? []).valid) {
      return;
    }
    warnings.push(`Sheet "${sheetKey}": custom DDL could not be patched in place; regenerated fallback DDL.`);
  }
  const fallbackDdl = tryBuildFallbackDdl(sheetKey, sheet);
  if (fallbackDdl) {
    sheet.sourceData.ddl = fallbackDdl;
  }
}

function validateDdl(
  ddl: string,
  label: string,
): { ok: true; tableName: string; columns: string[]; warnings: string[] } | { ok: false; error: string } {
  const trimmed = ddl.trim();
  if (!trimmed) {
    return { ok: false, error: `${label}: DDL statement must not be empty.` };
  }
  const tableName = parseDDLTableName(trimmed);
  if (!tableName) {
    return { ok: false, error: `${label}: Unable to parse CREATE TABLE table name from DDL.` };
  }
  const columns = parseDDLColumnNames(trimmed);
  if (columns.length === 0) {
    return { ok: false, error: `${label}: DDL must declare at least one column.` };
  }
  const firstColDecoded = decodeSqlIdentifier(columns[0]).toLowerCase();
  if (firstColDecoded !== 'row_id') {
    return {
      ok: false,
      error: `${label}: First DDL column is "${columns[0]}", expected "row_id" (column 0 must be row_id).`,
    };
  }
  return { ok: true, tableName, columns, warnings: [] };
}

/**
 * Deterministic schema fingerprint of a catalog (sheet keys, names, order,
 * header rows and DDL). Used as the optimistic-concurrency token between
 * compile and apply: data-only edits do not change it, schema edits do.
 */
export function computeCatalogFingerprint(catalog: TableCatalog): string {
  const parts: string[] = [];
  for (const { sheetKey, sheet } of getSortedSheets(catalog)) {
    const headers = (sheet.content[0] ?? []).map((cell) => (cell === null ? 'row_id' : String(cell)));
    parts.push(`${sheetKey}|${sheet.name}|${sheet.orderNo ?? ''}|${headers.join(',')}|${sheet.sourceData.ddl ?? ''}`);
  }
  const text = parts.join('\n');
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return `fnv1a:${(hash >>> 0).toString(16).padStart(8, '0')}:${text.length}`;
}

export type TemplateProposalCompileResultWithFingerprint =
  TemplateProposalCompileResult & {
    readonly baseCatalogFingerprint: string;
    /** Legacy draft + compile details when the AI used the V1/V2/V3 draft protocol. */
    readonly draft?: TemplateAssistantDraft;
    readonly compileResult?: TemplateAssistantCompileResult;
    readonly lockChanges?: TemplateAssistantCompileResult['lockChanges'];
    readonly diff?: TemplateAssistantCompileResult['diff'];
    readonly highRiskItems?: TemplateAssistantCompileResult['highRiskItems'];
    readonly orderedSheetKeys?: readonly string[];
    readonly deletedSheetKeys?: readonly string[];
    readonly focusSheetKey?: string | null;
    readonly v3RowIdGuardFindings?: readonly TemplateAssistantV3RowIdGuardFinding[];
    readonly aiRawText?: string;
    /** Number of repair retries consumed before this result (AI-19). */
    readonly repairRetriesUsed?: number;
  };

/** Result of the legacy draft-protocol generation path (V2 incremental / V3 full replace). */
export interface TemplateAssistantDraftProposalResult {
  readonly draft: TemplateAssistantDraft | null;
  readonly aiRawText: string;
  readonly messages: readonly { readonly role: string; readonly content: string }[];
  readonly compileResult: TemplateAssistantCompileResult | null;
  readonly operations: readonly TemplateChangeOperation[];
  readonly previewCatalog: TableCatalog | null;
  readonly valid: boolean;
  readonly errors: readonly string[];
  readonly warnings: readonly string[];
  readonly baseCatalogFingerprint: string;
  readonly v3RowIdGuardFindings: readonly TemplateAssistantV3RowIdGuardFinding[];
  readonly lockChanges: TemplateAssistantCompileResult['lockChanges'];
  readonly repairRetriesUsed?: number;
}

function validateDdlAgainstSheet(
  label: string,
  ddlColumns: readonly string[],
  ddlTableName: string,
  expectedPhysicalName: string,
  headers: readonly TableCellValue[],
): string | null {
  const actualTable = decodeSqlIdentifier(ddlTableName).toLowerCase();
  const expectedTable = decodeSqlIdentifier(expectedPhysicalName).toLowerCase();
  if (actualTable !== expectedTable) {
    return `${label}: DDL table name "${ddlTableName}" does not match expected physical table "${expectedPhysicalName}".`;
  }
  const expectedColumns = mapSqlColumnIdentifiers(headers).mappings.map((m) => m.sqlName.toLowerCase());
  const actualColumns = ddlColumns.map((col) => decodeSqlIdentifier(col).toLowerCase());
  if (actualColumns.length !== expectedColumns.length) {
    return `${label}: DDL declares ${actualColumns.length} columns but headers declare ${expectedColumns.length}; they must match.`;
  }
  for (let i = 0; i < expectedColumns.length; i += 1) {
    if (actualColumns[i] !== expectedColumns[i]) {
      return `${label}: DDL column #${i + 1} "${ddlColumns[i]}" does not match header "${String(headers[i] ?? '')}" (expected "${expectedColumns[i]}").`;
    }
  }
  return null;
}

function findColumnIndex(headers: readonly TableCellValue[], targetColumnName: string): number {
  const targetCanonical = canonicalizeDisplayName(targetColumnName);
  if (!targetCanonical) return -1;
  for (let i = 0; i < headers.length; i += 1) {
    if (canonicalizeDisplayName(headers[i]) === targetCanonical) {
      return i;
    }
  }
  return -1;
}

function extractJsonPayload(raw: string): string {
  const trimmed = raw.trim();
  const fencedMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fencedMatch && fencedMatch[1]) {
    return fencedMatch[1].trim();
  }
  return trimmed;
}

function parseOperationItem(item: unknown, index: number): { op?: TemplateChangeOperation; error?: string } {
  if (!isRecord(item)) {
    return { error: `Operation #${index + 1} must be an object.` };
  }
  const kindRaw = item.kind;
  if (!isValidOperationKind(kindRaw)) {
    return { error: `Operation #${index + 1} has invalid kind "${String(kindRaw ?? '')}".` };
  }
  const sheetKeyRaw = item.sheetKey;
  if (typeof sheetKeyRaw !== 'string' || !sheetKeyRaw.trim()) {
    return { error: `Operation #${index + 1} (${kindRaw}) must specify a non-empty sheetKey.` };
  }

  const op: {
    kind: TemplateChangeOperation['kind'];
    sheetKey: string;
    sheetName?: string;
    columnName?: string;
    newColumnName?: string;
    ddl?: string;
    headers?: TableCellValue[];
  } = {
    kind: kindRaw,
    sheetKey: sheetKeyRaw.trim(),
  };

  if (item.sheetName !== undefined) {
    if (typeof item.sheetName !== 'string') {
      return { error: `Operation #${index + 1} (${kindRaw}): sheetName must be a string.` };
    }
    op.sheetName = item.sheetName;
  }
  if (item.columnName !== undefined) {
    if (typeof item.columnName !== 'string') {
      return { error: `Operation #${index + 1} (${kindRaw}): columnName must be a string.` };
    }
    op.columnName = item.columnName;
  }
  if (item.newColumnName !== undefined) {
    if (typeof item.newColumnName !== 'string') {
      return { error: `Operation #${index + 1} (${kindRaw}): newColumnName must be a string.` };
    }
    op.newColumnName = item.newColumnName;
  }
  if (item.ddl !== undefined) {
    if (typeof item.ddl !== 'string') {
      return { error: `Operation #${index + 1} (${kindRaw}): ddl must be a string.` };
    }
    op.ddl = item.ddl;
  }
  if (item.headers !== undefined) {
    if (!Array.isArray(item.headers) || !item.headers.every(isTableCellValue)) {
      return { error: `Operation #${index + 1} (${kindRaw}): headers must be an array of string/number/null values.` };
    }
    op.headers = item.headers.slice();
  }

  return { op };
}

/**
 * Parses and runtime-validates a JSON array (or `{ operations: [...] }` object)
 * of template change operations from an AI completion string.
 */
export function parseTemplateOperationsFromAiResponse(
  rawResponse: string,
): { readonly operations: readonly TemplateChangeOperation[]; readonly error?: string } {
  const payload = extractJsonPayload(rawResponse);
  if (!payload) {
    return { operations: [], error: 'AI returned an empty response; expected JSON operations.' };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { operations: [], error: `Failed to parse AI template operations JSON: ${message}` };
  }

  let rawOps: unknown[];
  if (Array.isArray(parsed)) {
    rawOps = parsed;
  } else if (isRecord(parsed) && Array.isArray(parsed.operations)) {
    rawOps = parsed.operations;
  } else {
    return {
      operations: [],
      error: 'AI JSON payload must be an array of operations or an object with an "operations" array.',
    };
  }

  const operations: TemplateChangeOperation[] = [];
  for (let i = 0; i < rawOps.length; i += 1) {
    const itemResult = parseOperationItem(rawOps[i], i);
    if (itemResult.error || !itemResult.op) {
      return { operations: [], error: itemResult.error ?? `Invalid operation #${i + 1}.` };
    }
    operations.push(itemResult.op);
  }

  return { operations };
}

function buildCatalogSchemaSummary(catalog: TableCatalog): string {
  const sheets = getSortedSheets(catalog);
  if (sheets.length === 0) {
    return '(empty catalog — no sheets)';
  }
  const lines: string[] = [];
  for (const { sheetKey, sheet } of sheets) {
    const headers = (sheet.content[0] ?? []).map(cell => (cell === null ? 'row_id' : String(cell)));
    lines.push(`- ${sheetKey} ("${sheet.name}"): columns=[${headers.join(', ')}]`);
    if (sheet.sourceData.ddl) {
      lines.push(`  ddl: ${sheet.sourceData.ddl.replace(/\s+/g, ' ').trim()}`);
    }
  }
  return lines.join('\n');
}

function normalizeSheetSnapshotForDiff(sheet: TableSheet): string {
  return JSON.stringify(sheet);
}

function normalizePromptRole(raw: string): 'system' | 'user' | 'assistant' {
  const lowered = raw.trim().toLowerCase();
  if (lowered === 'system') return 'system';
  if (lowered === 'assistant') return 'assistant';
  return 'user';
}

const TEMPLATE_ASSISTANT_SYSTEM_PROMPT = [
  'You are the UnbirthDB Template Assistant.',
  'Propose schema modifications strictly as a JSON array of operations (no prose outside JSON).',
  'Allowed operation kinds:',
  '- {"kind":"add_sheet","sheetKey":"sheet_xxx","sheetName":"Display","headers":["row_id","ColA"],"ddl":"CREATE TABLE ..."}',
  '- {"kind":"drop_sheet","sheetKey":"sheet_xxx"}',
  '- {"kind":"rename_sheet","sheetKey":"sheet_xxx","sheetName":"NewDisplay"}',
  '- {"kind":"add_column","sheetKey":"sheet_xxx","columnName":"NewCol"}',
  '- {"kind":"drop_column","sheetKey":"sheet_xxx","columnName":"OldCol"} (NEVER drop row_id)',
  '- {"kind":"rename_column","sheetKey":"sheet_xxx","columnName":"OldCol","newColumnName":"NewCol"} (NEVER rename row_id)',
  '- {"kind":"update_ddl","sheetKey":"sheet_xxx","ddl":"CREATE TABLE ..."}',
  'Preserve column 0 as row_id and avoid duplicate column names or physical table name collisions.',
].join('\n');

// ─── Legacy Draft Protocol: Placeholders, Payload & Messages ────────────────
// Ported from service/template-assistant/service.ts at d681465c (settings
// singleton access removed; segments are passed in explicitly).

export const TEMPLATE_ASSISTANT_REFERENCE_DOCS_PLACEHOLDER = '{{assistant.referenceDocs}}';
export const TEMPLATE_ASSISTANT_PLACEHOLDER_USER_REQUEST = '$1';
export const TEMPLATE_ASSISTANT_PLACEHOLDER_CURRENT_SHEET = '$2';
export const TEMPLATE_ASSISTANT_PLACEHOLDER_ALL_SHEETS = '$3';
export const TEMPLATE_ASSISTANT_PLACEHOLDER_PROTOCOL = '$4';

export interface TemplateAssistantPlaceholderDoc {
  readonly token: string;
  readonly label: string;
  readonly description: string;
  readonly kind: 'data' | 'reference';
}

export const TEMPLATE_ASSISTANT_PLACEHOLDER_DOCS: readonly TemplateAssistantPlaceholderDoc[] = [
  { token: '$1', label: '用户输入', description: '本轮改表需求原文。删除后 AI 收不到需求，且历史上下文将追加到提示词末尾。', kind: 'data' },
  { token: '$2', label: '当前表格结构', description: '当前选中表的 sheetKey 与结构快照。', kind: 'data' },
  { token: '$3', label: '全局表格结构', description: '全部表格结构快照、表数量与全局注入配置。', kind: 'data' },
  { token: '$4', label: '表格结构协议（规则）', description: '表格结构指纹与协议约束。删除后 AI 拿不到结构指纹，草稿校验将失败。', kind: 'data' },
  { token: TEMPLATE_ASSISTANT_REFERENCE_DOCS_PLACEHOLDER, label: '语法参考文档', description: '本地语法文档原文嵌入。删除后系统会自动追加到最后一张 SYSTEM 卡末尾。', kind: 'reference' },
];

/** Placeholder -> payload key partition (complete coverage, legacy parity). */
export const TEMPLATE_ASSISTANT_PAYLOAD_PARTITION: Readonly<Record<string, readonly string[]>> = {
  [TEMPLATE_ASSISTANT_PLACEHOLDER_USER_REQUEST]: ['userRequest'],
  [TEMPLATE_ASSISTANT_PLACEHOLDER_CURRENT_SHEET]: ['selectedSheetKey', 'selectedSheet'],
  [TEMPLATE_ASSISTANT_PLACEHOLDER_ALL_SHEETS]: ['sheetCount', 'allSheets', 'globalInjectionConfig'],
  [TEMPLATE_ASSISTANT_PLACEHOLDER_PROTOCOL]: ['baseFingerprint', 'constraints'],
};

export const TEMPLATE_ASSISTANT_CORE_PROTOCOL_MARKER = '[ACU 改表助手核心协议]';

export function stringifyPlaceholderValue(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  try {
    return JSON.stringify(value) ?? '{}';
  } catch {
    return '{}';
  }
}

/**
 * Single-scan placeholder expansion. Callback replacement never interprets
 * `$` sequences in values, and already-substituted text is never rescanned
 * (no cross-token contamination). Unknown tokens are left untouched.
 */
export function applyTemplateAssistantPlaceholders(content: string, valueMap: Readonly<Record<string, string>>): string {
  return String(content || '').replace(
    /\$[1-4]|\{\{assistant\.referenceDocs\}\}/g,
    (matched: string): string => (
      Object.prototype.hasOwnProperty.call(valueMap, matched) ? (valueMap[matched] ?? matched) : matched
    ),
  );
}

const SOURCE_DATA_SNAPSHOT_KEYS = ['note', 'initNode', 'insertNode', 'updateNode', 'deleteNode'] as const;

function buildSheetSnapshot(
  catalog: TableCatalog,
  sheetKey: string,
  options: { includeDdl: boolean; includeContent: boolean },
): Record<string, unknown> | null {
  const sheet = getSheetFromCatalog(catalog, sheetKey);
  if (!sheet) return null;
  const sourceData: Record<string, unknown> = {};
  for (const key of SOURCE_DATA_SNAPSHOT_KEYS) {
    sourceData[key] = sheet.sourceData[key];
  }
  if (options.includeDdl && sheet.sourceData.ddl !== undefined) sourceData['ddl'] = sheet.sourceData.ddl;
  if (sheet.sourceData.hiddenPhysicalColumns !== undefined) sourceData['hiddenPhysicalColumns'] = sheet.sourceData.hiddenPhysicalColumns.slice();
  if (sheet.sourceData.tableAliases !== undefined) sourceData['tableAliases'] = sheet.sourceData.tableAliases.slice();
  if (sheet.sourceData.columnAliases !== undefined) sourceData['columnAliases'] = JSON.parse(JSON.stringify(sheet.sourceData.columnAliases)) as unknown;
  const snapshot: Record<string, unknown> = {
    sheetKey,
    uid: sheet.uid,
    name: sheet.name,
    orderNo: sheet.orderNo,
    headers: (sheet.content[0] ?? []).slice(),
    sourceData,
    updateConfig: JSON.parse(JSON.stringify(sheet.updateConfig)) as unknown,
    exportConfig: JSON.parse(JSON.stringify(sheet.exportConfig)) as unknown,
  };
  if (options.includeContent) snapshot['content'] = JSON.parse(JSON.stringify(sheet.content)) as unknown;
  if (sheet.seedRows !== undefined) snapshot['seedRows'] = JSON.parse(JSON.stringify(sheet.seedRows)) as unknown;
  const sheetRecord = sheet as unknown as Record<string, unknown>;
  for (const extraKey of ['domain', 'type', 'enable', 'required']) {
    if (extraKey in sheetRecord) snapshot[extraKey] = sheetRecord[extraKey];
  }
  return snapshot;
}

export interface BuildTemplateAssistantPayloadInput {
  readonly catalog: TableCatalog;
  readonly currentSheetKey?: string | null;
  readonly userRequest: string;
  readonly protocolVersion?: 2 | 3;
  readonly baseFingerprint?: string;
}

/** Builds the $1-$4 payload object (8 top-level keys, legacy partition parity). Defaults to v3 (baseline AI-20). */
export function buildUserPromptPayload(input: BuildTemplateAssistantPayloadInput): Record<string, unknown> {
  const protocolVersion: 2 | 3 = input.protocolVersion === 2 ? 2 : 3;
  const includeDdl = protocolVersion === 3;
  const selectedSheetKey = input.currentSheetKey || '';
  const allSnapshots = getSortedSheets(input.catalog)
    .map((entry) => buildSheetSnapshot(input.catalog, entry.sheetKey, { includeDdl, includeContent: includeDdl }))
    .filter((snapshot): snapshot is Record<string, unknown> => snapshot !== null);
  return {
    userRequest: String(input.userRequest || '').trim(),
    baseFingerprint: input.baseFingerprint ?? computeCatalogFingerprint(input.catalog),
    selectedSheetKey,
    selectedSheet: selectedSheetKey
      ? buildSheetSnapshot(input.catalog, selectedSheetKey, { includeDdl, includeContent: includeDdl })
      : null,
    sheetCount: allSnapshots.length,
    allSheets: allSnapshots,
    globalInjectionConfig: JSON.parse(JSON.stringify(input.catalog.mate.globalInjectionConfig)) as unknown,
    constraints: {
      protocolVersion,
      requestIdRequired: protocolVersion === 2,
      atomicOnly: true,
      allowCrossSheetPatch: protocolVersion === 2,
      patchSourceDataForbidDdl: protocolVersion === 2,
      sourceDataAllowedKeys: [...SOURCE_DATA_SNAPSHOT_KEYS],
      contentPatchRowNumberBase: 1,
      lockPatchRowNumberBase: 1,
      ddlMustPreserveHeaderOrder: true,
      ddlChineseHeadersRequireCommentMapping: true,
      ddlChineseHeadersForbidChinesePhysicalNames: true,
      ...(protocolVersion === 3
        ? {
            singleSheetFullReplace: true,
            singleResultEnvelope: true,
            forbidFieldLevelPatch: true,
            forbidGlobalConfigModification: true,
            replaceRequiresCompleteSheetAndDdl: true,
            createRequiresCompleteSheetAndDdl: true,
            deleteRequiresExplicitAction: true,
            missingUntargetedSheetsKeptUnchanged: true,
            rowIdSetGuardEnabled: true,
            rowIdReductionRequiresHighRiskConfirmation: true,
            contextBudgetEnabled: true,
          }
        : {
            allowStructuredContentPatch: true,
            allowStructuredSchemaPatch: true,
            allowStructuredLockPatch: true,
          }),
    },
  };
}

export function buildAssistantPlaceholderContext(
  payload: Readonly<Record<string, unknown>>,
  referenceText: string,
): Record<string, string> {
  return {
    [TEMPLATE_ASSISTANT_PLACEHOLDER_USER_REQUEST]: stringifyPlaceholderValue(payload['userRequest']),
    [TEMPLATE_ASSISTANT_PLACEHOLDER_CURRENT_SHEET]: stringifyPlaceholderValue({
      selectedSheetKey: payload['selectedSheetKey'],
      selectedSheet: payload['selectedSheet'],
    }),
    [TEMPLATE_ASSISTANT_PLACEHOLDER_ALL_SHEETS]: stringifyPlaceholderValue({
      sheetCount: payload['sheetCount'],
      allSheets: payload['allSheets'],
      globalInjectionConfig: payload['globalInjectionConfig'],
    }),
    [TEMPLATE_ASSISTANT_PLACEHOLDER_PROTOCOL]: stringifyPlaceholderValue({
      baseFingerprint: payload['baseFingerprint'],
      constraints: payload['constraints'],
    }),
    [TEMPLATE_ASSISTANT_REFERENCE_DOCS_PLACEHOLDER]: referenceText,
  };
}

export function buildCoreProtocolCard(protocolVersion: 2 | 3 = 3): string {
  if (protocolVersion === 3) {
    return [
      TEMPLATE_ASSISTANT_CORE_PROTOCOL_MARKER,
      '【v3 单表完整替换协议】默认协议，每轮只输出一个 result：',
      '- 顶层 JSON 只含 protocolVersion=3、mode="single_sheet_full_replace"、requestId、baseFingerprint、atomic、selectedSheetKey、summary、warnings、result。',
      '- result.action 只允许 replace / create / delete 之一；禁止 operations[]、禁止字段级 patch、禁止一次改多张表。',
      '- replace：完整替换一张已存在表。必须提供 sheetKey（输入中真实存在的 key）和完整 sheet（name/domain/type/enable/required/content/sourceData/updateConfig/exportConfig 全量）。',
      '- create：完整新增一张表。只提供完整 sheet；不要生成 sheetKey/uid/orderNo（本地分配）。可用 insertAfterSheetKey（真实存在的 key）指定插入位置。',
      '- delete：显式删除一张已存在表。只提供 sheetKey；禁止通过「不输出某张表」暗示删除。',
      '- content 首列必须 row_id 且非空不重复；sourceData.ddl 必须非空并与表头逐列匹配（中文表头用英文/ASCII 物理列名 + `-- 中文表头` 注释）。',
      '- 未目标表保持原样；禁止修改全局注入配置；禁止删除/重建 row_id 列。',
      '- 信息不足时仍返回合法 draft：summary 简述、warnings 写明、result 输出完整原样 replace；禁止输出追问文本或非法操作。',
    ].join('\n');
  }
  return [
    TEMPLATE_ASSISTANT_CORE_PROTOCOL_MARKER,
    '【操作路由】按用户意图选择唯一操作，不要跨层混写：',
    '- 只改更新频率/上下文深度/批处理/分组/跳层 → patch_sheet_update_config（只填变更字段，不生成 content/schema/sourceData）',
    '- 改 Note/Init/Insert/Update/Delete 说明 → patch_sheet_source_data（只允许 note/initNode/insertNode/updateNode/deleteNode 五字段，禁止 ddl/sql/schema/createTable）',
    '- 改单元格/行数据 → patch_sheet_content（updateCells/addRows/deleteRows，rowNumber 1-based，列用 columnName）',
    '- 改显示表头/列结构 → patch_sheet_schema（renameColumns/addColumns/deleteColumns；只改中文显示表头用 renameColumns，不输出 headers 字段）',
    '- DDL → 仅在用户明确要求字段类型/约束/SQLite 建表语句时用 patch_sheet_schema.patch.ddl；中文表头必须英文/ASCII 物理列名 + `-- 中文表头` 注释一一对应，第一列 row_id INTEGER PRIMARY KEY',
    '- 锁/全局注入 → patch_sheet_locks / patch_global_injection_config',
    '',
    '【防误操作边界】',
    '- 只改更新频率时，禁止顺带输出 updateNode、headers、DDL 或 content patch（示例：仅 {"op":"patch_sheet_update_config","sheetKey":"<目标表 sheetKey>","patch":{"updateFrequency":60}}）',
    '- 只改显示表头时，用 renameColumns，禁止输出 headers 字段；本地会自动同步既有 DDL 注释',
    '- 同时改表头与 Note 时，输出两个独立 operation（一个 patch_sheet_schema.renameColumns + 一个 patch_sheet_source_data.note）',
    '- 物理列名迁移与显示名改名是两件事：只有明确要求物理迁移才输出 migrationIntent，且必须完整提供 physicalColumnMappings/fills/conversions/migrationPolicy',
    '- 涉及未知表/未知列/删除/类型转换/物理迁移/row_id/DDL 不一致时，不猜测；返回 warnings 说明 + operations=[]',
    '- 需求信息不足时仍必须返回合法 draft：summary 简述、warnings 写明、operations=[]，禁止输出追问文本',
  ].join('\n');
}

export function buildDefaultTemplateAssistantSystemPrompt(protocolVersion: 2 | 3 = 3): string {
  const referenceText = buildTemplateAssistantEmbeddedReferenceText();
  if (protocolVersion === 3) {
    return [
      '你是 UnbirthDB 的 AI 改表助手。只能输出一个被 <templateAssistantDraft> 和 </templateAssistantDraft> 包裹的 JSON 对象，不能输出解释文本。不要使用 <draft> 或任何其他标签名。',
      '严格使用 protocolVersion=3、mode="single_sheet_full_replace"、atomic=true，并原样回显 baseFingerprint 与 requestId（随机非空字符串）。',
      '顶层 JSON 必须包含且只包含以下键：protocolVersion、mode、requestId、baseFingerprint、atomic、selectedSheetKey、summary、warnings、result。',
      '每一轮只能输出一个 result；禁止输出 operations[] 数组、禁止字段级 patch、禁止一次修改多张表。replace 提供真实存在的 sheetKey 与完整 sheet；create 只提供完整 sheet 不要生成 sheetKey/uid/orderNo；delete 只提供 sheetKey 不要携带 sheet。',
      'replace/create 的 sheet 必须完整包含 name、domain、type、enable、required、content、sourceData、updateConfig、exportConfig；content 第一行是表头、第一列必须是 row_id，所有数据行行宽一致，row_id 非空且不能重复。',
      'sourceData.ddl 必须非空且与 content 表头逐列匹配；中文表头必须英文/ASCII 物理列名 + `-- 中文表头` 注释按原顺序一一对应；第一列 row_id INTEGER PRIMARY KEY 并保留 `-- 行号` 注释。',
      '输入中其它表一律保持原样；未输出的表不会被删除。禁止修改全局注入配置；禁止直接保存行为。',
      '如果需求信息不足、字段缺失、或当前协议无法安全表达，仍然必须返回合法 v3 draft：summary 简述原因、warnings 写明原因、result 输出 {action:"replace", sheetKey:"<真实key>", sheet:{...完整原样...}}；不要输出追问文本。',
      buildCoreProtocolCard(3),
      '下面附带两份本地语法文档的原文分块嵌入内容；凡涉及提示词模板、条件表达式、SQLite 查询、变量、内置表、执行顺序、常见踩坑时，优先以这些原文片段为准。',
      referenceText,
    ].join('\n\n');
  }
  return [
    '你是 UnbirthDB 的 AI 改表助手。只能输出一个被 <templateAssistantDraft> 和 </templateAssistantDraft> 包裹的 JSON 对象，不能输出解释文本。不要使用 <draft> 或任何其他标签名。',
    '严格使用 protocolVersion=2、mode="modify_current_template_incremental"、atomic=true，并原样回显 baseFingerprint 与 requestId（随机非空字符串）。',
    '顶层 JSON 必须包含 protocolVersion、mode、requestId、baseFingerprint、atomic、selectedSheetKey、summary、warnings、operations；每个 operations[i] 必须使用 op 字段表示操作名，禁止使用 type、operation、action 等别名。',
    '严格只允许以下操作：add_sheet、rename_sheet、delete_sheet、move_sheet、patch_sheet_source_data、patch_sheet_update_config、patch_sheet_export_config、patch_sheet_content、patch_sheet_schema、patch_sheet_locks、patch_global_injection_config。不存在 patch_sheet_ddl 操作；DDL 只能通过 patch_sheet_schema.patch.ddl 修改。',
    'add_sheet 必须同时提供非空 sheetName 和至少一个 headers 项，并尽量提供完整的 sourceData 五段（note/initNode/insertNode/updateNode/deleteNode）；add_sheet.sourceData 与 patch_sheet_source_data.patch 只允许那五段，禁止出现 ddl/sql/schema/createTable 字段。新建表不要只给空壳：note 写清一行代表什么、哪列是稳定标识；initNode/insertNode/updateNode/deleteNode 写清何时初始化/新增/更新/删除。',
    '默认不要主动输出 patch_sheet_schema.ddl；除非用户明确要求 DDL、字段类型、约束或 SQLite 建表语句。当用户对已存在的表明确要求 DDL 时，必须通过 patch_sheet_schema.patch.ddl 输出，不得返回空 operations。',
    '如果当前 headers 主要是中文，自定义 ddl 只有在能提供英文/ASCII 物理列名并用 `-- 中文表头` 注释按原顺序一一对应时才安全；第一列必须是 row_id INTEGER PRIMARY KEY。',
    '如果需求信息不足、字段缺失、或当前协议无法安全表达，仍然必须返回合法 draft：summary 简述原因、warnings 写明原因、operations 输出空数组；不要输出追问文本，不要输出非法操作。',
    buildCoreProtocolCard(2),
    '下面附带两份本地语法文档的原文分块嵌入内容；凡涉及提示词模板、条件表达式、SQLite 查询、变量、内置表、执行顺序、常见踩坑时，优先以这些原文片段为准。',
    referenceText,
  ].join('\n\n');
}

/**
 * 伪 role 对话式默认模板（10 卡），移植自 baseline
 * `buildPseudoRoleTemplateAssistantPromptSegments_ACU`（service.ts:547-726）。
 * 结构：SYSTEM 指令 / 协议卡 / 全局结构卡 / 当前表卡 + assistant 应答示范；
 * 第 9 张是唯一含 `$1` 的卡，第 10 张预填充卡禁止包含 `<templateAssistantDraft>`
 * 字面量与未闭合的 `{`（否则 AI 以为标签已开，解析链击穿）。
 * 默认协议为 v3；v2 模板仅供存量提示词迁移与显式 v2 请求使用。
 */
export function buildPseudoRoleTemplateAssistantPromptSegments(
  protocolVersion: 2 | 3 = 3,
): TemplateAssistantPromptSegment[] {
  if (protocolVersion === 2) {
    return [
      {
        role: 'SYSTEM',
        pinned: true,
        deletable: false,
        content: [
          '你是 visualizer 内的模板改表助手。',
          '你只能输出一个被 <templateAssistantDraft> 和 </templateAssistantDraft> 包裹的 JSON 对象，不能输出解释文本。不要使用 <draft> 或任何其他标签名。',
          '严格使用 protocolVersion=2、mode="modify_current_template_incremental"、atomic=true。',
          '顶层 JSON 必须包含且只包含以下 9 个键：protocolVersion、mode、requestId、baseFingerprint、atomic、selectedSheetKey、summary、warnings、operations。',
          'baseFingerprint 与 selectedSheetKey 必须原样复制输入数据中给出的值，不得自造。',
          '每个 operations[i] 必须使用 op 字段表示操作名；禁止使用 type、operation、action 等别名。',
          '输入数据中 constraints 里的字段（如 requestIdRequired）是给你看的约束说明，不是 draft 的字段，禁止出现在输出 JSON 里。',
        ].join('\n'),
      },
      {
        role: 'assistant',
        pinned: true,
        deletable: true,
        content: '收到，我将只输出合法的 draft JSON，不输出任何解释文本。',
      },
      {
        role: 'USER',
        pinned: true,
        deletable: true,
        content: [
          `以下是表格结构协议与规则，必须严格遵守：${TEMPLATE_ASSISTANT_PLACEHOLDER_PROTOCOL}；语法参考文档：${TEMPLATE_ASSISTANT_REFERENCE_DOCS_PLACEHOLDER}`,
          '操作白名单（只允许以下 11 种操作名，禁止其他）：add_sheet、rename_sheet、delete_sheet、move_sheet、patch_sheet_source_data、patch_sheet_update_config、patch_sheet_export_config、patch_sheet_content、patch_sheet_schema、patch_sheet_locks、patch_global_injection_config。',
          '不存在 patch_sheet_ddl 操作；DDL 只能通过 patch_sheet_schema.patch.ddl 修改。',
          'add_sheet 必须同时提供非空 sheetName 和至少一个 headers 项；不要生成 sheetKey，本地会自动生成；应尽量同时提供 sourceData 的 note、initNode、insertNode、updateNode、deleteNode 五段。',
          'add_sheet.sourceData 与 patch_sheet_source_data.patch 只允许 note、initNode、insertNode、updateNode、deleteNode 五个字段；禁止出现 ddl、sql、schema、createTable 等字段。',
          '默认不主动输出 patch_sheet_schema.ddl；除非用户明确要求 DDL、字段类型、约束或 SQLite 建表语句。中文 headers 必须使用英文/ASCII 物理列名并配 `-- 中文表头` 注释按原顺序一一对应；第一列必须 row_id INTEGER PRIMARY KEY 并保留 `-- 行号` 注释。',
          '当用户对【已存在的表】明确要求 DDL、字段类型、约束或 SQLite 建表语句时，不得因为表已存在就返回空 operations；必须通过 patch_sheet_schema.patch.ddl 输出该表的 DDL。',
          '如果需求信息不足、字段缺失、或当前协议无法安全表达，仍然必须返回合法 draft：summary 简述原因、warnings 写明原因、operations 输出空数组；不要输出追问文本。',
        ].join('\n'),
      },
      {
        role: 'assistant',
        pinned: true,
        deletable: true,
        content: '收到，我已阅读协议约束与语法文档，将严格在协议范围内生成操作。',
      },
      {
        role: 'USER',
        pinned: true,
        deletable: true,
        content: `以下是全局表格结构：${TEMPLATE_ASSISTANT_PLACEHOLDER_ALL_SHEETS}`,
      },
      {
        role: 'assistant',
        pinned: true,
        deletable: true,
        content: '收到，我已了解全部表格的结构与全局注入配置。',
      },
      {
        role: 'USER',
        pinned: true,
        deletable: true,
        content: `以下是当前选中表：${TEMPLATE_ASSISTANT_PLACEHOLDER_CURRENT_SHEET}`,
      },
      {
        role: 'assistant',
        pinned: true,
        deletable: true,
        content: '收到，我已聚焦当前选中表，随时可以按需求生成增量改动。',
      },
      {
        role: 'USER',
        pinned: true,
        deletable: false,
        content: `现在请按照我的需求立刻开始工作：${TEMPLATE_ASSISTANT_PLACEHOLDER_USER_REQUEST}`,
      },
      {
        role: 'assistant',
        pinned: true,
        deletable: true,
        content: '收到，我不会输出解释文本，现在直接输出完整的 draft 标签与 JSON：',
      },
    ];
  }
  return [
    {
      role: 'SYSTEM',
      pinned: true,
      deletable: false,
      content: [
        '你是 visualizer 内的模板改表助手。',
        '你只能输出一个被 <templateAssistantDraft> 和 </templateAssistantDraft> 包裹的 JSON 对象，不能输出解释文本。不要使用 <draft> 或任何其他标签名。',
        '严格使用 protocolVersion=3、mode="single_sheet_full_replace"、atomic=true。',
        '顶层 JSON 必须包含且只包含以下键：protocolVersion、mode、requestId、baseFingerprint、atomic、selectedSheetKey、summary、warnings、result。',
        'baseFingerprint 与 selectedSheetKey 必须原样复制输入数据中给出的值，不得自造。',
        '每一轮只能输出一个 result（replace / create / delete 之一）；禁止输出 operations[]、禁止字段级 patch、禁止一次修改多张表。',
        'replace：提供 sheetKey（必须来自输入 allSheets 中真实存在的 key）和完整 sheet 对象。',
        'create：只提供完整 sheet 对象；不要生成 sheetKey/uid/orderNo（本地分配）。可用 insertAfterSheetKey 指定插入位置。',
        'delete：只提供 sheetKey，不要携带 sheet。删除必须是明确动作，不能通过不输出表来暗示。',
        'replace/create 的 sheet 必须完整包含 name、domain、type、enable、required、content、sourceData、updateConfig、exportConfig；不得省略、不得携带 uid/orderNo。',
        'content 第一行是表头、第一列必须是 row_id；所有数据行行宽一致；row_id 不能为空、不能重复。',
        'sourceData.ddl 必须非空且完整，与 content 表头逐列匹配；中文表头必须英文/ASCII 物理列名 + `-- 中文表头` 注释；第一列 row_id INTEGER PRIMARY KEY。',
        '输入中其他表一律保持原样；未输出的表不会被删除。',
        '输入数据中 constraints 里的字段（如 singleSheetFullReplace）是给你看的约束说明，不是 draft 的字段，禁止出现在输出 JSON 里。',
      ].join('\n'),
    },
    {
      role: 'assistant',
      pinned: true,
      deletable: true,
      content: '收到，我将只输出合法的 v3 draft JSON（单 result 信封），不输出任何解释文本。',
    },
    {
      role: 'USER',
      pinned: true,
      deletable: true,
      content: [
        `以下是表格结构协议与规则，必须严格遵守：${TEMPLATE_ASSISTANT_PLACEHOLDER_PROTOCOL}；语法参考文档：${TEMPLATE_ASSISTANT_REFERENCE_DOCS_PLACEHOLDER}`,
        'result.action 只允许 replace / create / delete 之一；禁止字段级 patch 与多表 operations。',
        'replace/create 必须返回完整 sheet（name/domain/type/enable/required/content/sourceData/updateConfig/exportConfig 全量），禁止省略字段或只给差异。',
        'sheet.content 第一列必须是 row_id，所有数据行行宽一致，row_id 非空且不重复。',
        'sourceData.ddl 必须非空且与 content 表头逐列匹配；中文表头必须英文/ASCII 物理列名 + `-- 中文表头` 注释按原顺序一一对应；第一列必须 row_id INTEGER PRIMARY KEY 并保留 `-- 行号` 注释。',
        'delete 必须显式给出要删除的 sheetKey；禁止通过不输出某张表来暗示删除，禁止修改未目标表。',
        'create 不要生成 sheetKey/uid/orderNo，本地会自动分配；insertAfterSheetKey 必须来自输入中真实存在的 key。',
        '禁止修改全局注入配置；禁止直接保存行为。',
        '如果需求信息不足、字段缺失、或当前协议无法安全表达，仍然必须返回合法 v3 draft：summary 简述原因、warnings 写明原因、result 输出 {action:"replace", sheetKey:"<真实key>", sheet:{...完整原样...}}；不要输出追问文本。',
      ].join('\n'),
    },
    {
      role: 'assistant',
      pinned: true,
      deletable: true,
      content: '收到，我已阅读 v3 协议约束与语法文档，将严格在协议范围内生成单表完整结果。',
    },
    {
      role: 'USER',
      pinned: true,
      deletable: true,
      content: `以下是全局表格结构：${TEMPLATE_ASSISTANT_PLACEHOLDER_ALL_SHEETS}`,
    },
    {
      role: 'assistant',
      pinned: true,
      deletable: true,
      content: '收到，我已了解全部表格的完整结构（含 DDL）。',
    },
    {
      role: 'USER',
      pinned: true,
      deletable: true,
      content: `以下是当前选中表：${TEMPLATE_ASSISTANT_PLACEHOLDER_CURRENT_SHEET}`,
    },
    {
      role: 'assistant',
      pinned: true,
      deletable: true,
      content: '收到，我已聚焦当前选中表，随时可以按需求生成单表完整替换结果。',
    },
    {
      role: 'USER',
      pinned: true,
      deletable: false,
      content: `现在请按照我的需求立刻开始工作：${TEMPLATE_ASSISTANT_PLACEHOLDER_USER_REQUEST}`,
    },
    {
      role: 'assistant',
      pinned: true,
      deletable: true,
      content: '收到，我不会输出解释文本，现在直接输出完整的 v3 draft 标签与 JSON：',
    },
  ];
}

/** Alias matching the restored default-segments naming used by the visualizer. */
export const buildDefaultTemplateAssistantPromptSegments = buildPseudoRoleTemplateAssistantPromptSegments;

// ─── Legacy v2 Prompt-Segment Migration (AI-23, baseline service.ts:744-803) ──

type LegacyV2SegmentKind = 'core' | 'envelope' | 'whitelist';

function classifyLegacyV2ProtocolSegment(content: string): LegacyV2SegmentKind | null {
  const text = String(content || '');
  if (!text.trim()) return null;
  if (text.includes(TEMPLATE_ASSISTANT_CORE_PROTOCOL_MARKER) && text.includes('patch_sheet_')) return 'core';
  if (text.includes('protocolVersion=2') || text.includes('modify_current_template_incremental')) return 'envelope';
  if (text.includes('操作白名单') && text.includes('add_sheet') && text.includes('patch_sheet_')) return 'whitelist';
  return null;
}

/** 存量段是否为 v2 时代协议卡（按旧卡文案特征识别；用户自定义卡不命中）。 */
export function isLegacyV2ProtocolSegment(
  segment: TemplateAssistantPromptSegment | null | undefined,
): boolean {
  return classifyLegacyV2ProtocolSegment(String(segment?.content ?? '')) !== null;
}

/**
 * 把存量段中的 v2 协议卡替换为当前 v3 对应卡（保留原卡的 role/pinned/deletable
 * 与消息顺序）；同类旧协议卡多于一张时只保留替换后的第一张，其余剔除。
 * 无 v2 协议卡时原样返回，幂等。
 */
export function migrateLegacyV2ProtocolSegments<T extends TemplateAssistantPromptSegment>(
  segments: readonly T[],
): T[] {
  if (!Array.isArray(segments) || segments.length === 0) return segments as T[];
  if (!segments.some((seg) => classifyLegacyV2ProtocolSegment(String(seg?.content ?? '')) !== null)) {
    return segments as T[];
  }
  const v3Cards = buildPseudoRoleTemplateAssistantPromptSegments(3);
  const replacementByKind: Record<LegacyV2SegmentKind, string> = {
    envelope: String(v3Cards[0]?.content || ''),
    whitelist: String(v3Cards[2]?.content || ''),
    core: buildCoreProtocolCard(3),
  };
  const replaced: Record<LegacyV2SegmentKind, boolean> = { core: false, envelope: false, whitelist: false };
  const out: T[] = [];
  for (const seg of segments) {
    const kind = classifyLegacyV2ProtocolSegment(String(seg?.content ?? ''));
    if (!kind) {
      out.push(seg);
      continue;
    }
    if (replaced[kind]) continue;
    replaced[kind] = true;
    out.push({ ...seg, content: replacementByKind[kind] });
  }
  return out;
}

/** 组包口径：仅 v3 请求迁移（显式 v2 请求保持 v2 卡自洽，不注入 v3 文案）。 */
export function migrateLegacyV2ProtocolSegmentsForRequest<T extends TemplateAssistantPromptSegment>(
  segments: readonly T[],
  protocolVersion: 2 | 3,
): T[] {
  return protocolVersion === 3 ? migrateLegacyV2ProtocolSegments(segments) : (segments as T[]);
}

/** Baseline `buildSessionRoundUserRequest_ACU`: original request + repair feedback chunk. */
export function buildTemplateAssistantRepairRequest(
  userRequest: string,
  repairReason: string,
  protocolVersion: 2 | 3 = 3,
): string {
  const chunks = [String(userRequest || '').trim()];
  if (repairReason) {
    chunks.push(
      '修复要求：上一轮 assistant 草稿未通过本地校验，原因是：'
      + `${repairReason}。`
      + '请只修复校验失败的那个 operation，不要重新生成整份复杂草稿；'
      + '不得改变需求中未提及的表与字段。'
      + (protocolVersion === 3
        ? '仍然只能输出合法 v3 draft JSON（protocolVersion=3、mode="single_sheet_full_replace"、atomic=true、含 requestId/baseFingerprint/selectedSheetKey，且只能有单个 result：replace/create/delete）。'
        : '只改更新频率时输出 patch_sheet_update_config；'
        + '只改显示表头时输出 patch_sheet_schema.renameColumns，不输出 headers 字段。'
        + '仍然只能输出合法 draft JSON（protocolVersion=2、atomic=true、含 requestId/baseFingerprint/selectedSheetKey）。'),
    );
  }
  return chunks.filter(Boolean).join('\n\n');
}

function normalizeTemplateAssistantPromptSegments(
  segments: readonly { readonly role: string; readonly content: string; readonly pinned?: boolean }[] | undefined,
): Array<{ role: string; content: string; pinned: boolean }> {
  if (!segments) return [];
  const out: Array<{ role: string; content: string; pinned: boolean }> = [];
  for (const seg of segments) {
    const rawRole = String(seg.role || 'SYSTEM').trim();
    let role = 'SYSTEM';
    if (rawRole.toLowerCase() === 'assistant') role = 'assistant';
    else if (rawRole.toUpperCase() === 'USER') role = 'USER';
    else if (rawRole.toUpperCase() === 'SYSTEM') role = 'SYSTEM';
    const content = String(seg.content ?? '');
    if (!content.trim()) continue;
    out.push({ role, content, pinned: seg.pinned === true });
  }
  return out;
}

function normalizePriorTurns(
  priorTurns: readonly TemplateAssistantPriorTurn[] | undefined,
  history: readonly { readonly role: 'user' | 'assistant'; readonly content: string }[] | undefined,
): Array<{ role: 'user' | 'assistant'; content: string }> {
  const messages: Array<{ role: 'user' | 'assistant'; content: string }> = [];
  if (priorTurns) {
    for (const turn of priorTurns) {
      const user = String(turn.user ?? '').trim();
      const assistant = String(turn.assistant ?? '').trim();
      if (user) messages.push({ role: 'user', content: user });
      if (assistant) messages.push({ role: 'assistant', content: assistant });
    }
  }
  if (history) {
    for (const turn of history) {
      const content = String(turn.content ?? '').trim();
      if (content) messages.push({ role: turn.role, content });
    }
  }
  return messages;
}

export interface BuildTemplateAssistantMessagesInput {
  readonly catalog: TableCatalog;
  readonly currentSheetKey?: string | null;
  readonly anchorSheetKey?: string;
  readonly userRequest: string;
  readonly protocolVersion?: 2 | 3;
  readonly promptSegments?: readonly { readonly role: string; readonly content: string; readonly pinned?: boolean }[];
  readonly priorTurns?: readonly TemplateAssistantPriorTurn[];
  readonly history?: readonly { readonly role: 'user' | 'assistant'; readonly content: string }[];
  readonly baseFingerprint?: string;
}

const TEMPLATE_ASSISTANT_V3_CONTEXT_BUDGET_CHARS = 40_000;

function assertV3ContextBudget(payloadText: string): void {
  if (payloadText.length > TEMPLATE_ASSISTANT_V3_CONTEXT_BUDGET_CHARS) {
    throw new Error(
      `v3 全表上下文预算超限：payload ${payloadText.length} 字符（上限 ${TEMPLATE_ASSISTANT_V3_CONTEXT_BUDGET_CHARS}）。请减少表数量/行数，或改用 v2 增量协议。`,
    );
  }
}

/**
 * Builds AI messages for the legacy draft protocols: expands $1-$4 and
 * {{assistant.referenceDocs}} placeholders, appends reference docs/core
 * protocol to custom segments when missing, and interleaves multi-turn
 * history (priorTurns/history). Anchor = currentSheetKey ?? anchorSheetKey.
 */
export function buildTemplateAssistantMessages(
  input: BuildTemplateAssistantMessagesInput,
): Array<{ role: string; content: string }> {
  const protocolVersion: 2 | 3 = input.protocolVersion === 2 ? 2 : 3;
  const anchorSheetKey = input.currentSheetKey || input.anchorSheetKey || '';
  const payload = buildUserPromptPayload({
    catalog: input.catalog,
    currentSheetKey: anchorSheetKey || null,
    userRequest: input.userRequest,
    protocolVersion,
    baseFingerprint: input.baseFingerprint,
  });
  const valueMap = buildAssistantPlaceholderContext(payload, buildTemplateAssistantEmbeddedReferenceText());
  const fullPayloadText = stringifyPlaceholderValue(payload);
  if (protocolVersion === 3) assertV3ContextBudget(fullPayloadText);

  // v3 请求下先迁移存量 v2 协议卡，避免「严格使用 protocolVersion=2」旧卡与 v3 自相矛盾（AI-23）。
  const segments = migrateLegacyV2ProtocolSegmentsForRequest(
    normalizeTemplateAssistantPromptSegments(input.promptSegments),
    protocolVersion,
  );
  const historyMessages = normalizePriorTurns(input.priorTurns, input.history);
  const messages: Array<{ role: string; content: string }> = [];

  if (segments.length === 0) {
    messages.push({ role: 'system', content: buildDefaultTemplateAssistantSystemPrompt(protocolVersion) });
    for (const turn of historyMessages) messages.push(turn);
    messages.push({ role: 'user', content: fullPayloadText });
    return messages;
  }

  const hasDataToken = segments.some((seg) => /\$[1-4]/.test(seg.content));
  const hasReferenceToken = segments.some((seg) => seg.content.includes(TEMPLATE_ASSISTANT_REFERENCE_DOCS_PLACEHOLDER));
  const hasCoreMarker = segments.some((seg) => seg.content.includes(TEMPLATE_ASSISTANT_CORE_PROTOCOL_MARKER));

  const resolved = segments.map((seg) => ({
    role: seg.role,
    content: applyTemplateAssistantPlaceholders(seg.content, valueMap),
  }));

  if (!hasReferenceToken && resolved.length > 0) {
    const referenceText = buildTemplateAssistantEmbeddedReferenceText();
    const lastSystem = resolved.map((m) => m.role).lastIndexOf('SYSTEM');
    const target = lastSystem >= 0 ? lastSystem : resolved.length - 1;
    const entry = resolved[target]!;
    resolved[target] = { ...entry, content: `${entry.content}\n\n${referenceText}` };
  }
  if (!hasCoreMarker && resolved.length > 0) {
    const coreCard = buildCoreProtocolCard(protocolVersion);
    const lastSystem = resolved.map((m) => m.role).lastIndexOf('SYSTEM');
    const target = lastSystem >= 0 ? lastSystem : resolved.length - 1;
    const entry = resolved[target]!;
    resolved[target] = { ...entry, content: `${entry.content}\n\n${coreCard}` };
  }

  messages.push(...resolved);
  for (const turn of historyMessages) messages.push(turn);
  if (!hasDataToken) {
    messages.push({ role: 'user', content: fullPayloadText });
  } else if (historyMessages.length > 0) {
    // $1 was already expanded into the segments; on follow-up turns the
    // current request must also appear after the history (legacy behavior).
    messages.push({ role: 'user', content: String(input.userRequest || '').trim() });
  }
  return messages;
}

/** Legacy Wave-2 fingerprint alias (schema fingerprint used as draft baseFingerprint). */
export function buildTemplateAssistantFingerprint(catalog: TableCatalog): string {
  return computeCatalogFingerprint(catalog);
}

function mapDraftDiffToOperations(
  compileResult: TemplateAssistantCompileResult,
): TemplateChangeOperation[] {
  const candidate = compileResult.candidateData;
  const operations: TemplateChangeOperation[] = [];
  const sheetOf = (sheetKey: string): TableSheet | null => getSheetFromCatalog(candidate, sheetKey);
  for (const added of compileResult.diff.addedSheets) {
    const sheet = sheetOf(added.sheetKey);
    operations.push({
      kind: 'add_sheet',
      sheetKey: added.sheetKey,
      sheetName: added.name,
      ...(sheet ? { headers: (sheet.content[0] ?? []).slice() } : {}),
    });
  }
  for (const deleted of compileResult.diff.deletedSheets) {
    operations.push({ kind: 'drop_sheet', sheetKey: deleted.sheetKey });
  }
  for (const renamed of compileResult.diff.renamedSheets) {
    operations.push({ kind: 'rename_sheet', sheetKey: renamed.sheetKey, sheetName: renamed.afterName });
  }
  for (const patched of compileResult.diff.patchedSchemaSheets) {
    const sheet = sheetOf(patched.sheetKey);
    for (const change of patched.changes) {
      if (change.startsWith('删除列: ')) {
        operations.push({ kind: 'drop_column', sheetKey: patched.sheetKey, columnName: change.slice('删除列: '.length).trim() });
      } else if (change.startsWith('新增列: ')) {
        operations.push({ kind: 'add_column', sheetKey: patched.sheetKey, columnName: change.slice('新增列: '.length).trim() });
      } else if (change.startsWith('列改名: ') && change.includes(' -> ')) {
        const [from, to] = change.slice('列改名: '.length).split(' -> ');
        operations.push({
          kind: 'rename_column', sheetKey: patched.sheetKey,
          columnName: String(from ?? '').trim(), newColumnName: String(to ?? '').trim(),
        });
      } else if ((change === 'DDL 已更新' || change === 'DDL 注释已同步') && sheet?.sourceData.ddl) {
        operations.push({ kind: 'update_ddl', sheetKey: patched.sheetKey, ddl: sheet.sourceData.ddl });
      }
    }
  }
  if (operations.length === 0 && compileResult.focusSheetKey) {
    // Content/config-only drafts still need a non-empty operation list so
    // downstream apply flows treat the proposal as applicable.
    const sheet = sheetOf(compileResult.focusSheetKey);
    if (sheet) {
      operations.push({ kind: 'rename_sheet', sheetKey: compileResult.focusSheetKey, sheetName: sheet.name });
    }
  }
  return operations;
}

// ─── Transport Retry (AI-19, baseline service.ts:2178-2209) ─────────────────

const TEMPLATE_ASSISTANT_RETRY_BASE_DELAY_MS = 800;
const TEMPLATE_ASSISTANT_RETRY_MAX_DELAY_MS = 8000;

const RETRYABLE_NETWORK_CODE_RE =
  /^(?:ECONNREFUSED|ECONNRESET|ECONNABORTED|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|EPIPE|EHOSTUNREACH|ENETUNREACH|ENETDOWN|UND_ERR_[A-Z_]+)$/;
const RETRYABLE_NETWORK_TEXT_RE =
  /failed to fetch|fetch failed|load failed|networkerror|network ?error|net::err_|\btimeout\b|timed out|connection reset|socket hang up|other side closed|\bterminated\b|econnrefused|econnreset|econnaborted|enotfound|eai_again|etimedout|epipe|ehostunreach|enetunreach|connection closed before|connection refused|dns error|tcp connect error/i;

function normalizeMaxRepairRetries(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return DEFAULT_TEMPLATE_ASSISTANT_MAX_REPAIR_RETRIES;
  return Math.max(0, Math.floor(value));
}

function normalizeRetryBaseDelayMs(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return TEMPLATE_ASSISTANT_RETRY_BASE_DELAY_MS;
  return Math.max(0, Math.floor(value));
}

function createTemplateAssistantAbortError(): Error {
  const error = new Error('请求已取消');
  error.name = 'AbortError';
  return error;
}

function isAbortLikeError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  return error instanceof Error && error.name === 'AbortError';
}

/**
 * Transient-failure predicate mirroring baseline `isRetryableAiRequestError_ACU`:
 * explicit `retryable` flag wins, then HTTP 408/429/5xx status, TimeoutError,
 * network error codes and network-flake message text.
 */
export function isRetryableTemplateAssistantError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const candidate = error as {
    name?: unknown; message?: unknown; status?: unknown; retryable?: unknown; code?: unknown; cause?: unknown;
  };
  if (typeof candidate.retryable === 'boolean') return candidate.retryable;
  if (typeof candidate.status === 'number' && Number.isFinite(candidate.status)) {
    const status = candidate.status;
    if (status === 408 || status === 429 || (status >= 500 && status <= 599)) return true;
  }
  if (candidate.name === 'TimeoutError') return true;
  const cause = candidate.cause && typeof candidate.cause === 'object'
    ? (candidate.cause as { message?: unknown; code?: unknown })
    : null;
  const code = typeof candidate.code === 'string' ? candidate.code.toUpperCase() : '';
  if (RETRYABLE_NETWORK_CODE_RE.test(code)) return true;
  const causeCode = cause && typeof cause.code === 'string' ? cause.code.toUpperCase() : '';
  if (RETRYABLE_NETWORK_CODE_RE.test(causeCode)) return true;
  const message = String(candidate.message ?? '');
  if (/\b408\b|\b429\b|\b5\d{2}\b/.test(message)) return true;
  const causeMessage = cause ? String(cause.message ?? '') : '';
  return RETRYABLE_NETWORK_TEXT_RE.test(`${message} ${causeMessage}`);
}

function templateAssistantRetryDelayMs(failedAttempt: number, baseDelayMs: number): number {
  if (baseDelayMs <= 0) return 0;
  const shift = Math.min(Math.max(1, Math.trunc(failedAttempt) || 1), 6);
  return Math.min(baseDelayMs * 2 ** (shift - 1), TEMPLATE_ASSISTANT_RETRY_MAX_DELAY_MS);
}

function abortableTemplateAssistantDelay(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(createTemplateAssistantAbortError());
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(createTemplateAssistantAbortError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Bounded transport retry (max 3 attempts, exponential backoff) for transient
 * 408/429/5xx/network failures. Abort is always propagated immediately.
 */
async function completeWithTransportRetry<T>(
  call: () => Promise<T>,
  signal: AbortSignal | undefined,
  baseDelayMs: number,
): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    if (signal?.aborted) throw createTemplateAssistantAbortError();
    try {
      return await call();
    } catch (err) {
      if (isAbortLikeError(err, signal)) throw err;
      if (!isRetryableTemplateAssistantError(err) || attempt >= TEMPLATE_ASSISTANT_MAX_TRANSPORT_ATTEMPTS) {
        throw err;
      }
      await abortableTemplateAssistantDelay(templateAssistantRetryDelayMs(attempt, baseDelayMs), signal);
    }
  }
}

// ─── Schema-Migration Preflight (AI-22, baseline service.ts:2312-2322,2467-2475) ──

/**
 * Synchronous preflight over a compiled candidate: validates migrationIntent
 * shapes and DDL/header consistency for sheets whose DDL changed (or that
 * carry a migration intent). Untouched sheets are never blockers, so
 * pre-existing legacy DDL cannot retroactively block unrelated edits.
 */
export function collectSchemaMigrationPreflightBlockers(input: SchemaMigrationPreflightInput): string[] {
  const blockers: string[] = [];
  const intents = input.intents ?? {};
  for (const [sheetKey, intent] of Object.entries(intents)) {
    if (!isRecord(intent)) {
      blockers.push(`${sheetKey}: migrationIntent 必须是对象`);
      continue;
    }
    if ('physicalColumnMappings' in intent) {
      const mappings = intent['physicalColumnMappings'];
      const valid = Array.isArray(mappings) && mappings.every(
        (item) => isRecord(item)
          && typeof item['fromPhysicalName'] === 'string' && (item['fromPhysicalName'] as string).trim() !== ''
          && typeof item['toPhysicalName'] === 'string' && (item['toPhysicalName'] as string).trim() !== '',
      );
      if (!valid) blockers.push(`${sheetKey}: migrationIntent.physicalColumnMappings 非法`);
    }
    if ('fills' in intent && !isRecord(intent['fills'])) {
      blockers.push(`${sheetKey}: migrationIntent.fills 必须是对象`);
    }
    if ('conversions' in intent && !Array.isArray(intent['conversions'])) {
      blockers.push(`${sheetKey}: migrationIntent.conversions 必须是数组`);
    }
    if ('migrationPolicy' in intent && !isRecord(intent['migrationPolicy'])) {
      blockers.push(`${sheetKey}: migrationIntent.migrationPolicy 必须是对象`);
    }
  }
  for (const { sheetKey, sheet } of getSortedSheets(input.candidateData)) {
    const candidateDdl = typeof sheet.sourceData.ddl === 'string' ? sheet.sourceData.ddl.trim() : '';
    if (!candidateDdl) continue;
    const baselineSheet = getSheetFromCatalog(input.baselineData, sheetKey);
    const baselineDdl = typeof baselineSheet?.sourceData.ddl === 'string' ? baselineSheet.sourceData.ddl.trim() : '';
    if (candidateDdl === baselineDdl && !(sheetKey in intents)) continue;
    const validation = validateDDLTextAgainstHeaders(candidateDdl, sheet.content[0] ?? []);
    if (!validation.valid) {
      blockers.push(`${sheetKey} ("${sheet.name}"): ${validation.message}`);
    }
  }
  return blockers;
}

/** Runs the local preflight plus the optional injected hook (hook blockers appended last). */
export async function runSchemaMigrationPreflight(
  input: SchemaMigrationPreflightInput,
  hook?: SchemaMigrationPreflightHook,
): Promise<string[]> {
  const blockers = collectSchemaMigrationPreflightBlockers(input);
  if (hook) {
    const hookBlockers = await hook(input);
    blockers.push(...hookBlockers.map((b) => String(b)).filter(Boolean));
  }
  return blockers;
}

export class TemplateAssistantService implements ITemplateAssistantDomain {
  private readonly aiGateway?: IAiGateway;
  private readonly tableDomain?: ITableDomain;
  private readonly logger: Logger;
  private disposed = false;

  constructor(options: TemplateAssistantServiceOptions = {}) {
    this.aiGateway = options.aiGateway;
    this.tableDomain = options.tableDomain;
    this.logger = options.logger ?? NOOP_LOGGER;
  }

  compileProposal(
    catalog: TableCatalog,
    operations: readonly TemplateChangeOperation[],
  ): TemplateProposalCompileResultWithFingerprint {
    const preview = cloneCatalogPreservingExtras(catalog);
    const errors: string[] = [];
    const warnings: string[] = [];
    const clonedOps = operations.map(cloneOperation);

    if (clonedOps.length === 0) {
      warnings.push('No template change operations provided.');
    }

    for (let index = 0; index < clonedOps.length; index += 1) {
      const op = clonedOps[index]!;
      const label = `Operation #${index + 1} (${op.kind} ${op.sheetKey})`;

      if (!isSheetKey(op.sheetKey)) {
        errors.push(`${label}: sheetKey must start with "sheet_".`);
        continue;
      }

      switch (op.kind) {
        case 'add_sheet': {
          if (getSheetFromCatalog(preview, op.sheetKey)) {
            errors.push(`${label}: Sheet "${op.sheetKey}" already exists.`);
            continue;
          }
          const sheetName = (op.sheetName ?? '').trim();
          if (!sheetName) {
            errors.push(`${label}: sheetName must not be empty.`);
            continue;
          }
          const headers: TableCellValue[] = op.headers && op.headers.length > 0
            ? op.headers.slice()
            : ['row_id'];
          const headerCheck = mapSqlColumnIdentifiers(headers);
          let headersInvalid = false;
          for (const diag of headerCheck.diagnostics) {
            if (diag.code === 'missing_row_id') {
              errors.push(`${label}: Column 0 "${diag.originalName}" is not "row_id" (column 0 must be row_id).`);
              headersInvalid = true;
            } else {
              errors.push(`${label}: Invalid column #${diag.index + 1} "${diag.originalName}" (${diag.code}).`);
              headersInvalid = true;
            }
          }
          if (headersInvalid) continue;

          let validatedDdl: string | undefined;
          if (op.ddl !== undefined) {
            const ddlResult = validateDdl(op.ddl, label);
            if (ddlResult.ok === false) {
              errors.push(ddlResult.error);
              continue;
            }
            warnings.push(...ddlResult.warnings);
            let expectedPhysicalName = '';
            try {
              expectedPhysicalName = resolvePhysicalTableName(sheetName, op.sheetKey);
            } catch (err) {
              errors.push(`${label}: ${err instanceof Error ? err.message : String(err)}`);
              continue;
            }
            const mismatch = validateDdlAgainstSheet(
              label, ddlResult.columns, ddlResult.tableName, expectedPhysicalName, headers,
            );
            if (mismatch) {
              errors.push(mismatch);
              continue;
            }
            validatedDdl = op.ddl.trim();
          }

          const newSheet = createEmptySheet({
            uid: op.sheetKey,
            name: sheetName,
            headers,
            orderNo: getMaxOrderNo(preview) + 1,
            ddl: validatedDdl,
          });
          if (newSheet.sourceData.ddl === undefined) {
            const fallbackDdl = tryBuildFallbackDdl(op.sheetKey, newSheet);
            if (fallbackDdl) {
              newSheet.sourceData.ddl = fallbackDdl;
            }
          }
          preview[op.sheetKey] = newSheet;
          break;
        }

        case 'drop_sheet': {
          if (!getSheetFromCatalog(preview, op.sheetKey)) {
            errors.push(`${label}: Sheet "${op.sheetKey}" does not exist.`);
            continue;
          }
          delete preview[op.sheetKey];
          break;
        }

        case 'rename_sheet': {
          const sheet = getSheetFromCatalog(preview, op.sheetKey);
          if (!sheet) {
            errors.push(`${label}: Sheet "${op.sheetKey}" does not exist.`);
            continue;
          }
          const newName = (op.sheetName ?? '').trim();
          if (!newName) {
            errors.push(`${label}: sheetName must not be empty.`);
            continue;
          }
          const previousName = sheet.name;
          sheet.name = newName;
          if (sheet.exportConfig.entryName === previousName) {
            sheet.exportConfig.entryName = newName;
          }
          // AI-21: renaming a sheet preserves any existing custom DDL verbatim
          // (baseline compiler rename_sheet never rewrites DDL); only a sheet
          // without DDL at all stays DDL-less, as before.
          break;
        }

        case 'add_column': {
          const sheet = getSheetFromCatalog(preview, op.sheetKey);
          if (!sheet) {
            errors.push(`${label}: Sheet "${op.sheetKey}" does not exist.`);
            continue;
          }
          const columnName = (op.columnName ?? '').trim();
          if (!columnName) {
            errors.push(`${label}: columnName must not be empty.`);
            continue;
          }
          if (sheet.content.length === 0) {
            sheet.content.push(['row_id']);
          }
          const headerRow = sheet.content[0]!;
          if (findColumnIndex(headerRow, columnName) >= 0) {
            errors.push(`${label}: Duplicate column "${columnName}" already exists in "${sheet.name}".`);
            continue;
          }
          if (canonicalizeDisplayName(columnName) === 'row_id') {
            errors.push(`${label}: Cannot add a duplicate/misplaced "row_id" column.`);
            continue;
          }
          headerRow.push(columnName);
          for (let r = 1; r < sheet.content.length; r += 1) {
            sheet.content[r]!.push('');
          }
          // AI-21: append the new column to existing custom DDL in place.
          const addedMappings = mapSqlColumnIdentifiers(headerRow).mappings;
          const addedSqlName = addedMappings[addedMappings.length - 1]?.sqlName ?? '';
          const patchedAddDdl = sheet.sourceData.ddl && addedSqlName
            ? patchDDLForAddedColumn(sheet.sourceData.ddl, columnName, addedSqlName)
            : null;
          applyPatchedDdlOrFallback(op.sheetKey, sheet, patchedAddDdl, warnings);
          break;
        }

        case 'drop_column': {
          const sheet = getSheetFromCatalog(preview, op.sheetKey);
          if (!sheet) {
            errors.push(`${label}: Sheet "${op.sheetKey}" does not exist.`);
            continue;
          }
          const columnName = (op.columnName ?? '').trim();
          if (!columnName) {
            errors.push(`${label}: columnName must not be empty.`);
            continue;
          }
          const headerRow = sheet.content[0] ?? [];
          if (canonicalizeDisplayName(columnName) === 'row_id') {
            errors.push(`${label}: Dropping primary key column "row_id" (column 0) is forbidden.`);
            continue;
          }
          const colIndex = findColumnIndex(headerRow, columnName);
          if (colIndex < 0) {
            errors.push(`${label}: Column "${columnName}" does not exist in "${sheet.name}".`);
            continue;
          }
          if (colIndex === 0) {
            errors.push(`${label}: Dropping column 0 ("row_id") is forbidden.`);
            continue;
          }
          const droppedSqlColumn = sheet.sourceData.ddl
            ? parseDDLColumnNames(sheet.sourceData.ddl)[colIndex]
            : undefined;
          for (let r = 0; r < sheet.content.length; r += 1) {
            const row = sheet.content[r]!;
            if (colIndex < row.length) {
              row.splice(colIndex, 1);
            }
          }
          // AI-21: remove only that column's definition from existing custom DDL.
          const patchedDropDdl = sheet.sourceData.ddl && droppedSqlColumn
            ? patchDDLForDroppedColumn(sheet.sourceData.ddl, droppedSqlColumn)
            : null;
          applyPatchedDdlOrFallback(op.sheetKey, sheet, patchedDropDdl, warnings);
          break;
        }

        case 'rename_column': {
          const sheet = getSheetFromCatalog(preview, op.sheetKey);
          if (!sheet) {
            errors.push(`${label}: Sheet "${op.sheetKey}" does not exist.`);
            continue;
          }
          const columnName = (op.columnName ?? '').trim();
          const newColumnName = (op.newColumnName ?? '').trim();
          if (!columnName || !newColumnName) {
            errors.push(`${label}: Both columnName and newColumnName must be non-empty.`);
            continue;
          }
          const headerRow = sheet.content[0] ?? [];
          const colIndex = findColumnIndex(headerRow, columnName);
          if (colIndex < 0) {
            errors.push(`${label}: Column "${columnName}" does not exist in "${sheet.name}".`);
            continue;
          }
          if (colIndex === 0 || canonicalizeDisplayName(columnName) === 'row_id') {
            errors.push(`${label}: Renaming primary key column "row_id" (column 0) is forbidden.`);
            continue;
          }
          if (canonicalizeDisplayName(newColumnName) === 'row_id') {
            errors.push(`${label}: Cannot rename column "${columnName}" to reserved "row_id".`);
            continue;
          }
          const existingTargetIndex = findColumnIndex(headerRow, newColumnName);
          if (existingTargetIndex >= 0 && existingTargetIndex !== colIndex) {
            errors.push(`${label}: Column "${newColumnName}" already exists in "${sheet.name}".`);
            continue;
          }
          const renamedSqlColumn = sheet.sourceData.ddl
            ? parseDDLColumnNames(sheet.sourceData.ddl)[colIndex]
            : undefined;
          headerRow[colIndex] = newColumnName;
          // AI-21: sync only the inline DDL comment for a renamed column,
          // preserving the physical column definition and all constraints.
          const patchedRenameDdl = sheet.sourceData.ddl && renamedSqlColumn
            ? updateDDLColumnComment(sheet.sourceData.ddl, renamedSqlColumn, newColumnName)
            : null;
          applyPatchedDdlOrFallback(op.sheetKey, sheet, patchedRenameDdl, warnings);
          break;
        }

        case 'update_ddl': {
          const sheet = getSheetFromCatalog(preview, op.sheetKey);
          if (!sheet) {
            errors.push(`${label}: Sheet "${op.sheetKey}" does not exist.`);
            continue;
          }
          const ddl = op.ddl ?? '';
          const ddlResult = validateDdl(ddl, label);
          if (ddlResult.ok === false) {
            errors.push(ddlResult.error);
            continue;
          }
          warnings.push(...ddlResult.warnings);
          let expectedPhysicalName = '';
          try {
            expectedPhysicalName = resolvePhysicalTableName(sheet.name, op.sheetKey);
          } catch (err) {
            errors.push(`${label}: ${err instanceof Error ? err.message : String(err)}`);
            continue;
          }
          const mismatch = validateDdlAgainstSheet(
            label,
            ddlResult.columns,
            ddlResult.tableName,
            expectedPhysicalName,
            sheet.content[0] ?? [],
          );
          if (mismatch) {
            errors.push(mismatch);
            continue;
          }
          sheet.sourceData.ddl = ddl.trim();
          break;
        }
      }
    }

    // Validate all remaining sheets for column identifier collisions.
    for (const { sheetKey, sheet } of getSortedSheets(preview)) {
      const headers = sheet.content[0] ?? [];
      if (headers.length === 0) {
        errors.push(`Sheet "${sheetKey}" ("${sheet.name}") has an empty header row.`);
        continue;
      }
      const mapped = mapSqlColumnIdentifiers(headers);
      for (const diag of mapped.diagnostics) {
        if (diag.code === 'duplicate_canonical_column_name') {
          errors.push(
            `Sheet "${sheetKey}" ("${sheet.name}") has duplicate canonical column "${diag.originalName}" at column #${diag.index + 1}.`,
          );
        } else if (diag.code === 'misplaced_row_id') {
          errors.push(
            `Sheet "${sheetKey}" ("${sheet.name}") has misplaced "row_id" at column #${diag.index + 1}.`,
          );
        } else if (diag.code === 'empty_column_name') {
          errors.push(
            `Sheet "${sheetKey}" ("${sheet.name}") has empty column name at column #${diag.index + 1}.`,
          );
        } else if (diag.code === 'missing_row_id') {
          warnings.push(
            `Sheet "${sheetKey}" ("${sheet.name}") column 0 is "${diag.originalName}", expected "row_id".`,
          );
        }
      }
    }

    // Validate physical SQLite table names do not collide across the whole catalog.
    try {
      resolvePhysicalTableNames(preview);
    } catch (err) {
      if (err instanceof PhysicalTableNameCollisionError) {
        errors.push(err.message);
      } else {
        errors.push(err instanceof Error ? err.message : String(err));
      }
    }

    const valid = errors.length === 0;
    return {
      valid,
      operations: clonedOps,
      previewCatalog: valid ? preview : null,
      errors,
      warnings,
      baseCatalogFingerprint: computeCatalogFingerprint(catalog),
    };
  }

  async proposeChangesFromAi(
    catalog: TableCatalog,
    userRequest: string,
    signal?: AbortSignal,
    options?: ProposeChangesFromAiOptions,
  ): Promise<TemplateProposalCompileResultWithFingerprint> {
    const baseCatalogFingerprint = computeCatalogFingerprint(catalog);
    if (!this.aiGateway) {
      return {
        valid: false,
        operations: [],
        previewCatalog: null,
        errors: ['AI gateway is not configured for Template Assistant.'],
        warnings: [],
        baseCatalogFingerprint,
      };
    }
    const trimmedRequest = userRequest.trim();
    if (!trimmedRequest) {
      return {
        valid: false,
        operations: [],
        previewCatalog: null,
        errors: ['User request must not be empty.'],
        warnings: [],
        baseCatalogFingerprint,
      };
    }

    // Legacy draft protocols (V2 incremental / V3 full replace) delegate to
    // the draft path and map the result back to the Wave-2 proposal shape.
    if (options?.protocolVersion === 2 || options?.protocolVersion === 3) {
      const draftResult = await this.proposeDraftFromAi(catalog, trimmedRequest, signal, {
        presetId: options.presetId,
        promptSegments: options.promptSegments,
        anchorSheetKey: options.anchorSheetKey,
        currentSheetKey: options.anchorSheetKey,
        protocolVersion: options.protocolVersion,
        priorTurns: options.priorTurns,
        history: options.history,
        sheetOrder: options.sheetOrder,
        maxRepairRetries: options.maxRepairRetries,
        retryBaseDelayMs: options.retryBaseDelayMs,
        schemaMigrationPreflight: options.schemaMigrationPreflight,
      });
      return {
        valid: draftResult.valid,
        operations: [...draftResult.operations],
        previewCatalog: draftResult.previewCatalog,
        errors: [...draftResult.errors],
        warnings: [...draftResult.warnings],
        baseCatalogFingerprint,
        ...(draftResult.draft ? { draft: draftResult.draft } : {}),
        ...(draftResult.compileResult ? { compileResult: draftResult.compileResult } : {}),
        lockChanges: draftResult.lockChanges,
        ...(draftResult.compileResult ? { diff: draftResult.compileResult.diff } : {}),
        ...(draftResult.compileResult ? { highRiskItems: draftResult.compileResult.highRiskItems } : {}),
        ...(draftResult.compileResult ? { orderedSheetKeys: draftResult.compileResult.orderedSheetKeys } : {}),
        ...(draftResult.compileResult ? { deletedSheetKeys: draftResult.compileResult.deletedSheetKeys } : {}),
        ...(draftResult.compileResult ? { focusSheetKey: draftResult.compileResult.focusSheetKey } : {}),
        v3RowIdGuardFindings: draftResult.v3RowIdGuardFindings,
        aiRawText: draftResult.aiRawText,
        repairRetriesUsed: draftResult.repairRetriesUsed ?? 0,
      };
    }

    const aiGateway = this.aiGateway;
    const maxRepairRetries = normalizeMaxRepairRetries(options?.maxRepairRetries);
    const retryBaseDelayMs = normalizeRetryBaseDelayMs(options?.retryBaseDelayMs);
    // AI-23: placeholder payloads expand with the ACTIVE protocol (default v3),
    // never a hardcoded v2 payload. (Explicit 2/3 already delegated above;
    // only an explicit v1 request keeps v2 payload semantics here.)
    const activeProtocolVersion: 2 | 3 = options?.protocolVersion === 1 ? 2 : 3;
    let repairReason = '';
    let repairRetriesUsed = 0;

    try {
      while (true) {
        const roundUserRequest = repairReason
          ? buildTemplateAssistantRepairRequest(trimmedRequest, repairReason, activeProtocolVersion)
          : trimmedRequest;
        const filteredSegments = options?.promptSegments?.filter(
          seg => typeof seg.content === 'string' && seg.content.trim().length > 0,
        );
        const customSegments = filteredSegments
          ? migrateLegacyV2ProtocolSegmentsForRequest(filteredSegments, activeProtocolVersion)
          : filteredSegments;
        // Expand $1-$4 / {{assistant.referenceDocs}} placeholders when custom
        // segments use them; plain segments pass through byte-identical.
        // AI-23: payload built with the ACTIVE protocol version, not hardcoded v2.
        const needsExpansion = customSegments?.some(seg => /\$[1-4]|\{\{assistant\.referenceDocs\}\}/.test(seg.content)) ?? false;
        const valueMap = needsExpansion
          ? buildAssistantPlaceholderContext(
              buildUserPromptPayload({
                catalog,
                currentSheetKey: options?.anchorSheetKey || null,
                userRequest: roundUserRequest,
                protocolVersion: activeProtocolVersion,
                baseFingerprint: baseCatalogFingerprint,
              }),
              buildTemplateAssistantEmbeddedReferenceText(),
            )
          : null;
        const messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }> =
          customSegments && customSegments.length > 0
            ? customSegments.map(seg => ({
                role: normalizePromptRole(seg.role),
                content: valueMap ? applyTemplateAssistantPlaceholders(seg.content.trim(), valueMap) : seg.content.trim(),
              }))
            : [{ role: 'system', content: TEMPLATE_ASSISTANT_SYSTEM_PROMPT }];

        for (const turn of normalizePriorTurns(options?.priorTurns, options?.history)) {
          messages.push(turn);
        }

        const userContentParts: string[] = [
          'Current catalog schema:',
          buildCatalogSchemaSummary(catalog),
        ];
        if (options?.anchorSheetKey && options.anchorSheetKey.trim().length > 0) {
          userContentParts.push('', `Anchor sheet: ${options.anchorSheetKey.trim()}`);
        }
        userContentParts.push('', 'Requested change:', roundUserRequest);
        messages.push({ role: 'user', content: userContentParts.join('\n') });

        const completion = await completeWithTransportRetry(
          () => aiGateway.complete({
            namespace: 'template-assistant',
            role: 'templateAssistant',
            presetId: options?.presetId,
            messages,
            signal,
          }),
          signal,
          retryBaseDelayMs,
        );

        // Draft-protocol responses (tagged or protocolVersion-bearing JSON)
        // compile through the full V1/V2/V3 compiler; everything else keeps
        // the Wave-2 operations-array contract.
        const rawContent = completion.content ?? '';
        if (rawContent.includes('<templateAssistantDraft>') || rawContent.includes('"protocolVersion"')) {
          let draft: TemplateAssistantDraft;
          try {
            draft = parseTemplateAssistantDraft(rawContent);
          } catch (draftErr) {
            const message = draftErr instanceof Error ? draftErr.message : String(draftErr);
            if (repairRetriesUsed < maxRepairRetries) {
              repairRetriesUsed += 1;
              repairReason = message;
              continue;
            }
            return {
              valid: false,
              operations: [],
              previewCatalog: null,
              errors: [message],
              warnings: [],
              baseCatalogFingerprint,
              aiRawText: rawContent,
              repairRetriesUsed,
            };
          }
          const draftResult = await this.finishDraftResult(catalog, draft, rawContent, trimmedRequest, options?.sheetOrder, {
            requestedProtocolVersion: activeProtocolVersion,
            schemaMigrationPreflight: options?.schemaMigrationPreflight,
          });
          const mapped: TemplateProposalCompileResultWithFingerprint = {
            valid: draftResult.valid,
            operations: [...draftResult.operations],
            previewCatalog: draftResult.previewCatalog,
            errors: [...draftResult.errors],
            warnings: [...draftResult.warnings],
            baseCatalogFingerprint,
            ...(draftResult.draft ? { draft: draftResult.draft } : {}),
            ...(draftResult.compileResult ? { compileResult: draftResult.compileResult } : {}),
            lockChanges: draftResult.lockChanges,
            ...(draftResult.compileResult ? { diff: draftResult.compileResult.diff } : {}),
            ...(draftResult.compileResult ? { highRiskItems: draftResult.compileResult.highRiskItems } : {}),
            ...(draftResult.compileResult ? { orderedSheetKeys: draftResult.compileResult.orderedSheetKeys } : {}),
            ...(draftResult.compileResult ? { deletedSheetKeys: draftResult.compileResult.deletedSheetKeys } : {}),
            ...(draftResult.compileResult ? { focusSheetKey: draftResult.compileResult.focusSheetKey } : {}),
            v3RowIdGuardFindings: draftResult.v3RowIdGuardFindings,
            aiRawText: draftResult.aiRawText,
            repairRetriesUsed,
          };
          if (draftResult.valid) return mapped;
          if (repairRetriesUsed < maxRepairRetries) {
            repairRetriesUsed += 1;
            repairReason = draftResult.errors.join('；');
            continue;
          }
          return mapped;
        }

        const parsed = parseTemplateOperationsFromAiResponse(completion.content);
        if (parsed.error) {
          if (repairRetriesUsed < maxRepairRetries) {
            repairRetriesUsed += 1;
            repairReason = parsed.error;
            continue;
          }
          return {
            valid: false,
            operations: [],
            previewCatalog: null,
            errors: [parsed.error],
            warnings: [],
            baseCatalogFingerprint,
            repairRetriesUsed,
          };
        }
        const compiled = this.compileProposal(catalog, parsed.operations);
        if (compiled.valid) {
          return { ...compiled, repairRetriesUsed };
        }
        if (repairRetriesUsed < maxRepairRetries) {
          repairRetriesUsed += 1;
          repairReason = compiled.errors.join('；');
          continue;
        }
        return { ...compiled, repairRetriesUsed };
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.warn('[TemplateAssistant] proposeChangesFromAi failed:', message);
      return {
        valid: false,
        operations: [],
        previewCatalog: null,
        errors: [message],
        warnings: [],
        baseCatalogFingerprint,
        repairRetriesUsed,
      };
    }
  }

  /** Compiles a legacy V1/V2/V3 draft against a catalog (throws on invalid drafts). */
  compileDraft(
    catalog: TableCatalog,
    draft: unknown,
    options?: { readonly sheetOrder?: readonly string[] | null; readonly currentSheetKey?: string | null },
  ): TemplateAssistantCompileResult {
    return compileTemplateAssistantDraft({
      catalog,
      sheetOrder: options?.sheetOrder ?? null,
      currentSheetKey: options?.currentSheetKey ?? null,
      draft,
    });
  }

  private async finishDraftResult(
    catalog: TableCatalog,
    draft: TemplateAssistantDraft,
    aiRawText: string,
    userRequest: string,
    sheetOrder?: readonly string[] | null,
    options?: {
      readonly requestedProtocolVersion?: 2 | 3;
      readonly schemaMigrationPreflight?: SchemaMigrationPreflightHook;
    },
  ): Promise<TemplateAssistantDraftProposalResult> {
    const baseCatalogFingerprint = computeCatalogFingerprint(catalog);
    const empty = (errors: readonly string[], warnings: readonly string[]): TemplateAssistantDraftProposalResult => ({
      draft,
      aiRawText,
      messages: [],
      compileResult: null,
      operations: [],
      previewCatalog: null,
      valid: false,
      errors: [...errors],
      warnings: [...warnings],
      baseCatalogFingerprint,
      v3RowIdGuardFindings: [],
      lockChanges: [],
    });
    // AI-22 protocol consistency gate (baseline service.ts:2271-2286):
    // a v3 request only accepts v3 output; an explicit v2 request accepts v1/v2.
    const requestedProtocolVersion = options?.requestedProtocolVersion;
    const protocolAccepted = requestedProtocolVersion === 2
      ? draft.protocolVersion === 1 || draft.protocolVersion === 2
      : requestedProtocolVersion === 3
        ? draft.protocolVersion === 3
        : true;
    if (!protocolAccepted) {
      return empty(
        [`AI 返回的协议版本 (${draft.protocolVersion}) 与请求的协议版本 (${requestedProtocolVersion}) 不一致`],
        [...draft.warnings],
      );
    }
    if (draft.baseFingerprint !== baseCatalogFingerprint) {
      return empty(
        ['Template draft baseFingerprint does not match the current catalog; the template changed since generation. Please regenerate.'],
        [...draft.warnings],
      );
    }
    let compileResult: TemplateAssistantCompileResult;
    try {
      compileResult = compileTemplateAssistantDraft({
        catalog,
        sheetOrder: sheetOrder ?? null,
        currentSheetKey: draft.selectedSheetKey,
        draft,
      });
    } catch (err) {
      return empty([err instanceof Error ? err.message : String(err)], [...draft.warnings]);
    }
    // AI-22 schema-migration preflight (baseline service.ts:2312-2322):
    // blockers reject the draft instead of letting it reach apply.
    const preflightBlockers = await runSchemaMigrationPreflight(
      {
        baselineData: catalog,
        candidateData: compileResult.candidateData,
        intents: compileResult.schemaMigrationIntents,
      },
      options?.schemaMigrationPreflight,
    );
    if (preflightBlockers.length > 0) {
      return empty(
        [`schema migration preflight 失败：${preflightBlockers.join('；')}`],
        [...draft.warnings],
      );
    }
    const v3RowIdGuardFindings: readonly TemplateAssistantV3RowIdGuardFinding[] = draft.protocolVersion === 3
      && draft.result.action === 'replace'
      ? collectV3RowIdGuardFindings(catalog, compileResult.candidateData, draft.result.sheetKey, userRequest)
      : [];
    const warnings = [...draft.warnings];
    if (v3RowIdGuardFindings.length > 0) {
      warnings.push('V3 row_id shrink guard: replacement drops existing rows without an explicit delete request; confirmation is required before applying.');
    }
    return {
      draft,
      aiRawText,
      messages: [],
      compileResult,
      operations: mapDraftDiffToOperations(compileResult),
      previewCatalog: compileResult.candidateData,
      valid: true,
      errors: [],
      warnings,
      baseCatalogFingerprint,
      v3RowIdGuardFindings,
      lockChanges: compileResult.lockChanges,
    };
  }

  /**
   * Generates a legacy V1/V2/V3 draft via the AI gateway: builds messages
   * with placeholder expansion + multi-turn history, parses the draft,
   * verifies the fingerprint, compiles, and collects the V3 row_id guard.
   */
  async proposeDraftFromAi(
    catalog: TableCatalog,
    userRequest: string,
    signal?: AbortSignal,
    options?: ProposeChangesFromAiOptions & { readonly currentSheetKey?: string | null },
  ): Promise<TemplateAssistantDraftProposalResult> {
    const baseCatalogFingerprint = computeCatalogFingerprint(catalog);
    const baseMessages: readonly { role: string; content: string }[] = [];
    const failure = (
      errors: readonly string[],
      aiRawText = '',
      messages: readonly { role: string; content: string }[] = baseMessages,
      draft: TemplateAssistantDraft | null = null,
    ): TemplateAssistantDraftProposalResult => ({
      draft,
      aiRawText,
      messages,
      compileResult: null,
      operations: [],
      previewCatalog: null,
      valid: false,
      errors: [...errors],
      warnings: [],
      baseCatalogFingerprint,
      v3RowIdGuardFindings: [],
      lockChanges: [],
    });
    if (!this.aiGateway) {
      return failure(['AI gateway is not configured for Template Assistant.']);
    }
    const trimmedRequest = userRequest.trim();
    if (!trimmedRequest) {
      return failure(['User request must not be empty.']);
    }
    // AI-20: default protocol is v3 (baseline); only an explicit v2 (or v1,
    // which shares v2 payload/operations semantics) request stays incremental.
    const protocolVersion: 2 | 3 = options?.protocolVersion === 2 || options?.protocolVersion === 1 ? 2 : 3;
    const maxRepairRetries = normalizeMaxRepairRetries(options?.maxRepairRetries);
    const retryBaseDelayMs = normalizeRetryBaseDelayMs(options?.retryBaseDelayMs);
    const aiGateway = this.aiGateway;

    // AI-19 repair loop (baseline runTemplateAssistantSession_ACU): parse /
    // validate / fingerprint / preflight failures feed the error text back to
    // the model for up to `maxRepairRetries` self-correction attempts
    // (default 1). Context-budget failures are input-side and never repaired.
    let repairReason = '';
    let repairRetriesUsed = 0;
    let messages: Array<{ role: string; content: string }> = [];
    while (true) {
      const roundUserRequest = repairReason
        ? buildTemplateAssistantRepairRequest(trimmedRequest, repairReason, protocolVersion)
        : trimmedRequest;
      try {
        messages = buildTemplateAssistantMessages({
          catalog,
          currentSheetKey: options?.currentSheetKey ?? options?.anchorSheetKey ?? null,
          anchorSheetKey: options?.anchorSheetKey,
          userRequest: roundUserRequest,
          protocolVersion,
          promptSegments: options?.promptSegments,
          priorTurns: options?.priorTurns,
          history: options?.history,
          baseFingerprint: baseCatalogFingerprint,
        });
      } catch (err) {
        return { ...failure([err instanceof Error ? err.message : String(err)]), repairRetriesUsed };
      }

      let aiRawText: string;
      try {
        const completion = await completeWithTransportRetry(
          () => aiGateway.complete({
            namespace: 'template-assistant',
            role: 'templateAssistant',
            presetId: options?.presetId,
            messages: messages.map((m) => ({ role: normalizePromptRole(m.role), content: m.content })),
            signal,
          }),
          signal,
          retryBaseDelayMs,
        );
        aiRawText = completion.content ?? '';
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        this.logger.warn('[TemplateAssistant] proposeDraftFromAi failed:', message);
        return { ...failure([message], '', messages), repairRetriesUsed };
      }

      let draft: TemplateAssistantDraft;
      try {
        draft = parseTemplateAssistantDraft(aiRawText);
      } catch (parseErr) {
        const message = parseErr instanceof Error ? parseErr.message : String(parseErr);
        if (repairRetriesUsed < maxRepairRetries) {
          repairRetriesUsed += 1;
          repairReason = message;
          continue;
        }
        return { ...failure([message], aiRawText, messages), repairRetriesUsed };
      }

      const finished = await this.finishDraftResult(catalog, draft, aiRawText, trimmedRequest, options?.sheetOrder, {
        requestedProtocolVersion: protocolVersion,
        schemaMigrationPreflight: options?.schemaMigrationPreflight,
      });
      if (finished.valid) {
        return { ...finished, messages, repairRetriesUsed };
      }
      if (repairRetriesUsed < maxRepairRetries) {
        repairRetriesUsed += 1;
        repairReason = finished.errors.join('；');
        continue;
      }
      return { ...finished, messages, repairRetriesUsed };
    }
  }

  /** Applies a compiled legacy draft result through the atomic, fingerprint-guarded applier. */
  async applyCompiledDraft(
    compileResult: TemplateAssistantCompileResult,
    options?: { readonly expectedCatalogFingerprint?: string },
  ): Promise<{ ok: boolean; error?: string }> {
    const proposal: TemplateProposalCompileResultWithFingerprint = {
      valid: true,
      operations: mapDraftDiffToOperations(compileResult),
      previewCatalog: compileResult.candidateData,
      errors: [],
      warnings: [],
      baseCatalogFingerprint: options?.expectedCatalogFingerprint ?? '',
    };
    return this.applyCompiledProposal(proposal, options);
  }

  async applyCompiledProposal(
    result: TemplateProposalCompileResult,
    options?: { readonly expectedCatalogFingerprint?: string },
  ): Promise<{ ok: boolean; error?: string }> {
    if (!result.valid || !result.previewCatalog) {
      return {
        ok: false,
        error: result.errors[0] ?? 'Cannot apply invalid or empty template proposal.',
      };
    }
    if (!this.tableDomain) {
      return {
        ok: false,
        error: 'Table domain is not configured for Template Assistant.',
      };
    }

    const previewCatalog = result.previewCatalog;
    const currentCatalog = this.tableDomain.getCatalog();

    // Optimistic concurrency: never apply a stale preview over a schema
    // that changed after compilation.
    const resultFingerprint = (result as TemplateProposalCompileResultWithFingerprint).baseCatalogFingerprint;
    const expectedFingerprint = options?.expectedCatalogFingerprint ?? resultFingerprint;
    if (expectedFingerprint) {
      if (!currentCatalog) {
        return {
          ok: false,
          error: 'Table catalog changed since this proposal was compiled (catalog unavailable); please regenerate the proposal.',
        };
      }
      const currentFingerprint = computeCatalogFingerprint(currentCatalog);
      if (currentFingerprint !== expectedFingerprint) {
        return {
          ok: false,
          error: 'Table structure changed since this proposal was compiled; please regenerate the proposal instead of applying a stale preview.',
        };
      }
    }

    // AI-22 final preflight before applying (baseline service.ts:2467-2475):
    // DDL/header inconsistencies or malformed migration intents block the apply.
    if (currentCatalog) {
      const intents = (result as TemplateProposalCompileResultWithFingerprint).compileResult?.schemaMigrationIntents ?? {};
      const preflightBlockers = collectSchemaMigrationPreflightBlockers({
        baselineData: currentCatalog,
        candidateData: previewCatalog,
        intents,
      });
      if (preflightBlockers.length > 0) {
        return {
          ok: false,
          error: `schema migration preflight 失败：${preflightBlockers.join('；')}`,
        };
      }
    }

    const previousSheets = new Map<string, TableSheet>();
    if (currentCatalog) {
      for (const { sheetKey, sheet } of getSortedSheets(currentCatalog)) {
        previousSheets.set(sheetKey, cloneSheetPreservingExtras(sheet));
      }
    }

    const previewEntries = getSortedSheets(previewCatalog);
    const previewKeySet = new Set(previewEntries.map(entry => entry.sheetKey));
    const keysToDrop: string[] = [];
    for (const prevKey of previousSheets.keys()) {
      if (!previewKeySet.has(prevKey)) {
        keysToDrop.push(prevKey);
      }
    }

    const sheetsToUpsert: Array<{ sheetKey: string; sheet: TableSheet }> = [];
    for (const { sheetKey, sheet } of previewEntries) {
      const prev = previousSheets.get(sheetKey);
      if (!prev || normalizeSheetSnapshotForDiff(prev) !== normalizeSheetSnapshotForDiff(sheet)) {
        sheetsToUpsert.push({ sheetKey, sheet: cloneSheetPreservingExtras(sheet) });
      }
    }

    const appliedDrops: string[] = [];
    const appliedUpserts: Array<{ sheetKey: string; existedBefore: boolean }> = [];

    try {
      for (const dropKey of keysToDrop) {
        await this.tableDomain.dropSheet(dropKey);
        appliedDrops.push(dropKey);
      }
      for (const { sheetKey, sheet } of sheetsToUpsert) {
        const existedBefore = previousSheets.has(sheetKey);
        await this.tableDomain.upsertSheet(sheetKey, sheet);
        appliedUpserts.push({ sheetKey, existedBefore });
      }
      return { ok: true };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.error('[TemplateAssistant] applyCompiledProposal failed; attempting rollback:', message);

      // Best-effort rollback in reverse order so catalog remains consistent.
      for (let i = appliedUpserts.length - 1; i >= 0; i -= 1) {
        const entry = appliedUpserts[i]!;
        try {
          if (entry.existedBefore) {
            const orig = previousSheets.get(entry.sheetKey);
            if (orig) await this.tableDomain.upsertSheet(entry.sheetKey, cloneSheetPreservingExtras(orig));
          } else {
            await this.tableDomain.dropSheet(entry.sheetKey);
          }
        } catch (rollbackErr) {
          this.logger.warn('[TemplateAssistant] Rollback upsert failed:', entry.sheetKey, rollbackErr);
        }
      }
      for (let i = appliedDrops.length - 1; i >= 0; i -= 1) {
        const droppedKey = appliedDrops[i]!;
        const orig = previousSheets.get(droppedKey);
        if (orig) {
          try {
            await this.tableDomain.upsertSheet(droppedKey, cloneSheetPreservingExtras(orig));
          } catch (rollbackErr) {
            this.logger.warn('[TemplateAssistant] Rollback drop failed:', droppedKey, rollbackErr);
          }
        }
      }

      return { ok: false, error: message };
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
  }
}

export function isRowIdRow(row: TableRow): boolean {
  return String(row[0] ?? '').trim().length > 0;
}
