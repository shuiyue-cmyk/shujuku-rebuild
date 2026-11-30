import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import {
  type LogEntry,
  type LogLevel,
  clearLogs,
  getAllLogs,
  getClearHistory_ACU,
  getKnownTags,
  getLogCount,
  isDebugLogEnabled,
  subscribe,
  subscribeToClear,
} from '../../shared/log-buffer';
import { acuCancelAnimationFrame, acuRequestAnimationFrame } from '../bootstrap/host-env';
import { useToastStore } from '../stores/toast-store';
import { downloadJsonToHost_ACU } from '../bootstrap/host-download';

export type LogLevelFilter = LogLevel | 'all';

const LOG_VIEW_MAX_ENTRIES_ACU = 300;

export interface LogViewerMessage {
  kind: 'success' | 'info' | 'warning' | 'error';
  text: string;
}

const levelOptions: { value: LogLevelFilter; label: string }[] = [
  { value: 'all', label: '全部级别' },
  { value: 'debug', label: 'Debug' },
  { value: 'warn', label: 'Warn' },
  { value: 'error', label: 'Error' },
];

export function useLogViewer() {
  const toast = useToastStore();
  const logs = ref<LogEntry[]>([]);
  const knownTags = ref<string[]>([]);
  const totalCount = ref(0);
  const hiddenByWindow = ref(0);
  const levelFilter = ref<LogLevelFilter>('all');
  const tagFilter = ref('all');
  const keyword = ref('');
  const paused = ref(false);
  const pendingBuf: LogEntry[] = [];
  const autoScroll = ref(true);
  const debugLogEnabled = ref(isDebugLogEnabled());
  const message = ref<LogViewerMessage | null>(null);
  let unsubscribe: (() => void) | null = null;
  let unsubscribeClear: (() => void) | null = null;
  let rafId: number | null = null;
  const pendingAppend: LogEntry[] = [];

  const tagOptions = computed(() => [
    { value: 'all', label: '全部模块' },
    ...knownTags.value.map(tag => ({ value: tag, label: tag })),
  ]);

  function filterEntries(entries: LogEntry[]): LogEntry[] {
    const needle = keyword.value.trim().toLowerCase();
    return entries.filter(entry => {
      if (levelFilter.value !== 'all' && entry.level !== levelFilter.value) return false;
      if (tagFilter.value !== 'all' && entry.tag !== tagFilter.value) return false;
      if (needle && !entry.message.toLowerCase().includes(needle)) return false;
      return true;
    });
  }

  const filteredLogs = computed(() => filterEntries(logs.value));

  const visibleLogs = computed(() => filteredLogs.value.slice().reverse());
  const filteredCount = computed(() => filteredLogs.value.length);
  const pendingCount = ref(0);
  const statusLabel = computed(() => {
    if (paused.value) return pendingCount.value ? `已暂停，${pendingCount.value} 条待显示` : '已暂停';
    return '实时更新中';
  });
  const debugLabel = computed(() => (debugLogEnabled.value ? 'Debug 采集中' : 'Debug 未采集'));

  function refresh(): void {
    const all = getAllLogs();
    logs.value = all.length > LOG_VIEW_MAX_ENTRIES_ACU ? all.slice(-LOG_VIEW_MAX_ENTRIES_ACU) : all;
    hiddenByWindow.value = Math.max(0, all.length - logs.value.length);
    knownTags.value = getKnownTags();
    totalCount.value = getLogCount();
    debugLogEnabled.value = isDebugLogEnabled();
    if (tagFilter.value !== 'all' && !knownTags.value.includes(tagFilter.value)) {
      tagFilter.value = 'all';
    }
  }

  function flushAppend(): void {
    if (pendingAppend.length === 0) {
      totalCount.value = getLogCount();
      debugLogEnabled.value = isDebugLogEnabled();
      return;
    }
    const merged = logs.value.concat(pendingAppend);
    pendingAppend.length = 0;
    if (merged.length > LOG_VIEW_MAX_ENTRIES_ACU) {
      hiddenByWindow.value += merged.length - LOG_VIEW_MAX_ENTRIES_ACU;
      logs.value = merged.slice(-LOG_VIEW_MAX_ENTRIES_ACU);
    } else {
      logs.value = merged;
    }
    totalCount.value = getLogCount();
    debugLogEnabled.value = isDebugLogEnabled();
  }

  function scheduleRefresh(): void {
    if (rafId !== null) return;
    rafId = acuRequestAnimationFrame(() => {
      rafId = null;
      flushAppend();
    });
  }

  function setPaused(value: boolean): void {
    paused.value = value;
    if (!value) {
      pendingBuf.length = 0;
      pendingCount.value = 0;
      pendingAppend.length = 0;
      refresh();
    }
  }

  function clearAll(): void {
    clearLogs('logViewer.clearAll');
    pendingBuf.length = 0;
    pendingCount.value = 0;
    pendingAppend.length = 0;
    hiddenByWindow.value = 0;
    refresh();
    message.value = null;
    toast.success('日志缓冲区已清空。');
  }

  function exportFiltered(): void {
    const exportData = filterEntries(getAllLogs()).map(entry => ({
      time: new Date(entry.timestamp).toISOString(),
      level: entry.level,
      tag: entry.tag,
      message: entry.message,
    }));
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    downloadJsonToHost_ACU(`acu-logs-${stamp}.json`, { exportedAt: new Date().toISOString(), clearHistory: getClearHistory_ACU(), logs: exportData });
    message.value = null;
    toast.success(`已按当前筛选导出 ${exportData.length} 条日志（全量缓冲）。`);
  }

  onMounted(() => {
    refresh();
    unsubscribe = subscribe(entry => {
      if (!knownTags.value.includes(entry.tag)) knownTags.value = getKnownTags();
      if (paused.value) {
        pendingBuf.push(entry);
        if (pendingBuf.length > LOG_VIEW_MAX_ENTRIES_ACU) pendingBuf.shift();
        pendingCount.value = pendingBuf.length;
        return;
      }
      pendingAppend.push(entry);
      scheduleRefresh();
    });
    unsubscribeClear = subscribeToClear(() => {
      pendingAppend.length = 0;
      pendingBuf.length = 0;
      pendingCount.value = 0;
      refresh();
    });
  });

  onBeforeUnmount(() => {
    unsubscribe?.();
    unsubscribe = null;
    unsubscribeClear?.();
    unsubscribeClear = null;
    if (rafId !== null) {
      acuCancelAnimationFrame(rafId);
      rafId = null;
    }
  });

  return {
    logs,
    visibleLogs,
    levelOptions,
    tagOptions,
    levelFilter,
    tagFilter,
    keyword,
    paused,
    autoScroll,
    debugLogEnabled,
    message,
    totalCount,
    hiddenByWindow,
    windowSizeLimit: LOG_VIEW_MAX_ENTRIES_ACU,
    filteredCount,
    pendingCount,
    statusLabel,
    debugLabel,
    refresh,
    setPaused,
    clearAll,
    exportFiltered,
  };
}
