import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import {
  isSensitiveSecretKey,
  maskSensitiveLogText,
  sanitizeHeaderLinesText,
  type UiLogClearRecord,
  type UiLogEntry,
} from '../../ui-bridge/log-buffer';
import { getUiApiCallLogStore, getUiBridge, getUiLogBuffer } from '../../ui-bridge/runtime-context';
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

// Dot access (cast erased at compile time) so the rollup replace plugin can
// inline `globalThis.__ACU_BUILD_VERSION__` / `__ACU_BUILD_STAMP__` literals.
// Dynamic `globalThis[key]` reads are never replaced and always miss.
function getBuildStamp(): string {
  try {
    const raw = (globalThis as Record<string, unknown>).__ACU_BUILD_STAMP__;
    if (typeof raw === 'string' && raw.trim()) return raw.trim();
  } catch {
    // Ignore global read errors.
  }
  return 'unknown';
}

function getPluginVersion(): string {
  try {
    const raw = (globalThis as Record<string, unknown>).__ACU_BUILD_VERSION__;
    if (typeof raw === 'string' && raw.trim()) return raw.trim();
  } catch {
    // Ignore global read errors.
  }
  return 'unknown';
}

function readLastWorldbookDebugSnapshot(): unknown {
  try {
    const raw = (globalThis as Record<string, unknown>)['__ACU_DEBUG_LAST_WORLDBOOK__'];
    return raw ?? null;
  } catch {
    return null;
  }
}

function buildRichLastApiBody(): {
  messages: unknown[];
  stream: boolean;
  custom_api_format?: string;
  model: string;
  status: string;
  startedAt: number;
  max_tokens?: number;
  temperature?: number;
  top_p?: number;
} | null {
  try {
    const entries = getUiApiCallLogStore().getEntries();
    const last = entries.length > 0 ? entries[entries.length - 1] : undefined;
    if (!last) return null;
    let bodyRecord: Record<string, unknown> | null = null;
    if (last.requestBodyText) {
      try {
        const parsed: unknown = JSON.parse(last.requestBodyText);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          bodyRecord = parsed as Record<string, unknown>;
        }
      } catch {
        bodyRecord = null;
      }
    }
    const messages = last.requestMessages ?? (Array.isArray(bodyRecord?.['messages']) ? bodyRecord['messages'] : []);
    const finite = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
    return {
      messages: messages as unknown[],
      stream: last.stream === true,
      ...(last.format ? { custom_api_format: last.format } : {}),
      model: last.model,
      status: last.status,
      startedAt: last.startedAt,
      ...(finite(bodyRecord?.['max_tokens']) !== undefined ? { max_tokens: finite(bodyRecord?.['max_tokens']) } : {}),
      ...(finite(bodyRecord?.['temperature']) !== undefined ? { temperature: finite(bodyRecord?.['temperature']) } : {}),
      ...(finite(bodyRecord?.['top_p']) !== undefined ? { top_p: finite(bodyRecord?.['top_p']) } : {}),
    };
  } catch {
    return null;
  }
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
  const schemeMatch = /^(bearer|basic)[^\S\r\n]+\S/i.exec(value.trim());
  if (schemeMatch && schemeMatch[1]) {
    const scheme = schemeMatch[1].toLowerCase() === 'basic' ? 'Basic' : 'Bearer';
    return `${scheme} ***`;
  }
  return '***';
}

const DEBUG_HEADER_TEXT_KEYS = new Set([
  'custom_include_headers',
  'requestheaders',
  'requestheadersraw',
]);

function maskSensitiveFields(value: unknown, depth = 0, seen = new WeakSet<object>()): unknown {
  if (typeof value === 'string') return maskSensitiveLogText(value);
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
      const lower = k.toLowerCase();
      if (typeof v === 'string' && DEBUG_HEADER_TEXT_KEYS.has(lower)) {
        out[k] = sanitizeHeaderLinesText(v);
      } else if (typeof v === 'string' && lower === 'custom_include_body') {
        try {
          const parsed: unknown = JSON.parse(v);
          out[k] = JSON.stringify(maskSensitiveFields(parsed, depth + 1, seen));
        } catch {
          out[k] = maskSensitiveLogText(v);
        }
      } else if (isSensitiveSecretKey(k)) {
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
        .map((h: string, idx: number) => (isSensitiveSecretKey(h) ? idx : -1))
        .filter((idx: number) => idx !== -1),
    );
    const sampleRows = content.slice(1, 4).map((r: unknown) => (
      Array.isArray(r)
        ? r.slice(0, 8).map((c: unknown, colIdx: number) => {
            if (sensitiveCols.has(colIdx)) return '***';
            if (typeof c === 'string') {
              const masked = maskSensitiveLogText(c);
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

/**
 * Merge the debug panel's own stop-export records with the log buffer's
 * clear audit trail (manual log-viewer clears included), newest-capped at
 * the buffer's 20-record limit like master `getClearHistory_ACU`.
 */
function collectDebugClearHistory_ACU(): Array<{ at: number; reason: string }> {
  let fromBuffer: readonly UiLogClearRecord[] = [];
  try {
    fromBuffer = getUiLogBuffer().getClearHistory();
  } catch {
    fromBuffer = [];
  }
  const merged: Array<{ at: number; reason: string }> = [];
  const seen = new Set<string>();
  for (const rec of [...fromBuffer, ...clearHistoryRecords]) {
    const key = `${rec.at}|${rec.reason}`;
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push({ at: rec.at, reason: rec.reason });
  }
  merged.sort((a, b) => a.at - b.at);
  return merged.slice(-20);
}

function cloneDebugValue_ACU(value: unknown): unknown {
  if (value === undefined) return undefined;
  try {
    return JSON.parse(JSON.stringify(value)) as unknown;
  } catch {
    return value;
  }
}

function wbSourceOf(value: unknown): string {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return '';
  const source = (value as Record<string, unknown>)['source'];
  return typeof source === 'string' ? source : '';
}

function readWorldbookSource_ACU(
  sections: Readonly<Record<string, unknown>> | undefined,
  chatId: string,
): string {
  if (!sections) return '';
  const direct = wbSourceOf(sections['worldbookConfig']);
  if (direct) return direct;
  const trimmedChatId = chatId.trim();
  if (!trimmedChatId) return '';
  const byCharacter: unknown = sections['worldbookConfigByCharacter'];
  if (byCharacter && typeof byCharacter === 'object' && !Array.isArray(byCharacter)) {
    const entrySource = wbSourceOf((byCharacter as Record<string, unknown>)[trimmedChatId]);
    if (entrySource) return entrySource;
  }
  const charSettings: unknown = sections['characterSettings'];
  if (charSettings && typeof charSettings === 'object' && !Array.isArray(charSettings)) {
    const entry: unknown = (charSettings as Record<string, unknown>)[trimmedChatId];
    if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
      const nested = wbSourceOf((entry as Record<string, unknown>)['worldbookConfig']);
      if (nested) return nested;
      const entryDirect = wbSourceOf(entry);
      if (entryDirect) return entryDirect;
    }
  }
  return '';
}

function debugExportFilename_ACU(): string {
  return `acu-debug-${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
}

export function buildDebugExportPayload_ACU(logs: DebugLogRecord[]) {
  const bridge = getUiBridge();
  const settingsSnapshot = bridge ? bridge.runtime.services.settings.getSnapshot() : null;
  const activeProfile = settingsSnapshot?.profile ?? null;
  const activePreset = bridge ? bridge.runtime.services.settings.resolveApiPreset() : null;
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
  const worldbookSource = readWorldbookSource_ACU(activeProfile?.sections, chatId);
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
        ...activeProfile.sections,
        autoUpdateEnabled: activeProfile.autoFill.enabled,
        autoUpdateFrequency: activeProfile.autoFill.updateFrequency,
        autoUpdateThreshold: activeProfile.autoFill.floorThreshold,
        updateBatchSize: activeProfile.autoFill.batchSize,
        skipUpdateFloors: activeProfile.autoFill.skipFloors,
        activeApiPresetId: activeProfile.activeApiPresetId,
        activeTemplatePresetName: activeProfile.activeTemplatePresetName,
        featurePresetIds: { ...activeProfile.featurePresetIds },
        apiPresets:
          activeProfile.apiPresets.length > 0
            ? activeProfile.apiPresets
            : activeProfile.sections['apiPresets'],
      }
    : {};

  // Full export keeps the whole snapshot picture (master exported the entire
  // settings object): globalMeta, every profile, and the vector config, not
  // just the active profile's sections.
  const profileSummaries: Record<string, unknown> = {};
  if (settingsSnapshot?.profiles) {
    for (const [code, prof] of Object.entries(settingsSnapshot.profiles)) {
      profileSummaries[code] = {
        activeApiPresetId: prof.activeApiPresetId,
        activeTemplatePresetName: prof.activeTemplatePresetName,
        featurePresetIds: { ...prof.featurePresetIds },
        autoFill: { ...prof.autoFill },
        apiPresetCount: prof.apiPresets.length,
      };
    }
  }
  const vectorMemoryConfigGlobal =
    settingsSnapshot?.globalMeta?.vectorMemoryConfigGlobal
    ?? activeProfile?.sections['vectorMemoryConfigGlobal']
    ?? activeProfile?.sections['vectorMemoryConfig']
    ?? null;
  const enrichedSettingsRecord: Record<string, unknown> = {
    ...settingsRecord,
    // Deep-clone the snapshot parts: the same objects are reachable via
    // several keys (globalMeta vs profiles vs top-level vector config) and
    // the masking walk would otherwise collapse repeats to '[Circular]'.
    globalMeta: cloneDebugValue_ACU(settingsSnapshot?.globalMeta ?? null),
    profiles: cloneDebugValue_ACU(settingsSnapshot?.profiles ?? {}),
    profileSummaries,
    vectorMemoryConfigGlobal: cloneDebugValue_ACU(vectorMemoryConfigGlobal),
    activeIsolationCode: settingsSnapshot?.activeIsolationCode ?? '',
    apiPresetRevision: settingsSnapshot?.apiPresetRevision ?? 0,
  };
  const rawApiMode: unknown = activeProfile?.sections['apiMode'];
  const presetApiModeRaw: unknown = activePreset
    ? (activePreset as unknown as Record<string, unknown>)['apiMode']
    : undefined;
  const realApiMode =
    typeof rawApiMode === 'string' && rawApiMode
      ? rawApiMode
      : typeof presetApiModeRaw === 'string' && presetApiModeRaw
        ? presetApiModeRaw
        : '';

  const lastApiCall = apiCallLogs.length > 0 ? apiCallLogs[apiCallLogs.length - 1] : null;
  const richLastApiBody = buildRichLastApiBody();
  const lastApiBody = richLastApiBody ?? (lastApiCall
    ? {
        messages: [] as unknown[],
        stream: false,
        custom_api_format: lastApiCall.protocol,
        model: lastApiCall.model,
        status: lastApiCall.status,
      }
    : null);
  const lastApiBodyAt = richLastApiBody
    ? new Date(richLastApiBody.startedAt).toISOString()
    : lastApiCall
      ? new Date(lastApiCall.timestamp).toISOString()
      : null;
  const lastWorldbookDebug = readLastWorldbookDebugSnapshot();

  if (meta.privacyMode !== 'full') {
    return {
      meta,
      env: runtimeEnv,
      lastApiBodyAt,
      logCount: logs.length,
      clearHistory: collectDebugClearHistory_ACU().map(({ at }) => ({ at })),
      apiCallLogCount: apiCallLogs.length,
      perfSpanCount: perfSpans.length,
      ...buildPrivateDebugSections(logs, settingsRecord, tableCatalog, lastApiBody, lastWorldbookDebug),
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
    apiMode: realApiMode,
    apiConfig: {
      url: activePreset?.endpoint ? maskSensitiveLogText(activePreset.endpoint) : '',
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
    settingsSnapshot: maskSensitiveFields(enrichedSettingsRecord),
    worldbookDebug: lastWorldbookDebug !== null && lastWorldbookDebug !== undefined ? maskSensitiveFields(lastWorldbookDebug) : null,
    lastApiBody: lastApiBody ? maskSensitiveFields(lastApiBody) : null,
    lastApiBodyAt,
    apiCallLogs: maskSensitiveFields(apiCallLogs),
    performanceSpans: maskSensitiveFields(perfSpans),
    logCount: logs.length,
    clearHistory: collectDebugClearHistory_ACU(),
    logs: logs.map(e => ({
      time: new Date(e.timestamp).toISOString(),
      level: e.level,
      tag: e.tag ?? 'UDB-V3',
      message: maskSensitiveLogText(e.message),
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
        clearHistoryRecords.push({ at: Date.now(), reason: 'debugPanel.stopDebug.autoExport' });
        if (clearHistoryRecords.length > 20) {
          clearHistoryRecords.splice(0, clearHistoryRecords.length - 20);
        }
        const payload = buildDebugExportPayload_ACU(logs);
        downloadJsonToHost_ACU(debugExportFilename_ACU(), payload);
        buffer.clear('debugPanel.stopDebug.autoExport');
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
    try {
      const payload = buildDebugExportPayload_ACU(buffer.getEntries().map(toDebugLogRecord));
      downloadJsonToHost_ACU(debugExportFilename_ACU(), payload);
      toast.success(`已生成 ${payload.logCount} 条日志的导出文件并交给浏览器下载（请在下载列表确认）。`);
    } catch (e) {
      toast.warning(
        `Debug 数据导出失败：${maskSensitiveLogText((e as Error)?.message || '未知错误')}。日志缓冲区已保留，可重试导出。`,
        { muteable: false, durationMs: 8000 },
      );
    }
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
