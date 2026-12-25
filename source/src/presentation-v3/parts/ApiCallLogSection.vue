<template>
  <UbSection id="at-api-logs" :title="copy.panels.apiLogs.title" :description="copy.panels.apiLogs.description" icon="fa-solid fa-satellite-dish">
    <template #actions>
      <UbBadge v-if="flow.pendingCount.value" variant="warning">{{ flow.pendingCount.value }} 条进行中</UbBadge>
      <UbBadge v-if="flow.directCount.value" variant="accent">直连 {{ flow.directCount.value }} 条</UbBadge>
      <UbBadge variant="neutral">共 {{ flow.totalCount.value }} 条</UbBadge>
    </template>

    <div class="ub-acl">
      <div class="ub-acl__filters">
        <UbSelect
          :options="flow.channelOptions"
          :model-value="flow.channelFilter.value"
          aria-label="发送方式"
          @update:model-value="flow.channelFilter.value = $event as ApiCallChannelFilter_ACU"
        />
        <UbSelect
          :options="flow.statusOptions"
          :model-value="flow.statusFilter.value"
          aria-label="调用状态"
          @update:model-value="flow.statusFilter.value = $event as ApiCallStatusFilter_ACU"
        />
        <UbSelect
          :options="flow.sourceOptions.value"
          :model-value="flow.sourceFilter.value"
          aria-label="功能来源"
          @update:model-value="flow.sourceFilter.value = $event"
        />
        <UbInput
          :model-value="flow.keyword.value"
          icon="fa-solid fa-magnifying-glass"
          placeholder="搜索模型、端点、提示词或回复"
          aria-label="搜索 API 调用日志"
          @update:model-value="flow.keyword.value = String($event)"
        />
      </div>

      <div class="ub-acl__row">
        <UbButton size="sm" icon="fa-solid fa-upload" :disabled="!flow.filteredCount.value" @click="flow.exportFiltered">导出</UbButton>
        <UbButton size="sm" variant="danger" icon="fa-solid fa-trash" :disabled="!flow.totalCount.value" @click="flow.clearAll">清空</UbButton>
        <label class="ub-acl__persist">
          <span>持久保存</span>
          <span class="ub-acl__persist-select">
            <UbSelect
              size="sm"
              :options="flow.persistLimitOptions"
              :model-value="String(flow.persistLimit.value)"
              aria-label="持久保存条数"
              @update:model-value="flow.setPersistLimit(Number($event))"
            />
          </span>
        </label>
        <span class="ub-acl__hint">
          默认常驻记录，无需开启 Debug；最近 {{ flow.persistLimit.value }} 条会持久保存（刷新不丢），其余仅存内存（最多保留 {{ flow.capacity }} 条）。当前显示 {{ flow.filteredCount.value }} / {{ flow.totalCount.value }} 条。
        </span>
      </div>

      <div class="ub-acl__list" role="list" aria-label="API 调用记录列表">
        <p v-if="!flow.visibleEntries.value.length" class="ub-acl__empty">
          {{ flow.totalCount.value ? '暂无匹配的 API 调用记录' : '暂无 API 调用记录，发起任意填表、续写、剧情推进或连接测试后会出现在这里' }}
        </p>
        <button
          v-for="entry in flow.visibleEntries.value"
          :key="entry.id"
          type="button"
          role="listitem"
          class="ub-acl__item"
          :class="`is-${entry.status}`"
          @click="openDetail(entry)"
        >
          <div class="ub-acl__item-head">
            <span class="ub-acl__time">{{ formatTime(entry.startedAt) }}</span>
            <UbBadge :variant="statusVariant(entry.status)">{{ statusLabel(entry) }}</UbBadge>
            <UbBadge :variant="entry.channel === 'direct' ? 'accent' : 'neutral'">{{ formatApiCallChannelShort_ACU(entry.channel) }}</UbBadge>
            <UbBadge variant="neutral">{{ entry.source }}</UbBadge>
            <span v-if="entry.format" class="ub-acl__tag">{{ formatApiCallFormatLabel_ACU(entry.format) }}</span>
            <span v-if="entry.kind === 'chat'" class="ub-acl__tag">{{ entry.stream ? '流式' : '非流式' }}</span>
            <span class="ub-acl__duration">{{ formatApiCallDuration_ACU(entry.durationMs, entry.status) }}</span>
          </div>

          <div class="ub-acl__item-main">
            <span class="ub-acl__model">{{ entry.model || (entry.kind === 'models' ? '模型列表探测' : '未指定模型') }}</span>
            <span v-if="entry.presetName" class="ub-acl__preset">预设：{{ entry.presetName }}</span>
            <span v-if="entry.usage" class="ub-acl__usage">{{ formatApiCallUsage_ACU(entry.usage) }}</span>
          </div>

          <div class="ub-acl__item-url">{{ entry.method }} {{ entry.url }}</div>

          <p v-if="entry.error" class="ub-acl__preview is-error">{{ entry.error }}</p>
          <p v-else-if="previewText(entry)" class="ub-acl__preview">{{ previewText(entry) }}</p>
        </button>
      </div>
    </div>

    <UbSheet
      :is-open="!!selected"
      :title="selected ? `${selected.source} · ${selected.model || (selected.kind === 'models' ? '拉取模型' : 'API 调用')}` : ''"
      :subtitle="selected ? `${formatDateTime(selected.startedAt)} · ${formatApiCallChannelLabel_ACU(selected.channel)} · ${formatApiCallDuration_ACU(selected.durationMs, selected.status)}` : ''"
      width="720px"
      @close="flow.closeDetail"
    >
      <template v-if="selected" #head-actions>
        <UbButton size="sm" icon="fa-solid fa-download" @click="flow.exportSingle(selected)">导出</UbButton>
      </template>

      <template v-if="selected">
        <div class="ub-acl__meta-grid">
          <div class="ub-acl__meta-cell">
            <span class="ub-acl__meta-label">状态</span>
            <UbBadge :variant="statusVariant(selected.status)">{{ statusLabel(selected) }}</UbBadge>
          </div>
          <div class="ub-acl__meta-cell">
            <span class="ub-acl__meta-label">发送方式</span>
            <UbBadge :variant="selected.channel === 'direct' ? 'accent' : 'neutral'">{{ formatApiCallChannelLabel_ACU(selected.channel) }}</UbBadge>
          </div>
          <div class="ub-acl__meta-cell">
            <span class="ub-acl__meta-label">耗时</span>
            <span class="ub-acl__meta-val">{{ formatApiCallDuration_ACU(selected.durationMs, selected.status) }}</span>
          </div>
          <div class="ub-acl__meta-cell">
            <span class="ub-acl__meta-label">协议 / 传输</span>
            <span class="ub-acl__meta-val">
              {{ formatApiCallFormatLabel_ACU(selected.format) || selected.kind }}
              <template v-if="selected.kind === 'chat'"> · {{ selected.stream ? '流式' : '非流式' }}</template>
            </span>
          </div>
          <div v-if="selected.presetName" class="ub-acl__meta-cell">
            <span class="ub-acl__meta-label">API 预设</span>
            <span class="ub-acl__meta-val">{{ selected.presetName }}</span>
          </div>
          <div v-if="selected.usage" class="ub-acl__meta-cell">
            <span class="ub-acl__meta-label">Token 用量</span>
            <span class="ub-acl__meta-val">{{ formatApiCallUsage_ACU(selected.usage) }}</span>
          </div>
          <div class="ub-acl__meta-cell is-full">
            <span class="ub-acl__meta-label">请求地址</span>
            <code class="ub-acl__code-inline">{{ selected.method }} {{ selected.url }}</code>
            <span v-if="selected.proxyPath" class="ub-acl__meta-sub">经宿主转发路由：{{ selected.proxyPath }}</span>
          </div>
        </div>

        <UbCallout v-if="selected.error" kind="danger">{{ selected.error }}</UbCallout>

        <UbSegmented
          :options="detailTabOptions"
          :model-value="activeTab"
          size="sm"
          block
          aria-label="调用详情视图"
          @update:model-value="activeTab = $event as DetailTab"
        />

        <!-- 回复内容 -->
        <div v-if="activeTab === 'reply'" class="ub-acl__panel">
          <div v-if="selected.responseText" class="ub-acl__block">
            <div class="ub-acl__block-head">
              <span class="ub-acl__block-title">回复正文（{{ selected.responseText.length }} 字符）</span>
              <UbButton size="sm" variant="ghost" icon="fa-regular fa-copy" @click="flow.copyText(selected.responseText!, '回复正文')">复制</UbButton>
            </div>
            <pre class="ub-acl__pre">{{ selected.responseText }}</pre>
          </div>

          <UbDisclosure
            v-if="selected.reasoningText"
            label="思考内容"
            :meta="`${selected.reasoningText.length} 字符`"
            :expanded="reasoningOpen"
            @toggle="reasoningOpen = !reasoningOpen"
          >
            <div class="ub-acl__block-head">
              <span class="ub-acl__meta-sub">模型思考过程（不计入正文）</span>
              <UbButton size="sm" variant="ghost" icon="fa-regular fa-copy" @click="flow.copyText(selected.reasoningText!, '思考内容')">复制</UbButton>
            </div>
            <pre class="ub-acl__pre">{{ selected.reasoningText }}</pre>
          </UbDisclosure>

          <div v-if="selected.responseToolCalls?.length" class="ub-acl__block">
            <div class="ub-acl__block-head">
              <span class="ub-acl__block-title">原生工具调用（{{ selected.responseToolCalls.length }} 个）</span>
            </div>
            <div v-for="(call, idx) in selected.responseToolCalls" :key="call.id || idx" class="ub-acl__msg">
              <div class="ub-acl__msg-head">
                <UbBadge variant="accent">{{ call.name }}</UbBadge>
                <span v-if="call.id" class="ub-acl__meta-sub">{{ call.id }}</span>
              </div>
              <pre class="ub-acl__pre">{{ formatPrettyJsonIfPossible_ACU(call.arguments) }}</pre>
            </div>
          </div>

          <p
            v-if="!selected.responseText && !selected.reasoningText && !selected.responseToolCalls?.length"
            class="ub-acl__empty"
          >
            {{ selected.status === 'pending' ? '请求正在进行中，等待模型返回…' : '本次调用没有解析出回复正文（可切到「原始响应」查看返回体）' }}
          </p>
        </div>

        <!-- 提示词 / 消息 -->
        <div v-else-if="activeTab === 'messages'" class="ub-acl__panel">
          <div class="ub-acl__block-head">
            <span class="ub-acl__block-title">共 {{ selected.requestMessages?.length || 0 }} 条消息</span>
            <UbButton
              v-if="selected.requestMessages?.length"
              size="sm"
              variant="ghost"
              icon="fa-regular fa-copy"
              @click="copyAllMessages(selected)"
            >
              复制全部消息
            </UbButton>
          </div>
          <div v-for="(msg, idx) in selected.requestMessages || []" :key="idx" class="ub-acl__msg">
            <div class="ub-acl__msg-head">
              <UbBadge :variant="roleVariant(msg.role)">{{ msg.role.toUpperCase() }}</UbBadge>
              <span class="ub-acl__meta-sub">#{{ idx + 1 }} · {{ msg.content.length }} 字符</span>
              <UbButton size="sm" variant="ghost" icon="fa-regular fa-copy" @click="flow.copyText(msg.content, `第 ${idx + 1} 条消息`)">复制</UbButton>
            </div>
            <pre v-if="msg.content" class="ub-acl__pre">{{ msg.content }}</pre>
            <div v-if="msg.toolCalls?.length" class="ub-acl__toolcalls">
              <div v-for="(tc, tIdx) in msg.toolCalls" :key="tc.id || tIdx" class="ub-acl__toolcall">
                <UbBadge variant="accent">tool_call: {{ tc.name }}</UbBadge>
                <pre class="ub-acl__pre">{{ formatPrettyJsonIfPossible_ACU(tc.arguments) }}</pre>
              </div>
            </div>
          </div>
        </div>

        <!-- 原始请求 -->
        <div v-else-if="activeTab === 'request'" class="ub-acl__panel">
          <div class="ub-acl__block">
            <div class="ub-acl__block-head">
              <span class="ub-acl__block-title">请求标头（密钥已打码）</span>
            </div>
            <div v-if="selected.requestHeaders.length" class="ub-acl__headers">
              <div v-for="(header, idx) in selected.requestHeaders" :key="`${header.name}-${idx}`" class="ub-acl__header-row">
                <span class="ub-acl__header-name">{{ header.name }}:</span>
                <span class="ub-acl__header-val">{{ header.value }}</span>
              </div>
            </div>
            <p v-else class="ub-acl__meta-sub">无自定义请求标头</p>
          </div>

          <div class="ub-acl__block">
            <div class="ub-acl__block-head">
              <span class="ub-acl__block-title">
                {{ selected.channel === 'direct' ? '实际发给上游的请求体（密钥已打码）' : '发给酒馆转发接口的请求体（密钥已打码）' }}
              </span>
              <UbButton
                v-if="selected.requestBodyText"
                size="sm"
                variant="ghost"
                icon="fa-regular fa-copy"
                @click="flow.copyText(selected.requestBodyText!, '请求体 JSON')"
              >
                复制
              </UbButton>
            </div>
            <pre v-if="selected.requestBodyText" class="ub-acl__pre">{{ selected.requestBodyText }}</pre>
            <p v-else class="ub-acl__meta-sub">无请求体（{{ selected.method }} 请求）</p>
          </div>
        </div>

        <!-- 原始响应 -->
        <div v-else class="ub-acl__panel">
          <div class="ub-acl__block">
            <div class="ub-acl__block-head">
              <span class="ub-acl__block-title">
                {{ selected.stream ? '原始流式响应（SSE 原文）' : '原始响应体' }}
              </span>
              <UbButton
                v-if="selected.responseRawText"
                size="sm"
                variant="ghost"
                icon="fa-regular fa-copy"
                @click="flow.copyText(selected.responseRawText!, '原始响应')"
              >
                复制
              </UbButton>
            </div>
            <pre v-if="selected.responseRawText" class="ub-acl__pre">{{ selected.stream ? selected.responseRawText : formatPrettyJsonIfPossible_ACU(selected.responseRawText) }}</pre>
            <p v-else class="ub-acl__empty">
              {{ selected.status === 'pending' ? '等待响应返回…' : '无原始响应体（网络失败或请求被中止）' }}
            </p>
          </div>
        </div>
      </template>
    </UbSheet>
  </UbSection>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue';
import {
  formatApiCallChannelLabel_ACU,
  formatApiCallChannelShort_ACU,
  formatApiCallDuration_ACU,
  formatApiCallFormatLabel_ACU,
  formatApiCallUsage_ACU,
  formatPrettyJsonIfPossible_ACU,
  useApiCallLogViewer,
  type ApiCallChannelFilter_ACU,
  type ApiCallStatusFilter_ACU,
} from '../../presentation-v2/composables/useApiCallLogViewer';
import { advancedToolsCopy as copy } from '../../presentation-v2/copy/advanced-tools-copy';
import type { ApiCallLogEntry as ApiCallLogEntry_ACU, ApiCallStatus as ApiCallStatus_ACU } from '../../ui-bridge';
import UbBadge, { type UbBadgeVariant } from '../ui/UbBadge.vue';
import UbButton from '../ui/UbButton.vue';
import UbCallout from '../ui/UbCallout.vue';
import UbDisclosure from '../ui/UbDisclosure.vue';
import UbInput from '../ui/UbInput.vue';
import UbSection from '../ui/UbSection.vue';
import UbSegmented, { type UbSegmentedOption } from '../ui/UbSegmented.vue';
import UbSelect from '../ui/UbSelect.vue';
import UbSheet from '../ui/UbSheet.vue';

type DetailTab = 'reply' | 'messages' | 'request' | 'response';

const flow = useApiCallLogViewer();
const selected = flow.selectedEntry;
const activeTab = ref<DetailTab>('reply');
const reasoningOpen = ref(false);

const detailTabOptions = computed<UbSegmentedOption[]>(() => {
  const entry = selected.value;
  const options: UbSegmentedOption[] = [{ value: 'reply', label: '回复内容' }];
  if (entry?.requestMessages?.length) {
    options.push({ value: 'messages', label: `提示词 (${entry.requestMessages.length})` });
  }
  options.push(
    { value: 'request', label: '原始请求' },
    { value: 'response', label: '原始响应' },
  );
  return options;
});

function openDetail(entry: ApiCallLogEntry_ACU): void {
  reasoningOpen.value = false;
  if (entry.status === 'pending' && entry.requestMessages?.length) {
    activeTab.value = 'messages';
  } else {
    activeTab.value = 'reply';
  }
  flow.selectEntry(entry.id);
}

function statusVariant(status: ApiCallStatus_ACU): UbBadgeVariant {
  if (status === 'success') return 'success';
  if (status === 'error') return 'danger';
  if (status === 'pending') return 'warning';
  return 'neutral';
}

function statusLabel(entry: ApiCallLogEntry_ACU): string {
  const code = entry.httpStatus !== undefined ? ` ${entry.httpStatus}` : '';
  if (entry.status === 'success') return `成功${code}`;
  if (entry.status === 'error') return `失败${code}`;
  if (entry.status === 'pending') return '进行中';
  return '已取消';
}

function roleVariant(role: string): UbBadgeVariant {
  if (role === 'system' || role === 'developer') return 'accent';
  if (role === 'assistant') return 'success';
  if (role === 'tool') return 'warning';
  return 'neutral';
}

function previewText(entry: ApiCallLogEntry_ACU): string {
  if (entry.responseText) {
    const singleLine = entry.responseText.replace(/\s+/g, ' ').trim();
    return singleLine.length > 140 ? `${singleLine.slice(0, 140)}…` : singleLine;
  }
  if (entry.responseToolCalls?.length) {
    return `工具调用：${entry.responseToolCalls.map(c => c.name).join(', ')}`;
  }
  return '';
}

function formatTime(timestamp: number): string {
  const time = new Date(timestamp).toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' });
  return `${time}.${String(timestamp % 1000).padStart(3, '0')}`;
}

function formatDateTime(timestamp: number): string {
  const date = new Date(timestamp).toLocaleDateString('zh-CN', { month: '2-digit', day: '2-digit' });
  return `${date} ${formatTime(timestamp)}`;
}

function copyAllMessages(entry: ApiCallLogEntry_ACU): void {
  const text = (entry.requestMessages || [])
    .map((m, idx) => `--- #${idx + 1} [${m.role.toUpperCase()}] ---\n${m.content}`)
    .join('\n\n');
  flow.copyText(text, '全部提示词消息');
}
</script>

<style scoped>
.ub-acl {
  display: flex;
  flex-direction: column;
  gap: var(--ub-s3);
  padding: var(--ub-s4);
}

.ub-acl__filters {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1fr) minmax(0, 1fr) minmax(0, 1.8fr);
  gap: var(--ub-s2);
}

.ub-acl__row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--ub-s2);
}

.ub-acl__persist {
  display: inline-flex;
  align-items: center;
  gap: var(--ub-s1);
  color: var(--ub-text-2);
  font-size: var(--ub-fs-xs);
  font-weight: 600;
  white-space: nowrap;
}

.ub-acl__persist-select {
  width: 112px;
  flex: 0 0 auto;
}

.ub-acl__hint {
  color: var(--ub-text-3);
  font-size: var(--ub-fs-xs);
}

.ub-acl__list {
  display: flex;
  flex-direction: column;
  max-height: calc(var(--ub-u) * 460);
  border: 1px solid var(--ub-line-soft);
  border-radius: var(--ub-r-control);
  background: var(--ub-input-bg);
  overflow-y: auto;
}

.ub-acl__empty {
  margin: 0;
  padding: var(--ub-s4);
  color: var(--ub-text-3);
  font-size: var(--ub-fs-sm);
  text-align: center;
}

.ub-acl__item {
  display: flex;
  flex-direction: column;
  gap: 4px;
  width: 100%;
  padding: var(--ub-s2) var(--ub-s3);
  border: 0;
  border-bottom: 1px solid var(--ub-line-soft);
  border-left: 3px solid transparent;
  background: transparent;
  color: var(--ub-text);
  font: inherit;
  text-align: left;
  cursor: pointer;
  transition: background 0.12s ease;
}

.ub-acl__item:last-child {
  border-bottom: 0;
}

.ub-acl__item:hover {
  background: var(--ub-hover);
}

.ub-acl__item.is-success {
  border-left-color: var(--ub-ok);
}

.ub-acl__item.is-error {
  border-left-color: var(--ub-danger);
}

.ub-acl__item.is-pending {
  border-left-color: var(--ub-warn);
}

.ub-acl__item.is-aborted {
  border-left-color: var(--ub-text-3);
}

.ub-acl__item-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--ub-s2);
}

.ub-acl__time {
  color: var(--ub-text-3);
  font-family: var(--ub-mono);
  font-size: var(--ub-fs-2xs);
}

.ub-acl__tag {
  color: var(--ub-text-3);
  font-size: var(--ub-fs-2xs);
}

.ub-acl__duration {
  margin-left: auto;
  color: var(--ub-text-3);
  font-family: var(--ub-mono);
  font-size: var(--ub-fs-2xs);
  font-weight: 600;
}

.ub-acl__item-main {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: var(--ub-s2);
}

.ub-acl__model {
  color: var(--ub-text);
  font-family: var(--ub-mono);
  font-size: var(--ub-fs-xs);
  font-weight: 700;
}

.ub-acl__preset,
.ub-acl__usage {
  color: var(--ub-text-3);
  font-size: var(--ub-fs-2xs);
}

.ub-acl__item-url {
  overflow: hidden;
  color: var(--ub-text-3);
  font-family: var(--ub-mono);
  font-size: var(--ub-fs-2xs);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.ub-acl__preview {
  margin: 0;
  color: var(--ub-text-2);
  font-size: var(--ub-fs-xs);
  line-height: 1.5;
  word-break: break-word;
}

.ub-acl__preview.is-error {
  color: var(--ub-danger);
}

.ub-acl__meta-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: var(--ub-s2) var(--ub-s3);
  padding: var(--ub-s3);
  border: 1px solid var(--ub-line-soft);
  border-radius: var(--ub-r-control);
  background: var(--ub-sunken);
}

.ub-acl__meta-cell {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 3px;
  min-width: 0;
}

.ub-acl__meta-cell.is-full {
  grid-column: 1 / -1;
}

.ub-acl__meta-label {
  color: var(--ub-text-3);
  font-size: var(--ub-fs-2xs);
  font-weight: 600;
}

.ub-acl__meta-val {
  color: var(--ub-text);
  font-size: var(--ub-fs-xs);
  font-weight: 600;
  word-break: break-word;
}

.ub-acl__meta-sub {
  color: var(--ub-text-3);
  font-size: var(--ub-fs-2xs);
}

.ub-acl__code-inline {
  max-width: 100%;
  color: var(--ub-text);
  font-family: var(--ub-mono);
  font-size: var(--ub-fs-xs);
  word-break: break-all;
}

.ub-acl__panel {
  display: flex;
  flex-direction: column;
  gap: var(--ub-s3);
}

.ub-acl__block {
  display: flex;
  flex-direction: column;
  gap: var(--ub-s2);
}

.ub-acl__block-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--ub-s2);
}

.ub-acl__block-title {
  color: var(--ub-text-2);
  font-size: var(--ub-fs-xs);
  font-weight: 700;
}

.ub-acl__pre {
  margin: 0;
  padding: var(--ub-s3);
  max-height: calc(var(--ub-u) * 460);
  border: 1px solid var(--ub-line-soft);
  border-radius: var(--ub-r-control);
  background: var(--ub-input-bg);
  color: var(--ub-text);
  font-family: var(--ub-mono);
  font-size: var(--ub-fs-xs);
  line-height: 1.55;
  white-space: pre-wrap;
  word-break: break-word;
  overflow: auto;
}

.ub-acl__msg {
  display: flex;
  flex-direction: column;
  gap: var(--ub-s2);
  padding: var(--ub-s3);
  border: 1px solid var(--ub-line-soft);
  border-radius: var(--ub-r-control);
  background: var(--ub-panel);
}

.ub-acl__msg-head {
  display: flex;
  align-items: center;
  gap: var(--ub-s2);
}

.ub-acl__msg-head > :last-child {
  margin-left: auto;
}

.ub-acl__toolcalls {
  display: flex;
  flex-direction: column;
  gap: var(--ub-s2);
}

.ub-acl__toolcall {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: var(--ub-s1);
}

.ub-acl__toolcall .ub-acl__pre {
  width: 100%;
}

.ub-acl__headers {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: var(--ub-s2) var(--ub-s3);
  border: 1px solid var(--ub-line-soft);
  border-radius: var(--ub-r-control);
  background: var(--ub-input-bg);
  font-family: var(--ub-mono);
  font-size: var(--ub-fs-xs);
}

.ub-acl__header-row {
  display: flex;
  flex-wrap: wrap;
  gap: var(--ub-s1);
  word-break: break-all;
}

.ub-acl__header-name {
  color: var(--ub-text-2);
  font-weight: 700;
}

.ub-acl__header-val {
  color: var(--ub-text);
}

@media (max-width: 720px) {
  .ub-acl__filters {
    grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
  }

  .ub-acl__filters > :last-child {
    grid-column: 1 / -1;
  }

  .ub-acl__meta-grid {
    grid-template-columns: minmax(0, 1fr);
  }
}
</style>
