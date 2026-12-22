/**
 * Tavern settings bridge: the authoritative configuration KV store.
 *
 * Read order: host `extensionSettings` namespace → IndexedDB mirror cache →
 * permitted browser `localStorage`. Write order: mutate the live host namespace
 * and invoke the host's debounced save synchronously, roll back on failure, and
 * mirror to IndexedDB (or the in-memory cache when IDB is unavailable) without
 * blocking the caller.
 */

import {
  ALLOW_LEGACY_LOCAL_STORAGE_MIGRATION,
  CONFIG_IDB_NAME,
  CONFIG_IDB_VERSION,
  FORBID_BROWSER_LOCAL_STORAGE_FOR_CONFIG,
  IDB_STORE_NAME,
  TAVERN_SETTINGS_NAMESPACE,
  TAVERN_SETTINGS_ROOT_KEY,
} from '../../core/constants';
import type { HostContext } from '../../core/types/host';
import type { StorageBackend, StoragePersistenceStatus } from '../../core/types/storage';
import { logDebug, logError, logWarn } from '../../core/utils/logger';
import {
  idbRequestToPromise,
  idbTransactionDone,
  isIndexedDbAvailable,
  openIdbDatabase,
  type IdbDatabaseLike,
} from './idb-temp';

interface HostWindowLike {
  SillyTavern?: {
    getContext?: () => HostContext | null | undefined;
  };
  saveSettingsDebounced?: () => unknown;
  saveSettings?: () => unknown;
  localStorage?: Storage;
}

function getHostWindow(): HostWindowLike | undefined {
  try {
    if (typeof window !== 'undefined') return window as unknown as HostWindowLike;
    return globalThis as unknown as HostWindowLike;
  } catch {
    return undefined;
  }
}

// ── Host settings bridge ────────────────────────────────────────────────────

let tavernExtensionSettingsRoot: Record<string, unknown> | null = null;
let tavernSaveSettingsFn: (() => unknown) | null = null;
/** Whether the missing-root warning has already been emitted in this state. */
let tavernRootUnavailableWarnReported = false;
let lastConfigPersistenceStatus: StoragePersistenceStatus = 'other';
let pendingSettingsReloadFromIdb = false;

export async function initTavernSettingsBridge(): Promise<boolean> {
  logDebug('[TavernStorage] 通过 SillyTavern.getContext() 获取设置对象...');
  try {
    const st = getHostWindow()?.SillyTavern;
    if (st && typeof st.getContext === 'function') {
      const ctx = st.getContext();
      if (ctx) {
        if (ctx.extensionSettings) {
          tavernExtensionSettingsRoot = ctx.extensionSettings;
          logDebug('[TavernStorage] extensionSettings 获取成功');
        } else {
          logWarn('[TavernStorage] getContext().extensionSettings 为空');
        }
        if (typeof ctx.saveSettingsDebounced === 'function') {
          tavernSaveSettingsFn = ctx.saveSettingsDebounced.bind(ctx);
          logDebug('[TavernStorage] saveSettingsDebounced 获取成功');
        } else {
          logWarn('[TavernStorage] getContext().saveSettingsDebounced 不是函数');
        }
      } else {
        logWarn('[TavernStorage] getContext() 返回空值');
      }
    } else {
      logWarn('[TavernStorage] SillyTavern.getContext 不可用');
    }
  } catch (error) {
    logError('[TavernStorage] 调用 getContext() 失败:', error);
  }
  logDebug(
    `[TavernStorage] 初始化完成: settings=${!!tavernExtensionSettingsRoot}, save=${!!tavernSaveSettingsFn}`,
  );
  return !!tavernExtensionSettingsRoot;
}

export function getTavernSettingsNamespace(): Record<string, unknown> | null {
  const root = tavernExtensionSettingsRoot;
  if (!root) {
    if (!tavernRootUnavailableWarnReported) {
      tavernRootUnavailableWarnReported = true;
      logWarn('[TavernStorage] 酒馆设置根对象不可用, 返回 null');
    }
    return null;
  }
  if (tavernRootUnavailableWarnReported) {
    tavernRootUnavailableWarnReported = false;
    logDebug('[TavernStorage] 酒馆设置根对象已恢复可用');
  }
  // Namespace and `__userscripts` container names are persisted legacy keys.
  let userscripts = root[TAVERN_SETTINGS_ROOT_KEY];
  if (!userscripts || typeof userscripts !== 'object' || Array.isArray(userscripts)) {
    userscripts = {};
    root[TAVERN_SETTINGS_ROOT_KEY] = userscripts;
  }
  const container = userscripts as Record<string, unknown>;
  let namespace = container[TAVERN_SETTINGS_NAMESPACE];
  if (!namespace || typeof namespace !== 'object' || Array.isArray(namespace)) {
    namespace = {};
    container[TAVERN_SETTINGS_NAMESPACE] = namespace;
  }
  return namespace as Record<string, unknown>;
}

/**
 * Invokes the host settings save hook. A synchronous `false` or thrown error
 * is `failed`; no hook at all is `memory` (value stays only in the namespace);
 * the host's own async debounce is treated as scheduled (`saved`).
 */
export function persistTavernSettings(): StoragePersistenceStatus {
  try {
    if (typeof tavernSaveSettingsFn === 'function') {
      return tavernSaveSettingsFn() === false ? 'failed' : 'saved';
    }
    const hostWindow = getHostWindow();
    if (typeof hostWindow?.saveSettingsDebounced === 'function') {
      return hostWindow.saveSettingsDebounced() === false ? 'failed' : 'saved';
    }
    if (typeof hostWindow?.saveSettings === 'function') {
      return hostWindow.saveSettings() === false ? 'failed' : 'saved';
    }
    logWarn('[TavernStorage] 找不到任何可用的 saveSettings 函数');
    return 'memory';
  } catch (error) {
    logWarn('[TavernStorage] 持久化到酒馆设置失败, 回退到内存模式:', error);
    return 'failed';
  }
}

// ── IndexedDB configuration mirror ──────────────────────────────────────────

const configIdbCache = new Map<string, string>();
const configIdbDeletedKeys = new Set<string>();
const pendingConfigIdbWrites = new Set<Promise<void>>();

let configIdbPromise: Promise<IdbDatabaseLike> | null = null;
let configIdbCacheLoaded = false;
let configIdbCacheLoadingPromise: Promise<void> | null = null;
let configIdbCacheLoadFailed = false;

export function openConfigDb(): Promise<IdbDatabaseLike | null> {
  if (!isIndexedDbAvailable()) return Promise.resolve(null);
  if (configIdbPromise) return configIdbPromise;
  let promise: Promise<IdbDatabaseLike>;
  promise = openIdbDatabase(CONFIG_IDB_NAME, CONFIG_IDB_VERSION, IDB_STORE_NAME).then((db) => {
    db.onversionchange = () => {
      db.close();
      if (configIdbPromise === promise) configIdbPromise = null;
    };
    return db;
  });
  configIdbPromise = promise;
  promise.catch(() => {
    if (configIdbPromise === promise) configIdbPromise = null;
  });
  return promise;
}

export function loadConfigIdbCache(): Promise<void> {
  if (configIdbCacheLoaded && !configIdbCacheLoadFailed) return Promise.resolve();
  if (configIdbCacheLoadingPromise) return configIdbCacheLoadingPromise;
  if (!isIndexedDbAvailable()) {
    configIdbCacheLoaded = true;
    return Promise.resolve();
  }
  const markLoadFailed = (error: unknown): void => {
    logWarn('[TavernStorage] IndexedDB 配置缓存加载失败:', error);
    configIdbCacheLoadFailed = true;
    configIdbCacheLoaded = true;
  };
  configIdbCacheLoadingPromise = (async () => {
    try {
      const db = await openConfigDb();
      if (!db) {
        configIdbCacheLoaded = true;
        return;
      }
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(IDB_STORE_NAME, 'readonly');
        const store = tx.objectStore(IDB_STORE_NAME);
        const request = store.openCursor();
        request.onsuccess = () => {
          const cursor = request.result;
          if (cursor) {
            const key = String(cursor.key);
            if (
              !configIdbDeletedKeys.has(key)
              && !configIdbCache.has(key)
              && typeof cursor.value === 'string'
            ) {
              configIdbCache.set(key, cursor.value);
            }
            cursor.continue();
          }
        };
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error ?? new Error('IndexedDB config cache load aborted'));
        tx.onerror = () => reject(tx.error ?? new Error('IndexedDB config cache load failed'));
      });
      configIdbCacheLoadFailed = false;
      configIdbCacheLoaded = true;
    } catch (error) {
      markLoadFailed(error);
    } finally {
      configIdbCacheLoadingPromise = null;
    }
  })();
  return configIdbCacheLoadingPromise;
}

export function ensureConfigIdbCacheLoaded(): Promise<void> {
  return loadConfigIdbCache();
}

export function isConfigIdbCacheLoaded(): boolean {
  return configIdbCacheLoaded;
}

export function isConfigIdbCacheLoadFailed(): boolean {
  return configIdbCacheLoadFailed;
}

export function getCachedConfigValue(key: string): string | null {
  const value = configIdbCache.get(key);
  return value === undefined ? null : value;
}

export async function setCachedConfigValue(key: string, value: string): Promise<void> {
  configIdbCache.set(key, value);
  configIdbDeletedKeys.delete(key);
  try {
    if (!isIndexedDbAvailable()) return;
    const db = await openConfigDb();
    if (!db) return;
    const tx = db.transaction(IDB_STORE_NAME, 'readwrite');
    const done = idbTransactionDone(tx);
    done.catch(() => {});
    const store = tx.objectStore(IDB_STORE_NAME);
    await idbRequestToPromise(store.put(value, key));
    await done;
  } catch (error) {
    logWarn('[TavernStorage] IndexedDB 配置 set 失败:', error);
  }
}

export async function removeCachedConfigValue(key: string): Promise<void> {
  configIdbCache.delete(key);
  configIdbDeletedKeys.add(key);
  try {
    if (!isIndexedDbAvailable()) return;
    const db = await openConfigDb();
    if (!db) return;
    const tx = db.transaction(IDB_STORE_NAME, 'readwrite');
    const done = idbTransactionDone(tx);
    done.catch(() => {});
    const store = tx.objectStore(IDB_STORE_NAME);
    await idbRequestToPromise(store.delete(key));
    await done;
  } catch (error) {
    logWarn('[TavernStorage] IndexedDB 配置 delete 失败:', error);
  }
}

function trackConfigIdbWrite(write: Promise<void>): void {
  pendingConfigIdbWrites.add(write);
  const cleanup = (): void => {
    pendingConfigIdbWrites.delete(write);
  };
  void write.then(cleanup, cleanup);
}

/** Waits for all fire-and-forget IDB mirror writes scheduled so far. */
export async function flushConfigIdbMirror(): Promise<void> {
  while (pendingConfigIdbWrites.size > 0) {
    await Promise.allSettled([...pendingConfigIdbWrites]);
  }
}

// ── Config storage backend ──────────────────────────────────────────────────

export interface ConfigStorageOptions {
  /** Overrides `FORBID_BROWSER_LOCAL_STORAGE_FOR_CONFIG` for this backend instance. */
  allowBrowserLocalStorage?: boolean;
}

export interface ConfigStorage extends StorageBackend {
  readonly isTavern: boolean;
  readonly persistent: boolean;
  readonly lastPersistenceStatus: StoragePersistenceStatus;
}

const DEFAULT_ALLOW_LOCAL_STORAGE = !FORBID_BROWSER_LOCAL_STORAGE_FOR_CONFIG;

function readLocalStorage(): Storage | null {
  try {
    return getHostWindow()?.localStorage ?? null;
  } catch {
    return null;
  }
}

function getPreviousCacheMirror(key: string, previous: unknown, hadPrevious: boolean): Promise<void> {
  if (!hadPrevious || previous === undefined) return removeCachedConfigValue(key);
  return setCachedConfigValue(key, typeof previous === 'string' ? previous : String(previous));
}

export function getConfigStorage(options: ConfigStorageOptions = {}): ConfigStorage {
  const allowLocalStorage = options.allowBrowserLocalStorage ?? DEFAULT_ALLOW_LOCAL_STORAGE;
  const localStorageForReads = (): Storage | null => (allowLocalStorage ? readLocalStorage() : null);

  return {
    get isTavern(): boolean {
      return !!getTavernSettingsNamespace();
    },

    get persistent(): boolean {
      return !!getTavernSettingsNamespace();
    },

    get lastPersistenceStatus(): StoragePersistenceStatus {
      return lastConfigPersistenceStatus;
    },

    getItem(key: string): string | null {
      const ns = getTavernSettingsNamespace();
      if (ns && Object.prototype.hasOwnProperty.call(ns, key)) {
        const value = ns[key];
        if (typeof value === 'string') return value;
        if (value === null || value === undefined) return null;
        return String(value);
      }
      const cached = getCachedConfigValue(key);
      if (cached !== null) return cached;
      const localStorage = localStorageForReads();
      if (localStorage) {
        try {
          return localStorage.getItem(key);
        } catch (error) {
          logWarn('[TavernStorage] localStorage 读取失败:', error);
        }
      }
      return null;
    },

    setItem(key: string, value: string): boolean {
      const ns = getTavernSettingsNamespace();
      const hasTavern = !!ns;
      const stringValue = String(value);
      if (!hasTavern) lastConfigPersistenceStatus = 'other';
      let status: StoragePersistenceStatus = 'saved';
      const hadPrevious = hasTavern && Object.prototype.hasOwnProperty.call(ns, key);
      const previous = hadPrevious ? ns[key] : undefined;

      if (hasTavern) {
        ns[key] = stringValue;
        status = persistTavernSettings();
        lastConfigPersistenceStatus = status;
        if (status === 'failed') {
          if (hadPrevious) ns[key] = previous;
          else delete ns[key];
        }
      } else {
        const localStorage = localStorageForReads();
        if (localStorage) {
          try {
            localStorage.setItem(key, stringValue);
          } catch (error) {
            logWarn('[TavernStorage] localStorage 写入失败:', error);
            return false;
          }
        }
      }

      if (hasTavern && status === 'failed') {
        trackConfigIdbWrite(getPreviousCacheMirror(key, previous, hadPrevious));
      } else {
        trackConfigIdbWrite(setCachedConfigValue(key, stringValue));
      }
      return !hasTavern || status !== 'failed';
    },

    removeItem(key: string): boolean {
      const ns = getTavernSettingsNamespace();
      const hasTavern = !!ns;
      if (!hasTavern) lastConfigPersistenceStatus = 'other';
      let status: StoragePersistenceStatus = 'saved';
      const hadPrevious = hasTavern && Object.prototype.hasOwnProperty.call(ns, key);
      const previous = hadPrevious ? ns[key] : undefined;

      if (hasTavern) {
        delete ns[key];
        status = persistTavernSettings();
        lastConfigPersistenceStatus = status;
        if (status === 'failed' && hadPrevious) ns[key] = previous;
      } else {
        const localStorage = localStorageForReads();
        if (localStorage) {
          try {
            localStorage.removeItem(key);
          } catch (error) {
            logWarn('[TavernStorage] localStorage 删除失败:', error);
            return false;
          }
        }
      }

      if (hasTavern && status === 'failed') {
        if (hadPrevious) trackConfigIdbWrite(getPreviousCacheMirror(key, previous, hadPrevious));
      } else {
        trackConfigIdbWrite(removeCachedConfigValue(key));
      }
      return !hasTavern || status !== 'failed';
    },
  };
}

// ── Legacy localStorage migration & state controls ──────────────────────────

export interface LegacyStorageMigrationOptions {
  /** Overrides `ALLOW_LEGACY_LOCAL_STORAGE_MIGRATION` (defaults to disabled). */
  allowLegacyMigration?: boolean;
}

/** Optionally moves a single legacy localStorage key into host storage. */
export function migrateKeyToTavernStorageIfNeeded(
  key: string,
  options: LegacyStorageMigrationOptions = {},
): boolean {
  const store = getConfigStorage();
  if (!store.isTavern) return false;
  if (store.getItem(key) !== null) return false;
  const allowed = options.allowLegacyMigration ?? ALLOW_LEGACY_LOCAL_STORAGE_MIGRATION;
  if (!allowed) return false;
  const legacyLocalStorage = readLocalStorage();
  if (!legacyLocalStorage) return false;
  let legacyValue: string | null = null;
  try {
    legacyValue = legacyLocalStorage.getItem(key);
  } catch {
    return false;
  }
  if (legacyValue === null || legacyValue === undefined) return false;
  if (!store.setItem(key, legacyValue) || store.lastPersistenceStatus !== 'saved') return false;
  try {
    legacyLocalStorage.removeItem(key);
  } catch {
    // Source cleanup is best-effort once the host copy is saved.
  }
  return true;
}

export function setPendingSettingsReloadFromIdb(value: boolean): void {
  pendingSettingsReloadFromIdb = value;
}

export function isPendingSettingsReloadFromIdb(): boolean {
  return pendingSettingsReloadFromIdb;
}

/** Test-only reset of every module-level state and cache. */
export function resetTavernStorageForTests(): void {
  tavernExtensionSettingsRoot = null;
  tavernSaveSettingsFn = null;
  tavernRootUnavailableWarnReported = false;
  lastConfigPersistenceStatus = 'other';
  pendingSettingsReloadFromIdb = false;
  configIdbCache.clear();
  configIdbDeletedKeys.clear();
  pendingConfigIdbWrites.clear();
  configIdbPromise = null;
  configIdbCacheLoaded = false;
  configIdbCacheLoadFailed = false;
  configIdbCacheLoadingPromise = null;
}
