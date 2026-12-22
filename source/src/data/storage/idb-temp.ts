/**
 * IndexedDB temporary import storage plus shared low-level IDB helpers.
 *
 * Import staging state (chunk payloads, resume markers) is scratch data: it may
 * live in IndexedDB when available and silently degrades to an in-memory map
 * so an import can finish within the current session.
 */

import {
  IDB_STORE_NAME,
  IMPORT_TEMP_IDB_NAME,
  IMPORT_TEMP_IDB_VERSION,
} from '../../core/constants';
import { logWarn } from '../../core/utils/logger';

// ── Minimal structural IDB contracts (avoid DOM-lib coupling) ──────────────

export interface IdbCursorLike {
  key: string;
  value: unknown;
  continue(): void;
}

export interface IdbRequestLike<T = unknown> {
  result?: T;
  error?: unknown;
  onsuccess?: (() => void) | null;
  onerror?: (() => void) | null;
  onupgradeneeded?: (() => void) | null;
}

export interface IdbObjectStoreLike {
  get(key: string): IdbRequestLike;
  put(value: unknown, key: string): IdbRequestLike;
  delete(key: string): IdbRequestLike;
  openCursor(): IdbRequestLike<IdbCursorLike | null>;
}

export interface IdbTransactionLike {
  error?: unknown;
  oncomplete?: (() => void) | null;
  onabort?: (() => void) | null;
  onerror?: (() => void) | null;
  objectStore(name: string): IdbObjectStoreLike;
}

export interface IdbDatabaseLike {
  readonly objectStoreNames: { contains(name: string): boolean };
  createObjectStore(name: string): unknown;
  transaction(storeName: string, mode: 'readonly' | 'readwrite'): IdbTransactionLike;
  close(): void;
  onversionchange?: (() => void) | null;
}

export interface IdbFactoryLike {
  open(name: string, version?: number): IdbRequestLike<IdbDatabaseLike>;
}

function getHostWindow(): Record<string, unknown> | undefined {
  try {
    if (typeof window !== 'undefined') return window as unknown as Record<string, unknown>;
    return globalThis as unknown as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

function getIndexedDb(): IdbFactoryLike | null {
  const candidate = getHostWindow()?.indexedDB as Partial<IdbFactoryLike> | undefined;
  return candidate && typeof candidate.open === 'function' ? (candidate as IdbFactoryLike) : null;
}

export function isIndexedDbAvailable(): boolean {
  return getIndexedDb() !== null;
}

export function idbRequestToPromise<T = unknown>(request: IdbRequestLike<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result as T);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed'));
  });
}

/** Write transactions settle on `complete`; request success alone can still abort. */
export function idbTransactionDone(transaction: IdbTransactionLike): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => reject(transaction.error ?? new Error('IndexedDB transaction aborted'));
    transaction.onerror = () => reject(transaction.error ?? new Error('IndexedDB transaction failed'));
  });
}

/** Opens a KV database, creating the object store on first open/upgrade. */
export function openIdbDatabase(
  dbName: string,
  version: number,
  storeName: string = IDB_STORE_NAME,
): Promise<IdbDatabaseLike> {
  const indexedDb = getIndexedDb();
  if (!indexedDb) return Promise.reject(new Error('IndexedDB unavailable'));
  return new Promise<IdbDatabaseLike>((resolve, reject) => {
    try {
      const request = indexedDb.open(dbName, version);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (db && !db.objectStoreNames.contains(storeName)) {
          db.createObjectStore(storeName);
        }
      };
      request.onsuccess = () => {
        const db = request.result;
        if (!db) {
          reject(new Error('IndexedDB open failed'));
          return;
        }
        resolve(db);
      };
      request.onerror = () => reject(request.error ?? new Error('IndexedDB open failed'));
    } catch (error) {
      reject(error);
    }
  });
}

// ── Import temp storage ─────────────────────────────────────────────────────

const importTempMemory = new Map<string, unknown>();
let importTempDbPromise: Promise<IdbDatabaseLike> | null = null;

export function openImportTempDb(): Promise<IdbDatabaseLike | null> {
  if (!isIndexedDbAvailable()) return Promise.resolve(null);
  if (importTempDbPromise) return importTempDbPromise;
  const promise = openIdbDatabase(IMPORT_TEMP_IDB_NAME, IMPORT_TEMP_IDB_VERSION, IDB_STORE_NAME);
  importTempDbPromise = promise;
  // Rejected open promises must not be cached, otherwise IDB never retries.
  promise.catch(() => {
    if (importTempDbPromise === promise) importTempDbPromise = null;
  });
  return promise;
}

async function idbTempGet(key: string): Promise<unknown> {
  const db = await openImportTempDb();
  if (!db) return undefined;
  const tx = db.transaction(IDB_STORE_NAME, 'readonly');
  const store = tx.objectStore(IDB_STORE_NAME);
  return idbRequestToPromise(store.get(key));
}

async function idbTempSet(key: string, value: unknown): Promise<void> {
  const db = await openImportTempDb();
  if (!db) throw new Error('IndexedDB unavailable');
  const tx = db.transaction(IDB_STORE_NAME, 'readwrite');
  const done = idbTransactionDone(tx);
  // Pre-attach handler: a failing request may throw before `done` is awaited.
  done.catch(() => {});
  const store = tx.objectStore(IDB_STORE_NAME);
  await idbRequestToPromise(store.put(value, key));
  await done;
}

async function idbTempDelete(key: string): Promise<void> {
  const db = await openImportTempDb();
  if (!db) return;
  const tx = db.transaction(IDB_STORE_NAME, 'readwrite');
  const done = idbTransactionDone(tx);
  done.catch(() => {});
  const store = tx.objectStore(IDB_STORE_NAME);
  await idbRequestToPromise(store.delete(key));
  await done;
}

export async function saveTempImport<T>(key: string, value: T): Promise<void> {
  try {
    if (isIndexedDbAvailable()) {
      const previous = importTempMemory.get(key);
      await idbTempSet(key, value);
      // Only drop the memory copy if no fallback write replaced it meanwhile.
      if (importTempMemory.get(key) === previous) importTempMemory.delete(key);
      return;
    }
  } catch (error) {
    logWarn('[外部导入] IndexedDB set 失败，将回退到"仅内存暂存"(不落盘):', error);
  }
  importTempMemory.set(key, value);
}

export async function loadTempImport<T>(key: string): Promise<T | null> {
  try {
    if (isIndexedDbAvailable()) {
      const value = await idbTempGet(key);
      if (typeof value !== 'undefined') return value as T;
    }
  } catch (error) {
    logWarn('[外部导入] IndexedDB get 失败，将回退到"仅内存暂存"(不落盘):', error);
  }
  return importTempMemory.has(key) ? (importTempMemory.get(key) as T) : null;
}

export async function clearTempImport(key: string): Promise<void> {
  try {
    if (isIndexedDbAvailable()) {
      await idbTempDelete(key);
    }
  } catch (error) {
    logWarn('[外部导入] IndexedDB delete 失败，将继续清理"仅内存暂存":', error);
  }
  importTempMemory.delete(key);
}

export function resetImportTempForTests(): void {
  importTempDbPromise = null;
  importTempMemory.clear();
}
