
import { settings_ACU, currentChatFileIdentifier_ACU } from '../runtime/state-manager';
import { saveSettings_ACU, type SaveSettingsResult_ACU } from './settings-service';
import { bumpApiPresetRevision_ACU } from './api-preset-staleness';
import { logWarn_ACU } from '../../shared/utils';


export type ApiPresetApiMode_ACU = 'custom';

export type ReasoningEffort_ACU = 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra' | 'false' | 'auto';

export type CustomApiFormat_ACU = 'openai_compat' | 'openai_responses' | 'claude_messages' | 'gemini_interactions' | 'gemini_generate_content';

const CUSTOM_API_FORMATS_ACU: readonly CustomApiFormat_ACU[] = ['openai_compat', 'openai_responses', 'claude_messages', 'gemini_interactions', 'gemini_generate_content'];

export type ApiSendChannel_ACU = 'tavern' | 'direct';

export function normalizeApiSendChannel_ACU(value: unknown): ApiSendChannel_ACU {
  return value === 'direct' ? 'direct' : 'tavern';
}

export function normalizeCustomApiFormat_ACU(value: unknown): CustomApiFormat_ACU {
  const raw = String(value ?? '').trim();
  return (CUSTOM_API_FORMATS_ACU as readonly string[]).includes(raw) ? (raw as CustomApiFormat_ACU) : 'openai_compat';
}

export type ApiPromptPostProcessingValue_ACU =
  | ''
  | 'merge'
  | 'semi'
  | 'strict'
  | 'single'
  | 'merge_tools'
  | 'semi_tools'
  | 'strict_tools';

export const API_PROMPT_POST_PROCESSING_VALUES_ACU: readonly ApiPromptPostProcessingValue_ACU[] = [
  '',
  'merge',
  'semi',
  'strict',
  'single',
  'merge_tools',
  'semi_tools',
  'strict_tools',
];

export const API_PROMPT_POST_PROCESSING_DEFAULT_ACU: ApiPromptPostProcessingValue_ACU = 'strict';

export function normalizePromptPostProcessing_ACU(value: unknown): ApiPromptPostProcessingValue_ACU {
  if (typeof value !== 'string') return API_PROMPT_POST_PROCESSING_DEFAULT_ACU;
  const normalized = value.trim();
  if (normalized === '') return '';
  return (API_PROMPT_POST_PROCESSING_VALUES_ACU as readonly string[]).includes(normalized)
    ? (normalized as ApiPromptPostProcessingValue_ACU)
    : API_PROMPT_POST_PROCESSING_DEFAULT_ACU;
}

export interface ApiPresetApiConfig_ACU {
  url: string;
  apiKey: string;
  model: string;
  max_tokens: number;
  maxTokens?: number;
  temperature: number;
  bodyParams: string;
  excludeBodyParams: string;
  requestHeaders: string;
  streamingEnabled?: boolean;
  reasoningEffort?: ReasoningEffort_ACU;
  customApiFormat: CustomApiFormat_ACU;
  promptPostProcessing: ApiPromptPostProcessingValue_ACU;
  preserveMultipleSystem?: boolean;
  sendChannel?: ApiSendChannel_ACU;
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


export function normalizeApiMode_ACU(_value: unknown): ApiPresetApiMode_ACU {
  return 'custom';
}

export function normalizeApiConfig_ACU(value: any): ApiPresetApiConfig_ACU {
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const maxTokens = Number(source.max_tokens ?? source.maxTokens ?? 60000);
  const temperature = Number(source.temperature ?? 1);
  const rawStreaming = source.streamingEnabled;
  let streamingEnabled: boolean | undefined;
  if (rawStreaming === true || (typeof rawStreaming === 'string' && rawStreaming.trim().toLowerCase() === 'true')) streamingEnabled = true;
  else if (rawStreaming === false || (typeof rawStreaming === 'string' && rawStreaming.trim().toLowerCase() === 'false')) streamingEnabled = false;
  else streamingEnabled = undefined;
  const rawReasoning = String(source.reasoningEffort ?? '').trim().toLowerCase();
  const reasoningEffort = (['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'false', 'auto'] as const).includes(rawReasoning as any)
    ? (rawReasoning as ReasoningEffort_ACU)
    : undefined;
  return {
    url: typeof source.url === 'string' ? source.url : '',
    apiKey: typeof source.apiKey === 'string' ? source.apiKey : '',
    model: typeof source.model === 'string' ? source.model : '',
    max_tokens: Number.isFinite(maxTokens) && maxTokens >= 0 ? Math.floor(maxTokens) : 60000,
    maxTokens: Number.isFinite(maxTokens) && maxTokens >= 0 ? Math.floor(maxTokens) : 60000,
    temperature: Number.isFinite(temperature) ? temperature : 1,
    bodyParams: typeof source.bodyParams === 'string' ? source.bodyParams : '',
    excludeBodyParams: typeof source.excludeBodyParams === 'string' ? source.excludeBodyParams : '',
    requestHeaders: typeof source.requestHeaders === 'string' ? source.requestHeaders : '',
    customApiFormat: normalizeCustomApiFormat_ACU(source.customApiFormat),
    promptPostProcessing: normalizePromptPostProcessing_ACU(source.promptPostProcessing),
    preserveMultipleSystem: typeof source.preserveMultipleSystem === 'boolean' ? source.preserveMultipleSystem : true,
    sendChannel: normalizeApiSendChannel_ACU(source.sendChannel),
    ...(streamingEnabled !== undefined ? { streamingEnabled } : {}),
    ...(reasoningEffort ? { reasoningEffort } : {}),
    ...Object.fromEntries(
      Object.entries(source).filter(([key]) =>
        !['url', 'apiKey', 'model', 'useMainApi', 'max_tokens', 'maxTokens', 'temperature', 'bodyParams', 'excludeBodyParams', 'requestHeaders', 'streamingEnabled', 'reasoningEffort', 'customApiFormat', 'promptPostProcessing', 'preserveMultipleSystem', 'sendChannel'].includes(key)
      )
    ),
  };
}

export function normalizePreset_ACU(value: any): ApiPreset_ACU | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const name = typeof value.name === 'string' ? value.name.trim() : '';
  if (!name) return null;
  return {
    name,
    apiMode: normalizeApiMode_ACU(value.apiMode),
    apiConfig: normalizeApiConfig_ACU(value.apiConfig),
    nonPrefillSupport: value.nonPrefillSupport === true,
    publicServiceMode: value.publicServiceMode === true,
    jsonFormatOutput: value.jsonFormatOutput === true,
  };
}

export function normalizePresetList_ACU(value: unknown): ApiPreset_ACU[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const presets: ApiPreset_ACU[] = [];
  for (const raw of value) {
    const preset = normalizePreset_ACU(raw);
    if (!preset || seen.has(preset.name)) continue;
    seen.add(preset.name);
    presets.push(preset);
  }
  return presets;
}

export function ensureApiSettingsShape_ACU(): void {
  if (!Array.isArray(settings_ACU.apiPresets)) settings_ACU.apiPresets = [];
  settings_ACU.apiPresets = normalizePresetList_ACU(settings_ACU.apiPresets);
  if (typeof settings_ACU.defaultApiPresetName !== 'string') settings_ACU.defaultApiPresetName = '';
  if (
    !settings_ACU.apiPresetBindingsByChat ||
    typeof settings_ACU.apiPresetBindingsByChat !== 'object' ||
    Array.isArray(settings_ACU.apiPresetBindingsByChat)
  ) {
    settings_ACU.apiPresetBindingsByChat = {};
  }
  settings_ACU.apiMode = normalizeApiMode_ACU(settings_ACU.apiMode);
  if (!settings_ACU.apiConfig || typeof settings_ACU.apiConfig !== 'object' || Array.isArray(settings_ACU.apiConfig)) {
    settings_ACU.apiConfig = normalizeApiConfig_ACU(settings_ACU.apiConfig);
  }
  if (typeof settings_ACU.tavernProfile !== 'string') settings_ACU.tavernProfile = '';
  if (typeof settings_ACU.tableApiPreset !== 'string') settings_ACU.tableApiPreset = '';
  if (typeof settings_ACU.plotApiPreset !== 'string') settings_ACU.plotApiPreset = '';
  if (
    !settings_ACU.tableApiPresetOverridesByName ||
    typeof settings_ACU.tableApiPresetOverridesByName !== 'object' ||
    Array.isArray(settings_ACU.tableApiPresetOverridesByName)
  ) {
    settings_ACU.tableApiPresetOverridesByName = {};
  }
  if (
    !settings_ACU.plotTaskApiPresetOverridesById ||
    typeof settings_ACU.plotTaskApiPresetOverridesById !== 'object' ||
    Array.isArray(settings_ACU.plotTaskApiPresetOverridesById)
  ) {
    settings_ACU.plotTaskApiPresetOverridesById = {};
  }
  if (!settings_ACU.contentOptimizationSettings || typeof settings_ACU.contentOptimizationSettings !== 'object') {
    settings_ACU.contentOptimizationSettings = { apiPreset: '' };
  }
  if (typeof settings_ACU.contentOptimizationSettings.apiPreset !== 'string') {
    settings_ACU.contentOptimizationSettings.apiPreset = '';
  }
}


export function findPresetByName_ACU(presets: ApiPreset_ACU[], name: string): ApiPreset_ACU | null {
  const normalized = String(name || '').trim();
  return presets.find(p => p.name === normalized) ?? null;
}

export function getCurrentChatKey_ACU(): string {
  const raw = String(currentChatFileIdentifier_ACU || '').trim();
  return raw || 'unknown_chat';
}

export function getBoundPresetNameForChat_ACU(chatKey?: string): string {
  ensureApiSettingsShape_ACU();
  const key = chatKey || getCurrentChatKey_ACU();
  const binding = settings_ACU.apiPresetBindingsByChat[key] as ApiPresetBinding_ACU | undefined;
  if (!binding || typeof binding !== 'object') return '';
  const preset = findPresetByName_ACU(settings_ACU.apiPresets, binding.presetName);
  return preset ? preset.name : '';
}

export function findPresetMatchingCurrentApiConfig_ACU(presets: ApiPreset_ACU[]): ApiPreset_ACU | null {
  ensureApiSettingsShape_ACU();
  const current = normalizeApiConfig_ACU(settings_ACU.apiConfig);
  return presets.find(preset => (
    preset.apiConfig.url === current.url &&
    preset.apiConfig.apiKey === current.apiKey &&
    preset.apiConfig.model === current.model &&
    preset.apiConfig.max_tokens === current.max_tokens &&
    preset.apiConfig.temperature === current.temperature &&
    preset.apiConfig.bodyParams === current.bodyParams &&
    preset.apiConfig.excludeBodyParams === current.excludeBodyParams &&
    preset.apiConfig.requestHeaders === current.requestHeaders &&
    preset.apiConfig.promptPostProcessing === current.promptPostProcessing &&
    preset.apiConfig.customApiFormat === current.customApiFormat
  )) ?? null;
}

export function resolveDisplayedActiveApiPresetName_ACU(chatKey?: string): string {
  ensureApiSettingsShape_ACU();
  const defaultName = findPresetByName_ACU(settings_ACU.apiPresets, settings_ACU.defaultApiPresetName)
    ? settings_ACU.defaultApiPresetName
    : '';
  return getBoundPresetNameForChat_ACU(chatKey)
    || defaultName
    || findPresetMatchingCurrentApiConfig_ACU(settings_ACU.apiPresets)?.name
    || '';
}

export interface ResolvedApiPresetConfig_ACU {
  apiMode: ApiPresetApiMode_ACU;
  apiConfig: ApiPresetApiConfig_ACU;
  tavernProfile: string;
  resolved: boolean;
  nonPrefillSupport: boolean;
  publicServiceMode: boolean;
  jsonFormatOutput: boolean;
}

const PRESET_RESOLVE_CACHE_CAP_ACU = 8;
interface PresetResolveCacheEntry_ACU { settingsRef: unknown; fingerprint: string; result: ResolvedApiPresetConfig_ACU; }
const presetResolveCache_ACU = new Map<string, PresetResolveCacheEntry_ACU>();

function fingerprintPresetResolveInputs_ACU(normalized: string): string | null {
  try {
    const presets = (settings_ACU as any)?.apiPresets;
    const list = Array.isArray(presets) ? presets : [];
    const named = normalized ? list.find((item: any) => String(item?.name || '') === normalized) ?? null : null;
    return JSON.stringify([
      normalized,
      list.length,
      list.map((item: any) => String(item?.name || '')).join(','),
      named,
      (settings_ACU as any)?.apiMode,
      (settings_ACU as any)?.tavernProfile,
      (settings_ACU as any)?.nonPrefillSupport === true,
      (settings_ACU as any)?.apiConfig,
    ]);
  } catch {
    return null;
  }
}

function readPresetResolveCache_ACU(normalized: string): ResolvedApiPresetConfig_ACU | null {
  const fingerprint = fingerprintPresetResolveInputs_ACU(normalized);
  if (fingerprint === null) return null;
  const entry = presetResolveCache_ACU.get(normalized);
  if (!entry || entry.settingsRef !== settings_ACU || entry.fingerprint !== fingerprint) return null;
  return { ...entry.result };
}

function writePresetResolveCache_ACU(normalized: string, result: ResolvedApiPresetConfig_ACU): void {
  const fingerprint = fingerprintPresetResolveInputs_ACU(normalized);
  if (fingerprint === null) return;
  presetResolveCache_ACU.set(normalized, { settingsRef: settings_ACU, fingerprint, result });
  if (presetResolveCache_ACU.size > PRESET_RESOLVE_CACHE_CAP_ACU) {
    const oldest = presetResolveCache_ACU.keys().next();
    if (!oldest.done) presetResolveCache_ACU.delete(oldest.value);
  }
}

export function __clearPresetResolveCacheForTests_ACU(): void {
  presetResolveCache_ACU.clear();
}

function resolveApiConfigByPresetUncached_ACU(presetName: string): ResolvedApiPresetConfig_ACU {
  const normalized = String(presetName || '').trim();
  if (!normalized) {
    return {
      apiMode: settings_ACU.apiMode,
      apiConfig: settings_ACU.apiConfig,
      tavernProfile: settings_ACU.tavernProfile,
      resolved: false,
      nonPrefillSupport: settings_ACU.nonPrefillSupport === true,
      publicServiceMode: false,
      jsonFormatOutput: false,
    };
  }
  const preset = findPresetByName_ACU(settings_ACU.apiPresets, normalized);
  if (preset) {
    return {
      apiMode: preset.apiMode,
      apiConfig: preset.apiConfig,
      tavernProfile: settings_ACU.tavernProfile,
      resolved: true,
      nonPrefillSupport: preset.nonPrefillSupport === true,
      publicServiceMode: preset.publicServiceMode === true,
      jsonFormatOutput: preset.jsonFormatOutput === true,
    };
  }
  logWarn_ACU(`[API预设] 预设 "${normalized}" 不存在，返回当前配置（resolved=false）。`);
  return {
    apiMode: settings_ACU.apiMode,
    apiConfig: settings_ACU.apiConfig,
    tavernProfile: settings_ACU.tavernProfile,
    resolved: false,
    nonPrefillSupport: settings_ACU.nonPrefillSupport === true,
    publicServiceMode: false,
    jsonFormatOutput: false,
  };
}
export function resolveApiConfigByPreset_ACU(presetName: string): ResolvedApiPresetConfig_ACU {
  const normalized = String(presetName || '').trim();
  const hit = readPresetResolveCache_ACU(normalized);
  if (hit) return hit;
  const result = resolveApiConfigByPresetUncached_ACU(presetName);
  if (result.resolved || !normalized) writePresetResolveCache_ACU(normalized, { ...result });
  return result;
}


export function reconcileApiBindingForCurrentChat_ACU(): { applied: boolean; presetName: string } {
  ensureApiSettingsShape_ACU();
  const boundName = getBoundPresetNameForChat_ACU();
  if (!boundName) return { applied: false, presetName: '' };
  const preset = findPresetByName_ACU(settings_ACU.apiPresets, boundName);
  if (!preset) return { applied: false, presetName: '' };
  settings_ACU.apiMode = preset.apiMode;
  settings_ACU.apiConfig = JSON.parse(JSON.stringify(preset.apiConfig));
  return { applied: true, presetName: preset.name };
}


function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value ?? null));
}

function snapshotApiFields_ACU(): Record<string, unknown> {
  ensureApiSettingsShape_ACU();
  return {
    apiMode: settings_ACU.apiMode,
    apiConfig: clone(settings_ACU.apiConfig),
    tavernProfile: settings_ACU.tavernProfile,
    apiPresets: clone(settings_ACU.apiPresets),
    defaultApiPresetName: settings_ACU.defaultApiPresetName,
    apiPresetBindingsByChat: clone(settings_ACU.apiPresetBindingsByChat),
    tableApiPreset: settings_ACU.tableApiPreset,
    plotApiPreset: settings_ACU.plotApiPreset,
    tableApiPresetOverridesByName: clone(settings_ACU.tableApiPresetOverridesByName),
    plotTaskApiPresetOverridesById: clone(settings_ACU.plotTaskApiPresetOverridesById),
    contentOptimizationApiPreset: settings_ACU.contentOptimizationSettings?.apiPreset,
    tokenSavings: settings_ACU.tokenSavings == null ? settings_ACU.tokenSavings : clone(settings_ACU.tokenSavings),
  };
}

function restoreApiFields_ACU(snapshot: Record<string, unknown>): void {
  settings_ACU.apiMode = snapshot.apiMode;
  settings_ACU.apiConfig = clone(snapshot.apiConfig);
  settings_ACU.tavernProfile = snapshot.tavernProfile;
  settings_ACU.apiPresets = clone(snapshot.apiPresets);
  settings_ACU.defaultApiPresetName = snapshot.defaultApiPresetName;
  settings_ACU.apiPresetBindingsByChat = clone(snapshot.apiPresetBindingsByChat);
  settings_ACU.tableApiPreset = snapshot.tableApiPreset;
  settings_ACU.plotApiPreset = snapshot.plotApiPreset;
  settings_ACU.tableApiPresetOverridesByName = clone(snapshot.tableApiPresetOverridesByName);
  settings_ACU.plotTaskApiPresetOverridesById = clone(snapshot.plotTaskApiPresetOverridesById);
  if (settings_ACU.contentOptimizationSettings && typeof settings_ACU.contentOptimizationSettings === 'object') {
    settings_ACU.contentOptimizationSettings.apiPreset = snapshot.contentOptimizationApiPreset;
  }
  settings_ACU.tokenSavings = snapshot.tokenSavings;
}

function finalizeSave_ACU(snapshot: Record<string, unknown>): ApiPresetWriteResult_ACU {
  const saveResult = saveSettings_ACU();
  if (!saveResult.saved) {
    restoreApiFields_ACU(snapshot);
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

export function clearApiPresetReferences_ACU(presetName: string): void {
  const target = String(presetName || '').trim();
  if (!target) return;
  if (settings_ACU.tableApiPreset === target) settings_ACU.tableApiPreset = '';
  if (settings_ACU.plotApiPreset === target) settings_ACU.plotApiPreset = '';
  if (settings_ACU.contentOptimizationSettings?.apiPreset === target) {
    settings_ACU.contentOptimizationSettings.apiPreset = '';
  }
  if (settings_ACU.tableApiPresetOverridesByName && typeof settings_ACU.tableApiPresetOverridesByName === 'object') {
    for (const key of Object.keys(settings_ACU.tableApiPresetOverridesByName)) {
      if (settings_ACU.tableApiPresetOverridesByName[key] === target) {
        delete settings_ACU.tableApiPresetOverridesByName[key];
      }
    }
  }
  if (settings_ACU.plotTaskApiPresetOverridesById && typeof settings_ACU.plotTaskApiPresetOverridesById === 'object') {
    for (const key of Object.keys(settings_ACU.plotTaskApiPresetOverridesById)) {
      if (settings_ACU.plotTaskApiPresetOverridesById[key] === target) {
        delete settings_ACU.plotTaskApiPresetOverridesById[key];
      }
    }
  }
  if (settings_ACU.apiPresetBindingsByChat && typeof settings_ACU.apiPresetBindingsByChat === 'object') {
    for (const [chatKey, binding] of Object.entries(settings_ACU.apiPresetBindingsByChat) as Array<[string, ApiPresetBinding_ACU]>) {
      if (binding?.presetName === target) delete settings_ACU.apiPresetBindingsByChat[chatKey];
    }
  }
}

export function renameApiPresetReferences_ACU(oldName: string, newName: string): void {
  const oldN = String(oldName || '').trim();
  const newN = String(newName || '').trim();
  if (!oldN || !newN || oldN === newN) return;
  const now = Date.now();
  if (settings_ACU.tableApiPreset === oldN) settings_ACU.tableApiPreset = newN;
  if (settings_ACU.plotApiPreset === oldN) settings_ACU.plotApiPreset = newN;
  if (settings_ACU.contentOptimizationSettings?.apiPreset === oldN) {
    settings_ACU.contentOptimizationSettings.apiPreset = newN;
  }
  if (settings_ACU.tokenSavings?.compressionPreset === oldN) settings_ACU.tokenSavings.compressionPreset = newN;
  if (settings_ACU.tokenSavings?.auditPreset === oldN) settings_ACU.tokenSavings.auditPreset = newN;
  if (settings_ACU.tableApiPresetOverridesByName && typeof settings_ACU.tableApiPresetOverridesByName === 'object') {
    for (const key of Object.keys(settings_ACU.tableApiPresetOverridesByName)) {
      if (settings_ACU.tableApiPresetOverridesByName[key] === oldN) {
        settings_ACU.tableApiPresetOverridesByName[key] = newN;
      }
    }
  }
  if (settings_ACU.plotTaskApiPresetOverridesById && typeof settings_ACU.plotTaskApiPresetOverridesById === 'object') {
    for (const key of Object.keys(settings_ACU.plotTaskApiPresetOverridesById)) {
      if (settings_ACU.plotTaskApiPresetOverridesById[key] === oldN) {
        settings_ACU.plotTaskApiPresetOverridesById[key] = newN;
      }
    }
  }
  if (settings_ACU.apiPresetBindingsByChat && typeof settings_ACU.apiPresetBindingsByChat === 'object') {
    for (const binding of Object.values(settings_ACU.apiPresetBindingsByChat) as ApiPresetBinding_ACU[]) {
      if (binding?.presetName === oldN) {
        binding.presetName = newN;
        binding.updatedAt = now;
      }
    }
  }
}

export function setActivePresetForCurrentChat_ACU(name: string): ApiPresetWriteResult_ACU {
  ensureApiSettingsShape_ACU();
  const preset = findPresetByName_ACU(settings_ACU.apiPresets, name);
  if (!preset) {
    return { ok: false, code: 'not_found', changed: false, message: `预设 "${name}" 不存在。` };
  }
  const snapshot = snapshotApiFields_ACU();
  const chatKey = getCurrentChatKey_ACU();
  settings_ACU.apiPresetBindingsByChat[chatKey] = { presetName: preset.name, updatedAt: Date.now() };
  settings_ACU.apiMode = preset.apiMode;
  settings_ACU.apiConfig = clone(preset.apiConfig);
  return finalizeSave_ACU(snapshot);
}

export function saveApiPreset_ACU(presetInput: ApiPreset_ACU, originalName = ''): ApiPresetWriteResult_ACU {
  const preset = normalizePreset_ACU(presetInput);
  if (!preset) {
    return { ok: false, code: 'invalid_input', changed: false, message: '预设数据无效。' };
  }
  ensureApiSettingsShape_ACU();
  const snapshot = snapshotApiFields_ACU();
  const oldName = String(originalName || '').trim();
  const displayedActiveName = resolveDisplayedActiveApiPresetName_ACU();
  const existingByNewName = settings_ACU.apiPresets.findIndex((p: ApiPreset_ACU) => p.name === preset.name);
  if (existingByNewName >= 0 && settings_ACU.apiPresets[existingByNewName].name !== oldName) {
    return {
      ok: false,
      code: 'invalid_input',
      changed: false,
      message: `预设名称「${preset.name}」已存在，请换一个名称。`,
    };
  } else {
    const existingByOldName = oldName ? settings_ACU.apiPresets.findIndex((p: ApiPreset_ACU) => p.name === oldName) : -1;
    if (existingByOldName >= 0) settings_ACU.apiPresets[existingByOldName] = preset;
    else settings_ACU.apiPresets.push(preset);
  }

  if (!settings_ACU.defaultApiPresetName) settings_ACU.defaultApiPresetName = preset.name;
  if (oldName && settings_ACU.defaultApiPresetName === oldName) settings_ACU.defaultApiPresetName = preset.name;
  if (oldName && oldName !== preset.name) renameApiPresetReferences_ACU(oldName, preset.name);

  const boundName = getBoundPresetNameForChat_ACU();
  const shouldAutoSelect = !oldName
    ? !boundName || boundName === preset.name
    : boundName === oldName || boundName === preset.name;
  if (shouldAutoSelect && findPresetByName_ACU(settings_ACU.apiPresets, preset.name)) {
    settings_ACU.apiPresetBindingsByChat[getCurrentChatKey_ACU()] = {
      presetName: preset.name,
      updatedAt: Date.now(),
    };
    settings_ACU.apiMode = preset.apiMode;
    settings_ACU.apiConfig = clone(preset.apiConfig);
  } else if (oldName && displayedActiveName === oldName && findPresetByName_ACU(settings_ACU.apiPresets, preset.name)) {
    settings_ACU.apiMode = preset.apiMode;
    settings_ACU.apiConfig = clone(preset.apiConfig);
  }

  const result = finalizeSave_ACU(snapshot);
  if (!result.ok) return result;
  return { ...result, value: preset };
}

export function deleteApiPreset_ACU(name: string): ApiPresetWriteResult_ACU {
  ensureApiSettingsShape_ACU();
  const target = findPresetByName_ACU(settings_ACU.apiPresets, name);
  if (!target) {
    return { ok: false, code: 'not_found', changed: false, message: `预设 "${name}" 不存在。` };
  }
  const snapshot = snapshotApiFields_ACU();
  const chatKey = getCurrentChatKey_ACU();
  const boundBeforeDelete = getBoundPresetNameForChat_ACU();
  const wasActive = boundBeforeDelete === target.name;
  settings_ACU.apiPresets = settings_ACU.apiPresets.filter((p: ApiPreset_ACU) => p.name !== target.name);
  if (settings_ACU.defaultApiPresetName === target.name) {
    settings_ACU.defaultApiPresetName = settings_ACU.apiPresets[0]?.name ?? '';
  }
  clearApiPresetReferences_ACU(target.name);
  if (wasActive) {
    const fallbackName = settings_ACU.defaultApiPresetName || settings_ACU.apiPresets[0]?.name || '';
    if (fallbackName) {
      settings_ACU.apiPresetBindingsByChat[chatKey] = {
        presetName: fallbackName,
        updatedAt: Date.now(),
      };
      const fallback = findPresetByName_ACU(settings_ACU.apiPresets, fallbackName);
      if (fallback) {
        settings_ACU.apiMode = fallback.apiMode;
        settings_ACU.apiConfig = clone(fallback.apiConfig);
      }
    }
  }
  const result = finalizeSave_ACU(snapshot);
  if (!result.ok) return result;
  return { ...result, value: target.name };
}

export function setDefaultApiPreset_ACU(name: string): ApiPresetWriteResult_ACU {
  ensureApiSettingsShape_ACU();
  const preset = findPresetByName_ACU(settings_ACU.apiPresets, name);
  if (!preset) {
    return { ok: false, code: 'not_found', changed: false, message: `预设 "${name}" 不存在。` };
  }
  const snapshot = snapshotApiFields_ACU();
  settings_ACU.defaultApiPresetName = preset.name;
  return finalizeSave_ACU(snapshot);
}

export function saveCurrentConfigAsPreset_ACU(name: string): ApiPresetWriteResult_ACU {
  const preset: ApiPreset_ACU = {
    name: String(name || '').trim(),
    apiMode: normalizeApiMode_ACU(settings_ACU.apiMode),
    apiConfig: normalizeApiConfig_ACU(settings_ACU.apiConfig),
  };
  return saveApiPreset_ACU(preset);
}
