/**
 * service/settings/settings-readers.ts — 设置读取器（纯读取，无持久化副作用）
 *
 * 从 settings-service.ts 提取。这些函数只读取/规范化 settings 中的数据，
 * 不执行保存操作。其他子模块应优先从此文件 import，而非 settings-service.ts。
 */

import { currentJsonTableData_ACU, settings_ACU } from '../runtime/state-manager';
import { globalMeta_ACU } from '../../data/repositories/profile-repo';
import { isLocalRecallActive_ACU } from '../../shared/decision-recall-defaults';
import { defaultWorldbookConfig_ACU } from '../../shared/defaults';
import { deepMerge_ACU, logDebug_ACU, parseTableTemplateJson_ACU } from '../../shared/utils';
import { getSortedSheetKeys_ACU } from '../template/chat-scope';
import { CHARACTER_SCOPE_DEFAULT_KEY_ACU, getCurrentCharacterScopeKey_ACU, getLegacyChatScopeKey_ACU } from './character-scope';

/**
 * 获取当前角色的专属设置。
 * 业务逻辑：读 settings → deep merge 默认值 → 写回（确保字段完整）。
 * 注意：此函数有"规范化写回"的副作用（补全缺失字段），但不触发持久化。
 */
/**
 * 旧版 characterSettings 以聊天文件名为键；升级后首次访问某张角色卡时，
 * 把当前聊天对应的旧条目搬到角色卡键下，避免用户已有的填表世界书选择丢失。
 */
function isSettingsRecord_ACU(value: unknown): value is Record<string, any> {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}

function migrateLegacyChatScopedCharSettings_ACU(charId: string): boolean {
    const legacyKey = getLegacyChatScopeKey_ACU();
    if (legacyKey === charId || legacyKey === CHARACTER_SCOPE_DEFAULT_KEY_ACU) return false;
    const legacy = settings_ACU.characterSettings?.[legacyKey];
    if (!isSettingsRecord_ACU(legacy) || !isSettingsRecord_ACU(legacy.worldbookConfig)) return false;
    settings_ACU.characterSettings[charId] = JSON.parse(JSON.stringify(legacy));
    delete settings_ACU.characterSettings[legacyKey];
    logDebug_ACU(`Migrated chat-scoped character settings "${legacyKey}" -> "${charId}"`);
    return true;
}

/** 角色设置指纹 memo：命中即跳过默认克隆 + deepMerge + 写回。只存指纹、永远返回 live 对象，调用方原地改配置照常生效。 */
const charSettingsFingerprintCache_ACU = new Map<string, { settingsRef: unknown; fingerprint: string }>();
const CHAR_SETTINGS_CACHE_CAP_ACU = 32;

// 本地召回期间只暂停交火，不改用户保存的全局开关或清理索引。
function vectorRecallEnabled_ACU(): boolean {
    return globalMeta_ACU?.summaryVectorIndexModeGlobal === true && !isLocalRecallActive_ACU(settings_ACU?.decisionRecallSettings);
}

function fingerprintCharSettingsInputs_ACU(charId: string): string | null {
    try {
        const all = settings_ACU?.characterSettings;
        const legacyKey = getLegacyChatScopeKey_ACU();
        return JSON.stringify([
            charId,
            legacyKey,
            !!(all && typeof all === 'object' && (all as any)[legacyKey]),
            vectorRecallEnabled_ACU(),
            all && typeof all === 'object' ? (all as any)[charId]?.worldbookConfig ?? null : null,
        ]);
    } catch {
        return null;
    }
}

export function getCurrentCharSettings_ACU() {
    const charId = getCurrentCharacterScopeKey_ACU();
    const charSettingsFingerprint = fingerprintCharSettingsInputs_ACU(charId);
    const charSettingsCached = charSettingsFingerprint !== null ? charSettingsFingerprintCache_ACU.get(charId) : undefined;
    if (
        charSettingsCached
        && charSettingsFingerprint !== null
        && charSettingsCached.settingsRef === settings_ACU
        && charSettingsCached.fingerprint === charSettingsFingerprint
        && settings_ACU.characterSettings?.[charId]
    ) {
        return settings_ACU.characterSettings[charId];
    }
    if (!isSettingsRecord_ACU(settings_ACU.characterSettings)) {
        settings_ACU.characterSettings = {};
    }
    if (!isSettingsRecord_ACU(settings_ACU.characterSettings[charId])) {
        migrateLegacyChatScopedCharSettings_ACU(charId);
    }
    // 0TK 占用模式恒开启（开关已剥离）：大纲/纪要索引条目不占用上下文
    const zeroTkOccupyMode = true;
    if (!isSettingsRecord_ACU(settings_ACU.characterSettings[charId])) {
        const worldbookConfigForNewChat = JSON.parse(JSON.stringify(defaultWorldbookConfig_ACU));
        worldbookConfigForNewChat.zeroTkOccupyMode = zeroTkOccupyMode;
        worldbookConfigForNewChat.outlineEntryEnabled = !zeroTkOccupyMode;
        worldbookConfigForNewChat.summaryVectorIndexModeEnabled = vectorRecallEnabled_ACU();
        settings_ACU.characterSettings[charId] = {
            worldbookConfig: worldbookConfigForNewChat,
        };
        logDebug_ACU(`Created new character settings for: ${charId}`);
    }
    try {
        const existingCfg = settings_ACU.characterSettings[charId].worldbookConfig || {};
        const mergedCfg = deepMerge_ACU(
            JSON.parse(JSON.stringify(defaultWorldbookConfig_ACU)),
            existingCfg,
        );
        const globalSummaryVectorIndexEnabled = vectorRecallEnabled_ACU();
        mergedCfg.summaryVectorIndexModeEnabled = globalSummaryVectorIndexEnabled;
        mergedCfg.zeroTkOccupyMode = zeroTkOccupyMode;
        mergedCfg.outlineEntryEnabled = !mergedCfg.zeroTkOccupyMode;
        settings_ACU.characterSettings[charId].worldbookConfig = mergedCfg;
    } catch (e) {
        // ignore
    }
    const doneFingerprint = fingerprintCharSettingsInputs_ACU(charId);
    if (doneFingerprint !== null) {
        charSettingsFingerprintCache_ACU.set(charId, { settingsRef: settings_ACU, fingerprint: doneFingerprint });
        if (charSettingsFingerprintCache_ACU.size > CHAR_SETTINGS_CACHE_CAP_ACU) {
            const oldest = charSettingsFingerprintCache_ACU.keys().next();
            if (!oldest.done) charSettingsFingerprintCache_ACU.delete(oldest.value);
        }
    }
    return settings_ACU.characterSettings[charId];
}

/** 获取当前角色的世界书配置 */
export function getCurrentWorldbookConfig_ACU() {
    return getCurrentCharSettings_ACU().worldbookConfig;
}

/**
 * 读取手动填表的持久化选择。未曾显式选择时默认返回当前全部表；显式选择后
 * 严格返回仍然存在的交集，避免新增表格被意外纳入破坏性手动重填。
 */
export function getSelectedManualTableKeys_ACU(): string[] {
    if (!currentJsonTableData_ACU) return [];
    const availableKeys = getSortedSheetKeys_ACU(currentJsonTableData_ACU);
    if (!settings_ACU.hasManualSelection) return availableKeys;

    const saved = Array.isArray(settings_ACU.manualSelectedTables)
        ? settings_ACU.manualSelectedTables
        : [];
    return saved.filter((key: string) => availableKeys.includes(key));
}

function getImportTableBaseData_ACU(): Record<string, any> | null {
    try {
        const templateData = parseTableTemplateJson_ACU({ stripSeedRows: true });
        if (templateData && typeof templateData === 'object') return templateData;
    } catch {
        // 模板无法解析时回退到当前聊天表格，保持旧选择器的语义。
    }
    return currentJsonTableData_ACU || null;
}

/**
 * 读取导入流程的持久化表选择，完全不依赖 V1 checkbox DOM。
 */
export function getSelectedImportTableKeys_ACU(): string[] {
    const baseData = getImportTableBaseData_ACU();
    if (!baseData) return [];
    const availableKeys = getSortedSheetKeys_ACU(baseData);
    if (!settings_ACU.hasImportTableSelection) return availableKeys;

    const saved = Array.isArray(settings_ACU.importSelectedTables)
        ? settings_ACU.importSelectedTables
        : [];
    return saved.filter((key: string) => availableKeys.includes(key));
}

/**
 * 获取当前表格展示数据（presentation fallback）。
 *
 * 语义：这是 **只读展示** 数据源，不是 runtime 就绪判据。
 * - 若 currentJsonTableData_ACU 为对象且含有效 sheet_*，直接返回 runtime；
 * - 否则（硬清空后 runtime 为 null，或尚未加载）回退到当前生效全局模板的
 *   去除 seed rows 结构，供 FormFill/Dashboard 显示表名与配置；
 * - 模板解析失败或无有效 sheet 时返回 null，页面维持空态。
 *
 * 约束：本函数不修改 state-manager，不保存 settings，不触发 provider、
 * 世界书或聊天加载；不得把返回值当作 runtime ready 或持久化成功依据。
 */
export function getCurrentTableDisplayData_ACU(): Record<string, any> | null {
  if (currentJsonTableData_ACU && typeof currentJsonTableData_ACU === 'object') {
    const hasSheet = Object.keys(currentJsonTableData_ACU).some(key => key.startsWith('sheet_'));
    if (hasSheet) return currentJsonTableData_ACU;
  }
  try {
    const templateData = parseTableTemplateJson_ACU({ stripSeedRows: true });
    if (
      templateData
      && typeof templateData === 'object'
      && Object.keys(templateData).some(key => key.startsWith('sheet_'))
    ) return templateData;
  } catch {
    // 模板无法解析时返回 null，页面维持空态，不抛出破坏页面。
  }
  return null;
}
/**
 * runtime 是否已持有真实数据（含有效 sheet_*）。
 *
 * 语义：这是 **执行就绪判据**，与展示回退严格区分。
 * - 仅当 currentJsonTableData_ACU 为对象且含 sheet_* 时返回 true；
 * - purge 硬清空后 runtime 为 null / 空对象时返回 false；
 * - 不读取模板，不解析，无任何副作用。
 *
 * 用途：手动填表 / 追平等破坏性执行必须以此判据守卫，避免把展示用
 * 模板表当作真实 runtime 表传给 orchestrator。
 */
export function hasRuntimeTableData_ACU(): boolean {
  return !!(
    currentJsonTableData_ACU
    && typeof currentJsonTableData_ACU === 'object'
    && Object.keys(currentJsonTableData_ACU).some((key) => key.startsWith('sheet_'))
  );
}
