import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const {
  mockGetChatArray,
  mockLogAutoFillSkip,
} = vi.hoisted(() => ({
  mockGetChatArray: vi.fn(() => []),
  mockLogAutoFillSkip: vi.fn(),
}));

vi.mock('../../../src/data/gateways/chat-gateway', () => ({
  getChatArray_ACU: mockGetChatArray,
}));

vi.mock('../../../src/shared/trigger-diagnostics', () => ({
  logAutoFillSkip_ACU: mockLogAutoFillSkip,
}));

vi.mock('../../../src/shared/defaults-json.js', () => ({
  DEFAULT_CHAR_CARD_PROMPT_ACU: '',
  DEFAULT_PLOT_SETTINGS_ACU: {},
}));

vi.mock('../../../src/shared/defaults', () => ({
  DEFAULT_AUTO_UPDATE_FREQUENCY_ACU: 3,
  DEFAULT_AUTO_UPDATE_THRESHOLD_ACU: 5,
  DEFAULT_AUTO_UPDATE_TOKEN_THRESHOLD_ACU: 1000,
  DEFAULT_TABLE_FILL_MIN_RESPONSE_LENGTH_ACU: 1000,
  defaultVectorMemoryConfig_ACU: {},
}));

import {
  NEW_MESSAGE_DEBOUNCE_DELAY_ACU,
  USER_SEND_TRIGGER_TTL_MS_ACU,
  generationGate_ACU,
  loopState_ACU,
  planningGuard_ACU,
  isRecentUserSendIntent_ACU,
  recordLastUserSend_ACU,
  recordGenerationContext_ACU,
  hasActiveForegroundGeneration_ACU,
  resolveGenerationContextForEnded_ACU,
  consumeGenerationContextForEnded_ACU,
  discardLatestGenerationContext_ACU,
  isQuietLikeGeneration_ACU,
  isRecentUserSend_ACU,
  shouldProcessPlotForGeneration_ACU,
  shouldProcessDecisionRecallForGeneration_ACU,
  shouldProcessAutoTableUpdateForGenerationEnded_ACU,
  markChatChangedForEndedGate_ACU,
  requestTableFillStop_ACU,
  isTableFillStopRequested_ACU,
  isAutoUpdatingCard_ACU,
  markStoppedSendForRetry_ACU,
  clearStoppedSendRetry_ACU,
  isRetryOfStoppedSend_ACU,
  getCurrentIsolationKey_ACU,
  settings_ACU,
  _set_settings_ACU,
  _set_currentJsonTableData_ACU,
  _set_currentChatFileIdentifier_ACU,
  _set_coreApisAreReady_ACU,
  _set_allChatMessages_ACU,
  _set_lastTotalAiMessages_ACU,
  _set_isProcessing_Plot_ACU,
  _set_abortController_ACU,
  _set_tempPlotToSave_ACU,
  _set_pendingBaseStatePlacement_ACU,
  _set_suppressWorldbookInjectionInGreeting_ACU,
  _set_independentTableStates_ACU,
  _set_currentAbortController_ACU,
  _set_isAutoUpdatingCard_ACU,
  _set_manualExtraHint_ACU,
  _set_wasStoppedByUser_ACU,
  _set_autoFillDebounceTimer_ACU,
  _set_chatMutationDebounceTimer_ACU,
  trackAbortController_ACU,
  untrackAbortController_ACU,
  abortAllActiveRequests_ACU,
  abortOnChatMutation_ACU,
  getChatMutationAbortSignal_ACU,
  activeAbortControllers_ACU,
} from '../../../src/service/runtime/state-manager';

beforeEach(() => {
  vi.clearAllMocks();
  generationGate_ACU.lastUserMessageId = null;
  generationGate_ACU.lastUserMessageText = '';
  generationGate_ACU.lastUserMessageAt = 0;
  generationGate_ACU.lastUserSendIntentAt = 0;
  generationGate_ACU.lastGeneration = null;
  generationGate_ACU.generationSeq = 0;
  generationGate_ACU.activeGenerations = [];
  (generationGate_ACU as any).generationEndMatchQuarantineUntil_ACU = 0;
  generationGate_ACU.lastEndedFloorSignature_ACU = null;
  expect(generationGate_ACU.lastEndedFloorSignature_ACU).toBeNull();
  (generationGate_ACU as any).awaitingChatBaseline_ACU = false;
  loopState_ACU.isLooping = false;
  loopState_ACU.isRetrying = false;
  loopState_ACU.timerId = null;
  loopState_ACU.retryCount = 0;
  loopState_ACU.startTime = 0;
  loopState_ACU.totalDuration = 0;
  loopState_ACU.tickInterval = null;
  loopState_ACU.awaitingReply = false;
  planningGuard_ACU.inProgress = false;
  planningGuard_ACU.ignoreNextGenerationEndedCount = 0;
  activeAbortControllers_ACU.clear();
});

describe('常量导出', () => {
  it('NEW_MESSAGE_DEBOUNCE_DELAY_ACU 为 500', () => {
    expect(NEW_MESSAGE_DEBOUNCE_DELAY_ACU).toBe(500);
  });

  it('USER_SEND_TRIGGER_TTL_MS_ACU 为 12000', () => {
    expect(USER_SEND_TRIGGER_TTL_MS_ACU).toBe(12000);
  });
});

describe('isRecentUserSendIntent_ACU', () => {

  it('超过 TTL 后返回 false', () => {
    generationGate_ACU.lastUserSendIntentAt = Date.now() - USER_SEND_TRIGGER_TTL_MS_ACU - 1;
    expect(isRecentUserSendIntent_ACU()).toBe(false);
  });
});

describe('recordLastUserSend_ACU', () => {

  it('消息不是用户消息时不记录', () => {
    mockGetChatArray.mockReturnValue([{ is_user: false, mes: 'AI回复' }]);
    recordLastUserSend_ACU(0);
    expect(generationGate_ACU.lastUserMessageId).toBeNull();
  });

  it('mes 为 undefined 时记录空字符串', () => {
    const chat = [{ is_user: true }];
    mockGetChatArray.mockReturnValue(chat);
    recordLastUserSend_ACU(0);
    expect(generationGate_ACU.lastUserMessageText).toBe('');
  });
});

describe('recordGenerationContext_ACU', () => {

  it('前台生成结束时先消费自身上下文，后续 quiet 生成不影响本轮判定', () => {
    recordGenerationContext_ACU('normal', {}, false);
    expect(shouldProcessAutoTableUpdateForGenerationEnded_ACU()).toBe(true);

    recordGenerationContext_ACU('quiet', { quiet_prompt: '第三方插件后台任务' }, false);
    expect(shouldProcessAutoTableUpdateForGenerationEnded_ACU()).toBe(false);
  });

  it('dry-run 上下文不入配对：真实 STARTED 之后插入的 dry-run 不会吞掉真实 ENDED', () => {
    const real = recordGenerationContext_ACU('normal', {}, false);
    recordGenerationContext_ACU('normal', {}, true);

    const consumed = consumeGenerationContextForEnded_ACU();
    expect(consumed?.seq).toBe(real.seq);
    expect(consumed?.dryRun).toBe(false);
    expect(generationGate_ACU.activeGenerations).toHaveLength(0);
  });

  it('栈里只剩 dry-run 上下文时按无配对处理，不冒充真实生成', () => {
    recordGenerationContext_ACU('normal', {}, true);
    expect(consumeGenerationContextForEnded_ACU()).toBeNull();
  });

  it('dryRun 为非布尔真值时同样不入配对（与门控的真值口径同进同退）', () => {
    const real = recordGenerationContext_ACU('normal', {}, false);
    recordGenerationContext_ACU('normal', {}, 1 as any);
    expect(consumeGenerationContextForEnded_ACU()?.seq).toBe(real.seq);
  });

  it('GENERATION_STOPPED 同样跳过未闭合的 dry-run，返回真实上下文（桥侧绑定见 host-generation-bridge 单测）', () => {
    const real = recordGenerationContext_ACU('normal', {}, false);
    recordGenerationContext_ACU('normal', {}, true);
    expect(discardLatestGenerationContext_ACU()?.seq).toBe(real.seq);
    expect(generationGate_ACU.activeGenerations).toHaveLength(0);
  });

});

describe('hasActiveForegroundGeneration_ACU：是否有正文生成在途', () => {
  it('普通 / 重新生成在途为真；结束配对后为假', () => {
    expect(hasActiveForegroundGeneration_ACU()).toBe(false);
    recordGenerationContext_ACU('regenerate', {}, false);
    expect(hasActiveForegroundGeneration_ACU()).toBe(true);
    resolveGenerationContextForEnded_ACU();
    expect(hasActiveForegroundGeneration_ACU()).toBe(false);
  });

  it('quiet、dryRun、插件自动触发的生成不算正文生成', () => {
    recordGenerationContext_ACU('quiet', { quiet_prompt: '后台' }, false);
    recordGenerationContext_ACU('normal', {}, true);
    recordGenerationContext_ACU('normal', { automatic_trigger: true }, false);
    expect(hasActiveForegroundGeneration_ACU()).toBe(false);
  });
});

describe('前台生成上下文的有效期', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('前台生成跑了 95 秒才结束，仍能配对到自己的上下文', () => {
    const regenerate = recordGenerationContext_ACU('regenerate', {}, false);
    vi.advanceTimersByTime(95_000);

    expect(resolveGenerationContextForEnded_ACU()).toEqual({ status: 'matched', context: regenerate });
  });

  it('长时间生成后，配对放行不受「楼数相同、无 message_id」的无配对收紧影响', () => {
    generationGate_ACU.lastEndedFloorSignature_ACU = { aiFloorCount: 6, latestAiMessageId: null };
    recordGenerationContext_ACU('regenerate', {}, false);
    vi.advanceTimersByTime(95_000);

    expect(shouldProcessAutoTableUpdateForGenerationEnded_ACU(undefined, { aiFloorCount: 6, latestAiMessageId: null })).toBe(true);
  });

  it('quiet 上下文仍按 60 秒过期（后台生成未必有配对的 ENDED）', () => {
    recordGenerationContext_ACU('quiet', { quiet_prompt: '后台任务' }, false);
    vi.advanceTimersByTime(61_000);

    expect(resolveGenerationContextForEnded_ACU().status).toBe('none');
  });

  it('新的前台 STARTED 顶掉旧的未闭合前台上下文（宿主不会同时跑两个前台生成），不判歧义', () => {
    recordGenerationContext_ACU('normal', {}, false);
    vi.advanceTimersByTime(120_000);
    const regenerate = recordGenerationContext_ACU('regenerate', {}, false);

    expect(resolveGenerationContextForEnded_ACU()).toEqual({ status: 'matched', context: regenerate });
  });

  it('dry-run 不顶掉在飞的前台上下文', () => {
    const real = recordGenerationContext_ACU('normal', {}, false);
    recordGenerationContext_ACU('normal', {}, true);

    expect(resolveGenerationContextForEnded_ACU().context?.seq).toBe(real.seq);
  });

  it('前台生成期间的 quiet 生成仍与前台并存（照旧按歧义处理），不被顶掉', () => {
    recordGenerationContext_ACU('normal', {}, false);
    recordGenerationContext_ACU('quiet', { quiet_prompt: '后台任务' }, false);

    expect(resolveGenerationContextForEnded_ACU().status).toBe('ambiguous');
  });

  it('前台上下文也有上限：30 分钟仍未结束则过期', () => {
    recordGenerationContext_ACU('normal', {}, false);
    vi.advanceTimersByTime(31 * 60_000);

    expect(resolveGenerationContextForEnded_ACU().status).toBe('none');
  });
});

describe('resolveGenerationContextForEnded_ACU — 并发结束配对', () => {
  const pre0 = { aiFloorCount: 2, latestAiMessageId: 20, latestContentHash: 'pre-0' };
  const pre1 = { aiFloorCount: 3, latestAiMessageId: 30, latestContentHash: 'pre-1' };
  const endedAfterOutput = { aiFloorCount: 3, latestAiMessageId: 31, latestContentHash: 'ended-1' };
  const endedQuiet = { aiFloorCount: 3, latestAiMessageId: 31, latestContentHash: 'ended-1' };

  it('normal 与 quiet 反向交错时不能 LIFO 吃掉 quiet，签名无法唯一证明则 fail closed', () => {
    recordGenerationContext_ACU('normal', {}, false, pre0);
    recordGenerationContext_ACU('quiet', { quiet_prompt: '后台任务' }, false, pre0);

    const result = resolveGenerationContextForEnded_ACU(endedAfterOutput);

    expect(result).toEqual({ status: 'ambiguous', context: null });
    expect(generationGate_ACU.activeGenerations).toHaveLength(0);
    expect(resolveGenerationContextForEnded_ACU(endedAfterOutput)).toEqual({ status: 'ambiguous', context: null });
    expect(shouldProcessAutoTableUpdateForGenerationEnded_ACU(undefined, endedAfterOutput)).toBe(false);
  });

  it('即使两个上下文的 preSignature 不同，ENDED 无 id 时仍不把较早 normal 误认成 quiet 的收尾', () => {
    recordGenerationContext_ACU('normal', {}, false, pre0);
    recordGenerationContext_ACU('quiet', { quiet_prompt: '后台任务' }, false, pre1);

    const result = resolveGenerationContextForEnded_ACU(endedQuiet);

    expect(result.status).toBe('ambiguous');
    expect(result.context).toBeNull();
    expect(shouldProcessAutoTableUpdateForGenerationEnded_ACU()).toBe(false);
  });

  it('只剩一个上下文时按唯一活动上下文配对，不受 preSignature 是否变化影响', () => {
    const normal = recordGenerationContext_ACU('normal', {}, false, pre0);

    expect(resolveGenerationContextForEnded_ACU(endedAfterOutput)).toEqual({
      status: 'matched',
      context: normal,
    });
  });
});

describe('isQuietLikeGeneration_ACU', () => {

  it('params.quiet_prompt 有内容时返回 true', () => {
    expect(isQuietLikeGeneration_ACU('normal', { quiet_prompt: '静默提示' })).toBe(true);
  });

  it('params.quiet_prompt 为纯空白时返回 false', () => {
    expect(isQuietLikeGeneration_ACU('normal', { quiet_prompt: '   ' })).toBe(false);
  });
});

describe('isRecentUserSend_ACU', () => {

  it('超过 TTL 后返回 false', () => {
    generationGate_ACU.lastUserMessageAt = Date.now() - USER_SEND_TRIGGER_TTL_MS_ACU - 1;
    expect(isRecentUserSend_ACU()).toBe(false);
  });
});

describe('shouldProcessPlotForGeneration_ACU', () => {

  it('本库停掉的那次发送：同一聊天的下一次「重新生成」补跑剧情推进；换了聊天或已清除则不补跑', () => {
    _set_settings_ACU({ plotSettings: { enabled: true } });
    mockGetChatArray.mockReturnValue([]);
    generationGate_ACU.lastUserMessageAt = 0;
    generationGate_ACU.lastUserSendIntentAt = 0;
    _set_currentChatFileIdentifier_ACU('chat-a');
    expect(shouldProcessPlotForGeneration_ACU('regenerate', {}, false)).toBe(false);
    markStoppedSendForRetry_ACU();
    expect(isRetryOfStoppedSend_ACU('regenerate')).toBe(true);
    expect(isRetryOfStoppedSend_ACU('normal')).toBe(false);
    expect(shouldProcessPlotForGeneration_ACU('regenerate', {}, false)).toBe(true);
    _set_currentChatFileIdentifier_ACU('chat-b');
    expect(shouldProcessPlotForGeneration_ACU('regenerate', {}, false)).toBe(false);
    _set_currentChatFileIdentifier_ACU('chat-a');
    clearStoppedSendRetry_ACU();
    expect(shouldProcessPlotForGeneration_ACU('regenerate', {}, false)).toBe(false);
  });

  it('无新鲜消息也无新鲜 intent 时返回 false', () => {
    _set_settings_ACU({ plotSettings: { enabled: true } });
    mockGetChatArray.mockReturnValue([]);
    generationGate_ACU.lastUserMessageAt = 0;
    generationGate_ACU.lastUserSendIntentAt = 0;
    expect(shouldProcessPlotForGeneration_ACU('normal', {}, false)).toBe(false);
  });
});

describe('shouldProcessDecisionRecallForGeneration_ACU', () => {
  it('总开关开着且用法是单独召回时才在发送前接管；替换剧情推进的任务时交给剧情推进', () => {
    mockGetChatArray.mockReturnValue([]);
    generationGate_ACU.lastUserMessageAt = 0;
    generationGate_ACU.lastUserSendIntentAt = 0;
    _set_currentChatFileIdentifier_ACU('chat-a');
    markStoppedSendForRetry_ACU();
    try {
      _set_settings_ACU({ decisionRecallSettings: { enabled: true, mode: 'standalone' } });
      expect(shouldProcessDecisionRecallForGeneration_ACU('regenerate', {}, false)).toBe(true);
      _set_settings_ACU({ decisionRecallSettings: { enabled: true } });
      expect(shouldProcessDecisionRecallForGeneration_ACU('regenerate', {}, false)).toBe(true);
      _set_settings_ACU({ decisionRecallSettings: { enabled: true, mode: 'plot_task' } });
      expect(shouldProcessDecisionRecallForGeneration_ACU('regenerate', {}, false)).toBe(false);
      _set_settings_ACU({ decisionRecallSettings: { enabled: false, mode: 'standalone' } });
      expect(shouldProcessDecisionRecallForGeneration_ACU('regenerate', {}, false)).toBe(false);
    } finally {
      clearStoppedSendRetry_ACU();
    }
  });
});

describe('shouldProcessAutoTableUpdateForGenerationEnded_ACU', () => {

  it('dry-run 上下文不入配对：其后 ENDED 走无配对路径（签名缺失时保守放行）', () => {
    recordGenerationContext_ACU('normal', {}, true);
    expect(shouldProcessAutoTableUpdateForGenerationEnded_ACU()).toBe(true);
    expect(generationGate_ACU.activeGenerations).toHaveLength(0);
  });

  it('quiet 类型时返回 false', () => {
    recordGenerationContext_ACU('quiet', {}, false);
    expect(shouldProcessAutoTableUpdateForGenerationEnded_ACU()).toBe(false);
  });
});

describe('shouldProcessAutoTableUpdateForGenerationEnded_ACU 无配对 ENDED 的新 AI 楼证据', () => {
  const signature = (aiFloorCount: number, latestAiMessageId: number | null) => ({ aiFloorCount, latestAiMessageId });
  const paired = (over: any = {}) => ({ seq: 1, type: 'normal', params: {}, dryRun: false, at: Date.now(), ...over });

  it('无配对 + 签名与上次放行完全相同 → 丢弃并记 unpaired_ended_no_new_output', () => {
    generationGate_ACU.lastEndedFloorSignature_ACU = signature(2, 9);
    expect(shouldProcessAutoTableUpdateForGenerationEnded_ACU(null, signature(2, 9))).toBe(false);
    expect(mockLogAutoFillSkip).toHaveBeenCalledWith('unpaired_ended_no_new_output', { aiFloorCount: 2, latestAiMessageId: 9 });
    expect(generationGate_ACU.lastEndedFloorSignature_ACU).toEqual(signature(2, 9));
    expect(shouldProcessAutoTableUpdateForGenerationEnded_ACU(null, signature(2, 9))).toBe(false);
    expect(mockLogAutoFillSkip).toHaveBeenCalledTimes(2);
  });

  it('切换 / 新建聊天后第一条无配对 ENDED 只立新聊天基线、不放行；之后有新 AI 楼才放行（移植上游 54366b0c）', () => {
    generationGate_ACU.lastEndedFloorSignature_ACU = signature(2, 9);
    markChatChangedForEndedGate_ACU();
    expect(shouldProcessAutoTableUpdateForGenerationEnded_ACU(null, signature(5, 30))).toBe(false);
    expect(generationGate_ACU.lastEndedFloorSignature_ACU).toEqual(signature(5, 30));
    expect(shouldProcessAutoTableUpdateForGenerationEnded_ACU(null, signature(5, 30))).toBe(false);
    expect(shouldProcessAutoTableUpdateForGenerationEnded_ACU(null, signature(6, 32))).toBe(true);
  });

  it('切聊天后宿主没派发载入时的 ENDED：等基线过期作废，之后的真实回复不会被吞', () => {
    vi.useFakeTimers();
    try {
      generationGate_ACU.lastEndedFloorSignature_ACU = signature(2, 9);
      markChatChangedForEndedGate_ACU();
      vi.advanceTimersByTime(60_000);
      expect(shouldProcessAutoTableUpdateForGenerationEnded_ACU(null, signature(6, 32))).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('切换聊天后有配对的真实生成照常放行，并结束「等基线」状态', () => {
    markChatChangedForEndedGate_ACU();
    expect(shouldProcessAutoTableUpdateForGenerationEnded_ACU(paired() as any, signature(3, 12))).toBe(true);
    expect(shouldProcessAutoTableUpdateForGenerationEnded_ACU(null, signature(4, 14))).toBe(true);
  });

  it('无配对 + AI 楼数增加 → 放行，并且放行时登记当次签名', () => {
    generationGate_ACU.lastEndedFloorSignature_ACU = signature(2, 9);
    expect(shouldProcessAutoTableUpdateForGenerationEnded_ACU(null, signature(3, 10))).toBe(true);
    expect(mockLogAutoFillSkip).not.toHaveBeenCalled();
    expect(generationGate_ACU.lastEndedFloorSignature_ACU).toEqual(signature(3, 10));
    expect(shouldProcessAutoTableUpdateForGenerationEnded_ACU(null, signature(3, 10))).toBe(false);
  });

  it('推演⑤：无配对 + 楼数相同但最新楼 message_id 变化（regenerate）→ 放行', () => {
    generationGate_ACU.lastEndedFloorSignature_ACU = signature(2, 9);
    expect(shouldProcessAutoTableUpdateForGenerationEnded_ACU(null, signature(2, 12))).toBe(true);
    expect(generationGate_ACU.lastEndedFloorSignature_ACU).toEqual(signature(2, 12));
  });

  it('推演⑥：无配对 + message_id 未变但楼数增加（群聊代打 / 开场白新楼）→ 放行', () => {
    generationGate_ACU.lastEndedFloorSignature_ACU = signature(2, 9);
    expect(shouldProcessAutoTableUpdateForGenerationEnded_ACU(null, signature(3, 9))).toBe(true);
    expect(generationGate_ACU.lastEndedFloorSignature_ACU).toEqual(signature(3, 9));
  });

  it('无配对 + 启动后首次（既有签名为 null）→ 保守放行并登记', () => {
    expect(generationGate_ACU.lastEndedFloorSignature_ACU).toBeNull();
    expect(shouldProcessAutoTableUpdateForGenerationEnded_ACU(null, signature(2, 9))).toBe(true);
    expect(mockLogAutoFillSkip).not.toHaveBeenCalled();
    expect(generationGate_ACU.lastEndedFloorSignature_ACU).toEqual(signature(2, 9));
  });

  it('推演④：无配对 + 只有 user 楼新增（查看器 send_if_empty）→ 签名不变 → 丢弃', () => {
    generationGate_ACU.lastEndedFloorSignature_ACU = signature(2, 9);
    expect(shouldProcessAutoTableUpdateForGenerationEnded_ACU(null, signature(2, 9))).toBe(false);
    expect(mockLogAutoFillSkip).toHaveBeenCalledTimes(1);
  });

  it('无配对 + 调用方没读聊天数组（签名 undefined/null）→ 逐字保持既有放行，且不抹掉既有签名', () => {
    generationGate_ACU.lastEndedFloorSignature_ACU = signature(2, 9);
    expect(shouldProcessAutoTableUpdateForGenerationEnded_ACU(null)).toBe(true);
    expect(shouldProcessAutoTableUpdateForGenerationEnded_ACU(null, undefined)).toBe(true);
    expect(shouldProcessAutoTableUpdateForGenerationEnded_ACU(null, null)).toBe(true);
    expect(generationGate_ACU.lastEndedFloorSignature_ACU).toEqual(signature(2, 9));
    expect(mockLogAutoFillSkip).not.toHaveBeenCalled();
  });

  it('门控自行消费上下文的历史调用形状（省略 context）同样适用收紧规则', () => {
    generationGate_ACU.lastEndedFloorSignature_ACU = signature(1, 3);
    expect(shouldProcessAutoTableUpdateForGenerationEnded_ACU(undefined, signature(1, 3))).toBe(false);
    expect(shouldProcessAutoTableUpdateForGenerationEnded_ACU(undefined, signature(2, 4))).toBe(true);
  });

  it('配对上下文拒绝（dryRun / quiet / quiet_prompt / automatic_trigger）语义一字不变', () => {
    generationGate_ACU.lastEndedFloorSignature_ACU = signature(2, 9);
    expect(shouldProcessAutoTableUpdateForGenerationEnded_ACU(paired({ dryRun: true }), signature(2, 9))).toBe(false);
    expect(shouldProcessAutoTableUpdateForGenerationEnded_ACU(paired({ type: 'quiet' }), signature(2, 9))).toBe(false);
    expect(shouldProcessAutoTableUpdateForGenerationEnded_ACU(paired({ params: { quiet_prompt: '静默' } }), signature(2, 9))).toBe(false);
    expect(shouldProcessAutoTableUpdateForGenerationEnded_ACU(paired({ params: { automatic_trigger: true } }), signature(2, 9))).toBe(false);
    expect(mockLogAutoFillSkip).not.toHaveBeenCalled();
    expect(generationGate_ACU.lastEndedFloorSignature_ACU).toEqual(signature(2, 9));
  });

  it('真实生成被未闭合的 dry-run 压在栈顶时仍放行（此前会双双静默跳过填表与正文替换）', () => {
    generationGate_ACU.lastEndedFloorSignature_ACU = signature(2, 9);
    recordGenerationContext_ACU('normal', {}, false);
    recordGenerationContext_ACU('normal', {}, true);
    expect(shouldProcessAutoTableUpdateForGenerationEnded_ACU(undefined, signature(3, 10))).toBe(true);
    expect(mockLogAutoFillSkip).not.toHaveBeenCalled();
    expect(generationGate_ACU.lastEndedFloorSignature_ACU).toEqual(signature(3, 10));
  });

  it('栈里只剩 dry-run 上下文 + 零产出签名 → 仍按无配对丢弃（不误开自动链）', () => {
    generationGate_ACU.lastEndedFloorSignature_ACU = signature(2, 9);
    recordGenerationContext_ACU('normal', {}, true);
    expect(shouldProcessAutoTableUpdateForGenerationEnded_ACU(undefined, signature(2, 9))).toBe(false);
    expect(mockLogAutoFillSkip).toHaveBeenCalledWith('unpaired_ended_no_new_output', { aiFloorCount: 2, latestAiMessageId: 9 });
  });

  it('配对普通生成即使零产出也照样放行（收紧不碰配对路径），但会登记当次签名', () => {
    expect(shouldProcessAutoTableUpdateForGenerationEnded_ACU(paired(), signature(2, 9))).toBe(true);
    expect(mockLogAutoFillSkip).not.toHaveBeenCalled();
    expect(generationGate_ACU.lastEndedFloorSignature_ACU).toEqual(signature(2, 9));
  });

  it('推演③：真实一轮（配对放行）之后，外部插件的同楼假 ended 在门控源头就被丢弃', () => {
    expect(shouldProcessAutoTableUpdateForGenerationEnded_ACU(paired(), signature(4, 11))).toBe(true);
    expect(shouldProcessAutoTableUpdateForGenerationEnded_ACU(null, signature(4, 11))).toBe(false);
    expect(mockLogAutoFillSkip).toHaveBeenCalledWith('unpaired_ended_no_new_output', { aiFloorCount: 4, latestAiMessageId: 11 });
  });
});

describe('getCurrentIsolationKey_ACU', () => {
  it('隔离未启用时返回空字符串', () => {
    _set_settings_ACU({ dataIsolationEnabled: false, dataIsolationCode: 'abc' });
    expect(getCurrentIsolationKey_ACU()).toBe('');
  });

  it('隔离启用时返回隔离码', () => {
    _set_settings_ACU({ dataIsolationEnabled: true, dataIsolationCode: 'test_code' });
    expect(getCurrentIsolationKey_ACU()).toBe('test_code');
  });

  it('隔离启用但隔离码为空时返回空字符串', () => {
    _set_settings_ACU({ dataIsolationEnabled: true, dataIsolationCode: '' });
    expect(getCurrentIsolationKey_ACU()).toBe('');
  });
});

describe('Setter 函数', () => {

  it('自动填表与聊天变更防抖 timer 独立保存', async () => {
    const autoFillTimer = { kind: 'auto-fill' };
    const chatMutationTimer = { kind: 'chat-mutation' };

    _set_autoFillDebounceTimer_ACU(autoFillTimer);
    _set_chatMutationDebounceTimer_ACU(chatMutationTimer);

    const mod = await import('../../../src/service/runtime/state-manager');
    expect(mod.autoFillDebounceTimer_ACU).toBe(autoFillTimer);
    expect(mod.chatMutationDebounceTimer_ACU).toBe(chatMutationTimer);

    _set_autoFillDebounceTimer_ACU(null);
    _set_chatMutationDebounceTimer_ACU(null);
  });
});

describe('AbortController 管理', () => {
  it('trackAbortController_ACU 添加到集合', () => {
    const controller = { abort: vi.fn() };
    trackAbortController_ACU(controller);
    expect(activeAbortControllers_ACU.has(controller)).toBe(true);
  });

  it('trackAbortController_ACU null 不添加', () => {
    trackAbortController_ACU(null);
    expect(activeAbortControllers_ACU.size).toBe(0);
  });

  it('untrackAbortController_ACU 从集合移除', () => {
    const controller = { abort: vi.fn() };
    trackAbortController_ACU(controller);
    untrackAbortController_ACU(controller);
    expect(activeAbortControllers_ACU.has(controller)).toBe(false);
  });

  it('untrackAbortController_ACU null 不报错', () => {
    expect(() => untrackAbortController_ACU(null)).not.toThrow();
  });

  it('abortAllActiveRequests_ACU 中止所有并清空', () => {
    const c1 = { abort: vi.fn() };
    const c2 = { abort: vi.fn() };
    trackAbortController_ACU(c1);
    trackAbortController_ACU(c2);
    abortAllActiveRequests_ACU();
    expect(c1.abort).toHaveBeenCalled();
    expect(c2.abort).toHaveBeenCalled();
    expect(activeAbortControllers_ACU.size).toBe(0);
  });

  it('R10A-19：abortAllActiveRequests_ACU({ keepPlot: true }) 只中止填表请求，剧情推进请求保留在登记中', () => {
    const table = { abort: vi.fn() };
    const plot = { abort: vi.fn() };
    trackAbortController_ACU(table);
    trackAbortController_ACU(plot, 'plot');

    abortAllActiveRequests_ACU({ keepPlot: true });

    expect(table.abort).toHaveBeenCalled();
    expect(plot.abort).not.toHaveBeenCalled();
    expect(activeAbortControllers_ACU.has(plot)).toBe(true);
    abortAllActiveRequests_ACU();
    expect(plot.abort).toHaveBeenCalled();
    expect(activeAbortControllers_ACU.size).toBe(0);
  });

  it('终止填表锁存到本轮结束：一次性停止标记被复位后仍算已终止；本轮放开「正在填表」才解除', () => {
    const fill = { abort: vi.fn() };
    const plot = { abort: vi.fn() };
    trackAbortController_ACU(fill);
    trackAbortController_ACU(plot, 'plot');
    _set_isAutoUpdatingCard_ACU(true);
    requestTableFillStop_ACU();
    expect(fill.abort).toHaveBeenCalled();
    expect(plot.abort).not.toHaveBeenCalled();
    _set_wasStoppedByUser_ACU(false);
    expect(isTableFillStopRequested_ACU()).toBe(true);
    expect(isAutoUpdatingCard_ACU).toBe(true);
    _set_isAutoUpdatingCard_ACU(false);
    expect(isTableFillStopRequested_ACU()).toBe(false);
    abortAllActiveRequests_ACU();
  });

  it('「正在填表」置位前点的终止：置位后补锁存，扛得住一次性标记复位；之前的终止不算', async () => {
    const { getTableFillStopSeq_ACU, latchTableFillStopRequestedSince_ACU } = await import('../../../src/service/runtime/state-manager');
    requestTableFillStop_ACU();
    const seq = getTableFillStopSeq_ACU();
    _set_wasStoppedByUser_ACU(false);
    _set_isAutoUpdatingCard_ACU(true);
    latchTableFillStopRequestedSince_ACU(seq);
    expect(isTableFillStopRequested_ACU()).toBe(false);
    _set_isAutoUpdatingCard_ACU(false);

    const seqAtStart = getTableFillStopSeq_ACU();
    requestTableFillStop_ACU();
    _set_wasStoppedByUser_ACU(false);
    _set_isAutoUpdatingCard_ACU(true);
    latchTableFillStopRequestedSince_ACU(seqAtStart);
    _set_wasStoppedByUser_ACU(false);
    expect(isTableFillStopRequested_ACU()).toBe(true);
    _set_isAutoUpdatingCard_ACU(false);
    expect(isTableFillStopRequested_ACU()).toBe(false);
    abortAllActiveRequests_ACU();
  });

  it('终止后本轮迟迟不结束：30 秒后仍是同一轮就强制放开；期间已换新一轮则不动', () => {
    vi.useFakeTimers();
    try {
      _set_isAutoUpdatingCard_ACU(true);
      requestTableFillStop_ACU();
      vi.advanceTimersByTime(29_000);
      expect(isAutoUpdatingCard_ACU).toBe(true);
      vi.advanceTimersByTime(2_000);
      expect(isAutoUpdatingCard_ACU).toBe(false);

      _set_isAutoUpdatingCard_ACU(true);
      requestTableFillStop_ACU();
      _set_isAutoUpdatingCard_ACU(false);
      _set_isAutoUpdatingCard_ACU(true);
      vi.advanceTimersByTime(31_000);
      expect(isAutoUpdatingCard_ACU).toBe(true);
      _set_isAutoUpdatingCard_ACU(false);
    } finally {
      vi.useRealTimers();
      _set_wasStoppedByUser_ACU(false);
    }
  });

  it('一轮填表开始时记下楼层：之后删楼 / 切聊天让某楼号对应的消息变了就报告对不上；追加新楼不算；本轮结束后不再约束', async () => {
    const { fillRunTargetsStillInPlace_ACU } = await import('../../../src/service/runtime/state-manager');
    const chat: any[] = [{ mes: '0' }, { mes: '1' }, { mes: '2' }, { mes: '3' }];
    mockGetChatArray.mockReturnValue(chat);
    try {
      expect(fillRunTargetsStillInPlace_ACU(3)).toBe(true);
      _set_isAutoUpdatingCard_ACU(true);
      chat.push({ mes: '4' });
      expect(fillRunTargetsStillInPlace_ACU(3)).toBe(true);

      chat.splice(2, 1);
      expect(fillRunTargetsStillInPlace_ACU(1)).toBe(true);
      expect(fillRunTargetsStillInPlace_ACU(2)).toBe(false);

      chat.splice(0, chat.length, { mes: 'B0' }, { mes: 'B1' }, { mes: 'B2' }, { mes: 'B3' });
      expect(fillRunTargetsStillInPlace_ACU(0)).toBe(false);
      expect(fillRunTargetsStillInPlace_ACU(9)).toBe(false);

      _set_isAutoUpdatingCard_ACU(false);
      expect(fillRunTargetsStillInPlace_ACU(3)).toBe(true);
    } finally {
      _set_isAutoUpdatingCard_ACU(false);
      mockGetChatArray.mockReturnValue([]);
    }
  });

  it('一轮填表结束（「正在填表」被放开）时通知订阅者一次；本来就没在填表的复位不通知；退订后不再通知', async () => {
    const { onTableFillRunEnded_ACU } = await import('../../../src/service/runtime/state-manager');
    const listener = vi.fn();
    const failing = vi.fn(() => { throw new Error('listener boom'); });
    const offFailing = onTableFillRunEnded_ACU(failing);
    const off = onTableFillRunEnded_ACU(listener);
    try {
      _set_isAutoUpdatingCard_ACU(false);
      expect(listener).not.toHaveBeenCalled();

      _set_isAutoUpdatingCard_ACU(true);
      _set_isAutoUpdatingCard_ACU(true);
      expect(listener).not.toHaveBeenCalled();
      expect(() => _set_isAutoUpdatingCard_ACU(false)).not.toThrow();
      expect(listener).toHaveBeenCalledTimes(1);
      expect(isAutoUpdatingCard_ACU).toBe(false);

      _set_isAutoUpdatingCard_ACU(false);
      expect(listener).toHaveBeenCalledTimes(1);

      off();
      _set_isAutoUpdatingCard_ACU(true);
      _set_isAutoUpdatingCard_ACU(false);
      expect(listener).toHaveBeenCalledTimes(1);
    } finally {
      off();
      offFailing();
    }
  });

  it('abortAllActiveRequests_ACU 中止失败不影响其他', () => {
    const c1 = { abort: vi.fn(() => { throw new Error('abort error'); }) };
    const c2 = { abort: vi.fn() };
    trackAbortController_ACU(c1);
    trackAbortController_ACU(c2);
    expect(() => abortAllActiveRequests_ACU()).not.toThrow();
    expect(c2.abort).toHaveBeenCalled();
    expect(activeAbortControllers_ACU.size).toBe(0);
  });

  it('abortOnChatMutation_ACU 中止活跃请求并轮换全局信号（切聊天场景）', () => {
    const c = { abort: vi.fn() };
    trackAbortController_ACU(c);
    const s1 = getChatMutationAbortSignal_ACU();
    expect(s1).not.toBeNull();
    expect(s1!.aborted).toBe(false);

    abortOnChatMutation_ACU();

    expect(c.abort).toHaveBeenCalled();
    expect(activeAbortControllers_ACU.size).toBe(0);
    expect(s1!.aborted).toBe(true);
    const s2 = getChatMutationAbortSignal_ACU();
    expect(s2).not.toBeNull();
    expect(s2!.aborted).toBe(false);
    expect(s2).not.toBe(s1);
  });
});

describe('planningGuard_ACU', () => {
  it('初始状态正确', () => {
    expect(planningGuard_ACU.inProgress).toBe(false);
    expect(planningGuard_ACU.ignoreNextGenerationEndedCount).toBe(0);
  });

  it('可以修改状态', () => {
    planningGuard_ACU.inProgress = true;
    planningGuard_ACU.ignoreNextGenerationEndedCount = 2;
    expect(planningGuard_ACU.inProgress).toBe(true);
    expect(planningGuard_ACU.ignoreNextGenerationEndedCount).toBe(2);
  });
});
