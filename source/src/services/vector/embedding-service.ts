/**
 * Vector embedding service: summary-table row preparation, deterministic
 * content hashes, chunking, batching and vector math helpers.
 *
 * Persisted identity rules follow the legacy data contracts:
 * - `vectorSourceText` = summary + chronicle, truncated to 1600 chars;
 * - `rowKey` = `summary-row:<sha256(summaryKey:rowId:indexCode)>`;
 * - `vectorSourceHash` = sha256(vectorSourceText).
 */

import type { TableRow } from '../../core/types/table';
import type {
  VectorChunk,
  VectorEmbeddingConfig,
  VectorEmbeddingIdentity,
  VectorIndexRow,
} from '../../core/types/vector';
import { isAbortError, throwIfAborted } from '../../core/utils/abort';
import { runWithConcurrency } from '../../core/utils/concurrency';
import { logWarn } from '../../core/utils/logger';
import { sha256Hex } from '../../core/utils/sha256';
import {
  fetchEmbeddings as gatewayFetchEmbeddings,
  type EmbeddingGatewayConfig,
  type EmbeddingVectorResult,
} from '../../data/gateways/vector-embedding-gateway';

// ─── Constants ────────────────────────────────────────────────────────────

export const SUMMARY_VECTOR_SOURCE_TEXT_MAX_CHARS = 1600;
export const SUMMARY_VECTOR_SOURCE_TEXT_VERSION = 2;
export const DEFAULT_EMBEDDING_QUERY_RETRY_MAX_CHARS = 300;
export const DEFAULT_SUMMARY_CHUNK_SENTENCE_COUNT = 2;
export const DEFAULT_MAX_ROWS_PER_EMBEDDING_REQUEST = 30;
export const DEFAULT_MAX_INPUT_CHARS_PER_EMBEDDING_REQUEST = 24000;

const TIME_COLUMN_ALIASES = ['时间跨度', '时间', '阶段', '时段'];
const LOCATION_COLUMN_ALIASES = ['地点', '位置', '场景', '场所'];
const SUMMARY_COLUMN_ALIASES = ['概要', '概览', '概述', '摘要'];
const INDEX_COLUMN_ALIASES = ['编码索引'];
const CHRONICLE_COLUMN_ALIASES = ['纪要', '纪要内容', '纪要正文', '事件纪要', '详细纪要', '正文'];

// ─── Row preparation & hashing ────────────────────────────────────────────

export interface SummaryTableRowInput {
  rowId?: string;
  rowOrder?: number;
  timeSpan?: string;
  location?: string;
  summary?: string;
  indexCode?: string;
  chronicleText?: string;
}

export interface PreparedVectorRow extends VectorIndexRow {
  chronicleText: string;
  vectorSourceText: string;
  vectorSourceHash: string;
  chunkIds: string[];
}

export type SummaryTableLike = { content?: readonly TableRow[] | null } | readonly TableRow[] | null | undefined;

export interface PrepareSummaryRowsResult {
  rows: PreparedVectorRow[];
  skippedRowCount: number;
  error: string;
}

export function normalizeSummaryText(value: unknown): string {
  return String(value ?? '').trim();
}

export function normalizeSummaryKey(summaryKey: unknown): string {
  return normalizeSummaryText(summaryKey) || 'summary';
}

export function buildVectorSourceText(summary: unknown, chronicleText: unknown): string {
  const combined = [normalizeSummaryText(summary), normalizeSummaryText(chronicleText)]
    .filter(Boolean)
    .join('\n');
  return combined.length > SUMMARY_VECTOR_SOURCE_TEXT_MAX_CHARS
    ? combined.slice(0, SUMMARY_VECTOR_SOURCE_TEXT_MAX_CHARS)
    : combined;
}

export function hashVectorSourceText(vectorSourceText: string): string {
  return sha256Hex(String(vectorSourceText ?? ''));
}

export function buildStableSummaryRowKey(summaryKey: string, rowId: string, indexCode: string): string {
  return `summary-row:${sha256Hex(`${normalizeSummaryKey(summaryKey)}:${rowId}:${indexCode}`)}`;
}

export function buildPreparedVectorRow(
  summaryKey: string,
  input: SummaryTableRowInput,
  fallbackRowOrder = 0,
): PreparedVectorRow | null {
  const timeSpan = normalizeSummaryText(input.timeSpan);
  const location = normalizeSummaryText(input.location);
  const summary = normalizeSummaryText(input.summary);
  const indexCode = normalizeSummaryText(input.indexCode);
  const chronicleText = normalizeSummaryText(input.chronicleText);
  const vectorSourceText = buildVectorSourceText(summary, chronicleText);
  const rowId = normalizeSummaryText(input.rowId) || indexCode;
  if (!rowId || !summary || !indexCode || !vectorSourceText) return null;
  const explicitOrder = input.rowOrder === null || input.rowOrder === undefined
    ? Number.NaN
    : Number(input.rowOrder);
  return {
    rowId,
    rowKey: buildStableSummaryRowKey(summaryKey, rowId, indexCode),
    rowOrder: Number.isFinite(explicitOrder) ? Math.floor(explicitOrder) : fallbackRowOrder,
    timeSpan,
    location,
    summary,
    indexCode,
    chronicleText,
    vectorSourceText,
    vectorSourceHash: hashVectorSourceText(vectorSourceText),
    chunkIds: [],
  };
}

export function buildPreparedRowsFromInputs(
  summaryKey: string,
  inputs: readonly SummaryTableRowInput[],
): PreparedVectorRow[] {
  const rows: PreparedVectorRow[] = [];
  inputs.forEach((input, index) => {
    const row = buildPreparedVectorRow(summaryKey, input, index);
    if (row) rows.push(row);
  });
  return rows;
}

function resolveTableContent(table: SummaryTableLike): readonly TableRow[] {
  if (Array.isArray(table)) return table as readonly TableRow[];
  const content = (table as { content?: unknown } | null | undefined)?.content;
  return Array.isArray(content) ? (content as TableRow[]) : [];
}

function resolveColumnIndex(headerRow: readonly unknown[], aliases: readonly string[], fallbackIndex = -1): number {
  const normalizeAlias = (value: unknown): string => normalizeSummaryText(value).replace(/\s+/g, '');
  const normalizedAliases = aliases.map(normalizeAlias);
  const index = headerRow.findIndex((header) => normalizedAliases.includes(normalizeAlias(header)));
  return index >= 0 ? index : fallbackIndex;
}

export function prepareSummaryRows(table: SummaryTableLike, summaryKey: string): PrepareSummaryRowsResult {
  const content = resolveTableContent(table);
  const headerRow = Array.isArray(content[0]) ? content[0] : [];
  const timeSpanColIdx = resolveColumnIndex(headerRow, TIME_COLUMN_ALIASES, 0);
  const locationColIdx = resolveColumnIndex(headerRow, LOCATION_COLUMN_ALIASES, 1);
  const summaryColIdx = resolveColumnIndex(headerRow, SUMMARY_COLUMN_ALIASES);
  const indexColIdx = resolveColumnIndex(headerRow, INDEX_COLUMN_ALIASES);
  const chronicleColIdx = resolveColumnIndex(headerRow, CHRONICLE_COLUMN_ALIASES);
  if (summaryColIdx < 0) {
    return { rows: [], skippedRowCount: 0, error: '纪要表缺少概要列，无法构建纪要向量索引。' };
  }
  if (indexColIdx < 0) {
    return { rows: [], skippedRowCount: 0, error: '纪要表缺少编码索引列，无法构建纪要向量索引。' };
  }

  const dataRows = content.slice(1).filter((row): row is TableRow => Array.isArray(row));
  const rows: PreparedVectorRow[] = [];
  let skippedRowCount = 0;
  dataRows.forEach((row, rowIndex) => {
    const timeSpan = normalizeSummaryText(row?.[timeSpanColIdx]);
    const location = normalizeSummaryText(row?.[locationColIdx]);
    const summary = normalizeSummaryText(row?.[summaryColIdx]);
    const indexCode = normalizeSummaryText(row?.[indexColIdx]);
    const chronicleText = chronicleColIdx >= 0 && chronicleColIdx !== summaryColIdx
      ? normalizeSummaryText(row?.[chronicleColIdx])
      : '';
    const rowId = normalizeSummaryText(row?.[0]) || indexCode;
    const prepared = buildPreparedVectorRow(
      summaryKey,
      { rowId, rowOrder: rowIndex, timeSpan, location, summary, indexCode, chronicleText },
      rowIndex,
    );
    if (!prepared) {
      skippedRowCount += 1;
      return;
    }
    rows.push(prepared);
  });
  return { rows, skippedRowCount, error: '' };
}

// ─── Chunking ─────────────────────────────────────────────────────────────

export interface RowChunkOptions {
  sentenceCount?: number;
  chunkBySentence?: boolean;
}

export interface ResolvedRowChunkOptions {
  sentenceCount: number;
  chunkBySentence: boolean;
}

export function resolveRowChunkOptions(options: RowChunkOptions = {}): ResolvedRowChunkOptions {
  return {
    sentenceCount: Math.max(1, Math.floor(Number(options.sentenceCount) || DEFAULT_SUMMARY_CHUNK_SENTENCE_COUNT)),
    chunkBySentence: options.chunkBySentence === true,
  };
}

export function splitSentences(text: string): string[] {
  const normalized = normalizeSummaryText(text);
  if (!normalized) return [];
  const matches = normalized.match(/[^。！？!?；;\n]+[。！？!?；;]?/g);
  const sentences = Array.isArray(matches)
    ? matches.map((item) => normalizeSummaryText(item)).filter(Boolean)
    : [normalized];
  return sentences.length > 0 ? sentences : [normalized];
}

export function chunkRowText(vectorSourceText: string, options: RowChunkOptions = {}): string[] {
  const normalized = normalizeSummaryText(vectorSourceText);
  if (!normalized) return [];
  const resolved = resolveRowChunkOptions(options);
  if (!resolved.chunkBySentence) return [normalized];
  const sentences = splitSentences(normalized);
  const chunks: string[] = [];
  for (let index = 0; index < sentences.length; index += resolved.sentenceCount) {
    const chunkText = normalizeSummaryText(sentences.slice(index, index + resolved.sentenceCount).join(''));
    if (chunkText) chunks.push(chunkText);
  }
  return chunks.length > 0 ? chunks : [normalized];
}

export interface PreparedVectorChunk {
  chunkId: string;
  chunkKey: string;
  rowKey: string;
  rowId: string;
  rowOrder: number;
  text: string;
  textHash: string;
  sequence: number;
}

export function buildChunkKey(rowKey: string, text: string): string {
  return `chunk_${sha256Hex(`${rowKey}\u0000${text}`)}`;
}

export function buildRowChunks(
  rows: readonly PreparedVectorRow[],
  options: RowChunkOptions = {},
): PreparedVectorChunk[] {
  const resolved = resolveRowChunkOptions(options);
  const chunks: PreparedVectorChunk[] = [];
  rows.forEach((row) => {
    const texts = chunkRowText(row.vectorSourceText, resolved);
    texts.forEach((text, chunkIndex) => {
      chunks.push({
        chunkId: `${row.rowKey}:chunk:${chunkIndex}`,
        chunkKey: buildChunkKey(row.rowKey, text),
        rowKey: row.rowKey,
        rowId: row.rowId,
        rowOrder: row.rowOrder,
        text,
        textHash: sha256Hex(text),
        sequence: chunks.length,
      });
    });
  });
  return chunks;
}

// ─── Vector math ──────────────────────────────────────────────────────────

export function toFloat32Vector(vector: ArrayLike<number> | null | undefined): Float32Array {
  const length = vector && Number.isFinite(Number((vector as ArrayLike<number>).length))
    ? Math.max(0, Math.floor(Number((vector as ArrayLike<number>).length)))
    : 0;
  const output = new Float32Array(length);
  for (let index = 0; index < length; index += 1) {
    const value = Number((vector as ArrayLike<number>)[index]);
    output[index] = Number.isFinite(value) ? value : 0;
  }
  return output;
}

/** Euclidean norm; returns 0 for empty/invalid vectors. */
export function computeVectorNorm(vector: ArrayLike<number> | null | undefined): number {
  if (!vector) return 0;
  const length = Math.max(0, Math.floor(Number(vector.length) || 0));
  let sumSquares = 0;
  for (let index = 0; index < length; index += 1) {
    const value = Number(vector[index]);
    if (Number.isFinite(value)) sumSquares += value * value;
  }
  if (!Number.isFinite(sumSquares) || sumSquares <= 0) return 0;
  return Math.sqrt(sumSquares);
}

/**
 * Cosine similarity. Dimension mismatch returns 0 instead of truncating; an
 * optional precomputed Euclidean norm for `left` avoids rescanning the query.
 */
export function cosineSimilarity(
  left: ArrayLike<number> | null | undefined,
  right: ArrayLike<number> | null | undefined,
  leftNorm?: number,
): number {
  if (!left || !right) return 0;
  const leftLength = Math.max(0, Math.floor(Number(left.length) || 0));
  const rightLength = Math.max(0, Math.floor(Number(right.length) || 0));
  if (!leftLength || !rightLength || leftLength !== rightLength) return 0;
  let dot = 0;
  let leftSquares = 0;
  let rightSquares = 0;
  for (let index = 0; index < leftLength; index += 1) {
    const a = Number(left[index]);
    const b = Number(right[index]);
    const safeA = Number.isFinite(a) ? a : 0;
    const safeB = Number.isFinite(b) ? b : 0;
    dot += safeA * safeB;
    leftSquares += safeA * safeA;
    rightSquares += safeB * safeB;
  }
  if (!Number.isFinite(dot) || leftSquares <= 0 || rightSquares <= 0) return 0;
  const effectiveLeftNorm = leftNorm !== undefined && Number.isFinite(leftNorm) && leftNorm > 0
    ? leftNorm
    : Math.sqrt(leftSquares);
  if (effectiveLeftNorm <= 0) return 0;
  const score = dot / (effectiveLeftNorm * Math.sqrt(rightSquares));
  return Number.isFinite(score) ? score : 0;
}

export function l2NormalizeVector(vector: readonly number[] | ArrayLike<number>): Float32Array {
  const values = toFloat32Vector(vector);
  let sumSquares = 0;
  for (let index = 0; index < values.length; index += 1) sumSquares += values[index] * values[index];
  if (!Number.isFinite(sumSquares) || sumSquares <= 0) return values;
  const inverseNorm = 1 / Math.sqrt(sumSquares);
  for (let index = 0; index < values.length; index += 1) values[index] *= inverseNorm;
  return values;
}

// ─── Embedding identity ───────────────────────────────────────────────────

export function normalizeEmbeddingDimension(value: unknown): number {
  const numeric = Math.floor(Number(value));
  return Number.isFinite(numeric) && numeric > 0 ? numeric : 0;
}

export function buildEmbeddingIdentity(
  config: Partial<VectorEmbeddingConfig>,
  dimension: number,
): VectorEmbeddingIdentity {
  const endpoint = normalizeSummaryText(config.embeddingEndpoint);
  return {
    endpointFingerprint: endpoint ? sha256Hex(endpoint) : '',
    model: normalizeSummaryText(config.embeddingModel),
    dimension: normalizeEmbeddingDimension(dimension),
    sourceTextVersion: SUMMARY_VECTOR_SOURCE_TEXT_VERSION,
  };
}

export function embeddingIdentitiesMatch(
  left: VectorEmbeddingIdentity | null | undefined,
  right: VectorEmbeddingIdentity | null | undefined,
): boolean {
  if (!left || !right) return false;
  if (left.endpointFingerprint !== right.endpointFingerprint) return false;
  if (left.model !== right.model) return false;
  if ((left.sourceTextVersion || 0) !== (right.sourceTextVersion || 0)) return false;
  const leftDimension = normalizeEmbeddingDimension(left.dimension);
  const rightDimension = normalizeEmbeddingDimension(right.dimension);
  return leftDimension === 0 || rightDimension === 0 || leftDimension === rightDimension;
}

// ─── Batch planning ───────────────────────────────────────────────────────

export interface EmbeddingBatchSource {
  rowKey: string;
  text: string;
}

export interface PlannedEmbeddingBatch<T extends EmbeddingBatchSource> {
  index: number;
  sources: Array<{ source: T; sourceIndex: number }>;
  rowCount: number;
  chunkCount: number;
  inputChars: number;
  singleRowOverBudget: boolean;
}

export interface EmbeddingBatchPlan<T extends EmbeddingBatchSource> {
  sources: T[];
  batches: Array<PlannedEmbeddingBatch<T>>;
}

export interface EmbeddingBatchLimits {
  maxRowsPerRequest?: number;
  maxInputCharsPerRequest?: number;
}

export function planEmbeddingBatches<T extends EmbeddingBatchSource>(
  sources: readonly T[],
  limits: EmbeddingBatchLimits = {},
): EmbeddingBatchPlan<T> {
  const maxRows = Math.max(1, Math.floor(Number(limits.maxRowsPerRequest) || DEFAULT_MAX_ROWS_PER_EMBEDDING_REQUEST));
  const maxChars = Math.max(
    1,
    Math.floor(Number(limits.maxInputCharsPerRequest) || DEFAULT_MAX_INPUT_CHARS_PER_EMBEDDING_REQUEST),
  );
  const normalized = (Array.isArray(sources) ? sources : []).filter((source) => typeof source?.text === 'string');
  const rowGroups: Array<Array<{ source: T; sourceIndex: number }>> = [];
  for (const [sourceIndex, source] of normalized.entries()) {
    const previous = rowGroups[rowGroups.length - 1];
    if (previous && previous[0].source.rowKey === source.rowKey) {
      previous.push({ source, sourceIndex });
    } else {
      rowGroups.push([{ source, sourceIndex }]);
    }
  }

  const batches: Array<PlannedEmbeddingBatch<T>> = [];
  let current: Array<{ source: T; sourceIndex: number }> = [];
  let chars = 0;
  const push = (): void => {
    if (!current.length) return;
    const rowCount = new Set(current.map((item) => item.source.rowKey)).size;
    batches.push({
      index: batches.length,
      sources: current,
      rowCount,
      chunkCount: current.length,
      inputChars: chars,
      singleRowOverBudget: rowCount === 1 && chars > maxChars,
    });
    current = [];
    chars = 0;
  };

  for (const group of rowGroups) {
    const groupChars = group.reduce((sum, item) => sum + item.source.text.length, 0);
    const nextRows = new Set([...current.map((item) => item.source.rowKey), group[0].source.rowKey]).size;
    if (current.length && (nextRows > maxRows || chars + groupChars > maxChars)) push();
    current.push(...group);
    chars += groupChars;
    if (groupChars > maxChars) push();
  }
  push();
  return { sources: normalized, batches };
}

// ─── Embedding service ────────────────────────────────────────────────────

export interface EmbeddingGatewayPort {
  fetchEmbeddings(
    config: EmbeddingGatewayConfig,
    texts: readonly string[],
    signal?: AbortSignal | null,
  ): Promise<EmbeddingVectorResult[]>;
}

const defaultEmbeddingGateway: EmbeddingGatewayPort = {
  fetchEmbeddings: gatewayFetchEmbeddings,
};

export interface EmbeddingServiceOptions {
  config?: Partial<VectorEmbeddingConfig>;
  gateway?: EmbeddingGatewayPort;
  now?: () => number;
}

export interface EmbedChunksOptions {
  limits?: EmbeddingBatchLimits;
  maxConcurrency?: number;
  signal?: AbortSignal | null;
}

export interface EmbedChunksStats {
  plannedBatchCount: number;
  completedBatchCount: number;
  totalRows: number;
  totalChunks: number;
  elapsedMs: number;
}

export interface EmbedChunksResult {
  vectors: Float32Array[];
  stats: EmbedChunksStats;
}

export interface EmbedQueryOptions {
  signal?: AbortSignal | null;
  retryMaxChars?: number;
}

export class EmbeddingService {
  private readonly config: Partial<VectorEmbeddingConfig>;
  private readonly gateway: EmbeddingGatewayPort;
  private readonly now: () => number;

  constructor(options: EmbeddingServiceOptions = {}) {
    this.config = { ...(options.config ?? {}) };
    this.gateway = options.gateway ?? defaultEmbeddingGateway;
    this.now = options.now ?? Date.now;
  }

  getConfig(): Partial<VectorEmbeddingConfig> {
    return { ...this.config };
  }

  get embeddingModel(): string {
    return normalizeSummaryText(this.config.embeddingModel);
  }

  get endpointFingerprint(): string {
    return buildEmbeddingIdentity(this.config, 0).endpointFingerprint;
  }

  private buildGatewayConfig(batchSize?: number): EmbeddingGatewayConfig {
    const configuredBatchSize = Number(batchSize ?? this.config.summaryIndexArchiveMaxConcurrency);
    const resolvedBatchSize = Number.isFinite(configuredBatchSize) && configuredBatchSize > 0
      ? Math.floor(configuredBatchSize)
      : undefined;
    return {
      endpoint: normalizeSummaryText(this.config.embeddingEndpoint),
      apiKey: normalizeSummaryText(this.config.embeddingApiKey),
      model: this.embeddingModel,
      batchSize: resolvedBatchSize,
      concurrency: 1,
    };
  }

  /** Embeds arbitrary texts in a single batched gateway call (gateway handles sub-batching). */
  async embedTexts(texts: readonly string[], signal?: AbortSignal | null): Promise<Float32Array[]> {
    throwIfAborted(signal);
    const inputs = (Array.isArray(texts) ? texts : []).map((text) => String(text ?? ''));
    if (!inputs.length) return [];
    const results = await this.gateway.fetchEmbeddings(this.buildGatewayConfig(), inputs, signal);
    const slots: Array<Float32Array | null> = new Array(inputs.length).fill(null);
    for (const result of results) {
      if (!Number.isInteger(result.index) || result.index < 0 || result.index >= inputs.length) continue;
      if (slots[result.index]) continue;
      slots[result.index] = toFloat32Vector(result.embedding);
    }
    const missingIndex = slots.findIndex((slot) => slot === null);
    if (missingIndex >= 0) throw new Error(`Embedding 响应缺失向量（缺少第 ${missingIndex + 1}/${inputs.length} 条输入）。`);
    return slots as Float32Array[];
  }

  /**
   * Embeds a recall query, retrying once with a truncated query when the full
   * input is rejected (long messages would otherwise fail every send).
   */
  async embedQuery(queryText: string, options: EmbedQueryOptions = {}): Promise<Float32Array> {
    throwIfAborted(options.signal);
    const text = String(queryText ?? '').trim();
    if (!text) return new Float32Array(0);
    try {
      const [vector] = await this.embedTexts([text], options.signal);
      return vector ?? new Float32Array(0);
    } catch (error) {
      const retryMaxChars = Math.max(
        1,
        Math.floor(Number(options.retryMaxChars ?? DEFAULT_EMBEDDING_QUERY_RETRY_MAX_CHARS) || DEFAULT_EMBEDDING_QUERY_RETRY_MAX_CHARS),
      );
      if (isAbortError(error) || options.signal?.aborted || text.length <= retryMaxChars) throw error;
      logWarn('[向量召回] query embedding 失败，截短查询后重试一次:', error);
      const [vector] = await this.embedTexts([text.slice(0, retryMaxChars)], options.signal);
      return vector ?? new Float32Array(0);
    }
  }

  /** Plans and executes row-aware batches, returning vectors aligned to `chunks`. */
  async embedChunks(
    chunks: readonly EmbeddingBatchSource[],
    options: EmbedChunksOptions = {},
  ): Promise<EmbedChunksResult> {
    throwIfAborted(options.signal);
    const startedAt = this.now();
    const plan = planEmbeddingBatches(chunks, {
      maxRowsPerRequest: options.limits?.maxRowsPerRequest
        ?? this.config.summaryIndexArchiveMaxConcurrency
        ?? DEFAULT_MAX_ROWS_PER_EMBEDDING_REQUEST,
      maxInputCharsPerRequest: options.limits?.maxInputCharsPerRequest
        ?? this.config.summaryIndexArchiveMaxInputChars
        ?? DEFAULT_MAX_INPUT_CHARS_PER_EMBEDDING_REQUEST,
    });
    if (!plan.sources.length) {
      return {
        vectors: [],
        stats: { plannedBatchCount: 0, completedBatchCount: 0, totalRows: 0, totalChunks: 0, elapsedMs: this.now() - startedAt },
      };
    }
    const concurrency = Math.max(
      1,
      Math.floor(Number(options.maxConcurrency ?? this.config.summaryIndexArchiveEmbeddingConcurrency) || 1),
    );
    const overBudget = plan.batches.filter((batch) => batch.singleRowOverBudget).length;
    if (overBudget > 0) {
      logWarn(`[向量索引] ${overBudget} 个 embedding 批次单行即超出字符预算，只能单独发送。`);
    }
    const slots: Array<Float32Array | null> = new Array(plan.sources.length).fill(null);
    let completedBatchCount = 0;
    await runWithConcurrency(
      plan.batches,
      concurrency,
      async (batch) => {
        const results = await this.gateway.fetchEmbeddings(
          this.buildGatewayConfig(Math.max(1, batch.sources.length)),
          batch.sources.map((item) => item.source.text),
          options.signal,
        );
        const covered = new Set<number>();
        for (const result of results) {
          if (!Number.isInteger(result.index) || result.index < 0 || result.index >= batch.sources.length) continue;
          if (covered.has(result.index)) continue;
          const vector = toFloat32Vector(result.embedding);
          if (vector.length === 0) {
            throw new Error(`Embedding 响应中第 ${result.index + 1} 条向量为空。`);
          }
          covered.add(result.index);
          slots[batch.sources[result.index].sourceIndex] = vector;
        }
        const missing = batch.sources.filter((item) => !slots[item.sourceIndex]);
        if (missing.length > 0) {
          throw new Error(`Embedding 响应缺失 ${missing.length}/${batch.chunkCount} 条向量。`);
        }
        completedBatchCount += 1;
      },
      options.signal ?? undefined,
    );
    const vectors = slots.map((vector, index) => {
      if (!vector) throw new Error(`Embedding 响应缺失第 ${index + 1}/${plan.sources.length} 条向量。`);
      return vector;
    });
    const dimensions = new Set(vectors.map((vector) => vector.length));
    if (dimensions.size > 1) {
      throw new Error(`Embedding 维度不一致：期望全部为 ${vectors[0].length}，实际为 ${[...dimensions].join('、')}。`);
    }
    return {
      vectors,
      stats: {
        plannedBatchCount: plan.batches.length,
        completedBatchCount,
        totalRows: new Set(plan.sources.map((source) => source.rowKey)).size,
        totalChunks: plan.sources.length,
        elapsedMs: this.now() - startedAt,
      },
    };
  }

  /** Embeds prepared row chunks and returns `VectorChunk` records ready for indexing. */
  async embedRowChunks(
    chunks: readonly PreparedVectorChunk[],
    options: EmbedChunksOptions = {},
  ): Promise<{ chunks: VectorChunk[]; stats: EmbedChunksStats }> {
    const { vectors, stats } = await this.embedChunks(chunks, options);
    const model = this.embeddingModel;
    const embedded: VectorChunk[] = chunks.map((chunk, index) => ({
      chunkId: chunk.chunkId,
      chunkKey: chunk.chunkKey,
      rowKey: chunk.rowKey,
      text: chunk.text,
      vector: vectors[index],
      sequence: chunk.sequence,
      textHash: chunk.textHash,
      embeddingModel: model,
      dimension: vectors[index].length,
    }));
    return { chunks: embedded, stats };
  }
}
