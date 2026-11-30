
import { safeJsonParse_ACU, safeJsonStringify_ACU } from '../../shared/json-helpers';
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
        backupRawBeforeDegradation_ACU(STORAGE_KEY_GLOBAL_META_ACU, '[GlobalMeta] 全局元数据');
        globalMeta_ACU = buildDefaultGlobalMeta_ACU();
        return globalMeta_ACU;
    }
    globalMeta_ACU = { ...buildDefaultGlobalMeta_ACU(), ...parsed };
    globalMeta_ACU.activeIsolationCode = normalizeIsolationCode_ACU(globalMeta_ACU.activeIsolationCode);
    if (!Array.isArray(globalMeta_ACU.isolationCodeList)) globalMeta_ACU.isolationCodeList = [];
    return globalMeta_ACU;
}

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
        const payload = safeJsonStringify_ACU(globalMeta_ACU);
        const writeResult = store.setItem(STORAGE_KEY_GLOBAL_META_ACU, payload);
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
    if (parsed && typeof parsed === 'object') return parsed;
    backupProfileSettingsRawBeforeDegradation_ACU(code, 'json_parse_failed');
    return null;
}

export function getProfileSettingsBackupKey_ACU(code: string): string {
    return `${getProfileSettingsKey_ACU(code)}.bak`;
}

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

export function writeProfileSettingsToStorage_ACU(code: string, settingsObj: any): void {
    const store = getConfigStorage_ACU();
    store.setItem(getProfileSettingsKey_ACU(code), safeJsonStringify_ACU(settingsObj));
}

export function readProfileTemplateFromStorage_ACU(code: string): string | null {
    const store = getConfigStorage_ACU();
    const raw = store?.getItem?.(getProfileTemplateKey_ACU(code));
    return (typeof raw === 'string' && raw.trim()) ? raw : null;
}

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

export function writeProfileTemplateToStorage_ACU(code: string, templateStr: string): void {
    const store = getConfigStorage_ACU();
    store.setItem(getProfileTemplateKey_ACU(code), String(templateStr || ''));
}

export function saveCurrentProfileTemplate_ACU(templateStr?: string, settings?: any): void {
    const tpl = templateStr !== undefined ? templateStr : TABLE_TEMPLATE_ACU;
    const code = normalizeIsolationCode_ACU(settings?.dataIsolationCode || '');
    writeProfileTemplateToStorage_ACU(code, String(tpl || ''));
}

export function sanitizeSettingsForProfileSave_ACU(settingsObj: any): any {
    const cloned = safeJsonParse_ACU(safeJsonStringify_ACU(settingsObj), {});
    delete cloned.dataIsolationHistory;
    delete cloned.dataIsolationEnabled;
    delete cloned.vectorMemoryConfig;
    return cloned;
}
