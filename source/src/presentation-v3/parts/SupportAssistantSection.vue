<template>
  <div class="ub-support" :class="{ 'ub-support--compact': compact }">
    <UbSection
      :id="id"
      title="AI 客服"
      :description="compact
        ? '遇到配置或报错问题时，可在此直接询问；默认复用已配好的 API，也可单独填写客服专用接口。'
        : '结合内置产品知识库与可选脱敏诊断回答使用与排障问题；仅提供操作指引，不直接改动你的配置或数据。'"
      icon="fa-solid fa-headset"
      padded
    >
      <template #actions>
        <UbBadge :variant="store.apiTargetSummary.ready ? 'success' : 'warning'">
          {{ store.apiTargetSummary.ready ? `${store.apiTargetSummary.label} · ${store.apiTargetSummary.model}` : store.apiTargetSummary.label }}
        </UbBadge>
        <UbButton
          v-if="store.messages.length"
          size="sm"
          variant="ghost"
          icon="fa-solid fa-trash-can"
          :disabled="store.sending"
          @click="store.clearConversation"
        >
          清空对话
        </UbButton>
      </template>

      <div class="ub-support__stack">
        <!-- 离线兜底报错提示（即使 API 不可用也可查看） -->
        <UbCallout v-if="store.recentErrors.length" kind="warning">
          <div class="ub-support__offline">
            <div class="ub-support__offline-head">
              <strong>检测到近期有 {{ store.errorCount }} 条运行报错（离线兜底参考）</strong>
              <UbButton
                v-if="!uiMode.isBasicMode"
                size="sm"
                variant="ghost"
                icon="fa-solid fa-screwdriver-wrench"
                @click="goAdvancedTools"
              >
                去高级工具看日志
              </UbButton>
            </div>
            <div class="ub-support__offline-item">
              <span>[{{ store.recentErrors[0].timestamp }}] [{{ store.recentErrors[0].tag }}] {{ store.recentErrors[0].hint?.summary || store.recentErrors[0].message }}</span>
              <span v-if="store.recentErrors[0].hint?.steps?.length" class="ub-support__offline-step">
                建议优先检查：{{ store.recentErrors[0].hint.steps[0] }}
              </span>
            </div>
          </div>
        </UbCallout>

        <!-- API 配置区（基础模式默认折叠，高手模式可按需展开/收起；未就绪时自动展开） -->
        <UbDisclosure
          label="客服 API 配置"
          :meta="apiDisclosureMeta"
          :expanded="apiConfigExpanded"
          :body-id="`${id || 'support'}-api-panel`"
          @toggle="apiConfigExpanded = !apiConfigExpanded"
        >
          <div class="ub-support__config">
            <UbRow label="API 来源" hint="默认复用「API」页已配好的预设；主接口不可用时可切到独立配置填写备用接口。">
              <UbSegmented
                :model-value="store.settings.apiSource"
                :options="API_SOURCE_OPTIONS"
                aria-label="客服 API 来源"
                @update:model-value="onApiSourceChange"
              />
            </UbRow>

            <template v-if="store.settings.apiSource === 'preset'">
              <UbRow label="使用的 API 预设" hint="选「当前」会随通用 API 预设自动切换；选具体预设则固定给客服使用。">
                <div class="ub-support__inline">
                  <UbSelect
                    :model-value="store.settings.apiPresetName"
                    :options="apiPresetSelectOptions"
                    aria-label="客服使用的 API 预设"
                    @update:model-value="store.updateSettings({ apiPresetName: $event })"
                  />
                  <UbButton
                    size="sm"
                    variant="ghost"
                    icon="fa-solid fa-plug-circle-check"
                    :busy="store.testingConnection"
                    @click="store.testConnection"
                  >
                    测试连接
                  </UbButton>
                </div>
              </UbRow>
            </template>

            <template v-else>
              <UbRow label="端点（基础 URL）" hint="填写完整的 http(s):// 地址，例如 https://example.com/v1" stack>
                <UbInput
                  :model-value="store.settings.customApiConfig.url"
                  placeholder="https://api.openai.com/v1"
                  aria-label="客服独立 API 端点"
                  @update:model-value="store.updateCustomApiConfig({ url: String($event) })"
                />
              </UbRow>
              <UbRow label="API 密钥" hint="仅保存在本机扩展设置中，导出诊断报告时会自动脱敏隐藏。" stack>
                <UbInput
                  type="password"
                  autocomplete="off"
                  :model-value="store.settings.customApiConfig.apiKey"
                  placeholder="sk-..."
                  aria-label="客服独立 API 密钥"
                  @update:model-value="store.updateCustomApiConfig({ apiKey: String($event) })"
                />
              </UbRow>
              <UbRow label="接口协议与发送方式" hint="绝大多数情况保持「兼容 OpenAI」与「经酒馆转接发送」即可。">
                <div class="ub-support__inline">
                  <UbSelect
                    :model-value="store.settings.customApiConfig.customApiFormat"
                    :options="formatOptions"
                    aria-label="客服接口协议"
                    @update:model-value="store.updateCustomApiConfig({ customApiFormat: $event as any })"
                  />
                  <UbSelect
                    :model-value="store.settings.customApiConfig.sendChannel"
                    :options="SEND_CHANNEL_OPTIONS"
                    aria-label="客服发送方式"
                    @update:model-value="store.updateCustomApiConfig({ sendChannel: $event as any })"
                  />
                </div>
              </UbRow>
              <UbRow label="模型名" hint="可点「加载模型」从接口拉取，或直接手填模型名称。" stack>
                <div class="ub-support__model-row">
                  <UbInput
                    :model-value="store.settings.customApiConfig.model"
                    placeholder="例如 gpt-4o-mini / deepseek-chat / gemini-2.5-flash"
                    aria-label="客服独立模型名"
                    @update:model-value="store.updateCustomApiConfig({ model: String($event) })"
                  />
                  <UbSelect
                    v-if="fetchedModelOptions.length"
                    :model-value="store.settings.customApiConfig.model"
                    :options="fetchedModelOptions"
                    placeholder="从已拉取列表选择"
                    aria-label="选择已拉取的客服模型"
                    @update:model-value="store.updateCustomApiConfig({ model: $event })"
                  />
                  <div class="ub-support__inline">
                    <UbButton
                      size="sm"
                      variant="ghost"
                      icon="fa-solid fa-rotate"
                      :busy="store.fetchingModels"
                      @click="store.fetchCustomModels"
                    >
                      加载模型
                    </UbButton>
                    <UbButton
                      size="sm"
                      variant="ghost"
                      icon="fa-solid fa-plug-circle-check"
                      :busy="store.testingConnection"
                      @click="store.testConnection"
                    >
                      测试连接
                    </UbButton>
                  </div>
                </div>
              </UbRow>
            </template>

            <UbCallout
              v-if="store.testResult"
              :kind="store.testResult.ok ? 'success' : 'error'"
            >
              {{ store.testResult.ok
                ? `连接正常（${store.testResult.elapsedMs}ms）${store.testResult.reply ? `：${store.testResult.reply}` : (store.testResult.note ? `：${store.testResult.note}` : '')}`
                : (store.testResult.error || '连接测试失败') }}
            </UbCallout>
          </div>
        </UbDisclosure>

        <!-- 隐私脱敏诊断开关 -->
        <div class="ub-support__diag-box">
          <UbRow
            label="附带脱敏诊断与最近报错"
            hint="勾选后提问会附带当前开关状态、版本环境与脱敏报错摘要（不含 API Key 与聊天正文），便于直接定位故障。"
          >
            <UbSwitch
              :model-value="store.settings.includeDiagnostics"
              aria-label="附带脱敏诊断与最近报错"
              @update:model-value="onToggleDiagnostics"
            />
          </UbRow>
          <div v-if="store.settings.includeDiagnostics" class="ub-support__diag-preview">
            <UbDisclosure
              label="预览即将发送的脱敏诊断信息"
              :meta="`Error ${store.errorCount} · Warn ${store.warnCount}`"
              :expanded="diagPreviewExpanded"
              flat
              @toggle="toggleDiagPreview"
            >
              <div class="ub-support__diag-actions">
                <UbButton size="sm" variant="ghost" icon="fa-solid fa-rotate" @click="store.refreshContext">刷新诊断摘要</UbButton>
              </div>
              <pre class="ub-support__pre">{{ store.diagnosticsPreviewText }}</pre>
            </UbDisclosure>
          </div>
        </div>

        <!-- 快捷提问 -->
        <div class="ub-support__chips" role="list" aria-label="常见问题快捷提问">
          <button
            v-for="prompt in QUICK_PROMPTS"
            :key="prompt"
            type="button"
            class="ub-support__chip"
            :disabled="store.sending"
            @click="askQuickPrompt(prompt)"
          >
            {{ prompt }}
          </button>
        </div>

        <!-- 对话记录 -->
        <div ref="feedEl" class="ub-support__feed" :class="{ 'is-empty': !store.messages.length }">
          <div v-if="!store.messages.length" class="ub-support__empty">
            <i class="fa-solid fa-comments ub-support__empty-icon" aria-hidden="true"></i>
            <p>把你遇到的报错、设置疑问或想实现的效果直接发在这里，我会结合产品说明为你排查。</p>
          </div>

          <article
            v-for="msg in store.messages"
            :key="msg.id"
            class="ub-support__msg"
            :class="[`is-${msg.role}`, { 'is-error': msg.isError }]"
          >
            <header class="ub-support__msg-head">
              <span class="ub-support__msg-role">
                <i :class="msg.role === 'user' ? 'fa-solid fa-user' : 'fa-solid fa-headset'" aria-hidden="true"></i>
                {{ msg.role === 'user' ? '你' : 'AI 客服' }}
              </span>
              <span class="ub-support__msg-meta">
                <span v-if="msg.usedDiagnostics" class="ub-support__tag">已带脱敏诊断</span>
                <span v-if="msg.model" class="ub-support__tag">{{ msg.model }}</span>
                <button
                  v-if="msg.role === 'assistant'"
                  type="button"
                  class="ub-support__copy"
                  title="复制回复"
                  @click="copyReply(msg.content)"
                >
                  <i class="fa-regular fa-copy" aria-hidden="true"></i> 复制
                </button>
              </span>
            </header>
            <div class="ub-support__msg-body">{{ msg.content }}</div>
            <footer v-if="msg.matchedTopics?.length" class="ub-support__msg-foot">
              {{ msg.lookupRounds && msg.lookupRounds > 0
                ? `Agent 按需查阅专题：${msg.matchedTopics.map(t => t.title).join(' / ')}`
                : '依据产品概览直接回复' }}
            </footer>
          </article>

          <div v-if="store.sending" class="ub-support__thinking" role="status">
            <span class="ub-support__spinner" aria-hidden="true"></span>
            <span>{{ store.agentStatusText || 'AI 客服正在分析问题并按需查阅产品知识库…' }}</span>
          </div>
        </div>

        <!-- 输入区 -->
        <div class="ub-support__composer">
          <UbTextarea
            :model-value="store.draft"
            :rows="compact ? 3 : 4"
            placeholder="描述你遇到的问题或直接粘贴报错信息，例如：为什么发完消息没有自动填表？"
            aria-label="向 AI 客服提问"
            @update:model-value="store.draft = $event"
            @keydown="onComposerKeydown"
          />
          <div class="ub-support__composer-bar">
            <span class="ub-support__hint">
              {{ store.sending ? '请求进行中，可随时点停止' : 'Ctrl / ⌘ + Enter 发送 · 仅提供排障指引，不会修改你的数据' }}
            </span>
            <UbButton
              v-if="store.sending"
              variant="danger"
              icon="fa-solid fa-stop"
              @click="store.stopRequest"
            >
              停止
            </UbButton>
            <UbButton
              v-else
              variant="primary"
              icon="fa-solid fa-paper-plane"
              :disabled="!store.draft.trim()"
              @click="submit"
            >
              发送提问
            </UbButton>
          </div>
        </div>
      </div>
    </UbSection>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from 'vue';
import { SUPPORT_CUSTOM_API_FORMAT_OPTIONS_ACU } from '../../service/support-assistant/support-settings';
import { useApiPresetSelectOptions } from '../../presentation-v2/composables/useApiPresetSelectOptions';
import { useRouterStore } from '../../presentation-v2/stores/router-store';
import { useSupportAssistantStore } from '../../presentation-v2/stores/support-assistant-store';
import { useToastStore } from '../../presentation-v2/stores/toast-store';
import { useUiModeStore } from '../../presentation-v2/stores/ui-mode-store';
import UbBadge from '../ui/UbBadge.vue';
import UbButton from '../ui/UbButton.vue';
import UbCallout from '../ui/UbCallout.vue';
import UbDisclosure from '../ui/UbDisclosure.vue';
import UbInput from '../ui/UbInput.vue';
import UbRow from '../ui/UbRow.vue';
import UbSection from '../ui/UbSection.vue';
import UbSegmented, { type UbSegmentedOption } from '../ui/UbSegmented.vue';
import UbSelect, { type UbSelectOption } from '../ui/UbSelect.vue';
import UbSwitch from '../ui/UbSwitch.vue';
import UbTextarea from '../ui/UbTextarea.vue';

const props = withDefaults(defineProps<{
  id?: string;
  compact?: boolean;
}>(), {
  id: 'support-assistant',
  compact: false,
});

const API_SOURCE_OPTIONS: UbSegmentedOption[] = [
  { value: 'preset', label: '复用 API 预设' },
  { value: 'custom', label: '单独配置 API' },
];

const SEND_CHANNEL_OPTIONS: UbSelectOption[] = [
  { value: 'tavern', label: '经酒馆转接发送（推荐）' },
  { value: 'direct', label: '数据库直接发送' },
];

const QUICK_PROMPTS: readonly string[] = [
  '刚装好 UnbirthDB，最快怎么配好开始用？',
  '发完消息没有自动填表，应该按什么顺序排查？',
  'API 测试连接报错 401 / 403 / 404 / 429 怎么处理？',
  '剧情推进变灰暂停了，或者和纪要召回冲突怎么办？',
  '填表成功但世界书没同步，或者想补填漏掉的楼层怎么做？',
];

const store = useSupportAssistantStore();
const uiMode = useUiModeStore();
const router = useRouterStore();
const toast = useToastStore();
const { apiPresetSelectOptions } = useApiPresetSelectOptions();

const feedEl = ref<HTMLElement | null>(null);
const apiConfigExpanded = ref(!store.apiTargetSummary.ready);
const diagPreviewExpanded = ref(false);

const formatOptions = computed<UbSelectOption[]>(() =>
  SUPPORT_CUSTOM_API_FORMAT_OPTIONS_ACU.map(item => ({ value: item.value, label: item.label })),
);

const fetchedModelOptions = computed<UbSelectOption[]>(() =>
  store.fetchedModels.map(model => ({ value: model, label: model })),
);

const apiDisclosureMeta = computed(() => {
  if (store.apiTargetSummary.ready) {
    return `${store.apiTargetSummary.label}（${store.apiTargetSummary.model}）`;
  }
  return '点击配置接口';
});

function scrollFeedToBottom(): void {
  void nextTick(() => {
    if (feedEl.value) {
      feedEl.value.scrollTop = feedEl.value.scrollHeight;
    }
  });
}

function onApiSourceChange(value: string): void {
  store.updateSettings({ apiSource: value === 'custom' ? 'custom' : 'preset' });
}

function onToggleDiagnostics(enabled: boolean): void {
  store.updateSettings({ includeDiagnostics: enabled });
  if (enabled) {
    store.refreshContext();
  }
}

function toggleDiagPreview(): void {
  diagPreviewExpanded.value = !diagPreviewExpanded.value;
  if (diagPreviewExpanded.value) {
    store.refreshContext();
  }
}

function goAdvancedTools(): void {
  router.setActivePage('advanced-tools');
}

async function askQuickPrompt(prompt: string): Promise<void> {
  await store.sendQuestion(prompt);
  scrollFeedToBottom();
}

async function submit(): Promise<void> {
  await store.sendQuestion();
  scrollFeedToBottom();
}

function onComposerKeydown(event: KeyboardEvent): void {
  if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
    event.preventDefault();
    void submit();
  }
}

async function copyReply(content: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(content);
    toast.success('已复制客服回复');
  } catch {
    toast.warning('当前环境不支持自动复制，请手动选中文本复制');
  }
}

watch(
  () => store.messages.length,
  () => {
    scrollFeedToBottom();
    const last = store.messages[store.messages.length - 1];
    if (last?.role === 'assistant' && last.isError) {
      apiConfigExpanded.value = true;
    }
  },
);

watch(
  () => store.testResult,
  (result) => {
    if (result && !result.ok) {
      apiConfigExpanded.value = true;
    }
  },
);

onMounted(() => {
  store.refreshContext();
  if (!store.apiTargetSummary.ready) {
    apiConfigExpanded.value = true;
  }
});
</script>

<style scoped>
.ub-support__stack {
  display: flex;
  flex-direction: column;
  gap: var(--ub-s3);
}

.ub-support__offline {
  display: flex;
  flex-direction: column;
  gap: var(--ub-s1);
}

.ub-support__offline-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--ub-s2);
  flex-wrap: wrap;
}

.ub-support__offline-item {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.ub-support__offline-step {
  color: var(--ub-text-2);
}

.ub-support__config {
  display: flex;
  flex-direction: column;
  gap: var(--ub-s2);
}

.ub-support__inline {
  display: flex;
  align-items: center;
  gap: var(--ub-s2);
  flex-wrap: wrap;
}

.ub-support__model-row {
  display: flex;
  flex-direction: column;
  gap: var(--ub-s2);
  width: 100%;
}

.ub-support__diag-box {
  border: 1px solid var(--ub-line-soft);
  border-radius: var(--ub-r-control);
  background: var(--ub-panel);
  overflow: hidden;
}

.ub-support__diag-preview {
  border-top: 1px solid var(--ub-line-soft);
  padding: 0 var(--ub-s3) var(--ub-s2);
}

.ub-support__diag-actions {
  display: flex;
  justify-content: flex-end;
  margin-bottom: var(--ub-s2);
}

.ub-support__pre {
  margin: 0;
  padding: var(--ub-s2) var(--ub-s3);
  border-radius: var(--ub-r-control);
  background: var(--ub-sunken);
  color: var(--ub-text-2);
  font-family: var(--ub-font-mono);
  font-size: var(--ub-fs-2xs);
  line-height: 1.55;
  white-space: pre-wrap;
  word-break: break-word;
  max-height: 220px;
  overflow-y: auto;
}

.ub-support__chips {
  display: flex;
  flex-wrap: wrap;
  gap: var(--ub-s2);
}

.ub-support__chip {
  border: 1px solid var(--ub-line-soft);
  border-radius: 999px;
  background: var(--ub-sunken);
  color: var(--ub-text-2);
  font-size: var(--ub-fs-xs);
  padding: 0.35em 0.85em;
  cursor: pointer;
  transition: border-color 0.15s ease, color 0.15s ease, background 0.15s ease;
  text-align: left;
}

.ub-support__chip:hover:not(:disabled) {
  border-color: var(--ub-accent);
  color: var(--ub-text);
  background: var(--ub-accent-soft);
}

.ub-support__chip:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.ub-support__feed {
  display: flex;
  flex-direction: column;
  gap: var(--ub-s3);
  min-height: 180px;
  max-height: 460px;
  overflow-y: auto;
  padding: var(--ub-s3);
  border: 1px solid var(--ub-line-soft);
  border-radius: var(--ub-r-control);
  background: var(--ub-sunken);
}

.ub-support--compact .ub-support__feed {
  max-height: 360px;
}

.ub-support__feed.is-empty {
  justify-content: center;
  align-items: center;
}

.ub-support__empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: var(--ub-s2);
  max-width: 36ch;
  text-align: center;
  color: var(--ub-text-3);
  font-size: var(--ub-fs-sm);
}

.ub-support__empty-icon {
  font-size: 1.6rem;
  opacity: 0.65;
}

.ub-support__msg {
  display: flex;
  flex-direction: column;
  gap: var(--ub-s1);
  padding: var(--ub-s3);
  border-radius: var(--ub-r-control);
  border: 1px solid var(--ub-line-soft);
  background: var(--ub-panel);
}

.ub-support__msg.is-user {
  background: var(--ub-accent-soft);
  border-color: transparent;
}

.ub-support__msg.is-error {
  background: var(--ub-danger-soft);
  border-color: transparent;
}

.ub-support__msg-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--ub-s2);
  font-size: var(--ub-fs-xs);
  color: var(--ub-text-2);
}

.ub-support__msg-role {
  display: inline-flex;
  align-items: center;
  gap: 0.4em;
  font-weight: 700;
  color: var(--ub-text);
}

.ub-support__msg-meta {
  display: inline-flex;
  align-items: center;
  gap: var(--ub-s2);
  flex-wrap: wrap;
}

.ub-support__tag {
  padding: 0.1em 0.55em;
  border-radius: 999px;
  background: var(--ub-sunken);
  color: var(--ub-text-2);
  font-size: var(--ub-fs-2xs);
}

.ub-support__copy {
  border: 0;
  background: transparent;
  color: var(--ub-text-2);
  font-size: var(--ub-fs-2xs);
  cursor: pointer;
  padding: 0.15em 0.4em;
  border-radius: var(--ub-r-control);
}

.ub-support__copy:hover {
  color: var(--ub-text);
  background: var(--ub-sunken);
}

.ub-support__msg-body {
  color: var(--ub-text);
  font-size: var(--ub-fs-sm);
  line-height: 1.65;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.ub-support__msg-foot {
  padding-top: var(--ub-s1);
  border-top: 1px solid var(--ub-line-soft);
  color: var(--ub-text-3);
  font-size: var(--ub-fs-2xs);
}

.ub-support__thinking {
  display: flex;
  align-items: center;
  gap: var(--ub-s2);
  color: var(--ub-text-2);
  font-size: var(--ub-fs-xs);
  padding: var(--ub-s2) var(--ub-s3);
}

.ub-support__spinner {
  width: 14px;
  height: 14px;
  border: 2px solid var(--ub-line-soft);
  border-top-color: var(--ub-accent);
  border-radius: 50%;
  animation: ub-support-spin 0.8s linear infinite;
}

@keyframes ub-support-spin {
  to { transform: rotate(360deg); }
}

.ub-support__composer {
  display: flex;
  flex-direction: column;
  gap: var(--ub-s2);
}

.ub-support__composer-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--ub-s2);
  flex-wrap: wrap;
}

.ub-support__hint {
  color: var(--ub-text-3);
  font-size: var(--ub-fs-xs);
}
</style>
