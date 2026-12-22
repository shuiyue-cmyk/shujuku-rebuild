import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { VectorIndexConfig, VectorIndexRecord, VectorIndexRow, VectorChunk, VectorEmbeddingConfig } from '../../src/core/types/vector';
import { sha256Hex } from '../../src/core/utils/sha256';
import { estimateTokens } from '../../src/core/utils/token-estimate';
import {
  VectorHotCache,
  VectorStFilesStorage,
  VectorTempCache,
} from '../../src/data/storage/caches';
import {
  EmbeddingService,
  RerankService,
  VectorIndexService,
  VectorRetrievalService,
  bm25Search,
  buildEmbeddingIdentity,
  buildRecallQueryText,
  buildRowChunks,
  buildStableSummaryRowKey,
  buildVectorIndexId,
  buildVectorSourceText,
  chunkRowText,
  clearBm25CorpusCache,
  computeVectorIndexSignature,
  computeVectorNorm,
  cosineSimilarity,
  embeddingIdentitiesMatch,
  escapeMarkdownTableCell,
  formatSummaryIndexContent,
  hashVectorSourceText,
  l2NormalizeVector,
  planEmbeddingBatches,
  prepareSummaryRows,
  reciprocalRankFusion,
  toFloat32Vector,
  tokenizeBm25Text,
  type EmbeddingGatewayPort,
  type QueryEmbeddingPort,
  type RerankGatewayPort,
  type ScoredChunkCandidate,
} from '../../src/services/vector';

const EMBEDDING_CONFIG: VectorEmbeddingConfig = {
  embeddingEndpoint: 'https://embed.test/v1/embeddings',
  embeddingApiKey: 'key',
  embeddingModel: 'test-model',
  summaryIndexArchiveMaxConcurrency: 30,
  summaryIndexArchiveMaxInputChars: 24000,
  summaryIndexArchiveEmbeddingConcurrency: 1,
};

function createEmbeddingGateway(responder?: (text: string, index: number) => number[]) {
  const calls: Array<{ texts: string[]; config: Record<string, unknown> }> = [];
  const gateway: EmbeddingGatewayPort = {
    async fetchEmbeddings(config, texts) {
      const batch = [...texts];
      calls.push({ texts: batch, config: { ...config } });
      return batch.map((text, index) => ({
        index,
        embedding: responder ? responder(text, index) : [1, 0.5],
      }));
    },
  };
  return { gateway, calls };
}

function createTable(rows: Array<[string, string, string, string, string, string?]>) {
  return [
    ['row_id', '时间跨度', '地点', '概要', '编码索引', '纪要'],
    ...rows.map((row) => [row[0], row[1], row[2], row[3], row[4], row[5] ?? '']),
  ];
}

function makeRow(rowId: string, rowOrder: number, summary = `概要-${rowId}`, extra: Partial<VectorIndexRow> = {}): VectorIndexRow {
  return {
    rowId,
    rowKey: `summary-row:${rowId}`,
    rowOrder,
    timeSpan: `时间-${rowId}`,
    location: `地点-${rowId}`,
    summary,
    indexCode: `idx-${rowId}`,
    chunkIds: [`chunk-${rowId}`],
    ...extra,
  };
}

function makeChunk(row: VectorIndexRow, vector: number[], text?: string, chunkId?: string): VectorChunk {
  const chunkText = text ?? row.summary;
  return {
    chunkId: chunkId ?? row.chunkIds?.[0] ?? `chunk-${row.rowId}`,
    rowKey: row.rowKey,
    text: chunkText,
    vector: new Float32Array(vector),
    textHash: sha256Hex(chunkText),
    sequence: row.rowOrder,
  };
}

function recallConfig(overrides: Partial<VectorIndexConfig> = {}): Partial<VectorIndexConfig> {
  return {
    embeddingEndpoint: EMBEDDING_CONFIG.embeddingEndpoint,
    embeddingApiKey: EMBEDDING_CONFIG.embeddingApiKey,
    embeddingModel: EMBEDDING_CONFIG.embeddingModel,
    minScore: 0.5,
    topK: 2,
    recallCandidateLimit: 100,
    bm25CandidateLimit: 100,
    hybridRetrievalEnabled: false,
    summaryIndexKeywordMinRows: 0,
    recentFixedInjectCount: 0,
    rrfK: 60,
    rerankEndpoint: '',
    rerankModel: '',
    ...overrides,
  };
}

// ─── Embedding service ────────────────────────────────────────────────────

describe('embedding-service', () => {
  it('extracts summary rows with deterministic row keys, source text and hashes', () => {
    const table = createTable([
      ['r1', '第一天', '图书馆', '发现线索', 'S1', '详细经过'],
      ['r2', '第二天', '咖啡馆', '', 'S2', '缺少概要'],
      ['r3', '', '街道', '遇到熟人', 'S3'],
    ]);
    const result = prepareSummaryRows(table, '纪要表');
    expect(result.error).toBe('');
    expect(result.skippedRowCount).toBe(1);
    expect(result.rows).toHaveLength(2);

    const first = result.rows[0];
    expect(first.rowId).toBe('r1');
    expect(first.rowOrder).toBe(0);
    expect(first.rowKey).toBe(buildStableSummaryRowKey('纪要表', 'r1', 'S1'));
    expect(first.rowKey).toBe(`summary-row:${sha256Hex('纪要表:r1:S1')}`);
    expect(first.vectorSourceText).toBe('发现线索\n详细经过');
    expect(first.vectorSourceHash).toBe(hashVectorSourceText('发现线索\n详细经过'));
    expect(first.vectorSourceHash).toBe(sha256Hex('发现线索\n详细经过'));
    expect(first.chronicleText).toBe('详细经过');

    const second = result.rows[1];
    expect(second.rowOrder).toBe(2);
    expect(second.rowId).toBe('r3');
  });

  it('falls back to indexCode when row_id is blank and reports missing columns', () => {
    const rows = prepareSummaryRows([
      ['row_id', '时间跨度', '地点', '概要', '编码索引'],
      ['', 'T', 'L', '内容', 'C9'],
    ], 'summary');
    expect(rows.rows).toHaveLength(1);
    expect(rows.rows[0].rowId).toBe('C9');

    const missing = prepareSummaryRows([['row_id', '时间跨度', '编码索引']], 'summary');
    expect(missing.error).toContain('缺少概要列');
    expect(missing.rows).toHaveLength(0);
    const missingIndex = prepareSummaryRows([['row_id', '概要']], 'summary');
    expect(missingIndex.error).toContain('缺少编码索引列');
  });

  it('truncates vector source text to 1600 chars', () => {
    const combined = buildVectorSourceText('a'.repeat(1000), 'b'.repeat(1000));
    expect(combined).toHaveLength(1600);
    expect(combined).toBe(`${'a'.repeat(1000)}\n${'b'.repeat(599)}`);
    expect(buildVectorSourceText(' 概要 ', ' 正文 ')).toBe('概要\n正文');
  });

  it('chunks rows as one chunk by default and by sentence count when enabled', () => {
    expect(chunkRowText('一。二！三？四')).toEqual(['一。二！三？四']);
    expect(chunkRowText('一。二！三？四', { chunkBySentence: true, sentenceCount: 2 })).toEqual(['一。二！', '三？四']);
    expect(chunkRowText('一。二。三。', { chunkBySentence: true, sentenceCount: 1 })).toEqual(['一。', '二。', '三。']);

    const prepared = prepareSummaryRows(createTable([
      ['r1', 'T', 'L', '概要', 'S1', '正文一。正文二。正文三。'],
    ]), '纪要表');
    const chunks = buildRowChunks(prepared.rows, { chunkBySentence: true, sentenceCount: 2 });
    expect(chunks).toHaveLength(2);
    expect(chunks[0].chunkId).toBe(`${prepared.rows[0].rowKey}:chunk:0`);
    expect(chunks[0].chunkKey).toMatch(/^chunk_[0-9a-f]{64}$/);
    expect(chunks[0].textHash).toBe(sha256Hex(chunks[0].text));
    expect(chunks[1].sequence).toBe(1);
  });

  it('computes cosine similarity, norms and L2 normalization safely', () => {
    expect(cosineSimilarity([1, 0], [1, 0])).toBeCloseTo(1, 6);
    expect(cosineSimilarity([1, 0], [0, 1])).toBe(0);
    expect(cosineSimilarity([1, 0], [1, 0, 0])).toBe(0);
    expect(cosineSimilarity([0, 0], [1, 0])).toBe(0);
    expect(cosineSimilarity(new Float32Array([3, 4]), new Float32Array([6, 8]))).toBeCloseTo(1, 6);
    expect(computeVectorNorm([3, 4])).toBe(5);
    expect(computeVectorNorm([0, 0])).toBe(0);

    const norm = computeVectorNorm([1, 0]);
    expect(cosineSimilarity([1, 0], [0.5, 0.5], norm)).toBeCloseTo(Math.SQRT1_2, 5);

    const normalized = l2NormalizeVector([3, 4]);
    expect(normalized).toBeInstanceOf(Float32Array);
    expect(computeVectorNorm(normalized)).toBeCloseTo(1, 5);
    expect(Array.from(toFloat32Vector([1, Number.NaN, 3]))).toEqual([1, 0, 3]);
  });

  it('builds and compares embedding identities', () => {
    const identity = buildEmbeddingIdentity(
      { embeddingEndpoint: 'https://embed.test/v1/embeddings', embeddingModel: 'm1' },
      8,
    );
    expect(identity).toEqual({
      endpointFingerprint: sha256Hex('https://embed.test/v1/embeddings'),
      model: 'm1',
      dimension: 8,
      sourceTextVersion: 2,
    });
    expect(embeddingIdentitiesMatch(identity, { ...identity, dimension: 0 })).toBe(true);
    expect(embeddingIdentitiesMatch(identity, { ...identity, dimension: 4 })).toBe(false);
    expect(embeddingIdentitiesMatch(identity, { ...identity, model: 'm2' })).toBe(false);
    expect(embeddingIdentitiesMatch(identity, { ...identity, endpointFingerprint: 'other' })).toBe(false);
    expect(embeddingIdentitiesMatch(identity, { ...identity, sourceTextVersion: 1 })).toBe(false);
  });

  it('plans embedding batches by rows and input characters', () => {
    const sources = [
      { rowKey: 'a', text: 'a1' },
      { rowKey: 'a', text: 'a2' },
      { rowKey: 'b', text: 'b1' },
      { rowKey: 'c', text: 'c1' },
    ];
    const plan = planEmbeddingBatches(sources, { maxRowsPerRequest: 2, maxInputCharsPerRequest: 1000 });
    expect(plan.batches.map((batch) => batch.rowCount)).toEqual([2, 1]);
    expect(plan.batches[0].sources.map((item) => item.source.text)).toEqual(['a1', 'a2', 'b1']);
    expect(plan.batches[0].index).toBe(0);

    const charPlan = planEmbeddingBatches(
      [{ rowKey: 'a', text: 'x'.repeat(60) }, { rowKey: 'b', text: 'y'.repeat(60) }],
      { maxRowsPerRequest: 10, maxInputCharsPerRequest: 100 },
    );
    expect(charPlan.batches).toHaveLength(2);

    const overBudget = planEmbeddingBatches(
      [{ rowKey: 'a', text: 'x'.repeat(50) }],
      { maxRowsPerRequest: 10, maxInputCharsPerRequest: 10 },
    );
    expect(overBudget.batches[0].singleRowOverBudget).toBe(true);
  });

  it('embeds row chunks in row-aware batches with aligned vectors', async () => {
    const { gateway, calls } = createEmbeddingGateway((text) => [text.length, 1]);
    const service = new EmbeddingService({
      config: { ...EMBEDDING_CONFIG, summaryIndexArchiveMaxConcurrency: 2, summaryIndexArchiveEmbeddingConcurrency: 2 },
      gateway,
    });
    const prepared = prepareSummaryRows(createTable([
      ['r1', 'T1', 'L1', '概要一', 'S1'],
      ['r2', 'T2', 'L2', '概要二', 'S2'],
      ['r3', 'T3', 'L3', '概要三', 'S3'],
    ]), '纪要表');
    const chunks = buildRowChunks(prepared.rows);
    const result = await service.embedRowChunks(chunks);

    expect(calls).toHaveLength(2);
    expect(calls.map((call) => call.texts.length)).toEqual([2, 1]);
    expect(calls[0].config.batchSize).toBe(2);
    expect(calls[0].config.concurrency).toBe(1);
    expect(result.chunks).toHaveLength(3);
    expect(result.chunks[0].vector).toBeInstanceOf(Float32Array);
    expect(Array.from(result.chunks[0].vector as Float32Array)).toEqual([3, 1]);
    expect(result.chunks[1].dimension).toBe(2);
    expect(result.chunks[1].embeddingModel).toBe('test-model');
    expect(result.stats.totalRows).toBe(3);
    expect(result.stats.plannedBatchCount).toBe(2);
  });

  it('retries query embedding once with a truncated query', async () => {
    const calls: string[][] = [];
    const gateway: EmbeddingGatewayPort = {
      async fetchEmbeddings(_config, texts) {
        calls.push([...texts]);
        if (texts[0].length > 5) throw new Error('too long');
        return [{ index: 0, embedding: [1, 2] }];
      },
    };
    const service = new EmbeddingService({ config: EMBEDDING_CONFIG, gateway });
    const vector = await service.embedQuery('hello world', { retryMaxChars: 5 });
    expect(Array.from(vector)).toEqual([1, 2]);
    expect(calls).toEqual([['hello world'], ['hello']]);

    calls.length = 0;
    const alwaysFail: EmbeddingGatewayPort = {
      async fetchEmbeddings() {
        throw new Error('down');
      },
    };
    const failing = new EmbeddingService({ config: EMBEDDING_CONFIG, gateway: alwaysFail });
    await expect(failing.embedQuery('hi', { retryMaxChars: 5 })).rejects.toThrow('down');
  });
});

// ─── Rerank service ───────────────────────────────────────────────────────

describe('rerank-service', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const docs = [
    { rowKey: 'a', text: 'doc a', score: 0.9 },
    { rowKey: 'b', text: 'doc b', score: 0.8 },
    { rowKey: 'c', text: 'doc c', score: 0.7 },
  ];

  it('reports not_configured without calling the gateway', async () => {
    const gateway = vi.fn();
    const service = new RerankService({ config: {}, gateway: { fetchRerankScores: gateway } });
    const outcome = await service.rerank('query', docs);
    expect(outcome.status).toBe('not_configured');
    expect(outcome.documentCount).toBe(0);
    expect(outcome.documents.map((doc) => doc.rowKey)).toEqual(['a', 'b', 'c']);
    expect(gateway).not.toHaveBeenCalled();

    const controller = new AbortController();
    controller.abort('已取消');
    await expect(service.rerank('query', docs, { signal: controller.signal })).rejects.toBe('已取消');
  });

  it('skips rerank when candidate rows fit inside topK', async () => {
    const gateway = vi.fn();
    const service = new RerankService({
      config: { rerankEndpoint: 'https://rerank.test/v1/rerank', rerankModel: 'rr' },
      gateway: { fetchRerankScores: gateway },
    });
    const outcome = await service.rerank('query', docs.slice(0, 2), { topK: 2 });
    expect(outcome.status).toBe('skipped_within_topk');
    expect(outcome.documentCount).toBe(0);
    expect(gateway).not.toHaveBeenCalled();
  });

  it('applies rerank scores sorted descending', async () => {
    const calls: Array<{ query: string; documents: readonly string[] }> = [];
    const gateway: RerankGatewayPort = {
      async fetchRerankScores(_config, query, documents) {
        calls.push({ query, documents });
        return [
          { index: 2, relevanceScore: 0.95 },
          { index: 1, relevanceScore: 0.5 },
          { index: 0, relevanceScore: 0.1 },
        ];
      },
    };
    const service = new RerankService({
      config: { rerankEndpoint: 'https://rerank.test/v1/rerank', rerankModel: 'rr', rerankInstruction: 'rank' },
      gateway,
    });
    const outcome = await service.rerank('query', docs, { topK: 1 });
    expect(calls).toEqual([{ query: 'query', documents: ['doc a', 'doc b', 'doc c'] }]);
    expect(outcome.status).toBe('applied');
    expect(outcome.documentCount).toBe(3);
    expect(outcome.documents.map((doc) => doc.rowKey)).toEqual(['c', 'b', 'a']);
    expect(outcome.documents.map((doc) => doc.rerankScore)).toEqual([0.95, 0.5, 0.1]);
  });

  it('falls back to original order on empty response or gateway error', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const logger = new RerankService({
      config: { rerankEndpoint: 'https://rerank.test/v1/rerank', rerankModel: 'rr' },
      gateway: { async fetchRerankScores() { return []; } },
    });
    const empty = await logger.rerank('query', docs, { topK: 1 });
    expect(empty.status).toBe('empty_response');
    expect(empty.error).toContain('没有可用评分');
    expect(empty.documents.map((doc) => doc.rowKey)).toEqual(['a', 'b', 'c']);
    expect(empty.documentCount).toBe(3);

    const failing = new RerankService({
      config: { rerankEndpoint: 'https://rerank.test/v1/rerank', rerankModel: 'rr' },
      gateway: { async fetchRerankScores() { throw new Error('rerank down'); } },
    });
    const failed = await failing.rerank('query', docs, { topK: 1 });
    expect(failed.status).toBe('failed');
    expect(failed.error).toBe('rerank down');
    expect(failed.documents.map((doc) => doc.rowKey)).toEqual(['a', 'b', 'c']);
    expect(failed.documents.map((doc) => doc.score)).toEqual([0.9, 0.8, 0.7]);
  });
});

// ─── Vector index service ─────────────────────────────────────────────────

describe('VectorIndexService', () => {
  const scopeA = { chatKey: 'chat-1', isolationKey: '', sourceTableKey: '纪要表' };
  const normalizedScopeA = { chatKey: 'chat-1', isolationKey: 'default', sourceTableKey: '纪要表' };

  function createHarness(fallbackMap: Map<string, string>, responder?: (text: string) => number[]) {
    const { gateway, calls } = createEmbeddingGateway(responder ?? (() => [1, 0.5]));
    const embeddingService = new EmbeddingService({ config: EMBEDDING_CONFIG, gateway });
    const hotCache = new VectorHotCache();
    const tempCache = new VectorTempCache<VectorIndexRecord>();
    const stFilesStorage = new VectorStFilesStorage({
      fetchImpl: null,
      fallbackStorage: null,
      fallbackMap,
      now: () => 1_700_000_000_000,
    });
    const service = new VectorIndexService({
      embeddingConfig: EMBEDDING_CONFIG,
      embeddingService,
      hotCache,
      tempCache,
      stFilesStorage,
      now: () => 1_700_000_000_000,
    });
    return { service, calls, hotCache, tempCache, stFilesStorage };
  }

  it('incrementally syncs rows and skips re-embedding unchanged chunks', async () => {
    const fallbackMap = new Map<string, string>();
    const { service, calls } = createHarness(fallbackMap);

    const tableV1 = createTable([
      ['r1', '第一天', '图书馆', '发现线索', 'S1', '详细经过'],
      ['r2', '第二天', '咖啡馆', '交换情报', 'S2', ''],
    ]);
    const first = await service.syncIndex({ scope: scopeA, tableContent: tableV1 });
    expect(first.changed).toBe(true);
    expect(first.persisted).toBe(true);
    expect(first.embeddedChunkCount).toBe(2);
    expect(first.reusedChunkCount).toBe(0);
    expect(first.addedRowCount).toBe(2);
    expect(first.scope).toEqual(normalizedScopeA);
    expect(first.indexId).toBe(buildVectorIndexId(normalizedScopeA));
    expect(first.record.rows).toHaveLength(2);
    expect(first.record.chunks).toHaveLength(2);
    expect(first.record.embedding).toEqual({
      endpointFingerprint: sha256Hex(EMBEDDING_CONFIG.embeddingEndpoint),
      model: 'test-model',
      dimension: 2,
      sourceTextVersion: 2,
    });
    expect(first.record.status).toBe('ready');
    expect(first.record.vectorRevision).toBe(first.signature);
    expect(first.writeGeneration).toMatch(/^g_/);
    expect(calls.flatMap((call) => call.texts)).toEqual(['发现线索\n详细经过', '交换情报']);
    expect(fallbackMap.size).toBe(2); // snapshot + manifest pointer

    const second = await service.syncIndex({ scope: scopeA, tableContent: tableV1 });
    expect(second.changed).toBe(false);
    expect(second.persisted).toBe(false);
    expect(second.embeddedChunkCount).toBe(0);
    expect(second.reusedChunkCount).toBe(2);
    expect(second.addedRowCount).toBe(0);
    expect(second.removedRowCount).toBe(0);
    expect(second.updatedRowCount).toBe(0);
    expect(second.record.updatedAt).toBe(first.record.updatedAt);
    expect(second.record.vectorRevision).toBe(first.record.vectorRevision);
    expect(calls.flatMap((call) => call.texts)).toHaveLength(2);
    expect(fallbackMap.size).toBe(2);
  });

  it('re-embeds only changed and added rows, reuses metadata-only updates and removes deleted rows', async () => {
    const fallbackMap = new Map<string, string>();
    const { service, calls } = createHarness(fallbackMap);

    const tableV1 = createTable([
      ['r1', '第一天', '图书馆', '发现线索', 'S1', '详细经过'],
      ['r2', '第二天', '咖啡馆', '交换情报', 'S2', ''],
    ]);
    const first = await service.syncIndex({ scope: scopeA, tableContent: tableV1 });

    const tableV2 = createTable([
      ['r1', '第一天', '图书馆', '发现新线索', 'S1', '详细经过'],
      ['r2', '第二天', '咖啡馆', '交换情报', 'S2', ''],
      ['r3', '第三天', '码头', '启程离开', 'S3', ''],
    ]);
    const second = await service.syncIndex({ scope: scopeA, tableContent: tableV2 });
    expect(second.changed).toBe(true);
    expect(second.embeddedChunkCount).toBe(2);
    expect(second.reusedChunkCount).toBe(1);
    expect(second.addedRowCount).toBe(1);
    expect(second.updatedRowCount).toBe(1);
    expect(second.removedRowCount).toBe(0);
    expect(second.record.rows).toHaveLength(3);
    expect(second.record.vectorRevision).not.toBe(first.record.vectorRevision);
    const embeddedAfterSecond = calls.flatMap((call) => call.texts);
    expect(embeddedAfterSecond).toHaveLength(4);
    expect(embeddedAfterSecond.slice(2)).toContain('发现新线索\n详细经过');
    expect(embeddedAfterSecond.slice(2)).toContain('启程离开');
    expect(embeddedAfterSecond.slice(2)).not.toContain('交换情报');

    const tableV3 = createTable([
      ['r1', '第一天', '图书馆', '发现新线索', 'S1', '详细经过'],
      ['r3', '第三天', '码头（改）', '启程离开', 'S3', ''],
    ]);
    const third = await service.syncIndex({ scope: scopeA, tableContent: tableV3 });
    expect(third.changed).toBe(true);
    expect(third.embeddedChunkCount).toBe(0);
    expect(third.reusedChunkCount).toBe(2);
    expect(third.removedRowCount).toBe(1);
    expect(third.updatedRowCount).toBe(1);
    expect(third.record.rows).toHaveLength(2);
    expect(third.record.rows.find((row) => row.rowId === 'r3')?.location).toBe('码头（改）');
    expect(calls.flatMap((call) => call.texts)).toHaveLength(4);
  });

  it('persists snapshots and reloads from a fresh service without caches', async () => {
    const fallbackMap = new Map<string, string>();
    const { service } = createHarness(fallbackMap);
    const table = createTable([
      ['r1', '第一天', '图书馆', '发现线索', 'S1', '详细经过'],
    ]);
    const synced = await service.syncIndex({ scope: scopeA, tableContent: table });
    expect(synced.persisted).toBe(true);

    const fresh = createHarness(fallbackMap);
    const loaded = await fresh.service.loadIndex(scopeA);
    expect(loaded).not.toBeNull();
    expect(loaded!.indexId).toBe(synced.indexId);
    expect(loaded!.scope).toEqual(normalizedScopeA);
    expect(loaded!.rows).toEqual(synced.record.rows);
    expect(loaded!.chunks).toHaveLength(1);
    expect(Array.from(loaded!.chunks[0].vector as Float32Array)).toEqual([1, 0.5]);
    expect(loaded!.vectorRevision).toBe(synced.signature);

    const cached = await fresh.service.loadIndex(scopeA);
    expect(cached!.vectorRevision).toBe(synced.signature);
    const freshRead = await fresh.service.loadIndex(scopeA, { fresh: true });
    expect(freshRead!.vectorRevision).toBe(synced.signature);
  });

  it('isolates indexes by chat, isolation and source table scope', async () => {
    const fallbackMap = new Map<string, string>();
    const { service, hotCache } = createHarness(fallbackMap);
    const scopeB = { chatKey: 'chat-1', isolationKey: 'alt', sourceTableKey: '纪要表' };
    const scopeC = { chatKey: 'chat-2', isolationKey: '', sourceTableKey: '汇总表' };

    const resultA = await service.syncIndex({
      scope: scopeA,
      tableContent: createTable([['r1', 'T', 'L', 'A 行', 'S1']]),
    });
    const resultB = await service.syncIndex({
      scope: scopeB,
      tableContent: createTable([
        ['b1', 'T', 'L', 'B 一', 'SB1'],
        ['b2', 'T', 'L', 'B 二', 'SB2'],
      ]),
    });
    const resultC = await service.syncIndex({
      scope: scopeC,
      rows: [{ rowId: 'c1', summary: 'C 行', indexCode: 'SC1' }],
    });

    expect(resultA.indexId).not.toBe(resultB.indexId);
    expect(resultB.indexId).not.toBe(resultC.indexId);
    expect(resultA.embeddedChunkCount).toBe(1);
    expect(resultB.embeddedChunkCount).toBe(2);
    expect(resultC.embeddedChunkCount).toBe(1);
    expect(resultC.scope).toEqual({ chatKey: 'chat-2', isolationKey: 'default', sourceTableKey: '汇总表' });

    const loadedA = await service.loadIndex(scopeA);
    const loadedB = await service.loadIndex(scopeB);
    const loadedC = await service.loadIndex(scopeC);
    expect(loadedA!.rows.map((row) => row.rowId)).toEqual(['r1']);
    expect(loadedB!.rows.map((row) => row.rowId)).toEqual(['b1', 'b2']);
    expect(loadedC!.rows.map((row) => row.rowId)).toEqual(['c1']);
    expect(loadedB!.rows[1].summary).toBe('B 二');

    // Canonical `default` scope matches the runtime empty isolation value.
    const loadedCanonical = await service.loadIndex({
      chatKey: 'chat-1',
      isolationKey: 'default',
      sourceTableKey: '纪要表',
    });
    expect(loadedCanonical!.rows).toHaveLength(1);
    expect(hotCache.get(resultA.indexId, { chatKey: 'chat-1', isolationKey: 'alt' })).toBeNull();
    expect(hotCache.get(resultA.indexId, { chatKey: 'chat-1', isolationKey: 'default' })).not.toBeNull();

    await service.removeIndex(scopeB);
    expect(await service.loadIndex(scopeB, { fresh: true })).toBeNull();
    expect((await service.loadIndex(scopeA, { fresh: true }))!.rows).toHaveLength(1);
  });

  it('re-embeds everything when the embedding identity changes', async () => {
    const fallbackMap = new Map<string, string>();
    const harness = createHarness(fallbackMap);
    const table = createTable([
      ['r1', 'T', 'L', '内容一', 'S1'],
      ['r2', 'T', 'L', '内容二', 'S2'],
    ]);
    const first = await harness.service.syncIndex({ scope: scopeA, tableContent: table });
    expect(first.embeddedChunkCount).toBe(2);

    const { gateway, calls } = createEmbeddingGateway(() => [0.2, 0.4, 0.6]);
    const changedModelService = new VectorIndexService({
      embeddingConfig: { ...EMBEDDING_CONFIG, embeddingModel: 'model-v2' },
      embeddingService: new EmbeddingService({ config: { ...EMBEDDING_CONFIG, embeddingModel: 'model-v2' }, gateway }),
      hotCache: harness.hotCache,
      tempCache: harness.tempCache,
      stFilesStorage: harness.stFilesStorage,
      now: () => 1_700_000_000_001,
    });
    const second = await changedModelService.syncIndex({ scope: scopeA, tableContent: table });
    expect(second.changed).toBe(true);
    expect(second.embeddedChunkCount).toBe(2);
    expect(second.reusedChunkCount).toBe(0);
    expect(second.record.embedding.model).toBe('model-v2');
    expect(second.record.embedding.dimension).toBe(3);
    expect(calls).toHaveLength(1);
  });

  it('throws on tables missing required columns', async () => {
    const { service } = createHarness(new Map());
    await expect(
      service.syncIndex({ scope: scopeA, tableContent: [['row_id', '时间跨度', '地点']] }),
    ).rejects.toThrow('缺少概要列');
  });

  it('does not persist when the signal aborts during or after embedding', async () => {
    const fallbackMap = new Map<string, string>();
    const controller = new AbortController();
    const stFilesStorage = new VectorStFilesStorage({
      fetchImpl: null,
      fallbackStorage: null,
      fallbackMap,
      now: () => 1_700_000_000_000,
    });
    const embeddingService = {
      getConfig: () => EMBEDDING_CONFIG,
      embedRowChunks: async (chunks: Array<{ chunkId: string; chunkKey: string; rowKey: string; text: string; textHash: string; sequence: number }>) => {
        controller.abort('停止同步');
        return {
          chunks: chunks.map((chunk) => ({
            ...chunk,
            vector: new Float32Array([1, 0.5]),
            embeddingModel: 'test-model',
            dimension: 2,
          })),
          stats: { plannedBatchCount: 1, completedBatchCount: 1, totalRows: 1, totalChunks: chunks.length, elapsedMs: 0 },
        };
      },
    } as unknown as EmbeddingService;
    const service = new VectorIndexService({
      embeddingConfig: EMBEDDING_CONFIG,
      embeddingService,
      stFilesStorage,
      now: () => 1_700_000_000_000,
    });
    await expect(service.syncIndex({
      scope: scopeA,
      tableContent: createTable([['r1', 'T', 'L', '概要', 'S1']]),
      signal: controller.signal,
    })).rejects.toBe('停止同步');
    expect(fallbackMap.size).toBe(0);
  });
});

// ─── Retrieval service ────────────────────────────────────────────────────

describe('VectorRetrievalService', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  beforeEach(() => {
    clearBm25CorpusCache();
  });

  function createQueryPort(vector: number[], onQuery?: (text: string) => void): QueryEmbeddingPort {
    return {
      async embedQuery(text) {
        onQuery?.(text);
        return vector;
      },
    };
  }

  it('formats and escapes the injection block', () => {
    expect(escapeMarkdownTableCell('a|b\nc')).toBe('a\\|b<br>c');
    expect(formatSummaryIndexContent([])).toBe(
      '# 纪要索引\n\n| 时间 | 地点 | 概要 | 编码索引 |\n|---|---|---|---|\n|  |  | （无命中纪要） |  |',
    );
    const rowA = makeRow('a', 2, '多行\n概要|带竖线');
    const rowB = makeRow('b', 0);
    const content = formatSummaryIndexContent([rowA, rowB]);
    const lines = content.split('\n');
    expect(lines.slice(0, 4)).toEqual(['# 纪要索引', '', '| 时间 | 地点 | 概要 | 编码索引 |', '|---|---|---|---|']);
    expect(lines[4]).toContain('时间-b');
    expect(lines[5]).toBe('| 时间-a | 地点-a | 多行<br>概要\\|带竖线 | idx-a |');
  });

  it('ranks dense candidates by cosine and returns rows sorted by rowOrder', async () => {
    const rowA = makeRow('a', 2, '相关最高');
    const rowB = makeRow('b', 1, '相关中等');
    const rowC = makeRow('c', 0, '不相关');
    const rows = [rowA, rowB, rowC];
    const chunks = [
      makeChunk(rowA, [1, 0]),
      makeChunk(rowB, [0.8, 0.6]),
      makeChunk(rowC, [0, 1]),
    ];
    const service = new VectorRetrievalService({
      config: recallConfig({ minScore: 0.5, topK: 2 }),
      embeddingService: createQueryPort([1, 0]),
    });
    const result = await service.recall({ query: { userInput: '查询' }, rows, chunks });
    expect(result.success).toBe(true);
    expect(result.skipped).toBe(false);
    expect(result.hits.map((hit) => hit.row.rowId)).toEqual(['b', 'a']);
    expect(result.hits.map((hit) => hit.rank)).toEqual([2, 1]);
    expect(result.hits[0].score).toBeCloseTo(0.8, 3);
    expect(result.hits[0].source).toBe('dense');
    expect(result.hits[1].score).toBeCloseTo(1, 5);
    expect(result.denseCandidateCount).toBe(2);
    expect(result.content).toBe(formatSummaryIndexContent([rowB, rowA]));
    expect(result.estimatedTokens).toBe(estimateTokens(result.content));
    expect(result.selectedCount).toBe(2);

    const strict = await service.recall({
      query: { userInput: '查询', minScore: 0.85, topK: 1 },
      rows,
      chunks,
    });
    expect(strict.hits.map((hit) => hit.row.rowId)).toEqual(['a']);
  });

  it('builds query text from user input and keywords', () => {
    expect(buildRecallQueryText('输入', ['甲', '乙'])).toBe('输入\n关键词：甲，乙');
    expect(buildRecallQueryText('输入', [])).toBe('输入');
    expect(buildRecallQueryText('', ['甲'])).toBe('甲');
  });

  it('embeds the query via the embedding port and propagates hard failures', async () => {
    const seen: string[] = [];
    const rowA = makeRow('a', 0);
    const chunkA = makeChunk(rowA, [1, 0]);
    const service = new VectorRetrievalService({
      config: recallConfig({ minScore: 0.1, topK: 1 }),
      embeddingService: createQueryPort([1, 0], (text) => seen.push(text)),
    });
    const result = await service.recall({
      query: { userInput: '当前输入', keywords: ['关键词甲', '关键词乙'] },
      rows: [rowA],
      chunks: [chunkA],
    });
    expect(seen).toEqual(['当前输入\n关键词：关键词甲，关键词乙']);
    expect(result.queryText).toBe('当前输入\n关键词：关键词甲，关键词乙');
    expect(result.success).toBe(true);

    const failing = new VectorRetrievalService({
      config: recallConfig(),
      embeddingService: { async embedQuery() { throw new Error('embed down'); } },
    });
    await expect(
      failing.recall({ query: { userInput: '查询' }, rows: [rowA], chunks: [chunkA] }),
    ).rejects.toThrow('embed down');

    const controller = new AbortController();
    const aborting = new VectorRetrievalService({
      config: recallConfig({ minScore: 0.1, topK: 1 }),
      embeddingService: {
        async embedQuery() {
          controller.abort('停止召回');
          return [1, 0];
        },
      },
    });
    await expect(aborting.recall({
      query: { userInput: '查询', signal: controller.signal },
      rows: [rowA],
      chunks: [chunkA],
    })).rejects.toBe('停止召回');
  });

  it('returns skip reasons for disabled/gated inputs', async () => {
    const rowA = makeRow('a', 0);
    const chunkA = makeChunk(rowA, [1, 0]);
    const service = new VectorRetrievalService({
      config: recallConfig({ minScore: 0.5, summaryIndexKeywordMinRows: 5 }),
      embeddingService: createQueryPort([1, 0]),
    });

    const empty = await service.recall({ query: {}, rows: [rowA], chunks: [chunkA] });
    expect(empty.success).toBe(false);
    expect(empty.skipped).toBe(true);
    expect(empty.reason).toBe('empty_user_input');
    expect(empty.content).toBe('');

    const belowMin = await service.recall({ query: { userInput: '查询' }, rows: [rowA], chunks: [chunkA] });
    expect(belowMin.reason).toBe('below_min_rows');

    const noChunks = await service.recall({
      query: { userInput: '查询' },
      rows: [rowA],
      chunks: [],
      bypassMinRowsGate: true,
    });
    expect(noChunks.reason).toBe('no_chunks');

    const noCandidates = await service.recall({
      query: { userInput: '查询', minScore: 1.5 },
      rows: [rowA],
      chunks: [chunkA],
      bypassMinRowsGate: true,
    });
    expect(noCandidates.reason).toBe('no_candidates');
  });

  it('supports hybrid BM25 recall with RRF fusion', async () => {
    // Dense order puts D2 first (same cosine, earlier rowOrder); sparse BM25 favors D1.
    const rowD2 = makeRow('d2', 0, '香蕉');
    const rowD1 = makeRow('d1', 1, '苹果苹果');
    const rows = [rowD2, rowD1];
    const chunks = [
      makeChunk(rowD2, [1, 0], '香蕉'),
      makeChunk(rowD1, [1, 0], '苹果苹果'),
    ];
    const service = new VectorRetrievalService({
      config: recallConfig({
        minScore: 0.5,
        topK: 1,
        hybridRetrievalEnabled: true,
        rrfK: 60,
      }),
      embeddingService: createQueryPort([1, 0]),
    });
    const result = await service.recall({ query: { userInput: '苹果' }, rows, chunks });
    expect(result.success).toBe(true);
    expect(result.denseCandidateCount).toBe(2);
    expect(result.sparseCandidateCount).toBe(1);
    expect(result.fusionCandidateCount).toBe(2);
    expect(result.hits).toHaveLength(1);
    expect(result.hits[0].row.rowId).toBe('d1');
    expect(result.hits[0].source).toBe('hybrid');
    expect(result.hits[0].denseScore).toBeCloseTo(1, 5);
    expect(result.hits[0].sparseScore).toBeGreaterThan(0);

    const denseOnly = new VectorRetrievalService({
      config: recallConfig({ minScore: 0.5, topK: 1, hybridRetrievalEnabled: false }),
      embeddingService: createQueryPort([1, 0]),
    });
    const denseResult = await denseOnly.recall({ query: { userInput: '苹果' }, rows, chunks });
    expect(denseResult.hits[0].row.rowId).toBe('d2');
    expect(denseResult.hits[0].source).toBe('dense');
  });

  it('tokenizes Chinese text into unigrams and bigrams and ranks BM25 results', () => {
    expect(tokenizeBm25Text('苹果 苹果')).toEqual(['苹', '果', '苹果']);
    expect(tokenizeBm25Text('Apple apple_1')).toEqual(['apple', 'apple_1']);
    const hits = bm25Search('苹果', ['苹果派 甜甜的苹果', '香蕉牛奶', '苹果'], 10, 'unit-key');
    expect(hits.map((hit) => hit.index)).toEqual([2, 0]);
    expect(hits[0].score).toBeGreaterThan(hits[1].score);
    expect(bm25Search('苹果', ['苹果派 甜甜的苹果', '香蕉牛奶', '苹果'], 1, 'unit-key')).toHaveLength(1);
    expect(bm25Search('', ['苹果'], 10)).toEqual([]);
  });

  it('fuses ranked lists with reciprocal rank fusion and keeps per-list scores', () => {
    const rowA = makeRow('a', 0);
    const rowB = makeRow('b', 1);
    const rowC = makeRow('c', 2);
    const chunkA = makeChunk(rowA, [1, 0]);
    const chunkB = makeChunk(rowB, [1, 0]);
    const chunkC = makeChunk(rowC, [1, 0]);
    const dense: ScoredChunkCandidate[] = [
      { row: rowA, chunk: chunkA, score: 0.9, denseScore: 0.9 },
      { row: rowB, chunk: chunkB, score: 0.8, denseScore: 0.8 },
    ];
    const sparse: ScoredChunkCandidate[] = [
      { row: rowB, chunk: chunkB, score: 4, sparseScore: 4 },
      { row: rowC, chunk: chunkC, score: 3, sparseScore: 3 },
    ];
    const fused = reciprocalRankFusion([dense, sparse], 60, 10);
    expect(fused.map((item) => item.row.rowId)).toEqual(['b', 'a', 'c']);
    expect(fused[0].score).toBeCloseTo(1 / 62 + 1 / 61, 10);
    expect(fused[0].denseScore).toBe(0.8);
    expect(fused[0].sparseScore).toBe(4);
    expect(fused[1].score).toBeCloseTo(1 / 61, 10);
    expect(fused[2].score).toBeCloseTo(1 / 62, 10);
    expect(reciprocalRankFusion([dense, sparse], 60, 2)).toHaveLength(2);
  });

  it('adds recent fixed rows without scoring them and sorts the final output by rowOrder', async () => {
    const rowC = makeRow('c', 0);
    const rowB = makeRow('b', 1);
    const rowA = makeRow('a', 2);
    const rows = [rowC, rowB, rowA];
    const chunks = [
      makeChunk(rowC, [1, 0]),
      makeChunk(rowB, [1, 0]),
      makeChunk(rowA, [1, 0]),
    ];
    const service = new VectorRetrievalService({
      config: recallConfig({ minScore: 0.5, topK: 1, recentFixedInjectCount: 2 }),
      embeddingService: createQueryPort([1, 0]),
    });
    const result = await service.recall({ query: { userInput: '查询' }, rows, chunks });
    expect(result.success).toBe(true);
    expect(result.denseCandidateCount).toBe(1);
    expect(result.hits.map((hit) => hit.row.rowId)).toEqual(['c', 'b', 'a']);
    expect(result.hits.map((hit) => hit.source)).toEqual(['dense', 'recent_fixed', 'recent_fixed']);
    expect(result.hits[0].rank).toBe(1);
    expect(result.hits[1].rank).toBeUndefined();
    expect(result.hits[2].rank).toBeUndefined();
  });

  it('filters selected hits by token budget', async () => {
    const rowShort = makeRow('short', 0, '短');
    const rowLong = makeRow('long', 1, '长'.repeat(200));
    const rows = [rowShort, rowLong];
    const chunks = [
      makeChunk(rowShort, [1, 0], '短'),
      makeChunk(rowLong, [1, 0], '长'.repeat(200)),
    ];
    const service = new VectorRetrievalService({
      config: recallConfig({ minScore: 0.5, topK: 2 }),
      embeddingService: createQueryPort([1, 0]),
    });
    const singleBudget = estimateTokens(formatSummaryIndexContent([rowShort]));
    const result = await service.recall({ query: { userInput: '查询' }, rows, chunks, tokenBudget: singleBudget });
    expect(result.success).toBe(true);
    expect(result.hits.map((hit) => hit.row.rowId)).toEqual(['short']);
    expect(result.selectedCount).toBe(1);
    expect(result.estimatedTokens).toBeLessThanOrEqual(singleBudget);

    const tooSmall = await service.recall({ query: { userInput: '查询' }, rows, chunks, tokenBudget: 0 });
    expect(tooSmall.success).toBe(false);
    expect(tooSmall.reason).toBe('no_selected_rows');
  });

  it('applies rerank with live documents and falls back on rerank failure', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const rowA = makeRow('a', 0);
    const rowB = makeRow('b', 1);
    const rowC = makeRow('c', 2);
    const rows = [rowA, rowB, rowC];
    const chunks = [
      makeChunk(rowA, [1, 0], 'chunk a'),
      makeChunk(rowB, [1, 0], 'chunk b'),
      makeChunk(rowC, [1, 0], 'chunk c'),
    ];
    const rerankCalls: string[][] = [];
    const rerankGateway: RerankGatewayPort = {
      async fetchRerankScores(_config, _query, documents) {
        rerankCalls.push([...documents]);
        return [
          { index: 0, relevanceScore: 0.1 },
          { index: 1, relevanceScore: 0.5 },
          { index: 2, relevanceScore: 0.9 },
        ];
      },
    };
    const rerankService = new RerankService({
      config: { rerankEndpoint: 'https://rerank.test/v1/rerank', rerankModel: 'rr' },
      gateway: rerankGateway,
    });
    const service = new VectorRetrievalService({
      config: recallConfig({
        minScore: 0.5,
        topK: 2,
        rerankEndpoint: 'https://rerank.test/v1/rerank',
        rerankModel: 'rr',
      }),
      embeddingService: createQueryPort([1, 0]),
      rerankService,
    });
    const result = await service.recall({
      query: { userInput: '查询' },
      rows,
      chunks,
      documents: new Map([['a', 'live a'], ['b', 'live b'], ['c', 'live c']]),
    });
    expect(rerankCalls).toEqual([['live a', 'live b', 'live c']]);
    expect(result.success).toBe(true);
    expect(result.rerankStatus).toBe('applied');
    expect(result.rerankDocumentCount).toBe(3);
    expect(result.hits.map((hit) => hit.row.rowId)).toEqual(['b', 'c']);
    expect(result.hits.map((hit) => hit.source)).toEqual(['rerank', 'rerank']);
    expect(result.hits[0].rerankScore).toBeCloseTo(0.5, 6);
    expect(result.hits[1].rerankScore).toBeCloseTo(0.9, 6);
    expect(result.hits[0].rank).toBe(2);
    expect(result.hits[1].rank).toBe(1);

    const failingService = new VectorRetrievalService({
      config: recallConfig({ minScore: 0.5, topK: 2 }),
      embeddingService: createQueryPort([1, 0]),
      rerankService: new RerankService({
        config: { rerankEndpoint: 'https://rerank.test/v1/rerank', rerankModel: 'rr' },
        gateway: { async fetchRerankScores() { throw new Error('rerank down'); } },
      }),
    });
    const fallback = await failingService.recall({ query: { userInput: '查询' }, rows, chunks });
    expect(fallback.success).toBe(true);
    expect(fallback.rerankStatus).toBe('failed');
    expect(fallback.rerankError).toBe('rerank down');
    expect(fallback.hits.map((hit) => hit.row.rowId)).toEqual(['a', 'b']);
    expect(fallback.hits.every((hit) => hit.source === 'dense')).toBe(true);
  });

  it('skips rerank when unique rows fit within topK or rerank is disabled', async () => {
    const gateway = vi.fn();
    const rowA = makeRow('a', 0);
    const rowB = makeRow('b', 1);
    const rows = [rowA, rowB];
    const chunks = [makeChunk(rowA, [1, 0]), makeChunk(rowB, [1, 0])];
    const rerankService = new RerankService({
      config: { rerankEndpoint: 'https://rerank.test/v1/rerank', rerankModel: 'rr' },
      gateway: { fetchRerankScores: gateway },
    });
    const service = new VectorRetrievalService({
      config: recallConfig({ minScore: 0.5, topK: 2 }),
      embeddingService: createQueryPort([1, 0]),
      rerankService,
    });
    const skipped = await service.recall({ query: { userInput: '查询' }, rows, chunks });
    expect(skipped.rerankStatus).toBe('skipped_within_topk');
    expect(skipped.hits.map((hit) => hit.row.rowId)).toEqual(['a', 'b']);
    expect(gateway).not.toHaveBeenCalled();

    const disabledService = new VectorRetrievalService({
      config: recallConfig({ minScore: 0.5, topK: 1 }),
      embeddingService: createQueryPort([1, 0]),
      rerankService,
    });
    const disabled = await disabledService.recall({ query: { userInput: '查询', rerank: false }, rows, chunks });
    expect(disabled.rerankStatus).toBe('not_configured');
    expect(disabled.hits.map((hit) => hit.row.rowId)).toEqual(['a']);
    expect(gateway).not.toHaveBeenCalled();
  });
});
