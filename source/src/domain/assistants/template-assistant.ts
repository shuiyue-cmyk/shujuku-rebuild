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

export interface ProposeChangesFromAiOptions {
  readonly presetId?: string;
  readonly promptSegments?: readonly { readonly role: string; readonly content: string }[];
  readonly anchorSheetKey?: string;
  /** Legacy draft protocol version: 2 = incremental ops, 3 = single-sheet full replace. */
  readonly protocolVersion?: 1 | 2 | 3;
  /** Ordered prior conversation turns (user/assistant pairs) for multi-turn sessions. */
  readonly priorTurns?: readonly TemplateAssistantPriorTurn[];
  /** Flat role/content history alternative to priorTurns. */
  readonly history?: readonly { readonly role: 'user' | 'assistant'; readonly content: string }[];
  readonly sheetOrder?: readonly string[] | null;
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

/** Builds the $1-$4 payload object (8 top-level keys, legacy partition parity). */
export function buildUserPromptPayload(input: BuildTemplateAssistantPayloadInput): Record<string, unknown> {
  const protocolVersion: 2 | 3 = input.protocolVersion === 3 ? 3 : 2;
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

export function buildCoreProtocolCard(protocolVersion: 2 | 3 = 2): string {
  if (protocolVersion === 3) {
    return [
      TEMPLATE_ASSISTANT_CORE_PROTOCOL_MARKER,
      'v3 单表完整替换协议：每轮只能返回一个 result（replace 一张已存在表 / create 一张新表 / delete 一张已存在表）。',
      'replace/create 必须返回完整 sheet 对象（name/domain/type/enable/required/content/sourceData/updateConfig/exportConfig 齐全，sourceData.ddl 非空且逐列匹配表头，首列 row_id）。',
      '未目标表保持不变，缺席不等于删除。删除行须在需求中明确表达，否则 row_id 集合缩减守卫会要求高风险确认。',
    ].join('\n');
  }
  return [
    TEMPLATE_ASSISTANT_CORE_PROTOCOL_MARKER,
    'v2 增量协议操作白名单：add_sheet、rename_sheet、delete_sheet、move_sheet、patch_sheet_source_data、patch_sheet_update_config、patch_sheet_export_config、patch_sheet_content、patch_sheet_schema、patch_sheet_locks、patch_global_injection_config。',
    'patch_sheet_source_data 只允许 note/initNode/insertNode/updateNode/deleteNode，DDL 只能通过 patch_sheet_schema.patch.ddl 修改。',
  ].join('\n');
}

export function buildDefaultTemplateAssistantSystemPrompt(protocolVersion: 2 | 3 = 2): string {
  const referenceText = buildTemplateAssistantEmbeddedReferenceText();
  if (protocolVersion === 3) {
    return [
      '你是 UnbirthDB 的 AI 改表助手。只能输出一个被 <templateAssistantDraft> 和 </templateAssistantDraft> 包裹的 JSON 对象，不能输出解释文本。',
      '严格使用 protocolVersion=3、mode="single_sheet_full_replace"、atomic=true，并原样回显 baseFingerprint 与 requestId（随机非空字符串）。',
      buildCoreProtocolCard(3),
      referenceText,
    ].join('\n\n');
  }
  return [
    '你是 UnbirthDB 的 AI 改表助手。只能输出一个被 <templateAssistantDraft> 和 </templateAssistantDraft> 包裹的 JSON 对象，不能输出解释文本。',
    '严格使用 protocolVersion=2、mode="modify_current_template_incremental"、atomic=true，并原样回显 baseFingerprint 与 requestId（随机非空字符串）。',
    buildCoreProtocolCard(2),
    'add_sheet 必须同时提供非空 sheetName 和至少一个 headers 项，并尽量提供完整的 sourceData 五段（note/initNode/insertNode/updateNode/deleteNode）。',
    referenceText,
  ].join('\n\n');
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
  const protocolVersion: 2 | 3 = input.protocolVersion === 3 ? 3 : 2;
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

  const segments = normalizeTemplateAssistantPromptSegments(input.promptSegments);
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
          const fallbackDdl = tryBuildFallbackDdl(op.sheetKey, sheet);
          if (fallbackDdl && sheet.sourceData.ddl) {
            sheet.sourceData.ddl = fallbackDdl;
          }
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
          const fallbackDdl = tryBuildFallbackDdl(op.sheetKey, sheet);
          if (fallbackDdl) {
            sheet.sourceData.ddl = fallbackDdl;
          }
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
          for (let r = 0; r < sheet.content.length; r += 1) {
            const row = sheet.content[r]!;
            if (colIndex < row.length) {
              row.splice(colIndex, 1);
            }
          }
          const fallbackDdl = tryBuildFallbackDdl(op.sheetKey, sheet);
          if (fallbackDdl) {
            sheet.sourceData.ddl = fallbackDdl;
          }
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
          headerRow[colIndex] = newColumnName;
          const fallbackDdl = tryBuildFallbackDdl(op.sheetKey, sheet);
          if (fallbackDdl) {
            sheet.sourceData.ddl = fallbackDdl;
          }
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
      };
    }

    try {
      const customSegments = options?.promptSegments?.filter(
        seg => typeof seg.content === 'string' && seg.content.trim().length > 0,
      );
      // Expand $1-$4 / {{assistant.referenceDocs}} placeholders when custom
      // segments use them; plain segments pass through byte-identical.
      const needsExpansion = customSegments?.some(seg => /\$[1-4]|\{\{assistant\.referenceDocs\}\}/.test(seg.content)) ?? false;
      const valueMap = needsExpansion
        ? buildAssistantPlaceholderContext(
            buildUserPromptPayload({
              catalog,
              currentSheetKey: options?.anchorSheetKey || null,
              userRequest: trimmedRequest,
              protocolVersion: 2,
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
      userContentParts.push('', 'Requested change:', trimmedRequest);
      messages.push({ role: 'user', content: userContentParts.join('\n') });

      const completion = await this.aiGateway.complete({
        namespace: 'template-assistant',
        role: 'templateAssistant',
        presetId: options?.presetId,
        messages,
        signal,
      });

      // Draft-protocol responses (tagged or protocolVersion-bearing JSON)
      // compile through the full V1/V2/V3 compiler; everything else keeps
      // the Wave-2 operations-array contract.
      const rawContent = completion.content ?? '';
      if (rawContent.includes('<templateAssistantDraft>') || rawContent.includes('"protocolVersion"')) {
        try {
          const draft = parseTemplateAssistantDraft(rawContent);
          const draftResult = this.finishDraftResult(catalog, draft, rawContent, trimmedRequest, options?.sheetOrder);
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
          };
        } catch (draftErr) {
          const message = draftErr instanceof Error ? draftErr.message : String(draftErr);
          return {
            valid: false,
            operations: [],
            previewCatalog: null,
            errors: [message],
            warnings: [],
            baseCatalogFingerprint,
            aiRawText: rawContent,
          };
        }
      }

      const parsed = parseTemplateOperationsFromAiResponse(completion.content);
      if (parsed.error) {
        return {
          valid: false,
          operations: [],
          previewCatalog: null,
          errors: [parsed.error],
          warnings: [],
          baseCatalogFingerprint,
        };
      }
      return this.compileProposal(catalog, parsed.operations);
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

  private finishDraftResult(
    catalog: TableCatalog,
    draft: TemplateAssistantDraft,
    aiRawText: string,
    userRequest: string,
    sheetOrder?: readonly string[] | null,
  ): TemplateAssistantDraftProposalResult {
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
    const protocolVersion: 2 | 3 = options?.protocolVersion === 3 ? 3 : 2;
    let messages: Array<{ role: string; content: string }>;
    try {
      messages = buildTemplateAssistantMessages({
        catalog,
        currentSheetKey: options?.currentSheetKey ?? options?.anchorSheetKey ?? null,
        anchorSheetKey: options?.anchorSheetKey,
        userRequest: trimmedRequest,
        protocolVersion,
        promptSegments: options?.promptSegments,
        priorTurns: options?.priorTurns,
        history: options?.history,
        baseFingerprint: baseCatalogFingerprint,
      });
    } catch (err) {
      return failure([err instanceof Error ? err.message : String(err)]);
    }
    try {
      const completion = await this.aiGateway.complete({
        namespace: 'template-assistant',
        role: 'templateAssistant',
        presetId: options?.presetId,
        messages: messages.map((m) => ({ role: normalizePromptRole(m.role), content: m.content })),
        signal,
      });
      const aiRawText = completion.content ?? '';
      let draft: TemplateAssistantDraft;
      try {
        draft = parseTemplateAssistantDraft(aiRawText);
      } catch (parseErr) {
        return failure([parseErr instanceof Error ? parseErr.message : String(parseErr)], aiRawText, messages);
      }
      const finished = this.finishDraftResult(catalog, draft, aiRawText, trimmedRequest, options?.sheetOrder);
      return { ...finished, messages };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.warn('[TemplateAssistant] proposeDraftFromAi failed:', message);
      return failure([message], '', messages);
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
