import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { maskSensitiveLogText, type UiLogEntry } from '../../ui-bridge/log-buffer';
import { getUiBridge, getUiLogBuffer } from '../../ui-bridge/runtime-context';
import { useToastStore } from '../stores/toast-store';
import { downloadJsonToHost_ACU } from '../bootstrap/host-download';
import { buildPrivateDebugSections, type DebugLogRecord, type DebugPrivacyMode } from './debug-export-privacy';

function readBuildGlobal(key: string): string {
  try {
    const raw = (globalThis as Record<string, unknown>)[key];
    if (typeof raw === 'string' && raw.trim()) return raw.trim();
  } catch {
    // Ignore global read errors.
  }
  return 'unknown';
}

function getBuildStamp(): string {
  return readBuildGlobal('__ACU_BUILD_STAMP__');
}

function getPluginVersion(): string {
  return readBuildGlobal('__ACU_BUILD_VERSION__');
}

function detectHostKind(): string {
  try {
    const g = globalThis as Record<string, unknown>;
    if (g.__TAURI__ || g.__TAURI_INTERNALS__) return 'tauritavern';
    if (g.SillyTavern) return 'sillytavern';
  } catch {
    // Ignore detection errors.
  }
  return 'browser';
}

function maskSecret(value: unknown): string {
  if (typeof value !== 'string' || !value) return typeof value === 'string' ? value : String(value ?? '');
  return '***';
}

const SENSITIVE_KEYS = /^(api[_-]?key|apikey|key|token|authorization|auth|password|proxy[_-]?password|secret|bearer|accessToken|access_token)$/i;
const SENSITIVE_KEY_SUFFIX = /(api[_-]?key|apikey|token|authorization|password|secret|bearer)$/i;

function isSensitiveKey(key: string): boolean {
  return SENSITIVE_KEYS.test(key) || SENSITIVE_KEY_SUFFIX.test(key);
}

function maskSensitiveString(str: string): string {
  return str
    .replace(/(Authorization\s*:\s*Bearer\s+)([^\s"',}\n]+)/gi, '$1***')
    .replace(/(Bearer\s+)(sk-[A-Za-z0-9-_]+)/g, '$1***')
    .replace(/([?&](?:api[_-]?key|apikey|key|secret|token|authorization)=)([^&#\s"',}]+)/gi, '$1***')
    .replace(/("(?:api[_-]?key|apikey|authorization|token|password|secret)"\s*:\s*")([^"]+)(")/gi, '$1***$3')
    .replace(/(^|[\s"',{;])(x-api-key|x-opencode-session|api[_-]?key|apikey|token|password|secret)(\s*[:=]\s*)(?!["'])([^\s"',;}\n]+)/gi, '$1$2$3***')
    .replace(/\bsk-[A-Za-z0-9_-]{16,}/g, 'sk-***');
}

function maskSensitiveFields(value: unknown, depth = 0, seen = new WeakSet<object>()): unknown {
  if (typeof value === 'string') return maskSensitiveString(value);
  if (depth > 6) return '[Truncated]';
  if (Array.isArray(value)) {
    if (value.length > 200) return `[Array(${value.length}) truncated]`;
    return value.map(v => maskSensitiveFields(v, depth + 1, seen));
  }
  if (value && typeof value === 'object') {
    if (seen.has(value as object)) return '[Circular]';
    seen.add(value as object);
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (isSensitiveKey(k)) {
        out[k] = v && typeof v === 'object' ? maskSensitiveFields(v, depth + 1, seen) : maskSecret(v);
      } else {
        out[k] = maskSensitiveFields(v, depth + 1, seen);
      }
    }
    return out;
  }
  return value;
}

function inferTag(message: string): string {
  const match = /^\[([^\]]+)\]/.exec(message.trim());
  return match && match[1] ? match[1].trim() : 'UDB-V3';
}

function toDebugLogRecord(entry: UiLogEntry): DebugLogRecord {
  return {
    timestamp: entry.timestamp,
    level: entry.level,
    tag: inferTag(entry.message),
    message: entry.detail ? `${entry.message} ${entry.detail}` : entry.message,
  };
}

function buildDebugTables(
  tableData: Record<string, unknown> | null,
): Record<string, { rows: number; headers: string[]; sampleRows?: unknown[][] }> {
  const tables: Record<string, { rows: number; headers: string[]; sampleRows?: unknown[][] }> = {};
  if (!tableData) return tables;
  for (const [key, sheet] of Object.entries(tableData)) {
    if (key === 'mate') continue;
    const sheetObj = sheet && typeof sheet === 'object' ? (sheet as Record<string, unknown>) : null;
    const content = Array.isArray(sheetObj?.content) ? sheetObj.content : [];
    const rows = Math.max(0, content.length - 1);
    const headers = Array.isArray(content[0]) ? content[0].map(String) : [];
    const sensitiveCols = new Set(
      headers
        .map((h: string, idx: number) => (isSensitiveKey(h) ? idx : -1))
        .filter((idx: number) => idx !== -1),
    );
    const sampleRows = content.slice(1, 4).map((r: unknown) => (
      Array.isArray(r)
        ? r.slice(0, 8).map((c: unknown, colIdx: number) => {
            if (sensitiveCols.has(colIdx)) return '***';
            if (typeof c === 'string') {
              const masked = maskSensitiveString(c);
              return masked.length > 200 ? `${masked.slice(0, 200)}…` : masked;
            }
            return c;
          })
        : []
    ));
    tables[key] = { rows, headers, ...(sampleRows.length ? { sampleRows } : {}) };
  }
  return tables;
}

let debugStartedAt_ACU = 0;
const debugActive_ACU = ref(false);
const debugPrivacyMode_ACU = ref<DebugPrivacyMode>('private');
const clearHistoryRecords: Array<{ at: number; reason: string }> = [];

function debugExportFilename_ACU(): string {
  return `acu-debug-${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
}

export function buildDebugExportPayload_ACU(logs: DebugLogRecord[]) {
  const bridge = getUiBridge();
  const settingsSnapshot = bridge ? bridge.runtime.services.settings.getSnapshot() : null;
  const activeProfile = settingsSnapshot?.profile ?? null;
  const activePreset = bridge ? bridge.runtime.services.settings.resolveApiPreset('table') : null;
  const tableCatalog = bridge ? (bridge.runtime.services.table.getCatalog() as Record<string, unknown> | null) : null;
  const chatId = bridge ? (bridge.runtime.services.host.getChatId() ?? '') : '';
  const apiCallLogs = bridge ? bridge.runtime.services.ai.getCallLogs() : [];
  const perfSpans = bridge ? bridge.runtime.services.tracer.getRecentSpans(200) : [];

  const effectiveStart = debugStartedAt_ACU || (logs[0]?.timestamp ?? Date.now());
  const version = getPluginVersion();
  const meta = {
    plugin: 'UnbirthDB',
    version,
    extensionVersion: version,
    host: detectHostKind(),
    hostVersion: readBuildGlobal('__ACU_TAURI_VERSION__'),
    buildStamp: getBuildStamp(),
    exportedAt: new Date().toISOString(),
    debugStartedAt: new Date(effectiveStart).toISOString(),
    privacyMode: debugPrivacyMode_ACU.value,
  };
  const rawCharCardPrompt = activeProfile?.sections['charCardPrompt'];
  const formFillPromptLength = (() => {
    if (typeof rawCharCardPrompt === 'string') return rawCharCardPrompt.length;
    if (Array.isArray(rawCharCardPrompt)) {
      return rawCharCardPrompt.reduce((sum, item) => {
        if (item && typeof item === 'object' && typeof (item as Record<string, unknown>)['content'] === 'string') {
          return sum + String((item as Record<string, unknown>)['content']).length;
        }
        return sum;
      }, 0);
    }
    return 0;
  })();
  const rawWbCfg = activeProfile?.sections['worldbookConfig'];
  const worldbookSource =
    rawWbCfg && typeof rawWbCfg === 'object' && !Array.isArray(rawWbCfg) && typeof (rawWbCfg as Record<string, unknown>)['source'] === 'string'
      ? String((rawWbCfg as Record<string, unknown>)['source'])
      : '';
  const nonPrefillSupport = activePreset?.nonPrefillSupport === true;

  const runtimeEnv = {
    host: meta.host,
    hostVersion: meta.hostVersion,
    buildStamp: meta.buildStamp,
    version: meta.version,
    exportedAt: meta.exportedAt,
    streamingEnabled: activePreset?.stream === true,
    streamingEnabledGlobal: activePreset?.stream === true,
    streamingEnabledPreset: activePreset ? activePreset.stream === true : undefined,
    formFillPromptLength,
    nonPrefillSupport,
    plotEnabled: settingsSnapshot?.globalMeta.plotEnabledGlobal === true,
  };

  const settingsRecord: Record<string, unknown> = activeProfile
    ? {
        autoUpdateEnabled: activeProfile.autoFill.enabled,
        autoUpdateFrequency: activeProfile.autoFill.updateFrequency,
        autoUpdateThreshold: activeProfile.autoFill.floorThreshold,
        updateBatchSize: activeProfile.autoFill.batchSize,
        skipUpdateFloors: activeProfile.autoFill.skipFloors,
        activeApiPresetId: activeProfile.activeApiPresetId,
        activeTemplatePresetName: activeProfile.activeTemplatePresetName,
        ...activeProfile.sections,
      }
    : {};

  const lastApiCall = apiCallLogs.length > 0 ? apiCallLogs[apiCallLogs.length - 1] : null;
  const lastApiBody = lastApiCall
    ? {
        messages: [] as unknown[],
        stream: false,
        custom_api_format: lastApiCall.protocol,
        model: lastApiCall.model,
        status: lastApiCall.status,
      }
    : null;
  const lastApiBodyAt = lastApiCall ? new Date(lastApiCall.timestamp).toISOString() : null;

  if (meta.privacyMode !== 'full') {
    return {
      meta,
      env: runtimeEnv,
      lastApiBodyAt,
      logCount: logs.length,
      clearHistory: clearHistoryRecords.map(({ at }) => ({ at })),
      apiCallLogCount: apiCallLogs.length,
      perfSpanCount: perfSpans.length,
      ...buildPrivateDebugSections(logs, settingsRecord, tableCatalog, lastApiBody, null),
    };
  }

  const env = {
    ...runtimeEnv,
    chatId,
    reasoningEffort: activePreset?.reasoningEffort ?? 'medium',
    reasoningEffortPreset: activePreset?.reasoningEffort,
    reasoningEffortGlobal: activePreset?.reasoningEffort,
    activePresetName: activePreset?.name ?? '',
    worldbookSource,
    nonPrefillSupportPreset: activePreset ? activePreset.nonPrefillSupport === true : undefined,
    apiMode: 'custom',
    apiConfig: {
      url: activePreset?.endpoint ? maskSensitiveString(activePreset.endpoint) : '',
      model: activePreset?.model ?? '',
      apiKey: maskSecret(activePreset?.apiKey ?? ''),
      temperature: activePreset?.temperature,
      max_tokens: activePreset?.maxTokens,
    },
  };

  let tables: Record<string, { rows: number; headers: string[]; sampleRows?: unknown[][] }> = {};
  try {
    tables = buildDebugTables(tableCatalog);
  } catch {
    // Table summary failures must not block debug export.
  }

  return {
    meta,
    env,
    settingsSnapshot: maskSensitiveFields(settingsRecord),
    worldbookDebug: null as unknown,
    lastApiBody: lastApiBody ? maskSensitiveFields(lastApiBody) : null,
    lastApiBodyAt,
    apiCallLogs: maskSensitiveFields(apiCallLogs),
    performanceSpans: perfSpans,
    logCount: logs.length,
    clearHistory: [...clearHistoryRecords],
    logs: logs.map(e => ({
      time: new Date(e.timestamp).toISOString(),
      level: e.level,
      tag: e.tag ?? 'UDB-V3',
      message: maskSensitiveString(e.message),
    })),
    tables,
  };
}

export function useDebugPanel() {
  const toast = useToastStore();
  const buffer = getUiLogBuffer();
  const active = debugActive_ACU;
  const entryCount = ref(0);
  let unsubscribe: (() => void) | null = null;
  let unsubscribeClear: (() => void) | null = null;

  const statusLabel = computed(() => (active.value ? '采集中' : '未开启'));

  function refreshCount(): void {
    entryCount.value = buffer.getCount();
  }

  function startDebug(mode: DebugPrivacyMode): void {
    if (active.value) return;
    debugPrivacyMode_ACU.value = mode;
    debugStartedAt_ACU = Date.now();
    buffer.setDebugEnabled(true);
    active.value = true;
    refreshCount();
    toast.info('Debug 采集已开启：请复现问题，完成后点「导出 Debug 数据」（开启前的报错也会一起导出）。');
  }

  function stopDebug(): void {
    if (!active.value) {
      toast.warning('Debug 未开启，无需停止。');
      return;
    }
    try {
      const logs = buffer.getEntries().map(toDebugLogRecord);
      if (logs.length > 0) {
        const payload = buildDebugExportPayload_ACU(logs);
        downloadJsonToHost_ACU(debugExportFilename_ACU(), payload);
        clearHistoryRecords.push({ at: Date.now(), reason: 'debugPanel.stopDebug.autoExport' });
        buffer.clear();
        toast.success(`Debug 采集已停止，已生成 ${payload.logCount} 条日志的导出文件并交给浏览器下载（请在下载列表确认）。`);
      } else {
        toast.success('Debug 采集已停止（无日志可导出）。');
      }
    } catch (e) {
      toast.warning(
        `Debug 采集已停止，但自动导出失败：${maskSensitiveLogText((e as Error)?.message || '未知错误')}。日志缓冲区已保留，请重新点「开始 Debug」，再点「导出 Debug 数据」手动导出。`,
        { muteable: false, durationMs: 8000 },
      );
    }
    buffer.setDebugEnabled(false);
    active.value = false;
    debugStartedAt_ACU = 0;
    debugPrivacyMode_ACU.value = 'private';
  }

  function exportDebugData(): void {
    if (!active.value) {
      toast.warning('请先开启 Debug 采集再导出。');
      return;
    }
    const payload = buildDebugExportPayload_ACU(buffer.getEntries().map(toDebugLogRecord));
    downloadJsonToHost_ACU(debugExportFilename_ACU(), payload);
    toast.success(`已生成 ${payload.logCount} 条日志的导出文件并交给浏览器下载（请在下载列表确认）。`);
  }

  onMounted(() => {
    active.value = buffer.isDebugEnabled();
    if (!active.value) {
      debugStartedAt_ACU = 0;
      debugPrivacyMode_ACU.value = 'private';
    }
    refreshCount();
    unsubscribe = buffer.subscribe(() => refreshCount());
    unsubscribeClear = buffer.subscribeToClear(() => refreshCount());
  });

  onBeforeUnmount(() => {
    unsubscribe?.();
    unsubscribe = null;
    unsubscribeClear?.();
    unsubscribeClear = null;
  });

  return {
    active,
    privacyMode: computed(() => debugPrivacyMode_ACU.value),
    entryCount,
    statusLabel,
    startDebug,
    stopDebug,
    exportDebugData,
  };
}
