/**
 * api-preset-store — API 页状态边界（vnext 适配）
 *
 * Vue 组件只读写本 store；本 store 通过 vnext `services.settings` + `services.ai`
 * 管理预设与连接测试。未绑定 ui-bridge 时优雅降级为内存态，避免组件测试崩溃。
 */
import { defineStore } from 'pinia';
import {
  assertSafeHttpEndpoint,
  getCurrentChatId,
  getUiBridge,
  readSectionFromSettings,
} from '../../ui-bridge';
import type { ApiPresetConfig, ApiProtocolFormat, ExtraPromptsConfig } from '../../domain/contracts';
import {
  buildCustomIncludeHeaderLines,
  buildDirectModelListRequest,
  detectEmbeddedProviderError,
  sanitizeProviderErrorText,
} from '../../domain/ai/protocol-adapter';
import { FEATURE_PRESET_ROLES, normalizeApiPreset } from '../../domain/settings/api-preset-manager';
import { bumpApiPresetRevision_ACU } from '../composables/useApiPresetStaleness';

export type AcuV2ApiMode = 'custom';

export type ApiSendChannel = 'tavern' | 'direct';
export type CustomApiFormat =
  | 'openai_compat'
  | 'openai_responses'
  | 'claude_messages'
  | 'gemini_interactions'
  | 'gemini_generate_content';

export interface AcuV2ApiConfig {
  url: string;
  apiKey: string;
  model: string;
  useMainApi?: boolean;
  max_tokens?: number;
  temperature?: number;
  bodyParams?: string;
  excludeBodyParams?: string;
  requestHeaders?: string;
  customApiFormat?: CustomApiFormat | string;
  promptPostProcessing?: string;
  preserveMultipleSystem?: boolean;
  sendChannel?: ApiSendChannel;
  uniqueSessionHeaderEnabled?: boolean;
  uniqueSessionHeaderName?: string;
  jsonFormatOutput?: boolean;
  contextLimitTokens?: number | '';
  maxConcurrency?: number | '';
  topP?: number;
  top_p?: number;
}

export interface AcuV2ApiPreset {
  /** Canonical domain preset id (e.g. migrated `preset_*`); preserved across saves/renames. */
  id?: string;
  name: string;
  apiMode: AcuV2ApiMode;
  apiConfig: AcuV2ApiConfig;
  useMainApi?: boolean;
  tavernProfile?: string;
  streamingEnabled?: boolean;
  nonPrefillSupport?: boolean;
  reasoningEffort?: string;
  publicServiceMode?: boolean;
  jsonFormatOutput?: boolean;
  contextLimitTokens?: number;
  maxConcurrency?: number;
  topP?: number;
  extraPrompts?: ExtraPromptsConfig;
}

export interface AcuV2ApiPresetBinding {
  presetName: string;
  updatedAt?: number;
}

export interface ApiPresetWriteResult {
  ok: boolean;
  error?: string;
}

export interface ApiConnectionTestResult {
  ok: boolean;
  elapsedMs: number;
  reply?: string;
  model?: string;
  note?: string;
  status?: number;
  error?: string;
}

interface ApiPresetState {
  presets: AcuV2ApiPreset[];
  defaultApiPresetName: string;
  activePresetName: string;
  selectedPresetName: string;
  currentConfigReady: boolean;
  currentConfigLabel: string;
  currentChatKey: string;
  /** Last settings-write failure message ('' when the last write succeeded). */
  lastWriteError: string;
  modelOptions: string[];
  modelLoadStatus: 'idle' | 'loading' | 'success' | 'error';
  modelLoadError: string;
  modelListGeneration: number;
}

const SECTION_API_PRESETS = 'apiPresets';
const SECTION_DEFAULT_API_PRESET = 'defaultApiPresetName';
const SECTION_API_BINDINGS = 'apiPresetBindingsByChat';
const SECTION_API_CONFIG = 'apiConfig';
const TAVERN_STATUS_URL = '/api/backends/chat-completions/status';
const MODEL_PROBE_TIMEOUT_MS = 15_000;
const CUSTOM_API_FORMAT_WHITELIST: ReadonlySet<string> = new Set([
  'openai_compat',
  'openai_responses',
  'claude_messages',
  'gemini_interactions',
  'gemini_generate_content',
]);

// In-memory fallback state used only when ui-bridge is unbound (e.g. standalone unit tests).
let fallbackPresets: AcuV2ApiPreset[] = [];
let fallbackDefaultName = '';
let fallbackBindings: Record<string, AcuV2ApiPresetBinding> = {};
let fallbackCurrentConfig: AcuV2ApiConfig = { url: '', apiKey: '', model: '' };

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value ?? null));
}

function protocolFromFormat(format?: string): ApiProtocolFormat {
  if (format === 'claude_messages') return 'anthropic';
  if (format === 'gemini_interactions' || format === 'gemini_generate_content') return 'gemini';
  return 'openai';
}

function formatFromProtocol(protocol: ApiProtocolFormat): CustomApiFormat {
  if (protocol === 'anthropic') return 'claude_messages';
  if (protocol === 'gemini') return 'gemini_generate_content';
  return 'openai_compat';
}

function normalizeConfig(raw: Partial<AcuV2ApiConfig> | undefined): AcuV2ApiConfig {
  const src = raw ?? {};
  return {
    ...src,
    url: String(src.url ?? ''),
    apiKey: String(src.apiKey ?? ''),
    model: String(src.model ?? ''),
  };
}

function fromVnextPreset(preset: ApiPresetConfig): AcuV2ApiPreset {
  const customApiFormat = preset.customApiFormat || formatFromProtocol(preset.protocol);
  const requestHeaders =
    preset.requestHeadersRaw !== undefined
      ? preset.requestHeadersRaw
      : Object.keys(preset.customHeaders).length
        ? Object.entries(preset.customHeaders).map(([k, v]) => `${k}: ${v}`).join('\n')
        : '';

  const apiConfig: AcuV2ApiConfig = {
    url: preset.endpoint,
    apiKey: preset.apiKey,
    model: preset.model,
    max_tokens: preset.maxTokens,
    temperature: preset.temperature,
    customApiFormat,
    sendChannel: preset.sendChannel ?? 'tavern',
    promptPostProcessing: preset.promptPostProcessing !== undefined ? preset.promptPostProcessing : 'strict',
    requestHeaders,
    bodyParams: preset.bodyParams ?? '',
    excludeBodyParams: preset.excludeBodyParams ?? '',
    preserveMultipleSystem: preset.preserveMultipleSystem !== false,
    ...(preset.uniqueSessionHeaderEnabled !== undefined
      ? { uniqueSessionHeaderEnabled: preset.uniqueSessionHeaderEnabled }
      : {}),
    ...(preset.uniqueSessionHeaderName !== undefined
      ? { uniqueSessionHeaderName: preset.uniqueSessionHeaderName }
      : {}),
    ...(preset.jsonFormatOutput !== undefined
      ? { jsonFormatOutput: preset.jsonFormatOutput }
      : {}),
    ...(preset.contextLimitTokens > 0 ? { contextLimitTokens: preset.contextLimitTokens } : {}),
    ...(preset.maxConcurrency > 0 ? { maxConcurrency: preset.maxConcurrency } : {}),
    ...(preset.topP !== undefined ? { topP: preset.topP, top_p: preset.topP } : {}),
  };

  // Mirror streamingEnabled, reasoningEffort, and extraPrompts on apiConfig so draft adapters read them losslessly.
  const cfgRecord = apiConfig as unknown as Record<string, unknown>;
  cfgRecord['streamingEnabled'] = preset.stream;
  cfgRecord['reasoningEffort'] = preset.reasoningEffort;
  cfgRecord['extraPrompts'] = preset.extraPrompts;
  if (preset.topP !== undefined) cfgRecord['topP'] = preset.topP;

  return {
    id: preset.id,
    name: preset.name,
    apiMode: 'custom',
    apiConfig,
    streamingEnabled: preset.stream,
    reasoningEffort: preset.reasoningEffort,
    extraPrompts: preset.extraPrompts,
    ...(preset.nonPrefillSupport !== undefined ? { nonPrefillSupport: preset.nonPrefillSupport } : {}),
    ...(preset.publicServiceMode !== undefined ? { publicServiceMode: preset.publicServiceMode } : {}),
    ...(preset.jsonFormatOutput !== undefined ? { jsonFormatOutput: preset.jsonFormatOutput } : {}),
    ...(preset.contextLimitTokens > 0 ? { contextLimitTokens: preset.contextLimitTokens } : {}),
    ...(preset.maxConcurrency > 0 ? { maxConcurrency: preset.maxConcurrency } : {}),
    ...(preset.topP !== undefined ? { topP: preset.topP } : {}),
  };
}

function toVnextPreset(preset: AcuV2ApiPreset): ApiPresetConfig {
  const cfg = normalizeConfig(preset.apiConfig);
  const cfgRecord = preset.apiConfig as unknown as Record<string, unknown>;
  const customApiFormat =
    typeof cfg.customApiFormat === 'string' && cfg.customApiFormat.trim()
      ? cfg.customApiFormat.trim()
      : 'openai_compat';
  const sendChannel: ApiSendChannel = cfg.sendChannel === 'direct' ? 'direct' : 'tavern';
  const streamingVal =
    typeof cfgRecord['streamingEnabled'] === 'boolean'
      ? cfgRecord['streamingEnabled']
      : preset.streamingEnabled === true;
  const reasoningVal =
    typeof cfgRecord['reasoningEffort'] === 'string' && cfgRecord['reasoningEffort']
      ? cfgRecord['reasoningEffort']
      : preset.reasoningEffort;
  const requestHeadersRaw =
    typeof cfg.requestHeaders === 'string'
      ? cfg.requestHeaders
      : undefined;
  const rawMaxConcurrency: unknown =
    cfg.maxConcurrency !== undefined && cfg.maxConcurrency !== ''
      ? cfg.maxConcurrency
      : preset.maxConcurrency;
  const parsedMaxConcurrency = Number(rawMaxConcurrency);
  const maxConcurrency =
    rawMaxConcurrency === '' || rawMaxConcurrency === null || rawMaxConcurrency === undefined
      ? 0
      : (Number.isFinite(parsedMaxConcurrency) && parsedMaxConcurrency > 0 ? Math.floor(parsedMaxConcurrency) : 0);
  const rawContextLimit: unknown =
    cfg.contextLimitTokens !== undefined && cfg.contextLimitTokens !== ''
      ? cfg.contextLimitTokens
      : preset.contextLimitTokens;
  const parsedContextLimit = Number(rawContextLimit);
  const contextLimitTokens =
    rawContextLimit === '' || rawContextLimit === null || rawContextLimit === undefined
      ? 0
      : (Number.isFinite(parsedContextLimit) && parsedContextLimit > 0 ? Math.floor(parsedContextLimit) : 0);
  const promptPostProcessing =
    cfg.promptPostProcessing !== undefined
      ? cfg.promptPostProcessing
      : 'strict';
  const rawTopP =
    cfg.topP ?? cfg.top_p
    ?? (typeof cfgRecord['topP'] === 'number' ? cfgRecord['topP'] : undefined)
    ?? (typeof cfgRecord['top_p'] === 'number' ? cfgRecord['top_p'] : undefined)
    ?? preset.topP;
  const topP = typeof rawTopP === 'number' && Number.isFinite(rawTopP) ? rawTopP : undefined;

  return normalizeApiPreset({
    // Preserve the preset's canonical domain id (e.g. a migrated
    // `preset_*` id) across edits/saves/chat switches; rewriting it to the
    // display name would orphan every `featurePresetIds` binding that still
    // references the old id. Only brand-new presets fall back to the name.
    id: typeof preset.id === 'string' && preset.id.trim() ? preset.id.trim() : preset.name,
    name: preset.name,
    protocol: protocolFromFormat(customApiFormat),
    customApiFormat,
    sendChannel,
    endpoint: cfg.url,
    apiKey: cfg.apiKey,
    model: cfg.model,
    stream: streamingVal,
    reasoningEffort: reasoningVal,
    temperature: cfg.temperature ?? 1,
    maxTokens: cfg.max_tokens ?? 60000,
    contextLimitTokens,
    maxConcurrency,
    customHeaders: cfg.requestHeaders,
    ...(requestHeadersRaw !== undefined ? { requestHeadersRaw } : {}),
    ...(cfg.bodyParams !== undefined ? { bodyParams: cfg.bodyParams } : {}),
    ...(cfg.excludeBodyParams !== undefined ? { excludeBodyParams: cfg.excludeBodyParams } : {}),
    extraPrompts: preset.extraPrompts ?? cfgRecord['extraPrompts'],
    promptPostProcessing,
    ...(cfg.preserveMultipleSystem !== undefined
      ? { preserveMultipleSystem: cfg.preserveMultipleSystem }
      : {}),
    ...(preset.nonPrefillSupport !== undefined
      ? { nonPrefillSupport: preset.nonPrefillSupport }
      : {}),
    ...(preset.publicServiceMode !== undefined
      ? { publicServiceMode: preset.publicServiceMode }
      : {}),
    ...(preset.jsonFormatOutput !== undefined || cfg.jsonFormatOutput !== undefined
      ? { jsonFormatOutput: preset.jsonFormatOutput ?? cfg.jsonFormatOutput }
      : {}),
    ...(cfg.uniqueSessionHeaderEnabled !== undefined
      ? { uniqueSessionHeaderEnabled: cfg.uniqueSessionHeaderEnabled }
      : {}),
    ...(cfg.uniqueSessionHeaderName !== undefined
      ? { uniqueSessionHeaderName: cfg.uniqueSessionHeaderName }
      : {}),
    ...(topP !== undefined ? { topP } : {}),
  });
}

function findPresetByName(presets: AcuV2ApiPreset[], name: string): AcuV2ApiPreset | null {
  const target = String(name ?? '').trim();
  if (!target) return null;
  return presets.find(preset => preset.name === target) ?? null;
}

function readPresetsFromRuntime(): AcuV2ApiPreset[] {
  const bridge = getUiBridge();
  if (!bridge) return clone(fallbackPresets);

  // An in-flight preset write stages its sections optimistically; honor it so
  // synchronous refreshes after save/rename/delete see the new list at once.
  const activeCode = bridge.runtime.services.settings.getActiveIsolationCode();
  const pending = bridge.pendingSections?.get(`${activeCode}::${SECTION_API_PRESETS}`);
  if (pending && Array.isArray(pending.value)) {
    return clone(pending.value as AcuV2ApiPreset[]);
  }
  // Domain `profile.apiPresets` is authoritative (settings.upsert/deleteApiPreset
  // only mutate it); the legacy sections mirror is a fallback for un-migrated data.
  const domainPresets = bridge.runtime.services.settings.listApiPresets();
  if (domainPresets.length > 0) {
    return domainPresets.map(fromVnextPreset);
  }
  const sectionList = readSectionFromSettings<unknown>(SECTION_API_PRESETS, undefined);
  if (Array.isArray(sectionList) && sectionList.length > 0) {
    return clone(sectionList as AcuV2ApiPreset[]);
  }
  return [];
}

function readDefaultPresetName(): string {
  const bridge = getUiBridge();
  if (!bridge) return fallbackDefaultName;
  const fromSection = readSectionFromSettings<unknown>(SECTION_DEFAULT_API_PRESET, '');
  if (typeof fromSection === 'string' && fromSection.trim()) return fromSection.trim();
  const activeId = bridge.runtime.services.settings.getActiveProfile().activeApiPresetId;
  const found = bridge.runtime.services.settings.listApiPresets().find(p => p.id === activeId);
  return found?.name ?? '';
}

function readBindings(): Record<string, AcuV2ApiPresetBinding> {
  if (!getUiBridge()) return clone(fallbackBindings);
  const raw = readSectionFromSettings<unknown>(SECTION_API_BINDINGS, undefined);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, AcuV2ApiPresetBinding> = {};
  for (const [key, val] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof val === 'string' && val.trim()) {
      out[key] = { presetName: val.trim(), updatedAt: Date.now() };
    } else if (val && typeof val === 'object' && typeof (val as { presetName?: unknown }).presetName === 'string') {
      const rec = val as { presetName: string; updatedAt?: unknown };
      const name = rec.presetName.trim();
      if (name) {
        out[key] = {
          presetName: name,
          ...(typeof rec.updatedAt === 'number' && Number.isFinite(rec.updatedAt) ? { updatedAt: rec.updatedAt } : { updatedAt: Date.now() }),
        };
      }
    }
  }
  return out;
}

function readCurrentConfig(): AcuV2ApiConfig {
  if (!getUiBridge()) return clone(fallbackCurrentConfig);
  const raw = readSectionFromSettings<Partial<AcuV2ApiConfig> | undefined>(SECTION_API_CONFIG, undefined);
  if (raw && (raw.url || raw.model)) return normalizeConfig(raw);
  const resolved = getUiBridge()?.runtime.services.settings.resolveApiPreset();
  if (resolved) {
    return {
      url: resolved.endpoint,
      apiKey: resolved.apiKey,
      model: resolved.model,
    };
  }
  return { url: '', apiKey: '', model: '' };
}

function resolveDisplayedActivePresetName(
  presets: AcuV2ApiPreset[],
  defaultName: string,
  chatKey: string,
  selectedPresetName: string,
): string {
  const bindings = readBindings();
  const bound = chatKey ? bindings[chatKey]?.presetName : '';
  if (bound && findPresetByName(presets, bound)) return bound;
  if (selectedPresetName && findPresetByName(presets, selectedPresetName)) return selectedPresetName;
  if (defaultName && findPresetByName(presets, defaultName)) return defaultName;
  return '';
}

function resolveCurrentConfigStatus(): { ready: boolean; label: string } {
  const config = readCurrentConfig();
  if (config.url.trim() && config.model.trim()) {
    return { ready: true, label: config.model.trim() };
  }
  return { ready: false, label: '当前 API 配置不完整' };
}

interface PresetRefOp {
  readonly kind: 'rename' | 'delete';
  /** Old preset name (refs in sections are stored by name). */
  readonly oldName: string;
  /** Old domain preset id when it differs from the name (refs may store ids). */
  readonly oldId?: string;
  readonly newName?: string;
}

interface PersistPresetsOptions {
  /** When set, project this preset as the runtime `activeApiPresetId` ('' = none). */
  readonly activePresetName?: string;
  /** When true, leave `activeApiPresetId` untouched (mapped through the ref op). */
  readonly preserveActiveApiPresetId?: boolean;
  readonly renamedPreset?: PresetRefOp;
  readonly deletedPresetName?: string;
  readonly deletedPresetId?: string;
}

const EMPTY_API_CONFIG: AcuV2ApiConfig = { url: '', apiKey: '', model: '' };

let persistInFlightCount = 0;

function isPlainSectionRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Rewrites (rename) or clears (delete) every preset-name/id reference held in
 * profile sections + global vector config: feature bindings of table/plot/
 * optimization/vector, per-table/per-task overrides, token-savings presets.
 */
function applyPresetRefOpToDraft(
  draft: {
    globalMeta: { vectorMemoryConfigGlobal: Record<string, unknown> | null };
    sections: Record<string, unknown>;
    featurePresetIds: Partial<Record<string, string>>;
  },
  op: PresetRefOp,
  featurePresetIdReplacement?: string,
): void {
  const candidates = new Set<string>([op.oldName]);
  if (op.oldId && op.oldId !== op.oldName) candidates.add(op.oldId);
  const replacement = op.kind === 'rename' ? (op.newName ?? op.oldName) : '';
  const mapValue = (value: unknown): string | undefined => {
    if (typeof value !== 'string') return undefined;
    const trimmed = value.trim();
    if (!candidates.has(trimmed)) return undefined;
    return replacement === '' ? '' : replacement;
  };

  for (const role of FEATURE_PRESET_ROLES) {
    const mapped = mapValue(draft.featurePresetIds[role]);
    if (mapped === undefined) continue;
    if (mapped === '') delete draft.featurePresetIds[role];
    // `featurePresetIds` are id-semantic: a rename keeps the canonical id,
    // so bindings stay byte-identical instead of being rewritten to the name.
    else draft.featurePresetIds[role] = featurePresetIdReplacement ?? mapped;
  }

  const scalarKeys = ['tableApiPreset', 'plotApiPreset'] as const;
  for (const key of scalarKeys) {
    const mapped = mapValue(draft.sections[key]);
    if (mapped !== undefined) draft.sections[key] = mapped;
  }

  const objectField = (sectionKey: string, field: string): void => {
    const record = draft.sections[sectionKey];
    if (!isPlainSectionRecord(record)) return;
    const mapped = mapValue(record[field]);
    if (mapped !== undefined) record[field] = mapped;
  };
  objectField('contentOptimizationSettings', 'apiPreset');
  objectField('contentOptimization', 'apiPreset');
  objectField('tokenSavings', 'compressionPreset');
  objectField('tokenSavings', 'auditPreset');
  objectField('vectorMemoryConfigGlobal', 'keywordApiPreset');
  objectField('continuationSettings', 'fixedApiPresetName');

  const vectorGlobal = draft.globalMeta.vectorMemoryConfigGlobal;
  if (isPlainSectionRecord(vectorGlobal)) {
    const mapped = mapValue(vectorGlobal['keywordApiPreset']);
    if (mapped !== undefined) vectorGlobal['keywordApiPreset'] = mapped;
  }

  const mapOfRefs = (sectionKey: string): void => {
    const record = draft.sections[sectionKey];
    if (!isPlainSectionRecord(record)) return;
    for (const [key, value] of Object.entries(record)) {
      const mapped = mapValue(value);
      if (mapped === undefined) continue;
      if (mapped === '') delete record[key];
      else record[key] = mapped;
    }
  };
  mapOfRefs('tableApiPresetOverridesByName');
  mapOfRefs('plotTaskApiPresetOverridesById');

  const continuation = draft.sections['continuationSettings'];
  if (isPlainSectionRecord(continuation) && isPlainSectionRecord(continuation['agentApiPresets'])) {
    const agentPresets = continuation['agentApiPresets'] as Record<string, unknown>;
    for (const value of Object.values(agentPresets)) {
      if (!isPlainSectionRecord(value) || value['mode'] !== 'fixed') continue;
      const mapped = mapValue(value['presetName']);
      if (mapped !== undefined) value['presetName'] = mapped;
    }
  }
}

function mapRefThroughOp(ref: string, op?: PresetRefOp): string {
  if (!op || !ref) return ref;
  const candidates = new Set<string>([op.oldName]);
  if (op.oldId && op.oldId !== op.oldName) candidates.add(op.oldId);
  if (!candidates.has(ref)) return ref;
  return op.kind === 'rename' ? (op.newName ?? ref) : '';
}

async function persistPresetsAndMeta(
  presets: AcuV2ApiPreset[],
  defaultName: string,
  bindings: Record<string, AcuV2ApiPresetBinding>,
  currentConfig?: AcuV2ApiConfig,
  options?: PersistPresetsOptions,
): Promise<ApiPresetWriteResult> {
  const prevFallback = {
    presets: clone(fallbackPresets),
    defaultName: fallbackDefaultName,
    bindings: clone(fallbackBindings),
    currentConfig: clone(fallbackCurrentConfig),
  };
  const rollbackFallback = (): void => {
    fallbackPresets = prevFallback.presets;
    fallbackDefaultName = prevFallback.defaultName;
    fallbackBindings = prevFallback.bindings;
    fallbackCurrentConfig = prevFallback.currentConfig;
  };
  fallbackPresets = clone(presets);
  fallbackDefaultName = defaultName;
  fallbackBindings = clone(bindings);
  if (currentConfig) fallbackCurrentConfig = clone(currentConfig);

  const bridge = getUiBridge();
  if (!bridge) return { ok: true };

  const settings = bridge.runtime.services.settings;
  const activeCode = settings.getActiveIsolationCode();
  const nextPresets = clone(presets);
  const nextBindings = clone(bindings);
  const nextConfig = currentConfig ? clone(currentConfig) : undefined;
  // UI presets arriving without a canonical id (sections-mirror/fallback
  // copies) borrow the existing domain preset's id by name, so a save can
  // never rewrite a migrated `preset_*` id to the display name.
  const existingIdByName = new Map<string, string>();
  try {
    if (typeof settings.listApiPresets === 'function') {
      for (const existing of settings.listApiPresets()) {
        if (existing.name && existing.id && !existingIdByName.has(existing.name)) {
          existingIdByName.set(existing.name, existing.id);
        }
      }
    }
  } catch {
    // A partial settings double must not block the write.
  }
  const vnextPresets = nextPresets.map(preset =>
    typeof preset.id === 'string' && preset.id.trim()
      ? toVnextPreset(preset)
      : toVnextPreset({
          ...preset,
          ...(preset.name && existingIdByName.has(preset.name)
            ? { id: existingIdByName.get(preset.name) }
            : {}),
        }),
  );

  const refOp: PresetRefOp | undefined =
    options?.renamedPreset ??
    (options?.deletedPresetName
      ? { kind: 'delete', oldName: options.deletedPresetName, ...(options.deletedPresetId ? { oldId: options.deletedPresetId } : {}) }
      : undefined);

  let resolvedActiveId: string;
  if (options?.preserveActiveApiPresetId === true) {
    const currentActiveId = settings.getActiveProfile().activeApiPresetId;
    const mapped = mapRefThroughOp(currentActiveId, refOp);
    const found = mapped ? vnextPresets.find(p => p.id === mapped || p.name === mapped) : undefined;
    resolvedActiveId = found?.id ?? (mapped && !refOp ? mapped : '');
  } else if (options?.activePresetName !== undefined) {
    const desired = options.activePresetName;
    const matched = desired ? vnextPresets.find(p => p.name === desired || p.id === desired) : undefined;
    resolvedActiveId = matched?.id ?? '';
  } else {
    const matchedDefault = defaultName
      ? vnextPresets.find(p => p.name === defaultName || p.id === defaultName)
      : undefined;
    resolvedActiveId = matchedDefault?.id ?? '';
  }

  const stagedEntries: Array<{ cacheKey: string; seq: number }> = [];
  const stagePending = (sectionKey: string, value: unknown): void => {
    const cacheKey = `${activeCode}::${sectionKey}`;
    const seq = ++bridge.nextSectionSeq;
    bridge.pendingSections.set(cacheKey, { seq, value });
    stagedEntries.push({ cacheKey, seq });
  };

  stagePending(SECTION_API_PRESETS, nextPresets);
  stagePending(SECTION_DEFAULT_API_PRESET, defaultName);
  stagePending(SECTION_API_BINDINGS, nextBindings);
  if (nextConfig) {
    stagePending(SECTION_API_CONFIG, nextConfig);
  }

  persistInFlightCount += 1;
  try {
    const result = await settings.withWrite(draft => {
      const profile = draft.profiles[activeCode];
      if (!profile) return;
      profile.apiPresets = vnextPresets;
      profile.activeApiPresetId = resolvedActiveId;
      if (refOp) {
        const renamedFeatureId = refOp.kind === 'rename'
          ? vnextPresets.find(p => p.name === refOp.newName)?.id
          : undefined;
        applyPresetRefOpToDraft(
          {
            globalMeta: draft.globalMeta as { vectorMemoryConfigGlobal: Record<string, unknown> | null },
            sections: profile.sections,
            featurePresetIds: profile.featurePresetIds as Partial<Record<string, string>>,
          },
          refOp,
          renamedFeatureId,
        );
      }
      profile.sections[SECTION_API_PRESETS] = nextPresets;
      profile.sections[SECTION_DEFAULT_API_PRESET] = defaultName;
      profile.sections[SECTION_API_BINDINGS] = nextBindings;
      if (nextConfig) {
        profile.sections[SECTION_API_CONFIG] = nextConfig;
      }
    });
    if (!result.ok) {
      rollbackFallback();
      return { ok: false, error: result.error || '设置保存失败。' };
    }
    return { ok: true };
  } catch (error) {
    rollbackFallback();
    return { ok: false, error: error instanceof Error ? error.message : '设置保存失败。' };
  } finally {
    persistInFlightCount = Math.max(0, persistInFlightCount - 1);
    for (const entry of stagedEntries) {
      const latest = bridge.pendingSections.get(entry.cacheKey);
      if (latest && latest.seq === entry.seq) {
        bridge.pendingSections.delete(entry.cacheKey);
      }
    }
  }
}

/** Domain preset id for a UI preset name, when the bridge is bound. */
function readDomainPresetIdByName(name: string): string | undefined {
  const bridge = getUiBridge();
  if (!bridge || !name) return undefined;
  return bridge.runtime.services.settings.listApiPresets().find(p => p.name === name)?.id;
}

/** Name of the preset currently projected as runtime-active, if resolvable. */
function readNativeActivePresetName(presets: AcuV2ApiPreset[]): string {
  const bridge = getUiBridge();
  if (!bridge) return '';
  const activeId = bridge.runtime.services.settings.getActiveProfile().activeApiPresetId;
  if (!activeId) return '';
  const domain = bridge.runtime.services.settings.listApiPresets().find(p => p.id === activeId);
  if (domain && findPresetByName(presets, domain.name)) return domain.name;
  return findPresetByName(presets, activeId)?.name ?? '';
}

function normalizeStatusCustomApiFormat(value: unknown): string {
  const raw = String(value ?? '').trim();
  return CUSTOM_API_FORMAT_WHITELIST.has(raw) ? raw : '';
}

function extractModelIdsFromPayload(payload: unknown): string[] {
  const items = Array.isArray(payload)
    ? payload
    : payload && typeof payload === 'object'
      ? Array.isArray((payload as Record<string, unknown>)['data'])
        ? ((payload as Record<string, unknown>)['data'] as unknown[])
        : Array.isArray((payload as Record<string, unknown>)['models'])
          ? ((payload as Record<string, unknown>)['models'] as unknown[])
          : Array.isArray((payload as Record<string, unknown>)['result'])
            ? ((payload as Record<string, unknown>)['result'] as unknown[])
            : []
      : [];

  const models = items
    .map(item => {
      if (typeof item === 'string') return item.trim();
      if (item && typeof item === 'object') {
        const rec = item as Record<string, unknown>;
        const rawId = typeof rec['id'] === 'string'
          ? rec['id']
          : typeof rec['name'] === 'string'
            ? rec['name']
            : '';
        return rawId.replace(/^models\//, '').trim();
      }
      return '';
    })
    .filter(Boolean);

  return Array.from(new Set(models));
}

const EMPTY_REPLY_TEST_NOTE =
  '已接通，但模型没有返回正文（思考可能占满了回复长度，或模型只返回了思考内容）。';
const TAVERN_CANCELLED_MODEL_LIST_MSG =
  '已取消连接自定义端点。请在 TauriTavern 弹出的「允许连接到自定义端点？」授权窗中点击「信任并连接」后重试。';
const EMPTY_MODEL_LIST_MSG = '未能解析模型数据或列表为空。';

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function buildDirectUnreachableHint(url: string, reason: string): string {
  let host = url;
  try {
    host = new URL(url).host;
  } catch {
    // Keep raw URL when unparseable.
  }
  return `数据库直接发送连不上 ${host}：${reason || '网络错误'}。多半是该服务商不允许网页直接访问（跨域），可在 API 预设里改回「经酒馆转接发送」。`;
}

// Guards auto-projection (triggered from refresh) against loops when a write
// fails or a test double never updates the snapshot.
let autoProjectionKey = '';
let autoProjectionInFlight = false;

// Per-store-instance model-list probe cache (success-only, 5 min TTL) and
// in-flight dedup. Failure results are intentionally not cached so an
// explicit retry after fixing trust/endpoint always re-probes.
interface ModelListCacheEntry {
  readonly at: number;
  readonly models: string[];
}
const MODEL_LIST_CACHE_TTL_MS = 5 * 60 * 1000;
const MODEL_LIST_CACHE_CAP = 50;
const modelListCacheByStore = new WeakMap<object, Map<string, ModelListCacheEntry>>();
const modelListInflightByStore = new WeakMap<object, Map<string, Promise<boolean>>>();

function fingerprintForModelCacheKey(secret: string): string {
  let hash = 5381;
  for (let i = 0; i < secret.length; i += 1) {
    hash = ((hash << 5) + hash + secret.charCodeAt(i)) >>> 0;
  }
  return hash.toString(16);
}

function modelListCacheKeyFor(
  apiConfig: Partial<Omit<AcuV2ApiConfig, 'customApiFormat'>> & { customApiFormat?: string },
): string {
  const url = String(apiConfig.url ?? '').trim().replace(/\/+$/, '').toLowerCase();
  const format = String(apiConfig.customApiFormat ?? 'openai_compat').trim() || 'openai_compat';
  const channel = apiConfig.sendChannel === 'direct' ? 'direct' : 'tavern';
  const keyFingerprint = fingerprintForModelCacheKey(String(apiConfig.apiKey ?? ''));
  return `${url}\n${format}\n${channel}\n${keyFingerprint}`;
}

export const useApiPresetStore = defineStore('acu-v2-api-presets', {
  state: (): ApiPresetState => ({
    presets: [],
    defaultApiPresetName: '',
    activePresetName: '',
    selectedPresetName: '',
    currentConfigReady: false,
    currentConfigLabel: '当前 API 配置不完整',
    currentChatKey: getCurrentChatId(),
    lastWriteError: '',
    modelOptions: [],
    modelLoadStatus: 'idle',
    modelLoadError: '',
    modelListGeneration: 0,
  }),
  getters: {
    defaultPreset(state): AcuV2ApiPreset | null {
      return findPresetByName(state.presets, state.defaultApiPresetName);
    },
    activePreset(state): AcuV2ApiPreset | null {
      return findPresetByName(state.presets, state.activePresetName);
    },
    hasPresets(state): boolean {
      return state.presets.length > 0;
    },
  },
  actions: {
    refreshFromSettings(): void {
      const previousChatKey = this.currentChatKey;
      this.currentChatKey = getCurrentChatId();
      const chatChanged =
        previousChatKey !== this.currentChatKey && !(previousChatKey === '' && this.currentChatKey === '');
      if (chatChanged) {
        // Cross-chat stickiness caused the page to show/actually use the previous
        // chat's selection; an unbound new chat falls back to the star default.
        this.selectedPresetName = '';
        autoProjectionKey = '';
      }
      this.presets = readPresetsFromRuntime();
      const rawDefault = readDefaultPresetName();
      this.defaultApiPresetName = findPresetByName(this.presets, rawDefault) ? rawDefault : '';
      if (this.selectedPresetName && !findPresetByName(this.presets, this.selectedPresetName)) {
        this.selectedPresetName = '';
      }
      this.activePresetName = resolveDisplayedActivePresetName(
        this.presets,
        this.defaultApiPresetName,
        this.currentChatKey,
        this.selectedPresetName,
      );
      const currentConfig = resolveCurrentConfigStatus();
      this.currentConfigReady = currentConfig.ready;
      this.currentConfigLabel = currentConfig.label;
      this.maybeAutoProjectBoundPreset(chatChanged);
    },
    applyWriteResult(result: ApiPresetWriteResult): boolean {
      this.lastWriteError = result.ok ? '' : (result.error || '设置保存失败。');
      this.refreshFromSettings();
      return result.ok === true;
    },
    maybeAutoProjectBoundPreset(chatChanged: boolean): void {
      const bridge = getUiBridge();
      if (!bridge || autoProjectionInFlight || persistInFlightCount > 0) return;
      if (this.presets.length === 0) return;
      const targetName = this.activePresetName;
      if (!targetName) return;
      const targetPreset = findPresetByName(this.presets, targetName);
      if (!targetPreset) return;
      const profile = bridge.runtime.services.settings.getActiveProfile();
      const domainPresets = bridge.runtime.services.settings.listApiPresets();
      const domainTarget = domainPresets.find(p => p.name === targetName || p.id === targetName);
      const targetId = domainTarget?.id ?? targetName;
      if (profile.activeApiPresetId === targetId && !chatChanged) return;
      const key = `${profile.activeApiPresetId}::${this.currentChatKey}::${targetName}`;
      if (autoProjectionKey === key) return;
      autoProjectionKey = key;
      autoProjectionInFlight = true;
      void this.projectBoundPresetForCurrentChat()
        .catch((error: unknown): undefined => {
          console.warn('[api-preset-store] bound preset auto-projection failed:', error);
          return undefined;
        })
        .finally(() => {
          autoProjectionInFlight = false;
        });
    },
    /**
     * Projects the current chat's bound preset (or the star default when the
     * chat is unbound) into the runtime settings: `activeApiPresetId` +
     * `sections.apiConfig`. This is the write that makes displayed == executed.
     */
    async projectBoundPresetForCurrentChat(): Promise<boolean> {
      const chatKey = getCurrentChatId();
      const presets = readPresetsFromRuntime();
      if (presets.length === 0) {
        this.refreshFromSettings();
        return true;
      }
      const bindings = readBindings();
      const boundName = chatKey ? (bindings[chatKey]?.presetName ?? '') : '';
      const boundPreset = boundName ? findPresetByName(presets, boundName) : null;
      const rawDefault = readDefaultPresetName();
      const defaultPreset = rawDefault ? findPresetByName(presets, rawDefault) : null;
      const targetPreset = boundPreset ?? defaultPreset;
      const bridge = getUiBridge();
      if (bridge && targetPreset) {
        const domainTarget = bridge.runtime.services.settings
          .listApiPresets()
          .find(p => p.name === targetPreset.name || p.id === targetPreset.name);
        const profile = bridge.runtime.services.settings.getActiveProfile();
        const currentConfig = readCurrentConfig();
        const configMatches =
          currentConfig.url === targetPreset.apiConfig.url &&
          currentConfig.model === targetPreset.apiConfig.model &&
          currentConfig.apiKey === targetPreset.apiConfig.apiKey;
        if (domainTarget && profile.activeApiPresetId === domainTarget.id && configMatches) {
          this.refreshFromSettings();
          return true;
        }
      }
      if (!bridge) {
        if (targetPreset) fallbackCurrentConfig = clone(targetPreset.apiConfig);
        this.refreshFromSettings();
        return true;
      }
      const defaultName = defaultPreset?.name ?? '';
      const result = await persistPresetsAndMeta(presets, defaultName, bindings, targetPreset?.apiConfig ?? clone(EMPTY_API_CONFIG), {
        activePresetName: targetPreset?.name ?? '',
      });
      return this.applyWriteResult(result);
    },
    async setDefaultPreset(name: string): Promise<boolean> {
      const target = String(name ?? '').trim();
      const presets = readPresetsFromRuntime();
      if (target && !findPresetByName(presets, target)) {
        return this.applyWriteResult({ ok: false, error: `Preset "${target}" not found.` });
      }
      const previousDefault = readDefaultPresetName();
      const bindings = readBindings();
      // Setting the star default only writes the default name: the current
      // chat's runtime-active preset and sections.apiConfig stay untouched.
      const result = await persistPresetsAndMeta(presets, target, bindings, undefined, {
        preserveActiveApiPresetId: true,
      });
      const applied = this.applyWriteResult(result);
      // A default-only binding change does not move the snapshot
      // `apiPresetRevision` (its signature covers presets/active/feature
      // ids, not the default name), so bump the local revision explicitly
      // or stale selectors would never re-highlight for this change.
      if (applied && target !== previousDefault) bumpApiPresetRevision_ACU();
      return applied;
    },
    async setActivePresetForCurrentChat(name: string): Promise<boolean> {
      const chatKey = getCurrentChatId();
      const target = String(name ?? '').trim();
      const presets = readPresetsFromRuntime();
      if (target && !findPresetByName(presets, target)) {
        return this.applyWriteResult({ ok: false, error: `Preset "${target}" not found.` });
      }
      const bindings = readBindings();
      if (chatKey) {
        if (target) bindings[chatKey] = { presetName: target, updatedAt: Date.now() };
        else delete bindings[chatKey];
      }
      let defaultName = readDefaultPresetName();
      if (!defaultName || !findPresetByName(presets, defaultName)) defaultName = '';
      if (!chatKey && target && !defaultName) {
        defaultName = target;
      }
      const prevSelected = this.selectedPresetName;
      this.selectedPresetName = target;
      const preset = findPresetByName(presets, target);
      const projectedPreset = preset ?? (defaultName ? findPresetByName(presets, defaultName) : null);
      const result = await persistPresetsAndMeta(
        presets,
        defaultName,
        bindings,
        projectedPreset?.apiConfig ?? clone(EMPTY_API_CONFIG),
        { activePresetName: projectedPreset?.name ?? '' },
      );
      if (!result.ok) this.selectedPresetName = prevSelected;
      autoProjectionKey = '';
      return this.applyWriteResult(result);
    },
    async savePreset(presetInput: AcuV2ApiPreset, originalName = ''): Promise<boolean> {
      const newName = String(presetInput?.name ?? '').trim();
      if (!newName) return this.applyWriteResult({ ok: false, error: '预设名称不能为空。' });
      const oldName = String(originalName ?? '').trim();
      const presets = readPresetsFromRuntime();
      const idxByNew = presets.findIndex(p => p.name === newName);
      const idxByOld = oldName ? presets.findIndex(p => p.name === oldName) : -1;
      if (idxByNew >= 0 && newName !== oldName) {
        return this.applyWriteResult({ ok: false, error: `预设 "${newName}" 已存在。` });
      }

      const chatKey = getCurrentChatId();
      const bindingsBefore = readBindings();
      const boundBefore = chatKey ? (bindingsBefore[chatKey]?.presetName ?? '') : '';
      const displayedBefore = resolveDisplayedActivePresetName(
        presets,
        readDefaultPresetName(),
        chatKey,
        this.selectedPresetName,
      );
      const nativeActiveBefore = readNativeActivePresetName(presets);
      const oldDomainId = oldName ? readDomainPresetIdByName(oldName) : undefined;

      const normalized: AcuV2ApiPreset = {
        ...clone(presetInput),
        name: newName,
        apiMode: 'custom',
        apiConfig: normalizeConfig(presetInput.apiConfig),
      };

      if (oldName && oldName !== newName && idxByOld >= 0) {
        presets[idxByOld] = normalized;
      } else if (idxByNew >= 0) {
        presets[idxByNew] = normalized;
      } else if (idxByOld >= 0) {
        presets[idxByOld] = normalized;
      } else {
        presets.push(normalized);
      }

      let defaultName = readDefaultPresetName();
      if (oldName && oldName !== newName && defaultName === oldName) {
        defaultName = newName;
      } else if (!defaultName || !findPresetByName(presets, defaultName)) {
        defaultName = newName;
      }
      const bindings = readBindings();
      const isRename = Boolean(oldName && oldName !== newName);
      if (isRename) {
        if (defaultName === oldName) defaultName = newName;
        for (const [k, v] of Object.entries(bindings)) {
          if (v.presetName === oldName) bindings[k] = { presetName: newName, updatedAt: Date.now() };
        }
      }

      // Baseline auto-select semantics: only project/bind the saved preset when
      // it is (or becomes) the current chat's displayed/active preset.
      const shouldProject = isRename
        ? boundBefore === oldName || boundBefore === newName || displayedBefore === oldName || displayedBefore === newName || nativeActiveBefore === oldName
        : !boundBefore || boundBefore === newName || displayedBefore === newName || !displayedBefore || nativeActiveBefore === newName;
      if (shouldProject && !isRename && chatKey && (!boundBefore || boundBefore === newName)) {
        bindings[chatKey] = { presetName: newName, updatedAt: Date.now() };
      }

      const preservedActiveName = isRename && nativeActiveBefore === oldName
        ? newName
        : nativeActiveBefore || displayedBefore;
      const prevSelected = this.selectedPresetName;
      if (shouldProject) {
        this.selectedPresetName = newName;
      } else if (isRename && this.selectedPresetName === oldName) {
        this.selectedPresetName = newName;
      }

      const result = await persistPresetsAndMeta(
        presets,
        defaultName,
        bindings,
        shouldProject ? normalized.apiConfig : undefined,
        {
          activePresetName: shouldProject ? newName : preservedActiveName,
          ...(isRename
            ? { renamedPreset: { kind: 'rename' as const, oldName, newName, ...(oldDomainId ? { oldId: oldDomainId } : {}) } }
            : {}),
        },
      );
      if (!result.ok) this.selectedPresetName = prevSelected;
      return this.applyWriteResult(result);
    },
    async saveCurrentConfigAsPreset(name: string): Promise<boolean> {
      const target = String(name ?? '').trim();
      if (!target) return this.applyWriteResult({ ok: false, error: '预设名称不能为空。' });
      const current = readCurrentConfig();
      return this.savePreset({
        name: target,
        apiMode: 'custom',
        apiConfig: current,
      });
    },
    async deletePreset(name: string): Promise<boolean> {
      const target = String(name ?? '').trim();
      if (!target) return this.applyWriteResult({ ok: false, error: '预设名称不能为空。' });
      const presets = readPresetsFromRuntime();
      const next = presets.filter(p => p.name !== target);
      if (next.length === presets.length) {
        return this.applyWriteResult({ ok: false, error: `预设 "${target}" 不存在。` });
      }

      const chatKey = getCurrentChatId();
      const bindingsBefore = readBindings();
      const boundBefore = chatKey ? (bindingsBefore[chatKey]?.presetName ?? '') : '';
      const nativeActiveBefore = readNativeActivePresetName(presets);
      const wasBoundActive = boundBefore === target;
      const wasNativeActive = nativeActiveBefore === target;
      const deletedDomainId = readDomainPresetIdByName(target);

      let defaultName = readDefaultPresetName();
      if (defaultName === target) defaultName = next[0]?.name ?? '';
      if (defaultName && !findPresetByName(next, defaultName)) defaultName = next[0]?.name ?? '';

      const bindings = readBindings();
      for (const [k, v] of Object.entries(bindings)) {
        if (v.presetName === target) delete bindings[k];
      }
      const fallbackName = defaultName || next[0]?.name || '';
      const fallbackPreset = fallbackName ? findPresetByName(next, fallbackName) : null;
      const shouldReproject = wasBoundActive || wasNativeActive;
      if (wasBoundActive && chatKey && fallbackName) {
        bindings[chatKey] = { presetName: fallbackName, updatedAt: Date.now() };
      }
      const prevSelected = this.selectedPresetName;
      if (this.selectedPresetName === target) {
        this.selectedPresetName = '';
      }
      const preservedActiveName = nativeActiveBefore && nativeActiveBefore !== target
        ? nativeActiveBefore
        : resolveDisplayedActivePresetName(next, defaultName, chatKey, this.selectedPresetName);
      const result = await persistPresetsAndMeta(
        next,
        defaultName,
        bindings,
        shouldReproject ? (fallbackPreset?.apiConfig ?? clone(EMPTY_API_CONFIG)) : undefined,
        {
          activePresetName: shouldReproject ? fallbackName : preservedActiveName,
          deletedPresetName: target,
          ...(deletedDomainId ? { deletedPresetId: deletedDomainId } : {}),
        },
      );
      if (!result.ok) this.selectedPresetName = prevSelected;
      autoProjectionKey = '';
      return this.applyWriteResult(result);
    },
    async testConnectionForConfig(
      apiConfig: Partial<AcuV2ApiConfig>,
      options?: {
        nonPrefillSupport?: boolean;
        publicServiceMode?: boolean;
        jsonFormatOutput?: boolean;
        streamingEnabled?: boolean;
        reasoningEffort?: string;
        signal?: AbortSignal;
      },
    ): Promise<ApiConnectionTestResult> {
      const bridge = getUiBridge();
      const cfg = normalizeConfig(apiConfig);
      if (!cfg.url.trim() || !cfg.model.trim()) {
        return { ok: false, elapsedMs: 0, error: 'API 地址或模型名不能为空。' };
      }
      try {
        assertSafeHttpEndpoint(cfg.url.trim());
      } catch (error) {
        return {
          ok: false,
          elapsedMs: 0,
          error: error instanceof Error ? error.message : '端点地址不安全，请检查 URL。',
        };
      }
      if (!bridge) {
        return { ok: false, elapsedMs: 0, error: '运行时未绑定（ui-bridge 未初始化）。' };
      }
      const cfgRecord = apiConfig as unknown as Record<string, unknown>;
      const preset = toVnextPreset({
        name: '__connection_test__',
        apiMode: 'custom',
        apiConfig: cfg,
        nonPrefillSupport: options?.nonPrefillSupport === true,
        ...(typeof options?.publicServiceMode === 'boolean'
          ? { publicServiceMode: options.publicServiceMode }
          : typeof cfgRecord['publicServiceMode'] === 'boolean'
            ? { publicServiceMode: cfgRecord['publicServiceMode'] }
            : {}),
        ...(typeof options?.jsonFormatOutput === 'boolean'
          ? { jsonFormatOutput: options.jsonFormatOutput }
          : typeof cfgRecord['jsonFormatOutput'] === 'boolean'
            ? { jsonFormatOutput: cfgRecord['jsonFormatOutput'] }
            : {}),
        ...(typeof options?.streamingEnabled === 'boolean'
          ? { streamingEnabled: options.streamingEnabled }
          : typeof cfgRecord['streamingEnabled'] === 'boolean'
            ? { streamingEnabled: cfgRecord['streamingEnabled'] }
            : {}),
        ...(typeof options?.reasoningEffort === 'string' && options.reasoningEffort
          ? { reasoningEffort: options.reasoningEffort }
          : typeof cfgRecord['reasoningEffort'] === 'string' && cfgRecord['reasoningEffort']
            ? { reasoningEffort: cfgRecord['reasoningEffort'] }
            : {}),
      });
      const res = await bridge.runtime.services.ai.testConnection(preset, options?.signal);
      const reply = typeof res.reply === 'string' ? res.reply.trim() : '';
      return {
        ok: res.ok,
        elapsedMs: res.latencyMs,
        model: res.model,
        ...(res.ok
          ? (reply
              ? { reply, note: `连接成功（${res.latencyMs}ms）` }
              : { reply: '', note: EMPTY_REPLY_TEST_NOTE })
          : { error: res.error || '连接测试失败' }),
      };
    },
    resetModelListState(): void {
      this.modelListGeneration += 1;
      this.modelOptions = [];
      this.modelLoadStatus = 'idle';
      this.modelLoadError = '';
    },
    async loadModelsForConfig(
      apiConfig: Partial<Omit<AcuV2ApiConfig, 'customApiFormat'>> & { customApiFormat?: string },
      options?: { force?: boolean },
    ): Promise<boolean> {
      const cacheKey = modelListCacheKeyFor(apiConfig);
      let cache = modelListCacheByStore.get(this);
      if (!cache) {
        cache = new Map<string, ModelListCacheEntry>();
        modelListCacheByStore.set(this, cache);
      }
      let inflight = modelListInflightByStore.get(this);
      if (!inflight) {
        inflight = new Map<string, Promise<boolean>>();
        modelListInflightByStore.set(this, inflight);
      }
      const generationAtStart = this.modelListGeneration;
      const readFreshCache = (): string[] | null => {
        const hit = cache.get(cacheKey);
        if (!hit) return null;
        if (Date.now() - hit.at >= MODEL_LIST_CACHE_TTL_MS) {
          cache.delete(cacheKey);
          return null;
        }
        return [...hit.models];
      };

      if (options?.force !== true) {
        const cachedModels = readFreshCache();
        if (cachedModels) {
          if (generationAtStart !== this.modelListGeneration) return false;
          this.modelOptions = cachedModels;
          this.modelLoadStatus = 'success';
          this.modelLoadError = '';
          return true;
        }
        const existing = inflight.get(cacheKey);
        if (existing) {
          await existing.catch(() => false);
          if (generationAtStart !== this.modelListGeneration) return false;
          const settledModels = readFreshCache();
          if (settledModels) {
            this.modelOptions = settledModels;
            this.modelLoadStatus = 'success';
            this.modelLoadError = '';
            return true;
          }
          if (this.modelLoadStatus === 'success' && this.modelOptions.length > 0) return true;
        }
      }

      const pending = this.loadModelsForConfigUncached(apiConfig);
      inflight.set(cacheKey, pending);
      try {
        const result = await pending;
        if (
          result &&
          generationAtStart === this.modelListGeneration &&
          this.modelLoadStatus === 'success'
        ) {
          cache.set(cacheKey, { at: Date.now(), models: [...this.modelOptions] });
          if (cache.size > MODEL_LIST_CACHE_CAP) {
            const oldest = cache.keys().next();
            if (!oldest.done) cache.delete(oldest.value);
          }
        }
        return result;
      } finally {
        if (inflight.get(cacheKey) === pending) inflight.delete(cacheKey);
      }
    },
    async loadModelsForConfigUncached(
      apiConfig: Partial<Omit<AcuV2ApiConfig, 'customApiFormat'>> & { customApiFormat?: string },
    ): Promise<boolean> {
      const generation = this.modelListGeneration;
      this.modelLoadStatus = 'loading';
      this.modelLoadError = '';

      const rawUrl = String(apiConfig.url ?? '').trim();
      const apiKey = String(apiConfig.apiKey ?? '').replace(/[\r\n\0]+/g, '').trim();
      const rawFormat = String(apiConfig.customApiFormat ?? 'openai_compat').trim();
      const format = rawFormat || 'openai_compat';
      const sendChannel: ApiSendChannel = apiConfig.sendChannel === 'direct' ? 'direct' : 'tavern';
      const bridge = getUiBridge();
      const useTavernProxy = sendChannel !== 'direct' && bridge !== null;
      const normalizedFormat = normalizeStatusCustomApiFormat(format);

      const controller = new AbortController();
      let timedOut = false;
      const timer = globalThis.setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, MODEL_PROBE_TIMEOUT_MS);

      let logId: number | undefined;
      let logFinished = false;
      let lastHttpStatus: number | undefined;
      let directUrlForHint = rawUrl;

      const finishLog = (
        status: 'success' | 'error' | 'aborted',
        patch: {
          httpStatus?: number;
          responseText?: string;
          responseRawText?: string;
          error?: string;
        },
      ): void => {
        if (!bridge || logId === undefined || logFinished) return;
        logFinished = true;
        bridge.apiCallLogStore.finish(logId, {
          status,
          ...(patch.httpStatus !== undefined ? { httpStatus: patch.httpStatus } : {}),
          ...(patch.responseText !== undefined ? { responseText: patch.responseText } : {}),
          ...(patch.responseRawText !== undefined ? { responseRawText: patch.responseRawText } : {}),
          ...(patch.error !== undefined ? { error: patch.error } : {}),
        });
      };

      try {
        if (!rawUrl) throw new Error('API 地址为空。');
        assertSafeHttpEndpoint(rawUrl);

        // 对齐 d681465c:ai-service.ts:158 — /status 仅带 Bearer + OpenCode Go session 头，绝不携带客户端伪装 requestHeaders。
        const includeHeaders = buildCustomIncludeHeaderLines({
          endpoint: rawUrl,
          apiKey,
          includeBearerAuth: true,
        });

        let response: Response;
        if (useTavernProxy) {
          const statusBody = {
            reverse_proxy: rawUrl,
            proxy_password: apiKey,
            chat_completion_source: 'custom',
            custom_api_format: normalizedFormat,
            custom_url: apiKey ? '' : rawUrl,
            custom_include_headers: includeHeaders,
          };
          logId = bridge.apiCallLogStore.start({
            channel: 'tavern',
            kind: 'models',
            source: '拉取模型',
            format: normalizedFormat || 'openai_compat',
            stream: false,
            method: 'POST',
            url: rawUrl,
            proxyPath: TAVERN_STATUS_URL,
            requestHeaders: includeHeaders,
            requestBody: statusBody,
          });
          const hostHeaders = bridge.runtime.services.host.getRequestHeaders();
          response = await fetch(TAVERN_STATUS_URL, {
            method: 'POST',
            redirect: 'error',
            headers: {
              ...hostHeaders,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify(statusBody),
            signal: controller.signal,
          });
        } else {
          const direct = buildDirectModelListRequest(rawUrl, apiKey, format);
          directUrlForHint = direct.url;
          if (!direct.url) throw new Error('API 地址为空。');
          assertSafeHttpEndpoint(direct.url);

          if (bridge) {
            logId = bridge.apiCallLogStore.start({
              channel: 'direct',
              kind: 'models',
              source: '拉取模型',
              format: normalizedFormat || 'openai_compat',
              stream: false,
              method: 'GET',
              url: direct.url,
              requestHeaders: direct.headers,
            });
          }

          response = await fetch(direct.url, {
            method: 'GET',
            redirect: 'error',
            credentials: 'omit',
            headers: new Headers(direct.headers),
            signal: controller.signal,
          });
        }

        lastHttpStatus = response.status;

        if (!response.ok) {
          const errText = sanitizeProviderErrorText(await response.text().catch((): string => ''));
          const detail = errText.trim().slice(0, 160);
          let errMsg = detail ? `HTTP ${response.status}: ${detail}` : `HTTP ${response.status}`;
          if (response.status === 401) {
            errMsg += ' 请检查 API Key 是否正确、完整且未过期（401 unauthorized：API Key 无效）。';
          } else if (response.status === 404) {
            errMsg += ' 请检查接口地址是否完整、模型名是否存在（404 not found：模型不存在或地址错误）。';
          }
          finishLog('error', { httpStatus: response.status, responseRawText: errText, error: errMsg });
          throw new Error(errMsg);
        }

        const payload: unknown = await response.json();
        const providerError = detectEmbeddedProviderError(payload, response.status);
        if (providerError) {
          finishLog('error', { httpStatus: response.status, error: providerError.message });
          if (generation !== this.modelListGeneration) return false;
          this.modelOptions = [];
          this.modelLoadStatus = 'error';
          this.modelLoadError = providerError.message;
          return false;
        }

        let rawDataJson: string | undefined;
        try {
          rawDataJson = JSON.stringify(payload, null, 2);
        } catch {
          rawDataJson = undefined;
        }

        if (isPlainRecord(payload) && payload['cancelled'] === true) {
          finishLog('aborted', {
            httpStatus: response.status,
            responseRawText: rawDataJson,
            error: TAVERN_CANCELLED_MODEL_LIST_MSG,
          });
          if (generation !== this.modelListGeneration) return false;
          this.modelOptions = [];
          this.modelLoadStatus = 'error';
          this.modelLoadError = TAVERN_CANCELLED_MODEL_LIST_MSG;
          return false;
        }

        const models = extractModelIdsFromPayload(payload);
        if (models.length === 0) {
          finishLog('error', {
            httpStatus: response.status,
            responseRawText: rawDataJson,
            error: EMPTY_MODEL_LIST_MSG,
          });
          if (generation !== this.modelListGeneration) return false;
          this.modelOptions = [];
          this.modelLoadStatus = 'error';
          this.modelLoadError = EMPTY_MODEL_LIST_MSG;
          return false;
        }

        const previewList = models.slice(0, 20).join(', ') + (models.length > 20 ? ` …（共 ${models.length} 个）` : '');
        finishLog('success', {
          httpStatus: response.status,
          responseText: `获取到 ${models.length} 个模型：${previewList}`,
          responseRawText: rawDataJson,
        });

        if (generation !== this.modelListGeneration) return false;
        this.modelOptions = models;
        this.modelLoadStatus = 'success';
        return true;
      } catch (err) {
        let errorMsg: string;
        if (timedOut) {
          errorMsg = useTavernProxy
            ? 'API 端点状态检查超时（15 秒内无响应）。若 TauriTavern 弹出了「允许连接到自定义端点？」授权窗，请先点击「信任并连接」后重试。'
            : '加载模型列表超时（15 秒内无响应），请检查端点地址与网络后重试。';
        } else if (!useTavernProxy && err instanceof TypeError) {
          errorMsg = buildDirectUnreachableHint(directUrlForHint, err.message);
        } else {
          errorMsg = err instanceof Error ? err.message : '模型列表加载失败';
        }
        finishLog('error', { httpStatus: lastHttpStatus, error: errorMsg });
        if (generation !== this.modelListGeneration) return false;
        this.modelOptions = [];
        this.modelLoadStatus = 'error';
        this.modelLoadError = errorMsg;
        return false;
      } finally {
        globalThis.clearTimeout(timer);
      }
    },
  },
});
