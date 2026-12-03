// @vitest-environment jsdom

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  markChatChangedForEndedGate: vi.fn(),
  markStoppedSendForRetry: vi.fn(),
  isRetryOfStoppedSend: vi.fn(() => false),
  chatChanged: undefined as undefined | ((name: string) => Promise<void>),
  chatMutationHandler: undefined as undefined | ((data: any) => Promise<void>),
  messageDeletedHandler: undefined as undefined | ((data: any) => Promise<void>),
  chatDeletedHandler: undefined as undefined | ((name?: any) => void),
  messageSentHandler: undefined as undefined | ((messageId: any) => void),
  generationStartedHandler: undefined as undefined | ((type: any, params: any, dryRun: any) => void),
  generationStoppedHandler: undefined as undefined | (() => void),
  generationEndedHandler: undefined as undefined | ((...args: any[]) => void),
  afterCommandsHandler: undefined as undefined | ((type: any, params: any, dryRun: any) => void),
  settingsReadyHandler: undefined as undefined | (() => void),
  mvuStartedHandler: undefined as undefined | ((...args: any[]) => void),
  mvuEndedHandler: undefined as undefined | ((...args: any[]) => void),
  currentChatKey: '',
  api: {
    chat: [] as any[],
    chatId: '',
    // 桥接线全集：init.ts 逐个 if (eventTypes.X) 注册，mock 缺一个对应分支就整段不可达（V4-e）。
    eventTypes: {
      CHAT_CHANGED: 'chat',
      CHAT_DELETED: 'chatdeleted',
      MESSAGE_DELETED: 'deleted',
      MESSAGE_SWIPED: 'swiped',
      MESSAGE_SENT: 'messagesent',
      CHAT_COMPLETION_SETTINGS_READY: 'settingsready',
      GENERATION_STARTED: 'genstarted',
      GENERATION_STOPPED: 'genstopped',
      GENERATION_ENDED: 'genended',
      GENERATION_AFTER_COMMANDS: 'aftercommands',
    },
    eventSource: { on: vi.fn(), makeFirst: vi.fn(), makeLast: vi.fn(), emit: vi.fn() },
  } as any,
  gate: { lastUserMessageId: 7 as any, lastUserMessageText: 'stale', lastUserMessageAt: 1, lastUserSendIntentAt: 2, lastGeneration: { stale: true } as any, generationSeq: 0, activeGenerations: [] as any[] },
  resetTakeover: vi.fn(), releaseGreenlights: vi.fn(), dispose: vi.fn(), setData: vi.fn(), setTables: vi.fn(), setMessages: vi.fn(), setTotal: vi.fn(), setChat: vi.fn(),
  setChatMutationTimer: vi.fn(),
  notify: vi.fn(), resetScript: vi.fn(), loadPreset: vi.fn(), loadAgentControl: vi.fn(async () => undefined), loadMessages: vi.fn(), refresh: vi.fn(),
  preload: vi.fn(), shouldRebuild: vi.fn(), rebuild: vi.fn(), restoreFlush: vi.fn(),
  processBeforeGen: vi.fn(),
  orchestrate: vi.fn(),
  shouldProcessSummary: vi.fn(),
  captureVault: vi.fn(),
  deletedChatVectorCleanup: vi.fn(async (): Promise<{ retryAfterGrace?: boolean }> => ({})),
  noteChatSwitchForDeletion: vi.fn(),
  takeDeletedOpenChat: vi.fn((_name: string): any => null),
  checkDeletedChatResurrection: vi.fn(async (_chat: any): Promise<string> => 'absent'),
  dormantAudit: vi.fn(),
  clearAutoFillDebounce: vi.fn(),
  cancelPendingAutoTasks: vi.fn(),
  abortStaleFill: vi.fn(() => 0),
  runtimeOnlyFlush: vi.fn(async () => ({ flushed: false, sheetKeys: [] })),
  ensureSeedCheckpoint: vi.fn(async () => false),
  recordGenerationContext: vi.fn(() => ({ seq: 1 })),
  consumeGenerationContext: vi.fn(() => ({ seq: 3, type: 'normal', params: {}, dryRun: false, at: 1 })),
  generationEndMatchStatus: 'none' as 'none' | 'matched' | 'ambiguous',
  continuationBridge: undefined as undefined | { onGenerationStarted: any; claimsGenerationEnded: any; onGenerationEnded: any },
  handleNewMessage: vi.fn(),
  wasStoppedByUser: false,
  setWasStoppedByUser: vi.fn((value: boolean) => { m.wasStoppedByUser = value; }),
  capturePlotScope: vi.fn(),
  isSamePlotScope: vi.fn(),
  // AI 楼判定的实际执行次数（GENERATION_ENDED 单次扫描的判别计数）。
  aiFloorReads: 0,
  logAutoFillSkip: vi.fn(),
  // 发送意图标记（IME 过滤用例要断言它没被上屏回车触发）
  markSendIntent: vi.fn(),
}));

vi.mock('../../../src/shared/host-api', () => ({ SillyTavern_API_ACU: m.api }));
vi.mock('../../../src/shared/env', () => ({ topLevelWindow_ACU: { AutoCardUpdaterAPI: { _notifyTableUpdate: m.notify } } }));
vi.mock('../../../src/presentation/theme/toast', () => ({ showToastr_ACU: vi.fn() }));
vi.mock('../../../src/service/chat/deleted-chat-resurrection-guard', () => ({
  initializeChatDeletionGuard_ACU: vi.fn(),
  noteChatSwitchForDeletionGuard_ACU: () => m.noteChatSwitchForDeletion(),
  takeDeletedOpenChatCandidate_ACU: (name: string) => m.takeDeletedOpenChat(name),
  checkDeletedChatResurrection_ACU: (chat: any) => m.checkDeletedChatResurrection(chat),
}));
vi.mock('../../../src/presentation/triggers/settings-ui-sync/settings-ui-connect', () => ({ attemptToLoadCoreApis_ACU: vi.fn(() => true), handleNewMessageDebounced_ACU: (...args: any[]) => m.handleNewMessage(...args), cancelPendingAutoTasks_ACU: (...args: any[]) => m.cancelPendingAutoTasks(...args) }));
vi.mock('../../../src/service/runtime/helpers-remaining', () => ({ ensureInitialSeedCheckpoint_ACU: (...args: any[]) => m.ensureSeedCheckpoint(...args), handleChatCompletionReady_ACU: vi.fn(), loadPresetAndCleanCharacterData_ACU: m.loadPreset }));
vi.mock('../../../src/service/table/runtime-only-pending-flush', () => ({ flushRuntimeOnlyPendingChanges_ACU: (...args: any[]) => m.runtimeOnlyFlush(...args) }));
vi.mock('../../../src/service/runtime/state-manager', () => ({
  abortController_ACU: null,
  onTableFillRunEnded_ACU: vi.fn(() => () => undefined),
  chatMutationDebounceTimer_ACU: null, _set_chatMutationDebounceTimer_ACU: m.setChatMutationTimer, generationGate_ACU: m.gate,
  markChatChangedForEndedGate_ACU: m.markChatChangedForEndedGate,
  markStoppedSendForRetry_ACU: m.markStoppedSendForRetry, clearStoppedSendRetry_ACU: vi.fn(), isRetryOfStoppedSend_ACU: (...args: any[]) => m.isRetryOfStoppedSend(...args),
  get currentChatFileIdentifier_ACU() { return m.currentChatKey; }, currentJsonTableData_ACU: null,
  resolveGenerationContextForEnded_ACU: (...args: any[]) => {
    const context = m.consumeGenerationContext(...args);
    return {
      status: m.generationEndMatchStatus === 'ambiguous' ? 'ambiguous' : context ? 'matched' : 'none',
      context: m.generationEndMatchStatus === 'ambiguous' ? null : context,
    };
  },
  consumeGenerationContextForEnded_ACU: (...args: any[]) => m.consumeGenerationContext(...args), discardLatestGenerationContext_ACU: vi.fn(), getCurrentIsolationKey_ACU: vi.fn(() => ''), markUserSendIntent_ACU: (...args: any[]) => m.markSendIntent(...args), isProcessing_Plot_ACU: false, isQuietLikeGeneration_ACU: vi.fn(), isRecentUserSendIntent_ACU: vi.fn(), recordGenerationContext_ACU: m.recordGenerationContext, recordLastUserSend_ACU: vi.fn(), settings_ACU: { plotSettings: {} }, shouldProcessAutoTableUpdateForGenerationEnded_ACU: vi.fn(), shouldProcessDecisionRecallForGeneration_ACU: vi.fn(() => false), shouldProcessPlotForGeneration_ACU: vi.fn(), shouldProcessSummaryVectorIndexForGeneration_ACU: (...args: any[]) => m.shouldProcessSummary(...args),
  _set_allChatMessages_ACU: m.setMessages, _set_currentChatFileIdentifier_ACU: (value: string) => { m.currentChatKey = value; m.setChat(value); }, _set_currentJsonTableData_ACU: m.setData, _set_independentTableStates_ACU: m.setTables, _set_isProcessing_Plot_ACU: vi.fn(), _set_lastTotalAiMessages_ACU: m.setTotal, _set_wasStoppedByUser_ACU: m.setWasStoppedByUser, abortOnChatMutation_ACU: vi.fn(), clearAutoFillDebounce_ACU: (...args: any[]) => m.clearAutoFillDebounce(...args), getChatMutationAbortSignal_ACU: () => null,
}));
vi.mock('../../../src/service/runtime/plot-runtime/plot-runtime-scope', () => ({
  capturePlotRuntimeScope_ACU: (...args: any[]) => m.capturePlotScope(...args),
  isSamePlotRuntimeScope_ACU: (...args: any[]) => m.isSamePlotScope(...args),
}));

vi.mock('../../../src/service/settings/settings-service', () => ({ applyTemplateScopeForCurrentChat_ACU: vi.fn(), loadSettings_ACU: vi.fn(), isSettingsStorageReadyForSave_ACU: vi.fn(() => true) }));
vi.mock('../../../src/service/worldbook/injection-engine', () => ({ resetScriptStateForNewChat_ACU: m.resetScript, releaseAgentGreenlightsOfPreviousChat_ACU: m.releaseGreenlights }));
// 续写宿主生成桥注册表：默认无注册实例（get 返回 undefined，init.ts 的 ?. 全部短路），
// 需要观测事件分类的用例把 m.continuationBridge 换成带 spy 的对象即可。
// register 必须返回可用的注销闭包——continuation-runtime 创建真实桥时会拿它做 dispose。
vi.mock('../../../src/service/continuation/host-generation-bridge-registry', () => ({
  registerContinuationHostGenerationBridge_ACU: vi.fn(() => () => undefined),
  getContinuationHostGenerationBridge_ACU: () => m.continuationBridge,
  resetContinuationHostGenerationBridgeForTests_ACU: vi.fn(),
}));
vi.mock('../../../src/service/continuation/internal-ai-events', () => ({ bindContinuationInternalAiGenerationStarted_ACU: vi.fn(), consumeContinuationInternalAiGenerationEnded_ACU: vi.fn(() => null) }));
vi.mock('../../../src/service/agent/agent-worldbook-takeover', () => ({ reconcileInterruptedGreenlightWrites_ACU: vi.fn(async () => {}), resetPlotAgentWorldbookSessionSnapshot_ACU: m.resetTakeover }));
vi.mock('../../../src/service/agent/agent-worldbook-config-meta', () => ({ loadAgentWorldbookRuntimeControl_ACU: m.loadAgentControl }));
vi.mock('../../../src/service/table/table-storage-strategy', () => ({ reloadStorageProvider: vi.fn(), disposeStorageProvider: m.dispose }));
vi.mock('../../../src/service/table/storage-mode', () => ({ isSqliteMode: vi.fn(() => false) }));
vi.mock('../../../src/service/worldbook/pipeline', () => ({ loadAllChatMessages_ACU: m.loadMessages }));
vi.mock('../../../src/presentation/components/pipeline-ui-helpers', () => ({ refreshMergedDataAndNotifyWithUI_ACU: m.refresh }));

vi.mock('../../../src/shared/defaults-json.js', () => ({ DEFAULT_PLOT_SETTINGS_ACU: { loopSettings: {} } }));
// AI 楼判定是 GENERATION_ENDED 里唯一的全量扫描成本：包一层计数，其他导出原样透出。
vi.mock('../../../src/shared/ai-floor', async importOriginal => {
  const actual = await importOriginal<typeof import('../../../src/shared/ai-floor')>();
  return {
    ...actual,
    isAiFloor_ACU: (message: any) => {
      m.aiFloorReads += 1;
      return actual.isAiFloor_ACU(message);
    },
  };
});
vi.mock('../../../src/shared/trigger-diagnostics', async importOriginal => {
  const actual = await importOriginal<typeof import('../../../src/shared/trigger-diagnostics')>();
  return { ...actual, logAutoFillSkip_ACU: (...args: any[]) => m.logAutoFillSkip(...args) };
});
vi.mock('../../../src/shared/utils', () => ({ cleanChatName_ACU: vi.fn((name: string) => name), logDebug_ACU: vi.fn(), logError_ACU: vi.fn(), logWarn_ACU: vi.fn() }));
vi.mock('../../../src/service/plot/plot-orchestrator', () => ({
  orchestrateAfterCommandsStrategy1_ACU: (...args: any[]) => m.orchestrate(...args),
  orchestrateAfterCommandsStrategy2_ACU: (...args: any[]) => m.orchestrate(...args),
}));
vi.mock('../../../src/shared/host-input', () => ({ getSendTextareaValue_ACU: vi.fn(), setSendTextareaValue_ACU: vi.fn() }));
vi.mock('../../../src/presentation/components/plot-planning-ui', () => ({ runOptimizationLogicWithUI_ACU: vi.fn() }));
vi.mock('../../../src/presentation/components/decision-recall-ui', () => ({
  runDecisionRecallWithUI_ACU: vi.fn(),
  DECISION_RECALL_PENDING_NOTICE_ACU: { message: '决策召回中', title: '决策召回' },
}));
vi.mock('../../../src/presentation/components/summary-vector-index-ui', () => ({ processSummaryVectorIndexBeforeGenerationWithUI_ACU: (...args: any[]) => m.processBeforeGen(...args), isSummaryVectorRecallFailure_ACU: (r: any) => !!r && r.success !== true && r.skipped !== true, SUMMARY_RECALL_FAILED_STOP_NOTICE_ACU: '召回失败已停止', shouldRebuildSummaryVectorIndexWithUI_ACU: (...args: any[]) => m.shouldRebuild(...args), rebuildCurrentSummaryVectorIndexWithUI_ACU: (...args: any[]) => m.rebuild(...args) }));
vi.mock('../../../src/service/vector/summary-vector-index-cache-service', () => ({ preloadSummaryVectorIndexCacheForCurrentChat_ACU: (...args: any[]) => m.preload(...args) }));
vi.mock('../../../src/service/vector/summary-vector-index-flush-queue', () => ({ restoreSummaryVectorIndexFlushQueueForCurrentChat_ACU: (...args: any[]) => m.restoreFlush(...args) }));
vi.mock('../../../src/service/vector/summary-vector-index-chat-deletion-gc', () => ({ cleanupSummaryVectorIndexForDeletedChat_ACU: (...args: any[]) => m.deletedChatVectorCleanup(...args), sweepOrphanSummaryVectorIndexFiles_ACU: vi.fn(async () => ({})) }));
vi.mock('../../../src/service/vector/summary-vector-index-realign-state', () => ({ markSummaryVectorIndexDirtyForRealign_ACU: vi.fn() }));
vi.mock('../../../src/service/table/table-fill-target-watch', () => ({ abortTableFillRequestsWithStaleTarget_ACU: (...args: any[]) => m.abortStaleFill(...args) }));
vi.mock('../../../src/service/chat/checkpoint-delete-guard', () => ({ captureCheckpointVaultForCurrentChat_ACU: (...args: any[]) => m.captureVault(...args), installCheckpointDeleteGuard_ACU: vi.fn() }));
vi.mock('../../../src/service/template/dormant-data-service', () => ({ auditDormantDataIntegrity_ACU: (...args: any[]) => m.dormantAudit(...args) }));

beforeAll(async () => {
  document.body.innerHTML = '<button id="send_but"></button><textarea id="send_textarea"></textarea>';
  vi.spyOn(globalThis, 'setInterval').mockImplementation(() => 0 as any);
  m.api.eventSource.on.mockImplementation((event: string, callback: any) => {
    if (event === 'chat') m.chatChanged = callback;
    if (event === 'deleted' || event === 'swiped') m.chatMutationHandler = callback;
    if (event === 'deleted') m.messageDeletedHandler = callback;
    if (event === 'chatdeleted') m.chatDeletedHandler = callback;
    if (event === 'messagesent') m.messageSentHandler = callback;
    if (event === 'genstarted') m.generationStartedHandler = callback;
    if (event === 'genstopped') m.generationStoppedHandler = callback;
    if (event === 'genended') m.generationEndedHandler = callback;
    if (event === 'aftercommands') m.afterCommandsHandler = callback;
    if (event === 'settingsready') m.settingsReadyHandler = callback;
    if (event === 'mag_variable_update_started') m.mvuStartedHandler = callback;
    if (event === 'mag_variable_update_ended') m.mvuEndedHandler = callback;
  });
  m.api.eventSource.makeFirst.mockImplementation((event: string, callback: any) => {
    if (event === 'genended') m.generationEndedHandler = callback;
  });
  m.api.eventSource.makeLast.mockImplementation((event: string, callback: any) => {
    if (event === 'settingsready') m.settingsReadyHandler = callback;
  });
  const { mainInitialize_ACU } = await import('../../../src/presentation/bootstrap/init');
  mainInitialize_ACU();
});

afterAll(() => {
  vi.restoreAllMocks();
});

beforeEach(() => {
  vi.clearAllMocks();
  m.api.chat = [];
  m.currentChatKey = '';
  m.preload.mockResolvedValue({ success: true, skipped: true, reason: 'no_manifest', chunkCount: 0 });
  m.shouldRebuild.mockReturnValue(false);
  m.rebuild.mockResolvedValue(undefined);
  m.restoreFlush.mockResolvedValue(0);
  m.dormantAudit.mockReturnValue({ ok: true, issues: [] });
  m.processBeforeGen.mockResolvedValue({ success: true, skipped: true, reason: 'no_index_state' });
  m.orchestrate.mockResolvedValue({ action: 'passthrough' });
  m.shouldProcessSummary.mockReturnValue(false);
  m.wasStoppedByUser = false;
  m.aiFloorReads = 0;
  m.capturePlotScope.mockImplementation(() => ({
    chatId: m.currentChatKey || 'chat-a',
    characterId: m.currentChatKey === 'chat-b' ? 'char-b' : 'char-a',
    isolationKey: '',
    reliable: true,
  }));
  m.isSamePlotScope.mockImplementation((before: any, after: any) => (
    before?.reliable === true
    && after?.reliable === true
    && before.chatId === after.chatId
    && before.characterId === after.characterId
    && before.isolationKey === after.isolationKey
  ));
  // 事件桥与生成上下文消费口每轮回到「无注册桥 / 无上下文」的默认形态，
  // 避免续写事件用例的 mock 实现泄漏到后面的用例。
  m.continuationBridge = undefined;
  m.consumeGenerationContext.mockReturnValue(undefined);
  m.generationEndMatchStatus = 'none';
  m.recordGenerationContext.mockReturnValue({ seq: 1 });
  Object.assign(m.gate, { lastUserMessageId: 7, lastUserMessageText: 'stale', lastUserMessageAt: 1, lastUserSendIntentAt: 2, lastGeneration: { stale: true }, generationSeq: 3, activeGenerations: [{ seq: 3 }] });
});

describe('mainInitialize_ACU CHAT_CHANGED 无活动聊天早退', () => {
  it('无效聊天名且无消息时清理运行时，并阻止后续聊天加载', async () => {
    expect(m.chatChanged).toBeTypeOf('function');
    await m.chatChanged!('');

    expect(m.resetTakeover).toHaveBeenCalledOnce();
    // 删聊天后没有活动聊天：先按切换前的快照收回上一聊天的正文绿灯，再丢弃内存快照
    expect(m.releaseGreenlights).toHaveBeenCalledWith(false);
    expect(m.releaseGreenlights.mock.invocationCallOrder[0]).toBeLessThan(m.resetTakeover.mock.invocationCallOrder[0]);
    expect(m.dispose).toHaveBeenCalledOnce();
    expect(m.setData).toHaveBeenCalledWith(null);
    expect(m.setTables).toHaveBeenCalledWith({});
    expect(m.setMessages).toHaveBeenCalledWith([]);
    expect(m.setTotal).toHaveBeenCalledWith(0);
    expect(m.setChat).toHaveBeenCalledWith('');
    expect(m.notify).toHaveBeenCalledOnce();
    expect(m.resetScript).not.toHaveBeenCalled();
    expect(m.loadPreset).not.toHaveBeenCalled();
    expect(m.loadMessages).not.toHaveBeenCalled();
    expect(m.refresh).not.toHaveBeenCalled();
    expect(m.gate).toEqual({ lastUserMessageId: null, lastUserMessageText: '', lastUserMessageAt: 0, lastUserSendIntentAt: 0, lastGeneration: null, generationSeq: 0, activeGenerations: [] });
  });

  it('CHAT_CHANGED 同步标记「等新聊天基线」，载入时宿主派发的无配对 ENDED 不误开自动链', async () => {
    m.markChatChangedForEndedGate.mockClear();
    void m.chatChanged!('');
    expect(m.markChatChangedForEndedGate).toHaveBeenCalledOnce();
  });

  it('无效聊天名但仍有消息时不误清理运行时', async () => {
    m.api.chat = [{ mes: 'still active' }];
    await m.chatChanged!('');

    expect(m.resetTakeover).not.toHaveBeenCalled();
    expect(m.dispose).not.toHaveBeenCalled();
    expect(m.resetScript).toHaveBeenCalledWith('', { reason: 'chat_changed' });
    expect(m.loadPreset).toHaveBeenCalledOnce();
    // 上游 1.3.6：切换聊天后预加载本会话的 Agent 世界书开关（带 reset 之后的 revision）
    await vi.waitFor(() => expect(m.loadAgentControl).toHaveBeenCalledOnce());
    expect(m.loadAgentControl).toHaveBeenCalledWith(expect.any(Number));
  });
});

describe('mainInitialize_ACU CHAT_CHANGED 向量 flush 恢复编排', () => {
  it('missing-file 指示普通重建时按 preload→rebuild 顺序执行且不恢复旧 flush task', async () => {
    vi.useFakeTimers();
    m.api.chat = [{ mes: 'active' }];
    m.resetScript.mockImplementation(async (chatKey: string) => { m.currentChatKey = chatKey; });
    m.preload.mockResolvedValue({ success: true, skipped: true, reason: 'external_files_missing_state_cleared_rebuild_required', chunkCount: 0, chatStateCleared: true });
    m.shouldRebuild.mockReturnValue(true);
    const order: string[] = [];
    m.preload.mockImplementation(async () => { order.push('preload'); return { success: true, skipped: true, reason: 'external_files_missing_state_cleared_rebuild_required', chunkCount: 0, chatStateCleared: true }; });
    m.rebuild.mockImplementation(async () => { order.push('rebuild'); });
    m.restoreFlush.mockImplementation(async () => { order.push('restore'); return 0; });

    await m.chatChanged!('chat-a');
    await vi.advanceTimersByTimeAsync(1200);

    expect(order).toEqual(['preload', 'rebuild']);
    expect(m.restoreFlush).not.toHaveBeenCalled();
    vi.useRealTimers();
  });

  it('state-clear-failed 时不恢复持久化旧 flush task', async () => {
    vi.useFakeTimers();
    m.api.chat = [{ mes: 'active' }];
    m.resetScript.mockImplementation(async (chatKey: string) => { m.currentChatKey = chatKey; });
    m.preload.mockResolvedValue({ success: false, skipped: true, reason: 'external_files_missing_state_clear_save_failed', chunkCount: 0, chatStateCleared: false });

    await m.chatChanged!('chat-a');
    await vi.advanceTimersByTimeAsync(1200);

    expect(m.rebuild).not.toHaveBeenCalled();
    expect(m.restoreFlush).not.toHaveBeenCalled();
    vi.useRealTimers();
  });
});

describe('mainInitialize_ACU CHAT_CHANGED S0-4/S3-3 收尾', () => {
  it('延迟重建完成后捕获 checkpoint 保管库并做休眠自检', async () => {
    vi.useFakeTimers();
    m.api.chat = [{ mes: 'active' }];
    m.resetScript.mockImplementation(async (chatKey: string) => { m.currentChatKey = chatKey; });

    await m.chatChanged!('chat-a');
    await vi.advanceTimersByTimeAsync(1200);

    expect(m.captureVault).toHaveBeenCalled();
    expect(m.dormantAudit).toHaveBeenCalled();
    vi.useRealTimers();
  });
});

describe('mainInitialize_ACU 聊天变更防抖', () => {
  it('CHAT_CHANGED 同步作废在途的自动填表防抖定时器', async () => {
    m.api.chat = [{ mes: 'active' }];

    await m.chatChanged!('chat-a');

    // 旧定时器只在下一次同类事件里被覆盖清除；切聊天链必须自己清，
    // 否则 500ms 窗口后会在刚打开的新聊天上按「末楼 - 1」兜底跑填表。
    expect(m.clearAutoFillDebounce).toHaveBeenCalledOnce();
  });

  it('删除或滑动事件仅设置聊天变更 timer，并在 trailing 窗口后执行一轮', async () => {
    vi.useFakeTimers();
    expect(m.chatMutationHandler).toBeTypeOf('function');

    await m.chatMutationHandler!({});

    expect(m.setChatMutationTimer).toHaveBeenCalledOnce();
    expect(m.refresh).not.toHaveBeenCalled();
    // T2 调度器 trailing 窗口为 1200ms（旧行为 500ms）
    await vi.advanceTimersByTimeAsync(1199);
    expect(m.refresh).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(m.refresh).toHaveBeenCalledOnce();
    vi.useRealTimers();
  });
});

describe('mainInitialize_ACU 大聊天存盘合并的页面隐藏补存', () => {
  it('填表运行中暂缓的存盘，在页面转入后台时立即补存', async () => {
    const gateway = await import('../../../src/data/gateways/chat-gateway');
    gateway.resetChatSaveCoalescerForTests_ACU();
    const hostSave = vi.fn().mockResolvedValue(undefined);
    const previousSave = m.api.saveChat;
    m.api.saveChat = hostSave;
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    try {
      gateway.beginChatSaveCoalescing_ACU();
      await gateway.saveChatToHostCoalesced_ACU();
      expect(hostSave).not.toHaveBeenCalled();
      document.dispatchEvent(new Event('visibilitychange'));
      // 监听里是 fire-and-forget：等真存盘被调用且其完成后覆盖掉待存改动
      await vi.waitFor(() => {
        expect(hostSave).toHaveBeenCalledTimes(1);
        expect(gateway.hasPendingCoalescedChatSave_ACU()).toBe(false);
      });
    } finally {
      visibility.mockRestore();
      m.api.saveChat = previousSave;
      gateway.resetChatSaveCoalescerForTests_ACU();
    }
  });
});

describe('mainInitialize_ACU 宿主事件桥接线注册', () => {
  // V4-e：mock eventTypes 此前只有 3 个事件，init.ts 的 GENERATION_*/MESSAGE_SENT/
  // CHAT_DELETED/SETTINGS_READY 接线分支在测试里整段不可达——回归零感知。
  it('全部宿主事件 handler 均完成注册（含 GENERATION 三态与 MESSAGE_SENT）', () => {
    expect(m.chatChanged).toBeTypeOf('function');
    expect(m.chatMutationHandler).toBeTypeOf('function');
    expect(m.chatDeletedHandler).toBeTypeOf('function');
    expect(m.messageSentHandler).toBeTypeOf('function');
    expect(m.generationStartedHandler).toBeTypeOf('function');
    expect(m.generationStoppedHandler).toBeTypeOf('function');
    expect(m.generationEndedHandler).toBeTypeOf('function');
    expect(m.afterCommandsHandler).toBeTypeOf('function');
    expect(m.settingsReadyHandler).toBeTypeOf('function');
  });
});

describe('删除当前聊天后被存盘写回的补删接线', () => {
  it('切换聊天时同步记下刚关掉的聊天（宿主随后才发删除事件）', () => {
    void m.chatChanged!('');
    expect(m.noteChatSwitchForDeletion).toHaveBeenCalledTimes(1);
  });

  it('删的是刚关掉的聊天：当场认领，2 秒后核对；不是则什么都不做', async () => {
    vi.useFakeTimers();
    try {
      m.chatDeletedHandler!('别的聊天');
      expect(m.takeDeletedOpenChat).toHaveBeenCalledWith('别的聊天');
      await vi.advanceTimersByTimeAsync(2000);
      expect(m.checkDeletedChatResurrection).not.toHaveBeenCalled();

      const chat = { avatar: 'aria.png', name: '旧聊天' };
      m.takeDeletedOpenChat.mockReturnValueOnce(chat);
      m.checkDeletedChatResurrection.mockResolvedValueOnce('absent');
      m.chatDeletedHandler!('旧聊天');
      await vi.advanceTimersByTimeAsync(1999);
      expect(m.checkDeletedChatResurrection).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(m.checkDeletedChatResurrection).toHaveBeenCalledWith(chat);
      const toast = vi.mocked((await import('../../../src/presentation/theme/toast')).showToastr_ACU);
      expect(toast).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('删除后仍有同名聊天：提示用户核对', async () => {
    const toast = vi.mocked((await import('../../../src/presentation/theme/toast')).showToastr_ACU);
    vi.useFakeTimers();
    try {
      m.takeDeletedOpenChat.mockReturnValueOnce({ avatar: 'aria.png', name: '旧聊天' });
      m.checkDeletedChatResurrection.mockResolvedValueOnce('present');
      m.chatDeletedHandler!('旧聊天');
      await vi.advanceTimersByTimeAsync(2000);
      expect(toast).toHaveBeenCalledWith('warning', expect.stringContaining('核对聊天内容'), expect.anything());
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('删除聊天后的向量外置存档清理', () => {
  // 删除当刻的那次清理会因 10 分钟保护期跳过刚写的文件，本次运行内不再重试，
  // 只能等下次启动的孤儿清扫（24h 节流）。保护期过后补一次清理，让这些文件当场收掉。
  it('首次清理发现保护期内文件时才补清一次', async () => {
    m.deletedChatVectorCleanup.mockResolvedValueOnce({ retryAfterGrace: true });
    vi.useFakeTimers();
    try {
      m.chatDeletedHandler!('旧聊天');
      await vi.advanceTimersByTimeAsync(5000);
      expect(m.deletedChatVectorCleanup).toHaveBeenCalledTimes(1);
      expect(m.deletedChatVectorCleanup).toHaveBeenLastCalledWith('旧聊天');
      await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
      expect(m.deletedChatVectorCleanup).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(m.deletedChatVectorCleanup).toHaveBeenCalledTimes(2);
      expect(m.deletedChatVectorCleanup).toHaveBeenLastCalledWith('旧聊天');
    } finally {
      vi.useRealTimers();
    }
  });
});

// 自动填表按「终止」后 wasStoppedByUser 残留 true，评估闸会永久 user_aborted；
// 宿主每轮生成必须清掉上一轮残留，且必须早于本轮生成上下文记录，否则同轮仍按残留判定。
// 开局脚本可能只把行写进运行时（skipChatSave / isImportMode）。seed checkpoint 建立后会
// 从聊天重载运行时，未落盘的行会被直接丢弃，因此 seed 之前必须先物化回聊天。
describe('mainInitialize_ACU seed 前物化 runtime-only 未落盘变更', () => {
  async function armSeedGate() {
    const sm = await import('../../../src/service/runtime/state-manager');
    vi.mocked(sm.isRecentUserSendIntent_ACU).mockReturnValue(true);
    vi.mocked(sm.isQuietLikeGeneration_ACU).mockReturnValue(false);
    vi.mocked(sm.shouldProcessPlotForGeneration_ACU).mockReturnValue(false);
  }

  it('GENERATION_AFTER_COMMANDS 在建立 seed checkpoint 之前先写回运行时未落盘变更', async () => {
    expect(m.afterCommandsHandler).toBeTypeOf('function');
    await armSeedGate();
    m.runtimeOnlyFlush.mockResolvedValue({ flushed: true, sheetKeys: ['sheet_a'] });
    m.ensureSeedCheckpoint.mockResolvedValue(false);

    await m.afterCommandsHandler!('text', {}, false);

    expect(m.runtimeOnlyFlush).toHaveBeenCalledWith('generation_after_commands_before_ai');
    expect(m.ensureSeedCheckpoint).toHaveBeenCalledTimes(1);
    expect(m.runtimeOnlyFlush.mock.invocationCallOrder[0])
      .toBeLessThan(m.ensureSeedCheckpoint.mock.invocationCallOrder[0]);
  });

  it('写回异常只记警告，不阻断 seed checkpoint 初始化', async () => {
    await armSeedGate();
    m.runtimeOnlyFlush.mockRejectedValue(new Error('flush exploded'));
    m.ensureSeedCheckpoint.mockResolvedValue(false);

    await m.afterCommandsHandler!('text', {}, false);

    expect(m.runtimeOnlyFlush).toHaveBeenCalledTimes(1);
    expect(m.ensureSeedCheckpoint).toHaveBeenCalledTimes(1);
  });
});

describe('mainInitialize_ACU 剧情最终写回作用域复检', () => {
  it('策略1规划期间切聊后不得改写原消息', async () => {
    const sm = await import('../../../src/service/runtime/state-manager');
    vi.mocked(sm.shouldProcessPlotForGeneration_ACU).mockReturnValue(true);
    const originalMessage = { is_user: true, mes: 'A 输入' };
    m.api.chat = [originalMessage];
    m.currentChatKey = 'chat-a';
    let release!: (value: any) => void;
    m.orchestrate.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));

    const running = m.afterCommandsHandler!('normal', {}, false);
    await vi.waitFor(() => expect(m.orchestrate).toHaveBeenCalled());
    m.currentChatKey = 'chat-b';
    m.api.chat = [{ is_user: true, mes: 'B 输入' }];
    release({ action: 'planned', finalMessage: 'A 规划结果', originalMessage: 'A 输入', lastMessageIndex: 0 });
    await running;

    expect(originalMessage.mes).toBe('A 输入');
  });

  it('策略2规划期间切聊后不得写入 B 的输入框', async () => {
    const sm = await import('../../../src/service/runtime/state-manager');
    vi.mocked(sm.shouldProcessPlotForGeneration_ACU).mockReturnValue(true);
    const hostInput = await import('../../../src/shared/host-input');
    vi.mocked(hostInput.getSendTextareaValue_ACU).mockReturnValue('A 输入');
    m.api.chat = [{ is_user: false, mes: 'A AI' }];
    m.currentChatKey = 'chat-a';
    let release!: (value: any) => void;
    m.orchestrate
      .mockResolvedValueOnce({ action: 'no_match' })
      .mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));

    const running = m.afterCommandsHandler!('normal', {}, false);
    await vi.waitFor(() => expect(m.orchestrate).toHaveBeenCalledTimes(2));
    m.currentChatKey = 'chat-b';
    release({ action: 'planned', finalMessage: 'A 规划结果' });
    await running;

    expect(hostInput.setSendTextareaValue_ACU).not.toHaveBeenCalled();
  });
});

describe('mainInitialize_ACU 剧情 API 重试耗尽中断发送', () => {
  it('策略1耗尽：停生成、删刚建用户楼、恢复输入框原文', async () => {
    const sm = await import('../../../src/service/runtime/state-manager');
    vi.mocked(sm.shouldProcessPlotForGeneration_ACU).mockReturnValue(true);
    const hostInput = await import('../../../src/shared/host-input');
    m.api.chat = [{ is_user: true, mes: 'A 输入' }];
    m.currentChatKey = 'chat-a';
    const stopGeneration = vi.fn();
    const deleteLastMessage = vi.fn();
    const prevSillyTavern = (window as any).SillyTavern;
    (window as any).SillyTavern = { stopGeneration, deleteLastMessage };
    try {
      m.orchestrate.mockResolvedValueOnce({ action: 'failed', apiRetriesExhausted: true, originalMessage: 'A 输入' });

      await m.afterCommandsHandler!('normal', {}, false);

      expect(stopGeneration).toHaveBeenCalledTimes(1);
      expect(deleteLastMessage).toHaveBeenCalledTimes(1);
      expect(hostInput.setSendTextareaValue_ACU).toHaveBeenCalledWith('A 输入');
    } finally {
      (window as any).SillyTavern = prevSillyTavern;
    }
  });

  it('策略1跳过后不再进策略2（失败转 skipped，不二次规划）', async () => {
    const sm = await import('../../../src/service/runtime/state-manager');
    vi.mocked(sm.shouldProcessPlotForGeneration_ACU).mockReturnValue(true);
    m.api.chat = [{ is_user: true, mes: 'A 输入' }];
    m.currentChatKey = 'chat-a';
    m.orchestrate.mockResolvedValueOnce({ action: 'skipped' });

    await m.afterCommandsHandler!('normal', {}, false);

    // S1 已匹配 skipped：直接返回，S2 编排不得再被调用。
    expect(m.orchestrate).toHaveBeenCalledTimes(1);
  });

  it('策略2耗尽：停生成，输入框原文保留供重试', async () => {    const sm = await import('../../../src/service/runtime/state-manager');
    vi.mocked(sm.shouldProcessPlotForGeneration_ACU).mockReturnValue(true);
    const hostInput = await import('../../../src/shared/host-input');
    vi.mocked(hostInput.getSendTextareaValue_ACU).mockReturnValue('A 输入');
    m.api.chat = [{ is_user: false, mes: 'A AI' }];
    m.currentChatKey = 'chat-a';
    const stopGeneration = vi.fn();
    const prevSillyTavern = (window as any).SillyTavern;
    (window as any).SillyTavern = { stopGeneration };
    try {
      m.orchestrate
        .mockResolvedValueOnce({ action: 'no_match' })
        .mockResolvedValueOnce({ action: 'failed', apiRetriesExhausted: true });

      await m.afterCommandsHandler!('normal', {}, false);

      expect(stopGeneration).toHaveBeenCalledTimes(1);
      expect(hostInput.setSendTextareaValue_ACU).not.toHaveBeenCalled();
    } finally {
      (window as any).SillyTavern = prevSillyTavern;
    }
  });
});

describe('mainInitialize_ACU 单独开启的决策召回占用剧情推进的规划位', () => {
  // mockReturnValue 不会被 clearAllMocks 清掉：用完恢复成关闭，免得串到后面的用例
  afterEach(async () => {
    const sm = await import('../../../src/service/runtime/state-manager');
    vi.mocked(sm.shouldProcessDecisionRecallForGeneration_ACU).mockReturnValue(false);
  });

  it('决策召回开着时：剧情推进关着也照样进规划，交给决策召回，结果照常写回本轮输入', async () => {
    const sm = await import('../../../src/service/runtime/state-manager');
    const decisionUi = await import('../../../src/presentation/components/decision-recall-ui');
    const plotUi = await import('../../../src/presentation/components/plot-planning-ui');
    vi.mocked(sm.shouldProcessDecisionRecallForGeneration_ACU).mockReturnValue(true);
    vi.mocked(sm.shouldProcessPlotForGeneration_ACU).mockReturnValue(false);
    const lastMessage: any = { is_user: true, mes: 'A 输入' };
    m.api.chat = [lastMessage];
    m.currentChatKey = 'chat-a';
    m.orchestrate.mockResolvedValueOnce({ action: 'planned', finalMessage: 'A 输入 + 召回', originalMessage: 'A 输入' });

    const params: any = {};
    await m.afterCommandsHandler!('normal', params, false);

    expect(m.orchestrate).toHaveBeenCalledTimes(1);
    expect(m.orchestrate.mock.calls[0][2]).toBe(decisionUi.runDecisionRecallWithUI_ACU);
    expect(m.orchestrate.mock.calls[0][2]).not.toBe(plotUi.runOptimizationLogicWithUI_ACU);
    expect(lastMessage.mes).toBe('A 输入 + 召回');
    expect(params.prompt).toBe('A 输入 + 召回');
  });

  it('决策召回关着时：照旧交给剧情推进规划', async () => {
    const sm = await import('../../../src/service/runtime/state-manager');
    const plotUi = await import('../../../src/presentation/components/plot-planning-ui');
    vi.mocked(sm.shouldProcessDecisionRecallForGeneration_ACU).mockReturnValue(false);
    vi.mocked(sm.shouldProcessPlotForGeneration_ACU).mockReturnValue(true);
    m.api.chat = [{ is_user: true, mes: 'A 输入' }];
    m.currentChatKey = 'chat-a';
    m.orchestrate.mockResolvedValueOnce({ action: 'skipped' });

    await m.afterCommandsHandler!('normal', {}, false);

    expect(m.orchestrate.mock.calls[0][2]).toBe(plotUi.runOptimizationLogicWithUI_ACU);
  });

  it('两个都关着时不进规划', async () => {
    const sm = await import('../../../src/service/runtime/state-manager');
    vi.mocked(sm.shouldProcessDecisionRecallForGeneration_ACU).mockReturnValue(false);
    vi.mocked(sm.shouldProcessPlotForGeneration_ACU).mockReturnValue(false);
    m.api.chat = [{ is_user: true, mes: 'A 输入' }];
    m.currentChatKey = 'chat-a';

    await m.afterCommandsHandler!('normal', {}, false);

    expect(m.orchestrate).not.toHaveBeenCalled();
  });
});

describe('mainInitialize_ACU 交火召回失败停发与发送租约（移植上游 2adf068b）', () => {
  async function runWithStop(setup: () => void) {
    const sm = await import('../../../src/service/runtime/state-manager');
    vi.mocked(sm.shouldProcessPlotForGeneration_ACU).mockReturnValue(true);
    m.shouldProcessSummary.mockReturnValue(true);
    m.api.chat = [{ is_user: true, mes: '问' }];
    m.currentChatKey = 'chat-a';
    const stopGeneration = vi.fn();
    const prevSillyTavern = (window as any).SillyTavern;
    (window as any).SillyTavern = { stopGeneration };
    try {
      setup();
      await m.afterCommandsHandler!('normal', {}, false);
      return stopGeneration;
    } finally {
      (window as any).SillyTavern = prevSillyTavern;
      m.shouldProcessSummary.mockReturnValue(false);
    }
  }

  it('召回真失败：停止本次生成并提示，不再跑剧情推进', async () => {
    const stop = await runWithStop(() => m.processBeforeGen.mockResolvedValueOnce({ success: false, reason: 'query_embedding_failed' }));
    expect(stop).toHaveBeenCalledTimes(1);
    expect(m.orchestrate).not.toHaveBeenCalled();
  });

  it('召回抛异常同样停发', async () => {
    const stop = await runWithStop(() => m.processBeforeGen.mockRejectedValueOnce(new Error('boom')));
    expect(stop).toHaveBeenCalledTimes(1);
    expect(m.orchestrate).not.toHaveBeenCalled();
  });

  it('召回跳过（关闭 / 无可召回内容）不停发，剧情推进照常', async () => {
    m.orchestrate.mockResolvedValueOnce({ action: 'skipped' });
    const stop = await runWithStop(() => m.processBeforeGen.mockResolvedValueOnce({ success: false, skipped: true, reason: 'no_candidates' }));
    expect(stop).not.toHaveBeenCalled();
    expect(m.orchestrate).toHaveBeenCalled();
  });

  it('召回途中用户停止了生成：租约失效，迟到结果不写回、也不再跑剧情推进', async () => {
    let leaseActiveAfterStop: boolean | undefined;
    const stop = await runWithStop(() => m.processBeforeGen.mockImplementationOnce(async (options: any) => {
      m.generationStoppedHandler!();
      leaseActiveAfterStop = options.isActive();
      return { success: true, injectedCount: 1 };
    }));
    expect(leaseActiveAfterStop).toBe(false);
    expect(stop).not.toHaveBeenCalled();
    expect(m.orchestrate).not.toHaveBeenCalled();
  });

  it('召回失败停发后标记「重新生成」补跑；本库自己停宿主触发的 GENERATION_STOPPED 不记成用户终止（不掐在跑的填表）', async () => {
    m.markStoppedSendForRetry.mockClear();
    m.setWasStoppedByUser.mockClear();
    const stop = await runWithStop(() => m.processBeforeGen.mockResolvedValueOnce({ success: false, reason: 'query_embedding_failed' }));
    expect(stop).toHaveBeenCalledTimes(1);
    expect(m.markStoppedSendForRetry).toHaveBeenCalledTimes(1);
    m.generationStoppedHandler!();
    expect(m.setWasStoppedByUser).not.toHaveBeenCalledWith(true);
    // 用户自己按停止仍记为终止
    m.generationStoppedHandler!();
    expect(m.setWasStoppedByUser).toHaveBeenCalledWith(true);
  });

  it('召回期间聊天被切换或重载（不是用户停止）：停掉宿主生成，不再跑剧情推进', async () => {
    const stop = await runWithStop(() => m.processBeforeGen.mockImplementationOnce(async () => {
      void m.chatChanged!('chat-a');
      return { success: false, skipped: true, reason: 'send_cancelled' };
    }));
    expect(stop).toHaveBeenCalledTimes(1);
    expect(m.orchestrate).not.toHaveBeenCalled();
  });

  it('租约在建 seed 的等待之前捕获：等待期间用户停止生成，召回拿到的租约已失效', async () => {
    let leaseActive: boolean | undefined;
    m.ensureSeedCheckpoint.mockImplementationOnce(async () => { m.generationStoppedHandler!(); return { success: true }; });
    await runWithStop(() => {
      m.isRecentUserSendIntent?.mockReturnValue?.(true);
      m.processBeforeGen.mockImplementationOnce(async (options: any) => {
        leaseActive = options.isActive();
        return { success: true, injectedCount: 1 };
      });
    });
    expect(leaseActive).toBe(false);
  });

  it('「重新生成」重试被本库停掉的那次发送：剧情推进照常补跑', async () => {
    const sm = await import('../../../src/service/runtime/state-manager');
    vi.mocked(sm.shouldProcessPlotForGeneration_ACU).mockReturnValue(true);
    m.isRetryOfStoppedSend.mockReturnValue(true);
    m.api.chat = [{ is_user: true, mes: '问' }];
    m.currentChatKey = 'chat-a';
    m.orchestrate.mockResolvedValueOnce({ action: 'skipped' });
    try {
      await m.afterCommandsHandler!('regenerate', {}, false);
    } finally {
      m.isRetryOfStoppedSend.mockReturnValue(false);
    }
    expect(m.orchestrate).toHaveBeenCalledTimes(1);
  });
});

describe('mainInitialize_ACU 交火召回 userInput 兜底（G14-10）', () => {
  /** 「继续」类发送：末楼是 AI 楼、发送框为空，userInput 只能兜底取 params.prompt。 */
  async function runContinueWithPrompt(prompt: unknown, boxText = '') {
    const sm = await import('../../../src/service/runtime/state-manager');
    vi.mocked(sm.shouldProcessPlotForGeneration_ACU).mockReturnValue(false);
    m.shouldProcessSummary.mockReturnValue(true);
    m.api.chat = [{ is_user: false, mes: 'AI 上一楼正文' }];
    m.currentChatKey = 'chat-a';
    const hostInput = await import('../../../src/shared/host-input');
    vi.mocked(hostInput.getSendTextareaValue_ACU).mockReturnValue(boxText);
    try {
      await m.afterCommandsHandler!('continue', { prompt }, false);
    } finally {
      m.shouldProcessSummary.mockReturnValue(false);
    }
    return m.processBeforeGen.mock.calls.at(-1)?.[0]?.userInput;
  }

  it('params.prompt 是对象：不当用户输入向量化，按空串走既有跳过路径', async () => {
    const userInput = await runContinueWithPrompt({ messages: [{ role: 'user', content: 'x' }] });
    expect(userInput).toBe('');
  });

  it('params.prompt 是超长格式化提示词：只截尾 500 字符，不整段进关键词与 embedding', async () => {
    const long = 'S'.repeat(3000) + 'END_尾部真实输入';
    const userInput = String(await runContinueWithPrompt(long));
    expect(userInput).toHaveLength(500);
    expect(userInput.endsWith('END_尾部真实输入')).toBe(true);
    expect(userInput).not.toContain('S'.repeat(500));
  });

  it('params.prompt 是普通短字符串：照旧整段作为用户输入', async () => {
    expect(await runContinueWithPrompt('接下来发生了什么')).toBe('接下来发生了什么');
  });

  it('发送框有文本时优先于 params.prompt（对象形态也不再兜底）', async () => {
    expect(await runContinueWithPrompt({ weird: true }, '手打文本')).toBe('手打文本');
  });
});

describe('mainInitialize_ACU 重新生成 / 删楼 / 切换版本作废排队中的自动任务（移植上游 2657754a + f874c888）', () => {
  it('新一轮正文生成开始时作废；quiet、dryRun、插件自动触发的生成不作废', async () => {
    const sm = await import('../../../src/service/runtime/state-manager');
    vi.mocked(sm.isQuietLikeGeneration_ACU).mockReturnValue(false);
    m.cancelPendingAutoTasks.mockClear();

    m.generationStartedHandler!('regenerate', {}, false);
    expect(m.cancelPendingAutoTasks).toHaveBeenCalledTimes(1);

    m.generationStartedHandler!('normal', {}, true);
    m.generationStartedHandler!('normal', { automatic_trigger: true }, false);
    vi.mocked(sm.isQuietLikeGeneration_ACU).mockReturnValueOnce(true);
    m.generationStartedHandler!('quiet', { quiet_prompt: 'x' }, false);
    expect(m.cancelPendingAutoTasks).toHaveBeenCalledTimes(1);
  });

  it('删楼或切换回复版本时作废', async () => {
    m.cancelPendingAutoTasks.mockClear();
    vi.useFakeTimers();
    await m.chatMutationHandler!({});
    expect(m.cancelPendingAutoTasks).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
  });

  it('切聊天时同样中止目标楼层已失效的在途填表请求：还在组装提示词、没登记到全局中止表的也不再发出（D04-02）', async () => {
    m.abortStaleFill.mockClear();
    m.api.chat = [{ mes: 'active' }];
    vi.useFakeTimers();
    await m.chatChanged!('chat-b');
    expect(m.abortStaleFill).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
  });

  it('删楼、切换回复版本时当场中止目标楼层已失效的在途填表请求', async () => {
    m.abortStaleFill.mockClear();
    vi.useFakeTimers();
    await m.messageDeletedHandler!(1);
    expect(m.abortStaleFill).toHaveBeenCalledTimes(1);
    await m.chatMutationHandler!({});
    expect(m.abortStaleFill).toHaveBeenCalledTimes(2);
    vi.useRealTimers();
  });
});

describe('mainInitialize_ACU GENERATION_STARTED 复位终止残留', () => {
  it('宿主开始生成时把残留 true 复位为 false', () => {
    m.wasStoppedByUser = true;

    m.generationStartedHandler!('text', {}, false);

    expect(m.setWasStoppedByUser).toHaveBeenCalledWith(false);
    expect(m.wasStoppedByUser).toBe(false);
    expect(m.setWasStoppedByUser.mock.invocationCallOrder[0])
      .toBeLessThan(m.recordGenerationContext.mock.invocationCallOrder[0]);
  });
});

// [152 收紧] GENERATION_ENDED 监听器必须把「新 AI 楼证据」签名交给门控：宿主 ended 只由 hideStopButton
// 派发，外部插件（sr 提示词查看器直接 Generate + stopGeneration、酒馆助手 generate/generateRaw、MVU 额外
// 模型收尾）会凭空补一条无配对的 ended，此前一律放行去拉填表 + 正文替换链，W1/W3 判重拦不住「该楼未处理过 /
// 首轮在飞」。签名由监听器读一次聊天数组派生（宽档口径：含 narrator、排除 is_system），门控据此丢弃零产出假事件。
describe('mainInitialize_ACU GENERATION_ENDED 无配对假事件收紧', () => {
  // 本组用例会改写「内部 ended 专吞」的返回值并挂假定时器，无论断言是否命中都必须还原，
  // 否则后面的 GENERATION_ENDED 用例会静默早退（mockReturnValue 不是 vi.clearAllMocks 能清掉的）。
  afterEach(async () => {
    vi.useRealTimers();
    const internal = await import('../../../src/service/continuation/internal-ai-events');
    vi.mocked(internal.consumeContinuationInternalAiGenerationEnded_ACU).mockReturnValue(null);
  });

  it('监听器把事件时刻的 AI 楼签名交给门控（含 narrator 口径）', async () => {
    const sm = await import('../../../src/service/runtime/state-manager');
    vi.mocked(sm.shouldProcessAutoTableUpdateForGenerationEnded_ACU).mockReturnValue(true);
    m.consumeGenerationContext.mockReturnValue(null);
    m.api.chat = [
      { is_user: false, message_id: 5 },
      { is_user: true, message_id: 6 },
      { is_user: false, extra: { type: 'narrator' }, message_id: 7 },
    ];

    m.generationEndedHandler!(8);

    expect(sm.shouldProcessAutoTableUpdateForGenerationEnded_ACU).toHaveBeenCalledWith(null, { aiFloorCount: 2, latestAiMessageId: 7 });
    expect(m.handleNewMessage).toHaveBeenCalledTimes(1);
    expect(m.handleNewMessage).toHaveBeenCalledWith('GENERATION_ENDED', expect.objectContaining({ eventMessageId: 8 }));
  });

  it('并发配对无法唯一证明时 fail closed，不把 quiet 结束误派发为普通自动链', async () => {
    const sm = await import('../../../src/service/runtime/state-manager');
    const internal = await import('../../../src/service/continuation/internal-ai-events');
    vi.mocked(sm.shouldProcessAutoTableUpdateForGenerationEnded_ACU).mockReturnValue(true);
    m.generationEndMatchStatus = 'ambiguous';
    m.consumeGenerationContext.mockReturnValue({ seq: 9, type: 'quiet', params: { quiet_prompt: '后台' }, dryRun: false, at: 1 });
    m.api.chat = [{ is_user: false, message_id: 5, mes: 'old' }, { is_user: false, message_id: 7, mes: 'new' }];

    m.generationEndedHandler!(8);

    expect(m.consumeGenerationContext).toHaveBeenCalledWith({
      aiFloorCount: 2,
      latestAiMessageId: 7,
      latestContentHash: expect.any(String),
    });
    expect(internal.consumeContinuationInternalAiGenerationEnded_ACU).not.toHaveBeenCalled();
    expect(sm.shouldProcessAutoTableUpdateForGenerationEnded_ACU).not.toHaveBeenCalled();
    expect(m.handleNewMessage).not.toHaveBeenCalled();
  });

  it('TT 2.3.0 工具楼既不进签名也不进 capturedAiFloorCount（宽窄两档都排除 is_system）', async () => {
    const sm = await import('../../../src/service/runtime/state-manager');
    vi.mocked(sm.shouldProcessAutoTableUpdateForGenerationEnded_ACU).mockReturnValue(true);
    m.consumeGenerationContext.mockReturnValue(null);
    m.api.chat = [
      { is_user: false, message_id: 5 },
      { is_user: true, message_id: 6 },
      { is_user: false, message_id: 7 },
      { role: 'tool', is_system: true, is_user: false, message_id: 8, mes: '搜索结果', tool_call_id: 'call_1' },
    ];

    m.generationEndedHandler!(9);

    // 宽档（签名）与窄档（捕获楼数）都不把工具楼算作 AI 楼
    expect(sm.shouldProcessAutoTableUpdateForGenerationEnded_ACU).toHaveBeenCalledWith(null, { aiFloorCount: 2, latestAiMessageId: 7 });
    expect(m.handleNewMessage).toHaveBeenCalledWith('GENERATION_ENDED', expect.objectContaining({ capturedAiFloorCount: 2 }));
  });

  it('无配对 + 门控判「零产出」丢弃时不再派发自动填表链（不再烧填表 / 正文替换 AI）', async () => {
    const sm = await import('../../../src/service/runtime/state-manager');
    vi.mocked(sm.shouldProcessAutoTableUpdateForGenerationEnded_ACU).mockReturnValue(false);
    m.consumeGenerationContext.mockReturnValue(null);
    m.api.chat = [{ is_user: false, message_id: 5 }];

    m.generationEndedHandler!(6);

    expect(sm.shouldProcessAutoTableUpdateForGenerationEnded_ACU).toHaveBeenCalledTimes(1);
    expect(m.handleNewMessage).not.toHaveBeenCalled();
  });

  it('推演②：续写内部生成的 ended 仍在门控之前被专吞（不读签名、不派发）', async () => {
    const sm = await import('../../../src/service/runtime/state-manager');
    const internal = await import('../../../src/service/continuation/internal-ai-events');
    vi.mocked(sm.shouldProcessAutoTableUpdateForGenerationEnded_ACU).mockReturnValue(true);
    // 本楼属于续写链内部的交火生成：门控拿不到这次 ended，签名也就无从计算。
    vi.mocked(internal.consumeContinuationInternalAiGenerationEnded_ACU)
      .mockReturnValue({ source: 'continuation_bridge', requestId: 'r-1' } as any);

    m.generationEndedHandler!(42);

    expect(m.consumeGenerationContext).toHaveBeenCalledOnce();
    expect(sm.shouldProcessAutoTableUpdateForGenerationEnded_ACU).not.toHaveBeenCalled();
    expect(m.handleNewMessage).not.toHaveBeenCalled();
  });

  // 推演①：W5「MVU 解析完成 → 联动重跑」走 handleNewMessageDebounced_ACU 统一入口，
  // 不经 GENERATION_ENDED 门控，因此本次收紧不会把权威重跑轮一起丢掉。
  it('W5 MVU 解析结束的联动重跑不查询本门控', async () => {
    vi.useFakeTimers();
    const sm = await import('../../../src/service/runtime/state-manager');
    const cache = await import('../../../src/data/storage/optimization-cache-storage');
    vi.mocked(sm.shouldProcessAutoTableUpdateForGenerationEnded_ACU).mockReturnValue(true);
    m.currentChatKey = 'chat-mvu';
    m.api.chat = [{ is_user: false, message_id: 21 }];
    cache.recordAutoTableFillProcessed_ACU({ messageId: 21, messageIndex: 0, chatKey: 'chat-mvu', updatedAt: 1 });

    m.mvuEndedHandler!();
    await vi.advanceTimersByTimeAsync(3000);

    expect(m.handleNewMessage).toHaveBeenCalledWith('MVU_ANALYSIS_ENDED');
    expect(sm.shouldProcessAutoTableUpdateForGenerationEnded_ACU).not.toHaveBeenCalled();
    cache.clearAutoTableFillProcessed_ACU();
    vi.useRealTimers();
  });
});

// 3cfddd：桥的认领开关由单一 allowLoose 布尔升级为事件分类上下文。init.ts 必须把
// quiet / dryRun / 自动触发三项如实上报——桥据此把「普通宽松认领」与「桥自己发起的
// 交火重试认领」分开，自动触发的生成不再有权认领别人的续写轮。
describe('mainInitialize_ACU 续写宿主生成事件上下文', () => {
  function bridge_ACU(claims = true) {
    const bridge = {
      onGenerationStarted: vi.fn(() => true),
      claimsGenerationEnded: vi.fn(() => claims),
      onGenerationEnded: vi.fn(),
    };
    m.continuationBridge = bridge;
    return bridge;
  }

  it('普通生成按完整上下文认领，且桥认领不短路常规填表派发', async () => {
    const sm = await import('../../../src/service/runtime/state-manager');
    vi.mocked(sm.isQuietLikeGeneration_ACU).mockReturnValue(false);
    vi.mocked(sm.shouldProcessAutoTableUpdateForGenerationEnded_ACU).mockReturnValue(true);
    m.recordGenerationContext.mockReturnValue({ seq: 3 } as any);
    m.consumeGenerationContext.mockReturnValue({ seq: 3, type: 'normal', params: {}, dryRun: false, at: 1 });
    const bridge = bridge_ACU();

    m.generationStartedHandler!('normal', {}, false);
    m.generationEndedHandler!(42);

    const context = { allowOrdinaryLooseClaim: true, automaticTrigger: false, quietLike: false, dryRun: false };
    expect(bridge.onGenerationStarted).toHaveBeenCalledWith(3, context);
    expect(bridge.claimsGenerationEnded).toHaveBeenCalledWith(3, context);
    expect(bridge.onGenerationEnded).toHaveBeenCalledWith(42, 3, context);
    // 常规管线照常收到一次完整意图快照（门控不再被桥读两次）。
    expect(m.handleNewMessage).toHaveBeenCalledTimes(1);
    expect(m.handleNewMessage).toHaveBeenCalledWith('GENERATION_ENDED', expect.objectContaining({ eventMessageId: 42 }));
  });

  it('quiet、dryRun 与自动触发的生成不开放普通宽松认领，但分类标记如实上报', async () => {
    const sm = await import('../../../src/service/runtime/state-manager');
    vi.mocked(sm.shouldProcessAutoTableUpdateForGenerationEnded_ACU).mockReturnValue(true);
    const bridge = bridge_ACU(false);

    vi.mocked(sm.isQuietLikeGeneration_ACU).mockReturnValueOnce(true);
    m.generationStartedHandler!('quiet', {}, false);
    vi.mocked(sm.isQuietLikeGeneration_ACU).mockReturnValueOnce(false);
    m.generationStartedHandler!('normal', {}, true);
    vi.mocked(sm.isQuietLikeGeneration_ACU).mockReturnValueOnce(false);
    m.generationStartedHandler!('normal', { automatic_trigger: true }, false);

    // 这三类生成都不是用户点发送产生的，普通宽松认领会把别人的生成错认成续写轮。
    expect(bridge.onGenerationStarted).toHaveBeenCalledTimes(3);
    for (const call of bridge.onGenerationStarted.mock.calls) expect(call[1].allowOrdinaryLooseClaim).toBe(false);
    expect(bridge.onGenerationStarted.mock.calls.map(call => call[1])).toEqual([
      { allowOrdinaryLooseClaim: false, automaticTrigger: false, quietLike: true, dryRun: false },
      { allowOrdinaryLooseClaim: false, automaticTrigger: false, quietLike: false, dryRun: true },
      { allowOrdinaryLooseClaim: false, automaticTrigger: true, quietLike: false, dryRun: false },
    ]);

    m.consumeGenerationContext.mockReturnValue({ seq: 3, type: 'normal', params: { automatic_trigger: true }, dryRun: false, at: 1 });
    vi.mocked(sm.isQuietLikeGeneration_ACU).mockReturnValue(false);
    m.generationEndedHandler!(42);
    expect(bridge.claimsGenerationEnded).toHaveBeenLastCalledWith(3, { allowOrdinaryLooseClaim: false, automaticTrigger: true, quietLike: false, dryRun: false });
  });

  it('TT 2.3.0：Agent 断点续连（params.agentResume）不开放普通宽松认领', async () => {
    const sm = await import('../../../src/service/runtime/state-manager');
    vi.mocked(sm.shouldProcessAutoTableUpdateForGenerationEnded_ACU).mockReturnValue(true);
    const bridge = bridge_ACU(false);

    // 宿主 resumeAgentRunInChat 以 { agentResume: true, runId } 作第三参派发 STARTED：
    // 形态上既不是 quiet、也没有 automatic_trigger，只按前三者判会误判成普通前台生成。
    vi.mocked(sm.isQuietLikeGeneration_ACU).mockReturnValue(false);
    m.generationStartedHandler!('normal', { agentResume: true, runId: 'run-1' }, false);

    expect(bridge.onGenerationStarted).toHaveBeenCalledTimes(1);
    expect(bridge.onGenerationStarted.mock.calls[0][1]).toEqual({
      allowOrdinaryLooseClaim: false, automaticTrigger: false, quietLike: false, dryRun: false,
    });

    // ENDED 侧同口径：宿主续连的收尾不得被认成等待中的续写轮
    m.consumeGenerationContext.mockReturnValue({ seq: 4, type: 'normal', params: { agentResume: true, runId: 'run-1' }, dryRun: false, at: 1 });
    vi.mocked(sm.isQuietLikeGeneration_ACU).mockReturnValue(false);
    m.generationEndedHandler!(43);
    expect(bridge.claimsGenerationEnded).toHaveBeenLastCalledWith(4, { allowOrdinaryLooseClaim: false, automaticTrigger: false, quietLike: false, dryRun: false });
  });
});

describe('mainInitialize_ACU init 链 running 占用补跑', () => {
  function hangFirstChainRunOnLoadMessages() {
    let releaseA: (() => void) | null = null;
    const gateA = new Promise<void>((resolve) => { releaseA = resolve; });
    let loadCalls = 0;
    m.loadMessages.mockImplementation(async () => {
      loadCalls += 1;
      if (loadCalls === 1) await gateA; // 链 A 挂起，占住 running
    });
    return { release: () => releaseA!() };
  }

  afterEach(() => {
    m.loadMessages.mockReset();
    m.loadMessages.mockResolvedValue(undefined);
  });

  it('重建链到达时 running 被占：登记待跑代次，运行中的链结束后补跑最新一次', async () => {
    vi.useFakeTimers();
    m.api.chat = [{ mes: 'active' }];
    m.resetScript.mockImplementation(async (chatKey: string) => { m.currentChatKey = chatKey; });
    const gate = hangFirstChainRunOnLoadMessages();

    await m.chatChanged!('chat-a');            // 排程链 A（代次 1）
    await vi.advanceTimersByTimeAsync(1200);    // A 开始执行并挂起在 loadMessages
    expect(m.loadMessages).toHaveBeenCalledTimes(1);

    await m.chatChanged!('chat-a');            // 排程链 B（代次 2）
    await vi.advanceTimersByTimeAsync(1200);    // B 到达：running 被占 → 登记待跑（不再静默丢弃）
    expect(m.loadMessages).toHaveBeenCalledTimes(1); // B 未执行

    gate.release();
    await vi.advanceTimersByTimeAsync(0);       // A 收尾 → finally 补跑 B（直接调用，非定时器）

    expect(m.loadMessages).toHaveBeenCalledTimes(2); // B 已补跑
    await vi.advanceTimersByTimeAsync(2400);
    expect(m.loadMessages).toHaveBeenCalledTimes(2); // 只补一次，无第三次
    vi.useRealTimers();
  });

  it('上一聊天的切换处理卡在加载预设、新聊天先排好了重建：旧处理器回来后不再排程，新聊天的重建照常跑（D01-02）', async () => {
    vi.useFakeTimers();
    m.api.chat = [{ mes: 'active' }];
    m.resetScript.mockImplementation(async (chatKey: string) => { m.currentChatKey = chatKey; });
    let releaseA!: () => void;
    const gateA = new Promise<void>((resolve) => { releaseA = resolve; });
    m.loadPreset.mockImplementationOnce(async () => { await gateA; });

    const handlerA = m.chatChanged!('chat-a');  // 卡在加载预设
    await vi.advanceTimersByTimeAsync(0);
    await m.chatChanged!('chat-b');             // 新聊天排好重建
    releaseA();
    await handlerA;                             // 旧处理器回来

    await vi.advanceTimersByTimeAsync(1200);
    expect(m.loadMessages).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
  });

  it('待跑代次被更晚排程取代时不补跑旧代次，由新链按其自身代次正常执行', async () => {
    vi.useFakeTimers();
    m.api.chat = [{ mes: 'active' }];
    m.resetScript.mockImplementation(async (chatKey: string) => { m.currentChatKey = chatKey; });
    const gate = hangFirstChainRunOnLoadMessages();

    await m.chatChanged!('chat-a');
    await vi.advanceTimersByTimeAsync(1200);    // A（代次 1）执行中挂起
    await m.chatChanged!('chat-a');
    await vi.advanceTimersByTimeAsync(1200);    // B（代次 2）到达 → 登记待跑
    await m.chatChanged!('chat-a');            // C（代次 3）排程，定时器未到

    gate.release();
    await vi.advanceTimersByTimeAsync(0);       // A 收尾：待跑代次 2 ≠ 最新 3 → 不补跑
    expect(m.loadMessages).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1200);    // C 的定时器到点 → 正常执行
    expect(m.loadMessages).toHaveBeenCalledTimes(2);
    vi.useRealTimers();
  });
});

// [W4/W5 MVU 联动接线] MVU 的解析事件走宿主 eventSource 同一总线：启动时必须把 started/ended 接上闸门，
// 否则闸门只能靠入场 flag 与观察窗判定，延后会不稳定；接线断在这里 = 整个联动静默失效。
describe('mainInitialize_ACU MVU 额外模型解析事件接线', () => {
  it('注册 mag_variable_update_started / _ended，事件入口真的写进闸门深度', async () => {
    const gate = await import('../../../src/service/runtime/mvu-analysis-gate');
    gate.resetMvuAnalysisGateForTest_ACU();

    expect(gate.MVU_ANALYSIS_STARTED_EVENT_ACU).toBe('mag_variable_update_started');
    expect(gate.MVU_ANALYSIS_ENDED_EVENT_ACU).toBe('mag_variable_update_ended');
    expect(typeof m.mvuStartedHandler).toBe('function');
    expect(typeof m.mvuEndedHandler).toBe('function');

    m.mvuStartedHandler!();
    expect(gate.getMvuAnalysisGateState_ACU().depth).toBe(1);
    m.mvuEndedHandler!();
    expect(gate.getMvuAnalysisGateState_ACU().depth).toBe(0);
    gate.resetMvuAnalysisGateForTest_ACU();
  });
});

// [幂等卫兵] mainInitialize_ACU 此前无自身幂等：重复进入（首次挂载失败 release 后二次启动 /
// 同 eventSource 二次调用）会重复注册全部事件监听（double-fire 主路径）并泄漏 chatId 轮询
// 定时器。修复：模块级 mainInitializeDone_ACU 卫兵，成功初始化一次即置位，重复进入 logDebug 早退。
describe('mainInitialize_ACU 幂等卫兵', () => {
  it('成功初始化后二次调用早退：不重复注册事件监听、不重复提示、不再尝试加载核心 API', async () => {
    const { mainInitialize_ACU } = await import('../../../src/presentation/bootstrap/init');
    const toast = await import('../../../src/presentation/theme/toast');
    const connect = await import('../../../src/presentation/triggers/settings-ui-sync/settings-ui-connect');
    const onBefore = m.api.eventSource.on.mock.calls.length;
    const makeFirstBefore = m.api.eventSource.makeFirst.mock.calls.length;
    const makeLastBefore = m.api.eventSource.makeLast.mock.calls.length;

    mainInitialize_ACU();

    // 卫兵早退先于 core API 加载尝试：不重复注册、不重复 toast、不二次加载。
    expect(m.api.eventSource.on.mock.calls.length).toBe(onBefore);
    expect(m.api.eventSource.makeFirst.mock.calls.length).toBe(makeFirstBefore);
    expect(m.api.eventSource.makeLast.mock.calls.length).toBe(makeLastBefore);
    expect(toast.showToastr_ACU).not.toHaveBeenCalled();
    expect(connect.attemptToLoadCoreApis_ACU).not.toHaveBeenCalled();
  });

  it('负向控制：core APIs 加载失败不置位卫兵（保留重试语义），恢复后可完成初始化，之后二次调用早退', async () => {
    vi.resetModules();
    const connect = await import('../../../src/presentation/triggers/settings-ui-sync/settings-ui-connect');
    vi.mocked(connect.attemptToLoadCoreApis_ACU).mockReturnValue(false);
    const toast = await import('../../../src/presentation/theme/toast');
    const { mainInitialize_ACU } = await import('../../../src/presentation/bootstrap/init');

    // 首次进入：core APIs 加载失败 → 不注册任何监听、不提示成功（走既有失败分支）。
    mainInitialize_ACU();
    expect(toast.showToastr_ACU).not.toHaveBeenCalled();
    expect(m.api.eventSource.on).not.toHaveBeenCalled();

    // 恢复后重试：卫兵未在失败路径置位，初始化可以完整完成（重试语义保留）。
    vi.mocked(connect.attemptToLoadCoreApis_ACU).mockReturnValue(true);
    mainInitialize_ACU();
    const registeredAfterFirstSuccess = m.api.eventSource.on.mock.calls.length;
    expect(registeredAfterFirstSuccess).toBeGreaterThan(0);
    expect(toast.showToastr_ACU).toHaveBeenCalledTimes(1);

    // 再次调用：卫兵早退，不重复注册、不重复提示。
    mainInitialize_ACU();
    expect(m.api.eventSource.on.mock.calls.length).toBe(registeredAfterFirstSuccess);
    expect(toast.showToastr_ACU).toHaveBeenCalledTimes(1);
  });
});

// [配对零产出证据] STARTED 冻结 ex 签名 → context → ENDED intent 的传递链。
// 只收紧「配对但零产出」子集：quiet/dryRun/续写桥逻辑不动，W5 重跑无 intent 不受影响。
describe('mainInitialize_ACU 配对零产出证据传递', () => {
  it('GENERATION_STARTED 把 ex 签名当第 4 参记入生成上下文', () => {
    m.api.chat = [
      { is_user: false, message_id: 5, mes: 'hello' },
      { is_user: true, message_id: 6, mes: 'hi' },
    ];
    m.generationStartedHandler!('normal', {}, false);
    expect(m.recordGenerationContext).toHaveBeenCalledWith(
      'normal', {}, false,
      { aiFloorCount: 1, latestAiMessageId: 5, latestContentHash: expect.any(String) },
    );
  });

  it('GENERATION_ENDED 把配对上下文的 preSignature 带进 intent', async () => {
    const sm = await import('../../../src/service/runtime/state-manager');
    vi.mocked(sm.shouldProcessAutoTableUpdateForGenerationEnded_ACU).mockReturnValue(true);
    const preSignature = { aiFloorCount: 1, latestAiMessageId: 5, latestContentHash: 'deadbeef' };
    m.consumeGenerationContext.mockReturnValue({ seq: 9, type: 'normal', params: {}, dryRun: false, at: 1, preSignature });
    m.api.chat = [{ is_user: false, message_id: 5, mes: 'hello' }];

    m.generationEndedHandler!(6);

    expect(m.handleNewMessage).toHaveBeenCalledWith(
      'GENERATION_ENDED',
      expect.objectContaining({ eventMessageId: 6, preSignature }),
    );
  });
});

// TT 帧架构：续写基线调度必须挂在生产 bootstrap 链上（与删楼守卫并列），
// 否则 boundary/bridge 的 notify 无监听、删楼嫁接无恢复适配，生产侧 dormant。
// 本用例不直接 import scheduler：只走 init 生产链，断言 notify 能搬运基线。
describe('mainInitialize_ACU 续写资料基线调度接线（TT-only）', () => {
  it('生产链 import 后 notify 把续写基线搬到表格 checkpoint 楼', async () => {
    const { mainInitialize_ACU } = await import('../../../src/presentation/bootstrap/init');
    mainInitialize_ACU();
    // 只经生产链与同步原语，不直接引用 scheduler 模块。
    const sync = await import('../../../src/service/chat/material-checkpoint-sync');
    const store = await import('../../../src/service/continuation/agent/agent-module-store');
    const model = await import('../../../src/service/continuation/agent/agent-model');

    const hookEntry = {
      id: 'H1', summary: '伏笔 H1', status: 'planted', importance: 'mid',
      plantedIndex: 0, updatedIndex: 0, plannedPayoff: '', retired: false, retiredReason: '',
    };
    const chat: any[] = [
      {
        mes: 'a', is_user: false,
        [model.AGENT_MODULE_FIELD_ACU]: {
          schemaVersion: 1, settledThroughIndex: 0, updatedAt: 1,
          revisions: { hooks: 0, infoGap: 0, constraints: 0, storyArc: 0, chronology: 0, webRefs: 0 },
          hooks: [hookEntry], infoGap: [], constraints: [],
        },
      },
      { mes: 'b', is_user: false },
      {
        mes: 'c', is_user: false,
        TavernDB_ACU_IsolatedData: {
          '': { storageFrame: { version: 2, checkpoint: { kind: 'full', reason: 'init', data: {} }, logEntries: [] }, _acu_storage_version: 2 },
        },
      },
    ];

    sync.notifyMaterialCheckpointFloor_ACU(chat, 2);

    expect(chat[2][model.AGENT_MODULE_FIELD_ACU]?.checkpoint).toBeDefined();
    expect(chat[2][model.AGENT_MODULE_FIELD_ACU].checkpoint.snapshot.hooks.map((item: { id: string }) => item.id)).toEqual(['H1']);
    expect(store.readAgentModuleSnapshot_ACU(chat).hooks.map(item => item.id)).toEqual(['H1']);
  });
});


/**
 * GENERATION_ENDED 的判定量改为开头单次扫描。
 *
 * 判别点：一次事件对同一条 chat 只允许扫一遍（旧实现 3~4 遍：宽档签名正序 + 两次逆扫、
 * 窄档计数两次 filter 拷贝），并且放行 / 跳过 / 早退三个分支的对外载荷逐字不变。
 */
describe('mainInitialize_ACU GENERATION_ENDED 单次扫描', () => {
  const longChat = () => Array.from({ length: 40 }, (_, index) => (
    index % 4 === 0
      ? { is_user: true, message_id: index, mes: `用户 ${index}` }
      : index % 9 === 0
        ? { is_user: false, extra: { type: 'narrator' }, message_id: index, mes: '旁白' }
        : { is_user: false, message_id: index, mes: `正文 ${index}` }
  ));

  afterEach(async () => {
    m.aiFloorReads = 0;
    const internal = await import('../../../src/service/continuation/internal-ai-events');
    vi.mocked(internal.consumeContinuationInternalAiGenerationEnded_ACU).mockReturnValue(null);
  });

  it('放行分支：40 楼聊天只扫一遍，且派发载荷逐字不变', async () => {
    const sm = await import('../../../src/service/runtime/state-manager');
    vi.mocked(sm.shouldProcessAutoTableUpdateForGenerationEnded_ACU).mockReturnValue(true);
    m.consumeGenerationContext.mockReturnValue(undefined);
    m.api.chat = longChat();
    const before = m.aiFloorReads;

    m.generationEndedHandler!(39);

    // 一遍扫描 = 每条消息各判一次 AI 楼（逆扫取末楼的那几趟已消失）。
    expect(m.aiFloorReads - before).toBe(m.api.chat.length);
    expect(sm.shouldProcessAutoTableUpdateForGenerationEnded_ACU).toHaveBeenCalledWith(undefined, {
      aiFloorCount: 30,
      latestAiMessageId: 39,
    });
    expect(m.handleNewMessage).toHaveBeenCalledTimes(1);
    const [eventType, intent] = m.handleNewMessage.mock.calls[0];
    expect(eventType).toBe('GENERATION_ENDED');
    expect(intent).toEqual({
      eventMessageId: 39,
      chatKey: '',
      isolationKey: '',
      capturedAt: expect.any(Number),
      capturedChatLength: 40,
      capturedAiFloorCount: 27,
      generationSeq: 3,
      preSignature: undefined,
    });
  });

  it('跳过分支：门控判否后不派发，诊断载荷里的窄档计数与放行分支同源', async () => {
    const sm = await import('../../../src/service/runtime/state-manager');
    vi.mocked(sm.shouldProcessAutoTableUpdateForGenerationEnded_ACU).mockReturnValue(false);
    m.consumeGenerationContext.mockReturnValue({ seq: 3, type: 'quiet', params: { quiet_prompt: '后台' }, dryRun: false, at: 1 });
    m.api.chat = longChat();
    const before = m.aiFloorReads;

    m.generationEndedHandler!(39);

    expect(m.aiFloorReads - before).toBe(m.api.chat.length);
    expect(m.handleNewMessage).not.toHaveBeenCalled();
    expect(m.logAutoFillSkip).toHaveBeenCalledTimes(1);
    expect(m.logAutoFillSkip.mock.calls[0][0]).toBe('quiet_or_background_generation');
    expect(m.logAutoFillSkip.mock.calls[0][1]).toEqual({
      eventType: 'GENERATION_ENDED',
      messageId: 39,
      eventMessageId: 39,
      chatKey: '',
      isolationKey: '',
      capturedChatLength: 40,
      capturedAiFloorCount: 27,
      lastGenerationType: undefined,
    });
  });

  it('早退分支：配对歧义时既不读第二遍签名也不派发', async () => {
    const sm = await import('../../../src/service/runtime/state-manager');
    vi.mocked(sm.shouldProcessAutoTableUpdateForGenerationEnded_ACU).mockReturnValue(true);
    m.generationEndMatchStatus = 'ambiguous';
    m.consumeGenerationContext.mockReturnValue({ seq: 9, type: 'quiet', params: {}, dryRun: false, at: 1 });
    m.api.chat = longChat();
    const before = m.aiFloorReads;

    m.generationEndedHandler!(39);

    // 歧义早退只需要配对用的扩展签名：一次正序扫描（不再额外逆扫取末楼）。
    expect(m.aiFloorReads - before).toBe(m.api.chat.length);
    expect(sm.shouldProcessAutoTableUpdateForGenerationEnded_ACU).not.toHaveBeenCalled();
    expect(m.handleNewMessage).not.toHaveBeenCalled();
  });
});

/**
 * 发送意图钩子必须过滤输入法上屏的回车。
 *
 * TT 2.3.0 已在宿主侧修掉 WebKit 的中文输入法回车（PR #208「中文输入法上屏的回车不再触发发送」），
 * 但我们自己的 keydown 钩子仍会把上屏回车记成一次「用户发送意图」，而该意图是自动填表/剧情的
 * **真实门控**（isRecentUserSendIntent_ACU 被 init.ts:873,960 与 state-manager.ts:210 消费）
 * ⇒ 窄口误触发。判据按 W3C：isComposing，外加 keyCode 229（旧 WebKit/Safari 不填 isComposing）。
 */
describe('发送意图钩子的 IME 过滤', () => {
  it('输入法上屏的回车不记发送意图，真实回车才记', async () => {
    const init = await import('../../../src/presentation/bootstrap/init');
    document.body.innerHTML = '<button id="send_but"></button><textarea id="send_textarea"></textarea>';
    // 复位「已绑定元素实例」记忆，让钩子按当前新元素重绑。
    (window as any).__ACU_sendIntentHooksInstalled = null;
    m.markSendIntent.mockClear();
    init.__installSendIntentCaptureHooksForTests_ACU();

    const ta = document.getElementById('send_textarea') as HTMLTextAreaElement;

    ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, isComposing: true }));
    expect(m.markSendIntent, 'isComposing 的上屏回车不是发送').not.toHaveBeenCalled();

    const legacyIme = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
    Object.defineProperty(legacyIme, 'keyCode', { value: 229 });
    ta.dispatchEvent(legacyIme);
    expect(m.markSendIntent, 'keyCode 229（旧 WebKit IME 处理中）不是发送').not.toHaveBeenCalled();

    ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    expect(m.markSendIntent).toHaveBeenCalledTimes(1);

    ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, bubbles: true, cancelable: true }));
    expect(m.markSendIntent, 'shift+Enter 是换行，既有行为不得回退').toHaveBeenCalledTimes(1);
  });
});

/**
 * 上游 #59（关联 #55）：宿主或其他脚本重建发送按钮 / 输入框后，挂在旧节点上的监听随旧节点失效，
 * 发送意图再也记不上 ⇒ 剧情推进每轮被判「非用户发送」跳过；要等切换聊天的重装路径才恢复。
 * 监听必须挂在文档上按目标委托，不依赖控件节点身份；重复安装不能重复计数。
 */
describe('发送意图钩子在发送控件重建后仍然有效', () => {
  it('按钮与输入框被替换成新节点后，点击 / 回车仍记发送意图，且重复安装不重复计数', async () => {
    const init = await import('../../../src/presentation/bootstrap/init');
    document.body.innerHTML = '<div id="form"><button id="send_but"><span class="icon"></span></button><textarea id="send_textarea"></textarea></div>';
    (window as any).__ACU_sendIntentHooksInstalled = null;
    init.__installSendIntentCaptureHooksForTests_ACU();
    init.__installSendIntentCaptureHooksForTests_ACU();

    // 宿主重建控件：旧节点整体换掉，不再调用安装函数
    document.getElementById('form')!.innerHTML = '<button id="send_but"><span class="icon"></span></button><textarea id="send_textarea"></textarea>';
    m.markSendIntent.mockClear();

    (document.querySelector('#send_but .icon') as HTMLElement).dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    expect(m.markSendIntent, '点到按钮内部图标也算点发送').toHaveBeenCalledTimes(1);

    (document.getElementById('send_textarea') as HTMLTextAreaElement)
      .dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    expect(m.markSendIntent).toHaveBeenCalledTimes(2);

    document.body.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    expect(m.markSendIntent, '发送控件之外的点击 / 回车不算').toHaveBeenCalledTimes(2);
  });
});

// 启动链与 CHAT_CHANGED 链一样，在每个 await 之后复核聊天身份；
// 启动链运行期间切了聊天就停下，交给随后补跑的 CHAT_CHANGED 链，不把旧聊天的表发布成新聊天的 runtime。
describe('R9-10 启动链中途切聊天', () => {
  it('merged refresh 期间切到另一个聊天时停在原地，不再捕获保管库或自检', async () => {
    const { runStartupChatInit_ACU } = await import('../../../src/presentation/bootstrap/init');
    m.resetScript.mockImplementation(async (chatId: string) => { m.currentChatKey = chatId; });
    m.refresh.mockImplementation(async () => { m.currentChatKey = 'chat-b'; return { mergedData: { sheet_a: {} }, degraded: false }; });

    await runStartupChatInit_ACU('chat-a');

    expect(m.refresh).toHaveBeenCalledOnce();
    expect(m.captureVault).not.toHaveBeenCalled();
    expect(m.dormantAudit).not.toHaveBeenCalled();
  });

  it('加载聊天消息期间切聊天时不再做 merged refresh', async () => {
    const { runStartupChatInit_ACU } = await import('../../../src/presentation/bootstrap/init');
    m.resetScript.mockImplementation(async (chatId: string) => { m.currentChatKey = chatId; });
    m.loadMessages.mockImplementation(async () => { m.currentChatKey = 'chat-b'; });

    await runStartupChatInit_ACU('chat-a');

    expect(m.refresh).not.toHaveBeenCalled();
  });

  it('聊天未切换时照常走完（捕获保管库）', async () => {
    const { runStartupChatInit_ACU } = await import('../../../src/presentation/bootstrap/init');
    m.resetScript.mockImplementation(async (chatId: string) => { m.currentChatKey = chatId; });
    m.loadMessages.mockImplementation(async () => undefined);
    m.refresh.mockImplementation(async () => ({ mergedData: { sheet_a: {} }, degraded: false }));

    await runStartupChatInit_ACU('chat-a');

    expect(m.captureVault).toHaveBeenCalledOnce();
  });
});

// 上游 issue #51：用户停止正文生成后，本轮的半截回复不自动填表 / 替换。
// 宿主停止时的事件顺序是 GENERATION_ENDED → GENERATION_STOPPED（→ MESSAGE_RECEIVED），
// 停止前已排队的任务要作废；停止后才到的同轮结束事件也不能再唤起自动链。
describe('mainInitialize_ACU 用户停止正文生成后不对本轮回复自动填表', () => {
  async function arm(): Promise<typeof import('../../../src/service/runtime/state-manager')> {
    const sm = await import('../../../src/service/runtime/state-manager');
    vi.mocked(sm.shouldProcessAutoTableUpdateForGenerationEnded_ACU).mockReturnValue(true);
    vi.mocked(sm.isQuietLikeGeneration_ACU).mockReturnValue(false);
    m.consumeGenerationContext.mockReturnValue(null);
    m.api.chat = [{ is_user: true, message_id: 0 }, { is_user: false, message_id: 1, mes: '半截' }];
    return sm;
  }

  afterEach(() => {
    // 下一轮正常生成恢复资格，避免停止状态泄漏到其它用例
    m.generationStartedHandler!('normal', {}, false);
  });

  it('停止时作废本轮已排队的自动任务', async () => {
    await arm();
    m.generationStoppedHandler!();
    expect(m.cancelPendingAutoTasks).toHaveBeenCalledWith('generation_stopped');
  });

  it('停止后晚到的同轮结束事件不再唤起自动链；下一轮正常生成恢复', async () => {
    await arm();
    m.generationStoppedHandler!();
    m.generationEndedHandler!(1);
    expect(m.handleNewMessage).not.toHaveBeenCalled();
    expect(m.logAutoFillSkip).toHaveBeenCalledWith('generation_stopped', expect.anything());

    m.generationStartedHandler!('normal', {}, false);
    m.generationEndedHandler!(1);
    expect(m.handleNewMessage).toHaveBeenCalledWith('GENERATION_ENDED', expect.objectContaining({ eventMessageId: 1 }));
  });

  it('停止后的 quiet / dryRun / 插件自动触发生成不恢复资格', async () => {
    const sm = await arm();
    m.generationStoppedHandler!();
    m.generationStartedHandler!('normal', {}, true);
    m.generationStartedHandler!('normal', { automatic_trigger: true }, false);
    vi.mocked(sm.isQuietLikeGeneration_ACU).mockReturnValueOnce(true);
    m.generationStartedHandler!('quiet', { quiet_prompt: 'x' }, false);
    m.generationEndedHandler!(1);
    expect(m.handleNewMessage).not.toHaveBeenCalled();
  });

  it('停掉的是后台 quiet 生成：不影响正文轮次的自动任务', async () => {
    const sm = await arm();
    vi.mocked(sm.discardLatestGenerationContext_ACU).mockReturnValueOnce({ seq: 5, type: 'quiet', params: { quiet_prompt: 'x' }, dryRun: false, at: 1 } as any);
    vi.mocked(sm.isQuietLikeGeneration_ACU).mockReturnValueOnce(true);
    m.generationStoppedHandler!();
    expect(m.cancelPendingAutoTasks).not.toHaveBeenCalled();
    m.generationEndedHandler!(1);
    expect(m.handleNewMessage).toHaveBeenCalledTimes(1);
  });
});

// 上游 #56：重新生成时宿主删掉旧回复后 await MESSAGE_DELETED，随后立即读世界书组装正文请求。
// 防抖调度宿主等不到 ⇒ 新请求带着被替换回复的表格结果。重新生成路径上的这次删楼必须当场跑完
// 回滚与世界书刷新再放行；其它删楼（用户手动删、普通生成期间）照旧走防抖。
describe('mainInitialize_ACU 重新生成删旧回复时先刷新数据再放行宿主', () => {
  beforeEach(async () => {
    const scheduler = await import('../../../src/presentation/bootstrap/chat-mutation-scheduler');
    scheduler.__resetChatMutationSchedulerForTests_ACU();
    vi.useFakeTimers();
  });
  afterEach(() => {
    m.generationEndedHandler!(1);
    vi.useRealTimers();
  });

  it('regenerate 删旧回复：处理函数等到合并刷新（含世界书）完成才返回，且不等前端回读', async () => {
    let release!: () => void;
    m.refresh.mockImplementationOnce(() => new Promise(res => { release = () => res({ mergedData: {} }); }));
    m.generationStartedHandler!('regenerate', {}, false);

    let returned = false;
    const pending = m.messageDeletedHandler!(1).then(() => { returned = true; });
    await vi.advanceTimersByTimeAsync(0);
    expect(m.refresh).toHaveBeenCalledWith({ skipReadbackWait: true });
    expect(returned, '刷新没完成前宿主不能继续读世界书').toBe(false);

    release();
    await pending;
    expect(returned).toBe(true);
  });

  it('普通删楼、或 regenerate 已被停止后的删楼：只走防抖，不阻塞宿主', async () => {
    m.generationStartedHandler!('normal', {}, false);
    await m.messageDeletedHandler!(1);
    expect(m.refresh).not.toHaveBeenCalled();

    m.generationStartedHandler!('regenerate', {}, false);
    m.generationStoppedHandler!();
    await m.messageDeletedHandler!(1);
    expect(m.refresh).not.toHaveBeenCalled();
  });

  it('同一次 regenerate 只对第一次删楼立即刷新；之后用户再删楼照旧防抖', async () => {
    m.generationStartedHandler!('regenerate', {}, false);
    await m.messageDeletedHandler!(1);
    expect(m.refresh).toHaveBeenCalledTimes(1);

    await m.messageDeletedHandler!(0);
    expect(m.refresh).toHaveBeenCalledTimes(1);
  });

  it('dryRun / quiet 的 regenerate 不算', async () => {
    const sm = await import('../../../src/service/runtime/state-manager');
    m.generationStartedHandler!('regenerate', {}, true);
    await m.messageDeletedHandler!(1);
    vi.mocked(sm.isQuietLikeGeneration_ACU).mockReturnValueOnce(true);
    m.generationStartedHandler!('regenerate', { quiet_prompt: 'x' }, false);
    await m.messageDeletedHandler!(1);
    expect(m.refresh).not.toHaveBeenCalled();
  });
});
