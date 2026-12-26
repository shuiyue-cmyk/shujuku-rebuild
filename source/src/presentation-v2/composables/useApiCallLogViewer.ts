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
  maskSensitiveLogText,
  sanitizeApiCallLogEntry,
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

/**
 * AI-12: internal call namespaces → Chinese source labels for the log
 * viewer (master `NAMESPACE_SOURCE_LABELS_ACU`). Filtering/searching still
 * keys on the raw namespace value; this map only drives display labels and
 * additionally lets Chinese-label searches match (see `matchesFilters`).
 */
export const API_CALL_SOURCE_LABELS_ACU: Readonly<Record<string, string>> = {
  'table-fill': '填表',
  plot: '剧情推进',
  'agent-decision': 'Agent 决策',
  'agent-skillify': 'Agent 技能化',
  'connection-test': '连接测试',
  'support-assistant': 'AI 客服',
  'template-assistant': '改表助手',
  'content-optimization': '正文替换',
  'content-replace': '正文替换',
  'token-savings': 'Token 节省',
  'decision-recall': '纪要召回',
  continuation: '智能续写',
  vector: '向量交火',
  summary: '交火模式',
  'worldbook-ai': '外部脚本',
  default: '默认',
};

export function formatApiCallSourceLabel_ACU(source?: string): string {
  const raw = (source ?? '').trim();
  if (!raw) return '';
  const lower = raw.toLowerCase();
  if (lower.startsWith('cont-')) return '智能续写';
  if (lower.startsWith('token-savings:')) return 'Token 节省';
  return API_CALL_SOURCE_LABELS_ACU[lower] ?? API_CALL_SOURCE_LABELS_ACU[raw] ?? raw;
}

export const formatApiCallSourceLabel = formatApiCallSourceLabel_ACU;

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

/** One-line reply preview: response body first, then native tool-call names. */
export function apiCallLogPreviewText_ACU(entry: ApiCallLogEntry_ACU): string {
  if (entry.responseText) {
    const singleLine = entry.responseText.replace(/\s+/g, ' ').trim();
    if (singleLine) return singleLine.length > 120 ? `${singleLine.slice(0, 120)}…` : singleLine;
  }
  if (entry.responseToolCalls?.length) {
    return `工具调用：${entry.responseToolCalls.map(c => c.name).join(', ')}`;
  }
  return '';
}

function mapVnextCallLog(entry: AiCallLogEntry, index: number): ApiCallLogEntry_ACU {
  const finishedAt = entry.durationMs !== undefined ? entry.timestamp + entry.durationMs : undefined;
  // Domain summary logs may carry richer fields (channel/responseText/toolCalls);
  // read them defensively so the fallback never invents a wrong channel or body.
  const extra = entry as AiCallLogEntry & Record<string, unknown>;
  const channel: ApiCallChannel_ACU =
    extra.channel === 'direct' || extra.channel === 'tavern' ? extra.channel : 'tavern';
  const responseText = typeof extra.responseText === 'string' ? extra.responseText : undefined;
  const reasoningText = typeof extra.reasoningText === 'string' ? extra.reasoningText : undefined;
  const responseToolCalls = Array.isArray(extra.responseToolCalls) ? extra.responseToolCalls : undefined;
  return sanitizeApiCallLogEntry({
    id: stableNumericId(entry.id, index),
    startedAt: entry.timestamp,
    ...(finishedAt !== undefined ? { finishedAt } : {}),
    ...(entry.durationMs !== undefined ? { durationMs: entry.durationMs } : {}),
    status: entry.status,
    channel,
    kind: 'chat',
    source: entry.namespace || 'default',
    ...(entry.presetName ? { presetName: entry.presetName } : {}),
    model: entry.model || '',
    format: entry.protocol,
    stream: extra.stream === true,
    method: 'POST',
    url: maskSensitiveLogText(entry.endpointHost || ''),
    requestHeaders: [],
    requestBodyText: `${entry.requestMessageCount} message(s)`,
    ...(responseText !== undefined ? { responseText } : {}),
    ...(reasoningText !== undefined ? { reasoningText } : {}),
    ...(responseToolCalls !== undefined ? { responseToolCalls: responseToolCalls as ApiCallToolCall_ACU[] } : {}),
    ...(entry.errorMessage ? { error: maskSensitiveLogText(entry.errorMessage) } : {}),
    ...(entry.usage
      ? {
          usage: {
            promptTokens: entry.usage.promptTokens,
            cachedTokens: entry.usage.cachedPromptTokens,
            completionTokens: entry.usage.completionTokens,
            ...(entry.usage.cacheWriteTokens !== undefined
              ? { cacheWriteTokens: entry.usage.cacheWriteTokens }
              : {}),
          },
        }
      : {}),
  });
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
  const safe = sanitizeApiCallLogEntry(entry);
  return {
    id: safe.id,
    startedAt: new Date(safe.startedAt).toISOString(),
    ...(safe.finishedAt !== undefined ? { finishedAt: new Date(safe.finishedAt).toISOString() } : {}),
    ...(safe.durationMs !== undefined ? { durationMs: safe.durationMs } : {}),
    status: safe.status,
    channel: safe.channel,
    kind: safe.kind,
    source: safe.source,
    ...(safe.presetName ? { presetName: safe.presetName } : {}),
    model: safe.model,
    ...(safe.format ? { format: safe.format } : {}),
    stream: safe.stream,
    method: safe.method,
    url: safe.url,
    ...(safe.proxyPath ? { proxyPath: safe.proxyPath } : {}),
    ...(safe.httpStatus !== undefined ? { httpStatus: safe.httpStatus } : {}),
    requestHeaders: safe.requestHeaders,
    ...(safe.requestMessages ? { requestMessages: safe.requestMessages } : {}),
    ...(safe.requestBodyText !== undefined ? { requestBodyText: safe.requestBodyText } : {}),
    ...(safe.responseText !== undefined ? { responseText: safe.responseText } : {}),
    ...(safe.reasoningText ? { reasoningText: safe.reasoningText } : {}),
    ...(safe.responseToolCalls ? { responseToolCalls: safe.responseToolCalls } : {}),
    ...(safe.responseRawText !== undefined ? { responseRawText: safe.responseRawText } : {}),
    ...(safe.error ? { error: safe.error } : {}),
    ...(safe.usage ? { usage: safe.usage } : {}),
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
      ...[...seen].sort().map(source => ({ value: source, label: formatApiCallSourceLabel_ACU(source) })),
    ];
  });

  function matchesFilters(entry: ApiCallLogEntry_ACU): boolean {
    if (channelFilter.value !== 'all' && entry.channel !== channelFilter.value) return false;
    if (statusFilter.value !== 'all' && entry.status !== statusFilter.value) return false;
    if (sourceFilter.value !== 'all' && entry.source !== sourceFilter.value) return false;
    const needle = debouncedKeyword.value.trim().toLowerCase();
    if (!needle) return true;
    const messageText = (entry.requestMessages || []).map(msg => msg.content).join(' ');
    const toolCallText = (entry.responseToolCalls || [])
      .map(call => `${call.name} ${call.arguments}`)
      .join(' ');
    const haystacks = [
      entry.source,
      formatApiCallSourceLabel_ACU(entry.source),
      entry.presetName || '',
      entry.model,
      entry.url,
      entry.format || '',
      entry.error || '',
      entry.responseText || '',
      entry.reasoningText || '',
      toolCallText,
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
