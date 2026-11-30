
// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  const chatKey = 'chat-a';
  const isolationKey = 'iso-a';
  const tables = { summary: { name: '纪要表' } } as any;
  const chat = [{ is_user: false, mesId: 'm-1' }] as any[];
  return {
    chatKey,
    isolationKey,
    tables,
    chat,
    registry: [] as any[],
    reads: vi.fn(),
    finalize: vi.fn(),
    abort: vi.fn(),
    deleteExternal: vi.fn(),
    isLegacyManifest: vi.fn(),
    save: vi.fn(),
    saveStrict: vi.fn(),
    embeddings: vi.fn(),
    loadChunksFromManifest: vi.fn(),
  };
});

vi.mock('../../../src/service/runtime/state-manager', () => ({
  currentChatFileIdentifier_ACU: h.chatKey,
  getCurrentIsolationKey_ACU: () => h.isolationKey,
  get currentJsonTableData_ACU() { return h.tables; },
  settings_ACU: { dataIsolationEnabled: false, dataIsolationCode: '' },
}));
vi.mock('../../../src/shared/utils', () => ({ isSummaryOrOutlineTable_ACU: () => true, pickSummarySheetKeyByPriority_ACU: (keys: string[]) => keys[0] ?? null, logDebug_ACU: vi.fn(), logError_ACU: vi.fn(), logWarn_ACU: vi.fn(), hashUserInput_ACU: vi.fn(), cloneScopedConfigData_ACU: (v: any, f: any = null) => (v === undefined ? f : JSON.parse(JSON.stringify(v))) }));
vi.mock('../../../src/shared/template-preset-utils', () => ({ getCurrentCharacterCardName_ACU: () => 'char' }));

vi.mock('../../../src/service/chat/chat-service', () => ({
  getChatArray_ACU: () => h.chat,
}));

vi.mock('../../../src/data/gateways/chat-gateway', () => ({
  getChatArray_ACU: () => h.chat,
  saveChatToHost_ACU: (...args: any[]) => h.save(...args),
  saveChatToHostStrict_ACU: (...args: any[]) => h.saveStrict(...args),
}));

vi.mock('../../../src/data/storage/vector-index-st-files-storage', () => ({
  buildVectorIndexSingleSnapshotFilePath_ACU: (p: any) => p.chatName ? `named-${p.sourceTableKey}` : `unnamed-${p.sourceTableKey}`,
  buildLegacyVectorIndexSingleSnapshotFilePath_ACU: (p: any) => `legacy-${p.sourceTableKey}`,
  buildVectorIndexSingleSnapshotV2ScopeToken_ACU: (p: any) => `scope-${p.chatKey}-${p.isolationKey}-${p.sourceTableKey}`,
  buildVectorIndexSingleSnapshotV2FilePath_ACU: (...args: any[]) => `v2-${args[0]?.indexId}`,
  loadVectorIndexRegistry_ACU: async () => ({ files: h.registry }),
  readVectorIndexJsonFile_ACU: (...args: any[]) => h.reads(...args),
}));

vi.mock('../../../src/service/vector/summary-vector-index-storage-service', () => ({
  validateSingleFileSnapshotIdentity_ACU: () => undefined,
  persistSummaryVectorIndexSnapshot_ACU: async (options: any) => {
    const indexId = options.previousManifest?.indexId ? `idx-${Number(options.previousManifest.indexId.replace(/\D/g, '') || 0) + 1}` : 'idx-1';
    const manifest = {
      indexId,
      schema: 'single_file_snapshot',
      status: 'ready',
      chatKey: options.chatKey,
      isolationKey: options.isolationKey,
      sourceTableKey: options.sourceTableKey,
      sourceTableName: options.sourceTableName,
      snapshotMessageId: options.snapshotMessageId,
      indexedAt: options.indexedAt,
      rowCount: options.rows.length,
      chunkCount: options.chunks.length,
      skippedRowCount: options.skippedRowCount,
      embeddingModel: options.embeddingModel,
      snapshot: { revision: (options.snapshotRevision || 0) + 1 },
      storageIdentity: { revision: (options.snapshotRevision || 0) + 1 },
      files: [],
      uploadedFiles: [],
    };
    return {
      manifest,
      state: { ...manifest },
      uploadedFiles: [{ path: `v2-${indexId}`, publicationState: 'prepared' } as any],
    };
  },
  deleteSummaryVectorIndexExternal_ACU: (...args: any[]) => h.deleteExternal(...args),
  abortSummaryVectorIndexSnapshotPublication_ACU: (...args: any[]) => h.abort(...args),
  finalizeSummaryVectorIndexSnapshotPublication_ACU: (...args: any[]) => h.finalize(...args),
  isLegacySummaryVectorIndexManifest_ACU: (...args: any[]) => h.isLegacyManifest(...args),
  loadSummaryVectorIndexChunksFromManifest_ACU: (...args: any[]) => h.loadChunksFromManifest(...args),
  logSummaryVectorIndexIdentityEvent_ACU: vi.fn(),
  normalizeSummaryVectorIndexManifestForRead_ACU: (m: any) => m,
  cleanupUnreachableSummaryVectorIndexFiles_ACU: async () => ({ deletedPaths: [], failedDeletes: [] }),
}));

vi.mock('../../../src/service/vector/summary-vector-index-state-service', () => ({
  getAggregatedSummaryVectorIndexSnapshot_ACU: () => h.aggregatedSnapshot,
  getLatestSummaryVectorIndexSnapshotState_ACU: () => null,
  assignSummaryVectorIndexStateToTagData_ACU: vi.fn(),
  clearLatestSummaryVectorIndexStateForMissingExternalFiles_ACU: vi.fn(async () => ({ chatStateCleared: false })),
  clearLatestSummaryVectorIndexStateForInvalidExternalFiles_ACU: vi.fn(async () => ({ chatStateCleared: false })),
}));

vi.mock('../../../src/service/vector/remote-memory-snapshot-anchor', () => ({
  resolveRemoteMemorySnapshotAnchor_ACU: () => ({ anchor: 'm-1' }),
  persistRemoteMemorySnapshotAnchorIfNeeded_ACU: () => undefined,
}));
vi.mock('../../../src/data/gateways/vector-embedding-gateway', () => ({
  createEmbeddings_ACU: (...args: any[]) => h.embeddings(...args),
  isVectorEmbeddingError_ACU: () => false,
}));
vi.mock('../../../src/data/storage/vector-index-hot-cache', () => ({
  assertSummaryVectorFlushGenerationCurrent_ACU: () => undefined,
  SummaryVectorFlushGenerationInvalidatedError_ACU: class extends Error {},
  deleteSummaryVectorHotCacheByScope_ACU: vi.fn(),
  clearSummaryVectorFlushTasksByScope_ACU: vi.fn(),
}));
vi.mock('../../../src/service/vector/vector-memory-config', () => ({
  getEffectiveSummaryVectorIndexConfig_ACU: () => ({
    embeddingEndpoint: 'https://embedding.test',
    embeddingApiKey: 'test-key',
    embeddingModel: 'test-model',
    summaryIndexChunkSentenceCount: 1,
    summaryIndexV2WriteEnabled: true,
    archiveTriggerCount: 1,
    archiveBatchSize: 1,
    archiveMaxConcurrency: 1,
    threshold: 1,
    topK: 1,
    minScore: 0,
  }),
  validateSummaryVectorIndexConfig_ACU: () => ({ valid: true, errors: [] }),
}));
vi.mock('../../../src/service/table/table-history', () => ({
  getLatestAiMessageIndexFromChat_ACU: (chat: any[]) => chat.map((m: any, i: number) => m && !m.is_user ? i : -1).filter((i: number) => i >= 0).pop() ?? -1,
}));

import { patchIsolatedTagMetadata_ACU } from '../../../src/data/repositories/chat-message-data-repo';
import { commitVectorMetadataPatch_ACU, commitVectorMetadataPatchesBatch_ACU } from '../../../src/service/vector/summary-vector-index-chat-commit';
import { deleteCurrentSummaryVectorIndexFromChat_ACU } from '../../../src/service/vector/summary-vector-index-chat-service';
import { migrateLegacySummaryVectorIndexToContentAddressed_ACU } from '../../../src/service/vector/summary-vector-index-archive-service';

function v1Slot(): Record<string, any> {
  return {
    independentData: { sheet_0: { name: '表A', content: [['row_id', 'c1']] } },
    modifiedKeys: ['sheet_0'],
    updateGroupKeys: [],
    _acu_storage_version: 1,
    _acu_base_state: 'base',
  };
}

function validState(indexId = 'idx-1'): any {
  return {
    version: 1,
    backend: 'st-files',
    status: 'ready',
    indexId,
    snapshotMessageId: 'msg-1',
    sourceTableKey: 'summary',
    sourceTableName: '纪要表',
    indexedAt: '2025-01-01T00:00:00.000Z',
    rowCount: 1,
    chunkCount: 1,
    skippedRowCount: 0,
    rows: [{ rowKey: 'r1', rowId: 'r1', rowOrder: 0, chunkIds: ['c1'], summary: '概要', indexCode: 'i1' }],
    chunks: [{ chunkId: 'c1', rowKey: 'r1', text: 'x', vector: [0.1], sequence: 0 }],
    manifest: { indexId },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  h.registry = [];
  h.tables = { summary: { name: '纪要表' } };
  h.chat.length = 0;
  h.chat.push({ is_user: false, mesId: 'm-1' });
  h.aggregatedSnapshot = null;
  h.reads.mockReset();
  h.save.mockReset();
  h.saveStrict.mockReset();
  h.finalize.mockReset();
  h.abort.mockReset();
  h.deleteExternal.mockReset();
  h.isLegacyManifest.mockReset();
  h.embeddings.mockReset();
  h.loadChunksFromManifest.mockReset();
  h.save.mockResolvedValue(undefined);
  h.saveStrict.mockResolvedValue(undefined);
  h.finalize.mockResolvedValue(undefined);
  h.abort.mockResolvedValue(undefined);
  h.deleteExternal.mockResolvedValue(undefined);
});


describe('P4 checkpoint/清理/迁移：真实 repository 写屏障', () => {
  const mkOptions = (overrides: any = {}) => ({
    chat: h.chat,
    aggregatedSnapshot: null,
    embeddingModel: 'test-model',
    preparedRows: [],
    finalRows: [],
    finalChunks: [],
    targetMessageIndex: 0,
    snapshotMessageId: 'msg-1',
    sourceTableKey: 'summary',
    sourceTableName: '纪要表',
    indexedAt: '2025-01-01T00:00:00.000Z',
    skippedRowCount: 0,
    mode: 'append',
    isolationKey: h.isolationKey,
    tagIsolationKey: h.isolationKey,
    ...overrides,
  });

  it('2.1 checkpoint 写入 V1 槽：只改变 metadata，V1 表投影逐字段不变', async () => {
    const originalV1 = v1Slot();
    h.chat[0].TavernDB_ACU_IsolatedData = { 'iso-a': originalV1 };
    const originalProjection = JSON.parse(JSON.stringify(originalV1));
    h.embeddings.mockResolvedValue({ embeddings: [] });

    const patchResult = patchIsolatedTagMetadata_ACU(h.chat[0], h.isolationKey, {
      summaryVectorIndexState: validState('idx-checkpoint'),
      summaryVectorIndexManifest: { indexId: 'idx-checkpoint' },
    });
    expect(patchResult.changed).toBe(true);
    const tag = h.chat[0].TavernDB_ACU_IsolatedData['iso-a'];
    expect(tag.summaryVectorIndexState.manifest.indexId).toBe('idx-checkpoint');
    expect(tag.independentData).toEqual(originalProjection.independentData);
    expect(tag.modifiedKeys).toEqual(originalProjection.modifiedKeys);
    expect(tag.updateGroupKeys).toEqual(originalProjection.updateGroupKeys);
    expect(tag._acu_storage_version).toBe(1);
    expect(tag._acu_base_state).toBe('base');
  });

  it('2.2 空纪要清理 V1 槽：删除 pointer、保留 V1；save 成功后才删除外置文件', async () => {
    const originalV1 = v1Slot();
    h.chat[0].TavernDB_ACU_IsolatedData = { 'iso-a': { ...originalV1, summaryVectorIndexState: validState('idx-clear'), summaryVectorIndexManifest: { indexId: 'idx-clear' } } };
    const originalProjection = JSON.parse(JSON.stringify(originalV1));
    h.tables = { summary: { name: '纪要表', content: [['时间跨度', '地点', '概要', '编码索引']] } };

    h.aggregatedSnapshot = { layers: [], summaryVectorIndexState: null };
    const { archiveSummaryVectorIndexNow_ACU } = await import('../../../src/service/vector/summary-vector-index-archive-service');
    await archiveSummaryVectorIndexNow_ACU({ isolationKey: h.isolationKey, tagIsolationKey: h.isolationKey, sourceTableKey: 'summary', mode: 'sync' });

    const tag = h.chat[0].TavernDB_ACU_IsolatedData['iso-a'];
    expect(tag.summaryVectorIndexState).toBeUndefined();
    expect(tag.summaryVectorIndexManifest).toBeUndefined();
    expect(tag.independentData).toEqual(originalProjection.independentData);
    expect(tag.modifiedKeys).toEqual(originalProjection.modifiedKeys);
    expect(tag.updateGroupKeys).toEqual(originalProjection.updateGroupKeys);
    expect(tag._acu_storage_version).toBe(1);
    expect(tag._acu_base_state).toBe('base');
    expect(h.saveStrict).toHaveBeenCalledTimes(1);
    expect(h.deleteExternal).toHaveBeenCalledTimes(1);
    expect(h.deleteExternal).toHaveBeenCalledWith(expect.objectContaining({ indexId: 'idx-clear' }));
  });

  it('2.3 空纪要清理：strict save 失败时保留 pointer、不删除外置文件', async () => {
    h.chat[0].TavernDB_ACU_IsolatedData = { 'iso-a': { ...v1Slot(), summaryVectorIndexState: validState('idx-clear'), summaryVectorIndexManifest: { indexId: 'idx-clear' } } };
    const before = JSON.parse(JSON.stringify(h.chat[0]));
    h.tables = { summary: { name: '纪要表', content: [['时间跨度', '地点', '概要', '编码索引']] } };
    h.aggregatedSnapshot = { layers: [], summaryVectorIndexState: null };
    h.saveStrict.mockRejectedValueOnce(new Error('host save failed'));

    const { archiveSummaryVectorIndexNow_ACU } = await import('../../../src/service/vector/summary-vector-index-archive-service');
    const result = await archiveSummaryVectorIndexNow_ACU({ isolationKey: h.isolationKey, tagIsolationKey: h.isolationKey, sourceTableKey: 'summary', mode: 'sync' });
    expect(result.success).toBe(false);
    expect(result.reason).toBe('summary_vector_index_clear_failed');

    expect(h.chat[0]).toEqual(before);
    expect(h.deleteExternal).not.toHaveBeenCalled();
  });

  it('2.4 旧 manifest 迁移：V1 表保留，新 pointer durable 后 finalize；save 失败 abort', async () => {
    const oldManifest = { indexId: 'idx-old', status: 'ready', chatKey: h.chatKey, isolationKey: h.isolationKey, sourceTableKey: 'summary', sourceTableName: '纪要表', snapshot: { revision: 1, activeRowKeys: ['r1'], activeChunkIds: ['c1'] }, storageIdentity: { revision: 1 }, schema: 'single_file_snapshot' };
    h.chat[0].TavernDB_ACU_IsolatedData = { 'iso-a': { ...v1Slot(), summaryVectorIndexState: validState('idx-old'), summaryVectorIndexManifest: oldManifest } };
    h.aggregatedSnapshot = {
      layers: [{ messageIndex: 0, isolationKey: h.isolationKey, summaryVectorIndexState: validState('idx-old'), tagData: { summaryVectorIndexManifest: oldManifest } }],
      summaryVectorIndexState: validState('idx-old'),
    };
    h.isLegacyManifest.mockReturnValue(true);
    h.loadChunksFromManifest.mockResolvedValue([{ chunkId: 'c1', rowKey: 'r1', text: 'x', vector: [0.1] }]);
    const originalProjection = JSON.parse(JSON.stringify(v1Slot()));
    h.saveStrict.mockRejectedValueOnce(new Error('host save failed'));

    await expect(migrateLegacySummaryVectorIndexToContentAddressed_ACU()).rejects.toThrow('host save failed');

    const tag = h.chat[0].TavernDB_ACU_IsolatedData['iso-a'];
    expect(tag.summaryVectorIndexManifest.indexId).toBe('idx-old');
    expect(tag.independentData).toEqual(originalProjection.independentData);
    expect(h.abort).toHaveBeenCalledTimes(1);
    expect(h.finalize).not.toHaveBeenCalled();
  });

  it('2.5 旧 manifest 迁移成功：新 pointer durable + finalize，V1 表保留', async () => {
    const oldManifest = { indexId: 'idx-old', status: 'ready', chatKey: h.chatKey, isolationKey: h.isolationKey, sourceTableKey: 'summary', sourceTableName: '纪要表', snapshot: { revision: 1, activeRowKeys: ['r1'], activeChunkIds: ['c1'] }, storageIdentity: { revision: 1 }, schema: 'single_file_snapshot' };
    h.chat[0].TavernDB_ACU_IsolatedData = { 'iso-a': { ...v1Slot(), summaryVectorIndexState: validState('idx-old'), summaryVectorIndexManifest: oldManifest } };
    h.aggregatedSnapshot = {
      layers: [{ messageIndex: 0, isolationKey: h.isolationKey, summaryVectorIndexState: validState('idx-old'), tagData: { summaryVectorIndexManifest: oldManifest } }],
      summaryVectorIndexState: validState('idx-old'),
    };
    h.isLegacyManifest.mockReturnValue(true);
    h.loadChunksFromManifest.mockResolvedValue([{ chunkId: 'c1', rowKey: 'r1', text: 'x', vector: [0.1] }]);
    const originalProjection = JSON.parse(JSON.stringify(v1Slot()));

    const result = await migrateLegacySummaryVectorIndexToContentAddressed_ACU();

    expect(result.success).toBe(true);
    const tag = h.chat[0].TavernDB_ACU_IsolatedData['iso-a'];
    expect(tag.summaryVectorIndexManifest.indexId).not.toBe('idx-old');
    expect(tag.independentData).toEqual(originalProjection.independentData);
    expect(tag.modifiedKeys).toEqual(originalProjection.modifiedKeys);
    expect(tag.updateGroupKeys).toEqual(originalProjection.updateGroupKeys);
    expect(h.saveStrict).toHaveBeenCalledTimes(1);
    expect(h.finalize).toHaveBeenCalledTimes(1);
    expect(h.abort).not.toHaveBeenCalled();
  });
});


describe('P4 realign 提交层：真实 repository CAS 写屏障', () => {
  it('3.1 更高 revision 的 realign patch 成功：metadata 更新、V1 表投影保留', async () => {
    h.chat[0].TavernDB_ACU_IsolatedData = { 'iso-a': { ...v1Slot(), summaryVectorIndexState: validState('idx-current'), summaryVectorIndexManifest: { indexId: 'idx-current' } } };
    const originalProjection = JSON.parse(JSON.stringify(v1Slot()));

    const changed = await commitVectorMetadataPatch_ACU(h.chat[0], h.isolationKey, {
      summaryVectorIndexState: validState('idx-current'),
      summaryVectorIndexManifest: { indexId: 'idx-current', snapshot: { revision: 2 } },
    }, { expectedIndexId: 'idx-current' });
    expect(changed).toBe(true);
    const tag = h.chat[0].TavernDB_ACU_IsolatedData['iso-a'];
    expect(tag.summaryVectorIndexManifest.snapshot.revision).toBe(2);
    expect(tag.independentData).toEqual(originalProjection.independentData);
    expect(tag.modifiedKeys).toEqual(originalProjection.modifiedKeys);
    expect(tag.updateGroupKeys).toEqual(originalProjection.updateGroupKeys);
    expect(h.saveStrict).toHaveBeenCalledTimes(1);
  });

  it('3.2 事务层 CAS 边界：indexId 漂移拒绝；同 indexId revision 变更放行（上层负责 revision 语义）', async () => {
    h.chat[0].TavernDB_ACU_IsolatedData = { 'iso-a': { ...v1Slot(), summaryVectorIndexState: validState('idx-current'), summaryVectorIndexManifest: { indexId: 'idx-current', snapshot: { revision: 5 } } } };
    const before = JSON.parse(JSON.stringify(h.chat[0]));
    await expect(commitVectorMetadataPatch_ACU(h.chat[0], h.isolationKey, {
      summaryVectorIndexManifest: { indexId: 'idx-current', snapshot: { revision: 3 } },
    }, { expectedIndexId: 'idx-other' })).rejects.toThrow('ISOLATED_TAG_METADATA_PATCH_CONFLICT_ACU');
    expect(h.chat[0]).toEqual(before);
    expect(h.saveStrict).not.toHaveBeenCalled();
  });

  it('3.3 CAS 冲突拒绝：不覆盖并发写入的新 pointer、不保存', async () => {
    h.chat[0].TavernDB_ACU_IsolatedData = { 'iso-a': { ...v1Slot(), summaryVectorIndexState: validState('idx-current'), summaryVectorIndexManifest: { indexId: 'idx-current' } } };
    const before = JSON.parse(JSON.stringify(h.chat[0]));
    await expect(commitVectorMetadataPatch_ACU(h.chat[0], h.isolationKey, {
      summaryVectorIndexState: validState('idx-new'),
      summaryVectorIndexManifest: { indexId: 'idx-new' },
    }, { expectedIndexId: 'idx-stale' })).rejects.toThrow('ISOLATED_TAG_METADATA_PATCH_CONFLICT_ACU');
    expect(h.chat[0]).toEqual(before);
    expect(h.saveStrict).not.toHaveBeenCalled();
  });
});

describe('P4 批量删除：真实 repository 写屏障', () => {
  it('4.1 多层删除成功：只 strict save 一次，所有层 pointer 删除、表投影保留', async () => {
    const msg0 = h.chat[0];
    const msg1 = { is_user: false, mesId: 'm-2' };
    h.chat.push(msg1);
    const v1a = v1Slot();
    const v1b = v1Slot();
    v1b.independentData.sheet_0.name = '表B';
    msg0.TavernDB_ACU_IsolatedData = { 'iso-a': { ...v1a, summaryVectorIndexState: validState('idx-a'), summaryVectorIndexManifest: { indexId: 'idx-a' } } };
    msg1.TavernDB_ACU_IsolatedData = { 'iso-a': { ...v1b, summaryVectorIndexState: validState('idx-b'), summaryVectorIndexManifest: { indexId: 'idx-b' } } };
    const projectionA = JSON.parse(JSON.stringify(v1a));
    const projectionB = JSON.parse(JSON.stringify(v1b));

    h.aggregatedSnapshot = {
      layers: [
        { messageIndex: 0, isolationKey: 'iso-a' },
        { messageIndex: 1, isolationKey: 'iso-a' },
      ],
      summaryVectorIndexState: validState('idx-b'),
    };
    h.saveStrict.mockResolvedValue(undefined);

    const changed = await deleteCurrentSummaryVectorIndexFromChat_ACU();
    expect(changed).toBe(true);
    expect(h.saveStrict).toHaveBeenCalledTimes(1);
    expect(msg0.TavernDB_ACU_IsolatedData['iso-a'].summaryVectorIndexState).toBeUndefined();
    expect(msg1.TavernDB_ACU_IsolatedData['iso-a'].summaryVectorIndexState).toBeUndefined();
    expect(msg0.TavernDB_ACU_IsolatedData['iso-a'].independentData).toEqual(projectionA.independentData);
    expect(msg1.TavernDB_ACU_IsolatedData['iso-a'].independentData).toEqual(projectionB.independentData);
    expect(msg0.TavernDB_ACU_IsolatedData['iso-a'].modifiedKeys).toEqual(projectionA.modifiedKeys);
  });

  it('4.2 多层删除任一层 strict save 失败：全批回滚，无前半批成功内存态', async () => {
    const msg0 = h.chat[0];
    const msg1 = { is_user: false, mesId: 'm-2' };
    h.chat.push(msg1);
    msg0.TavernDB_ACU_IsolatedData = { 'iso-a': { ...v1Slot(), summaryVectorIndexState: validState('idx-a'), summaryVectorIndexManifest: { indexId: 'idx-a' } } };
    msg1.TavernDB_ACU_IsolatedData = { 'iso-a': { ...v1Slot(), summaryVectorIndexState: validState('idx-b'), summaryVectorIndexManifest: { indexId: 'idx-b' } } };
    const before0 = JSON.parse(JSON.stringify(msg0));
    const before1 = JSON.parse(JSON.stringify(msg1));

    h.aggregatedSnapshot = {
      layers: [
        { messageIndex: 0, isolationKey: 'iso-a' },
        { messageIndex: 1, isolationKey: 'iso-a' },
      ],
      summaryVectorIndexState: validState('idx-b'),
    };
    h.saveStrict.mockRejectedValueOnce(new Error('host save failed'));

    await expect(deleteCurrentSummaryVectorIndexFromChat_ACU()).rejects.toThrow('host save failed');

    expect(msg0).toEqual(before0);
    expect(msg1).toEqual(before1);
    expect(h.saveStrict).toHaveBeenCalledTimes(1);
  });

  it('4.3 V2 形态删除必须剥掉镜像帧，且只剥帧也算有效变更', async () => {
    const msg0 = h.chat[0];
    msg0.TavernDB_ACU_IsolatedData = {
      'iso-a': {
        storageFrame: {
          version: 2,
          logEntries: [{ seq: 1, kind: 'data_replace' }],
          checkpoint: { kind: 'full', data: { sheet_summary: { name: '纪要表' } } },
          summaryVectorIndexFrame: { sourceTableKey: 'sheet_summary', delta: { rowIds: ['r1'] } },
        },
      },
    };
    h.aggregatedSnapshot = { layers: [], summaryVectorIndexState: null };
    h.saveStrict.mockResolvedValue(undefined);

    const changed = await deleteCurrentSummaryVectorIndexFromChat_ACU();

    const tagData = msg0.TavernDB_ACU_IsolatedData['iso-a'];
    expect(tagData.storageFrame.summaryVectorIndexFrame, '镜像帧必须被剥掉').toBeUndefined();
    expect(changed, '只剥帧也必须判为有效变更并落盘').toBe(true);
    expect(h.saveStrict).toHaveBeenCalledTimes(1);
    expect(tagData.storageFrame.version).toBe(2);
    expect(tagData.storageFrame.logEntries).toEqual([{ seq: 1, kind: 'data_replace' }]);
    expect(tagData.storageFrame.checkpoint.kind).toBe('full');
  });

  it('4.4 IsolatedData 为字符串容器时，剥帧要序列化写回而不是只改内存副本', async () => {
    const msg0 = h.chat[0];
    msg0.TavernDB_ACU_IsolatedData = JSON.stringify({
      'iso-a': {
        storageFrame: {
          version: 2,
          logEntries: [{ seq: 1, kind: 'data_replace' }],
          checkpoint: { kind: 'full', data: { sheet_summary: { name: '纪要表' } } },
          summaryVectorIndexFrame: { sourceTableKey: 'sheet_summary', delta: { rowIds: ['r1'] } },
        },
      },
    });
    h.aggregatedSnapshot = { layers: [], summaryVectorIndexState: null };
    h.saveStrict.mockResolvedValue(undefined);

    const changed = await deleteCurrentSummaryVectorIndexFromChat_ACU();

    expect(changed, '字符串容器的剥帧也必须判为有效变更').toBe(true);
    const serialized = typeof msg0.TavernDB_ACU_IsolatedData === 'string'
      ? msg0.TavernDB_ACU_IsolatedData
      : JSON.stringify(msg0.TavernDB_ACU_IsolatedData);
    expect(serialized, '落盘文本里不得残留镜像帧').not.toContain('summaryVectorIndexFrame');
    expect(serialized).toContain('data_replace');
  });
});
