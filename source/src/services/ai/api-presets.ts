/**
 * API presets: normalization, effective-config resolution, CRUD helpers, and
 * client header spoofing presets.
 *
 * All persisted field names (`max_tokens`, `customApiFormat`, ...) are storage
 * contracts and intentionally mirror the legacy settings schema verbatim.
 */

import type {
  ApiConfig,
  ApiPreset,
  ApiPresetBinding,
  ApiPromptPostProcessing,
  ApiProviderType,
  ApiSendChannel,
  ClientHeaderPreset,
  ClientHeaderPresetId,
  ClientHeaderPresetSelection,
  ExtraPromptKind,
  ExtraPromptTarget,
  ExtraPromptTargets,
  ExtraPromptsConfig,
  ReasoningEffort,
} from '../../core/types/ai';
import {
  API_PROMPT_POST_PROCESSING_VALUES,
  API_PROVIDER_TYPES,
  CLIENT_HEADER_PRESET_NONE,
  EXTRA_PROMPT_KINDS,
  EXTRA_PROMPT_TARGET_KEYS,
  REASONING_EFFORTS,
} from '../../core/types/ai';
import { deepClone, stableStringify } from '../../core/utils/json';
import { logWarn } from '../../core/utils/logger';

// ── Constants ──────────────────────────────────────────────────────────────

export const DEFAULT_MAX_TOKENS = 60000;
export const DEFAULT_UNIQUE_SESSION_HEADER_NAME = 'x-unbirthdb-session';

const RESERVED_UNIQUE_SESSION_HEADER_NAMES = new Set([
  'authorization',
  'proxy-authorization',
  'host',
  'content-type',
  'content-length',
  'cookie',
  'set-cookie',
  'x-api-key',
  'x-goog-api-key',
  'x-csrf-token',
  'csrf-token',
  'anthropic-version',
  'anthropic-dangerous-direct-browser-access',
]);

const KNOWN_API_CONFIG_KEYS = new Set([
  'url',
  'apiKey',
  'model',
  'useMainApi',
  'max_tokens',
  'maxTokens',
  'contextLimitTokens',
  'maxConcurrency',
  'temperature',
  'bodyParams',
  'excludeBodyParams',
  'requestHeaders',
  'streamingEnabled',
  'reasoningEffort',
  'customApiFormat',
  'promptPostProcessing',
  'preserveMultipleSystem',
  'sendChannel',
  'extraPrompts',
  'uniqueSessionHeaderEnabled',
  'uniqueSessionHeaderName',
]);

// ── Scalar normalization ───────────────────────────────────────────────────

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function normalizeOptionalPositiveInt(value: unknown): number | undefined {
  if (typeof value === 'boolean') return undefined;
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'string' && value.trim() === '') return undefined;
  const raw = Number(value);
  if (!Number.isFinite(raw) || raw < 1) return undefined;
  return Math.floor(raw);
}

export function normalizeContextLimitTokens(value: unknown): number | undefined {
  return normalizeOptionalPositiveInt(value);
}

export function normalizeMaxConcurrency(value: unknown): number | undefined {
  return normalizeOptionalPositiveInt(value);
}

export function isValidUniqueSessionHeaderName(value: unknown): boolean {
  const trimmed = String(value ?? '').trim();
  if (!trimmed) return true;
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(trimmed)) return false;
  return !RESERVED_UNIQUE_SESSION_HEADER_NAMES.has(trimmed.toLowerCase());
}

export function normalizeUniqueSessionHeaderName(value: unknown): string {
  const trimmed = String(value ?? '').trim();
  if (!trimmed) return '';
  return isValidUniqueSessionHeaderName(trimmed) ? trimmed : '';
}

export function resolveUniqueSessionHeaderName(value: unknown): string {
  return normalizeUniqueSessionHeaderName(value) || DEFAULT_UNIQUE_SESSION_HEADER_NAME;
}

export function normalizeApiSendChannel(value: unknown): ApiSendChannel {
  return value === 'direct' ? 'direct' : 'tavern';
}

export function normalizeCustomApiFormat(value: unknown): ApiProviderType {
  const raw = String(value ?? '').trim();
  return (API_PROVIDER_TYPES as readonly string[]).includes(raw)
    ? (raw as ApiProviderType)
    : 'openai_compat';
}

export function normalizePromptPostProcessing(value: unknown): ApiPromptPostProcessing {
  // An explicit empty string means "unselected" and is preserved; missing/invalid falls back to strict.
  if (typeof value !== 'string') return 'strict';
  const normalized = value.trim();
  if (normalized === '') return '';
  return (API_PROMPT_POST_PROCESSING_VALUES as readonly string[]).includes(normalized)
    ? (normalized as ApiPromptPostProcessing)
    : 'strict';
}

function normalizeStreamingEnabled(value: unknown): boolean | undefined {
  if (value === true) return true;
  if (value === false) return false;
  if (typeof value === 'string') {
    const lowered = value.trim().toLowerCase();
    if (lowered === 'true') return true;
    if (lowered === 'false') return false;
  }
  return undefined;
}

function normalizeReasoningEffort(value: unknown): ReasoningEffort | undefined {
  const raw = String(value ?? '').trim().toLowerCase();
  return (REASONING_EFFORTS as readonly string[]).includes(raw) ? (raw as ReasoningEffort) : undefined;
}

// ── Extra prompts config ───────────────────────────────────────────────────

const NAMESPACE_EXTRA_PROMPT_TARGETS: Record<string, ExtraPromptTarget> = {
  'table-fill': 'fill',
  plot: 'plot',
  'agent-decision': 'agent',
  'agent-skillify': 'agent',
  'content-replace': 'optimize',
  'template-assistant': 'template',
  summary: 'summary',
  'worldbook-ai': 'worldbook',
  'token-savings': 'tokenSavings',
};

/** Namespace → feature bucket; continuation namespaces (`cont-*`) map dynamically. */
export function resolveExtraPromptTarget(namespace: unknown): ExtraPromptTarget | null {
  const value = typeof namespace === 'string' ? namespace : '';
  if (value.startsWith('cont-')) return 'continuation';
  return Object.prototype.hasOwnProperty.call(NAMESPACE_EXTRA_PROMPT_TARGETS, value)
    ? NAMESPACE_EXTRA_PROMPT_TARGETS[value]
    : null;
}

export function createEmptyExtraPromptTargets(): ExtraPromptTargets {
  return Object.fromEntries(EXTRA_PROMPT_TARGET_KEYS.map((key) => [key, false])) as ExtraPromptTargets;
}

export function createDefaultExtraPromptsConfig(): ExtraPromptsConfig {
  const result = {} as ExtraPromptsConfig;
  for (const kind of EXTRA_PROMPT_KINDS) result[kind] = createEmptyExtraPromptTargets();
  return result;
}

/** Accepts the legacy `{ enabled, targets }` shape alongside direct target maps. */
export function normalizeExtraPromptsConfig(raw: unknown): ExtraPromptsConfig {
  const source = isRecord(raw) ? raw : {};
  const result = {} as ExtraPromptsConfig;
  for (const kind of EXTRA_PROMPT_KINDS) {
    const item = source[kind];
    let targetSource: Record<string, unknown> = {};
    if (isRecord(item)) {
      if ('enabled' in item || 'targets' in item) {
        if (item.enabled === true && isRecord(item.targets)) targetSource = item.targets;
      } else {
        targetSource = item;
      }
    }
    result[kind] = Object.fromEntries(
      EXTRA_PROMPT_TARGET_KEYS.map((key) => [key, targetSource[key] === true]),
    ) as ExtraPromptTargets;
  }
  return result;
}

// ── Config / preset normalization ──────────────────────────────────────────

export function normalizeApiConfig(value: unknown): ApiConfig {
  const source = isRecord(value) ? value : {};
  const rawMaxTokens = Number(source.max_tokens ?? source.maxTokens ?? DEFAULT_MAX_TOKENS);
  const maxTokens = Number.isFinite(rawMaxTokens) && rawMaxTokens >= 0
    ? Math.floor(rawMaxTokens)
    : DEFAULT_MAX_TOKENS;
  const rawTemperature = Number(source.temperature ?? 1);
  const temperature = Number.isFinite(rawTemperature) ? rawTemperature : 1;
  const contextLimitTokens = normalizeContextLimitTokens(source.contextLimitTokens);
  const maxConcurrency = normalizeMaxConcurrency(source.maxConcurrency);
  const streamingEnabled = normalizeStreamingEnabled(source.streamingEnabled);
  const reasoningEffort = normalizeReasoningEffort(source.reasoningEffort);
  const uniqueSessionHeaderEnabled = source.uniqueSessionHeaderEnabled === true;
  const uniqueSessionHeaderName = normalizeUniqueSessionHeaderName(source.uniqueSessionHeaderName);

  const passthrough: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(source)) {
    if (!KNOWN_API_CONFIG_KEYS.has(key)) passthrough[key] = item;
  }

  return {
    url: typeof source.url === 'string' ? source.url : '',
    apiKey: typeof source.apiKey === 'string' ? source.apiKey : '',
    model: typeof source.model === 'string' ? source.model : '',
    max_tokens: maxTokens,
    maxTokens,
    temperature,
    bodyParams: typeof source.bodyParams === 'string' ? source.bodyParams : '',
    excludeBodyParams: typeof source.excludeBodyParams === 'string' ? source.excludeBodyParams : '',
    requestHeaders: typeof source.requestHeaders === 'string' ? source.requestHeaders : '',
    customApiFormat: normalizeCustomApiFormat(source.customApiFormat),
    promptPostProcessing: normalizePromptPostProcessing(source.promptPostProcessing),
    preserveMultipleSystem: typeof source.preserveMultipleSystem === 'boolean' ? source.preserveMultipleSystem : true,
    sendChannel: normalizeApiSendChannel(source.sendChannel),
    extraPrompts: normalizeExtraPromptsConfig(source.extraPrompts),
    ...(contextLimitTokens !== undefined ? { contextLimitTokens } : {}),
    ...(maxConcurrency !== undefined ? { maxConcurrency } : {}),
    ...(streamingEnabled !== undefined ? { streamingEnabled } : {}),
    ...(reasoningEffort ? { reasoningEffort } : {}),
    ...(uniqueSessionHeaderEnabled ? { uniqueSessionHeaderEnabled: true } : {}),
    ...(uniqueSessionHeaderName ? { uniqueSessionHeaderName } : {}),
    ...passthrough,
  };
}

export function normalizePreset(value: unknown): ApiPreset | null {
  if (!isRecord(value)) return null;
  const name = typeof value.name === 'string' ? value.name.trim() : '';
  if (!name) return null;
  return {
    name,
    apiMode: 'custom',
    apiConfig: normalizeApiConfig(value.apiConfig),
    nonPrefillSupport: value.nonPrefillSupport === true,
    publicServiceMode: value.publicServiceMode === true,
    jsonFormatOutput: value.jsonFormatOutput === true,
  };
}

export function normalizePresetList(value: unknown): ApiPreset[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const presets: ApiPreset[] = [];
  for (const raw of value) {
    const preset = normalizePreset(raw);
    if (!preset || seen.has(preset.name)) continue;
    seen.add(preset.name);
    presets.push(preset);
  }
  return presets;
}

// ── Settings source + resolution ───────────────────────────────────────────

/** Structural subset of persisted settings used for preset resolution. */
export interface ApiPresetSettingsSource {
  apiMode?: string;
  apiConfig?: unknown;
  tavernProfile?: string;
  apiPresets?: unknown;
  defaultApiPresetName?: string;
  apiPresetBindingsByChat?: Record<string, ApiPresetBinding>;
  tableApiPreset?: string;
  plotApiPreset?: string;
  tableApiPresetOverridesByName?: Record<string, string>;
  plotTaskApiPresetOverridesById?: Record<string, string>;
  contentOptimizationSettings?: { apiPreset?: string };
  tokenSavings?: { compressionPreset?: string; auditPreset?: string };
  nonPrefillSupport?: boolean;
  streamingEnabled?: boolean;
  reasoningEffort?: ReasoningEffort;
  currentChatId?: string;
}

export interface ResolvedApiConfig {
  apiMode: 'custom';
  apiConfig: ApiConfig;
  tavernProfile: string;
  resolved: boolean;
  /** Trimmed preset name as requested ('' when following current config). */
  presetName: string;
  /** Name usable as a limiter key; '' when the reference could not be resolved. */
  resolvedPresetName: string;
  nonPrefillSupport: boolean;
  publicServiceMode: boolean;
  jsonFormatOutput: boolean;
}

export interface ResolveApiConfigOptions {
  presetName?: string;
  namespace?: string;
  sheetName?: string;
  taskId?: string;
  /** Which token-savings preset slot to follow when namespace is `token-savings`. */
  tokenSavingsScope?: 'compression' | 'audit';
}

export function findPresetByName(presets: readonly ApiPreset[], name: string): ApiPreset | null {
  if (!Array.isArray(presets)) return null;
  const normalized = String(name || '').trim();
  if (!normalized) return null;
  return presets.find((preset) => preset.name === normalized) ?? null;
}

function currentConfigOf(source: ApiPresetSettingsSource): ApiConfig {
  return normalizeApiConfig(source.apiConfig);
}

export function resolvePresetConfig(
  presetName: string,
  source: ApiPresetSettingsSource = {},
): ResolvedApiConfig {
  const normalized = String(presetName || '').trim();
  const tavernProfile = typeof source.tavernProfile === 'string' ? source.tavernProfile : '';
  const fallback = (): ResolvedApiConfig => ({
    apiMode: 'custom',
    apiConfig: currentConfigOf(source),
    tavernProfile,
    resolved: false,
    presetName: normalized,
    resolvedPresetName: '',
    nonPrefillSupport: source.nonPrefillSupport === true,
    publicServiceMode: false,
    // No global settings counterpart exists for jsonFormatOutput, unlike nonPrefillSupport.
    jsonFormatOutput: false,
  });

  if (!normalized) return fallback();

  const preset = findPresetByName(normalizePresetList(source.apiPresets), normalized);
  if (!preset) {
    logWarn(`[API预设] 预设 "${normalized}" 不存在，返回当前配置（resolved=false）。`);
    return fallback();
  }
  return {
    apiMode: 'custom',
    apiConfig: preset.apiConfig,
    tavernProfile,
    resolved: true,
    presetName: preset.name,
    resolvedPresetName: preset.name,
    nonPrefillSupport: preset.nonPrefillSupport === true,
    publicServiceMode: preset.publicServiceMode === true,
    jsonFormatOutput: preset.jsonFormatOutput === true,
  };
}

/** Feature-level preset name before lookup: explicit > per-sheet/task override > feature default. */
export function resolveFeaturePresetName(
  source: ApiPresetSettingsSource,
  options: ResolveApiConfigOptions = {},
): string {
  const explicit = String(options.presetName ?? '').trim();
  if (explicit) return explicit;

  const namespace = String(options.namespace ?? '').trim();
  const sheetName = String(options.sheetName ?? '').trim();
  const taskId = String(options.taskId ?? '').trim();
  switch (namespace) {
    case 'table-fill': {
      if (sheetName) {
        const override = source.tableApiPresetOverridesByName?.[sheetName];
        if (typeof override === 'string' && override.trim()) return override.trim();
      }
      return String(source.tableApiPreset ?? '').trim();
    }
    case 'plot': {
      if (taskId) {
        const override = source.plotTaskApiPresetOverridesById?.[taskId];
        if (typeof override === 'string' && override.trim()) return override.trim();
      }
      return String(source.plotApiPreset ?? '').trim();
    }
    case 'content-replace':
      return String(source.contentOptimizationSettings?.apiPreset ?? '').trim();
    case 'token-savings':
      return String(
        options.tokenSavingsScope === 'audit'
          ? source.tokenSavings?.auditPreset ?? ''
          : source.tokenSavings?.compressionPreset ?? '',
      ).trim();
    default:
      return '';
  }
}

export function resolveEffectiveApiConfig(
  source: ApiPresetSettingsSource = {},
  options: ResolveApiConfigOptions = {},
): ResolvedApiConfig {
  const presetName = resolveFeaturePresetName(source, options);
  return resolvePresetConfig(presetName, source);
}

function isSameNormalizedApiConfig(left: ApiConfig, right: ApiConfig): boolean {
  return stableStringify(normalizeApiConfig(left)) === stableStringify(normalizeApiConfig(right));
}

export function findPresetMatchingCurrentApiConfig(
  presets: readonly ApiPreset[],
  currentConfig?: unknown,
): ApiPreset | null {
  const current = normalizeApiConfig(currentConfig);
  return presets.find((preset) => isSameNormalizedApiConfig(normalizeApiConfig(preset.apiConfig), current)) ?? null;
}

/** Limiter bucket key: explicit name > chat binding > default preset > current-config match. */
export function resolvePresetConcurrencyKey(
  presetName: string | undefined,
  source: ApiPresetSettingsSource = {},
  chatKey?: string,
): string {
  const normalized = String(presetName ?? '').trim();
  if (normalized) return normalized;

  const presets = normalizePresetList(source.apiPresets);
  if (presets.length > 0) {
    const hasPresetNamed = (name: string): boolean => Boolean(name) && presets.some((preset) => preset.name === name);

    const key = String(chatKey ?? source.currentChatId ?? '').trim() || 'unknown_chat';
    const boundName = String(source.apiPresetBindingsByChat?.[key]?.presetName ?? '').trim();
    if (hasPresetNamed(boundName)) return boundName;

    const defaultName = String(source.defaultApiPresetName ?? '').trim();
    if (hasPresetNamed(defaultName)) return defaultName;

    const matched = findPresetMatchingCurrentApiConfig(presets, source.apiConfig);
    if (matched?.name) return matched.name;
  }
  return '_current_config';
}

export function getBoundPresetNameForChat(source: ApiPresetSettingsSource, chatKey?: string): string {
  const key = String(chatKey ?? source.currentChatId ?? '').trim() || 'unknown_chat';
  const binding = source.apiPresetBindingsByChat?.[key];
  if (!binding || typeof binding !== 'object') return '';
  const preset = findPresetByName(normalizePresetList(source.apiPresets), binding.presetName);
  return preset ? preset.name : '';
}

export function resolveDisplayedActivePresetName(
  source: ApiPresetSettingsSource,
  chatKey?: string,
): string {
  const presets = normalizePresetList(source.apiPresets);
  const bound = getBoundPresetNameForChat(source, chatKey);
  if (bound) return bound;
  const defaultName = String(source.defaultApiPresetName ?? '').trim();
  if (defaultName && presets.some((preset) => preset.name === defaultName)) return defaultName;
  return findPresetMatchingCurrentApiConfig(presets, source.apiConfig)?.name ?? '';
}

// ── Settings shape + CRUD helpers (pure, in-memory; caller persists) ───────

export type ApiPresetWriteCode = 'ok' | 'invalid_input' | 'not_found';

export interface ApiPresetWriteResult {
  ok: boolean;
  code: ApiPresetWriteCode;
  changed: boolean;
  value?: unknown;
  message?: string;
}

export interface ApiPresetWriteOptions {
  chatKey?: string;
  displayedActiveName?: string;
}

export function ensureApiSettingsShape(source: ApiPresetSettingsSource): void {
  source.apiPresets = normalizePresetList(source.apiPresets);
  if (typeof source.defaultApiPresetName !== 'string') source.defaultApiPresetName = '';
  if (!isRecord(source.apiPresetBindingsByChat)) source.apiPresetBindingsByChat = {};
  source.apiMode = 'custom';
  if (!isRecord(source.apiConfig)) source.apiConfig = normalizeApiConfig(source.apiConfig);
  if (typeof source.tavernProfile !== 'string') source.tavernProfile = '';
  if (typeof source.tableApiPreset !== 'string') source.tableApiPreset = '';
  if (typeof source.plotApiPreset !== 'string') source.plotApiPreset = '';
  if (!isRecord(source.tableApiPresetOverridesByName)) source.tableApiPresetOverridesByName = {};
  if (!isRecord(source.plotTaskApiPresetOverridesById)) source.plotTaskApiPresetOverridesById = {};
  if (!isRecord(source.contentOptimizationSettings)) {
    source.contentOptimizationSettings = { apiPreset: '' };
  }
  if (typeof source.contentOptimizationSettings.apiPreset !== 'string') {
    source.contentOptimizationSettings.apiPreset = '';
  }
}

function presetsOf(source: ApiPresetSettingsSource): ApiPreset[] {
  return Array.isArray(source.apiPresets) ? (source.apiPresets as ApiPreset[]) : [];
}

export function clearApiPresetReferences(source: ApiPresetSettingsSource, presetName: string): void {
  const target = String(presetName || '').trim();
  if (!target) return;
  if (source.tableApiPreset === target) source.tableApiPreset = '';
  if (source.plotApiPreset === target) source.plotApiPreset = '';
  if (source.contentOptimizationSettings?.apiPreset === target) source.contentOptimizationSettings.apiPreset = '';
  if (source.tokenSavings?.compressionPreset === target) source.tokenSavings.compressionPreset = '';
  if (source.tokenSavings?.auditPreset === target) source.tokenSavings.auditPreset = '';
  if (isRecord(source.tableApiPresetOverridesByName)) {
    for (const key of Object.keys(source.tableApiPresetOverridesByName)) {
      if (source.tableApiPresetOverridesByName[key] === target) delete source.tableApiPresetOverridesByName[key];
    }
  }
  if (isRecord(source.plotTaskApiPresetOverridesById)) {
    for (const key of Object.keys(source.plotTaskApiPresetOverridesById)) {
      if (source.plotTaskApiPresetOverridesById[key] === target) delete source.plotTaskApiPresetOverridesById[key];
    }
  }
  if (isRecord(source.apiPresetBindingsByChat)) {
    for (const [key, binding] of Object.entries(source.apiPresetBindingsByChat)) {
      if (binding?.presetName === target) delete source.apiPresetBindingsByChat[key];
    }
  }
}

export function renameApiPresetReferences(
  source: ApiPresetSettingsSource,
  oldName: string,
  newName: string,
  now: number = Date.now(),
): void {
  const oldNormalized = String(oldName || '').trim();
  const newNormalized = String(newName || '').trim();
  if (!oldNormalized || !newNormalized || oldNormalized === newNormalized) return;
  if (source.tableApiPreset === oldNormalized) source.tableApiPreset = newNormalized;
  if (source.plotApiPreset === oldNormalized) source.plotApiPreset = newNormalized;
  if (source.contentOptimizationSettings?.apiPreset === oldNormalized) {
    source.contentOptimizationSettings.apiPreset = newNormalized;
  }
  if (source.tokenSavings?.compressionPreset === oldNormalized) source.tokenSavings.compressionPreset = newNormalized;
  if (source.tokenSavings?.auditPreset === oldNormalized) source.tokenSavings.auditPreset = newNormalized;
  if (isRecord(source.tableApiPresetOverridesByName)) {
    for (const key of Object.keys(source.tableApiPresetOverridesByName)) {
      if (source.tableApiPresetOverridesByName[key] === oldNormalized) {
        source.tableApiPresetOverridesByName[key] = newNormalized;
      }
    }
  }
  if (isRecord(source.plotTaskApiPresetOverridesById)) {
    for (const key of Object.keys(source.plotTaskApiPresetOverridesById)) {
      if (source.plotTaskApiPresetOverridesById[key] === oldNormalized) {
        source.plotTaskApiPresetOverridesById[key] = newNormalized;
      }
    }
  }
  if (isRecord(source.apiPresetBindingsByChat)) {
    for (const binding of Object.values(source.apiPresetBindingsByChat)) {
      if (binding?.presetName === oldNormalized) {
        binding.presetName = newNormalized;
        binding.updatedAt = now;
      }
    }
  }
}

function applyActiveConfig(source: ApiPresetSettingsSource, preset: ApiPreset): void {
  source.apiMode = preset.apiMode;
  source.apiConfig = deepClone(preset.apiConfig);
}

export function setActivePresetForChat(
  source: ApiPresetSettingsSource,
  name: string,
  chatKey?: string,
  now: number = Date.now(),
): ApiPresetWriteResult {
  ensureApiSettingsShape(source);
  const preset = findPresetByName(presetsOf(source), name);
  if (!preset) {
    return { ok: false, code: 'not_found', changed: false, message: `预设 "${name}" 不存在。` };
  }
  const key = String(chatKey ?? source.currentChatId ?? '').trim() || 'unknown_chat';
  (source.apiPresetBindingsByChat as Record<string, ApiPresetBinding>)[key] = {
    presetName: preset.name,
    updatedAt: now,
  };
  applyActiveConfig(source, preset);
  return { ok: true, code: 'ok', changed: true, value: preset.name };
}

/**
 * Saves or renames a preset. Rename atomically rewrites all preset references;
 * duplicate target names are rejected to avoid silent overwrite.
 */
export function saveApiPreset(
  source: ApiPresetSettingsSource,
  presetInput: unknown,
  originalName = '',
  options: ApiPresetWriteOptions = {},
): ApiPresetWriteResult {
  const preset = normalizePreset(presetInput);
  if (!preset) {
    return { ok: false, code: 'invalid_input', changed: false, message: '预设数据无效。' };
  }
  ensureApiSettingsShape(source);
  const presets = presetsOf(source);
  const oldName = String(originalName || '').trim();
  const chatKey = String(options.chatKey ?? source.currentChatId ?? '').trim() || 'unknown_chat';
  const displayedActiveName = options.displayedActiveName ?? resolveDisplayedActivePresetName(source, chatKey);

  const existingByNewName = presets.findIndex((item) => item.name === preset.name);
  if (existingByNewName >= 0 && presets[existingByNewName].name !== oldName) {
    return {
      ok: false,
      code: 'invalid_input',
      changed: false,
      message: `预设名称「${preset.name}」已存在，请换一个名称。`,
    };
  }
  const existingByOldName = oldName ? presets.findIndex((item) => item.name === oldName) : -1;
  if (existingByOldName >= 0) presets[existingByOldName] = preset;
  else presets.push(preset);

  if (!source.defaultApiPresetName) source.defaultApiPresetName = preset.name;
  if (oldName && source.defaultApiPresetName === oldName) source.defaultApiPresetName = preset.name;
  if (oldName && oldName !== preset.name) renameApiPresetReferences(source, oldName, preset.name);

  const boundName = getBoundPresetNameForChat(source, chatKey);
  const shouldAutoSelect = !oldName
    ? !boundName || boundName === preset.name
    : boundName === oldName || boundName === preset.name;
  if (shouldAutoSelect && findPresetByName(presets, preset.name)) {
    (source.apiPresetBindingsByChat as Record<string, ApiPresetBinding>)[chatKey] = {
      presetName: preset.name,
      updatedAt: Date.now(),
    };
    applyActiveConfig(source, preset);
  } else if (oldName && displayedActiveName === oldName && findPresetByName(presets, preset.name)) {
    // Editing the displayed active preset (via default or config match) must keep current config in sync.
    applyActiveConfig(source, preset);
  }
  return { ok: true, code: 'ok', changed: true, value: preset };
}

export function deleteApiPreset(
  source: ApiPresetSettingsSource,
  name: string,
  options: { chatKey?: string } = {},
): ApiPresetWriteResult {
  ensureApiSettingsShape(source);
  const presets = presetsOf(source);
  const target = findPresetByName(presets, name);
  if (!target) {
    return { ok: false, code: 'not_found', changed: false, message: `预设 "${name}" 不存在。` };
  }
  const chatKey = String(options.chatKey ?? source.currentChatId ?? '').trim() || 'unknown_chat';
  const boundBeforeDelete = getBoundPresetNameForChat(source, chatKey);
  const wasActive = boundBeforeDelete === target.name;

  source.apiPresets = presets.filter((preset) => preset.name !== target.name);
  const remaining = presetsOf(source);
  if (source.defaultApiPresetName === target.name) {
    source.defaultApiPresetName = remaining[0]?.name ?? '';
  }
  clearApiPresetReferences(source, target.name);
  if (wasActive) {
    const fallbackName = source.defaultApiPresetName || remaining[0]?.name || '';
    if (fallbackName) {
      (source.apiPresetBindingsByChat as Record<string, ApiPresetBinding>)[chatKey] = {
        presetName: fallbackName,
        updatedAt: Date.now(),
      };
      const fallback = findPresetByName(remaining, fallbackName);
      if (fallback) applyActiveConfig(source, fallback);
    }
  }
  return { ok: true, code: 'ok', changed: true, value: target.name };
}

export function setDefaultApiPreset(source: ApiPresetSettingsSource, name: string): ApiPresetWriteResult {
  ensureApiSettingsShape(source);
  const preset = findPresetByName(presetsOf(source), name);
  if (!preset) {
    return { ok: false, code: 'not_found', changed: false, message: `预设 "${name}" 不存在。` };
  }
  source.defaultApiPresetName = preset.name;
  return { ok: true, code: 'ok', changed: true, value: preset.name };
}

export function saveCurrentConfigAsPreset(
  source: ApiPresetSettingsSource,
  name: string,
  options: ApiPresetWriteOptions = {},
): ApiPresetWriteResult {
  ensureApiSettingsShape(source);
  const preset: ApiPreset = {
    name: String(name || '').trim(),
    apiMode: 'custom',
    apiConfig: normalizeApiConfig(source.apiConfig),
  };
  return saveApiPreset(source, preset, '', options);
}

// ── Client header spoofing presets ─────────────────────────────────────────

export const CLIENT_HEADER_PRESETS: readonly ClientHeaderPreset[] = [
  {
    id: 'claude-code',
    label: 'Claude Code CLI',
    headers: [
      'x-app: cli',
      'User-Agent: claude-cli/2.1.332 (external, cli)',
    ],
  },
  {
    id: 'zcode',
    label: 'Z Code',
    headers: [
      'HTTP-Referer: https://zcode.z.ai/',
      'X-Title: Z Code@electron',
      'User-Agent: ZCode/4.0.0',
    ],
  },
  {
    id: 'codex-cli',
    label: 'OpenAI Codex CLI',
    headers: [
      'originator: codex_cli_rs',
      'User-Agent: codex_cli_rs/0.172.0 (Windows 10.0; x86_64) WindowsTerminal',
    ],
  },
  {
    id: 'gemini-cli',
    label: 'Gemini CLI',
    headers: [
      'User-Agent: GeminiCLI/0.71.1/gemini-2.5-pro (win32; x64; terminal)',
    ],
  },
  {
    id: 'qwen-code',
    label: 'Qwen Code',
    headers: [
      'User-Agent: QwenCode/0.29.1 (win32; x64)',
    ],
  },
  {
    id: 'roo-code',
    label: 'Roo Code',
    headers: [
      'HTTP-Referer: https://github.com/RooVetGit/Roo-Cline',
      'X-Title: Roo Code',
      'User-Agent: RooCode/3.54.0',
    ],
  },
  {
    id: 'opencode',
    label: 'OpenCode',
    headers: [
      'HTTP-Referer: https://opencode.ai/',
      'X-Title: opencode',
    ],
  },
  {
    id: 'kilo-code',
    label: 'Kilo Code',
    headers: [
      'HTTP-Referer: https://kilo.ai/',
      'X-Title: Kilo Code',
    ],
  },
  {
    id: 'grok-build',
    label: 'Grok Build',
    headers: [
      'User-Agent: grok-shell/1.0.92 (windows; x86_64)',
    ],
  },
  {
    id: 'mimo-code',
    label: 'MiMo Code',
    headers: [
      'User-Agent: mimocode/latest/0.1.18/cli',
      'HTTP-Referer: https://mimo.xiaomi.com/coder/',
      'X-Title: mimocode',
    ],
  },
  {
    id: 'deepseek-harness',
    label: 'DeepSeek Harness',
    headers: [
      'User-Agent: deepseek-harness/0.2.2-rc.5 (+https://github.com/deepseek-ai/deepseek-harness)',
    ],
  },
  {
    id: 'openclaw',
    label: 'OpenClaw',
    headers: [
      'User-Agent: openclaw/2026.11.12',
      'HTTP-Referer: https://openclaw.ai',
      'X-OpenRouter-Title: OpenClaw',
    ],
  },
  {
    id: 'open-design',
    label: 'OpenDesign',
    headers: [
      'APP-Code: DMCY9912',
    ],
  },
  {
    id: 'cline',
    label: 'Cline',
    headers: [
      'HTTP-Referer: https://cline.bot',
      'X-Title: Cline',
      'User-Agent: Cline/3.0.76',
    ],
  },
  {
    id: 'iflow',
    label: 'iFlow CLI',
    headers: [
      'User-Agent: iFlowCLI/0.5.19 (win32; x64)',
    ],
  },
  {
    id: 'cherry-studio',
    label: 'Cherry Studio',
    headers: [
      'HTTP-Referer: https://cherry-ai.com',
      'X-Title: Cherry Studio',
    ],
  },
  {
    id: 'lobehub',
    label: 'LobeHub',
    headers: [
      'HTTP-Referer: https://lobehub.com',
      'X-OpenRouter-Title: LobeHub',
    ],
  },
  {
    id: 'goose',
    label: 'Goose',
    headers: [
      'HTTP-Referer: https://goose-docs.ai',
      'X-Title: goose',
    ],
  },
  {
    id: 'continue',
    label: 'Continue',
    headers: [
      'HTTP-Referer: https://www.continue.dev/',
      'X-OpenRouter-Title: Continue',
    ],
  },
  {
    id: 'librechat',
    label: 'LibreChat',
    headers: [
      'HTTP-Referer: https://librechat.ai',
      'X-Title: LibreChat',
      'X-OpenRouter-Title: LibreChat',
    ],
  },
  {
    id: 'hermes-agent',
    label: 'Hermes Agent',
    headers: [
      'HTTP-Referer: https://hermes-agent.nousresearch.com',
      'X-Title: Hermes Agent',
    ],
  },
];

function headerKeyOf(line: string): string {
  const index = line.indexOf(':');
  return (index === -1 ? line : line.slice(0, index)).trim().toLowerCase();
}

function headerValueOf(line: string): string {
  const index = line.indexOf(':');
  return (index === -1 ? '' : line.slice(index + 1)).trim().toLowerCase();
}

/** Union of all identity keys owned by header presets (lowercase). */
export const MANAGED_CLIENT_HEADER_KEYS: ReadonlySet<string> = new Set(
  CLIENT_HEADER_PRESETS.flatMap((preset) => preset.headers.map(headerKeyOf)),
);

export function getClientHeaderPreset(id: unknown): ClientHeaderPreset | null {
  const normalized = String(id ?? '').trim();
  return CLIENT_HEADER_PRESETS.find((preset) => preset.id === normalized) ?? null;
}

/** Returns the exact `Name: Value` lines for a selection; `__none__` yields none. */
export function buildClientHeaderPresetHeaders(
  selection: ClientHeaderPresetSelection | string,
): string[] {
  const preset = getClientHeaderPreset(selection);
  return preset ? [...preset.headers] : [];
}

export function stripManagedClientHeaders(currentHeaders: string): string {
  return String(currentHeaders || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !MANAGED_CLIENT_HEADER_KEYS.has(headerKeyOf(line)))
    .join('\n');
}

/** Merges a preset into existing header text, removing stale managed keys first. */
export function applyClientHeaderPreset(
  currentHeaders: string,
  preset: ClientHeaderPreset | ClientHeaderPresetSelection | string,
): string {
  if (preset === CLIENT_HEADER_PRESET_NONE) return stripManagedClientHeaders(currentHeaders);
  const resolved = typeof preset === 'string' ? getClientHeaderPreset(preset) : preset;
  if (!resolved) return String(currentHeaders || '');
  const existingLines = String(currentHeaders || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const presetLines = resolved.headers.map((line) => line.trim()).filter(Boolean);
  const kept = existingLines.filter((line) => !MANAGED_CLIENT_HEADER_KEYS.has(headerKeyOf(line)));
  return [...kept, ...presetLines].join('\n');
}

/** Matches by key + value (case-insensitive); key-only matching misidentifies presets. */
export function matchClientHeaderPreset(currentHeaders: string): ClientHeaderPresetId | '' {
  const lines = String(currentHeaders || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const byKey = new Map<string, Set<string>>();
  for (const line of lines) {
    const key = headerKeyOf(line);
    if (!byKey.has(key)) byKey.set(key, new Set());
    byKey.get(key)!.add(headerValueOf(line));
  }
  for (const preset of CLIENT_HEADER_PRESETS) {
    const allMatch = preset.headers.every((line) => byKey.get(headerKeyOf(line))?.has(headerValueOf(line)));
    if (allMatch) return preset.id;
  }
  return '';
}

export function hasManagedClientKeys(currentHeaders: string): boolean {
  return String(currentHeaders || '')
    .split(/\r?\n/)
    .some((line) => line.trim() && MANAGED_CLIENT_HEADER_KEYS.has(headerKeyOf(line)));
}

/** Applies a dropdown selection; `__none__` strips all managed keys. */
export function selectClientHeaderPreset(
  currentHeaders: string,
  selection: ClientHeaderPresetSelection | string,
): string {
  if (selection === CLIENT_HEADER_PRESET_NONE) return stripManagedClientHeaders(currentHeaders);
  return applyClientHeaderPreset(currentHeaders, selection);
}
