import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  chat: [{ is_user: true, mes: 'latest user' } as any],
  config: {} as any,
  rows: [] as any[],
  chunks: [] as any[],
  entries: [] as any[],
  createEmbeddings: vi.fn(),
  callAI: vi.fn(),
  setEntries: vi.fn(),
  createEntries: vi.fn(),
  enqueueFlush: vi.fn(),
  summaryTable: null as any,
  preparedRows: [] as any[],
  mirrorStatus: 'ok' as string,
  mirrorStale: false,
  mirrorConflict: false,
  rebuild: vi.fn(),
  hasLegacy: false,
  restoreFullIndex: vi.fn(),
  settings: {} as any,
}));

vi.mock('../../../src/shared/utils', () => ({ logDebug_ACU: vi.fn(), logWarn_ACU: vi.fn(), logError_ACU: vi.fn(), assertSafeHttpEndpoint_ACU: vi.fn() }));
vi.mock('../../../src/service/chat/chat-service', () => ({ getChatArray_ACU: () => h.chat }));
vi.mock('../../../src/data/gateways/chat-gateway', () => ({
  getChatArray_ACU: () => h.chat,
  saveChatToHostStrict_ACU: vi.fn(),
}));
vi.mock('../../../src/data/repositories/chat-message-data-repo', () => ({
  readIsolatedTagData_ACU: () => null,
  readIsolatedDataContainer_ACU: (msg: any) => {
    if (!msg || typeof msg.TavernDB_ACU_IsolatedData !== 'object' || Array.isArray(msg.TavernDB_ACU_IsolatedData)) return null;
    return msg.TavernDB_ACU_IsolatedData;
  },
  patchIsolatedTagMetadata_ACU: (msg: any, isolationKey: string, patch: Record<string, any>, options?: { expectedIndexId?: string }) => {
    if (!msg) return { changed: false, tagData: null };
    const container = msg.TavernDB_ACU_IsolatedData && typeof msg.TavernDB_ACU_IsolatedData === 'object'
      ? msg.TavernDB_ACU_IsolatedData
      : {};
    const current = container[isolationKey] || {};
    if (options?.expectedIndexId != null) {
      const currentId = current.summaryVectorIndexManifest?.indexId ?? current.summaryVectorIndexState?.manifest?.indexId ?? current.summaryVectorIndexState?.indexId;
      if (String(currentId || '') !== String(options.expectedIndexId)) {
        const error = new Error('ISOLATED_TAG_METADATA_PATCH_CONFLICT_ACU');
        (error as any).code = 'ISOLATED_TAG_METADATA_PATCH_CONFLICT_ACU';
        throw error;
      }
    }
    const next = { ...current };
    for (const [key, value] of Object.entries(patch || {})) {
      if (value === undefined) continue;
      if (value === null) delete next[key];
      else next[key] = value;
    }
    const nextContainer = { ...container, [isolationKey]: next };
    msg.TavernDB_ACU_IsolatedData = nextContainer;
    return { changed: true, tagData: next };
  },
  cloneIsolatedData_ACU: (msg: any) => JSON.parse(JSON.stringify(msg?.TavernDB_ACU_IsolatedData || {})),
}));
vi.mock('../../../src/data/storage/vector-index-st-files-storage', () => ({
  loadVectorIndexRegistry_ACU: async () => ({ files: [] }),
  readVectorIndexJsonFile_ACU: vi.fn(),
}));
vi.mock('../../../src/service/ai/api-call', () => ({callAIWithPreset_ACU: (...a: any[]) => h.callAI(...a) }));
// 宿主头固定注入 CSRF 令牌：rerank 网关一旦混入宿主请求头，下方「不夹带宿主请求头」用例立即变红。
vi.mock('../../../src/data/gateways/ai-gateway', async (importOriginal) => ({
  ...((await importOriginal<any, { [key: string]: unknown }>()) as Record<string, unknown>),
  getHostRequestHeaders_ACU: () => ({ 'X-CSRF-Token': 'host-csrf-secret' }),
}));
vi.mock('../../../src/data/gateways/vector-embedding-gateway', () => ({ createEmbeddings_ACU: (...a: any[]) => h.createEmbeddings(...a) }));
vi.mock('../../../src/service/settings/settings-readers', () => ({ getCurrentWorldbookConfig_ACU: () => ({ zeroTkOccupyMode: false, summaryVectorIndexModeEnabled: true }) }));
vi.mock('../../../src/data/repositories/profile-repo', () => ({ globalMeta_ACU: { summaryVectorIndexModeGlobal: true } }));
vi.mock('../../../src/service/worldbook/injection-engine', () => ({
  getInjectionTargetLorebook_ACU: async () => 'book',
  getIsolationPrefix_ACU: () => '',
  restoreFullSummaryIndexContent_ACU: (...a: any[]) => h.restoreFullIndex(...a),
}));
vi.mock('../../../src/service/worldbook/worldbook-service', () => ({
  isWorldbookApiAvailable_ACU: () => true,
  getLorebookEntries_ACU: async () => h.entries,
  setLorebookEntries_ACU: (...a: any[]) => h.setEntries(...a),
  createLorebookEntries_ACU: (...a: any[]) => h.createEntries(...a),
}));
vi.mock('../../../src/service/vector/vector-memory-config', () => ({
  getEffectiveSummaryVectorIndexConfig_ACU: () => h.config,
  validateSummaryVectorIndexConfig_ACU: () => ({ valid: true, errors: [] }),
}));
vi.mock('../../../src/service/vector/summary-vector-index-archive-service', () => ({
  findSummaryTable_ACU: () => h.summaryTable,
  // 真实契约返回 { rows, skippedRowCount, error }；此前 mock 直接返回数组导致
  // buildLiveSummaryVectorRows_ACU 取 prepared.rows 恒为 undefined → live 表恒空 →
  // 只要 summaryTable 非 null 就恒判 stale，对账分支从未被真实测试。
  buildPreparedRows_ACU: () => ({ rows: h.preparedRows, skippedRowCount: 0, error: '' }),
}));
vi.mock('../../../src/service/vector/summary-vector-index-storage-service', () => ({
  logSummaryVectorIndexIdentityEvent_ACU: vi.fn(),
  validateSingleFileSnapshotIdentity_ACU: vi.fn(),
}));
vi.mock('../../../src/service/vector/summary-vector-index-flush-queue', () => ({
  enqueueSummaryVectorIndexFlush_ACU: (...a: any[]) => h.enqueueFlush(...a),
}));
vi.mock('../../../src/service/vector/summary-vector-mirror-resolver', () => ({
  resolveSummaryVectorMirrorHead_ACU: async () => ({
    status: h.mirrorStatus,
    sourceTableKey: 'summary-source',
    checkpointMessageIndex: 0,
    checkpoint: { embedding: { model: 'model', dimension: 2 } },
    head: new Map((h.rows || []).map((row: any) => [row.rowId, [{ packHash: `p-${row.rowId}`, chunkIndex: 0 }]])),
    vectorRevision: 'rev-test',
    packRefs: (h.rows || []).map((row: any) => ({ packHash: `p-${row.rowId}`, path: `path-${row.rowId}`, chunkCount: 1, byteLength: 1 })),
    appliedDeltaEntryIds: [],
    appliedTableEntryIds: [],
    stale: h.mirrorStale,
    chainConflict: h.mirrorConflict,
    diagnostics: [],
  }),
}));
vi.mock('../../../src/service/vector/summary-vector-mirror-storage', () => ({
  SUMMARY_VECTOR_MIRROR_PACK_READ_CONCURRENCY_ACU: 4,
  getSummaryVectorMirrorPackCacheHitCount_ACU: () => 0,
  loadSummaryVectorMirrorManifest_ACU: async () => ({ schema: 'summary_vector_mirror_manifest', version: 1, sourceTableKey: 'summary-source', rows: [] }),
  loadSummaryVectorMirrorPack_ACU: async (ref: any) => {
    const chunk = (h.chunks || []).find((item: any) => `p-${item.rowKey}` === ref.packHash);
    if (!chunk) return null;
    return {
      schema: 'content_addressed_vector_pack',
      chunks: [{ text: chunk.text, vector: JSON.stringify(Array.from(chunk.vector || [])), textHash: chunk.textHash }],
    };
  },
  decodeSummaryVectorMirrorVector_ACU: (encoded: string) => {
    try {
      return Float32Array.from(JSON.parse(encoded));
    } catch {
      return new Float32Array([0, 1]);
    }
  },
}));
vi.mock('../../../src/service/vector/summary-vector-mirror-rebuild', () => ({
  chatHasLegacySummaryVectorFields_ACU: () => h.hasLegacy,
  rebuildSummaryVectorMirror_ACU: (...a: any[]) => h.rebuild(...a),
}));
vi.mock('../../../src/service/vector/summary-vector-mirror-writer', () => ({
  buildCurrentSummaryVectorEmbeddingIdentity_ACU: () => ({ endpointFingerprint: 'ep', model: 'model', dimension: 2, sourceTextVersion: 2 }),
}));
// runtime 去重签名使用 currentChatFileIdentifier_ACU，mock 掉 state-manager
// 避免加载真实的重量级运行时状态模块。
vi.mock('../../../src/service/runtime/state-manager', () => ({
  currentChatFileIdentifier_ACU: 'chat-a',
  getCurrentIsolationKey_ACU: () => 'iso-source',
  settings_ACU: h.settings,
}));

import { getRecentRuntimePerformanceSpans_ACU } from '../../../src/shared/runtime-performance';
import {
  processSummaryVectorIndexBeforeGeneration_ACU,
  resetSummaryVectorIndexRuntimeDedupeState_ACU,
  shouldRestoreFullSummaryIndexAfterSkip_ACU,
} from '../../../src/service/vector/summary-vector-index-runtime';


function row_ACU(key: string, order: number, summary: string): any {
  return {
    rowKey: key,
    rowId: key,
    rowOrder: order,
    timeSpan: `t-${order}`,
    location: `loc-${order}`,
    summary,
    indexCode: `IDX-${order}`,
    status: 'active',
  };
}

function chunk_ACU(row: any, text: string, vector: number[] = [0, 1]): any {
  return {
    chunkId: `chunk-${row.rowKey}`,
    rowKey: row.rowKey,
    sequence: 0,
    text,
    textHash: `hash-${row.rowKey}`,
    vector,
  };
}

function defaultConfig_ACU(overrides: Record<string, any> = {}): any {
  return {
    embeddingEndpoint: 'https://embedding.test',
    embeddingApiKey: 'key',
    embeddingModel: 'model',
    keywordContextPairCount: 1,
    keywordPromptGroup: [],
    keywordGenerationMaxAttempts: 1,
    keywordApiPreset: '',
    summaryIndexKeywordMinRows: 1,
    summaryIndexRecentFixedInjectCount: 0,
    summaryIndexMinScore: 0.95,
    summaryIndexCandidateLimit: 10,
    summaryIndexHybridRetrievalEnabled: true,
    summaryIndexBm25CandidateLimit: 10,
    summaryIndexRrfK: 60,
    topK: 10,
    rerankEndpoint: '',
    rerankModel: '',
    rerankApiKey: '',
    rerankInstruction: '',
    ...overrides,
  };
}

function createdContent_ACU(): string {
  return String(h.createEntries.mock.calls.at(-1)?.[1]?.[0]?.content || '');
}

function setFixture_ACU(overrides: Record<string, any> = {}): void {
  const oldRow = row_ACU('old', 1, 'old sparse summary');
  const denseRow = row_ACU('dense', 2, 'dense summary');
  const recentRow = row_ACU('recent', 3, 'recent fixed summary');
  h.rows = [oldRow, denseRow, recentRow];
  h.chunks = [
    chunk_ACU(oldRow, 'ancient secret relic under bridge', [0, 1]),
    chunk_ACU(denseRow, 'unrelated dense vector row', [1, 0]),
    chunk_ACU(recentRow, 'secret relic but recent row must be fixed only', [0, 1]),
  ];
  h.config = defaultConfig_ACU(overrides);
}


describe('processSummaryVectorIndexBeforeGeneration_ACU hybrid retrieval', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetSummaryVectorIndexRuntimeDedupeState_ACU();
    h.chat = [{ is_user: true, mes: 'latest user' } as any];
    h.entries = [];
    h.callAI.mockResolvedValue('<keywords>secret relic</keywords>');
    h.createEmbeddings.mockResolvedValue([{ index: 0, embedding: [1, 0] }]);
    h.createEntries.mockResolvedValue(undefined);
    h.setEntries.mockResolvedValue(undefined);
    h.enqueueFlush.mockResolvedValue({ queued: true, scopeKey: 'scope', debounceUntil: Date.now() });
    h.mirrorStatus = 'ok';
    h.mirrorStale = false;
    h.mirrorConflict = false;
    h.hasLegacy = false;
    h.restoreFullIndex.mockReset().mockResolvedValue(false);
    h.rebuild.mockResolvedValue({ success: true, skipped: false, indexedRowCount: 1, skippedRowCount: 0, chunkCount: 1, errors: [] });
    vi.stubGlobal('fetch', vi.fn());
    setFixture_ACU();
    h.summaryTable = { summaryKey: 'summary-source', table: {} };
    h.preparedRows = h.rows.map((row: any) => ({
      rowKey: row.rowKey,
      rowId: row.rowId,
      rowOrder: row.rowOrder,
      timeSpan: row.timeSpan,
      location: row.location,
      summary: row.summary,
      indexCode: row.indexCode,
      chronicleText: '',
    }));
  });

  it.each(['standalone', 'plot_task'])('本地召回 %s 生效时即使交火已配置也不调用外部服务', async mode => {
    const settings = h.settings as any;
    settings.decisionRecallSettings = { enabled: true, engine: 'local', mode, replacePlotRecallTasks: true };
    try {
      const result = await processSummaryVectorIndexBeforeGeneration_ACU({ userInput: 'find secret relic' });
      expect(result.skipped).toBe(true);
      for (const request of [h.callAI, h.createEmbeddings, h.rebuild, h.enqueueFlush, fetch]) {
        expect(request).not.toHaveBeenCalled();
      }
    } finally {
      delete settings.decisionRecallSettings;
    }
  });

  it('hybrid 开启时 BM25 能补足 dense 阈值过滤掉的候选', async () => {
    h.config.summaryIndexMinScore = 0.95;
    h.config.summaryIndexRecentFixedInjectCount = 0;

    const result = await processSummaryVectorIndexBeforeGeneration_ACU({ userInput: 'find secret relic', source: 'hybrid-bm25' });

    expect(result.success).toBe(true);
    expect(result.denseCandidateCount).toBe(1);
    expect(result.sparseCandidateCount).toBeGreaterThanOrEqual(1);
    expect(result.fusionCandidateCount).toBeGreaterThanOrEqual(2);
    const content = createdContent_ACU();
    expect(content).toContain('old sparse summary');
    expect(content).toContain('dense summary');
  });

  it('读取向量镜像 pack 的耗时与读取数计入性能诊断（开启诊断时）', async () => {
    h.settings.performanceDiagnosticsEnabled = true;
    try {
      const second = row_ACU('second', 2, 'second row');
      h.rows = [h.rows[0], second];
      h.chunks = [h.chunks[0]];

      await processSummaryVectorIndexBeforeGeneration_ACU({ userInput: 'secret relic', source: 'perf-span' });

      const span = getRecentRuntimePerformanceSpans_ACU().filter((item) => item.name === 'vector-mirror-pack-load').pop();
      expect(span?.metrics).toMatchObject({ packCount: 2, packMissingCount: 1, packCacheHitCount: 0 });
    } finally {
      h.settings.performanceDiagnosticsEnabled = false;
    }
  });

  it('部分 pack/chunk 缺失时触发 repair，repair 未恢复前 fail-closed', async () => {
    const second = row_ACU('second', 2, 'second row');
    h.rows = [h.rows[0], second];
    h.chunks = [h.chunks[0]];
    h.preparedRows = h.rows.map((row: any) => ({
      rowKey: row.rowKey,
      rowId: row.rowId,
      rowOrder: row.rowOrder,
      timeSpan: row.timeSpan,
      location: row.location,
      summary: row.summary,
      indexCode: row.indexCode,
      chronicleText: '',
      vectorSourceHash: `hash-${row.rowId}`,
      vectorSourceText: row.summary,
    }));

    const result = await processSummaryVectorIndexBeforeGeneration_ACU({ userInput: 'secret relic', source: 'partial-pack' });

    expect(h.rebuild).toHaveBeenCalledWith({ reason: 'rebuild_repair' });
    expect(result).toMatchObject({ success: false, skipped: true, reason: 'mirror_pack_incomplete' });
    expect(h.createEntries).not.toHaveBeenCalled();
  });

  it('实时 vectorSourceHash 与 pack 不一致时触发 repair 且不使用旧 dense/BM25 内容', async () => {
    h.config.summaryIndexMinScore = 0.95;
    h.preparedRows = h.preparedRows.map((row: any) => ({
      ...row,
      vectorSourceHash: `updated-${row.rowId}`,
      vectorSourceText: `updated ${row.summary}`,
    }));

    const result = await processSummaryVectorIndexBeforeGeneration_ACU({ userInput: 'find secret relic', source: 'content-hash-mismatch' });

    expect(h.rebuild).toHaveBeenCalledWith({ reason: 'rebuild_repair' });
    expect(result.success).toBe(false);
    expect(createdContent_ACU()).not.toContain('dense summary');
  });

  it('hybrid 关闭时保持纯 dense 路径，不注入 BM25-only 候选', async () => {
    h.config.summaryIndexHybridRetrievalEnabled = false;
    h.config.summaryIndexMinScore = 0.95;

    const result = await processSummaryVectorIndexBeforeGeneration_ACU({ userInput: 'find secret relic', source: 'dense-only' });

    expect(result.success).toBe(true);
    expect(result.sparseCandidateCount).toBe(0);
    expect(result.fusionCandidateCount).toBe(1);
    const content = createdContent_ACU();
    expect(content).not.toContain('old sparse summary');
    expect(content).toContain('dense summary');
  });

  it('dense 为空但 BM25 命中时不跳过并正常注入', async () => {
    h.chunks = h.chunks.map((chunk: any) => ({ ...chunk, vector: [0, 1] }));
    h.config.summaryIndexMinScore = 0.95;

    const result = await processSummaryVectorIndexBeforeGeneration_ACU({ userInput: 'secret relic', source: 'sparse-only' });

    expect(result.success).toBe(true);
    expect(result.denseCandidateCount).toBe(0);
    expect(result.sparseCandidateCount).toBeGreaterThanOrEqual(1);
    expect(createdContent_ACU()).toContain('old sparse summary');
  });

  it('最近固定行不参与候选池，但最终合并进覆盖内容', async () => {
    h.config.summaryIndexRecentFixedInjectCount = 1;
    h.config.topK = 1;
    h.chunks = [
      h.chunks[0],
      { ...h.chunks[1], text: 'plain dense vector row', vector: [0, 1] },
      h.chunks[2],
    ];

    const result = await processSummaryVectorIndexBeforeGeneration_ACU({ userInput: 'secret relic', source: 'recent-fixed' });

    expect(result.success).toBe(true);
    expect(result.injectedCount).toBe(2);
    const content = createdContent_ACU();
    expect(content).toContain('old sparse summary');
    expect(content).toContain('recent fixed summary');
  });

  it('实时纪要表纯新增行时同样判定索引过期，不使用缺行的旧索引', async () => {
    h.summaryTable = { summaryKey: 'summary-source', table: {} };
    h.preparedRows = [
      ...h.rows.map((row: any) => ({ rowKey: row.rowKey, rowId: row.rowId })),
      { rowKey: 'new-row', rowId: 'new-row', sourceFingerprint: 'new-row-fingerprint' },
    ];

    const result = await processSummaryVectorIndexBeforeGeneration_ACU({ userInput: 'secret relic', source: 'stale-runtime-added-row' });

    expect(result.success).toBe(true);
    expect(h.enqueueFlush).toHaveBeenCalledWith(expect.objectContaining({
      sourceTableKey: 'summary-source',
      reason: 'runtime_stale_intersection',
    }));
    expect(createdContent_ACU()).not.toContain('new-row');
  });

  it('实时纪要表与索引不一致时交由 UI 走立即构建入口，不再绕过普通重建链路入队', async () => {
    h.summaryTable = { summaryKey: 'summary-source', table: {} };
    h.preparedRows = [
      { rowKey: 'dense', rowId: 'dense', sourceFingerprint: 'changed-dense' },
      { rowKey: 'recent', rowId: 'recent', sourceFingerprint: 'changed-recent' },
    ];

    const result = await processSummaryVectorIndexBeforeGeneration_ACU({ userInput: 'secret relic', source: 'stale-runtime' });

    expect(result.success).toBe(true);
    expect(h.enqueueFlush).toHaveBeenCalledWith(expect.objectContaining({ reason: 'runtime_stale_intersection' }));
    expect(createdContent_ACU()).not.toContain('old sparse summary');
  });

  it('rowId 集合相同但正文变化时复用向量并注入当前表显示文本', async () => {
    h.rows = h.rows.map((row: any) => ({ ...row, sourceFingerprint: `fp-${row.rowKey}` }));
    h.summaryTable = { summaryKey: 'summary-source', table: {} };
    h.preparedRows = h.rows.map((row: any) => ({
      rowKey: row.rowKey,
      rowId: row.rowId,
      rowOrder: row.rowOrder,
      timeSpan: row.timeSpan,
      location: row.location,
      summary: row.rowKey === 'dense' ? 'dense summary edited' : row.summary,
      indexCode: row.indexCode,
      chronicleText: '',
      sourceFingerprint: row.rowKey === 'dense' ? 'fp-dense-edited' : row.sourceFingerprint,
    }));

    const result = await processSummaryVectorIndexBeforeGeneration_ACU({ userInput: 'secret relic', source: 'fingerprint-mismatch' });

    expect(result).toMatchObject({ success: true });
    expect(createdContent_ACU()).toContain('dense summary edited');
  });

  it('rowKey 集合与内容指纹全部一致时对账通过，正常召回注入', async () => {
    h.rows = h.rows.map((row: any) => ({ ...row, sourceFingerprint: `fp-${row.rowKey}` }));
    h.summaryTable = { summaryKey: 'summary-source', table: {} };
    h.preparedRows = h.rows.map((row: any) => ({
      rowKey: row.rowKey,
      rowId: row.rowId,
      rowOrder: row.rowOrder,
      timeSpan: row.timeSpan,
      location: row.location,
      summary: row.summary,
      indexCode: row.indexCode,
      sourceFingerprint: row.sourceFingerprint,
    }));

    const result = await processSummaryVectorIndexBeforeGeneration_ACU({ userInput: 'find secret relic', source: 'fingerprint-match' });

    expect(result).toMatchObject({ success: true });
    expect(createdContent_ACU()).toContain('dense summary');
  });

  it('P3：同一次发送经两个钩子（source 不同）触发时，8s 窗口内第二次被去重', async () => {
    const first = await processSummaryVectorIndexBeforeGeneration_ACU({ userInput: 'find secret relic', source: 'tavernhelper' });
    expect(first.success).toBe(true);
    expect(first.skipped).not.toBe(true);
    const callsAfterFirst = h.createEmbeddings.mock.calls.length;

    const second = await processSummaryVectorIndexBeforeGeneration_ACU({ userInput: 'find secret relic', source: 'generation_after_commands' });
    expect(second).toMatchObject({ success: true, skipped: true, reason: 'deduped' });
    // 完整链路（embedding 请求）没有第二次执行。
    expect(h.createEmbeddings.mock.calls.length).toBe(callsAfterFirst);
  });

  it('rerank 失败时回退到原候选排序并继续写入世界书，结果标明 rerank 未应用', async () => {
    h.config.rerankEndpoint = 'https://rerank.test';
    h.config.rerankModel = 'rerank-model';
    h.config.topK = 2;
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('rerank down'); }));

    const result = await processSummaryVectorIndexBeforeGeneration_ACU({ userInput: 'secret relic', source: 'rerank-fallback' });

    expect(result.success).toBe(true);
    expect(result.rerankStatus).toBe('failed');
    expect(result.rerankError).toContain('rerank down');
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(createdContent_ACU()).toContain('old sparse summary');
  });

  it('rerank 空评分回退走 warn（含 endpoint/model），异常回退仍走 error（257 不动）', async () => {
    const utils = await import('../../../src/shared/utils');
    const logWarn = utils.logWarn_ACU as unknown as ReturnType<typeof vi.fn>;
    const logError = utils.logError_ACU as unknown as ReturnType<typeof vi.fn>;

    h.config.rerankEndpoint = 'https://rerank.test';
    h.config.rerankModel = 'rerank-model';
    // 镜像路径带 skipped_within_topk：默认 topK=10 会跳过 rerank，测试需压低 topK 才能跑到空评分支。
    h.config.topK = 2;
    // 网关 V1-f 覆盖度守卫要求条数对齐：返回与 documents 等长、但 index 全越界的评分，
    // 才能穿透到 runtime 空评分支（empty_response），条数不足会先抛错走 failed 分支。
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
      const sent = JSON.parse(String(init.body));
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ results: sent.documents.map((_: string, index: number) => ({ index: 1000 + index, relevance_score: 0.9 })) }),
      };
    }));

    const emptyResult = await processSummaryVectorIndexBeforeGeneration_ACU({ userInput: 'secret relic empty', source: 'rerank-empty' });

    expect(emptyResult.success).toBe(true);
    expect(emptyResult.rerankStatus).toBe('empty_response');
    expect(logWarn).toHaveBeenCalledWith(expect.stringContaining('没有任何可用的评分'));
    expect(logWarn).toHaveBeenCalledWith(expect.stringContaining('https://rerank.test'));
    const errorTextsOnEmpty = logError.mock.calls.map(args => String(args[0] ?? '')).join('\n');
    expect(errorTextsOnEmpty).not.toContain('没有任何可用的评分');

    logWarn.mockClear();
    logError.mockClear();
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('rerank down'); }));

    const failedResult = await processSummaryVectorIndexBeforeGeneration_ACU({ userInput: 'secret relic down', source: 'rerank-failed-level' });

    expect(failedResult.rerankStatus).toBe('failed');
    expect(logError).toHaveBeenCalledWith(expect.stringContaining('Rerank 调用失败'));
    const warnTextsOnFailed = logWarn.mock.calls.map(args => String(args[0] ?? '')).join('\n');
    expect(warnTextsOnFailed).not.toContain('Rerank 调用失败');
  });

  it('rerank 请求只带 Content-Type 与 Authorization，不夹带宿主请求头（否则跨域预检被拦、宿主 CSRF 令牌泄露、rerank 静默失效）', async () => {
    h.config.rerankEndpoint = 'https://rerank.test/v1/rerank';
    h.config.rerankModel = 'rerank-model';
    h.config.rerankApiKey = 'sk-rerank';
    h.config.topK = 1;
    // 本库网关带 V1-f 覆盖度守卫（部分打分即抛错回退），mock 按请求 documents 逐条回填评分。
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      const sent = JSON.parse(String(init.body));
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ results: sent.documents.map((_: string, index: number) => ({ index, relevance_score: 0.9 - index * 0.1 })) }),
      };
    });
    vi.stubGlobal('fetch', fetchMock);

    const result = await processSummaryVectorIndexBeforeGeneration_ACU({ userInput: 'secret relic', source: 'rerank-headers' });

    expect(result.success).toBe(true);
    expect(result.rerankStatus).toBe('applied');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://rerank.test/v1/rerank');
    const headers = init.headers as Record<string, string>;
    expect(headers).toEqual({ 'Content-Type': 'application/json', Authorization: 'Bearer sk-rerank' });
    expect(Object.keys(headers).some(key => /csrf/i.test(key))).toBe(false);
  });

  it('候选行不多于 topK 时跳过 rerank，不发请求（rerank 改变不了谁进目录）', async () => {
    h.config.rerankEndpoint = 'https://rerank.test';
    h.config.rerankModel = 'rerank-model';
    h.config.topK = 10;
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const result = await processSummaryVectorIndexBeforeGeneration_ACU({ userInput: 'find secret relic', source: 'rerank-skip' });

    expect(result.success).toBe(true);
    expect(result.rerankStatus).toBe('skipped_within_topk');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(createdContent_ACU()).toContain('dense summary');
  });

  it('rerank 的 document 用实时纪要表的"概览 + 纪要正文"而不是 chunk 文本，且按行去重', async () => {
    h.config.rerankEndpoint = 'https://rerank.test';
    h.config.rerankModel = 'rerank-model';
    h.config.topK = 1;
    h.config.rerankBatchSize = 300;
    // 同一行两个 chunk 都命中：rerank 只应为该行发一条 document。
    h.chunks = [
      ...h.chunks,
      { ...chunk_ACU(h.rows[0], 'secret relic second chunk of old row', [1, 0]), chunkId: 'chunk-old-2', textHash: 'hash-old-2' },
    ];
    h.summaryTable = { summaryKey: 'summary-source', table: {} };
    h.preparedRows = h.rows.map((row: any) => ({
      rowKey: row.rowKey,
      rowId: row.rowId,
      summary: row.summary,
      chronicleText: `【正文】${row.rowKey} 的三百字纪要正文`,
    }));
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ results: body.documents.map((_doc: string, index: number) => ({ index, relevance_score: 1 - index * 0.1 })) }),
      };
    });
    vi.stubGlobal('fetch', fetchMock);

    const result = await processSummaryVectorIndexBeforeGeneration_ACU({ userInput: 'find secret relic', source: 'rerank-doc' });

    expect(result.rerankStatus).toBe('applied');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const body = JSON.parse(String((fetchMock.mock.calls[0] as any)[1].body));
    const documents: string[] = body.documents;
    expect(documents.length).toBe(result.rerankDocumentCount);
    expect(new Set(documents).size).toBe(documents.length);
    documents.forEach((doc) => {
      expect(doc).toContain('【正文】');
      expect(doc).not.toContain('second chunk');
    });
  });

  it('候选超过每批条数时分批并行请求并按全局 index 合并分数', async () => {
    h.config.rerankEndpoint = 'https://rerank.test';
    h.config.rerankModel = 'rerank-model';
    h.config.rerankBatchSize = 10;
    h.config.topK = 5;
    h.config.summaryIndexCandidateLimit = 50;
    h.config.summaryIndexBm25CandidateLimit = 50;
    h.config.summaryIndexMinScore = 0;
    const rows = Array.from({ length: 25 }, (_, index) => row_ACU(`row-${index}`, index + 1, `summary ${index}`));
    h.rows = rows;
    h.chunks = rows.map((row, index) => chunk_ACU(row, `relic candidate ${index}`, [1, 0]));
    h.preparedRows = rows.map((row) => ({
      rowKey: row.rowKey,
      rowId: row.rowId,
      rowOrder: row.rowOrder,
      summary: row.summary,
      chronicleText: '',
    }));
    // 分数与全局 index 反向：只有跨批合并正确时，最后一批的行才会成为 top。
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ results: body.documents.map((doc: string, index: number) => ({ index, relevance_score: Number(doc.match(/(\d+)$/)?.[1] || 0) })) }),
      };
    });
    vi.stubGlobal('fetch', fetchMock);

    const result = await processSummaryVectorIndexBeforeGeneration_ACU({ userInput: 'relic candidate', source: 'rerank-batches' });

    expect(result.rerankStatus).toBe('applied');
    expect(result.rerankDocumentCount).toBe(25);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    const batchSizes = fetchMock.mock.calls.map((call: any) => JSON.parse(String(call[1].body)).documents.length);
    expect(batchSizes).toEqual([10, 10, 5]);
    const content = createdContent_ACU();
    expect(content).toContain('summary 24');
    expect(content).toContain('summary 20');
    expect(content).not.toContain('| summary 0 |');
  });

  it('关闭 AI 补充关键词后不调用关键词 AI，query 只用用户输入', async () => {
    h.config.keywordPromptGroup = [{ role: 'user', content: '$USER_INPUT' }];
    h.config.keywordGenerationEnabled = false;

    const result = await processSummaryVectorIndexBeforeGeneration_ACU({ userInput: 'find secret relic', source: 'keyword-off' });

    expect(result.success).toBe(true);
    expect(result.keywordCount).toBe(0);
    expect(result.keywordGenerationEnabled).toBe(false);
    expect(h.callAI).not.toHaveBeenCalled();
    expect(h.createEmbeddings).toHaveBeenCalledWith(expect.objectContaining({ input: ['find secret relic'] }));
  });

  it('关键词开关缺省视为关闭（TT 保守默认，以前没有这次 AI 调用）', async () => {
    h.config.keywordPromptGroup = [{ role: 'user', content: '$USER_INPUT' }];
    delete h.config.keywordGenerationEnabled;

    const result = await processSummaryVectorIndexBeforeGeneration_ACU({ userInput: 'find secret relic', source: 'keyword-default' });

    expect(result.keywordGenerationEnabled).toBe(false);
    expect(h.callAI).not.toHaveBeenCalled();
    expect(result.keywordCount).toBe(0);
  });

  it('未配置 rerank 时不发请求，结果标明 not_configured', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const result = await processSummaryVectorIndexBeforeGeneration_ACU({ userInput: 'secret relic', source: 'rerank-off' });

    expect(result.success).toBe(true);
    expect(result.rerankStatus).toBe('not_configured');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('T2：chunk 向量维度与 query 不一致时 cosine 返回 0，混维 chunk 不进入 dense 候选', async () => {
    // query 向量为 2 维（beforeEach: embedding [1, 0]），将 denseRow 的 chunk 改成 3 维。
    // 改动前 cosineSimilarity_ACU 会 Math.min 截断后照常打分；改动后维度不一致直接返回 0，
    // 被 summaryIndexMinScore=0.95 过滤，dense 候选只剩维度一致的 chunk。
    h.chunks = h.chunks.map((chunk: any) =>
      chunk.rowKey === 'dense' ? { ...chunk, vector: [1, 0, 0.5] } : chunk,
    );
    h.config.summaryIndexMinScore = 0.95;

    const result = await processSummaryVectorIndexBeforeGeneration_ACU({ userInput: 'secret relic', source: 'mixed-dimension' });

    expect(result.success).toBe(true);
    // 混维 chunk 被剔除：dense 候选不包含该行。
    // （维度一致的 oldRow [0,1] 与 query [1,0] 正交，得分 0 也被 minScore 过滤，故 dense=0）
    expect(result.denseCandidateCount).toBe(0);
    expect(result.sparseCandidateCount).toBeGreaterThanOrEqual(1);
    const content = createdContent_ACU();
    // 混维 denseRow 不进入内容（余弦 0），BM25 命中的 oldRow 兜底注入。
    expect(content).toContain('old sparse summary');
    expect(content).not.toContain('dense summary');
  });


  it('T5（移植上游 2adf068b）：query embedding 抛异常时召回失败，不再降级只注入最近固定行，也不写世界书', async () => {
    h.config.summaryIndexRecentFixedInjectCount = 1;
    h.createEmbeddings.mockRejectedValueOnce(new Error('Embedding 请求失败 403: insufficient balance'));

    const result = await processSummaryVectorIndexBeforeGeneration_ACU({ userInput: 'find secret relic', source: 't5-fail' });

    expect(result).toMatchObject({ success: false, reason: 'query_embedding_failed' });
    expect(result.skipped).not.toBe(true);
    expect(h.createEntries).not.toHaveBeenCalled();
  });

  it('召回失败后放掉 8 秒去重：马上重发同一句会重新召回，而不是被当成「已召回过」直接放行', async () => {
    h.createEmbeddings.mockRejectedValueOnce(new Error('Embedding 请求失败 401'));
    const failed = await processSummaryVectorIndexBeforeGeneration_ACU({ userInput: 'find secret relic', source: 'dedupe-1' });
    expect(failed).toMatchObject({ success: false, reason: 'query_embedding_failed' });

    const retried = await processSummaryVectorIndexBeforeGeneration_ACU({ userInput: 'find secret relic', source: 'dedupe-2' });
    expect(retried.reason).not.toBe('deduped');
    expect(retried.success).toBe(true);
  });

  it('长消息被向量模型拒绝（输入过长）：截短查询重试一次后照常召回', async () => {
    const longInput = `find secret relic ${'很长的正文'.repeat(200)}`;
    h.createEmbeddings.mockRejectedValueOnce(new Error('Embedding 请求失败 400: input too long'));

    const result = await processSummaryVectorIndexBeforeGeneration_ACU({ userInput: longInput, source: 'long-input' });

    expect(result.success).toBe(true);
    const retryInput = h.createEmbeddings.mock.calls.at(-1)[0].input[0];
    expect(retryInput.length).toBeLessThan(longInput.length);
  });

  it('用户输入不长、AI 关键词把查询撑过上限被拒：重试时真的截短（不与首次相同），照常召回', async () => {
    h.config.keywordGenerationEnabled = true;
    h.config.keywordPromptGroup = [{ role: 'user', content: '$USER_INPUT' }];
    const longKeyword = '很长的关键词'.repeat(80);
    h.callAI.mockResolvedValue(`<keywords>secret relic，${longKeyword}</keywords>`);
    h.createEmbeddings.mockRejectedValueOnce(new Error('Embedding 请求失败 400: input too long'));

    const result = await processSummaryVectorIndexBeforeGeneration_ACU({ userInput: 'find secret relic', source: 'long-keywords' });

    expect(result.success).toBe(true);
    const calls = h.createEmbeddings.mock.calls.map((call: any) => call[0].input[0]);
    const firstInput = calls.at(-2);
    const retryInput = calls.at(-1);
    expect(firstInput).toContain(longKeyword);
    expect(retryInput).not.toBe(firstInput);
    expect(retryInput.length).toBeLessThanOrEqual(300);
    expect(retryInput.startsWith('find secret relic')).toBe(true);
  });

  it('T5：query embedding 返回空向量同样判召回失败（非跳过）', async () => {
    h.config.summaryIndexRecentFixedInjectCount = 1;
    h.createEmbeddings.mockResolvedValueOnce([{ index: 0, embedding: [] }]);

    const result = await processSummaryVectorIndexBeforeGeneration_ACU({ userInput: 'find secret relic', source: 't5-empty-vector' });

    expect(result).toMatchObject({ success: false, reason: 'empty_query_embedding' });
    expect(result.skipped).not.toBe(true);
    expect(h.createEntries).not.toHaveBeenCalled();
  });

  it('召回途中这次发送已失效（停止生成或切走聊天）：迟到的结果不写世界书（移植上游 2adf068b）', async () => {
    let active = true;
    h.createEmbeddings.mockImplementationOnce(async () => {
      active = false;
      return [{ index: 0, embedding: [1, 0] }];
    });

    const result = await processSummaryVectorIndexBeforeGeneration_ACU({
      userInput: 'find secret relic', source: 'lease-test', isActive: () => active,
    });

    expect(result).toMatchObject({ success: false, skipped: true, reason: 'send_cancelled' });
    expect(h.createEntries).not.toHaveBeenCalled();
    expect(h.setEntries).not.toHaveBeenCalled();
  });

});

describe('processSummaryVectorIndexBeforeGeneration_ACU mirror protocol recovery', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetSummaryVectorIndexRuntimeDedupeState_ACU();
    h.chat = [{ is_user: false, mes: 'assistant' } as any];
    h.rows = [row_ACU('r1', 1, 'summary')];
    h.chunks = [chunk_ACU(h.rows[0], 'secret relic', [1, 0])];
    h.config = defaultConfig_ACU();
    h.enqueueFlush.mockResolvedValue({ queued: true, scopeKey: 'scope', debounceUntil: Date.now() });
    h.mirrorStatus = 'ok';
    h.mirrorStale = false;
    h.mirrorConflict = false;
    h.hasLegacy = false;
    h.restoreFullIndex.mockReset().mockResolvedValue(false);
    h.rebuild.mockResolvedValue({ success: true, skipped: false, indexedRowCount: 1, skippedRowCount: 0, chunkCount: 1, errors: [] });
    h.summaryTable = { summaryKey: 'summary-source', table: {} };
    h.preparedRows = [{ rowKey: 'r1', rowId: 'r1', rowOrder: 1, summary: 'summary', chronicleText: '' }];
    h.createEmbeddings.mockResolvedValue([{ index: 0, embedding: [1, 0] }]);
    h.createEntries.mockResolvedValue(undefined);
  });

  it('纪要行数不到门槛跳过时回填完整纪要索引，而不是留着旧正文（issue #3）', async () => {
    h.config = defaultConfig_ACU({ summaryIndexKeywordMinRows: 200 });
    let active = true;
    const result = await processSummaryVectorIndexBeforeGeneration_ACU({ userInput: 'below-min', source: 'min-rows-test', isActive: () => active });
    expect(result).toMatchObject({ success: false, skipped: true, reason: 'below_min_rows' });
    expect(h.restoreFullIndex).toHaveBeenCalledTimes(1);
    const isActive = h.restoreFullIndex.mock.calls[0][0];
    expect(isActive()).toBe(true);
    active = false;
    expect(isActive()).toBe(false);
    expect(h.createEntries).not.toHaveBeenCalled();
  });

  it('镜像缺失跳过时同样回填；召回成功与去重时不回填', async () => {
    h.mirrorStatus = 'no_mirror';
    await processSummaryVectorIndexBeforeGeneration_ACU({ userInput: 'no-mirror', source: 'no-mirror-test' });
    expect(h.restoreFullIndex).toHaveBeenCalledTimes(1);

    h.restoreFullIndex.mockClear();
    h.mirrorStatus = 'ok';
    const ok = await processSummaryVectorIndexBeforeGeneration_ACU({ userInput: 'recall-ok', source: 'a' });
    expect(ok.success).toBe(true);
    const deduped = await processSummaryVectorIndexBeforeGeneration_ACU({ userInput: 'recall-ok', source: 'b' });
    expect(deduped).toMatchObject({ skipped: true, reason: 'deduped' });
    expect(h.restoreFullIndex).not.toHaveBeenCalled();
  });

  it('回填失败只记 warn，不影响这次发送', async () => {
    h.config = defaultConfig_ACU({ summaryIndexKeywordMinRows: 200 });
    h.restoreFullIndex.mockRejectedValue(new Error('lorebook busy'));
    const result = await processSummaryVectorIndexBeforeGeneration_ACU({ userInput: 'restore-fails', source: 'restore-fail-test' });
    expect(result).toMatchObject({ skipped: true, reason: 'below_min_rows' });
  });

  it('发送内容为空时：纪要不到门槛才回填，过了门槛保留上一轮交火结果', async () => {
    h.config = defaultConfig_ACU({ summaryIndexKeywordMinRows: 200 });
    const below = await processSummaryVectorIndexBeforeGeneration_ACU({ userInput: '', source: 'empty-below' });
    expect(below).toMatchObject({ skipped: true, reason: 'empty_user_input' });
    expect(h.restoreFullIndex).toHaveBeenCalledTimes(1);

    h.restoreFullIndex.mockClear();
    h.config = defaultConfig_ACU({ summaryIndexKeywordMinRows: 1 });
    const above = await processSummaryVectorIndexBeforeGeneration_ACU({ userInput: '', source: 'empty-above' });
    expect(above).toMatchObject({ skipped: true, reason: 'empty_user_input' });
    expect(h.restoreFullIndex).not.toHaveBeenCalled();
  });

  it('回填判定：已过门槛才会出现的「没检索到 / 没选上」不回填，结构性跳过照常回填', () => {
    const above = () => false;
    const below = () => true;
    expect(shouldRestoreFullSummaryIndexAfterSkip_ACU('no_candidates', below)).toBe(false);
    expect(shouldRestoreFullSummaryIndexAfterSkip_ACU('no_selected_rows', below)).toBe(false);
    expect(shouldRestoreFullSummaryIndexAfterSkip_ACU('deduped', below)).toBe(false);
    expect(shouldRestoreFullSummaryIndexAfterSkip_ACU('send_cancelled', below)).toBe(false);
    expect(shouldRestoreFullSummaryIndexAfterSkip_ACU('summary_vector_index_disabled', below)).toBe(false);
    expect(shouldRestoreFullSummaryIndexAfterSkip_ACU('empty_user_input', above)).toBe(false);
    expect(shouldRestoreFullSummaryIndexAfterSkip_ACU('empty_user_input', below)).toBe(true);
    expect(shouldRestoreFullSummaryIndexAfterSkip_ACU('below_min_rows', above)).toBe(true);
    expect(shouldRestoreFullSummaryIndexAfterSkip_ACU('no_mirror', above)).toBe(true);
    expect(shouldRestoreFullSummaryIndexAfterSkip_ACU('invalid_config', above)).toBe(true);
  });

  it('no_mirror 且存在 legacy 字段时要求确认重建', async () => {
    h.mirrorStatus = 'no_mirror';
    h.hasLegacy = true;
    const result = await processSummaryVectorIndexBeforeGeneration_ACU({ userInput: 'recover-legacy', source: 'legacy-test' });
    expect(result).toMatchObject({ success: false, skipped: true, reason: 'legacy_vector_scheme_rebuild_required' });
    expect(h.rebuild).not.toHaveBeenCalled();
  });

  it('embedding 身份变化时确认前不召回', async () => {
    h.mirrorStatus = 'embedding_identity_changed';
    const result = await processSummaryVectorIndexBeforeGeneration_ACU({ userInput: 'recover-identity', source: 'identity-test' });
    expect(result).toMatchObject({ success: false, skipped: true, reason: 'embedding_identity_changed_rebuild_required' });
  });

  it('chainConflict 时自动 rebuild_repair', async () => {
    h.mirrorConflict = true;
    await processSummaryVectorIndexBeforeGeneration_ACU({ userInput: 'recover-conflict', source: 'conflict-test' });
    expect(h.rebuild).toHaveBeenCalledWith({ reason: 'rebuild_repair' });
  });

  it('checkpoint_mismatch 时自动 rebuild_repair', async () => {
    h.mirrorStatus = 'checkpoint_mismatch';
    await processSummaryVectorIndexBeforeGeneration_ACU({ userInput: 'recover-mismatch', source: 'mismatch-test' });
    expect(h.rebuild).toHaveBeenCalledWith({ reason: 'rebuild_repair' });
  });
});
