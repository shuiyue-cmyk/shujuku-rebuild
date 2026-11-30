import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import {
  clearLogs,
  getAllLogs,
  getLogCount,
  getClearHistory_ACU,
  isDebugLogEnabled,
  maskSensitiveText_ACU,
  subscribeToClear,
  setDebugLogEnabled,
  setWarnLogEnabledByDebugCapture_ACU,
  subscribe,
  type LogEntry,
} from '../../shared/log-buffer';
import { useToastStore } from '../stores/toast-store';
import { getAcuHostKind, readCachedAcuTauriVersion_ACU } from '../../shared/host-bridge';
import { readAcuBuildStamp_ACU, readAcuBuildVersion_ACU } from '../../shared/build-info';
import { settings_ACU, currentJsonTableData_ACU, currentChatFileIdentifier_ACU } from '../../service/runtime/state-manager';
import { downloadJsonToHost_ACU } from '../bootstrap/host-download';

function getBuildStamp(): string {
  return readAcuBuildStamp_ACU();
}

function getPluginVersion(): string {
  return readAcuBuildVersion_ACU();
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
    .replace(/(^|[\s"',{;])(x-api-key|x-opencode-session|api[_-]?key|apikey|token|password|secret)(\s*[:=]\s*)(?!["\'])([^\s"',;}\n]+)/gi, '$1$2$3***')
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

function buildDebugTables_ACU(): Record<string, { rows: number; headers: string[]; sampleRows?: unknown[][] }> {
  const tables: Record<string, { rows: number; headers: string[]; sampleRows?: unknown[][] }> = {};
  const data = currentJsonTableData_ACU || {};
  for (const [key, sheet] of Object.entries(data)) {
    if (key === 'mate') continue;
    const content = Array.isArray((sheet as any)?.content) ? (sheet as any).content : [];
    const rows = Math.max(0, content.length - 1);
    const headers = Array.isArray(content[0]) ? content[0].map(String) : [];
    const sensitiveCols = new Set(headers.map((h: string, idx: number) => isSensitiveKey(h) ? idx : -1).filter((idx: number) => idx !== -1));
    const sampleRows = content.slice(1, 4).map((r: any) => Array.isArray(r) ? r.slice(0, 8).map((c: any, colIdx: number) => {
      if (sensitiveCols.has(colIdx)) return '***';
      if (typeof c === 'string') {
        const masked = maskSensitiveString(c);
        return masked.length > 200 ? masked.slice(0, 200) + '…' : masked;
      }
      return c;
    }) : r);
    tables[key] = { rows, headers, ...(sampleRows.length ? { sampleRows } : {}) };
  }
  return tables;
}

let debugStartedAt_ACU = 0;
const debugActive_ACU = ref(false);

function debugExportFilename_ACU(): string {
  return `acu-debug-${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
}

export function buildDebugExportPayload_ACU(logs: LogEntry[]) {
  const effectiveStart = debugStartedAt_ACU || (logs[0]?.timestamp ?? Date.now());
  const cfg = settings_ACU?.apiConfig || {};
  const activePreset = (() => {
    try {
      const name = String((settings_ACU as any)?.apiPresetBindingsByChat?.[String(currentChatFileIdentifier_ACU || '').trim()]?.presetName || (settings_ACU as any)?.defaultApiPresetName || '').trim();
      if (!name) return null;
      const list = Array.isArray((settings_ACU as any)?.apiPresets) ? (settings_ACU as any).apiPresets : [];
      return list.find((p: any) => p?.name === name) || null;
    } catch { return null; }
  })();
  const presetCfg = activePreset?.apiConfig || null;
  const env = {
    host: getAcuHostKind(),
    hostVersion: readCachedAcuTauriVersion_ACU(),
    buildStamp: getBuildStamp(),
    version: getPluginVersion(),
    exportedAt: new Date().toISOString(),
    chatId: currentChatFileIdentifier_ACU,
    streamingEnabled: presetCfg ? presetCfg.streamingEnabled === true : settings_ACU?.streamingEnabled === true,
    streamingEnabledGlobal: settings_ACU?.streamingEnabled === true,
    streamingEnabledPreset: presetCfg ? presetCfg.streamingEnabled === true : undefined,
    reasoningEffort: presetCfg?.reasoningEffort || (settings_ACU as any)?.reasoningEffort || 'medium',
    reasoningEffortPreset: presetCfg?.reasoningEffort,
    reasoningEffortGlobal: (settings_ACU as any)?.reasoningEffort,
    activePresetName: activePreset?.name || '',
    worldbookSource: (settings_ACU as any)?.worldbookConfig?.source || (settings_ACU as any)?.characterSettings?.[String(currentChatFileIdentifier_ACU || '').trim()]?.worldbookConfig?.source || '',
    formFillPromptLength: Array.isArray((settings_ACU as any)?.charCardPrompt) ? (settings_ACU as any).charCardPrompt.length : 0,
    nonPrefillSupport: settings_ACU?.nonPrefillSupport === true,
    nonPrefillSupportPreset: activePreset?.nonPrefillSupport,
    apiMode: settings_ACU?.apiMode || '',
    apiConfig: {
      url: typeof cfg.url === 'string' ? maskSensitiveString(cfg.url) : '',
      model: typeof cfg.model === 'string' ? cfg.model : '',
      apiKey: maskSecret(cfg.apiKey),
      temperature: cfg.temperature,
      max_tokens: cfg.max_tokens,
    },
    plotEnabled: settings_ACU?.plotSettings?.enabled === true,
  };

  let tables: Record<string, { rows: number; headers: string[]; sampleRows?: unknown[][] }> = {};
  try { tables = buildDebugTables_ACU(); } catch {  }

  let settingsSnapshot: unknown = null;
  try { settingsSnapshot = maskSensitiveFields(JSON.parse(JSON.stringify(settings_ACU))); } catch { settingsSnapshot = '[Snapshot failed]'; }
  const worldbookDebug = (() => {
    try { return (globalThis as any).__ACU_DEBUG_LAST_WORLDBOOK__ || null; } catch { return null; }
  })();
  const lastApiBody = (() => {
    try { return (globalThis as any).__ACU_DEBUG_LAST_API_BODY__ || null; } catch { return null; }
  })();
  const lastApiBodyAt = (() => {
    try { return (globalThis as any).__ACU_DEBUG_LAST_API_BODY_AT__ || null; } catch { return null; }
  })();

  return {
    meta: {
      plugin: 'UnbirthDB',
      version: env.version,
      extensionVersion: env.version,
      hostVersion: env.hostVersion,
      buildStamp: env.buildStamp,
      host: env.host,
      exportedAt: env.exportedAt,
      debugStartedAt: new Date(effectiveStart).toISOString(),
    },
    env,
    settingsSnapshot,
    worldbookDebug: worldbookDebug ? maskSensitiveFields(worldbookDebug) : null,
    lastApiBody: lastApiBody ? maskSensitiveFields(lastApiBody) : null,
    lastApiBodyAt: lastApiBodyAt ? new Date(lastApiBodyAt).toISOString() : null,
    logCount: logs.length,
    clearHistory: getClearHistory_ACU(),
    logs: logs.map((e) => ({
      time: new Date(e.timestamp).toISOString(),
      level: e.level,
      tag: e.tag,
      message: maskSensitiveString(e.message),
    })),
    tables,
  };
}

export function useDebugPanel() {
  const toast = useToastStore();
  const active = debugActive_ACU;
  const entryCount = ref(0);
  let unsubscribe: (() => void) | null = null;
  let unsubscribeClear: (() => void) | null = null;

  const statusLabel = computed(() => (active.value ? '采集中' : '未开启'));

  function refreshCount(): void {
    entryCount.value = getLogCount();
  }

  function startDebug(): void {
    setDebugLogEnabled(true);
    setWarnLogEnabledByDebugCapture_ACU(true);
    if (!active.value) {
      debugStartedAt_ACU = Date.now();
    }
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
      const logs = getAllLogs();
      if (logs.length > 0) {
        const payload = buildDebugExportPayload_ACU(logs);
        downloadJsonToHost_ACU(debugExportFilename_ACU(), payload);
        clearLogs('debugPanel.stopDebug.autoExport');
        toast.success(`Debug 采集已停止，已生成 ${payload.logCount} 条日志的导出文件并交给浏览器下载（请在下载列表确认）。`);
      } else {
        toast.success('Debug 采集已停止（无日志可导出）。');
      }
    } catch (e) {
      toast.warning(
        `Debug 采集已停止，但自动导出失败：${maskSensitiveText_ACU((e as Error)?.message || '未知错误')}。日志缓冲区已保留，请重新点「开始 Debug」（现在不会清空日志），再点「导出 Debug 数据」手动导出。`,
        { muteable: false, durationMs: 8000 },
      );
    }
    setDebugLogEnabled(false);
    setWarnLogEnabledByDebugCapture_ACU(false);
    active.value = false;
    debugStartedAt_ACU = 0;
  }

  function toggleDebug(): void {
    if (active.value) stopDebug();
    else startDebug();
  }

  function exportDebugData(): void {
    if (!active.value) {
      toast.warning('请先开启 Debug 采集再导出。');
      return;
    }
    const payload = buildDebugExportPayload_ACU(getAllLogs());
    downloadJsonToHost_ACU(debugExportFilename_ACU(), payload);
    toast.success(`已生成 ${payload.logCount} 条日志的导出文件并交给浏览器下载（请在下载列表确认）。`);
  }

  onMounted(() => {
    active.value = isDebugLogEnabled();
    if (!active.value) debugStartedAt_ACU = 0;
    refreshCount();
    unsubscribe = subscribe(() => refreshCount());
    unsubscribeClear = subscribeToClear(() => refreshCount());
  });
  onBeforeUnmount(() => {
    unsubscribe?.();
    unsubscribe = null;
    unsubscribeClear?.();
    unsubscribeClear = null;
  });

  return {
    active,
    entryCount,
    statusLabel,
    toggleDebug,
    exportDebugData,
  };
}
