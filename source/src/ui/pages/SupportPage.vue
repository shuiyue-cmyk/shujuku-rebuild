<template>
  <div class="ub-page support-page">
    <header class="ub-page__head">
      <div class="ub-page__titles">
        <h1 class="ub-page__title">{{ SUPPORT_COPY.title }}</h1>
        <p class="ub-page__lead">{{ SUPPORT_COPY.lead }}</p>
      </div>
      <div class="ub-page__head-actions">
        <UbBadge :tone="assistant.apiTargetSummary.ready ? 'success' : 'warn'" size="sm">
          {{ assistant.apiTargetSummary.label }}
        </UbBadge>
        <UbBadge v-if="assistant.sending" tone="accent" size="sm">
          <i class="fa-solid fa-circle-notch fa-spin" aria-hidden="true"></i>
          {{ assistant.agentStatusText || SUPPORT_COPY.chat.thinking }}
        </UbBadge>
      </div>
    </header>

    <div class="support-layout">
      <section class="support-chat-col">
        <UbCard :title="SUPPORT_COPY.chat.title" :subtitle="SUPPORT_COPY.disclaimer">
          <template #header-actions>
            <div class="card-actions">
              <UbBadge v-if="assistant.messages.length" size="sm">{{ assistant.messages.length }} 条消息</UbBadge>
              <UbButton
                variant="ghost"
                size="sm"
                :disabled="!assistant.messages.length && !assistant.sending"
                @click="onClearConversation"
              >
                <i class="fa-solid fa-trash-can" aria-hidden="true"></i>
                {{ SUPPORT_COPY.chat.clear }}
              </UbButton>
            </div>
          </template>

          <div class="quick-section">
            <div class="quick-section__head">
              <span class="quick-section__title">常见问题快捷提问</span>
              <span class="quick-section__hint">点击即可发送</span>
            </div>
            <div class="chip-row">
              <button
                v-for="(prompt, index) in SUPPORT_COPY.quickPrompts.items"
                :key="index"
                type="button"
                class="chip chip--question"
                :disabled="assistant.sending"
                @click="sendQuickQuestion(prompt)"
              >
                {{ prompt }}
              </button>
            </div>
          </div>

          <div class="topic-section">
            <div class="quick-section__head">
              <span class="quick-section__title">知识库专题</span>
              <span class="quick-section__hint">客服会按需检索产品知识库</span>
            </div>
            <div class="chip-row" role="group" aria-label="知识库专题">
              <button
                v-for="topic in assistant.knowledgeTopics"
                :key="topic.id"
                type="button"
                class="chip chip--topic"
                :class="{ 'is-active': assistant.activeTopicId === topic.id }"
                :title="topic.summary"
                :aria-pressed="assistant.activeTopicId === topic.id ? 'true' : 'false'"
                @click="onTopicClick(topic)"
              >
                <i class="fa-solid fa-book-open" aria-hidden="true"></i>
                {{ topic.title }}
              </button>
            </div>
            <div v-if="activeTopic" class="active-topic">
              <div class="active-topic__body">
                <strong>{{ activeTopic.title }}</strong>
                <span>{{ activeTopic.summary }}</span>
              </div>
              <UbButton variant="ghost" size="sm" @click="assistant.clearTopic()">
                <i class="fa-solid fa-xmark" aria-hidden="true"></i>取消专题
              </UbButton>
            </div>
          </div>

          <div ref="messageListRef" class="chat-list" role="log" aria-live="polite" aria-label="客服对话记录">
            <div v-if="assistant.messages.length === 0 && !assistant.sending" class="chat-welcome">
              <UbEmptyState
                :title="SUPPORT_COPY.chat.emptyTitle"
                :description="SUPPORT_COPY.chat.emptyHint"
                icon="fa-solid fa-comments"
              >
                <template #action>
                  <p class="chat-welcome__text">{{ SUPPORT_COPY.chat.welcome }}</p>
                </template>
              </UbEmptyState>
            </div>

            <div
              v-for="(message, index) in assistant.messages"
              :key="message.id ?? index"
              class="chat-msg"
              :class="[`chat-msg--${message.role}`, { 'is-error': message.isError }]"
            >
              <span class="chat-msg__avatar" aria-hidden="true">{{ messageRoleLabel(message) }}</span>
              <div class="chat-msg__body">
                <div class="chat-msg__bubble">{{ message.content }}</div>
                <div v-if="message.role === 'assistant'" class="chat-msg__meta">
                  <template v-if="message.matchedTopics && message.matchedTopics.length">
                    <span class="chat-msg__meta-label">引用专题：</span>
                    <UbBadge
                      v-for="topic in message.matchedTopics"
                      :key="topic.id"
                      tone="accent"
                      size="sm"
                    >
                      {{ topic.title }}
                    </UbBadge>
                  </template>
                  <UbBadge v-if="message.usedDiagnostics" tone="warn" size="sm">含脱敏诊断</UbBadge>
                  <span v-if="message.apiLabel || message.model" class="chat-msg__meta-text">
                    {{ [message.apiLabel, message.model].filter(Boolean).join(' · ') }}
                  </span>
                  <span v-if="message.lookupRounds" class="chat-msg__meta-text">
                    检索 {{ message.lookupRounds }} 轮
                  </span>
                  <span v-if="usageText(message.usage)" class="chat-msg__meta-text">
                    {{ usageText(message.usage) }}
                  </span>
                  <span v-if="message.createdAt" class="chat-msg__meta-text">
                    {{ formatTime(message.createdAt) }}
                  </span>
                  <UbButton
                    v-if="!message.isError"
                    variant="ghost"
                    size="sm"
                    @click="onCopyReply(message)"
                  >
                    <i class="fa-solid fa-copy" aria-hidden="true"></i>
                    {{ SUPPORT_COPY.chat.copyReply }}
                  </UbButton>
                </div>
              </div>
            </div>

            <div v-if="assistant.sending" class="chat-msg chat-msg--assistant chat-pending">
              <span class="chat-msg__avatar" aria-hidden="true">客</span>
              <div class="chat-msg__body">
                <div class="chat-msg__bubble chat-pending__bubble">
                  <span class="chat-pending__spinner" aria-hidden="true"></span>
                  <span>{{ assistant.agentStatusText || SUPPORT_COPY.chat.thinking }}</span>
                </div>
              </div>
            </div>
          </div>

          <div v-if="assistant.lastError" class="support-alert" role="alert">
            <i class="fa-solid fa-triangle-exclamation" aria-hidden="true"></i>
            <span>{{ assistant.lastError }}</span>
          </div>

          <div class="composer" @keydown="onComposerKeydown">
            <UbInput
              :model-value="assistant.draft"
              :placeholder="SUPPORT_COPY.chat.placeholder"
              type="textarea"
              :rows="3"
              @update:model-value="onDraftInput"
            />
            <div class="composer__actions">
              <UbButton
                variant="primary"
                :loading="assistant.sending"
                :disabled="!canSend"
                @click="onSend"
              >
                <i class="fa-solid fa-paper-plane" aria-hidden="true"></i>
                {{ assistant.sending ? SUPPORT_COPY.chat.sending : SUPPORT_COPY.chat.send }}
              </UbButton>
              <UbButton
                variant="secondary"
                :disabled="!assistant.sending"
                @click="onAbort"
              >
                <i class="fa-solid fa-stop" aria-hidden="true"></i>
                {{ SUPPORT_COPY.chat.stop }}
              </UbButton>
              <UbButton
                variant="ghost"
                :disabled="!assistant.messages.length && !assistant.sending"
                @click="onClearConversation"
              >
                {{ SUPPORT_COPY.chat.clear }}
              </UbButton>
              <span class="composer__hint">Enter 发送，Shift + Enter 换行</span>
            </div>
          </div>
          <p class="chat-disclaimer">{{ SUPPORT_COPY.disclaimer }}</p>
        </UbCard>
      </section>

      <aside class="support-side-col">
        <UbCard :title="SUPPORT_COPY.config.title" :subtitle="SUPPORT_COPY.config.description">
          <template #header-actions>
            <UbBadge :tone="configDirty ? 'warn' : 'neutral'" size="sm">
              {{ configDirty ? '有未保存修改' : '已保存' }}
            </UbBadge>
          </template>

          <UbTabs
            :model-value="configDraft.sourceMode"
            :items="sourceModeItems"
            variant="segmented"
            aria-label="API 来源"
            @update:model-value="onSourceModeChange"
          />

          <div v-if="configDraft.sourceMode === 'main'" class="mode-hint">
            <i class="fa-solid fa-wand-magic-sparkles" aria-hidden="true"></i>
            <span>{{ SUPPORT_COPY.config.autoPreset }}：{{ assistant.apiTargetSummary.label }}</span>
          </div>

          <div v-else-if="configDraft.sourceMode === 'preset'" class="config-block">
            <UbSelect
              :model-value="configDraft.apiPresetName"
              :label="SUPPORT_COPY.config.apiPresetName"
              :options="presetOptions"
              :placeholder="SUPPORT_COPY.config.autoPreset"
              :hint="presetHint"
              :disabled="!hasPresets"
              @update:model-value="onPresetChange"
            />
            <p v-if="!hasPresets" class="config-hint is-warn">{{ SUPPORT_COPY.config.noPreset }}</p>
          </div>

          <div v-else class="config-block">
            <h4 class="section-title">{{ SUPPORT_COPY.config.customTitle }}</h4>
            <div class="form-grid">
              <div class="field-span">
                <UbInput
                  :model-value="configDraft.custom.url"
                  :label="SUPPORT_COPY.config.url"
                  :placeholder="SUPPORT_COPY.config.urlPlaceholder"
                  type="text"
                  @update:model-value="v => updateCustomText('url', v)"
                />
              </div>
              <UbInput
                :model-value="configDraft.custom.apiKey"
                :label="SUPPORT_COPY.config.apiKey"
                :placeholder="SUPPORT_COPY.config.apiKeyPlaceholder"
                type="password"
                @update:model-value="v => updateCustomText('apiKey', v)"
              />
              <UbInput
                :model-value="configDraft.custom.model"
                :label="SUPPORT_COPY.config.model"
                :placeholder="SUPPORT_COPY.config.modelPlaceholder"
                type="text"
                @update:model-value="v => updateCustomText('model', v)"
              />
              <div v-if="modelOptions.length">
                <UbSelect
                  :model-value="configDraft.custom.model"
                  :label="SUPPORT_COPY.config.modelListPlaceholder"
                  :options="modelOptions"
                  :placeholder="SUPPORT_COPY.config.modelListPlaceholder"
                  @update:model-value="v => updateCustomText('model', v)"
                />
              </div>
              <UbSelect
                :model-value="configDraft.custom.customApiFormat"
                :label="SUPPORT_COPY.config.protocol"
                :options="providerOptions"
                @update:model-value="onCustomFormatChange"
              />
              <UbSelect
                :model-value="configDraft.custom.sendChannel"
                :label="SUPPORT_COPY.config.sendChannel"
                :options="sendChannelOptions"
                @update:model-value="onSendChannelChange"
              />
              <UbInput
                :model-value="configDraft.custom.maxTokens"
                label="最大回复长度"
                type="number"
                :min="1"
                @update:model-value="v => updateCustomNumber('maxTokens', v)"
              />
              <UbInput
                :model-value="configDraft.custom.temperature"
                label="温度"
                type="number"
                :min="0"
                :max="2"
                :step="0.1"
                @update:model-value="v => updateCustomNumber('temperature', v)"
              />
            </div>
            <div class="inline-actions">
              <UbButton
                variant="secondary"
                size="sm"
                :loading="assistant.fetchingModels"
                :disabled="configSaving || assistant.fetchingModels"
                @click="onFetchModels"
              >
                <i class="fa-solid fa-list" aria-hidden="true"></i>
                {{ assistant.fetchingModels ? SUPPORT_COPY.config.loadingModels : SUPPORT_COPY.config.fetchModels }}
              </UbButton>
            </div>
          </div>

          <div v-if="assistant.testResult" class="test-result" :class="assistant.testResult.ok ? 'is-ok' : 'is-error'">
            <i
              class="fa-solid"
              :class="assistant.testResult.ok ? 'fa-circle-check' : 'fa-circle-xmark'"
              aria-hidden="true"
            ></i>
            <span>{{ assistant.testResult.ok ? SUPPORT_COPY.config.connectionOk : (assistant.testResult.error || SUPPORT_COPY.config.connectionFailed) }}</span>
            <span v-if="assistant.testResult.elapsedMs !== undefined" class="test-result__meta">
              {{ assistant.testResult.elapsedMs }} ms
            </span>
            <span v-if="assistant.testResult.note" class="test-result__meta">
              {{ assistant.testResult.note }}
            </span>
          </div>

          <div class="config-actions">
            <UbButton
              variant="secondary"
              :loading="assistant.testingConnection"
              :disabled="configSaving || assistant.testingConnection"
              @click="onTestConnection"
            >
              {{ assistant.testingConnection ? SUPPORT_COPY.config.testing : SUPPORT_COPY.config.testConnection }}
            </UbButton>
            <UbButton
              variant="primary"
              :loading="configSaving"
              :disabled="configSaving"
              @click="onSaveConfig"
            >
              {{ SUPPORT_COPY.config.save }}
            </UbButton>
          </div>
        </UbCard>

        <UbCard :title="SUPPORT_COPY.diagnostics.title" :subtitle="SUPPORT_COPY.diagnostics.description">
          <template #header-actions>
            <div class="card-actions">
              <UbBadge :tone="assistant.warnCount ? 'warn' : 'neutral'" size="sm">{{ assistant.warnCount }} Warn</UbBadge>
              <UbBadge :tone="assistant.errorCount ? 'danger' : 'neutral'" size="sm">{{ assistant.errorCount }} Error</UbBadge>
            </div>
          </template>

          <UbSwitch
            :model-value="configDraft.includeDiagnostics"
            :label="SUPPORT_COPY.diagnostics.includeDiagnostics"
            description="开启后提问会附带脱敏诊断与最近报错，聊天正文等隐私内容会被省略。"
            @update:model-value="onDiagnosticsSwitch"
          />

          <div class="diag-actions">
            <UbButton variant="outline" size="sm" @click="onToggleDiagnosticsPreview">
              <i class="fa-solid fa-file-waveform" aria-hidden="true"></i>
              {{ SUPPORT_COPY.diagnostics.preview }}
            </UbButton>
            <UbButton variant="ghost" size="sm" @click="onRefreshDiagnostics">
              <i class="fa-solid fa-rotate" aria-hidden="true"></i>刷新
            </UbButton>
          </div>

          <div v-if="showDiagnostics" class="diag-preview-wrap">
            <pre class="diag-preview">{{ assistant.diagnosticsPreviewText || SUPPORT_COPY.diagnostics.previewEmpty }}</pre>
          </div>

          <div class="recent-errors">
            <h4 class="section-title">{{ SUPPORT_COPY.diagnostics.recentErrors }}</h4>
            <ul v-if="assistant.recentErrors.length" class="recent-errors__list">
              <li v-for="(error, index) in assistant.recentErrors" :key="index" class="recent-errors__item">
                {{ error }}
              </li>
            </ul>
            <p v-else class="config-hint">{{ SUPPORT_COPY.diagnostics.noRecentErrors }}</p>
          </div>
        </UbCard>
      </aside>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from 'vue';
import {
  API_PROVIDER_TYPES,
  API_SEND_CHANNELS,
  type AiTokenUsage,
  type SupportApiSource,
  type SupportCustomApiConfig,
  type SupportKbTopic,
  type SupportMessage,
} from '../../core/types';
import { API_COPY, ERROR_HINTS, SUPPORT_COPY } from '../copy';
import { requestConfirm, showUiToast } from '../bootstrap/toast-bus';
import { UbBadge, UbButton, UbCard, UbEmptyState, UbInput, UbSelect, UbSwitch, UbTabs } from '../primitives';
import { useApiStore } from '../stores/api-store';
import { useAssistantStore } from '../stores/assistant-store';

type SourceMode = 'main' | 'preset' | 'custom';

interface SupportConfigDraft {
  sourceMode: SourceMode;
  apiPresetName: string;
  includeDiagnostics: boolean;
  custom: SupportCustomApiConfig;
}

const assistant = useAssistantStore();
const apiStore = useApiStore();

const sourceModeItems = [
  { id: 'main', label: '当前活动 API' },
  { id: 'preset', label: '复用 API 预设' },
  { id: 'custom', label: '单独配置 API' },
];

const providerOptions = API_PROVIDER_TYPES.map(value => ({ value, label: API_COPY.providers[value] }));
const sendChannelOptions = API_SEND_CHANNELS.map(value => ({ value, label: SUPPORT_COPY.config.sendChannels[value] }));

const configSaving = ref(false);
const configDirty = ref(false);
const showDiagnostics = ref(false);
const messageListRef = ref<HTMLElement | null>(null);
const configDraft = ref<SupportConfigDraft>(createConfigDraft());

const activeTopic = computed(() => assistant.activeTopic);
const canSend = computed(() => !assistant.sending && assistant.draft.trim().length > 0);
const hasPresets = computed(() => apiStore.presets.length > 0);
const presetOptions = computed(() => {
  const options = apiStore.presets.map(preset => ({ label: preset.name, value: preset.name }));
  const current = configDraft.value.apiPresetName;
  if (current && !options.some(option => option.value === current)) {
    options.unshift({ label: `${current}（未在当前预设中找到）`, value: current });
  }
  return options;
});
const presetHint = computed(() => {
  if (!hasPresets.value) return SUPPORT_COPY.config.noPreset;
  const current = configDraft.value.apiPresetName;
  if (!current) return SUPPORT_COPY.config.autoPreset;
  return apiStore.presets.some(preset => preset.name === current)
    ? SUPPORT_COPY.config.apiPresetName
    : SUPPORT_COPY.config.presetMissing;
});
const modelOptions = computed(() =>
  assistant.fetchedModels.map(model => ({ label: model, value: model })),
);

function cloneValue<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function createConfigDraft(): SupportConfigDraft {
  const current = assistant.settings;
  const sourceMode: SourceMode = current.apiSource === 'custom'
    ? 'custom'
    : (current.apiPresetName ? 'preset' : 'main');
  return {
    sourceMode,
    apiPresetName: current.apiPresetName || '',
    includeDiagnostics: current.includeDiagnostics === true,
    custom: { ...current.customApiConfig },
  };
}

watch(
  () => assistant.settings,
  () => {
    configDraft.value = createConfigDraft();
    configDirty.value = false;
  },
  { deep: true },
);

watch(
  () => assistant.messages.length,
  async () => {
    await nextTick();
    scrollToBottom();
  },
);

watch(
  () => assistant.agentStatusText,
  async () => {
    await nextTick();
    scrollToBottom();
  },
);

watch(
  () => assistant.sending,
  async value => {
    if (!value) return;
    await nextTick();
    scrollToBottom();
  },
);

function scrollToBottom(): void {
  const el = messageListRef.value;
  if (el) el.scrollTop = el.scrollHeight;
}

function onDraftInput(value: string | number): void {
  assistant.setDraft(String(value));
}

function messageRoleLabel(message: SupportMessage): string {
  return message.role === 'user' ? SUPPORT_COPY.chat.you : SUPPORT_COPY.chat.assistant;
}

function usageText(usage?: AiTokenUsage): string {
  if (!usage) return '';
  const parts: string[] = [];
  if (typeof usage.promptTokens === 'number') parts.push(`输入 ${usage.promptTokens}`);
  if (typeof usage.completionTokens === 'number') parts.push(`输出 ${usage.completionTokens}`);
  return parts.length ? `tokens ${parts.join(' / ')}` : '';
}

function formatTime(at: number): string {
  try {
    return new Date(at).toLocaleTimeString('zh-CN', { hour12: false });
  } catch {
    return '';
  }
}

function updateCustomText(key: 'url' | 'apiKey' | 'model', value: string | number): void {
  configDraft.value.custom[key] = String(value);
  configDirty.value = true;
}

function updateCustomNumber(key: 'maxTokens' | 'temperature', value: string | number): void {
  const parsed = typeof value === 'number' ? value : Number(String(value).trim());
  if (!Number.isFinite(parsed)) return;
  configDraft.value.custom[key] = parsed;
  configDirty.value = true;
}

function onCustomFormatChange(value: string | number): void {
  configDraft.value.custom.customApiFormat = String(value) as SupportCustomApiConfig['customApiFormat'];
  configDirty.value = true;
}

function onSendChannelChange(value: string | number): void {
  configDraft.value.custom.sendChannel = String(value) as SupportCustomApiConfig['sendChannel'];
  configDirty.value = true;
}

function onSourceModeChange(value: string): void {
  const mode = value as SourceMode;
  configDraft.value.sourceMode = mode;
  if (mode === 'preset' && !configDraft.value.apiPresetName) {
    configDraft.value.apiPresetName = apiStore.presets[0]?.name ?? '';
  }
  configDirty.value = true;
}

function onPresetChange(value: string | number): void {
  configDraft.value.apiPresetName = String(value);
  configDirty.value = true;
}

function onDiagnosticsSwitch(value: boolean): void {
  configDraft.value.includeDiagnostics = value;
  configDirty.value = true;
  if (value && !showDiagnostics.value) {
    showDiagnostics.value = true;
    void assistant.refreshDiagnosticsPreview();
  }
}

async function persistDraft(options: { silent?: boolean } = {}): Promise<boolean> {
  if (!configDirty.value) return true;
  if (configSaving.value) return false;
  configSaving.value = true;
  try {
    const draft = cloneValue(configDraft.value);
    const nextSource: SupportApiSource = draft.sourceMode === 'custom' ? 'custom' : 'preset';
    const nextPreset = draft.sourceMode === 'preset' ? draft.apiPresetName : '';
    const customChanged = JSON.stringify(draft.custom) !== JSON.stringify(assistant.settings.customApiConfig);
    const settingsChanged = assistant.settings.apiSource !== nextSource
      || (assistant.settings.apiPresetName || '') !== nextPreset
      || Boolean(assistant.settings.includeDiagnostics) !== draft.includeDiagnostics;
    let ok = true;
    if (customChanged) {
      ok = await assistant.updateCustomApiConfig({ ...draft.custom });
    }
    if (ok && settingsChanged) {
      ok = await assistant.updateSettings({
        apiSource: nextSource,
        apiPresetName: nextPreset,
        includeDiagnostics: draft.includeDiagnostics,
      });
    }
    if (!ok) {
      showUiToast({ kind: 'error', text: assistant.lastError || SUPPORT_COPY.config.saveFailed });
      return false;
    }
    configDirty.value = false;
    if (!options.silent) showUiToast({ kind: 'success', text: SUPPORT_COPY.config.saveSuccess });
    return true;
  } finally {
    configSaving.value = false;
  }
}

async function onSaveConfig(): Promise<void> {
  if (!configDirty.value) {
    showUiToast({ kind: 'info', text: SUPPORT_COPY.config.saveSuccess });
    return;
  }
  await persistDraft();
}

async function onTestConnection(): Promise<void> {
  const persisted = await persistDraft({ silent: true });
  if (!persisted) return;
  const result = await assistant.testConnection();
  if (result?.ok) {
    showUiToast({
      kind: 'success',
      text: result.note ? `${SUPPORT_COPY.config.connectionOk} ${result.note}` : SUPPORT_COPY.config.connectionOk,
    });
  } else {
    showUiToast({ kind: 'error', text: result?.error || SUPPORT_COPY.config.connectionFailed });
  }
}

async function onFetchModels(): Promise<void> {
  const persisted = await persistDraft({ silent: true });
  if (!persisted) return;
  const ok = await assistant.fetchModels();
  if (ok) {
    showUiToast({ kind: 'success', text: SUPPORT_COPY.config.modelsLoaded });
  } else {
    showUiToast({ kind: 'error', text: assistant.lastError || SUPPORT_COPY.config.modelsFailed });
  }
}

function onTopicClick(topic: SupportKbTopic): void {
  if (assistant.activeTopicId === topic.id) {
    assistant.clearTopic();
    return;
  }
  assistant.selectTopic(topic.id);
  if (!assistant.draft.trim()) {
    assistant.setDraft(`请说明「${topic.title}」相关功能的使用方式与注意事项。`);
  }
}

async function onSend(): Promise<void> {
  if (!canSend.value) return;
  if (configDirty.value) {
    const persisted = await persistDraft({ silent: true });
    if (!persisted) return;
  }
  await assistant.sendMessage();
}

async function sendQuickQuestion(prompt: string): Promise<void> {
  if (assistant.sending) return;
  if (configDirty.value) {
    const persisted = await persistDraft({ silent: true });
    if (!persisted) return;
  }
  assistant.setDraft(prompt);
  await assistant.sendMessage();
}

function onComposerKeydown(event: KeyboardEvent): void {
  if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return;
  const target = event.target as HTMLElement | null;
  if (target?.tagName !== 'TEXTAREA') return;
  event.preventDefault();
  void onSend();
}

function onAbort(): void {
  if (!assistant.sending) return;
  assistant.stopRequest();
  showUiToast({ kind: 'info', text: SUPPORT_COPY.chat.interrupted });
}

async function onClearConversation(): Promise<void> {
  const confirmed = await requestConfirm({
    title: SUPPORT_COPY.chat.clearConfirmTitle,
    message: SUPPORT_COPY.chat.clearConfirmMessage,
    confirmLabel: SUPPORT_COPY.chat.clearConfirmLabel,
    confirmVariant: 'danger',
  });
  if (!confirmed) return;
  await assistant.clearConversation();
  showUiToast({ kind: 'success', text: SUPPORT_COPY.chat.clearSuccess });
}

async function onCopyReply(message: SupportMessage): Promise<void> {
  try {
    const clipboard = globalThis.navigator?.clipboard;
    if (!clipboard || typeof clipboard.writeText !== 'function') throw new Error('clipboard unavailable');
    await clipboard.writeText(message.content);
    showUiToast({ kind: 'success', text: SUPPORT_COPY.chat.copied });
  } catch {
    showUiToast({ kind: 'warning', text: ERROR_HINTS.copyFailed });
  }
}

async function onToggleDiagnosticsPreview(): Promise<void> {
  showDiagnostics.value = !showDiagnostics.value;
  if (showDiagnostics.value) await assistant.refreshDiagnosticsPreview();
}

async function onRefreshDiagnostics(): Promise<void> {
  await assistant.refreshDiagnosticsPreview();
}

onMounted(async () => {
  apiStore.refresh();
  await assistant.refreshContext();
  await nextTick();
  scrollToBottom();
});
</script>

<style scoped>
.support-page {
  display: flex;
  flex-direction: column;
  gap: var(--ub-s4, 16px);
  min-width: 0;
  color: var(--ub-text, var(--acu-text-1, #e8ebf2));
}

.ub-page__head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: var(--ub-s4, 16px);
  flex-wrap: wrap;
}

.ub-page__titles {
  min-width: 0;
}

.ub-page__title {
  margin: 0;
  font-size: 20px;
  font-weight: 700;
  letter-spacing: -0.01em;
  line-height: 1.3;
}

.ub-page__lead {
  margin: 6px 0 0;
  max-width: 72ch;
  color: var(--ub-text-muted, var(--acu-text-3, #8d96a8));
  font-size: var(--ub-fs-sm, 13px);
  line-height: 1.6;
}

.ub-page__head-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.card-actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 6px;
  flex-wrap: wrap;
}

.support-layout {
  display: grid;
  grid-template-columns: minmax(0, 1.25fr) minmax(320px, 0.85fr);
  gap: var(--ub-s4, 16px);
  align-items: start;
}

.support-chat-col,
.support-side-col {
  display: flex;
  flex-direction: column;
  gap: var(--ub-s4, 16px);
  min-width: 0;
}

.quick-section,
.topic-section {
  margin-bottom: var(--ub-s3, 12px);
}

.quick-section__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
  margin-bottom: 8px;
}

.quick-section__title {
  color: var(--ub-text, #e8ebf2);
  font-size: var(--ub-fs-xs, 12px);
  font-weight: 700;
  line-height: 1.4;
}

.quick-section__hint {
  color: var(--ub-text-muted, #8d96a8);
  font-size: 11px;
  line-height: 1.4;
}

.chip-row {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  max-width: 100%;
  padding: 5px 10px;
  border: 1px solid var(--ub-border, #2c3342);
  border-radius: 999px;
  background: var(--ub-surface-2, #1e232d);
  color: var(--ub-text-muted, #b8c0cf);
  font: inherit;
  font-size: var(--ub-fs-xs, 12px);
  line-height: 1.45;
  text-align: left;
  cursor: pointer;
  transition: border-color 0.14s ease, background-color 0.14s ease, color 0.14s ease;
}

.chip:hover:not(:disabled) {
  border-color: var(--ub-accent, #6d8cff);
  color: var(--ub-text, #e8ebf2);
}

.chip:focus-visible {
  outline: 2px solid var(--ub-accent, #6d8cff);
  outline-offset: 2px;
}

.chip:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.chip--question {
  border-radius: var(--ub-radius, 9px);
}

.chip--topic.is-active {
  border-color: var(--ub-accent, #6d8cff);
  background: var(--ub-accent-soft, color-mix(in srgb, var(--ub-accent, #6d8cff) 14%, transparent));
  color: var(--ub-accent, #6d8cff);
}

.active-topic {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 8px;
  margin-top: 8px;
  padding: 8px 10px;
  border: 1px solid color-mix(in srgb, var(--ub-accent, #6d8cff) 40%, transparent);
  border-radius: var(--ub-radius, 9px);
  background: var(--ub-accent-soft, color-mix(in srgb, var(--ub-accent, #6d8cff) 10%, transparent));
}

.active-topic__body {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
  font-size: var(--ub-fs-xs, 12px);
  line-height: 1.5;
}

.active-topic__body strong {
  color: var(--ub-accent, #6d8cff);
}

.active-topic__body span {
  color: var(--ub-text-muted, #b8c0cf);
  overflow-wrap: anywhere;
}

.chat-list {
  display: flex;
  flex-direction: column;
  gap: 12px;
  min-height: 280px;
  max-height: 52vh;
  padding: 12px 4px 4px;
  overflow-y: auto;
  border-top: 1px solid var(--ub-border, #232a37);
  scroll-behavior: smooth;
}

.chat-welcome {
  display: flex;
  align-items: center;
  justify-content: center;
  flex: 1 1 auto;
  padding: 12px 0;
}

.chat-welcome :deep(.ub-empty) {
  width: 100%;
}

.chat-welcome__text {
  margin: 0;
  max-width: 46ch;
  color: var(--ub-text-muted, #8d96a8);
  font-size: var(--ub-fs-xs, 12px);
  line-height: 1.65;
}

.chat-msg {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  min-width: 0;
}

.chat-msg--user {
  flex-direction: row-reverse;
}

.chat-msg__avatar {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: 0 0 auto;
  width: 28px;
  height: 28px;
  border-radius: 999px;
  background: var(--ub-surface-2, #1e232d);
  color: var(--ub-text-muted, #b8c0cf);
  font-size: 11px;
  font-weight: 700;
  line-height: 1;
  user-select: none;
}

.chat-msg--user .chat-msg__avatar {
  background: var(--ub-accent, #6d8cff);
  color: var(--ub-on-accent, #ffffff);
}

.chat-msg__body {
  display: flex;
  flex-direction: column;
  gap: 5px;
  min-width: 0;
  max-width: 84%;
}

.chat-msg--user .chat-msg__body {
  align-items: flex-end;
}

.chat-msg--assistant .chat-msg__body {
  align-items: flex-start;
}

.chat-msg__bubble {
  padding: 10px 12px;
  border: 1px solid var(--ub-border, #2c3342);
  border-radius: 12px;
  background: var(--ub-surface-2, #1e232d);
  color: var(--ub-text, #e8ebf2);
  font-size: var(--ub-fs-sm, 13px);
  line-height: 1.65;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.chat-msg--assistant .chat-msg__bubble {
  border-bottom-left-radius: 4px;
}

.chat-msg--user .chat-msg__bubble {
  border-color: transparent;
  border-bottom-right-radius: 4px;
  background: var(--ub-accent, #6d8cff);
  color: var(--ub-on-accent, #ffffff);
}

.chat-msg.is-error .chat-msg__bubble {
  border-color: color-mix(in srgb, var(--ub-danger, #f05a65) 45%, transparent);
  background: color-mix(in srgb, var(--ub-danger, #f05a65) 10%, var(--ub-surface-2, #1e232d));
  color: var(--ub-text, #e8ebf2);
}

.chat-msg__meta {
  display: flex;
  align-items: center;
  gap: 5px;
  flex-wrap: wrap;
  font-size: 11px;
  line-height: 1.4;
}

.chat-msg__meta-label,
.chat-msg__meta-text {
  color: var(--ub-text-muted, #8d96a8);
}

.chat-pending__bubble {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  color: var(--ub-text-muted, #b8c0cf);
}

.chat-pending__spinner {
  display: inline-block;
  flex: 0 0 auto;
  width: 13px;
  height: 13px;
  border: 2px solid currentColor;
  border-right-color: transparent;
  border-radius: 50%;
  animation: support-spin 0.7s linear infinite;
}

.support-alert {
  display: flex;
  align-items: flex-start;
  gap: 6px;
  margin-top: 10px;
  padding: 8px 10px;
  border: 1px solid color-mix(in srgb, var(--ub-danger, #f05a65) 45%, transparent);
  border-radius: var(--ub-radius, 9px);
  background: color-mix(in srgb, var(--ub-danger, #f05a65) 10%, transparent);
  color: var(--ub-danger, #f05a65);
  font-size: var(--ub-fs-xs, 12px);
  line-height: 1.55;
  overflow-wrap: anywhere;
}

.composer {
  margin-top: 12px;
  padding-top: 12px;
  border-top: 1px solid var(--ub-border, #232a37);
}

.composer__actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  margin-top: 8px;
}

.composer__hint {
  margin-left: auto;
  color: var(--ub-text-muted, #8d96a8);
  font-size: 11px;
  line-height: 1.4;
}

.chat-disclaimer {
  margin: 10px 0 0;
  color: var(--ub-text-muted, #8d96a8);
  font-size: 11px;
  line-height: 1.5;
}

.mode-hint {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  margin-top: 12px;
  padding: 10px;
  border: 1px solid var(--ub-border, #2c3342);
  border-radius: var(--ub-radius, 9px);
  background: var(--ub-surface-2, #1e232d);
  color: var(--ub-text-muted, #b8c0cf);
  font-size: var(--ub-fs-xs, 12px);
  line-height: 1.55;
  overflow-wrap: anywhere;
}

.config-block {
  margin-top: 12px;
}

.section-title {
  margin: 0 0 8px;
  color: var(--ub-text, #e8ebf2);
  font-size: var(--ub-fs-sm, 13px);
  font-weight: 700;
  line-height: 1.4;
}

.form-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px;
}

.field-span {
  grid-column: 1 / -1;
}

.config-hint {
  margin: 6px 0 0;
  color: var(--ub-text-muted, #8d96a8);
  font-size: var(--ub-fs-xs, 12px);
  line-height: 1.5;
}

.config-hint.is-warn {
  color: var(--ub-warn, #e6a23c);
}

.inline-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  margin-top: 10px;
}

.test-result {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  margin-top: 10px;
  padding: 8px 10px;
  border: 1px solid var(--ub-border, #2c3342);
  border-radius: var(--ub-radius, 9px);
  font-size: var(--ub-fs-xs, 12px);
  line-height: 1.5;
  overflow-wrap: anywhere;
}

.test-result.is-ok {
  border-color: color-mix(in srgb, var(--ub-success, #35c27e) 45%, transparent);
  background: color-mix(in srgb, var(--ub-success, #35c27e) 10%, transparent);
  color: var(--ub-success, #35c27e);
}

.test-result.is-error {
  border-color: color-mix(in srgb, var(--ub-danger, #f05a65) 45%, transparent);
  background: color-mix(in srgb, var(--ub-danger, #f05a65) 10%, transparent);
  color: var(--ub-danger, #f05a65);
}

.test-result__meta {
  color: var(--ub-text-muted, #8d96a8);
}

.config-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  margin-top: 12px;
}

.diag-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  margin-top: 12px;
}

.diag-preview-wrap {
  margin-top: 10px;
}

.diag-preview {
  margin: 0;
  max-height: 220px;
  padding: 10px;
  overflow: auto;
  border: 1px solid var(--ub-border, #2c3342);
  border-radius: var(--ub-radius, 9px);
  background: var(--ub-input-bg, #0f1218);
  color: var(--ub-text-muted, #b8c0cf);
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 11px;
  line-height: 1.55;
  white-space: pre-wrap;
  word-break: break-word;
}

.recent-errors {
  margin-top: 12px;
  padding-top: 12px;
  border-top: 1px solid var(--ub-border, #232a37);
}

.recent-errors__list {
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin: 0;
  padding: 0;
  max-height: 150px;
  overflow-y: auto;
  list-style: none;
}

.recent-errors__item {
  position: relative;
  padding: 4px 8px 4px 16px;
  border-radius: 6px;
  background: var(--ub-surface-2, #1e232d);
  color: var(--ub-text-muted, #b8c0cf);
  font-size: 11px;
  line-height: 1.5;
  overflow-wrap: anywhere;
}

.recent-errors__item::before {
  content: '';
  position: absolute;
  top: 10px;
  left: 7px;
  width: 5px;
  height: 5px;
  border-radius: 999px;
  background: var(--ub-warn, #e6a23c);
}

@keyframes support-spin {
  to {
    transform: rotate(360deg);
  }
}

@media (max-width: 980px) {
  .support-layout {
    grid-template-columns: minmax(0, 1fr);
  }

  .chat-list {
    max-height: 60vh;
  }
}

@media (max-width: 560px) {
  .form-grid {
    grid-template-columns: minmax(0, 1fr);
  }

  .composer__hint {
    margin-left: 0;
    flex-basis: 100%;
  }

  .chat-msg__body {
    max-width: 88%;
  }
}

@media (prefers-reduced-motion: reduce) {
  .chip {
    transition: none;
  }

  .chat-list {
    scroll-behavior: auto;
  }

  .chat-pending__spinner {
    animation-duration: 1.6s;
  }
}
</style>
