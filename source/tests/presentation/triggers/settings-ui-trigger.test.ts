import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  wasStopped: false,
  chatId: 'test-chat',
  executePlan: vi.fn(),
  logSkip: vi.fn(),
  buildPlan: vi.fn(() => ({ tablesToUpdate: [{ sheetKey: 'sheet_0' }], updateGroups: { group_1: {} } })),
  getChat: vi.fn(() => [{ is_user: true }, { is_user: false }]),
  preCheck: { canProceed: true, reason: '' },
  refreshWb: vi.fn(async () => [] as any[]),
  runEndListeners: new Set<() => void>(),
  runStaging: vi.fn(async () => ({ success: true, failedGroups: [] })),
  templateOperations: [] as Promise<unknown>[],
  runtimeLoad: null as Promise<unknown> | null,
  storageReady: true,
  notifyFillStart: vi.fn(),
}));

// 自动填表「已处理集合」的内存替身（真实实现走 window + localStorage，本文件只验接线）
const guardStore = vi.hoisted(() => ({ fill: new Map<string, any>() }));

vi.mock('../../../src/service/runtime/state-manager', () => ({
  isAutoUpdatingCard_ACU: false,
  get wasStoppedByUser_ACU() { return m.wasStopped; },
  _set_isAutoUpdatingCard_ACU: vi.fn(),
  NEW_MESSAGE_DEBOUNCE_DELAY_ACU: 500, abortAllActiveRequests_ACU: vi.fn(),
  allChatMessages_ACU: [{ is_user: true }, { is_user: false }], coreApisAreReady_ACU: true,
  currentJsonTableData_ACU: { sheet_0: {} }, getCurrentIsolationKey_ACU: vi.fn(() => ''),
  getAutoFillStopEpoch_ACU: () => 0,
  lastTotalAiMessages_ACU: 1, settings_ACU: { autoUpdateEnabled: true, maxConcurrentGroups: 1, toastMuteEnabled: true },
  get currentChatFileIdentifier_ACU() { return m.chatId; },
  _set_coreApisAreReady_ACU: vi.fn(), _set_lastTotalAiMessages_ACU: vi.fn(),
  _set_manualExtraHint_ACU: vi.fn(), _set_wasStoppedByUser_ACU: vi.fn(),
  onTableFillRunEnded_ACU: (listener: () => void) => { m.runEndListeners.add(listener); return () => { m.runEndListeners.delete(listener); }; },
}));
vi.mock('../../../src/service/table/update-scheduler', () => ({
  checkAutoUpdatePreConditions_ACU: vi.fn(() => m.preCheck),
  handleFloorIncreaseDelay_ACU: vi.fn(async () => undefined),
  buildAutoUpdatePlan_ACU: (...args: any[]) => m.buildPlan(...args),
  executeAutoUpdatePlan_ACU: (...args: any[]) => m.executePlan(...args),
}));
vi.mock('../../../src/service/chat/chat-service', () => ({ getChatArray_ACU: (...args: any[]) => m.getChat(...args), saveChatToHost_ACU: vi.fn() }));
vi.mock('../../../src/shared/runtime-performance', () => ({ startRuntimePerformanceSpan_ACU: vi.fn(() => ({ id: 'span', end: vi.fn() })) }));
vi.mock('../../../src/shared/trigger-diagnostics', () => ({ logAutoFillSkip_ACU: (...args: any[]) => m.logSkip(...args) }));
vi.mock('../../../src/service/template/chat-scope', () => ({ getSortedSheetKeys_ACU: vi.fn(() => ['sheet_0']) }));
vi.mock('../../../src/service/table/storage-mode', () => ({ isSqliteMode: vi.fn(() => true) }));
vi.mock('../../../src/presentation/theme/toast', () => ({ showToastr_ACU: vi.fn() }));
vi.mock('../../../src/shared/utils', () => ({ logDebug_ACU: vi.fn(), logError_ACU: vi.fn(), logWarn_ACU: vi.fn(), isSummaryOrOutlineTable_ACU: vi.fn() }));
vi.mock('../../../src/service/worldbook/pipeline', () => ({ loadAllChatMessages_ACU: vi.fn(), updateReadableLorebookEntry_ACU: vi.fn() }));
vi.mock('../../../src/shared/env', () => ({ topLevelWindow_ACU: { AutoCardUpdaterAPI: { _notifyTableFillStart: m.notifyFillStart } } }));
vi.mock('../../../src/presentation/triggers/settings-ui-sync/settings-ui-config', () => ({ purgeOldLayerData_ACU: vi.fn() }));
vi.mock('../../../src/service/table/update-orchestrator', () => ({
  executeAutoFillStagingGroups_ACU: (...args: any[]) => m.runStaging(...args),
  processGroupedRuntimeChunk_ACU: vi.fn(),
  refreshCommittedWorldbook_ACU: (...args: any[]) => m.refreshWb(...args),
}));
vi.mock('../../../src/service/table/table-storage-strategy', () => ({
  getStorageProvider: vi.fn(() => ({ getCurrentData: vi.fn(() => ({ sheet_0: {} })) })),
  getPendingStorageRuntimeLoad_ACU: () => m.runtimeLoad,
  isStorageRuntimeReadyForSyncRead_ACU: () => m.storageReady,
}));
vi.mock('../../../src/service/template/template-preset-service', () => ({
  getPendingChatTemplateReconciliations_ACU: () => m.templateOperations,
}));
vi.mock('../../../src/data/storage/optimization-cache-storage', () => ({
  saveOptimizationBaseToCache_ACU: vi.fn(),
  loadOptimizationBaseFromCache_ACU: vi.fn(() => null),
  findAutoOptimizationProcessedEntry_ACU: vi.fn(() => null),
  recordAutoOptimizationProcessed_ACU: vi.fn(() => null),
  findAutoTableFillProcessedEntry_ACU: (messageId: any) => guardStore.fill.get(String(messageId)) || null,
  recordAutoTableFillProcessed_ACU: (payload: any) => {
    if (payload?.messageId === null || payload?.messageId === undefined) return null;
    const entry = { ...payload, messageId: String(payload.messageId) };
    guardStore.fill.set(entry.messageId, entry);
    return entry;
  },
}));

async function settleMicrotasks() { await Promise.resolve(); await Promise.resolve(); }

describe('triggerAutomaticUpdateIfNeeded_ACU 并发补跑', () => {
  beforeEach(() => {
    m.wasStopped = false;
    m.chatId = 'test-chat';
    m.executePlan.mockReset().mockResolvedValue({ totalGroups: 0, failedGroups: 0, errors: [] });
    m.logSkip.mockReset();
    m.buildPlan.mockReset();
    m.preCheck = { canProceed: true, reason: '' };
    m.templateOperations = [];
    m.runtimeLoad = null;
    m.storageReady = true;
    m.notifyFillStart.mockClear();
  });

  it('前置检查失败时记录稳定原因码到诊断日志', async () => {
    m.preCheck = { canProceed: false, reason: 'Pre-flight checks failed.', code: 'runtime_not_ready' };
    const { triggerAutomaticUpdateIfNeeded_ACU } = await import('../../../src/presentation/triggers/settings-ui-sync/settings-ui-trigger');
    await triggerAutomaticUpdateIfNeeded_ACU();
    await settleMicrotasks();
    expect(m.logSkip).toHaveBeenCalledWith('preconditions_failed', expect.objectContaining({
      preconditionReason: 'runtime_not_ready',
    }));
    // fail-closed：前置检查失败时只记录一次 skip，不构建也不执行更新计划。
    expect(m.logSkip).toHaveBeenCalledTimes(1);
    expect(m.buildPlan).not.toHaveBeenCalled();
    expect(m.executePlan).not.toHaveBeenCalled();
  });

  it.each(['template', 'storage'])('首次自动填表等待 %s 就绪再规划', async pendingKind => {
    let release!: () => void;
    const operation = new Promise<void>(resolve => { release = resolve; });
    const finished = operation.then(() => {
      m.templateOperations = [];
      m.runtimeLoad = null;
      m.preCheck = { canProceed: true, reason: '' };
    });
    if (pendingKind === 'template') m.templateOperations = [finished];
    else m.runtimeLoad = finished;
    m.preCheck = { canProceed: false, reason: 'Pre-flight checks failed.', code: 'runtime_not_ready' } as any;
    m.executePlan.mockResolvedValue({ failedGroups: 0, errors: [] });
    const { triggerAutomaticUpdateIfNeeded_ACU } = await import('../../../src/presentation/triggers/settings-ui-sync/settings-ui-trigger');

    const run = triggerAutomaticUpdateIfNeeded_ACU();
    await settleMicrotasks();
    expect(m.buildPlan).not.toHaveBeenCalled();
    release();
    await run;

    expect(m.buildPlan).toHaveBeenCalledTimes(1);
    expect(m.executePlan).toHaveBeenCalledTimes(1);
  });

  it('存储重载失败后不使用旧表构建自动填表计划', async () => {
    const { triggerAutomaticUpdateIfNeeded_ACU } = await import('../../../src/presentation/triggers/settings-ui-sync/settings-ui-trigger');
    m.runtimeLoad = Promise.resolve().then(() => {
      m.runtimeLoad = null;
      m.storageReady = false;
    });
    await triggerAutomaticUpdateIfNeeded_ACU();

    expect(m.buildPlan).not.toHaveBeenCalled();
    expect(m.logSkip).toHaveBeenCalledWith('preconditions_failed', { preconditionReason: 'runtime_not_ready' });
  });

  it('重新生成时立即作废尚未就绪的自动填表，迟到的模板结果不会启动旧轮', async () => {
    let release!: () => void;
    m.templateOperations = [new Promise<void>(resolve => { release = resolve; })];
    const { invalidateAutoUpdateScheduling_ACU, triggerAutomaticUpdateIfNeeded_ACU } = await import('../../../src/presentation/triggers/settings-ui-sync/settings-ui-trigger');
    const outdated = triggerAutomaticUpdateIfNeeded_ACU();
    await settleMicrotasks();

    invalidateAutoUpdateScheduling_ACU();
    await outdated;
    expect(m.buildPlan).not.toHaveBeenCalled();

    m.templateOperations = [];
    await triggerAutomaticUpdateIfNeeded_ACU();
    release();
    expect(m.buildPlan).toHaveBeenCalledTimes(1);
  });

  it('跨存档点的自动填表只向卡片前端发一次开始通知', async () => {
    m.runStaging.mockImplementationOnce(async (_groups, _mode, options) => {
      options.onProgress({ phase: 'calling_ai' });
      options.onProgress({ phase: 'calling_ai' });
      return { success: true, failedGroups: [] };
    });
    m.executePlan.mockImplementationOnce(async (_plan, _settings, _setUpdating, ops) => {
      await ops.processStagingGroupedUpdates([], 'auto_independent', {});
      return { totalGroups: 1, failedGroups: 0, errors: [] };
    });
    const { triggerAutomaticUpdateIfNeeded_ACU } = await import('../../../src/presentation/triggers/settings-ui-sync/settings-ui-trigger');
    await triggerAutomaticUpdateIfNeeded_ACU();

    expect(m.notifyFillStart).toHaveBeenCalledTimes(1);
  });

  it('执行中到达多个触发时合并为一次后续执行', async () => {
    let releaseFirst!: () => void;
    let releaseFollowUp!: () => void;
    m.executePlan
      .mockImplementationOnce(() => new Promise(resolve => { releaseFirst = () => resolve({ failedGroups: 0, errors: [], autoMergeTriggered: false, autoMergeSuccess: false }); }))
      .mockImplementationOnce(() => new Promise(resolve => { releaseFollowUp = () => resolve({ failedGroups: 0, errors: [], autoMergeTriggered: false, autoMergeSuccess: false }); }));

    const { triggerAutomaticUpdateIfNeeded_ACU } = await import('../../../src/presentation/triggers/settings-ui-sync/settings-ui-trigger');
    const first = triggerAutomaticUpdateIfNeeded_ACU({ runId: 'first' });
    await settleMicrotasks();
    await triggerAutomaticUpdateIfNeeded_ACU({ runId: 'second' });
    await triggerAutomaticUpdateIfNeeded_ACU({ runId: 'third' });
    expect(m.logSkip).toHaveBeenCalledWith('auto_update_coalesced', { inFlight: true });

    releaseFirst();
    await first;
    await settleMicrotasks();
    expect(m.executePlan).toHaveBeenCalledTimes(2);
    releaseFollowUp();
    await settleMicrotasks();
  });

  it('R9-18：登记跟发后切换了聊天，在途填表结束时不在新聊天上补跑', async () => {
    let releaseFirst!: () => void;
    m.executePlan.mockImplementationOnce(() => new Promise(resolve => {
      releaseFirst = () => resolve({ failedGroups: 0, errors: [], autoMergeTriggered: false, autoMergeSuccess: false });
    }));

    const { triggerAutomaticUpdateIfNeeded_ACU } = await import('../../../src/presentation/triggers/settings-ui-sync/settings-ui-trigger');
    const first = triggerAutomaticUpdateIfNeeded_ACU();
    await settleMicrotasks();
    await triggerAutomaticUpdateIfNeeded_ACU();
    m.chatId = 'other-chat';

    releaseFirst();
    await first;
    await settleMicrotasks();

    expect(m.executePlan).toHaveBeenCalledTimes(1);
  });

  it('手动填表 / 追平占着「正在填表」时被拦下：那一轮结束后补跑一次；结束时已换了聊天就不补（D07-02）', async () => {
    m.executePlan.mockResolvedValue({ failedGroups: 0, errors: [], autoMergeTriggered: false, autoMergeSuccess: false });
    const { triggerAutomaticUpdateIfNeeded_ACU } = await import('../../../src/presentation/triggers/settings-ui-sync/settings-ui-trigger');
    const endRun = async () => { [...m.runEndListeners].forEach(listener => listener()); await settleMicrotasks(); await settleMicrotasks(); };

    m.preCheck = { canProceed: false, reason: 'Pre-flight checks failed.', code: 'update_in_flight' } as any;
    await triggerAutomaticUpdateIfNeeded_ACU();
    await settleMicrotasks();
    expect(m.executePlan).not.toHaveBeenCalled();
    m.preCheck = { canProceed: true, reason: '' };
    await endRun();
    expect(m.executePlan).toHaveBeenCalledTimes(1);
    await endRun();
    expect(m.executePlan).toHaveBeenCalledTimes(1);

    m.preCheck = { canProceed: false, reason: 'Pre-flight checks failed.', code: 'update_in_flight' } as any;
    await triggerAutomaticUpdateIfNeeded_ACU();
    m.preCheck = { canProceed: true, reason: '' };
    m.chatId = 'other-chat';
    await endRun();
    expect(m.executePlan).toHaveBeenCalledTimes(1);
  });

  it('跨根分段每段各用一个中止信号：前一段因目标失效被中止，不连带让后面本可执行的段直接放弃（协调者存疑 4）', async () => {
    m.executePlan.mockImplementationOnce(async (_plan: any, _settings: any, _setUpdating: any, ops: any) => {
      await ops.processStagingGroupedUpdates([], 'auto_independent', {});
      await ops.processStagingGroupedUpdates([], 'auto_independent', {});
      return { totalGroups: 2, failedGroups: 0, errors: [], autoMergeTriggered: false, autoMergeSuccess: false };
    });
    m.runStaging.mockClear();
    const { triggerAutomaticUpdateIfNeeded_ACU } = await import('../../../src/presentation/triggers/settings-ui-sync/settings-ui-trigger');
    await triggerAutomaticUpdateIfNeeded_ACU();

    const [first, second] = m.runStaging.mock.calls.map((call: any[]) => call[2].abortController);
    expect(first).toBeInstanceOf(AbortController);
    expect(second).not.toBe(first);
  });

  it('用户停止后清除 pending 触发而不补跑', async () => {
    let releaseFirst!: () => void;
    m.executePlan.mockImplementationOnce(() => new Promise(resolve => {
      releaseFirst = () => resolve({
        failedGroups: 0,
        errors: [],
        autoMergeTriggered: false,
        autoMergeSuccess: false,
      });
    }));

    const { triggerAutomaticUpdateIfNeeded_ACU } = await import('../../../src/presentation/triggers/settings-ui-sync/settings-ui-trigger');
    const first = triggerAutomaticUpdateIfNeeded_ACU();
    await settleMicrotasks();
    await triggerAutomaticUpdateIfNeeded_ACU();
    m.wasStopped = true;

    releaseFirst();
    await first;
    await settleMicrotasks();

    expect(m.executePlan).toHaveBeenCalledTimes(1);
    expect(m.logSkip).toHaveBeenCalledWith('auto_update_coalesced', { inFlight: true });
  });

  it('自动填表入口复位 wasStoppedByUser（e6f8ef38：残留 true 会永久 user_aborted 死锁）', async () => {
    const { triggerAutomaticUpdateIfNeeded_ACU } = await import('../../../src/presentation/triggers/settings-ui-sync/settings-ui-trigger');
    const { _set_wasStoppedByUser_ACU } = await import('../../../src/service/runtime/state-manager');
    await triggerAutomaticUpdateIfNeeded_ACU();
    await settleMicrotasks();
    // 本文件唯一 setter 调用点=入口复位行；删源码该行此断言即红。
    expect(_set_wasStoppedByUser_ACU).toHaveBeenCalledWith(false);
  });
});

// ═══ [W3] 自动填表回声防重：同一楼第二条 GENERATION_ENDED 不再拉起填表 ═══
describe('triggerAutomaticUpdateIfNeeded_ACU 回声防重', () => {
  const okResult = { success: true, totalGroups: 1, failedGroups: 0, errors: [] };

  function twoFloorChat(aiMessageId: number | null) {
    return [
      { is_user: true, message_id: 10, mes: '玩家行动' },
      { is_user: false, message_id: aiMessageId, mes: '夜色漫过屋檐。' },
    ];
  }

  beforeEach(() => {
    guardStore.fill.clear();
    m.wasStopped = false;
    m.executePlan.mockReset();
    m.logSkip.mockReset();
    m.buildPlan.mockReset();
    m.preCheck = { canProceed: true, reason: '' };
    m.getChat.mockImplementation(() => twoFloorChat(11));
  });

  it('①首轮成功提交后登记该楼；同一 messageId 的第二条回声触发直接跳过（不构建计划、不调 AI）', async () => {
    const { triggerAutomaticUpdateIfNeeded_ACU } = await import('../../../src/presentation/triggers/settings-ui-sync/settings-ui-trigger');
    m.executePlan.mockResolvedValue(okResult);

    await triggerAutomaticUpdateIfNeeded_ACU();
    await settleMicrotasks();
    expect(m.executePlan).toHaveBeenCalledTimes(1);
    expect(guardStore.fill.has('11')).toBe(true);

    // 宿主对本楼再派发一条 GENERATION_ENDED（无配对上下文 → 门控放行）
    await triggerAutomaticUpdateIfNeeded_ACU();
    await settleMicrotasks();
    expect(m.executePlan).toHaveBeenCalledTimes(1);
    expect(m.buildPlan).toHaveBeenCalledTimes(1);
    expect(m.logSkip).toHaveBeenCalledWith('duplicate_auto_fill_ended', expect.objectContaining({
      messageId: 11,
      resolvedMessageIndex: 1,
    }));
  });

  it('②正文替换写回改了同一楼内容后，回声填表仍跳过（messageId 级判重不被内容联动误发）', async () => {
    const { triggerAutomaticUpdateIfNeeded_ACU } = await import('../../../src/presentation/triggers/settings-ui-sync/settings-ui-trigger');
    m.executePlan.mockResolvedValue(okResult);

    await triggerAutomaticUpdateIfNeeded_ACU();
    await settleMicrotasks();
    expect(m.executePlan).toHaveBeenCalledTimes(1);

    // 模拟正文自动替换把同一 messageId 的楼层内容改掉（内容基准会把它骗成「新内容」）
    m.getChat.mockImplementation(() => [
      { is_user: true, message_id: 10, mes: '玩家行动' },
      { is_user: false, message_id: 11, mes: '★正文替换链改写后的新内容★' },
    ]);

    await triggerAutomaticUpdateIfNeeded_ACU();
    await settleMicrotasks();
    expect(m.executePlan).toHaveBeenCalledTimes(1);
  });

  it('③新 messageId（新一轮生成）正常触发，不被上一楼记录拦截', async () => {
    const { triggerAutomaticUpdateIfNeeded_ACU } = await import('../../../src/presentation/triggers/settings-ui-sync/settings-ui-trigger');
    m.executePlan.mockResolvedValue(okResult);

    await triggerAutomaticUpdateIfNeeded_ACU();
    await settleMicrotasks();
    expect(guardStore.fill.has('11')).toBe(true);

    m.getChat.mockImplementation(() => [
      { is_user: true, message_id: 10 },
      { is_user: false, message_id: 11 },
      { is_user: true, message_id: 12 },
      { is_user: false, message_id: 13 },
    ]);
    await triggerAutomaticUpdateIfNeeded_ACU();
    await settleMicrotasks();

    expect(m.executePlan).toHaveBeenCalledTimes(2);
    expect(guardStore.fill.has('13')).toBe(true);
  });

  it('④拿不到 message_id 时判重完全失效（一律放行，保持既有行为）', async () => {
    const { triggerAutomaticUpdateIfNeeded_ACU } = await import('../../../src/presentation/triggers/settings-ui-sync/settings-ui-trigger');
    m.getChat.mockImplementation(() => twoFloorChat(null));
    m.executePlan.mockResolvedValue(okResult);

    await triggerAutomaticUpdateIfNeeded_ACU();
    await settleMicrotasks();
    await triggerAutomaticUpdateIfNeeded_ACU();
    await settleMicrotasks();

    expect(m.executePlan).toHaveBeenCalledTimes(2);
    expect(guardStore.fill.size).toBe(0);
  });

  it('空计划（本轮无表到期）不登记：回声仍走原有 no_tables_due 判定，不会被误标成已填完', async () => {
    const { triggerAutomaticUpdateIfNeeded_ACU } = await import('../../../src/presentation/triggers/settings-ui-sync/settings-ui-trigger');
    m.buildPlan.mockImplementation(() => ({ tablesToUpdate: [], updateGroups: {}, boundary: { fullCheckpointIndices: [], requiresBoundaryStaging: false } }));

    await triggerAutomaticUpdateIfNeeded_ACU();
    await settleMicrotasks();

    expect(m.executePlan).not.toHaveBeenCalled();
    expect(m.logSkip).toHaveBeenCalledWith('no_tables_due', expect.anything());
    expect(guardStore.fill.size).toBe(0);
  });

  it('部分分组失败不登记：回声保留为合法重试路径', async () => {
    const { triggerAutomaticUpdateIfNeeded_ACU } = await import('../../../src/presentation/triggers/settings-ui-sync/settings-ui-trigger');
    m.executePlan.mockResolvedValue({ success: false, totalGroups: 2, failedGroups: 1, errors: ['group_1 失败'] });

    await triggerAutomaticUpdateIfNeeded_ACU();
    await settleMicrotasks();
    expect(guardStore.fill.size).toBe(0);

    await triggerAutomaticUpdateIfNeeded_ACU();
    await settleMicrotasks();
    expect(m.executePlan).toHaveBeenCalledTimes(2);
  });

  it('表格已保存、只是世界书刷新失败：照常登记本楼，并弹一条告警说明无需重新填表', async () => {
    const { triggerAutomaticUpdateIfNeeded_ACU } = await import('../../../src/presentation/triggers/settings-ui-sync/settings-ui-trigger');
    const { showToastr_ACU } = await import('../../../src/presentation/theme/toast');
    const message = '表格已保存，但世界书刷新失败：超时。请仅重试世界书同步，无需重新填表。';
    m.executePlan.mockResolvedValue({
      success: true, totalGroups: 1, failedGroups: 0, errors: [],
      postCommitWarnings: [{ code: 'worldbook_sync_failed', message }, { code: 'worldbook_sync_failed', message }],
    });

    await triggerAutomaticUpdateIfNeeded_ACU();
    await settleMicrotasks();

    expect(guardStore.fill.size).toBe(1);
    expect(showToastr_ACU).toHaveBeenCalledWith('warning', message);
  });

  it('收尾刷新世界书失败不抛错，而是把告警交回调度层', async () => {
    const { triggerAutomaticUpdateIfNeeded_ACU } = await import('../../../src/presentation/triggers/settings-ui-sync/settings-ui-trigger');
    const warning = { code: 'worldbook_sync_failed', message: '表格已保存，但世界书刷新失败：x' };
    m.refreshWb.mockResolvedValueOnce([warning]);
    let refreshOutcome: any;
    m.executePlan.mockImplementation(async (_plan: any, _settings: any, _setUpdating: any, ops: any) => {
      refreshOutcome = await ops.refreshData();
      return { success: true, totalGroups: 1, failedGroups: 0, errors: [] };
    });

    await triggerAutomaticUpdateIfNeeded_ACU();
    await settleMicrotasks();

    expect(m.refreshWb).toHaveBeenCalledWith({ sheet_0: {} });
    expect(refreshOutcome).toEqual({ postCommitWarnings: [warning] });
  });

  it('用户终止本轮不登记（避免把没填完的楼层标成已填）', async () => {
    const { triggerAutomaticUpdateIfNeeded_ACU } = await import('../../../src/presentation/triggers/settings-ui-sync/settings-ui-trigger');
    m.executePlan.mockImplementation(async () => {
      m.wasStopped = true;
      return { success: true, totalGroups: 1, failedGroups: 0, errors: [] };
    });

    await triggerAutomaticUpdateIfNeeded_ACU();
    await settleMicrotasks();
    expect(guardStore.fill.size).toBe(0);
  });

  it('手动填表入口不挂在自动守卫链路上（守卫只在自动入口一处生效）', async () => {
    const triggerSource = readFileSync('src/presentation/triggers/settings-ui-sync/settings-ui-trigger.ts', 'utf8');
    const manualSource = readFileSync('src/presentation/triggers/update-process.ts', 'utf8');

    // 判重调用点在自动入口里恰好一次；手动/补填实现文件完全不引用守卫
    expect(triggerSource.match(/shouldSkipDuplicateAutoTableFill_ACU\(/g) || []).toHaveLength(1);
    expect(manualSource).not.toContain('auto-fill-echo-guard');
    expect(manualSource).not.toContain('shouldSkipDuplicateAutoTableFill_ACU');
  });
});
