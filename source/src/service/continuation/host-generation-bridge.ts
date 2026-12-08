import { resolveGeneratedAiMessageIndex_ACU, type AutoFillIntent_ACU } from '../runtime/message-handler';
import { countAiModelOutputFloors_ACU } from '../../shared/ai-floor';
import { validateLoopTags_ACU } from '../loop/loop-evaluator';
import { countTextTokens_ACU } from '../ai/token-counter';
import { logAgentSession_ACU } from './agent/agent-session-log';
import { hostBoundaryFingerprint_ACU, hostMessageFingerprint_ACU, isHostSendBoundaryIntact_ACU, resolveHostRetryMode_ACU } from './host-retry-mode';
import type { ContinuationPreparedTurnInstruction_ACU } from './stage-execution-engine';
import type { ContinuationHostGenerationCapture_ACU, TurnAttemptIdentity_ACU } from './model';
import type { ContinuationHostTurnAdapter_ACU } from './host-turn-adapter';

export interface ContinuationHostTurnRuntime_ACU {
  getChatIdentity(): string;
  getChat(): any[];
  retryCurrentTurn(): Promise<{ retryHostGeneration?: boolean }>;
  readPendingHostTurn(): { settings: { loopTags: string; retryDelaySeconds?: number; minGenerationTokens?: number }; pending: { identity: TurnAttemptIdentity_ACU; capture: ContinuationHostGenerationCapture_ACU; status: 'awaiting_generation' | 'retry_ready' | 'exhausted' }; taskStopped?: boolean; taskRunning?: boolean } | null;
  readAutoContinueState(): { eligible: boolean; delaySeconds: number; chatIdentity?: string; taskId?: string | null };
  continueTask(): Promise<{ preparedTurn?: ContinuationPreparedTurnInstruction_ACU; retryHostGeneration?: boolean }>;
  recordHostTurn(input: { identity: TurnAttemptIdentity_ACU; capture: ContinuationHostGenerationCapture_ACU }): Promise<unknown>;
  bindHostTurnGeneration(identity: TurnAttemptIdentity_ACU, generationSeq: number): Promise<void>;
  confirmCurrentTurn(identity: TurnAttemptIdentity_ACU, messageIndex?: number): Promise<unknown>;
  rejectHostTurnForMissingTags(input: { identity: TurnAttemptIdentity_ACU; messageIndex: number }): Promise<unknown>;
  rejectHostTurnForShortGeneration(input: { identity: TurnAttemptIdentity_ACU; messageIndex: number; tokenCount: number; threshold: number }): Promise<unknown>;
  rejectHostTurnForFailedGeneration(identity: TurnAttemptIdentity_ACU): Promise<unknown>;
  pauseForHostInputFailure(identity: TurnAttemptIdentity_ACU): Promise<unknown>;
  pauseForHostResultFailure(identity: TurnAttemptIdentity_ACU): Promise<unknown>;
  failHostTurnForStoppedGeneration(identity: TurnAttemptIdentity_ACU): Promise<unknown>;
}

/**
 * 宿主生成事件的分类上下文。旧的单一 allowLoose 布尔既表达「普通宽松认领」又
 * 隐含「这是不是自动续写链自己触发的生成」，交火重试需要把两者拆开：自动触发的
 * 生成默认不许认领续写轮（会误杀别人的楼层），但桥自己发起的那一次必须能认领回来。
 */
export interface ContinuationHostGenerationEventContext_ACU {
  allowOrdinaryLooseClaim: boolean;
  automaticTrigger: boolean;
  quietLike: boolean;
  dryRun: boolean;
}

type ContinuationHostGenerationEventContextInput_ACU = ContinuationHostGenerationEventContext_ACU | boolean | undefined;

function normalizeGenerationEventContext_ACU(input: ContinuationHostGenerationEventContextInput_ACU): ContinuationHostGenerationEventContext_ACU {
  if (typeof input === 'boolean') return { allowOrdinaryLooseClaim: input, automaticTrigger: false, quietLike: false, dryRun: false };
  return input ?? { allowOrdinaryLooseClaim: false, automaticTrigger: false, quietLike: false, dryRun: false };
}

export interface ContinuationHostGenerationBridgeDependencies_ACU {
  runtime: ContinuationHostTurnRuntime_ACU;
  hostInput: ContinuationHostTurnAdapter_ACU;
  now(): number;
  wait(ms: number): Promise<void>;
  materializationRetries: number;
  materializationRetryDelayMs: number;
  /**
   * 短正文判定的 token 计数器。默认用本库 countTextTokens_ACU（宿主分词器优先、
   * 缺失时按字数估算，TT 下不出网）；测试可注入假计数器做确定性断言。
   */
  countTokens?: (text: string) => Promise<number>;
  /**
   * 作废在途的自动填表防抖（坏标签楼交还宿主 regenerate 重生成前的互斥钩子，见 onGenerationEnded）。
   * 缺省不做任何事（测试注入场景）。
   */
  invalidatePendingAutoFill?: () => void;
}

type StartedHostGeneration_ACU = { identity: TurnAttemptIdentity_ACU; sequence: number; bind: Promise<void> };
type ArmedAttempt_ACU = { identity: TurnAttemptIdentity_ACU; createdAt: number };
type LocalRetryClaim_ACU = { identity: TurnAttemptIdentity_ACU; mode: 'generate' | 'regenerate'; createdAt: number; sequence: number | null; consumed: boolean };

/**
 * The only bridge that may couple a prepared continuation turn to host input
 * and GENERATION_* events.
 *
 * 认领采用两层判定：
 * - 严格层：GENERATION_STARTED 在发送的同步窗口内到达时按序列号精确配对（历史行为）。
 * - 宽松层：参考最原始智能续写的状态法——持久化的 pendingHostTurn（awaiting_generation）
 *   就是"正在等待回复"的标志，任意非 quiet 的生成事件（由调用方经 allowLoose 过滤后）
 *   都可被认领；归属安全交给 resolveGeneratedAiMessageIndex_ACU 的唯一候选解析兜底。
 *   宿主的 GENERATION_STARTED 通常在点击发送后的微任务中才送达，严格层此时必然错过，
 *   没有宽松层就会永远收不到正文完成信号。
 */
export class ContinuationHostGenerationBridge_ACU {
  private sendingIdentity: TurnAttemptIdentity_ACU | null = null;
  private readonly armedByChat = new Map<string, ArmedAttempt_ACU>();
  private readonly startedByChat = new Map<string, StartedHostGeneration_ACU>();
  private readonly stateListeners = new Set<() => void>();
  private localRetryClaim: LocalRetryClaim_ACU | null = null;
  private static readonly LOCAL_RETRY_CLAIM_TTL_MS = 60_000;

  constructor(private readonly dependencies: ContinuationHostGenerationBridgeDependencies_ACU) {}

  /** 订阅桥驱动的持久化状态变更；页面无需猜测宿主事件何时完成。 */
  subscribeStateChanges(listener: () => void): () => void {
    this.stateListeners.add(listener);
    return () => this.stateListeners.delete(listener);
  }

  /** 卸载时清空桥上的监听器与挂起认领状态。 */
  dispose(): void {
    this.sendingIdentity = null;
    this.armedByChat.clear();
    this.startedByChat.clear();
    this.stateListeners.clear();
    this.localRetryClaim = null;
  }

  private notifyStateChanges_ACU(): void {
    for (const listener of this.stateListeners) {
      try { listener(); } catch { /* 观察者失败不能影响正文确认链 */ }
    }
  }

  private armAttempt_ACU(identity: TurnAttemptIdentity_ACU): void {
    this.armedByChat.set(identity.chatIdentity, { identity, createdAt: this.dependencies.now() });
  }

  private hasMatchingArmedAttempt_ACU(identity: TurnAttemptIdentity_ACU): boolean {
    const armed = this.armedByChat.get(identity.chatIdentity);
    return !!armed && armed.identity.attemptId === identity.attemptId;
  }

  private consumeArmedAttempt_ACU(identity: TurnAttemptIdentity_ACU): void {
    if (this.hasMatchingArmedAttempt_ACU(identity)) this.armedByChat.delete(identity.chatIdentity);
  }

  private recordGenerationStart_ACU(identity: TurnAttemptIdentity_ACU, sequence: number): void {
    let bind: Promise<void>;
    try { bind = this.dependencies.runtime.bindHostTurnGeneration(identity, sequence); }
    catch (error) { bind = Promise.reject(error); }
    void bind.catch(() => {});
    this.startedByChat.set(identity.chatIdentity, { identity, sequence, bind });
  }

  /** 打断酒馆正在进行的正文生成。用户点停止时必须先走这里，否则正文写完仍会确认并自动续写。 */
  stopHostGeneration(): void {
    this.dependencies.hostInput.stopGeneration();
  }

  /** 桥内存中是否持有该聊天的活认领（发送窗口内或已认领生成开始）。用于区分真在飞与重载后的滞留态。 */
  hasLiveClaim(chatIdentity: string): boolean {
    if (this.sendingIdentity?.chatIdentity === chatIdentity) return true;
    if (this.armedByChat.has(chatIdentity)) return true;
    return this.startedByChat.has(chatIdentity);
  }

  /**
   * 作废该聊天在桥内存里的生成开始认领。
   * 背景：startedByChat 只在生成结束/中止的正常出口删除。用户停止任务、放弃任务或一键清空之后
   * 不会再有归属它的 GENERATION_ENDED，条目永久残留：回到该聊天时宽松 STARTED 被存在性判定永久
   * 拒绝、宽松 ENDED 又被陈旧序列号拒绝——该聊天的续写链永久 BUSY 到刷新页面为止。
   * 因此 orchestrator 的三个作废出口（stopTask / abandonAndCreate / clearContinuationData）必须显式清一次。
   * @param chatIdentity 要清理认领的聊天身份
   * @returns 是否确实删除了一条认领（供测试与日志断言）
   */
  invalidateStartedByChat(chatIdentity: string): boolean {
    const startedCleared = this.startedByChat.delete(chatIdentity);
    const armedCleared = this.armedByChat.delete(chatIdentity);
    if (this.sendingIdentity?.chatIdentity === chatIdentity) this.sendingIdentity = null;
    if (this.localRetryClaim?.identity.chatIdentity === chatIdentity) this.localRetryClaim = null;
    return startedCleared || armedCleared;
  }

  async send(prepared: ContinuationPreparedTurnInstruction_ACU): Promise<boolean> {
    const runtime = this.dependencies.runtime;
    if (prepared.identity.chatIdentity !== runtime.getChatIdentity()) return false;
    const chat = runtime.getChat();
    const capture: ContinuationHostGenerationCapture_ACU = {
      capturedAt: this.dependencies.now(),
      capturedChatLength: Array.isArray(chat) ? chat.length : 0,
      capturedAiFloorCount: countAiModelOutputFloors_ACU(chat),
      generationSeq: null,
      instructionIndex: Array.isArray(chat) ? chat.length : 0,
      instructionFingerprint: hostMessageFingerprint_ACU({ is_user: true, mes: prepared.instruction.instruction }),
      boundaryFingerprint: hostBoundaryFingerprint_ACU(Array.isArray(chat) ? chat : []),
    };
    // 等保存完成才触发宿主发送，确保重启后仍能识别已发出回合。保存期间聊天边界变化时暂停发送。
    await runtime.recordHostTurn({ identity: prepared.identity, capture });
    if (prepared.identity.chatIdentity !== runtime.getChatIdentity() || !isHostSendBoundaryIntact_ACU(runtime.getChat(), capture)) {
      try { await runtime.pauseForHostResultFailure(prepared.identity); } catch { /* state already changed */ }
      return false;
    }
    this.armAttempt_ACU(prepared.identity);
    this.sendingIdentity = prepared.identity;
    this.notifyStateChanges_ACU();
    try {
      if (!this.tryHostInput_ACU(() => this.dependencies.hostInput.send(prepared.instruction.instruction))) {
        this.consumeArmedAttempt_ACU(prepared.identity);
        await runtime.pauseForHostInputFailure(prepared.identity);
        return false;
      }
      return true;
    } finally {
      this.sendingIdentity = null;
    }
  }

  private tryHostInput_ACU(send: () => boolean): boolean {
    try {
      return send();
    } catch {
      return false;
    }
  }

  /**
   * 认领宿主生成开始事件。
   * 严格路径：发送同步窗口内到达（sendingIdentity 仍在）按历史行为配对。
   * 宽松路径（allowLoose，调用方已过滤 quiet/dryRun/automatic）：当前聊天存在未绑定
   * 序列号的等待轮时认领——宿主事件通常在发送返回后的微任务里才送达，没有这条路径
   * 生成开始永远配对不上（spv8.9.2 时代的状态法没有这个问题）。
   */
  onGenerationStarted(sequence: number, contextInput: ContinuationHostGenerationEventContextInput_ACU = undefined): boolean {
    const context = normalizeGenerationEventContext_ACU(contextInput);
    const runtime = this.dependencies.runtime;
    const identity = this.sendingIdentity;
    if (identity && identity.chatIdentity === runtime.getChatIdentity()) {
      const pending = runtime.readPendingHostTurn();
      if (!pending || pending.pending.identity.attemptId !== identity.attemptId || pending.pending.capture.generationSeq !== null || !this.hasMatchingArmedAttempt_ACU(identity)) return false;
      this.recordGenerationStart_ACU(identity, sequence);
      if (this.localRetryClaim?.identity.attemptId === identity.attemptId) this.localRetryClaim = null;
      return true;
    }
    const localRetryClaim = this.getMatchingLocalRetryClaim_ACU(context, sequence);
    if (!context.allowOrdinaryLooseClaim && !localRetryClaim) return false;
    const chatIdentity = runtime.getChatIdentity();
    if (this.startedByChat.has(chatIdentity)) return false;
    const snapshot = runtime.readPendingHostTurn();
    if (!snapshot || snapshot.pending.status !== 'awaiting_generation' || snapshot.pending.capture.generationSeq !== null) return false;
    const pendingIdentity = snapshot.pending.identity;
    if (localRetryClaim && pendingIdentity.attemptId !== localRetryClaim.identity.attemptId) return false;
    if (!this.hasMatchingArmedAttempt_ACU(pendingIdentity)) return false;
    this.recordGenerationStart_ACU(pendingIdentity, sequence);
    if (localRetryClaim) this.localRetryClaim = null;
    return true;
  }

  /**
   * 是否认领本次生成结束。严格路径按已认领的序列号精确匹配；
   * 宽松路径（allowLoose）参考 spv8.9.2 的状态法：只要当前聊天有等待中的宿主轮
   * 且序列号不冲突（未绑定或一致）就认领，归属由唯一候选解析器兜底。
   */
  claimsGenerationEnded(sequence: number | undefined, contextInput: ContinuationHostGenerationEventContextInput_ACU = undefined): boolean {
    const context = normalizeGenerationEventContext_ACU(contextInput);
    const runtime = this.dependencies.runtime;
    const started = this.startedByChat.get(runtime.getChatIdentity());
    if (started && sequence !== undefined && started.sequence === sequence) return true;
    const localRetryClaim = this.getMatchingLocalRetryClaim_ACU(context, sequence);
    if (!context.allowOrdinaryLooseClaim && !localRetryClaim) return false;
    const snapshot = runtime.readPendingHostTurn();
    if (!snapshot || snapshot.pending.status !== 'awaiting_generation') return false;
    if (localRetryClaim && snapshot.pending.identity.attemptId !== localRetryClaim.identity.attemptId) return false;
    if (!this.hasMatchingArmedAttempt_ACU(snapshot.pending.identity)) return false;
    const boundSequence = snapshot.pending.capture.generationSeq ?? started?.sequence ?? null;
    return boundSequence === null || sequence === undefined || boundSequence === sequence;
  }

  /**
   * 生成中切到了别的聊天：原聊天那次生成在后台结束 / 中止时，事件按「当前聊天」归属不上，认领会一直留在桥里，
   * 切回原聊天后续写链永久 BUSY。按生成序号认出它属于哪个聊天，顺带清掉那个聊天的认领。
   */
  private releaseClaimsOfOtherChats_ACU(sequence: number | undefined): void {
    if (sequence === undefined) return;
    const currentChatIdentity = this.dependencies.runtime.getChatIdentity();
    for (const [chatIdentity, started] of [...this.startedByChat]) {
      if (chatIdentity === currentChatIdentity || started.sequence !== sequence) continue;
      this.startedByChat.delete(chatIdentity);
      this.armedByChat.delete(chatIdentity);
    }
  }

  async onGenerationEnded(eventMessageId: unknown, sequence: number | undefined, contextInput: ContinuationHostGenerationEventContextInput_ACU = undefined): Promise<void> {
    this.releaseClaimsOfOtherChats_ACU(sequence);
    const context = normalizeGenerationEventContext_ACU(contextInput);
    const endedOnlyLocalRetryClaim = this.getMatchingLocalRetryClaim_ACU(context, sequence);
    if (!this.claimsGenerationEnded(sequence, context)) return;
    const chatIdentity = this.dependencies.runtime.getChatIdentity();
    const started = this.startedByChat.get(chatIdentity) ?? null;
    this.startedByChat.delete(chatIdentity);
    if (endedOnlyLocalRetryClaim) {
      endedOnlyLocalRetryClaim.consumed = true;
      this.localRetryClaim = null;
    }
    // 宽松路径没有 started 记录：身份以持久化等待轮为准。
    const claimedIdentity = started?.identity ?? this.dependencies.runtime.readPendingHostTurn()?.pending.identity;
    if (!claimedIdentity) return;
    this.consumeArmedAttempt_ACU(claimedIdentity);
    try {
      if (started) await started.bind;
      const snapshot = this.dependencies.runtime.readPendingHostTurn();
      if (!snapshot || snapshot.pending.status !== 'awaiting_generation' || snapshot.pending.identity.attemptId !== claimedIdentity.attemptId) return;
      const boundSequence = snapshot.pending.capture.generationSeq;
      if (boundSequence !== null && sequence !== undefined && boundSequence !== sequence) return;
      const resolution = await this.resolveMessageIndex_ACU(eventMessageId, snapshot.pending.capture, chatIdentity);
      if (resolution.kind === 'no_reply') {
        // 生成失败/未产出正文：没有新楼层，走酒馆 Generate 对已有用户楼要回复，不重跑 Agent。
        await this.dependencies.runtime.rejectHostTurnForFailedGeneration(claimedIdentity);
        await this.autoRetryHostGenerationIfReady_ACU(claimedIdentity, snapshot.settings.retryDelaySeconds ?? 0);
        return;
      }
      if (resolution.kind === 'unsafe') {
        // 归属不安全（多候选歧义/快照失效）：自动重试可能删错楼，fail closed 交人工。
        await this.dependencies.runtime.pauseForHostResultFailure(claimedIdentity);
        return;
      }
      const messageIndex = resolution.messageIndex;
      const chat = this.dependencies.runtime.getChat();
      if (messageIndex !== chat.length - 1) {
        await this.dependencies.runtime.pauseForHostResultFailure(claimedIdentity);
        return;
      }
      const message = chat[messageIndex];
      const body = String(message.mes ?? '');
      if (!body.trim()) {
        // 空正文是生成失败，不是合格正文：没配标签、没设最短长度时也不能确认（上游 80096e51）。
        // 空楼会被宿主 regenerate 删掉重生成，同样先作废待填表防抖。
        try { this.dependencies.invalidatePendingAutoFill?.(); } catch { /* 填表作废失败不阻断重试链 */ }
        await this.dependencies.runtime.rejectHostTurnForFailedGeneration(claimedIdentity);
        await this.autoRetryHostGenerationIfReady_ACU(claimedIdentity, snapshot.settings.retryDelaySeconds ?? 0);
        return;
      }
      if (!message || !validateLoopTags_ACU(body, snapshot.settings.loopTags)) {
        // [双写互斥] 坏标签楼将由宿主 regenerate 删掉重生成：本轮正文对应的
        // 自动填表防抖（GENERATION_ENDED 派发，500ms 窗口）此刻指向即将被删掉的楼，若让它到期
        // 就会对已删楼层跑一次填表，regenerate 后的第二次 ENDED 再填一次 → 双写。作废这条
        // pending debounce；重发成功后的第二次 ENDED 会正常派发填表，因此不会漏填。
        try { this.dependencies.invalidatePendingAutoFill?.(); } catch { /* 填表作废失败不阻断重试链 */ }
        await this.dependencies.runtime.rejectHostTurnForMissingTags({ identity: claimedIdentity, messageIndex });
        await this.autoRetryHostGenerationIfReady_ACU(claimedIdentity, snapshot.settings.retryDelaySeconds ?? 0);
        return;
      }
      // 短正文质量门：低于阈值的正文视为截断/出错，与坏标签同构地 reject + 自动重试。
      // 0 表示关闭（阈值缺失或非整数同样视为关闭，不阻断正常确认链）。
      // 短楼在重试时会被宿主 regenerate 删掉重生成，故同样先作废待填表防抖，避免对已删楼双写。
      const minTokens = Number.isInteger(snapshot.settings.minGenerationTokens) ? snapshot.settings.minGenerationTokens as number : 0;
      if (minTokens > 0) {
        const countTokens = this.dependencies.countTokens ?? countTextTokens_ACU;
        const tokenCount = await countTokens(body);
        if (tokenCount < minTokens) {
          try { this.dependencies.invalidatePendingAutoFill?.(); } catch { /* 填表作废失败不阻断重试链 */ }
          await this.dependencies.runtime.rejectHostTurnForShortGeneration({ identity: claimedIdentity, messageIndex, tokenCount, threshold: minTokens });
          await this.autoRetryHostGenerationIfReady_ACU(claimedIdentity, snapshot.settings.retryDelaySeconds ?? 0);
          return;
        }
      }
      await this.dependencies.runtime.confirmCurrentTurn(claimedIdentity, messageIndex);
    } catch {
      // A bridge failure must not leave an attributable turn indefinitely running.
      // The guarded fallback preserves a stale/persistence error when it can no
      // longer safely write the original task identity.
      try {
        await this.dependencies.runtime.pauseForHostResultFailure(claimedIdentity);
      } catch {
        // No safe write remains after a stale or persistence failure.
      }
      return;
    } finally {
      this.notifyStateChanges_ACU();
    }
    await this.autoContinueAfterTurn_ACU();
  }

  /**
   * 宿主生成被中止（GENERATION_STOPPED）：等待中的宿主轮不会再有结束事件，
   * 转入 retry_ready + 暂停，用户可重试当前轮或继续/停止，不再卡死在等待态。
   */
  async onGenerationStopped(sequence: number | undefined): Promise<void> {
    this.releaseClaimsOfOtherChats_ACU(sequence);
    const runtime = this.dependencies.runtime;
    const chatIdentity = runtime.getChatIdentity();
    const started = this.startedByChat.get(chatIdentity) ?? null;
    const snapshot = runtime.readPendingHostTurn();
    if (!snapshot || snapshot.pending.status !== 'awaiting_generation') {
      // 没有任何等待轮能归属这条认领（轮次已被其他路径推进/清空），而中止之后也不会再有
      // GENERATION_ENDED：条目留在 Map 里就是永久残留——回到该聊天时宽松 STARTED 被存在性
      // 判定挡下、宽松 ENDED 被陈旧序列号挡下，续写链死锁到刷新。必须就地清掉。
      if (started) this.startedByChat.delete(chatIdentity);
      this.armedByChat.delete(chatIdentity);
      return;
    }
    if (!started && !this.hasMatchingArmedAttempt_ACU(snapshot.pending.identity)) return;
    const boundSequence = snapshot.pending.capture.generationSeq ?? started?.sequence ?? null;
    if (boundSequence !== null && sequence !== undefined && boundSequence !== sequence) {
      // 中止事件属于别的生成：只有当它正好是本条认领的那次生成时才清理（那次生成已经死了，
      // 不会再有 ENDED）；等待轮真正绑定的生成仍在飞时保留认领，不能误删。
      if (started && sequence === started.sequence) this.startedByChat.delete(chatIdentity);
      this.armedByChat.delete(chatIdentity);
      return;
    }
    this.startedByChat.delete(chatIdentity);
    this.armedByChat.delete(chatIdentity);
    if (this.localRetryClaim?.identity.attemptId === snapshot.pending.identity.attemptId) this.localRetryClaim = null;
    if (started) {
      try { await started.bind; } catch { /* 绑定失败不阻碍中止转换 */ }
    }
    try {
      await runtime.failHostTurnForStoppedGeneration(snapshot.pending.identity);
    } catch {
      // 状态已变化（轮次已被其他路径推进/暂停）时无需补写。
    }
    this.notifyStateChanges_ACU();
  }

  /**
   * 一轮正文确认成功后的自动续写：等待轮次延迟后自动触发下一轮，
   * 与正文重试自动链同构。资格在延迟前后各读一次——用户可能在延迟期间停止任务。
   * continueTask 的失败已由 orchestrator 落为 paused+lastError，这里不再改写状态。
   */
  private async autoContinueAfterTurn_ACU(): Promise<void> {
    const runtime = this.dependencies.runtime;
    const scheduled = runtime.readAutoContinueState();
    if (!scheduled.eligible) return;
    await this.dependencies.wait(scheduled.delaySeconds * 1_000);
    const current = runtime.readAutoContinueState();
    // 资格是按「当前聊天」算的：等待窗内换了聊天（导入/恢复走同页换聊天、不重载）
    // 或任务被换掉时，这一轮的自动链不得去接管另一个聊天的合格任务。
    if (!current.eligible) return;
    if (scheduled.chatIdentity !== current.chatIdentity || scheduled.taskId !== current.taskId) return;
    try {
      const result = await runtime.continueTask();
      if (result.retryHostGeneration) await this.retryHostGeneration();
      else if (result.preparedTurn) await this.send(result.preparedTurn);
    } catch (error) {
      // 状态已由 orchestrator 记录（paused+lastError 或拒绝原因），自动链到此为止；
      // 但必须在会话流留痕——静默吞掉会让用户以为自动续写根本没触发。
      const message = error instanceof Error ? error.message : String(error);
      logAgentSession_ACU({ kind: 'run_failed', title: '自动续写已暂停', detail: `${message}\n进度已保留，输入新指令后发送即可继续。`, ok: false });
    } finally {
      this.notifyStateChanges_ACU();
    }
  }

  /**
   * 解析本轮宿主正文的楼层归属。
   * - resolved：唯一候选，可安全确认。
   * - no_reply：物化等待耗尽仍无任何候选——生成失败或未产出正文，可安全自动重试
   *   （没有楼层被写入）。生成出错时宿主的 message_id 常为 undefined，非整数锚点
   *   不短路：解析器各锚点分支自带整数守卫，会自然落到捕获边界候选扫描。
   * - unsafe：多候选歧义 / 快照失效 / 聊天已切换——自动重试可能重复楼层，fail closed。
   */
  private async resolveMessageIndex_ACU(eventMessageId: unknown, capture: ContinuationHostGenerationCapture_ACU, chatIdentity: string): Promise<{ kind: 'resolved'; messageIndex: number } | { kind: 'no_reply' } | { kind: 'unsafe' }> {
    const anchor = Number.isInteger(eventMessageId) ? (eventMessageId as number) : Number.NaN;
    const intent: AutoFillIntent_ACU = { eventMessageId: anchor, chatKey: chatIdentity, isolationKey: '', capturedAt: capture.capturedAt, capturedChatLength: capture.capturedChatLength, capturedAiFloorCount: capture.capturedAiFloorCount, generationSeq: capture.generationSeq ?? undefined };
    for (let attempt = 0; attempt <= this.dependencies.materializationRetries; attempt += 1) {
      if (this.dependencies.runtime.getChatIdentity() !== chatIdentity) return { kind: 'unsafe' };
      const result = resolveGeneratedAiMessageIndex_ACU({ liveChat: this.dependencies.runtime.getChat(), intent });
      if (result.kind === 'resolved') return { kind: 'resolved', messageIndex: result.messageIndex };
      if (result.kind !== 'pending_materialization') return { kind: 'unsafe' };
      if (attempt === this.dependencies.materializationRetries) return { kind: 'no_reply' };
      await this.dependencies.wait(this.dependencies.materializationRetryDelayMs);
    }
    return { kind: 'no_reply' };
  }

  private async autoRetryHostGenerationIfReady_ACU(identity: TurnAttemptIdentity_ACU, retryDelaySeconds: number): Promise<void> {
    const afterReject = this.dependencies.runtime.readPendingHostTurn();
    if (afterReject?.pending.status !== 'retry_ready' || afterReject.pending.identity.attemptId !== identity.attemptId) return;
    await this.dependencies.wait(Math.max(0, retryDelaySeconds) * 1_000);
    const beforeRetry = this.dependencies.runtime.readPendingHostTurn();
    if (beforeRetry?.pending.status !== 'retry_ready' || beforeRetry.pending.identity.attemptId !== identity.attemptId) return;
    // 等待期间用户点了停止（或任务已失败）→ 放弃自动重试：否则 retryCurrentTurn 会把任务置回
    // running 并清空 stopReason，等于静默撤销用户的停止并多烧一次宿主生成。
    if (beforeRetry.taskStopped || beforeRetry.taskRunning) return;
    // 先判宿主还能不能重发：retryCurrentTurn 会把任务置回运行中，之后放弃重发就没有对称的回写，
    // 任务悬在「运行中」却没有任何生成在跑。不能重发时保持 retry_ready，由用户「继续」按现存楼层重新规划。
    if (!resolveHostRetryMode_ACU(this.dependencies.runtime.getChat(), beforeRetry.pending.capture)) {
      logAgentSession_ACU({ kind: 'run_failed', title: '放弃自动重发', detail: '楼层已与发送时不一致（承载指令的用户楼或上一轮正文已被删除），直接重发会落错位置。请点「继续」让主 Agent 按现存楼层重新规划。', ok: false });
      return;
    }
    const action = await this.dependencies.runtime.retryCurrentTurn();
    if (!action.retryHostGeneration) return;
    if (await this.retryHostGeneration()) return;
    const current = this.dependencies.runtime.readPendingHostTurn();
    if (!this.retryInFlight_ACU && current?.taskRunning && current.pending.status === 'retry_ready'
        && current.pending.identity.attemptId === identity.attemptId
        && this.dependencies.runtime.getChatIdentity() === identity.chatIdentity) {
      await this.dependencies.runtime.pauseForHostInputFailure(identity);
    }
  }

  /**
   * 桥自己发起的交火重试认领。自动触发的宿主生成默认不许认领续写轮（否则会误杀
   * 别的生成产生的楼层），但 regenerate 的 GENERATION_STARTED 通常在调用返回后的
   * 微任务里才到，严格层配不上——这条一次性认领让桥认回自己发起的那一次，
   * 且只认自己发起的那个 attemptId。命中即消耗，TTL 兜住「宿主根本没起来」的残claim。
   */
  private getMatchingLocalRetryClaim_ACU(context: ContinuationHostGenerationEventContext_ACU, sequence: number | undefined): LocalRetryClaim_ACU | null {
    const claim = this.localRetryClaim;
    if (!claim || claim.consumed || !context.automaticTrigger || context.quietLike || context.dryRun) return null;
    if (this.dependencies.now() - claim.createdAt > ContinuationHostGenerationBridge_ACU.LOCAL_RETRY_CLAIM_TTL_MS) {
      this.localRetryClaim = null;
      return null;
    }
    if (claim.identity.chatIdentity !== this.dependencies.runtime.getChatIdentity()) return null;
    if (claim.sequence !== null && sequence !== undefined && claim.sequence !== sequence) return null;
    const snapshot = this.dependencies.runtime.readPendingHostTurn();
    if (!snapshot || snapshot.pending.status !== 'awaiting_generation' || snapshot.pending.identity.attemptId !== claim.identity.attemptId) return null;
    return claim;
  }

  /**
   * 用宿主自己的重新生成/生成链路重试当前轮，不再让 Agent 另造一条请求。
   * 本轮正文已在末楼时走 regenerate（宿主会删掉该楼）；正文尚未产出时对指令楼 generate。
   * 楼层形状与发送时的捕获快照对不上（用户删掉了指令楼或更早的正文）就放弃：
   * 此时 regenerate 会误删上一轮正文，应由调用方回到 Agent 重新规划。
   */
  private retryInFlight_ACU = false;

  async retryHostGeneration(): Promise<boolean> {
    // 手动/自动两条重试同走本方法，record 之前都有 await 空隙；同步互斥锁让后到者在第一个 await 前就让位。
    if (this.retryInFlight_ACU) return false;
    this.retryInFlight_ACU = true;
    try {
      return await this.retryHostGenerationInner_ACU();
    } finally {
      this.retryInFlight_ACU = false;
    }
  }

  private async retryHostGenerationInner_ACU(): Promise<boolean> {
    const runtime = this.dependencies.runtime;
    const snapshot = runtime.readPendingHostTurn();
    if (!snapshot || snapshot.pending.status !== 'retry_ready') return false;
    if (snapshot.pending.identity.chatIdentity !== runtime.getChatIdentity()) return false;
    const chat = runtime.getChat();
    const mode = resolveHostRetryMode_ACU(chat, snapshot.pending.capture);
    if (!mode) {
      logAgentSession_ACU({ kind: 'run_failed', title: '放弃宿主重发', detail: '楼层已与发送时不一致（承载指令的用户楼或上一轮正文已被删除），直接重发会落错位置。请发送一条消息让主 Agent 按现存楼层重新规划。', ok: false });
      return false;
    }
    const aiCount = countAiModelOutputFloors_ACU(chat);
    const instructionIndex = mode === 'regenerate' ? chat.length - 2 : chat.length - 1;
    const instruction = chat[instructionIndex];
    if (!instruction || typeof instruction !== 'object' || Array.isArray(instruction)) return false;
    const capture: ContinuationHostGenerationCapture_ACU = {
      capturedAt: this.dependencies.now(),
      capturedChatLength: mode === 'regenerate' ? Math.max(0, chat.length - 1) : chat.length,
      capturedAiFloorCount: mode === 'regenerate' ? Math.max(0, aiCount - 1) : aiCount,
      generationSeq: null,
      instructionIndex,
      instructionFingerprint: hostMessageFingerprint_ACU(instruction as Record<string, unknown>),
      boundaryFingerprint: hostBoundaryFingerprint_ACU(chat.slice(0, instructionIndex)),
    };
    await runtime.recordHostTurn({ identity: snapshot.pending.identity, capture });
    const afterRecord = runtime.readPendingHostTurn();
    const afterChat = runtime.getChat();
    if (!afterRecord || afterRecord.pending.status !== 'awaiting_generation' || afterRecord.pending.identity.attemptId !== snapshot.pending.identity.attemptId || resolveHostRetryMode_ACU(afterChat, afterRecord.pending.capture) !== mode) {
      try { await runtime.pauseForHostResultFailure(snapshot.pending.identity); } catch { /* state already changed */ }
      return false;
    }
    this.armAttempt_ACU(snapshot.pending.identity);
    this.localRetryClaim = { identity: snapshot.pending.identity, mode, createdAt: this.dependencies.now(), sequence: null, consumed: false };
    this.sendingIdentity = snapshot.pending.identity;
    this.notifyStateChanges_ACU();
    try {
      if (!this.tryHostInput_ACU(() => this.dependencies.hostInput.retryGeneration(mode))) {
        this.localRetryClaim = null;
        this.consumeArmedAttempt_ACU(snapshot.pending.identity);
        await runtime.pauseForHostInputFailure(snapshot.pending.identity);
        return false;
      }
      return true;
    } finally {
      this.sendingIdentity = null;
    }
  }
}
