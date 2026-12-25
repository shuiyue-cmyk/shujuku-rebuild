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
  writeSectionToSettings,
} from '../../ui-bridge';
import type { ApiPresetConfig, ApiProtocolFormat, ExtraPromptsConfig } from '../../domain/contracts';
import { normalizeApiPreset } from '../../domain/settings/api-preset-manager';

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
  return {
    name: preset.name,
    apiMode: 'custom',
    apiConfig: {
      url: preset.endpoint,
      apiKey: preset.apiKey,
      model: preset.model,
      max_tokens: preset.maxTokens,
      temperature: preset.temperature,
      customApiFormat: formatFromProtocol(preset.protocol),
      promptPostProcessing: preset.promptPostProcessing,
      requestHeaders: Object.keys(preset.customHeaders).length ? JSON.stringify(preset.customHeaders) : '',
      contextLimitTokens: preset.contextLimitTokens || '',
      maxConcurrency: preset.maxConcurrency || '',
    },
    streamingEnabled: preset.stream,
    reasoningEffort: preset.reasoningEffort,
    extraPrompts: preset.extraPrompts,
  };
}

function toVnextPreset(preset: AcuV2ApiPreset): ApiPresetConfig {
  const cfg = normalizeConfig(preset.apiConfig);
  const cfgRecord = preset.apiConfig as unknown as Record<string, unknown>;
  return normalizeApiPreset({
    id: preset.name,
    name: preset.name,
    protocol: protocolFromFormat(cfg.customApiFormat),
    endpoint: cfg.url,
    apiKey: cfg.apiKey,
    model: cfg.model,
    stream: preset.streamingEnabled !== false,
    reasoningEffort: preset.reasoningEffort,
    temperature: cfg.temperature,
    maxTokens: cfg.max_tokens,
    contextLimitTokens: cfg.contextLimitTokens || preset.contextLimitTokens || 0,
    maxConcurrency: cfg.maxConcurrency || preset.maxConcurrency || 4,
    customHeaders: cfg.requestHeaders,
    extraPrompts: preset.extraPrompts ?? cfgRecord['extraPrompts'],
    promptPostProcessing: cfg.promptPostProcessing,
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
): string {
  const bindings = readBindings();
  const bound = chatKey ? bindings[chatKey]?.presetName : '';
  if (bound && findPresetByName(presets, bound)) return bound;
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
): void {
  fallbackPresets = clone(presets);
  fallbackDefaultName = defaultName;
  fallbackBindings = clone(bindings);
  if (currentConfig) fallbackCurrentConfig = clone(currentConfig);

  const bridge = getUiBridge();
  if (!bridge) return;
  void writeSectionToSettings(SECTION_API_PRESETS, () => clone(presets), []);
  void writeSectionToSettings(SECTION_DEFAULT_API_PRESET, () => defaultName, '');
  void writeSectionToSettings(SECTION_API_BINDINGS, () => clone(bindings), {});
  if (currentConfig) {
    void writeSectionToSettings<AcuV2ApiConfig>(SECTION_API_CONFIG, () => clone(currentConfig), { url: '', apiKey: '', model: '' });
  }
  for (const preset of presets) {
    void bridge.runtime.services.settings.upsertApiPreset(toVnextPreset(preset));
  }
}

function buildModelsUrl(rawUrl: string, customApiFormat: string): string {
  const base = rawUrl.trim().replace(/\/+$/, '');
  if (!base) return '';
  if (customApiFormat === 'gemini_generate_content' || customApiFormat === 'gemini_interactions') {
    return base.endsWith('/models') ? base : `${base}/models`;
  }
  if (base.endsWith('/models')) return base;
  if (base.endsWith('/chat/completions')) return base.slice(0, -'/chat/completions'.length) + '/models';
  if (base.endsWith('/responses')) return base.slice(0, -'/responses'.length) + '/models';
  if (base.endsWith('/messages')) return base.slice(0, -'/messages'.length) + '/models';
  if (/\/v1$/i.test(base)) return `${base}/models`;
  return `${base}/v1/models`;
}

export const useApiPresetStore = defineStore('acu-v2-api-presets', {
  state: (): ApiPresetState => ({
    presets: [],
    defaultApiPresetName: '',
    activePresetName: '',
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
      this.activePresetName = resolveDisplayedActivePresetName(
        this.presets,
        this.defaultApiPresetName,
        this.currentChatKey,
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
      persistPresetsAndMeta(presets, target, bindings, preset?.apiConfig);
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
      const defaultName = readDefaultPresetName();
      const preset = findPresetByName(presets, target);
      persistPresetsAndMeta(presets, defaultName, bindings, preset?.apiConfig);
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
      const bindings = readBindings();
      if (oldName && oldName !== newName) {
        if (defaultName === oldName) defaultName = newName;
        for (const [k, v] of Object.entries(bindings)) {
          if (v.presetName === oldName) bindings[k] = { presetName: newName, updatedAt: Date.now() };
        }
        const bridge = getUiBridge();
        if (bridge) void bridge.runtime.services.settings.deleteApiPreset(oldName);
      }
      persistPresetsAndMeta(presets, defaultName, bindings, normalized.apiConfig);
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
      const bridge = getUiBridge();
      if (bridge) void bridge.runtime.services.settings.deleteApiPreset(target);
      persistPresetsAndMeta(next, defaultName, bindings);
      return this.applyWriteResult({ ok: true });
    },
    async testConnectionForConfig(
      apiConfig: Partial<AcuV2ApiConfig>,
      options?: { nonPrefillSupport?: boolean; signal?: AbortSignal },
    ): Promise<ApiConnectionTestResult> {
      const bridge = getUiBridge();
      const cfg = normalizeConfig(apiConfig);
      if (!cfg.url.trim() || !cfg.model.trim()) {
        return { ok: false, elapsedMs: 0, error: 'API 地址或模型名不能为空。' };
      }
      if (!bridge) {
        return { ok: false, elapsedMs: 0, error: '运行时未绑定（ui-bridge 未初始化）。' };
      }
      const preset = toVnextPreset({
        name: '__connection_test__',
        apiMode: 'custom',
        apiConfig: cfg,
        nonPrefillSupport: options?.nonPrefillSupport === true,
      });
      const res = await bridge.runtime.services.ai.testConnection(preset, options?.signal);
      const reply = (res as { reply?: string }).reply;
      return {
        ok: res.ok,
        elapsedMs: res.latencyMs,
        model: res.model,
        ...(res.ok
          ? { reply: reply || '连接成功', note: `连接成功（${res.latencyMs}ms）` }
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
      const apiKey = String(apiConfig.apiKey ?? '').trim();
      const format = String(apiConfig.customApiFormat ?? 'openai_compat').trim();

      try {
        const modelsUrl = buildModelsUrl(rawUrl, format);
        if (!modelsUrl) throw new Error('API 地址为空。');
        assertSafeHttpEndpoint(modelsUrl);

        const headers: Record<string, string> = {};
        if (apiKey) {
          if (format === 'claude_messages') {
            headers['x-api-key'] = apiKey;
            headers['anthropic-version'] = '2023-06-01';
          } else if (format === 'gemini_generate_content' || format === 'gemini_interactions') {
            headers['x-goog-api-key'] = apiKey;
          } else {
            headers['Authorization'] = `Bearer ${apiKey}`;
          }
        }

        const response = await fetch(modelsUrl, { method: 'GET', headers });
        if (!response.ok) {
          throw new Error(`HTTP ${response.status}`);
        }
        const payload = (await response.json()) as Record<string, unknown>;
        if (generation !== this.modelListGeneration) return false;

        const items = Array.isArray(payload['data'])
          ? payload['data']
          : Array.isArray(payload['models'])
            ? payload['models']
            : [];
        const models = items
          .map(item => {
            if (typeof item === 'string') return item.trim();
            if (item && typeof item === 'object') {
              const rec = item as Record<string, unknown>;
              const rawId = typeof rec['id'] === 'string' ? rec['id'] : typeof rec['name'] === 'string' ? rec['name'] : '';
              return rawId.replace(/^models\//, '').trim();
            }
            return '';
          })
          .filter(Boolean);

        this.modelOptions = Array.from(new Set(models));
        this.modelLoadStatus = 'success';
        return true;
      } catch (err) {
        if (generation !== this.modelListGeneration) return false;
        this.modelOptions = [];
        this.modelLoadStatus = 'error';
        this.modelLoadError = err instanceof Error ? err.message : '模型列表加载失败';
        return false;
      }
    },
  },
});
