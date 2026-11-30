
import { logDebug_ACU } from '../utils';
import {
    newToOldEntry_ACU,
    oldPatchToNewPatch_ACU,
    type OldFlatLorebookEntry_ACU,
} from './entry-format';
import { createNativeStBackend_ACU, type GetStApi_ACU, type NativeStBackend_ACU } from './native-st-backend';

export type HostCapabilityBackend_ACU = 'passthrough' | 'mapped' | 'native' | 'missing';

export type HostCapabilityMap_ACU = Record<string, HostCapabilityBackend_ACU>;

export interface TavernHelperCompatResult_ACU {
    api: any;
    capabilities: HostCapabilityMap_ACU;
}

let lastCapabilities_ACU: HostCapabilityMap_ACU | null = null;

export function getLastHostCapabilities_ACU(): HostCapabilityMap_ACU | null {
    return lastCapabilities_ACU;
}

export function formatHostCapabilities_ACU(capabilities: HostCapabilityMap_ACU | null): string {
    if (!capabilities) return '（能力表尚未生成）';
    const missing = Object.entries(capabilities).filter(([, backend]) => backend === 'missing').map(([name]) => name);
    const resolved = Object.entries(capabilities)
        .filter(([, backend]) => backend !== 'missing')
        .map(([name, backend]) => `${name}=${backend}`);
    const parts: string[] = [];
    if (missing.length > 0) parts.push(`缺失: ${missing.join(', ')}`);
    if (resolved.length > 0) parts.push(`已解析: ${resolved.join(', ')}`);
    return parts.join('；') || '（空能力表）';
}

function hasFn_ACU(obj: any, name: string): boolean {
    return !!obj && typeof obj[name] === 'function';
}

function mergeNewEntryPatch_ACU(entry: any, patch: Record<string, any>): any {
    const merged: any = { ...entry };
    for (const [key, value] of Object.entries(patch)) {
        if (key === 'strategy' || key === 'position' || key === 'recursion' || key === 'effect') {
            const sub = { ...(entry?.[key] ?? {}), ...(value as Record<string, any>) };
            if (key === 'strategy' && (value as any)?.keys_secondary) {
                sub.keys_secondary = { ...(entry?.strategy?.keys_secondary ?? {}), ...(value as any).keys_secondary };
            }
            merged[key] = sub;
        } else {
            merged[key] = value;
        }
    }
    return merged;
}

interface WorldbookHostBackend_ACU {
    getLorebookEntries?: (bookName: string) => Promise<OldFlatLorebookEntry_ACU[]>;
    setLorebookEntries?: (bookName: string, entries: Array<Record<string, any>>) => Promise<void>;
    createLorebookEntries?: (bookName: string, entries: Array<Record<string, any>>) => Promise<{ entries: OldFlatLorebookEntry_ACU[]; new_uids: number[] }>;
    deleteLorebookEntries?: (bookName: string, uids: number[]) => Promise<{ entries: OldFlatLorebookEntry_ACU[]; delete_occurred: boolean }>;
    getLorebooks?: () => Promise<string[]>;
    getCharWorldbookNames?: (characterName?: string) => Promise<{ primary: string | null; additional: string[] }>;
}

type WorldbookBackendMethodName_ACU = keyof WorldbookHostBackend_ACU;

function createRawTavernHelperWorldbookBackend_ACU(rawTH: any): {
    backend: WorldbookHostBackend_ACU;
    capabilities: Partial<Record<WorldbookBackendMethodName_ACU, HostCapabilityBackend_ACU>>;
} {
    const backend: WorldbookHostBackend_ACU = {};
    const capabilities: Partial<Record<WorldbookBackendMethodName_ACU, HostCapabilityBackend_ACU>> = {};
    const mount = (name: WorldbookBackendMethodName_ACU, implementation: any, capability: HostCapabilityBackend_ACU): void => {
        backend[name] = implementation;
        capabilities[name] = capability;
    };

    if (hasFn_ACU(rawTH, 'getLorebookEntries')) {
        mount('getLorebookEntries', rawTH.getLorebookEntries.bind(rawTH), 'passthrough');
    } else if (hasFn_ACU(rawTH, 'getWorldbook')) {
        mount('getLorebookEntries', async (bookName: string): Promise<OldFlatLorebookEntry_ACU[]> => {
            const worldbook = await rawTH.getWorldbook(bookName);
            return (Array.isArray(worldbook) ? worldbook : []).map((entry: any, index: number) => newToOldEntry_ACU(entry, index));
        }, 'mapped');
    }

    if (hasFn_ACU(rawTH, 'setLorebookEntries')) {
        mount('setLorebookEntries', rawTH.setLorebookEntries.bind(rawTH), 'passthrough');
    } else if (hasFn_ACU(rawTH, 'updateWorldbookWith')) {
        mount('setLorebookEntries', async (bookName: string, entries: Array<Record<string, any>>): Promise<void> => {
            if (!Array.isArray(entries) || entries.length === 0) return;
            const patchByUid = new Map<number, Record<string, any>>();
            for (const patch of entries) {
                if (patch && patch.uid !== undefined && patch.uid !== null) patchByUid.set(Number(patch.uid), oldPatchToNewPatch_ACU(patch));
            }
            await rawTH.updateWorldbookWith(bookName, (worldbook: any[]) => worldbook.map(entry => {
                const patch = patchByUid.get(Number(entry?.uid));
                return patch ? mergeNewEntryPatch_ACU(entry, patch) : entry;
            }));
        }, 'mapped');
    }

    if (hasFn_ACU(rawTH, 'createLorebookEntries')) {
        mount('createLorebookEntries', rawTH.createLorebookEntries.bind(rawTH), 'passthrough');
    } else if (hasFn_ACU(rawTH, 'createWorldbookEntries')) {
        mount('createLorebookEntries', async (bookName: string, entries: Array<Record<string, any>>) => {
            const result = await rawTH.createWorldbookEntries(bookName, (Array.isArray(entries) ? entries : []).map((patch: any) => oldPatchToNewPatch_ACU(patch ?? {})));
            const worldbook = Array.isArray(result?.worldbook) ? result.worldbook : [];
            const newEntries = Array.isArray(result?.new_entries) ? result.new_entries : [];
            return { entries: worldbook.map((entry: any, index: number) => newToOldEntry_ACU(entry, index)), new_uids: newEntries.map((entry: any) => Number(entry?.uid)).filter(Number.isFinite) };
        }, 'mapped');
    }

    if (hasFn_ACU(rawTH, 'deleteLorebookEntries')) {
        mount('deleteLorebookEntries', rawTH.deleteLorebookEntries.bind(rawTH), 'passthrough');
    } else if (hasFn_ACU(rawTH, 'deleteWorldbookEntries')) {
        mount('deleteLorebookEntries', async (bookName: string, uids: number[]) => {
            const uidSet = new Set((Array.isArray(uids) ? uids : []).map(Number));
            const result = await rawTH.deleteWorldbookEntries(bookName, (entry: any) => uidSet.has(Number(entry?.uid)));
            const worldbook = Array.isArray(result?.worldbook) ? result.worldbook : [];
            const deleted = Array.isArray(result?.deleted_entries) ? result.deleted_entries : [];
            return { entries: worldbook.map((entry: any, index: number) => newToOldEntry_ACU(entry, index)), delete_occurred: deleted.length > 0 };
        }, 'mapped');
    }

    if (hasFn_ACU(rawTH, 'getLorebooks')) mount('getLorebooks', rawTH.getLorebooks.bind(rawTH), 'passthrough');
    else if (hasFn_ACU(rawTH, 'getWorldbookNames')) mount('getLorebooks', rawTH.getWorldbookNames.bind(rawTH), 'mapped');

    if (hasFn_ACU(rawTH, 'getCharWorldbookNames')) {
        mount('getCharWorldbookNames', rawTH.getCharWorldbookNames.bind(rawTH), 'passthrough');
    } else if (hasFn_ACU(rawTH, 'getCharLorebooks')) {
        mount('getCharWorldbookNames', async (characterName: string = 'current') => {
            const options = characterName !== 'current' ? { name: characterName, type: 'all' as const } : { type: 'all' as const };
            const binding = await rawTH.getCharLorebooks(options);
            return {
                primary: typeof binding?.primary === 'string' && binding.primary ? binding.primary : null,
                additional: Array.isArray(binding?.additional) ? binding.additional : [],
            };
        }, 'mapped');
    }

    return { backend, capabilities };
}

export function buildTavernHelperCompat_ACU(rawTH: any, getStApi: GetStApi_ACU): TavernHelperCompatResult_ACU {
    const native: NativeStBackend_ACU = createNativeStBackend_ACU(getStApi);
    const nativeUsable = native.isUsable();
    const capabilities: HostCapabilityMap_ACU = {};

    const api: any = { ...(rawTH && typeof rawTH === 'object' ? rawTH : {}) };

    function resolve(
        name: string,
        mappedImpl: (() => (...args: any[]) => any) | null,
        nativeImpl: ((...args: any[]) => any) | null,
    ): void {
        if (hasFn_ACU(rawTH, name)) {
            api[name] = rawTH[name].bind(rawTH);
            capabilities[name] = 'passthrough';
            return;
        }
        if (mappedImpl) {
            const impl = mappedImpl();
            if (impl) {
                api[name] = impl;
                capabilities[name] = 'mapped';
                return;
            }
        }
        if (nativeImpl && nativeUsable) {
            api[name] = nativeImpl;
            capabilities[name] = 'native';
            return;
        }
        capabilities[name] = 'missing';
        delete api[name];
    }

    const rawWorldbook = rawTH && typeof rawTH === 'object' ? createRawTavernHelperWorldbookBackend_ACU(rawTH) : null;
    const worldbookBackend: WorldbookHostBackend_ACU | null = rawWorldbook?.backend ?? (nativeUsable ? native : null);
    const worldbookCapabilities = rawWorldbook?.capabilities ?? {};
    const mountWorldbook = (name: WorldbookBackendMethodName_ACU): void => {
        const implementation = worldbookBackend?.[name];
        if (typeof implementation !== 'function') {
            capabilities[name] = 'missing';
            delete api[name];
            return;
        }
        api[name] = implementation;
        capabilities[name] = rawWorldbook ? (worldbookCapabilities[name] ?? 'missing') : 'native';
    };
    for (const name of ['getLorebookEntries', 'setLorebookEntries', 'createLorebookEntries', 'deleteLorebookEntries', 'getLorebooks', 'getCharWorldbookNames'] as WorldbookBackendMethodName_ACU[]) {
        mountWorldbook(name);
    }
    if (nativeUsable) api.replaceWorldbookContentsIfUnchanged = native.replaceWorldbookContentsIfUnchanged;
    if (typeof worldbookBackend?.getCharWorldbookNames === 'function') {
        api.getCurrentCharPrimaryLorebook = async (): Promise<string | null> => {
            const binding = await worldbookBackend.getCharWorldbookNames!('current');
            return typeof binding?.primary === 'string' && binding.primary ? binding.primary : null;
        };
        api.getCharLorebooks = async (options: { name?: string; type?: 'all' | 'primary' | 'additional' } = {}): Promise<{ primary: string | null; additional: string[] }> => {
            const binding = await worldbookBackend.getCharWorldbookNames!(options.name ?? 'current');
            const primary = typeof binding?.primary === 'string' && binding.primary ? binding.primary : null;
            const additional = Array.isArray(binding?.additional) ? binding.additional : [];
            if ((options.type ?? 'all') === 'primary') return { primary, additional: [] };
            if (options.type === 'additional') return { primary: null, additional };
            return { primary, additional };
        };
        capabilities.getCurrentCharPrimaryLorebook = rawWorldbook ? (worldbookCapabilities.getCharWorldbookNames ?? 'missing') : 'native';
        capabilities.getCharLorebooks = rawWorldbook ? (worldbookCapabilities.getCharWorldbookNames ?? 'missing') : 'native';
    } else {
        capabilities.getCurrentCharPrimaryLorebook = 'missing';
        capabilities.getCharLorebooks = 'missing';
        delete api.getCurrentCharPrimaryLorebook;
        delete api.getCharLorebooks;
    }


    resolve('getChatMessages', null, (range?: string | number, options?: any) => native.getChatMessages(range, options));
    resolve('getLastMessageId', null, () => native.getLastMessageId());
    resolve('triggerSlash', null, (command: string) => native.triggerSlash(command));
    resolve('getCharData', null, (target?: string) => native.getCharData(target));

    resolve('generateRaw', null, null);

    lastCapabilities_ACU = capabilities;
    logDebug_ACU(`[HostCompat] TavernHelper 兼容适配器已构建：${formatHostCapabilities_ACU(capabilities)}`);
    return { api, capabilities };
}
