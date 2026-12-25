/**
 * useApiCallLogViewer — API call log viewer backed by vnext `UiApiCallLogStore`
 * (with fallback mapping of summary entries from `IAiGateway.getCallLogs()`).
 */

import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue';
import type { AiCallLogEntry } from '../../domain/contracts';
import {
  API_CALL_LOG_PERSIST_LIMIT_OPTIONS,
  clearApiCallLogs,
  getApiCallLogPersistLimit,
  getApiCallLogs,
  getUiApiCallLogStore,
  getUiBridge,
  setApiCallLogPersistLimit,
  type ApiCallChannel,
  type ApiCallHeaderEntry,
  type ApiCallLogEntry,
  type ApiCallLogPersistLimit,
  type ApiCallMessageEntry,
  type ApiCallStatus,
  type ApiCallToolCall,
  type ApiCallUsage,
} from '../../ui-bridge';
import { acuCancelAnimationFrame, acuRequestAnimationFrame } from '../bootstrap/host-env';
import { downloadJsonToHost_ACU } from '../bootstrap/host-download';
import { useToastStore } from '../stores/toast-store';

export type ApiCallChannel_ACU = ApiCallChannel;
export type ApiCallStatus_ACU = ApiCallStatus;
export type ApiCallChannelFilter_ACU = ApiCallChannel_ACU | 'all';
export type ApiCallStatusFilter_ACU = ApiCallStatus_ACU | 'all';
export type ApiCallLogPersistLimit_ACU = ApiCallLogPersistLimit;
export type ApiCallHeaderEntry_ACU = ApiCallHeaderEntry;
export type ApiCallMessageEntry_ACU = ApiCallMessageEntry;
export type ApiCallToolCall_ACU = ApiCallToolCall;
export type ApiCallUsage_ACU = ApiCallUsage;
export type ApiCallLogEntry_ACU = ApiCallLogEntry;

const FORMAT_LABELS_ACU: Record<string, string> = {
  openai: 'OpenAI 兼容',
  openai_compat: 'OpenAI 兼容',
  openai_responses: 'OpenAI Responses',
  anthropic: 'Claude Messages',
  claude_messages: 'Claude Messages',
  gemini: 'Gemini generateContent',
  gemini_interactions: 'Gemini Interactions',
  gemini_generate_content: 'Gemini generateContent',
};

export function formatApiCallFormatLabel_ACU(format?: string): string {
  if (!format) return '';
  return FORMAT_LABELS_ACU[format] || format;
}

export function formatApiCallChannelLabel_ACU(channel: ApiCallChannel_ACU): string {
  return channel === 'direct' ? '数据库直接发送' : '经酒馆转接发送';
}

export function formatApiCallChannelShort_ACU(channel: ApiCallChannel_ACU): string {
  return channel === 'direct' ? '直连' : '酒馆转接';
}

export function formatApiCallDuration_ACU(durationMs?: number, status?: ApiCallStatus_ACU): string {
  if (status === 'pending' && durationMs === undefined) return '进行中…';
  if (durationMs === undefined || !Number.isFinite(durationMs)) return '—';
  if (durationMs < 1000) return `${Math.round(durationMs)}ms`;
  return `${(durationMs / 1000).toFixed(2)}s`;
}

export function formatApiCallUsage_ACU(usage?: ApiCallUsage_ACU): string {
  if (!usage) return '';
  const compact = (value: number | undefined): string => (
    value === undefined ? '' : value < 1000 ? String(value) : `${(value / 1000).toFixed(1)}k`
  );
  const parts: string[] = [];
  if (usage.promptTokens !== undefined) parts.push(`输入 ${compact(usage.promptTokens)}`);
  if (usage.cachedTokens !== undefined) parts.push(`缓存 ${compact(usage.cachedTokens)}`);
  if (usage.completionTokens !== undefined) parts.push(`输出 ${compact(usage.completionTokens)}`);
  if (usage.cacheWriteTokens !== undefined) parts.push(`写缓存 ${compact(usage.cacheWriteTokens)}`);
  return parts.join(' · ');
}

export function formatPrettyJsonIfPossible_ACU(text?: string): string {
  if (!text) return '';
  const trimmed = text.trim();
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return text;
  try {
    return JSON.stringify(JSON.parse(trimmed), null, 2);
  } catch {
    return text;
  }
}

async function copyTextToClipboard_ACU(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall back to textarea copy.
  }
  try {
    if (typeof document === 'undefined') return false;
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand('copy');
    area.remove();
    return ok;
  } catch {
    return false;
  }
}

function stableNumericId(rawId: string, fallbackIndex: number): number {
  const match = /(\d+)/.exec(rawId);
  if (match && match[1]) {
    const parsed = Number.parseInt(match[1], 10);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return fallbackIndex + 100_000;
}

function mapVnextCallLog(entry: AiCallLogEntry, index: number): ApiCallLogEntry_ACU {
  const finishedAt = entry.durationMs !== undefined ? entry.timestamp + entry.durationMs : undefined;
  return {
    id: stableNumericId(entry.id, index),
    startedAt: entry.timestamp,
    ...(finishedAt !== undefined ? { finishedAt } : {}),
    ...(entry.durationMs !== undefined ? { durationMs: entry.durationMs } : {}),
    status: entry.status,
    channel: 'direct',
    kind: 'chat',
    source: entry.namespace || 'default',
    ...(entry.presetName ? { presetName: entry.presetName } : {}),
    model: entry.model || '',
    format: entry.protocol,
    stream: false,
    method: 'POST',
    url: entry.endpointHost || '',
    requestHeaders: [],
    requestBodyText: `${entry.requestMessageCount} message(s)`,
    ...(entry.responseChars !== undefined ? { responseText: `[${entry.responseChars} chars]` } : {}),
    ...(entry.errorMessage ? { error: entry.errorMessage } : {}),
    ...(entry.usage
      ? {
          usage: {
            promptTokens: entry.usage.promptTokens,
            cachedTokens: entry.usage.cachedPromptTokens,
            completionTokens: entry.usage.completionTokens,
          },
        }
      : {}),
  };
}

function readAllLogs(): ApiCallLogEntry_ACU[] {
  const richEntries = getApiCallLogs();
  if (richEntries.length > 0) {
    return richEntries.slice();
  }
  const bridge = getUiBridge();
  if (!bridge) return [];
  return bridge.runtime.services.ai.getCallLogs().map((entry, index) => mapVnextCallLog(entry, index));
}

const channelOptions: Array<{ value: ApiCallChannelFilter_ACU; label: string }> = [
  { value: 'all', label: '全部发送方式' },
  { value: 'direct', label: '数据库直接发送' },
  { value: 'tavern', label: '经酒馆转接发送' },
];

const statusOptions: Array<{ value: ApiCallStatusFilter_ACU; label: string }> = [
  { value: 'all', label: '全部状态' },
  { value: 'success', label: '成功' },
  { value: 'error', label: '失败' },
  { value: 'pending', label: '进行中' },
  { value: 'aborted', label: '已取消' },
];

const persistLimitOptions: Array<{ value: string; label: string }> = API_CALL_LOG_PERSIST_LIMIT_OPTIONS.map(count => ({
  value: String(count),
  label: `最近 ${count} 条`,
}));

function serializeExportEntry_ACU(entry: ApiCallLogEntry_ACU) {
  return {
    id: entry.id,
    startedAt: new Date(entry.startedAt).toISOString(),
    ...(entry.finishedAt !== undefined ? { finishedAt: new Date(entry.finishedAt).toISOString() } : {}),
    ...(entry.durationMs !== undefined ? { durationMs: entry.durationMs } : {}),
    status: entry.status,
    channel: entry.channel,
    kind: entry.kind,
    source: entry.source,
    ...(entry.presetName ? { presetName: entry.presetName } : {}),
    model: entry.model,
    ...(entry.format ? { format: entry.format } : {}),
    stream: entry.stream,
    method: entry.method,
    url: entry.url,
    ...(entry.proxyPath ? { proxyPath: entry.proxyPath } : {}),
    ...(entry.httpStatus !== undefined ? { httpStatus: entry.httpStatus } : {}),
    requestHeaders: entry.requestHeaders,
    ...(entry.requestMessages ? { requestMessages: entry.requestMessages } : {}),
    ...(entry.requestBodyText !== undefined ? { requestBodyText: entry.requestBodyText } : {}),
    ...(entry.responseText !== undefined ? { responseText: entry.responseText } : {}),
    ...(entry.reasoningText ? { reasoningText: entry.reasoningText } : {}),
    ...(entry.responseToolCalls ? { responseToolCalls: entry.responseToolCalls } : {}),
    ...(entry.responseRawText !== undefined ? { responseRawText: entry.responseRawText } : {}),
    ...(entry.error ? { error: entry.error } : {}),
    ...(entry.usage ? { usage: entry.usage } : {}),
  };
}

export function useApiCallLogViewer() {
  const toast = useToastStore();
  const entries = shallowRef<ApiCallLogEntry_ACU[]>([]);
  const channelFilter = ref<ApiCallChannelFilter_ACU>('all');
  const statusFilter = ref<ApiCallStatusFilter_ACU>('all');
  const sourceFilter = ref<string>('all');
  const keyword = ref('');
  const debouncedKeyword = ref('');
  const selectedId = ref<number | null>(null);
  const persistLimit = ref<ApiCallLogPersistLimit_ACU>(getApiCallLogPersistLimit());
  let rafId: number | null = null;
  let keywordTimer: ReturnType<typeof setTimeout> | null = null;
  let unsubscribe: (() => void) | null = null;

  watch(keyword, (next) => {
    if (keywordTimer !== null) {
      clearTimeout(keywordTimer);
      keywordTimer = null;
    }
    if (!next.trim()) {
      debouncedKeyword.value = next;
      return;
    }
    keywordTimer = setTimeout(() => {
      keywordTimer = null;
      debouncedKeyword.value = next;
    }, 150);
  });

  const capacity = getUiApiCallLogStore().getCapacity();

  const sourceOptions = computed(() => {
    const seen = new Set<string>();
    for (const item of entries.value) {
      if (item.source) seen.add(item.source);
    }
    return [
      { value: 'all', label: '全部功能' },
      ...[...seen].sort().map(source => ({ value: source, label: source })),
    ];
  });

  function matchesFilters(entry: ApiCallLogEntry_ACU): boolean {
    if (channelFilter.value !== 'all' && entry.channel !== channelFilter.value) return false;
    if (statusFilter.value !== 'all' && entry.status !== statusFilter.value) return false;
    if (sourceFilter.value !== 'all' && entry.source !== sourceFilter.value) return false;
    const needle = debouncedKeyword.value.trim().toLowerCase();
    if (!needle) return true;
    const messageText = (entry.requestMessages || []).map(msg => msg.content).join(' ');
    const haystacks = [
      entry.source,
      entry.presetName || '',
      entry.model,
      entry.url,
      entry.format || '',
      entry.error || '',
      entry.responseText || '',
      entry.responseRawText || '',
      entry.requestBodyText || '',
      messageText,
    ];
    return haystacks.some(text => text.toLowerCase().includes(needle));
  }

  const visibleEntries = computed(() => entries.value.filter(matchesFilters).reverse());
  const totalCount = computed(() => entries.value.length);
  const filteredCount = computed(() => visibleEntries.value.length);
  const pendingCount = computed(() => entries.value.filter(item => item.status === 'pending').length);
  const directCount = computed(() => entries.value.filter(item => item.channel === 'direct').length);
  const selectedEntry = computed<ApiCallLogEntry_ACU | null>(() => {
    if (selectedId.value === null) return null;
    return entries.value.find(item => item.id === selectedId.value) ?? null;
  });

  function refresh(): void {
    entries.value = readAllLogs();
    persistLimit.value = getApiCallLogPersistLimit();
    if (sourceFilter.value !== 'all' && !entries.value.some(item => item.source === sourceFilter.value)) {
      sourceFilter.value = 'all';
    }
    if (selectedId.value !== null && !entries.value.some(item => item.id === selectedId.value)) {
      selectedId.value = null;
    }
  }

  function scheduleRefresh(): void {
    if (rafId !== null) return;
    rafId = acuRequestAnimationFrame(() => {
      rafId = null;
      refresh();
    });
  }

  function setPersistLimit(limit: number): void {
    persistLimit.value = setApiCallLogPersistLimit(limit);
  }

  function selectEntry(id: number): void {
    selectedId.value = id;
  }

  function closeDetail(): void {
    selectedId.value = null;
  }

  function clearAll(): void {
    clearApiCallLogs();
    selectedId.value = null;
    refresh();
    toast.success('API 调用日志已清空。');
  }

  function exportFiltered(): void {
    const list = visibleEntries.value.map(serializeExportEntry_ACU);
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    downloadJsonToHost_ACU(`acu-api-logs-${stamp}.json`, {
      exportedAt: new Date().toISOString(),
      count: list.length,
      entries: list,
    });
    toast.success(`已导出 ${list.length} 条 API 调用日志（敏感凭据已打码）。`);
  }

  function exportSingle(entry: ApiCallLogEntry_ACU): void {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    downloadJsonToHost_ACU(`acu-api-log-${entry.id}-${stamp}.json`, {
      exportedAt: new Date().toISOString(),
      entry: serializeExportEntry_ACU(entry),
    });
    toast.success('已导出该条 API 调用日志（敏感凭据已打码）。');
  }

  async function copyText(text: string, label = '内容'): Promise<void> {
    if (!text) return;
    const ok = await copyTextToClipboard_ACU(text);
    if (ok) toast.success(`已复制${label}。`);
    else toast.warning('复制失败，请手动选中复制。');
  }

  onMounted(() => {
    refresh();
    unsubscribe = getUiApiCallLogStore().subscribe(scheduleRefresh);
    scheduleRefresh();
  });

  onBeforeUnmount(() => {
    unsubscribe?.();
    unsubscribe = null;
    if (rafId !== null) {
      acuCancelAnimationFrame(rafId);
      rafId = null;
    }
    if (keywordTimer !== null) {
      clearTimeout(keywordTimer);
      keywordTimer = null;
    }
  });

  return {
    entries,
    visibleEntries,
    selectedEntry,
    selectedId,
    channelFilter,
    statusFilter,
    sourceFilter,
    keyword,
    channelOptions,
    statusOptions,
    sourceOptions,
    persistLimitOptions,
    persistLimit,
    totalCount,
    filteredCount,
    pendingCount,
    directCount,
    capacity,
    refresh,
    setPersistLimit,
    selectEntry,
    closeDetail,
    clearAll,
    exportFiltered,
    exportSingle,
    copyText,
  };
}
