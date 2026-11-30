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
  countTokens?: (text: string) => Promise<number>;
  invalidatePendingAutoFill?: () => void;
}

type StartedHostGeneration_ACU = { identity: TurnAttemptIdentity_ACU; sequence: number; bind: Promise<void> };
type ArmedAttempt_ACU = { identity: TurnAttemptIdentity_ACU; createdAt: number };
type LocalRetryClaim_ACU = { identity: TurnAttemptIdentity_ACU; mode: 'generate' | 'regenerate'; createdAt: number; sequence: number | null; consumed: boolean };

export class ContinuationHostGenerationBridge_ACU {
  private sendingIdentity: TurnAttemptIdentity_ACU | null = null;
  private readonly armedByChat = new Map<string, ArmedAttempt_ACU>();
  private readonly startedByChat = new Map<string, StartedHostGeneration_ACU>();
  private readonly stateListeners = new Set<() => void>();
  private localRetryClaim: LocalRetryClaim_ACU | null = null;
  private static readonly LOCAL_RETRY_CLAIM_TTL_MS = 60_000;

  constructor(private readonly dependencies: ContinuationHostGenerationBridgeDependencies_ACU) {}

  subscribeStateChanges(listener: () => void): () => void {
    this.stateListeners.add(listener);
    return () => this.stateListeners.delete(listener);
  }

  private notifyStateChanges_ACU(): void {
    for (const listener of this.stateListeners) {
      try { listener(); } catch {  }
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

  stopHostGeneration(): void {
    this.dependencies.hostInput.stopGeneration();
  }

  hasLiveClaim(chatIdentity: string): boolean {
    if (this.sendingIdentity?.chatIdentity === chatIdentity) return true;
    if (this.armedByChat.has(chatIdentity)) return true;
    return this.startedByChat.has(chatIdentity);
  }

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
    if (!isHostSendBoundaryIntact_ACU(runtime.getChat(), capture)) {
      try { await runtime.pauseForHostResultFailure(prepared.identity); } catch {  }
      return false;
    }
    this.armAttempt_ACU(prepared.identity);
    this.sendingIdentity = prepared.identity;
    this.notifyStateChanges_ACU();
    try {
      if (!this.dependencies.hostInput.send(prepared.instruction.instruction)) {
        this.consumeArmedAttempt_ACU(prepared.identity);
        await runtime.pauseForHostInputFailure(prepared.identity);
        return false;
      }
      return true;
    } finally {
      this.sendingIdentity = null;
    }
  }

  onGenerationStarted(sequence: number, contextInput: ContinuationHostGenerationEventContextInput_ACU = undefined): boolean {
    const context = normalizeGenerationEventContext_ACU(contextInput);
    const runtime = this.dependencies.runtime;
    const identity = this.sendingIdentity;
    if (identity && identity.chatIdentity === runtime.getChatIdentity()) {
      const pending = runtime.readPendingHostTurn();
      if (!pending || pending.pending.identity.attemptId !== identity.attemptId || pending.pending.capture.generationSeq !== null || !this.hasMatchingArmedAttempt_ACU(identity)) return false;
      this.startedByChat.set(identity.chatIdentity, { identity, sequence, bind: runtime.bindHostTurnGeneration(identity, sequence) });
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
    this.startedByChat.set(chatIdentity, { identity: pendingIdentity, sequence, bind: runtime.bindHostTurnGeneration(pendingIdentity, sequence) });
    if (localRetryClaim) this.localRetryClaim = null;
    return true;
  }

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
        await this.dependencies.runtime.rejectHostTurnForFailedGeneration(claimedIdentity);
        await this.autoRetryHostGenerationIfReady_ACU(claimedIdentity, snapshot.settings.retryDelaySeconds ?? 0);
        return;
      }
      if (resolution.kind === 'unsafe') {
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
        try { this.dependencies.invalidatePendingAutoFill?.(); } catch {  }
        await this.dependencies.runtime.rejectHostTurnForFailedGeneration(claimedIdentity);
        await this.autoRetryHostGenerationIfReady_ACU(claimedIdentity, snapshot.settings.retryDelaySeconds ?? 0);
        return;
      }
      if (!message || !validateLoopTags_ACU(body, snapshot.settings.loopTags)) {
        try { this.dependencies.invalidatePendingAutoFill?.(); } catch {  }
        await this.dependencies.runtime.rejectHostTurnForMissingTags({ identity: claimedIdentity, messageIndex });
        await this.autoRetryHostGenerationIfReady_ACU(claimedIdentity, snapshot.settings.retryDelaySeconds ?? 0);
        return;
      }
      const minTokens = Number.isInteger(snapshot.settings.minGenerationTokens) ? snapshot.settings.minGenerationTokens as number : 0;
      if (minTokens > 0) {
        const countTokens = this.dependencies.countTokens ?? countTextTokens_ACU;
        const tokenCount = await countTokens(body);
        if (tokenCount < minTokens) {
          try { this.dependencies.invalidatePendingAutoFill?.(); } catch {  }
          await this.dependencies.runtime.rejectHostTurnForShortGeneration({ identity: claimedIdentity, messageIndex, tokenCount, threshold: minTokens });
          await this.autoRetryHostGenerationIfReady_ACU(claimedIdentity, snapshot.settings.retryDelaySeconds ?? 0);
          return;
        }
      }
      await this.dependencies.runtime.confirmCurrentTurn(claimedIdentity, messageIndex);
    } catch {
      try {
        await this.dependencies.runtime.pauseForHostResultFailure(claimedIdentity);
      } catch {
      }
      return;
    } finally {
      this.notifyStateChanges_ACU();
    }
    await this.autoContinueAfterTurn_ACU();
  }

  async onGenerationStopped(sequence: number | undefined): Promise<void> {
    this.releaseClaimsOfOtherChats_ACU(sequence);
    const runtime = this.dependencies.runtime;
    const chatIdentity = runtime.getChatIdentity();
    const started = this.startedByChat.get(chatIdentity) ?? null;
    const snapshot = runtime.readPendingHostTurn();
    if (!snapshot || snapshot.pending.status !== 'awaiting_generation') {
      if (started) this.startedByChat.delete(chatIdentity);
      this.armedByChat.delete(chatIdentity);
      return;
    }
    if (!started && !this.hasMatchingArmedAttempt_ACU(snapshot.pending.identity)) return;
    const boundSequence = snapshot.pending.capture.generationSeq ?? started?.sequence ?? null;
    if (boundSequence !== null && sequence !== undefined && boundSequence !== sequence) {
      if (started && sequence === started.sequence) this.startedByChat.delete(chatIdentity);
      this.armedByChat.delete(chatIdentity);
      return;
    }
    this.startedByChat.delete(chatIdentity);
    this.armedByChat.delete(chatIdentity);
    if (this.localRetryClaim?.identity.attemptId === snapshot.pending.identity.attemptId) this.localRetryClaim = null;
    if (started) {
      try { await started.bind; } catch {  }
    }
    try {
      await runtime.failHostTurnForStoppedGeneration(snapshot.pending.identity);
    } catch {
    }
    this.notifyStateChanges_ACU();
  }

  private async autoContinueAfterTurn_ACU(): Promise<void> {
    const runtime = this.dependencies.runtime;
    const scheduled = runtime.readAutoContinueState();
    if (!scheduled.eligible) return;
    await this.dependencies.wait(scheduled.delaySeconds * 1_000);
    const current = runtime.readAutoContinueState();
    if (!current.eligible) return;
    if (scheduled.chatIdentity !== current.chatIdentity || scheduled.taskId !== current.taskId) return;
    try {
      const result = await runtime.continueTask();
      if (result.retryHostGeneration) await this.retryHostGeneration();
      else if (result.preparedTurn) await this.send(result.preparedTurn);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logAgentSession_ACU({ kind: 'run_failed', title: '自动续写已暂停', detail: `${message}\n进度已保留，输入新指令后发送即可继续。`, ok: false });
    } finally {
      this.notifyStateChanges_ACU();
    }
  }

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
    if (beforeRetry.taskStopped || beforeRetry.taskRunning) return;
    if (!resolveHostRetryMode_ACU(this.dependencies.runtime.getChat(), beforeRetry.pending.capture)) {
      logAgentSession_ACU({ kind: 'run_failed', title: '放弃自动重发', detail: '楼层已与发送时不一致（承载指令的用户楼或上一轮正文已被删除），直接重发会落错位置。请点「继续」让主 Agent 按现存楼层重新规划。', ok: false });
      return;
    }
    const action = await this.dependencies.runtime.retryCurrentTurn();
    if (!action.retryHostGeneration) return;
    await this.retryHostGeneration();
  }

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

  private retryInFlight_ACU = false;

  async retryHostGeneration(): Promise<boolean> {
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
      boundaryFingerprint: hostBoundaryFingerprint_ACU(chat),
    };
    await runtime.recordHostTurn({ identity: snapshot.pending.identity, capture });
    const afterRecord = runtime.readPendingHostTurn();
    const afterChat = runtime.getChat();
    if (!afterRecord || afterRecord.pending.status !== 'awaiting_generation' || afterRecord.pending.identity.attemptId !== snapshot.pending.identity.attemptId || resolveHostRetryMode_ACU(afterChat, afterRecord.pending.capture) !== mode) {
      try { await runtime.pauseForHostResultFailure(snapshot.pending.identity); } catch {  }
      return false;
    }
    this.armAttempt_ACU(snapshot.pending.identity);
    this.localRetryClaim = { identity: snapshot.pending.identity, mode, createdAt: this.dependencies.now(), sequence: null, consumed: false };
    this.sendingIdentity = snapshot.pending.identity;
    this.notifyStateChanges_ACU();
    try {
      if (!this.dependencies.hostInput.retryGeneration(mode)) {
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
