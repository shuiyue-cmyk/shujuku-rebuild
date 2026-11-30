
import { topLevelWindow_ACU } from '../../shared/env';
import { logDebug_ACU } from '../../shared/utils';

const WINDOW_CACHE_KEY = '__ACU_LAST_OPTIMIZATION_BASE__';
const LOCAL_STORAGE_KEY = 'ACU_LAST_OPTIMIZATION_BASE';
const PROCESSED_WINDOW_KEY = '__ACU_CONTENT_OPTIMIZATION_PROCESSED__';
const PROCESSED_LOCAL_STORAGE_KEY = 'ACU_CONTENT_OPTIMIZATION_PROCESSED';
const AUTO_TABLE_FILL_WINDOW_KEY = '__ACU_AUTO_TABLE_FILL_PROCESSED__';
const AUTO_TABLE_FILL_LOCAL_STORAGE_KEY = 'ACU_AUTO_TABLE_FILL_PROCESSED';

export const AUTO_OPTIMIZATION_PROCESSED_LIMIT_ACU = 20;
export const AUTO_TABLE_FILL_PROCESSED_LIMIT_ACU = 20;

export type AutoOptimizationProcessedEntry_ACU = AutoChainProcessedEntry_ACU;

export function saveOptimizationBaseToCache_ACU(cache: unknown): void {
    try {
        const targetWindow = topLevelWindow_ACU || window;
        (targetWindow as any)[WINDOW_CACHE_KEY] = cache;
    } catch (error) {
        logDebug_ACU('[正文优化] 写入浏览器侧正文优化基础缓存失败（window）:', error);
    }

    try {
        localStorage.setItem(LOCAL_STORAGE_KEY, JSON.stringify(cache));
    } catch (error) {
        logDebug_ACU('[正文优化] 写入浏览器侧正文优化基础缓存失败（localStorage）:', error);
    }
}

export function loadOptimizationBaseFromCache_ACU(): any | null {
    try {
        const targetWindow = topLevelWindow_ACU || window;
        const windowCache = (targetWindow as any)[WINDOW_CACHE_KEY];
        if (windowCache?.baseContent) {
            return windowCache;
        }
    } catch (error) {
        logDebug_ACU('[正文优化] 读取浏览器侧正文优化基础缓存失败（window）:', error);
    }

    try {
        const raw = localStorage.getItem(LOCAL_STORAGE_KEY);
        if (raw) {
            const parsed = JSON.parse(raw);
            if (parsed?.baseContent) {
                return parsed;
            }
        }
    } catch (error) {
        logDebug_ACU('[正文优化] 读取浏览器侧正文优化基础缓存失败（localStorage）:', error);
    }

    return null;
}


export type AutoChainProcessedKind_ACU = 'content_replacement' | 'auto_table_fill';

export interface AutoChainProcessedEntry_ACU {
    chain: AutoChainProcessedKind_ACU;
    messageIndex: number;
    messageId: string;
    contentHash: string;
    chatKey: string;
    updatedAt: number;
}

interface ProcessedStore_ACU {
    chain: AutoChainProcessedKind_ACU;
    windowKey: string;
    localStorageKey: string;
    label: string;
    requireContentHash: boolean;
    limit: number;
}

const PROCESSED_STORES: Record<AutoChainProcessedKind_ACU, ProcessedStore_ACU> = {
    content_replacement: {
        chain: 'content_replacement',
        windowKey: PROCESSED_WINDOW_KEY,
        localStorageKey: PROCESSED_LOCAL_STORAGE_KEY,
        label: '正文自动替换',
        requireContentHash: true,
        limit: AUTO_OPTIMIZATION_PROCESSED_LIMIT_ACU,
    },
    auto_table_fill: {
        chain: 'auto_table_fill',
        windowKey: AUTO_TABLE_FILL_WINDOW_KEY,
        localStorageKey: AUTO_TABLE_FILL_LOCAL_STORAGE_KEY,
        label: '自动填表',
        requireContentHash: false,
        limit: AUTO_TABLE_FILL_PROCESSED_LIMIT_ACU,
    },
};

function resolveProcessedStore_ACU(chain?: any): ProcessedStore_ACU {
    return PROCESSED_STORES[chain as AutoChainProcessedKind_ACU] || PROCESSED_STORES.content_replacement;
}

function normalizeChainProcessedEntry_ACU(
    store: ProcessedStore_ACU,
    raw: any,
): AutoChainProcessedEntry_ACU | null {
    if (!raw || typeof raw !== 'object') return null;
    if (raw.messageId === null || raw.messageId === undefined || raw.messageId === '') return null;
    const contentHash = typeof raw.contentHash === 'string' ? raw.contentHash : '';
    if (store.requireContentHash && !contentHash) return null;
    return {
        chain: store.chain,
        messageIndex: Number.isInteger(raw.messageIndex) ? raw.messageIndex : -1,
        messageId: String(raw.messageId),
        contentHash,
        chatKey: typeof raw.chatKey === 'string' ? raw.chatKey : '',
        updatedAt: Number.isFinite(raw.updatedAt) ? Number(raw.updatedAt) : 0,
    };
}

export function trimChainProcessedEntries_ACU(
    chain: AutoChainProcessedKind_ACU,
    entries: any,
    limit?: number,
): AutoChainProcessedEntry_ACU[] {
    const store = resolveProcessedStore_ACU(chain);
    const list = Array.isArray(entries) ? entries : [];
    const byMessageId = new Map<string, AutoChainProcessedEntry_ACU>();

    list.forEach((raw) => {
        const entry = normalizeChainProcessedEntry_ACU(store, raw);
        if (!entry) return;
        const existing = byMessageId.get(entry.messageId);
        if (!existing || entry.updatedAt >= existing.updatedAt) {
            byMessageId.set(entry.messageId, entry);
        }
    });

    const configuredLimit = Number.isInteger(limit) && Number(limit) > 0 ? Number(limit) : store.limit;
    return Array.from(byMessageId.values())
        .sort((left, right) => right.updatedAt - left.updatedAt)
        .slice(0, configuredLimit);
}

export function saveChainProcessedEntries_ACU(
    chain: AutoChainProcessedKind_ACU,
    entries: any,
): AutoChainProcessedEntry_ACU[] {
    const store = resolveProcessedStore_ACU(chain);
    const normalized = trimChainProcessedEntries_ACU(store.chain, entries);
    const payload = { entries: normalized, updatedAt: Date.now() };

    try {
        const targetWindow = topLevelWindow_ACU || window;
        (targetWindow as any)[store.windowKey] = payload;
    } catch (error) {
        logDebug_ACU('[' + store.label + '] 写入浏览器侧自动链已处理集合失败（window）:', error);
    }

    try {
        localStorage.setItem(store.localStorageKey, JSON.stringify(payload));
    } catch (error) {
        logDebug_ACU('[' + store.label + '] 写入浏览器侧自动链已处理集合失败（localStorage）:', error);
    }

    return normalized;
}

export function loadChainProcessedEntries_ACU(
    chain: AutoChainProcessedKind_ACU,
): AutoChainProcessedEntry_ACU[] {
    const store = resolveProcessedStore_ACU(chain);

    try {
        const targetWindow = topLevelWindow_ACU || window;
        const windowCache = (targetWindow as any)[store.windowKey];
        if (Array.isArray(windowCache?.entries) && windowCache.entries.length > 0) {
            return trimChainProcessedEntries_ACU(store.chain, windowCache.entries);
        }
    } catch (error) {
        logDebug_ACU('[' + store.label + '] 读取浏览器侧自动链已处理集合失败（window）:', error);
    }

    try {
        const raw = localStorage.getItem(store.localStorageKey);
        if (raw) {
            const parsed = JSON.parse(raw);
            if (Array.isArray(parsed?.entries) && parsed.entries.length > 0) {
                return trimChainProcessedEntries_ACU(store.chain, parsed.entries);
            }
        }
    } catch (error) {
        logDebug_ACU('[' + store.label + '] 读取浏览器侧自动链已处理集合失败（localStorage）:', error);
    }

    return [];
}

export function findChainProcessedEntry_ACU(
    chain: AutoChainProcessedKind_ACU,
    messageId: any,
    chatKey = '',
): AutoChainProcessedEntry_ACU | null {
    if (messageId === null || messageId === undefined || messageId === '') return null;
    const store = resolveProcessedStore_ACU(chain);
    const target = String(messageId);
    const currentChatKey = typeof chatKey === 'string' ? chatKey : '';

    const entries = loadChainProcessedEntries_ACU(store.chain);
    for (let i = 0; i < entries.length; i++) {
        const entry = entries[i];
        if (entry.messageId !== target) continue;
        if (currentChatKey && entry.chatKey && currentChatKey !== entry.chatKey) continue;
        return entry;
    }
    return null;
}

export function recordChainProcessed_ACU(
    chain: AutoChainProcessedKind_ACU,
    payload: any,
): AutoChainProcessedEntry_ACU | null {
    const store = resolveProcessedStore_ACU(chain);
    const entry = normalizeChainProcessedEntry_ACU(store, Object.assign({ updatedAt: Date.now() }, payload));
    if (!entry) return null;

    const next = trimChainProcessedEntries_ACU(store.chain, [
        entry,
        ...loadChainProcessedEntries_ACU(store.chain),
    ]);
    saveChainProcessedEntries_ACU(store.chain, next);
    return entry;
}

export function clearChainProcessed_ACU(chain: AutoChainProcessedKind_ACU): void {
    const store = resolveProcessedStore_ACU(chain);
    try {
        const targetWindow = topLevelWindow_ACU || window;
        delete (targetWindow as any)[store.windowKey];
    } catch (error) {
        logDebug_ACU('[' + store.label + '] 清空浏览器侧自动链已处理集合失败（window）:', error);
    }

    try {
        localStorage.removeItem(store.localStorageKey);
    } catch (error) {
        logDebug_ACU('[' + store.label + '] 清空浏览器侧自动链已处理集合失败（localStorage）:', error);
    }
}

export function removeChainProcessedByMessageId_ACU(
    chain: AutoChainProcessedKind_ACU,
    messageId: any,
    chatKey = '',
): number {
    if (messageId === null || messageId === undefined || messageId === '') return 0;
    const store = resolveProcessedStore_ACU(chain);
    const target = String(messageId);
    const currentChatKey = typeof chatKey === 'string' ? chatKey : '';

    const entries = loadChainProcessedEntries_ACU(store.chain);
    const kept = entries.filter((entry) => {
        if (entry.messageId !== target) return true;
        if (currentChatKey && entry.chatKey && currentChatKey !== entry.chatKey) return true;
        return false;
    });
    const removed = entries.length - kept.length;
    if (removed > 0) saveChainProcessedEntries_ACU(store.chain, kept);
    return removed;
}

export function removeAutoChainProcessedForMessage_ACU(
    messageId: any,
    chatKey = '',
): { content_replacement: number; auto_table_fill: number } {
    return {
        content_replacement: removeChainProcessedByMessageId_ACU('content_replacement', messageId, chatKey),
        auto_table_fill: removeChainProcessedByMessageId_ACU('auto_table_fill', messageId, chatKey),
    };
}


export function trimAutoOptimizationProcessedEntries_ACU(
    entries: any,
    limit: number = AUTO_OPTIMIZATION_PROCESSED_LIMIT_ACU,
): AutoChainProcessedEntry_ACU[] {
    return trimChainProcessedEntries_ACU('content_replacement', entries, limit);
}

export function saveAutoOptimizationProcessedEntries_ACU(entries: any): AutoChainProcessedEntry_ACU[] {
    return saveChainProcessedEntries_ACU('content_replacement', entries);
}

export function loadAutoOptimizationProcessedEntries_ACU(): AutoChainProcessedEntry_ACU[] {
    return loadChainProcessedEntries_ACU('content_replacement');
}

export function findAutoOptimizationProcessedEntry_ACU(
    messageId: any,
    chatKey = '',
): AutoChainProcessedEntry_ACU | null {
    return findChainProcessedEntry_ACU('content_replacement', messageId, chatKey);
}

export function recordAutoOptimizationProcessed_ACU(payload: any): AutoChainProcessedEntry_ACU | null {
    return recordChainProcessed_ACU('content_replacement', payload);
}

export function clearAutoOptimizationProcessed_ACU(): void {
    clearChainProcessed_ACU('content_replacement');
}


export function trimAutoTableFillProcessedEntries_ACU(
    entries: any,
    limit: number = AUTO_TABLE_FILL_PROCESSED_LIMIT_ACU,
): AutoChainProcessedEntry_ACU[] {
    return trimChainProcessedEntries_ACU('auto_table_fill', entries, limit);
}

export function saveAutoTableFillProcessedEntries_ACU(entries: any): AutoChainProcessedEntry_ACU[] {
    return saveChainProcessedEntries_ACU('auto_table_fill', entries);
}

export function loadAutoTableFillProcessedEntries_ACU(): AutoChainProcessedEntry_ACU[] {
    return loadChainProcessedEntries_ACU('auto_table_fill');
}

export function findAutoTableFillProcessedEntry_ACU(
    messageId: any,
    chatKey = '',
): AutoChainProcessedEntry_ACU | null {
    return findChainProcessedEntry_ACU('auto_table_fill', messageId, chatKey);
}

export function recordAutoTableFillProcessed_ACU(payload: any): AutoChainProcessedEntry_ACU | null {
    return recordChainProcessed_ACU('auto_table_fill', payload);
}

export function clearAutoTableFillProcessed_ACU(): void {
    clearChainProcessed_ACU('auto_table_fill');
}
