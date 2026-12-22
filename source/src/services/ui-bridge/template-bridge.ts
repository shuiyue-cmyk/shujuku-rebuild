/**
 * UI bridge for template presets, chat template scope, dormant column data
 * and the visualizer template assistant.
 *
 * Adapts the restored presentation-v2/v3 legacy signatures onto the vNext
 * template/data/services layers without carrying any UI framework state.
 */

import {
  CHAT_SHEET_GUIDE_SEED_ROWS_FIELD,
  CHAT_SHEET_GUIDE_VERSION,
  LEGACY_TABLE_HEADER_GUIDE_KEY,
  TABLE_ORDER_FIELD,
} from '../../core/constants';
import { createDefaultSettings } from '../../core/defaults/settings';
import {
  DEFAULT_TEMPLATE_PRESET,
  createDefaultTemplate,
  listBuiltinTemplatePresets,
} from '../../core/defaults/templates';
import type {
  AiCompletionRequest,
  ChatCompletionMessage,
  ChatMessageRole,
} from '../../core/types/ai';
import type { TemplateChatScopeState } from '../../core/types/assistant';
import type { PromptSegmentConfig, UnbirthSettings } from '../../core/types/settings';
import {
  getTableSheets,
  type GlobalInjectionConfig,
  type TableCellValue,
  type TableDatabase,
  type TableRow,
  type TableSheet,
} from '../../core/types/table';
import { deepClone, isPlainObject, safeJsonParse, stableStringify } from '../../core/utils/json';
import { logWarn } from '../../core/utils/logger';
import { sha256Hex } from '../../core/utils/sha256';
import { parseDdlColumns } from '../../core/utils/sql-utils';
import { getCurrentCharacterName } from '../../data/gateways/character-gateway';
import {
  getActiveChatStorageIdentity,
  getChatArray,
  getChatScopedConfigContainer,
  getChatSheetGuideContainer,
  normalizeChatScopedConfigContainer,
  normalizeChatSheetGuideContainer,
  saveChatDebounced,
  setChatScopedConfigContainer,
  setChatSheetGuideContainer,
} from '../../data/storage/chat-history';
import {
  loadProfileSettings,
  persistSettingsToStorage,
  readProfileTemplate,
  writeProfileTemplate,
} from '../../data/storage/config-storage';
import { getCurrentIsolationKey, normalizeIsolationKey } from '../../data/storage/isolation-repo';
import { getActiveProfileCode } from '../../data/storage/profile-repo';
import { AiClient } from '../ai';
import { getRuntime } from '../runtime';
import {
  ChatTemplateScopeService,
  DESTRUCTIVE_TEMPLATE_CHANGED_MESSAGE,
  DESTRUCTIVE_TEMPLATE_CONFIRMATION_REQUIRED_MESSAGE,
  DEFAULT_TEMPLATE_ASSISTANT_REPAIR_RETRIES,
  TemplateAssistantError,
  TemplateAssistantService,
  TemplatePresetService,
  analyzeTemplateChange,
  buildDefaultExportConfig,
  buildDefaultUpdateConfig,
  buildDestructiveConfirmationToken,
  buildGuideDataFromTemplate,
  computeTemplateFingerprint,
  createTemplateSnapshot,
  normalizePresetSelectionName,
  normalizeTemplateForSave,
  type TemplateAssistantPreview,
  type TemplateChatArchiveEntry,
  type TemplateSnapshot,
} from '../template';

// ── Public contracts (legacy-compatible) ────────────────────────────────────

export const DESTRUCTIVE_TEMPLATE_CHANGED_MESSAGE_ACU = DESTRUCTIVE_TEMPLATE_CHANGED_MESSAGE;

export function isDestructiveTemplateBlocker_ACU(value: unknown): value is string {
  return typeof value === 'string' && /删除(?:表|列).+需要显式确认/.test(value);
}

export interface DormantTableEntry_ACU {
  sheetKey: string;
  name: string;
  rowCount: number;
  columnCount: number;
  hiddenAtMessageIndex?: number;
  hiddenAtTime?: number;
  sourcePresetName?: string;
  canWake: boolean;
  wakeBlockedReason?: string;
}

export interface DormantColumnEntry_ACU {
  sheetKey: string;
  sheetName: string;
  header: string;
  hiddenName: string;
}

export interface DormantIntegrityIssue_ACU {
  sheetKey: string;
  name: string;
  kind: 'missing_restore_data' | 'corrupt_restore_data' | 'indeterminate_lifecycle';
  message: string;
}

export interface DormantListResult_ACU<T> {
  ok: boolean;
  entries: T[];
  error?: string;
}

export interface DormantWakeResult_ACU {
  saved: boolean;
  error?: string;
}

export interface DormantIntegrityAuditResult_ACU {
  ok: boolean;
  issues: DormantIntegrityIssue_ACU[];
  hiddenCount: number;
  error?: string;
}

export const TEMPLATE_ASSISTANT_PLACEHOLDER_USER_REQUEST_ACU = '$1';
const TEMPLATE_ASSISTANT_PLACEHOLDER_CURRENT_SHEET_ACU = '$2';
const TEMPLATE_ASSISTANT_PLACEHOLDER_ALL_SHEETS_ACU = '$3';
const TEMPLATE_ASSISTANT_PLACEHOLDER_PROTOCOL_ACU = '$4';
const TEMPLATE_ASSISTANT_REFERENCE_DOCS_PLACEHOLDER_ACU = '{{assistant.referenceDocs}}';
const TEMPLATE_ASSISTANT_PLACEHOLDER_PATTERN_ACU = /\$[1-4]|\{\{assistant\.referenceDocs\}\}/g;

export interface TemplateAssistantPlaceholderDoc_ACU {
  token: string;
  label: string;
  description: string;
  kind: 'data' | 'reference';
}

export const TEMPLATE_ASSISTANT_PLACEHOLDER_DOCS_ACU: TemplateAssistantPlaceholderDoc_ACU[] = [
  {
    token: TEMPLATE_ASSISTANT_PLACEHOLDER_USER_REQUEST_ACU,
    label: '用户输入',
    description: '本轮改表需求原文。删除后 AI 收不到需求，且历史上下文将追加到提示词末尾。',
    kind: 'data',
  },
  {
    token: TEMPLATE_ASSISTANT_PLACEHOLDER_CURRENT_SHEET_ACU,
    label: '当前表格结构',
    description: '当前选中表的 sheetKey 与结构快照。',
    kind: 'data',
  },
  {
    token: TEMPLATE_ASSISTANT_PLACEHOLDER_ALL_SHEETS_ACU,
    label: '全局表格结构',
    description: '全部表格结构快照、表数量与全局注入配置。',
    kind: 'data',
  },
  {
    token: TEMPLATE_ASSISTANT_PLACEHOLDER_PROTOCOL_ACU,
    label: '表格结构协议（规则）',
    description: '表格结构指纹与协议约束。删除后 AI 拿不到结构指纹，草稿校验将失败。',
    kind: 'data',
  },
  {
    token: TEMPLATE_ASSISTANT_REFERENCE_DOCS_PLACEHOLDER_ACU,
    label: '语法参考文档',
    description: '本地语法文档原文嵌入。删除后系统会自动追加到最后一张 SYSTEM 卡末尾。',
    kind: 'reference',
  },
];

export interface TemplateAssistantPromptSegment_ACU {
  role: string;
  content: string;
  deletable?: boolean;
  pinned?: boolean;
}

export type TemplateAssistantFailureKind_ACU =
  | 'parse'
  | 'validate'
  | 'fingerprint'
  | 'preflight'
  | 'environment'
  | 'context_budget'
  | 'unknown';

export interface TemplateAssistantFailureInfo_ACU {
  kind: TemplateAssistantFailureKind_ACU;
  message: string;
  rawText?: string;
}

export interface TemplateAssistantSessionRound_ACU {
  round: number;
  userRequest: string;
  draft: any;
  aiRawText: string;
  messages: Array<{ role: string; content: string }>;
  perRoundCompileResult: any;
  workingFingerprint: string;
  lastFailure?: TemplateAssistantFailureInfo_ACU | null;
}

export interface TemplateAssistantSessionMeta_ACU {
  originalBaseFingerprint: string;
  finalWorkingFingerprint: string;
  stopReason:
    | 'success'
    | 'empty_operations'
    | 'repair_retry_capped'
    | 'environment_failure'
    | 'context_budget_failure';
  lastFailure: TemplateAssistantFailureInfo_ACU | null;
  roundsExecuted: number;
  maxRounds: number;
  repairRetriesUsed: number;
  maxRepairRetries: number;
  lastErrorMessage: string;
  v3RowIdGuardFindings?: Array<{ code: 'row_id_set_reduction'; sheetKey: string; missingRowIds: string[] }>;
}

export interface TemplateAssistantSessionResult_ACU {
  draft: any;
  aiRawText: string;
  messages: Array<{ role: string; content: string }>;
  compileResult: any;
  originalBaseFingerprint: string;
  rounds: TemplateAssistantSessionRound_ACU[];
  session: TemplateAssistantSessionMeta_ACU;
}

export class TemplateAssistantSessionStoppedError_ACU extends Error {
  stopReason: 'cancelled' | 'stale';
  failureRawText?: string;

  constructor(stopReason: 'cancelled' | 'stale') {
    super(stopReason === 'cancelled' ? '模板助手会话已取消' : '模板助手会话已过期');
    this.name = 'TemplateAssistantSessionStoppedError_ACU';
    this.stopReason = stopReason;
  }
}

export interface TemplateAssistantSessionRunGuard_ACU {
  isCancelled?: () => boolean;
  isStale?: () => boolean;
  readonly signal?: AbortSignal | null;
}

export interface TemplateAssistantSessionGuardController_ACU {
  createRunGuard: () => TemplateAssistantSessionRunGuard_ACU;
  invalidate: () => void;
  cancel: () => void;
  reset: () => void;
  getSignal: () => AbortSignal | null;
}

export interface TemplateAssistantPriorTurn_ACU {
  user: string;
  assistant?: string;
}

export interface TemplateAssistantSessionRunInput_ACU {
  tempData: Record<string, any>;
  templateBaseData?: Record<string, any> | null;
  currentSheetKey: string | null;
  sheetOrder?: string[] | null;
  userRequest: string;
  protocolVersion?: 2 | 3;
  priorTurns?: TemplateAssistantPriorTurn_ACU[] | null;
  tableApiPreset?: string;
  guard?: TemplateAssistantSessionRunGuard_ACU | null;
  maxRounds?: number;
  maxRepairRetries?: number;
  onRoundComplete?: (progress: {
    round: TemplateAssistantSessionRound_ACU;
    rounds: TemplateAssistantSessionRound_ACU[];
    maxRounds: number;
  }) => void;
}

export interface TemplateApplyOptions_ACU {
  source?: string;
  presetName?: string;
  updateGlobal?: boolean;
  save?: boolean;
  persistChatScope?: boolean | null;
  registerChatPresetEntry?: boolean | null;
  chatSelectionSource?: 'auto' | 'snapshot' | 'global';
  destructiveChangeConfirmed?: boolean;
  destructiveConfirmation?: string;
  signal?: AbortSignal | null;
  isolationKey?: string;
}

// ── Shared runtime / storage adapters ───────────────────────────────────────

const presetService = new TemplatePresetService();

function resolveSettings(): UnbirthSettings {
  const runtime = getRuntime();
  if (runtime) {
    try {
      return runtime.getSettings();
    } catch {
      // Fall back to profile storage below.
    }
  }
  try {
    return loadProfileSettings(getActiveProfileCode(), createDefaultSettings());
  } catch {
    return createDefaultSettings();
  }
}

function resolveIsolationKey(override?: string): string {
  if (override !== undefined) return normalizeIsolationKey(override);
  const runtime = getRuntime();
  if (runtime) {
    try {
      const key = runtime.getChatScope().isolationKey;
      if (key) return normalizeIsolationKey(key);
    } catch {
      // Fall through to settings-derived key.
    }
  }
  return getCurrentIsolationKey(resolveSettings());
}

let scopeServiceInstance: ChatTemplateScopeService | null = null;

function getScopeService(): ChatTemplateScopeService {
  if (!scopeServiceInstance) {
    scopeServiceInstance = new ChatTemplateScopeService(presetService, {
      getGlobalTemplate: () => {
        try {
          return readProfileTemplate(getActiveProfileCode());
        } catch {
          return null;
        }
      },
      getGlobalPresetName: () => normalizePresetSelectionName(resolveSettings().currentTemplatePresetName),
      getIsolationKey: () => resolveIsolationKey(),
      getChatArray: () => getChatArray(),
    });
  }
  return scopeServiceInstance;
}

function updateSettingsFields(
  fields: readonly string[],
  mutate: (settings: UnbirthSettings) => void,
): { ok: boolean; message?: string } {
  const runtime = getRuntime();
  if (runtime) {
    try {
      const result = runtime.transactSettings(fields, mutate);
      return { ok: result.ok, message: result.message };
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : String(error) };
    }
  }
  try {
    const code = getActiveProfileCode();
    const settings = loadProfileSettings(code, createDefaultSettings());
    mutate(settings);
    const ok = persistSettingsToStorage(settings, code);
    return { ok, message: ok ? undefined : '保存设置失败。' };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }
}

function ensureGlobalInjectionConfig(raw: unknown): GlobalInjectionConfig {
  const base = createDefaultTemplate(DEFAULT_TEMPLATE_PRESET).mate.globalInjectionConfig;
  const record = isPlainObject(raw) ? raw : {};
  const mergePlacement = (value: unknown, fallback: GlobalInjectionConfig['wrapperPlacement']) => {
    if (!isPlainObject(value)) return { ...fallback };
    return {
      position: typeof value.position === 'string' && value.position ? value.position : fallback.position,
      depth: Number.isFinite(value.depth) ? Math.trunc(Number(value.depth)) : fallback.depth,
      order: Number.isFinite(value.order) ? Math.trunc(Number(value.order)) : fallback.order,
    };
  };
  return {
    readableEntryPlacement: mergePlacement(record.readableEntryPlacement, base.readableEntryPlacement),
    wrapperPlacement: mergePlacement(record.wrapperPlacement, base.wrapperPlacement),
  };
}

function ensureExportConfigDefaults(raw: unknown, sheetName: string): TableSheet['exportConfig'] {
  const base = buildDefaultExportConfig(sheetName);
  if (!isPlainObject(raw)) return base;
  const mergePlacement = (value: unknown, fallback: TableSheet['exportConfig']['entryPlacement']) => {
    if (!isPlainObject(value)) return { ...fallback };
    return {
      position: typeof value.position === 'string' && value.position ? value.position : fallback.position,
      depth: Number.isFinite(value.depth) ? Math.trunc(Number(value.depth)) : fallback.depth,
      order: Number.isFinite(value.order) ? Math.trunc(Number(value.order)) : fallback.order,
    };
  };
  return {
    ...base,
    ...(raw as Partial<TableSheet['exportConfig']>),
    extraIndexColumns: Array.isArray((raw as Record<string, unknown>).extraIndexColumns)
      ? ((raw as Record<string, unknown>).extraIndexColumns as unknown[]).map(String)
      : base.extraIndexColumns,
    extraIndexColumnModes: isPlainObject((raw as Record<string, unknown>).extraIndexColumnModes)
      ? Object.fromEntries(
          Object.entries((raw as Record<string, unknown>).extraIndexColumnModes as Record<string, unknown>)
            .filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
        )
      : base.extraIndexColumnModes,
    entryPlacement: mergePlacement((raw as Record<string, unknown>).entryPlacement, base.entryPlacement),
    extraIndexPlacement: mergePlacement((raw as Record<string, unknown>).extraIndexPlacement, base.extraIndexPlacement),
    fixedEntryPlacement: mergePlacement((raw as Record<string, unknown>).fixedEntryPlacement, base.fixedEntryPlacement),
    fixedIndexPlacement: mergePlacement((raw as Record<string, unknown>).fixedIndexPlacement, base.fixedIndexPlacement),
  };
}

function sanitizeSheetPayload(sheet: unknown): unknown {
  if (!isPlainObject(sheet)) return sheet;
  const keepKeys = ['uid', 'name', 'sourceData', 'content', 'updateConfig', 'exportConfig', TABLE_ORDER_FIELD, CHAT_SHEET_GUIDE_SEED_ROWS_FIELD];
  const out: Record<string, unknown> = {};
  for (const key of keepKeys) {
    if (sheet[key] !== undefined) out[key] = sheet[key];
  }
  if (!out.name && typeof sheet.name === 'string') out.name = sheet.name;
  if (!out.content && Array.isArray(sheet.content)) out.content = sheet.content;
  if (!out.sourceData && sheet.sourceData !== undefined) out.sourceData = sheet.sourceData;
  out.exportConfig = ensureExportConfigDefaults(
    out.exportConfig,
    String(out.name || sheet.name || out.uid || ''),
  );
  return out;
}

export function sanitizeChatSheetsObject_ACU(
  dataObj: any,
  { ensureMate = false }: { ensureMate?: boolean } = {},
): any {
  if (!dataObj || typeof dataObj !== 'object' || Array.isArray(dataObj)) return dataObj;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(dataObj)) {
    if (key.startsWith('sheet_')) out[key] = sanitizeSheetPayload(dataObj[key]);
    else if (key === 'mate') out.mate = dataObj.mate;
    else out[key] = dataObj[key];
  }
  if (ensureMate) {
    const mate = isPlainObject(out.mate) ? (out.mate as Record<string, unknown>) : {};
    if (!mate.type) mate.type = 'chatSheets';
    if (!Number.isFinite(mate.version)) mate.version = 1;
    out.mate = mate;
  }
  return out;
}

function createSnapshotFromSource(templateSource: unknown): TemplateSnapshot | null {
  if (templateSource === null || templateSource === undefined) return null;
  const direct = createTemplateSnapshot(templateSource);
  if (direct) return direct;

  let parsed: unknown = templateSource;
  if (typeof templateSource === 'string') parsed = safeJsonParse<unknown>(templateSource, null);
  if (!isPlainObject(parsed)) return null;
  const sanitized = sanitizeChatSheetsObject_ACU(parsed, { ensureMate: true }) as Record<string, unknown>;
  const mate = isPlainObject(sanitized.mate) ? (sanitized.mate as Record<string, unknown>) : {};
  if (mate.type === 'acu') mate.type = 'chatSheets';
  if (!mate.type) mate.type = 'chatSheets';
  if (!Number.isFinite(mate.version)) mate.version = 1;
  sanitized.mate = mate;
  for (const key of Object.keys(sanitized)) {
    if (!key.startsWith('sheet_')) continue;
    const sheet = sanitized[key];
    if (!isPlainObject(sheet)) {
      delete sanitized[key];
      continue;
    }
    sheet.uid = key;
    if (typeof sheet.name !== 'string' || !sheet.name.trim()) sheet.name = key;
    if (!Array.isArray(sheet.content) || sheet.content.length === 0) sheet.content = [['row_id']];
    if (!isPlainObject(sheet.sourceData)) {
      sheet.sourceData = { note: '', initNode: '', deleteNode: '', updateNode: '', insertNode: '' };
    }
    if (!isPlainObject(sheet.updateConfig)) sheet.updateConfig = {};
    if (!isPlainObject(sheet.exportConfig)) sheet.exportConfig = {};
    if (!Number.isFinite(sheet.orderNo)) sheet.orderNo = 0;
  }
  try {
    return createTemplateSnapshot(sanitized);
  } catch {
    return null;
  }
}

export function sanitizeTemplateSnapshotForChat_ACU(templateSource: any): TemplateSnapshot | null {
  return createSnapshotFromSource(templateSource);
}

// ── Runtime change notifications ────────────────────────────────────────────

type TemplateRuntimeChangeSubscriber_ACU = () => void;
const runtimeChangeSubscribers = new Set<TemplateRuntimeChangeSubscriber_ACU>();

export function notifyTemplateRuntimeCommitted_ACU(): void {
  for (const subscriber of Array.from(runtimeChangeSubscribers)) {
    try {
      subscriber();
    } catch {
      // Subscriber failures must not break other listeners.
    }
  }
}

export function subscribeTemplateRuntimeChanges_ACU(
  subscriber: TemplateRuntimeChangeSubscriber_ACU,
): () => void {
  runtimeChangeSubscribers.add(subscriber);
  return () => {
    runtimeChangeSubscribers.delete(subscriber);
  };
}

function updateRuntimeActiveTemplate(templateObj: TableDatabase): void {
  const runtime = getRuntime();
  if (!runtime) return;
  try {
    runtime.store.setState({ activeTemplate: templateObj });
  } catch {
    // Runtime state sync is best-effort.
  }
}

async function refreshRuntimeAfterTemplateChange(): Promise<void> {
  const runtime = getRuntime();
  if (!runtime) return;
  try {
    await runtime.refreshDatabase();
  } catch {
    // Data refresh failures surface through the runtime state.
  }
}

// ── Preset library ──────────────────────────────────────────────────────────

export function normalizeTemplatePresetSelectionValue_ACU(presetName: any): string {
  return normalizePresetSelectionName(presetName);
}

export function isDefaultTemplatePresetSelection_ACU(presetName: any): boolean {
  return normalizeTemplatePresetSelectionValue_ACU(presetName) === '';
}

export function listTemplatePresetNames_ACU(): string[] {
  return presetService.listNames();
}

export function readTemplatePresetLibrarySnapshot_ACU(): {
  names: string[];
  byName: Map<string, { templateStr: string; updatedAt?: number }>;
} {
  const raw = presetService.readSnapshot();
  const byName = new Map<string, { templateStr: string; updatedAt?: number }>(raw.byName);
  const names: string[] = [];
  const seen = new Set<string>();
  for (const info of listBuiltinTemplatePresets()) {
    const name = String(info.name || '').trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    names.push(name);
    if (!byName.has(name)) {
      const record = presetService.get(name);
      if (record) byName.set(name, { templateStr: record.templateStr, ...(record.updatedAt !== undefined ? { updatedAt: record.updatedAt } : {}) });
    }
  }
  for (const name of raw.names) {
    const key = String(name || '').trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    names.push(key);
  }
  return { names, byName };
}

export function getTemplatePreset_ACU(name: string): {
  name: string;
  templateStr: string;
  updatedAt?: number;
  builtin?: boolean;
} | null {
  return presetService.get(String(name ?? ''));
}

export function upsertTemplatePreset_ACU(nameRaw: string, templateStr: string): boolean {
  return presetService.save(nameRaw, String(templateStr ?? ''));
}

export function renameTemplatePreset_ACU(
  nameRaw: string,
  newNameRaw: string,
): { ok: boolean; code?: string; error?: string } {
  return presetService.rename(nameRaw, newNameRaw);
}

export function deleteTemplatePreset_ACU(nameRaw: string): boolean {
  return presetService.delete(nameRaw);
}

export function ensureUniqueTemplatePresetName_ACU(baseNameRaw: string): string {
  return presetService.ensureUniqueName(baseNameRaw);
}

export function getCurrentTemplatePresetName_ACU(
  settingsArg: any,
  {
    requireExisting = false,
    getTemplatePresetFn = null as ((name: string) => { templateStr?: string } | null) | null,
  }: { requireExisting?: boolean; getTemplatePresetFn?: ((name: string) => { templateStr?: string } | null) | null } = {},
): string {
  const presetName = normalizeTemplatePresetSelectionValue_ACU(settingsArg?.currentTemplatePresetName || '');
  if (!presetName) return '';
  if (!requireExisting) return presetName;
  const lookup = typeof getTemplatePresetFn === 'function' ? getTemplatePresetFn : getTemplatePreset_ACU;
  return lookup(presetName)?.templateStr ? presetName : '';
}

function derivePresetNameFromFilename(filename: unknown): string {
  const raw = String(filename || '').trim();
  if (!raw) return '';
  const index = raw.lastIndexOf('.');
  return (index > 0 ? raw.slice(0, index) : raw).trim();
}

export function deriveTemplatePresetNameForImport_ACU({
  presetName = '',
  filename = '',
  fallbackLabel = '',
  allowCharacterFallback = true,
}: {
  presetName?: string;
  filename?: string;
  fallbackLabel?: string;
  allowCharacterFallback?: boolean;
} = {}): string {
  const explicitName = normalizeTemplatePresetSelectionValue_ACU(presetName);
  if (explicitName) return explicitName;
  const filenameDerivedName = normalizeTemplatePresetSelectionValue_ACU(derivePresetNameFromFilename(filename));
  if (filenameDerivedName) return filenameDerivedName;
  if (allowCharacterFallback) {
    try {
      const characterDerivedName = normalizeTemplatePresetSelectionValue_ACU(getCurrentCharacterName());
      if (characterDerivedName) return characterDerivedName;
    } catch {
      // Character lookup is optional.
    }
  }
  return normalizeTemplatePresetSelectionValue_ACU(fallbackLabel);
}

export function sanitizeFilenameComponent_ACU(name: any): string {
  const text = String(name || '').trim();
  const out = text.replace(/[\\/:*?"<>|]+/g, '_').replace(/\s+/g, ' ').trim();
  return out.length > 80 ? out.slice(0, 80).trim() : out;
}

export function getDefaultTemplateSnapshot_ACU(): TemplateSnapshot | null {
  try {
    return createTemplateSnapshot(createDefaultTemplate(DEFAULT_TEMPLATE_PRESET));
  } catch {
    return null;
  }
}

export function getRuntimeTemplateSnapshot_ACU(): TemplateSnapshot | null {
  try {
    const resolved = getScopeService().resolveActiveTemplate({
      chat: getChatArray(),
      isolationKey: resolveIsolationKey(),
    });
    const snapshot = createTemplateSnapshot(resolved.template);
    if (!snapshot?.templateStr || !snapshot?.templateObj) return null;
    return snapshot;
  } catch (error) {
    logWarn('[TemplateBridge] 解析运行时模板快照失败:', error);
    return null;
  }
}

export function parseImportedTemplateData_ACU(
  templateData: any,
  importOptions?: { dataMode?: 'replace' | 'merge' | 'seed'; conflictPolicy?: 'keep-current' | 'template-wins' | 'reject' },
): {
  snapshot: TemplateSnapshot;
  templateObj: TableDatabase;
  templateStr: string;
  dataMode: 'replace' | 'merge' | 'seed';
  conflictPolicy: 'keep-current' | 'template-wins' | 'reject';
  deduplication: never[];
} {
  let parsed: { template: TableDatabase; templateStr: string };
  if (typeof templateData === 'string') {
    let raw: unknown;
    try {
      raw = JSON.parse(templateData);
    } catch (error: any) {
      throw new Error(`JSON解析错误: ${error?.message || '无法解析 JSON'}`);
    }
    parsed = presetService.parseImportedTemplate(raw);
  } else if (templateData && typeof templateData === 'object') {
    parsed = presetService.parseImportedTemplate(deepClone(templateData));
  } else {
    throw new Error('无效的模板数据：必须是 JSON 对象或 JSON 字符串');
  }
  const snapshot = createTemplateSnapshot(parsed.template);
  if (!snapshot?.templateStr || !snapshot?.templateObj) {
    throw new Error('模板结构无效，无法生成模板快照。');
  }
  const templateHasData = getTableSheets(parsed.template).some(({ sheet }) => (
    sheet.content.length > 1 || (Array.isArray(sheet.seedRows) && sheet.seedRows.length > 0)
  ));
  const dataMode = importOptions?.dataMode === 'replace'
    || importOptions?.dataMode === 'merge'
    || importOptions?.dataMode === 'seed'
    ? importOptions.dataMode
    : (templateHasData ? 'replace' : 'seed');
  const conflictPolicy = importOptions?.conflictPolicy === 'template-wins'
    || importOptions?.conflictPolicy === 'reject'
    ? importOptions.conflictPolicy
    : 'keep-current';
  return {
    snapshot,
    templateObj: snapshot.templateObj,
    templateStr: snapshot.templateStr,
    dataMode,
    conflictPolicy,
    deduplication: [],
  };
}

// ── Active template / scope resolution ──────────────────────────────────────

export function resolveActiveTemplatePresetName_ACU({
  fallbackToGlobal = true,
  isolationKey,
}: { fallbackToGlobal?: boolean; isolationKey?: string } = {}): string {
  try {
    const chat = getChatArray();
    const key = resolveIsolationKey(isolationKey);
    const state = getScopeService().getScopeState(chat, key);
    if (state && (state.mode === 'chat_override' || state.mode === 'preset_link')) {
      return normalizeTemplatePresetSelectionValue_ACU(state.presetName ?? '');
    }
    if (!fallbackToGlobal) return '';
    const resolved = getScopeService().resolveActiveTemplate({ chat, isolationKey: key });
    return normalizeTemplatePresetSelectionValue_ACU(resolved.presetName || '');
  } catch (error) {
    logWarn('[TemplateBridge] 解析当前模板预设名失败:', error);
    return '';
  }
}

export function getActiveTemplatePresetMeta_ACU({
  isolationKey,
}: { isolationKey?: string } = {}): {
  presetName: string;
  displayName: string;
  mode: 'chat_override' | 'preset_link' | 'inherit_global';
  scope: 'global' | 'chat';
  scopeLabel: string;
} {
  const chat = getChatArray();
  const key = resolveIsolationKey(isolationKey);
  let presetName = '';
  let mode: 'chat_override' | 'preset_link' | 'inherit_global' = 'inherit_global';
  try {
    const resolved = getScopeService().resolveActiveTemplate({ chat, isolationKey: key });
    mode = resolved.scopeMode === 'chat_override' || resolved.scopeMode === 'preset_link'
      ? resolved.scopeMode
      : 'inherit_global';
    presetName = normalizeTemplatePresetSelectionValue_ACU(resolved.presetName || '');
  } catch (error) {
    logWarn('[TemplateBridge] 解析当前模板元信息失败:', error);
  }
  const scope = mode === 'inherit_global' ? 'global' : 'chat';
  return {
    presetName,
    displayName: presetName || '默认预设',
    mode,
    scope,
    scopeLabel: scope === 'chat' ? '当前聊天' : '全局',
  };
}

export function getCurrentChatTemplateScopeState_ACU({
  chat = getChatArray(),
  isolationKey,
}: { chat?: unknown[]; isolationKey?: string } = {}): TemplateChatScopeState | null {
  const key = resolveIsolationKey(isolationKey);
  try {
    const scope = getScopeService();
    const state = scope.getScopeState(chat, key);
    if (!state) return null;
    if (state.mode === 'preset_link') {
      const materialized = scope.materializePresetLink(chat, key, { save: false });
      if (materialized && materialized.mode === 'chat_override' && materialized.templateStr) return materialized;
      return state;
    }
    if (state.mode !== 'chat_override' || !state.templateStr) return null;
    return state;
  } catch (error) {
    logWarn('[TemplateBridge] 读取当前聊天模板作用域失败:', error);
    return null;
  }
}

function hasChatOverrideScope(chat: unknown[], isolationKey: string): boolean {
  try {
    const state = getScopeService().getScopeState(chat, isolationKey);
    return !!state && (state.mode === 'chat_override' || state.mode === 'preset_link');
  } catch {
    return false;
  }
}

function formatArchiveTimestamp(value: unknown): string {
  const time = Number(value);
  if (!Number.isFinite(time) || time <= 0) return '';
  const date = new Date(time);
  if (Number.isNaN(date.getTime())) return '';
  const pad = (part: number) => String(part).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function listChatTemplateArchiveEntries_ACU({
  chat = getChatArray(),
  isolationKey,
}: { chat?: unknown[]; isolationKey?: string } = {}): Array<TemplateChatArchiveEntry & {
  label: string;
  optionValue: string;
}> {
  const key = resolveIsolationKey(isolationKey);
  let entries: TemplateChatArchiveEntry[] = [];
  try {
    entries = getScopeService().listArchives(chat, key);
  } catch (error) {
    logWarn('[TemplateBridge] 读取聊天模板归档失败:', error);
  }
  return entries.map((entry) => {
    const presetName = normalizeTemplatePresetSelectionValue_ACU(entry.presetName || '');
    const baseLabel = presetName || '聊天模板快照';
    const archivedAtText = formatArchiveTimestamp(entry.archivedAt || entry.updatedAt);
    return {
      ...entry,
      optionValue: `__acu_chat_archive__:${entry.archiveKey}`,
      label: archivedAtText
        ? `${baseLabel}（聊天历史快照，${archivedAtText}）`
        : `${baseLabel}（聊天历史快照）`,
    };
  });
}

export function resolveTemplateForExport_ACU(
  scope: string,
  selectedPresetName?: string,
  options?: { allowRuntimeFallback?: boolean },
): { jsonData: Record<string, any>; fromPresetName: string } | null {
  try {
    let resolved;
    if (scope === 'runtime') {
      resolved = getScopeService().resolveTemplateForExport('runtime', {
        runtimeTemplate: getRuntimeTemplateSnapshot_ACU()?.templateObj ?? null,
      });
    } else if (scope === 'chat') {
      resolved = getScopeService().resolveTemplateForExport('chat', {
        chat: getChatArray(),
        isolationKey: resolveIsolationKey(),
      });
    } else {
      resolved = getScopeService().resolveTemplateForExport('global', {
        selectedPresetName: normalizeTemplatePresetSelectionValue_ACU(selectedPresetName),
        allowRuntimeFallback: options?.allowRuntimeFallback === true,
      });
    }
    if (!resolved?.template) return null;
    const snapshot = createSnapshotFromSource(resolved.template) ?? { templateObj: resolved.template };
    return {
      jsonData: deepClone(snapshot.templateObj) as Record<string, any>,
      fromPresetName: normalizeTemplatePresetSelectionValue_ACU(resolved.fromPresetName || ''),
    };
  } catch (error) {
    logWarn('[TemplateBridge] 解析导出模板失败:', error);
    return null;
  }
}

// ── Destructive change guard ────────────────────────────────────────────────

interface DestructiveCheckResult {
  ok: boolean;
  error?: string;
  blockers: string[];
  destructiveConfirmation?: string;
}

function checkDestructiveChange(
  baseline: TableDatabase,
  candidate: TableDatabase,
  options: {
    chatKey?: string;
    isolationKey?: string;
    destructiveChangeConfirmed?: boolean;
    destructiveConfirmation?: string;
  },
): DestructiveCheckResult {
  const analysis = analyzeTemplateChange(baseline, candidate);
  const token = buildDestructiveConfirmationToken({
    chatKey: options.chatKey ?? '',
    isolationKey: options.isolationKey ?? '',
    baselineFingerprint: analysis.baselineFingerprint,
    candidateFingerprint: analysis.candidateFingerprint,
  });
  const invalid = analysis.findings.find((finding) => finding.type === 'invalid_template');
  if (invalid) {
    return { ok: false, error: invalid.message, blockers: [], destructiveConfirmation: token };
  }
  const blockers = analysis.findings
    .filter((finding) => finding.destructive)
    .map((finding) => finding.message);

  const providedConfirmation = typeof options.destructiveConfirmation === 'string'
    ? options.destructiveConfirmation
    : undefined;
  if (providedConfirmation !== undefined) {
    if (!providedConfirmation || providedConfirmation !== token) {
      return {
        ok: false,
        error: DESTRUCTIVE_TEMPLATE_CHANGED_MESSAGE_ACU,
        blockers,
        destructiveConfirmation: token,
      };
    }
    return { ok: true, blockers: [] };
  }
  if (blockers.length > 0) {
    if (options.destructiveChangeConfirmed === true) {
      return {
        ok: false,
        error: DESTRUCTIVE_TEMPLATE_CHANGED_MESSAGE_ACU,
        blockers,
        destructiveConfirmation: token,
      };
    }
    return {
      ok: false,
      error: DESTRUCTIVE_TEMPLATE_CONFIRMATION_REQUIRED_MESSAGE,
      blockers,
      destructiveConfirmation: token,
    };
  }
  return { ok: true, blockers: [] };
}

function currentActiveTemplateForChat(chat: unknown[], isolationKey: string): TableDatabase {
  try {
    const resolved = getScopeService().resolveActiveTemplate({ chat, isolationKey });
    if (resolved?.template) return resolved.template;
  } catch {
    // Fall through to default template.
  }
  return createDefaultTemplate(DEFAULT_TEMPLATE_PRESET);
}

function writeChatGuideContainer(
  chat: unknown[],
  isolationKey: string,
  templateObj: TableDatabase,
  reason: string,
): void {
  try {
    const guideData = buildGuideDataFromTemplate(templateObj);
    if (!guideData || !Object.keys(guideData).some((key) => key.startsWith('sheet_'))) return;
    const existing = normalizeChatSheetGuideContainer(getChatSheetGuideContainer(chat) ?? {});
    const tags = isPlainObject(existing.tags) ? { ...(existing.tags as Record<string, unknown>) } : {};
    tags[isolationKey] = {
      data: guideData,
      updatedAt: Date.now(),
      reason,
      templateScopeMode: 'chat_override',
    };
    setChatSheetGuideContainer(chat, { ...existing, version: CHAT_SHEET_GUIDE_VERSION, tags });
  } catch (error) {
    logWarn('[TemplateBridge] 写入聊天指导表失败:', error);
  }
}

function getGlobalTemplateSnapshotForProfile(): TemplateSnapshot {
  try {
    const stored = readProfileTemplate(getActiveProfileCode());
    const snapshot = stored ? createSnapshotFromSource(stored) : null;
    if (snapshot) return snapshot;
  } catch {
    // Fall through to preset/default resolution.
  }
  try {
    const settings = resolveSettings();
    const presetName = normalizeTemplatePresetSelectionValue_ACU(settings.currentTemplatePresetName || '');
    if (presetName) {
      const template = presetService.resolvePresetTemplate(presetName, { fallbackToDefault: true });
      const snapshot = template ? createTemplateSnapshot(template) : null;
      if (snapshot) return snapshot;
    }
  } catch {
    // Fall through to default template.
  }
  const fallback = getDefaultTemplateSnapshot_ACU();
  if (fallback) return fallback;
  return createTemplateSnapshot(createDefaultTemplate(DEFAULT_TEMPLATE_PRESET))!;
}

// ── Apply chat / global template ────────────────────────────────────────────

async function applyChatSnapshot(
  snapshot: TemplateSnapshot,
  options: TemplateApplyOptions_ACU = {},
): Promise<any> {
  if (options.signal?.aborted) return { saved: false, error: '模板提交已取消。', blockers: [] };
  const chat = getChatArray();
  const isolationKey = resolveIsolationKey(options.isolationKey);
  const baseline = currentActiveTemplateForChat(chat, isolationKey);
  const guard = checkDestructiveChange(baseline, snapshot.templateObj, {
    chatKey: getActiveChatStorageIdentity(chat),
    isolationKey,
    destructiveChangeConfirmed: options.destructiveChangeConfirmed,
    destructiveConfirmation: options.destructiveConfirmation,
  });
  if (!guard.ok) {
    return {
      saved: false,
      error: guard.error,
      blockers: guard.blockers,
      destructiveConfirmation: guard.destructiveConfirmation,
    };
  }
  if (options.signal?.aborted) return { saved: false, error: '模板提交已取消。', blockers: [] };
  const presetName = normalizeTemplatePresetSelectionValue_ACU(options.presetName ?? '');
  const source = String(options.source || 'ui');
  const state = getScopeService().switchChatScope(
    chat,
    isolationKey,
    {
      mode: 'chat_override',
      template: snapshot.templateObj,
      presetName,
      source,
      originGlobalName: normalizeTemplatePresetSelectionValue_ACU(resolveSettings().currentTemplatePresetName || ''),
      originGlobalRevision: 0,
    },
    { save: options.save !== false },
  );
  if (!state || state.mode !== 'chat_override' || !state.templateStr) {
    return { saved: false, error: '模板快照无效，无法写入当前聊天。', blockers: [] };
  }
  writeChatGuideContainer(chat, isolationKey, snapshot.templateObj, source);
  updateRuntimeActiveTemplate(snapshot.templateObj);
  notifyTemplateRuntimeCommitted_ACU();
  await refreshRuntimeAfterTemplateChange();
  return {
    saved: true,
    scope: 'chat',
    presetName,
    mode: 'chat_override',
    templateStr: state.templateStr,
    templateObj: snapshot.templateObj,
  };
}

async function applyGlobalSnapshot(
  snapshot: TemplateSnapshot,
  options: TemplateApplyOptions_ACU = {},
): Promise<any> {
  if (options.signal?.aborted) return { saved: false, error: '模板提交已取消。', blockers: [] };
  const chat = getChatArray();
  const isolationKey = resolveIsolationKey(options.isolationKey);
  const presetName = normalizeTemplatePresetSelectionValue_ACU(options.presetName ?? '');
  const source = String(options.source || 'ui');
  const affectsCurrentChat = chat.length > 0 && !hasChatOverrideScope(chat, isolationKey);

  if (affectsCurrentChat) {
    const baseline = currentActiveTemplateForChat(chat, isolationKey);
    const guard = checkDestructiveChange(baseline, snapshot.templateObj, {
      chatKey: getActiveChatStorageIdentity(chat),
      isolationKey,
      destructiveChangeConfirmed: options.destructiveChangeConfirmed,
      destructiveConfirmation: options.destructiveConfirmation,
    });
    if (!guard.ok) {
      return {
        saved: false,
        error: guard.error,
        blockers: guard.blockers,
        destructiveConfirmation: guard.destructiveConfirmation,
      };
    }
  } else if (typeof options.destructiveConfirmation === 'string' && options.destructiveConfirmation) {
    return { saved: false, error: DESTRUCTIVE_TEMPLATE_CHANGED_MESSAGE_ACU, blockers: [] };
  }
  if (options.signal?.aborted) return { saved: false, error: '模板提交已取消。', blockers: [] };

  const profileCode = getActiveProfileCode();
  const previousTemplateStr = readProfileTemplate(profileCode);
  const previousPresetName = normalizeTemplatePresetSelectionValue_ACU(resolveSettings().currentTemplatePresetName || '');
  const templateSaved = writeProfileTemplate(profileCode, snapshot.templateStr);
  if (!templateSaved) {
    return { saved: false, error: '保存全局模板失败。', blockers: [] };
  }
  const settingsResult = updateSettingsFields(['currentTemplatePresetName'], (settings) => {
    settings.currentTemplatePresetName = presetName;
  });
  if (!settingsResult.ok) {
    try {
      if (previousTemplateStr && previousTemplateStr !== snapshot.templateStr) {
        writeProfileTemplate(profileCode, previousTemplateStr);
      }
    } catch {
      // Best-effort rollback.
    }
    return { saved: false, error: settingsResult.message || '保存全局模板预设失败。', blockers: [] };
  }

  const effectivePersistChatScope = options.persistChatScope === null || options.persistChatScope === undefined
    ? false
    : !!options.persistChatScope;
  if (effectivePersistChatScope) {
    const state = getScopeService().switchChatScope(
      chat,
      isolationKey,
      {
        mode: 'chat_override',
        template: snapshot.templateObj,
        presetName,
        source,
        originGlobalName: previousPresetName || presetName,
        originGlobalRevision: 0,
      },
      { save: options.save !== false },
    );
    if (!state) {
      return { saved: false, error: '模板快照无效，无法写入当前聊天。', blockers: [] };
    }
    writeChatGuideContainer(chat, isolationKey, snapshot.templateObj, source);
  }
  updateRuntimeActiveTemplate(snapshot.templateObj);
  notifyTemplateRuntimeCommitted_ACU();
  await refreshRuntimeAfterTemplateChange();
  return {
    saved: true,
    scope: 'global',
    presetName,
    templateStr: snapshot.templateStr,
    templateObj: snapshot.templateObj,
  };
}

export async function applyTemplateSnapshotToScope_ACU(
  templateSource: any,
  {
    scope = 'global',
    source = 'ui',
    presetName = '',
    save = true,
    persistChatScope = null as boolean | null,
    registerChatPresetEntry = null as boolean | null,
    destructiveChangeConfirmed = false,
    destructiveConfirmation = undefined as string | undefined,
    signal = undefined as AbortSignal | undefined,
  }: {
    scope?: string;
    source?: string;
    presetName?: string;
    save?: boolean;
    persistChatScope?: boolean | null;
    registerChatPresetEntry?: boolean | null;
    destructiveChangeConfirmed?: boolean;
    destructiveConfirmation?: string;
    signal?: AbortSignal;
  } = {},
): Promise<any> {
  void registerChatPresetEntry;
  const snapshot = sanitizeTemplateSnapshotForChat_ACU(templateSource);
  if (!snapshot?.templateStr || !snapshot.templateObj) return false;
  const normalizedScope = scope === 'chat' ? 'chat' : 'global';
  if (normalizedScope === 'chat') {
    return applyChatSnapshot(snapshot, {
      source,
      presetName,
      save,
      destructiveChangeConfirmed,
      destructiveConfirmation,
      signal,
    });
  }
  return applyGlobalSnapshot(snapshot, {
    source,
    presetName,
    save,
    persistChatScope,
    destructiveChangeConfirmed,
    destructiveConfirmation,
    signal,
  });
}

export async function applyTemplatePresetToCurrent_ACU(
  presetName: string,
  {
    source = 'ui',
    updateGlobal = true,
    save = true,
    persistChatScope = undefined as boolean | undefined,
    chatSelectionSource = 'auto' as 'auto' | 'snapshot' | 'global',
    destructiveChangeConfirmed = false,
    destructiveConfirmation = undefined as string | undefined,
    signal = undefined as AbortSignal | undefined,
  }: {
    source?: string;
    updateGlobal?: boolean;
    save?: boolean;
    persistChatScope?: boolean;
    chatSelectionSource?: 'auto' | 'snapshot' | 'global';
    destructiveChangeConfirmed?: boolean;
    destructiveConfirmation?: string;
    signal?: AbortSignal;
  } = {},
): Promise<any> {
  const name = normalizeTemplatePresetSelectionValue_ACU(presetName);
  const isDefaultPreset = name === '';

  if (!updateGlobal) {
    const chat = getChatArray();
    const isolationKey = resolveIsolationKey();
    let snapshotSource: string | TableDatabase | null = null;
    let fromLocalSnapshot = false;
    if (chatSelectionSource !== 'global') {
      if (chatSelectionSource === 'snapshot') {
        const current = getCurrentChatTemplateScopeState_ACU({ chat, isolationKey });
        if (current && normalizeTemplatePresetSelectionValue_ACU(current.presetName || '') === name && current.templateStr) {
          snapshotSource = current.templateStr;
          fromLocalSnapshot = true;
        }
      }
      if (!snapshotSource) {
        try {
          const archive = getScopeService().listArchives(chat, isolationKey)
            .find((entry) => normalizeTemplatePresetSelectionValue_ACU(entry.presetName || '') === name && entry.templateStr);
          if (archive) {
            snapshotSource = archive.templateStr;
            fromLocalSnapshot = true;
          }
        } catch {
          // Archive lookup is best-effort.
        }
      }
    }
    if (!snapshotSource) {
      snapshotSource = isDefaultPreset
        ? (getDefaultTemplateSnapshot_ACU()?.templateStr ?? null)
        : (getTemplatePreset_ACU(name)?.templateStr ?? null);
    }
    if (!snapshotSource) return false;
    const snapshot = sanitizeTemplateSnapshotForChat_ACU(snapshotSource);
    if (!snapshot) return false;
    const applied = await applyChatSnapshot(snapshot, {
      source,
      presetName: name,
      save,
      destructiveChangeConfirmed,
      destructiveConfirmation,
      signal,
    });
    if (!applied || typeof applied !== 'object' || applied.saved !== true) return applied || false;
    return {
      ...applied,
      presetName: name,
      mode: 'chat_override',
      fromGlobalPreset: !fromLocalSnapshot,
      fromLocalSnapshot,
      isDefault: isDefaultPreset,
    };
  }

  let snapshot: TemplateSnapshot | null;
  if (isDefaultPreset) {
    snapshot = getDefaultTemplateSnapshot_ACU();
  } else {
    const raw = getTemplatePreset_ACU(name)?.templateStr;
    snapshot = raw ? sanitizeTemplateSnapshotForChat_ACU(raw) : null;
  }
  if (!snapshot) return false;
  const applied = await applyTemplateSnapshotToScope_ACU(snapshot.templateStr, {
    scope: 'global',
    source,
    presetName: name,
    save,
    persistChatScope: persistChatScope === undefined ? undefined : persistChatScope,
    destructiveChangeConfirmed,
    destructiveConfirmation,
    signal,
  });
  if (!applied) return false;
  if (typeof applied === 'object' && 'saved' in applied && applied.saved === false) return applied;
  return { ...applied, isDefault: isDefaultPreset };
}

export async function followGlobalTemplateForCurrentChat_ACU({
  source = 'follow_global',
  destructiveChangeConfirmed = false,
  destructiveConfirmation = undefined as string | undefined,
  signal = undefined as AbortSignal | undefined,
}: {
  source?: string;
  destructiveChangeConfirmed?: boolean;
  destructiveConfirmation?: string;
  signal?: AbortSignal;
} = {}): Promise<any> {
  const chat = getChatArray();
  const isolationKey = resolveIsolationKey();
  const globalPresetName = normalizeTemplatePresetSelectionValue_ACU(resolveSettings().currentTemplatePresetName || '');
  const scope = getScopeService();
  let state: TemplateChatScopeState | null = null;
  try {
    state = scope.getScopeState(chat, isolationKey);
  } catch {
    state = null;
  }
  if (!state || state.mode === 'inherit_global') {
    return { saved: true, alreadyFollowing: true, mode: 'inherit_global', presetName: globalPresetName };
  }
  const globalSnapshot = getGlobalTemplateSnapshotForProfile();
  const baseline = currentActiveTemplateForChat(chat, isolationKey);
  const guard = checkDestructiveChange(baseline, globalSnapshot.templateObj, {
    chatKey: getActiveChatStorageIdentity(chat),
    isolationKey,
    destructiveChangeConfirmed,
    destructiveConfirmation,
  });
  if (!guard.ok) {
    return {
      saved: false,
      error: guard.error,
      blockers: guard.blockers,
      destructiveConfirmation: guard.destructiveConfirmation,
    };
  }
  if (signal?.aborted) return { saved: false, error: '模板提交已取消。', blockers: [] };
  const changed = scope.detachChatScope(chat, isolationKey, { save: true });
  void changed;
  updateRuntimeActiveTemplate(globalSnapshot.templateObj);
  notifyTemplateRuntimeCommitted_ACU();
  await refreshRuntimeAfterTemplateChange();
  return {
    saved: true,
    scope: 'chat',
    mode: 'inherit_global',
    presetName: globalPresetName,
    templateStr: globalSnapshot.templateStr,
    templateObj: globalSnapshot.templateObj,
  };
}

export async function clearCurrentChatTemplateSnapshots_ACU(options: {
  clearCurrentOverride?: boolean;
  clearArchives?: boolean;
  clearGuide?: boolean;
  clearLegacyGuide?: boolean;
  save?: boolean;
  chat?: unknown[];
  isolationKey?: string;
} = {}): Promise<boolean> {
  const chat = options.chat ?? getChatArray();
  const key = resolveIsolationKey(options.isolationKey);
  try {
    const container = normalizeChatScopedConfigContainer(getChatScopedConfigContainer(chat) ?? {});
    if (options.clearCurrentOverride && isPlainObject(container.template)) {
      const slots = container.template as Record<string, unknown>;
      delete slots[key];
      if (Object.keys(slots).length === 0) delete container.template;
    }
    if (options.clearArchives && isPlainObject(container.templateArchives)) {
      const archives = container.templateArchives as Record<string, unknown>;
      delete archives[key];
      if (Object.keys(archives).length === 0) delete container.templateArchives;
    }
    const hasPayload = Object.keys(container).some((field) => field !== 'version');
    setChatScopedConfigContainer(chat, hasPayload ? normalizeChatScopedConfigContainer(container) : null);
  } catch (error) {
    logWarn('[TemplateBridge] 清理聊天模板作用域失败:', error);
  }
  if (options.clearGuide) {
    try {
      const guide = normalizeChatSheetGuideContainer(getChatSheetGuideContainer(chat) ?? {});
      const tags = isPlainObject(guide.tags) ? { ...(guide.tags as Record<string, unknown>) } : {};
      delete tags[key];
      setChatSheetGuideContainer(chat, Object.keys(tags).length > 0 ? { ...guide, tags } : null);
    } catch (error) {
      logWarn('[TemplateBridge] 清理聊天指导表失败:', error);
    }
  }
  if (options.clearLegacyGuide) {
    const first = chat[0] as Record<string, unknown> | undefined;
    if (first && typeof first === 'object') {
      delete first[LEGACY_TABLE_HEADER_GUIDE_KEY];
    }
    try {
      const context = (globalThis as any).SillyTavern?.getContext?.();
      context?.updateChatMetadata?.({ [LEGACY_TABLE_HEADER_GUIDE_KEY]: undefined }, false);
    } catch {
      // Legacy metadata mirror cleanup is best-effort.
    }
  }
  if (options.save) {
    try {
      saveChatDebounced();
    } catch {
      // Host save scheduling is best-effort.
    }
  }
  try {
    const resolved = getScopeService().resolveActiveTemplate({ chat, isolationKey: key });
    updateRuntimeActiveTemplate(resolved.template);
  } catch {
    // Runtime template label refresh is best-effort.
  }
  return true;
}

// ── Sheet ordering / guide data ─────────────────────────────────────────────

function orderValueOf(record: any, key: string): number {
  const value = record?.[key]?.[TABLE_ORDER_FIELD];
  return Number.isFinite(value) ? Math.trunc(Number(value)) : Number.POSITIVE_INFINITY;
}

export function getSortedSheetKeys_ACU(
  dataObj: any,
  { ignoreChatGuide = false, includeMissingFromGuide = false }: { ignoreChatGuide?: boolean; includeMissingFromGuide?: boolean } = {},
): string[] {
  if (!dataObj || typeof dataObj !== 'object' || Array.isArray(dataObj)) return [];
  const existingKeys = Object.keys(dataObj).filter((key) => key.startsWith('sheet_'));
  if (existingKeys.length === 0) return [];

  if (!ignoreChatGuide) {
    try {
      const guideData = getChatSheetGuideDataForIsolationKey_ACU(resolveIsolationKey());
      if (guideData && typeof guideData === 'object') {
        const guideKeys = Object.keys(guideData).filter((key) => key.startsWith('sheet_'));
        if (guideKeys.length > 0) {
          const sorted = guideKeys.sort((left, right) => {
            const lo = orderValueOf(guideData, left);
            const ro = orderValueOf(guideData, right);
            if (lo !== ro) return lo - ro;
            return left.localeCompare(right);
          });
          return includeMissingFromGuide ? sorted : sorted.filter((key) => dataObj[key]);
        }
      }
    } catch (error) {
      logWarn('[TemplateBridge] 读取指导表排序失败，回退表格编号:', error);
    }
  }

  return existingKeys.sort((left, right) => {
    const lo = orderValueOf(dataObj, left);
    const ro = orderValueOf(dataObj, right);
    if (lo !== ro) return lo - ro;
    const ln = String(dataObj[left]?.name || left);
    const rn = String(dataObj[right]?.name || right);
    const byName = ln.localeCompare(rn);
    if (byName !== 0) return byName;
    return String(left).localeCompare(String(right));
  });
}

export function reorderDataBySheetKeys_ACU(dataObj: any, orderedSheetKeys: string[]): any {
  if (!dataObj || typeof dataObj !== 'object' || Array.isArray(dataObj)) return dataObj;
  const out: Record<string, any> = {};
  for (const key of Object.keys(dataObj)) {
    if (!key.startsWith('sheet_')) out[key] = dataObj[key];
  }
  const keys = Array.isArray(orderedSheetKeys) ? orderedSheetKeys : getSortedSheetKeys_ACU(dataObj);
  for (const key of keys) {
    if (dataObj[key]) out[key] = dataObj[key];
  }
  return out;
}

function assignSeedRowIds(rows: unknown[]): TableRow[] {
  const normalized = rows.map((row) => (Array.isArray(row) ? row.map((cell) => (cell === undefined ? null : (cell as TableCellValue))) : []));
  const used = new Set<string>();
  for (const row of normalized) {
    const id = row[0] === null || row[0] === undefined ? '' : String(row[0]).trim();
    if (id) {
      row[0] = id;
      used.add(id);
    }
  }
  let nextId = 1;
  for (const row of normalized) {
    const id = row[0] === null || row[0] === undefined ? '' : String(row[0]).trim();
    if (id) continue;
    while (used.has(String(nextId))) nextId += 1;
    row[0] = String(nextId);
    used.add(String(nextId));
    nextId += 1;
  }
  return normalized;
}

export function buildChatSheetGuideDataFromData_ACU(
  dataObj: Record<string, any> | null,
  {
    preserveSeedRowsFromGuideData = null as Record<string, any> | null,
    seedRowsFromTemplateObj = null as Record<string, any> | null,
    orderedKeys = null as string[] | null,
  }: {
    preserveSeedRowsFromGuideData?: Record<string, any> | null;
    seedRowsFromTemplateObj?: Record<string, any> | null;
    orderedKeys?: string[] | null;
  } = {},
): Record<string, any> | null {
  if (!dataObj || typeof dataObj !== 'object' || Array.isArray(dataObj)) return null;
  const keys = Array.isArray(orderedKeys) && orderedKeys.length > 0
    ? orderedKeys.filter((key) => typeof key === 'string' && key.startsWith('sheet_') && dataObj[key])
    : getSortedSheetKeys_ACU(dataObj, { ignoreChatGuide: true });
  const mate = isPlainObject(dataObj.mate) ? deepClone(dataObj.mate as Record<string, any>) : {};
  mate.type = mate.type || 'chatSheets';
  mate.version = CHAT_SHEET_GUIDE_VERSION;
  mate.globalInjectionConfig = ensureGlobalInjectionConfig(mate.globalInjectionConfig);
  const out: Record<string, any> = { mate };
  for (const key of keys) {
    const sheet = dataObj[key];
    if (!sheet || typeof sheet !== 'object') continue;
    const headerRow = Array.isArray(sheet.content) && Array.isArray(sheet.content[0])
      ? deepClone(sheet.content[0])
      : ['row_id'];
    const blank: Record<string, any> = {
      uid: sheet.uid || key,
      name: sheet.name || key,
      sourceData: sheet.sourceData
        ? deepClone(sheet.sourceData)
        : { note: '', initNode: '', insertNode: '', updateNode: '', deleteNode: '' },
      content: [headerRow],
      updateConfig: sheet.updateConfig ? deepClone(sheet.updateConfig) : buildDefaultUpdateConfig(),
      exportConfig: ensureExportConfigDefaults(
        sheet.exportConfig ? deepClone(sheet.exportConfig) : null,
        String(sheet.name || key),
      ),
    };
    const preserved = preserveSeedRowsFromGuideData?.[key]?.[CHAT_SHEET_GUIDE_SEED_ROWS_FIELD];
    if (Array.isArray(preserved)) {
      blank[CHAT_SHEET_GUIDE_SEED_ROWS_FIELD] = assignSeedRowIds(preserved);
    } else {
      const templateContent = seedRowsFromTemplateObj?.[key]?.content;
      if (Array.isArray(templateContent) && templateContent.length > 1) {
        blank[CHAT_SHEET_GUIDE_SEED_ROWS_FIELD] = assignSeedRowIds(templateContent.slice(1));
      }
    }
    if (Number.isFinite(sheet?.[TABLE_ORDER_FIELD])) {
      blank[TABLE_ORDER_FIELD] = Math.trunc(Number(sheet[TABLE_ORDER_FIELD]));
    }
    out[key] = blank;
  }
  return out;
}

export function getChatSheetGuideDataForIsolationKey_ACU(isolationKey: string): Record<string, any> | null {
  const chat = getChatArray();
  const key = resolveIsolationKey(isolationKey);
  const hasSheets = (value: any): value is Record<string, any> => (
    !!value && typeof value === 'object' && Object.keys(value).some((item) => item.startsWith('sheet_'))
  );
  try {
    const state = getCurrentChatTemplateScopeState_ACU({ chat, isolationKey: key });
    if (state && hasSheets(state.guideData)) return deepClone(state.guideData);
    if (state?.mode === 'chat_override' && state.templateStr) {
      const guide = buildGuideDataFromTemplate(state.templateStr);
      if (hasSheets(guide)) return guide;
    }
    if (state?.mode === 'preset_link') {
      const linkedName = normalizeTemplatePresetSelectionValue_ACU(state.presetName || '');
      const template = linkedName
        ? presetService.resolvePresetTemplate(linkedName, { fallbackToDefault: true })
        : createDefaultTemplate(DEFAULT_TEMPLATE_PRESET);
      const guide = template ? buildGuideDataFromTemplate(template) : null;
      if (hasSheets(guide)) return guide;
    }
  } catch (error) {
    logWarn('[TemplateBridge] 读取聊天指导表失败:', error);
  }
  try {
    const globalSnapshot = getGlobalTemplateSnapshotForProfile();
    const guide = buildGuideDataFromTemplate(globalSnapshot.templateObj);
    if (hasSheets(guide)) return guide;
  } catch {
    // Fall back to null below.
  }
  return null;
}

// ── Dormant data ────────────────────────────────────────────────────────────

export function listDormantTables_ACU(): DormantListResult_ACU<DormantTableEntry_ACU> {
  // vNext has no V2 hide/reveal lifecycle frames; no dormant table can be restored.
  return { ok: true, entries: [] };
}

export function listDormantColumns_ACU(): DormantListResult_ACU<DormantColumnEntry_ACU> {
  const snapshot = getRuntimeTemplateSnapshot_ACU();
  if (!snapshot?.templateObj) {
    return { ok: false, entries: [], error: '当前运行时模板不可用，无法读取休眠列。' };
  }
  const entries: DormantColumnEntry_ACU[] = [];
  for (const { sheetKey, sheet } of getTableSheets(snapshot.templateObj)) {
    const hidden = sheet.sourceData?.hiddenPhysicalColumns;
    if (!Array.isArray(hidden) || hidden.length === 0) continue;
    let ddlColumns: Array<{ name: string; comment: string | null }> = [];
    try {
      const ddl = typeof sheet.sourceData.ddl === 'string' ? sheet.sourceData.ddl : '';
      ddlColumns = parseDdlColumns(ddl).columns as Array<{ name: string; comment: string | null }>;
    } catch {
      ddlColumns = [];
    }
    const headers = Array.isArray(sheet.content?.[0]) ? sheet.content[0].map((cell) => String(cell ?? '')) : [];
    const sheetName = sheet.name || sheetKey;
    for (const rawName of hidden) {
      const hiddenName = String(rawName ?? '').trim();
      if (!hiddenName) continue;
      const lower = hiddenName.toLowerCase();
      const ddlColumn = ddlColumns.find((column) => column.name.toLowerCase() === lower);
      const headerIndex = headers.findIndex((header) => header.trim().toLowerCase() === lower);
      const header = (ddlColumn?.comment || '').trim()
        || (headerIndex >= 0 ? headers[headerIndex] : '')
        || hiddenName;
      entries.push({ sheetKey, sheetName, header, hiddenName });
    }
  }
  return { ok: true, entries };
}

export function auditDormantDataIntegrity_ACU(): DormantIntegrityAuditResult_ACU {
  return { ok: true, issues: [], hiddenCount: 0 };
}

export async function wakeDormantTable_ACU(
  sheetKey: string,
  options: { signal?: AbortSignal } = {},
): Promise<DormantWakeResult_ACU> {
  void options;
  return { saved: false, error: `表 ${String(sheetKey ?? '')} 当前不处于休眠状态，无法唤醒。` };
}

export async function wakeDormantColumn_ACU(
  sheetKey: string,
  hiddenName: string,
  options: { signal?: AbortSignal } = {},
): Promise<DormantWakeResult_ACU> {
  const requested = String(hiddenName ?? '').trim();
  if (!requested) return { saved: false, error: '未指定要唤醒的休眠列。' };
  const snapshot = getRuntimeTemplateSnapshot_ACU();
  if (!snapshot?.templateObj) {
    return { saved: false, error: '当前运行时模板不可用，无法唤醒休眠列。' };
  }
  const templateObj = deepClone(snapshot.templateObj) as Record<string, any>;
  const sheet = templateObj[sheetKey] as TableSheet | undefined;
  if (!sheet || typeof sheet !== 'object') {
    return { saved: false, error: `当前模板中不存在表 ${sheetKey}，无法唤醒其休眠列。` };
  }
  const rawHidden = sheet.sourceData?.hiddenPhysicalColumns;
  const hidden = Array.isArray(rawHidden) ? rawHidden.map((value) => String(value ?? '')) : [];
  const requestedLower = requested.toLowerCase();
  const remaining = hidden.filter((value) => value.trim().toLowerCase() !== requestedLower);
  if (remaining.length === hidden.length) {
    return { saved: false, error: `列「${requested}」不在表「${String(sheet.name ?? sheetKey)}」的休眠集中，无法唤醒。` };
  }
  if (!sheet.sourceData || typeof sheet.sourceData !== 'object') {
    return { saved: false, error: `表 ${sheetKey} 缺少 sourceData，休眠集状态异常。` };
  }
  if (remaining.length > 0) sheet.sourceData.hiddenPhysicalColumns = remaining;
  else delete sheet.sourceData.hiddenPhysicalColumns;

  const nextSnapshot = createTemplateSnapshot(templateObj);
  if (!nextSnapshot?.templateStr || !nextSnapshot.templateObj) {
    return { saved: false, error: '唤醒休眠列后的模板结构无效。' };
  }
  const applied = await applyChatSnapshot(nextSnapshot, {
    source: 'dormant_wake_column',
    presetName: resolveActiveTemplatePresetName_ACU({ fallbackToGlobal: true }),
    save: true,
    signal: options.signal,
  });
  if (!applied || applied.saved !== true) {
    return { saved: false, error: applied?.error || '唤醒休眠列失败。' };
  }
  return { saved: true };
}

// ── Template assistant prompt / prompt segments ─────────────────────────────

export function buildPseudoRoleTemplateAssistantPromptSegments_ACU(
  protocolVersion: 2 | 3 = 3,
): TemplateAssistantPromptSegment_ACU[] {
  void protocolVersion;
  return [
    {
      role: 'SYSTEM',
      pinned: true,
      content: [
        '你是 visualizer 内的模板改表助手。',
        '你只能输出一个被 <templateAssistantDraft> 和 </templateAssistantDraft> 包裹的 JSON 对象，不能输出解释文本。不要使用 <draft> 或任何其他标签名。',
        '严格使用 protocolVersion=3、mode="modify_current_template_incremental"、atomic=true。',
        '顶层 JSON 必须包含 protocolVersion、mode、requestId、baseFingerprint、atomic、selectedSheetKey、summary、warnings、operations。',
        'baseFingerprint 与 selectedSheetKey 必须原样复制输入数据中给出的值，不得自造。',
        '每个 operations[i] 必须使用 kind 字段表示操作名；禁止使用 op、type、operation、action 等别名。',
        '输入数据中 constraints 里的字段是给你看的约束说明，不是 draft 的字段，禁止出现在输出 JSON 里。',
      ].join('\n'),
      deletable: false,
    },
    {
      role: 'assistant',
      pinned: true,
      content: '收到，我将只输出合法的 draft JSON，不输出任何解释文本。',
      deletable: true,
    },
    {
      role: 'USER',
      pinned: true,
      content: [
        `以下是表格结构协议与规则，必须严格遵守：${TEMPLATE_ASSISTANT_PLACEHOLDER_PROTOCOL_ACU}；语法参考文档：${TEMPLATE_ASSISTANT_REFERENCE_DOCS_PLACEHOLDER_ACU}`,
        '操作白名单（只允许以下 9 种 kind，禁止其他）：sheet_create、sheet_delete、sheet_rename、sheet_update、column_add、column_rename、column_drop、prompt_update、global_injection_update。',
        'sheet_create 必须提供 name 与至少一个 headers 项；不要编造不存在的 sheetKey 与列名。',
        '涉及未知表/未知列/删除/row_id 修改时，不猜测；返回 warnings 说明 + operations=[]。',
        '需求信息不足仍必须返回合法 draft：summary 简述原因、warnings 写明原因、operations 输出空数组；不要输出追问文本。',
      ].join('\n'),
      deletable: true,
    },
    {
      role: 'assistant',
      pinned: true,
      content: '收到，我已阅读协议约束与语法文档，将严格在协议范围内生成操作。',
      deletable: true,
    },
    {
      role: 'USER',
      pinned: true,
      content: `以下是被选中的当前表结构：${TEMPLATE_ASSISTANT_PLACEHOLDER_CURRENT_SHEET_ACU}`,
      deletable: true,
    },
    {
      role: 'assistant',
      pinned: true,
      content: '收到，我将以该表作为当前锚点。',
      deletable: true,
    },
    {
      role: 'USER',
      pinned: true,
      content: `以下是全局表格结构：${TEMPLATE_ASSISTANT_PLACEHOLDER_ALL_SHEETS_ACU}`,
      deletable: true,
    },
    {
      role: 'assistant',
      pinned: true,
      content: '收到，我已了解全部表结构。',
      deletable: true,
    },
    {
      role: 'USER',
      pinned: true,
      content: `用户需求：${TEMPLATE_ASSISTANT_PLACEHOLDER_USER_REQUEST_ACU}`,
      deletable: true,
    },
    {
      role: 'assistant',
      pinned: true,
      content: '好的，我将立即输出 draft 标签包裹的合法 JSON：',
      deletable: true,
    },
  ];
}

function normalizeAssistantPromptRole(raw: unknown): string {
  const role = String(raw || 'SYSTEM').trim();
  if (role === 'assistant') return 'assistant';
  if (role.toUpperCase() === 'SYSTEM') return 'SYSTEM';
  if (role.toUpperCase() === 'USER') return 'USER';
  if (role.toUpperCase() === 'ASSISTANT') return 'assistant';
  return 'SYSTEM';
}

function normalizeAssistantPromptSegments(input: unknown): TemplateAssistantPromptSegment_ACU[] {
  if (!Array.isArray(input)) return [];
  return input
    .map((item: any) => ({
      role: normalizeAssistantPromptRole(item?.role),
      content: String(item?.content ?? ''),
      deletable: item?.deletable !== false,
      pinned: item?.pinned === true,
    }))
    .filter((segment) => !!segment.content.trim());
}

function classifyLegacyV2ProtocolSegment(segment: TemplateAssistantPromptSegment_ACU | null | undefined): 'core' | 'envelope' | 'whitelist' | null {
  const text = String(segment?.content ?? '');
  if (text.includes('[ACU 改表助手核心协议]') && text.includes('patch_sheet_')) return 'core';
  if (text.includes('protocolVersion=2') || text.includes('modify_current_template_incremental')) return 'envelope';
  if (text.includes('操作白名单') && text.includes('add_sheet') && text.includes('patch_sheet_')) return 'whitelist';
  return null;
}

function buildCoreProtocolCardV3_ACU(): string {
  return [
    '[ACU 改表助手核心协议]',
    '【v3 操作协议】只输出 <templateAssistantDraft> JSON，operations 使用 kind 字段：',
    'kind 仅允许 sheet_create、sheet_delete、sheet_rename、sheet_update、column_add、column_rename、column_drop、prompt_update、global_injection_update。',
    '不要修改 row_id；不要编造输入中不存在的 sheetKey 或列名；不要输出解释文本。',
    '需求信息不足时返回合法 draft：summary 说明、warnings 写明、operations=[]。',
  ].join('\n');
}

export function migrateLegacyV2ProtocolSegments_ACU(
  segments: TemplateAssistantPromptSegment_ACU[],
): TemplateAssistantPromptSegment_ACU[] {
  if (!Array.isArray(segments) || segments.length === 0) return segments;
  if (!segments.some((segment) => classifyLegacyV2ProtocolSegment(segment) !== null)) return segments;
  const v3Cards = buildPseudoRoleTemplateAssistantPromptSegments_ACU(3);
  const replacementByKind: Record<'core' | 'envelope' | 'whitelist', string> = {
    envelope: String(v3Cards[0]?.content || ''),
    whitelist: String(v3Cards[2]?.content || ''),
    core: buildCoreProtocolCardV3_ACU(),
  };
  const replaced = { core: false, envelope: false, whitelist: false };
  const out: TemplateAssistantPromptSegment_ACU[] = [];
  for (const segment of segments) {
    const kind = classifyLegacyV2ProtocolSegment(segment);
    if (!kind) {
      out.push(segment);
      continue;
    }
    if (replaced[kind]) continue;
    replaced[kind] = true;
    out.push({ ...segment, content: replacementByKind[kind] });
  }
  return out;
}

export function setTemplateAssistantPrompt_ACU(
  segments: TemplateAssistantPromptSegment_ACU[],
): { ok: boolean; message?: string } {
  const normalized = migrateLegacyV2ProtocolSegments_ACU(normalizeAssistantPromptSegments(segments));
  const result = updateSettingsFields(['templateAssistantPromptSegments'], (settings) => {
    settings.templateAssistantPromptSegments = normalized.map((segment) => ({
      role: segment.role,
      content: segment.content,
      deletable: segment.deletable !== false,
      ...(segment.pinned === true ? { pinned: true } : {}),
    })) as PromptSegmentConfig[];
  });
  if (!result.ok) return { ok: false, message: result.message || '提示词保存失败。' };
  return { ok: true };
}

// ── Template assistant fingerprint / session ────────────────────────────────

function lenientFingerprint(tempData: Record<string, any>): string {
  const normalized: Record<string, any> = isPlainObject(tempData) ? (tempData as Record<string, any>) : {};
  const sheetKeys = Object.keys(normalized)
    .filter((key) => key.startsWith('sheet_') && normalized[key] && typeof normalized[key] === 'object')
    .sort((left, right) => {
      const lo = orderValueOf(normalized, left);
      const ro = orderValueOf(normalized, right);
      if (lo !== ro) return lo - ro;
      return left.localeCompare(right);
    });
  const snapshot = {
    globalInjectionConfig: ensureGlobalInjectionConfig(normalized.mate?.globalInjectionConfig),
    sheets: sheetKeys.map((sheetKey) => {
      const sheet = normalized[sheetKey] || {};
      const updateConfig: Record<string, unknown> = isPlainObject(sheet.updateConfig)
        ? { ...(sheet.updateConfig as Record<string, unknown>) }
        : {};
      delete updateConfig.groupId;
      return {
        sheetKey,
        uid: sheet.uid ?? '',
        name: sheet.name ?? '',
        orderNo: sheet.orderNo ?? null,
        content: Array.isArray(sheet.content) ? sheet.content : [],
        seedRows: Array.isArray(sheet.seedRows) ? sheet.seedRows : [],
        sourceData: isPlainObject(sheet.sourceData) ? sheet.sourceData : {},
        updateConfig,
        exportConfig: isPlainObject(sheet.exportConfig) ? sheet.exportConfig : {},
      };
    }),
  };
  return `acu-struct:${sha256Hex(stableStringify(snapshot))}`;
}

export function buildTemplateAssistantFingerprint_ACU(tempData: Record<string, any>): string {
  try {
    const normalized = normalizeTemplateForSave(tempData);
    return computeTemplateFingerprint(normalized);
  } catch {
    return lenientFingerprint(tempData);
  }
}

export function hasTemplateAssistantApplicableDraft_ACU(draft: any): boolean {
  if (!draft || typeof draft !== 'object') return false;
  if (Array.isArray(draft.operations)) return draft.operations.length > 0;
  if (draft.protocolVersion === 3) {
    const action = String(draft?.result?.action || '');
    return action === 'replace' || action === 'create' || action === 'delete';
  }
  return false;
}

export function getTemplateAssistantApplyBaselineFingerprint_ACU(
  result: TemplateAssistantSessionResult_ACU | null | undefined,
): string {
  const original = String(result?.originalBaseFingerprint || '').trim();
  if (original) return original;
  if (Array.isArray(result?.rounds) || !!result?.session) return '';
  return String(result?.draft?.baseFingerprint || '').trim();
}

export function createTemplateAssistantSessionGuard_ACU(): TemplateAssistantSessionGuardController_ACU {
  let version = 0;
  let cancelled = false;
  let abortController: AbortController | null = null;
  return {
    createRunGuard() {
      const capturedVersion = version;
      return {
        isCancelled: () => cancelled,
        isStale: () => !cancelled && capturedVersion !== version,
        get signal() {
          return abortController?.signal ?? null;
        },
      };
    },
    invalidate() {
      version += 1;
      abortController?.abort();
      abortController = null;
    },
    cancel() {
      cancelled = true;
      version += 1;
      abortController?.abort();
      abortController = null;
    },
    reset() {
      cancelled = false;
      version += 1;
      abortController = null;
    },
    getSignal() {
      if (!abortController) abortController = new AbortController();
      return abortController.signal;
    },
  };
}

let assistantAiClient: AiClient | null = null;

function getAssistantAiClient(): AiClient {
  if (!assistantAiClient) {
    assistantAiClient = new AiClient({ getSettings: () => resolveSettings() as any });
  }
  return assistantAiClient;
}

function normalizeSessionInteger(value: unknown, fallback: number, max: number): number {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return fallback;
  return Math.max(0, Math.min(max, Math.floor(numeric)));
}

function resolveAssistantAiPreset(input: TemplateAssistantSessionRunInput_ACU): string {
  let effective = String(input.tableApiPreset || '').trim();
  if (effective) return effective;
  const settings = resolveSettings();
  effective = String(settings.tableApiPreset || '').trim();
  const persistedName = input.currentSheetKey
    ? String((input.templateBaseData || {})[input.currentSheetKey]?.name ?? '').trim()
    : '';
  const currentSheet = input.currentSheetKey ? input.tempData?.[input.currentSheetKey] : null;
  const tableName = persistedName || String(currentSheet?.name || '').trim();
  if (tableName) {
    const overrides = settings.tableApiPresetOverridesByName;
    if (overrides && typeof overrides === 'object' && typeof overrides[tableName] === 'string' && overrides[tableName].trim()) {
      effective = overrides[tableName].trim();
    }
  }
  return effective;
}

function buildAssistantPlaceholderValueMap(
  input: TemplateAssistantSessionRunInput_ACU,
  baseFingerprint: string,
): Record<string, string> {
  const tempData = input.tempData || {};
  const keys = getSortedSheetKeys_ACU(tempData, { ignoreChatGuide: true });
  const sheetSnapshot = (sheetKey: string | null) => {
    if (!sheetKey) return null;
    const sheet = tempData[sheetKey];
    if (!sheet || typeof sheet !== 'object') return null;
    return {
      sheetKey,
      name: String(sheet.name || ''),
      headers: Array.isArray(sheet.content?.[0]) ? sheet.content[0].slice(1).map((cell: unknown) => String(cell ?? '')) : [],
      content: Array.isArray(sheet.content) ? sheet.content : [],
      sourceData: sheet.sourceData ?? {},
      updateConfig: sheet.updateConfig ?? {},
      exportConfig: sheet.exportConfig ?? {},
    };
  };
  const allSheets = keys.map((sheetKey) => ({
    sheetKey,
    name: String(tempData[sheetKey]?.name || ''),
    headers: Array.isArray(tempData[sheetKey]?.content?.[0])
      ? tempData[sheetKey].content[0].slice(1).map((cell: unknown) => String(cell ?? ''))
      : [],
    rowCount: Math.max(0, (Array.isArray(tempData[sheetKey]?.content) ? tempData[sheetKey].content.length : 0) - 1),
  }));
  const constraints = {
    protocolVersion: 3,
    operationKindWhitelist: [
      'sheet_create',
      'sheet_delete',
      'sheet_rename',
      'sheet_update',
      'column_add',
      'column_rename',
      'column_drop',
      'prompt_update',
      'global_injection_update',
    ],
    forbidRowIdModification: true,
  };
  return {
    [TEMPLATE_ASSISTANT_PLACEHOLDER_USER_REQUEST_ACU]: String(input.userRequest || '').trim(),
    [TEMPLATE_ASSISTANT_PLACEHOLDER_CURRENT_SHEET_ACU]: JSON.stringify({
      selectedSheetKey: input.currentSheetKey || '',
      selectedSheet: sheetSnapshot(input.currentSheetKey),
    }),
    [TEMPLATE_ASSISTANT_PLACEHOLDER_ALL_SHEETS_ACU]: JSON.stringify({
      sheetCount: allSheets.length,
      allSheets,
      globalInjectionConfig: ensureGlobalInjectionConfig(tempData.mate?.globalInjectionConfig),
    }),
    [TEMPLATE_ASSISTANT_PLACEHOLDER_PROTOCOL_ACU]: JSON.stringify({ baseFingerprint, constraints }),
    [TEMPLATE_ASSISTANT_REFERENCE_DOCS_PLACEHOLDER_ACU]: [
      '草稿格式：<templateAssistantDraft>{"protocolVersion":3,"baseFingerprint":"...","summary":"...","warnings":[],"operations":[{"kind":"...",...}]}</templateAssistantDraft>',
    ].join('\n'),
  };
}

function applyPromptPlaceholders(content: string, valueMap: Record<string, string>): string {
  return String(content || '').replace(
    TEMPLATE_ASSISTANT_PLACEHOLDER_PATTERN_ACU,
    (matched) => (Object.prototype.hasOwnProperty.call(valueMap, matched) ? valueMap[matched] : matched),
  );
}

function mapPromptRoleToChatRole(role: unknown): ChatMessageRole {
  const normalized = String(role || '').trim().toLowerCase();
  if (normalized === 'assistant') return 'assistant';
  if (normalized === 'system') return 'system';
  if (normalized === 'tool') return 'tool';
  return 'user';
}

function buildPriorTurnMessages(priorTurns: unknown): ChatCompletionMessage[] {
  if (!Array.isArray(priorTurns)) return [];
  const out: ChatCompletionMessage[] = [];
  for (const turn of priorTurns) {
    const user = String((turn as any)?.user ?? '').trim();
    const assistant = String((turn as any)?.assistant ?? '').trim();
    if (user) out.push({ role: 'user', content: user });
    if (assistant) out.push({ role: 'assistant', content: assistant });
  }
  return out;
}

function resolveAssistantRequestMessages(
  baseMessages: ChatCompletionMessage[],
  input: TemplateAssistantSessionRunInput_ACU,
  baseFingerprint: string,
): ChatCompletionMessage[] {
  const priorMessages = buildPriorTurnMessages(input.priorTurns);
  const segments = normalizeAssistantPromptSegments(resolveSettings().templateAssistantPromptSegments);
  if (segments.length === 0) {
    if (priorMessages.length === 0) return baseMessages;
    const firstContentIndex = baseMessages.findIndex((message) => String(message.role).toLowerCase() !== 'system');
    if (firstContentIndex < 0) return [...baseMessages, ...priorMessages];
    return [
      ...baseMessages.slice(0, firstContentIndex),
      ...priorMessages,
      ...baseMessages.slice(firstContentIndex),
    ];
  }
  const migrated = migrateLegacyV2ProtocolSegments_ACU(segments);
  const valueMap = buildAssistantPlaceholderValueMap(input, baseFingerprint);
  const resolvedSegments: ChatCompletionMessage[] = migrated
    .map((segment) => ({
      role: mapPromptRoleToChatRole(segment.role),
      content: applyPromptPlaceholders(segment.content, valueMap),
    }))
    .filter((message) => message.content.trim());
  const nonSystem = baseMessages.filter((message) => String(message.role).toLowerCase() !== 'system');
  return [...resolvedSegments, ...priorMessages, ...nonSystem];
}

function createEmptyAssistantDiff(): Record<string, any> {
  return {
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
    globalInjectionChanged: false,
  };
}

function buildAssistantCompileResult(
  preview: TemplateAssistantPreview,
  baseline: TableDatabase,
  currentSheetKey: string,
): Record<string, any> {
  const baselineKeys = new Set(getTableSheets(baseline).map((entry) => entry.sheetKey));
  const candidateKeys = new Set(getTableSheets(preview.candidate).map((entry) => entry.sheetKey));
  const deletedSheetKeys = Array.from(baselineKeys).filter((key) => !candidateKeys.has(key));
  const orderedSheetKeys = getSortedSheetKeys_ACU(preview.candidate, { ignoreChatGuide: true });
  return {
    candidateData: deepClone(preview.candidate),
    orderedSheetKeys,
    deletedSheetKeys,
    lockChanges: [],
    focusSheetKey: currentSheetKey || orderedSheetKeys[0] || null,
    diff: preview.diff,
    highRiskItems: preview.highRiskItems,
  };
}

function buildNoopAssistantResult(
  baselineFingerprint: string,
  currentSheetKey: string,
  tempData: Record<string, any>,
  failure: TemplateAssistantFailureInfo_ACU | null,
  stopReason: TemplateAssistantSessionMeta_ACU['stopReason'],
  attempts: number,
  maxRepairRetries: number,
  lastErrorMessage: string,
  messages: Array<{ role: string; content: string }>,
): TemplateAssistantSessionResult_ACU {
  const draft = {
    protocolVersion: 3,
    mode: 'modify_current_template_incremental',
    requestId: 'template-assistant-noop',
    baseFingerprint: baselineFingerprint,
    atomic: true,
    selectedSheetKey: currentSheetKey,
    summary: '',
    warnings: failure ? [failure.message] : [],
    operations: [] as any[],
  };
  const orderedSheetKeys = getSortedSheetKeys_ACU(tempData, { ignoreChatGuide: true });
  const compileResult = {
    candidateData: deepClone(isPlainObject(tempData) ? tempData : {}),
    orderedSheetKeys,
    deletedSheetKeys: [] as string[],
    lockChanges: [] as any[],
    focusSheetKey: currentSheetKey || orderedSheetKeys[0] || null,
    diff: createEmptyAssistantDiff(),
    highRiskItems: [] as any[],
  };
  return {
    draft,
    aiRawText: failure?.rawText || '',
    messages,
    compileResult,
    originalBaseFingerprint: baselineFingerprint,
    rounds: [],
    session: {
      originalBaseFingerprint: baselineFingerprint,
      finalWorkingFingerprint: baselineFingerprint,
      stopReason,
      lastFailure: failure,
      roundsExecuted: 0,
      maxRounds: 1,
      repairRetriesUsed: Math.max(0, attempts - 1),
      maxRepairRetries,
      lastErrorMessage,
    },
  };
}

function mapAssistantFailureKind(error: TemplateAssistantError): TemplateAssistantFailureKind_ACU {
  if (error.code === 'draft_parse_error') return 'parse';
  if (error.code === 'draft_validation_error' || error.code === 'compile_error' || error.code === 'invalid_template') return 'validate';
  if (error.code === 'fingerprint_mismatch') return 'fingerprint';
  if (error.code === 'payload_too_large') return 'context_budget';
  return 'unknown';
}

export async function runTemplateAssistantSession_ACU(
  input: TemplateAssistantSessionRunInput_ACU,
): Promise<TemplateAssistantSessionResult_ACU> {
  const tempData = isPlainObject(input?.tempData) ? input.tempData : {};
  const currentSheetKey = String(input?.currentSheetKey || '').trim();
  const userRequest = String(input?.userRequest || '').trim();
  if (!userRequest) throw new Error('请输入改表需求');
  if (!currentSheetKey) throw new Error('请先选中一个表后再使用 AI 改表助手');

  const guard = input.guard || null;
  const assertActive = (): void => {
    if (guard?.isCancelled?.()) throw new TemplateAssistantSessionStoppedError_ACU('cancelled');
    if (guard?.isStale?.()) throw new TemplateAssistantSessionStoppedError_ACU('stale');
    if (guard?.signal?.aborted) throw new TemplateAssistantSessionStoppedError_ACU('cancelled');
  };
  assertActive();

  const maxRepairRetries = normalizeSessionInteger(
    input.maxRepairRetries,
    DEFAULT_TEMPLATE_ASSISTANT_REPAIR_RETRIES,
    3,
  );
  let baseline: TableDatabase;
  try {
    baseline = normalizeTemplateForSave(tempData);
  } catch (error) {
    const message = error instanceof Error ? error.message : '模板结构无效。';
    return buildNoopAssistantResult(
      lenientFingerprint(tempData),
      currentSheetKey,
      tempData,
      { kind: 'validate', message },
      'repair_retry_capped',
      1,
      maxRepairRetries,
      message,
      [],
    );
  }
  const baselineFingerprint = buildTemplateAssistantFingerprint_ACU(baseline);

  let callCount = 0;
  let lastRawText = '';
  let lastMessages: ChatCompletionMessage[] = [];
  let fallbackRawText = '';
  const aiPort = {
    complete: async (request: AiCompletionRequest) => {
      assertActive();
      callCount += 1;
      const messages = resolveAssistantRequestMessages(
        request.messages as ChatCompletionMessage[],
        { ...input, tempData, currentSheetKey, userRequest },
        baselineFingerprint,
      );
      lastMessages = messages;
      try {
        const response = await getAssistantAiClient().complete(
          { ...request, messages },
          { needsJsonFormat: true },
        );
        const text = typeof response.text === 'string' ? response.text : '';
        lastRawText = text;
        fallbackRawText = text;
        return response;
      } catch (error) {
        assertActive();
        throw error;
      }
    },
  };

  const effectivePreset = resolveAssistantAiPreset({ ...input, tempData, currentSheetKey, userRequest });
  const service = new TemplateAssistantService({ ai: aiPort, maxRepairRetries });
  let preview: TemplateAssistantPreview;
  try {
    preview = await service.preview({
      instruction: userRequest,
      template: baseline,
      selectedSheetKey: currentSheetKey,
      ...(effectivePreset ? { apiPresetName: effectivePreset } : {}),
      maxRepairRetries,
      signal: guard?.signal ?? null,
    });
    assertActive();
  } catch (error) {
    assertActive();
    if (error instanceof TemplateAssistantError) {
      const kind = mapAssistantFailureKind(error);
      const message = error.message || 'AI 改表助手执行失败。';
      const isEnvironment = /sqlite|wasm/i.test(message);
      const stopReason: TemplateAssistantSessionMeta_ACU['stopReason'] = error.code === 'payload_too_large'
        ? 'context_budget_failure'
        : isEnvironment
          ? 'environment_failure'
          : 'repair_retry_capped';
      const failure: TemplateAssistantFailureInfo_ACU = {
        kind: isEnvironment ? 'environment' : kind,
        message,
        ...(fallbackRawText ? { rawText: fallbackRawText } : {}),
      };
      return buildNoopAssistantResult(
        baselineFingerprint,
        currentSheetKey,
        tempData,
        failure,
        stopReason,
        callCount || 1,
        maxRepairRetries,
        message,
        lastMessages,
      );
    }
    if (error instanceof TemplateAssistantSessionStoppedError_ACU) throw error;
    const message = error instanceof Error ? error.message : 'AI 改表助手执行失败。';
    return buildNoopAssistantResult(
      baselineFingerprint,
      currentSheetKey,
      tempData,
      { kind: 'unknown', message, ...(fallbackRawText ? { rawText: fallbackRawText } : {}) },
      'repair_retry_capped',
      callCount || 1,
      maxRepairRetries,
      message,
      lastMessages,
    );
  }

  const requestId = `template-assistant-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const finalDraft = {
    ...preview.draft,
    requestId,
    selectedSheetKey: currentSheetKey,
    mode: 'modify_current_template_incremental',
    atomic: true,
  };
  const compileResult = buildAssistantCompileResult(preview, baseline, currentSheetKey);
  const workingFingerprint = buildTemplateAssistantFingerprint_ACU(compileResult.candidateData || tempData);
  const round: TemplateAssistantSessionRound_ACU = {
    round: 1,
    userRequest,
    draft: finalDraft,
    aiRawText: lastRawText,
    messages: lastMessages.map((message) => ({ role: String(message.role), content: String(message.content) })),
    perRoundCompileResult: compileResult,
    workingFingerprint,
  };
  const rounds: TemplateAssistantSessionRound_ACU[] = [round];
  if (typeof input.onRoundComplete === 'function') {
    try {
      input.onRoundComplete({
        round: deepClone(round),
        rounds: deepClone(rounds),
        maxRounds: 1,
      });
    } catch (error) {
      logWarn('[TemplateBridge] onRoundComplete 回调执行失败:', error);
    }
  }
  assertActive();

  const applicable = hasTemplateAssistantApplicableDraft_ACU(finalDraft);
  const stopReason: TemplateAssistantSessionMeta_ACU['stopReason'] = applicable ? 'success' : 'empty_operations';
  return {
    draft: finalDraft,
    aiRawText: lastRawText,
    messages: lastRoundMessages(rounds),
    compileResult,
    originalBaseFingerprint: baselineFingerprint,
    rounds,
    session: {
      originalBaseFingerprint: baselineFingerprint,
      finalWorkingFingerprint: workingFingerprint,
      stopReason,
      lastFailure: null,
      roundsExecuted: 1,
      maxRounds: 1,
      repairRetriesUsed: Math.max(0, callCount - 1),
      maxRepairRetries,
      lastErrorMessage: '',
    },
  };
}

function lastRoundMessages(rounds: TemplateAssistantSessionRound_ACU[]): Array<{ role: string; content: string }> {
  const last = rounds[rounds.length - 1];
  return last ? [...last.messages] : [];
}

