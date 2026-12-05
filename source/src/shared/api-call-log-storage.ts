/**
 * shared/api-call-log-storage.ts — API 调用日志本地持久化适配器
 *
 * 偏好项（保存条数：1 / 3 / 5 / 10 / 20）写入 localStorage（体积极小，启动即可同步读取）；
 * 最近 N 条日志内容优先写入独立 IndexedDB，避免大体积提示词/回复挤占宿主 localStorage 配额；
 * 当 IndexedDB 不可用时，按安全体积上限回退到 localStorage。
 */

import { SCRIPT_ID_PREFIX_ACU } from './constants';
import { topLevelWindow_ACU } from './env';
import { idbRequestToPromise_ACU, isIndexedDbAvailable_ACU } from './idb-import-temp';
import type { ApiCallLogEntry_ACU } from './api-call-log';

export const API_CALL_LOG_PERSIST_LIMIT_OPTIONS_ACU = [1, 3, 5, 10, 20] as const;
export type ApiCallLogPersistLimit_ACU = typeof API_CALL_LOG_PERSIST_LIMIT_OPTIONS_ACU[number];
export const DEFAULT_API_CALL_LOG_PERSIST_LIMIT_ACU: ApiCallLogPersistLimit_ACU = 5;

export const API_CALL_LOG_PERSIST_LIMIT_STORAGE_KEY_ACU = 'acu_api_call_log_persist_limit_v1';
export const API_CALL_LOG_FALLBACK_STORAGE_KEY_ACU = 'acu_api_call_log_entries_v1';

const API_CALL_LOG_IDB_NAME_ACU = `${SCRIPT_ID_PREFIX_ACU}_apiCallLog_v1`;
const API_CALL_LOG_IDB_STORE_ACU = 'kv';
const API_CALL_LOG_IDB_KEY_ACU = 'entries';
const FALLBACK_MAX_JSON_CHARS_ACU = 512_000;

let _dbPromise: Promise<any> | null = null;

export function normalizeApiCallLogPersistLimit_ACU(value: unknown): ApiCallLogPersistLimit_ACU {
  const num = Number(value);
  if ((API_CALL_LOG_PERSIST_LIMIT_OPTIONS_ACU as readonly number[]).includes(num)) {
    return num as ApiCallLogPersistLimit_ACU;
  }
  return DEFAULT_API_CALL_LOG_PERSIST_LIMIT_ACU;
}

function getLocalStorageSafe_ACU(): Storage | null {
  try {
    const win = (topLevelWindow_ACU || (typeof window !== 'undefined' ? window : null)) as any;
    if (win?.localStorage) return win.localStorage as Storage;
  } catch { /* 跨域或受限环境 */ }
  try {
    if (typeof localStorage !== 'undefined') return localStorage;
  } catch { /* 忽略 */ }
  return null;
}

export function readApiCallLogPersistLimit_ACU(): ApiCallLogPersistLimit_ACU {
  try {
    const storage = getLocalStorageSafe_ACU();
    const raw = storage?.getItem(API_CALL_LOG_PERSIST_LIMIT_STORAGE_KEY_ACU);
    if (raw === null || raw === undefined || raw === '') return DEFAULT_API_CALL_LOG_PERSIST_LIMIT_ACU;
    return normalizeApiCallLogPersistLimit_ACU(Number(raw));
  } catch {
    return DEFAULT_API_CALL_LOG_PERSIST_LIMIT_ACU;
  }
}

export function writeApiCallLogPersistLimit_ACU(limit: ApiCallLogPersistLimit_ACU): void {
  try {
    const storage = getLocalStorageSafe_ACU();
    storage?.setItem(API_CALL_LOG_PERSIST_LIMIT_STORAGE_KEY_ACU, String(limit));
  } catch { /* 存储不可用时仅保持内存偏好 */ }
}

function idbTxComplete_ACU(tx: any): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted'));
    tx.onerror = () => reject(tx.error || new Error('IndexedDB transaction failed'));
  });
}

function openApiCallLogDb_ACU(): Promise<any> {
  if (!isIndexedDbAvailable_ACU()) return Promise.resolve(null);
  if (_dbPromise) return _dbPromise;
  _dbPromise = new Promise((resolve, reject) => {
    try {
      const req = (topLevelWindow_ACU as any).indexedDB.open(API_CALL_LOG_IDB_NAME_ACU, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(API_CALL_LOG_IDB_STORE_ACU)) {
          db.createObjectStore(API_CALL_LOG_IDB_STORE_ACU);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || new Error('IndexedDB open failed'));
    } catch (e) {
      reject(e);
    }
  });
  _dbPromise.catch(() => { _dbPromise = null; });
  return _dbPromise;
}

function sanitizeLoadedEntries_ACU(raw: unknown): ApiCallLogEntry_ACU[] {
  if (!Array.isArray(raw)) return [];
  const valid: ApiCallLogEntry_ACU[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const id = Number(obj.id);
    const startedAt = Number(obj.startedAt);
    if (!Number.isFinite(id) || !Number.isFinite(startedAt)) continue;
    const channel = obj.channel === 'direct' ? 'direct' : 'tavern';
    const kind = (['chat', 'models', 'embedding', 'rerank'] as const).includes(obj.kind as any)
      ? (obj.kind as ApiCallLogEntry_ACU['kind'])
      : 'chat';
    const rawStatus = obj.status;
    // 上次会话遗留的进行中记录已不可能再收到响应，恢复时收口为已取消
    const status: ApiCallLogEntry_ACU['status'] = rawStatus === 'success' || rawStatus === 'error' || rawStatus === 'aborted'
      ? rawStatus
      : 'aborted';
    const headers = Array.isArray(obj.requestHeaders)
      ? obj.requestHeaders
        .filter((h: any) => h && typeof h === 'object' && typeof h.name === 'string')
        .map((h: any) => ({ name: String(h.name), value: String(h.value ?? '') }))
      : [];
    const entry: ApiCallLogEntry_ACU = {
      id,
      startedAt,
      ...(typeof obj.finishedAt === 'number' && Number.isFinite(obj.finishedAt) ? { finishedAt: obj.finishedAt } : {}),
      ...(typeof obj.durationMs === 'number' && Number.isFinite(obj.durationMs) ? { durationMs: obj.durationMs } : {}),
      status,
      channel,
      kind,
      source: typeof obj.source === 'string' && obj.source ? obj.source : 'AI 调用',
      ...(typeof obj.presetName === 'string' && obj.presetName ? { presetName: obj.presetName } : {}),
      model: typeof obj.model === 'string' ? obj.model : '',
      ...(typeof obj.format === 'string' && obj.format ? { format: obj.format } : {}),
      stream: obj.stream === true,
      method: typeof obj.method === 'string' && obj.method ? obj.method : 'POST',
      url: typeof obj.url === 'string' ? obj.url : '',
      ...(typeof obj.proxyPath === 'string' && obj.proxyPath ? { proxyPath: obj.proxyPath } : {}),
      ...(typeof obj.httpStatus === 'number' && Number.isFinite(obj.httpStatus) ? { httpStatus: obj.httpStatus } : {}),
      requestHeaders: headers,
      ...(Array.isArray(obj.requestMessages) ? { requestMessages: obj.requestMessages as ApiCallLogEntry_ACU['requestMessages'] } : {}),
      ...(typeof obj.requestBodyText === 'string' ? { requestBodyText: obj.requestBodyText } : {}),
      ...(typeof obj.responseText === 'string' ? { responseText: obj.responseText } : {}),
      ...(typeof obj.reasoningText === 'string' ? { reasoningText: obj.reasoningText } : {}),
      ...(Array.isArray(obj.responseToolCalls) ? { responseToolCalls: obj.responseToolCalls as ApiCallLogEntry_ACU['responseToolCalls'] } : {}),
      ...(typeof obj.responseRawText === 'string' ? { responseRawText: obj.responseRawText } : {}),
      ...(typeof obj.error === 'string' && obj.error
        ? { error: obj.error }
        : (rawStatus === 'pending' ? { error: '页面刷新或关闭时请求尚未完成' } : {})),
      ...(obj.usage && typeof obj.usage === 'object' ? { usage: obj.usage as ApiCallLogEntry_ACU['usage'] } : {}),
    };
    valid.push(entry);
  }
  return valid;
}

function saveFallbackEntries_ACU(entries: ApiCallLogEntry_ACU[]): void {
  const storage = getLocalStorageSafe_ACU();
  if (!storage) return;
  if (entries.length === 0) {
    try { storage.removeItem(API_CALL_LOG_FALLBACK_STORAGE_KEY_ACU); } catch { /* 忽略 */ }
    return;
  }
  // 回退路径按安全体积上限裁剪最旧条目，避免挤占宿主 localStorage 配额
  let slice = entries.slice();
  while (slice.length > 0) {
    try {
      const json = JSON.stringify(slice);
      if (json.length <= FALLBACK_MAX_JSON_CHARS_ACU) {
        storage.setItem(API_CALL_LOG_FALLBACK_STORAGE_KEY_ACU, json);
        return;
      }
    } catch { /* 降级继续裁剪 */ }
    if (slice.length === 1) {
      // 单条仍超限时裁掉原始大块字段，至少保留摘要与错误信息
      const slim = {
        ...slice[0],
        ...(slice[0].requestBodyText ? { requestBodyText: `${slice[0].requestBodyText.slice(0, 16_000)}\n…（本地回退存储已精简）` } : {}),
        ...(slice[0].responseRawText ? { responseRawText: `${slice[0].responseRawText.slice(0, 16_000)}\n…（本地回退存储已精简）` } : {}),
      };
      try {
        storage.setItem(API_CALL_LOG_FALLBACK_STORAGE_KEY_ACU, JSON.stringify([slim]));
      } catch { /* 配额已满则静默退回仅内存 */ }
      return;
    }
    slice = slice.slice(1);
  }
}

function loadFallbackEntries_ACU(): ApiCallLogEntry_ACU[] {
  try {
    const storage = getLocalStorageSafe_ACU();
    const raw = storage?.getItem(API_CALL_LOG_FALLBACK_STORAGE_KEY_ACU);
    if (!raw) return [];
    return sanitizeLoadedEntries_ACU(JSON.parse(raw));
  } catch {
    return [];
  }
}

export async function loadPersistedApiCallLogs_ACU(): Promise<ApiCallLogEntry_ACU[]> {
  try {
    const db = await openApiCallLogDb_ACU();
    if (db) {
      const tx = db.transaction(API_CALL_LOG_IDB_STORE_ACU, 'readonly');
      const store = tx.objectStore(API_CALL_LOG_IDB_STORE_ACU);
      const data = await idbRequestToPromise_ACU(store.get(API_CALL_LOG_IDB_KEY_ACU));
      if (Array.isArray(data)) return sanitizeLoadedEntries_ACU(data);
    }
  } catch { /* 回退 localStorage */ }
  return loadFallbackEntries_ACU();
}

export async function savePersistedApiCallLogs_ACU(entries: ApiCallLogEntry_ACU[]): Promise<void> {
  const plain = entries.length ? JSON.parse(JSON.stringify(entries)) as ApiCallLogEntry_ACU[] : [];
  try {
    const db = await openApiCallLogDb_ACU();
    if (db) {
      const tx = db.transaction(API_CALL_LOG_IDB_STORE_ACU, 'readwrite');
      const done = idbTxComplete_ACU(tx);
      done.catch(() => {});
      const store = tx.objectStore(API_CALL_LOG_IDB_STORE_ACU);
      if (plain.length === 0) {
        await idbRequestToPromise_ACU(store.delete(API_CALL_LOG_IDB_KEY_ACU));
      } else {
        await idbRequestToPromise_ACU(store.put(plain, API_CALL_LOG_IDB_KEY_ACU));
      }
      await done;
      // 主存储写成功后清理回退键，避免旧快照残留
      try { getLocalStorageSafe_ACU()?.removeItem(API_CALL_LOG_FALLBACK_STORAGE_KEY_ACU); } catch { /* 忽略 */ }
      return;
    }
  } catch { /* IndexedDB 失败时回退 localStorage */ }
  saveFallbackEntries_ACU(plain);
}

export async function clearPersistedApiCallLogs_ACU(): Promise<void> {
  try {
    const db = await openApiCallLogDb_ACU();
    if (db) {
      const tx = db.transaction(API_CALL_LOG_IDB_STORE_ACU, 'readwrite');
      const done = idbTxComplete_ACU(tx);
      done.catch(() => {});
      const store = tx.objectStore(API_CALL_LOG_IDB_STORE_ACU);
      await idbRequestToPromise_ACU(store.delete(API_CALL_LOG_IDB_KEY_ACU));
      await done;
    }
  } catch { /* 忽略 */ }
  try {
    getLocalStorageSafe_ACU()?.removeItem(API_CALL_LOG_FALLBACK_STORAGE_KEY_ACU);
  } catch { /* 忽略 */ }
}

/** 仅供测试重置存储连接与本地键。 */
export function _resetApiCallLogStorageForTesting_ACU(): void {
  _dbPromise = null;
  try {
    const storage = getLocalStorageSafe_ACU();
    storage?.removeItem(API_CALL_LOG_PERSIST_LIMIT_STORAGE_KEY_ACU);
    storage?.removeItem(API_CALL_LOG_FALLBACK_STORAGE_KEY_ACU);
  } catch { /* 忽略 */ }
}
