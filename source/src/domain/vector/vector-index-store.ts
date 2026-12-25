/**
 * domain/vector/vector-index-store.ts — Instance-scoped LRU scope cache and
 * content-addressed vector pack persistence with incremental row diffing and GC.
 *
 * Persistence lives behind `IExternalVectorFileStore`. The default factory
 * (`createDefaultVectorFileStore`) uses IndexedDB (async, off the 5MB
 * `localStorage` quota, non-blocking) and migrates any legacy
 * `udb_vec_fs:` Web Storage keys exactly once, deleting them afterwards.
 * Environments without IndexedDB fall back to a clean in-memory store.
 * The legacy `localStorage` store remains exported only as a migration
 * source / explicit test double — never as the default.
 *
 * "Clear temporary cache" (`clearScopeMemoryCache` / `clearScope`) only
 * evicts in-memory state and NEVER touches persisted files; persisted
 * deletion is the explicit async `deleteScope`.
 *
 * Zero global mutable state, zero Node-only globals, zero legacy imports.
 */

import { NOOP_LOGGER, SYSTEM_CLOCK, type Clock, type Logger } from '../../core/contracts';
import type { UdbV3VectorMirrorRef, UdbV3VectorPackRef } from '../../infra/persistence/types';
import type {
  IExternalVectorFileStore,
  VectorChunkRecord,
  VectorEmbeddingIdentity,
} from '../m5-contracts';
import { decodeFloat32Base64, encodeFloat32Base64 } from './embedding-rerank-client';
import type { ChronicleDisplayFields } from './hybrid-retrieval';
import { computeFingerprintHex, computeUtf8ByteLength } from './vector-config';

export const DEFAULT_MAX_CACHED_SCOPES = 16;
export const DEFAULT_PACK_CHUNK_LIMIT = 256;
export const DEFAULT_VECTOR_PATH_PREFIX = 'udb_vectors';
export const DEFAULT_BROWSER_VECTOR_STORAGE_PREFIX = 'udb_vec_fs:';
export const DEFAULT_VECTOR_IDB_DB_NAME = 'udb-vector-index';
export const DEFAULT_VECTOR_IDB_STORE_NAME = 'files';

export interface BrowserStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/** Web Storage with enumeration (real `localStorage` shape), used for legacy migration. */
export interface LegacyVectorStorageLike extends BrowserStorageLike {
  readonly length?: number;
  key?(index: number): string | null;
  keys?(): Iterable<string>;
}

/** `IExternalVectorFileStore` that can enumerate its paths (used for cross-scope GC safety). */
export interface VectorFileStoreWithListing extends IExternalVectorFileStore {
  listPaths?(prefix: string): Promise<string[]>;
}

function detectLocalStorage(): LegacyVectorStorageLike | undefined {
  try {
    if (typeof globalThis !== 'undefined' && 'localStorage' in globalThis) {
      const candidate = (globalThis as { localStorage?: LegacyVectorStorageLike }).localStorage;
      if (
        candidate
        && typeof candidate.getItem === 'function'
        && typeof candidate.setItem === 'function'
        && typeof candidate.removeItem === 'function'
      ) {
        return candidate;
      }
    }
  } catch {
    return undefined;
  }
  return undefined;
}

/**
 * @deprecated Legacy Web Storage store (5MB quota, synchronous writes).
 * Kept as a migration source and explicit test double only; production
 * persistence must use `createDefaultVectorFileStore()` (IndexedDB).
 */
export function createBrowserVectorFileStore(options?: {
  readonly storage?: BrowserStorageLike;
  readonly prefix?: string;
}): IExternalVectorFileStore | undefined {
  const storage = options?.storage ?? detectLocalStorage();
  if (!storage) return undefined;

  const prefix = options?.prefix ?? DEFAULT_BROWSER_VECTOR_STORAGE_PREFIX;
  const toKey = (path: string): string => `${prefix}${path}`;

  return {
    async writeJson(path: string, data: unknown): Promise<{ ok: boolean; byteLength: number; error?: string }> {
      try {
        const serialized = JSON.stringify(data);
        storage.setItem(toKey(path), serialized);
        return { ok: true, byteLength: computeUtf8ByteLength(serialized) };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return { ok: false, byteLength: 0, error: message };
      }
    },
    async readJson<T = unknown>(path: string): Promise<T | null> {
      try {
        const raw = storage.getItem(toKey(path));
        if (raw === null) return null;
        return JSON.parse(raw) as T;
      } catch {
        return null;
      }
    },
    async deleteFile(path: string): Promise<boolean> {
      try {
        storage.removeItem(toKey(path));
        return true;
      } catch {
        return false;
      }
    },
  };
}

function enumerateStorageKeys(storage: LegacyVectorStorageLike): string[] {
  const keys: string[] = [];
  try {
    if (typeof storage.keys === 'function') {
      for (const key of storage.keys()) keys.push(key);
      if (keys.length > 0) return keys;
    }
  } catch {
    // fall through to length/key enumeration
  }
  try {
    const length = typeof storage.length === 'number' ? storage.length : 0;
    if (typeof storage.key === 'function') {
      for (let i = 0; i < length; i += 1) {
        const key = storage.key(i);
        if (key !== null) keys.push(key);
      }
    }
  } catch {
    // enumeration unavailable; migration becomes a no-op
  }
  return keys;
}

export interface LegacyMigrationResult {
  readonly migratedCount: number;
  readonly removedCount: number;
  readonly failedCount: number;
  readonly migratedPaths: readonly string[];
}

/**
 * One-time migration of legacy `localStorage` vector keys (`udb_vec_fs:<path>`)
 * into `target`, removing each legacy key only after its value landed in the
 * target. Safe to call repeatedly: migrated keys are gone.
 */
export async function migrateLegacyLocalStorageVectorKeys(
  target: IExternalVectorFileStore,
  options?: {
    readonly storage?: LegacyVectorStorageLike;
    readonly prefix?: string;
  },
): Promise<LegacyMigrationResult> {
  const storage = options?.storage ?? detectLocalStorage();
  const prefix = options?.prefix ?? DEFAULT_BROWSER_VECTOR_STORAGE_PREFIX;
  if (!storage) {
    return { migratedCount: 0, removedCount: 0, failedCount: 0, migratedPaths: [] };
  }
  const legacyKeys = enumerateStorageKeys(storage).filter(key => key.startsWith(prefix));
  let migratedCount = 0;
  let removedCount = 0;
  let failedCount = 0;
  const migratedPaths: string[] = [];
  for (const key of legacyKeys) {
    const path = key.slice(prefix.length);
    try {
      const raw = storage.getItem(key);
      if (raw === null) continue;
      const data = JSON.parse(raw) as unknown;
      const written = await target.writeJson(path, data);
      if (!written.ok) {
        failedCount += 1;
        continue;
      }
      migratedCount += 1;
      migratedPaths.push(path);
      storage.removeItem(key);
      removedCount += 1;
    } catch {
      failedCount += 1;
    }
  }
  return { migratedCount, removedCount, failedCount, migratedPaths };
}

/** Clean in-memory `IExternalVectorFileStore` fallback (non-IndexedDB/test environments). */
export function createInMemoryVectorFileStore(): VectorFileStoreWithListing {
  const files = new Map<string, unknown>();
  return {
    async writeJson(path: string, data: unknown): Promise<{ ok: boolean; byteLength: number; error?: string }> {
      try {
        const serialized = JSON.stringify(data);
        files.set(path, data);
        return { ok: true, byteLength: computeUtf8ByteLength(serialized) };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return { ok: false, byteLength: 0, error: message };
      }
    },
    async readJson<T = unknown>(path: string): Promise<T | null> {
      return (files.get(path) as T | undefined) ?? null;
    },
    async deleteFile(path: string): Promise<boolean> {
      return files.delete(path);
    },
    async listPaths(prefix: string): Promise<string[]> {
      return Array.from(files.keys()).filter(path => path.startsWith(prefix));
    },
  };
}

// ─── Minimal structural IndexedDB surface (no DOM lib assumption) ───────────

export interface VectorIdbRequestLike<T> {
  result: T;
  error: unknown;
  onsuccess: (() => void) | null;
  onerror: (() => void) | null;
  onupgradeneeded?: (() => void) | null;
}

export interface VectorIdbObjectStoreLike {
  put(value: unknown): VectorIdbRequestLike<unknown>;
  get(key: string): VectorIdbRequestLike<unknown>;
  delete(key: string): VectorIdbRequestLike<unknown>;
  getAllKeys(): VectorIdbRequestLike<readonly string[]>;
}

export interface VectorIdbTransactionLike {
  objectStore(name: string): VectorIdbObjectStoreLike;
}

export interface VectorIdbDatabaseLike {
  transaction(storeName: string, mode?: string): VectorIdbTransactionLike;
  createObjectStore(name: string, options?: { readonly keyPath?: string }): unknown;
}

export interface VectorIndexedDbFactoryLike {
  open(name: string, version?: number): VectorIdbRequestLike<VectorIdbDatabaseLike>;
}

function detectIndexedDb(): VectorIndexedDbFactoryLike | undefined {
  try {
    if (typeof globalThis !== 'undefined' && 'indexedDB' in globalThis) {
      const candidate = (globalThis as unknown as { indexedDB?: VectorIndexedDbFactoryLike }).indexedDB;
      if (candidate && typeof candidate.open === 'function') return candidate;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function idbRequestToPromise<T>(request: VectorIdbRequestLike<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error instanceof Error ? request.error : new Error(String(request.error ?? 'IndexedDB request failed')));
  });
}

/**
 * IndexedDB-backed `IExternalVectorFileStore`: async, off the Web Storage
 * quota, and non-blocking for TT WebViews. On first use it migrates legacy
 * `localStorage` vector keys once and deletes them. Returns `undefined`
 * when IndexedDB is unavailable (pass `indexedDB: null` to force that).
 */
export function createIndexedDbVectorFileStore(options?: {
  readonly indexedDB?: VectorIndexedDbFactoryLike | null;
  readonly dbName?: string;
  readonly storeName?: string;
  readonly legacyStorage?: LegacyVectorStorageLike;
  readonly legacyPrefix?: string;
  readonly logger?: Logger;
}): VectorFileStoreWithListing | undefined {
  const factory = options?.indexedDB !== undefined ? options.indexedDB : detectIndexedDb();
  if (!factory) return undefined;
  const dbName = (options?.dbName ?? DEFAULT_VECTOR_IDB_DB_NAME).trim() || DEFAULT_VECTOR_IDB_DB_NAME;
  const storeName = (options?.storeName ?? DEFAULT_VECTOR_IDB_STORE_NAME).trim() || DEFAULT_VECTOR_IDB_STORE_NAME;
  const logger = options?.logger ?? NOOP_LOGGER;

  let dbPromise: Promise<VectorIdbDatabaseLike> | undefined;
  let migrationPromise: Promise<void> | undefined;

  const openDb = (): Promise<VectorIdbDatabaseLike> => {
    if (!dbPromise) {
      dbPromise = new Promise<VectorIdbDatabaseLike>((resolve, reject) => {
        let request: VectorIdbRequestLike<VectorIdbDatabaseLike>;
        try {
          request = factory.open(dbName, 1);
        } catch (error) {
          reject(error instanceof Error ? error : new Error(String(error)));
          return;
        }
        request.onupgradeneeded = () => {
          try {
            request.result.createObjectStore(storeName, { keyPath: 'path' });
          } catch (error) {
            logger.warn('[VectorIndexStore] IndexedDB createObjectStore failed:', error instanceof Error ? error.message : String(error));
          }
        };
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error instanceof Error ? request.error : new Error(String(request.error ?? 'IndexedDB open failed')));
      });
      dbPromise.catch(() => {
        dbPromise = undefined;
      });
    }
    return dbPromise;
  };

  const runRequest = async <T>(mode: string, action: (store: VectorIdbObjectStoreLike) => VectorIdbRequestLike<T>): Promise<T> => {
    const db = await openDb();
    const transaction = db.transaction(storeName, mode);
    return idbRequestToPromise(action(transaction.objectStore(storeName)));
  };

  interface StoredRecord {
    readonly path: string;
    readonly data: unknown;
  }

  const internalPut = async (path: string, data: unknown): Promise<{ ok: boolean; byteLength: number; error?: string }> => {
    try {
      const serialized = JSON.stringify(data);
      const baseValue: StoredRecord = { path, data };
      await runRequest('readwrite', store => store.put(baseValue));
      return { ok: true, byteLength: computeUtf8ByteLength(serialized) };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { ok: false, byteLength: 0, error: message };
    }
  };
  const internalGet = async (path: string): Promise<unknown> => {
    try {
      const record = await runRequest<unknown>('readonly', store => store.get(path));
      if (record && typeof record === 'object' && 'path' in record && 'data' in record) {
        return (record as StoredRecord).data;
      }
      return record ?? null;
    } catch {
      return null;
    }
  };
  const internalDelete = async (path: string): Promise<boolean> => {
    try {
      await runRequest('readwrite', store => store.delete(path));
      return true;
    } catch {
      return false;
    }
  };
  const internalListKeys = async (): Promise<string[]> => {
    try {
      const keys = await runRequest<readonly string[]>('readonly', store => store.getAllKeys());
      return Array.from(keys ?? []);
    } catch {
      return [];
    }
  };

  const internalFacade: IExternalVectorFileStore = {
    writeJson: internalPut,
    readJson: async <T = unknown>(path: string): Promise<T | null> => internalGet(path) as Promise<T | null>,
    deleteFile: internalDelete,
  };

  const ensureMigrated = (): Promise<void> => {
    if (!migrationPromise) {
      migrationPromise = (async (): Promise<void> => {
        const storage = options?.legacyStorage ?? detectLocalStorage();
        if (!storage) return;
        const result = await migrateLegacyLocalStorageVectorKeys(internalFacade, {
          storage,
          ...(options?.legacyPrefix !== undefined ? { prefix: options.legacyPrefix } : {}),
        });
        if (result.migratedCount > 0) {
          logger.debug?.(`[VectorIndexStore] Migrated ${result.migratedCount} legacy localStorage vector keys to IndexedDB.`);
        }
      })().catch((error: unknown) => {
        migrationPromise = undefined;
        logger.warn('[VectorIndexStore] Legacy vector migration failed:', error instanceof Error ? error.message : String(error));
      });
    }
    return migrationPromise;
  };

  return {
    async writeJson(path: string, data: unknown): Promise<{ ok: boolean; byteLength: number; error?: string }> {
      await ensureMigrated();
      return internalPut(path, data);
    },
    async readJson<T = unknown>(path: string): Promise<T | null> {
      await ensureMigrated();
      return internalGet(path) as Promise<T | null>;
    },
    async deleteFile(path: string): Promise<boolean> {
      await ensureMigrated();
      return internalDelete(path);
    },
    async listPaths(prefix: string): Promise<string[]> {
      await ensureMigrated();
      const keys = await internalListKeys();
      return keys.filter(path => path.startsWith(prefix));
    },
  };
}

/**
 * Default production store: IndexedDB when available (with legacy
 * `localStorage` migration), otherwise a clean in-memory store.
 */
export function createDefaultVectorFileStore(options?: {
  readonly indexedDB?: VectorIndexedDbFactoryLike | null;
  readonly dbName?: string;
  readonly storeName?: string;
  readonly legacyStorage?: LegacyVectorStorageLike;
  readonly legacyPrefix?: string;
  readonly logger?: Logger;
}): VectorFileStoreWithListing {
  return createIndexedDbVectorFileStore(options) ?? createInMemoryVectorFileStore();
}

// ─── Public Types ───────────────────────────────────────────────────────────

export interface ChronicleRowInput {
  readonly rowKey: string;
  readonly rowOrder: number;
  readonly text: string;
  readonly textHash: string;
  /** Present in sentence-chunking mode; distinguishes chunks of the same row. */
  readonly chunkIndex?: number;
  readonly timeSpan?: string;
  readonly location?: string;
  readonly summary?: string;
  readonly indexCode?: string;
}

export interface UnchangedChronicleRowMatch {
  readonly row: ChronicleRowInput;
  readonly existing: VectorChunkRecord;
}

export interface ChronicleRowDiff {
  readonly unchanged: readonly UnchangedChronicleRowMatch[];
  readonly toEmbed: readonly ChronicleRowInput[];
  readonly removedRowKeys: readonly string[];
}

export interface SerializedVectorChunk {
  readonly chunkId: string;
  readonly rowKey: string;
  readonly rowOrder: number;
  readonly text: string;
  readonly textHash: string;
  readonly f32b64: string;
  readonly timeSpan?: string;
  readonly location?: string;
  readonly summary?: string;
  readonly indexCode?: string;
}

export interface SerializedVectorPack {
  readonly version: 1;
  readonly encoding: 'f32b64';
  readonly chunks: readonly SerializedVectorChunk[];
}

export interface SerializedVectorManifest {
  readonly version: 1;
  readonly scopeKey: string;
  readonly sourceTableKey: string;
  readonly vectorRevision: string;
  readonly identity?: VectorEmbeddingIdentity;
  readonly packRefs: readonly UdbV3VectorPackRef[];
  readonly updatedAt: number;
}

export interface VectorGcResult {
  readonly deletedHashes: readonly string[];
  readonly deletedCount: number;
  readonly failedHashes: readonly string[];
}

export interface VectorScopeInspection {
  readonly status: 'ready' | 'none' | 'missing_pack' | 'corrupt' | 'incompatible';
  readonly chunkCount: number;
  readonly packCount: number;
  readonly byteLength: number;
  readonly updatedAt: number | null;
  readonly identity: VectorEmbeddingIdentity | null;
  readonly manifestPath: string | null;
  readonly missingPackHashes: readonly string[];
}

interface VectorScopeRegistry {
  readonly version: 1;
  readonly scopes: Record<string, { readonly packHashes: readonly string[]; readonly manifestPath?: string }>;
}

export interface VectorIndexStoreOptions {
  readonly externalStore?: IExternalVectorFileStore;
  readonly maxScopes?: number;
  readonly pathPrefix?: string;
  readonly packChunkLimit?: number;
  readonly clock?: Clock;
  readonly logger?: Logger;
}

interface ScopeCacheEntry {
  readonly chunks: readonly VectorChunkRecord[];
  readonly packRefs: readonly UdbV3VectorPackRef[];
  readonly sourceTableKey: string;
  readonly identity: VectorEmbeddingIdentity | null;
  readonly mirrorRef: UdbV3VectorMirrorRef | null;
}

// ─── VectorIndexStore ───────────────────────────────────────────────────────

/**
 * Stores per-scope vector chunks in an instance-scoped LRU cache and persists
 * content-addressed vector packs + manifests to an optional `IExternalVectorFileStore`.
 */
export class VectorIndexStore {
  private readonly externalStore: IExternalVectorFileStore | undefined;
  private readonly maxScopes: number;
  private readonly pathPrefix: string;
  private readonly packChunkLimit: number;
  private readonly clock: Clock;
  private readonly logger: Logger;

  private readonly scopes = new Map<string, ScopeCacheEntry>();
  private readonly knownPackPaths = new Map<string, string>();
  private readonly writtenPackHashes = new Set<string>();
  private readonly scopeManifestPaths = new Map<string, string>();
  private readonly scopePackRefs = new Map<string, readonly UdbV3VectorPackRef[]>();

  constructor(options: VectorIndexStoreOptions = {}) {
    this.externalStore = options.externalStore;
    this.maxScopes =
      typeof options.maxScopes === 'number' && Number.isFinite(options.maxScopes) && options.maxScopes > 0
        ? Math.floor(options.maxScopes)
        : DEFAULT_MAX_CACHED_SCOPES;
    this.pathPrefix = (options.pathPrefix ?? DEFAULT_VECTOR_PATH_PREFIX).trim().replace(/\/+$/, '') || DEFAULT_VECTOR_PATH_PREFIX;
    this.packChunkLimit =
      typeof options.packChunkLimit === 'number' && Number.isFinite(options.packChunkLimit) && options.packChunkLimit > 0
        ? Math.floor(options.packChunkLimit)
        : DEFAULT_PACK_CHUNK_LIMIT;
    this.clock = options.clock ?? SYSTEM_CLOCK;
    this.logger = options.logger ?? NOOP_LOGGER;
  }

  /**
   * Diffs current chronicle rows against existing cached chunks, reusing vectors
   * by matching `textHash` (preferring exact `rowKey` match first).
   */
  diffChronicleRows(
    existingChunks: readonly VectorChunkRecord[],
    currentRows: readonly ChronicleRowInput[],
  ): ChronicleRowDiff {
    const existingByRowKey = new Map<string, VectorChunkRecord>();
    const existingByTextHash = new Map<string, VectorChunkRecord>();

    for (const chunk of existingChunks) {
      if (chunk.vector.length === 0) continue;
      if (!existingByRowKey.has(chunk.rowKey)) {
        existingByRowKey.set(chunk.rowKey, chunk);
      }
      if (!existingByTextHash.has(chunk.textHash)) {
        existingByTextHash.set(chunk.textHash, chunk);
      }
    }

    const currentRowKeys = new Set<string>();
    const unchanged: UnchangedChronicleRowMatch[] = [];
    const toEmbed: ChronicleRowInput[] = [];

    for (const row of currentRows) {
      currentRowKeys.add(row.rowKey);

      const matchedByKey = existingByRowKey.get(row.rowKey);
      if (matchedByKey && matchedByKey.textHash === row.textHash) {
        unchanged.push({ row, existing: matchedByKey });
        continue;
      }

      const matchedByHash = existingByTextHash.get(row.textHash);
      if (matchedByHash) {
        unchanged.push({ row, existing: matchedByHash });
        continue;
      }

      toEmbed.push(row);
    }

    const seenRemoved = new Set<string>();
    const removedRowKeys: string[] = [];
    for (const chunk of existingChunks) {
      if (!currentRowKeys.has(chunk.rowKey) && !seenRemoved.has(chunk.rowKey)) {
        seenRemoved.add(chunk.rowKey);
        removedRowKeys.push(chunk.rowKey);
      }
    }

    return { unchanged, toEmbed, removedRowKeys };
  }

  /**
   * Updates scope cache and writes content-addressed vector packs + manifest
   * through `externalStore` when configured. Packs whose hash was already
   * written by this instance (or loaded from the store) are not rewritten,
   * and an unchanged manifest/pointer pair is not rewritten either, so a
   * no-change sync performs no external writes.
   * Returns a floor-synchronized `UdbV3VectorMirrorRef`.
   */
  async upsertScopeState(
    scopeKey: string,
    chunks: readonly VectorChunkRecord[],
    sourceTableKey: string,
    identity?: VectorEmbeddingIdentity,
  ): Promise<UdbV3VectorMirrorRef> {
    const orderedChunks = chunks
      .slice()
      .sort((a, b) => a.rowOrder - b.rowOrder || a.rowKey.localeCompare(b.rowKey));

    const packRefs: UdbV3VectorPackRef[] = [];

    for (let start = 0; start < orderedChunks.length; start += this.packChunkLimit) {
      const slice = orderedChunks.slice(start, start + this.packChunkLimit);
      const serializedChunks: SerializedVectorChunk[] = slice.map(chunk => {
        const display = chunk as VectorChunkRecord & ChronicleDisplayFields;
        return {
          chunkId: chunk.chunkId,
          rowKey: chunk.rowKey,
          rowOrder: chunk.rowOrder,
          text: chunk.text,
          textHash: chunk.textHash,
          f32b64: encodeFloat32Base64(chunk.vector),
          ...(typeof display.timeSpan === 'string' && display.timeSpan ? { timeSpan: display.timeSpan } : {}),
          ...(typeof display.location === 'string' && display.location ? { location: display.location } : {}),
          ...(typeof display.summary === 'string' && display.summary ? { summary: display.summary } : {}),
          ...(typeof display.indexCode === 'string' && display.indexCode ? { indexCode: display.indexCode } : {}),
        };
      });

      const packPayload: SerializedVectorPack = {
        version: 1,
        encoding: 'f32b64',
        chunks: serializedChunks,
      };
      const serializedJson = JSON.stringify(packPayload);
      const packHash = computeFingerprintHex(serializedJson);
      const packPath = `${this.pathPrefix}/packs/${packHash}.json`;
      let byteLength = computeUtf8ByteLength(serializedJson);

      if (this.externalStore) {
        if (!this.writtenPackHashes.has(packHash)) {
          const writeResult = await this.externalStore.writeJson(packPath, packPayload);
          if (!writeResult.ok) {
            throw new Error(writeResult.error ?? `Failed to write vector pack: ${packPath}`);
          }
          byteLength = writeResult.byteLength;
          this.writtenPackHashes.add(packHash);
        }
        this.knownPackPaths.set(packHash, packPath);
      }

      packRefs.push({
        packHash,
        path: packPath,
        chunkCount: slice.length,
        byteLength,
      });
    }

    const manifestSeed = JSON.stringify({
      sourceTableKey,
      identity: identity ?? null,
      packRefs: packRefs.map(ref => ({
        packHash: ref.packHash,
        chunkCount: ref.chunkCount,
      })),
    });
    const manifestHash = computeFingerprintHex(manifestSeed);
    const manifestPath = `${this.pathPrefix}/manifests/${manifestHash}.json`;
    const vectorRevision = manifestHash.slice(0, 16);

    if (this.externalStore) {
      const previousManifestPath = this.scopeManifestPaths.get(scopeKey);
      const previousPackHashes = (this.scopePackRefs.get(scopeKey) ?? []).map(ref => ref.packHash).join(',');
      const nextPackHashes = packRefs.map(ref => ref.packHash).join(',');
      if (previousManifestPath !== manifestPath) {
        const manifestPayload: SerializedVectorManifest = {
          version: 1,
          scopeKey,
          sourceTableKey,
          vectorRevision,
          ...(identity !== undefined ? { identity } : {}),
          packRefs,
          updatedAt: this.clock.now(),
        };
        const writeResult = await this.externalStore.writeJson(manifestPath, manifestPayload);
        if (!writeResult.ok) {
          throw new Error(writeResult.error ?? `Failed to write vector manifest: ${manifestPath}`);
        }
        const scopePointerPath = this.getScopePointerPath(scopeKey);
        const pointerResult = await this.externalStore.writeJson(scopePointerPath, manifestPayload);
        if (!pointerResult.ok) {
          throw new Error(pointerResult.error ?? `Failed to write vector scope pointer: ${scopePointerPath}`);
        }
      }
      this.scopeManifestPaths.set(scopeKey, manifestPath);
      this.scopePackRefs.set(scopeKey, packRefs);
      if (previousManifestPath !== manifestPath || previousPackHashes !== nextPackHashes) {
        await this.updateRegistry(scopeKey, packRefs.map(ref => ref.packHash), manifestPath);
      }
    }

    const mirrorRef: UdbV3VectorMirrorRef = {
      sourceTableKey,
      manifestHash,
      manifestPath,
      vectorRevision,
      packRefs,
    };

    this.setScopeEntry(scopeKey, {
      chunks: orderedChunks,
      packRefs,
      sourceTableKey,
      identity: identity ?? null,
      mirrorRef,
    });

    return mirrorRef;
  }

  /**
   * Returns cached vector chunks for `scopeKey` and refreshes LRU recency.
   */
  getScopeChunks(scopeKey: string): readonly VectorChunkRecord[] {
    const entry = this.touchScopeEntry(scopeKey);
    return entry ? entry.chunks : [];
  }

  /**
   * Returns cached `UdbV3VectorPackRef` entries for `scopeKey` and refreshes LRU recency.
   */
  getPackRefs(scopeKey: string): readonly UdbV3VectorPackRef[] {
    const entry = this.touchScopeEntry(scopeKey);
    return entry ? entry.packRefs : [];
  }

  /**
   * Returns the embedding identity stored for `scopeKey`, if available.
   */
  getScopeIdentity(scopeKey: string): VectorEmbeddingIdentity | null {
    const entry = this.touchScopeEntry(scopeKey);
    return entry ? entry.identity : null;
  }

  /**
   * Attempts to hydrate a scope's chunks, pack refs, and embedding identity
   * from `externalStore` using the persisted scope pointer manifest.
   * Throws when the manifest references packs that are missing/corrupt
   * (surfaced as corruption instead of silently dropping rows).
   */
  async loadScopeFromExternalStore(scopeKey: string): Promise<readonly VectorChunkRecord[]> {
    if (!this.externalStore) {
      return [];
    }

    const scopePointerPath = this.getScopePointerPath(scopeKey);
    const manifest = await this.externalStore.readJson<SerializedVectorManifest>(scopePointerPath);
    if (!manifest || manifest.version !== 1 || !Array.isArray(manifest.packRefs)) {
      return [];
    }

    const loadedChunks: VectorChunkRecord[] = [];
    const missingPackHashes: string[] = [];
    for (const ref of manifest.packRefs) {
      const pack = await this.externalStore.readJson<SerializedVectorPack>(ref.path);
      if (!pack || pack.version !== 1 || !Array.isArray(pack.chunks)) {
        missingPackHashes.push(ref.packHash);
        continue;
      }
      this.knownPackPaths.set(ref.packHash, ref.path);
      this.writtenPackHashes.add(ref.packHash);
      for (const item of pack.chunks) {
        const chunk: VectorChunkRecord & ChronicleDisplayFields = {
          chunkId: item.chunkId,
          rowKey: item.rowKey,
          rowOrder: item.rowOrder,
          text: item.text,
          textHash: item.textHash,
          vector: decodeFloat32Base64(item.f32b64),
          ...(typeof item.timeSpan === 'string' && item.timeSpan ? { timeSpan: item.timeSpan } : {}),
          ...(typeof item.location === 'string' && item.location ? { location: item.location } : {}),
          ...(typeof item.summary === 'string' && item.summary ? { summary: item.summary } : {}),
          ...(typeof item.indexCode === 'string' && item.indexCode ? { indexCode: item.indexCode } : {}),
        };
        loadedChunks.push(chunk);
      }
    }

    if (missingPackHashes.length > 0) {
      const message = `[VectorIndexStore] Scope "${scopeKey}" references missing/corrupt packs: ${missingPackHashes.join(', ')}`;
      this.logger.warn(message);
      throw new Error(message);
    }

    const orderedChunks = loadedChunks
      .slice()
      .sort((a, b) => a.rowOrder - b.rowOrder || a.rowKey.localeCompare(b.rowKey));
    const manifestPath = this.computeManifestPath(manifest);
    const mirrorRef: UdbV3VectorMirrorRef = {
      sourceTableKey: manifest.sourceTableKey,
      manifestHash: computeFingerprintHex(JSON.stringify({
        sourceTableKey: manifest.sourceTableKey,
        identity: manifest.identity ?? null,
        packRefs: manifest.packRefs.map(ref => ({
          packHash: ref.packHash,
          chunkCount: ref.chunkCount,
        })),
      })),
      manifestPath,
      vectorRevision: manifest.vectorRevision,
      packRefs: manifest.packRefs,
    };

    this.scopeManifestPaths.set(scopeKey, manifestPath);
    this.scopePackRefs.set(scopeKey, manifest.packRefs);
    this.setScopeEntry(scopeKey, {
      chunks: orderedChunks,
      packRefs: manifest.packRefs,
      sourceTableKey: manifest.sourceTableKey,
      identity: manifest.identity ?? null,
      mirrorRef,
    });
    return orderedChunks;
  }

  /**
   * Inspects persisted (and in-memory) scope state without mutating the
   * cache: whether packs are present, counts, sizes, timestamps, identity.
   * Backs the status/health panel (Wave 3) with real data.
   */
  async inspectScope(scopeKey: string): Promise<VectorScopeInspection> {
    const cached = this.scopes.get(scopeKey);
    if (!this.externalStore) {
      return {
        status: cached && cached.chunks.length > 0 ? 'ready' : 'none',
        chunkCount: cached?.chunks.length ?? 0,
        packCount: cached?.packRefs.length ?? 0,
        byteLength: (cached?.packRefs ?? []).reduce((sum, ref) => sum + (ref.byteLength || 0), 0),
        updatedAt: null,
        identity: cached?.identity ?? null,
        manifestPath: cached?.mirrorRef?.manifestPath ?? null,
        missingPackHashes: [],
      };
    }

    const manifest = await this.externalStore.readJson<SerializedVectorManifest>(this.getScopePointerPath(scopeKey));
    if (!manifest) {
      return {
        status: cached && cached.chunks.length > 0 ? 'ready' : 'none',
        chunkCount: cached?.chunks.length ?? 0,
        packCount: cached?.packRefs.length ?? 0,
        byteLength: (cached?.packRefs ?? []).reduce((sum, ref) => sum + (ref.byteLength || 0), 0),
        updatedAt: null,
        identity: cached?.identity ?? null,
        manifestPath: cached?.mirrorRef?.manifestPath ?? null,
        missingPackHashes: [],
      };
    }
    if (manifest.version !== 1 || !Array.isArray(manifest.packRefs)) {
      return {
        status: 'incompatible',
        chunkCount: 0,
        packCount: Array.isArray(manifest.packRefs) ? manifest.packRefs.length : 0,
        byteLength: 0,
        updatedAt: typeof manifest.updatedAt === 'number' ? manifest.updatedAt : null,
        identity: manifest.identity ?? null,
        manifestPath: this.computeManifestPath(manifest),
        missingPackHashes: [],
      };
    }

    const missingPackHashes: string[] = [];
    let corrupt = false;
    let actualChunks = 0;
    for (const ref of manifest.packRefs) {
      const pack = await this.externalStore.readJson<SerializedVectorPack>(ref.path);
      if (!pack) {
        missingPackHashes.push(ref.packHash);
        continue;
      }
      if (pack.version !== 1 || !Array.isArray(pack.chunks)) {
        corrupt = true;
        missingPackHashes.push(ref.packHash);
        continue;
      }
      actualChunks += pack.chunks.length;
    }

    return {
      status: corrupt ? 'corrupt' : missingPackHashes.length > 0 ? 'missing_pack' : 'ready',
      chunkCount: missingPackHashes.length > 0 ? actualChunks : manifest.packRefs.reduce((sum, ref) => sum + (ref.chunkCount || 0), 0),
      packCount: manifest.packRefs.length,
      byteLength: manifest.packRefs.reduce((sum, ref) => sum + (ref.byteLength || 0), 0),
      updatedAt: typeof manifest.updatedAt === 'number' ? manifest.updatedAt : null,
      identity: manifest.identity ?? null,
      manifestPath: this.computeManifestPath(manifest),
      missingPackHashes,
    };
  }

  /**
   * Clears ONLY the in-memory cache for one scope. Persisted packs,
   * manifests, and the scope pointer are untouched (the next hydration
   * reloads them). This is the "clear temporary cache" operation.
   */
  clearScopeMemoryCache(scopeKey: string): void {
    this.scopes.delete(scopeKey);
    this.scopeManifestPaths.delete(scopeKey);
    this.scopePackRefs.delete(scopeKey);
  }

  /**
   * Legacy name for `clearScopeMemoryCache`. Memory-only since Wave 2:
   * it never deletes persisted files. Use `deleteScope` for persisted deletion.
   */
  clearScope(scopeKey: string): void {
    this.clearScopeMemoryCache(scopeKey);
  }

  /**
   * Removes cached state for a single scope AND awaits deletion of its persisted
   * scope pointer, manifest, and unreferenced pack files from `externalStore`.
   *
   * Restart-safe: when nothing was loaded this session, the scope pointer is
   * read back first to recover the manifest path and pack refs, so packs do
   * not leak. Shared content-addressed packs and manifests still referenced
   * by other persisted scopes (memory + registry + pointer scan) are preserved.
   */
  async deleteScope(scopeKey: string): Promise<boolean> {
    const cached = this.scopes.get(scopeKey);
    const trackedPacks = cached?.packRefs ?? this.scopePackRefs.get(scopeKey) ?? [];
    const trackedManifest = cached?.mirrorRef?.manifestPath ?? this.scopeManifestPaths.get(scopeKey);

    this.scopes.delete(scopeKey);
    this.scopeManifestPaths.delete(scopeKey);
    this.scopePackRefs.delete(scopeKey);

    if (!this.externalStore) return true;
    const store = this.externalStore;

    // Recover persisted state even after restart (pointer read first).
    let pointerManifest: SerializedVectorManifest | null = null;
    try {
      pointerManifest = await store.readJson<SerializedVectorManifest>(this.getScopePointerPath(scopeKey));
    } catch {
      pointerManifest = null;
    }

    const packPathByHash = new Map<string, string>();
    for (const ref of trackedPacks) {
      packPathByHash.set(ref.packHash, ref.path);
    }
    if (pointerManifest && Array.isArray(pointerManifest.packRefs)) {
      for (const ref of pointerManifest.packRefs) {
        packPathByHash.set(ref.packHash, ref.path);
      }
    }

    const manifestPaths = new Set<string>();
    if (trackedManifest) manifestPaths.add(trackedManifest);
    if (pointerManifest && Array.isArray(pointerManifest.packRefs) && typeof pointerManifest.sourceTableKey === 'string') {
      manifestPaths.add(this.computeManifestPath(pointerManifest));
    }

    // Packs still reachable from other scopes must survive.
    const activePackHashes = new Set<string>();
    // Content-addressed manifests are shared the same way packs are: two
    // scopes with identical source/identity/packRefs resolve to one
    // manifestPath, so deleting one scope must not delete a manifest that
    // another scope still references.
    const activeManifestPaths = new Set<string>();
    for (const entry of this.scopes.values()) {
      for (const ref of entry.packRefs) {
        activePackHashes.add(ref.packHash);
      }
      if (entry.mirrorRef?.manifestPath) activeManifestPaths.add(entry.mirrorRef.manifestPath);
    }
    for (const [key, manifestPath] of this.scopeManifestPaths.entries()) {
      if (key !== scopeKey) activeManifestPaths.add(manifestPath);
    }
    const registry = await this.readRegistry();
    const registryKey = computeFingerprintHex(scopeKey);
    for (const [key, entry] of Object.entries(registry.scopes)) {
      if (key === registryKey) continue;
      for (const hash of entry.packHashes) activePackHashes.add(hash);
      if (typeof entry.manifestPath === 'string' && entry.manifestPath) {
        activeManifestPaths.add(entry.manifestPath);
      }
    }
    const listingStore = store as VectorFileStoreWithListing;
    if (typeof listingStore.listPaths === 'function') {
      try {
        const pointerPaths = await listingStore.listPaths(`${this.pathPrefix}/scopes/`);
        const targetPointerPath = this.getScopePointerPath(scopeKey);
        for (const pointerPath of pointerPaths) {
          if (pointerPath === targetPointerPath) continue;
          try {
            const other = await store.readJson<SerializedVectorManifest>(pointerPath);
            if (other && Array.isArray(other.packRefs)) {
              for (const ref of other.packRefs) activePackHashes.add(ref.packHash);
              if (typeof other.sourceTableKey === 'string') {
                activeManifestPaths.add(this.computeManifestPath(other));
              }
            }
          } catch {
            // unreadable sibling pointer: registry/memory coverage remains
          }
        }
      } catch {
        // listing unavailable: registry/memory coverage remains
      }
    }

    const pathsToDelete = new Set<string>([this.getScopePointerPath(scopeKey)]);
    for (const manifestPath of manifestPaths) {
      if (!activeManifestPaths.has(manifestPath)) pathsToDelete.add(manifestPath);
    }
    for (const [packHash, packPath] of packPathByHash.entries()) {
      if (!activePackHashes.has(packHash)) {
        pathsToDelete.add(packPath);
        this.knownPackPaths.delete(packHash);
        this.writtenPackHashes.delete(packHash);
      }
    }

    let allOk = true;
    await Promise.all(Array.from(pathsToDelete).map(async (path) => {
      try {
        const deleted = await store.deleteFile(path);
        if (!deleted) allOk = false;
      } catch (error) {
        allOk = false;
        const message = error instanceof Error ? error.message : String(error);
        this.logger.warn('[VectorIndexStore] Failed to delete persisted vector key:', path, message);
      }
    }));

    await this.updateRegistry(scopeKey, null);
    return allOk;
  }

  /**
   * Clears all in-memory cached scope entries (persisted files untouched).
   */
  clearAll(): void {
    this.scopes.clear();
    this.scopeManifestPaths.clear();
    this.scopePackRefs.clear();
    this.knownPackPaths.clear();
    this.writtenPackHashes.clear();
  }

  /**
   * Deletes all tracked external vector pack files whose `packHash` is not
   * present in `reachablePackHashes`.
   */
  async collectGarbage(reachablePackHashes: ReadonlySet<string>): Promise<VectorGcResult> {
    const unreachable: Array<readonly [string, string]> = [];
    for (const [packHash, path] of this.knownPackPaths.entries()) {
      if (!reachablePackHashes.has(packHash)) {
        unreachable.push([packHash, path]);
      }
    }

    const deletedHashes: string[] = [];
    const failedHashes: string[] = [];

    for (const [packHash, path] of unreachable) {
      if (!this.externalStore) {
        this.knownPackPaths.delete(packHash);
        this.writtenPackHashes.delete(packHash);
        deletedHashes.push(packHash);
        continue;
      }

      try {
        const deleted = await this.externalStore.deleteFile(path);
        if (deleted) {
          this.knownPackPaths.delete(packHash);
          this.writtenPackHashes.delete(packHash);
          deletedHashes.push(packHash);
        } else {
          failedHashes.push(packHash);
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.logger.warn('[VectorIndexStore] Failed to delete unreachable pack:', path, message);
        failedHashes.push(packHash);
      }
    }

    return {
      deletedHashes,
      deletedCount: deletedHashes.length,
      failedHashes,
    };
  }

  private getRegistryPath(): string {
    return `${this.pathPrefix}/registry.json`;
  }

  private async readRegistry(): Promise<VectorScopeRegistry> {
    if (!this.externalStore) return { version: 1, scopes: {} };
    try {
      const raw = await this.externalStore.readJson<VectorScopeRegistry>(this.getRegistryPath());
      if (raw && raw.version === 1 && raw.scopes && typeof raw.scopes === 'object') {
        return raw;
      }
    } catch {
      // unreadable registry behaves as empty; pointer scan still protects packs
    }
    return { version: 1, scopes: {} };
  }

  private async updateRegistry(scopeKey: string, packHashes: readonly string[] | null, manifestPath?: string): Promise<void> {
    if (!this.externalStore) return;
    try {
      const registry = await this.readRegistry();
      const scopes: Record<string, { packHashes: readonly string[]; manifestPath?: string }> = { ...registry.scopes };
      const key = computeFingerprintHex(scopeKey);
      if (packHashes === null) {
        delete scopes[key];
      } else {
        scopes[key] = {
          packHashes: [...packHashes],
          ...(manifestPath ? { manifestPath } : {}),
        };
      }
      await this.externalStore.writeJson(this.getRegistryPath(), { version: 1, scopes } satisfies VectorScopeRegistry);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn('[VectorIndexStore] Failed to update scope registry:', message);
    }
  }

  private computeManifestPath(manifest: SerializedVectorManifest): string {
    const manifestHash = computeFingerprintHex(JSON.stringify({
      sourceTableKey: manifest.sourceTableKey,
      identity: manifest.identity ?? null,
      packRefs: (manifest.packRefs ?? []).map(ref => ({
        packHash: ref.packHash,
        chunkCount: ref.chunkCount,
      })),
    }));
    return `${this.pathPrefix}/manifests/${manifestHash}.json`;
  }

  private getScopePointerPath(scopeKey: string): string {
    return `${this.pathPrefix}/scopes/${computeFingerprintHex(scopeKey)}.json`;
  }

  private touchScopeEntry(scopeKey: string): ScopeCacheEntry | undefined {
    const entry = this.scopes.get(scopeKey);
    if (!entry) return undefined;
    this.scopes.delete(scopeKey);
    this.scopes.set(scopeKey, entry);
    return entry;
  }

  private setScopeEntry(scopeKey: string, entry: ScopeCacheEntry): void {
    if (this.scopes.has(scopeKey)) {
      this.scopes.delete(scopeKey);
    }
    this.scopes.set(scopeKey, entry);

    while (this.scopes.size > this.maxScopes) {
      const oldestKey = this.scopes.keys().next().value;
      if (oldestKey === undefined) break;
      this.scopes.delete(oldestKey);
    }
  }
}
