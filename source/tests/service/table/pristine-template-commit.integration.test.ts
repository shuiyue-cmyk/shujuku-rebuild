import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  chat: [] as any[],
  saveChat: vi.fn().mockResolvedValue(undefined),
  saveChatStrict: vi.fn().mockResolvedValue(undefined),
  settings: {
    storageMode: 'native',
    dataIsolationEnabled: false,
    dataIsolationCode: '',
  },
  chatIdentifier: 'pristine-template-commit-test-chat',
  isolationKey: '',
  scopeContainer: null as any,
  guideContainer: null as any,
  setGuideResult: true,
  currentJsonTableData: null as any,
  templateObj: null as any,
  defaultTemplateObj: null as any,
}));

vi.mock('../../../src/data/gateways/chat-gateway', () => ({
  getChatArray_ACU: vi.fn(() => mocks.chat),
  saveChatToHost_ACU: mocks.saveChat,
  saveChatToHostStrict_ACU: mocks.saveChatStrict,
}));

vi.mock('../../../src/data/repositories/chat-message-data-repo', async importOriginal => ({
  ...(await importOriginal<typeof import('../../../src/data/repositories/chat-message-data-repo')>()),
  cloneIsolatedData_ACU: vi.fn((message: any) => {
    const raw = message?.TavernDB_ACU_IsolatedData;
    if (typeof raw === 'string') {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    }
    return JSON.parse(JSON.stringify(raw || {}));
  }),
  writeMessageIdentity_ACU: vi.fn((message: any, isolationConfig: any) => {
    if (isolationConfig.enabled) message.TavernDB_ACU_Identity = isolationConfig.code;
    else delete message.TavernDB_ACU_Identity;
  }),
}));

vi.mock('../../../src/shared/utils', async () => {
  const actual = await vi.importActual<any>('../../../src/shared/utils');
  return {
    ...actual,
    logDebug_ACU: vi.fn(),
    logWarn_ACU: vi.fn(),
    logError_ACU: vi.fn(),
  };
});

vi.mock('../../../src/service/runtime/state-manager', async importOriginal => {
  const actual = await importOriginal<typeof import('../../../src/service/runtime/state-manager')>();
  return {
    ...actual,
    settings_ACU: mocks.settings,
    get currentChatFileIdentifier_ACU() { return mocks.chatIdentifier; },
    getCurrentIsolationKey_ACU: vi.fn(() => mocks.isolationKey),
    get currentJsonTableData_ACU() { return mocks.currentJsonTableData; },
    _set_currentJsonTableData_ACU: vi.fn((value: any) => { mocks.currentJsonTableData = value; }),
  };
});

vi.mock('../../../src/data/storage/chat-history', async importOriginal => ({
  ...(await importOriginal<typeof import('../../../src/data/storage/chat-history')>()),
  getActiveChatStorageIdentity_ACU: vi.fn(() => mocks.chatIdentifier),
  peekChatScopedConfigContainer_ACU: vi.fn(() => mocks.scopeContainer),
  peekChatSheetGuideContainer_ACU: vi.fn(() => mocks.guideContainer),
  setChatScopedConfigContainer_ACU: vi.fn((_chat: any[], value: any) => { mocks.scopeContainer = value; }),
  setChatSheetGuideContainer_ACU: vi.fn((_chat: any[], value: any) => { mocks.guideContainer = value; }),
}));

vi.mock('../../../src/service/template/chat-scope', async importOriginal => {
  const actual = await importOriginal<typeof import('../../../src/service/template/chat-scope')>();
  return {
    ...actual,
    setChatSheetGuideDataForIsolationKey_ACU: vi.fn(() => mocks.setGuideResult),
  };
});

vi.mock('../../../src/data/repositories/profile-repo', async importOriginal => {
  const actual = await importOriginal<typeof import('../../../src/data/repositories/profile-repo')>();
  mocks.defaultTemplateObj = {
    sheet_a: { uid: 'sheet_a', name: '表A', content: [['row_id', '值']], updateConfig: {}, exportConfig: {}, sourceData: {}, orderNo: 0 },
    sheet_b: { uid: 'sheet_b', name: '表B', content: [['row_id', '值']], updateConfig: {}, exportConfig: {}, sourceData: {}, orderNo: 1 },
    mate: { type: 'database', version: 1, updateConfigUiSentinel: 0, globalInjectionConfig: {} },
  };
  mocks.templateObj = mocks.defaultTemplateObj;
  return {
    ...actual,
    readProfileTemplateFromStorage_ACU: vi.fn(() => JSON.stringify(mocks.templateObj)),
  };
});


import { buildCanonicalFullCheckpoint_ACU, buildCanonicalSheetCheckpoint_ACU } from '../../../src/service/table/canonical-checkpoint-builder';
import { collectV2FullCheckpointIndices_ACU, commitCurrentFloorTemplateScopeOnly_ACU, demoteTemplateOnlyRootToScopeOnly_ACU, persistTableMutationLogV2_ACU } from '../../../src/service/table/storage-frame-v2-persist';
import { loadTableStateFromFramesV2Detailed_ACU, resolveHeaderOnlyTemplateSnapshot_ACU } from '../../../src/service/table/storage-frame-v2-replay';

function sheet(name: string, rows: any[][] = [['row_id', '值']]) {
  return {
    uid: name,
    name,
    content: rows,
    updateConfig: {},
    exportConfig: {},
    sourceData: {},
    orderNo: 0,
  } as any;
}

function mate() {
  return { type: 'database', version: 1, updateConfigUiSentinel: 0, globalInjectionConfig: {} };
}

function buildEmptyChat(aiFloorCount = 6): any[] {
  const chat: any[] = [];
  for (let i = 0; i < aiFloorCount; i++) {
    if (i > 0) chat.push({ is_user: true, mes: `用户${i}` });
    chat.push({ is_user: false, mes: `AI 楼层 ${i}` });
  }
  return chat;
}

function seedHeaderOnlyTemplateRoot(chat: any[], isolationKey: string, aiIndex: number): void {
  const templateBaseline = resolveHeaderOnlyTemplateSnapshot_ACU(chat, isolationKey);
  if (!templateBaseline) throw new Error('测试模板基线不可得（mock readProfileTemplateFromStorage_ACU 未生效）');
  const checkpointData = templateBaseline;
  const checkpointResult = buildCanonicalFullCheckpoint_ACU({
    createdAt: Date.now(),
    reason: 'init',
    data: checkpointData,
    event: { filledSheetKeys: [], changedSheetKeys: ['sheet_a', 'sheet_b'], groupKeys: [] },
    context: { messageIndex: aiIndex, aiFloor: 0, isolationKey },
  });
  if (!checkpointResult.checkpoint) throw new Error(`构造 init checkpoint 失败：${checkpointResult.error}`);
  const sheetCheckpoints: any[] = [];
  for (const sheetKey of ['sheet_a', 'sheet_b']) {
    const result = buildCanonicalSheetCheckpoint_ACU({
      createdAt: Date.now(),
      reason: 'schema_change',
      sheetKey,
      data: (checkpointData as any)[sheetKey],
      event: { filledSheetKeys: [], changedSheetKeys: [sheetKey], groupKeys: [] },
      baseRevision: null,
      context: { messageIndex: aiIndex, aiFloor: 0, isolationKey },
    });
    if (!result.checkpoint) throw new Error(`构造 sheet checkpoint 失败：${result.error}`);
    sheetCheckpoints.push(result.checkpoint);
  }
  chat[aiIndex].TavernDB_ACU_IsolatedData = {
    [isolationKey]: {
      _acu_storage_version: 2,
      storageFrame: {
        version: 2,
        checkpoint: checkpointResult.checkpoint,
        perSheetCheckpoints: Object.fromEntries(sheetCheckpoints.map(cp => [cp.sheetKey, cp])),
        logEntries: [],
        headRevision: 'checkpoint:mock',
      },
    },
  };
}

function aiIndices(chat: any[]): number[] {
  return chat.map((m: any, index: number) => (!m.is_user ? index : -1)).filter((index: number) => index >= 0);
}

describe('pristine 模板提交复现路径（复查点 1）', () => {
  beforeEach(() => {
    mocks.chat.length = 0;
    mocks.currentJsonTableData = null;
    mocks.saveChat.mockClear();
    mocks.saveChatStrict.mockClear();
    mocks.chatIdentifier = 'pristine-template-commit-test-chat';
    mocks.isolationKey = '';
    mocks.scopeContainer = null;
    mocks.guideContainer = null;
    mocks.setGuideResult = true;
    mocks.templateObj = mocks.defaultTemplateObj;
  });

  it('A：空数据聊天 + scope-only 保存模板 → 聊天零 full checkpoint', async () => {
    mocks.chat.push(...buildEmptyChat(6));
    const isolationKey = mocks.isolationKey;
    const orderedData = {
      mate: mate(),
      sheet_a: sheet('表A', [['row_id', '值']]),
    };
    const result = await commitCurrentFloorTemplateScopeOnly_ACU({
      isolationKey,
      baselineData: orderedData as any,
      candidateData: orderedData as any,
      guideData: { sheet_a: { name: '表A' } },
      templateSource: orderedData,
      source: 'visualizer_v2_save',
      reason: 'visualizer_v2_template_scope_only',
      pristineOverride: true,
    });
    expect(result.saved).toBe(true);
    expect(result.mode).toBe('scope_only');
    expect(collectV2FullCheckpointIndices_ACU(mocks.chat, isolationKey).length).toBe(0);
  });

  it('B：旧逻辑残留 header-only init root → 降级成功 → 零 full checkpoint，表结构等价', async () => {
    mocks.chat.push(...buildEmptyChat(6));
    const isolationKey = mocks.isolationKey;
    const aiIndicesList = aiIndices(mocks.chat);
    const rootIndex = aiIndicesList[aiIndicesList.length - 1];
    seedHeaderOnlyTemplateRoot(mocks.chat, isolationKey, rootIndex);
    expect(collectV2FullCheckpointIndices_ACU(mocks.chat, isolationKey).length).toBe(1);

    const demotion = await demoteTemplateOnlyRootToScopeOnly_ACU({ isolationKey });
    expect(demotion.ok).toBe(true);
    expect(collectV2FullCheckpointIndices_ACU(mocks.chat, isolationKey).length).toBe(0);

    const templateBaseline = resolveHeaderOnlyTemplateSnapshot_ACU(mocks.chat, isolationKey);
    expect(templateBaseline).not.toBeNull();
    expect((templateBaseline as any).sheet_a.content.length).toBe(1);
    expect((templateBaseline as any).sheet_b.content.length).toBe(1);
  });

  it('C：降级后追平真实写入成功，且不再撞原 fail-fast', async () => {
    mocks.chat.push(...buildEmptyChat(6));
    const isolationKey = mocks.isolationKey;
    const aiIndicesList = aiIndices(mocks.chat);
    const rootIndex = aiIndicesList[aiIndicesList.length - 1];
    seedHeaderOnlyTemplateRoot(mocks.chat, isolationKey, rootIndex);

    const demotion = await demoteTemplateOnlyRootToScopeOnly_ACU({ isolationKey });
    expect(demotion.ok).toBe(true);
    expect(collectV2FullCheckpointIndices_ACU(mocks.chat, isolationKey).length).toBe(0);

    const targetIndex = aiIndicesList[0];
    const baseline = resolveHeaderOnlyTemplateSnapshot_ACU(mocks.chat, isolationKey);
    if (!baseline) throw new Error('模板基线不可得，无法构造追平 afterData');
    const afterData: any = JSON.parse(JSON.stringify(baseline));
    afterData.sheet_a.content = [['row_id', '值'], ['1', 'a1']];
    const transactionContext = {
      baseRevision: null,
      writeSet: [{ kind: 'all' as const }],
      assertFresh: vi.fn(),
      runCommit: vi.fn(async (task: () => any) => task()),
    };
    const persistResult = await persistTableMutationLogV2_ACU({
      source: 'manual_fill',
      afterData,
      operations: [],
      filledSheetKeys: ['sheet_a'],
      candidateChangedSheetKeys: ['sheet_a'],
      groupKeys: [],
      targetMessageIndex: targetIndex,
      isolationKey,
      transactionContext: transactionContext as any,
      strictSave: true,
    });
    expect(persistResult.error || '').not.toMatch(/precedes the latest full checkpoint/);
    expect(persistResult.saved).toBe(true);
    expect(collectV2FullCheckpointIndices_ACU(mocks.chat, isolationKey)).toEqual([targetIndex]);
  });

  it('D：root 含真实数据行 → 拒绝降级，零写入', async () => {
    mocks.chat.push(...buildEmptyChat(6));
    const isolationKey = mocks.isolationKey;
    const aiIndicesList = aiIndices(mocks.chat);
    const rootIndex = aiIndicesList[aiIndicesList.length - 1];
    const templateData = {
      mate: mate(),
      sheet_a: sheet('表A', [['row_id', '值'], ['1', 'a1'], ['2', 'a2']]),
    };
    const checkpointResult = buildCanonicalFullCheckpoint_ACU({
      createdAt: Date.now(),
      reason: 'init',
      data: templateData,
      event: { filledSheetKeys: [], changedSheetKeys: ['sheet_a'], groupKeys: [] },
      context: { messageIndex: rootIndex, aiFloor: 0, isolationKey },
    });
    if (!checkpointResult.checkpoint) throw new Error('构造 init checkpoint 失败');
    mocks.chat[rootIndex].TavernDB_ACU_IsolatedData = {
      [isolationKey]: {
        _acu_storage_version: 2,
        storageFrame: {
          version: 2,
          checkpoint: checkpointResult.checkpoint,
          perSheetCheckpoints: {},
          logEntries: [],
          headRevision:'checkpoint:mock',
        },
      },
    };
    const demotion = await demoteTemplateOnlyRootToScopeOnly_ACU({ isolationKey });
    expect(demotion.ok).toBe(false);
    expect(demotion.demoted).toBe(false);
    expect(demotion.noReplayRoot).toBe(false);
    expect(collectV2FullCheckpointIndices_ACU(mocks.chat, isolationKey).length).toBe(1);
  });

  it('P0 集成：checkpoint 与当前模板仅 updateConfig.updateFrequency 不同 → 降级成功、零 full checkpoint', async () => {
    const templateWithOldConfig = {
      sheet_a: {
        uid: 'sheet_a', name: '表A', content: [['row_id', '值']],
        updateConfig: { updateFrequency: 5 }, exportConfig: {}, sourceData: {}, orderNo: 0,
      },
      sheet_b: {
        uid: 'sheet_b', name: '表B', content: [['row_id', '值']],
        updateConfig: { updateFrequency: 5 }, exportConfig: {}, sourceData: {}, orderNo: 1,
      },
      mate: { type: 'database', version: 1, updateConfigUiSentinel: 0, globalInjectionConfig: {} },
    };
    mocks.templateObj = templateWithOldConfig;
    mocks.chat.push(...buildEmptyChat(6));
    const isolationKey = mocks.isolationKey;
    const aiIndicesList = aiIndices(mocks.chat);
    const rootIndex = aiIndicesList[aiIndicesList.length - 1];
    seedHeaderOnlyTemplateRoot(mocks.chat, isolationKey, rootIndex);
    expect(collectV2FullCheckpointIndices_ACU(mocks.chat, isolationKey).length).toBe(1);

    mocks.templateObj = {
      ...templateWithOldConfig,
      sheet_a: { ...templateWithOldConfig.sheet_a, updateConfig: { updateFrequency: 60 } },
      sheet_b: { ...templateWithOldConfig.sheet_b, updateConfig: { updateFrequency: 60 } },
    };

    const demotion = await demoteTemplateOnlyRootToScopeOnly_ACU({ isolationKey });
    expect(demotion.ok).toBe(true);
    expect(demotion.demoted).toBe(true);
    expect(collectV2FullCheckpointIndices_ACU(mocks.chat, isolationKey).length).toBe(0);
    const templateBaseline = resolveHeaderOnlyTemplateSnapshot_ACU(mocks.chat, isolationKey);
    expect((templateBaseline as any).sheet_a.content.length).toBe(1);
    expect((templateBaseline as any).sheet_b.content.length).toBe(1);
  });

  it('P0 集成：DDL 物理列变化（删列）→ 拒绝降级，零写入且保留 root', async () => {
    mocks.chat.push(...buildEmptyChat(6));
    const isolationKey = mocks.isolationKey;
    const aiIndicesList = aiIndices(mocks.chat);
    const rootIndex = aiIndicesList[aiIndicesList.length - 1];
    seedHeaderOnlyTemplateRoot(mocks.chat, isolationKey, rootIndex);
    expect(collectV2FullCheckpointIndices_ACU(mocks.chat, isolationKey).length).toBe(1);

    mocks.templateObj = {
      ...(mocks.templateObj as any),
      sheet_a: {
        ...(mocks.templateObj as any).sheet_a,
        content: [['row_id']],
        sourceData: { ddl: 'CREATE TABLE "表A" ("row_id" INTEGER PRIMARY KEY NOT NULL);' },
      },
    };

    const demotion = await demoteTemplateOnlyRootToScopeOnly_ACU({ isolationKey });
    expect(demotion.ok).toBe(false);
    expect(demotion.demoted).toBe(false);
    expect(demotion.noReplayRoot).toBeUndefined();
    expect(collectV2FullCheckpointIndices_ACU(mocks.chat, isolationKey).length).toBe(1);
  });
});
