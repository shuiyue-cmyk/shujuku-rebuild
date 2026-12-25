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
import type { AiUsageMetadata } from '../../domain/contracts';
import {
  createDefaultSupportAssistantSettings,
  redactDiagnosticsForSupport,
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
  model?: string;
  note?: string;
  error?: string;
}

export interface SupportOfflineErrorItem {
  id: number;
  timestamp: number;
  message: string;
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
  usage?: AiUsageMetadata;
  isError?: boolean;
}

interface SupportAssistantState {
  settings: SupportAssistantSettings;
  messages: SupportUiMessage[];
  draft: string;
  sending: boolean;
  agentStatusText: string;
  abortController: AbortController | null;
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
const VALID_FORMATS: readonly SupportCustomApiFormat[] = [
  'openai_compat',
  'openai_responses',
  'claude_messages',
  'gemini_interactions',
  'gemini_generate_content',
];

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
  return normalizeSettings(raw);
}

function persistSettings(next: SupportAssistantSettings): boolean {
  fallbackSettings = {
    ...next,
    customApiConfig: { ...next.customApiConfig },
  };
  if (getUiBridge()) {
    void writeSectionToSettings<SupportAssistantSettings>(
      SECTION_KEY,
      () => ({ ...next, customApiConfig: { ...next.customApiConfig } }),
      makeDefaultSettings(),
    );
  }
  return true;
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
  const bridge = getUiBridge();
  const preset = bridge?.runtime.services.settings.resolveApiPreset('supportAssistant', settings.apiPresetName || undefined);
  if (preset && preset.endpoint && preset.model) {
    return { ok: true, label: `预设：${preset.name}`, model: preset.model };
  }
  if (settings.apiPresetName) {
    return { ok: true, label: `预设：${settings.apiPresetName}`, model: '' };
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

    updateSettings(patch: Partial<Omit<SupportAssistantSettings, 'customApiConfig'>>): boolean {
      const next = normalizeSettings({
        ...this.settings,
        ...patch,
        customApiConfig: this.settings.customApiConfig,
      });
      this.settings = next;
      const saved = persistSettings(next);
      if (saved && next.includeDiagnostics) {
        this.refreshContext();
      }
      return saved;
    },

    updateCustomApiConfig(patch: Partial<SupportCustomApiConfig>): boolean {
      const next = normalizeSettings({
        ...this.settings,
        customApiConfig: {
          ...this.settings.customApiConfig,
          ...patch,
        },
      });
      this.settings = next;
      return persistSettings(next);
    },

    clearConversation(): void {
      if (this.sending) this.stopRequest();
      this.messages = [];
    },

    stopRequest(): void {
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

      try {
        const result = await bridge.runtime.services.supportAssistant.ask({
          question,
          history,
          diagnosticsProvider: this.settings.includeDiagnostics ? () => buildDiagnosticsSnapshot().raw : undefined,
          signal: controller.signal,
        });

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
          lookupRounds: result.consultedTopics.length > 0 ? 1 : 0,
          usedDiagnostics: result.diagnosticsAttached,
          apiLabel: target.ok ? target.label : '',
          model: target.ok ? target.model : '',
        });
      } catch (error) {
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
        this.sending = false;
        this.agentStatusText = '';
        this.refreshContext();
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
        const preset = this.settings.apiSource === 'custom'
          ? normalizeApiPreset({
              id: '__support_test__',
              name: '__support_test__',
              protocol: this.settings.customApiConfig.customApiFormat === 'claude_messages'
                ? 'anthropic'
                : this.settings.customApiConfig.customApiFormat.startsWith('gemini_')
                  ? 'gemini'
                  : 'openai',
              endpoint: this.settings.customApiConfig.url,
              apiKey: this.settings.customApiConfig.apiKey,
              model: this.settings.customApiConfig.model,
              maxTokens: this.settings.customApiConfig.maxTokens,
              temperature: this.settings.customApiConfig.temperature,
            })
          : bridge.runtime.services.settings.resolveApiPreset('supportAssistant', this.settings.apiPresetName || undefined);

        if (!preset) {
          const fail: SupportConnectionTestResult = { ok: false, elapsedMs: 0, error: '未找到可用的 API 预设。' };
          this.testResult = fail;
          toast.error(fail.error!, { muteable: false });
          return;
        }
        const res = await bridge.runtime.services.ai.testConnection(preset);
        const mapped: SupportConnectionTestResult = {
          ok: res.ok,
          elapsedMs: res.latencyMs,
          model: res.model,
          ...(res.ok ? { note: `连接成功（${res.latencyMs}ms）` } : { error: res.error || '连接测试失败' }),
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
      try {
        const base = this.settings.customApiConfig.url.trim().replace(/\/+$/, '');
        if (!base) throw new Error('请先填写独立 API 地址。');
        const modelsUrl = /\/models$/i.test(base) ? base : /\/v1$/i.test(base) ? `${base}/models` : `${base}/v1/models`;
        assertSafeHttpEndpoint(modelsUrl);
        const headers: Record<string, string> = {};
        if (this.settings.customApiConfig.apiKey) {
          if (this.settings.customApiConfig.customApiFormat === 'claude_messages') {
            headers['x-api-key'] = this.settings.customApiConfig.apiKey;
            headers['anthropic-version'] = '2023-06-01';
          } else {
            headers['Authorization'] = `Bearer ${this.settings.customApiConfig.apiKey}`;
          }
        }
        const response = await fetch(modelsUrl, { method: 'GET', headers });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const json = (await response.json()) as { data?: Array<{ id?: string }>; models?: Array<{ name?: string; id?: string }> };
        const items = Array.isArray(json.data) ? json.data : Array.isArray(json.models) ? json.models : [];
        const models = items
          .map(item => String(item?.id ?? (item as { name?: string })?.name ?? '').replace(/^models\//, '').trim())
          .filter(Boolean);
        if (models.length > 0) {
          this.fetchedModels = Array.from(new Set(models));
          if (!this.settings.customApiConfig.model) {
            this.updateCustomApiConfig({ model: this.fetchedModels[0] });
          }
          toast.success(`已加载 ${this.fetchedModels.length} 个可用模型`);
        } else {
          toast.error('未拉取到可用模型列表，请直接手动填写模型名。', { muteable: false });
        }
      } catch (err) {
        toast.error(err instanceof Error ? err.message : '未拉取到可用模型列表，请直接手动填写模型名。', { muteable: false });
      } finally {
        this.fetchingModels = false;
      }
    },
  },
});
