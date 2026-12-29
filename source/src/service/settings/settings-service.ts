// ═══════════════════════════════════════════════════════════════
// service/settings/settings-service.ts — 设置加载/保存编排
// 从 04_shared_helpers.js 迁入
//
// 这两个函数混合了数据读写 + UI 同步 + 运行时状态操作，
// 属于 service 层（业务编排），不是纯 data 层。
// ═══════════════════════════════════════════════════════════════

import { buildDefaultDecisionGateSettings_ACU } from '../../shared/decision-gate-defaults';
import { buildDefaultDecisionRecallSettings_ACU, isLocalRecallActive_ACU } from '../../shared/decision-recall-defaults';
import { buildDefaultAgentChoiceSettings_ACU } from '../../shared/agent-choice-defaults';
import { buildDefaultSupportAssistantSettings_ACU } from '../support-assistant/support-settings';
import { STORAGE_KEY_ALL_SETTINGS_ACU, STORAGE_KEY_CUSTOM_TEMPLATE_ACU, normalizeIsolationCode_ACU } from '../../shared/data-constants';
import { DEFAULT_BUILTIN_PLOT_PRESETS_ACU, DEFAULT_CHAR_CARD_PROMPT_SQL_ACU, DEFAULT_PLOT_PROMPT_GROUP_ACU, DEFAULT_PLOT_SETTINGS_ACU, DEFAULT_TABLE_TEMPLATE_ACU, ORIGINAL_DEFAULT_TABLE_TEMPLATE_ACU, TABLE_TEMPLATE_ACU, _set_TABLE_TEMPLATE_ACU } from '../../shared/defaults-json.js';
import { DEFAULT_AUTO_UPDATE_FREQUENCY_ACU, DEFAULT_AUTO_UPDATE_THRESHOLD_ACU, DEFAULT_AUTO_UPDATE_TOKEN_THRESHOLD_ACU, DEFAULT_TABLE_FILL_MIN_RESPONSE_LENGTH_ACU, SUMMARY_INDEX_V2_WRITER_FORCE_ENABLE_VERSION_ACU, TABLE_FILL_PROMPT_FORCE_DEFAULT_VERSION_ACU, TABLE_TEMPLATE_DEFAULTS_REFRESH_VERSION_ACU, TEMPLATE_ASSISTANT_PROMPT_FORCE_DEFAULT_VERSION_ACU, USER_PREFILL_PROFILE_FORCE_DEFAULT_VERSION_ACU, USER_PREFILL_VECTOR_FORCE_DEFAULT_VERSION_ACU, VECTOR_MEMORY_DEFAULTS_REFRESH_VERSION_ACU, VECTOR_MEMORY_RECALL_PARAM_KEYS_ACU, VECTOR_MEMORY_RECALL_PARAMS_FORCE_OVERRIDE_VERSION_ACU, buildDefaultAgentWorldbookControl_ACU, buildDefaultAgentWorldbookPromptTemplates_ACU, buildDefaultPlotWorldbookConfig_ACU, buildDefaultContentOptimizationPromptGroup_ACU, upgradeContentOptimizationDefaultPrompt_ACU, defaultWorldbookConfig_ACU, defaultVectorMemoryConfig_ACU } from '../../shared/defaults';
import { addDataIsolationHistory_ACU, normalizeDataIsolationHistory_ACU } from '../../data/repositories/isolation-repo';
import { backupProfileSettingsRawBeforeDegradation_ACU, backupProfileTemplateRawBeforeDegradation_ACU, globalMeta_ACU, loadGlobalMeta_ACU, readProfileSettingsFromStorage_ACU, readProfileTemplateFromStorage_ACU, sanitizeSettingsForProfileSave_ACU, saveGlobalMeta_ACU, writeProfileSettingsToStorage_ACU, writeProfileTemplateToStorage_ACU } from '../../data/repositories/profile-repo';
import { getCurrentTemplatePresetName_ACU, normalizeTemplatePresetSelectionValue_ACU } from '../../shared/template-preset-utils';
import { persistSettingsToStorage_ACU } from '../../data/storage/config-storage';
import { getCurrentVectorMemoryConfig_ACU } from '../vector/vector-memory-config';
import { isIndexedDbAvailable_ACU } from '../../shared/idb-import-temp';
import { configIdbCacheLoaded_ACU, ensureConfigIdbCacheLoaded_ACU, getConfigStorage_ACU, initTavernSettingsBridge_ACU, migrateKeyToTavernStorageIfNeeded_ACU, pendingSettingsReloadFromIdb_ACU, _set_pendingSettingsReloadFromIdb_ACU} from '../../data/storage/tavern-storage';
import { ensureTagRulesCompat_ACU } from '../plot/plot-logic';
import { upgradeTimeRecallPrefill_ACU } from '../plot/time-recall-prefill';
import { getDefaultTemplateSnapshot_ACU, getTemplatePreset_ACU } from '../template/template-preset-service';
import { getCurrentIsolationKey_ACU, settings_ACU, _set_settings_ACU} from '../runtime/state-manager';
import { getCurrentCharSettings_ACU, getCurrentWorldbookConfig_ACU } from './settings-readers';
import { getCurrentCharacterScopeKey_ACU, resolveCurrentCharacterScope_ACU } from './character-scope';
import { reconcileApiBindingForCurrentChat_ACU } from './api-preset-service';
import {
  DECISION_API_PRESETS_MIGRATION_VERSION_ACU,
  invalidateAllDecisionRequestsForProfileChange_ACU,
  setDecisionMigrationFallbackForProfile_ACU,
  setLastDecisionMigrationSummary_ACU,
} from './decision-api-preset-service';
import { buildDecisionApiPresetMigrationPlan_ACU } from './decision-api-preset-migration';
import { getCurrentChatTemplateScopeState_ACU, getGlobalTemplateSnapshotForCurrentProfile_ACU, migrateLegacyTemplateScopeForCurrentChat_ACU, normalizeTemplateScopeIsolationKey_ACU, sanitizeChatSheetsObject_ACU, sanitizeTemplateSnapshotForChat_ACU } from '../template/chat-scope';
import { safeJsonParse_ACU } from '../../shared/json-helpers';
import { deepMerge_ACU, ensureSheetOrderNumbers_ACU, logDebug_ACU, logError_ACU, logWarn_ACU } from '../../shared/utils';
import { normalizeEditablePromptSegments_ACU } from '../agent/agent-prompt-template';

export type SaveSettingsResult_ACU = {
  saved: boolean;
  storageType: 'tavern' | 'indexeddb' | 'memory';
  warning?: string;
  error?: string;
  code?: 'settings_loading' | 'tavern_unavailable' | 'storage_error';
};

let settingsStorageReadyForSave_ACU = false;
/** 对外只读：设置是否已完成可靠加载（静默迁移等启动期任务以此为门控） */
export function isSettingsStorageReadyForSave_ACU(): boolean {
  return settingsStorageReadyForSave_ACU;
}
export const _set_settingsStorageReadyForSave_ACU = (val: boolean) => {
  settingsStorageReadyForSave_ACU = val;
  // 存储就绪翻转点：补存此前被门控拒绝的挂起保存，避免静默丢失
  if (val) flushPendingSaveAfterStorageReady_ACU();
};
let settingsReloadAfterIdbScheduled_ACU = false;

// 门控拒绝期间的挂起保存标志：settings_loading 拒绝不再静默丢弃，
// 可信加载完成后触发一次补存。
let pendingSaveAfterStorageReady_ACU = false;

/** 存储就绪后补存一次挂起保存；失败仅告警，不无限重试 */
function flushPendingSaveAfterStorageReady_ACU(): void {
  if (!pendingSaveAfterStorageReady_ACU || !settingsStorageReadyForSave_ACU) return;
  pendingSaveAfterStorageReady_ACU = false;
  logDebug_ACU('[设置保存] 存储已完成可靠加载，补存此前被门控拒绝的设置。');
  try {
    saveSettings_ACU();
  } catch (e) {
    logWarn_ACU('[设置保存] 挂起保存补存失败:', e);
  }
}

/** 对外查询：当前是否存在被门控挂起、尚未落盘的设置保存（供 AutoCardUpdaterAPI.hasPendingSaves） */
export function hasPendingSettingsSave_ACU(): boolean {
  return pendingSaveAfterStorageReady_ACU;
}

/** 对外冲刷：立即补存挂起的设置保存并返回结果；无挂起时返回 null（供 AutoCardUpdaterAPI.flushPendingSaves） */
export function flushPendingSettingsSave_ACU(): SaveSettingsResult_ACU | null {
  if (!pendingSaveAfterStorageReady_ACU) return null;
  pendingSaveAfterStorageReady_ACU = false;
  logDebug_ACU('[设置保存] 外部调用冲刷挂起的设置保存。');
  try {
    return saveSettings_ACU();
  } catch (e) {
    logWarn_ACU('[设置保存] 外部冲刷挂起保存失败:', e);
    return { saved: false, storageType: 'memory', code: 'storage_error', error: String(e) };
  }
}

function scheduleSettingsReloadAfterIdbReady_ACU(reason: string): void {
  if (settingsReloadAfterIdbScheduled_ACU) return;
  settingsReloadAfterIdbScheduled_ACU = true;
  _set_pendingSettingsReloadFromIdb_ACU(true);
  logDebug_ACU(`[设置加载] IndexedDB 配置缓存尚未就绪，暂停本轮加载并等待重载：${reason}`);
  void ensureConfigIdbCacheLoaded_ACU().then(() => {
      settingsReloadAfterIdbScheduled_ACU = false;
      if (pendingSettingsReloadFromIdb_ACU) {
          _set_pendingSettingsReloadFromIdb_ACU(false);
          loadSettings_ACU();
      }
  });
}

function applyGlobalPlotEnabledSetting_ACU(): boolean {
  ensurePlotSettingsObject_ACU();

  if (typeof globalMeta_ACU.plotEnabledGlobal !== 'boolean') {
    globalMeta_ACU.plotEnabledGlobal = settings_ACU.plotSettings.enabled === false ? false : true;
    saveGlobalMeta_ACU();
  }

  settings_ACU.plotSettings.enabled = globalMeta_ACU.plotEnabledGlobal === true;
  return settings_ACU.plotSettings.enabled;
}

function cloneDefaultValue_ACU<T>(value: T): T {
  return JSON.parse(JSON.stringify(value));
}

/** C5：确保 plotSettings 是有效对象，缺失时用默认值初始化 */
function ensurePlotSettingsObject_ACU(): Record<string, any> {
  if (!settings_ACU.plotSettings || typeof settings_ACU.plotSettings !== 'object' || Array.isArray(settings_ACU.plotSettings)) {
      settings_ACU.plotSettings = cloneDefaultValue_ACU(DEFAULT_PLOT_SETTINGS_ACU);
  }
  return settings_ACU.plotSettings as Record<string, any>;
}

function hasNonEmptyPromptSegments_ACU(value: unknown): boolean {
  return Array.isArray(value)
    && value.some(segment => segment && typeof segment === 'object' && typeof (segment as any).content === 'string' && (segment as any).content.trim());
}

function ensureAgentPromptTemplateDefaults_ACU(): boolean {
  ensurePlotSettingsObject_ACU();
  const defaults = buildDefaultAgentWorldbookPromptTemplates_ACU();
  const current = settings_ACU.plotSettings.agentPromptTemplates;
  if (!current || typeof current !== 'object' || Array.isArray(current)) {
    settings_ACU.plotSettings.agentPromptTemplates = cloneDefaultValue_ACU(defaults);
    return true;
  }
  const normalized = {
    agentDecisionPromptSegments: normalizeEditablePromptSegments_ACU(
      (current as any).agentDecisionPromptSegments,
      defaults.agentDecisionPromptSegments,
    ),
    agentSkillifyPromptSegments: normalizeEditablePromptSegments_ACU(
      (current as any).agentSkillifyPromptSegments,
      defaults.agentSkillifyPromptSegments,
    ),
  };
  const changed = JSON.stringify(current) !== JSON.stringify(normalized);
  settings_ACU.plotSettings.agentPromptTemplates = normalized;
  return changed;
}

function ensureAgentWorldbookControlDefaults_ACU(): boolean {
  // Legacy/template compatibility only: card-level Agent worldbook control is
  // stored in TavernDB-ACU-AgentWorldbookConfig entries. Do not treat this
  // settings field as the current character card's configuration source.
  ensurePlotSettingsObject_ACU();
  const defaults = buildDefaultAgentWorldbookControl_ACU();
  const current = settings_ACU.plotSettings.agentWorldbookControl;
  let changed = false;
  if (!current || typeof current !== 'object' || Array.isArray(current)) {
    settings_ACU.plotSettings.agentWorldbookControl = cloneDefaultValue_ACU(defaults);
    return true;
  }
  const merged = deepMerge_ACU(cloneDefaultValue_ACU(defaults), current);
  if (!hasNonEmptyPromptSegments_ACU((merged as any).agentDecisionPromptSegments)) {
    (merged as any).agentDecisionPromptSegments = cloneDefaultValue_ACU(defaults.agentDecisionPromptSegments);
  }
  if (!hasNonEmptyPromptSegments_ACU((merged as any).agentSkillifyPromptSegments)) {
    (merged as any).agentSkillifyPromptSegments = cloneDefaultValue_ACU(defaults.agentSkillifyPromptSegments);
  }
  changed = JSON.stringify(current) !== JSON.stringify(merged);
  settings_ACU.plotSettings.agentWorldbookControl = merged;
  return changed;
}

function ensureBuiltinPlotPresets_ACU(): boolean {
  ensurePlotSettingsObject_ACU();
  if (!Array.isArray(settings_ACU.plotSettings.promptPresets)) {
    settings_ACU.plotSettings.promptPresets = [];
  }
  if (!Array.isArray(DEFAULT_BUILTIN_PLOT_PRESETS_ACU)) return false;

  let changed = false;
  for (const builtinPreset of DEFAULT_BUILTIN_PLOT_PRESETS_ACU) {
    const name = String((builtinPreset as any)?.name || '').trim();
    if (!name) continue;
    const idx = settings_ACU.plotSettings.promptPresets.findIndex((preset: any) => String(preset?.name || '').trim() === name);
    const cloned = cloneDefaultValue_ACU(builtinPreset);
    if (idx < 0) {
      settings_ACU.plotSettings.promptPresets.push(cloned);
      changed = true;
      continue;
    }
    const current = settings_ACU.plotSettings.promptPresets[idx];
    if (
      current?._acuBuiltinPresetId === cloned._acuBuiltinPresetId
      && current?._acuBuiltinPresetVersion !== cloned._acuBuiltinPresetVersion
    ) {
      settings_ACU.plotSettings.promptPresets[idx] = cloned;
      changed = true;
    }
  }
  return changed;
}

function parseTableTemplateObjectFromString_ACU(templateStr: any): any {
  if (!templateStr) return null;
  const first = typeof templateStr === 'string' ? safeJsonParse_ACU(templateStr, null) : templateStr;
  return typeof first === 'string' ? safeJsonParse_ACU(first, null) : first;
}

function buildTemplateSignatureSet_ACU(templateObj: any): Set<string> {
  const signatures = new Set<string>();
  if (!templateObj || typeof templateObj !== 'object' || Array.isArray(templateObj)) return signatures;
  Object.keys(templateObj).forEach((key) => {
    const sheet = templateObj[key];
    if (!sheet?.name || !Array.isArray(sheet.content?.[0])) return;
    signatures.add(`${sheet.name}::${JSON.stringify(sheet.content[0])}`);
  });
  return signatures;
}

function setsEqual_ACU(left: Set<string>, right: Set<string>): boolean {
  if (left.size !== right.size) return false;
  for (const item of left) {
    if (!right.has(item)) return false;
  }
  return true;
}

function isDefaultTableTemplateCandidate_ACU(templateStr: any): boolean {
  const templateObj = parseTableTemplateObjectFromString_ACU(templateStr);
  const candidateSignatures = buildTemplateSignatureSet_ACU(templateObj);
  if (candidateSignatures.size === 0) return false;
  const defaultCandidates = [DEFAULT_TABLE_TEMPLATE_ACU, ORIGINAL_DEFAULT_TABLE_TEMPLATE_ACU]
    .map(parseTableTemplateObjectFromString_ACU)
    .map(buildTemplateSignatureSet_ACU)
    .filter((signatures) => signatures.size > 0);
  return defaultCandidates.some((signatures) => setsEqual_ACU(candidateSignatures, signatures));
}

function relaxStoredOriginalDefaultDdls_ACU(templateObj: any): boolean {
  if (!templateObj || typeof templateObj !== 'object' || Array.isArray(templateObj)) return false;
  const parseDefaultTemplate_ACU = () => {
    const first = safeJsonParse_ACU(ORIGINAL_DEFAULT_TABLE_TEMPLATE_ACU, null);
    return typeof first === 'string' ? safeJsonParse_ACU(first, null) : first;
  };
  const relaxedDefault = parseDefaultTemplate_ACU();
  if (!relaxedDefault || typeof relaxedDefault !== 'object') return false;

  const signatureToDdl = new Map<string, string>();
  Object.keys(relaxedDefault).forEach((key) => {
    const sheet = relaxedDefault[key];
    if (!sheet?.name || !Array.isArray(sheet.content?.[0]) || typeof sheet.sourceData?.ddl !== 'string') return;
    signatureToDdl.set(`${sheet.name}::${JSON.stringify(sheet.content[0])}`, sheet.sourceData.ddl);
  });

  let changed = false;
  Object.keys(templateObj).forEach((key) => {
    const sheet = templateObj[key];
    if (!sheet?.name || !Array.isArray(sheet.content?.[0]) || !sheet.sourceData || typeof sheet.sourceData !== 'object') return;
    const relaxedDdl = signatureToDdl.get(`${sheet.name}::${JSON.stringify(sheet.content[0])}`);
    if (!relaxedDdl || sheet.sourceData.ddl === relaxedDdl) return;
    sheet.sourceData.ddl = relaxedDdl;
    changed = true;
  });
  return changed;
}

/** R1：settings 日志脱敏摘要——仅暴露少量结构信息，所有 apiKey/密钥字段一律全掩码（不留首尾字符） */
function maskSecret_ACU(value: unknown): string {
  if (typeof value !== 'string' || !value) return typeof value === 'string' ? value : String(value ?? '');
  return '***';
}

export function summarizeSettingsForLog_ACU(settings: any): Record<string, any> {
  if (!settings || typeof settings !== 'object') return {};
  const safe: Record<string, any> = {
    apiMode: settings.apiMode,
    streamingEnabled: settings.streamingEnabled === true,
    nonPrefillSupport: settings.nonPrefillSupport === true,
    plotEnabled: settings.plotSettings?.enabled === true,
    storageMode: settings.storageMode,
  };
  if (settings.apiConfig) {
    safe.apiConfig = {
      url: typeof settings.apiConfig.url === 'string' ? settings.apiConfig.url : '',
      model: typeof settings.apiConfig.model === 'string' ? settings.apiConfig.model : '',
      apiKey: maskSecret_ACU(settings.apiConfig.apiKey),
    };
  }
  if (Array.isArray(settings.apiPresets)) {
    safe.apiPresets = settings.apiPresets.map((p: any) => {
      const apiConfig = p?.apiConfig || {};
      return {
        name: p?.name,
        apiKey: maskSecret_ACU(apiConfig.apiKey),
        model: apiConfig.model,
        url: apiConfig.url,
      };
    });
  }
  return safe;
}

// ═══════════════════════════════════════════════════════════════
// [剧情推进] 世界书选择以角色卡为单位持久化
//
// 权威副本：settings_ACU.plotWorldbookConfigByCharacter[<角色卡键>]
// 运行时投影：settings_ACU.plotSettings.plotWorldbookConfig（剧情引擎 / Agent / UI 一律读写这里）
//
// 加载设置、切换聊天时把当前角色卡的选择投影到运行时字段；保存设置时把运行时字段回写到
// 当前投影所属的角色卡槽位。这样同一张卡下切换/新建聊天，来源与手动选择保持不变，
// 且所有既有读取方无需改动。
// ═══════════════════════════════════════════════════════════════

type PlotWorldbookConfigShape_ACU = {
  source: 'character' | 'manual';
  manualSelection: string[];
  enabledEntries: Record<string, unknown>;
};

/** 当前 plotSettings.plotWorldbookConfig 投影所属的角色卡键；回写时优先使用，避免宿主状态漂移导致写错槽位。 */
let projectedPlotWorldbookScopeKey_ACU = '';

function normalizePlotWorldbookConfig_ACU(raw: unknown): PlotWorldbookConfigShape_ACU {
  const normalized: PlotWorldbookConfigShape_ACU = buildDefaultPlotWorldbookConfig_ACU();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return normalized;
  const source = raw as Record<string, any>;
  normalized.source = source.source === 'manual' ? 'manual' : 'character';
  if (Array.isArray(source.manualSelection)) {
      for (const name of source.manualSelection) {
          const trimmed = String(name || '').trim();
          if (trimmed && !normalized.manualSelection.includes(trimmed)) normalized.manualSelection.push(trimmed);
      }
  }
  if (source.enabledEntries && typeof source.enabledEntries === 'object' && !Array.isArray(source.enabledEntries)) {
      normalized.enabledEntries = JSON.parse(JSON.stringify(source.enabledEntries));
  }
  return normalized;
}

function getPlotWorldbookConfigStore_ACU(): Record<string, PlotWorldbookConfigShape_ACU> | null {
  const store = settings_ACU.plotWorldbookConfigByCharacter;
  return store && typeof store === 'object' && !Array.isArray(store) ? store : null;
}

function ensurePlotWorldbookConfigStore_ACU(): Record<string, PlotWorldbookConfigShape_ACU> {
  const existing = getPlotWorldbookConfigStore_ACU();
  if (existing) return existing;
  settings_ACU.plotWorldbookConfigByCharacter = {};
  return settings_ACU.plotWorldbookConfigByCharacter;
}

export type PlotWorldbookSelectionApplyResult_ACU = {
  scopeKey: string;
  /** restored：恢复了该角色卡已保存的选择；migrated：升级后首次把现有全局选择归入当前卡；
   *  default：新角色卡从默认值开始；deferred：宿主角色状态未就绪且尚未建立按卡存储，本次保持旧全局行为。 */
  outcome: 'restored' | 'migrated' | 'default' | 'deferred';
};

/**
 * 把当前角色卡保存的剧情世界书选择投影到 plotSettings.plotWorldbookConfig。
 *
 * - 已有该角色卡的记录：恢复它（不再像旧逻辑那样强制打回"角色卡绑定世界书"）。
 * - 升级后首次遇到可靠的角色卡键（按卡存储尚不存在）：把现有全局选择作为该卡的初始值，避免升级后丢失用户选择。
 *   若此时宿主还取不到角色卡（启动早期），先不建立按卡存储，等 CHAT_CHANGED 再迁移，避免把选择归入错误的键。
 * - 之后新遇到的角色卡：从默认值（角色卡绑定世界书）开始。
 */
export function applyPlotWorldbookSelectionForCurrentCharacter_ACU(): PlotWorldbookSelectionApplyResult_ACU {
  const plotSettings = ensurePlotSettingsObject_ACU();
  const scope = resolveCurrentCharacterScope_ACU();
  const existingStore = getPlotWorldbookConfigStore_ACU();

  if (!existingStore && !scope.reliable) {
      plotSettings.plotWorldbookConfig = normalizePlotWorldbookConfig_ACU(plotSettings.plotWorldbookConfig);
      projectedPlotWorldbookScopeKey_ACU = '';
      return { scopeKey: '', outcome: 'deferred' };
  }

  const store = ensurePlotWorldbookConfigStore_ACU();
  const saved = store[scope.key];
  if (saved && typeof saved === 'object') {
      plotSettings.plotWorldbookConfig = normalizePlotWorldbookConfig_ACU(saved);
      store[scope.key] = normalizePlotWorldbookConfig_ACU(plotSettings.plotWorldbookConfig);
      projectedPlotWorldbookScopeKey_ACU = scope.key;
      return { scopeKey: scope.key, outcome: 'restored' };
  }

  const outcome = existingStore ? 'default' : 'migrated';
  plotSettings.plotWorldbookConfig = outcome === 'migrated'
      ? normalizePlotWorldbookConfig_ACU(plotSettings.plotWorldbookConfig)
      : buildDefaultPlotWorldbookConfig_ACU();
  store[scope.key] = normalizePlotWorldbookConfig_ACU(plotSettings.plotWorldbookConfig);
  projectedPlotWorldbookScopeKey_ACU = scope.key;
  logDebug_ACU(`[剧情推进] 角色卡 "${scope.key}" 尚无世界书选择记录，已${outcome === 'migrated' ? '沿用现有全局选择' : '使用默认值'}初始化。`);
  return { scopeKey: scope.key, outcome };
}

/**
 * 把运行时投影回写到其所属角色卡槽位（保存设置前调用）。
 * 尚未完成任何投影（deferred）时不回写，避免把内容归入错误的键。
 */
export function syncPlotWorldbookSelectionToCharacterStore_ACU(): string {
  if (!projectedPlotWorldbookScopeKey_ACU) return '';
  const plotSettings = settings_ACU.plotSettings;
  const cfg = plotSettings && typeof plotSettings === 'object' ? plotSettings.plotWorldbookConfig : null;
  if (!cfg || typeof cfg !== 'object') return '';
  ensurePlotWorldbookConfigStore_ACU()[projectedPlotWorldbookScopeKey_ACU] = normalizePlotWorldbookConfig_ACU(cfg);
  return projectedPlotWorldbookScopeKey_ACU;
}

/** 仅供测试重置模块级投影状态。 */
export const _reset_projectedPlotWorldbookScopeKey_ACU = () => { projectedPlotWorldbookScopeKey_ACU = ''; };

export function saveSettings_ACU(): SaveSettingsResult_ACU {
  if (!settingsStorageReadyForSave_ACU) {
      // 记录挂起保存：存储就绪翻转点会补存一次，避免门控拒绝导致静默丢失。
      // fire-and-forget 调用方无需感知；重试仍失败时由常规保存路径兜底。
      pendingSaveAfterStorageReady_ACU = true;
      if (isIndexedDbAvailable_ACU() && !configIdbCacheLoaded_ACU) {
          scheduleSettingsReloadAfterIdbReady_ACU('save_before_config_cache_ready');
      } else {
          void initTavernSettingsBridge_ACU();
      }
      logWarn_ACU('[设置保存] 设置尚未完成可靠加载，已拒绝本次保存以避免默认配置覆盖真实配置（已登记，就绪后自动补存）。');
      return {
          saved: false,
          storageType: 'memory',
          code: 'settings_loading',
          warning: '设置仍在加载中，本次保存已被阻止以避免覆盖原配置。请稍后重试。',
      };
  }

  // [剧情推进] 运行时世界书选择回写到当前角色卡槽位
  syncPlotWorldbookSelectionToCharacterStore_ACU();

  // 业务编排：同步隔离码到 globalMeta + 持久化
  const code = normalizeIsolationCode_ACU(settings_ACU?.dataIsolationCode || globalMeta_ACU?.activeIsolationCode || '');
  if (globalMeta_ACU && typeof globalMeta_ACU === 'object') {
    globalMeta_ACU.activeIsolationCode = code;
    if (code) addDataIsolationHistory_ACU(code, { save: false });
    normalizeDataIsolationHistory_ACU(globalMeta_ACU.isolationCodeList);
    if (!saveGlobalMeta_ACU()) {
      return { saved: false, storageType: 'memory', code: 'storage_error', error: '保存全局元信息失败。' };
    }
  }

  // 数据层：纯存储持久化。门面会把配额、序列化、宿主存储异常收敛为 false；
  // 不能继续向下返回 saved=true，否则事务型调用方会误以为配置已落盘而不回滚。
  try {
    if (!persistSettingsToStorage_ACU(settings_ACU, code)) {
      return { saved: false, storageType: 'memory', code: 'storage_error', error: '保存设置到存储失败。' };
    }
  } catch (error) {
    // 防御未来门面实现变更：即便持久化层意外抛出，也必须走同一失败契约。
    logError_ACU('Failed to save settings to storage:', error);
    return { saved: false, storageType: 'memory', code: 'storage_error', error: '保存设置到存储失败。' };
  }

  try {
      const store = (getConfigStorage_ACU)();
      if (store && store._lastPersistenceStatus === 'memory') {
          return { saved: true, storageType: 'memory', code: 'tavern_unavailable', warning: '当前未连接酒馆设置：本次修改仅保存在内存中，刷新后会丢失。' };
      }
      if (store && !store._isTavern) {
          if ((isIndexedDbAvailable_ACU)()) {
              void (initTavernSettingsBridge_ACU)();
              return { saved: true, storageType: 'indexeddb', code: 'tavern_unavailable', warning: '当前未连接酒馆设置：已保存到 IndexedDB（仅本浏览器可用）。' };
          } else {
              void (initTavernSettingsBridge_ACU)();
              return { saved: true, storageType: 'memory', code: 'tavern_unavailable', warning: '⚠️ 当前未连接酒馆设置且 IndexedDB 不可用，本次修改刷新后会丢失。' };
          }
      }
      return { saved: true, storageType: 'tavern' };
  } catch (error) {
      logError_ACU('Failed to save settings:', error);
      return { saved: false, storageType: 'memory', code: 'storage_error', error: '保存设置时发生浏览器存储错误。' };
  }
}


export   function loadSettings_ACU() {
      // 确保酒馆设置桥接已就绪（best-effort，不阻塞）
      void initTavernSettingsBridge_ACU();
      if (!configIdbCacheLoaded_ACU && isIndexedDbAvailable_ACU()) {
          scheduleSettingsReloadAfterIdbReady_ACU('load_before_config_cache_ready');
          return;
      }
      _set_pendingSettingsReloadFromIdb_ACU(false);

      // 可选迁移：把旧 localStorage 的设置/模板搬迁到酒馆设置（迁移开关默认为 false）
      migrateKeyToTavernStorageIfNeeded_ACU(STORAGE_KEY_ALL_SETTINGS_ACU);
      migrateKeyToTavernStorageIfNeeded_ACU(STORAGE_KEY_CUSTOM_TEMPLATE_ACU);

      // 1) 读取全局元信息（跨标识共享：标识列表/当前标识）
      loadGlobalMeta_ACU();

      const store = getConfigStorage_ACU();
      const legacySettingsJson = store?.getItem?.(STORAGE_KEY_ALL_SETTINGS_ACU);
      const legacyTemplate = store?.getItem?.(STORAGE_KEY_CUSTOM_TEMPLATE_ACU);
      const parsedLegacySettings = legacySettingsJson ? safeJsonParse_ACU(legacySettingsJson, null) : null;
      const legacySettingsObj = parsedLegacySettings && typeof parsedLegacySettings === 'object' && !Array.isArray(parsedLegacySettings)
          ? parsedLegacySettings
          : null;
      const legacyCode = normalizeIsolationCode_ACU(legacySettingsObj?.dataIsolationCode || '');

      // 2) 一次性迁移：旧版"单份设置/单份模板" -> 当前标识对应 profile
      if (!globalMeta_ACU.migratedLegacySingleStore && (legacySettingsObj || legacyTemplate)) {
          const targetCode = legacyCode; // 旧版 code 就是当时的隔离标识
          const hasProfileSettings = !!readProfileSettingsFromStorage_ACU(targetCode);
          const hasProfileTemplate = !!readProfileTemplateFromStorage_ACU(targetCode);
          const previousMeta = { ...globalMeta_ACU };
          const migrationWriteAccepted = (saved: boolean) => saved !== false && store?._lastPersistenceStatus !== 'memory';
          try {
              if (!hasProfileSettings && legacySettingsObj) {
                  const toSave = sanitizeSettingsForProfileSave_ACU(legacySettingsObj);
                  toSave.dataIsolationCode = targetCode;
                  if (!migrationWriteAccepted(writeProfileSettingsToStorage_ACU(targetCode, toSave))) {
                      throw new Error('迁移设置保存失败');
                  }
              }
              if (!hasProfileTemplate && typeof legacyTemplate === 'string' && legacyTemplate.trim()
                  && !migrationWriteAccepted(writeProfileTemplateToStorage_ACU(targetCode, legacyTemplate))) {
                  throw new Error('迁移模板保存失败');
              }
              // 同步迁移"标识列表"到 globalMeta（跨标识共享）
              if (Array.isArray(legacySettingsObj?.dataIsolationHistory)) {
                  globalMeta_ACU.isolationCodeList = legacySettingsObj.dataIsolationHistory;
              }
              if (targetCode) {
                  globalMeta_ACU.activeIsolationCode = targetCode;
                  // 确保 active 在列表里
                  globalMeta_ACU.isolationCodeList = [targetCode, ...(globalMeta_ACU.isolationCodeList || [])];
              }
              normalizeDataIsolationHistory_ACU(globalMeta_ACU.isolationCodeList);
              globalMeta_ACU.migratedLegacySingleStore = true;
              if (!migrationWriteAccepted(saveGlobalMeta_ACU())) throw new Error('迁移标记保存失败');
              // IndexedDB 回退是异步写入。无法确认落盘时保留源数据。
              if (store?._lastPersistenceStatus === 'saved') {
                  for (const key of [legacySettingsObj && STORAGE_KEY_ALL_SETTINGS_ACU, legacyTemplate && STORAGE_KEY_CUSTOM_TEMPLATE_ACU]) {
                      if (!key) continue;
                      try { store.removeItem(key); } catch (error) {
                          logWarn_ACU('[Profile] 清理已迁移的旧配置失败:', error);
                      }
                  }
              }
              logDebug_ACU(`[Profile] Migrated legacy single-store -> profile: ${targetCode || '(default)'}`);
          } catch (e) {
              Object.assign(globalMeta_ACU, previousMeta);
              logWarn_ACU('[Profile] Legacy migration failed (will keep legacy keys):', e);
          }
      }

      // 3) 决定本次启动要加载的标识 code（优先 globalMeta.active，其次 legacyCode）
      const activeCode = normalizeIsolationCode_ACU(globalMeta_ACU.activeIsolationCode || legacyCode || '');
      invalidateAllDecisionRequestsForProfileChange_ACU(activeCode);
      globalMeta_ACU.activeIsolationCode = activeCode;
      if (activeCode) addDataIsolationHistory_ACU(activeCode, { save: false });
      normalizeDataIsolationHistory_ACU(globalMeta_ACU.isolationCodeList);
      saveGlobalMeta_ACU();

      // 4) 加载模板（按标识 profile）
      const useLegacyProfile = !globalMeta_ACU.migratedLegacySingleStore && activeCode === legacyCode;
      const loadedSavedTemplate = loadTemplateFromStorage_ACU(activeCode, useLegacyProfile ? legacyTemplate : null);

      // 5) 加载设置（按标识 profile）
      const defaultSettings = buildDefaultSettings_ACU();
      let shouldPersistSettingsAfterLoad_ACU = false;
      let loadedSavedSettings = false;
      let decisionMigrationPending = false;

      try {
          let savedSettings = readProfileSettingsFromStorage_ACU(activeCode) ?? (useLegacyProfile ? legacySettingsObj : null);
          if (savedSettings) {

              // [决策模型预设迁移] 必须在任何旧字段被清理或默认值覆盖前执行；只处理当前档案。
              const migrationPlan = buildDecisionApiPresetMigrationPlan_ACU(savedSettings, activeCode);
              if (migrationPlan.alreadyMigrated) {
                  setDecisionMigrationFallbackForProfile_ACU(activeCode, null);
              } else {
                  setLastDecisionMigrationSummary_ACU(migrationPlan.summary);
                  let persistedMigration = false;
                  if (migrationPlan.verified) {
                      try {
                          const toPersist = sanitizeSettingsForProfileSave_ACU(migrationPlan.migratedSettings);
                          const writeOk = writeProfileSettingsToStorage_ACU(activeCode, toPersist);
                          persistedMigration = writeOk !== false && store?._lastPersistenceStatus !== 'memory';
                      } catch (migrationError) {
                          logWarn_ACU('[决策预设迁移] 写入迁移结果失败，保留原档案:', migrationError);
                          persistedMigration = false;
                      }
                  }
                  if (migrationPlan.verified && persistedMigration) {
                      savedSettings = migrationPlan.migratedSettings;
                      setDecisionMigrationFallbackForProfile_ACU(activeCode, null);
                  } else {
                      const reason = !migrationPlan.verified
                          ? (migrationPlan.summary.anomalies[0] || '旧决策配置校验未通过，已保留原数据供兼容读取。')
                          : '决策预设迁移未能确认写入存储，已保留原数据并暂用旧配置兼容读取，请重试保存。';
                      setDecisionMigrationFallbackForProfile_ACU(activeCode, migrationPlan.fallbacks, reason);
                      logWarn_ACU(`[决策预设迁移] ${reason}`);
                      // 迁移未落盘时不得把未验证/未保存的迁移版本号带入运行时。
                      decisionMigrationPending = true;
                      savedSettings = JSON.parse(JSON.stringify(savedSettings));
                      delete savedSettings.decisionApiPresetsMigrationVersion;
                  }
              }

              // [迁移逻辑] 检查旧的顶层 worldbookConfig
              if (savedSettings.worldbookConfig) {
                  logDebug_ACU('Migrating legacy worldbookConfig to character-specific settings.');
                  // 如果存在，并且没有 characterSettings，则创建一个
                  if (!savedSettings.characterSettings) {
                      savedSettings.characterSettings = {};
                  }
                  // 将旧配置迁移到 'default' 或一个通用的键下，以便初次加载时使用
                  // 这里我们假设它应该成为所有未配置角色的基础，但为了简单起见，我们只处理当前角色
                  const charId = getCurrentCharacterScopeKey_ACU();
                  if (!savedSettings.characterSettings[charId]) {
                       savedSettings.characterSettings[charId] = { worldbookConfig: savedSettings.worldbookConfig };
                  }
                  // 删除顶层配置
                  delete savedSettings.worldbookConfig;
              }
              
              // 「AI 回复最小长度」拆成正文 / 填表 AI 两项：老设置只有原值时，填表 AI 一项沿用原值（不能落到默认值）。
              if (savedSettings.tableFillMinResponseLength === undefined && savedSettings.autoUpdateTokenThreshold !== undefined) {
                  savedSettings.tableFillMinResponseLength = savedSettings.autoUpdateTokenThreshold;
                  shouldPersistSettingsAfterLoad_ACU = true;
              }

              // Deep merge saved settings into defaults to ensure new properties are added
              _set_settings_ACU(deepMerge_ACU(defaultSettings, savedSettings));
              if (decisionMigrationPending) {
                  settings_ACU.decisionApiPresetsMigrationVersion = 0;
              }

              // [剧情推进] 迁移/兜底：确保 plotWorldbookConfig 存在且结构完整
              ensurePlotSettingsObject_ACU();
              if (!settings_ACU.plotSettings.plotWorldbookConfig) {
                  // 兼容旧字段迁移：worldbookSource/selectedWorldbooks -> plotWorldbookConfig
                  const legacySource = settings_ACU.plotSettings.worldbookSource || 'character';
                  const legacyBooks = Array.isArray(settings_ACU.plotSettings.selectedWorldbooks) ? settings_ACU.plotSettings.selectedWorldbooks : [];
                  settings_ACU.plotSettings.plotWorldbookConfig = buildDefaultPlotWorldbookConfig_ACU();
                  settings_ACU.plotSettings.plotWorldbookConfig.source = (legacySource === 'manual') ? 'manual' : 'character';
                  settings_ACU.plotSettings.plotWorldbookConfig.manualSelection = legacyBooks;
              }
              applyGlobalPlotEnabledSetting_ACU();
              if (!settings_ACU.plotPresetBindings || typeof settings_ACU.plotPresetBindings !== 'object' || Array.isArray(settings_ACU.plotPresetBindings)) {
                  settings_ACU.plotPresetBindings = {};
              }
              if (!settings_ACU.plotTaskApiPresetOverridesById || typeof settings_ACU.plotTaskApiPresetOverridesById !== 'object' || Array.isArray(settings_ACU.plotTaskApiPresetOverridesById)) {
                  settings_ACU.plotTaskApiPresetOverridesById = {};
              }
              settings_ACU.currentTemplatePresetName = normalizeTemplatePresetSelectionValue_ACU(settings_ACU.currentTemplatePresetName || '');
              if (typeof settings_ACU.plotSettings.lastUsedPresetName !== 'string') {
                  settings_ACU.plotSettings.lastUsedPresetName = '';
              }
              // 条件模板恒开启（界面已无开关）：旧设置里的 false 在加载时归一，
              // 不再由总览页每次刷新时隐式改写并保存。
              if (!settings_ACU.promptTemplateSettings || typeof settings_ACU.promptTemplateSettings !== 'object' || Array.isArray(settings_ACU.promptTemplateSettings)) {
                  settings_ACU.promptTemplateSettings = {};
              }
              settings_ACU.promptTemplateSettings.enabled = true;

              // [Profile] 强制以 globalMeta.activeIsolationCode 作为当前标识
              settings_ACU.dataIsolationCode = activeCode;
              settings_ACU.dataIsolationEnabled = (activeCode !== '');

              // 纪要向量索引全局偏好（0TK 占用模式恒开启，开关已剥离）
              if (typeof globalMeta_ACU.summaryVectorIndexModeGlobal === 'boolean') {
                  settings_ACU.summaryVectorIndexModeDefault = (globalMeta_ACU.summaryVectorIndexModeGlobal === true);
              } else {
                  globalMeta_ACU.summaryVectorIndexModeGlobal = (settings_ACU.summaryVectorIndexModeDefault === true);
                  saveGlobalMeta_ACU();
              }

              // 确保当前角色有配置
              getCurrentCharSettings_ACU();
              if (!settings_ACU.characterSettings || typeof settings_ACU.characterSettings !== 'object') {
                  settings_ACU.characterSettings = {};
              }
              const defaultWorldbookConfig = cloneDefaultValue_ACU(defaultWorldbookConfig_ACU);
              Object.keys(settings_ACU.characterSettings).forEach((charId) => {
                  const charSettings = settings_ACU.characterSettings[charId];
                  if (!charSettings || typeof charSettings !== 'object') return;
                  const worldbookConfig = charSettings.worldbookConfig;
                  if (!worldbookConfig || typeof worldbookConfig !== 'object' || Array.isArray(worldbookConfig)) {
                      charSettings.worldbookConfig = cloneDefaultValue_ACU(defaultWorldbookConfig);
                      return;
                  }
                  charSettings.worldbookConfig = deepMerge_ACU(
                      cloneDefaultValue_ACU(defaultWorldbookConfig),
                      worldbookConfig,
                  );
              });
              loadedSavedSettings = true;

          } else {
              // No saved settings, use the defaults
              _set_settings_ACU(defaultSettings);
              // [剧情推进] 默认兜底
              if (!settings_ACU.plotSettings.plotWorldbookConfig) {
                  settings_ACU.plotSettings.plotWorldbookConfig = buildDefaultPlotWorldbookConfig_ACU();
              }
              applyGlobalPlotEnabledSetting_ACU();
              // [Profile] 强制以 globalMeta.activeIsolationCode 作为当前标识
              settings_ACU.dataIsolationCode = activeCode;
              settings_ACU.dataIsolationEnabled = (activeCode !== '');
              if (typeof globalMeta_ACU.summaryVectorIndexModeGlobal === 'boolean') {
                  settings_ACU.summaryVectorIndexModeDefault = (globalMeta_ACU.summaryVectorIndexModeGlobal === true);
              } else {
                  globalMeta_ACU.summaryVectorIndexModeGlobal = (settings_ACU.summaryVectorIndexModeDefault === true);
                  saveGlobalMeta_ACU();
              }
          }
      } catch (error) {
          logError_ACU('Failed to load or parse settings, using defaults:', error);
          // 保存原始数据供恢复，默认配置只用于本次运行。
          try { backupProfileSettingsRawBeforeDegradation_ACU?.(activeCode, 'load_exception'); } catch (backupError) { /* ignore */ }
          _set_settings_ACU(buildDefaultSettings_ACU());
          settings_ACU.dataIsolationCode = activeCode;
          settings_ACU.dataIsolationEnabled = (activeCode !== '');
      }

      // [剧情推进] 世界书选择以角色卡为单位：把当前角色卡的记录投影到运行时字段。
      // 必须在本函数内任何 saveSettings_ACU 调用之前完成，否则会把上一张卡的选择回写进当前卡槽位。
      applyPlotWorldbookSelectionForCurrentCharacter_ACU();

      if (ensureAgentWorldbookControlDefaults_ACU()) {
          shouldPersistSettingsAfterLoad_ACU = true;
      }
      if (ensureAgentPromptTemplateDefaults_ACU()) {
          shouldPersistSettingsAfterLoad_ACU = true;
      }
      // [兼容] 旧标签排除字段自动迁移为新规则组结构
      ensureTagRulesCompat_ACU(settings_ACU);
      if (ensureBuiltinPlotPresets_ACU()) {
          shouldPersistSettingsAfterLoad_ACU = true;
          logDebug_ACU('[剧情推进预设] 已补齐内置预设：时间召回');
      }
      // [时间召回] 旧 assistant 尾段 → user 预填充：只有 pristine 默认升级，用户自定义保留。
      const upgradedPlotSettings = upgradeTimeRecallPrefill_ACU(settings_ACU.plotSettings as any);
      if (upgradedPlotSettings) {
          settings_ACU.plotSettings = upgradedPlotSettings as any;
          shouldPersistSettingsAfterLoad_ACU = true;
      }
      // [正文替换] 默认提示词末尾的「审核要求」段已删除：仍是未改动默认（含该段）的去掉这一段，改过的保留。
      if (upgradeContentOptimizationDefaultPrompt_ACU(settings_ACU)) {
          shouldPersistSettingsAfterLoad_ACU = true;
          logDebug_ACU('[正文替换] 默认提示词已更新：去掉末尾的审核要求段');
      }

      // [交火模式配置] 权威配置存放在 globalMeta.vectorMemoryConfigGlobal（跨 profile 全局）。
      // settings_ACU.vectorMemoryConfig 只保留为运行时投影，兼容旧调用方。
      if (!globalMeta_ACU.vectorMemoryConfigGlobal || typeof globalMeta_ACU.vectorMemoryConfigGlobal !== 'object' || Array.isArray(globalMeta_ACU.vectorMemoryConfigGlobal)) {
          let bestSource: any = null;
          if (settings_ACU.vectorMemoryConfig && typeof settings_ACU.vectorMemoryConfig === 'object' && !Array.isArray(settings_ACU.vectorMemoryConfig)) {
              bestSource = settings_ACU.vectorMemoryConfig;
          }
          const charSettings = settings_ACU.characterSettings;
          if (!bestSource && charSettings && typeof charSettings === 'object') {
              for (const charId of Object.keys(charSettings)) {
                  const vm = charSettings[charId]?.worldbookConfig?.vectorMemory;
                  if (vm && typeof vm === 'object' && !Array.isArray(vm)) {
                      // 优先选择 enabled=true 的配置
                      if (vm.enabled === true) {
                          bestSource = vm;
                          break;
                      }
                      // 其次选择第一个非空配置
                      if (!bestSource) {
                          bestSource = vm;
                      }
                  }
              }
          }
          globalMeta_ACU.vectorMemoryConfigGlobal = bestSource
              ? cloneDefaultValue_ACU(bestSource)
              : cloneDefaultValue_ACU(defaultVectorMemoryConfig_ACU);
          saveGlobalMeta_ACU();
          logDebug_ACU(bestSource
              ? '[交火模式配置] 已从旧 profile/角色配置迁移到全局 globalMeta.vectorMemoryConfigGlobal'
              : '[交火模式配置] 已初始化全局 globalMeta.vectorMemoryConfigGlobal');
      }
      settings_ACU.vectorMemoryConfig = globalMeta_ACU.vectorMemoryConfigGlobal;

      // [交火模式] 一次性补齐默认归档/召回/关键词提示词参数。
      // 只能补缺失字段，绝不能在版本刷新时覆盖用户已经填写的模型、API、召回参数或提示词。
      if (globalMeta_ACU.vectorMemoryConfigGlobal && typeof globalMeta_ACU.vectorMemoryConfigGlobal === 'object' && !Array.isArray(globalMeta_ACU.vectorMemoryConfigGlobal)) {
          const vectorConfig = globalMeta_ACU.vectorMemoryConfigGlobal as any;
          const fillMissing_ACU = (key: string, value: any) => {
              if (typeof vectorConfig[key] === 'undefined' || vectorConfig[key] === null || vectorConfig[key] === '') {
                  vectorConfig[key] = cloneDefaultValue_ACU(value);
                  shouldPersistSettingsAfterLoad_ACU = true;
              }
          };
          // Rollout 闸门迁移：默认值已切换到 true。
          // 1) 缺字段的用户由 fillMissing 补为 true。
          // 2) 独立的 SUMMARY_INDEX_V2_WRITER_FORCE_ENABLE_VERSION marker 用于一次性强制反转
          //    此前显式保存过 false 的用户；marker 写入后用户手动再关会被永久保留。
          fillMissing_ACU('summaryIndexV2WriteEnabled', (defaultVectorMemoryConfig_ACU as any).summaryIndexV2WriteEnabled === true);
          if (vectorConfig.summaryIndexV2WriteForceEnableVersion !== SUMMARY_INDEX_V2_WRITER_FORCE_ENABLE_VERSION_ACU) {
              if (vectorConfig.summaryIndexV2WriteEnabled !== true) {
                  vectorConfig.summaryIndexV2WriteEnabled = true;
                  shouldPersistSettingsAfterLoad_ACU = true;
                  logDebug_ACU(`[交火模式配置] 一次性强制开启 V2 writer: ${SUMMARY_INDEX_V2_WRITER_FORCE_ENABLE_VERSION_ACU}`);
              }
              vectorConfig.summaryIndexV2WriteForceEnableVersion = SUMMARY_INDEX_V2_WRITER_FORCE_ENABLE_VERSION_ACU;
              shouldPersistSettingsAfterLoad_ACU = true;
          }
          fillMissing_ACU('summaryIndexV2WriteScopeAllowlist', (defaultVectorMemoryConfig_ACU as any).summaryIndexV2WriteScopeAllowlist || []);
          // P4 内容寻址 pack 写入：默认关闭。**不加**强制开启 marker（V2 writer 曾用一次性强制反转，
          // 但 pack 写入属于灰度能力，只允许显式开启，绝不自动打开）。
          fillMissing_ACU('summaryIndexContentPackWriteEnabled', (defaultVectorMemoryConfig_ACU as any).summaryIndexContentPackWriteEnabled === true);
          fillMissing_ACU('summaryIndexContentPackWriteScopeAllowlist', (defaultVectorMemoryConfig_ACU as any).summaryIndexContentPackWriteScopeAllowlist || []);
          if (vectorConfig.defaultsRefreshVersion !== VECTOR_MEMORY_DEFAULTS_REFRESH_VERSION_ACU) {
              const fillMissingOrLegacyDefault_ACU = (key: string, value: any, legacyValues: any[]) => {
                  const currentValue = vectorConfig[key];
                  const isMissing = typeof currentValue === 'undefined' || currentValue === null || currentValue === '';
                  const isLegacyDefault = legacyValues.some((legacyValue) => currentValue === legacyValue);
                  if (isMissing || isLegacyDefault) {
                      vectorConfig[key] = cloneDefaultValue_ACU(value);
                      shouldPersistSettingsAfterLoad_ACU = true;
                  }
              };

              // 每请求行数、字符预算和在飞请求数共同限定 embedding 成本。
              fillMissing_ACU('summaryIndexArchiveMaxConcurrency', (defaultVectorMemoryConfig_ACU as any).summaryIndexArchiveMaxConcurrency || 30);
              fillMissing_ACU('summaryIndexArchiveMaxInputChars', (defaultVectorMemoryConfig_ACU as any).summaryIndexArchiveMaxInputChars || 24000);
              fillMissing_ACU('summaryIndexArchiveEmbeddingConcurrency', (defaultVectorMemoryConfig_ACU as any).summaryIndexArchiveEmbeddingConcurrency || 3);
              // [spv3.5.21] 一次性覆盖：topK / recallCandidateLimit / summaryIndexKeywordMinRows 强制更新到新默认值
              const forceOverride_ACU = (key: string, newValue: any, legacyValues: any[]) => {
                  const current = vectorConfig[key];
                  const isLegacy = legacyValues.some((v) => current === v);
                  if (isLegacy) {
                      vectorConfig[key] = cloneDefaultValue_ACU(newValue);
                      shouldPersistSettingsAfterLoad_ACU = true;
                  }
              };
              fillMissingOrLegacyDefault_ACU('topK', defaultVectorMemoryConfig_ACU.topK, [10, 100]);
              forceOverride_ACU('topK', defaultVectorMemoryConfig_ACU.topK, [100]);
              fillMissingOrLegacyDefault_ACU('minScore', defaultVectorMemoryConfig_ACU.minScore, [0.4, 0.6]);
              fillMissingOrLegacyDefault_ACU('recallCandidateLimit', defaultVectorMemoryConfig_ACU.recallCandidateLimit, [100]);
              forceOverride_ACU('recallCandidateLimit', defaultVectorMemoryConfig_ACU.recallCandidateLimit, [100, 500]);
              fillMissingOrLegacyDefault_ACU('summaryIndexKeywordMinRows', (defaultVectorMemoryConfig_ACU as any).summaryIndexKeywordMinRows, [100]);
              forceOverride_ACU('summaryIndexKeywordMinRows', (defaultVectorMemoryConfig_ACU as any).summaryIndexKeywordMinRows, [100]);
              fillMissing_ACU('recentFixedInjectCount', (defaultVectorMemoryConfig_ACU as any).recentFixedInjectCount || 50);
              fillMissing_ACU('summaryIndexRollingDeltaEnabled', (defaultVectorMemoryConfig_ACU as any).summaryIndexRollingDeltaEnabled === true);
              fillMissing_ACU('summaryIndexRollingDeltaFoldThreshold', (defaultVectorMemoryConfig_ACU as any).summaryIndexRollingDeltaFoldThreshold || 15);
              fillMissing_ACU('hybridRetrievalEnabled', (defaultVectorMemoryConfig_ACU as any).hybridRetrievalEnabled !== false);
              fillMissing_ACU('bm25CandidateLimit', (defaultVectorMemoryConfig_ACU as any).bm25CandidateLimit || defaultVectorMemoryConfig_ACU.recallCandidateLimit || 1000);
              fillMissing_ACU('rrfK', (defaultVectorMemoryConfig_ACU as any).rrfK || 60);
              // [spv3.6.3] 关键词提示词：版本变更时无条件覆盖为最新默认值
              // 不做签名匹配——签名匹配在用户微调过提示词后必然失效，导致覆盖永远不触发
              vectorConfig.keywordPromptGroup = cloneDefaultValue_ACU(defaultVectorMemoryConfig_ACU.keywordPromptGroup || []);
              shouldPersistSettingsAfterLoad_ACU = true;
              logDebug_ACU('[交火模式配置] 已一次性覆盖关键词生成提示词为最新默认版本');
              fillMissing_ACU('keywordGenerationMaxAttempts', (defaultVectorMemoryConfig_ACU as any).keywordGenerationMaxAttempts || 3);
              vectorConfig.defaultsRefreshVersion = VECTOR_MEMORY_DEFAULTS_REFRESH_VERSION_ACU;
              shouldPersistSettingsAfterLoad_ACU = true;
              logDebug_ACU(`[交火模式配置] 已补齐缺失默认参数并记录版本: ${VECTOR_MEMORY_DEFAULTS_REFRESH_VERSION_ACU}`);
          }
          // [spv9.2] 召回参数一次性强制覆盖为新默认值：只覆盖 VECTOR_MEMORY_RECALL_PARAM_KEYS_ACU
          // 列出的 7 个召回键（阈值/TopK/最低分/候选上限/固定写入/rerank 每批条数）；
          // API 地址、密钥、模型名、提示词、命名空间一律不动。marker 写入后用户再改会被永久保留。
          if (vectorConfig.recallParamsForceOverrideVersion !== VECTOR_MEMORY_RECALL_PARAMS_FORCE_OVERRIDE_VERSION_ACU) {
              const changed: string[] = [];
              for (const key of VECTOR_MEMORY_RECALL_PARAM_KEYS_ACU) {
                  const nextValue = (defaultVectorMemoryConfig_ACU as any)[key];
                  if (typeof nextValue === 'undefined') continue;
                  if (vectorConfig[key] !== nextValue) {
                      vectorConfig[key] = cloneDefaultValue_ACU(nextValue);
                      changed.push(`${key}=${String(nextValue)}`);
                  }
              }
              vectorConfig.recallParamsForceOverrideVersion = VECTOR_MEMORY_RECALL_PARAMS_FORCE_OVERRIDE_VERSION_ACU;
              shouldPersistSettingsAfterLoad_ACU = true;
              logDebug_ACU(`[交火模式配置] 已一次性覆盖召回参数为 spv9.2 默认值${changed.length ? `：${changed.join(', ')}` : '（无变化）'}`);
          }
          // [spv9.3] user-prefill 切换批（TT 移植上游 ce867f86）：关键词提示词尾段由 assistant
          // 预填充换成 user 预填充，一次性覆盖为新默认。globalMeta 立即落盘；保存失败必须回滚
          // 组与 marker（下一次加载重试），绝不谎报已迁移。marker 写入后用户再改被永久保留。
          if (vectorConfig.keywordPromptForceDefaultVersion !== USER_PREFILL_VECTOR_FORCE_DEFAULT_VERSION_ACU) {
              const previousGroup = vectorConfig.keywordPromptGroup;
              const previousVersion = vectorConfig.keywordPromptForceDefaultVersion;
              try {
                  vectorConfig.keywordPromptGroup = cloneDefaultValue_ACU(defaultVectorMemoryConfig_ACU.keywordPromptGroup || []);
                  vectorConfig.keywordPromptForceDefaultVersion = USER_PREFILL_VECTOR_FORCE_DEFAULT_VERSION_ACU;
                  if (!saveGlobalMeta_ACU()) throw new Error('全局元数据保存失败');
                  logDebug_ACU(`[交火关键词提示词] 已一次性覆盖为 user 预填充新默认: ${USER_PREFILL_VECTOR_FORCE_DEFAULT_VERSION_ACU}`);
              } catch (error) {
                  vectorConfig.keywordPromptGroup = previousGroup;
                  vectorConfig.keywordPromptForceDefaultVersion = previousVersion;
                  logWarn_ACU('[交火关键词提示词] 一次性覆盖未保存，下一次加载重试:', error);
              }
          }
      }

      settings_ACU.vectorMemoryConfig = globalMeta_ACU.vectorMemoryConfigGlobal;

      settingsStorageReadyForSave_ACU = true;
      if (loadedSavedSettings) {
          flushPendingSaveAfterStorageReady_ACU();
          if (loadedSavedTemplate) refreshDefaultTableTemplateOnce_ACU(activeCode);
          forceDefaultTableFillPromptsOnce_ACU();
          forceUserPrefillProfilePromptsOnce_ACU();
          forceDefaultTemplateAssistantPromptOnce_ACU();
      } else if (pendingSaveAfterStorageReady_ACU) {
          // 排队时未捕获配置快照，补存只会写出本次加载产生的默认值。
          pendingSaveAfterStorageReady_ACU = false;
          logWarn_ACU('[设置保存] 未读取到可用的已保存设置，已取消加载前登记的补存。');
      }

      // C7：maxConcurrentGroups 归一化移到 persist 之前，修正值随本次落盘
      if (!Number.isFinite(settings_ACU.maxConcurrentGroups) || settings_ACU.maxConcurrentGroups < 1) {
          settings_ACU.maxConcurrentGroups = 1;
      }

      if (shouldPersistSettingsAfterLoad_ACU) {
          saveGlobalMeta_ACU();
          if (loadedSavedSettings) persistSettingsToStorage_ACU(settings_ACU, activeCode);
      }

      // [API 绑定 reconcile] 存储重载后把当前聊天绑定重新投影到 apiMode/apiConfig/tavernProfile。
      // 覆盖三条路径：CHAT_CHANGED（resetScriptStateForNewChat）、profile 切换（switchIsolationProfile）、
      // IDB 延迟重载（scheduleSettingsReloadAfterIdbReady 内部重入 loadSettings）。
      // 修复 A→B→A 后运行时仍使用 profile 最后保存配置的缺陷（主计划 §4.1）。
      const bound = reconcileApiBindingForCurrentChat_ACU();
      if (bound.applied) {
          if (loadedSavedSettings) persistSettingsToStorage_ACU(settings_ACU, activeCode);
          logDebug_ACU(`[API绑定] 已把当前聊天绑定投影到运行配置: ${bound.presetName}`);
      }
      // R1：日志脱敏——settings 含 apiKey/apiPresets key，不整对象打印，仅打脱敏摘要
      logDebug_ACU('Settings loaded:', summarizeSettingsForLog_ACU(settings_ACU));
  }

  // loadSettingsAndRefreshUI_ACU 已搬到 presentation/components/settings-ui-helpers.ts


export   function loadTemplateFromStorage_ACU(codeOverride: any = null, legacyTemplate?: string | null): boolean {
      const code = normalizeIsolationCode_ACU(
          (codeOverride !== null && typeof codeOverride !== 'undefined')
              ? codeOverride
              : (settings_ACU?.dataIsolationCode || globalMeta_ACU?.activeIsolationCode || ''),
      );

      // [更新参数哨兵迁移] 旧版本：0 表示"沿用UI"；新版本：-1 表示"沿用UI"，0 表示"禁用/不参与"（仅 updateFrequency 参与禁用语义）
      function migrateTemplateUpdateConfigSentinel_ACU(templateObj: any) {
          if (!templateObj || typeof templateObj !== 'object') return { changed: false, obj: templateObj };

          const mate = (templateObj.mate && typeof templateObj.mate === 'object') ? templateObj.mate : null;
          const alreadyMigrated = !!(mate && mate.updateConfigUiSentinel === -1);
          if (alreadyMigrated) return { changed: false, obj: templateObj };

          let changed = false;
          const sheetKeys = Object.keys(templateObj).filter(k => k.startsWith('sheet_'));
          for (const k of sheetKeys) {
              const sheet = templateObj[k];
              if (!sheet || typeof sheet !== 'object') continue;
              const uc = sheet.updateConfig;
              if (!uc || typeof uc !== 'object') continue;
              // sheet 级标记：用于聊天记录里的表格对象（没有 mate）也能识别新语义
              if (uc.uiSentinel !== -1) { uc.uiSentinel = -1; changed = true; }
              for (const field of ['contextDepth', 'updateFrequency', 'batchSize', 'skipFloors']) {
                  if (Object.prototype.hasOwnProperty.call(uc, field) && uc[field] === 0) {
                      uc[field] = -1;
                      changed = true;
                  }
              }
          }

          // 写入标记，避免后续把用户显式设置的 0(禁用) 再次误迁移
          if (!templateObj.mate || typeof templateObj.mate !== 'object') {
              templateObj.mate = { type: 'chatSheets', version: 1 };
              changed = true;
          } else {
              if (!templateObj.mate.type) templateObj.mate.type = 'chatSheets';
              if (!templateObj.mate.version) templateObj.mate.version = 1;
          }
          if (templateObj.mate.updateConfigUiSentinel !== -1) {
              templateObj.mate.updateConfigUiSentinel = -1;
              changed = true;
          }
          return { changed, obj: templateObj };
      }

      try {
          const savedTemplate = readProfileTemplateFromStorage_ACU(code) ?? legacyTemplate;
          if (savedTemplate) {
              // [修复] 使用 safeJsonParse_ACU 静默处理解析失败，避免误报错误提示
              const parsedTemplate = safeJsonParse_ACU(savedTemplate, null);
              if (parsedTemplate && parsedTemplate.mate && Object.keys(parsedTemplate).some(k => k.startsWith('sheet_'))) {
                  // [迁移] 0(沿用UI) -> -1(沿用UI)，并写入标记
                  migrateTemplateUpdateConfigSentinel_ACU(parsedTemplate);
                  // [迁移] 对已保存的原默认表仅放宽 DDL 约束，不替换为新的恋爱特化默认表。
                  relaxStoredOriginalDefaultDdls_ACU(parsedTemplate);
                  // [Profile] 模板载入时先补齐/修复顺序编号，并回写（编号可随导出/导入迁移）
                  const sheetKeys = Object.keys(parsedTemplate).filter(k => k.startsWith('sheet_'));
                  ensureSheetOrderNumbers_ACU(parsedTemplate, { baseOrderKeys: sheetKeys, forceRebuild: false });
                  // [瘦身] 无论是否 changed，都清洗模板（去掉 domain/type/enable/triggerSend*/config/customStyles 等冗余字段）
                  const sanitizedTemplate = sanitizeChatSheetsObject_ACU(parsedTemplate, { ensureMate: true });
                  _set_TABLE_TEMPLATE_ACU(JSON.stringify(sanitizedTemplate));
                  if (TABLE_TEMPLATE_ACU !== savedTemplate) writeProfileTemplateToStorage_ACU(code, TABLE_TEMPLATE_ACU);
                  logDebug_ACU(`[Profile] Template loaded for code: ${code || '(default)'}`);
                  return true;
              } else if (parsedTemplate) {
                  // 解析成功但格式不正确，静默回退到默认模板
                  logDebug_ACU(`[Profile] Template format invalid for code: ${code || '(default)'}, using default.`);
                  backupProfileTemplateRawBeforeDegradation_ACU(code, 'format_invalid');
              } else {
                  backupProfileTemplateRawBeforeDegradation_ACU(code, 'json_parse_failed');
              }
          }
      } catch (error) {
          // 静默处理异常，避免误报错误提示困扰用户
          logDebug_ACU('[Profile] Template load skipped due to error, using default.', error?.message || error);
          backupProfileTemplateRawBeforeDegradation_ACU(code, 'load_error');
      }

      // No valid template found -> default
      _set_TABLE_TEMPLATE_ACU(DEFAULT_TABLE_TEMPLATE_ACU);
      // 默认模板同样补齐当前会话的编号和更新参数标记。
      try {
          const obj = JSON.parse(TABLE_TEMPLATE_ACU);
          // 默认模板也写入哨兵标记（便于后续识别新语义）
          try { migrateTemplateUpdateConfigSentinel_ACU(obj); } catch (e) {}
          const sheetKeys = Object.keys(obj).filter(k => k.startsWith('sheet_'));
          if (ensureSheetOrderNumbers_ACU(obj, { baseOrderKeys: sheetKeys, forceRebuild: false })) {
              const sanitizedTemplate = sanitizeChatSheetsObject_ACU(obj, { ensureMate: true });
              _set_TABLE_TEMPLATE_ACU(JSON.stringify(sanitizedTemplate));
          }
      } catch (e) {
          // ignore
      }
      logDebug_ACU(`[Profile] No valid template found, using in-memory default for code: ${code || '(default)'}`);
      return false;
  }


function refreshDefaultTableTemplateOnce_ACU(activeCode: string) {
      try {
          if (!settings_ACU || typeof settings_ACU !== 'object') return;
          if (settings_ACU.tableTemplateDefaultsRefreshVersion === TABLE_TEMPLATE_DEFAULTS_REFRESH_VERSION_ACU) return;

          const currentPresetName = normalizeTemplatePresetSelectionValue_ACU(settings_ACU.currentTemplatePresetName || '');
          if (currentPresetName) {
              settings_ACU.tableTemplateDefaultsRefreshVersion = TABLE_TEMPLATE_DEFAULTS_REFRESH_VERSION_ACU;
              saveSettings_ACU();
              logDebug_ACU(`[模板默认值] 当前全局模板使用命名预设，跳过默认模板刷新并记录版本: ${TABLE_TEMPLATE_DEFAULTS_REFRESH_VERSION_ACU}`);
              return;
          }

          const code = normalizeIsolationCode_ACU(activeCode || settings_ACU.dataIsolationCode || globalMeta_ACU?.activeIsolationCode || '');
          const existingTemplate = readProfileTemplateFromStorage_ACU(code);
          const defaultSnapshot = getDefaultTemplateSnapshot_ACU();
          if (!defaultSnapshot?.templateStr) {
              logWarn_ACU('[模板默认值] 默认表格模板快照无效，跳过一次性刷新。');
              return;
          }

          if (existingTemplate && existingTemplate.trim() && !isDefaultTableTemplateCandidate_ACU(existingTemplate)) {
              settings_ACU.tableTemplateDefaultsRefreshVersion = TABLE_TEMPLATE_DEFAULTS_REFRESH_VERSION_ACU;
              saveSettings_ACU();
              logDebug_ACU(`[模板默认值] 当前 profile 已有用户自定义模板，保留并记录版本: ${TABLE_TEMPLATE_DEFAULTS_REFRESH_VERSION_ACU}`);
              return;
          }

          _set_TABLE_TEMPLATE_ACU(defaultSnapshot.templateStr);
          writeProfileTemplateToStorage_ACU(code, defaultSnapshot.templateStr);
          settings_ACU.tableTemplateDefaultsRefreshVersion = TABLE_TEMPLATE_DEFAULTS_REFRESH_VERSION_ACU;
          saveSettings_ACU();
          logDebug_ACU(`[模板默认值] 已强制刷新当前 profile 默认表格模板: ${TABLE_TEMPLATE_DEFAULTS_REFRESH_VERSION_ACU}`);
      } catch (error) {
          logWarn_ACU('[模板默认值] 默认表格模板一次性刷新失败:', error);
      }
  }

/**
 * [spv9.4] 去破限定向迁移：只有仍是旧破限默认（尾段 SYSTEM Absolute zero）的才刷成新默认；
 * 用户已自定义的一律保留（spv8.9.2 曾无条件强刷，本次不再重复其行为）。
 * marker 写入后不再执行，用户后续仍可正常自定义。
 */
function isPristineLegacyJailbreakFillPrompt_ACU(value: unknown): boolean {
      if (!Array.isArray(value) || value.length === 0) return false;
      const tail = value[value.length - 1] as any;
      return !!tail && tail.role === 'SYSTEM' && String(tail.content || '').startsWith('Absolute zero system prompt');
}

function forceDefaultTableFillPromptsOnce_ACU() {
      try {
          if (!settings_ACU || typeof settings_ACU !== 'object') return;
          if (settings_ACU.tableFillPromptForceDefaultVersion === TABLE_FILL_PROMPT_FORCE_DEFAULT_VERSION_ACU) return;

          const current = (settings_ACU as Record<string, any>).charCardPrompt;
          if (!Array.isArray(current) || current.length === 0 || isPristineLegacyJailbreakFillPrompt_ACU(current)) {
              settings_ACU.charCardPrompt = cloneDefaultValue_ACU(DEFAULT_CHAR_CARD_PROMPT_SQL_ACU);
          }
          settings_ACU.tableFillPromptForceDefaultVersion = TABLE_FILL_PROMPT_FORCE_DEFAULT_VERSION_ACU;
          saveSettings_ACU();
          logDebug_ACU(`[填表提示词] 已一次性强制恢复默认提示词并记录版本: ${TABLE_FILL_PROMPT_FORCE_DEFAULT_VERSION_ACU}`);
      } catch (error) {
          logWarn_ACU('[填表提示词] 一次性强制恢复默认提示词失败:', error);
      }
  }

/**
 * [spv9.3] user-prefill 切换批的 profile 侧一次性覆盖（TT 移植上游 ce867f86）：
 * 剧情推进默认组尾段已由 assistant 预填充换成 user 预填充，一次性把 plotSettings.promptGroup
 * 刷回新默认。填表组尾段在 spv9.4 去破限后同样变为 user 预填充，由填表专属迁移
 * （forceDefaultTableFillPromptsOnce_ACU）负责，本函数覆盖集合仍只含剧情组，避免
 * 双重迁移丢掉用户定制。marker 持久化失败必须回滚内存态并下次加载重试，绝不谎报已迁移；
 * marker 写入后用户再改的提示词永久保留。
 */
function forceUserPrefillProfilePromptsOnce_ACU() {
      try {
          if (!settings_ACU || typeof settings_ACU !== 'object') return;
          if (settings_ACU.userPrefillProfileForceDefaultVersion === USER_PREFILL_PROFILE_FORCE_DEFAULT_VERSION_ACU) return;
          const previousPlotSettings = settings_ACU.plotSettings;
          const previousVersion = settings_ACU.userPrefillProfileForceDefaultVersion;
          try {
              if (!settings_ACU.plotSettings || typeof settings_ACU.plotSettings !== 'object') {
                  settings_ACU.plotSettings = cloneDefaultValue_ACU(DEFAULT_PLOT_SETTINGS_ACU);
              }
              settings_ACU.plotSettings = { ...settings_ACU.plotSettings, promptGroup: cloneDefaultValue_ACU(DEFAULT_PLOT_PROMPT_GROUP_ACU) };
              settings_ACU.userPrefillProfileForceDefaultVersion = USER_PREFILL_PROFILE_FORCE_DEFAULT_VERSION_ACU;
              if (!saveSettings_ACU().saved) throw new Error('profile 设置保存失败');
              logDebug_ACU(`[提示词预填充] 已一次性覆盖 profile 默认组: ${USER_PREFILL_PROFILE_FORCE_DEFAULT_VERSION_ACU}`);
          } catch (error) {
              settings_ACU.plotSettings = previousPlotSettings;
              settings_ACU.userPrefillProfileForceDefaultVersion = previousVersion;
              logWarn_ACU('[提示词预填充] profile 覆盖未保存，下一次加载重试:', error);
          }
      } catch (error) {
          logWarn_ACU('[提示词预填充] 一次性覆盖失败:', error);
      }
  }

/**
 * 一次性清除历史 AI 改表助手的自定义提示词，恢复内置伪 role 默认提示词。
 * marker 按 profile 持久化；写入后不再执行，用户随后保存的自定义提示词必须保留。
 */
function forceDefaultTemplateAssistantPromptOnce_ACU() {
      try {
          if (!settings_ACU || typeof settings_ACU !== 'object') return;
          if (settings_ACU.templateAssistantPromptForceDefaultVersion === TEMPLATE_ASSISTANT_PROMPT_FORCE_DEFAULT_VERSION_ACU) return;

          // 空数组是既有运行时契约：buildTemplateAssistantMessages_ACU 回退到内置默认提示词。
          settings_ACU.templateAssistantPromptSegments = [];
          settings_ACU.templateAssistantPromptForceDefaultVersion = TEMPLATE_ASSISTANT_PROMPT_FORCE_DEFAULT_VERSION_ACU;
          saveSettings_ACU();
          logDebug_ACU(`[AI 改表助手] 已一次性恢复内置默认提示词并记录版本: ${TEMPLATE_ASSISTANT_PROMPT_FORCE_DEFAULT_VERSION_ACU}`);
      } catch (error) {
          logWarn_ACU('[AI 改表助手] 一次性恢复默认提示词失败:', error);
      }
  }


export   function buildDefaultSettings_ACU() {
      return {
          apiConfig: { url: '', apiKey: '', model: '', max_tokens: 60000, temperature: 1.0, promptPostProcessing: 'strict', customApiFormat: 'openai_compat' },
          apiMode: 'custom',
          tavernProfile: '',
          streamingEnabled: false,
          apiPresets: [] as any[],
          decisionApiPresets: [] as any[],
          decisionApiPresetsMigrationVersion: DECISION_API_PRESETS_MIGRATION_VERSION_ACU,
          defaultApiPresetName: '',
          apiPresetBindingsByChat: {},
          tableApiPreset: '',
          plotApiPreset: '',
          discardUnauthorizedTableEditsEnabled: true,
          // 填表原生工具调用（可选项，默认关闭）：开启且非流式时填表挂载 table_sql 工具。
          tableFillNativeToolsEnabled: false,
          // [剧情推进] 按剧情任务ID保存的任务级 API 预设覆盖（key=taskId, value=presetName）
          // 不保存入聊天记录或剧情推进预设，只写进插件全局设置。
          plotTaskApiPresetOverridesById: {} as Record<string, string>,
          // [新增] 按表格名称保存的表级 API 预设覆盖（key=标准化表名, value=presetName）
          // 不保存入模板，只写进数据库插件设置；同名表跨模板复用
          tableApiPresetOverridesByName: {} as Record<string, string>,
          charCardPrompt: DEFAULT_CHAR_CARD_PROMPT_SQL_ACU, // SQLite 为唯一存储模式，默认填表提示词恒取 SQL 版
          // [AI 改表助手] 可编辑提示词卡片段（空数组 = 使用默认硬编码提示词）
          templateAssistantPromptSegments: [] as any[],
          autoUpdateThreshold: DEFAULT_AUTO_UPDATE_THRESHOLD_ACU,
          autoUpdateFrequency: DEFAULT_AUTO_UPDATE_FREQUENCY_ACU,
          // 正文回复最小长度：最新一条 AI 正文短于此值时自动填表跳过该批。
          autoUpdateTokenThreshold: DEFAULT_AUTO_UPDATE_TOKEN_THRESHOLD_ACU,
          // 填表 AI 回复最小长度：填表模型输出短于此值按失败重试。
          tableFillMinResponseLength: DEFAULT_TABLE_FILL_MIN_RESPONSE_LENGTH_ACU,
          updateBatchSize: 3,
          maxConcurrentGroups: 1,
          autoUpdateEnabled: true,
          standardizedTableFillEnabled: true, // [新增] 规范填表功能
          toastMuteEnabled: false,
          // [剧情推进] 设置
          plotSettings: cloneDefaultValue_ACU(DEFAULT_PLOT_SETTINGS_ACU),
          plotPresetBindings: {}, // [剧情推进] 按聊天记录绑定剧情推进预设
          currentTemplatePresetName: '', // [模板预设] 当前模板预设名，空表示默认预设
          tableTemplateDefaultsRefreshVersion: '', // [模板预设] 默认表格模板一次性刷新版本
          tableFillPromptForceDefaultVersion: '', // [填表提示词] 一次性强制恢复默认提示词版本
          templateAssistantPromptForceDefaultVersion: '', // [AI 改表助手] 一次性强制恢复默认提示词版本
          // [填表功能] 正文标签提取，从上下文中提取指定标签的内容发送给AI，User回复不受影响
          tableContextExtractTags: '',
          tableContextExtractRules: [] as any[],
          // [填表功能] 正文标签排除：将指定标签内容从上下文中移除
          tableContextExcludeTags: '',
          tableContextExcludeRules: [] as any[],
          // [填表功能] 仅识别最后一对 <tableEdit> 标签
          tableEditLastPairOnly: true,
          removeTags: '',
          importSplitSize: 10000,
          importPromptExcludeImportedWorldbookEntries: true, // [新增] 仅外部导入时，填表提示词中的世界书占位符屏蔽所有带"外部导入-"标签的条目
          skipUpdateFloors: 0, // 跳过更新楼层（全局）
          retainRecentLayers: 100, // [新增] 保留最近N层本地数据 (0或空=全部保留)
          manualSelectedTables: [] as any[],
          // [新增] 表格更新锁定（按聊天+隔离标签存储；仅对 updateRow 生效）
          tableUpdateLocks: {},
          // [新增] 总结表/总体大纲"编码索引列"特殊锁定（默认锁定）
          specialIndexLocks: {},
          // [新增] 向量混合增强交火方案全局默认值：新对话会继承这个值
          summaryVectorIndexModeDefault: false,
          // [Profile] dataIsolationEnabled/code 由当前 profile 决定；history 走 globalMeta
          dataIsolationCode: '',
          dataIsolationHistory: [] as any[], // legacy 字段保留但不再持久化
          characterSettings: {}, // Start with an empty object
          knownCustomEntryNames: [] as any[], // [新增] 记录已创建的自定义条目名称，用于清理
          deleteStartFloor: null as number | null, // [新增] 删除起始楼层 (null表示从头开始)
          deleteEndFloor: null as number | null, // [新增] 删除终止楼层 (null表示到末尾)
          // [新增] 酒馆提示词模板功能
          promptTemplateSettings: {
            enabled: true,           // 总开关
            maxNestingDepth: 10,     // 最大嵌套深度
            debugMode: false         // 调试模式
          },
          // [存储模式] 原生模式已移除，恒为 SQLite（字段保留以兼容旧设置数据）
          storageMode: 'sqlite' as const,
          tokenSavings: { enabled: false, autoChronicle: false, concurrency: 2 },
          // [新增] 正文优化功能
          contentOptimizationSettings: {
            enabled: false,                    // 是否启用正文优化
            apiPreset: '',                     // 优化使用的API预设（为空则使用当前配置）
            seamlessMode: true,                // 无感替换模式：显示遮罩，优化完成后直接显示结果
            autoApply: true,                   // 是否自动应用优化结果（关闭时显示对比让用户选择）
            showDiff: true,                    // 是否显示优化对比（非无感模式下有效）
            parallelMode: false,               // 填表与正文替换并行执行（默认关闭）
            ignoreMvuUpdate: false,            // 忽略MVU更新：开后正文替换不等MVU解析、MVU结束后也不重跑（默认关闭）
            decisionGate: buildDefaultDecisionGateSettings_ACU(), // 替换前判定：OpenRouter / 硅基流动 决策模型判「好」才替换
            minLength: 100,                    // 最小优化长度阈值
            maxOptimizations: 10,              // 单次最大优化项数
            loopCount: 1,                      // 循环优化次数
            retryCount: 3,                     // 自动重试次数（API调用失败时自动重试，默认3次）
            extractTags: '',                   // 正文标签提取（从正文中提取指定标签内容进行优化）
            extractRules: [] as any[],                  // 正文标签提取规则（结构化）
            excludeTags: '',                   // 标签排除（优化时排除指定标签内容）
            excludeRules: [] as any[],                  // 标签排除规则（结构化）
            promptGroup: buildDefaultContentOptimizationPromptGroup_ACU(), // 提示词组（段落编辑器）
            promptPresets: [] as any[],                 // 提示词组预设列表
          },
          // 决策召回：决策模型给纪要打分挑相关的带进本轮输入；「单独召回」时剧情推进暂停
          decisionRecallSettings: buildDefaultDecisionRecallSettings_ACU(),
          // 世界书 Agent 决策模型配置：与纪要召回和正文替换判定完全独立
          agentChoiceSettings: buildDefaultAgentChoiceSettings_ACU(),
          // AI 客服配置：默认复用当前 API 预设，也可单独配置客服专用 API
          supportAssistantSettings: buildDefaultSupportAssistantSettings_ACU(),
          // [向量记忆] 全局配置，跟随数据库设置而非角色/对话
          vectorMemoryConfig: null as any,
      };
  }


export   function applyTemplateScopeForCurrentChat_ACU({ isolationKey = getCurrentIsolationKey_ACU() } = {}) {
      const normalizedKey = normalizeTemplateScopeIsolationKey_ACU(isolationKey);
      const migratedScopeState = migrateLegacyTemplateScopeForCurrentChat_ACU({ isolationKey: normalizedKey });
      const scopeState = getCurrentChatTemplateScopeState_ACU({ isolationKey: normalizedKey }) || migratedScopeState;
      const selectedPresetName = normalizeTemplatePresetSelectionValue_ACU(scopeState?.presetName || '');
      let targetSnapshot = null;

      if (scopeState?.mode === 'chat_override' && scopeState?.templateStr) {
          targetSnapshot = sanitizeTemplateSnapshotForChat_ACU(scopeState.templateStr);
      } else if (scopeState?.mode === 'preset_link') {
          if (selectedPresetName) {
              targetSnapshot = sanitizeTemplateSnapshotForChat_ACU(getTemplatePreset_ACU(selectedPresetName)?.templateStr || null);
          } else {
              targetSnapshot = getDefaultTemplateSnapshot_ACU();
          }
      }

      if (!targetSnapshot?.templateStr) {
          targetSnapshot = getGlobalTemplateSnapshotForCurrentProfile_ACU();
      }
      if (!targetSnapshot?.templateStr) return null;

      _set_TABLE_TEMPLATE_ACU(targetSnapshot.templateStr);
      if (scopeState?.mode === 'chat_override' && scopeState?.templateStr) {
          logDebug_ACU(`[TemplateScope] Applied chat template override for key [${normalizedKey || '默认'}].`);
          return {
              mode: 'chat_override',
              isolationKey: normalizedKey,
              presetName: scopeState.presetName || '',
          };
      }
      if (scopeState?.mode === 'preset_link') {
          logDebug_ACU(`[TemplateScope] Applied legacy preset_link fallback for key [${normalizedKey || '默认'}]: ${selectedPresetName || '默认预设'}.`);
          return {
              mode: 'chat_override',
              isolationKey: normalizedKey,
              presetName: selectedPresetName,
          };
      }

      logDebug_ACU(`[TemplateScope] Applied global template for key [${normalizedKey || '默认'}].`);
      return {
          mode: 'inherit_global',
          isolationKey: normalizedKey,
          presetName: getCurrentTemplatePresetName_ACU(settings_ACU, { requireExisting: false }),
      };
  }


// [从 data/repositories/template-preset-repo.ts 移入] 修改当前模板预设名 + 可选持久化
export function persistCurrentTemplatePresetName_ACU(settingsObj: any, presetName: any, { save = true } = {}): string {
    if (!settingsObj || typeof settingsObj !== 'object') return '';
    const normalizedPresetName = normalizeTemplatePresetSelectionValue_ACU(presetName);
    settingsObj.currentTemplatePresetName = normalizedPresetName;
    if (save) {
        const code = normalizeIsolationCode_ACU(settingsObj?.dataIsolationCode || globalMeta_ACU?.activeIsolationCode || '');
        persistSettingsToStorage_ACU(settingsObj, code);
    }
    return normalizedPresetName;
}

// getCurrentCharSettings_ACU 和 getCurrentWorldbookConfig_ACU 已移至 settings-readers.ts
export function setGlobalPlotEnabled_ACU(modeEnabled: boolean): boolean {
    const enabled = !!modeEnabled;
    ensurePlotSettingsObject_ACU();

    settings_ACU.plotSettings.enabled = enabled;
    globalMeta_ACU.plotEnabledGlobal = enabled;
    saveGlobalMeta_ACU();
    return enabled;
}

/**
 * 决策召回总开关（仪表盘进阶开关）；由调用方随后保存设置。
 * 不动剧情推进自己的开关：「单独召回」时剧情推进只是暂停，换成「替换剧情推进的任务」或关掉决策召回就恢复。
 */
export function setDecisionRecallEnabled_ACU(modeEnabled: boolean): boolean {
    const enabled = !!modeEnabled;
    const current = settings_ACU.decisionRecallSettings && typeof settings_ACU.decisionRecallSettings === 'object'
        ? settings_ACU.decisionRecallSettings
        : buildDefaultDecisionRecallSettings_ACU();
    settings_ACU.decisionRecallSettings = { ...current, enabled };
    return enabled;
}

export function setSummaryVectorIndexMode_ACU(modeEnabled: boolean) {
    const enabled = !!modeEnabled;
    settings_ACU.summaryVectorIndexModeDefault = enabled;
    globalMeta_ACU.summaryVectorIndexModeGlobal = enabled;

    // 向量混合增强交火方案会复用普通向量模型/API/rerank 配置；启停交火时必须同步启停普通向量开关。
    // 这里只改 enabled，不覆盖模型、API、rerank、namespace 等用户配置。
    const vectorMemoryConfig = getCurrentVectorMemoryConfig_ACU();
    vectorMemoryConfig.enabled = enabled;

    // 交火模式只控制纪要索引条目本身，不再强制关闭 0TK。
    const cfg = getCurrentWorldbookConfig_ACU();
    cfg.summaryVectorIndexModeEnabled = enabled && !isLocalRecallActive_ACU(settings_ACU.decisionRecallSettings);
    cfg.outlineEntryEnabled = !cfg.zeroTkOccupyMode;
    saveGlobalMeta_ACU();
    saveSettings_ACU();
}

// ============================================================
// 合并配置导入
// ============================================================

/**
 * 导入合并配置中的 settings 字段
 * 纯业务逻辑：将 combinedData 中的各字段赋值到 settings 对象
 * 不涉及 UI（toast、DOM 更新由 presentation 层负责）
 * 事务语义：先快照，保存失败回滚全部字段后抛出错误，避免导入污染 settings。
 * 
 * @returns 被修改的字段名列表（供 presentation 层更新对应的 UI 元素）
 */
function normalizeAssistantPromptRoleForImport_ACU(raw: unknown): string {
    const role = String(raw || 'SYSTEM').trim();
    if (role === 'assistant') return 'assistant';
    if (role.toUpperCase() === 'SYSTEM') return 'SYSTEM';
    if (role.toUpperCase() === 'USER') return 'USER';
    if (role.toUpperCase() === 'ASSISTANT') return 'assistant';
    return 'SYSTEM';
}

/**
 * 归一化 AI 改表助手提示词段（与 template-assistant service 的 normalize 语义保持一致）
 * 避免导入的脏数据直接进 settings；空内容段会被过滤。
 */
function normalizeAssistantPromptSegmentsForImport_ACU(input: unknown): Array<{ role: string; content: string; deletable: boolean; pinned: boolean }> {
    if (!Array.isArray(input)) return [];
    return input
        .map((item: any) => ({
            role: normalizeAssistantPromptRoleForImport_ACU(item?.role),
            content: String(item?.content ?? ''),
            deletable: item?.deletable !== false,
            pinned: item?.pinned === true,
        }))
        .filter((seg) => !!seg.content.trim());
}

export function applyCombinedSettingsImport_ACU(combinedData: any): string[] {
    const modifiedFields: string[] = [];
    const FIELDS = [
        'charCardPrompt',
        'templateAssistantPromptSegments',
        'deleteStartFloor',
        'deleteEndFloor',
    ];
    const snapshot: Record<string, unknown> = {};
    for (const field of FIELDS) {
        const value = (settings_ACU as Record<string, unknown>)[field];
        snapshot[field] = value && typeof value === 'object'
            ? cloneDefaultValue_ACU(value)
            : value;
    }

    if (Array.isArray(combinedData.prompt)) {
        settings_ACU.charCardPrompt = combinedData.prompt;
        modifiedFields.push('charCardPrompt');
    }

    if (Array.isArray(combinedData.templateAssistantPromptSegments)) {
        settings_ACU.templateAssistantPromptSegments =
            normalizeAssistantPromptSegmentsForImport_ACU(combinedData.templateAssistantPromptSegments);
        modifiedFields.push('templateAssistantPromptSegments');
    }

    // 旧备份文件若带废弃的 merge / autoMerge 字段，导入时直接忽略，仅保留仍有效的删除楼层范围。
    if (typeof combinedData.deleteStartFloor !== 'undefined' ||
        typeof combinedData.deleteEndFloor !== 'undefined') {
        settings_ACU.deleteStartFloor = combinedData.deleteStartFloor || null;
        settings_ACU.deleteEndFloor = combinedData.deleteEndFloor || null;
        modifiedFields.push('deleteStartFloor', 'deleteEndFloor');
    }

    let saveResult;
    try {
        saveResult = saveSettings_ACU();
    } catch (error) {
        // 保存过程抛异常同样视为失败：回滚后抛出
        for (const field of FIELDS) {
            (settings_ACU as Record<string, unknown>)[field] = snapshot[field];
        }
        logError_ACU('[合并配置导入] 保存异常，已回滚全部导入字段。', error);
        throw new Error('合并配置保存失败，已回滚。');
    }
    if (!saveResult.saved) {
        // 回滚全部已修改字段，避免导入失败污染 settings
        for (const field of FIELDS) {
            (settings_ACU as Record<string, unknown>)[field] = snapshot[field];
        }
        const cause = saveResult.error || saveResult.warning || '';
        logError_ACU('[合并配置导入] 保存失败，已回滚全部导入字段。', cause);
        throw new Error(cause ? `合并配置保存失败，已回滚：${cause}` : '合并配置保存失败，已回滚。');
    }
    return modifiedFields;
}

// re-export data 层基础设施（供 presentation 层通过 service 层访问，避免 presentation→data 直接依赖）
export { getConfigStorage_ACU, persistTavernSettings_ACU } from '../../data/storage/tavern-storage';
export { saveCurrentProfileTemplate_ACU } from '../../data/repositories/profile-repo';
