import { getHostWindow } from '../runtime-env';
import { logWarn_ACU } from '../utils';

export interface HostWorldInfoModule_ACU {
    world_info: { charLore?: Array<{ name: string; extraBooks?: string[] }> } & Record<string, any>;
    charUpdateAddAuxWorld: (characterKey: string, nameOrNames: string | string[]) => Promise<void> | void;
    loadWorldInfo: (...args: any[]) => any;
}

const MODULE_PATH_ACU = 'scripts/world-info.js';

let loadingPromise_ACU: Promise<HostWorldInfoModule_ACU | null> | null = null;
let verifiedModule_ACU: HostWorldInfoModule_ACU | null = null;

let importModule_ACU: (url: string) => Promise<any> = url => import(/* webpackIgnore: true */ url);

export function __setHostWorldInfoModuleImporterForTests_ACU(importer: ((url: string) => Promise<any>) | null): void {
    importModule_ACU = importer || (url => import(/* webpackIgnore: true */ url));
    loadingPromise_ACU = null;
    verifiedModule_ACU = null;
}

export function resolveHostWorldInfoModuleUrl_ACU(win: any): string | null {
    try {
        const entries = typeof win?.performance?.getEntriesByType === 'function'
            ? win.performance.getEntriesByType('resource')
            : [];
        const loaded = (Array.isArray(entries) ? entries : [])
            .map((entry: any) => String(entry?.name || ''))
            .find(name => /\/scripts\/world-info\.js(?:[?#]|$)/.test(name));
        if (loaded) return loaded;
        const base = win?.document?.baseURI;
        return base ? new URL(MODULE_PATH_ACU, base).href : null;
    } catch {
        return null;
    }
}

function isSameRealmAsHost_ACU(): boolean {
    try {
        return typeof window !== 'undefined' && getHostWindow() === window;
    } catch {
        return false;
    }
}

export function loadVerifiedHostWorldInfoModule_ACU(): Promise<HostWorldInfoModule_ACU | null> {
    if (verifiedModule_ACU) return Promise.resolve(verifiedModule_ACU);
    if (loadingPromise_ACU) return loadingPromise_ACU;
    loadingPromise_ACU = (async (): Promise<HostWorldInfoModule_ACU | null> => {
        if (!isSameRealmAsHost_ACU()) {
            logWarn_ACU('[HostWorldInfoModule] 插件与宿主不在同一窗口，不加载宿主世界书模块。');
            return null;
        }
        const win: any = getHostWindow();
        const url = resolveHostWorldInfoModuleUrl_ACU(win);
        if (!url) return null;
        const mod = await importModule_ACU(url);
        const contextLoad = win?.SillyTavern?.getContext?.()?.loadWorldInfo;
        const valid = mod && typeof mod.charUpdateAddAuxWorld === 'function'
            && mod.world_info && typeof mod.world_info === 'object'
            && typeof mod.loadWorldInfo === 'function'
            && mod.loadWorldInfo === contextLoad;
        if (!valid) {
            logWarn_ACU('[HostWorldInfoModule] 加载到的世界书模块不是宿主正在使用的那一份，弃用。');
            return null;
        }
        verifiedModule_ACU = mod as HostWorldInfoModule_ACU;
        return verifiedModule_ACU;
    })().catch((error): null => {
        logWarn_ACU('[HostWorldInfoModule] 加载宿主世界书模块失败：', error);
        return null;
    }).then((result): HostWorldInfoModule_ACU | null => {
        if (!result) loadingPromise_ACU = null;
        return result;
    });
    return loadingPromise_ACU;
}

export function getVerifiedHostWorldInfoModule_ACU(): HostWorldInfoModule_ACU | null {
    return verifiedModule_ACU;
}
