/**
 * AI 客服界面状态管理。
 * 配置持久化到 settings_ACU.supportAssistantSettings（失败回滚）；对话历史在面板会话内跨模式/跨页保留。
 */
import { defineStore } from 'pinia';
import { settings_ACU } from '../../services/ui-bridge/runtime-settings-bridge';
import { saveSettings_ACU } from '../../services/ui-bridge/runtime-settings-bridge';
import type { AiUsageMetadata_ACU, ApiConnectionTestResult_ACU } from '../../services/ui-bridge/ai-bridge';
import {
  normalizeSupportAssistantSettings_ACU,
  type SupportAssistantSettings_ACU,
  type SupportCustomApiConfig_ACU,
} from '../../services/ui-bridge/agent-support-bridge';
import {
  buildSupportDiagnostics_ACU,
  collectRecentOfflineErrors_ACU,
  type SupportOfflineErrorItem_ACU,
} from '../../services/ui-bridge/agent-support-bridge';
import {
  askSupportAssistant_ACU,
  fetchSupportCustomModels_ACU,
  resolveSupportApiTarget_ACU,
  testSupportApiConnection_ACU,
  type SupportChatTurn_ACU,
} from '../../services/ui-bridge/agent-support-bridge';
import { resolveLogErrorHint } from '../composables/log-error-hints';
import { useToastStore } from './toast-store';
import { useUiModeStore } from './ui-mode-store';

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
  usage?: AiUsageMetadata_ACU;
  isError?: boolean;
}

interface SupportAssistantState {
  settings: SupportAssistantSettings_ACU;
  messages: SupportUiMessage[];
  draft: string;
  sending: boolean;
  agentStatusText: string;
  abortController: AbortController | null;
  testingConnection: boolean;
  testResult: ApiConnectionTestResult_ACU | null;
  fetchingModels: boolean;
  fetchedModels: string[];
  diagnosticsPreviewText: string;
  recentErrors: SupportOfflineErrorItem_ACU[];
  errorCount: number;
  warnCount: number;
}

let messageSeq = 0;

function nextMessageId(): string {
  messageSeq += 1;
  return `ub-support-${Date.now()}-${messageSeq}`;
}

function readSettingsFromRuntime(): SupportAssistantSettings_ACU {
  return normalizeSupportAssistantSettings_ACU(settings_ACU?.supportAssistantSettings);
}

function getUiModeLabel(): string {
  try {
    return useUiModeStore().isBasicMode ? '基础模式' : '高手模式';
  } catch {
    return '高手模式';
  }
}

function persistSettingsOrRollback(
  next: SupportAssistantSettings_ACU,
  rollback: () => void,
): boolean {
  const snapshot = settings_ACU.supportAssistantSettings;
  settings_ACU.supportAssistantSettings = {
    ...next,
    customApiConfig: { ...next.customApiConfig },
  };
  const result = saveSettings_ACU();
  if (!result || result.saved !== false) return true;
  settings_ACU.supportAssistantSettings = snapshot;
  rollback();
  useToastStore().error(
    `AI 客服配置保存失败，已撤销本次修改：${result.error || result.warning || '未知错误'}`,
    { muteable: false },
  );
  return false;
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
      const resolved = resolveSupportApiTarget_ACU(state.settings);
      if (!resolved.ok) {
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
      const snapshot = buildSupportDiagnostics_ACU({
        uiModeLabel: getUiModeLabel(),
        resolveErrorHint: resolveLogErrorHint,
      });
      this.diagnosticsPreviewText = snapshot.text;
      this.recentErrors = snapshot.recentErrors;
      this.errorCount = snapshot.errorCount;
      this.warnCount = snapshot.warnCount;
    },

    refreshOfflineErrors(): void {
      this.recentErrors = collectRecentOfflineErrors_ACU(resolveLogErrorHint, 5);
    },

    updateSettings(patch: Partial<Omit<SupportAssistantSettings_ACU, 'customApiConfig'>>): boolean {
      const prev = this.settings;
      const next = normalizeSupportAssistantSettings_ACU({
        ...prev,
        ...patch,
        customApiConfig: prev.customApiConfig,
      });
      this.settings = next;
      const saved = persistSettingsOrRollback(next, () => {
        this.settings = prev;
      });
      if (saved && next.includeDiagnostics) {
        this.refreshContext();
      }
      return saved;
    },

    updateCustomApiConfig(patch: Partial<SupportCustomApiConfig_ACU>): boolean {
      const prev = this.settings;
      const next = normalizeSupportAssistantSettings_ACU({
        ...prev,
        customApiConfig: {
          ...prev.customApiConfig,
          ...patch,
        },
      });
      this.settings = next;
      return persistSettingsOrRollback(next, () => {
        this.settings = prev;
      });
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

      const history: SupportChatTurn_ACU[] = this.messages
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

      const controller = new AbortController();
      this.abortController = controller;
      this.sending = true;
      this.agentStatusText = 'AI 客服正在分析问题并判断需要查阅的知识专题…';

      try {
        const result = await askSupportAssistant_ACU({
          question,
          history,
          settings: this.settings,
          uiModeLabel: getUiModeLabel(),
          diagnosticsOptions: {
            resolveErrorHint: resolveLogErrorHint,
          },
          signal: controller.signal,
          onProgress: progress => {
            if (this.abortController === controller) {
              this.agentStatusText = progress.message;
            }
          },
        });

        this.messages.push({
          id: nextMessageId(),
          role: 'assistant',
          content: result.reply,
          createdAt: Date.now(),
          matchedTopics: result.matchedTopics,
          lookupRounds: result.lookupRounds,
          usedDiagnostics: result.usedDiagnostics,
          apiLabel: result.apiLabel,
          model: result.model,
          usage: result.usage,
        });
      } catch (error: any) {
        if (controller.signal.aborted || error?.name === 'AbortError') {
          this.messages.push({
            id: nextMessageId(),
            role: 'assistant',
            content: '已停止本次提问。',
            createdAt: Date.now(),
            isError: true,
          });
        } else {
          const message = String(error?.message || 'AI 客服请求失败，请检查 API 配置与网络连接。');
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
      try {
        const result = await testSupportApiConnection_ACU(this.settings);
        this.testResult = result;
        const toast = useToastStore();
        if (result.ok) {
          toast.success(result.note || `连接成功（${result.elapsedMs}ms）`);
        } else {
          toast.error(result.error || '连接测试失败', { muteable: false });
        }
      } finally {
        this.testingConnection = false;
      }
    },

    async fetchCustomModels(): Promise<void> {
      if (this.fetchingModels) return;
      this.fetchingModels = true;
      try {
        const result = await fetchSupportCustomModels_ACU(this.settings.customApiConfig);
        const toast = useToastStore();
        if (result.success && Array.isArray(result.models) && result.models.length > 0) {
          this.fetchedModels = result.models;
          if (!this.settings.customApiConfig.model) {
            this.updateCustomApiConfig({ model: result.models[0] });
          }
          toast.success(`已加载 ${result.models.length} 个可用模型`);
        } else {
          toast.error(result.error || '未拉取到可用模型列表，请直接手动填写模型名。', { muteable: false });
        }
      } finally {
        this.fetchingModels = false;
      }
    },
  },
});
