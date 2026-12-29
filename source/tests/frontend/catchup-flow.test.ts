import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  chatId: 'story-1.jsonl',
  isolationKey: 'iso-1',
  hasRuntime: true,
  displayData: {
    sheet_1: { name: '角色表' },
    sheet_2: { name: '事件表' },
  } as Record<string, any>,
  planResult: {
    success: true,
    plan: {
      targetAiFloor: 10,
      planSignature: 'sig-1',
      waves: [{ startAiFloor: 5, endAiFloor: 10, sheetKeys: ['sheet_1', 'sheet_2'] }],
    },
  } as any,
  orchestrateResult: {
    success: true,
    outcome: 'completed',
    committedBucketCount: 2,
    committedDataBucketCount: 2,
  } as any,
  refreshResult: { degraded: false } as any,
}));

vi.mock('../../src/service/runtime/state-manager', () => ({
  settings_ACU: { skipUpdateFloors: 0 },
  get currentChatFileIdentifier_ACU() { return state.chatId; },
  getCurrentIsolationKey_ACU: () => state.isolationKey,
  requestTableFillStop_ACU: vi.fn(),
  _set_manualExtraHint_ACU: vi.fn(),
  _set_wasStoppedByUser_ACU: vi.fn(),
}));
vi.mock('../../src/service/settings/settings-readers', () => ({
  getCurrentTableDisplayData_ACU: () => state.displayData,
  getCurrentWorldbookConfig_ACU: () => ({ injectionTarget: 'character' }),
  hasRuntimeTableData_ACU: () => state.hasRuntime,
}));
vi.mock('../../src/service/template/chat-scope', () => ({
  getSortedSheetKeys_ACU: (obj: Record<string, any>) => Object.keys(obj || {}),
}));
vi.mock('../../src/service/table/update-orchestrator', () => ({
  prepareManualCatchUpPlan_ACU: vi.fn(async () => state.planResult),
  orchestrateManualCatchUp_ACU: vi.fn(async () => state.orchestrateResult),
  orchestrateManualUpdate_ACU: vi.fn(async () => ({ success: true })),
}));
vi.mock('../../src/service/table/manual-refill-session', () => ({
  readManualRefillSession_ACU: vi.fn(() => null),
}));
vi.mock('../../src/service/table/table-storage-strategy', () => ({
  reloadStorageProvider: vi.fn(async () => ({ ok: true })),
}));
vi.mock('../../src/service/chat/chat-service', () => ({
  getChatArray_ACU: vi.fn(() => []),
  restoreInterruptedManualRefill_ACU: vi.fn(async () => undefined),
}));
vi.mock('../../src/service/worldbook/pipeline', () => ({
  refreshMergedDataAndNotify_ACU: vi.fn(async () => state.refreshResult),
}));
vi.mock('../../src/service/worldbook/worldbook-service', () => ({
  getCurrentCharPrimaryLorebook_ACU: vi.fn(async () => '主世界书'),
}));
vi.mock('../../src/service/table/table-history', () => ({
  collectV2CheckpointFloorsFromChat_ACU: vi.fn(() => []),
}));

import { executeCatchUp, previewCatchUpPlan, retrySyncOnly } from '../../src/frontend/runtime/catchup';
import { clearFrontendSnapshotCacheForTests, getFrontendSyncPending } from '../../src/frontend/runtime/snapshot';

describe('新前端追平完整流程与保护边界', () => {
  beforeEach(() => {
    clearFrontendSnapshotCacheForTests();
    state.chatId = 'story-1.jsonl';
    state.isolationKey = 'iso-1';
    state.hasRuntime = true;
    state.displayData = { sheet_1: { name: '角色表' }, sheet_2: { name: '事件表' } };
    state.orchestrateResult = {
      success: true,
      outcome: 'completed',
      committedBucketCount: 2,
      committedDataBucketCount: 2,
    };
    state.refreshResult = { degraded: false };
  });

  it('选两张表 → 预览范围 → 执行成功', async () => {
    const previewRes = await previewCatchUpPlan(['sheet_1', 'sheet_2']);
    expect(previewRes.ok).toBe(true);
    if (!previewRes.ok) return;
    expect(previewRes.preview.waves[0].sheetNames).toEqual(['角色表', '事件表']);

    const outcome = await executeCatchUp(previewRes.preview, { abortController: new AbortController() });
    expect(outcome.ok).toBe(true);
    expect(outcome.status).toBe('completed');
    expect(outcome.message).toContain('2 段');
  });

  it('预览后切换聊天会阻断写入', async () => {
    const previewRes = await previewCatchUpPlan(['sheet_1', 'sheet_2']);
    expect(previewRes.ok).toBe(true);
    if (!previewRes.ok) return;

    state.chatId = 'story-2.jsonl';
    const outcome = await executeCatchUp(previewRes.preview, { abortController: new AbortController() });
    expect(outcome.ok).toBe(false);
    expect(outcome.status).toBe('context_changed');
  });

  it('同步挂起后可仅重试同步且不重新调用模型', async () => {
    const previewRes = await previewCatchUpPlan(['sheet_1']);
    expect(previewRes.ok).toBe(true);
    if (!previewRes.ok) return;

    state.orchestrateResult = { success: false, outcome: 'sync_pending', error: '世界书忙' };
    const fail = await executeCatchUp(previewRes.preview, { abortController: new AbortController() });
    expect(fail.status).toBe('sync_pending');
    expect(getFrontendSyncPending()).toBe('世界书忙');

    const retried = await retrySyncOnly();
    expect(retried.ok).toBe(true);
    expect(getFrontendSyncPending()).toBeNull();
  });

  it('用户停止后明确汇报已保留段数', async () => {
    const previewRes = await previewCatchUpPlan(['sheet_1', 'sheet_2']);
    expect(previewRes.ok).toBe(true);
    if (!previewRes.ok) return;

    const ac = new AbortController();
    ac.abort();
    state.orchestrateResult = { success: false, outcome: 'stopped', committedBucketCount: 1, committedDataBucketCount: 1 };
    const outcome = await executeCatchUp(previewRes.preview, { abortController: ac });
    expect(outcome.status).toBe('stopped');
    expect(outcome.message).toContain('已保留');
  });
});
