/**
 * Summary vector index lifecycle: incremental sync of summary rows into
 * scoped `VectorIndexRecord`s with content-hash reuse.
 *
 * Persistence layers:
 * - `VectorStFilesStorage` snapshot + per-scope manifest pointer (authoritative);
 * - `VectorTempCache` shard (`latest`) for fast cross-mount reloads;
 * - `VectorHotCache` LRU for in-memory reads.
 *
 * Unchanged content (same row/chunk hashes and embedding identity) returns the
 * existing record untouched — no re-embedding and no persistence writes, so
 * callers never emit false mirror-change alerts.
 */

import type { TableRow } from '../../core/types/table';
import type {
  VectorChunk,
  VectorEmbeddingConfig,
  VectorEmbeddingIdentity,
  VectorIndexRecord,
  VectorIndexRow,
  VectorIndexScope,
} from '../../core/types/vector';
import { throwIfAborted } from '../../core/utils/abort';
import { logWarn } from '../../core/utils/logger';
import { sha256Hex } from '../../core/utils/sha256';
import {
  VectorHotCache,
  VectorStFilesStorage,
  VectorTempCache,
  buildVectorIndexSingleSnapshotV2FilePath,
  buildVectorIndexStableFilePath,
  normalizeVectorScope,
  serializeVectorScope,
} from '../../data/storage/caches';
import {
  EmbeddingService,
  buildEmbeddingIdentity,
  buildPreparedRowsFromInputs,
  buildRowChunks,
  embeddingIdentitiesMatch,
  normalizeEmbeddingDimension,
  prepareSummaryRows,
  resolveRowChunkOptions,
  toFloat32Vector,
  type PreparedVectorRow,
  type RowChunkOptions,
  type SummaryTableRowInput,
} from './embedding-service';

// ─── Types ────────────────────────────────────────────────────────────────

export interface VectorIndexSyncInput {
  scope: Partial<VectorIndexScope>;
  /** Raw summary table content including the header row. */
  tableContent?: readonly TableRow[] | null;
  /** Pre-extracted rows; used only when `tableContent` is not provided. */
  rows?: readonly SummaryTableRowInput[] | null;
  chunkOptions?: RowChunkOptions;
  /** Set to `false` to compute the record without touching persistence. */
  persist?: boolean;
  writeGeneration?: string;
  signal?: AbortSignal | null;
}

export interface VectorIndexSyncResult {
  record: VectorIndexRecord;
  scope: VectorIndexScope;
  indexId: string;
  signature: string;
  changed: boolean;
  embeddedChunkCount: number;
  reusedChunkCount: number;
  addedRowCount: number;
  removedRowCount: number;
  updatedRowCount: number;
  persisted: boolean;
  writeGeneration?: string;
}

export interface VectorSnapshotPointer {
  version: 1;
  indexId: string;
  scope: VectorIndexScope;
  writeGeneration: string;
  snapshotPath: string;
  vectorRevision: string;
  updatedAt: string;
}

export const VECTOR_TEMP_CACHE_LATEST_SHARD = 'latest';

// ─── Pure helpers ─────────────────────────────────────────────────────────

export function buildVectorIndexId(scopeInput: Partial<VectorIndexScope>): string {
  const scope = normalizeVectorScope(scopeInput);
  return `summary-vector:${sha256Hex(serializeVectorScope(scope))}`;
}

function vectorLength(vector: unknown): number {
  if (!vector || typeof vector !== 'object') return 0;
  const length = Number((vector as { length?: unknown }).length);
  return Number.isFinite(length) && length > 0 ? Math.floor(length) : 0;
}

function chunkLookupKey(rowKey: string, chunkId: string): string {
  return `${rowKey}\u0000${chunkId}`;
}

function rowOrderOf(row: VectorIndexRow): number {
  const value = Number(row.rowOrder);
  return Number.isFinite(value) ? value : 0;
}

export function computeVectorIndexSignature(
  rows: readonly VectorIndexRow[],
  chunks: readonly VectorChunk[],
): string {
  const rowPayload = rows.map((row) => [
    row.rowKey ?? '',
    row.rowId ?? '',
    rowOrderOf(row),
    row.timeSpan ?? '',
    row.location ?? '',
    row.summary ?? '',
    row.indexCode ?? '',
    row.vectorSourceHash ?? '',
    Array.isArray(row.chunkIds) ? row.chunkIds : [],
  ]);
  const chunkPayload = chunks.map((chunk) => [
    chunk.chunkId ?? '',
    chunk.chunkKey ?? '',
    chunk.rowKey ?? '',
    chunk.textHash ?? chunk.text ?? '',
    chunk.dimension ?? vectorLength(chunk.vector),
    vectorLength(chunk.vector),
  ]);
  return sha256Hex(JSON.stringify([rowPayload, chunkPayload]));
}

function sameRowContent(left: VectorIndexRow, right: VectorIndexRow): boolean {
  return left.rowId === right.rowId
    && rowOrderOf(left) === rowOrderOf(right)
    && left.timeSpan === right.timeSpan
    && left.location === right.location
    && left.summary === right.summary
    && left.indexCode === right.indexCode
    && (left.vectorSourceHash ?? '') === (right.vectorSourceHash ?? '')
    && JSON.stringify(left.chunkIds ?? []) === JSON.stringify(right.chunkIds ?? []);
}

function scopesEqual(left: VectorIndexScope, right: VectorIndexScope): boolean {
  return left.chatKey === right.chatKey
    && left.isolationKey === right.isolationKey
    && left.sourceTableKey === right.sourceTableKey;
}

function normalizeLoadedRecord(record: VectorIndexRecord): VectorIndexRecord {
  const rows = Array.isArray(record.rows)
    ? record.rows.map((row) => ({
      ...row,
      ...(Array.isArray(row?.chunkIds) ? { chunkIds: [...row.chunkIds] } : {}),
    }))
    : [];
  const chunks = Array.isArray(record.chunks)
    ? record.chunks.map((chunk) => ({
      ...chunk,
      vector: toFloat32Vector(chunk?.vector as ArrayLike<number> | null | undefined),
    }))
    : [];
  return { ...record, rows, chunks };
}

function serializeRecord(record: VectorIndexRecord): VectorIndexRecord {
  return {
    ...record,
    rows: record.rows.map((row) => ({ ...row, ...(Array.isArray(row.chunkIds) ? { chunkIds: [...row.chunkIds] } : {}) })),
    // Float32Array is not JSON-safe (it loses `.length`); persist plain number[].
    chunks: record.chunks.map((chunk) => ({
      ...chunk,
      vector: Array.from(chunk.vector as ArrayLike<number>, (value) => {
        const numeric = Number(value);
        return Number.isFinite(numeric) ? numeric : 0;
      }),
    })),
  };
}

function isRecordForScope(record: unknown, scope: VectorIndexScope, indexId: string): record is VectorIndexRecord {
  if (!record || typeof record !== 'object') return false;
  const candidate = record as Partial<VectorIndexRecord>;
  if (candidate.indexId !== indexId) return false;
  if (!candidate.scope || typeof candidate.scope !== 'object') return false;
  if (!scopesEqual(normalizeVectorScope(candidate.scope), scope)) return false;
  return Array.isArray(candidate.rows) && Array.isArray(candidate.chunks) && !!candidate.embedding;
}

function isSnapshotPointer(value: unknown): value is VectorSnapshotPointer {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<VectorSnapshotPointer>;
  return typeof candidate.snapshotPath === 'string' && candidate.snapshotPath.length > 0;
}

// ─── Service ──────────────────────────────────────────────────────────────

export interface VectorIndexServiceOptions {
  embeddingConfig?: Partial<VectorEmbeddingConfig>;
  embeddingService?: EmbeddingService;
  hotCache?: VectorHotCache;
  tempCache?: VectorTempCache<VectorIndexRecord>;
  stFilesStorage?: VectorStFilesStorage;
  chunkOptions?: RowChunkOptions;
  now?: () => number;
}

export class VectorIndexService {
  private readonly embeddingService: EmbeddingService;
  private readonly embeddingConfig: Partial<VectorEmbeddingConfig>;
  private readonly hotCache: VectorHotCache;
  private readonly tempCache: VectorTempCache<VectorIndexRecord>;
  private readonly stFilesStorage: VectorStFilesStorage;
  private readonly defaultChunkOptions: RowChunkOptions;
  private readonly now: () => number;

  constructor(options: VectorIndexServiceOptions = {}) {
    this.embeddingService = options.embeddingService ?? new EmbeddingService({ config: options.embeddingConfig ?? {} });
    this.embeddingConfig = options.embeddingConfig ?? this.embeddingService.getConfig();
    this.hotCache = options.hotCache ?? new VectorHotCache();
    this.tempCache = options.tempCache ?? new VectorTempCache<VectorIndexRecord>();
    this.stFilesStorage = options.stFilesStorage ?? new VectorStFilesStorage();
    this.defaultChunkOptions = options.chunkOptions ?? {};
    this.now = options.now ?? Date.now;
  }

  private snapshotPath(scope: VectorIndexScope, indexId: string, writeGeneration: string): string {
    return buildVectorIndexSingleSnapshotV2FilePath({ ...scope, indexId, writeGeneration });
  }

  private pointerPath(scope: VectorIndexScope): string {
    return buildVectorIndexStableFilePath({ ...scope, role: 'manifest' });
  }

  async loadIndex(
    scopeInput: Partial<VectorIndexScope>,
    options: { fresh?: boolean } = {},
  ): Promise<VectorIndexRecord | null> {
    const scope = normalizeVectorScope(scopeInput);
    const indexId = buildVectorIndexId(scope);
    if (!options.fresh) {
      const hot = this.hotCache.get(indexId, scope);
      if (hot && isRecordForScope(hot, scope, indexId)) return normalizeLoadedRecord(hot);

      const temp = this.tempCache.getShard(indexId, VECTOR_TEMP_CACHE_LATEST_SHARD, { chatKey: scope.chatKey });
      if (temp && isRecordForScope(temp, scope, indexId)) {
        const normalized = normalizeLoadedRecord(temp);
        this.hotCache.put(normalized);
        return normalized;
      }
    }

    const pointerResult = await this.stFilesStorage.readJson<unknown>(this.pointerPath(scope));
    if (!pointerResult.ok) {
      if (pointerResult.status !== 404 || pointerResult.corrupted) {
        logWarn('[向量索引] 读取索引指针失败:', pointerResult.error || '未知错误');
      }
      return null;
    }
    const pointer = pointerResult.data;
    if (!isSnapshotPointer(pointer)) return null;
    if (pointer.scope && !scopesEqual(normalizeVectorScope(pointer.scope), scope)) return null;
    if (pointer.indexId && pointer.indexId !== indexId) return null;

    const snapshotResult = await this.stFilesStorage.readJson<unknown>(pointer.snapshotPath);
    if (!snapshotResult.ok || !isRecordForScope(snapshotResult.data, scope, indexId)) {
      if (!snapshotResult.ok) logWarn('[向量索引] 读取索引快照失败:', snapshotResult.error || '未知错误');
      return null;
    }
    const record = normalizeLoadedRecord(snapshotResult.data);
    this.hotCache.put(record);
    this.tempCache.setShard(indexId, VECTOR_TEMP_CACHE_LATEST_SHARD, record, {
      chatKey: scope.chatKey,
      checksum: record.vectorRevision,
    });
    return record;
  }

  async syncIndex(input: VectorIndexSyncInput): Promise<VectorIndexSyncResult> {
    throwIfAborted(input.signal);
    const scope = normalizeVectorScope(input.scope);
    const indexId = buildVectorIndexId(scope);
    const summaryKey = scope.sourceTableKey;

    let preparedRows: PreparedVectorRow[];
    if (input.tableContent !== undefined && input.tableContent !== null) {
      const prepared = prepareSummaryRows({ content: input.tableContent }, summaryKey);
      if (prepared.error) throw new Error(`[向量索引] ${prepared.error}`);
      preparedRows = prepared.rows;
    } else {
      preparedRows = buildPreparedRowsFromInputs(summaryKey, input.rows ?? []);
    }

    const chunkOptions = resolveRowChunkOptions({ ...this.defaultChunkOptions, ...(input.chunkOptions ?? {}) });
    const existing = await this.loadIndex(scope);
    throwIfAborted(input.signal);
    const targetBaseIdentity = buildEmbeddingIdentity(this.embeddingConfig, 0);
    const identityReusable = !!existing && embeddingIdentitiesMatch(existing.embedding, targetBaseIdentity);

    const existingChunks = new Map<string, VectorChunk>();
    if (identityReusable && existing) {
      for (const chunk of existing.chunks) {
        if (!chunk?.rowKey || !chunk.chunkId) continue;
        existingChunks.set(chunkLookupKey(chunk.rowKey, chunk.chunkId), chunk);
      }
    }

    const chunkSources = buildRowChunks(preparedRows, chunkOptions);
    const reusedVectors = new Map<string, Float32Array>();
    const chunksToEmbed: typeof chunkSources = [];
    for (const source of chunkSources) {
      const key = chunkLookupKey(source.rowKey, source.chunkId);
      const previous = existingChunks.get(key);
      if (previous && previous.textHash === source.textHash && vectorLength(previous.vector) > 0) {
        reusedVectors.set(key, toFloat32Vector(previous.vector as ArrayLike<number>));
      } else {
        chunksToEmbed.push(source);
      }
    }

    const embeddedVectors = new Map<string, Float32Array>();
    if (chunksToEmbed.length > 0) {
      const embedded = await this.embeddingService.embedRowChunks(chunksToEmbed, { signal: input.signal });
      for (const chunk of embedded.chunks) {
        embeddedVectors.set(chunkLookupKey(chunk.rowKey, chunk.chunkId), chunk.vector as Float32Array);
      }
    }
    throwIfAborted(input.signal);

    const model = String(this.embeddingConfig.embeddingModel ?? '').trim();
    const existingDimension = identityReusable && existing
      ? normalizeEmbeddingDimension(existing.embedding.dimension)
      : 0;
    let dimension = 0;
    const builtChunks: VectorChunk[] = [];
    for (const source of chunkSources) {
      const key = chunkLookupKey(source.rowKey, source.chunkId);
      const vector = reusedVectors.get(key) ?? embeddedVectors.get(key);
      if (!vector || vector.length === 0) throw new Error(`[向量索引] chunk ${source.chunkId} 缺少向量。`);
      if (!dimension) dimension = vector.length;
      else if (vector.length !== dimension) {
        throw new Error(`[向量索引] Embedding 维度不一致：期望 ${dimension}，实际 ${vector.length}。`);
      }
      if (existingDimension > 0 && vector.length !== existingDimension) {
        throw new Error(`[向量索引] Embedding 维度与既有索引不一致：既有 ${existingDimension}，本次 ${vector.length}。`);
      }
      builtChunks.push({
        chunkId: source.chunkId,
        chunkKey: source.chunkKey,
        rowKey: source.rowKey,
        text: source.text,
        vector,
        sequence: source.sequence,
        textHash: source.textHash,
        embeddingModel: model,
        dimension: vector.length,
      });
    }
    if (!dimension) dimension = existingDimension;

    const chunksByRowKey = new Map<string, VectorChunk[]>();
    for (const chunk of builtChunks) {
      const list = chunksByRowKey.get(chunk.rowKey as string) ?? [];
      list.push(chunk);
      chunksByRowKey.set(chunk.rowKey as string, list);
    }
    const rows: VectorIndexRow[] = [];
    for (const prepared of preparedRows) {
      const rowChunks = chunksByRowKey.get(prepared.rowKey) ?? [];
      if (!rowChunks.length) continue;
      rows.push({
        rowId: prepared.rowId,
        rowKey: prepared.rowKey,
        rowOrder: prepared.rowOrder,
        timeSpan: prepared.timeSpan,
        location: prepared.location,
        summary: prepared.summary,
        indexCode: prepared.indexCode,
        vectorSourceHash: prepared.vectorSourceHash,
        chunkIds: rowChunks.map((chunk) => chunk.chunkId as string),
      });
    }
    rows.sort((left, right) => rowOrderOf(left) - rowOrderOf(right) || String(left.rowKey).localeCompare(String(right.rowKey)));

    const chunks: VectorChunk[] = [];
    for (const row of rows) {
      for (const chunk of chunksByRowKey.get(row.rowKey) ?? []) {
        chunks.push({ ...chunk, sequence: chunks.length });
      }
    }

    const signature = computeVectorIndexSignature(rows, chunks);
    const targetIdentity: VectorEmbeddingIdentity = buildEmbeddingIdentity(this.embeddingConfig, dimension);

    const existingRowsByKey = new Map<string, VectorIndexRow>();
    for (const row of existing?.rows ?? []) existingRowsByKey.set(row.rowKey, row);
    let addedRowCount = 0;
    let updatedRowCount = 0;
    for (const row of rows) {
      const previous = existingRowsByKey.get(row.rowKey);
      if (!previous) {
        addedRowCount += 1;
      } else {
        if (!sameRowContent(previous, row)) updatedRowCount += 1;
        existingRowsByKey.delete(row.rowKey);
      }
    }
    const removedRowCount = existingRowsByKey.size;

    const unchanged = !!existing
      && computeVectorIndexSignature(existing.rows, existing.chunks) === signature
      && embeddingIdentitiesMatch(existing.embedding, targetIdentity)
      && normalizeEmbeddingDimension(existing.embedding.dimension) === dimension;
    if (unchanged && existing) {
      return {
        record: existing,
        scope,
        indexId,
        signature,
        changed: false,
        embeddedChunkCount: 0,
        reusedChunkCount: chunkSources.length,
        addedRowCount: 0,
        removedRowCount: 0,
        updatedRowCount: 0,
        persisted: false,
        writeGeneration: existing.writeGeneration,
      };
    }

    const updatedAt = new Date(this.now()).toISOString();
    const writeGeneration = String(input.writeGeneration ?? '').trim() || `g_${signature.slice(0, 16)}`;
    const record: VectorIndexRecord = {
      indexId,
      scope,
      embedding: targetIdentity,
      checkpointId: `checkpoint_${signature.slice(0, 16)}`,
      writeGeneration,
      vectorRevision: signature,
      status: 'ready',
      rows,
      chunks,
      updatedAt,
    };

    let persisted = false;
    if (input.persist !== false) {
      await this.persistIndex(record);
      persisted = true;
    }
    return {
      record,
      scope,
      indexId,
      signature,
      changed: true,
      embeddedChunkCount: chunksToEmbed.length,
      reusedChunkCount: chunkSources.length - chunksToEmbed.length,
      addedRowCount,
      removedRowCount,
      updatedRowCount,
      persisted,
      writeGeneration,
    };
  }

  private async persistIndex(record: VectorIndexRecord): Promise<void> {
    const scope = record.scope;
    const writeGeneration = record.writeGeneration || 'current';
    const snapshotPath = this.snapshotPath(scope, record.indexId, writeGeneration);
    const snapshotResult = await this.stFilesStorage.writeJson(snapshotPath, serializeRecord(record), {
      role: 'snapshot',
      scope,
      chunkCount: record.chunks.length,
      rowCount: record.rows.length,
      status: 'ready',
    });
    if (!snapshotResult.ok) {
      throw new Error(`[向量索引] 快照写入失败：${snapshotResult.error || '未知错误'}（path=${snapshotPath}）`);
    }
    const pointerPath = this.pointerPath(scope);
    const pointer: VectorSnapshotPointer = {
      version: 1,
      indexId: record.indexId,
      scope,
      writeGeneration,
      snapshotPath,
      vectorRevision: record.vectorRevision ?? '',
      updatedAt: String(record.updatedAt),
    };
    const pointerResult = await this.stFilesStorage.writeJson(pointerPath, pointer, {
      role: 'manifest',
      scope,
      status: 'ready',
    });
    if (!pointerResult.ok) {
      throw new Error(`[向量索引] 索引指针写入失败：${pointerResult.error || '未知错误'}（path=${pointerPath}）`);
    }
    this.hotCache.put(record);
    this.tempCache.setShard(record.indexId, VECTOR_TEMP_CACHE_LATEST_SHARD, record, {
      chatKey: scope.chatKey,
      checksum: record.vectorRevision,
    });
  }

  async removeIndex(scopeInput: Partial<VectorIndexScope>): Promise<void> {
    const scope = normalizeVectorScope(scopeInput);
    const indexId = buildVectorIndexId(scope);
    this.hotCache.delete(indexId);
    this.tempCache.deleteByIndexId(indexId);
    const pointerPath = this.pointerPath(scope);
    const pointerResult = await this.stFilesStorage.readJson<unknown>(pointerPath);
    if (pointerResult.ok && isSnapshotPointer(pointerResult.data)) {
      if (pointerResult.data.indexId === indexId) {
        await this.stFilesStorage.deleteJson(pointerResult.data.snapshotPath);
      }
    }
    await this.stFilesStorage.deleteJson(pointerPath);
  }
}
