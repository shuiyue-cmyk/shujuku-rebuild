
import { getHostWindow } from './runtime-env';


export const topLevelWindow_ACU = getHostWindow();

export const FORBID_BROWSER_LOCAL_STORAGE_FOR_CONFIG_ACU = true;

export const ALLOW_LEGACY_LOCALSTORAGE_MIGRATION_ACU = false;

export let legacyLocalStorage_ACU: Storage | null = null;
try { legacyLocalStorage_ACU = topLevelWindow_ACU.localStorage; } catch (e) { legacyLocalStorage_ACU = null; }

export let storage_ACU: Storage | { getItem: () => null; setItem: () => void; removeItem: () => void } = {
    getItem: (): null => null,
    setItem: (): void => {},
    removeItem: (): void => {}
};

if (!FORBID_BROWSER_LOCAL_STORAGE_FOR_CONFIG_ACU) {
    try {
        storage_ACU = topLevelWindow_ACU.localStorage;
    } catch (e) {
        console.error('[AutoCardUpdater] localStorage is not available. Settings will not be saved.', e);
        storage_ACU = { getItem: (): null => null, setItem: (): void => {}, removeItem: (): void => {} };
    }
}
