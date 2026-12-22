import { computed, ref } from 'vue';
import { defineStore } from 'pinia';
import { createDefaultSupportAssistantSettings } from '../../core/defaults';
import type {
  SupportAgentProgress,
  SupportAssistantRequest,
  SupportAssistantResponse,
  SupportChatTurn,
  SupportKbTopic,
  SupportMessage,
} from '../../core/types/assistant';
import type { SupportAssistantSettings, SupportCustomApiConfig } from '../../core/types/settings';
import { SUPPORT_KB_TOPICS, getSupportKbTopic } from '../../services/assistant';
import { getUiRuntimeBridge, type UiRuntimeBridge } from './runtime-bridge';

export interface SupportDiagnosticsPreview {
  text: string;
  recentErrors?: string[];
  errorCount?: number;
  warnCount?: number;
}

export interface SupportConnectionTestResult {
  ok: boolean;
  elapsedMs?: number;
  note?: string;
  error?: string;
}

export interface SupportModelFetchResult {
  success: boolean;
  models?: string[];
  error?: string;
}

export interface SupportAssistantSnapshot {
  settings?: SupportAssistantSettings;
  messages?: SupportMessage[];
  diagnosticsPreviewText?: string;
  recentErrors?: string[];
  errorCount?: number;
  warnCount?: number;
}

export interface AssistantStoreBridge {
  getSupportAssistantState?(): SupportAssistantSnapshot | Promise<SupportAssistantSnapshot>;
  saveSupportAssistantSettings?(settings: SupportAssistantSettings): unknown;
  sendSupportMessage?(request: SupportAssistantRequest): Promise<SupportAssistantResponse>;
  testSupportConnection?(settings: SupportAssistantSettings): Promise<SupportConnectionTestResult>;
  fetchSupportModels?(config: SupportCustomApiConfig): Promise<SupportModelFetchResult>;
  clearSupportConversation?(): unknown;
  getSupportDiagnosticsPreview?(): SupportDiagnosticsPreview | string | Promise<SupportDiagnosticsPreview | string>;
}

let boundBridge: AssistantStoreBridge | null = null;
let messageSequence = 0;

export function bindAssistantBridge(bridge: AssistantStoreBridge | null): void {
  boundBridge = bridge;
}

function resolveBridge(): AssistantStoreBridge | null {
  if (boundBridge) return boundBridge;
  const runtime = getUiRuntimeBridge();
  return runtime ? adaptRuntimeBridge(runtime) : null;
}

function adaptRuntimeBridge(runtime: UiRuntimeBridge): AssistantStoreBridge {
  return {
    getSupportAssistantState: async () => {
      const state = await runtime.assistant.getSupportState();
      let settings: SupportAssistantSettings | undefined;
      try {
        settings = runtime.settings.getSettings().supportAssistantSettings;
      } catch {
        settings = undefined;
      }
      return {
        settings,
        messages: state.messages,
        recentErrors: state.error ? [state.error] : undefined,
      };
    },
    saveSupportAssistantSettings: (next) => runtime.assistant.saveSupportSettings(next),
    sendSupportMessage: (request) =>
      runtime.assistant.sendSupportMessage(request.question, {
        history: request.history,
        onProgress: request.onProgress,
        signal: request.signal ?? null,
      }),
    testSupportConnection: async () => {
      const result = await runtime.assistant.testSupportConnection();
      return {
        ok: result.ok === true,
        error: result.error,
        note: result.warnings?.join('；') || undefined,
      };
    },
    clearSupportConversation: () => runtime.assistant.clearSupportConversation(),
    getSupportDiagnosticsPreview: () => runtime.assistant.getSupportDiagnosticsPreview(),
  };
}

function cloneValue<T>(value: T): T {
  return JSON.parse(JSON.stringify(value ?? null)) as T;
}

function toMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error ?? '');
}

function isOkResult(value: unknown): boolean {
  if (value === false) return false;
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    if (record.ok === false || record.saved === false) return false;
  }
  return true;
}

function normalizeSupportSettings(raw: unknown): SupportAssistantSettings {
  const base = createDefaultSupportAssistantSettings();
  if (!raw || typeof raw !== 'object') return base;
  const input = raw as Partial<SupportAssistantSettings>;
  const custom: Partial<SupportCustomApiConfig> =
    input.customApiConfig && typeof input.customApiConfig === 'object' ? input.customApiConfig : {};
  const maxTokens = Number(custom.maxTokens);
  const temperature = Number(custom.temperature);
  return {
    apiSource: input.apiSource === 'custom' ? 'custom' : 'preset',
    apiPresetName: typeof input.apiPresetName === 'string' ? input.apiPresetName : base.apiPresetName,
    includeDiagnostics: input.includeDiagnostics === true,
    customApiConfig: {
      ...base.customApiConfig,
      ...custom,
      url: typeof custom.url === 'string' ? custom.url : base.customApiConfig.url,
      apiKey: typeof custom.apiKey === 'string' ? custom.apiKey : base.customApiConfig.apiKey,
      model: typeof custom.model === 'string' ? custom.model : base.customApiConfig.model,
      customApiFormat: custom.customApiFormat ?? base.customApiConfig.customApiFormat,
      sendChannel: custom.sendChannel ?? base.customApiConfig.sendChannel,
      maxTokens: Number.isFinite(maxTokens) ? maxTokens : base.customApiConfig.maxTokens,
      temperature: Number.isFinite(temperature) ? temperature : base.customApiConfig.temperature,
    },
  };
}

export const useAssistantStore = defineStore('ub-assistant', () => {
  const settings = ref<SupportAssistantSettings>(createDefaultSupportAssistantSettings());
  const messages = ref<SupportMessage[]>([]);
  const draft = ref('');
  const sending = ref(false);
  const agentStatusText = ref('');
  const activeTopicId = ref<string | null>(null);
  const lastError = ref<string | null>(null);

  const testingConnection = ref(false);
  const testResult = ref<SupportConnectionTestResult | null>(null);
  const fetchingModels = ref(false);
  const fetchedModels = ref<string[]>([]);

  const diagnosticsPreviewText = ref('');
  const recentErrors = ref<string[]>([]);
  const errorCount = ref(0);
  const warnCount = ref(0);

  let abortController: AbortController | null = null;

  const knowledgeTopics: readonly SupportKbTopic[] = SUPPORT_KB_TOPICS;
  const activeTopic = computed(() => (activeTopicId.value ? getSupportKbTopic(activeTopicId.value) : null));
  const apiSource = computed(() => settings.value.apiSource);
  const customApiConfig = computed(() => settings.value.customApiConfig);
  const apiTargetSummary = computed(() => {
    const custom = settings.value.customApiConfig;
    if (settings.value.apiSource === 'custom') {
      return {
        ready: Boolean(custom.url.trim() && custom.model.trim()),
        label: '独立 API',
        model: custom.model,
      };
    }
    return {
      ready: true,
      label: settings.value.apiPresetName ? `API 预设：${settings.value.apiPresetName}` : '当前活动 API 预设',
      model: '',
    };
  });

  function pushMessage(partial: Omit<SupportMessage, 'id' | 'createdAt'>): SupportMessage {
    messageSequence += 1;
    const message: SupportMessage = {
      id: `ub-support-${Date.now()}-${messageSequence}`,
      createdAt: Date.now(),
      ...partial,
    };
    messages.value.push(message);
    return message;
  }

  function setDraft(text: string): void {
    draft.value = String(text ?? '');
  }

  function selectTopic(id: string): void {
    activeTopicId.value = getSupportKbTopic(id) ? id : null;
  }

  function clearTopic(): void {
    activeTopicId.value = null;
  }

  async function persistSettings(
    next: SupportAssistantSettings,
    previous: SupportAssistantSettings,
  ): Promise<boolean> {
    settings.value = next;
    const bridge = resolveBridge();
    if (!bridge?.saveSupportAssistantSettings) return true;
    try {
      const result = await bridge.saveSupportAssistantSettings(cloneValue(next));
      if (!isOkResult(result)) {
        settings.value = previous;
        const record = result && typeof result === 'object' ? (result as Record<string, unknown>) : null;
        const detail = record && (record.error || record.message) ? String(record.error || record.message) : '未知错误';
        lastError.value = `AI 客服配置保存失败，已撤销本次修改：${detail}`;
        return false;
      }
      return true;
    } catch (error) {
      settings.value = previous;
      lastError.value = `AI 客服配置保存失败，已撤销本次修改：${toMessage(error)}`;
      return false;
    }
  }

  async function updateSettings(patch: Partial<Omit<SupportAssistantSettings, 'customApiConfig'>>): Promise<boolean> {
    const previous = cloneValue(settings.value);
    const next = normalizeSupportSettings({
      ...previous,
      ...patch,
      customApiConfig: previous.customApiConfig,
    });
    const saved = await persistSettings(next, previous);
    if (saved && next.includeDiagnostics) await refreshDiagnosticsPreview();
    return saved;
  }

  async function updateCustomApiConfig(patch: Partial<SupportCustomApiConfig>): Promise<boolean> {
    const previous = cloneValue(settings.value);
    const next = normalizeSupportSettings({
      ...previous,
      customApiConfig: { ...previous.customApiConfig, ...patch },
    });
    return persistSettings(next, previous);
  }

  async function refreshDiagnosticsPreview(): Promise<void> {
    const bridge = resolveBridge();
    try {
      const preview = await bridge?.getSupportDiagnosticsPreview?.();
      if (!preview) return;
      if (typeof preview === 'string') {
        diagnosticsPreviewText.value = preview;
        return;
      }
      diagnosticsPreviewText.value = preview.text ?? '';
      if (Array.isArray(preview.recentErrors)) recentErrors.value = [...preview.recentErrors];
      if (typeof preview.errorCount === 'number') errorCount.value = preview.errorCount;
      if (typeof preview.warnCount === 'number') warnCount.value = preview.warnCount;
    } catch (error) {
      lastError.value = toMessage(error);
    }
  }

  async function refreshContext(): Promise<void> {
    const bridge = resolveBridge();
    try {
      const snapshot = await bridge?.getSupportAssistantState?.();
      if (snapshot) {
        if (snapshot.settings) settings.value = normalizeSupportSettings(snapshot.settings);
        if (Array.isArray(snapshot.messages) && messages.value.length === 0 && snapshot.messages.length > 0) {
          messages.value = cloneValue(snapshot.messages);
        }
        if (typeof snapshot.diagnosticsPreviewText === 'string') diagnosticsPreviewText.value = snapshot.diagnosticsPreviewText;
        if (Array.isArray(snapshot.recentErrors)) recentErrors.value = [...snapshot.recentErrors];
        if (typeof snapshot.errorCount === 'number') errorCount.value = snapshot.errorCount;
        if (typeof snapshot.warnCount === 'number') warnCount.value = snapshot.warnCount;
      }
    } catch (error) {
      lastError.value = toMessage(error);
    }
    if (settings.value.includeDiagnostics) await refreshDiagnosticsPreview();
  }

  function stopRequest(): void {
    if (abortController) {
      abortController.abort();
      abortController = null;
    }
    sending.value = false;
    agentStatusText.value = '';
  }

  const abortRequest = stopRequest;

  async function sendMessage(text?: string): Promise<void> {
    const question = String(text ?? draft.value).trim();
    if (!question || sending.value) return;

    const history: SupportChatTurn[] = messages.value
      .filter((item) => !item.isError)
      .map((item) => ({ role: item.role, content: item.content }));
    if (text === undefined) draft.value = '';

    pushMessage({ role: 'user', content: question });

    const controller = new AbortController();
    abortController = controller;
    sending.value = true;
    agentStatusText.value = 'AI 客服正在分析问题并判断需要查阅的知识专题…';
    lastError.value = null;

    const bridge = resolveBridge();
    if (!bridge?.sendSupportMessage) {
      pushMessage({ role: 'assistant', content: 'AI 客服服务尚未接入，暂时无法回答。', isError: true });
      if (abortController === controller) abortController = null;
      sending.value = false;
      agentStatusText.value = '';
      return;
    }

    try {
      const result = await bridge.sendSupportMessage({
        question,
        history,
        settings: cloneValue(settings.value),
        includeDiagnostics: settings.value.includeDiagnostics,
        signal: controller.signal,
        onProgress: (progress: SupportAgentProgress) => {
          if (abortController === controller) agentStatusText.value = progress.message;
        },
      });
      pushMessage({
        role: 'assistant',
        content: result.reply,
        matchedTopics: result.matchedTopics,
        lookupRounds: result.lookupRounds,
        usedDiagnostics: result.usedDiagnostics,
        apiLabel: result.apiLabel,
        model: result.model,
        usage: result.usage,
      });
    } catch (error) {
      if (controller.signal.aborted || (error instanceof Error && error.name === 'AbortError')) {
        pushMessage({ role: 'assistant', content: '已停止本次提问。', isError: true });
      } else {
        const message = toMessage(error) || 'AI 客服请求失败，请检查 API 配置与网络连接。';
        pushMessage({
          role: 'assistant',
          content: `${message}\n\n如果当前所有 API 均无法连通，可先查看本页上方的离线报错提示，或前往「数据管理 → 运行日志 / Debug 问题上报」进一步排查。`,
          isError: true,
        });
      }
    } finally {
      if (abortController === controller) abortController = null;
      sending.value = false;
      agentStatusText.value = '';
      if (settings.value.includeDiagnostics) await refreshDiagnosticsPreview();
    }
  }

  async function clearConversation(): Promise<void> {
    if (sending.value) stopRequest();
    messages.value = [];
    try {
      await resolveBridge()?.clearSupportConversation?.();
    } catch {
      // Local history is already cleared; a failing runtime cleanup must not block the UI.
    }
  }

  const clearHistory = clearConversation;

  async function testConnection(): Promise<SupportConnectionTestResult | null> {
    if (testingConnection.value) return null;
    testingConnection.value = true;
    testResult.value = null;
    lastError.value = null;
    try {
      const bridge = resolveBridge();
      const result: SupportConnectionTestResult = bridge?.testSupportConnection
        ? await bridge.testSupportConnection(cloneValue(settings.value))
        : { ok: false, error: '连接测试服务尚未接入。' };
      testResult.value = result;
      if (!result.ok) lastError.value = result.error || '连接测试失败。';
      return result;
    } catch (error) {
      const result: SupportConnectionTestResult = { ok: false, error: toMessage(error) || '连接测试失败。' };
      testResult.value = result;
      lastError.value = result.error ?? null;
      return result;
    } finally {
      testingConnection.value = false;
    }
  }

  async function fetchModels(): Promise<boolean> {
    if (fetchingModels.value) return false;
    fetchingModels.value = true;
    lastError.value = null;
    try {
      const bridge = resolveBridge();
      if (!bridge?.fetchSupportModels) {
        lastError.value = '模型列表服务尚未接入。';
        return false;
      }
      const result = await bridge.fetchSupportModels(cloneValue(settings.value.customApiConfig));
      if (result.success && Array.isArray(result.models) && result.models.length > 0) {
        fetchedModels.value = [...result.models];
        if (!settings.value.customApiConfig.model) await updateCustomApiConfig({ model: result.models[0] });
        return true;
      }
      lastError.value = result.error || '未拉取到可用模型列表，请直接手动填写模型名。';
      return false;
    } catch (error) {
      lastError.value = toMessage(error) || '拉取模型列表失败。';
      return false;
    } finally {
      fetchingModels.value = false;
    }
  }

  return {
    settings,
    messages,
    draft,
    sending,
    agentStatusText,
    activeTopicId,
    lastError,
    testingConnection,
    testResult,
    fetchingModels,
    fetchedModels,
    diagnosticsPreviewText,
    recentErrors,
    errorCount,
    warnCount,
    knowledgeTopics,
    activeTopic,
    apiSource,
    customApiConfig,
    apiTargetSummary,
    setDraft,
    selectTopic,
    clearTopic,
    updateSettings,
    updateCustomApiConfig,
    refreshDiagnosticsPreview,
    refreshContext,
    sendMessage,
    stopRequest,
    abortRequest,
    clearConversation,
    clearHistory,
    testConnection,
    fetchModels,
  };
});
