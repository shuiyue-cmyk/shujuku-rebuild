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
}

export interface AcuV2ApiPreset {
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
  };

  // Mirror streamingEnabled, reasoningEffort, and extraPrompts on apiConfig so draft adapters read them losslessly.
  const cfgRecord = apiConfig as unknown as Record<string, unknown>;
  cfgRecord['streamingEnabled'] = preset.stream;
  cfgRecord['reasoningEffort'] = preset.reasoningEffort;
  cfgRecord['extraPrompts'] = preset.extraPrompts;

  return {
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

  return normalizeApiPreset({
    id: preset.name,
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

  const sectionList = readSectionFromSettings<unknown>(SECTION_API_PRESETS, undefined);
  if (Array.isArray(sectionList) && sectionList.length > 0) {
    return clone(sectionList as AcuV2ApiPreset[]);
  }
  const domainPresets = bridge.runtime.services.settings.listApiPresets();
  return domainPresets.map(fromVnextPreset);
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

function persistPresetsAndMeta(
  presets: AcuV2ApiPreset[],
  defaultName: string,
  bindings: Record<string, AcuV2ApiPresetBinding>,
  currentConfig?: AcuV2ApiConfig,
  options?: { activePresetName?: string; deletedPresetName?: string },
): void {
  fallbackPresets = clone(presets);
  fallbackDefaultName = defaultName;
  fallbackBindings = clone(bindings);
  if (currentConfig) fallbackCurrentConfig = clone(currentConfig);

  const bridge = getUiBridge();
  if (!bridge) return;

  const settings = bridge.runtime.services.settings;
  const activeCode = settings.getActiveIsolationCode();
  const nextPresets = clone(presets);
  const nextBindings = clone(bindings);
  const nextConfig = currentConfig ? clone(currentConfig) : undefined;
  const vnextPresets = nextPresets.map(toVnextPreset);

  const desiredActiveName = options?.activePresetName ?? defaultName;
  const matchedActive = desiredActiveName
    ? vnextPresets.find(p => p.name === desiredActiveName || p.id === desiredActiveName)
    : undefined;
  const resolvedActiveId =
    matchedActive?.id ??
    (defaultName ? vnextPresets.find(p => p.name === defaultName || p.id === defaultName)?.id : '') ??
    '';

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

  void settings.withWrite(draft => {
    const profile = draft.profiles[activeCode];
    if (!profile) return;
    profile.apiPresets = vnextPresets;
    profile.activeApiPresetId = resolvedActiveId;
    if (options?.deletedPresetName) {
      for (const role of FEATURE_PRESET_ROLES) {
        if (profile.featurePresetIds[role] === options.deletedPresetName) {
          delete profile.featurePresetIds[role];
        }
      }
    }
    profile.sections[SECTION_API_PRESETS] = nextPresets;
    profile.sections[SECTION_DEFAULT_API_PRESET] = defaultName;
    profile.sections[SECTION_API_BINDINGS] = nextBindings;
    if (nextConfig) {
      profile.sections[SECTION_API_CONFIG] = nextConfig;
    }
  }).finally(() => {
    for (const entry of stagedEntries) {
      const latest = bridge.pendingSections.get(entry.cacheKey);
      if (latest && latest.seq === entry.seq) {
        bridge.pendingSections.delete(entry.cacheKey);
      }
    }
  });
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

export const useApiPresetStore = defineStore('acu-v2-api-presets', {
  state: (): ApiPresetState => ({
    presets: [],
    defaultApiPresetName: '',
    activePresetName: '',
    selectedPresetName: '',
    currentConfigReady: false,
    currentConfigLabel: '当前 API 配置不完整',
    currentChatKey: getCurrentChatId(),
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
      this.currentChatKey = getCurrentChatId();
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
    },
    applyWriteResult(result: ApiPresetWriteResult): boolean {
      this.refreshFromSettings();
      return result.ok === true;
    },
    setDefaultPreset(name: string): boolean {
      const target = String(name ?? '').trim();
      const presets = readPresetsFromRuntime();
      if (target && !findPresetByName(presets, target)) {
        return this.applyWriteResult({ ok: false, error: `Preset "${target}" not found.` });
      }
      const bindings = readBindings();
      const preset = findPresetByName(presets, target);
      persistPresetsAndMeta(presets, target, bindings, preset?.apiConfig, {
        activePresetName: this.selectedPresetName || target,
      });
      return this.applyWriteResult({ ok: true });
    },
    setActivePresetForCurrentChat(name: string): boolean {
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
      if (!chatKey && target && !defaultName) {
        defaultName = target;
      }
      this.selectedPresetName = target;
      const preset = findPresetByName(presets, target);
      persistPresetsAndMeta(presets, defaultName, bindings, preset?.apiConfig, {
        activePresetName: target || defaultName,
      });
      return this.applyWriteResult({ ok: true });
    },
    savePreset(presetInput: AcuV2ApiPreset, originalName = ''): boolean {
      const newName = String(presetInput?.name ?? '').trim();
      if (!newName) return this.applyWriteResult({ ok: false, error: '预设名称不能为空。' });
      const oldName = String(originalName ?? '').trim();
      const presets = readPresetsFromRuntime();
      const idxByNew = presets.findIndex(p => p.name === newName);
      const idxByOld = oldName ? presets.findIndex(p => p.name === oldName) : -1;
      if (idxByNew >= 0 && newName !== oldName) {
        return this.applyWriteResult({ ok: false, error: `预设 "${newName}" 已存在。` });
      }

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
      if (!defaultName) {
        defaultName = newName;
      }
      const bindings = readBindings();
      if (oldName && oldName !== newName) {
        if (defaultName === oldName) defaultName = newName;
        for (const [k, v] of Object.entries(bindings)) {
          if (v.presetName === oldName) bindings[k] = { presetName: newName, updatedAt: Date.now() };
        }
        if (this.selectedPresetName === oldName) {
          this.selectedPresetName = newName;
        }
      }
      const chatKey = getCurrentChatId();
      if (!chatKey || !this.selectedPresetName || this.selectedPresetName === oldName) {
        this.selectedPresetName = newName;
      }
      persistPresetsAndMeta(presets, defaultName, bindings, normalized.apiConfig, {
        activePresetName: newName,
      });
      return this.applyWriteResult({ ok: true });
    },
    saveCurrentConfigAsPreset(name: string): boolean {
      const target = String(name ?? '').trim();
      if (!target) return this.applyWriteResult({ ok: false, error: '预设名称不能为空。' });
      const current = readCurrentConfig();
      return this.savePreset({
        name: target,
        apiMode: 'custom',
        apiConfig: current,
      });
    },
    deletePreset(name: string): boolean {
      const target = String(name ?? '').trim();
      if (!target) return this.applyWriteResult({ ok: false });
      const presets = readPresetsFromRuntime();
      const next = presets.filter(p => p.name !== target);
      if (next.length === presets.length) return this.applyWriteResult({ ok: false });

      let defaultName = readDefaultPresetName();
      if (defaultName === target) defaultName = '';
      const bindings = readBindings();
      for (const [k, v] of Object.entries(bindings)) {
        if (v.presetName === target) delete bindings[k];
      }
      if (this.selectedPresetName === target) {
        this.selectedPresetName = '';
      }
      persistPresetsAndMeta(next, defaultName, bindings, undefined, {
        activePresetName: this.selectedPresetName || defaultName,
        deletedPresetName: target,
      });
      return this.applyWriteResult({ ok: true });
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
