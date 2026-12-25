/**
 * domain/vector/hybrid-retrieval.ts — Pure vector similarity, baseline
 * (`d681465c`) BM25 sparse search + reciprocal-rank fusion, and hybrid /
 * rerank ranking.
 *
 * Fusion semantics restored from `summary-vector-hybrid-retrieval.ts`:
 * dense candidates are gated by `minScore` BEFORE fusion, BM25 runs over
 * the full eligible chunk set, and RRF merges the two ranked lists.
 * Rerank scores (when supplied by the caller, who pre-gates candidates)
 * only re-order — they are never blended into a minScore gate, so
 * provider score ranges (logged logits, negatives) cannot wipe recall.
 *
 * Pure functions only. Zero global mutable state, zero legacy imports.
 */

import type { VectorChunkRecord, VectorSearchHit } from '../m5-contracts';

/** Compact per-row display fields carried on chunks/hits for the worldbook index export. */
export interface ChronicleDisplayFields {
  readonly timeSpan?: string;
  readonly location?: string;
  readonly summary?: string;
  readonly indexCode?: string;
}

/** A `VectorSearchHit` that also carries its source chunk's rowOrder/display fields at runtime. */
export type VectorSearchHitWithDisplay = VectorSearchHit & ChronicleDisplayFields & {
  readonly rowOrder?: number;
};

const TOKEN_RUN_PATTERN = /[a-z0-9_]+|[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]+/g;
const LATIN_CHAR_PATTERN = /^[a-z0-9_]/;

const BM25_K1 = 1.5;
const BM25_B = 0.75;

export interface RankHybridHitsOptions {
  readonly query: string;
  readonly queryVector: Float32Array;
  readonly chunks: readonly VectorChunkRecord[];
  readonly topK: number;
  /** Dense pre-gate (ignored when `rerankScores` is supplied). */
  readonly minScore: number;
  readonly vectorWeight: number;
  readonly lexicalWeight: number;
  /** Dense/fusion candidate ceiling before TopK slicing; defaults to `topK`. */
  readonly candidateLimit?: number;
  /** BM25 candidate ceiling; defaults to `candidateLimit`. */
  readonly bm25CandidateLimit?: number;
  /** Reciprocal-rank-fusion constant; defaults to 60. */
  readonly rrfK?: number;
  /** Row keys excluded from ranking (e.g. recent fixed rows, which are budgeted separately). */
  readonly excludeRowKeys?: ReadonlySet<string> | readonly string[];
  /** Aligned with `chunks` order. When present, ordering is by rerank score only. */
  readonly rerankScores?: readonly number[];
}

/**
 * Computes cosine similarity between two equal-length `Float32Array` vectors.
 * Returns `0` for empty, mismatched-length, or zero-magnitude vectors.
 */
export function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  if (a.length === 0 || b.length === 0 || a.length !== b.length) {
    return 0;
  }

  let dot = 0;
  let normASq = 0;
  let normBSq = 0;

  for (let i = 0; i < a.length; i += 1) {
    const va = a[i] ?? 0;
    const vb = b[i] ?? 0;
    dot += va * vb;
    normASq += va * va;
    normBSq += vb * vb;
  }

  if (normASq <= 0 || normBSq <= 0 || !Number.isFinite(dot) || !Number.isFinite(normASq) || !Number.isFinite(normBSq)) {
    return 0;
  }

  const denom = Math.sqrt(normASq) * Math.sqrt(normBSq);
  if (denom <= 0 || !Number.isFinite(denom)) {
    return 0;
  }

  const raw = dot / denom;
  if (!Number.isFinite(raw)) return 0;
  return Math.max(-1, Math.min(1, raw));
}

function tokenizeHybridText(input: string): Set<string> {
  const normalized = String(input ?? '').normalize('NFKC').toLowerCase();
  const tokens = new Set<string>();
  const matches = normalized.match(TOKEN_RUN_PATTERN);
  if (!matches) {
    return tokens;
  }

  for (const segment of matches) {
    if (LATIN_CHAR_PATTERN.test(segment)) {
      tokens.add(segment);
      continue;
    }
    if (segment.length === 1) {
      tokens.add(segment);
      continue;
    }
    for (let i = 0; i < segment.length - 1; i += 1) {
      tokens.add(segment.slice(i, i + 2));
    }
  }

  return tokens;
}

/**
 * Computes lexical overlap in `[0, 1]` using CJK 2-grams and Latin/alphanumeric words.
 * Blends query coverage and Jaccard similarity so both short queries over long
 * chronicle entries and near-identical texts score intuitively.
 * Kept for diagnostic `lexicalScore` on hits; ranking uses BM25 below.
 */
export function computeLexicalOverlapScore(query: string, document: string): number {
  const queryTokens = tokenizeHybridText(query);
  const docTokens = tokenizeHybridText(document);
  if (queryTokens.size === 0 || docTokens.size === 0) {
    return 0;
  }

  let intersection = 0;
  for (const token of queryTokens) {
    if (docTokens.has(token)) {
      intersection += 1;
    }
  }
  if (intersection === 0) {
    return 0;
  }

  const union = queryTokens.size + docTokens.size - intersection;
  const jaccard = union > 0 ? intersection / union : 0;
  const coverage = intersection / queryTokens.size;
  const blended = 0.6 * coverage + 0.4 * jaccard;
  return Math.max(0, Math.min(1, blended));
}

// ─── BM25 (baseline tokenization: CJK unigrams + bigrams, Latin words) ──────

function collectBm25Tokens(text: string): string[] {
  const normalized = String(text ?? '').toLowerCase();
  const tokens: string[] = [];
  const matches = normalized.match(/[a-z0-9_]+|[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]+/g);
  if (!matches) return tokens;
  for (const segment of matches) {
    if (LATIN_CHAR_PATTERN.test(segment)) {
      tokens.push(segment);
      continue;
    }
    for (const char of segment) tokens.push(char);
    for (let i = 0; i < segment.length - 1; i += 1) {
      tokens.push(segment.slice(i, i + 2));
    }
  }
  return tokens;
}

/** Deduped BM25 tokens for `text` (baseline `tokenizeBm25Text_ACU`). */
export function tokenizeBm25Text(text: string): string[] {
  return Array.from(new Set(collectBm25Tokens(text)));
}

interface Bm25Document {
  readonly length: number;
  readonly frequencies: ReadonlyMap<string, number>;
}

/** BM25 scores aligned with `chunks` order (baseline corpus statistics over the given set). */
export function scoreBm25Chunks(query: string, chunks: readonly VectorChunkRecord[]): number[] {
  const documents: Bm25Document[] = chunks.map(chunk => {
    const tokens = collectBm25Tokens(chunk.text);
    const frequencies = new Map<string, number>();
    for (const token of tokens) {
      frequencies.set(token, (frequencies.get(token) ?? 0) + 1);
    }
    return { length: tokens.length, frequencies };
  });
  const documentFrequency = new Map<string, number>();
  for (const doc of documents) {
    for (const token of doc.frequencies.keys()) {
      documentFrequency.set(token, (documentFrequency.get(token) ?? 0) + 1);
    }
  }
  const totalLength = documents.reduce((sum, doc) => sum + doc.length, 0);
  const averageDocumentLength = documents.length > 0 ? totalLength / documents.length : 0;
  const documentCount = documents.length;
  const queryTokens = tokenizeBm25Text(query);

  return documents.map(document => {
    if (queryTokens.length === 0 || documentCount === 0 || document.length === 0) return 0;
    let score = 0;
    for (const token of queryTokens) {
      const tf = document.frequencies.get(token) ?? 0;
      if (tf <= 0) continue;
      const df = documentFrequency.get(token) ?? 0;
      const idf = Math.log(1 + (documentCount - df + 0.5) / (df + 0.5));
      const lengthNorm = 1 - BM25_B + BM25_B * (document.length / Math.max(1, averageDocumentLength));
      score += idf * ((tf * (BM25_K1 + 1)) / (tf + BM25_K1 * lengthNorm));
    }
    return score;
  });
}

/**
 * Chunks ranked by BM25 score (descending), positive scores only, capped at
 * `limit`. Ties break by `rowOrder` ascending then `rowKey` for determinism.
 */
export function rankChunksByBm25(
  query: string,
  chunks: readonly VectorChunkRecord[],
  limit: number,
): VectorChunkRecord[] {
  const normalizedLimit = Number.isFinite(limit) ? Math.max(1, Math.floor(limit)) : 1;
  if (chunks.length === 0) return [];
  const scores = scoreBm25Chunks(query, chunks);
  return chunks
    .map((chunk, index) => ({ chunk, score: scores[index] ?? 0 }))
    .filter(entry => entry.score > 0)
    .sort((a, b) => (
      b.score - a.score
      || a.chunk.rowOrder - b.chunk.rowOrder
      || a.chunk.rowKey.localeCompare(b.chunk.rowKey)
    ))
    .slice(0, normalizedLimit)
    .map(entry => entry.chunk);
}

export interface RrfScoredChunk {
  readonly chunk: VectorChunkRecord;
  readonly rrfScore: number;
}

/**
 * Reciprocal rank fusion with scores (baseline `reciprocalRankFusion_ACU`),
 * deduped by `chunkId` then by `rowKey` (selection is per chronicle row;
 * multiple sentence chunks of one row collapse to the best-ranked chunk).
 */
export function reciprocalRankFusionScored(
  resultLists: readonly (readonly VectorChunkRecord[])[],
  rrfK: number,
  limit: number,
  keyOf: (chunk: VectorChunkRecord) => string = chunk => chunk.chunkId || chunk.rowKey,
): RrfScoredChunk[] {
  const normalizedK = Math.max(1, Number.isFinite(rrfK) ? Math.floor(rrfK) : 60);
  const normalizedLimit = Math.max(1, Number.isFinite(limit) ? Math.floor(limit) : 1);
  const byChunkKey = new Map<string, { readonly chunk: VectorChunkRecord; rrfScore: number }>();
  for (const results of resultLists) {
    results.forEach((chunk, index) => {
      const key = keyOf(chunk);
      const previous = byChunkKey.get(key);
      const rrfScore = (previous?.rrfScore ?? 0) + 1 / (normalizedK + index + 1);
      byChunkKey.set(key, { chunk: previous?.chunk ?? chunk, rrfScore });
    });
  }
  const fused = Array.from(byChunkKey.values()).sort((a, b) => b.rrfScore - a.rrfScore);
  const seenRows = new Set<string>();
  const result: RrfScoredChunk[] = [];
  for (const entry of fused) {
    if (seenRows.has(entry.chunk.rowKey)) continue;
    seenRows.add(entry.chunk.rowKey);
    result.push(entry);
    if (result.length >= normalizedLimit) break;
  }
  return result;
}

/** Reciprocal rank fusion over ranked chunk lists, chunks only (see `reciprocalRankFusionScored`). */
export function reciprocalRankFusion(
  resultLists: readonly (readonly VectorChunkRecord[])[],
  rrfK: number,
  limit: number,
  keyOf?: (chunk: VectorChunkRecord) => string,
): VectorChunkRecord[] {
  const scored = keyOf
    ? reciprocalRankFusionScored(resultLists, rrfK, limit, keyOf)
    : reciprocalRankFusionScored(resultLists, rrfK, limit);
  return scored.map(entry => entry.chunk);
}

function readExcludeSet(exclude: RankHybridHitsOptions['excludeRowKeys']): ReadonlySet<string> {
  if (!exclude) return new Set<string>();
  return exclude instanceof Set ? exclude : new Set(exclude);
}

function displayFieldsOf(chunk: VectorChunkRecord): ChronicleDisplayFields {
  const extended = chunk as VectorChunkRecord & ChronicleDisplayFields;
  const fields: ChronicleDisplayFields = {
    ...(typeof extended.timeSpan === 'string' && extended.timeSpan ? { timeSpan: extended.timeSpan } : {}),
    ...(typeof extended.location === 'string' && extended.location ? { location: extended.location } : {}),
    ...(typeof extended.summary === 'string' && extended.summary ? { summary: extended.summary } : {}),
    ...(typeof extended.indexCode === 'string' && extended.indexCode ? { indexCode: extended.indexCode } : {}),
  };
  return fields;
}

interface ScoredChunk {
  readonly chunk: VectorChunkRecord;
  readonly vectorScore: number;
  readonly baseScore: number;
  readonly lexicalScore: number;
  readonly rerankScore?: number;
}

function toHit(scored: ScoredChunk, score: number): VectorSearchHit {
  const hit: VectorSearchHitWithDisplay = {
    rowKey: scored.chunk.rowKey,
    text: scored.chunk.text,
    score,
    vectorScore: scored.vectorScore,
    lexicalScore: scored.lexicalScore,
    ...(scored.rerankScore !== undefined ? { rerankScore: scored.rerankScore } : {}),
    rowOrder: scored.chunk.rowOrder,
    ...displayFieldsOf(scored.chunk),
  };
  return hit;
}

function dedupeByRowKey<T extends { readonly chunk: VectorChunkRecord }>(entries: readonly T[]): T[] {
  const seen = new Set<string>();
  const result: T[] = [];
  for (const entry of entries) {
    if (seen.has(entry.chunk.rowKey)) continue;
    seen.add(entry.chunk.rowKey);
    result.push(entry);
  }
  return result;
}

/**
 * Ranks chunks: dense cosine gated by `minScore`, BM25 sparse (when
 * `lexicalWeight > 0`), RRF fusion, one hit per row, at most `topK`.
 * `hit.score` is the weighted dense+lexical diagnostic in `[0, 1]`-ish
 * range; ordering follows RRF. When `rerankScores` is supplied, ordering
 * follows rerank score only and `hit.score` is that rerank score.
 */
export function rankHybridHits(options: RankHybridHitsOptions): VectorSearchHit[] {
  const limit = Number.isFinite(options.topK) ? Math.max(0, Math.floor(options.topK)) : 0;
  if (limit === 0 || options.chunks.length === 0) {
    return [];
  }

  const exclude = readExcludeSet(options.excludeRowKeys);
  const indexedChunks = options.chunks
    .map((chunk, index) => ({ chunk, index }))
    .filter(entry => !exclude.has(entry.chunk.rowKey));

  const safeVectorWeight =
    Number.isFinite(options.vectorWeight) && options.vectorWeight > 0 ? options.vectorWeight : 0;
  const safeLexicalWeight =
    Number.isFinite(options.lexicalWeight) && options.lexicalWeight > 0 ? options.lexicalWeight : 0;
  const weightSum = safeVectorWeight + safeLexicalWeight;
  const minScore = Number.isFinite(options.minScore) ? options.minScore : 0;
  const candidateLimit = Math.max(
    limit,
    Number.isFinite(options.candidateLimit) ? Math.floor(options.candidateLimit ?? 0) : limit,
  );
  const bm25Limit = Math.max(
    1,
    Number.isFinite(options.bm25CandidateLimit) ? Math.floor(options.bm25CandidateLimit ?? 0) : candidateLimit,
  );
  const rrfK = Number.isFinite(options.rrfK) ? Math.floor(options.rrfK ?? 0) : 60;

  const baseScoreOf = (chunk: VectorChunkRecord, vectorScore: number, lexicalScore: number): number => {
    const clampedVectorScore = Math.max(0, vectorScore);
    return weightSum > 0
      ? (safeVectorWeight * clampedVectorScore + safeLexicalWeight * lexicalScore) / weightSum
      : clampedVectorScore;
  };

  // ── Rerank path: caller pre-gated candidates; rerank only re-orders. ──
  if (options.rerankScores && options.rerankScores.length > 0) {
    const scored: ScoredChunk[] = [];
    for (const entry of indexedChunks) {
      const chunk = entry.chunk;
      const vectorScore = cosineSimilarity(options.queryVector, chunk.vector);
      const lexicalScore = computeLexicalOverlapScore(options.query, chunk.text);
      const baseScore = baseScoreOf(chunk, vectorScore, lexicalScore);
      const rawRerank = entry.index < options.rerankScores.length ? options.rerankScores[entry.index] : undefined;
      const rerankScore = typeof rawRerank === 'number' && Number.isFinite(rawRerank) ? rawRerank : undefined;
      scored.push({
        chunk,
        vectorScore,
        baseScore,
        lexicalScore,
        ...(rerankScore !== undefined ? { rerankScore } : {}),
      });
    }
    const sortKey = (entry: ScoredChunk): number => entry.rerankScore ?? entry.baseScore;
    scored.sort((a, b) => (
      sortKey(b) - sortKey(a)
      || b.baseScore - a.baseScore
      || a.chunk.rowOrder - b.chunk.rowOrder
      || a.chunk.rowKey.localeCompare(b.chunk.rowKey)
    ));
    return dedupeByRowKey(scored)
      .slice(0, limit)
      .map(entry => toHit(entry, sortKey(entry)));
  }

  // ── Dense path: minScore gate BEFORE fusion (baseline). ──
  interface DenseEntry extends ScoredChunk {
    readonly denseScore: number;
  }
  const denseEntries: DenseEntry[] = [];
  for (const entry of indexedChunks) {
    const chunk = entry.chunk;
    const vectorScore = cosineSimilarity(options.queryVector, chunk.vector);
    if (vectorScore < minScore) continue;
    const lexicalScore = computeLexicalOverlapScore(options.query, chunk.text);
    denseEntries.push({
      chunk,
      vectorScore,
      lexicalScore,
      baseScore: baseScoreOf(chunk, vectorScore, lexicalScore),
      denseScore: vectorScore,
    });
  }
  denseEntries.sort((a, b) => (
    b.denseScore - a.denseScore
    || a.chunk.rowOrder - b.chunk.rowOrder
    || a.chunk.rowKey.localeCompare(b.chunk.rowKey)
  ));
  const denseCandidates = dedupeByRowKey(denseEntries).slice(0, candidateLimit);

  // ── Sparse BM25 path over the full eligible set (baseline). ──
  const eligibleChunks = indexedChunks.map(entry => entry.chunk);
  const sparseCandidates = safeLexicalWeight > 0
    ? rankChunksByBm25(options.query, eligibleChunks, bm25Limit)
    : [];

  const denseByRowKey = new Map<string, DenseEntry>();
  for (const entry of denseCandidates) {
    if (!denseByRowKey.has(entry.chunk.rowKey)) denseByRowKey.set(entry.chunk.rowKey, entry);
  }
  const scoredFor = (chunk: VectorChunkRecord): ScoredChunk => {
    const dense = denseByRowKey.get(chunk.rowKey);
    if (dense && dense.chunk.chunkId === chunk.chunkId) {
      return { chunk: dense.chunk, vectorScore: dense.vectorScore, baseScore: dense.baseScore, lexicalScore: dense.lexicalScore };
    }
    const vectorScore = cosineSimilarity(options.queryVector, chunk.vector);
    const lexicalScore = computeLexicalOverlapScore(options.query, chunk.text);
    return { chunk, vectorScore, lexicalScore, baseScore: baseScoreOf(chunk, vectorScore, lexicalScore) };
  };

  if (sparseCandidates.length === 0) {
    return denseCandidates
      .slice(0, limit)
      .map(entry => toHit(entry, entry.baseScore));
  }

  const fused = reciprocalRankFusionScored(
    [denseCandidates.map(entry => entry.chunk), sparseCandidates],
    rrfK,
    candidateLimit,
  );
  if (fused.length === 0) {
    return denseCandidates.slice(0, limit).map(entry => toHit(entry, entry.baseScore));
  }

  // Primary order is RRF score; exact RRF ties (both lists agree) break by
  // diagnostic base score, then chronicle order, keeping ranking deterministic.
  const fusedScored = fused.map(entry => ({ ...scoredFor(entry.chunk), rrfScore: entry.rrfScore }));
  fusedScored.sort((a, b) => (
    b.rrfScore - a.rrfScore
    || b.baseScore - a.baseScore
    || a.chunk.rowOrder - b.chunk.rowOrder
    || a.chunk.rowKey.localeCompare(b.chunk.rowKey)
  ));

  return fusedScored
    .slice(0, limit)
    .map(entry => toHit(entry, entry.baseScore));
}
