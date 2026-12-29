import { getAllApiCallLogs_ACU, clearApiCallLogs_ACU } from '../../shared/api-call-log';
import {
  clearLogs,
  getLogCountsByLevel_ACU,
  getRecentLogs_ACU,
  isDebugLogEnabled,
  maskSensitiveText_ACU,
  setDebugLogEnabled,
  setWarnLogEnabledByDevOption_ACU,
  type LogEntry,
} from '../../shared/log-buffer';
import { purgeCurrentChatDatabaseState_ACU } from '../../service/chat/chat-database-purge';
import { settings_ACU } from '../../service/runtime/state-manager';
import {
  deleteDecisionApiPreset_ACU,
  listDecisionApiPresets_ACU,
  saveDecisionApiPreset_ACU,
  testDecisionApiPresetConnection_ACU,
  type DecisionApiPreset_ACU,
  type DecisionPresetProvider_ACU,
} from '../../service/settings/decision-api-preset-service';
import {
  deleteApiPreset_ACU,
  ensureApiSettingsShape_ACU,
  normalizeApiConfig_ACU,
  resolveDisplayedActiveApiPresetName_ACU,
  saveApiPreset_ACU,
  setActivePresetForCurrentChat_ACU,
  setDefaultApiPreset_ACU,
  type ApiPreset_ACU,
  type ApiSendChannel_ACU,
  type CustomApiFormat_ACU,
} from '../../service/settings/api-preset-service';
import { applyCombinedSettingsImport_ACU, saveSettings_ACU } from '../../service/settings/settings-service';
import { askSupportAssistant_ACU } from '../../service/support-assistant/support-service';
import { normalizeSupportAssistantSettings_ACU, type SupportAssistantSettings_ACU } from '../../service/support-assistant/support-settings';
import { prepareV2Recovery_ACU, scanV2IsolationDiagnostics_ACU } from '../../service/table/table-v2-recovery-service';
import { readStorageDiagnostics } from './tables';

export interface OrdinaryPresetSummary {
  name: string;
  url: string;
  model: string;
  hasApiKey: boolean;
  sendChannel: ApiSendChannel_ACU;
  customApiFormat: CustomApiFormat_ACU;
  maxTokens: number;
  temperature: number;
  isDefault: boolean;
  isActiveForChat: boolean;
  nonPrefillSupport: boolean;
  publicServiceMode: boolean;
  jsonFormatOutput: boolean;
}

export interface DecisionPresetSummary {
  id: string;
  name: string;
  provider: DecisionPresetProvider_ACU;
  url: string;
  model: string;
  hasApiKey: boolean;
}

export function readOrdinaryPresets(): OrdinaryPresetSummary[] {
  ensureApiSettingsShape_ACU();
  const list: ApiPreset_ACU[] = Array.isArray(settings_ACU.apiPresets) ? settings_ACU.apiPresets : [];
  const defaultName = String(settings_ACU.defaultApiPresetName || '');
  const activeName = resolveDisplayedActiveApiPresetName_ACU();
  return list.map((p) => ({
    name: p.name,
    url: p.apiConfig?.url || '',
    model: p.apiConfig?.model || '',
    hasApiKey: Boolean(p.apiConfig?.apiKey),
    sendChannel: (p.apiConfig?.sendChannel === 'tavern' ? 'tavern' : 'direct'),
    customApiFormat: (p.apiConfig?.customApiFormat || 'openai_compat'),
    maxTokens: Number(p.apiConfig?.max_tokens ?? 60000),
    temperature: Number(p.apiConfig?.temperature ?? 1),
    isDefault: p.name === defaultName,
    isActiveForChat: p.name === activeName,
    nonPrefillSupport: p.nonPrefillSupport === true,
    publicServiceMode: p.publicServiceMode === true,
    jsonFormatOutput: p.jsonFormatOutput === true,
  }));
}

export function readDecisionPresets(): DecisionPresetSummary[] {
  const list: DecisionApiPreset_ACU[] = listDecisionApiPresets_ACU();
  return list.map((p) => ({
    id: p.id,
    name: p.name,
    provider: p.provider,
    url: p.customUrl || '',
    model: p.model || '',
    hasApiKey: Boolean(p.apiKey),
  }));
}

export function saveQuickOrdinaryModel(input: {
  presetName: string;
  url: string;
  apiKey: string;
  model: string;
  sendChannel?: ApiSendChannel_ACU;
  customApiFormat?: CustomApiFormat_ACU;
  maxTokens?: number;
  temperature?: number;
  nonPrefillSupport?: boolean;
  publicServiceMode?: boolean;
  jsonFormatOutput?: boolean;
  bindCurrentChat?: boolean;
}): { ok: boolean; message: string } {
  const name = input.presetName.trim() || input.model.trim() || '默认模型';
  const url = input.url.trim();
  const model = input.model.trim();
  if (!url || !model) {
    return { ok: false, message: '请填写完整的 API 地址和模型名称。' };
  }
  const result = saveApiPreset_ACU({
    name,
    apiMode: 'custom',
    apiConfig: normalizeApiConfig_ACU({
      url,
      apiKey: input.apiKey.trim(),
      model,
      max_tokens: Number(input.maxTokens) || 60000,
      temperature: Number.isFinite(Number(input.temperature)) ? Number(input.temperature) : 1,
      sendChannel: input.sendChannel || 'direct',
      customApiFormat: input.customApiFormat || 'openai_compat',
      useMainApi: false,
      promptPostProcessing: 'strict',
    }),
    nonPrefillSupport: input.nonPrefillSupport === true,
    publicServiceMode: input.publicServiceMode === true,
    jsonFormatOutput: input.jsonFormatOutput === true,
  });
  if (!result.ok) {
    return { ok: false, message: result.message || '保存模型连接失败。' };
  }
  setDefaultApiPreset_ACU(name);
  if (input.bindCurrentChat !== false) {
    setActivePresetForCurrentChat_ACU(name);
  }
  return { ok: true, message: `已保存并启用「${name}」。` };
}

export function activateOrdinaryPreset(name: string): { ok: boolean; message: string } {
  const res = setActivePresetForCurrentChat_ACU(name);
  return res.ok
    ? { ok: true, message: `当前聊天已切换到「${name}」。` }
    : { ok: false, message: res.message || '切换预设失败。' };
}

export function setDefaultOrdinaryPreset(name: string): { ok: boolean; message: string } {
  const res = setDefaultApiPreset_ACU(name);
  return res.ok
    ? { ok: true, message: `已将「${name}」设为全局默认预设。` }
    : { ok: false, message: res.message || '设置默认预设失败。' };
}

export function removeOrdinaryPreset(name: string): { ok: boolean; message: string } {
  const res = deleteApiPreset_ACU(name);
  return res.ok
    ? { ok: true, message: `已删除普通预设「${name}」。` }
    : { ok: false, message: res.message || '删除预设失败。' };
}

export function saveQuickDecisionPreset(input: {
  id?: string;
  name: string;
  provider: DecisionPresetProvider_ACU;
  url: string;
  apiKey: string;
  model: string;
}): { ok: boolean; message: string } {
  const res = saveDecisionApiPreset_ACU({
    id: input.id,
    name: input.name.trim(),
    provider: input.provider,
    customUrl: input.provider === 'custom' ? input.url.trim() : undefined,
    apiKey: input.apiKey.trim(),
    model: input.model.trim(),
  });
  return res.ok
    ? { ok: true, message: `已保存决策预设「${input.name.trim()}」（与普通预设隔离）。` }
    : { ok: false, message: res.message || '保存决策预设失败。' };
}

export async function testDecisionConnection(input: {
  provider: DecisionPresetProvider_ACU;
  url: string;
  apiKey: string;
  model: string;
}): Promise<{ ok: boolean; message: string }> {
  try {
    const res = await testDecisionApiPresetConnection_ACU({
      provider: input.provider,
      customUrl: input.provider === 'custom' ? input.url.trim() : undefined,
      apiKey: input.apiKey.trim(),
      model: input.model.trim(),
    });
    return res.ok
      ? { ok: true, message: `连接成功（${res.elapsedMs}ms）。` }
      : { ok: false, message: res.error || '连接测试失败。' };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }
}

export function removeDecisionPreset(id: string): { ok: boolean; message: string } {
  const res = deleteDecisionApiPreset_ACU(id);
  return res.ok
    ? { ok: true, message: '已删除决策预设。' }
    : { ok: false, message: res.message || '删除决策预设失败。' };
}

export function exportSettingsBackupJson(): string {
  const copy = JSON.parse(JSON.stringify(settings_ACU ?? {}));
  return JSON.stringify({
    kind: 'unbirthdb-settings-backup',
    exportedAt: new Date().toISOString(),
    settings: copy,
  }, null, 2);
}

export function importSettingsBackupJson(text: string): { ok: boolean; message: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, message: '备份文件不是有效的 JSON。' };
  }
  const payload = parsed && typeof parsed === 'object' && 'settings' in parsed
    ? (parsed as { settings: unknown }).settings
    : parsed;
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { ok: false, message: '备份文件缺少有效设置对象。' };
  }
  try {
    const changed = applyCombinedSettingsImport_ACU(payload);
    saveSettings_ACU();
    return { ok: true, message: `已导入备份（更新 ${changed.length} 项配置）。` };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }
}

export async function runRecoveryCheck(): Promise<{ ok: boolean; summary: string }> {
  try {
    const [diagnostics, recovery] = await Promise.all([
      scanV2IsolationDiagnostics_ACU(),
      prepareV2Recovery_ACU(),
    ]);
    return {
      ok: true,
      summary: `隔离诊断项：${diagnostics.length}；恢复检查摘要：${JSON.stringify(recovery, null, 2)}`,
    };
  } catch (error) {
    return { ok: false, summary: error instanceof Error ? error.message : String(error) };
  }
}

export async function purgeCurrentChatDb(): Promise<{ ok: boolean; message: string }> {
  try {
    const res = await purgeCurrentChatDatabaseState_ACU();
    return {
      ok: (res as any)?.ok !== false,
      message: (res as any)?.ok === false ? ((res as any)?.error || '清空失败。') : '已清空当前聊天的数据库状态。',
    };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }
}

export function readDiagnosticsSummary(levelFilter: 'all' | 'error' | 'warn' | 'info' = 'all'): {
  errorCount: number;
  warnCount: number;
  recent: Array<{ level: string; tag: string; message: string; time: string }>;
  apiCalls: Array<{ id: number; status: string; source: string; model: string; durationMs?: number }>;
  storage: { mode: string; health: string };
} {
  const counts = getLogCountsByLevel_ACU();
  const raw: LogEntry[] = getRecentLogs_ACU(80).reverse();
  const filtered = levelFilter === 'all' ? raw : raw.filter((e) => e.level === levelFilter);
  const apiCalls = (() => {
    try {
      return getAllApiCallLogs_ACU().slice(-20).reverse().map((item) => ({
        id: item.id,
        status: String(item.status || ''),
        source: String(item.source || ''),
        model: String(item.model || ''),
        durationMs: item.durationMs,
      }));
    } catch {
      return [];
    }
  })();
  return {
    errorCount: counts.error || 0,
    warnCount: counts.warn || 0,
    recent: filtered.map((e) => ({
      level: e.level,
      tag: e.tag,
      message: maskSensitiveText_ACU(e.message),
      time: new Date(e.timestamp).toLocaleTimeString(),
    })),
    apiCalls,
    storage: readStorageDiagnostics(),
  };
}

export function clearFrontendLogs(): void {
  clearLogs('frontend-diagnostics');
}

export function clearFrontendApiCallLogs(): void {
  try { clearApiCallLogs_ACU(); } catch { /* ignore */ }
}

export function setFrontendWarnLog(enabled: boolean): void {
  setWarnLogEnabledByDevOption_ACU(enabled);
}

export function readDebugLogFlag(): boolean {
  return isDebugLogEnabled();
}

export function setFrontendDebugLog(enabled: boolean): void {
  setDebugLogEnabled(enabled);
}

export function exportSanitizedDiagnostics(): string {
  const info = readDiagnosticsSummary('all');
  return JSON.stringify({
    exportedAt: new Date().toISOString(),
    errorCount: info.errorCount,
    warnCount: info.warnCount,
    storage: info.storage,
    logs: info.recent,
    apiCalls: info.apiCalls,
  }, null, 2);
}

export function readSupportSettings(): SupportAssistantSettings_ACU {
  return normalizeSupportAssistantSettings_ACU(settings_ACU.supportAssistantSettings);
}

export function saveSupportSettings(patch: Partial<SupportAssistantSettings_ACU>): void {
  const next = normalizeSupportAssistantSettings_ACU({ ...readSupportSettings(), ...patch });
  settings_ACU.supportAssistantSettings = next;
  saveSettings_ACU();
}

export async function askFrontendSupport(question: string, uiModeLabel: string): Promise<{ ok: boolean; answer: string }> {
  try {
    const res = await askSupportAssistant_ACU({
      question,
      history: [],
      settings: readSupportSettings(),
      uiModeLabel,
    });
    return { ok: true, answer: res.reply };
  } catch (error) {
    return { ok: false, answer: error instanceof Error ? error.message : String(error) };
  }
}
