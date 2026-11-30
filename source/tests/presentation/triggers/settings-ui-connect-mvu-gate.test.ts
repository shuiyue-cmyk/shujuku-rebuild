// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  settings: { contentOptimizationSettings: {} } as any,
  chatKey: 'chat-a',
  evaluateNewMessageAction: vi.fn(),
  resolveGeneratedAiMessageIndex: vi.fn(),
  logAutoFillSkip: vi.fn(),
  loadAllChatMessages: vi.fn(),
  executeContentOptimization: vi.fn(async () => true),
  triggerAutomaticUpdateIfNeeded: vi.fn(async () => undefined),
  logDebug: vi.fn(),
  logWarn: vi.fn(),
  chat: [] as any[],
}));

vi.mock('../../../src/service/runtime/state-manager', () => ({
  autoFillDebounceTimer_ACU: null,
  _set_autoFillDebounceTimer_ACU: vi.fn(),
  isAutoUpdatingCard_ACU: false,
  wasStoppedByUser_ACU: false,
  _set_wasStoppedByUser_ACU: vi.fn(),
  NEW_MESSAGE_DEBOUNCE_DELAY_ACU: 500,
  AI_MATERIALIZATION_MAX_RETRIES_ACU: 3,
  AI_MATERIALIZATION_RETRY_DELAY_MS_ACU: 100,
  get currentChatFileIdentifier_ACU() { return m.chatKey; },
  getCurrentIsolationKey_ACU: () => '',
  hasActiveForegroundGeneration_ACU: () => false,
  getAutoFillStopEpoch_ACU: () => 0,
  coreApisAreReady_ACU: true,
  settings_ACU: m.settings,
}));
vi.mock('../../../src/service/runtime/message-handler', () => ({
  evaluateNewMessageAction_ACU: m.evaluateNewMessageAction,
  resolveGeneratedAiMessageIndex_ACU: m.resolveGeneratedAiMessageIndex,
}));
vi.mock('../../../src/service/worldbook/pipeline', () => ({ loadAllChatMessages_ACU: m.loadAllChatMessages }));
vi.mock('../../../src/presentation/triggers/settings-ui-sync/settings-ui-trigger', () => ({
  triggerAutomaticUpdateIfNeeded_ACU: (...args: any[]) => m.triggerAutomaticUpdateIfNeeded(...args),
}));
vi.mock('../../../src/shared/trigger-diagnostics', () => ({ logAutoFillSkip_ACU: m.logAutoFillSkip }));
vi.mock('../../../src/service/chat/chat-service', () => ({ getChatArray_ACU: () => m.chat }));
vi.mock('../../../src/data/gateways/chat-gateway', () => ({ getChatArray_ACU: () => m.chat }));
vi.mock('../../../src/presentation/components/optimization-ui', () => ({
  executeContentOptimization_ACU: (...args: any[]) => m.executeContentOptimization(...args),
}));
vi.mock('../../../src/shared/runtime-performance', () => ({
  startRuntimePerformanceSpan_ACU: () => ({ id: 'span', end: vi.fn() }),
}));
vi.mock('../../../src/shared/utils', () => ({
  logDebug_ACU: (...args: any[]) => m.logDebug(...args),
  logWarn_ACU: (...args: any[]) => m.logWarn(...args),
  logError_ACU: vi.fn(),
}));
vi.mock('../../../src/service/runtime/helpers-remaining', () => ({ maybeLiftWorldbookSuppression_ACU: vi.fn() }));

import {
  MVU_ANALYSIS_ENDED_EVENT_ACU,
  MVU_ANALYSIS_STARTED_EVENT_ACU,
  MVU_GATE_OBSERVE_WINDOW_MS_ACU,
  attachMvuAnalysisGate_ACU,
  resetMvuAnalysisGateForTest_ACU,
} from '../../../src/service/runtime/mvu-analysis-gate';
import { handleNewMessageDebounced_ACU } from '../../../src/presentation/triggers/settings-ui-sync/settings-ui-connect';

const baseIntent = {
  eventMessageId: 1,
  chatKey: 'chat-a',
  isolationKey: '',
  capturedAt: 0,
  capturedChatLength: 2,
  capturedAiFloorCount: 1,
};

function installFakeMvu(during = false): { during: boolean } {
  const state = { during };
  (window as any).Mvu = { isDuringExtraAnalysis: () => state.during };
  return state;
}

function createFakeEventSource() {
  const handlers = new Map<string, Array<(...args: any[]) => void>>();
  return {
    on: vi.fn((name: string, cb: (...args: any[]) => void) => {
      const list = handlers.get(name) || [];
      list.push(cb);
      handlers.set(name, list);
    }),
    off: vi.fn(),
    emit: (name: string, ...args: any[]) => {
      (handlers.get(name) || []).slice().forEach((cb) => cb(...args));
    },
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  m.chatKey = 'chat-a';
  m.chat = [
    { is_user: true, message_id: 0, mes: '玩家：推门而入' },
    { is_user: false, message_id: 1, mes: '夜色漫过屋檐。' },
  ];
  m.loadAllChatMessages.mockResolvedValue(undefined);
  m.resolveGeneratedAiMessageIndex.mockReturnValue({ kind: 'resolved', messageIndex: 1 });
  m.evaluateNewMessageAction.mockReturnValue({
    action: 'optimize_parallel',
    reason: 'Parallel mode enabled',
    lastMessageIndex: 1,
  });
  resetMvuAnalysisGateForTest_ACU();
  delete (window as any).Mvu;
});

afterEach(() => {
  resetMvuAnalysisGateForTest_ACU();
  delete (window as any).Mvu;
  vi.useRealTimers();
});

describe('MVU 不在场：闸门零行为差', () => {
  it('防抖到期即跑两条链，且不留任何定时器（与闸门上线前逐字一致）', async () => {
    const es = createFakeEventSource();
    attachMvuAnalysisGate_ACU({ eventSource: es });

    const promise = handleNewMessageDebounced_ACU('GENERATION_ENDED', { ...baseIntent });
    await vi.advanceTimersByTimeAsync(500);
    await promise;

    expect(m.executeContentOptimization).toHaveBeenCalledTimes(1);
    expect(m.triggerAutomaticUpdateIfNeeded).toHaveBeenCalledTimes(1);
    expect(m.logDebug).not.toHaveBeenCalledWith(expect.stringContaining('[MVU联动] 闸门放行'));
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('解析在飞：填表与正文替换一起延后，只延后一次', () => {
  it('flag true → 防抖到期不跑；ended 后两条链各跑一次', async () => {
    const mvu = installFakeMvu(true);
    const es = createFakeEventSource();
    attachMvuAnalysisGate_ACU({ eventSource: es });

    const promise = handleNewMessageDebounced_ACU('GENERATION_ENDED', { ...baseIntent });
    await vi.advanceTimersByTimeAsync(500 + MVU_GATE_OBSERVE_WINDOW_MS_ACU);
    expect(m.loadAllChatMessages).not.toHaveBeenCalled();
    expect(m.executeContentOptimization).not.toHaveBeenCalled();
    expect(m.triggerAutomaticUpdateIfNeeded).not.toHaveBeenCalled();

    mvu.during = false;
    es.emit(MVU_ANALYSIS_ENDED_EVENT_ACU);
    await vi.advanceTimersByTimeAsync(0);
    await promise;

    expect(m.executeContentOptimization).toHaveBeenCalledTimes(1);
    expect(m.triggerAutomaticUpdateIfNeeded).toHaveBeenCalledTimes(1);
    expect(m.logDebug).toHaveBeenCalledWith(expect.stringContaining('reason=analysis_ended'));
  });

  it('观察窗内才 started（宿主 ENDED→MVU 滞后 ≈3s）→ 同样挂起，窗满不放行', async () => {
    const mvu = installFakeMvu(false);
    const es = createFakeEventSource();
    attachMvuAnalysisGate_ACU({ eventSource: es });

    const promise = handleNewMessageDebounced_ACU('GENERATION_ENDED', { ...baseIntent });
    await vi.advanceTimersByTimeAsync(500 + 3000);
    mvu.during = true;
    es.emit(MVU_ANALYSIS_STARTED_EVENT_ACU);
    await vi.advanceTimersByTimeAsync(MVU_GATE_OBSERVE_WINDOW_MS_ACU);
    expect(m.executeContentOptimization).not.toHaveBeenCalled();

    mvu.during = false;
    es.emit(MVU_ANALYSIS_ENDED_EVENT_ACU);
    await vi.advanceTimersByTimeAsync(0);
    await promise;
    expect(m.executeContentOptimization).toHaveBeenCalledTimes(1);
    expect(m.triggerAutomaticUpdateIfNeeded).toHaveBeenCalledTimes(1);
  });

  it('等待期间切聊天 → 放行后由既有 chatKey 复检丢弃，不给新会话填表', async () => {
    const mvu = installFakeMvu(true);
    const es = createFakeEventSource();
    attachMvuAnalysisGate_ACU({ eventSource: es });

    const promise = handleNewMessageDebounced_ACU('GENERATION_ENDED', { ...baseIntent });
    await vi.advanceTimersByTimeAsync(1000);
    m.chatKey = 'chat-b';
    mvu.during = false;
    es.emit(MVU_ANALYSIS_ENDED_EVENT_ACU);
    await vi.advanceTimersByTimeAsync(0);
    await promise;

    expect(m.logAutoFillSkip).toHaveBeenCalledWith('chat_changed', expect.objectContaining({ chatKey: 'chat-a' }));
    expect(m.evaluateNewMessageAction).not.toHaveBeenCalled();
    expect(m.executeContentOptimization).not.toHaveBeenCalled();
    expect(m.triggerAutomaticUpdateIfNeeded).not.toHaveBeenCalled();
  });

  it('挂起期间第二条 ENDED 起新一轮链路 → 并入后合并方被丢弃，两条链共只执行一次（防同楼双烧 AI）', async () => {
    const mvu = installFakeMvu(true);
    const es = createFakeEventSource();
    attachMvuAnalysisGate_ACU({ eventSource: es });

    const first = handleNewMessageDebounced_ACU('GENERATION_ENDED', { ...baseIntent });
    await vi.advanceTimersByTimeAsync(500);
    expect(m.loadAllChatMessages).not.toHaveBeenCalled();

    const second = handleNewMessageDebounced_ACU('GENERATION_ENDED', { ...baseIntent });
    await vi.advanceTimersByTimeAsync(500);
    expect(m.loadAllChatMessages).not.toHaveBeenCalled();

    mvu.during = false;
    es.emit(MVU_ANALYSIS_ENDED_EVENT_ACU);
    await vi.advanceTimersByTimeAsync(0);
    await Promise.all([first, second]);
    await vi.advanceTimersByTimeAsync(0);

    expect(m.loadAllChatMessages).toHaveBeenCalledTimes(1);
    expect(m.executeContentOptimization).toHaveBeenCalledTimes(1);
    expect(m.triggerAutomaticUpdateIfNeeded).toHaveBeenCalledTimes(1);
    expect(m.logDebug).toHaveBeenCalledWith(expect.stringContaining('本轮丢弃（防同楼双跑）'));
  });
});

describe('忽略MVU更新：替换早跑不等闸门，填表照旧等；W5 重跑跳过替换', () => {
  it('开后防抖到期即跑替换（不等 ended），填表仍等 ended 后才跑', async () => {
    const mvu = installFakeMvu(true);
    const es = createFakeEventSource();
    attachMvuAnalysisGate_ACU({ eventSource: es });
    m.settings.contentOptimizationSettings = { ignoreMvuUpdate: true };
    try {
      const promise = handleNewMessageDebounced_ACU('GENERATION_ENDED', { ...baseIntent });
      await vi.advanceTimersByTimeAsync(500);
      expect(m.executeContentOptimization).toHaveBeenCalledTimes(1);
      expect(m.triggerAutomaticUpdateIfNeeded).not.toHaveBeenCalled();

      mvu.during = false;
      es.emit(MVU_ANALYSIS_ENDED_EVENT_ACU);
      await vi.advanceTimersByTimeAsync(0);
      await promise;

      expect(m.triggerAutomaticUpdateIfNeeded).toHaveBeenCalledTimes(1);
      expect(m.executeContentOptimization).toHaveBeenCalledTimes(1);
    } finally {
      m.settings.contentOptimizationSettings = {};
    }
  });

  it('早跑替换失败时不标记 earlyReplaceDone，正常轮必须接管', async () => {
    const mvu = installFakeMvu(true);
    const es = createFakeEventSource();
    attachMvuAnalysisGate_ACU({ eventSource: es });
    m.settings.contentOptimizationSettings = { ignoreMvuUpdate: true };
    m.executeContentOptimization.mockResolvedValueOnce(false as any);

    const promise = handleNewMessageDebounced_ACU('GENERATION_ENDED', { ...baseIntent });
    await vi.advanceTimersByTimeAsync(500);
    expect(m.executeContentOptimization).toHaveBeenCalledTimes(1);

    mvu.during = false;
    es.emit(MVU_ANALYSIS_ENDED_EVENT_ACU);
    await vi.advanceTimersByTimeAsync(0);
    await promise;

    expect(m.executeContentOptimization).toHaveBeenCalledTimes(2);
    expect(m.triggerAutomaticUpdateIfNeeded).toHaveBeenCalledTimes(1);
  });

  it('手动确认模式早跑（不论判定跳过、确认应用还是取消）：填表不抢在 MVU 解析前，ended 后由正常轮补跑一次', async () => {
    const mvu = installFakeMvu(true);
    const es = createFakeEventSource();
    attachMvuAnalysisGate_ACU({ eventSource: es });
    m.settings.contentOptimizationSettings = { ignoreMvuUpdate: true };
    m.evaluateNewMessageAction.mockReturnValue({ action: 'optimize_manual', reason: 'Manual', lastMessageIndex: 1 });
    try {
      const promise = handleNewMessageDebounced_ACU('GENERATION_ENDED', { ...baseIntent });
      await vi.advanceTimersByTimeAsync(500);
      expect(m.executeContentOptimization).toHaveBeenCalledTimes(1);
      expect(m.triggerAutomaticUpdateIfNeeded).not.toHaveBeenCalled();

      mvu.during = false;
      es.emit(MVU_ANALYSIS_ENDED_EVENT_ACU);
      await vi.advanceTimersByTimeAsync(0);
      await promise;

      expect(m.executeContentOptimization).toHaveBeenCalledTimes(1);
      expect(m.triggerAutomaticUpdateIfNeeded).toHaveBeenCalledTimes(1);
    } finally {
      m.settings.contentOptimizationSettings = {};
    }
  });

  it('早跑期间用户取消：正常轮不再重跑判定与替换，只照常填表', async () => {
    const mvu = installFakeMvu(true);
    const es = createFakeEventSource();
    attachMvuAnalysisGate_ACU({ eventSource: es });
    m.settings.contentOptimizationSettings = { ignoreMvuUpdate: true };
    m.executeContentOptimization.mockImplementationOnce(async (_index: number, options: any) => {
      options?.onCancelled?.();
      return false;
    });
    try {
      const promise = handleNewMessageDebounced_ACU('GENERATION_ENDED', { ...baseIntent });
      await vi.advanceTimersByTimeAsync(500);
      mvu.during = false;
      es.emit(MVU_ANALYSIS_ENDED_EVENT_ACU);
      await vi.advanceTimersByTimeAsync(0);
      await promise;

      expect(m.executeContentOptimization).toHaveBeenCalledTimes(1);
      expect(m.triggerAutomaticUpdateIfNeeded).toHaveBeenCalledTimes(1);
    } finally {
      m.settings.contentOptimizationSettings = {};
    }
  });

  it('手动确认模式（无 MVU）：替换流程结束后由调度层触发一次填表', async () => {
    m.evaluateNewMessageAction.mockReturnValue({ action: 'optimize_manual', reason: 'Manual', lastMessageIndex: 1 });
    const order: string[] = [];
    m.executeContentOptimization.mockImplementationOnce(async () => { order.push('replace'); return true; });
    m.triggerAutomaticUpdateIfNeeded.mockImplementationOnce(async () => { order.push('fill'); });

    const promise = handleNewMessageDebounced_ACU('GENERATION_ENDED', { ...baseIntent });
    await vi.advanceTimersByTimeAsync(500);
    await promise;

    expect(order).toEqual(['replace', 'fill']);
  });

  it('W5 重跑（MVU_ANALYSIS_ENDED）只跑填表，不再跑替换', async () => {
    const es = createFakeEventSource();
    attachMvuAnalysisGate_ACU({ eventSource: es });
    m.settings.contentOptimizationSettings = { ignoreMvuUpdate: true };
    try {
      const promise = handleNewMessageDebounced_ACU('MVU_ANALYSIS_ENDED');
      await vi.advanceTimersByTimeAsync(500);
      await promise;

      expect(m.triggerAutomaticUpdateIfNeeded).toHaveBeenCalledTimes(1);
      expect(m.executeContentOptimization).not.toHaveBeenCalled();
    } finally {
      m.settings.contentOptimizationSettings = {};
    }
  });

  it('开关关闭时行为不变：替换与填表一起等闸门', async () => {
    const mvu = installFakeMvu(true);
    const es = createFakeEventSource();
    attachMvuAnalysisGate_ACU({ eventSource: es });

    const promise = handleNewMessageDebounced_ACU('GENERATION_ENDED', { ...baseIntent });
    await vi.advanceTimersByTimeAsync(500);
    expect(m.executeContentOptimization).not.toHaveBeenCalled();
    expect(m.triggerAutomaticUpdateIfNeeded).not.toHaveBeenCalled();

    mvu.during = false;
    es.emit(MVU_ANALYSIS_ENDED_EVENT_ACU);
    await vi.advanceTimersByTimeAsync(0);
    await promise;
    expect(m.executeContentOptimization).toHaveBeenCalledTimes(1);
    expect(m.triggerAutomaticUpdateIfNeeded).toHaveBeenCalledTimes(1);
  });
});

describe('闸门消费点形状（源码守卫）', () => {
  it('settings-ui-connect 里闸门调用恰好一处，且早于楼层解析与两链分叉', async () => {
    const { readFileSync } = await import('node:fs');
    const source = readFileSync(
      'src/presentation/triggers/settings-ui-sync/settings-ui-connect.ts',
      'utf8',
    );
    expect(source.match(/await waitForMvuAnalysisToSettle_ACU\(\)/g)).toHaveLength(1);

    const gateAt = source.indexOf('await waitForMvuAnalysisToSettle_ACU()');
    expect(gateAt).toBeGreaterThan(-1);
    expect(source.indexOf('executeContentOptimization_ACU(result.lastMessageIndex!)')).toBeGreaterThan(gateAt);
    expect(source.indexOf('triggerAutomaticUpdateIfNeeded_ACU(performanceContext)')).toBeGreaterThan(gateAt);
    expect(source.indexOf('resolveGeneratedAiMessageIndex_ACU({ liveChat, intent })')).toBeGreaterThan(gateAt);
    expect(source.indexOf('currentChatFileIdentifier_ACU !== scheduledChatKey_ACU')).toBeGreaterThan(gateAt);
  });
});
