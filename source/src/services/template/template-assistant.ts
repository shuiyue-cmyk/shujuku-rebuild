/**
 * Headless AI template assistant: sends the user instruction plus the current
 * template through an injected completion port, parses the structured draft
 * (sheet/column/prompt modifications), validates and compiles a preview diff
 * before the caller applies the candidate template.
 */

import type {
  AiCompletionRequest,
  AiCompletionResponse,
  ChatCompletionMessage,
} from '../../core/types/ai';
import type {
  TemplateAssistantDiff,
  TemplateAssistantHighRiskItem,
} from '../../core/types/assistant';
import {
  getTableSheets,
  isTableSheet,
  type SheetExportConfig,
  type SheetSourceData,
  type SheetUpdateConfig,
  type TableCellValue,
  type TableDatabase,
  type TableRow,
  type TableSheet,
} from '../../core/types/table';
import {
  deepClone,
  extractJsonFromText,
  isPlainObject,
  stableStringify,
} from '../../core/utils/json';
import { sha256Hex } from '../../core/utils/sha256';
import { parseDdlColumns } from '../../core/utils/sql-utils';
import { buildCreateTableDdl, toAsciiSlug } from '../../data/sqlite/schema-mapper';
import {
  buildDefaultExportConfig,
  buildDefaultUpdateConfig,
  canonicalizeTemplateName,
  computeTemplateFingerprint,
  normalizeTemplateForSave,
  TemplatePresetValidationError,
} from './preset-service';

// ── Public contracts ────────────────────────────────────────────────────────

export interface AiCompletionPort {
  complete(request: AiCompletionRequest): Promise<AiCompletionResponse>;
}

export type TemplateAssistantErrorCode =
  | 'empty_instruction'
  | 'invalid_template'
  | 'ai_failed'
  | 'draft_parse_error'
  | 'draft_validation_error'
  | 'fingerprint_mismatch'
  | 'compile_error'
  | 'payload_too_large';

export class TemplateAssistantError extends Error {
  readonly code: TemplateAssistantErrorCode;
  readonly details?: unknown;

  constructor(code: TemplateAssistantErrorCode, message: string, details?: unknown) {
    super(message);
    this.name = 'TemplateAssistantError';
    this.code = code;
    this.details = details;
  }
}

export const TEMPLATE_ASSISTANT_PROTOCOL_VERSION = 3;
export const TEMPLATE_ASSISTANT_MAX_PROMPT_CHARS = 40_000;
export const TEMPLATE_ASSISTANT_DRAFT_TAG = 'templateAssistantDraft';
export const DEFAULT_TEMPLATE_ASSISTANT_REPAIR_RETRIES = 1;

export type TemplateAssistantPromptField = 'note' | 'initNode' | 'insertNode' | 'updateNode' | 'deleteNode';

export interface TemplateAssistantSheetCreateOperation {
  kind: 'sheet_create';
  name: string;
  /** Display headers excluding the leading `row_id` column. */
  headers: string[];
  /** Optional explicit sheet key (`sheet_*`); allocated deterministically when omitted. */
  sheetKey?: string;
  insertAfterSheetKey?: string;
  /** Data rows aligned with `headers` (row_id is auto-assigned). */
  rows?: TableCellValue[][];
  sourceData?: Partial<SheetSourceData>;
  updateConfig?: Partial<SheetUpdateConfig>;
  exportConfig?: Partial<SheetExportConfig>;
}

export interface TemplateAssistantSheetDeleteOperation {
  kind: 'sheet_delete';
  sheetKey: string;
}

export interface TemplateAssistantSheetRenameOperation {
  kind: 'sheet_rename';
  sheetKey: string;
  name: string;
}

export interface TemplateAssistantSheetUpdateOperation {
  kind: 'sheet_update';
  sheetKey: string;
  name?: string;
  sourceData?: Partial<SheetSourceData>;
  updateConfig?: Partial<SheetUpdateConfig>;
  exportConfig?: Partial<SheetExportConfig>;
}

export interface TemplateAssistantColumnAddOperation {
  kind: 'column_add';
  sheetKey: string;
  header: string;
  /** Insertion index in the header row (1..headers.length); appended when omitted. */
  index?: number;
  defaultValue?: TableCellValue;
  /** SQL column definition after the generated column name (default `TEXT`). */
  ddlDefinition?: string;
}

export interface TemplateAssistantColumnRenameOperation {
  kind: 'column_rename';
  sheetKey: string;
  column: string;
  newHeader: string;
}

export interface TemplateAssistantColumnDropOperation {
  kind: 'column_drop';
  sheetKey: string;
  column: string;
}

export interface TemplateAssistantPromptUpdateOperation {
  kind: 'prompt_update';
  sheetKey: string;
  field: TemplateAssistantPromptField;
  text: string;
}

export interface TemplateAssistantGlobalInjectionUpdateOperation {
  kind: 'global_injection_update';
  readableEntryPlacement?: Record<string, unknown>;
  wrapperPlacement?: Record<string, unknown>;
}

export type TemplateAssistantOperation =
  | TemplateAssistantSheetCreateOperation
  | TemplateAssistantSheetDeleteOperation
  | TemplateAssistantSheetRenameOperation
  | TemplateAssistantSheetUpdateOperation
  | TemplateAssistantColumnAddOperation
  | TemplateAssistantColumnRenameOperation
  | TemplateAssistantColumnDropOperation
  | TemplateAssistantPromptUpdateOperation
  | TemplateAssistantGlobalInjectionUpdateOperation;

export interface TemplateAssistantDraft {
  protocolVersion: 3;
  baseFingerprint: string;
  summary: string;
  warnings: string[];
  operations: TemplateAssistantOperation[];
}

export interface CompiledTemplateAssistantDraft {
  baseline: TableDatabase;
  candidate: TableDatabase;
  diff: TemplateAssistantDiff;
  highRiskItems: TemplateAssistantHighRiskItem[];
  summary: string;
  warnings: string[];
  draft: TemplateAssistantDraft;
}

export interface TemplateAssistantRequest {
  instruction: string;
  template: TableDatabase | string;
  selectedSheetKey?: string;
  /** API preset used for the completion call. */
  apiPresetName?: string;
  maxRepairRetries?: number;
  signal?: AbortSignal | null;
}

export interface TemplateAssistantPreview extends CompiledTemplateAssistantDraft {
  baseFingerprint: string;
}

export interface TemplateAssistantServiceOptions {
  ai: AiCompletionPort;
  maxRepairRetries?: number;
}

export interface TemplateAssistantMessageInput {
  instruction: string;
  template: TableDatabase;
  fingerprint: string;
  selectedSheetKey?: string;
}

// ── Fingerprint / draft parsing ─────────────────────────────────────────────

export function buildTemplateAssistantFingerprint(templateSource: TableDatabase | string): string {
  let normalized: TableDatabase;
  try {
    normalized = normalizeTemplateForSave(templateSource);
  } catch (error) {
    throw new TemplateAssistantError(
      'invalid_template',
      error instanceof Error ? error.message : '模板结构无效。',
      error instanceof TemplatePresetValidationError ? error.diagnostics : undefined,
    );
  }
  return computeTemplateFingerprint(normalized);
}

function draftValidationError(message: string, details?: unknown): TemplateAssistantError {
  return new TemplateAssistantError('draft_validation_error', message, details);
}

function isPlacementPatch(value: unknown): value is Record<string, unknown> {
  if (!isPlainObject(value)) return false;
  if (value.position !== undefined && typeof value.position !== 'string') return false;
  if (value.depth !== undefined && !Number.isFinite(value.depth)) return false;
  if (value.order !== undefined && !Number.isFinite(value.order)) return false;
  return true;
}

function validateOperationShape(raw: unknown, index: number): TemplateAssistantOperation {
  if (!isPlainObject(raw)) throw draftValidationError(`第 ${index + 1} 个操作必须是对象。`, { index });
  const kind = raw.kind;
  const fail = (message: string): never => {
    throw draftValidationError(`第 ${index + 1} 个操作（${String(kind)}）无效：${message}`, { index, kind });
  };
  const requireString = (field: string): string => {
    const value = raw[field];
    if (typeof value !== 'string' || !value.trim()) fail(`字段 ${field} 必须是非空字符串。`);
    return String(value).trim();
  };
  const optionalObject = (field: string): Record<string, unknown> | undefined => {
    if (raw[field] === undefined) return undefined;
    if (!isPlainObject(raw[field])) fail(`字段 ${field} 必须是对象。`);
    return raw[field] as Record<string, unknown>;
  };

  switch (kind) {
    case 'sheet_create': {
      const name = requireString('name');
      if (!Array.isArray(raw.headers) || raw.headers.length === 0
        || raw.headers.some((header) => typeof header !== 'string')) {
        fail('字段 headers 必须是非空字符串数组。');
      }
      const headers = (raw.headers as unknown[]).map((header) => String(header));
      if (raw.sheetKey !== undefined && (typeof raw.sheetKey !== 'string' || !raw.sheetKey.trim())) {
        fail('字段 sheetKey 必须是非空字符串。');
      }
      if (raw.insertAfterSheetKey !== undefined && typeof raw.insertAfterSheetKey !== 'string') {
        fail('字段 insertAfterSheetKey 必须是字符串。');
      }
      if (raw.rows !== undefined) {
        if (!Array.isArray(raw.rows) || raw.rows.some((row) => !Array.isArray(row))) {
          fail('字段 rows 必须是二维数组。');
        }
      }
      return {
        kind,
        name,
        headers,
        ...(typeof raw.sheetKey === 'string' ? { sheetKey: raw.sheetKey.trim() } : {}),
        ...(typeof raw.insertAfterSheetKey === 'string' ? { insertAfterSheetKey: raw.insertAfterSheetKey.trim() } : {}),
        ...(Array.isArray(raw.rows) ? { rows: raw.rows as TableCellValue[][] } : {}),
        ...(optionalObject('sourceData') ? { sourceData: optionalObject('sourceData') as Partial<SheetSourceData> } : {}),
        ...(optionalObject('updateConfig') ? { updateConfig: optionalObject('updateConfig') as Partial<SheetUpdateConfig> } : {}),
        ...(optionalObject('exportConfig') ? { exportConfig: optionalObject('exportConfig') as Partial<SheetExportConfig> } : {}),
      };
    }
    case 'sheet_delete':
      return { kind, sheetKey: requireString('sheetKey') };
    case 'sheet_rename':
      return { kind, sheetKey: requireString('sheetKey'), name: requireString('name') };
    case 'sheet_update': {
      const sheetKey = requireString('sheetKey');
      const name = raw.name === undefined ? undefined : requireString('name');
      const sourceData = optionalObject('sourceData');
      const updateConfig = optionalObject('updateConfig');
      const exportConfig = optionalObject('exportConfig');
      if (name === undefined && !sourceData && !updateConfig && !exportConfig) {
        fail('至少需要提供 name、sourceData、updateConfig、exportConfig 之一。');
      }
      return {
        kind,
        sheetKey,
        ...(name !== undefined ? { name } : {}),
        ...(sourceData ? { sourceData: sourceData as Partial<SheetSourceData> } : {}),
        ...(updateConfig ? { updateConfig: updateConfig as Partial<SheetUpdateConfig> } : {}),
        ...(exportConfig ? { exportConfig: exportConfig as Partial<SheetExportConfig> } : {}),
      };
    }
    case 'column_add': {
      const sheetKey = requireString('sheetKey');
      const header = requireString('header');
      if (raw.index !== undefined && (!Number.isInteger(raw.index) || Number(raw.index) < 1)) {
        fail('字段 index 必须是 >= 1 的整数。');
      }
      if (raw.defaultValue !== undefined && raw.defaultValue !== null && typeof raw.defaultValue !== 'string'
        && typeof raw.defaultValue !== 'number') {
        fail('字段 defaultValue 必须是字符串、数字或 null。');
      }
      if (raw.ddlDefinition !== undefined && typeof raw.ddlDefinition !== 'string') {
        fail('字段 ddlDefinition 必须是字符串。');
      }
      if (typeof raw.ddlDefinition === 'string' && /[\r\n]/.test(raw.ddlDefinition)) {
        fail('字段 ddlDefinition 不能包含换行。');
      }
      return {
        kind,
        sheetKey,
        header,
        ...(raw.index !== undefined ? { index: Number(raw.index) } : {}),
        ...(raw.defaultValue !== undefined ? { defaultValue: raw.defaultValue as TableCellValue } : {}),
        ...(typeof raw.ddlDefinition === 'string' && raw.ddlDefinition.trim()
          ? { ddlDefinition: raw.ddlDefinition.trim() }
          : {}),
      };
    }
    case 'column_rename':
      return {
        kind,
        sheetKey: requireString('sheetKey'),
        column: requireString('column'),
        newHeader: requireString('newHeader'),
      };
    case 'column_drop':
      return { kind, sheetKey: requireString('sheetKey'), column: requireString('column') };
    case 'prompt_update': {
      const sheetKey = requireString('sheetKey');
      const field = raw.field;
      if (field !== 'note' && field !== 'initNode' && field !== 'insertNode' && field !== 'updateNode' && field !== 'deleteNode') {
        fail('字段 field 必须是 note/initNode/insertNode/updateNode/deleteNode 之一。');
      }
      if (typeof raw.text !== 'string') fail('字段 text 必须是字符串。');
      return { kind, sheetKey, field: field as TemplateAssistantPromptField, text: String(raw.text) };
    }
    case 'global_injection_update': {
      const readable = raw.readableEntryPlacement;
      const wrapper = raw.wrapperPlacement;
      if (readable !== undefined && !isPlacementPatch(readable)) {
        fail('readableEntryPlacement 必须是位置配置对象。');
      }
      if (wrapper !== undefined && !isPlacementPatch(wrapper)) {
        fail('wrapperPlacement 必须是位置配置对象。');
      }
      if (readable === undefined && wrapper === undefined) {
        fail('至少需要提供 readableEntryPlacement 或 wrapperPlacement。');
      }
      return {
        kind,
        ...(readable ? { readableEntryPlacement: readable as Record<string, unknown> } : {}),
        ...(wrapper ? { wrapperPlacement: wrapper as Record<string, unknown> } : {}),
      };
    }
    default:
      throw draftValidationError(`第 ${index + 1} 个操作的 kind 不受支持：${String(kind)}`, { index, kind });
  }
}

/** Validates the structural shape of a parsed draft object. */
export function validateTemplateAssistantDraftShape(raw: unknown): TemplateAssistantDraft {
  if (!isPlainObject(raw)) throw draftValidationError('草稿必须是 JSON 对象。');
  if (raw.protocolVersion !== undefined && raw.protocolVersion !== TEMPLATE_ASSISTANT_PROTOCOL_VERSION) {
    throw draftValidationError(`不支持的协议版本：${String(raw.protocolVersion)}。`);
  }
  if (typeof raw.baseFingerprint !== 'string' || !raw.baseFingerprint.trim()) {
    throw draftValidationError('草稿缺少 baseFingerprint。');
  }
  if (!Array.isArray(raw.operations)) {
    throw draftValidationError('草稿必须包含 operations 数组。');
  }
  const warnings = Array.isArray(raw.warnings)
    ? raw.warnings.filter((item): item is string => typeof item === 'string')
    : [];
  const operations = raw.operations.map((operation, index) => validateOperationShape(operation, index));
  return {
    protocolVersion: TEMPLATE_ASSISTANT_PROTOCOL_VERSION,
    baseFingerprint: raw.baseFingerprint.trim(),
    summary: typeof raw.summary === 'string' ? raw.summary : '',
    warnings,
    operations,
  };
}

/** Extracts and validates the last `<templateAssistantDraft>` block (with fence/brace fallbacks). */
export function parseTemplateAssistantDraft(aiText: string): TemplateAssistantDraft {
  const text = String(aiText ?? '');
  if (!text.trim()) throw new TemplateAssistantError('draft_parse_error', 'AI 响应为空。');
  const pattern = /<templateAssistantDraft>([\s\S]*?)<\/templateAssistantDraft>/g;
  let taggedContent: string | null = null;
  for (const match of text.matchAll(pattern)) {
    taggedContent = match[1] ?? '';
  }
  let jsonValue: unknown = null;
  if (taggedContent !== null) {
    jsonValue = extractJsonFromText<unknown>(taggedContent);
  }
  if (jsonValue === null || jsonValue === undefined) {
    jsonValue = extractJsonFromText<unknown>(text);
  }
  if (jsonValue === null || jsonValue === undefined) {
    throw new TemplateAssistantError('draft_parse_error', 'AI 响应中未找到可解析的草稿 JSON。');
  }
  return validateTemplateAssistantDraftShape(jsonValue);
}

// ── Compiler helpers ────────────────────────────────────────────────────────

function compileError(message: string, details?: unknown): TemplateAssistantError {
  return new TemplateAssistantError('compile_error', message, details);
}

function sheetRecord(database: TableDatabase): Record<string, unknown> {
  return database as unknown as Record<string, unknown>;
}

function requireSheet(database: TableDatabase, sheetKey: string): TableSheet {
  const sheet = sheetRecord(database)[sheetKey];
  if (!isTableSheet(sheet)) throw compileError(`找不到表格：${sheetKey}`);
  return sheet;
}

function getHeaders(sheet: TableSheet): string[] {
  const row = Array.isArray(sheet.content) && Array.isArray(sheet.content[0]) ? sheet.content[0] : [];
  return row.map((cell) => (cell === null || cell === undefined ? '' : String(cell)));
}

function setHeader(sheet: TableSheet, index: number, value: string): void {
  if (!Array.isArray(sheet.content[0])) sheet.content[0] = ['row_id'];
  sheet.content[0][index] = value;
}

function canonicalHeader(value: unknown): string {
  return canonicalizeTemplateName(value);
}

function resolveColumnIndex(sheet: TableSheet, columnLabel: string): number {
  const target = canonicalHeader(columnLabel);
  if (!target) throw compileError('列名不能为空。');
  if (target === 'row_id') throw compileError('不能修改 row_id 列。');
  const headers = getHeaders(sheet);
  const matches: number[] = [];
  for (let index = 1; index < headers.length; index += 1) {
    if (canonicalHeader(headers[index]) === target) matches.push(index);
  }
  if (matches.length === 0) throw compileError(`表「${sheet.name}」找不到列：${columnLabel}`);
  if (matches.length > 1) throw compileError(`表「${sheet.name}」存在重名列：${columnLabel}`);
  return matches[0];
}

function assertUniqueSheetName(database: TableDatabase, name: string, exceptSheetKey?: string): void {
  const canonical = canonicalHeader(name);
  for (const entry of getTableSheets(database)) {
    if (entry.sheetKey === exceptSheetKey) continue;
    if (canonicalHeader(entry.sheet.name) === canonical) {
      throw compileError(`表名「${name}」与表 ${entry.sheetKey} 重复。`);
    }
  }
}

function assertSheetKeyAvailable(database: TableDatabase, sheetKey: string): void {
  if (!/^sheet_[A-Za-z0-9]+(?:_[A-Za-z0-9]+)*$/.test(sheetKey)) {
    throw compileError(`表 key 不合法：${sheetKey}`);
  }
  if (Object.prototype.hasOwnProperty.call(sheetRecord(database), sheetKey)) {
    throw compileError(`表 key 已存在：${sheetKey}`);
  }
}

function allocateSheetKey(database: TableDatabase, name: string): string {
  const base = `sheet_${sha256Hex(canonicalHeader(name) || name).slice(0, 8)}`;
  let candidate = base;
  let suffix = 2;
  while (Object.prototype.hasOwnProperty.call(sheetRecord(database), candidate)) {
    candidate = `${base}_${suffix}`;
    suffix += 1;
  }
  return candidate;
}

function normalizeCell(value: unknown): TableCellValue {
  if (value === null || value === undefined) return null;
  return typeof value === 'string' ? value : String(value);
}

function ensureSheetPatchTargetMutable(patch: Partial<SheetSourceData>): void {
  const allowed = ['note', 'initNode', 'deleteNode', 'updateNode', 'insertNode', 'ddl', 'tableAliases', 'columnAliases', 'hiddenPhysicalColumns'];
  for (const key of Object.keys(patch)) {
    if (!allowed.includes(key)) throw compileError(`sourceData 不支持修改字段：${key}`);
  }
}

function applySourceDataPatch(sheet: TableSheet, patch: Partial<SheetSourceData>): void {
  ensureSheetPatchTargetMutable(patch);
  const target = sheet.sourceData as unknown as Record<string, unknown>;
  if (patch.note !== undefined) target.note = String(patch.note);
  if (patch.initNode !== undefined) target.initNode = String(patch.initNode);
  if (patch.deleteNode !== undefined) target.deleteNode = String(patch.deleteNode);
  if (patch.updateNode !== undefined) target.updateNode = String(patch.updateNode);
  if (patch.insertNode !== undefined) target.insertNode = String(patch.insertNode);
  if (patch.ddl !== undefined) target.ddl = String(patch.ddl);
  if (patch.tableAliases !== undefined) {
    if (!Array.isArray(patch.tableAliases)) throw compileError('sourceData.tableAliases 必须是字符串数组。');
    target.tableAliases = patch.tableAliases.map((item) => String(item));
  }
  if (patch.hiddenPhysicalColumns !== undefined) {
    if (!Array.isArray(patch.hiddenPhysicalColumns)) throw compileError('sourceData.hiddenPhysicalColumns 必须是字符串数组。');
    target.hiddenPhysicalColumns = patch.hiddenPhysicalColumns.map((item) => String(item));
  }
  if (patch.columnAliases !== undefined) {
    if (!isPlainObject(patch.columnAliases)) throw compileError('sourceData.columnAliases 必须是对象。');
    const aliases: Record<string, string[]> = {};
    for (const [key, value] of Object.entries(patch.columnAliases)) {
      if (!Array.isArray(value)) throw compileError('sourceData.columnAliases 的值必须是字符串数组。');
      aliases[key] = value.map((item) => String(item));
    }
    target.columnAliases = aliases;
  }
}

const UPDATE_CONFIG_FIELDS = new Set([
  'contextDepth',
  'updateFrequency',
  'batchSize',
  'skipFloors',
  'sendLatestRows',
  'sendRowsSqlTemplate',
]);

function applyUpdateConfigPatch(sheet: TableSheet, patch: Partial<SheetUpdateConfig>): void {
  const target = sheet.updateConfig as unknown as Record<string, unknown>;
  for (const key of Object.keys(patch)) {
    if (!UPDATE_CONFIG_FIELDS.has(key)) throw compileError(`updateConfig 不支持字段：${key}`);
  }
  const numericFields = ['contextDepth', 'updateFrequency', 'batchSize', 'skipFloors', 'sendLatestRows'] as const;
  for (const field of numericFields) {
    const value = patch[field];
    if (value === undefined) continue;
    if (!Number.isFinite(value)) throw compileError(`updateConfig.${field} 必须是数字。`);
    const numeric = Number(value);
    target[field] = field !== 'sendLatestRows' && numeric === 0 ? -1 : numeric;
  }
  if (patch.sendRowsSqlTemplate !== undefined) {
    if (typeof patch.sendRowsSqlTemplate !== 'string') throw compileError('updateConfig.sendRowsSqlTemplate 必须是字符串。');
    target.sendRowsSqlTemplate = patch.sendRowsSqlTemplate;
  }
  target.uiSentinel = -1;
  delete target.groupId;
}

type ExportConfigFieldKind = 'boolean' | 'string' | 'stringArray' | 'columnModes' | 'placement';

const EXPORT_CONFIG_FIELDS: Record<string, ExportConfigFieldKind> = {
  enabled: 'boolean',
  splitByRow: 'boolean',
  entryName: 'string',
  entryType: 'string',
  keywords: 'string',
  preventRecursion: 'boolean',
  injectionTemplate: 'string',
  extraIndexEnabled: 'boolean',
  extraIndexEntryName: 'string',
  extraIndexColumns: 'stringArray',
  extraIndexColumnModes: 'columnModes',
  extraIndexInjectionTemplate: 'string',
  sqlInjectionTemplate: 'string',
  entryPlacement: 'placement',
  extraIndexPlacement: 'placement',
  fixedEntryPlacement: 'placement',
  fixedIndexPlacement: 'placement',
  injectIntoWorldbook: 'boolean',
};

function assertExportConfigValue(key: string, kind: ExportConfigFieldKind, value: unknown): void {
  if (kind === 'boolean' && typeof value !== 'boolean') throw compileError(`exportConfig.${key} 必须是布尔值。`);
  if (kind === 'string' && typeof value !== 'string') throw compileError(`exportConfig.${key} 必须是字符串。`);
  if (kind === 'stringArray' && (!Array.isArray(value) || value.some((item) => typeof item !== 'string'))) {
    throw compileError(`exportConfig.${key} 必须是字符串数组。`);
  }
  if (kind === 'columnModes'
    && (!isPlainObject(value) || Object.values(value).some((item) => typeof item !== 'string'))) {
    throw compileError(`exportConfig.${key} 必须是字符串映射对象。`);
  }
  if (kind === 'placement' && !isPlacementPatch(value)) {
    throw compileError(`exportConfig.${key} 必须是位置配置对象。`);
  }
}

function applyExportConfigPatch(sheet: TableSheet, patch: Partial<SheetExportConfig>): void {
  const target = sheet.exportConfig as unknown as Record<string, unknown>;
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    const kind = EXPORT_CONFIG_FIELDS[key];
    if (!kind) throw compileError(`exportConfig 不支持字段：${key}`);
    assertExportConfigValue(key, kind, value);
    if (kind === 'placement') {
      const current = isPlainObject(target[key]) ? target[key] as Record<string, unknown> : {};
      target[key] = { ...current, ...(deepClone(value) as Record<string, unknown>) };
    } else {
      target[key] = deepClone(value);
    }
  }
}

// ── DDL synchronization ─────────────────────────────────────────────────────

function sanitizeCommentText(value: string): string {
  return String(value ?? '').replace(/[\r\n]+/g, ' ').trim();
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function formatDdlIdentifier(name: string): string {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) ? name : `"${name.replace(/"/g, '""')}"`;
}

function findDdlClosingLineIndex(lines: string[]): number {
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    if (/^\)\s*;?\s*(?:--.*)?$/i.test(lines[index].trim())) return index;
  }
  return -1;
}

function findDdlColumnLineIndexes(lines: string[], columnNames: readonly string[]): number[] | null {
  const indexes: number[] = [];
  let searchFrom = 0;
  for (const name of columnNames) {
    const escaped = escapeRegExp(name);
    const pattern = new RegExp(`^(?:"${escaped}"|\`${escaped}\`|\\[${escaped}\\]|${escaped})(?=[\\s,(])`, 'i');
    let found = -1;
    for (let index = searchFrom; index < lines.length; index += 1) {
      const trimmed = lines[index].trim();
      if (!trimmed || trimmed.startsWith('--')) continue;
      if (pattern.test(trimmed)) {
        found = index;
        break;
      }
    }
    if (found < 0) return null;
    indexes.push(found);
    searchFrom = found + 1;
  }
  return indexes;
}

function ensureTrailingCommaBeforeComment(line: string): string {
  const commentIndex = line.indexOf('--');
  const before = commentIndex >= 0 ? line.slice(0, commentIndex) : line;
  const comment = commentIndex >= 0 ? line.slice(commentIndex) : '';
  if (before.trimEnd().endsWith(',')) return line;
  const trimmed = before.trimEnd();
  return comment ? `${trimmed}, ${comment}` : `${trimmed},`;
}

function removeTrailingCommaBeforeComment(line: string): string {
  return line.replace(/,(\s*(?:--.*)?)$/, '$1');
}

function replaceColumnComment(line: string, header: string): string {
  const commentIndex = line.indexOf('--');
  const head = commentIndex >= 0 ? line.slice(0, commentIndex).trimEnd() : line.trimEnd();
  return `${head} -- ${sanitizeCommentText(header)}`;
}

function parseSheetDdlOrThrow(sheet: TableSheet, expectedColumnCount: number): {
  lines: string[];
  columnNames: string[];
  columns: ReturnType<typeof parseDdlColumns>['columns'];
  closingLine: number;
  columnLineIndexes: number[];
} {
  const ddl = typeof sheet.sourceData.ddl === 'string' ? sheet.sourceData.ddl.trim() : '';
  if (!ddl) throw compileError(`表「${sheet.name}」缺少 DDL，无法同步列结构。`);
  const parsed = parseDdlColumns(ddl);
  if (!parsed.tableName || parsed.columns.length === 0) {
    throw compileError(`表「${sheet.name}」的 DDL 无法解析。`);
  }
  if (parsed.columns.length !== expectedColumnCount) {
    throw compileError(`表「${sheet.name}」的 DDL 列数（${parsed.columns.length}）与表头列数（${expectedColumnCount}）不一致。`);
  }
  if (parsed.columns[0].name.toLowerCase() !== 'row_id') {
    throw compileError(`表「${sheet.name}」的 DDL 首列必须是 row_id。`);
  }
  const lines = ddl.split(/\r?\n/);
  const closingLine = findDdlClosingLineIndex(lines);
  if (closingLine < 0) throw compileError(`表「${sheet.name}」的 DDL 缺少闭合括号。`);
  const columnNames = parsed.columns.map((column) => column.name);
  const columnLineIndexes = findDdlColumnLineIndexes(lines, columnNames);
  if (!columnLineIndexes) throw compileError(`表「${sheet.name}」的 DDL 列定义无法安全定位。`);
  return { lines, columnNames, columns: parsed.columns, closingLine, columnLineIndexes };
}

function resolveHeaderDdlIndex(
  headers: readonly string[],
  headerIndex: number,
  columns: ReturnType<typeof parseDdlColumns>['columns'],
): number {
  if (headerIndex === 0) return 0;
  const header = (headers[headerIndex] ?? '').trim();
  if (!header) return headerIndex;
  const matched = columns.findIndex((column) => (
    column.name === header || (column.comment !== null && column.comment.trim() === header)
  ));
  return matched >= 0 ? matched : headerIndex;
}

function hasFollowingDdlClause(lines: string[], lineIndex: number): boolean {
  const closingLine = findDdlClosingLineIndex(lines);
  return closingLine > lineIndex && lines.slice(lineIndex + 1, closingLine).some((line) => {
    const trimmed = line.trim();
    return trimmed !== '' && !trimmed.startsWith('--');
  });
}

function assertSheetDdlMatchesHeaders(sheet: TableSheet): void {
  const ddl = typeof sheet.sourceData.ddl === 'string' ? sheet.sourceData.ddl.trim() : '';
  if (!ddl) return;
  const headers = getHeaders(sheet);
  const parsed = parseDdlColumns(ddl);
  if (!parsed.tableName || parsed.columns.length === 0) {
    throw compileError(`表「${sheet.name}」的 DDL 无法解析。`);
  }
  if (parsed.columns[0]?.name?.toLowerCase() !== 'row_id') {
    throw compileError(`表「${sheet.name}」的 DDL 首列必须是 row_id。`);
  }
  if (parsed.columns.length !== headers.length) {
    throw compileError(`表「${sheet.name}」的 DDL 列数（${parsed.columns.length}）与表头列数（${headers.length}）不一致。`);
  }
}

function updateSheetContentWidthOnAdd(sheet: TableSheet, index: number, value: TableCellValue): void {
  for (let rowIndex = 1; rowIndex < sheet.content.length; rowIndex += 1) {
    const row = sheet.content[rowIndex];
    if (!Array.isArray(row)) continue;
    while (row.length < index) row.push(null);
    row.splice(index, 0, value);
  }
  if (Array.isArray(sheet.seedRows)) {
    for (const row of sheet.seedRows) {
      if (!Array.isArray(row)) continue;
      while (row.length < index) row.push(null);
      row.splice(index, 0, value);
    }
  }
}

function updateSheetContentWidthOnDrop(sheet: TableSheet, index: number): void {
  const removeAt = (rows: TableRow[] | undefined): void => {
    if (!Array.isArray(rows)) return;
    for (const row of rows) {
      if (Array.isArray(row) && row.length > index) row.splice(index, 1);
    }
  };
  removeAt(sheet.content.slice(1));
  removeAt(sheet.seedRows);
}

// ── Operations ──────────────────────────────────────────────────────────────

interface OperationApplyContext {
  highRiskItems: TemplateAssistantHighRiskItem[];
}

function applyCreateSheet(database: TableDatabase, operation: TemplateAssistantSheetCreateOperation, context: OperationApplyContext): void {
  const name = operation.name.trim();
  if (!name) throw compileError('新表名不能为空。');
  assertUniqueSheetName(database, name);
  const headers = operation.headers.map((header) => header.trim());
  const headerCanonical = new Set<string>();
  headers.forEach((header, index) => {
    const canonical = canonicalHeader(header);
    if (!canonical) throw compileError(`新表「${name}」第 ${index + 2} 列表头为空。`);
    if (canonical === 'row_id') throw compileError(`新表「${name}」的 headers 不能包含 row_id（首列自动生成）。`);
    if (headerCanonical.has(canonical)) throw compileError(`新表「${name}」存在重复表头：${header}`);
    headerCanonical.add(canonical);
  });
  const sheetKey = operation.sheetKey ?? allocateSheetKey(database, name);
  assertSheetKeyAvailable(database, sheetKey);

  const headerRow: TableCellValue[] = ['row_id', ...headers];
  const dataRows: TableRow[] = (operation.rows ?? []).map((rawRow, rowIndex) => {
    const cells = rawRow.slice(0, headers.length).map(normalizeCell);
    while (cells.length < headers.length) cells.push(null);
    return [String(rowIndex + 1), ...cells];
  });
  const sourceData: SheetSourceData = {
    note: '',
    initNode: '',
    deleteNode: '',
    updateNode: '',
    insertNode: '',
  };
  if (operation.sourceData) applySourceDataPatch({ sourceData } as TableSheet, operation.sourceData);
  const updateConfig = buildDefaultUpdateConfig();
  if (operation.updateConfig) {
    const draftSheet = { updateConfig } as unknown as TableSheet;
    applyUpdateConfigPatch(draftSheet, operation.updateConfig);
  }
  const exportConfig = buildDefaultExportConfig(name);
  if (operation.exportConfig) {
    const draftSheet = { exportConfig } as unknown as TableSheet;
    applyExportConfigPatch(draftSheet, operation.exportConfig);
  }
  const sheet: TableSheet = {
    uid: sheetKey,
    name,
    sourceData,
    content: [headerRow, ...dataRows],
    updateConfig,
    exportConfig,
    orderNo: 0,
  };
  const existingOrdered = getTableSheets(database).map((entry) => entry.sheetKey);
  let insertionIndex = existingOrdered.length;
  if (operation.insertAfterSheetKey) {
    const afterIndex = existingOrdered.indexOf(operation.insertAfterSheetKey);
    if (afterIndex < 0) throw compileError(`insertAfterSheetKey 不存在：${operation.insertAfterSheetKey}`);
    insertionIndex = afterIndex + 1;
  }
  const nextOrder = [...existingOrdered];
  nextOrder.splice(insertionIndex, 0, sheetKey);

  if (!sourceData.ddl || !sourceData.ddl.trim()) {
    sourceData.ddl = buildCreateTableDdl(sheet, { sheetKey });
  }
  assertSheetDdlMatchesHeaders(sheet);

  sheetRecord(database)[sheetKey] = sheet;
  for (let orderIndex = 0; orderIndex < nextOrder.length; orderIndex += 1) {
    const target = sheetRecord(database)[nextOrder[orderIndex]];
    if (isTableSheet(target)) target.orderNo = orderIndex;
  }
}

function applyColumnAdd(sheet: TableSheet, operation: TemplateAssistantColumnAddOperation, context: OperationApplyContext): void {
  const headers = getHeaders(sheet);
  const oldHeaderLength = headers.length;
  const index = operation.index ?? oldHeaderLength;
  if (!Number.isInteger(index) || index < 1 || index > oldHeaderLength) {
    throw compileError(`列插入位置无效：${String(operation.index)}`);
  }
  const header = operation.header.trim();
  const canonical = canonicalHeader(header);
  if (!canonical || canonical === 'row_id') throw compileError(`列名不合法：${operation.header}`);
  if (headers.some((item, position) => position > 0 && canonicalHeader(item) === canonical)) {
    throw compileError(`表「${sheet.name}」已存在列：${header}`);
  }
  const ddl = typeof sheet.sourceData.ddl === 'string' ? sheet.sourceData.ddl.trim() : '';
  if (ddl) {
    const { lines, columnNames, columns, columnLineIndexes } = parseSheetDdlOrThrow(sheet, oldHeaderLength);
    const existingNames = new Set(columnNames.map((item) => item.toLowerCase()));
    let base = toAsciiSlug(header, 48) || `col_${index}`;
    if (base.toLowerCase() === 'row_id') base = `col_${base}`;
    let sqlName = base;
    let suffix = 2;
    while (existingNames.has(sqlName.toLowerCase())) {
      sqlName = `${base}_${suffix}`;
      suffix += 1;
    }
    const definition = operation.ddlDefinition?.trim() || 'TEXT';
    const comment = sanitizeCommentText(header);
    const lineBody = `  ${formatDdlIdentifier(sqlName)} ${definition}${comment ? ` -- ${comment}` : ''}`;
    if (index < oldHeaderLength) {
      const ddlIndex = resolveHeaderDdlIndex(headers, index, columns);
      const targetLine = columnLineIndexes[ddlIndex];
      lines.splice(targetLine, 0, ensureTrailingCommaBeforeComment(lineBody));
    } else {
      const lastLine = columnLineIndexes[columns.length - 1];
      const hasFollowingClause = hasFollowingDdlClause(lines, lastLine);
      lines[lastLine] = ensureTrailingCommaBeforeComment(lines[lastLine]);
      lines.splice(lastLine + 1, 0, hasFollowingClause ? ensureTrailingCommaBeforeComment(lineBody) : lineBody);
    }
    sheet.sourceData.ddl = lines.join('\n');
  }
  sheet.content[0].splice(index, 0, header);
  updateSheetContentWidthOnAdd(sheet, index, operation.defaultValue ?? null);
  assertSheetDdlMatchesHeaders(sheet);
  context.highRiskItems.push({ type: 'patch_sheet_schema', label: `更新 DDL: ${sheet.name}` });
}

function applyColumnRename(sheet: TableSheet, operation: TemplateAssistantColumnRenameOperation, context: OperationApplyContext): void {
  const index = resolveColumnIndex(sheet, operation.column);
  const newHeader = operation.newHeader.trim();
  const canonical = canonicalHeader(newHeader);
  if (!canonical || canonical === 'row_id') throw compileError(`列名不合法：${operation.newHeader}`);
  const headers = getHeaders(sheet);
  if (headers.some((item, position) => position !== index && position > 0 && canonicalHeader(item) === canonical)) {
    throw compileError(`表「${sheet.name}」已存在列：${newHeader}`);
  }
  const ddl = typeof sheet.sourceData.ddl === 'string' ? sheet.sourceData.ddl.trim() : '';
  if (ddl) {
    const { lines, columns, columnLineIndexes } = parseSheetDdlOrThrow(sheet, headers.length);
    const ddlIndex = resolveHeaderDdlIndex(headers, index, columns);
    lines[columnLineIndexes[ddlIndex]] = replaceColumnComment(lines[columnLineIndexes[ddlIndex]], newHeader);
    sheet.sourceData.ddl = lines.join('\n');
  }
  setHeader(sheet, index, newHeader);
  assertSheetDdlMatchesHeaders(sheet);
  context.highRiskItems.push({ type: 'patch_sheet_schema', label: `更新 DDL: ${sheet.name}` });
}

function applyColumnDrop(sheet: TableSheet, operation: TemplateAssistantColumnDropOperation, context: OperationApplyContext): void {
  const headers = getHeaders(sheet);
  const oldHeaderLength = headers.length;
  const index = resolveColumnIndex(sheet, operation.column);
  const oldHeader = headers[index];
  const ddl = typeof sheet.sourceData.ddl === 'string' ? sheet.sourceData.ddl.trim() : '';
  if (ddl) {
    const { lines, columns, columnLineIndexes } = parseSheetDdlOrThrow(sheet, oldHeaderLength);
    const ddlIndex = resolveHeaderDdlIndex(headers, index, columns);
    const targetLine = columnLineIndexes[ddlIndex];
    lines.splice(targetLine, 1);
    if (ddlIndex === columns.length - 1 && ddlIndex > 0) {
      const previousLine = columnLineIndexes[ddlIndex - 1];
      if (!hasFollowingDdlClause(lines, previousLine)) {
        lines[previousLine] = removeTrailingCommaBeforeComment(lines[previousLine]);
      }
    }
    sheet.sourceData.ddl = lines.join('\n');
  }
  sheet.content[0].splice(index, 1);
  updateSheetContentWidthOnDrop(sheet, index);
  assertSheetDdlMatchesHeaders(sheet);
  context.highRiskItems.push({ type: 'patch_sheet_schema', label: `删除列: ${sheet.name}.${oldHeader}` });
}

function applyColumnOperation(
  database: TableDatabase,
  operation: TemplateAssistantColumnAddOperation | TemplateAssistantColumnRenameOperation | TemplateAssistantColumnDropOperation,
  context: OperationApplyContext,
): void {
  const sheet = requireSheet(database, operation.sheetKey);
  if (operation.kind === 'column_add') applyColumnAdd(sheet, operation, context);
  else if (operation.kind === 'column_rename') applyColumnRename(sheet, operation, context);
  else applyColumnDrop(sheet, operation, context);
}

function applySheetUpdate(database: TableDatabase, operation: TemplateAssistantSheetUpdateOperation, context: OperationApplyContext): void {
  const sheet = requireSheet(database, operation.sheetKey);
  if (operation.name !== undefined) {
    const nextName = operation.name.trim();
    if (!nextName) throw compileError('表名不能为空。');
    assertUniqueSheetName(database, nextName, operation.sheetKey);
    sheet.name = nextName;
  }
  const previousDdl = typeof sheet.sourceData.ddl === 'string' ? sheet.sourceData.ddl.trim() : '';
  if (operation.sourceData) {
    applySourceDataPatch(sheet, operation.sourceData);
    assertSheetDdlMatchesHeaders(sheet);
    const nextDdl = typeof sheet.sourceData.ddl === 'string' ? sheet.sourceData.ddl.trim() : '';
    if (nextDdl !== previousDdl) {
      context.highRiskItems.push({ type: 'patch_sheet_schema', label: `更新 DDL: ${sheet.name}` });
    }
  }
  if (operation.updateConfig) applyUpdateConfigPatch(sheet, operation.updateConfig);
  if (operation.exportConfig) applyExportConfigPatch(sheet, operation.exportConfig);
}

function applyGlobalInjectionUpdate(database: TableDatabase, operation: TemplateAssistantGlobalInjectionUpdateOperation, context: OperationApplyContext): void {
  const config = database.mate.globalInjectionConfig as unknown as Record<string, unknown>;
  for (const key of ['readableEntryPlacement', 'wrapperPlacement'] as const) {
    const patch = operation[key];
    if (!patch) continue;
    const current = isPlainObject(config[key]) ? config[key] as Record<string, unknown> : {};
    const next: Record<string, unknown> = { ...current, ...deepClone(patch) };
    if (next.depth !== undefined && !Number.isFinite(next.depth)) throw compileError(`${key}.depth 必须是数字。`);
    if (next.order !== undefined && !Number.isFinite(next.order)) throw compileError(`${key}.order 必须是数字。`);
    config[key] = next;
  }
  context.highRiskItems.push({ type: 'patch_global_injection_config', label: '修改全局注入配置' });
}

function applyOperation(database: TableDatabase, operation: TemplateAssistantOperation, context: OperationApplyContext): void {
  switch (operation.kind) {
    case 'sheet_create':
      applyCreateSheet(database, operation, context);
      return;
    case 'sheet_delete': {
      const sheet = requireSheet(database, operation.sheetKey);
      delete sheetRecord(database)[operation.sheetKey];
      context.highRiskItems.push({ type: 'delete_sheet', label: `删除表: ${sheet.name}` });
      return;
    }
    case 'sheet_rename': {
      const sheet = requireSheet(database, operation.sheetKey);
      const nextName = operation.name.trim();
      if (!nextName) throw compileError('表名不能为空。');
      assertUniqueSheetName(database, nextName, operation.sheetKey);
      sheet.name = nextName;
      return;
    }
    case 'sheet_update':
      applySheetUpdate(database, operation, context);
      return;
    case 'column_add':
    case 'column_rename':
    case 'column_drop':
      applyColumnOperation(database, operation, context);
      return;
    case 'prompt_update': {
      const sheet = requireSheet(database, operation.sheetKey);
      applySourceDataPatch(sheet, { [operation.field]: operation.text });
      return;
    }
    case 'global_injection_update':
      applyGlobalInjectionUpdate(database, operation, context);
      return;
    default:
      throw compileError(`未知操作：${String((operation as { kind?: unknown }).kind)}`);
  }
}

// ── Diff computation ────────────────────────────────────────────────────────

function deepEqualJson(left: unknown, right: unknown): boolean {
  return stableStringify(left) === stableStringify(right);
}

function changedKeys(left: Record<string, unknown> | undefined, right: Record<string, unknown> | undefined): string[] {
  const keys = new Set([...Object.keys(left ?? {}), ...Object.keys(right ?? {})]);
  const changed: string[] = [];
  for (const key of keys) {
    if (!deepEqualJson(left?.[key], right?.[key])) changed.push(key);
  }
  return changed.sort();
}

function describeHeaderChanges(beforeHeaders: string[], afterHeaders: string[]): string[] {
  if (deepEqualJson(beforeHeaders, afterHeaders)) return [];
  const changes: string[] = [];
  if (beforeHeaders.length !== afterHeaders.length) {
    changes.push(`表头列数: ${beforeHeaders.length} → ${afterHeaders.length}`);
  }
  const beforeSet = new Set(beforeHeaders.slice(1).map(canonicalHeader));
  const afterSet = new Set(afterHeaders.slice(1).map(canonicalHeader));
  for (let index = 1; index < beforeHeaders.length; index += 1) {
    const canonical = canonicalHeader(beforeHeaders[index]);
    if (!afterSet.has(canonical)) changes.push(`移除表头: ${beforeHeaders[index]}`);
  }
  for (let index = 1; index < afterHeaders.length; index += 1) {
    const canonical = canonicalHeader(afterHeaders[index]);
    if (!beforeSet.has(canonical)) changes.push(`添加表头: ${afterHeaders[index]}`);
  }
  if (changes.length === 0) {
    for (let index = 1; index < Math.min(beforeHeaders.length, afterHeaders.length); index += 1) {
      if (beforeHeaders[index] !== afterHeaders[index]) {
        changes.push(`表头[${index}]: ${beforeHeaders[index]} → ${afterHeaders[index]}`);
      }
    }
  }
  return changes;
}

function describeContentChanges(beforeSheet: TableSheet, afterSheet: TableSheet): string[] {
  const beforeRows = beforeSheet.content.slice(1);
  const afterRows = afterSheet.content.slice(1);
  const changes: string[] = [];
  if (beforeRows.length !== afterRows.length) {
    changes.push(`行数: ${beforeRows.length} → ${afterRows.length}`);
  }
  if (!deepEqualJson(beforeRows, afterRows)) changes.push('数据行已更新');
  return changes;
}

export function computeTemplateAssistantDiff(baseline: TableDatabase, candidate: TableDatabase): TemplateAssistantDiff {
  const baselineEntries = getTableSheets(baseline);
  const candidateEntries = getTableSheets(candidate);
  const baselineMap = new Map(baselineEntries.map((entry) => [entry.sheetKey, entry.sheet]));
  const candidateMap = new Map(candidateEntries.map((entry) => [entry.sheetKey, entry.sheet]));

  const diff: TemplateAssistantDiff = {
    addedSheets: [],
    deletedSheets: [],
    renamedSheets: [],
    movedSheets: [],
    patchedSourceDataSheets: [],
    patchedUpdateConfigSheets: [],
    patchedExportConfigSheets: [],
    patchedContentSheets: [],
    patchedSchemaSheets: [],
    patchedLockSheets: [],
    globalInjectionChanged: !deepEqualJson(
      baseline.mate?.globalInjectionConfig ?? null,
      candidate.mate?.globalInjectionConfig ?? null,
    ),
  };

  for (const entry of candidateEntries) {
    if (!baselineMap.has(entry.sheetKey)) {
      diff.addedSheets.push({ sheetKey: entry.sheetKey, name: entry.sheet.name });
    }
  }
  for (const entry of baselineEntries) {
    if (!candidateMap.has(entry.sheetKey)) {
      diff.deletedSheets.push({ sheetKey: entry.sheetKey, name: entry.sheet.name });
    }
  }

  for (const entry of candidateEntries) {
    const before = baselineMap.get(entry.sheetKey);
    if (!before) continue;
    const after = entry.sheet;
    const sheetKey = entry.sheetKey;
    const name = after.name;
    if (before.name !== after.name) {
      diff.renamedSheets.push({ sheetKey, beforeName: before.name, afterName: after.name });
    }
    const sourceKeys = changedKeys(
      before.sourceData as unknown as Record<string, unknown>,
      after.sourceData as unknown as Record<string, unknown>,
    );
    if (sourceKeys.length > 0) {
      diff.patchedSourceDataSheets.push({ sheetKey, name, keys: sourceKeys });
    }
    const updateKeys = changedKeys(
      before.updateConfig as unknown as Record<string, unknown>,
      after.updateConfig as unknown as Record<string, unknown>,
    );
    if (updateKeys.length > 0) {
      diff.patchedUpdateConfigSheets.push({ sheetKey, name, keys: updateKeys });
    }
    const exportKeys = changedKeys(
      before.exportConfig as unknown as Record<string, unknown>,
      after.exportConfig as unknown as Record<string, unknown>,
    );
    if (exportKeys.length > 0) {
      diff.patchedExportConfigSheets.push({ sheetKey, name, keys: exportKeys });
    }
    const contentChanges = describeContentChanges(before, after);
    if (contentChanges.length > 0) {
      diff.patchedContentSheets.push({ sheetKey, name, changes: contentChanges });
    }
    const schemaChanges: string[] = [];
    const beforeDdl = typeof before.sourceData.ddl === 'string' ? before.sourceData.ddl.trim() : '';
    const afterDdl = typeof after.sourceData.ddl === 'string' ? after.sourceData.ddl.trim() : '';
    if (beforeDdl !== afterDdl) schemaChanges.push('DDL 更新');
    schemaChanges.push(...describeHeaderChanges(getHeaders(before), getHeaders(after)));
    if (schemaChanges.length > 0) {
      diff.patchedSchemaSheets.push({ sheetKey, name, changes: schemaChanges });
    }
  }

  const baselineCommonOrder = baselineEntries
    .filter((entry) => candidateMap.has(entry.sheetKey))
    .map((entry) => entry.sheetKey);
  const candidateCommonOrder = candidateEntries
    .filter((entry) => baselineMap.has(entry.sheetKey))
    .map((entry) => entry.sheetKey);
  for (const sheetKey of candidateCommonOrder) {
    const fromIndex = baselineCommonOrder.indexOf(sheetKey);
    const toIndex = candidateCommonOrder.indexOf(sheetKey);
    if (fromIndex !== toIndex) {
      diff.movedSheets.push({
        sheetKey,
        name: candidateMap.get(sheetKey)?.name ?? sheetKey,
        fromIndex,
        toIndex,
      });
    }
  }
  return diff;
}

function dedupeHighRiskItems(items: TemplateAssistantHighRiskItem[]): TemplateAssistantHighRiskItem[] {
  const seen = new Set<string>();
  const result: TemplateAssistantHighRiskItem[] = [];
  for (const item of items) {
    const key = `${item.type}:${item.label}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(item);
  }
  return result;
}

/**
 * Applies a validated draft to a cloned baseline and produces a diff preview.
 * Throws `TemplateAssistantError` on fingerprint mismatch or invalid operations.
 */
export function compileTemplateAssistantDraft(input: {
  baseline: TableDatabase | string;
  draft: TemplateAssistantDraft | unknown;
  /** Optional expected fingerprint override (defaults to the baseline fingerprint). */
  expectedFingerprint?: string;
}): CompiledTemplateAssistantDraft {
  let baseline: TableDatabase;
  try {
    baseline = normalizeTemplateForSave(input.baseline);
  } catch (error) {
    throw new TemplateAssistantError(
      'invalid_template',
      error instanceof Error ? error.message : '模板结构无效。',
      error instanceof TemplatePresetValidationError ? error.diagnostics : undefined,
    );
  }
  const draft = validateTemplateAssistantDraftShape(input.draft);
  const fingerprint = input.expectedFingerprint ?? computeTemplateFingerprint(baseline);
  if (draft.baseFingerprint !== fingerprint) {
    throw new TemplateAssistantError(
      'fingerprint_mismatch',
      `模板指纹不匹配：草稿基于 ${draft.baseFingerprint}，当前为 ${fingerprint}。`,
      { expected: fingerprint, received: draft.baseFingerprint },
    );
  }

  const candidate = deepClone(baseline);
  const context: OperationApplyContext = { highRiskItems: [] };
  for (const operation of draft.operations) {
    applyOperation(candidate, operation, context);
  }

  let normalizedCandidate: TableDatabase;
  try {
    normalizedCandidate = normalizeTemplateForSave(candidate);
  } catch (error) {
    throw new TemplateAssistantError(
      'compile_error',
      error instanceof Error ? error.message : '候选模板校验失败。',
      error instanceof TemplatePresetValidationError ? error.diagnostics : undefined,
    );
  }

  return {
    baseline,
    candidate: normalizedCandidate,
    diff: computeTemplateAssistantDiff(baseline, normalizedCandidate),
    highRiskItems: dedupeHighRiskItems(context.highRiskItems),
    summary: draft.summary,
    warnings: draft.warnings,
    draft,
  };
}

// ── Prompt assembly ─────────────────────────────────────────────────────────

export function buildTemplateAssistantMessages(input: TemplateAssistantMessageInput): ChatCompletionMessage[] {
  const sheets = getTableSheets(input.template).map(({ sheetKey, sheet }) => ({
    sheetKey,
    name: sheet.name,
    orderNo: sheet.orderNo,
    headers: getHeaders(sheet),
  }));
  const system = [
    '你是 UnbirthDB 的模板修改助手。请根据用户指令修改表格模板，并只输出一个 <templateAssistantDraft>JSON</templateAssistantDraft> 块。',
    '草稿结构：{"protocolVersion":3,"baseFingerprint":"...","summary":"...","warnings":[],"operations":[...]}',
    `baseFingerprint 必须是：${input.fingerprint}`,
    '支持的操作 kind：',
    '- sheet_create: {kind,name,headers:[非row_id列名],sheetKey?,insertAfterSheetKey?,rows?,sourceData?,updateConfig?,exportConfig?}',
    '- sheet_delete: {kind,sheetKey}',
    '- sheet_rename: {kind,sheetKey,name}',
    '- sheet_update: {kind,sheetKey,name?,sourceData?,updateConfig?,exportConfig?}',
    '- column_add: {kind,sheetKey,header,index?,defaultValue?,ddlDefinition?}',
    '- column_rename: {kind,sheetKey,column,newHeader}',
    '- column_drop: {kind,sheetKey,column}',
    '- prompt_update: {kind,sheetKey,field:note|initNode|insertNode|updateNode|deleteNode,text}',
    '- global_injection_update: {kind,readableEntryPlacement?,wrapperPlacement?}',
    '规则：使用模板中真实存在的 sheetKey 与表头列名；不要修改 row_id；只输出必要操作，不要编造其他字段。',
  ].join('\n');
  const payload = {
    userRequest: input.instruction,
    selectedSheetKey: input.selectedSheetKey ?? '',
    baseFingerprint: input.fingerprint,
    sheets,
    template: input.template,
  };
  const user = `当前模板信息：\n${JSON.stringify(payload)}`;
  return [
    { role: 'system', content: system },
    { role: 'user', content: user },
  ];
}

function assertPromptBudget(messages: readonly ChatCompletionMessage[]): void {
  const total = messages.reduce((sum, message) => sum + String(message.content ?? '').length, 0);
  if (total > TEMPLATE_ASSISTANT_MAX_PROMPT_CHARS) {
    throw new TemplateAssistantError(
      'payload_too_large',
      `模板上下文超过 ${TEMPLATE_ASSISTANT_MAX_PROMPT_CHARS} 字符预算（当前 ${total}）。`,
    );
  }
}

function normalizeRepairCount(value: number | undefined, fallback: number): number {
  const resolved = value === undefined ? fallback : value;
  if (!Number.isFinite(resolved)) return DEFAULT_TEMPLATE_ASSISTANT_REPAIR_RETRIES;
  return Math.max(0, Math.min(3, Math.floor(Number(resolved))));
}

// ── Service ─────────────────────────────────────────────────────────────────

export class TemplateAssistantService {
  private readonly ai: AiCompletionPort;
  private readonly defaultRepairRetries: number;

  constructor(options: TemplateAssistantServiceOptions) {
    if (!options || !options.ai || typeof options.ai.complete !== 'function') {
      throw new Error('TemplateAssistantService 需要提供 AiCompletionPort。');
    }
    this.ai = options.ai;
    this.defaultRepairRetries = normalizeRepairCount(options.maxRepairRetries, DEFAULT_TEMPLATE_ASSISTANT_REPAIR_RETRIES);
  }

  /** Runs one assistant round (with bounded repair retries) and returns a validated diff preview. */
  async preview(request: TemplateAssistantRequest): Promise<TemplateAssistantPreview> {
    const instruction = String(request.instruction ?? '').trim();
    if (!instruction) {
      throw new TemplateAssistantError('empty_instruction', '请输入模板修改指令。');
    }
    let baseline: TableDatabase;
    try {
      baseline = normalizeTemplateForSave(request.template);
    } catch (error) {
      throw new TemplateAssistantError(
        'invalid_template',
        error instanceof Error ? error.message : '模板结构无效。',
        error instanceof TemplatePresetValidationError ? error.diagnostics : undefined,
      );
    }
    const fingerprint = computeTemplateFingerprint(baseline);
    const baseMessages = buildTemplateAssistantMessages({
      instruction,
      template: baseline,
      fingerprint,
      selectedSheetKey: request.selectedSheetKey,
    });
    assertPromptBudget(baseMessages);
    const maxRepairRetries = normalizeRepairCount(request.maxRepairRetries, this.defaultRepairRetries);
    const conversation: ChatCompletionMessage[] = [...baseMessages];

    let lastError: TemplateAssistantError | null = null;
    for (let attempt = 0; attempt <= maxRepairRetries; attempt += 1) {
      assertPromptBudget(conversation);
      let response: AiCompletionResponse;
      try {
        response = await this.ai.complete({
          messages: conversation,
          namespace: 'template-assistant',
          source: 'template-assistant',
          ...(request.apiPresetName ? { presetName: request.apiPresetName } : {}),
          signal: request.signal ?? null,
        });
      } catch (error) {
        throw new TemplateAssistantError(
          'ai_failed',
          `AI 调用失败：${error instanceof Error ? error.message : String(error)}`,
          error,
        );
      }
      const text = typeof response?.text === 'string' ? response.text : '';
      try {
        const draft = parseTemplateAssistantDraft(text);
        const compiled = compileTemplateAssistantDraft({
          baseline,
          draft,
          expectedFingerprint: fingerprint,
        });
        return { ...compiled, baseFingerprint: fingerprint };
      } catch (error) {
        const wrapped = error instanceof TemplateAssistantError
          ? error
          : new TemplateAssistantError('compile_error', error instanceof Error ? error.message : String(error));
        lastError = wrapped;
        if (attempt >= maxRepairRetries) break;
        conversation.push({ role: 'assistant', content: text });
        conversation.push({
          role: 'user',
          content: `上一次草稿无法通过校验（${wrapped.code}）：${wrapped.message}\n请修正后重新输出完整的 <templateAssistantDraft> JSON。`,
        });
      }
    }
    throw lastError ?? new TemplateAssistantError('compile_error', '模板助手未生成有效草稿。');
  }

  /** Alias of `preview` for headless orchestration callers. */
  run(request: TemplateAssistantRequest): Promise<TemplateAssistantPreview> {
    return this.preview(request);
  }

  /** Returns an isolated candidate template ready to persist after user confirmation. */
  applyPreview(preview: CompiledTemplateAssistantDraft): TableDatabase {
    return deepClone(preview.candidate);
  }
}
