import { describe, expect, it } from 'vitest';
import type { VectorChunkRecord } from '@domain/m5-contracts';
import {
  computeLexicalOverlapScore,
  cosineSimilarity,
  rankHybridHits,
} from '@domain/vector';

function makeChunk(
  rowKey: string,
  rowOrder: number,
  text: string,
  vector: number[],
): VectorChunkRecord {
  return {
    chunkId: `sheet_summary:${rowKey}`,
    rowKey,
    rowOrder,
    text,
    vector: new Float32Array(vector),
    textHash: `hash_${rowKey}`,
  };
}

describe('hybrid-retrieval', () => {
  it('computes cosine similarity for identical, orthogonal, opposite, and edge vectors', () => {
    expect(cosineSimilarity(new Float32Array([1, 2, 3]), new Float32Array([1, 2, 3]))).toBeCloseTo(1, 6);
    expect(cosineSimilarity(new Float32Array([1, 0]), new Float32Array([0, 1]))).toBeCloseTo(0, 6);
    expect(cosineSimilarity(new Float32Array([1, 0]), new Float32Array([-1, 0]))).toBeCloseTo(-1, 6);
    expect(cosineSimilarity(new Float32Array([0, 0]), new Float32Array([1, 0]))).toBe(0);
    expect(cosineSimilarity(new Float32Array([1, 0]), new Float32Array([1, 0, 0]))).toBe(0);
    expect(cosineSimilarity(new Float32Array([]), new Float32Array([]))).toBe(0);
  });

  it('scores CJK 2-gram and Latin word lexical overlap in [0, 1]', () => {
    expect(computeLexicalOverlapScore('银色怀表 约定', '银色怀表 约定')).toBeCloseTo(1, 6);
    expect(computeLexicalOverlapScore('银色怀表', '无关的天气描写')).toBe(0);
    expect(computeLexicalOverlapScore('', '银色怀表')).toBe(0);
    expect(computeLexicalOverlapScore('银色怀表', '')).toBe(0);

    const exactCjk = computeLexicalOverlapScore('月光森林的银色怀表', '他们在月光森林拾起银色怀表并立下誓言');
    const partialCjk = computeLexicalOverlapScore('月光森林的银色怀表', '他们在月光下散步');
    expect(exactCjk).toBeGreaterThan(partialCjk);
    expect(partialCjk).toBeGreaterThan(0);

    const latinMatch = computeLexicalOverlapScore('Project Alpha keycard', 'Found the Alpha keycard inside Sector 7');
    expect(latinMatch).toBeGreaterThan(0.3);
    expect(latinMatch).toBeLessThanOrEqual(1);
  });

  it('ranks hits by weighted vector + lexical score, filters minScore, and slices topK', () => {
    const chunks: VectorChunkRecord[] = [
      makeChunk('r1', 0, '主角在酒馆里喝酒休息', [1, 0, 0]),
      makeChunk('r2', 1, '主角在月光森林找回银色怀表', [0.7, 0.7, 0]),
      makeChunk('r3', 2, '完全无关的航海记录', [0, 0, 1]),
    ];

    // Equal semantic vector bias favors r1, lexical overlap favors r2
    const hits = rankHybridHits({
      query: '月光森林 银色怀表',
      queryVector: new Float32Array([1, 0, 0]),
      chunks,
      topK: 2,
      minScore: 0.3,
      vectorWeight: 0.4,
      lexicalWeight: 0.6,
    });

    expect(hits.length).toBe(2);
    expect(hits[0]?.rowKey).toBe('r2');
    expect(hits[1]?.rowKey).toBe('r1');
    expect(hits.every(h => h.score >= 0.3)).toBe(true);
    expect(hits[0]?.lexicalScore).toBeGreaterThan(hits[1]?.lexicalScore ?? 0);
    expect(hits[0]?.rerankScore).toBeUndefined();
  });

  it('blends optional rerank scores and reorders candidates accordingly', () => {
    const chunks: VectorChunkRecord[] = [
      makeChunk('r1', 0, '普通线索A', [1, 0]),
      makeChunk('r2', 1, '关键真相B', [0.5, 0.5]),
    ];

    const hits = rankHybridHits({
      query: '真相',
      queryVector: new Float32Array([1, 0]),
      chunks,
      topK: 2,
      minScore: 0.1,
      vectorWeight: 0.8,
      lexicalWeight: 0.2,
      rerankScores: [0.1, 0.98],
    });

    expect(hits.length).toBe(2);
    expect(hits[0]?.rowKey).toBe('r2');
    expect(hits[0]?.rerankScore).toBeCloseTo(0.98, 6);
    expect(hits[1]?.rowKey).toBe('r1');
    expect(hits[1]?.rerankScore).toBeCloseTo(0.1, 6);
    expect(hits[0]!.score).toBeGreaterThan(hits[1]!.score);
  });
});
