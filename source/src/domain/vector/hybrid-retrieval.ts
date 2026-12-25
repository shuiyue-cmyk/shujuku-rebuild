/**
 * domain/vector/hybrid-retrieval.ts — Pure vector similarity, CJK + Latin lexical
 * overlap scoring, and weighted hybrid + optional rerank ranking.
 *
 * Pure functions only. Zero global mutable state, zero legacy imports.
 */

import type { VectorChunkRecord, VectorSearchHit } from '../m5-contracts';

const TOKEN_RUN_PATTERN = /[a-z0-9_]+|[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]+/g;
const LATIN_CHAR_PATTERN = /^[a-z0-9_]/;

const RERANK_BLEND_WEIGHT = 0.7;
const BASE_HYBRID_BLEND_WEIGHT = 0.3;

export interface RankHybridHitsOptions {
  readonly query: string;
  readonly queryVector: Float32Array;
  readonly chunks: readonly VectorChunkRecord[];
  readonly topK: number;
  readonly minScore: number;
  readonly vectorWeight: number;
  readonly lexicalWeight: number;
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

/**
 * Ranks vector chunks by weighted cosine similarity + lexical overlap, optionally
 * blending in rerank relevance scores. Filters by `minScore`, sorts descending,
 * and returns at most `topK` hits.
 */
export function rankHybridHits(options: RankHybridHitsOptions): VectorSearchHit[] {
  const limit = Number.isFinite(options.topK) ? Math.max(0, Math.floor(options.topK)) : 0;
  if (limit === 0 || options.chunks.length === 0) {
    return [];
  }

  const safeVectorWeight =
    Number.isFinite(options.vectorWeight) && options.vectorWeight > 0 ? options.vectorWeight : 0;
  const safeLexicalWeight =
    Number.isFinite(options.lexicalWeight) && options.lexicalWeight > 0 ? options.lexicalWeight : 0;
  const weightSum = safeVectorWeight + safeLexicalWeight;
  const minScore = Number.isFinite(options.minScore) ? options.minScore : 0;

  interface ScoredEntry {
    readonly rowOrder: number;
    readonly hit: VectorSearchHit;
  }

  const scored: ScoredEntry[] = [];

  for (let i = 0; i < options.chunks.length; i += 1) {
    const chunk = options.chunks[i];
    if (!chunk) continue;

    const vectorScore = cosineSimilarity(options.queryVector, chunk.vector);
    const clampedVectorScore = Math.max(0, vectorScore);
    const lexicalScore = computeLexicalOverlapScore(options.query, chunk.text);

    const baseScore = weightSum > 0
      ? (safeVectorWeight * clampedVectorScore + safeLexicalWeight * lexicalScore) / weightSum
      : clampedVectorScore;

    const rawRerank = options.rerankScores && i < options.rerankScores.length
      ? options.rerankScores[i]
      : undefined;
    const hasRerank = typeof rawRerank === 'number' && Number.isFinite(rawRerank);
    const finalScore = hasRerank
      ? RERANK_BLEND_WEIGHT * rawRerank + BASE_HYBRID_BLEND_WEIGHT * baseScore
      : baseScore;

    if (finalScore < minScore) {
      continue;
    }

    const hit: VectorSearchHit = hasRerank
      ? {
        rowKey: chunk.rowKey,
        text: chunk.text,
        score: finalScore,
        vectorScore,
        lexicalScore,
        rerankScore: rawRerank,
      }
      : {
        rowKey: chunk.rowKey,
        text: chunk.text,
        score: finalScore,
        vectorScore,
        lexicalScore,
      };

    scored.push({ rowOrder: chunk.rowOrder, hit });
  }

  scored.sort((a, b) => {
    if (b.hit.score !== a.hit.score) {
      return b.hit.score - a.hit.score;
    }
    if (b.rowOrder !== a.rowOrder) {
      return b.rowOrder - a.rowOrder;
    }
    return a.hit.rowKey.localeCompare(b.hit.rowKey);
  });

  return scored.slice(0, limit).map(entry => entry.hit);
}
