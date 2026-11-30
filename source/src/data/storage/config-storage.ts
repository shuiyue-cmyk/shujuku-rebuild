
import { logError_ACU } from '../../shared/utils';
import { getProfileSettingsKey_ACU } from '../../shared/data-constants';
import { sanitizeSettingsForProfileSave_ACU } from '../repositories/profile-repo';

import { getConfigStorage_ACU } from './tavern-storage';


export function persistSettingsToStorage_ACU(settingsObj?: any, isolationCode?: string): boolean {
    try {
        if (!settingsObj) return false;
        const store = getConfigStorage_ACU();
        const code = isolationCode ?? '';
        const payloadObj = sanitizeSettingsForProfileSave_ACU(settingsObj);
        payloadObj.dataIsolationCode = code;
        const payload = JSON.stringify(payloadObj);
        const writeResult = store.setItem(getProfileSettingsKey_ACU(code), payload);
        return writeResult !== false;
    } catch (error) {
        logError_ACU('Failed to persist settings to storage:', error);
        return false;
    }
}
