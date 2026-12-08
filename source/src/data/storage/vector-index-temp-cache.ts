import type { SummaryVectorIndexShard_ACU } from '../../service/vector/summary-vector-index-types';

const DB_NAME_ACU = 'TavernDB_ACU_VectorTempCache';
const DB_VERSION_ACU = 2;
const STORE_NAME_ACU = 'shards';

/**
 * P7：临时缓存字节预算。超出预算时按 lastAccessAt 从最旧开始淘汰（LRU），
 * 防止跨聊天累积导致 IndexedDB 无界增长。缓存 miss 只意味着回源外置权威文件。
 */
const VECTOR_TEMP_CACHE_MAX_BYTES_ACU = 64 * 1024 * 1024;
const VECTOR_TEMP_CACHE_TRIM_THROTTLE_MS_ACU = 60_000;
let lastTempCacheTrimAt_ACU = 0;
const TEMP_CACHE_TOUCH_INTERVAL_MS_ACU = 60_000;

interface CachedShardRecord_ACU {
    key: string;
    indexId: string;
    chatKey?: string;
    shardId: string;
    shard: SummaryVectorIndexShard_ACU;
    byteSize: number;
    checksum: string;
    lastAccessAt: number;
    createdAt: number;
}

function isIdbAvailable_ACU(): boolean {
    return typeof indexedDB !== 'undefined';
}

/** open 挂起兜底超时。versionchange 死锁时 Promise 不允许永久 pending。 */
const IDB_OPEN_TIMEOUT_MS_ACU = 10_000;

function openDb_ACU(): Promise<IDBDatabase> {
    return new Promise((resolve, reject) => {
        if (!isIdbAvailable_ACU()) {
            reject(new Error('IndexedDB 不可用'));
            return;
        }
        const request = indexedDB.open(DB_NAME_ACU, DB_VERSION_ACU);
        let settled = false;
        const settle = (): boolean => {
            if (settled) return false;
            settled = true;
            clearTimeout(openTimer);
            return true;
        };
        const openTimer = setTimeout(() => {
            if (!settle()) return;
            reject(new Error(`打开向量临时缓存超时（${IDB_OPEN_TIMEOUT_MS_ACU}ms）：升级可能被 versionchange 永久挂起`));
        }, IDB_OPEN_TIMEOUT_MS_ACU);
        request.onblocked = () => {
            if (!settle()) return;
            reject(new Error('IndexedDB 升级被其他标签页阻塞'));
        };
        request.onupgradeneeded = () => {
            const db = request.result;
            let store: IDBObjectStore;
            if (!db.objectStoreNames.contains(STORE_NAME_ACU)) {
                store = db.createObjectStore(STORE_NAME_ACU, { keyPath: 'key' });
                store.createIndex('indexId', 'indexId', { unique: false });
                store.createIndex('lastAccessAt', 'lastAccessAt', { unique: false });
            } else {
                store = request.transaction!.objectStore(STORE_NAME_ACU);
            }
            if (!store.indexNames.contains('chatKey')) store.createIndex('chatKey', 'chatKey');
        };
        request.onsuccess = () => {
            const db = request.result;
            if (!settle()) { db.close(); return; }
            db.onversionchange = () => db.close();
            resolve(db);
        };
        request.onerror = () => {
            if (!settle()) return;
            reject(request.error || new Error('打开向量临时缓存失败'));
        };
    });
}

function makeKey_ACU(indexId: string, shardId: string): string {
    return `${indexId}::${shardId}`;
}

async function runStore_ACU<T>(runner: (store: IDBObjectStore) => IDBRequest<T>, mode: IDBTransactionMode = 'readwrite'): Promise<T> {
    const db = await openDb_ACU();
    try {
        return await new Promise<T>((resolve, reject) => {
            const tx = db.transaction(STORE_NAME_ACU, mode);
            const request = runner(tx.objectStore(STORE_NAME_ACU));
            tx.oncomplete = () => resolve(request.result);
            tx.onabort = () => reject(tx.error || new Error('向量临时缓存事务已中止'));
        });
    } finally {
        db.close();
    }
}

/** 重读存活记录只补 lastAccessAt 与缺失的 chatKey（旧 v1 shard 靠它支持按聊天清理），不覆盖期间写入的新 payload。尽力而为。 */
async function touchCachedShard_ACU(key: string, chatKey: string, now: number): Promise<void> {
    try {
        await runStore_ACU<unknown>((store) => {
            const request = store.get(key);
            request.onsuccess = () => {
                const live = request.result as CachedShardRecord_ACU | undefined;
                if (!live?.shard) return;
                store.put({
                    ...live,
                    ...(chatKey && !live.chatKey ? { chatKey } : {}),
                    lastAccessAt: Math.max(Number(live.lastAccessAt || 0), now),
                });
            };
            return request;
        });
    } catch {
        // 续期失败只影响淘汰顺序与按聊天清理覆盖面，不应让已命中的读取失败。
    }
}

export async function getVectorIndexCachedShard_ACU(indexId: string, shardId: string, expectedChecksum = '', chatKey = ''): Promise<SummaryVectorIndexShard_ACU | null> {
    try {
        const key = makeKey_ACU(indexId, shardId);
        const normalizedExpectedChecksum = String(expectedChecksum || '').trim();
        const record = await runStore_ACU<CachedShardRecord_ACU | undefined>((store) => store.get(key), 'readonly');
        if (!record?.shard || (chatKey && record.chatKey && record.chatKey !== chatKey)) return null;
        if (normalizedExpectedChecksum && String(record.checksum || '') !== normalizedExpectedChecksum) {
            return null;
        }
        const now = Date.now();
        if ((chatKey && !record.chatKey) || now - Number(record.lastAccessAt || 0) >= TEMP_CACHE_TOUCH_INTERVAL_MS_ACU) {
            await touchCachedShard_ACU(key, chatKey, now);
        }
        return record.shard;
    } catch {
        return null;
    }
}

export async function putVectorIndexCachedShard_ACU(
    indexId: string,
    shardId: string,
    shard: SummaryVectorIndexShard_ACU,
    checksum = '',
    chatKey = '',
): Promise<void> {
    try {
        const json = JSON.stringify(shard || {});
        const now = Date.now();
        const record: CachedShardRecord_ACU = {
            key: makeKey_ACU(indexId, shardId),
            indexId,
            ...(chatKey ? { chatKey } : {}),
            shardId,
            shard,
            byteSize: new Blob([json]).size,
            checksum,
            lastAccessAt: now,
            createdAt: now,
        };
        await runStore_ACU<IDBValidKey>((store) => store.put(record));
        if (Date.now() - lastTempCacheTrimAt_ACU >= VECTOR_TEMP_CACHE_TRIM_THROTTLE_MS_ACU) {
            lastTempCacheTrimAt_ACU = Date.now();
            void trimVectorIndexTempCacheToBudget_ACU().catch((): undefined => undefined);
        }
    } catch {
        // 临时缓存失败不应影响权威外置文件链路。
    }
}

/**
 * 按 lastAccessAt 从最旧开始淘汰，直到总字节数回到预算内。
 * 实现为两趟 cursor：第一趟只读统计总量，第二趟按时间升序删除到位，
 * 避免在单个 readwrite 事务里长时间持锁。
 */
export async function trimVectorIndexTempCacheToBudget_ACU(
    maxBytes: number = VECTOR_TEMP_CACHE_MAX_BYTES_ACU,
): Promise<void> {
    try {
        const { bytes } = await estimateVectorIndexTempCache_ACU();
        if (bytes <= maxBytes) return;
        let bytesToFree = bytes - maxBytes;
        const db = await openDb_ACU();
        await new Promise<void>((resolve, reject) => {
            const tx = db.transaction(STORE_NAME_ACU, 'readwrite');
            const store = tx.objectStore(STORE_NAME_ACU);
            const request = store.index('lastAccessAt').openCursor();
            request.onsuccess = () => {
                const cursor = request.result;
                if (cursor && bytesToFree > 0) {
                    const record = cursor.value as CachedShardRecord_ACU;
                    bytesToFree -= Math.max(0, Number(record.byteSize) || 0);
                    cursor.delete();
                    cursor.continue();
                }
            };
            request.onerror = () => reject(request.error || new Error('向量临时缓存 LRU 淘汰失败'));
            tx.oncomplete = () => {
                db.close();
                resolve();
            };
            tx.onerror = () => {
                db.close();
                reject(tx.error || new Error('向量临时缓存 LRU 淘汰事务失败'));
            };
            tx.onabort = tx.onerror;
        });
    } catch {
        // 淘汰失败不影响读写链路，下次 put 会再次尝试。
    }
}

/** 返回值即失败通道：false 表示该 indexId 的临时缓存未清干净，调用方须据此告警。 */
export async function deleteVectorIndexCacheByIndex_ACU(indexId: string): Promise<boolean> {
    return deleteVectorIndexCachedShards_ACU('indexId', indexId);
}

export async function deleteVectorIndexCacheByChat_ACU(chatKey: string): Promise<boolean> {
    if (!chatKey) return false;
    if (!isIdbAvailable_ACU()) return true;
    return deleteVectorIndexCachedShards_ACU('chatKey', chatKey);
}

export async function hasVectorIndexCacheByChat_ACU(chatKey: string): Promise<boolean> {
    if (!chatKey || !isIdbAvailable_ACU()) return false;
    try {
        return (await runStore_ACU(store => store.index('chatKey').getKey(chatKey), 'readonly')) !== undefined;
    } catch {
        return false;
    }
}

async function deleteVectorIndexCachedShards_ACU(index: 'indexId' | 'chatKey', key: string): Promise<boolean> {
    try {
        const db = await openDb_ACU();
        await new Promise<void>((resolve, reject) => {
            const tx = db.transaction(STORE_NAME_ACU, 'readwrite');
            const store = tx.objectStore(STORE_NAME_ACU);
            const request = store.index(index).openCursor(IDBKeyRange.only(key));
            request.onsuccess = () => {
                const cursor = request.result;
                if (cursor) {
                    cursor.delete();
                    cursor.continue();
                }
            };
            request.onerror = () => reject(request.error || new Error('清理向量临时缓存失败'));
            tx.oncomplete = () => {
                db.close();
                resolve();
            };
            tx.onerror = () => {
                db.close();
                reject(tx.error || new Error('清理向量临时缓存事务失败'));
            };
            tx.onabort = tx.onerror;
        });
        return true;
    } catch {
        return false;
    }
}

/** 返回值即失败通道：false 表示整表清空失败，调用方须据此告警。 */
export async function clearVectorIndexTempCache_ACU(): Promise<boolean> {
    try {
        const db = await openDb_ACU();
        await new Promise<void>((resolve, reject) => {
            const tx = db.transaction(STORE_NAME_ACU, 'readwrite');
            const store = tx.objectStore(STORE_NAME_ACU);
            const request = store.clear();
            request.onerror = () => reject(request.error || new Error('清空向量临时缓存失败'));
            tx.oncomplete = () => {
                db.close();
                resolve();
            };
            tx.onerror = () => {
                db.close();
                reject(tx.error || new Error('清空向量临时缓存事务失败'));
            };
            tx.onabort = tx.onerror;
        });
        return true;
    } catch {
        return false;
    }
}

export async function estimateVectorIndexTempCache_ACU(indexId?: string): Promise<{ bytes: number; count: number }> {
    try {
        const targetIndexId = String(indexId || '').trim();
        const db = await openDb_ACU();
        return await new Promise((resolve, reject) => {
            let bytes = 0;
            let count = 0;
            const tx = db.transaction(STORE_NAME_ACU, 'readonly');
            const store = tx.objectStore(STORE_NAME_ACU);
            const source = targetIndexId ? store.index('indexId') : store;
            const request = targetIndexId
                ? source.openCursor(IDBKeyRange.only(targetIndexId))
                : source.openCursor();
            request.onsuccess = () => {
                const cursor = request.result;
                if (cursor) {
                    const record = cursor.value as CachedShardRecord_ACU;
                    bytes += Math.max(0, Number(record.byteSize) || 0);
                    count += 1;
                    cursor.continue();
                }
            };
            request.onerror = () => reject(request.error || new Error('估算向量临时缓存失败'));
            tx.oncomplete = () => {
                db.close();
                resolve({ bytes, count });
            };
            tx.onerror = () => {
                db.close();
                reject(tx.error || new Error('估算向量临时缓存事务失败'));
            };
            tx.onabort = tx.onerror;
        });
    } catch {
        return { bytes: 0, count: 0 };
    }
}
