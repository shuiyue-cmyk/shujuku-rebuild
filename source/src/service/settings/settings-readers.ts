
import { currentJsonTableData_ACU, settings_ACU } from '../runtime/state-manager';
import { globalMeta_ACU } from '../../data/repositories/profile-repo';
import { defaultWorldbookConfig_ACU } from '../../shared/defaults';
import { deepMerge_ACU, logDebug_ACU, parseTableTemplateJson_ACU } from '../../shared/utils';
import { getSortedSheetKeys_ACU } from '../template/chat-scope';
import { CHARACTER_SCOPE_DEFAULT_KEY_ACU, getCurrentCharacterScopeKey_ACU, getLegacyChatScopeKey_ACU } from './character-scope';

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

const charSettingsFingerprintCache_ACU = new Map<string, { settingsRef: unknown; fingerprint: string }>();
const CHAR_SETTINGS_CACHE_CAP_ACU = 32;

function fingerprintCharSettingsInputs_ACU(charId: string): string | null {
    try {
        const all = settings_ACU?.characterSettings;
        const legacyKey = getLegacyChatScopeKey_ACU();
        return JSON.stringify([
            charId,
            legacyKey,
            !!(all && typeof all === 'object' && (all as any)[legacyKey]),
            globalMeta_ACU?.summaryVectorIndexModeGlobal === true,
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
    const zeroTkOccupyMode = true;
    if (!isSettingsRecord_ACU(settings_ACU.characterSettings[charId])) {
        const worldbookConfigForNewChat = JSON.parse(JSON.stringify(defaultWorldbookConfig_ACU));
        worldbookConfigForNewChat.zeroTkOccupyMode = zeroTkOccupyMode;
        worldbookConfigForNewChat.outlineEntryEnabled = !zeroTkOccupyMode;
        worldbookConfigForNewChat.summaryVectorIndexModeEnabled = globalMeta_ACU?.summaryVectorIndexModeGlobal === true;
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
        const globalSummaryVectorIndexEnabled = globalMeta_ACU?.summaryVectorIndexModeGlobal === true;
        mergedCfg.summaryVectorIndexModeEnabled = globalSummaryVectorIndexEnabled;
        mergedCfg.zeroTkOccupyMode = zeroTkOccupyMode;
        mergedCfg.outlineEntryEnabled = !mergedCfg.zeroTkOccupyMode;
        settings_ACU.characterSettings[charId].worldbookConfig = mergedCfg;
    } catch (e) {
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

export function getCurrentWorldbookConfig_ACU() {
    return getCurrentCharSettings_ACU().worldbookConfig;
}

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
    }
    return currentJsonTableData_ACU || null;
}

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
  }
  return null;
}
export function hasRuntimeTableData_ACU(): boolean {
  return !!(
    currentJsonTableData_ACU
    && typeof currentJsonTableData_ACU === 'object'
    && Object.keys(currentJsonTableData_ACU).some((key) => key.startsWith('sheet_'))
  );
}
