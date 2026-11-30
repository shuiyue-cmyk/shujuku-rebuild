import { saveSettings_ACU } from '../../service/settings/settings-service';
import { showToastr_ACU } from '../theme/toast';

export type SaveSettingsNotifyOptions_ACU = {
    silentWarnings?: boolean;
    suppressLoadingWarning?: boolean;
};

export function saveSettingsAndNotify_ACU(options: SaveSettingsNotifyOptions_ACU = {}) {
    const result = saveSettings_ACU();
    if (result.error) {
        showToastr_ACU('error', result.error);
    } else if (result.warning) {
        if (options.silentWarnings) return result;
        if (options.suppressLoadingWarning !== false && result.code === 'settings_loading') return result;
        const toastType = result.storageType === 'memory' ? 'warning' : 'info';
        const timeOut = result.storageType === 'memory' ? 8000 : 6000;
        showToastr_ACU(toastType, result.warning, { timeOut });
    }
    return result;
}
