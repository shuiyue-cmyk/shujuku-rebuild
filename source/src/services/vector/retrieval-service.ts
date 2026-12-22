/**
 * Crossfire recall: query embedding -> dense cosine (optional BM25 + RRF) ->
 * optional rerank -> threshold/topK/recent-fixed selection -> token budget ->
 * formatted `# 纪要索引` markdown block.
 */

import { createDefaultVectorMemoryConfig } from '../../core/defaults/settings';
import type {
  VectorChunk,
  VectorIndexConfig,
  VectorIndexRecord,
  VectorIndexRow,
  VectorRerankStatus,
  VectorSearchHit,
  VectorSearchQuery,
  VectorSearchResult,
} from '../../core/types/vector';
import { throwIfAborted } from '../../core/utils/abort';
import { logDebug } from '../../core/utils/logger';
import { sha256Hex } from '../../core/utils/sha256';
import { estimateTokens } from '../../core/utils/token-estimate';
import {
  EmbeddingService,
  computeVectorNorm,
  cosineSimilarity,
  toFloat32Vector,
} from './embedding-service';
import {
  RerankService,
  type RerankDocument,
  type RerankOutcome,
} from './rerank-service';

// ─── Public types ─────────────────────────────────────────────────────────

export type VectorRecallSkipReason =
  | 'empty_user_input'
  | 'below_min_rows'
  | 'no_chunks'
  | 'no_candidates'
  | 'no_selected_rows';

export type VectorRecallQuery = Partial<VectorSearchQuery>;

export interface VectorRecallInput {
  query?: VectorRecallQuery;
  rows?: readonly VectorIndexRow[];
  chunks?: readonly VectorChunk[];
  record?: Pick<VectorIndexRecord, 'rows' | 'chunks'> | null;
  /** Live row documents for rerank keyed by rowId or rowKey. */
  documents?: Map<string, string> | Record<string, string>;
  /** Max estimated tokens for the formatted injection block. */
  tokenBudget?: number;
  /** Skip the total-row gate (`summaryIndexKeywordMinRows`). */
  bypassMinRowsGate?: boolean;
}

export interface VectorRecallResult extends VectorSearchResult {
  success: boolean;
  skipped: boolean;
  reason?: VectorRecallSkipReason;
  queryText: string;
  content: string;
  selectedCount: number;
  estimatedTokens: number;
}

export interface QueryEmbeddingPort {
  embedQuery(queryText: string, options?: { signal?: AbortSignal | null }): Promise<Float32Array | number[]>;
}

export interface RerankPort {
  rerank(
    query: string,
    documents: readonly RerankDocument[],
    options?: { topK?: number; signal?: AbortSignal | null },
  ): Promise<RerankOutcome>;
}

export interface VectorRetrievalServiceOptions {
  config?: Partial<VectorIndexConfig>;
  embeddingService?: QueryEmbeddingPort;
  rerankService?: RerankPort;
}

export interface ScoredChunkCandidate {
  chunk: VectorChunk;
  row: VectorIndexRow;
  score: number;
  denseScore?: number;
  sparseScore?: number;
  rrfScore?: number;
  rerankScore?: number;
}

// ─── Config resolution ────────────────────────────────────────────────────

export function resolveVectorIndexConfig(config: Partial<VectorIndexConfig> = {}): VectorIndexConfig {
  const resolved: Record<string, unknown> = { ...createDefaultVectorMemoryConfig() };
  for (const [key, value] of Object.entries(config ?? {})) {
    if (value !== undefined) resolved[key] = value;
  }
  return resolved as unknown as VectorIndexConfig;
}

function positiveInt(value: unknown, fallback: number): number {
  const numeric = Math.floor(Number(value));
  return Number.isFinite(numeric) && numeric > 0 ? numeric : Math.max(1, Math.floor(Number(fallback) || 1));
}

function rowOrderOf(row: VectorIndexRow): number {
  const value = Number(row.rowOrder);
  return Number.isFinite(value) ? value : 0;
}

// ─── Query text ───────────────────────────────────────────────────────────

export function buildRecallQueryText(userInput: string, keywords: readonly string[] = []): string {
  const input = String(userInput ?? '').trim();
  const cleaned = (Array.isArray(keywords) ? keywords : [])
    .map((keyword) => String(keyword ?? '').trim())
    .filter(Boolean);
  return [input, cleaned.join('，')].filter(Boolean).join('\n关键词：');
}

// ─── BM25 sparse retrieval ────────────────────────────────────────────────

export const BM25_K1 = 1.5;
export const BM25_B = 0.75;
const BM25_CORPUS_CACHE_LIMIT = 4;

interface Bm25Document {
  length: number;
  frequencies: Map<string, number>;
}

interface Bm25Corpus {
  documents: Bm25Document[];
  documentFrequency: Map<string, number>;
  averageDocumentLength: number;
  documentCount: number;
}

export interface Bm25Hit {
  index: number;
  score: number;
}

const bm25CorpusCache = new Map<string, Bm25Corpus>();

export function clearBm25CorpusCache(): void {
  bm25CorpusCache.clear();
}

function pushCjkTokens(tokens: string[], segment: string): void {
  for (const char of segment) tokens.push(char);
  for (let index = 0; index < segment.length - 1; index += 1) {
    tokens.push(segment.slice(index, index + 2));
  }
}

function collectBm25Tokens(text: string): string[] {
  const normalized = String(text ?? '').toLowerCase();
  const tokens: string[] = [];
  const pattern = /[a-z0-9_]+|[\u3400-\u9fff]+/gi;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(normalized)) !== null) {
    const part = match[0];
    if (!part) continue;
    if (/^[\u3400-\u9fff]+$/u.test(part)) pushCjkTokens(tokens, part);
    else tokens.push(part);
  }
  return tokens.filter((token) => token.length > 0);
}

export function tokenizeBm25Text(text: string): string[] {
  return Array.from(new Set(collectBm25Tokens(text)));
}

function buildCorpus(texts: readonly string[]): Bm25Corpus {
  const documentFrequency = new Map<string, number>();
  const documents = texts.map((text) => {
    const tokens = collectBm25Tokens(text);
    const frequencies = new Map<string, number>();
    for (const token of tokens) frequencies.set(token, (frequencies.get(token) || 0) + 1);
    for (const token of frequencies.keys()) {
      documentFrequency.set(token, (documentFrequency.get(token) || 0) + 1);
    }
    return { length: tokens.length, frequencies };
  });
  const totalLength = documents.reduce((sum, document) => sum + document.length, 0);
  return {
    documents,
    documentFrequency,
    averageDocumentLength: documents.length > 0 ? totalLength / documents.length : 0,
    documentCount: documents.length,
  };
}

function getOrBuildCorpus(texts: readonly string[], cacheKey?: string): Bm25Corpus {
  if (cacheKey) {
    const cached = bm25CorpusCache.get(cacheKey);
    if (cached) return cached;
  }
  const built = buildCorpus(texts);
  if (cacheKey) {
    bm25CorpusCache.set(cacheKey, built);
    if (bm25CorpusCache.size > BM25_CORPUS_CACHE_LIMIT) {
      const oldestKey = bm25CorpusCache.keys().next().value as string | undefined;
      if (oldestKey !== undefined) bm25CorpusCache.delete(oldestKey);
    }
  }
  return built;
}

function scoreBm25Document(queryTokens: readonly string[], document: Bm25Document, corpus: Bm25Corpus): number {
  if (!queryTokens.length || corpus.documentCount === 0 || document.length === 0) return 0;
  let score = 0;
  for (const token of queryTokens) {
    const frequency = document.frequencies.get(token) || 0;
    if (frequency <= 0) continue;
    const documentFrequency = corpus.documentFrequency.get(token) || 0;
    const idf = Math.log(1 + (corpus.documentCount - documentFrequency + 0.5) / (documentFrequency + 0.5));
    const lengthNorm = 1 - BM25_B + BM25_B * (document.length / Math.max(1, corpus.averageDocumentLength));
    score += idf * ((frequency * (BM25_K1 + 1)) / (frequency + BM25_K1 * lengthNorm));
  }
  return score;
}

export function bm25Search(
  query: string,
  texts: readonly string[],
  limit: number,
  cacheKey?: string,
): Bm25Hit[] {
  const queryTokens = tokenizeBm25Text(query);
  const normalizedLimit = Math.max(1, Math.floor(Number(limit) || 1));
  const normalizedTexts = (Array.isArray(texts) ? texts : []).map((text) => String(text ?? ''));
  if (!queryTokens.length || !normalizedTexts.length) return [];
  const corpus = getOrBuildCorpus(normalizedTexts, cacheKey);
  const hits: Bm25Hit[] = [];
  corpus.documents.forEach((document, index) => {
    const score = scoreBm25Document(queryTokens, document, corpus);
    if (score > 0) hits.push({ index, score });
  });
  return hits
    .sort((left, right) => right.score - left.score || left.index - right.index)
    .slice(0, normalizedLimit);
}

// ─── Reciprocal rank fusion ───────────────────────────────────────────────

function candidateKey(candidate: ScoredChunkCandidate): string {
  const chunk = candidate.chunk;
  if (chunk.chunkId) return chunk.chunkId;
  return `${chunk.rowKey || candidate.row.rowKey}::${chunk.textHash || chunk.sequence || chunk.text || ''}`;
}

export function reciprocalRankFusion(
  resultLists: readonly (readonly ScoredChunkCandidate[])[],
  rrfK: number,
  limit: number,
): ScoredChunkCandidate[] {
  const normalizedK = Math.max(1, Math.floor(Number(rrfK) || 60));
  const normalizedLimit = Math.max(1, Math.floor(Number(limit) || 1));
  const byKey = new Map<string, ScoredChunkCandidate & { rrfScore: number }>();
  for (const list of resultLists) {
    list.forEach((candidate, index) => {
      const key = candidateKey(candidate);
      const previous = byKey.get(key);
      const rankScore = 1 / (normalizedK + index + 1);
      const base = previous ?? candidate;
      byKey.set(key, {
        ...base,
        denseScore: previous?.denseScore ?? candidate.denseScore,
        sparseScore: previous?.sparseScore ?? candidate.sparseScore,
        rrfScore: (previous?.rrfScore || 0) + rankScore,
        score: (previous?.rrfScore || 0) + rankScore,
      });
    });
  }
  return Array.from(byKey.values())
    .sort((left, right) => right.rrfScore - left.rrfScore || rowOrderOf(left.row) - rowOrderOf(right.row))
    .slice(0, normalizedLimit);
}

// ─── Injection formatting ─────────────────────────────────────────────────

export function escapeMarkdownTableCell(value: unknown): string {
  return String(value ?? '')
    .trim()
    .replace(/\r?\n+/g, '<br>')
    .replace(/\|/g, '\\|');
}

export function formatSummaryIndexContent(rows: readonly VectorIndexRow[]): string {
  const lines = [
    '# 纪要索引',
    '',
    '| 时间 | 地点 | 概要 | 编码索引 |',
    '|---|---|---|---|',
  ];
  const sorted = (Array.isArray(rows) ? [...rows] : []).sort(
    (left, right) => rowOrderOf(left) - rowOrderOf(right) || String(left.rowKey).localeCompare(String(right.rowKey)),
  );
  for (const row of sorted) {
    lines.push(
      `| ${escapeMarkdownTableCell(row.timeSpan)} | ${escapeMarkdownTableCell(row.location)} | ${escapeMarkdownTableCell(row.summary)} | ${escapeMarkdownTableCell(row.indexCode)} |`,
    );
  }
  if (!sorted.length) lines.push('|  |  | （无命中纪要） |  |');
  return lines.join('\n');
}

// ─── Retrieval helpers ────────────────────────────────────────────────────

function compareHitsByRowOrder(left: VectorSearchHit, right: VectorSearchHit): number {
  return rowOrderOf(left.row) - rowOrderOf(right.row) || String(left.row.rowKey).localeCompare(String(right.row.rowKey));
}

function dedupeCandidatesByRow(candidates: readonly ScoredChunkCandidate[]): ScoredChunkCandidate[] {
  const seen = new Set<string>();
  const result: ScoredChunkCandidate[] = [];
  for (const candidate of candidates) {
    if (seen.has(candidate.row.rowKey)) continue;
    seen.add(candidate.row.rowKey);
    result.push(candidate);
  }
  return result;
}

function lookupLiveDocument(
  documents: Map<string, string> | Record<string, string> | undefined,
  row: VectorIndexRow,
): string {
  if (!documents) return '';
  if (documents instanceof Map) {
    const byId = documents.get(row.rowId);
    if (typeof byId === 'string' && byId.trim()) return byId.trim();
    const byKey = documents.get(row.rowKey);
    return typeof byKey === 'string' ? byKey.trim() : '';
  }
  const record = documents as Record<string, unknown>;
  const raw = record[row.rowId] ?? record[row.rowKey];
  return typeof raw === 'string' ? raw.trim() : '';
}

function buildRerankDocument(
  row: VectorIndexRow,
  chunk: VectorChunk | undefined,
  documents: Map<string, string> | Record<string, string> | undefined,
): string {
  const live = lookupLiveDocument(documents, row);
  if (live) return live;
  const summary = String(row.summary ?? '').trim();
  const chunkText = String(chunk?.text ?? '').trim();
  if (chunkText && summary && chunkText !== summary && !chunkText.startsWith(summary)) {
    return `${summary}\n${chunkText}`;
  }
  return chunkText || summary;
}

function resolveHitSource(candidate: ScoredChunkCandidate): VectorSearchHit['source'] {
  if (candidate.rerankScore !== undefined) return 'rerank';
  if (candidate.denseScore !== undefined && candidate.sparseScore !== undefined) return 'hybrid';
  if (candidate.sparseScore !== undefined) return 'sparse';
  return 'dense';
}

function filterHitsByTokenBudget(hits: readonly VectorSearchHit[], tokenBudget: number): VectorSearchHit[] {
  const ranked = hits
    .filter((hit) => hit.rank !== undefined)
    .sort((left, right) => (left.rank as number) - (right.rank as number));
  const fixed = hits
    .filter((hit) => hit.rank === undefined)
    .sort((left, right) => rowOrderOf(right.row) - rowOrderOf(left.row) || String(left.row.rowKey).localeCompare(String(right.row.rowKey)));
  const priority = [...ranked, ...fixed];
  const kept: VectorSearchHit[] = [];
  for (const hit of priority) {
    const candidate = [...kept, hit];
    const content = formatSummaryIndexContent(candidate.map((entry) => entry.row));
    if (estimateTokens(content) <= tokenBudget) kept.push(hit);
  }
  return kept.sort(compareHitsByRowOrder);
}

function buildBm25CacheKey(candidates: readonly ScoredChunkCandidate[]): string {
  const parts = candidates.map((candidate) => {
    const chunk = candidate.chunk;
    return `${chunk.chunkId ?? chunk.rowKey ?? ''}:${chunk.textHash ?? chunk.text ?? ''}`;
  });
  return sha256Hex(`${parts.length}\n${parts.join('\n')}`);
}

// ─── Service ──────────────────────────────────────────────────────────────

export class VectorRetrievalService {
  private readonly config: VectorIndexConfig;
  private readonly embeddingService: QueryEmbeddingPort;
  private readonly rerankService: RerankPort;

  constructor(options: VectorRetrievalServiceOptions = {}) {
    this.config = resolveVectorIndexConfig(options.config);
    this.embeddingService = options.embeddingService ?? new EmbeddingService({ config: this.config });
    this.rerankService = options.rerankService ?? new RerankService({ config: this.config });
  }

  getConfig(): VectorIndexConfig {
    return { ...this.config };
  }

  async recall(input: VectorRecallInput): Promise<VectorRecallResult> {
    const config = this.config;
    const query: VectorRecallQuery = input.query ?? {};
    const rows = input.rows ?? input.record?.rows ?? [];
    const chunks = input.chunks ?? input.record?.chunks ?? [];
    const signal = query.signal ?? null;
    throwIfAborted(signal);

    const rawQueryText = String(query.queryText ?? '').trim();
    const userInput = String(query.userInput ?? '').trim();
    const queryText = rawQueryText || buildRecallQueryText(userInput, query.keywords ?? []);

    let denseCandidateCount: number | undefined;
    let sparseCandidateCount: number | undefined;
    let fusionCandidateCount: number | undefined;
    let rerankStatus: VectorRerankStatus = 'not_configured';
    let rerankError: string | undefined;
    let rerankDocumentCount: number | undefined;

    const baseResult = (): VectorRecallResult => ({
      success: false,
      skipped: false,
      queryText,
      hits: [],
      rerankStatus,
      rerankError,
      denseCandidateCount,
      sparseCandidateCount,
      fusionCandidateCount,
      rerankDocumentCount,
      content: '',
      selectedCount: 0,
      estimatedTokens: 0,
    });
    const skip = (reason: VectorRecallSkipReason): VectorRecallResult => ({
      ...baseResult(),
      skipped: true,
      reason,
    });

    if (!queryText) return skip('empty_user_input');

    const minRows = Math.max(0, Math.floor(Number(config.summaryIndexKeywordMinRows) || 0));
    if (!input.bypassMinRowsGate && rows.length < minRows) return skip('below_min_rows');
    if (!chunks.length) return skip('no_chunks');

    const topK = positiveInt(query.topK, config.topK);
    const minScoreValue = Number(query.minScore ?? config.minScore);
    const minScore = Number.isFinite(minScoreValue) ? minScoreValue : 0;
    const candidateLimit = positiveInt(query.candidateLimit, config.recallCandidateLimit);
    const bm25CandidateLimit = positiveInt(query.bm25CandidateLimit, config.bm25CandidateLimit);
    const rrfK = Math.max(1, Math.floor(Number(query.rrfK ?? config.rrfK) || 60));
    const hybridEnabled = query.hybrid ?? config.hybridRetrievalEnabled;

    const rowByKey = new Map<string, VectorIndexRow>();
    for (const row of rows) rowByKey.set(row.rowKey, row);

    const recentFixedCount = Math.max(
      0,
      Math.min(Math.floor(Number(query.recentFixedCount ?? config.recentFixedInjectCount) || 0), rows.length),
    );
    const recentFixedRows = recentFixedCount > 0
      ? [...rows]
        .sort((left, right) => rowOrderOf(right) - rowOrderOf(left) || String(left.rowKey).localeCompare(String(right.rowKey)))
        .slice(0, recentFixedCount)
      : [];
    const recentFixedRowKeys = new Set(recentFixedRows.map((row) => row.rowKey));

    let queryVector: Float32Array;
    if (query.queryVector && query.queryVector.length > 0) {
      queryVector = toFloat32Vector(query.queryVector);
    } else {
      const embedded = await this.embeddingService.embedQuery(queryText, { signal });
      queryVector = toFloat32Vector(embedded);
    }
    throwIfAborted(signal);
    if (queryVector.length === 0) {
      throw new Error('query embedding 返回空向量，无法执行交火召回。');
    }

    // Dense cosine recall (recent-fixed rows are injected regardless of score).
    const queryNorm = computeVectorNorm(queryVector);
    const denseAll: ScoredChunkCandidate[] = [];
    for (const chunk of chunks) {
      if (recentFixedRowKeys.has(chunk.rowKey)) continue;
      const row = rowByKey.get(chunk.rowKey);
      if (!row) continue;
      if (!chunk.vector || (chunk.vector as ArrayLike<number>).length === 0) continue;
      const score = cosineSimilarity(queryVector, chunk.vector as ArrayLike<number>, queryNorm);
      if (score < minScore) continue;
      denseAll.push({ chunk, row, score, denseScore: score });
    }
    denseAll.sort(
      (left, right) => right.score - left.score
        || rowOrderOf(left.row) - rowOrderOf(right.row)
        || String(left.chunk.chunkId ?? '').localeCompare(String(right.chunk.chunkId ?? '')),
    );
    const denseCandidates = denseAll.slice(0, candidateLimit);
    denseCandidateCount = denseCandidates.length;

    // Sparse BM25 over the same searchable pool.
    let sparseCandidates: ScoredChunkCandidate[] = [];
    if (hybridEnabled) {
      const searchable: ScoredChunkCandidate[] = [];
      for (const chunk of chunks) {
        if (recentFixedRowKeys.has(chunk.rowKey)) continue;
        const row = rowByKey.get(chunk.rowKey);
        if (!row) continue;
        searchable.push({ chunk, row, score: 0 });
      }
      const hits = bm25Search(
        queryText,
        searchable.map((candidate) => candidate.chunk.text ?? ''),
        bm25CandidateLimit,
        buildBm25CacheKey(searchable),
      );
      sparseCandidates = hits.map((hit) => {
        const candidate = searchable[hit.index];
        return {
          chunk: candidate.chunk,
          row: candidate.row,
          score: hit.score,
          sparseScore: hit.score,
        };
      });
    }
    sparseCandidateCount = sparseCandidates.length;

    const fusionLimit = Math.max(candidateLimit, topK);
    const fused: ScoredChunkCandidate[] = hybridEnabled
      ? reciprocalRankFusion([denseCandidates, sparseCandidates], rrfK, fusionLimit)
      : denseCandidates;
    fusionCandidateCount = fused.length;

    logDebug(
      `[交火模式纪要索引] 召回候选：dense=${denseCandidateCount}, bm25=${sparseCandidateCount}, fusion=${fusionCandidateCount}, hybrid=${hybridEnabled === true}`,
    );

    if (!fused.length && !recentFixedRows.length) return skip('no_candidates');

    // Rerank row-deduped candidates; failures fall back to fused cosine order.
    const rowCandidates = dedupeCandidatesByRow(fused);
    let rankedCandidates: ScoredChunkCandidate[];
    if (query.rerank === false) {
      rankedCandidates = rowCandidates;
    } else {
      const documents: RerankDocument[] = rowCandidates.map((candidate) => ({
        rowKey: candidate.row.rowKey,
        text: buildRerankDocument(candidate.row, candidate.chunk, input.documents),
        score: candidate.score,
      }));
      const outcome = await this.rerankService.rerank(queryText, documents, { topK, signal });
      throwIfAborted(signal);
      rerankStatus = outcome.status;
      rerankError = outcome.error;
      rerankDocumentCount = outcome.documentCount;
      if (outcome.status === 'applied') {
        const byRowKey = new Map(rowCandidates.map((candidate) => [candidate.row.rowKey, candidate]));
        rankedCandidates = outcome.documents
          .map((document) => {
            const candidate = byRowKey.get(document.rowKey);
            if (!candidate) return null;
            return {
              ...candidate,
              rerankScore: document.rerankScore,
              score: document.rerankScore ?? candidate.score,
            } as ScoredChunkCandidate;
          })
          .filter((candidate): candidate is ScoredChunkCandidate => candidate !== null);
      } else {
        rankedCandidates = rowCandidates;
      }
    }

    // TopK ranked rows + recent fixed rows, then output in rowOrder ascending.
    const selectedByRow = new Map<string, VectorSearchHit>();
    let rankCounter = 0;
    for (const candidate of rankedCandidates) {
      if (selectedByRow.size >= topK) break;
      if (selectedByRow.has(candidate.row.rowKey)) continue;
      rankCounter += 1;
      selectedByRow.set(candidate.row.rowKey, {
        row: candidate.row,
        chunk: candidate.chunk,
        score: candidate.rerankScore ?? candidate.score,
        denseScore: candidate.denseScore,
        sparseScore: candidate.sparseScore,
        rerankScore: candidate.rerankScore,
        rank: rankCounter,
        source: resolveHitSource(candidate),
      });
    }
    for (const row of recentFixedRows) {
      if (selectedByRow.has(row.rowKey)) continue;
      selectedByRow.set(row.rowKey, { row, score: 0, source: 'recent_fixed' });
    }
    if (selectedByRow.size === 0) return skip('no_selected_rows');

    let selectedHits = Array.from(selectedByRow.values()).sort(compareHitsByRowOrder);
    if (typeof input.tokenBudget === 'number' && Number.isFinite(input.tokenBudget) && input.tokenBudget >= 0) {
      selectedHits = filterHitsByTokenBudget(selectedHits, input.tokenBudget);
      if (!selectedHits.length) return skip('no_selected_rows');
    }

    const content = formatSummaryIndexContent(selectedHits.map((hit) => hit.row));
    return {
      ...baseResult(),
      success: true,
      skipped: false,
      hits: selectedHits,
      content,
      selectedCount: selectedHits.length,
      estimatedTokens: estimateTokens(content),
    };
  }
}
