/**
 * UI bridge for runtime state, settings, API presets, locks and lifecycle
 * events. Adapts the legacy presentation-v2/v3 signatures onto the vNext
 * runtime/settings/data modules; no Vue, Pinia or framework dependencies.
 */

import { CHAT_IDENTITY_FALLBACK } from '../../core/constants';
import {
  createDefaultDecisionRecallSettings,
  isLocalRecallActive,
} from '../../core/defaults/decision';
import { createDefaultCharCardPrompt } from '../../core/defaults/fill-prompt';
import {
  createDefaultSettings,
  createDefaultVectorMemoryConfig,
  createDefaultWorldbookConfig,
} from '../../core/defaults/settings';
import { createDefaultTemplate, DEFAULT_TEMPLATE_PRESET } from '../../core/defaults/templates';
import { isHostContextReady } from '../../core/host';
import type {
  ApiConfig,
  ApiMode,
  ApiPromptPostProcessing,
  ApiSendChannel,
  CustomApiFormat,
  DecisionRecallSettings,
  ExtraPromptsConfig,
  ReasoningEffort,
  UnbirthSettings,
  WorldbookConfig,
} from '../../core/types/settings';
import type { TableDatabase, TableSheet } from '../../core/types/table';
import { deepClone, isPlainObject, safeJsonParse, stableStringify } from '../../core/utils/json';
import { logWarn } from '../../core/utils/logger';
import { getActiveChatId, getChatArray, getChatScopedConfigContainer } from '../../data/storage/chat-history';
import {
  loadProfileSettings,
  persistSettingsToStorage,
  readProfileTemplate,
} from '../../data/storage/config-storage';
import {
  normalizeIsolationKey,
  resolveIsolationConfig,
  getCurrentCharacterScopeKey,
} from '../../data/storage/isolation-repo';
import { getActiveProfileCode } from '../../data/storage/profile-repo';
import { buildSheetMappings } from '../../data/sqlite/schema-mapper';
import { normalizeSqlStructure, resolveMappedSqlIdentifiers } from '../../data/sqlite/sql-normalizer';
import {
  DEFAULT_UNIQUE_SESSION_HEADER_NAME,
  deleteApiPreset as deleteApiPresetCore,
  ensureApiSettingsShape,
  isValidUniqueSessionHeaderName,
  normalizeApiConfig,
  normalizeApiSendChannel,
  normalizeContextLimitTokens,
  normalizeCustomApiFormat,
  normalizeMaxConcurrency,
  normalizePreset,
  normalizePromptPostProcessing,
  normalizeUniqueSessionHeaderName,
  resolveDisplayedActivePresetName,
  saveApiPreset as saveApiPresetCore,
  saveCurrentConfigAsPreset as saveCurrentConfigAsPresetCore,
  setActivePresetForChat,
  setDefaultApiPreset as setDefaultApiPresetCore,
} from '../ai/api-presets';
import { applyContextTagFilters, normalizeBoundaryRules } from '../optimization';
import { getRuntime, type UnbirthRuntime } from '../runtime';
import type { RuntimeSnapshot } from '../runtime/state-store';
import type { SaveSettingsResult, SettingsWriteResult } from '../runtime/settings-service';
import { replayFramesToFloorDetailed } from '../table/frame-replay';

// ─── Public compatibility types ─────────────────────────────────────────────

export type SaveSettingsResult_ACU = SaveSettingsResult;

export interface SettingsWriteResult_ACU {
  ok: boolean;
  code: 'ok' | 'invalid_input' | 'not_found' | 'save_failed' | 'settings_loading';
  changed: boolean;
  saveResult?: SaveSettingsResult_ACU;
  message?: string;
}

export type ApiPromptPostProcessingValue_ACU = ApiPromptPostProcessing;
export type ApiSendChannel_ACU = ApiSendChannel;
export type CustomApiFormat_ACU = CustomApiFormat;
export type ReasoningEffort_ACU = ReasoningEffort;
export type ApiPresetApiMode_ACU = ApiMode;

export const API_PROMPT_POST_PROCESSING_DEFAULT_ACU: ApiPromptPostProcessingValue_ACU = 'strict';
export const DEFAULT_UNIQUE_SESSION_HEADER_NAME_ACU = DEFAULT_UNIQUE_SESSION_HEADER_NAME;

export interface ApiPresetApiConfig_ACU extends ApiConfig {
  url: string;
  apiKey: string;
  model: string;
  max_tokens: number;
  maxTokens?: number;
  temperature: number;
  bodyParams: string;
  excludeBodyParams: string;
  requestHeaders: string;
  customApiFormat: CustomApiFormat;
  promptPostProcessing: ApiPromptPostProcessingValue_ACU;
  preserveMultipleSystem?: boolean;
  sendChannel?: ApiSendChannel;
  extraPrompts?: ExtraPromptsConfig;
  contextLimitTokens?: number;
  maxConcurrency?: number;
  streamingEnabled?: boolean;
  reasoningEffort?: ReasoningEffort;
  uniqueSessionHeaderEnabled?: boolean;
  uniqueSessionHeaderName?: string;
}

export interface ApiPreset_ACU {
  name: string;
  apiMode: ApiPresetApiMode_ACU;
  apiConfig: ApiPresetApiConfig_ACU;
  nonPrefillSupport?: boolean;
  publicServiceMode?: boolean;
  jsonFormatOutput?: boolean;
}

export interface ApiPresetBinding_ACU {
  presetName: string;
  updatedAt: number;
}

export interface ApiPresetWriteResult_ACU {
  ok: boolean;
  code: 'ok' | 'invalid_input' | 'not_found' | 'save_failed' | 'settings_loading';
  changed: boolean;
  value?: unknown;
  saveResult?: SaveSettingsResult_ACU;
  message?: string;
}

export type PresetRefTarget_ACU = 'table' | 'plot' | 'plot_task' | 'optimization' | 'vector_keyword';

export interface PresetRefWriteResult_ACU extends SettingsWriteResult_ACU {}

export type UpdateNumberSettingKey_ACU =
  | 'autoUpdateThreshold'
  | 'autoUpdateFrequency'
  | 'autoUpdateTokenThreshold'
  | 'tableFillMinResponseLength'
  | 'updateBatchSize'
  | 'maxConcurrentGroups'
  | 'skipUpdateFloors'
  | 'retainRecentLayers'
  | 'importSplitSize'
  | 'tableMaxRetries';

export interface ReadQueryResolveResult_ACU {
  sql: string;
  tableRebindCount: number;
  columnRebindCount: number;
  tableConflicts?: string[];
  columnConflicts?: string[];
  conflicts?: string[];
}

// ─── Runtime attachment & live bindings ─────────────────────────────────────

export let coreApisAreReady_ACU = false;
export let currentChatFileIdentifier_ACU = 'unknown_chat_init';
export let currentJsonTableData_ACU: Record<string, any> | null = null;
export let isAutoUpdatingCard_ACU = false;
export let wasStoppedByUser_ACU = false;
export let manualExtraHint_ACU = '';
export let pendingFinalGenerationGreenlights_ACU: any[] = [];

let activeRuntime: UnbirthRuntime | null = null;
let activeSettings: UnbirthSettings | null = null;
let fallbackSettings: (UnbirthSettings & Record<string, any>) | null = null;
let lastRuntimeIsUpdating = false;
let runtimeUnsubscribers: Array<() => void> = [];

function resolveRuntime(): UnbirthRuntime | null {
  const runtime = getRuntime();
  if (runtime && runtime !== activeRuntime) attachRuntime(runtime);
  return runtime;
}

function detachRuntime(): void {
  for (const unsubscribe of runtimeUnsubscribers.splice(0)) {
    try {
      unsubscribe();
    } catch {
      // Listener teardown is best-effort.
    }
  }
  activeRuntime = null;
}

function attachRuntime(runtime: UnbirthRuntime): void {
  detachRuntime();
  activeRuntime = runtime;
  try {
    activeSettings = runtime.settings.getSettings();
  } catch {
    activeSettings = null;
  }
  try {
    runtimeUnsubscribers.push(runtime.store.subscribe((state) => {
      applyRuntimeState(state);
    }));
    runtimeUnsubscribers.push(runtime.onRuntimeEvent((event) => {
      if (event.type === 'chat-changed') {
        abortOnChatMutation_ACU();
      } else if (event.type === 'chat-rebuild-settled') {
        const current = getRuntime();
        if (current === runtime) applyRuntimeState(runtime.store.getState());
        notifyChatRebuildSettled();
      }
    }));
    runtimeUnsubscribers.push(runtime.settings.subscribe((settings) => {
      activeSettings = settings;
    }));
  } catch (error) {
    logWarn('[RuntimeSettingsBridge] 订阅运行时事件失败:', error);
  }
  lastRuntimeIsUpdating = false;
  applyRuntimeState(runtime.store.getState());
}

function resolveChatIdentifier(stateChatId?: string): string {
  const live = getActiveChatId();
  if (live) return live;
  const fromState = String(stateChatId ?? '').trim();
  if (fromState) return fromState;
  return '';
}

function applyRuntimeState(state: RuntimeSnapshot): void {
  currentChatFileIdentifier_ACU = resolveChatIdentifier(state.currentChatId);
  currentJsonTableData_ACU = (state.currentDb as Record<string, any> | null) ?? null;
  coreApisAreReady_ACU = true;
  const nextUpdating = state.isUpdating === true;
  const ended = lastRuntimeIsUpdating && !nextUpdating;
  lastRuntimeIsUpdating = nextUpdating;
  if (ended) notifyTableFillRunEnded();
}

function loadFallbackSettings(): UnbirthSettings & Record<string, any> {
  if (!fallbackSettings) {
    try {
      fallbackSettings = loadProfileSettings(getActiveProfileCode(), createDefaultSettings()) as UnbirthSettings & Record<string, any>;
    } catch {
      fallbackSettings = createDefaultSettings() as UnbirthSettings & Record<string, any>;
    }
  }
  return fallbackSettings;
}

function resolveLiveSettings(): UnbirthSettings & Record<string, any> {
  const runtime = resolveRuntime();
  if (runtime) {
    try {
      const settings = runtime.settings.getSettings();
      if (activeSettings !== settings) activeSettings = settings;
      return settings as UnbirthSettings & Record<string, any>;
    } catch (error) {
      logWarn('[RuntimeSettingsBridge] 读取运行时设置失败，回退到档案设置:', error);
    }
  }
  if (!coreApisAreReady_ACU) {
    try {
      coreApisAreReady_ACU = isHostContextReady();
    } catch {
      // Host readiness is informational only.
    }
  }
  return loadFallbackSettings();
}

const settingsProxy = new Proxy({} as UnbirthSettings & Record<string, any>, {
  get(_target, prop) {
    return Reflect.get(resolveLiveSettings(), prop, resolveLiveSettings());
  },
  set(_target, prop, value) {
    return Reflect.set(resolveLiveSettings(), prop, value, resolveLiveSettings());
  },
  has(_target, prop) {
    return Reflect.has(resolveLiveSettings(), prop);
  },
  deleteProperty(_target, prop) {
    return Reflect.deleteProperty(resolveLiveSettings(), prop);
  },
  ownKeys() {
    return Reflect.ownKeys(resolveLiveSettings());
  },
  getOwnPropertyDescriptor(_target, prop) {
    const descriptor = Reflect.getOwnPropertyDescriptor(resolveLiveSettings(), prop);
    return descriptor ? { ...descriptor, configurable: true } : undefined;
  },
  defineProperty(_target, prop, descriptor) {
    return Reflect.defineProperty(resolveLiveSettings(), prop, descriptor);
  },
});

/**
 * Legacy UI callers mutate partial sub-objects on `settings_ACU` directly
 * (e.g. `settings_ACU.plotSettings = {}` before `saveSettings_ACU()`), so every
 * field is exposed loosely while the key set stays discoverable.
 */
export type LooseSettings_ACU = { [K in keyof UnbirthSettings]: any } & Record<string, any>;

export const settings_ACU: LooseSettings_ACU = settingsProxy;

// ─── Chat / scope helpers ───────────────────────────────────────────────────

export function getCurrentIsolationKey_ACU(): string {
  return resolveIsolationConfig(resolveLiveSettings()).key;
}

export function getCurrentChatKey_ACU(): string {
  const runtime = resolveRuntime();
  if (runtime) applyRuntimeState(runtime.store.getState());
  else {
    const live = getActiveChatId();
    if (live) currentChatFileIdentifier_ACU = live;
  }
  const raw = String(currentChatFileIdentifier_ACU || '').trim();
  return raw || 'unknown_chat';
}

export function getCurrentTableDisplayData_ACU(): Record<string, any> | null {
  if (hasRuntimeTableData_ACU()) return currentJsonTableData_ACU;
  const template = resolveActiveTemplateSnapshot();
  if (!template) return null;
  const cloned = deepClone(template) as Record<string, any>;
  for (const key of Object.keys(cloned)) {
    if (!key.startsWith('sheet_')) continue;
    const sheet = cloned[key];
    if (!sheet || typeof sheet !== 'object') continue;
    delete sheet.seedRows;
    if (Array.isArray(sheet.content) && sheet.content.length > 0) {
      sheet.content = [sheet.content[0]];
    }
  }
  return Object.keys(cloned).some((key) => key.startsWith('sheet_')) ? cloned : null;
}

export function hasRuntimeTableData_ACU(): boolean {
  const data = currentJsonTableData_ACU;
  return !!(
    data
    && typeof data === 'object'
    && Object.keys(data).some((key) => key.startsWith('sheet_'))
  );
}

export function _set_currentJsonTableData_ACU(value: any): void {
  const next = value && typeof value === 'object' ? (value as Record<string, any>) : null;
  currentJsonTableData_ACU = next;
  const runtime = resolveRuntime();
  if (!runtime) return;
  try {
    runtime.store.setState({ currentDb: next as TableDatabase | null });
  } catch (error) {
    logWarn('[RuntimeSettingsBridge] 同步运行时表格数据失败:', error);
  }
}

export function getCurrentWorldbookConfig_ACU(): WorldbookConfig & Record<string, any> {
  const settings = resolveLiveSettings();
  if (!isPlainObject(settings.characterSettings)) settings.characterSettings = {};
  const characterSettings = settings.characterSettings as Record<string, any>;
  const scopeKey = getCurrentCharacterScopeKey();
  if (!isPlainObject(characterSettings[scopeKey])) {
    characterSettings[scopeKey] = { worldbookConfig: createDefaultWorldbookConfig() };
  }
  const entry = characterSettings[scopeKey] as Record<string, any>;
  const defaults = createDefaultWorldbookConfig();
  const existing = isPlainObject(entry.worldbookConfig) ? entry.worldbookConfig as Record<string, any> : {};
  const merged: Record<string, any> = { ...defaults, ...existing };
  merged.source = merged.source === 'manual' || merged.source === 'active' ? merged.source : 'character';
  merged.manualSelection = Array.isArray(merged.manualSelection) ? merged.manualSelection : [];
  merged.enabledEntries = isPlainObject(merged.enabledEntries) ? merged.enabledEntries : {};
  merged.injectionTarget = typeof merged.injectionTarget === 'string' && merged.injectionTarget.trim()
    ? merged.injectionTarget.trim()
    : 'character';
  merged.zeroTkOccupyMode = true;
  merged.outlineEntryEnabled = false;
  merged.summaryVectorIndexModeEnabled = settings.summaryVectorIndexModeDefault === true
    && !isLocalRecallActive(settings.decisionRecallSettings as any);
  entry.worldbookConfig = merged;
  return merged as WorldbookConfig & Record<string, any>;
}

function resolveActiveTemplateSnapshot(): TableDatabase | null {
  const runtime = resolveRuntime();
  if (runtime) {
    try {
      const template = runtime.getTableTemplate?.({ scope: 'chat' }) ?? null;
      if (template) return template as TableDatabase;
    } catch (error) {
      logWarn('[RuntimeSettingsBridge] 读取当前模板失败:', error);
    }
  }
  try {
    const raw = readProfileTemplate(getActiveProfileCode());
    if (raw) {
      const parsed = safeJsonParse<Record<string, any>>(raw, null);
      if (parsed && typeof parsed === 'object') return parsed as unknown as TableDatabase;
    }
  } catch {
    // Fall through to the built-in default template.
  }
  try {
    return createDefaultTemplate(DEFAULT_TEMPLATE_PRESET);
  } catch {
    return null;
  }
}

export function applyTemplateScopeForCurrentChat_ACU(
  { isolationKey = getCurrentIsolationKey_ACU() }: { isolationKey?: string } = {},
): { mode: 'chat_override' | 'inherit_global'; isolationKey: string; presetName: string } | null {
  const key = normalizeIsolationKey(isolationKey);
  const template = resolveActiveTemplateSnapshot();
  if (!template) return null;
  const runtime = resolveRuntime();
  if (runtime) {
    try {
      runtime.store.setState({ activeTemplate: template });
      runtime.store.emitUiEvent({ type: 'template-runtime-changed' });
    } catch (error) {
      logWarn('[RuntimeSettingsBridge] 同步模板作用域到运行时失败:', error);
    }
  }
  let mode: 'chat_override' | 'inherit_global' = 'inherit_global';
  let presetName = '';
  try {
    const container = getChatScopedConfigContainer(getChatArray());
    const raw = isPlainObject(container?.template)
      ? (container!.template as Record<string, any>)[key]
      : null;
    if (raw && typeof raw === 'object') {
      if (raw.mode === 'chat_override' || raw.mode === 'preset_link') mode = 'chat_override';
      if (typeof raw.presetName === 'string') presetName = raw.presetName;
    }
    if (!presetName) presetName = String(resolveLiveSettings().currentTemplatePresetName || '').trim();
  } catch {
    // Scope diagnostics are best-effort.
  }
  return { mode, isolationKey: key, presetName };
}

export async function mergeAllIndependentTables_ACU(
  options: { yieldBudgetMs?: number; signal?: AbortSignal | null } = {},
): Promise<TableDatabase | null> {
  if (options.signal?.aborted) return null;
  const runtime = resolveRuntime();
  if (runtime) {
    try {
      const data = await runtime.refreshDatabase();
      if (options.signal?.aborted) return null;
      return data;
    } catch (error) {
      logWarn('[RuntimeSettingsBridge] 合并表格数据失败:', error);
      return null;
    }
  }
  const chat = getChatArray();
  if (!chat.length) return null;
  const result = replayFramesToFloorDetailed(
    chat,
    getCurrentIsolationKey_ACU(),
    chat.length - 1,
    resolveActiveTemplateSnapshot(),
  );
  if (options.signal?.aborted) return null;
  if (result.data) _set_currentJsonTableData_ACU(result.data);
  return result.data;
}

// ─── Settings persistence & transactional writes ────────────────────────────

export function saveSettings_ACU(): SaveSettingsResult_ACU {
  const runtime = resolveRuntime();
  if (runtime) {
    try {
      return runtime.saveSettings();
    } catch (error) {
      return {
        saved: false,
        code: 'save_failed',
        error: error instanceof Error ? error.message : String(error ?? '保存设置失败。'),
      };
    }
  }
  try {
    const settings = resolveLiveSettings();
    const ok = persistSettingsToStorage(settings, getActiveProfileCode());
    return ok
      ? { saved: true }
      : { saved: false, code: 'save_failed', error: '保存设置失败。' };
  } catch (error) {
    return {
      saved: false,
      code: 'save_failed',
      error: error instanceof Error ? error.message : String(error ?? '保存设置失败。'),
    };
  }
}

function adaptSettingsWriteResult(result: SettingsWriteResult): SettingsWriteResult_ACU {
  if (result.ok) {
    return { ok: true, code: 'ok', changed: result.changed.length > 0 };
  }
  const code = result.code === 'settings_loading'
    ? 'settings_loading'
    : result.code === 'save_failed'
      ? 'save_failed'
      : 'invalid_input';
  return {
    ok: false,
    code,
    changed: false,
    message: result.message || result.warning || '保存失败，已回滚。',
  };
}

export function withSettingsWrite_ACU(
  fields: readonly string[],
  mutate: () => void,
  options: { message?: string } = {},
): SettingsWriteResult_ACU {
  const runtime = resolveRuntime();
  if (runtime) {
    try {
      return adaptSettingsWriteResult(runtime.transactSettings(fields, () => mutate()));
    } catch (error) {
      return {
        ok: false,
        code: 'save_failed',
        changed: false,
        message: options.message || `设置保存失败：${error instanceof Error ? error.message : String(error)}，已回滚。`,
      };
    }
  }
  const settings = resolveLiveSettings() as unknown as Record<string, unknown>;
  const uniqueFields = Array.from(new Set(fields));
  const snapshot = new Map<string, unknown>();
  for (const field of uniqueFields) snapshot.set(field, deepClone(settings[field]));
  try {
    mutate();
  } catch (error) {
    for (const [field, value] of snapshot) settings[field] = deepClone(value);
    return {
      ok: false,
      code: 'invalid_input',
      changed: false,
      message: options.message || '设置写入失败：输入无效。',
    };
  }
  const changed = uniqueFields.some((field) => stableStringify(settings[field]) !== stableStringify(snapshot.get(field)));
  const saveResult = saveSettings_ACU();
  if (!saveResult.saved) {
    for (const [field, value] of snapshot) settings[field] = deepClone(value);
    return {
      ok: false,
      code: saveResult.code === 'settings_loading' ? 'settings_loading' : 'save_failed',
      changed,
      saveResult,
      message: saveResult.warning || saveResult.error || '保存失败，已回滚。',
    };
  }
  return { ok: true, code: 'ok', changed, saveResult };
}

export function setFeatureApiPreset_ACU(
  target: PresetRefTarget_ACU,
  presetName: string,
  options: { taskId?: string } = {},
): PresetRefWriteResult_ACU {
  const normalized = String(presetName ?? '').trim();
  const settings = resolveLiveSettings();
  ensureApiSettingsShape(settings);
  if (normalized && !findPresetByName_ACU(settings.apiPresets as unknown as ApiPreset_ACU[], normalized)) {
    return { ok: false, code: 'not_found', changed: false, message: `API 预设 "${normalized}" 不存在。` };
  }
  switch (target) {
    case 'table':
      return withSettingsWrite_ACU(['tableApiPreset'], () => {
        resolveLiveSettings().tableApiPreset = normalized;
      });
    case 'plot':
      return withSettingsWrite_ACU(['plotApiPreset'], () => {
        resolveLiveSettings().plotApiPreset = normalized;
      });
    case 'plot_task': {
      const taskId = String(options.taskId ?? '').trim();
      if (!taskId) return { ok: false, code: 'invalid_input', changed: false, message: '任务 ID 不能为空。' };
      return withSettingsWrite_ACU(['plotTaskApiPresetOverridesById'], () => {
        const current = resolveLiveSettings();
        if (!isPlainObject(current.plotTaskApiPresetOverridesById)) current.plotTaskApiPresetOverridesById = {};
        if (normalized) current.plotTaskApiPresetOverridesById[taskId] = normalized;
        else delete current.plotTaskApiPresetOverridesById[taskId];
      });
    }
    case 'optimization':
      return withSettingsWrite_ACU(['contentOptimizationSettings'], () => {
        const current = resolveLiveSettings();
        if (!isPlainObject(current.contentOptimizationSettings)) current.contentOptimizationSettings = {} as any;
        current.contentOptimizationSettings.apiPreset = normalized;
      });
    case 'vector_keyword':
      return withSettingsWrite_ACU(['vectorMemoryConfig'], () => {
        const current = resolveLiveSettings();
        if (!current.vectorMemoryConfig) current.vectorMemoryConfig = createDefaultVectorMemoryConfig();
        current.vectorMemoryConfig.keywordApiPreset = normalized;
      });
    default:
      return { ok: false, code: 'invalid_input', changed: false, message: '不支持的 API 预设引用目标。' };
  }
}

const UPDATE_NUMBER_DEFAULTS: Record<UpdateNumberSettingKey_ACU, number> = {
  autoUpdateThreshold: 3,
  autoUpdateFrequency: 1,
  autoUpdateTokenThreshold: 500,
  tableFillMinResponseLength: 500,
  updateBatchSize: 3,
  maxConcurrentGroups: 1,
  skipUpdateFloors: 0,
  retainRecentLayers: 100,
  importSplitSize: 10000,
  tableMaxRetries: 3,
};

function normalizeUpdateNumber(key: UpdateNumberSettingKey_ACU, value: unknown): number {
  const fallback = UPDATE_NUMBER_DEFAULTS[key];
  const min = key === 'importSplitSize'
    ? 100
    : (key === 'autoUpdateThreshold' || key === 'autoUpdateTokenThreshold'
      || key === 'tableFillMinResponseLength' || key === 'skipUpdateFloors' || key === 'retainRecentLayers'
      ? 0
      : 1);
  const raw = Number(value);
  const base = Number.isFinite(raw) ? Math.floor(raw) : fallback;
  return Math.max(min, base);
}

export function setUpdateNumberFields_ACU(
  patch: Partial<Record<UpdateNumberSettingKey_ACU, number | string>>,
): SettingsWriteResult_ACU {
  const keys = Object.keys(patch || {}) as UpdateNumberSettingKey_ACU[];
  if (keys.length === 0) return { ok: true, code: 'ok', changed: false };
  const normalized: Partial<Record<UpdateNumberSettingKey_ACU, number>> = {};
  for (const key of keys) {
    if (!(key in UPDATE_NUMBER_DEFAULTS)) {
      return { ok: false, code: 'invalid_input', changed: false, message: `字段 ${key} 数值无效。` };
    }
    normalized[key] = normalizeUpdateNumber(key, patch[key]);
  }
  return withSettingsWrite_ACU(keys, () => {
    const settings = resolveLiveSettings();
    for (const key of keys) {
      settings[key] = normalized[key] as number;
    }
  });
}

export function setCharCardPrompt_ACU(prompt: unknown): SettingsWriteResult_ACU {
  return withSettingsWrite_ACU(['charCardPrompt'], () => {
    resolveLiveSettings().charCardPrompt = deepClone(prompt) as any;
  });
}

export function setTableContextRules_ACU(
  kind: 'extract' | 'exclude',
  rules: Array<{ start: string; end: string }>,
): SettingsWriteResult_ACU {
  if (kind !== 'extract' && kind !== 'exclude') {
    return { ok: false, code: 'invalid_input', changed: false, message: '规则类型无效。' };
  }
  const field = kind === 'extract' ? 'tableContextExtractRules' : 'tableContextExcludeRules';
  const tagField = kind === 'extract' ? 'tableContextExtractTags' : 'tableContextExcludeTags';
  const normalized = normalizeBoundaryRules(rules, '');
  return withSettingsWrite_ACU([field, tagField], () => {
    const settings = resolveLiveSettings() as unknown as Record<string, any>;
    settings[field] = deepClone(normalized);
    settings[tagField] = '';
  });
}

export function resetAllPromptsToDefault_ACU(
  mode: 'native' | 'sqlite' = resolveLiveSettings().storageMode === 'native' ? 'native' : 'sqlite',
  options: { save?: boolean } = {},
): SettingsWriteResult_ACU {
  if (mode !== 'native' && mode !== 'sqlite') {
    return { ok: false, code: 'invalid_input', changed: false, message: '存储模式无效。' };
  }
  const applyDefaults = (): void => {
    resolveLiveSettings().charCardPrompt = createDefaultCharCardPrompt() as any;
  };
  if (options.save === false) {
    try {
      applyDefaults();
      return { ok: true, code: 'ok', changed: true };
    } catch (error) {
      return {
        ok: false,
        code: 'invalid_input',
        changed: false,
        message: error instanceof Error ? error.message : '恢复默认提示词失败：输入无效。',
      };
    }
  }
  return withSettingsWrite_ACU(['charCardPrompt'], applyDefaults);
}

export function cloneSettingsSnapshot_ACU(settings: any): any {
  try {
    return JSON.parse(JSON.stringify(settings));
  } catch {
    return null;
  }
}

export function rollbackSettingsSnapshot_ACU(settings: any, snapshot: any): string | null {
  if (!snapshot) return '无法创建 settings 回滚快照。';
  if (settings && typeof settings === 'object') {
    try {
      for (const key of Object.keys(settings)) {
        if (!Object.prototype.hasOwnProperty.call(snapshot, key)) delete settings[key];
      }
      Object.assign(settings, snapshot);
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  }
  try {
    const result = saveSettings_ACU();
    if (result && result.saved === false) return result.error || result.warning || 'settings 回滚保存失败。';
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  return null;
}

export function setGlobalPlotEnabled_ACU(modeEnabled: boolean): boolean {
  const enabled = modeEnabled === true;
  const settings = resolveLiveSettings();
  if (!isPlainObject(settings.plotSettings)) settings.plotSettings = {} as any;
  settings.plotSettings.enabled = enabled;
  return enabled;
}

export function setDecisionRecallEnabled_ACU(modeEnabled: boolean): boolean {
  const enabled = modeEnabled === true;
  const settings = resolveLiveSettings();
  const current: Partial<DecisionRecallSettings> = isPlainObject(settings.decisionRecallSettings)
    ? settings.decisionRecallSettings
    : createDefaultDecisionRecallSettings();
  settings.decisionRecallSettings = { ...createDefaultDecisionRecallSettings(), ...current, enabled };
  return enabled;
}

export function setSummaryVectorIndexMode_ACU(modeEnabled: boolean): void {
  const enabled = modeEnabled === true;
  withSettingsWrite_ACU(['summaryVectorIndexModeDefault', 'vectorMemoryConfig', 'characterSettings'], () => {
    const settings = resolveLiveSettings();
    settings.summaryVectorIndexModeDefault = enabled;
    if (!settings.vectorMemoryConfig) settings.vectorMemoryConfig = createDefaultVectorMemoryConfig();
    settings.vectorMemoryConfig.enabled = enabled;
    const worldbookConfig = getCurrentWorldbookConfig_ACU();
    worldbookConfig.summaryVectorIndexModeEnabled = enabled
      && !isLocalRecallActive(settings.decisionRecallSettings as any);
    worldbookConfig.outlineEntryEnabled = !worldbookConfig.zeroTkOccupyMode;
  });
}

// ─── API preset normalization / CRUD ────────────────────────────────────────

export function normalizeApiSendChannel_ACU(value: unknown): ApiSendChannel_ACU {
  return normalizeApiSendChannel(value);
}

export function normalizeContextLimitTokens_ACU(value: unknown): number | undefined {
  return normalizeContextLimitTokens(value);
}

export function normalizePresetMaxConcurrency_ACU(value: unknown): number | undefined {
  return normalizeMaxConcurrency(value);
}

export function normalizeCustomApiFormat_ACU(value: unknown): CustomApiFormat_ACU {
  return normalizeCustomApiFormat(value);
}

export function normalizePromptPostProcessing_ACU(value: unknown): ApiPromptPostProcessingValue_ACU {
  return normalizePromptPostProcessing(value);
}

export function isValidUniqueSessionHeaderName_ACU(value: unknown): boolean {
  return isValidUniqueSessionHeaderName(value);
}

export function normalizeUniqueSessionHeaderName_ACU(value: unknown): string {
  return normalizeUniqueSessionHeaderName(value);
}

export function normalizeApiConfig_ACU(value: unknown): ApiPresetApiConfig_ACU {
  return normalizeApiConfig(value) as unknown as ApiPresetApiConfig_ACU;
}

export function ensureApiSettingsShape_ACU(): void {
  ensureApiSettingsShape(resolveLiveSettings());
}

export function findPresetByName_ACU(presets: readonly ApiPreset_ACU[], name: string): ApiPreset_ACU | null {
  if (!Array.isArray(presets)) return null;
  const normalized = String(name || '').trim();
  if (!normalized) return null;
  return presets.find((preset) => preset?.name === normalized) ?? null;
}

export function resolveDisplayedActiveApiPresetName_ACU(chatKey?: string): string {
  const settings = resolveLiveSettings();
  ensureApiSettingsShape(settings);
  return resolveDisplayedActivePresetName(
    settings as any,
    chatKey || getCurrentChatKey_ACU(),
  );
}

interface ApiFieldSnapshot {
  apiMode: unknown;
  apiConfig: unknown;
  tavernProfile: unknown;
  apiPresets: unknown;
  defaultApiPresetName: unknown;
  apiPresetBindingsByChat: unknown;
  tableApiPreset: unknown;
  plotApiPreset: unknown;
  tableApiPresetOverridesByName: unknown;
  plotTaskApiPresetOverridesById: unknown;
  contentOptimizationApiPreset: unknown;
  tokenSavings: unknown;
  vectorMemoryConfig: unknown;
}

function snapshotApiFields(): ApiFieldSnapshot {
  const settings = resolveLiveSettings();
  ensureApiSettingsShape(settings);
  return {
    apiMode: settings.apiMode,
    apiConfig: deepClone(settings.apiConfig),
    tavernProfile: settings.tavernProfile,
    apiPresets: deepClone(settings.apiPresets),
    defaultApiPresetName: settings.defaultApiPresetName,
    apiPresetBindingsByChat: deepClone(settings.apiPresetBindingsByChat),
    tableApiPreset: settings.tableApiPreset,
    plotApiPreset: settings.plotApiPreset,
    tableApiPresetOverridesByName: deepClone(settings.tableApiPresetOverridesByName),
    plotTaskApiPresetOverridesById: deepClone(settings.plotTaskApiPresetOverridesById),
    contentOptimizationApiPreset: (settings.contentOptimizationSettings as any)?.apiPreset,
    tokenSavings: deepClone(settings.tokenSavings),
    vectorMemoryConfig: deepClone(settings.vectorMemoryConfig),
  };
}

function restoreApiFields(snapshot: ApiFieldSnapshot): void {
  const settings = resolveLiveSettings() as unknown as Record<string, any>;
  settings.apiMode = snapshot.apiMode;
  settings.apiConfig = deepClone(snapshot.apiConfig);
  settings.tavernProfile = snapshot.tavernProfile;
  settings.apiPresets = deepClone(snapshot.apiPresets);
  settings.defaultApiPresetName = snapshot.defaultApiPresetName;
  settings.apiPresetBindingsByChat = deepClone(snapshot.apiPresetBindingsByChat);
  settings.tableApiPreset = snapshot.tableApiPreset;
  settings.plotApiPreset = snapshot.plotApiPreset;
  settings.tableApiPresetOverridesByName = deepClone(snapshot.tableApiPresetOverridesByName);
  settings.plotTaskApiPresetOverridesById = deepClone(snapshot.plotTaskApiPresetOverridesById);
  if (settings.contentOptimizationSettings && typeof settings.contentOptimizationSettings === 'object') {
    settings.contentOptimizationSettings.apiPreset = snapshot.contentOptimizationApiPreset;
  }
  settings.tokenSavings = deepClone(snapshot.tokenSavings);
  settings.vectorMemoryConfig = deepClone(snapshot.vectorMemoryConfig);
}

function finalizeApiSave(snapshot: ApiFieldSnapshot): ApiPresetWriteResult_ACU {
  const saveResult = saveSettings_ACU();
  if (!saveResult.saved) {
    restoreApiFields(snapshot);
    return {
      ok: false,
      code: saveResult.code === 'settings_loading' ? 'settings_loading' : 'save_failed',
      changed: true,
      saveResult,
      message: saveResult.warning || saveResult.error || '保存失败，已回滚。',
    };
  }
  bumpApiPresetRevision_ACU('preset_write');
  return { ok: true, code: 'ok', changed: true, saveResult };
}

function syncVectorKeywordReference(oldName: string, newName: string): void {
  const settings = resolveLiveSettings();
  const vectorConfig = settings.vectorMemoryConfig;
  if (!vectorConfig || typeof vectorConfig !== 'object') return;
  if (oldName && vectorConfig.keywordApiPreset === oldName) {
    vectorConfig.keywordApiPreset = newName;
  }
}

export function setActivePresetForCurrentChat_ACU(name: string): ApiPresetWriteResult_ACU {
  ensureApiSettingsShape_ACU();
  const snapshot = snapshotApiFields();
  const settings = resolveLiveSettings();
  const result = setActivePresetForChat(settings as any, name, getCurrentChatKey_ACU());
  if (!result.ok) {
    return { ok: false, code: result.code, changed: false, message: result.message };
  }
  const finalized = finalizeApiSave(snapshot);
  return finalized.ok ? { ...finalized, value: result.value } : finalized;
}

export function saveApiPreset_ACU(presetInput: ApiPreset_ACU, originalName = ''): ApiPresetWriteResult_ACU {
  const preset = normalizePreset(presetInput) as unknown as ApiPreset_ACU | null;
  if (!preset) {
    return { ok: false, code: 'invalid_input', changed: false, message: '预设数据无效。' };
  }
  ensureApiSettingsShape_ACU();
  const snapshot = snapshotApiFields();
  const settings = resolveLiveSettings();
  const oldName = String(originalName || '').trim();
  const chatKey = getCurrentChatKey_ACU();
  const displayedActiveName = resolveDisplayedActiveApiPresetName_ACU(chatKey);
  const result = saveApiPresetCore(settings as any, preset, oldName, { chatKey, displayedActiveName });
  if (!result.ok) {
    return { ok: false, code: result.code, changed: false, message: result.message };
  }
  if (oldName && oldName !== preset.name) syncVectorKeywordReference(oldName, preset.name);
  const finalized = finalizeApiSave(snapshot);
  return finalized.ok ? { ...finalized, value: preset } : finalized;
}

export function deleteApiPreset_ACU(name: string): ApiPresetWriteResult_ACU {
  ensureApiSettingsShape_ACU();
  const snapshot = snapshotApiFields();
  const target = String(name || '').trim();
  const settings = resolveLiveSettings();
  const result = deleteApiPresetCore(settings as any, name);
  if (!result.ok) {
    return { ok: false, code: result.code, changed: false, message: result.message };
  }
  syncVectorKeywordReference(target, '');
  const finalized = finalizeApiSave(snapshot);
  return finalized.ok ? { ...finalized, value: result.value } : finalized;
}

export function setDefaultApiPreset_ACU(name: string): ApiPresetWriteResult_ACU {
  ensureApiSettingsShape_ACU();
  const snapshot = snapshotApiFields();
  const settings = resolveLiveSettings();
  const result = setDefaultApiPresetCore(settings as any, name);
  if (!result.ok) {
    return { ok: false, code: result.code, changed: false, message: result.message };
  }
  const finalized = finalizeApiSave(snapshot);
  return finalized.ok ? { ...finalized, value: result.value } : finalized;
}

export function saveCurrentConfigAsPreset_ACU(name: string): ApiPresetWriteResult_ACU {
  ensureApiSettingsShape_ACU();
  const snapshot = snapshotApiFields();
  const settings = resolveLiveSettings();
  const result = saveCurrentConfigAsPresetCore(settings as any, name, { chatKey: getCurrentChatKey_ACU() });
  if (!result.ok) {
    return { ok: false, code: result.code, changed: false, message: result.message };
  }
  const finalized = finalizeApiSave(snapshot);
  return finalized.ok ? { ...finalized, value: result.value } : finalized;
}

// ─── API preset staleness (device-local UX) ─────────────────────────────────

const PRESET_REVISION_KEY = 'acu-preset-revision-global';
const PRESET_CONFIRMED_PREFIX = 'acu-preset-stale-confirmed:';
const PRESET_REVISION_EVENT = 'acu-preset-revision-changed';
const localRevisionListeners = new Set<() => void>();

function readPresetRevision(): number {
  try {
    const storage = typeof localStorage !== 'undefined' ? localStorage : null;
    const raw = Number(storage?.getItem(PRESET_REVISION_KEY));
    return Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : 0;
  } catch {
    return 0;
  }
}

function writePresetRevision(value: number): void {
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(PRESET_REVISION_KEY, String(value));
  } catch {
    // Storage may be unavailable in private/test contexts.
  }
}

export function bumpApiPresetRevision_ACU(reason?: string): void {
  const next = readPresetRevision() + 1;
  writePresetRevision(next);
  try {
    if (typeof window !== 'undefined'
      && typeof CustomEvent === 'function'
      && typeof window.dispatchEvent === 'function') {
      window.dispatchEvent(new CustomEvent(PRESET_REVISION_EVENT, { detail: next, ...(reason ? { reason } : {}) }));
      return;
    }
  } catch {
    // Fall back to module-local listeners.
  }
  for (const listener of [...localRevisionListeners]) {
    try {
      listener();
    } catch {
      // Listener failures must not break revision propagation.
    }
  }
}

function getConfirmedApiPresetRevision(key: string): number | null {
  try {
    const storage = typeof localStorage !== 'undefined' ? localStorage : null;
    const raw = storage?.getItem(`${PRESET_CONFIRMED_PREFIX}${key}`) ?? null;
    if (raw === null) return null;
    const value = Number(raw);
    return Number.isFinite(value) && value >= 0 ? Math.floor(value) : null;
  } catch {
    return null;
  }
}

export function confirmApiPresetStaleness_ACU(key: string): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(`${PRESET_CONFIRMED_PREFIX}${key}`, String(readPresetRevision()));
    }
  } catch {
    // Storage may be unavailable.
  }
}

export function isApiPresetStale_ACU(key: string): boolean {
  const confirmed = getConfirmedApiPresetRevision(key);
  const current = readPresetRevision();
  if (confirmed === null) return current > 0;
  return confirmed !== current;
}

export function onApiPresetRevisionChanged_ACU(listener: () => void): () => void {
  try {
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener(PRESET_REVISION_EVENT, listener);
      return () => {
        try {
          window.removeEventListener(PRESET_REVISION_EVENT, listener);
        } catch {
          // Ignore listener cleanup errors.
        }
      };
    }
  } catch {
    // Fall through to module-local listeners.
  }
  localRevisionListeners.add(listener);
  return () => {
    localRevisionListeners.delete(listener);
  };
}

// ─── Runtime lifecycle events & manual fill flags ───────────────────────────

const chatRebuildSettledListeners = new Set<() => void>();
const tableFillRunEndedListeners = new Set<() => void>();

function notifyChatRebuildSettled(): void {
  for (const listener of [...chatRebuildSettledListeners]) {
    try {
      listener();
    } catch (error) {
      logWarn('[RuntimeSettingsBridge] 切聊重建监听器执行失败:', error);
    }
  }
}

function notifyTableFillRunEnded(): void {
  for (const listener of [...tableFillRunEndedListeners]) {
    try {
      listener();
    } catch (error) {
      logWarn('[RuntimeSettingsBridge] 填表结束监听器执行失败:', error);
    }
  }
}

export function onChatRebuildSettled_ACU(listener: () => void): () => void {
  chatRebuildSettledListeners.add(listener);
  resolveRuntime();
  return () => {
    chatRebuildSettledListeners.delete(listener);
  };
}

export function onTableFillRunEnded_ACU(listener: () => void): () => void {
  tableFillRunEndedListeners.add(listener);
  resolveRuntime();
  return () => {
    tableFillRunEndedListeners.delete(listener);
  };
}

let tableFillStopSeq_ACU = 0;
let autoFillStopEpoch_ACU = 0;
let tableFillStopLatched_ACU = false;
let fillRunSeq_ACU = 0;
const activeAbortControllers_ACU = new Set<AbortController>();
const plotOwnedAbortControllers_ACU = new WeakSet<object>();
let chatMutationAbortController_ACU: AbortController | null = null;
const TABLE_FILL_STOP_FORCE_RELEASE_MS = 30_000;

export function _set_manualExtraHint_ACU(value: unknown): void {
  manualExtraHint_ACU = value == null ? '' : String(value);
}

export function _set_pendingFinalGenerationGreenlights_ACU(value: unknown): void {
  pendingFinalGenerationGreenlights_ACU = Array.isArray(value) ? value : [];
}

export function _set_wasStoppedByUser_ACU(value: unknown): void {
  wasStoppedByUser_ACU = Boolean(value);
  if (value === true) autoFillStopEpoch_ACU += 1;
}

export function getAutoFillStopEpoch_ACU(): number {
  return autoFillStopEpoch_ACU;
}

export function getTableFillStopSeq_ACU(): number {
  return tableFillStopSeq_ACU;
}

export function isTableFillStopRequested_ACU(): boolean {
  return wasStoppedByUser_ACU || tableFillStopLatched_ACU;
}

export function isTableFillRunCurrent_ACU(run: number | undefined): boolean {
  return run === undefined || run === fillRunSeq_ACU;
}

export function latchTableFillStopRequestedSince_ACU(seq: number): void {
  if (isAutoUpdatingCard_ACU && tableFillStopSeq_ACU !== seq) tableFillStopLatched_ACU = true;
}

export function _set_isAutoUpdatingCard_ACU(value: unknown, expectedRun?: number): number {
  if (expectedRun !== undefined && expectedRun !== fillRunSeq_ACU) return fillRunSeq_ACU;
  const next = Boolean(value);
  if (next && !isAutoUpdatingCard_ACU) fillRunSeq_ACU += 1;
  const ended = !next && isAutoUpdatingCard_ACU;
  if (!next) tableFillStopLatched_ACU = false;
  isAutoUpdatingCard_ACU = next;
  if (ended) notifyTableFillRunEnded();
  return fillRunSeq_ACU;
}

export function trackAbortController_ACU(controller: any, owner?: 'plot'): void {
  if (!controller || typeof controller.abort !== 'function') return;
  activeAbortControllers_ACU.add(controller as AbortController);
  if (owner === 'plot' && typeof controller === 'object') plotOwnedAbortControllers_ACU.add(controller);
}

export function untrackAbortController_ACU(controller: any): void {
  if (controller) activeAbortControllers_ACU.delete(controller as AbortController);
}

export function abortAllActiveRequests_ACU(options: { keepPlot?: boolean } = {}): void {
  const targets = [...activeAbortControllers_ACU].filter((controller) => (
    !(options.keepPlot && typeof controller === 'object' && plotOwnedAbortControllers_ACU.has(controller))
  ));
  for (const controller of targets) {
    try {
      controller.abort();
    } catch {
      // Abort is best-effort.
    }
    activeAbortControllers_ACU.delete(controller);
  }
}

export function requestTableFillStop_ACU(): void {
  tableFillStopSeq_ACU += 1;
  _set_wasStoppedByUser_ACU(true);
  if (isAutoUpdatingCard_ACU) tableFillStopLatched_ACU = true;
  abortAllActiveRequests_ACU({ keepPlot: true });
  const runtime = resolveRuntime();
  if (runtime) {
    try {
      runtime.store.bumpStopEpoch();
    } catch {
      // Stop epoch propagation is best-effort.
    }
  }
  const runSeqAtStop = fillRunSeq_ACU;
  const timer = setTimeout(() => {
    if (isAutoUpdatingCard_ACU && fillRunSeq_ACU === runSeqAtStop) {
      fillRunSeq_ACU += 1;
      _set_isAutoUpdatingCard_ACU(false);
    }
  }, TABLE_FILL_STOP_FORCE_RELEASE_MS);
  (timer as { unref?: () => void })?.unref?.();
}

export function getChatMutationAbortSignal_ACU(): AbortSignal | null {
  if (typeof AbortController === 'undefined') return null;
  if (!chatMutationAbortController_ACU) chatMutationAbortController_ACU = new AbortController();
  return chatMutationAbortController_ACU.signal;
}

export function abortOnChatMutation_ACU(): void {
  if (chatMutationAbortController_ACU) {
    try {
      chatMutationAbortController_ACU.abort();
    } catch {
      // Ignore abort errors.
    }
    chatMutationAbortController_ACU = null;
  }
  abortAllActiveRequests_ACU();
}

export function stopChronicleAutoCompression_ACU(): void {
  // Chronicle auto-compression is not part of vNext; preserve the UI hook as a no-op.
}

// ─── Table locks & summary index helpers ────────────────────────────────────

export interface TableLockBucketV2_ACU {
  v: 2;
  rowIds: string[];
  colNames: string[];
  cells: [string, string][];
}

export interface TableLockIdentities_ACU {
  rowIds: Set<string>;
  colNames: Set<string>;
  cellPairs: [string, string][];
  hasAny: boolean;
}

export interface TableLockState_ACU {
  rows: Set<number>;
  cols: Set<number>;
  cells: Set<string>;
}

export function makeCellLockKey_ACU(rowId: string, colName: string): string {
  return `${rowId}\u0000${colName}`;
}

function getTableLockScopeKey_ACU(): string {
  const chatKey = String(currentChatFileIdentifier_ACU || 'default').trim() || 'default';
  const isolationKey = getCurrentIsolationKey_ACU() || '';
  return `${chatKey}::${isolationKey}`;
}

function ensureTableLockStore(settings: Record<string, any>): void {
  if (!isPlainObject(settings.tableUpdateLocks)) settings.tableUpdateLocks = {};
  if (!isPlainObject(settings.specialIndexLocks)) settings.specialIndexLocks = {};
}

function isV2Bucket(bucket: any): bucket is TableLockBucketV2_ACU {
  return !!bucket && bucket.v === 2;
}

function emptyV2Bucket(): TableLockBucketV2_ACU {
  return { v: 2, rowIds: [], colNames: [], cells: [] };
}

function isBucketEmpty(bucket: TableLockBucketV2_ACU): boolean {
  return bucket.rowIds.length === 0 && bucket.colNames.length === 0 && bucket.cells.length === 0;
}

function resolveLockContent(sheetKey: string, content?: any[][] | null): any[][] | null {
  const resolved = Array.isArray(content) ? content : (currentJsonTableData_ACU as any)?.[sheetKey]?.content;
  if (!Array.isArray(resolved) || !Array.isArray(resolved[0])) return null;
  return resolved as any[][];
}

function rowIdAtIndex(content: any[][], rowIndex: number): string | null {
  const row = content[rowIndex + 1];
  if (!Array.isArray(row)) return null;
  const rowId = String(row[0] ?? '').trim();
  return rowId || null;
}

function colNameAtIndex(content: any[][], colIndex: number): string | null {
  const header = content[0]?.[colIndex + 1];
  if (header === undefined || header === null) return null;
  const name = String(header);
  return name || null;
}

function migrateLegacyBucket(bucket: any, content: any[][]): TableLockBucketV2_ACU {
  const next = emptyV2Bucket();
  const rowSeen = new Set<string>();
  for (const rawIndex of Array.isArray(bucket?.rows) ? bucket.rows : []) {
    const rowIndex = Number(rawIndex);
    if (!Number.isInteger(rowIndex)) continue;
    const rowId = rowIdAtIndex(content, rowIndex);
    if (rowId && !rowSeen.has(rowId)) {
      rowSeen.add(rowId);
      next.rowIds.push(rowId);
    }
  }
  const colSeen = new Set<string>();
  for (const rawIndex of Array.isArray(bucket?.cols) ? bucket.cols : []) {
    const colIndex = Number(rawIndex);
    if (!Number.isInteger(colIndex)) continue;
    const colName = colNameAtIndex(content, colIndex);
    if (colName && !colSeen.has(colName)) {
      colSeen.add(colName);
      next.colNames.push(colName);
    }
  }
  const cellSeen = new Set<string>();
  for (const rawKey of Array.isArray(bucket?.cells) ? bucket.cells : []) {
    const match = /^(\d+):(\d+)$/.exec(String(rawKey ?? ''));
    if (!match) continue;
    const rowId = rowIdAtIndex(content, Number(match[1]));
    const colName = colNameAtIndex(content, Number(match[2]));
    if (!rowId || !colName) continue;
    const key = makeCellLockKey_ACU(rowId, colName);
    if (cellSeen.has(key)) continue;
    cellSeen.add(key);
    next.cells.push([rowId, colName]);
  }
  return next;
}

function writeLockBucket(sheetKey: string, bucket: TableLockBucketV2_ACU, { save = true }: { save?: boolean } = {}): void {
  const settings = resolveLiveSettings();
  ensureTableLockStore(settings);
  const scopeKey = getTableLockScopeKey_ACU();
  if (isBucketEmpty(bucket)) {
    const scoped = settings.tableUpdateLocks[scopeKey];
    if (scoped && Object.prototype.hasOwnProperty.call(scoped, sheetKey)) {
      delete scoped[sheetKey];
      if (Object.keys(scoped).length === 0) delete settings.tableUpdateLocks[scopeKey];
      if (save) saveSettings_ACU();
    }
    return;
  }
  if (!settings.tableUpdateLocks[scopeKey]) settings.tableUpdateLocks[scopeKey] = {};
  settings.tableUpdateLocks[scopeKey][sheetKey] = {
    v: 2,
    rowIds: [...bucket.rowIds],
    colNames: [...bucket.colNames],
    cells: bucket.cells.map((pair) => [pair[0], pair[1]] as [string, string]),
  };
  if (save) saveSettings_ACU();
}

function readIdentityBucket(sheetKey: string, content?: any[][] | null): TableLockBucketV2_ACU | null {
  const scopeKey = getTableLockScopeKey_ACU();
  const settings = resolveLiveSettings();
  const stored = (settings as any).tableUpdateLocks?.[scopeKey]?.[sheetKey];
  if (!stored) return emptyV2Bucket();
  if (isV2Bucket(stored)) {
    return {
      v: 2,
      rowIds: Array.isArray(stored.rowIds) ? stored.rowIds.map(String) : [],
      colNames: Array.isArray(stored.colNames) ? stored.colNames.map(String) : [],
      cells: Array.isArray(stored.cells)
        ? stored.cells
          .filter((pair: any) => Array.isArray(pair) && pair.length >= 2)
          .map((pair: any) => [String(pair[0]), String(pair[1])] as [string, string])
        : [],
    };
  }
  const resolvedContent = resolveLockContent(sheetKey, content);
  if (!resolvedContent) return null;
  const migrated = migrateLegacyBucket(stored, resolvedContent);
  writeLockBucket(sheetKey, migrated);
  return migrated;
}

export function getTableLockIdentitiesForSheet_ACU(sheetKey: string, content?: any[][] | null): TableLockIdentities_ACU {
  const bucket = readIdentityBucket(sheetKey, content);
  if (!bucket) return { rowIds: new Set(), colNames: new Set(), cellPairs: [], hasAny: false };
  return {
    rowIds: new Set(bucket.rowIds),
    colNames: new Set(bucket.colNames),
    cellPairs: bucket.cells,
    hasAny: !isBucketEmpty(bucket),
  };
}

export function getTableLocksForSheet_ACU(sheetKey: string, content?: any[][] | null): TableLockState_ACU {
  const scopeKey = getTableLockScopeKey_ACU();
  const settings = resolveLiveSettings();
  const stored = (settings as any).tableUpdateLocks?.[scopeKey]?.[sheetKey];
  const resolvedContent = resolveLockContent(sheetKey, content);
  if (stored && !isV2Bucket(stored) && !resolvedContent) {
    return {
      rows: new Set(Array.isArray(stored.rows) ? stored.rows : []),
      cols: new Set(Array.isArray(stored.cols) ? stored.cols : []),
      cells: new Set(Array.isArray(stored.cells) ? stored.cells : []),
    };
  }
  const bucket = readIdentityBucket(sheetKey, resolvedContent);
  const rows = new Set<number>();
  const cols = new Set<number>();
  const cells = new Set<string>();
  if (bucket && resolvedContent) {
    const rowIndexById = new Map<string, number>();
    for (let index = 1; index < resolvedContent.length; index += 1) {
      const row = resolvedContent[index];
      if (!Array.isArray(row)) continue;
      const id = String(row[0] ?? '').trim();
      if (!rowIndexById.has(id)) rowIndexById.set(id, index - 1);
    }
    const headers = resolvedContent[0] || [];
    const colIndexByName = new Map<string, number>();
    for (let index = 1; index < headers.length; index += 1) {
      const name = String(headers[index]);
      if (!colIndexByName.has(name)) colIndexByName.set(name, index - 1);
    }
    for (const rowId of bucket.rowIds) {
      const rowIndex = rowIndexById.get(rowId);
      if (rowIndex !== undefined) rows.add(rowIndex);
    }
    for (const colName of bucket.colNames) {
      const colIndex = colIndexByName.get(colName);
      if (colIndex !== undefined) cols.add(colIndex);
    }
    for (const [rowId, colName] of bucket.cells) {
      const rowIndex = rowIndexById.get(rowId);
      const colIndex = colIndexByName.get(colName);
      if (rowIndex !== undefined && colIndex !== undefined) cells.add(`${rowIndex}:${colIndex}`);
    }
  }
  return { rows, cols, cells };
}

export function saveTableLocksForSheet_ACU(sheetKey: string, lockState: any, content?: any[][] | null): void {
  if (!sheetKey) return;
  const resolvedContent = resolveLockContent(sheetKey, content);
  if (!resolvedContent) {
    const settings = resolveLiveSettings();
    ensureTableLockStore(settings);
    const scopeKey = getTableLockScopeKey_ACU();
    if (!settings.tableUpdateLocks[scopeKey]) settings.tableUpdateLocks[scopeKey] = {};
    settings.tableUpdateLocks[scopeKey][sheetKey] = {
      rows: Array.from(lockState?.rows || []),
      cols: Array.from(lockState?.cols || []),
      cells: Array.from(lockState?.cells || []).map(String),
    };
    saveSettings_ACU();
    return;
  }
  const bucket = emptyV2Bucket();
  const rowSeen = new Set<string>();
  for (const rawIndex of Array.from<any>(lockState?.rows || [])) {
    const rowIndex = Number(rawIndex);
    if (!Number.isInteger(rowIndex)) continue;
    const rowId = rowIdAtIndex(resolvedContent, rowIndex);
    if (rowId && !rowSeen.has(rowId)) {
      rowSeen.add(rowId);
      bucket.rowIds.push(rowId);
    }
  }
  const colSeen = new Set<string>();
  for (const rawIndex of Array.from<any>(lockState?.cols || [])) {
    const colIndex = Number(rawIndex);
    if (!Number.isInteger(colIndex)) continue;
    const colName = colNameAtIndex(resolvedContent, colIndex);
    if (colName && !colSeen.has(colName)) {
      colSeen.add(colName);
      bucket.colNames.push(colName);
    }
  }
  const cellSeen = new Set<string>();
  for (const rawKey of Array.from<any>(lockState?.cells || [])) {
    const match = /^(\d+):(\d+)$/.exec(String(rawKey ?? ''));
    if (!match) continue;
    const rowId = rowIdAtIndex(resolvedContent, Number(match[1]));
    const colName = colNameAtIndex(resolvedContent, Number(match[2]));
    if (!rowId || !colName) continue;
    const key = makeCellLockKey_ACU(rowId, colName);
    if (cellSeen.has(key)) continue;
    cellSeen.add(key);
    bucket.cells.push([rowId, colName]);
  }
  writeLockBucket(sheetKey, bucket);
}

export function deleteTableLocksForSheet_ACU(sheetKey: string, { save = true }: { save?: boolean } = {}): boolean {
  const normalizedSheetKey = String(sheetKey || '').trim();
  if (!normalizedSheetKey) return false;
  const settings = resolveLiveSettings();
  const scopeKey = getTableLockScopeKey_ACU();
  let changed = false;
  const tableLocks = settings.tableUpdateLocks?.[scopeKey];
  if (isPlainObject(tableLocks) && Object.prototype.hasOwnProperty.call(tableLocks, normalizedSheetKey)) {
    delete tableLocks[normalizedSheetKey];
    changed = true;
  }
  const specialIndexLocks = settings.specialIndexLocks?.[scopeKey];
  if (isPlainObject(specialIndexLocks) && Object.prototype.hasOwnProperty.call(specialIndexLocks, normalizedSheetKey)) {
    delete specialIndexLocks[normalizedSheetKey];
    changed = true;
  }
  if (save && changed) saveSettings_ACU();
  return changed;
}

export function isSpecialIndexLockEnabled_ACU(sheetKey: string): boolean {
  const settings = resolveLiveSettings();
  const scopeKey = getTableLockScopeKey_ACU();
  const bucket = (settings as any).specialIndexLocks?.[scopeKey] || {};
  if (typeof bucket[sheetKey] === 'boolean') return bucket[sheetKey];
  return true;
}

export function setSpecialIndexLockEnabled_ACU(sheetKey: string, enabled: boolean): void {
  if (!sheetKey) return;
  const settings = resolveLiveSettings();
  ensureTableLockStore(settings);
  const scopeKey = getTableLockScopeKey_ACU();
  if (!settings.specialIndexLocks[scopeKey]) settings.specialIndexLocks[scopeKey] = {};
  settings.specialIndexLocks[scopeKey][sheetKey] = enabled === true;
  saveSettings_ACU();
}

export function clearCurrentTableLocks_ACU({ save = true }: { save?: boolean } = {}): {
  scopeKey: string;
  removedTableLocks: boolean;
  removedSpecialIndexLocks: boolean;
  changed: boolean;
} {
  const settings = resolveLiveSettings();
  const scopeKey = getTableLockScopeKey_ACU();
  const result = {
    scopeKey,
    removedTableLocks: false,
    removedSpecialIndexLocks: false,
    changed: false,
  };
  if (isPlainObject(settings.tableUpdateLocks)) {
    if (Object.prototype.hasOwnProperty.call(settings.tableUpdateLocks, scopeKey)) {
      delete settings.tableUpdateLocks[scopeKey];
      result.removedTableLocks = true;
      result.changed = true;
    }
  } else if (settings.tableUpdateLocks !== undefined) {
    settings.tableUpdateLocks = {};
    result.changed = true;
  }
  if (isPlainObject(settings.specialIndexLocks)) {
    if (Object.prototype.hasOwnProperty.call(settings.specialIndexLocks, scopeKey)) {
      delete settings.specialIndexLocks[scopeKey];
      result.removedSpecialIndexLocks = true;
      result.changed = true;
    }
  } else if (settings.specialIndexLocks !== undefined) {
    settings.specialIndexLocks = {};
    result.changed = true;
  }
  if (save && result.changed) saveSettings_ACU();
  return result;
}

export function toggleRowLock_ACU(sheetKey: string, rowIndex: number, content?: any[][] | null): void {
  const resolvedContent = resolveLockContent(sheetKey, content);
  if (!resolvedContent) return;
  const rowId = rowIdAtIndex(resolvedContent, rowIndex);
  if (!rowId) return;
  const bucket = readIdentityBucket(sheetKey, resolvedContent) || emptyV2Bucket();
  const index = bucket.rowIds.indexOf(rowId);
  if (index >= 0) bucket.rowIds.splice(index, 1);
  else bucket.rowIds.push(rowId);
  writeLockBucket(sheetKey, bucket);
}

export function toggleColLock_ACU(sheetKey: string, colIndex: number, content?: any[][] | null): void {
  const resolvedContent = resolveLockContent(sheetKey, content);
  if (!resolvedContent) return;
  const colName = colNameAtIndex(resolvedContent, colIndex);
  if (!colName) return;
  const bucket = readIdentityBucket(sheetKey, resolvedContent) || emptyV2Bucket();
  const index = bucket.colNames.indexOf(colName);
  if (index >= 0) bucket.colNames.splice(index, 1);
  else bucket.colNames.push(colName);
  writeLockBucket(sheetKey, bucket);
}

export function toggleCellLock_ACU(sheetKey: string, rowIndex: number, colIndex: number, content?: any[][] | null): void {
  const resolvedContent = resolveLockContent(sheetKey, content);
  if (!resolvedContent) return;
  const rowId = rowIdAtIndex(resolvedContent, rowIndex);
  const colName = colNameAtIndex(resolvedContent, colIndex);
  if (!rowId || !colName) return;
  const bucket = readIdentityBucket(sheetKey, resolvedContent) || emptyV2Bucket();
  const index = bucket.cells.findIndex((pair) => pair[0] === rowId && pair[1] === colName);
  if (index >= 0) bucket.cells.splice(index, 1);
  else bucket.cells.push([rowId, colName]);
  writeLockBucket(sheetKey, bucket);
}

export function getSummaryIndexColumnIndex_ACU(table: any): number {
  try {
    if (!table || !Array.isArray(table.content) || !Array.isArray(table.content[0])) return -1;
    const headers = table.content[0].slice(1);
    if (!headers.length) return -1;
    let index = headers.findIndex((header: unknown) => (
      typeof header === 'string' && /编码|索引/.test(header)
    ));
    if (index === -1) index = headers.length - 1;
    return index;
  } catch {
    return -1;
  }
}

export function formatSummaryIndexCode_ACU(value: unknown): string {
  const num = Math.max(1, parseInt(String(value), 10) || 1);
  return `AM${String(num).padStart(4, '0')}`;
}

export function applySummaryIndexSequenceToTable_ACU(table: any, colIndex: number): void {
  if (!table || !Array.isArray(table.content) || colIndex < 0) return;
  for (let index = 1; index < table.content.length; index += 1) {
    const row = table.content[index];
    if (!Array.isArray(row)) continue;
    row[colIndex + 1] = formatSummaryIndexCode_ACU(index);
  }
}

export function applySpecialIndexSequenceToSummaryTables_ACU(dataObj: Record<string, any>): void {
  if (!dataObj || typeof dataObj !== 'object') return;
  for (const sheetKey of Object.keys(dataObj)) {
    if (!sheetKey.startsWith('sheet_')) continue;
    const table = dataObj[sheetKey] as TableSheet | null;
    if (!table || !isSummaryOrOutlineName(table.name)) continue;
    if (!isSpecialIndexLockEnabled_ACU(sheetKey)) continue;
    const colIndex = getSummaryIndexColumnIndex_ACU(table);
    if (colIndex >= 0) applySummaryIndexSequenceToTable_ACU(table, colIndex);
  }
}

function isSummaryOrOutlineName(name: unknown): boolean {
  const text = String(name ?? '');
  return /总结|纪要|大纲|摘要|summary|outline|chronicle/i.test(text);
}

// ─── Context tag filters ────────────────────────────────────────────────────

export function applyContextTagFilters_ACU(
  text: string,
  filters: {
    extractTags?: string;
    extractRules?: readonly unknown[] | null;
    excludeTags?: string;
    excludeRules?: readonly unknown[] | null;
  } = {},
): string {
  return applyContextTagFilters(text, {
    extractTags: filters.extractTags ?? '',
    extractRules: filters.extractRules,
    excludeTags: filters.excludeTags ?? '',
    excludeRules: filters.excludeRules,
  });
}

// ─── SQL console helpers ────────────────────────────────────────────────────

const READ_ONLY_FORBIDDEN_KEYWORDS = new Set([
  'ALTER', 'ANALYZE', 'ATTACH', 'BEGIN', 'COMMIT', 'CREATE', 'DELETE', 'DETACH',
  'DROP', 'INSERT', 'REINDEX', 'RELEASE', 'ROLLBACK', 'SAVEPOINT',
  'TRUNCATE', 'UPDATE', 'VACUUM',
]);

const READ_ONLY_ALLOWED_PRAGMAS = new Set([
  'table_info', 'table_xinfo', 'index_list', 'index_info', 'index_xinfo', 'foreign_key_list',
]);

interface SqlCodeToken {
  upper: string;
  depth: number;
}

function collectSqlCodeTokens(statement: string): SqlCodeToken[] {
  const tokens: SqlCodeToken[] = [];
  let depth = 0;
  let index = 0;
  while (index < statement.length) {
    const char = statement[index];
    const next = statement[index + 1];
    if (char === '-' && next === '-') {
      const lineEnd = statement.indexOf('\n', index + 2);
      index = lineEnd === -1 ? statement.length : lineEnd + 1;
      continue;
    }
    if (char === '/' && next === '*') {
      const commentEnd = statement.indexOf('*/', index + 2);
      index = commentEnd === -1 ? statement.length : commentEnd + 2;
      continue;
    }
    if (char === "'" || char === '"' || char === '`' || char === '[') {
      const close = char === '[' ? ']' : char;
      index += 1;
      while (index < statement.length) {
        if (statement[index] === close) {
          if (close !== ']' && statement[index + 1] === close) {
            index += 2;
            continue;
          }
          index += 1;
          break;
        }
        index += 1;
      }
      continue;
    }
    if (char === '(') {
      depth += 1;
      index += 1;
      continue;
    }
    if (char === ')') {
      depth = Math.max(0, depth - 1);
      index += 1;
      continue;
    }
    if (/[A-Za-z_]/.test(char)) {
      let end = index + 1;
      while (end < statement.length && /[A-Za-z0-9_$]/.test(statement[end])) end += 1;
      tokens.push({ upper: statement.slice(index, end).toUpperCase(), depth });
      index = end;
      continue;
    }
    index += 1;
  }
  return tokens;
}

function withMainStatementIsRead(tokens: readonly SqlCodeToken[], startIndex: number): boolean {
  for (let index = startIndex; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token.depth !== 0) continue;
    if (token.upper === 'SELECT' || token.upper === 'VALUES') return true;
    if (token.upper === 'INSERT' || token.upper === 'UPDATE' || token.upper === 'DELETE' || token.upper === 'REPLACE') {
      return false;
    }
  }
  return false;
}

export function isReadOnlySqlStatement_ACU(sql: unknown): boolean {
  const source = String(sql ?? '').trim();
  if (!source) return false;
  let statements: string[];
  try {
    statements = splitSqlStatementList(source);
  } catch {
    return false;
  }
  if (statements.length !== 1) return false;
  const statement = statements[0];
  const pragmaMatch = statement.match(/^PRAGMA\s+([A-Za-z_][A-Za-z0-9_]*)\s*(?:\(([^)]*)\))?\s*;?\s*$/i);
  if (pragmaMatch) {
    if (!READ_ONLY_ALLOWED_PRAGMAS.has(pragmaMatch[1].toLowerCase())) return false;
    if (!String(pragmaMatch[2] ?? '').trim()) return false;
    return !statement.includes('=');
  }
  const tokens = collectSqlCodeTokens(statement);
  if (tokens.length === 0) return false;
  if (tokens.some((token) => READ_ONLY_FORBIDDEN_KEYWORDS.has(token.upper))) return false;
  if (tokens[0].upper === 'PRAGMA') return false;
  let start = 0;
  if (tokens[0].upper === 'EXPLAIN') {
    if (tokens[1]?.upper === 'QUERY' && tokens[2]?.upper === 'PLAN') start = 3;
    else start = 1;
  }
  const first = tokens[start];
  if (!first) return false;
  if (first.upper === 'WITH') return withMainStatementIsRead(tokens, start + 1);
  return first.upper === 'SELECT';
}

function splitSqlStatementList(source: string): string[] {
  const statements: string[] = [];
  let current = '';
  let quote: string | null = null;
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index];
    const next = source[index + 1];
    if (quote) {
      current += char;
      if (char === quote) {
        if (quote !== ']' && next === quote) {
          current += next;
          index += 1;
        } else {
          quote = null;
        }
      }
      continue;
    }
    if (char === '-' && next === '-') {
      const lineEnd = source.indexOf('\n', index + 2);
      if (lineEnd === -1) break;
      current += ' ';
      index = lineEnd;
      continue;
    }
    if (char === '/' && next === '*') {
      const commentEnd = source.indexOf('*/', index + 2);
      if (commentEnd === -1) break;
      current += ' ';
      index = commentEnd + 1;
      continue;
    }
    if (char === "'" || char === '"' || char === '`') {
      quote = char;
      current += char;
      continue;
    }
    if (char === '[') {
      quote = ']';
      current += char;
      continue;
    }
    if (char === ';') {
      if (current.trim()) statements.push(current.trim());
      current = '';
      continue;
    }
    current += char;
  }
  if (quote) throw new Error('SQL 字符串字面量未闭合');
  if (current.trim()) statements.push(current.trim());
  return statements;
}

export function resolveCurrentRuntimeReadSql_ACU(sql: string): ReadQueryResolveResult_ACU {
  const source = String(sql ?? '');
  const normalized = normalizeSqlStructure(source);
  const data = currentJsonTableData_ACU;
  if (data && typeof data === 'object') {
    try {
      const mappings = buildSheetMappings(data as unknown as TableDatabase);
      return {
        sql: resolveMappedSqlIdentifiers(normalized, mappings),
        tableRebindCount: 0,
        columnRebindCount: 0,
      };
    } catch (error) {
      logWarn('[RuntimeSettingsBridge] 解析当前表格 SQL 映射失败，按原样执行:', error);
    }
  }
  return { sql: normalized, tableRebindCount: 0, columnRebindCount: 0 };
}
