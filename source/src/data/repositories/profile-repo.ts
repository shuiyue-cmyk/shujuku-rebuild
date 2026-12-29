/**
 * Profile 与 GlobalMeta 管理
 *
 * 全局元信息（跨标识共享）+ Profile 化存储（按标识代码分组的设置/模板）
 */

import { safeJsonParse_ACU } from '../../shared/json-helpers';
import { logWarn_ACU } from '../../shared/utils';
import { STORAGE_KEY_GLOBAL_META_ACU, normalizeIsolationCode_ACU, getProfileSettingsKey_ACU, getProfileTemplateKey_ACU } from '../../shared/data-constants';
import { getConfigStorage_ACU } from '../storage/tavern-storage';
import { TABLE_TEMPLATE_ACU } from '../../shared/defaults-json.js';

export let globalMeta_ACU: any = buildDefaultGlobalMeta_ACU();

export function buildDefaultGlobalMeta_ACU(): any {
    return {
        version: 1,
        activeIsolationCode: '',
        isolationCodeList: [],
        migratedLegacySingleStore: false,
        summaryVectorIndexModeGlobal: false,
        plotEnabledGlobal: true,
        vectorMemoryConfigGlobal: null,
    };
}

export function loadGlobalMeta_ACU(): any {
    const store = getConfigStorage_ACU();
    const raw = store?.getItem?.(STORAGE_KEY_GLOBAL_META_ACU);
    if (!raw) {
        globalMeta_ACU = buildDefaultGlobalMeta_ACU();
        return globalMeta_ACU;
    }
    const parsed = safeJsonParse_ACU(raw, null);
    if (!parsed || typeof parsed !== 'object') {
        // 原文存在但解析不出对象：启动链随后会把默认值写回同一键（隔离标识列表、当前标识、全局向量配置
        // 随之丢失），先把原文备份到旁路键（上游 #38，与 profile 设置的 H1 备份同口径）。
        backupRawBeforeDegradation_ACU(STORAGE_KEY_GLOBAL_META_ACU, '[GlobalMeta] 全局元数据');
        globalMeta_ACU = buildDefaultGlobalMeta_ACU();
        return globalMeta_ACU;
    }
    globalMeta_ACU = { ...buildDefaultGlobalMeta_ACU(), ...parsed };
    globalMeta_ACU.activeIsolationCode = normalizeIsolationCode_ACU(globalMeta_ACU.activeIsolationCode);
    if (!Array.isArray(globalMeta_ACU.isolationCodeList)) globalMeta_ACU.isolationCodeList = [];
    return globalMeta_ACU;
}

/** 把即将被默认值覆盖的原始存储串复制到 `${key}.bak`；内容相同跳过重复写，失败只告警。 */
function backupRawBeforeDegradation_ACU(key: string, label: string): void {
    try {
        const store = getConfigStorage_ACU();
        const raw = store?.getItem?.(key);
        if (typeof raw !== 'string' || !raw.trim()) return;
        const backupKey = `${key}.bak`;
        if (store.getItem(backupKey) === raw) return;
        store.setItem(backupKey, raw);
        logWarn_ACU(`${label}无法解析，已把原始内容备份到旁路键后再降级默认值：${backupKey}`);
    } catch (e) {
        logWarn_ACU(`${label}原始串旁路备份失败（继续按默认值降级）:`, e);
    }
}

export function saveGlobalMeta_ACU(): boolean {
    try {
        const store = getConfigStorage_ACU();
        const payload = JSON.stringify(globalMeta_ACU);
        if (payload === undefined) return false;
        const writeResult = store.setItem(STORAGE_KEY_GLOBAL_META_ACU, payload);
        // 存储门面明确返回 false（宿主持久化失败）不得谎报成功；undefined 视为兼容旧实现的成功。
        return writeResult !== false;
    } catch (e) {
        logWarn_ACU('[GlobalMeta] Failed to save:', e);
        return false;
    }
}

export function readProfileSettingsFromStorage_ACU(code: string): any {
    const store = getConfigStorage_ACU();
    const raw = store?.getItem?.(getProfileSettingsKey_ACU(code));
    if (!raw) return null;
    const parsed = safeJsonParse_ACU(raw, null);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    // 原始串存在但无法读取：保留独立备份，便于后续显式保存后找回。
    backupProfileSettingsRawBeforeDegradation_ACU(code, 'json_parse_failed');
    return null;
}

/** Profile 设置原始串旁路备份键（仅降级路径写入，正常保存路径不写备份以避免写放大） */
export function getProfileSettingsBackupKey_ACU(code: string): string {
    return `${getProfileSettingsKey_ACU(code)}.bak`;
}

/**
 * 配置损坏防丢备份：把当前 profile settings 的原始存储串复制到旁路 .bak 键。
 * 仅在原串存在但解析失败或加载处理异常时调用。
 * 内容相同时跳过重复写（避免每次重载都触发持久化）。不做自动恢复 UI，加载成功时忽略 .bak。
 */
export function backupProfileSettingsRawBeforeDegradation_ACU(code: string, reason: string): void {
    try {
        const store = getConfigStorage_ACU();
        const key = getProfileSettingsKey_ACU(code);
        const raw = store?.getItem?.(key);
        if (typeof raw !== 'string' || !raw.trim()) return;
        const backupKey = getProfileSettingsBackupKey_ACU(code);
        if (store.getItem(backupKey) === raw) return;
        store.setItem(backupKey, raw);
        logWarn_ACU(`[Profile] 设置数据无法可信读取（${reason}），已把原始内容备份到旁路键后再降级默认配置：${backupKey}`);
    } catch (e) {
        logWarn_ACU('[Profile] 设置原始串旁路备份失败（继续按默认配置降级）:', e);
    }
}

export function writeProfileSettingsToStorage_ACU(code: string, settingsObj: any): boolean {
    try {
        const payload = JSON.stringify(settingsObj);
        return payload !== undefined && getConfigStorage_ACU().setItem(getProfileSettingsKey_ACU(code), payload) !== false;
    } catch (error) {
        logWarn_ACU('[Profile] 保存设置失败:', error);
        return false;
    }
}

export function readProfileTemplateFromStorage_ACU(code: string): string | null {
    const store = getConfigStorage_ACU();
    const raw = store?.getItem?.(getProfileTemplateKey_ACU(code));
    return (typeof raw === 'string' && raw.trim()) ? raw : null;
}

/**
 * 模板读不出来时，把原串复制到 `.bak` 旁路键。内容相同时跳过重复写。
 */
export function backupProfileTemplateRawBeforeDegradation_ACU(code: string, reason: string): void {
    try {
        const store = getConfigStorage_ACU();
        const key = getProfileTemplateKey_ACU(code);
        const raw = store?.getItem?.(key);
        if (typeof raw !== 'string' || !raw.trim()) return;
        const backupKey = `${key}.bak`;
        if (store.getItem(backupKey) === raw) return;
        store.setItem(backupKey, raw);
        logWarn_ACU(`[Profile] 模板数据无法可信读取（${reason}），已把原始内容备份到旁路键后再降级默认模板：${backupKey}`);
    } catch (e) {
        logWarn_ACU('[Profile] 模板原始串旁路备份失败（继续按默认模板降级）:', e);
    }
}

export function writeProfileTemplateToStorage_ACU(code: string, templateStr: string): boolean {
    try {
        return getConfigStorage_ACU().setItem(getProfileTemplateKey_ACU(code), String(templateStr || '')) !== false;
    } catch (error) {
        logWarn_ACU('[Profile] 保存模板失败:', error);
        return false;
    }
}

export function saveCurrentProfileTemplate_ACU(templateStr?: string, settings?: any): void {
    const tpl = templateStr !== undefined ? templateStr : TABLE_TEMPLATE_ACU;
    const code = normalizeIsolationCode_ACU(settings?.dataIsolationCode || '');
    writeProfileTemplateToStorage_ACU(code, String(tpl || ''));
}

const LEGACY_AGENT_OR_RECALL_CONNECTION_KEYS_ACU = [
    'provider',
    'customUrl',
    'customApiKey',
    'customModel',
    'openrouterApiKey',
    'openrouterModel',
    'siliconflowApiKey',
    'siliconflowModel',
    'aihubmixApiKey',
    'aihubmixModel',
] as const;

const LEGACY_GATE_CONNECTION_KEYS_ACU = [
    'provider',
    'apiKey',
    'model',
    'siliconflowApiKey',
    'siliconflowModel',
] as const;

export function sanitizeSettingsForProfileSave_ACU(settingsObj: any): any {
    const cloned = JSON.parse(JSON.stringify(settingsObj));
    delete cloned.dataIsolationHistory;
    delete cloned.dataIsolationEnabled;
    // 交火/向量模型 API 配置是全局配置，权威副本存放在 globalMeta.vectorMemoryConfigGlobal。
    // profile payload 中继续保存会导致切换隔离标识后旧值反向污染全局配置。
    delete cloned.vectorMemoryConfig;
    // 已完成决策预设迁移的档案严禁把旧连接字段重新落盘。
    if (cloned.decisionApiPresetsMigrationVersion === 1) {
        if (cloned.agentChoiceSettings && typeof cloned.agentChoiceSettings === 'object') {
            for (const key of LEGACY_AGENT_OR_RECALL_CONNECTION_KEYS_ACU) delete cloned.agentChoiceSettings[key];
        }
        if (cloned.decisionRecallSettings && typeof cloned.decisionRecallSettings === 'object') {
            for (const key of LEGACY_AGENT_OR_RECALL_CONNECTION_KEYS_ACU) delete cloned.decisionRecallSettings[key];
        }
        const gate = cloned.contentOptimizationSettings?.decisionGate;
        if (gate && typeof gate === 'object') {
            for (const key of LEGACY_GATE_CONNECTION_KEYS_ACU) delete gate[key];
        }
    }
    return cloned;
}
