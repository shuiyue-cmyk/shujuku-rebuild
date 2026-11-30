import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  chat: [] as any[],
  saveChat: vi.fn().mockResolvedValue(undefined),
  saveChatStrict: vi.fn().mockResolvedValue(undefined),
  settings: {
    storageMode: 'native',
    dataIsolationEnabled: false,
    dataIsolationCode: '',
    skipUpdateFloors: 2,
    updateBatchSize: 1,
  },
  chatIdentifier: 'catch-up-bridge-test-chat',
  isolationKey: '',
}));

vi.mock('../../../src/data/gateways/chat-gateway', () => ({
  getChatArray_ACU: vi.fn(() => mocks.chat),
  saveChatToHost_ACU: mocks.saveChat,
  saveChatToHostStrict_ACU: mocks.saveChatStrict,
}));

vi.mock('../../../src/data/repositories/chat-message-data-repo', async importOriginal => ({
  ...(await importOriginal<typeof import('../../../src/data/repositories/chat-message-data-repo')>()),
  cloneIsolatedData_ACU: vi.fn((message: any) => JSON.parse(JSON.stringify(message.TavernDB_ACU_IsolatedData || {}))),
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

vi.mock('../../../src/data/storage/chat-history', async importOriginal => {
  const actual = await importOriginal<typeof import('../../../src/data/storage/chat-history')>();
  return {
    ...actual,
    getActiveChatStorageIdentity_ACU: vi.fn(() => mocks.chatIdentifier),
  };
});

const replayHooks = vi.hoisted(() => ({ afterBoundaryReplay: null as null | (() => void) }));
vi.mock('../../../src/service/table/storage-frame-v2-replay', async importOriginal => {
  const actual = await importOriginal<typeof import('../../../src/service/table/storage-frame-v2-replay')>();
  return {
    ...actual,
    loadTableStatesAtBoundariesFromFramesV2Detailed_ACU: vi.fn(async (...args: any[]) => {
      const result = await (actual as any).loadTableStatesAtBoundariesFromFramesV2Detailed_ACU(...args);
      replayHooks.afterBoundaryReplay?.();
      return result;
    }),
  };
});

import { ensureLegacyStorageMigratedBeforeWrite_ACU } from '../../../src/service/table/table-service';
import {
  _resetTableWriteTransactionLocksForTest_ACU,
  captureTableRuntimeRevisionForWriteSet_ACU,
  runTableWriteTransaction_ACU,
} from '../../../src/service/table/table-write-transaction';
import { hasAnyV2Checkpoint_ACU, persistTableMutationLogV2_ACU } from '../../../src/service/table/storage-frame-v2-persist';
import { loadTableStateFromFramesV2Detailed_ACU } from '../../../src/service/table/storage-frame-v2-replay';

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

function buildLegacyCatchUpChat(): any[] {
  return [
    {
      is_user: false,
      TavernDB_ACU_IndependentData: { sheet_a: sheet('表A', [['row_id', '值'], ['1', 'a1']]) },
      TavernDB_ACU_ModifiedKeys: ['sheet_a'],
      TavernDB_ACU_UpdateGroupKeys: [],
    },
    { is_user: true, mes: '用户1' },
    {
      is_user: false,
      TavernDB_ACU_IndependentData: { sheet_a: sheet('表A', [['row_id', '值'], ['1', 'a1'], ['2', 'a2']]) },
      TavernDB_ACU_ModifiedKeys: ['sheet_a'],
      TavernDB_ACU_UpdateGroupKeys: [],
    },
    { is_user: true, mes: '用户3' },
    {
      is_user: false,
      TavernDB_ACU_IndependentData: { sheet_a: sheet('表A', [['row_id', '值'], ['1', 'a1'], ['2', 'a2'], ['3', 'a3']]) },
      TavernDB_ACU_ModifiedKeys: ['sheet_a'],
      TavernDB_ACU_UpdateGroupKeys: [],
    },
    { is_user: true, mes: '用户5' },
    { is_user: false, mes: '最新 AI 楼层' },
  ];
}

describe('manual catch-up provisional bridge 真实失败基线（t1）', () => {
  beforeEach(() => {
    _resetTableWriteTransactionLocksForTest_ACU();
    mocks.chat.length = 0;
    mocks.currentJsonTableData = null;
    mocks.saveChat.mockClear();
    mocks.saveChatStrict.mockClear();
    mocks.settings.skipUpdateFloors = 2;
    mocks.settings.updateBatchSize = 1;
    mocks.chatIdentifier = 'catch-up-bridge-test-chat';
    mocks.isolationKey = '';
  });

  it('chunk 内 migration 把锚点写到后方楼层后，第一 bucket 的 persist 被 fail-fast 拒绝（4 < 2716 同类时序）', async () => {
    mocks.chat.push(...buildLegacyCatchUpChat());
    const isolationKey = mocks.isolationKey;

    const preflightHasCheckpoint = hasAnyV2Checkpoint_ACU(mocks.chat, isolationKey);
    expect(preflightHasCheckpoint).toBe(false);

    const migration = await ensureLegacyStorageMigratedBeforeWrite_ACU('processGroupedRuntimeChunk');
    expect(migration.success).toBe(true);
    expect(migration.migrated).toBe(true);

    const chatAfterMigration = mocks.chat;
    const aiIndices = chatAfterMigration
      .map((message: any, index: number) => (!message.is_user ? index : -1))
      .filter((index: number) => index >= 0);
    const fullCheckpointIndices = aiIndices.filter((index: number) => {
      const tagData = chatAfterMigration[index]?.TavernDB_ACU_IsolatedData?.[isolationKey];
      return tagData?.storageFrame?.checkpoint?.kind === 'full';
    });
    expect(fullCheckpointIndices.length).toBe(1);
    const migrationCheckpointIndex = fullCheckpointIndices[0];
    expect(migrationCheckpointIndex).toBeGreaterThan(0);

    const { persistTableMutationLogV2_ACU } = await import('../../../src/service/table/storage-frame-v2-persist');
    const firstBucketTargetIndex = 0;
    const afterData = {
      mate: { type: 'acu' },
      sheet_a: sheet('表A', [['row_id', '值'], ['1', 'a1'], ['2', 'a2']]),
    };
    const transactionContext = {
      baseRevision: null,
      writeSet: [{ kind: 'sheet' as const, sheetKey: 'sheet_a' }],
      assertFresh: vi.fn(),
      runCommit: vi.fn(async (task: () => any) => task()),
    };
    const persistResult = await persistTableMutationLogV2_ACU({
      source: 'manual_fill',
      afterData,
      operations: [{
        kind: 'sql_sheet_batch',
        sheetKey: 'sheet_a',
        tableName: '表A',
        statements: ["INSERT INTO 表A (row_id, 值) VALUES ('2', 'a2')"],
      }],
      filledSheetKeys: ['sheet_a'],
      candidateChangedSheetKeys: ['sheet_a'],
      groupKeys: [],
      targetMessageIndex: firstBucketTargetIndex,
      isolationKey,
      transactionContext: transactionContext as any,
      strictSave: true,
    });

    expect(persistResult.saved).toBe(false);
    expect(persistResult.error).toContain('precedes the latest full checkpoint');
    expect(persistResult.error).toContain(`targetMessageIndex=${firstBucketTargetIndex}`);
    expect(persistResult.error).toContain(`latestFullCheckpointIndex=${migrationCheckpointIndex}`);

    expect(migration.migrated).toBe(true);
  });
});


import { buildCanonicalFullCheckpoint_ACU } from '../../../src/service/table/canonical-checkpoint-builder';
import { advanceProvisionalBridgeCommitProgress_ACU, ensureNoActiveProvisionalBridgeForCurrentScope_ACU, establishProvisionalBridge_ACU, finalizeProvisionalBridge_ACU, rollbackProvisionalBridge_ACU, recoverProvisionalBridgeSession_ACU } from '../../../src/service/table/manual-catch-up-provisional-bridge';

describe('manual catch-up provisional bridge 状态机（t4）', () => {
  function buildV2ChatWithFormalFull(): any[] {
    const mate = { type: 'acu' };
    const headerSheet = sheet('表A', [['row_id', '值']]);
    const fullSheet = sheet('表A', [['row_id', '值'], ['1', 'a1'], ['2', 'a2']]);
    const fullCheckpointResult = buildCanonicalFullCheckpoint_ACU({
      createdAt: 1000,
      reason: 'manual',
      data: { mate, sheet_a: fullSheet },
      event: { filledSheetKeys: ['sheet_a'], changedSheetKeys: ['sheet_a'], groupKeys: [] },
      context: { messageIndex: 6, aiFloor: 3, isolationKey: mocks.isolationKey, reason: 'manual' },
    });
    if (!fullCheckpointResult.checkpoint) {
      throw new Error(`构造正式 full checkpoint 失败：${fullCheckpointResult.error}`);
    }
    return [
      {
        is_user: false,
        TavernDB_ACU_IsolatedData: {
          [mocks.isolationKey]: {
            _acu_storage_version:2,
            storageFrame: { version: 2, logEntries: [] },
          },
        },
      },
      { is_user: true, mes: '用户1' },
      {
        is_user: false,
        TavernDB_ACU_IsolatedData: {
          [mocks.isolationKey]: {
            _acu_storage_version: 2,
            storageFrame: { version: 2, logEntries: [] },
          },
        },
      },
      { is_user: true, mes: '用户3' },
      {
        is_user: false,
        TavernDB_ACU_IsolatedData: {
          [mocks.isolationKey]: {
            _acu_storage_version: 2,
            storageFrame: { version: 2, logEntries: [] },
          },
        },
      },
      { is_user: true, mes: '用户5' },
      {
        is_user: false,
        TavernDB_ACU_IsolatedData: {
          [mocks.isolationKey]: {
            _acu_storage_version: 2,
            storageFrame: {
              version: 2,
              checkpoint: fullCheckpointResult.checkpoint,
              headRevision: 'formal-root',
              logEntries: [],
            },
          },
        },
      },
      { is_user: true, mes: '用户7' },
      { is_user: false, mes: '最新 AI 楼层' },
    ];
  }

  beforeEach(() => {
    _resetTableWriteTransactionLocksForTest_ACU();
    mocks.chat.length = 0;
    mocks.currentJsonTableData = null;
    mocks.saveChat.mockClear();
    mocks.saveChatStrict.mockClear();
    mocks.settings.dataIsolationEnabled = false;
    mocks.settings.dataIsolationCode = '';
    mocks.chatIdentifier = 'catch-up-bridge-test-chat';
    mocks.isolationKey = '';
  });

  it('establish/finalize 候选校验窗口内宿主追加或编辑消息：只回写表格字段，不回滚聊天', async () => {
    mocks.chat.push(...buildV2ChatWithFormalFull());
    const isolationKey = mocks.isolationKey;
    const runId = 'run-bridge-host-append';
    const editedMessage = mocks.chat[1];
    const injectOnce = (mes: string, edit: string) => {
      replayHooks.afterBoundaryReplay = () => {
        replayHooks.afterBoundaryReplay = null;
        mocks.chat.push({ is_user: true, mes });
        editedMessage.mes = edit;
      };
    };

    injectOnce('establish 窗口新消息', 'establish 窗口编辑');
    const establish = await establishProvisionalBridge_ACU(runId, ['sheet_a'], 0, 6, {
      selectedSheetBaselines: { sheet_a: { lastCompletedAiFloor: 0, headerOnly: true } },
      templateData: { sheet_a: sheet('表A', [['row_id', '值']]) },
      chatKey: mocks.chatIdentifier,
      isolationKey,
    });
    expect(establish.ok).toBe(true);
    expect(mocks.chat[mocks.chat.length - 1]).toEqual({ is_user: true, mes: 'establish 窗口新消息' });
    expect(mocks.chat[1]).toBe(editedMessage);
    expect(editedMessage.mes).toBe('establish 窗口编辑');

    injectOnce('finalize 窗口新消息', 'finalize 窗口编辑');
    const finalize = await finalizeProvisionalBridge_ACU(runId, { chatKey: mocks.chatIdentifier, isolationKey, nextSaveTargetIndex: 6 });
    expect(finalize.ok ? '' : (finalize as any).error).toBe('');
    expect(mocks.chat.slice(-2).map((message: any) => message.mes)).toEqual(['establish 窗口新消息', 'finalize 窗口新消息']);
    expect(editedMessage.mes).toBe('finalize 窗口编辑');
    expect(mocks.chat[6]?.TavernDB_ACU_IsolatedData?.[isolationKey]?.storageFrame?.checkpoint?.kind).toBe('full');
    replayHooks.afterBoundaryReplay = null;
  });

  it('建立 provisional bridge：唯一 active full + 原根完整备份 + 临时根落在追平起点', async () => {
    mocks.chat.push(...buildV2ChatWithFormalFull());
    const isolationKey = mocks.isolationKey;
    const runId = 'run-bridge-establish-1';

    const result = await establishProvisionalBridge_ACU(runId, ['sheet_a'], 0, 6, {
      selectedSheetBaselines: { sheet_a: { lastCompletedAiFloor: 0, headerOnly: true } },
      templateData: { sheet_a: sheet('表A', [['row_id', '值']]) },
      chatKey: mocks.chatIdentifier,
      isolationKey,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.provisionalRootIndex).toBe(0);

    const chat = mocks.chat;
    const fullIndices = chat
      .map((message: any, index: number) => (!message.is_user ? index : -1))
      .filter((index: number) => index >= 0)
      .filter((index: number) => {
        const tagData = chat[index]?.TavernDB_ACU_IsolatedData?.[isolationKey];
        return tagData?.storageFrame?.checkpoint?.kind === 'full';
      });
    expect(fullIndices).toEqual([0]);

    const originalTag = chat[6]?.TavernDB_ACU_IsolatedData?.[isolationKey];
    expect(originalTag?.storageFrame?.checkpoint).toBeUndefined();
    expect(originalTag?.recoveryBackup?.recoveryKind).toBe('manual_catch_up_provisional_bridge');
    expect(originalTag?.recoveryBackup?.storageFrame?.checkpoint?.kind).toBe('full');

    const bridgeOnRoot = chat[0]?.TavernDB_ACU_IsolatedData?.[isolationKey]?.manualCatchUpProvisionalBridge;
    expect(bridgeOnRoot?.runId).toBe(runId);
    expect(bridgeOnRoot?.phase).toBe('provisional_active');
    expect(bridgeOnRoot?.originalFullCheckpointIndex).toBe(6);
  });

  it('establish bridge 推进 runtime revision，旧 revision 事务必须拒绝', async () => {
    mocks.chat.push(...buildV2ChatWithFormalFull());
    const writeSet = [{ kind: 'all' as const }];
    const oldRevision = captureTableRuntimeRevisionForWriteSet_ACU(writeSet, {
      chatKey: mocks.chatIdentifier,
      isolationKey: mocks.isolationKey,
    });

    const result = await establishProvisionalBridge_ACU('run-bridge-revision', ['sheet_a'], 0, 6, {
      selectedSheetBaselines: { sheet_a: { lastCompletedAiFloor: 0, headerOnly: true } },
      templateData: { sheet_a: sheet('表A', [['row_id', '值']]) },
      chatKey: mocks.chatIdentifier,
      isolationKey: mocks.isolationKey,
    });
    expect(result.ok).toBe(true);
    const newRevision = captureTableRuntimeRevisionForWriteSet_ACU(writeSet, {
      chatKey: mocks.chatIdentifier,
      isolationKey: mocks.isolationKey,
    });
    expect(newRevision).not.toBe(oldRevision);

    let conflict: unknown = null;
    try {
      await runTableWriteTransaction_ACU({
        source: 'manual_fill',
        reason: 'stale-after-bridge',
        chatKey: mocks.chatIdentifier,
        isolationKey: mocks.isolationKey,
        writeSet,
        baseRevision: oldRevision,
        workingDataMode: 'none',
      }, async ctx => {
        ctx.assertFresh('stale-after-bridge');
      });
    } catch (error) {
      conflict = error;
    }
    expect(String(conflict)).toContain('runtime revision conflict');
  });

  it('建立 provisional bridge 后，真实 replay 到临时根能恢复 selected sheet header 基线', async () => {
    mocks.chat.push(...buildV2ChatWithFormalFull());
    const isolationKey = mocks.isolationKey;
    const runId = 'run-bridge-replay-1';

    const result = await establishProvisionalBridge_ACU(runId, ['sheet_a'], 0, 6, {
      selectedSheetBaselines: { sheet_a: { lastCompletedAiFloor: 0, headerOnly: true } },
      templateData: { sheet_a: sheet('表A', [['row_id', '值']]) },
      chatKey: mocks.chatIdentifier,
      isolationKey,
    });
    expect(result.ok).toBe(true);

    const replay = await loadTableStateFromFramesV2Detailed_ACU(mocks.chat, isolationKey, {
      maxMessageIndex: 0,
      updateRuntimeState: false,
      compatibilityMode: 'disabled',
    });
    expect(replay).toBeTruthy();
    expect(replay?.baseKind).toBe('full_checkpoint');
    expect(replay?.data?.sheet_a?.content).toEqual([['row_id', '值']]);
  });

  it('finalize：恢复原 full 根，selected sheet 由 sheet_rebase 覆盖，非目标表保持原语义', async () => {
    mocks.chat.push(...buildV2ChatWithFormalFull());
    const isolationKey = mocks.isolationKey;
    const runId = 'run-bridge-finalize-1';

    const establish = await establishProvisionalBridge_ACU(runId, ['sheet_a'], 0, 6, {
      selectedSheetBaselines: { sheet_a: { lastCompletedAiFloor: 0, headerOnly: true } },
      templateData: { sheet_a: sheet('表A', [['row_id', '值']]) },
      chatKey: mocks.chatIdentifier,
      isolationKey,
    });
    expect(establish.ok).toBe(true);

    const provisionalFilled = sheet('表A', [['row_id', '值'], ['1', 'a1'], ['2', 'a2']]);
    const midTag = mocks.chat[2]?.TavernDB_ACU_IsolatedData?.[isolationKey] || { _acu_storage_version: 2, storageFrame: { version: 2, logEntries: [] } };
    midTag.storageFrame = {
      version: 2,
      headRevision: 'provisional-delta-1',
      logEntries: [{
        seq: 1,
        entryId: 'provisional-delta-1',
        createdAt: Date.now(),
        source: 'manual_fill',
        targetMessageIndex: 2,
        aiFloor: 1,
        operations: [{
          kind: 'data_replace',
          data: { mate: { type: 'acu' }, sheet_a: provisionalFilled },
        }],
      }],
    };
    mocks.chat[2].TavernDB_ACU_IsolatedData = { [isolationKey]: midTag };

    const finalize = await finalizeProvisionalBridge_ACU(runId, {
      chatKey: mocks.chatIdentifier,
      isolationKey,
      nextSaveTargetIndex: 6,
    });
    expect(finalize.ok ? '' : `finalize 失败: ${finalize.error} (${finalize.diagnosticCode})`).toBe('');
    expect(finalize.ok).toBe(true);
    if (!finalize.ok) return;

    const finalizeReplayBeforeBoundary = await loadTableStateFromFramesV2Detailed_ACU(mocks.chat, isolationKey, {
      maxMessageIndex: 5,
      updateRuntimeState: false,
      compatibilityMode: 'disabled',
    });
    expect(finalizeReplayBeforeBoundary?.data?.sheet_a?.content).toEqual(provisionalFilled.content);

    const originalTag = mocks.chat[6]?.TavernDB_ACU_IsolatedData?.[isolationKey];
    expect(originalTag?.storageFrame?.checkpoint?.kind).toBe('full');
    const rebase = originalTag?.storageFrame?.perSheetCheckpoints?.sheet_a;
    expect(rebase?.timeline?.kind).toBe('sheet_rebase');
    expect(rebase?.timeline?.afterSeq).toBe(0);

    const rootTag = mocks.chat[0]?.TavernDB_ACU_IsolatedData?.[isolationKey];
    expect(rootTag?.storageFrame?.checkpoint?.kind).not.toBe('full');

    const boundaryReplay = await loadTableStateFromFramesV2Detailed_ACU(mocks.chat, isolationKey, {
      maxMessageIndex: 6,
      updateRuntimeState: false,
      compatibilityMode: 'disabled',
    });
    expect(boundaryReplay?.baseKind).toBe('full_checkpoint');
    expect(boundaryReplay?.data?.sheet_a?.content).toEqual(provisionalFilled.content);
  });

  it('rollback（零提交）：恢复原 full 根，删除临时根，bridge 元数据清除', async () => {
    mocks.chat.push(...buildV2ChatWithFormalFull());
    const isolationKey = mocks.isolationKey;
    const runId = 'run-bridge-rollback-1';

    const establish = await establishProvisionalBridge_ACU(runId, ['sheet_a'], 0, 6, {
      selectedSheetBaselines: { sheet_a: { lastCompletedAiFloor: 0, headerOnly: true } },
      templateData: { sheet_a: sheet('表A', [['row_id', '值']]) },
      chatKey: mocks.chatIdentifier,
      isolationKey,
    });
    expect(establish.ok).toBe(true);

    const rollback = await rollbackProvisionalBridge_ACU(runId, {
      chatKey: mocks.chatIdentifier,
      isolationKey,
    });
    expect(rollback.ok ? '' : `rollback 失败: ${rollback.error}`).toBe('');
    expect(rollback.ok).toBe(true);

    const originalTag = mocks.chat[6]?.TavernDB_ACU_IsolatedData?.[isolationKey];
    expect(originalTag?.storageFrame?.checkpoint?.kind).toBe('full');
    const rootTag = mocks.chat[0]?.TavernDB_ACU_IsolatedData?.[isolationKey];
    expect(rootTag?.storageFrame?.checkpoint?.kind).not.toBe('full');
    expect(rootTag?.manualCatchUpProvisionalBridge).toBeUndefined();
  });

  it('runId 不匹配时 finalize 被拒绝（fail-closed）', async () => {
    mocks.chat.push(...buildV2ChatWithFormalFull());
    const isolationKey = mocks.isolationKey;
    const runId = 'run-bridge-conflict-1';

    const establish = await establishProvisionalBridge_ACU(runId, ['sheet_a'], 0, 6, {
      selectedSheetBaselines: { sheet_a: { lastCompletedAiFloor: 0, headerOnly: true } },
      templateData: { sheet_a: sheet('表A', [['row_id', '值']]) },
      chatKey: mocks.chatIdentifier,
      isolationKey,
    });
    expect(establish.ok).toBe(true);

    const finalize = await finalizeProvisionalBridge_ACU('wrong-run-id', {
      chatKey: mocks.chatIdentifier,
      isolationKey,
      nextSaveTargetIndex: 6,
    });
    expect(finalize.ok).toBe(false);
    if (!finalize.ok) {
      expect(finalize.diagnosticCode).toBe('provisional_bridge_conflict');
    }
  });


describe('manual catch-up provisional bridge 写入准入（t5）', () => {
  function buildTransactionContext() {
    return {
      baseRevision: null,
      writeSet: [{ kind: 'sheet' as const, sheetKey: 'sheet_a' }],
      assertFresh: vi.fn(),
      runCommit: vi.fn(async (task: () => any) => task()),
    };
  }

  function buildPersistOptions(overrides: Record<string, any> = {}) {
    const afterData = {
      mate: { type: 'acu' },
      sheet_a: sheet('表A', [['row_id', '值'], ['1', 'a1']]),
    };
    return {
      source: 'manual_fill' as const,
      afterData,
      operations: [{
        kind: 'data_replace' as const,
        data: afterData,
      }],
      filledSheetKeys: ['sheet_a'],
      candidateChangedSheetKeys: ['sheet_a'],
      groupKeys: [],
      targetMessageIndex: 2,
      isolationKey: mocks.isolationKey,
      transactionContext: buildTransactionContext() as any,
      strictSave: true,
      ...overrides,
    };
  }

  beforeEach(() => {
    _resetTableWriteTransactionLocksForTest_ACU();
    mocks.chat.length = 0;
    mocks.currentJsonTableData = null;
    mocks.saveChat.mockClear();
    mocks.saveChatStrict.mockClear();
    mocks.settings.dataIsolationEnabled = false;
    mocks.settings.dataIsolationCode = '';
    mocks.chatIdentifier = 'catch-up-bridge-test-chat';
    mocks.isolationKey = '';
  });

  it('bridge 活跃时，普通 V2 写入（不带 runId）被准入拒绝，不落入 provisional 时间线', async () => {
    mocks.chat.push(...buildV2ChatWithFormalFull());
    const isolationKey = mocks.isolationKey;
    const runId = 'run-bridge-admission-1';

    const establish = await establishProvisionalBridge_ACU(runId, ['sheet_a'], 0, 6, {
      selectedSheetBaselines: { sheet_a: { lastCompletedAiFloor: 0, headerOnly: true } },
      templateData: { sheet_a: sheet('表A', [['row_id', '值']]) },
      chatKey: mocks.chatIdentifier,
      isolationKey,
    });
    expect(establish.ok).toBe(true);

    const normalResult = await persistTableMutationLogV2_ACU(buildPersistOptions({
      targetMessageIndex: 2,
    }));
    expect(normalResult.saved).toBe(false);
    expect(normalResult.error).toContain('provisional bridge 写入被拒绝');
    expect(normalResult.error).toContain('runId');
  });

  it('bridge 活跃时，匹配 runId 且目标早于原 full 边界的 bucket 写入被放行', async () => {
    mocks.chat.push(...buildV2ChatWithFormalFull());
    const isolationKey = mocks.isolationKey;
    const runId = 'run-bridge-admission-2';

    const establish = await establishProvisionalBridge_ACU(runId, ['sheet_a'], 0, 6, {
      selectedSheetBaselines: { sheet_a: { lastCompletedAiFloor: 0, headerOnly: true } },
      templateData: { sheet_a: sheet('表A', [['row_id', '值']]) },
      chatKey: mocks.chatIdentifier,
      isolationKey,
    });
    expect(establish.ok).toBe(true);

    const authorizedResult = await persistTableMutationLogV2_ACU(buildPersistOptions({
      targetMessageIndex: 2,
      manualCatchUpRunId: runId,
    }));
    expect(authorizedResult.saved).toBe(true);
    expect(authorizedResult.messageIndex).toBe(2);
  });

  it('bridge 活跃时，目标已到达原 full 边界的 bucket 被要求先 finalize', async () => {
    mocks.chat.push(...buildV2ChatWithFormalFull());
    const isolationKey = mocks.isolationKey;
    const runId = 'run-bridge-admission-3';

    const establish = await establishProvisionalBridge_ACU(runId, ['sheet_a'], 0, 6, {
      selectedSheetBaselines: { sheet_a: { lastCompletedAiFloor: 0, headerOnly: true } },
      templateData: { sheet_a: sheet('表A', [['row_id', '值']]) },
      chatKey: mocks.chatIdentifier,
      isolationKey,
    });
    expect(establish.ok).toBe(true);

    const boundaryResult = await persistTableMutationLogV2_ACU(buildPersistOptions({
      targetMessageIndex: 6,
      manualCatchUpRunId: runId,
    }));
    expect(boundaryResult.saved).toBe(false);
    expect(boundaryResult.error).toContain('必须先执行 bridge finalize');
  });

  it('recover（崩溃残留零提交）：自动 rollback 恢复原根并清除临时根与 bridge 元数据', async () => {
    mocks.chat.push(...buildV2ChatWithFormalFull());
    const isolationKey = mocks.isolationKey;
    const runId = 'run-bridge-recover-zero';

    const establish = await establishProvisionalBridge_ACU(runId, ['sheet_a'], 0, 6, {
      selectedSheetBaselines: { sheet_a: { lastCompletedAiFloor: 0, headerOnly: true } },
      templateData: { sheet_a: sheet('表A', [['row_id', '值']]) },
      chatKey: mocks.chatIdentifier,
      isolationKey,
    });
    expect(establish.ok).toBe(true);
    if (!establish.ok) return;

    const recovery = await recoverProvisionalBridgeSession_ACU({ isolationKey });

    expect(recovery.ok).toBe(true);
    if (!recovery.ok) return;
    expect(recovery.action).toBe('rolled_back');
    const chat = mocks.chat;
    const fullIndices = chat
      .map((message: any, index: number) => (!message.is_user ? index : -1))
      .filter((index: number) => index >= 0)
      .filter((index: number) => {
        const tagData = chat[index]?.TavernDB_ACU_IsolatedData?.[isolationKey];
        return tagData?.storageFrame?.checkpoint?.kind === 'full';
      });
    expect(fullIndices).toEqual([6]);
    const rootTag = chat[0]?.TavernDB_ACU_IsolatedData?.[isolationKey];
    expect(rootTag?.manualCatchUpProvisionalBridge).toBeUndefined();
    expect(rootTag?.storageFrame?.checkpoint?.kind).toBeUndefined();
  });

  it('recover（崩溃残留有提交）：自动 finalize 汇合回原根', async () => {
    mocks.chat.push(...buildV2ChatWithFormalFull());
    const isolationKey = mocks.isolationKey;
    const runId = 'run-bridge-recover-committed';

    const establish = await establishProvisionalBridge_ACU(runId, ['sheet_a'], 0, 6, {
      selectedSheetBaselines: { sheet_a: { lastCompletedAiFloor: 0, headerOnly: true } },
      templateData: { sheet_a: sheet('表A', [['row_id', '值']]) },
      chatKey: mocks.chatIdentifier,
      isolationKey,
    });
    expect(establish.ok).toBe(true);
    if (!establish.ok) return;
    const commit = await persistTableMutationLogV2_ACU(buildPersistOptions({
      targetMessageIndex: 2,
      manualCatchUpRunId: runId,
    }));
    expect(commit.saved).toBe(true);

    const recovery = await recoverProvisionalBridgeSession_ACU({ isolationKey });

    expect(recovery.ok).toBe(true);
    if (!recovery.ok) return;
    expect(recovery.action).toBe('finalized');
    const chat = mocks.chat;
    const fullIndices = chat
      .map((message: any, index: number) => (!message.is_user ? index : -1))
      .filter((index: number) => index >= 0)
      .filter((index: number) => {
        const tagData = chat[index]?.TavernDB_ACU_IsolatedData?.[isolationKey];
        return tagData?.storageFrame?.checkpoint?.kind === 'full';
      });
    expect(fullIndices).toEqual([6]);
    const originalTag = chat[6]?.TavernDB_ACU_IsolatedData?.[isolationKey];
    expect(originalTag?.storageFrame?.perSheetCheckpoints?.sheet_a?.timeline?.kind).toBe('sheet_rebase');
    expect(originalTag?.manualCatchUpProvisionalBridge).toBeUndefined();
  });

  it('bridge 活跃且自动恢复失败时，边界 compaction 被 fail-closed 阻止（provisional bridge 拓扑冻结）', async () => {
    mocks.chat.push(...buildV2ChatWithFormalFull());
    const isolationKey = mocks.isolationKey;
    const runId = 'run-bridge-compaction-guard';

    const establish = await establishProvisionalBridge_ACU(runId, ['sheet_a'], 0, 6, {
      selectedSheetBaselines: { sheet_a: { lastCompletedAiFloor: 0, headerOnly: true } },
      templateData: { sheet_a: sheet('表A', [['row_id', '值']]) },
      chatKey: mocks.chatIdentifier,
      isolationKey,
    });
    expect(establish.ok).toBe(true);
    if (!establish.ok) return;

    const rootTag = mocks.chat[0]?.TavernDB_ACU_IsolatedData?.[isolationKey];
    rootTag.manualCatchUpProvisionalBridge.chatKey = 'someone-else-chat';

    const { ensureV2BoundaryCheckpointForRetainedBuffer_ACU } = await import('../../../src/service/chat/chat-service');
    const result = await ensureV2BoundaryCheckpointForRetainedBuffer_ACU({ reason: 'auto_update', save: true });

    expect(result.success).toBe(false);
    expect(result.error).toContain('provisional bridge');
    const chat = mocks.chat;
    const originalTag = chat[6]?.TavernDB_ACU_IsolatedData?.[isolationKey];
    expect(originalTag?.storageFrame?.checkpoint?.kind).not.toBe('full');
    expect(originalTag?.recoveryBackup?.recoveryKind).toBe('manual_catch_up_provisional_bridge');
    expect(chat[0]?.TavernDB_ACU_IsolatedData?.[isolationKey]?.manualCatchUpProvisionalBridge?.phase).toBe('provisional_active');
  });


  it('finalize strict save 失败：原位回滚，返回 bridge_finalize_failed，不留下半写根或 bridge 残留', async () => {
    mocks.chat.push(...buildV2ChatWithFormalFull());
    const isolationKey = mocks.isolationKey;
    const runId = 'run-bridge-finalize-strict-fail';

    const establish = await establishProvisionalBridge_ACU(runId, ['sheet_a'], 0, 6, {
      selectedSheetBaselines: { sheet_a: { lastCompletedAiFloor: 0, headerOnly: true } },
      templateData: { sheet_a: sheet('表A', [['row_id', '值']]) },
      chatKey: mocks.chatIdentifier,
      isolationKey,
    });
    expect(establish.ok).toBe(true);
    if (!establish.ok) return;

    const provisionalFilled = sheet('表A', [['row_id', '值'], ['1', 'a1'], ['2', 'a2']]);
    const midTag = mocks.chat[2]?.TavernDB_ACU_IsolatedData?.[isolationKey] || { _acu_storage_version: 2, storageFrame: { version: 2, logEntries: [] } };
    midTag.storageFrame = {
      version: 2,
      headRevision: 'provisional-delta-strict-fail',
      logEntries: [{
        seq: 1,
        entryId: 'provisional-delta-strict-fail',
        createdAt: Date.now(),
        source: 'manual_fill',
        targetMessageIndex: 2,
        aiFloor: 1,
        operations: [{
          kind: 'data_replace',
          data: { mate: { type: 'acu' }, sheet_a: provisionalFilled },
        }],
      }],
    };
    mocks.chat[2].TavernDB_ACU_IsolatedData = { [isolationKey]: midTag };

    const rootTag = mocks.chat[0]?.TavernDB_ACU_IsolatedData?.[isolationKey];
    rootTag.manualCatchUpProvisionalBridge = {
      ...rootTag.manualCatchUpProvisionalBridge,
      lastCommittedTargetIndex: 2,
      updatedAt: Date.now(),
    };

    mocks.saveChatStrict.mockRejectedValueOnce(new Error('host save 失败'));
    const finalize = await finalizeProvisionalBridge_ACU(runId, {
      chatKey: mocks.chatIdentifier,
      isolationKey,
      nextSaveTargetIndex: 6,
    });
    expect(finalize.ok).toBe(false);
    if (!finalize.ok) {
      expect(finalize.diagnosticCode).toBe('bridge_finalize_failed');
    }

    const chat = mocks.chat;
    const originalTag = chat[6]?.TavernDB_ACU_IsolatedData?.[isolationKey];
    expect(originalTag?.storageFrame?.checkpoint?.kind).not.toBe('full');
    const rootTagAfter = chat[0]?.TavernDB_ACU_IsolatedData?.[isolationKey];
    expect(rootTagAfter?.storageFrame?.checkpoint?.kind).toBe('full');
    expect(rootTagAfter?.manualCatchUpProvisionalBridge?.phase).toBe('provisional_active');
  });

  it('请求隔离键与当前运行时隔离键不匹配时拒绝建立（作用域不匹配，无 diagnosticCode）', async () => {
    mocks.chat.push(...buildV2ChatWithFormalFull());
    const isolationKey = mocks.isolationKey;
    const runId = 'run-bridge-scope-mismatch';

    const establish = await establishProvisionalBridge_ACU(runId, ['sheet_a'], 0, 6, {
      selectedSheetBaselines: { sheet_a: { lastCompletedAiFloor: 0, headerOnly: true } },
      templateData: { sheet_a: sheet('表A', [['row_id', '值']]) },
      chatKey: mocks.chatIdentifier,
      isolationKey,
    });
    expect(establish.ok).toBe(true);
    if (!establish.ok) return;

    const otherIsolationKey = 'other-isolation-key';
    mocks.isolationKey = otherIsolationKey;

    const secondEstablish = await establishProvisionalBridge_ACU('run-bridge-scope-mismatch-2', ['sheet_a'], 0, 6, {
      selectedSheetBaselines: { sheet_a: { lastCompletedAiFloor: 0, headerOnly: true } },
      templateData: { sheet_a: sheet('表A', [['row_id', '值']]) },
      chatKey: mocks.chatIdentifier,
      isolationKey: otherIsolationKey,
    });
    expect(secondEstablish.ok).toBe(false);
    if (!secondEstablish.ok) {
      expect(secondEstablish.error).toContain('当前隔离键与请求不匹配');
      expect(secondEstablish.diagnosticCode).toBeUndefined();
    }
  });

  it('不同 isolationKey 下已存在 active bridge 时，第二个临时根被全局拒绝（provisional_bridge_conflict）', async () => {
    mocks.chat.push(...buildV2ChatWithFormalFull());
    const isolationKey = mocks.isolationKey;
    const runId = 'run-bridge-concurrent-1';

    const otherIsolationKey = 'other-isolation-key';
    const tag2 = mocks.chat[2]?.TavernDB_ACU_IsolatedData?.[isolationKey];
    tag2.manualCatchUpProvisionalBridge = {
      version: 1,
      kind: 'manual_catch_up_provisional_bridge',
      runId: 'run-bridge-concurrent-other-scope',
      chatKey: mocks.chatIdentifier,
      isolationKey: otherIsolationKey,
      selectedSheetKeys: ['sheet_a'],
      rangeStartMessageIndex: 0,
      originalFullCheckpointIndex: 6,
      phase: 'provisional_active',
      originalFullFrameFingerprint: 'fnv1a:other-scope',
      provisionalRootIndex: 0,
      lastCommittedTargetIndex: -1,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      originalFullFrame: { version: 2, logEntries: [] },
    };

    const secondEstablish = await establishProvisionalBridge_ACU('run-bridge-concurrent-2', ['sheet_a'], 0, 6, {
      selectedSheetBaselines: { sheet_a: { lastCompletedAiFloor: 0, headerOnly: true } },
      templateData: { sheet_a: sheet('表A', [['row_id', '值']]) },
      chatKey: mocks.chatIdentifier,
      isolationKey,
    });
    expect(secondEstablish.ok).toBe(false);
    if (!secondEstablish.ok) {
      expect(secondEstablish.diagnosticCode).toBe('provisional_bridge_conflict');
    }
  });


  it('统一恢复门：当前 isolationKey 有残留时自动 rollback（零提交）', async () => {
    mocks.chat.push(...buildV2ChatWithFormalFull());
    const isolationKey = mocks.isolationKey;
    const runId = 'run-bridge-gate-rollback';

    const establish = await establishProvisionalBridge_ACU(runId, ['sheet_a'], 0, 6, {
      selectedSheetBaselines: { sheet_a: { lastCompletedAiFloor: 0, headerOnly: true } },
      templateData: { sheet_a: sheet('表A', [['row_id', '值']]) },
      chatKey: mocks.chatIdentifier,
      isolationKey,
    });
    expect(establish.ok).toBe(true);
    if (!establish.ok) return;

    const gate = await ensureNoActiveProvisionalBridgeForCurrentScope_ACU({ isolationKey });
    expect(gate.ok).toBe(true);
    if (!gate.ok) return;
    expect(gate.action).toBe('rolled_back');

    const chat = mocks.chat;
    const fullIndices = chat
      .map((message: any, index: number) => (!message.is_user ? index : -1))
      .filter((index: number) => index >= 0)
      .filter((index: number) => {
        const tagData = chat[index]?.TavernDB_ACU_IsolatedData?.[isolationKey];
        return tagData?.storageFrame?.checkpoint?.kind === 'full';
      });
    expect(fullIndices).toEqual([6]);
    expect(chat[0]?.TavernDB_ACU_IsolatedData?.[isolationKey]?.manualCatchUpProvisionalBridge).toBeUndefined();
  });

  it('统一恢复门：仅其他 isolationKey 有残留时 fail-closed 阻断，不越权恢复', async () => {
    mocks.chat.push(...buildV2ChatWithFormalFull());
    const isolationKey = mocks.isolationKey;
    const runId = 'run-bridge-gate-other-scope';

    const establish = await establishProvisionalBridge_ACU(runId, ['sheet_a'], 0, 6, {
      selectedSheetBaselines: { sheet_a: { lastCompletedAiFloor: 0, headerOnly: true } },
      templateData: { sheet_a: sheet('表A', [['row_id', '值']]) },
      chatKey: mocks.chatIdentifier,
      isolationKey,
    });
    expect(establish.ok).toBe(true);
    if (!establish.ok) return;

    const otherIsolationKey = 'other-isolation-key';
    const gate = await ensureNoActiveProvisionalBridgeForCurrentScope_ACU({ isolationKey: otherIsolationKey });
    expect(gate.ok).toBe(false);
    if (!gate.ok) {
      expect(gate.recoveryRequired).toBe(true);
      expect(gate.error).toContain('其他隔离键');
    }
    expect(mocks.chat[0]?.TavernDB_ACU_IsolatedData?.[isolationKey]?.manualCatchUpProvisionalBridge?.phase).toBe('provisional_active');
  });

  it('hasActiveProvisionalBridgeAnywhere：bridge 落在同一 isolationKey 后续 V2 消息时仍能检测（不漏检）', async () => {
    mocks.chat.push(...buildV2ChatWithFormalFull());
    const isolationKey = mocks.isolationKey;
    const runId = 'run-bridge-scan-later-message';

    const tag2 = mocks.chat[2]?.TavernDB_ACU_IsolatedData?.[isolationKey];
    tag2.manualCatchUpProvisionalBridge = {
      version: 1,
      kind: 'manual_catch_up_provisional_bridge',
      runId,
      chatKey: mocks.chatIdentifier,
      isolationKey,
      selectedSheetKeys: ['sheet_a'],
      rangeStartMessageIndex: 0,
      originalFullCheckpointIndex: 6,
      phase: 'provisional_active',
      originalFullFrameFingerprint: 'fnv1a:deadbeef',
      provisionalRootIndex: 0,
      lastCommittedTargetIndex: -1,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      originalFullFrame: { version: 2, logEntries: [] },
    };

    const { hasActiveProvisionalBridgeAnywhere_ACU } = await import('../../../src/service/table/manual-catch-up-provisional-bridge');
    expect(hasActiveProvisionalBridgeAnywhere_ACU(mocks.chat)).toBe(true);
  });

  it('advanceProvisionalBridgeCommitProgress：重复目标返回 already_committed，根缺失返回 root_missing', async () => {
    mocks.chat.push(...buildV2ChatWithFormalFull());
    const isolationKey = mocks.isolationKey;
    const runId = 'run-bridge-progress-status';

    const establish = await establishProvisionalBridge_ACU(runId, ['sheet_a'], 0, 6, {
      selectedSheetBaselines: { sheet_a: { lastCompletedAiFloor: 0, headerOnly: true } },
      templateData: { sheet_a: sheet('表A', [['row_id', '值']]) },
      chatKey: mocks.chatIdentifier,
      isolationKey,
    });
    expect(establish.ok).toBe(true);
    if (!establish.ok) return;

    const first = advanceProvisionalBridgeCommitProgress_ACU(mocks.chat, isolationKey, 2);
    expect(first.ok).toBe(true);
    if (first.ok) expect(first.status).toBe('advanced');

    const retry = advanceProvisionalBridgeCommitProgress_ACU(mocks.chat, isolationKey, 2);
    expect(retry.ok).toBe(true);
    if (retry.ok) expect(retry.status).toBe('already_committed');

    const bridgeTag = mocks.chat[0]?.TavernDB_ACU_IsolatedData?.[isolationKey];
    bridgeTag.manualCatchUpProvisionalBridge.provisionalRootIndex = 999;
    const broken = advanceProvisionalBridgeCommitProgress_ACU(mocks.chat, isolationKey, 4);
    expect(broken.ok).toBe(false);
    if (!broken.ok) expect(broken.code).toBe('root_missing');
  });


  it('P6-4 双 full 拒绝建立 provisional bridge，绝不当唯一根', async () => {
    mocks.chat.push(...buildV2ChatWithFormalFull());
    const isolationKey = mocks.isolationKey;
    const redundantCheckpoint = buildCanonicalFullCheckpoint_ACU({
      createdAt: 500,
      reason: 'integrity_repair',
      data: { mate: { type: 'acu' }, sheet_a: sheet('表A', [['row_id', '值']]) },
      event: { filledSheetKeys: [], changedSheetKeys: [], groupKeys: [] },
      context: { messageIndex: 0, aiFloor: 1, isolationKey, reason: 'integrity_repair' },
    });
    if (!redundantCheckpoint.checkpoint) throw new Error('构造冗余 full 失败');
    mocks.chat[0].TavernDB_ACU_IsolatedData[isolationKey].storageFrame = {
      version: 2,
      checkpoint: redundantCheckpoint.checkpoint,
      headRevision: 'redundant-root',
      logEntries: [],
    };

    const result = await establishProvisionalBridge_ACU('run-bridge-multi-full', ['sheet_a'], 0, 6, {
      selectedSheetBaselines: { sheet_a: { lastCompletedAiFloor: 0, headerOnly: true } },
      templateData: { sheet_a: sheet('表A', [['row_id', '值']]) },
      chatKey: mocks.chatIdentifier,
      isolationKey,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.diagnosticCode).toBe('provisional_bridge_multiple_full_checkpoints');
      expect(result.error).toContain('2 个 full checkpoint');
    }
    expect(mocks.chat[0]?.TavernDB_ACU_IsolatedData?.[isolationKey]?.manualCatchUpProvisionalBridge).toBeUndefined();
    expect(mocks.chat[6]?.TavernDB_ACU_IsolatedData?.[isolationKey]?.storageFrame?.checkpoint?.kind).toBe('full');
  });

  it('P6-4 provisional root 漂移（headRevision 非本 run）时 finalize/rollback/recover 均 fail-closed', async () => {
    mocks.chat.push(...buildV2ChatWithFormalFull());
    const isolationKey = mocks.isolationKey;
    const runId = 'run-bridge-root-drift';

    const establish = await establishProvisionalBridge_ACU(runId, ['sheet_a'], 0, 6, {
      selectedSheetBaselines: { sheet_a: { lastCompletedAiFloor: 0, headerOnly: true } },
      templateData: { sheet_a: sheet('表A', [['row_id', '值']]) },
      chatKey: mocks.chatIdentifier,
      isolationKey,
    });
    expect(establish.ok).toBe(true);
    if (!establish.ok) return;

    const rootTag = mocks.chat[0]?.TavernDB_ACU_IsolatedData?.[isolationKey];
    rootTag.storageFrame.headRevision = 'foreign-revision';

    const finalize = await finalizeProvisionalBridge_ACU(runId, {
      chatKey: mocks.chatIdentifier,
      isolationKey,
      nextSaveTargetIndex: 6,
    });
    expect(finalize.ok).toBe(false);
    if (!finalize.ok) {
      expect(finalize.diagnosticCode).toBe('provisional_recovery_required');
      expect(finalize.error).toContain('临时根拓扑不匹配');
    }

    const rollback = await rollbackProvisionalBridge_ACU(runId, { isolationKey });
    expect(rollback.ok).toBe(false);
    if (!rollback.ok) {
      expect(rollback.error).toContain('临时根拓扑不匹配');
    }

    const recovery = await recoverProvisionalBridgeSession_ACU({ isolationKey });
    expect(recovery.ok).toBe(false);
    if (!recovery.ok) {
      expect(recovery.recoveryRequired).toBe(true);
      expect(recovery.error).toContain('临时根拓扑不匹配');
    }
  });

});

});
