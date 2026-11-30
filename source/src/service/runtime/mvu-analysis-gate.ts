
import {
  currentChatFileIdentifier_ACU,
  settings_ACU,
} from './state-manager';
import { getChatArray_ACU } from '../../data/gateways/chat-gateway';
import {
  findAutoOptimizationProcessedEntry_ACU,
  findAutoTableFillProcessedEntry_ACU,
  removeAutoChainProcessedForMessage_ACU,
  removeChainProcessedByMessageId_ACU,
} from '../../data/storage/optimization-cache-storage';
import { resolveLatestAiFloor_ACU } from '../table/auto-fill-echo-guard';
import { logDebug_ACU, logWarn_ACU } from '../../shared/utils';


export const MVU_ANALYSIS_STARTED_EVENT_ACU = 'mag_variable_update_started';
export const MVU_ANALYSIS_ENDED_EVENT_ACU = 'mag_variable_update_ended';

export const MVU_GATE_OBSERVE_WINDOW_MS_ACU = 5000;
export const MVU_GATE_POLL_INTERVAL_MS_ACU = 2000;
export const MVU_GATE_MAX_WAIT_MS_ACU = 240000;
export const MVU_GATE_ENDED_SETTLE_MS_ACU = 250;
export const MVU_RERUN_DEBOUNCE_MS_ACU = 3000;
export const MVU_GATE_OBSERVE_MISS_LIMIT_ACU = 3;

export type MvuGateReason_ACU =
  | 'mvu_absent'
  | 'observation_window_elapsed'
  | 'observation_bypassed'
  | 'analysis_ended'
  | 'poll_fallback'
  | 'timeout'
  | 'gate_error';

export interface MvuGateResult_ACU {
  reason: MvuGateReason_ACU;
  delayed: boolean;
  suspended: boolean;
  elapsedMs: number;
  depth: number;
  mergedIntoExisting: boolean;
}

export interface MvuEventSourceLike_ACU {
  on?: (event: string, handler: (...args: any[]) => void) => any;
  off?: (event: string, handler: (...args: any[]) => void) => any;
}

export interface MvuGateAttachOptions_ACU {
  eventSource?: MvuEventSourceLike_ACU | null;
  requestRerun?: (() => void | Promise<void>) | null;
}

interface MvuGateWait_ACU {
  startedAt: number;
  phase: 'observe' | 'suspend';
  settled: boolean;
  promise: Promise<MvuGateResult_ACU>;
  resolve: (result: MvuGateResult_ACU) => void;
  windowTimer: any;
  pollTimer: any;
  deadlineTimer: any;
  settleTimer: any;
}


let mvuAnalysisDepth_ACU = 0;
let pendingGateWait_ACU: MvuGateWait_ACU | null = null;
let mvuRerunHandler_ACU: (() => void | Promise<void>) | null = null;
let detachMvuListeners_ACU: (() => void) | null = null;
let mvuRerunTimer_ACU: any = null;
let mvuRerunMessageId_ACU: string | null = null;
const observeStats_ACU = { chatKey: '', missCount: 0 };


export function resolveMvuInstance_ACU(): any | null {
  try {
    const selfWin: any = typeof window !== 'undefined' ? (window as any) : (globalThis as any);
    if (selfWin && selfWin.Mvu) return selfWin.Mvu;
    const parentWin: any = selfWin && typeof selfWin.parent !== 'undefined' ? selfWin.parent : null;
    if (parentWin && parentWin !== selfWin && parentWin.Mvu) return parentWin.Mvu;
  } catch (error) {
    return null;
  }
  return null;
}

export function isMvuAnalysisHostPresent_ACU(): boolean {
  const mvu = resolveMvuInstance_ACU();
  return !!mvu && typeof mvu.isDuringExtraAnalysis === 'function';
}

export function isMvuExtraAnalysisInProgress_ACU(): boolean {
  try {
    const mvu = resolveMvuInstance_ACU();
    if (!mvu || typeof mvu.isDuringExtraAnalysis !== 'function') return false;
    return mvu.isDuringExtraAnalysis() === true;
  } catch (error) {
    return false;
  }
}

export function getMvuAnalysisGateState_ACU(): { depth: number; waiting: boolean; phase: string; rerunScheduled: boolean; observeMissCount: number; observeBypassed: boolean } {
  return {
    depth: mvuAnalysisDepth_ACU,
    waiting: !!pendingGateWait_ACU && !pendingGateWait_ACU.settled,
    phase: pendingGateWait_ACU && !pendingGateWait_ACU.settled ? pendingGateWait_ACU.phase : 'idle',
    rerunScheduled: !!mvuRerunTimer_ACU,
    observeMissCount: observeStats_ACU.missCount,
    observeBypassed: isObservationBypassed_ACU(),
  };
}


function isObservationBypassed_ACU(): boolean {
  return observeStats_ACU.missCount >= MVU_GATE_OBSERVE_MISS_LIMIT_ACU
    && observeStats_ACU.chatKey === currentObservationChatKey_ACU();
}

function currentObservationChatKey_ACU(): string {
  try {
    return String(currentChatFileIdentifier_ACU ?? '');
  } catch (error) {
    return '';
  }
}

function noteObservationMiss_ACU(): void {
  const chatKey = currentObservationChatKey_ACU();
  if (observeStats_ACU.chatKey !== chatKey) {
    observeStats_ACU.chatKey = chatKey;
    observeStats_ACU.missCount = 0;
  }
  observeStats_ACU.missCount += 1;
  if (observeStats_ACU.missCount === MVU_GATE_OBSERVE_MISS_LIMIT_ACU) {
    logDebug_ACU(`[MVU联动] 本聊天连续 ${MVU_GATE_OBSERVE_MISS_LIMIT_ACU} 轮观察窗未见额外模型解析，后续触发跳过观察窗（真解析在飞时仍由 isDuringExtraAnalysis 挂起）`);
  }
}

function resetObservationStats_ACU(): void {
  observeStats_ACU.chatKey = '';
  observeStats_ACU.missCount = 0;
}


function buildGateResult(
  wait: MvuGateWait_ACU | null,
  reason: MvuGateReason_ACU,
  delayed: boolean,
  suspended: boolean,
): MvuGateResult_ACU {
  return {
    reason,
    delayed,
    suspended,
    elapsedMs: wait ? Math.max(0, Date.now() - wait.startedAt) : 0,
    depth: mvuAnalysisDepth_ACU,
    mergedIntoExisting: false,
  };
}

function releaseGateWait_ACU(wait: MvuGateWait_ACU, reason: MvuGateReason_ACU): void {
  if (wait.settled) return;
  wait.settled = true;
  if (wait.windowTimer) { clearTimeout(wait.windowTimer); wait.windowTimer = null; }
  if (wait.pollTimer) { clearTimeout(wait.pollTimer); wait.pollTimer = null; }
  if (wait.deadlineTimer) { clearTimeout(wait.deadlineTimer); wait.deadlineTimer = null; }
  if (wait.settleTimer) { clearTimeout(wait.settleTimer); wait.settleTimer = null; }
  if (pendingGateWait_ACU === wait) pendingGateWait_ACU = null;

  if (reason === 'timeout') {
    logWarn_ACU('[MVU联动] 等待解析超时，照常执行');
  } else {
    logDebug_ACU(
      `[MVU联动] 闸门放行：reason=${reason}，等待 ${Math.max(0, Date.now() - wait.startedAt)}ms，深度=${mvuAnalysisDepth_ACU}`,
    );
  }
  if (reason === 'observation_window_elapsed') noteObservationMiss_ACU();
  wait.resolve(buildGateResult(wait, reason, true, wait.phase === 'suspend'));
}

function tryReleaseSuspendedGate_ACU(wait: MvuGateWait_ACU, reason: MvuGateReason_ACU): boolean {
  if (wait.settled || wait.phase !== 'suspend') return false;
  if (mvuAnalysisDepth_ACU > 0) return false;
  if (isMvuExtraAnalysisInProgress_ACU()) return false;
  releaseGateWait_ACU(wait, reason);
  return true;
}

function enterSuspendPhase_ACU(wait: MvuGateWait_ACU): void {
  if (wait.settled || wait.phase === 'suspend') return;
  wait.phase = 'suspend';
  if (wait.windowTimer) { clearTimeout(wait.windowTimer); wait.windowTimer = null; }
  const remaining = MVU_GATE_MAX_WAIT_MS_ACU - (Date.now() - wait.startedAt);
  if (remaining <= 0) {
    releaseGateWait_ACU(wait, 'timeout');
    return;
  }
  wait.deadlineTimer = setTimeout(() => releaseGateWait_ACU(wait, 'timeout'), remaining);
  logDebug_ACU(`[MVU联动] 检测到额外模型解析在飞（深度=${mvuAnalysisDepth_ACU}），自动填表与正文替换延后执行`);
}

function schedulePollTick(wait: MvuGateWait_ACU, delay: number): void {
  if (wait.settled) return;
  wait.pollTimer = setTimeout(() => {
    wait.pollTimer = null;
    if (wait.settled) return;
    const inProgress = isMvuExtraAnalysisInProgress_ACU();
    if (inProgress) {
      if (wait.phase === 'observe') {
        if (mvuAnalysisDepth_ACU <= 0) mvuAnalysisDepth_ACU = 1;
        enterSuspendPhase_ACU(wait);
      }
      schedulePollTick(wait, MVU_GATE_POLL_INTERVAL_MS_ACU);
      return;
    }
    if (wait.phase === 'suspend') {
      mvuAnalysisDepth_ACU = 0;
      releaseGateWait_ACU(wait, 'poll_fallback');
      return;
    }
    schedulePollTick(wait, MVU_GATE_POLL_INTERVAL_MS_ACU);
  }, delay);
}

export function waitForMvuAnalysisToSettle_ACU(): Promise<MvuGateResult_ACU> {
  let ownWait_ACU: MvuGateWait_ACU | null = null;
  try {
    if (!isMvuAnalysisHostPresent_ACU()) {
      return Promise.resolve(buildGateResult(null, 'mvu_absent', false, false));
    }
    if (pendingGateWait_ACU && !pendingGateWait_ACU.settled) {
      logDebug_ACU('[MVU联动] 已有等待在飞，本次触发并入同一次等待；放行后由创建者单独继续（合并方将被丢弃，防同楼双跑）');
      return pendingGateWait_ACU.promise.then(result => ({ ...result, mergedIntoExisting: true }));
    }

    let resolveGate_ACU: ((result: MvuGateResult_ACU) => void) | null = null;
    const promise = new Promise<MvuGateResult_ACU>((resolve) => { resolveGate_ACU = resolve; });
    const wait: MvuGateWait_ACU = {
      startedAt: Date.now(),
      phase: 'observe',
      settled: false,
      promise,
      resolve: (result: MvuGateResult_ACU) => { (resolveGate_ACU || (() => undefined))(result); },
      windowTimer: null,
      pollTimer: null,
      deadlineTimer: null,
      settleTimer: null,
    };
    ownWait_ACU = wait;
    pendingGateWait_ACU = wait;

    if (isMvuExtraAnalysisInProgress_ACU()) {
      if (mvuAnalysisDepth_ACU <= 0) mvuAnalysisDepth_ACU = 1;
      enterSuspendPhase_ACU(wait);
    } else if (isObservationBypassed_ACU()) {
      if (pendingGateWait_ACU === wait) pendingGateWait_ACU = null;
      return Promise.resolve(buildGateResult(null, 'observation_bypassed', false, false));
    } else {
      wait.windowTimer = setTimeout(() => releaseGateWait_ACU(wait, 'observation_window_elapsed'), MVU_GATE_OBSERVE_WINDOW_MS_ACU);
    }
    schedulePollTick(wait, MVU_GATE_POLL_INTERVAL_MS_ACU);
    return promise;
  } catch (error) {
    logWarn_ACU('[MVU联动] 闸门判定异常，照常执行:', error);
    if (ownWait_ACU && !ownWait_ACU.settled) releaseGateWait_ACU(ownWait_ACU, 'gate_error');
    return Promise.resolve(buildGateResult(null, 'gate_error', false, false));
  }
}

export function notifyMvuAnalysisStarted_ACU(): void {
  mvuAnalysisDepth_ACU += 1;
  resetObservationStats_ACU();
  const wait = pendingGateWait_ACU;
  if (wait && !wait.settled && wait.phase === 'observe') enterSuspendPhase_ACU(wait);
}

export function notifyMvuAnalysisEnded_ACU(): void {
  mvuAnalysisDepth_ACU = Math.max(0, mvuAnalysisDepth_ACU - 1);
  const wait = pendingGateWait_ACU;
  if (wait && !wait.settled) {
    if (!tryReleaseSuspendedGate_ACU(wait, 'analysis_ended')) {
      if (wait.phase === 'suspend' && !wait.settled && !wait.settleTimer) {
        wait.settleTimer = setTimeout(() => {
          wait.settleTimer = null;
          tryReleaseSuspendedGate_ACU(wait, 'analysis_ended');
        }, MVU_GATE_ENDED_SETTLE_MS_ACU);
      }
    }
  }
  scheduleMvuRerunForLatestProcessedFloor_ACU();
}

export function isIgnoreMvuUpdateEnabled_ACU(): boolean {
  try {
    return (settings_ACU as any)?.contentOptimizationSettings?.ignoreMvuUpdate === true;
  } catch (error) {
    return false;
  }
}


export function scheduleMvuRerunForLatestProcessedFloor_ACU(): void {
  try {
    if (!mvuRerunHandler_ACU) return;
    const floor = resolveLatestAiFloor_ACU(getChatArray_ACU());
    const messageId = floor?.messageId;
    if (messageId === null || messageId === undefined) return;
    const chatKey = String(currentChatFileIdentifier_ACU ?? '');
    const hasReplacement = !isIgnoreMvuUpdateEnabled_ACU() && !!findAutoOptimizationProcessedEntry_ACU(messageId, chatKey);
    const hasTableFill = !!findAutoTableFillProcessedEntry_ACU(messageId, chatKey);
    if (!hasReplacement && !hasTableFill) {
      logDebug_ACU(`[MVU联动] 第 ${floor!.messageIndex} 楼尚未登记自动链完成记录，本次解析结束不触发重跑`);
      return;
    }
    const target = String(messageId);
    if (mvuRerunTimer_ACU && mvuRerunMessageId_ACU === target) return;
    if (mvuRerunTimer_ACU) clearTimeout(mvuRerunTimer_ACU);
    mvuRerunMessageId_ACU = target;
    mvuRerunTimer_ACU = setTimeout(() => {
      mvuRerunTimer_ACU = null;
      mvuRerunMessageId_ACU = null;
      void runMvuRerun_ACU(target, chatKey, hasReplacement, hasTableFill);
    }, MVU_RERUN_DEBOUNCE_MS_ACU);
  } catch (error) {
    logWarn_ACU('[MVU联动] 解析完成联动重跑判定失败（跳过本次重跑，不影响既有链路）:', error);
  }
}

async function runMvuRerun_ACU(
  messageId: string,
  chatKey: string,
  hasReplacement: boolean,
  hasTableFill: boolean,
): Promise<void> {
  try {
    const ignoreMvuUpdate_ACU = isIgnoreMvuUpdateEnabled_ACU();
    const removed = ignoreMvuUpdate_ACU
      ? {
          content_replacement: 0,
          auto_table_fill: removeChainProcessedByMessageId_ACU('auto_table_fill', messageId, chatKey),
        }
      : removeAutoChainProcessedForMessage_ACU(messageId, chatKey);
    logDebug_ACU(
      `[MVU联动] 解析完成联动重跑：清除 messageId=${messageId} 判重记录（正文替换 ${removed.content_replacement} 条 / 自动填表 ${removed.auto_table_fill} 条；命中 替换=${hasReplacement} 填表=${hasTableFill}）`,
    );
    await mvuRerunHandler_ACU?.();
  } catch (error) {
    logWarn_ACU('[MVU联动] 解析完成联动重跑失败:', error);
  }
}


export function attachMvuAnalysisGate_ACU(options: MvuGateAttachOptions_ACU = {}): () => void {
  detachMvuAnalysisGateListeners_ACU();
  mvuRerunHandler_ACU = typeof options.requestRerun === 'function' ? options.requestRerun : null;

  const eventSource = options.eventSource;
  if (!eventSource || typeof eventSource.on !== 'function') {
    logDebug_ACU('[MVU联动] 宿主 eventSource 不可用：未注册解析事件监听，闸门退化为 flag + 观察窗 + 轮询判定。');
    return () => undefined;
  }
  const onStarted = (): void => { notifyMvuAnalysisStarted_ACU(); };
  const onEnded = (): void => { notifyMvuAnalysisEnded_ACU(); };
  try {
    eventSource.on(MVU_ANALYSIS_STARTED_EVENT_ACU, onStarted);
    eventSource.on(MVU_ANALYSIS_ENDED_EVENT_ACU, onEnded);
    detachMvuListeners_ACU = () => {
      try {
        if (typeof eventSource.off === 'function') {
          eventSource.off(MVU_ANALYSIS_STARTED_EVENT_ACU, onStarted);
          eventSource.off(MVU_ANALYSIS_ENDED_EVENT_ACU, onEnded);
        }
      } catch (error) {
        logDebug_ACU('[MVU联动] 注销 MVU 解析事件监听失败:', error);
      }
    };
    logDebug_ACU('[MVU联动] 已注册 MVU 额外模型解析事件监听（started / ended）。');
  } catch (error) {
    logWarn_ACU('[MVU联动] 注册 MVU 解析事件监听失败，闸门退化为 flag + 观察窗 + 轮询判定:', error);
  }
  return () => detachMvuAnalysisGateListeners_ACU();
}

export function detachMvuAnalysisGateListeners_ACU(): void {
  if (detachMvuListeners_ACU) {
    const detach = detachMvuListeners_ACU;
    detachMvuListeners_ACU = null;
    detach();
  }
}

export function resetMvuAnalysisGateForTest_ACU(): void {
  detachMvuAnalysisGateListeners_ACU();
  mvuRerunHandler_ACU = null;
  mvuAnalysisDepth_ACU = 0;
  resetObservationStats_ACU();
  if (mvuRerunTimer_ACU) { clearTimeout(mvuRerunTimer_ACU); mvuRerunTimer_ACU = null; }
  mvuRerunMessageId_ACU = null;
  const wait = pendingGateWait_ACU;
  if (wait) {
    pendingGateWait_ACU = null;
    if (!wait.settled) {
      wait.settled = true;
      if (wait.windowTimer) clearTimeout(wait.windowTimer);
      if (wait.pollTimer) clearTimeout(wait.pollTimer);
      if (wait.deadlineTimer) clearTimeout(wait.deadlineTimer);
      if (wait.settleTimer) clearTimeout(wait.settleTimer);
      wait.resolve(buildGateResult(wait, 'gate_error', true, wait.phase === 'suspend'));
    }
  }
}
