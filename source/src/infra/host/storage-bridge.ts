/**
 * infra/host/storage-bridge.ts — Settings storage bridge for UnbirthDB vnext.
 *
 * Isolates vnext settings under `VNEXT_SETTINGS_NAMESPACE` with optional
 * IndexedDB fallback when `extensionSettings` is unavailable. Legacy settings
 * under `LEGACY_SETTINGS_NAMESPACE` are strictly read-only and cloned on read
 * so callers can never mutate or delete legacy state.
 */

import type { Disposable, IHostGateway, Logger } from '../../core/contracts';
import { NOOP_LOGGER } from '../../core/contracts';

export const VNEXT_SETTINGS_NAMESPACE = 'udb_v3_settings';
export const LEGACY_SETTINGS_NAMESPACE = 'shujuku_v120__userscript_settings_v1';
export const LEGACY_SETTINGS_FALLBACK_NAMESPACES: readonly string[] = [
  LEGACY_SETTINGS_NAMESPACE,
  'acu__userscript_settings_v1',
];

const DEFAULT_IDB_DATABASE_NAME = 'udb_v3_config';
const DEFAULT_IDB_STORE_NAME = 'kv';
export const LEGACY_IDB_DATABASE_NAME = 'shujuku_v120_config_v1';
export const LEGACY_IDB_STORE_NAME = 'kv';

export interface SettingsStorageBridgeOptions {
  readonly host: IHostGateway;
  readonly indexedDb?: IDBFactory | null;
  readonly logger?: Logger;
  readonly idbDatabaseName?: string;
  readonly idbStoreName?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

function cloneReadOnlyRecord(source: Record<string, unknown>): Record<string, unknown> {
  if (typeof structuredClone === 'function') {
    try {
      return structuredClone(source);
    } catch {
      // Fallback for records containing non-cloneable host values.
    }
  }
  try {
    const parsed: unknown = JSON.parse(JSON.stringify(source));
    if (isRecord(parsed)) return parsed;
  } catch {
    // Fallback to shallow copy.
  }
  return { ...source };
}

function requestToPromise<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed'));
  });
}

/**
 * Instance-scoped bridge for vnext settings persistence and read-only legacy inspection.
 */
export class SettingsStorageBridge implements Disposable {
  private readonly host: IHostGateway;
  private readonly indexedDb: IDBFactory | null;
  private readonly logger: Logger;
  private readonly idbDatabaseName: string;
  private readonly idbStoreName: string;
  private dbPromise: Promise<IDBDatabase | null> | null = null;
  private openDb: IDBDatabase | null = null;

  constructor(options: SettingsStorageBridgeOptions) {
    this.host = options.host;
    this.indexedDb = options.indexedDb ?? null;
    this.logger = options.logger ?? NOOP_LOGGER;
    this.idbDatabaseName = options.idbDatabaseName ?? DEFAULT_IDB_DATABASE_NAME;
    this.idbStoreName = options.idbStoreName ?? DEFAULT_IDB_STORE_NAME;
  }

  private getDatabase(): Promise<IDBDatabase | null> {
    if (!this.indexedDb) return Promise.resolve(null);
    if (this.dbPromise) return this.dbPromise;

    const factory = this.indexedDb;
    const promise = new Promise<IDBDatabase>((resolve, reject) => {
      try {
        const req = factory.open(this.idbDatabaseName, 1);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(this.idbStoreName)) {
            db.createObjectStore(this.idbStoreName);
          }
        };
        req.onsuccess = () => {
          const db = req.result;
          this.openDb = db;
          db.onversionchange = () => {
            db.close();
            if (this.openDb === db) this.openDb = null;
            this.dbPromise = null;
          };
          resolve(db);
        };
        req.onerror = () => reject(req.error ?? new Error('IndexedDB open failed'));
      } catch (error) {
        reject(error);
      }
    });

    this.dbPromise = promise.catch((error: unknown): IDBDatabase | null => {
      this.logger.warn('[StorageBridge] Failed to open IndexedDB:', errorMessage(error));
      this.dbPromise = null;
      return null;
    });
    return this.dbPromise;
  }

  private async readFromIdb<T>(): Promise<T | null> {
    const db = await this.getDatabase();
    if (!db) return null;
    try {
      const tx = db.transaction(this.idbStoreName, 'readonly');
      const store = tx.objectStore(this.idbStoreName);
      const value: unknown = await requestToPromise(store.get(VNEXT_SETTINGS_NAMESPACE));
      return value === undefined || value === null ? null : (value as T);
    } catch (error) {
      this.logger.warn('[StorageBridge] IndexedDB read failed:', errorMessage(error));
      return null;
    }
  }

  private async writeToIdb<T>(data: T): Promise<boolean> {
    const db = await this.getDatabase();
    if (!db) return false;
    try {
      const tx = db.transaction(this.idbStoreName, 'readwrite');
      const store = tx.objectStore(this.idbStoreName);
      await requestToPromise(store.put(data, VNEXT_SETTINGS_NAMESPACE));
      return true;
    } catch (error) {
      this.logger.warn('[StorageBridge] IndexedDB write failed:', errorMessage(error));
      return false;
    }
  }

  /**
   * Reads vnext settings from `extensionSettings[VNEXT_SETTINGS_NAMESPACE]`.
   * Falls back to IndexedDB only when `extensionSettings` is unavailable.
   */
  async readVnextSettings<T>(): Promise<T | null> {
    const extSettings = this.host.getExtensionSettings();
    if (extSettings !== null) {
      if (!Object.prototype.hasOwnProperty.call(extSettings, VNEXT_SETTINGS_NAMESPACE)) {
        return null;
      }
      const raw = extSettings[VNEXT_SETTINGS_NAMESPACE];
      return raw === undefined || raw === null ? null : (raw as T);
    }
    return this.readFromIdb<T>();
  }

  /**
   * Persists vnext settings under `VNEXT_SETTINGS_NAMESPACE`.
   * Mirrors to IndexedDB when configured.
   */
  async writeVnextSettings<T>(data: T): Promise<boolean> {
    const extSettings = this.host.getExtensionSettings();
    if (extSettings !== null) {
      extSettings[VNEXT_SETTINGS_NAMESPACE] = data;
      this.host.saveSettingsDebounced();
      if (this.indexedDb) {
        await this.writeToIdb(data);
      }
      return true;
    }

    if (this.indexedDb) {
      return this.writeToIdb(data);
    }

    this.logger.warn('[StorageBridge] Neither extensionSettings nor IndexedDB is available for write.');
    return false;
  }

  /**
   * Strictly read-only fallback against the historical `shujuku_v120_config_v1`
   * IndexedDB database (`kv` objectStore). Never creates object stores or
   * mutates legacy records.
   */
  private async readLegacyFromIdb(): Promise<Record<string, unknown> | null> {
    if (!this.indexedDb) return null;
    const factory = this.indexedDb;
    let db: IDBDatabase | null = null;
    let createdDuringOpen = false;
    try {
      db = await new Promise<IDBDatabase | null>((resolve, reject) => {
        try {
          const req = factory.open(LEGACY_IDB_DATABASE_NAME);
          req.onupgradeneeded = () => {
            createdDuringOpen = true;
            try {
              req.transaction?.abort();
            } catch {
              // Ignore abort errors on non-existent legacy DBs.
            }
          };
          req.onsuccess = () => {
            if (createdDuringOpen) {
              try {
                req.result.close();
              } catch {
                // Ignore close errors.
              }
              resolve(null);
              return;
            }
            resolve(req.result);
          };
          req.onerror = () => {
            if (createdDuringOpen) {
              resolve(null);
              return;
            }
            reject(req.error ?? new Error('Legacy IndexedDB open failed'));
          };
        } catch (error) {
          reject(error);
        }
      });

      if (!db || !db.objectStoreNames.contains(LEGACY_IDB_STORE_NAME)) {
        return null;
      }

      const tx = db.transaction(LEGACY_IDB_STORE_NAME, 'readonly');
      const store = tx.objectStore(LEGACY_IDB_STORE_NAME);
      const out: Record<string, unknown> = {};

      if (typeof store.getAllKeys === 'function' && typeof store.getAll === 'function') {
        const [keys, values] = await Promise.all([
          requestToPromise(store.getAllKeys()),
          requestToPromise(store.getAll()),
        ]);
        for (let i = 0; i < keys.length; i += 1) {
          const k = keys[i];
          if (typeof k === 'string') {
            out[k] = values[i];
          }
        }
      } else {
        await new Promise<void>((resolve, reject) => {
          const cursorReq = store.openCursor();
          cursorReq.onsuccess = () => {
            const cursor = cursorReq.result;
            if (!cursor) {
              resolve();
              return;
            }
            if (typeof cursor.key === 'string') {
              out[cursor.key] = cursor.value;
            }
            cursor.continue();
          };
          cursorReq.onerror = () => reject(cursorReq.error ?? new Error('Legacy IndexedDB cursor failed'));
        });
      }

      if (Object.keys(out).length === 0) {
        return null;
      }

      // If legacy namespace object itself was stored as a single KV entry, unwrap it directly.
      for (const ns of LEGACY_SETTINGS_FALLBACK_NAMESPACES) {
        if (Object.prototype.hasOwnProperty.call(out, ns) && isRecord(out[ns]) && Object.keys(out).length === 1) {
          return cloneReadOnlyRecord(out[ns] as Record<string, unknown>);
        }
      }

      return cloneReadOnlyRecord(out);
    } catch (error) {
      this.logger.warn('[StorageBridge] Legacy IndexedDB read failed:', errorMessage(error));
      return null;
    } finally {
      if (db) {
        try {
          db.close();
        } catch {
          // Ignore close errors.
        }
      }
    }
  }

  /**
   * Strictly read-only access to legacy settings.
   *
   * Reads `extensionSettings[LEGACY_SETTINGS_NAMESPACE]` (or, if absent, the
   * historical nested `extensionSettings.__userscripts[LEGACY_SETTINGS_NAMESPACE]`
   * container without creating or modifying it), falling back read-only to the
   * historical `shujuku_v120_config_v1` IndexedDB database when injected, and
   * returns a detached clone so callers cannot mutate legacy data.
   */
  async readLegacySettingsRaw(): Promise<Record<string, unknown> | null> {
    const extSettings = this.host.getExtensionSettings();
    if (extSettings) {
      const userscripts =
        Object.prototype.hasOwnProperty.call(extSettings, '__userscripts') && isRecord(extSettings['__userscripts'])
          ? extSettings['__userscripts']
          : null;

      for (const ns of LEGACY_SETTINGS_FALLBACK_NAMESPACES) {
        if (userscripts && Object.prototype.hasOwnProperty.call(userscripts, ns)) {
          const nested = userscripts[ns];
          if (isRecord(nested)) return cloneReadOnlyRecord(nested);
        }
        if (Object.prototype.hasOwnProperty.call(extSettings, ns)) {
          const direct = extSettings[ns];
          if (isRecord(direct)) return cloneReadOnlyRecord(direct);
        }
      }
    }

    if (this.indexedDb) {
      return this.readLegacyFromIdb();
    }

    return null;
  }

  async hasVnextSettings(): Promise<boolean> {
    return (await this.readVnextSettings()) !== null;
  }

  dispose(): void {
    if (this.openDb) {
      try {
        this.openDb.close();
      } catch {
        // Ignore close errors.
      }
      this.openDb = null;
    }
    this.dbPromise = null;
  }
}
