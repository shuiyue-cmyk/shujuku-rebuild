
import { buildDefaultDecisionGateSettings_ACU } from '../../shared/decision-gate-defaults';
import { buildDefaultDecisionRecallSettings_ACU } from '../../shared/decision-recall-defaults';
import { STORAGE_KEY_ALL_SETTINGS_ACU, STORAGE_KEY_CUSTOM_TEMPLATE_ACU, normalizeIsolationCode_ACU } from '../../shared/data-constants';
import { DEFAULT_BUILTIN_PLOT_PRESETS_ACU, DEFAULT_CHAR_CARD_PROMPT_SQL_ACU, DEFAULT_MERGE_SUMMARY_PROMPT_ACU, DEFAULT_PLOT_PROMPT_GROUP_ACU, DEFAULT_PLOT_SETTINGS_ACU, DEFAULT_TABLE_TEMPLATE_ACU, ORIGINAL_DEFAULT_TABLE_TEMPLATE_ACU, TABLE_TEMPLATE_ACU, _set_TABLE_TEMPLATE_ACU } from '../../shared/defaults-json.js';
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
export function isSettingsStorageReadyForSave_ACU(): boolean {
  return settingsStorageReadyForSave_ACU;
}
export const _set_settingsStorageReadyForSave_ACU = (val: boolean) => {
  settingsStorageReadyForSave_ACU = val;
  if (val) flushPendingSaveAfterStorageReady_ACU();
};
let settingsReloadAfterIdbScheduled_ACU = false;

let pendingSaveAfterStorageReady_ACU = false;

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

export function hasPendingSettingsSave_ACU(): boolean {
  return pendingSaveAfterStorageReady_ACU;
}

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


type PlotWorldbookConfigShape_ACU = {
  source: 'character' | 'manual';
  manualSelection: string[];
  enabledEntries: Record<string, unknown>;
};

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
  outcome: 'restored' | 'migrated' | 'default' | 'deferred';
};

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

export function syncPlotWorldbookSelectionToCharacterStore_ACU(): string {
  if (!projectedPlotWorldbookScopeKey_ACU) return '';
  const plotSettings = settings_ACU.plotSettings;
  const cfg = plotSettings && typeof plotSettings === 'object' ? plotSettings.plotWorldbookConfig : null;
  if (!cfg || typeof cfg !== 'object') return '';
  ensurePlotWorldbookConfigStore_ACU()[projectedPlotWorldbookScopeKey_ACU] = normalizePlotWorldbookConfig_ACU(cfg);
  return projectedPlotWorldbookScopeKey_ACU;
}

export const _reset_projectedPlotWorldbookScopeKey_ACU = () => { projectedPlotWorldbookScopeKey_ACU = ''; };

export function saveSettings_ACU(): SaveSettingsResult_ACU {
  if (!settingsStorageReadyForSave_ACU) {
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

  syncPlotWorldbookSelectionToCharacterStore_ACU();

  const code = normalizeIsolationCode_ACU(settings_ACU?.dataIsolationCode || globalMeta_ACU?.activeIsolationCode || '');
  if (globalMeta_ACU && typeof globalMeta_ACU === 'object') {
    globalMeta_ACU.activeIsolationCode = code;
    if (code) addDataIsolationHistory_ACU(code, { save: false });
    normalizeDataIsolationHistory_ACU(globalMeta_ACU.isolationCodeList);
    if (!saveGlobalMeta_ACU()) {
      return { saved: false, storageType: 'memory', code: 'storage_error', error: '保存全局元信息失败。' };
    }
  }

  try {
    if (!persistSettingsToStorage_ACU(settings_ACU, code)) {
      return { saved: false, storageType: 'memory', code: 'storage_error', error: '保存设置到存储失败。' };
    }
  } catch (error) {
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
      void initTavernSettingsBridge_ACU();
      if (!configIdbCacheLoaded_ACU && isIndexedDbAvailable_ACU()) {
          scheduleSettingsReloadAfterIdbReady_ACU('load_before_config_cache_ready');
          return;
      }
      _set_pendingSettingsReloadFromIdb_ACU(false);

      migrateKeyToTavernStorageIfNeeded_ACU(STORAGE_KEY_ALL_SETTINGS_ACU);
      migrateKeyToTavernStorageIfNeeded_ACU(STORAGE_KEY_CUSTOM_TEMPLATE_ACU);

      loadGlobalMeta_ACU();

      const store = getConfigStorage_ACU();
      const legacySettingsJson = store?.getItem?.(STORAGE_KEY_ALL_SETTINGS_ACU);
      const legacySettingsObj = legacySettingsJson ? safeJsonParse_ACU(legacySettingsJson, null) : null;
      const legacyCode = normalizeIsolationCode_ACU(legacySettingsObj?.dataIsolationCode || '');

      if (!globalMeta_ACU.migratedLegacySingleStore && (legacySettingsObj || store?.getItem?.(STORAGE_KEY_CUSTOM_TEMPLATE_ACU))) {
          const targetCode = legacyCode;
          const hasProfileSettings = !!readProfileSettingsFromStorage_ACU(targetCode);
          const hasProfileTemplate = !!readProfileTemplateFromStorage_ACU(targetCode);
          try {
              if (!hasProfileSettings && legacySettingsObj) {
                  const toSave = sanitizeSettingsForProfileSave_ACU(legacySettingsObj);
                  toSave.dataIsolationCode = targetCode;
                  writeProfileSettingsToStorage_ACU(targetCode, toSave);
              }
              if (!hasProfileTemplate) {
                  const legacyTemplate = store?.getItem?.(STORAGE_KEY_CUSTOM_TEMPLATE_ACU);
                  if (legacyTemplate && String(legacyTemplate).trim()) {
                      writeProfileTemplateToStorage_ACU(targetCode, legacyTemplate);
                  }
              }
              if (Array.isArray(legacySettingsObj?.dataIsolationHistory)) {
                  globalMeta_ACU.isolationCodeList = legacySettingsObj.dataIsolationHistory;
              }
              if (targetCode) {
                  globalMeta_ACU.activeIsolationCode = targetCode;
                  globalMeta_ACU.isolationCodeList = [targetCode, ...(globalMeta_ACU.isolationCodeList || [])];
              }
              normalizeDataIsolationHistory_ACU(globalMeta_ACU.isolationCodeList);
              globalMeta_ACU.migratedLegacySingleStore = true;
              saveGlobalMeta_ACU();
              try { store?.removeItem?.(STORAGE_KEY_ALL_SETTINGS_ACU); } catch (e) {}
              try { store?.removeItem?.(STORAGE_KEY_CUSTOM_TEMPLATE_ACU); } catch (e) {}
              logDebug_ACU(`[Profile] Migrated legacy single-store -> profile: ${targetCode || '(default)'}`);
          } catch (e) {
              logWarn_ACU('[Profile] Legacy migration failed (will keep legacy keys):', e);
          }
      }

      const activeCode = normalizeIsolationCode_ACU(globalMeta_ACU.activeIsolationCode || legacyCode || '');
      globalMeta_ACU.activeIsolationCode = activeCode;
      if (activeCode) addDataIsolationHistory_ACU(activeCode, { save: false });
      normalizeDataIsolationHistory_ACU(globalMeta_ACU.isolationCodeList);
      saveGlobalMeta_ACU();

      loadTemplateFromStorage_ACU(activeCode);

      const defaultSettings = buildDefaultSettings_ACU();
      let shouldPersistSettingsAfterLoad_ACU = false;

      try {
          const savedSettings = readProfileSettingsFromStorage_ACU(activeCode);
          if (savedSettings) {

              if (savedSettings.worldbookConfig) {
                  logDebug_ACU('Migrating legacy worldbookConfig to character-specific settings.');
                  if (!savedSettings.characterSettings) {
                      savedSettings.characterSettings = {};
                  }
                  const charId = getCurrentCharacterScopeKey_ACU();
                  if (!savedSettings.characterSettings[charId]) {
                       savedSettings.characterSettings[charId] = { worldbookConfig: savedSettings.worldbookConfig };
                  }
                  delete savedSettings.worldbookConfig;
              }
              
              if (savedSettings.tableFillMinResponseLength === undefined && savedSettings.autoUpdateTokenThreshold !== undefined) {
                  savedSettings.tableFillMinResponseLength = savedSettings.autoUpdateTokenThreshold;
                  shouldPersistSettingsAfterLoad_ACU = true;
              }

              _set_settings_ACU(deepMerge_ACU(defaultSettings, savedSettings));

              ensurePlotSettingsObject_ACU();
              if (!settings_ACU.plotSettings.plotWorldbookConfig) {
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
              if (!settings_ACU.promptTemplateSettings || typeof settings_ACU.promptTemplateSettings !== 'object' || Array.isArray(settings_ACU.promptTemplateSettings)) {
                  settings_ACU.promptTemplateSettings = {};
              }
              settings_ACU.promptTemplateSettings.enabled = true;

              settings_ACU.dataIsolationCode = activeCode;
              settings_ACU.dataIsolationEnabled = (activeCode !== '');

              if (typeof globalMeta_ACU.summaryVectorIndexModeGlobal === 'boolean') {
                  settings_ACU.summaryVectorIndexModeDefault = (globalMeta_ACU.summaryVectorIndexModeGlobal === true);
              } else {
                  globalMeta_ACU.summaryVectorIndexModeGlobal = (settings_ACU.summaryVectorIndexModeDefault === true);
                  saveGlobalMeta_ACU();
              }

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
              
          } else {
              _set_settings_ACU(defaultSettings);
              if (!settings_ACU.plotSettings.plotWorldbookConfig) {
                  settings_ACU.plotSettings.plotWorldbookConfig = buildDefaultPlotWorldbookConfig_ACU();
              }
              applyGlobalPlotEnabledSetting_ACU();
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
          try { backupProfileSettingsRawBeforeDegradation_ACU?.(activeCode, 'load_exception'); } catch (backupError) {  }
          _set_settings_ACU(buildDefaultSettings_ACU());
          settings_ACU.dataIsolationCode = activeCode;
          settings_ACU.dataIsolationEnabled = (activeCode !== '');
      }

      applyPlotWorldbookSelectionForCurrentCharacter_ACU();

      if (ensureAgentWorldbookControlDefaults_ACU()) {
          shouldPersistSettingsAfterLoad_ACU = true;
      }
      if (ensureAgentPromptTemplateDefaults_ACU()) {
          shouldPersistSettingsAfterLoad_ACU = true;
      }
      ensureTagRulesCompat_ACU(settings_ACU);
      if (ensureBuiltinPlotPresets_ACU()) {
          shouldPersistSettingsAfterLoad_ACU = true;
          logDebug_ACU('[剧情推进预设] 已补齐内置预设：时间召回');
      }
      const upgradedPlotSettings = upgradeTimeRecallPrefill_ACU(settings_ACU.plotSettings as any);
      if (upgradedPlotSettings) {
          settings_ACU.plotSettings = upgradedPlotSettings as any;
          shouldPersistSettingsAfterLoad_ACU = true;
      }
      if (upgradeContentOptimizationDefaultPrompt_ACU(settings_ACU)) {
          shouldPersistSettingsAfterLoad_ACU = true;
          logDebug_ACU('[正文替换] 默认提示词已更新：去掉末尾的审核要求段');
      }

      settingsStorageReadyForSave_ACU = true;
      flushPendingSaveAfterStorageReady_ACU();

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
                      if (vm.enabled === true) {
                          bestSource = vm;
                          break;
                      }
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

      if (globalMeta_ACU.vectorMemoryConfigGlobal && typeof globalMeta_ACU.vectorMemoryConfigGlobal === 'object' && !Array.isArray(globalMeta_ACU.vectorMemoryConfigGlobal)) {
          const vectorConfig = globalMeta_ACU.vectorMemoryConfigGlobal as any;
          const fillMissing_ACU = (key: string, value: any) => {
              if (typeof vectorConfig[key] === 'undefined' || vectorConfig[key] === null || vectorConfig[key] === '') {
                  vectorConfig[key] = cloneDefaultValue_ACU(value);
                  shouldPersistSettingsAfterLoad_ACU = true;
              }
          };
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
          fillMissing_ACU('summaryIndexContentPackWriteEnabled', (defaultVectorMemoryConfig_ACU as any).summaryIndexContentPackWriteEnabled === true);
          fillMissing_ACU('summaryIndexContentPackWriteScopeAllowlist', (defaultVectorMemoryConfig_ACU as any).summaryIndexContentPackWriteScopeAllowlist || []);
          if (vectorConfig.defaultsRefreshVersion !== VECTOR_MEMORY_DEFAULTS_REFRESH_VERSION_ACU) {
              const fillMissingPromptGroup_ACU = (key: string, value: any[]) => {
                  if (!Array.isArray(vectorConfig[key]) || vectorConfig[key].length === 0) {
                      vectorConfig[key] = cloneDefaultValue_ACU(value || []);
                      shouldPersistSettingsAfterLoad_ACU = true;
                  }
              };
              const fillMissingOrLegacyDefault_ACU = (key: string, value: any, legacyValues: any[]) => {
                  const currentValue = vectorConfig[key];
                  const isMissing = typeof currentValue === 'undefined' || currentValue === null || currentValue === '';
                  const isLegacyDefault = legacyValues.some((legacyValue) => currentValue === legacyValue);
                  if (isMissing || isLegacyDefault) {
                      vectorConfig[key] = cloneDefaultValue_ACU(value);
                      shouldPersistSettingsAfterLoad_ACU = true;
                  }
              };

              fillMissing_ACU('archiveTriggerCount', defaultVectorMemoryConfig_ACU.archiveTriggerCount);
              fillMissing_ACU('archiveBatchSize', defaultVectorMemoryConfig_ACU.archiveBatchSize);
              fillMissing_ACU('archiveMaxConcurrency', defaultVectorMemoryConfig_ACU.archiveMaxConcurrency);
              fillMissing_ACU('summaryIndexArchiveMaxConcurrency', (defaultVectorMemoryConfig_ACU as any).summaryIndexArchiveMaxConcurrency || 30);
              fillMissing_ACU('summaryIndexArchiveMaxInputChars', (defaultVectorMemoryConfig_ACU as any).summaryIndexArchiveMaxInputChars || 24000);
              fillMissing_ACU('summaryIndexArchiveEmbeddingConcurrency', (defaultVectorMemoryConfig_ACU as any).summaryIndexArchiveEmbeddingConcurrency || 3);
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
              fillMissingPromptGroup_ACU('summaryPromptGroup', defaultVectorMemoryConfig_ACU.summaryPromptGroup || []);
              vectorConfig.keywordPromptGroup = cloneDefaultValue_ACU(defaultVectorMemoryConfig_ACU.keywordPromptGroup || []);
              shouldPersistSettingsAfterLoad_ACU = true;
              logDebug_ACU('[交火模式配置] 已一次性覆盖关键词生成提示词为最新默认版本');
              fillMissing_ACU('keywordGenerationMaxAttempts', (defaultVectorMemoryConfig_ACU as any).keywordGenerationMaxAttempts || 3);
              vectorConfig.defaultsRefreshVersion = VECTOR_MEMORY_DEFAULTS_REFRESH_VERSION_ACU;
              shouldPersistSettingsAfterLoad_ACU = true;
              logDebug_ACU(`[交火模式配置] 已补齐缺失默认参数并记录版本: ${VECTOR_MEMORY_DEFAULTS_REFRESH_VERSION_ACU}`);
          }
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
      flushPendingSaveAfterStorageReady_ACU();
      refreshDefaultTableTemplateOnce_ACU(activeCode);
      forceDefaultTableFillPromptsOnce_ACU();
      forceUserPrefillProfilePromptsOnce_ACU();
      forceDefaultTemplateAssistantPromptOnce_ACU();

      if (!Number.isFinite(settings_ACU.maxConcurrentGroups) || settings_ACU.maxConcurrentGroups < 1) {
          settings_ACU.maxConcurrentGroups = 1;
      }

      if (shouldPersistSettingsAfterLoad_ACU) {
          saveGlobalMeta_ACU();
          persistSettingsToStorage_ACU(settings_ACU, activeCode);
          logDebug_ACU(`[设置加载] 已持久化加载期默认值补齐，交火配置版本: ${VECTOR_MEMORY_DEFAULTS_REFRESH_VERSION_ACU}`);
      }

      const bound = reconcileApiBindingForCurrentChat_ACU();
      if (bound.applied) {
          persistSettingsToStorage_ACU(settings_ACU, activeCode);
          logDebug_ACU(`[API绑定] 已把当前聊天绑定投影到运行配置: ${bound.presetName}`);
      }
      logDebug_ACU('Settings loaded:', summarizeSettingsForLog_ACU(settings_ACU));
  }



export   function loadTemplateFromStorage_ACU(codeOverride: any = null) {
      const code = normalizeIsolationCode_ACU(
          (codeOverride !== null && typeof codeOverride !== 'undefined')
              ? codeOverride
              : (settings_ACU?.dataIsolationCode || globalMeta_ACU?.activeIsolationCode || ''),
      );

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
              if (uc.uiSentinel !== -1) { uc.uiSentinel = -1; changed = true; }
              for (const field of ['contextDepth', 'updateFrequency', 'batchSize', 'skipFloors']) {
                  if (Object.prototype.hasOwnProperty.call(uc, field) && uc[field] === 0) {
                      uc[field] = -1;
                      changed = true;
                  }
              }
          }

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
          const savedTemplate = readProfileTemplateFromStorage_ACU(code);
          if (savedTemplate) {
              const parsedTemplate = safeJsonParse_ACU(savedTemplate, null);
              if (parsedTemplate && parsedTemplate.mate && Object.keys(parsedTemplate).some(k => k.startsWith('sheet_'))) {
                  migrateTemplateUpdateConfigSentinel_ACU(parsedTemplate);
                  relaxStoredOriginalDefaultDdls_ACU(parsedTemplate);
                  const sheetKeys = Object.keys(parsedTemplate).filter(k => k.startsWith('sheet_'));
                  ensureSheetOrderNumbers_ACU(parsedTemplate, { baseOrderKeys: sheetKeys, forceRebuild: false });
                  const sanitizedTemplate = sanitizeChatSheetsObject_ACU(parsedTemplate, { ensureMate: true });
                  _set_TABLE_TEMPLATE_ACU(JSON.stringify(sanitizedTemplate));
                  writeProfileTemplateToStorage_ACU(code, TABLE_TEMPLATE_ACU);
                  logDebug_ACU(`[Profile] Template loaded for code: ${code || '(default)'}`);
                  return;
              } else if (parsedTemplate) {
                  logDebug_ACU(`[Profile] Template format invalid for code: ${code || '(default)'}, using default.`);
                  backupProfileTemplateRawBeforeDegradation_ACU(code, 'format_invalid');
              } else {
                  backupProfileTemplateRawBeforeDegradation_ACU(code, 'json_parse_failed');
              }
          }
      } catch (error) {
          logDebug_ACU('[Profile] Template load skipped due to error, using default.', error?.message || error);
          backupProfileTemplateRawBeforeDegradation_ACU(code, 'load_error');
      }

      _set_TABLE_TEMPLATE_ACU(DEFAULT_TABLE_TEMPLATE_ACU);
      try {
          const obj = JSON.parse(TABLE_TEMPLATE_ACU);
          try { migrateTemplateUpdateConfigSentinel_ACU(obj); } catch (e) {}
          const sheetKeys = Object.keys(obj).filter(k => k.startsWith('sheet_'));
          if (ensureSheetOrderNumbers_ACU(obj, { baseOrderKeys: sheetKeys, forceRebuild: false })) {
              const sanitizedTemplate = sanitizeChatSheetsObject_ACU(obj, { ensureMate: true });
              _set_TABLE_TEMPLATE_ACU(JSON.stringify(sanitizedTemplate));
          }
      } catch (e) {
      }
      try { writeProfileTemplateToStorage_ACU(code, TABLE_TEMPLATE_ACU); } catch (e) {}
      logDebug_ACU(`[Profile] No valid template found, default persisted for code: ${code || '(default)'}`);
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

function forceDefaultTemplateAssistantPromptOnce_ACU() {
      try {
          if (!settings_ACU || typeof settings_ACU !== 'object') return;
          if (settings_ACU.templateAssistantPromptForceDefaultVersion === TEMPLATE_ASSISTANT_PROMPT_FORCE_DEFAULT_VERSION_ACU) return;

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
          defaultApiPresetName: '',
          apiPresetBindingsByChat: {},
          tableApiPreset: '',
          plotApiPreset: '',
          discardUnauthorizedTableEditsEnabled: true,
          tableFillNativeToolsEnabled: false,
          plotTaskApiPresetOverridesById: {} as Record<string, string>,
          tableApiPresetOverridesByName: {} as Record<string, string>,
          charCardPrompt: DEFAULT_CHAR_CARD_PROMPT_SQL_ACU,
          templateAssistantPromptSegments: [] as any[],
          autoUpdateThreshold: DEFAULT_AUTO_UPDATE_THRESHOLD_ACU,
          autoUpdateFrequency: DEFAULT_AUTO_UPDATE_FREQUENCY_ACU,
          autoUpdateTokenThreshold: DEFAULT_AUTO_UPDATE_TOKEN_THRESHOLD_ACU,
          tableFillMinResponseLength: DEFAULT_TABLE_FILL_MIN_RESPONSE_LENGTH_ACU,
          updateBatchSize: 3,
          maxConcurrentGroups: 1,
          autoUpdateEnabled: true,
          standardizedTableFillEnabled: true,
          toastMuteEnabled: false,
          plotSettings: cloneDefaultValue_ACU(DEFAULT_PLOT_SETTINGS_ACU),
          plotPresetBindings: {},
          currentTemplatePresetName: '',
          tableTemplateDefaultsRefreshVersion: '',
          tableFillPromptForceDefaultVersion: '',
          templateAssistantPromptForceDefaultVersion: '',
          tableContextExtractTags: '',
          tableContextExtractRules: [] as any[],
          tableContextExcludeTags: '',
          tableContextExcludeRules: [] as any[],
          tableEditLastPairOnly: true,
          removeTags: '',
          importSplitSize: 10000,
          importPromptExcludeImportedWorldbookEntries: true,
          skipUpdateFloors: 0,
          retainRecentLayers: 100,
          manualSelectedTables: [] as any[],
          tableUpdateLocks: {},
          specialIndexLocks: {},
          summaryVectorIndexModeDefault: false,
          dataIsolationCode: '',
          dataIsolationHistory: [] as any[],
          characterSettings: {},
          knownCustomEntryNames: [] as any[],
          mergeSummaryPrompt: DEFAULT_MERGE_SUMMARY_PROMPT_ACU,
          mergeTargetCount: 1,
          mergeBatchSize: 5,
          mergeStartIndex: 1,
          mergeEndIndex: null as number | null,
          autoMergeEnabled: false,
          autoMergeThreshold: 20,
          autoMergeReserve: 0,
          deleteStartFloor: null as number | null,
          deleteEndFloor: null as number | null,
          promptTemplateSettings: {
            enabled: true,
            maxNestingDepth: 10,
            debugMode: false
          },
          storageMode: 'sqlite' as const,
          tokenSavings: { enabled: false, autoChronicle: false, concurrency: 2 },
          contentOptimizationSettings: {
            enabled: false,
            apiPreset: '',
            seamlessMode: true,
            autoApply: true,
            showDiff: true,
            parallelMode: false,
            ignoreMvuUpdate: false,
            decisionGate: buildDefaultDecisionGateSettings_ACU(),
            minLength: 100,
            maxOptimizations: 10,
            loopCount: 1,
            retryCount: 3,
            extractTags: '',
            extractRules: [] as any[],
            excludeTags: '',
            excludeRules: [] as any[],
            promptGroup: buildDefaultContentOptimizationPromptGroup_ACU(),
            promptPresets: [] as any[],
          },
          decisionRecallSettings: buildDefaultDecisionRecallSettings_ACU(),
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

export function setGlobalPlotEnabled_ACU(modeEnabled: boolean): boolean {
    const enabled = !!modeEnabled;
    ensurePlotSettingsObject_ACU();

    settings_ACU.plotSettings.enabled = enabled;
    globalMeta_ACU.plotEnabledGlobal = enabled;
    saveGlobalMeta_ACU();
    return enabled;
}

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

    const vectorMemoryConfig = getCurrentVectorMemoryConfig_ACU();
    vectorMemoryConfig.enabled = enabled;

    const cfg = getCurrentWorldbookConfig_ACU();
    cfg.summaryVectorIndexModeEnabled = enabled;
    cfg.outlineEntryEnabled = !cfg.zeroTkOccupyMode;
    saveGlobalMeta_ACU();
    saveSettings_ACU();
}


function normalizeAssistantPromptRoleForImport_ACU(raw: unknown): string {
    const role = String(raw || 'SYSTEM').trim();
    if (role === 'assistant') return 'assistant';
    if (role.toUpperCase() === 'SYSTEM') return 'SYSTEM';
    if (role.toUpperCase() === 'USER') return 'USER';
    if (role.toUpperCase() === 'ASSISTANT') return 'assistant';
    return 'SYSTEM';
}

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
        'mergeSummaryPrompt',
        'templateAssistantPromptSegments',
        'mergeTargetCount',
        'mergeBatchSize',
        'mergeStartIndex',
        'mergeEndIndex',
        'autoMergeEnabled',
        'autoMergeThreshold',
        'autoMergeReserve',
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

    if (combinedData.mergeSummaryPrompt) {
        settings_ACU.mergeSummaryPrompt = combinedData.mergeSummaryPrompt;
        modifiedFields.push('mergeSummaryPrompt');
    }

    if (Array.isArray(combinedData.templateAssistantPromptSegments)) {
        settings_ACU.templateAssistantPromptSegments =
            normalizeAssistantPromptSegmentsForImport_ACU(combinedData.templateAssistantPromptSegments);
        modifiedFields.push('templateAssistantPromptSegments');
    }

    if (typeof combinedData.mergeSummaryPrompt !== 'undefined' ||
        typeof combinedData.autoMergeEnabled !== 'undefined') {

        settings_ACU.mergeTargetCount = combinedData.mergeTargetCount || 1;
        settings_ACU.mergeBatchSize = combinedData.mergeBatchSize || 5;
        settings_ACU.mergeStartIndex = combinedData.mergeStartIndex || 1;
        settings_ACU.mergeEndIndex = combinedData.mergeEndIndex || null;
        modifiedFields.push('mergeTargetCount', 'mergeBatchSize', 'mergeStartIndex', 'mergeEndIndex');

        settings_ACU.autoMergeEnabled = false;
        settings_ACU.autoMergeThreshold = combinedData.autoMergeThreshold || 20;
        settings_ACU.autoMergeReserve = combinedData.autoMergeReserve || 0;
        modifiedFields.push('autoMergeThreshold', 'autoMergeReserve');

        settings_ACU.deleteStartFloor = combinedData.deleteStartFloor || null;
        settings_ACU.deleteEndFloor = combinedData.deleteEndFloor || null;
        modifiedFields.push('deleteStartFloor', 'deleteEndFloor');
    }

    let saveResult;
    try {
        saveResult = saveSettings_ACU();
    } catch (error) {
        for (const field of FIELDS) {
            (settings_ACU as Record<string, unknown>)[field] = snapshot[field];
        }
        logError_ACU('[合并配置导入] 保存异常，已回滚全部导入字段。', error);
        throw new Error('合并配置保存失败，已回滚。');
    }
    if (!saveResult.saved) {
        for (const field of FIELDS) {
            (settings_ACU as Record<string, unknown>)[field] = snapshot[field];
        }
        const cause = saveResult.error || saveResult.warning || '';
        logError_ACU('[合并配置导入] 保存失败，已回滚全部导入字段。', cause);
        throw new Error(cause ? `合并配置保存失败，已回滚：${cause}` : '合并配置保存失败，已回滚。');
    }
    return modifiedFields;
}

export { getConfigStorage_ACU, persistTavernSettings_ACU } from '../../data/storage/tavern-storage';
export { saveCurrentProfileTemplate_ACU } from '../../data/repositories/profile-repo';
