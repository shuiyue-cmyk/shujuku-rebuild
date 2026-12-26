/**
 * AI 客服界面状态管理（vnext 适配）。
 * 配置持久化到 settings 的 `supportAssistantSettings` 分节；对话历史在面板会话内保留。
 */
import { defineStore } from 'pinia';
import {
  assertSafeHttpEndpoint,
  getUiBridge,
  getUiLogBuffer,
  readSectionFromSettings,
  writeSectionToSettings,
  type SupportCustomApiFormat,
} from '../../ui-bridge';
import {
  buildCustomIncludeHeaderLines,
  buildDirectModelListRequest,
  detectEmbeddedProviderError,
  sanitizeProviderErrorText,
} from '../../domain/ai/protocol-adapter';
import type { ApiPresetConfig } from '../../domain/contracts';
import {
  createDefaultSupportAssistantSettings,
  redactDiagnosticsForSupport,
  type SupportAccumulatedUsage,
} from '../../domain/assistants/support-assistant';
import { normalizeApiPreset } from '../../domain/settings/api-preset-manager';
import { resolveLogErrorHint, type LogErrorHint } from '../composables/log-error-hints';
import { useToastStore } from './toast-store';
import { useUiModeStore } from './ui-mode-store';

export interface SupportCustomApiConfig {
  url: string;
  apiKey: string;
  model: string;
  customApiFormat: SupportCustomApiFormat;
  sendChannel: 'tavern' | 'direct';
  maxTokens: number;
  temperature: number;
}

export interface SupportAssistantSettings {
  apiSource: 'preset' | 'custom';
  apiPresetName: string;
  customApiConfig: SupportCustomApiConfig;
  includeDiagnostics: boolean;
}

export interface SupportConnectionTestResult {
  ok: boolean;
  elapsedMs: number;
  latencyMs?: number;
  model?: string;
  /** The model's actual reply text (template renders it when present). */
  reply?: string;
  note?: string;
  error?: string;
}

export interface SupportOfflineErrorItem {
  id: number;
  timestamp: number;
  message: string;
  tag: string;
  hint: LogErrorHint | null;
}

export interface SupportUiMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  createdAt: number;
  matchedTopics?: { id: string; title: string }[];
  lookupRounds?: number;
  usedDiagnostics?: boolean;
  apiLabel?: string;
  model?: string;
  usage?: SupportAccumulatedUsage;
  isError?: boolean;
}

interface SupportAssistantState {
  settings: SupportAssistantSettings;
  messages: SupportUiMessage[];
  draft: string;
  sending: boolean;
  agentStatusText: string;
  abortController: AbortController | null;
  /** Bumped on stop/clear so late responses from discarded requests are ignored. */
  conversationGeneration: number;
  testingConnection: boolean;
  testResult: SupportConnectionTestResult | null;
  fetchingModels: boolean;
  fetchedModels: string[];
  diagnosticsPreviewText: string;
  recentErrors: SupportOfflineErrorItem[];
  errorCount: number;
  warnCount: number;
}

const SECTION_KEY = 'supportAssistantSettings';
const TAVERN_STATUS_URL = '/api/backends/chat-completions/status';
const VALID_FORMATS: readonly SupportCustomApiFormat[] = [
  'openai_compat',
  'openai_responses',
  'claude_messages',
  'gemini_interactions',
  'gemini_generate_content',
];

function normalizeStatusCustomApiFormat(value: unknown): string {
  const raw = String(value ?? '').trim();
  return VALID_FORMATS.includes(raw as SupportCustomApiFormat) ? raw : '';
}

const EMPTY_REPLY_TEST_NOTE =
  '已接通，但模型没有返回正文（思考可能占满了回复长度，或模型只返回了思考内容）。';
const TAVERN_CANCELLED_MODEL_LIST_MSG =
  '已取消连接自定义端点。请在 TauriTavern 弹出的「允许连接到自定义端点？」授权窗中点击「信任并连接」后重试。';
const EMPTY_MODEL_LIST_MSG = '未能解析模型数据或列表为空。';

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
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
    .map((item) => {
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

/** Timeout for manual model-list fetches; a hung endpoint must never spin forever. */
export const SUPPORT_FETCH_MODELS_TIMEOUT_MS = 15_000;

/** Minimal shape needed to resolve a stored preset reference. */
export interface SupportApiPresetRefLike {
  readonly id: string;
  readonly name: string;
}

/**
 * Finds a preset by EITHER `id` or `name` (trimmed, exact). Migrated
 * settings may store either form (`preset_*` IDs after migration, names in
 * the picker), so resolution must accept both.
 */
export function findSupportApiPresetByRef<T extends SupportApiPresetRefLike>(
  presets: readonly T[],
  ref: string | undefined | null,
): T | null {
  const trimmed = typeof ref === 'string' ? ref.trim() : '';
  if (!trimmed) return null;
  return presets.find(preset => preset.id === trimmed || preset.name === trimmed) ?? null;
}

/**
 * Normalizes a stored `apiPresetName` reference to the preset's display
 * name. A migrated `preset_*` ID resolves to its preset name so the
 * name-valued picker never renders blank; unknown references are kept
 * verbatim (trimmed) so stale-preset errors stay meaningful.
 */
export function resolveSupportApiPresetName(
  ref: string | undefined | null,
  presets: readonly SupportApiPresetRefLike[],
): string {
  const trimmed = typeof ref === 'string' ? ref.trim() : '';
  if (!trimmed) return '';
  return findSupportApiPresetByRef(presets, trimmed)?.name ?? trimmed;
}

function getBridgeApiPresets(): readonly ApiPresetConfig[] {
  try {
    const settings = getUiBridge()?.runtime.services.settings;
    if (!settings || typeof settings.listApiPresets !== 'function') return [];
    const presets = settings.listApiPresets();
    return Array.isArray(presets) ? presets : [];
  } catch {
    return [];
  }
}

let messageSeq = 0;

function nextMessageId(): string {
  messageSeq += 1;
  return `ub-support-${Date.now()}-${messageSeq}`;
}

function makeDefaultSettings(): SupportAssistantSettings {
  const base = createDefaultSupportAssistantSettings();
  return {
    apiSource: base.apiSource,
    apiPresetName: base.apiPresetName,
    customApiConfig: {
      ...base.customApiConfig,
      sendChannel: 'tavern',
    },
    includeDiagnostics: base.includeDiagnostics,
  };
}

let fallbackSettings: SupportAssistantSettings = makeDefaultSettings();

function normalizeSettings(raw: unknown): SupportAssistantSettings {
  const defaults = makeDefaultSettings();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return defaults;
  const src = raw as Record<string, unknown>;
  const custom = (src['customApiConfig'] && typeof src['customApiConfig'] === 'object' && !Array.isArray(src['customApiConfig']))
    ? (src['customApiConfig'] as Record<string, unknown>)
    : {};
  const rawFormat = String(custom['customApiFormat'] ?? '');
  const customApiFormat: SupportCustomApiFormat = VALID_FORMATS.includes(rawFormat as SupportCustomApiFormat)
    ? (rawFormat as SupportCustomApiFormat)
    : 'openai_compat';
  const maxTokens = Number(custom['maxTokens']);
  const temperature = Number(custom['temperature']);

  return {
    apiSource: src['apiSource'] === 'custom' ? 'custom' : 'preset',
    apiPresetName: typeof src['apiPresetName'] === 'string' ? src['apiPresetName'].trim() : '',
    customApiConfig: {
      url: typeof custom['url'] === 'string' ? custom['url'].trim() : '',
      apiKey: typeof custom['apiKey'] === 'string' ? custom['apiKey'].trim() : '',
      model: typeof custom['model'] === 'string' ? custom['model'].trim() : '',
      customApiFormat,
      sendChannel: custom['sendChannel'] === 'direct' ? 'direct' : 'tavern',
      maxTokens: Number.isFinite(maxTokens) ? Math.min(65536, Math.max(256, Math.trunc(maxTokens))) : defaults.customApiConfig.maxTokens,
      temperature: Number.isFinite(temperature) ? Math.min(2, Math.max(0, Number(temperature.toFixed(2)))) : defaults.customApiConfig.temperature,
    },
    includeDiagnostics: src['includeDiagnostics'] === true,
  };
}

function readSettingsFromRuntime(): SupportAssistantSettings {
  if (!getUiBridge()) return normalizeSettings(fallbackSettings);
  const raw = readSectionFromSettings<unknown>(SECTION_KEY, undefined);
  const normalized = normalizeSettings(raw);
  if (normalized.apiSource === 'preset' && normalized.apiPresetName) {
    // Migrated references may hold a `preset_*` ID while the picker is
    // name-valued: normalize to the preset name so it never shows blank.
    return {
      ...normalized,
      apiPresetName: resolveSupportApiPresetName(normalized.apiPresetName, getBridgeApiPresets()),
    };
  }
  return normalized;
}

function cloneSettingsValue(settings: SupportAssistantSettings): SupportAssistantSettings {
  return { ...settings, customApiConfig: { ...settings.customApiConfig } };
}

let settingsPersistQueue: Promise<unknown> = Promise.resolve();

/** Serialized settings persistence: resolves only after the write lands (or fails). */
function persistSettings(next: SupportAssistantSettings): Promise<boolean> {
  const run = async (): Promise<boolean> => {
    if (!getUiBridge()) {
      fallbackSettings = cloneSettingsValue(next);
      return true;
    }
    const ok = await writeSectionToSettings<SupportAssistantSettings>(
      SECTION_KEY,
      () => cloneSettingsValue(next),
      makeDefaultSettings(),
    );
    if (ok) {
      fallbackSettings = cloneSettingsValue(next);
    }
    return ok;
  };
  const queued = settingsPersistQueue.then(run, run);
  settingsPersistQueue = queued.then((): undefined => undefined, (): undefined => undefined);
  return queued;
}

function getUiModeLabel(): string {
  try {
    return useUiModeStore().isBasicMode ? '基础模式' : '高手模式';
  } catch {
    return '高手模式';
  }
}

function collectRecentOfflineErrors(limit = 5): SupportOfflineErrorItem[] {
  const entries = getUiLogBuffer().getEntries();
  return entries
    .filter(entry => entry.level === 'error')
    .slice(-limit)
    .reverse()
    .map(entry => ({
      id: entry.id,
      timestamp: entry.timestamp,
      message: entry.message,
      tag: '运行日志',
      hint: resolveLogErrorHint({
        level: entry.level,
        tag: 'UnbirthDB',
        message: entry.detail ? `${entry.message} ${entry.detail}` : entry.message,
      }),
    }));
}

function buildDiagnosticsSnapshot(): {
  text: string;
  recentErrors: SupportOfflineErrorItem[];
  errorCount: number;
  warnCount: number;
  raw: Record<string, unknown>;
} {
  const entries = getUiLogBuffer().getEntries();
  const errorCount = entries.filter(e => e.level === 'error').length;
  const warnCount = entries.filter(e => e.level === 'warn').length;
  const recentErrors = collectRecentOfflineErrors(5);
  const bridge = getUiBridge();
  const raw = redactDiagnosticsForSupport({
    uiMode: getUiModeLabel(),
    bridgeBound: Boolean(bridge),
    chatId: bridge?.runtime.services.host.getChatId() ?? '',
    isolationKey: bridge?.runtime.services.settings.getActiveIsolationCode() ?? '',
    errorCount,
    warnCount,
    recentErrors: recentErrors.map(item => ({
      timestamp: item.timestamp,
      message: item.message,
      hintId: item.hint?.id ?? null,
    })),
  });
  return {
    text: JSON.stringify(raw, null, 2),
    recentErrors,
    errorCount,
    warnCount,
    raw,
  };
}

function resolveApiTarget(settings: SupportAssistantSettings): { ok: true; label: string; model: string } | { ok: false; error: string } {
  if (settings.apiSource === 'custom') {
    const { url, model } = settings.customApiConfig;
    if (!url || !model) {
      return { ok: false, error: '请填写独立 API 的接口地址与模型名。' };
    }
    return { ok: true, label: '独立 API', model };
  }
  const presetName = settings.apiPresetName.trim();
  const bridgePreset = getUiBridge()?.runtime.services.settings.resolveApiPreset('supportAssistant', presetName || undefined) ?? null;
  // An explicit reference must match THAT preset by id OR name; the generic
  // resolver's fallbacks (role/active/first) must never green-light a dead ref.
  let preset: ApiPresetConfig | null = null;
  if (presetName) {
    const direct = findSupportApiPresetByRef(getBridgeApiPresets(), presetName);
    preset = direct
      ?? (bridgePreset && (bridgePreset.id === presetName || bridgePreset.name === presetName) ? bridgePreset : null);
  } else {
    preset = bridgePreset;
  }
  if (preset && preset.endpoint && preset.model) {
    return { ok: true, label: `预设：${preset.name}`, model: preset.model };
  }
  if (settings.apiPresetName) {
    return { ok: false, error: '所选 API 预设已不存在，请重新选择。' };
  }
  return { ok: false, error: '尚未配置可用 API 预设。' };
}

export const useSupportAssistantStore = defineStore('acu-v2-support-assistant', {
  state: (): SupportAssistantState => ({
    settings: readSettingsFromRuntime(),
    messages: [],
    draft: '',
    sending: false,
    agentStatusText: '',
    abortController: null,
    conversationGeneration: 0,
    testingConnection: false,
    testResult: null,
    fetchingModels: false,
    fetchedModels: [],
    diagnosticsPreviewText: '',
    recentErrors: [],
    errorCount: 0,
    warnCount: 0,
  }),

  getters: {
    apiTargetSummary(state): { ready: boolean; label: string; model: string; error?: string } {
      const resolved = resolveApiTarget(state.settings);
      if (resolved.ok === false) {
        return {
          ready: false,
          label: state.settings.apiSource === 'custom' ? '独立 API（未就绪）' : '未配置 API',
          model: '',
          error: resolved.error,
        };
      }
      return {
        ready: true,
        label: resolved.label,
        model: resolved.model,
      };
    },
  },

  actions: {
    refreshContext(): void {
      this.settings = readSettingsFromRuntime();
      const snapshot = buildDiagnosticsSnapshot();
      this.diagnosticsPreviewText = snapshot.text;
      this.recentErrors = snapshot.recentErrors;
      this.errorCount = snapshot.errorCount;
      this.warnCount = snapshot.warnCount;
    },

    refreshOfflineErrors(): void {
      this.recentErrors = collectRecentOfflineErrors(5);
    },

    async updateSettings(patch: Partial<Omit<SupportAssistantSettings, 'customApiConfig'>>): Promise<boolean> {
      const previous = cloneSettingsValue(this.settings);
      const normalized = normalizeSettings({
        ...this.settings,
        ...patch,
        customApiConfig: this.settings.customApiConfig,
      });
      // Persist the display name (not a migrated `preset_*` ID) so the
      // name-valued picker and later reads stay in sync.
      const next = normalized.apiSource === 'preset' && normalized.apiPresetName
        ? { ...normalized, apiPresetName: resolveSupportApiPresetName(normalized.apiPresetName, getBridgeApiPresets()) }
        : normalized;
      this.settings = next;
      const saved = await persistSettings(next);
      if (!saved) {
        this.settings = previous;
        try {
          useToastStore().error('保存客服设置失败，已恢复上次配置。', { muteable: false });
        } catch {
          // Toast unavailable outside a mounted app; rollback already applied.
        }
        return false;
      }
      if (next.includeDiagnostics) {
        this.refreshContext();
      }
      return true;
    },

    async updateCustomApiConfig(patch: Partial<SupportCustomApiConfig>): Promise<boolean> {
      const previous = cloneSettingsValue(this.settings);
      const next = normalizeSettings({
        ...this.settings,
        customApiConfig: {
          ...this.settings.customApiConfig,
          ...patch,
        },
      });
      this.settings = next;
      const saved = await persistSettings(next);
      if (!saved) {
        this.settings = previous;
        try {
          useToastStore().error('保存客服设置失败，已恢复上次配置。', { muteable: false });
        } catch {
          // Toast unavailable outside a mounted app; rollback already applied.
        }
        return false;
      }
      return true;
    },

    clearConversation(): void {
      this.conversationGeneration += 1;
      if (this.abortController) {
        this.abortController.abort();
        this.abortController = null;
      }
      this.sending = false;
      this.agentStatusText = '';
      this.messages = [];
    },

    stopRequest(): void {
      this.conversationGeneration += 1;
      if (this.abortController) {
        this.abortController.abort();
        this.abortController = null;
      }
      this.sending = false;
      this.agentStatusText = '';
    },

    async sendQuestion(rawText?: string): Promise<void> {
      const question = String(rawText ?? this.draft).trim();
      if (!question || this.sending) return;

      const history = this.messages
        .filter(item => !item.isError)
        .map(item => ({ role: item.role, content: item.content }));

      if (rawText === undefined) {
        this.draft = '';
      }

      this.messages.push({
        id: nextMessageId(),
        role: 'user',
        content: question,
        createdAt: Date.now(),
      });

      const bridge = getUiBridge();
      if (!bridge) {
        this.messages.push({
          id: nextMessageId(),
          role: 'assistant',
          content: '当前运行时未绑定（ui-bridge 未初始化），暂无法调用 AI 客服。',
          createdAt: Date.now(),
          isError: true,
        });
        return;
      }

      const controller = new AbortController();
      this.abortController = controller;
      this.sending = true;
      this.agentStatusText = 'AI 客服正在分析问题并判断需要查阅的知识专题…';
      const generation = this.conversationGeneration;
      const isStale = (): boolean => generation !== this.conversationGeneration;

      try {
        // Persist first, then hand the domain an explicit settings snapshot:
        // asking right after editing config must never read the stale
        // settings-domain copy.
        await persistSettings(cloneSettingsValue(this.settings));
        if (isStale()) return;
        const support = bridge.runtime.services.supportAssistant as unknown as {
          ask: (request: {
            question: string;
            history: readonly { role: 'user' | 'assistant'; content: string }[];
            diagnosticsProvider?: () => Record<string, unknown>;
            uiModeLabel?: string;
            signal?: AbortSignal;
            settingsOverride?: SupportAssistantSettings;
          }) => Promise<{
            ok: boolean;
            reply: string;
            consultedTopics: readonly string[];
            diagnosticsAttached: boolean;
            error?: string;
            rounds?: number;
            apiLabel?: string;
            model?: string;
            usage?: SupportAccumulatedUsage;
          }>;
        };
        const result = await support.ask({
          question,
          history,
          diagnosticsProvider: this.settings.includeDiagnostics ? () => buildDiagnosticsSnapshot().raw : undefined,
          uiModeLabel: getUiModeLabel(),
          signal: controller.signal,
          settingsOverride: cloneSettingsValue(this.settings),
        });
        if (isStale()) return;

        if (!result.ok) {
          throw new Error(result.error || 'AI 客服请求失败。');
        }

        const topicsMeta = bridge.runtime.services.supportAssistant.listKnowledgeTopics();
        const titleById = new Map(topicsMeta.map(t => [t.id, t.title]));
        const target = resolveApiTarget(this.settings);

        this.messages.push({
          id: nextMessageId(),
          role: 'assistant',
          content: result.reply,
          createdAt: Date.now(),
          matchedTopics: result.consultedTopics.map(id => ({ id, title: titleById.get(id) ?? id })),
          lookupRounds: result.rounds ?? (result.consultedTopics.length > 0 ? 1 : 0),
          usedDiagnostics: result.diagnosticsAttached,
          apiLabel: result.apiLabel || (target.ok ? target.label : ''),
          model: result.model || (target.ok ? target.model : ''),
          usage: result.usage,
        });
      } catch (error) {
        if (isStale()) return;
        if (controller.signal.aborted || (error instanceof Error && error.name === 'AbortError')) {
          this.messages.push({
            id: nextMessageId(),
            role: 'assistant',
            content: '已停止本次提问。',
            createdAt: Date.now(),
            isError: true,
          });
        } else {
          const message = error instanceof Error ? error.message : 'AI 客服请求失败，请检查 API 配置与网络连接。';
          this.messages.push({
            id: nextMessageId(),
            role: 'assistant',
            content: `${message}\n\n如果当前所有 API 均无法连通，可先查看本页上方的离线报错提示，或前往「高级工具 → 运行日志 / Debug 问题上报」进一步排查。`,
            createdAt: Date.now(),
            isError: true,
          });
        }
      } finally {
        if (this.abortController === controller) {
          this.abortController = null;
        }
        if (!isStale()) {
          this.sending = false;
          this.agentStatusText = '';
          this.refreshContext();
        }
      }
    },

    async testConnection(): Promise<void> {
      if (this.testingConnection) return;
      this.testingConnection = true;
      this.testResult = null;
      const toast = useToastStore();
      try {
        const bridge = getUiBridge();
        if (!bridge) {
          const fail: SupportConnectionTestResult = { ok: false, elapsedMs: 0, error: '运行时未绑定（ui-bridge 未初始化）。' };
          this.testResult = fail;
          toast.error(fail.error!, { muteable: false });
          return;
        }
        let preset: ApiPresetConfig | null;
        if (this.settings.apiSource === 'custom') {
          preset = normalizeApiPreset({
            id: '__support_test__',
            name: '__support_test__',
            protocol: this.settings.customApiConfig.customApiFormat === 'claude_messages'
              ? 'anthropic'
              : this.settings.customApiConfig.customApiFormat.startsWith('gemini_')
                ? 'gemini'
                : 'openai',
            customApiFormat: this.settings.customApiConfig.customApiFormat,
            sendChannel: this.settings.customApiConfig.sendChannel,
            endpoint: this.settings.customApiConfig.url,
            apiKey: this.settings.customApiConfig.apiKey,
            model: this.settings.customApiConfig.model,
            maxTokens: this.settings.customApiConfig.maxTokens,
            temperature: this.settings.customApiConfig.temperature,
          });
        } else {
          // Resolve the stored reference by preset id OR name (migrated IDs included).
          const presetName = this.settings.apiPresetName.trim();
          const resolved = bridge.runtime.services.settings.resolveApiPreset('supportAssistant', presetName || undefined);
          const direct = presetName ? findSupportApiPresetByRef(getBridgeApiPresets(), presetName) : null;
          preset = direct
            ?? (presetName
              ? (resolved && (resolved.id === presetName || resolved.name === presetName) ? resolved : null)
              : resolved);
        }

        if (!preset) {
          const fail: SupportConnectionTestResult = { ok: false, elapsedMs: 0, error: '未找到可用的 API 预设。' };
          this.testResult = fail;
          toast.error(fail.error!, { muteable: false });
          return;
        }
        const res = await bridge.runtime.services.ai.testConnection(preset);
        const reply = typeof res.reply === 'string' ? res.reply.trim() : '';
        const mapped: SupportConnectionTestResult = {
          ok: res.ok,
          elapsedMs: res.latencyMs,
          latencyMs: res.latencyMs,
          model: res.model,
          reply,
          ...(res.ok
            ? { note: reply ? '连接成功' : EMPTY_REPLY_TEST_NOTE }
            : { error: res.error || '连接测试失败' }),
        };
        this.testResult = mapped;
        if (mapped.ok) toast.success(mapped.note!);
        else toast.error(mapped.error!, { muteable: false });
      } finally {
        this.testingConnection = false;
      }
    },

    async fetchCustomModels(): Promise<void> {
      if (this.fetchingModels) return;
      this.fetchingModels = true;
      const toast = useToastStore();
      const bridge = getUiBridge();
      let logId: number | undefined;
      let logFinished = false;
      let lastHttpStatus: number | undefined;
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

      // 15s ceiling via AbortController: a hung endpoint must never leave
      // `fetchingModels` stuck on forever (d681465c parity).
      const fetchController = new AbortController();
      let fetchTimedOut = false;
      const fetchTimeoutTimer = globalThis.setTimeout(() => {
        fetchTimedOut = true;
        fetchController.abort();
      }, SUPPORT_FETCH_MODELS_TIMEOUT_MS);

      try {
        const rawUrl = this.settings.customApiConfig.url.trim();
        if (!rawUrl) throw new Error('请先填写独立 API 地址。');
        assertSafeHttpEndpoint(rawUrl);

        const apiKey = this.settings.customApiConfig.apiKey.replace(/[\r\n\0]+/g, '').trim();
        const format = this.settings.customApiConfig.customApiFormat;
        const normalizedFormat = normalizeStatusCustomApiFormat(format);
        const sendChannel = this.settings.customApiConfig.sendChannel === 'direct' ? 'direct' : 'tavern';
        const useTavernProxy = sendChannel !== 'direct' && bridge !== null;

        let response: Response;
        if (useTavernProxy) {
          const includeHeaders = buildCustomIncludeHeaderLines({
            endpoint: rawUrl,
            apiKey,
            includeBearerAuth: true,
          });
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
            signal: fetchController.signal,
          });
        } else {
          const direct = buildDirectModelListRequest(rawUrl, apiKey, format);
          if (!direct.url) throw new Error('请先填写独立 API 地址。');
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
            signal: fetchController.signal,
          });
        }

        lastHttpStatus = response.status;

        if (!response.ok) {
          const errText = sanitizeProviderErrorText(await response.text().catch((): string => ''));
          const detail = errText.trim().slice(0, 160);
          const errMsg = detail ? `HTTP ${response.status}: ${detail}` : `HTTP ${response.status}`;
          finishLog('error', { httpStatus: response.status, responseRawText: errText, error: errMsg });
          throw new Error(errMsg);
        }

        const payload: unknown = await response.json();
        const providerError = detectEmbeddedProviderError(payload, response.status);
        if (providerError) {
          finishLog('error', { httpStatus: response.status, error: providerError.message });
          toast.error(providerError.message, { muteable: false });
          return;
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
          toast.error(TAVERN_CANCELLED_MODEL_LIST_MSG, { muteable: false });
          return;
        }

        const models = extractModelIdsFromPayload(payload);
        if (models.length > 0) {
          const previewList = models.slice(0, 20).join(', ') + (models.length > 20 ? ` …（共 ${models.length} 个）` : '');
          finishLog('success', {
            httpStatus: response.status,
            responseText: `获取到 ${models.length} 个模型：${previewList}`,
            responseRawText: rawDataJson,
          });
          this.fetchedModels = models;
          if (!this.settings.customApiConfig.model) {
            this.updateCustomApiConfig({ model: this.fetchedModels[0] });
          }
          toast.success(`已加载 ${this.fetchedModels.length} 个可用模型`);
        } else {
          finishLog('error', {
            httpStatus: response.status,
            responseRawText: rawDataJson,
            error: EMPTY_MODEL_LIST_MSG,
          });
          toast.error(EMPTY_MODEL_LIST_MSG, { muteable: false });
        }
      } catch (err) {
        const msg = fetchTimedOut
          ? '拉取模型列表超时（15 秒），请检查接口地址与网络后重试。'
          : err instanceof Error ? err.message : '未拉取到可用模型列表，请直接手动填写模型名。';
        finishLog('error', { httpStatus: lastHttpStatus, error: msg });
        toast.error(msg, { muteable: false });
      } finally {
        globalThis.clearTimeout(fetchTimeoutTimer);
        this.fetchingModels = false;
      }
    },
  },
});
