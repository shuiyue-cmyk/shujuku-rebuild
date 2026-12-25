/**
 * domain/vector/vector-index-store.ts — Instance-scoped LRU scope cache and
 * content-addressed vector pack persistence with incremental row diffing and GC.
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
import { computeFingerprintHex, computeUtf8ByteLength } from './vector-config';

export const DEFAULT_MAX_CACHED_SCOPES = 16;
export const DEFAULT_PACK_CHUNK_LIMIT = 256;
export const DEFAULT_VECTOR_PATH_PREFIX = 'udb_vectors';
export const DEFAULT_BROWSER_VECTOR_STORAGE_PREFIX = 'udb_vec_fs:';

export interface BrowserStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/**
 * Lightweight `localStorage`-compatible `IExternalVectorFileStore` fallback
 * for browser environments when no external SillyTavern file store is supplied.
 * Returns `undefined` when Web Storage is unavailable.
 */
export function createBrowserVectorFileStore(options?: {
  readonly storage?: BrowserStorageLike;
  readonly prefix?: string;
}): IExternalVectorFileStore | undefined {
  let storage = options?.storage;
  if (!storage) {
    try {
      if (typeof globalThis !== 'undefined' && 'localStorage' in globalThis) {
        const candidate = (globalThis as { localStorage?: BrowserStorageLike }).localStorage;
        if (
          candidate
          && typeof candidate.getItem === 'function'
          && typeof candidate.setItem === 'function'
          && typeof candidate.removeItem === 'function'
        ) {
          storage = candidate;
        }
      }
    } catch {
      return undefined;
    }
  }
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

// ─── Public Types ───────────────────────────────────────────────────────────

export interface ChronicleRowInput {
  readonly rowKey: string;
  readonly rowOrder: number;
  readonly text: string;
  readonly textHash: string;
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
   * through `externalStore` when configured. Returns a floor-synchronized `UdbV3VectorMirrorRef`.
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
      const serializedChunks: SerializedVectorChunk[] = slice.map(chunk => ({
        chunkId: chunk.chunkId,
        rowKey: chunk.rowKey,
        rowOrder: chunk.rowOrder,
        text: chunk.text,
        textHash: chunk.textHash,
        f32b64: encodeFloat32Base64(chunk.vector),
      }));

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
        const writeResult = await this.externalStore.writeJson(packPath, packPayload);
        if (!writeResult.ok) {
          throw new Error(writeResult.error ?? `Failed to write vector pack: ${packPath}`);
        }
        byteLength = writeResult.byteLength;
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
      this.scopeManifestPaths.set(scopeKey, manifestPath);
      this.scopePackRefs.set(scopeKey, packRefs);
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
    for (const ref of manifest.packRefs) {
      const pack = await this.externalStore.readJson<SerializedVectorPack>(ref.path);
      if (!pack || !Array.isArray(pack.chunks)) {
        continue;
      }
      this.knownPackPaths.set(ref.packHash, ref.path);
      for (const item of pack.chunks) {
        loadedChunks.push({
          chunkId: item.chunkId,
          rowKey: item.rowKey,
          rowOrder: item.rowOrder,
          text: item.text,
          textHash: item.textHash,
          vector: decodeFloat32Base64(item.f32b64),
        });
      }
    }

    const orderedChunks = loadedChunks
      .slice()
      .sort((a, b) => a.rowOrder - b.rowOrder || a.rowKey.localeCompare(b.rowKey));
    const manifestHash = computeFingerprintHex(JSON.stringify({
      sourceTableKey: manifest.sourceTableKey,
      identity: manifest.identity ?? null,
      packRefs: manifest.packRefs.map(ref => ({
        packHash: ref.packHash,
        chunkCount: ref.chunkCount,
      })),
    }));
    const manifestPath = `${this.pathPrefix}/manifests/${manifestHash}.json`;
    const mirrorRef: UdbV3VectorMirrorRef = {
      sourceTableKey: manifest.sourceTableKey,
      manifestHash,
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
   * Removes cached state for a single scope and asynchronously deletes its persisted scope
   * pointer, manifest, and unreferenced pack files from `externalStore`.
   */
  clearScope(scopeKey: string): void {
    void this.deleteScope(scopeKey);
  }

  /**
   * Removes cached state for a single scope AND awaits deletion of its persisted
   * scope pointer, manifest, and unreferenced pack files from `externalStore`.
   */
  async deleteScope(scopeKey: string): Promise<boolean> {
    const cached = this.scopes.get(scopeKey);
    const trackedPacks = cached?.packRefs ?? this.scopePackRefs.get(scopeKey) ?? [];
    const trackedManifest = cached?.mirrorRef?.manifestPath ?? this.scopeManifestPaths.get(scopeKey);

    this.scopes.delete(scopeKey);
    this.scopeManifestPaths.delete(scopeKey);
    this.scopePackRefs.delete(scopeKey);

    if (!this.externalStore) return true;

    const activePackHashes = new Set<string>();
    for (const entry of this.scopes.values()) {
      for (const ref of entry.packRefs) {
        activePackHashes.add(ref.packHash);
      }
    }

    const store = this.externalStore;
    const pathsToDelete: string[] = [this.getScopePointerPath(scopeKey)];
    if (trackedManifest) {
      pathsToDelete.push(trackedManifest);
    }
    for (const ref of trackedPacks) {
      if (!activePackHashes.has(ref.packHash)) {
        pathsToDelete.push(ref.path);
        this.knownPackPaths.delete(ref.packHash);
      }
    }

    let allOk = true;
    const deleteTasks = pathsToDelete.map(async (path) => {
      try {
        const deleted = await store.deleteFile(path);
        if (!deleted) allOk = false;
      } catch (error) {
        allOk = false;
        const message = error instanceof Error ? error.message : String(error);
        this.logger.warn('[VectorIndexStore] Failed to delete persisted vector key:', path, message);
      }
    });
    await Promise.all(deleteTasks);
    return allOk;
  }

  /**
   * Clears all in-memory cached scope entries.
   */
  clearAll(): void {
    this.scopes.clear();
    this.scopeManifestPaths.clear();
    this.scopePackRefs.clear();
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
        deletedHashes.push(packHash);
        continue;
      }

      try {
        const deleted = await this.externalStore.deleteFile(path);
        if (deleted) {
          this.knownPackPaths.delete(packHash);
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
