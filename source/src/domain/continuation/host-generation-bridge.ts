/**
 * domain/continuation/host-generation-bridge.ts — Bridges smart continuation turns
 * with host `GENERATION_STARTED` / `GENERATION_STOPPED` / `GENERATION_ENDED` events.
 *
 * Designed for direct mounting inside Wave 2's `HostEventRouter`:
 * - `claimsGenerationEnded(context?)`
 * - `onGenerationStarted(context?)`
 * - `onGenerationStopped(context?)`
 * - `onGenerationEnded(options)` (attributes the reply to a new AI floor beyond
 *   the pre-send boundary, rejects empty replies, validates `loopTags` &
 *   `minGenerationTokens`, retries via generate/regenerate modes up to
 *   `generationRetryLimit`, and schedules auto-continue subject to `maxAutomaticStages`).
 * - A user-stopped generation resolves `retry_ready` (CT-02), never exhausted.
 *
 * Zero global mutable state, zero `any`, zero `replaceAll`.
 */

import { countAiModelOutputFloors, isAiModelOutputFloor } from '../../core/ai-floor';
import { SYSTEM_CLOCK, type Clock, type IHostGateway } from '../../core/contracts';

export interface ContinuationBridgePendingTurn {
  readonly chatId: string;
  readonly sessionId: string;
  readonly stageIndex: number;
  readonly turnIndex: number;
  readonly attemptId: string;
  readonly loopTags: string;
  readonly minGenerationTokens: number;
  readonly retryDelaySeconds: number;
  readonly generationRetryLimit: number;
  readonly retryCount: number;
  readonly autoNextStage: boolean;
  readonly maxAutomaticStages: number;
  readonly loopDelaySeconds: number;
  /** Automatic stages already completed in the current run (preferred over stageIndex for the cap). */
  readonly autoStagesCompleted?: number;
  /** Instruction text sent for this turn (stamped by `executeHostGenerationTurn`) for generate-mode retries. */
  readonly instruction?: string;
}

/** How the host should retry an invalid/failed continuation generation (master `host-retry-mode`). */
export type ContinuationHostRetryMode = 'generate' | 'regenerate';

export type ContinuationTurnOutcomeEvent =
  | { readonly action: 'confirmed'; readonly turn: ContinuationBridgePendingTurn; readonly messageIndex?: number }
  | { readonly action: 'retry_scheduled'; readonly turn: ContinuationBridgePendingTurn; readonly reason: 'missing_tags' | 'short_generation' | 'no_reply'; readonly retryMode?: ContinuationHostRetryMode }
  | { readonly action: 'retry_ready'; readonly turn: ContinuationBridgePendingTurn; readonly stoppedByUser: true }
  | { readonly action: 'exhausted'; readonly turn: ContinuationBridgePendingTurn; readonly reason: 'missing_tags' | 'short_generation' | 'no_reply' | 'stopped' };

export interface ContinuationGenerationEventContext {
  readonly chatId?: string;
  readonly automaticTrigger?: boolean;
  readonly quietLike?: boolean;
  readonly dryRun?: boolean;
  readonly generationSeq?: number;
}

export interface ContinuationGenerationEndedOptions extends ContinuationGenerationEventContext {
  readonly messageIndex?: number;
  readonly generatedText?: string;
  readonly tokenCount?: number;
  /** How many times to re-read the latest AI floor while it materializes (default 3). */
  readonly materializeRetries?: number;
  /** Delay between materialize re-reads in ms (default 100). */
  readonly materializeDelayMs?: number;
}

export type ContinuationGenerationEndedOutcome =
  | { readonly action: 'ignored' }
  | { readonly action: 'confirmed'; readonly autoContinue: boolean; readonly delayMs: number }
  | { readonly action: 'retry_scheduled'; readonly reason: 'missing_tags' | 'short_generation' | 'no_reply'; readonly retryCount: number; readonly delayMs: number; readonly retryMode?: ContinuationHostRetryMode }
  | { readonly action: 'retry_ready'; readonly stoppedByUser: true; readonly retryCount: number }
  | { readonly action: 'exhausted'; readonly reason: 'missing_tags' | 'short_generation' | 'no_reply' | 'stopped'; readonly retryCount: number; readonly retryMode?: ContinuationHostRetryMode };

export interface ContinuationHostGenerationBridgeOptions {
  readonly host?: IHostGateway;
  readonly clock?: Clock;
  readonly estimateTokens?: (text: string) => Promise<number> | number;
  readonly onTurnConfirmed?: (turn: ContinuationBridgePendingTurn, messageIndex?: number) => Promise<void> | void;
  readonly onTurnRetry?: (turn: ContinuationBridgePendingTurn, reason: 'missing_tags' | 'short_generation' | 'no_reply') => Promise<void> | void;
  /** Fired when the user stops the host generation: the turn stays retry-ready (no retry budget spent). */
  readonly onTurnStopped?: (turn: ContinuationBridgePendingTurn) => Promise<void> | void;
  readonly onTurnExhausted?: (turn: ContinuationBridgePendingTurn, reason: 'missing_tags' | 'short_generation' | 'no_reply' | 'stopped') => Promise<void> | void;
  readonly onAutoContinue?: (turn: ContinuationBridgePendingTurn) => Promise<void> | void;
  readonly schedule?: (fn: () => void, delayMs: number) => ReturnType<typeof setTimeout>;
  readonly cancelSchedule?: (handle: ReturnType<typeof setTimeout>) => void;
}

type ClaimPhase = 'awaiting' | 'awaiting_retry' | 'retry_ready';

interface ActiveClaimState {
  turn: ContinuationBridgePendingTurn;
  generationSeq: number | null;
  started: boolean;
  armedAt: number;
  /** Pre-send boundary snapshot (master `ContinuationHostGenerationCapture_ACU` parity). */
  capturedChatLength: number;
  capturedAiFloorCount: number;
  capturedLastAiFingerprint: string;
  phase: ClaimPhase;
  retryMode: ContinuationHostRetryMode | null;
}

/** Optional host-side generate primitive (duck-typed; TT hosts may not expose it). */
interface HostGenerateCapable {
  triggerGenerate?: (mode?: string) => boolean | void;
}

function aiFloorFingerprint(index: number, message: { readonly mes?: unknown; readonly message_id?: unknown } | null | undefined): string {
  const text = `${index}:${String(message?.message_id ?? '')}:${String(message?.mes ?? '')}`;
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return `fp-${(hash >>> 0).toString(16).padStart(8, '0')}`;
}

interface BoundarySnapshot {
  readonly chatLength: number;
  readonly aiFloorCount: number;
  readonly lastAiFingerprint: string;
}

function defaultEstimateTokens(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  // Lightweight CJK + ASCII heuristic when host tokenizer is absent
  let weight = 0;
  for (let i = 0; i < trimmed.length; i += 1) {
    weight += trimmed.charCodeAt(i) > 0x7f ? 0.65 : 0.3;
  }
  return Math.max(1, Math.round(weight));
}

/**
 * Splits a `loopTags` CSV list per upstream `d681465c` `validateLoopTags_ACU`:
 * split by comma or Chinese comma (`/[,，]/`), trim each piece, drop empties.
 * No other separator is honored — a tag may itself contain spaces or brackets.
 */
export function parseLoopTags(loopTagsCsv: string): string[] {
  if (typeof loopTagsCsv !== 'string' || !loopTagsCsv.trim()) return [];
  return loopTagsCsv
    .split(/[,，]/)
    .map((tag: string): string => tag.trim())
    .filter((tag: string): boolean => tag.length > 0);
}

/**
 * Validates `loopTags` with `d681465c`'s exact semantics: an empty tag list
 * passes; otherwise EVERY tag must appear in `text` as a case-sensitive plain
 * substring (`text.includes(tag)`). Plain-text markers (`【完成】`), single
 * tags (`<end>`), and XML tags (`</story>`) all work without paired-tag
 * matching, so a valid generation cannot fall into an infinite retry loop.
 */
export function validateContinuationLoopTags(text: string, loopTagsCsv: string): boolean {
  const tags: string[] = parseLoopTags(loopTagsCsv);
  if (tags.length === 0) return true;
  const haystack: string = typeof text === 'string' ? text : '';
  for (const tag of tags) {
    if (!haystack.includes(tag)) {
      return false;
    }
  }
  return true;
}

/** Alias matching the upstream `validateLoopTags_ACU` name (clean vnext spelling). */
export const validateLoopTags: (text: string, loopTagsCsv: string) => boolean = validateContinuationLoopTags;

/**
 * Coordinates host generation lifecycle events for an active smart continuation turn.
 */
export class ContinuationHostGenerationBridge {
  private readonly host: IHostGateway | undefined;
  private readonly clock: Clock;
  private readonly estimateTokens: (text: string) => Promise<number> | number;
  private readonly onTurnConfirmed: ContinuationHostGenerationBridgeOptions['onTurnConfirmed'];
  private readonly onTurnRetry: ContinuationHostGenerationBridgeOptions['onTurnRetry'];
  private readonly onTurnStopped: ContinuationHostGenerationBridgeOptions['onTurnStopped'];
  private readonly onTurnExhausted: ContinuationHostGenerationBridgeOptions['onTurnExhausted'];
  private readonly onAutoContinue: ContinuationHostGenerationBridgeOptions['onAutoContinue'];
  private readonly scheduleFn: (fn: () => void, delayMs: number) => ReturnType<typeof setTimeout>;
  private readonly cancelScheduleFn: (handle: ReturnType<typeof setTimeout>) => void;

  private readonly claimsByChat = new Map<string, ActiveClaimState>();
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  private readonly outcomeListeners = new Set<(event: ContinuationTurnOutcomeEvent) => void>();
  private seqCounter = 0;

  private emitOutcome(event: ContinuationTurnOutcomeEvent): void {
    for (const listener of Array.from(this.outcomeListeners)) {
      try {
        listener(event);
      } catch {
        // Listener faults must never break bridge event handling.
      }
    }
  }

  /** Subscribes to confirmed/retry/exhausted outcomes; returns an unsubscribe function. */
  subscribeTurnOutcome(listener: (event: ContinuationTurnOutcomeEvent) => void): () => void {
    this.outcomeListeners.add(listener);
    return () => {
      this.outcomeListeners.delete(listener);
    };
  }

  constructor(options: ContinuationHostGenerationBridgeOptions = {}) {
    this.host = options.host;
    this.clock = options.clock ?? SYSTEM_CLOCK;
    this.estimateTokens = options.estimateTokens ?? defaultEstimateTokens;
    this.onTurnConfirmed = options.onTurnConfirmed;
    this.onTurnRetry = options.onTurnRetry;
    this.onTurnStopped = options.onTurnStopped;
    this.onTurnExhausted = options.onTurnExhausted;
    this.onAutoContinue = options.onAutoContinue;
    this.scheduleFn = options.schedule ?? ((fn, delayMs) => setTimeout(fn, delayMs));
    this.cancelScheduleFn = options.cancelSchedule ?? ((handle) => clearTimeout(handle));
  }

  private resolveChatKey(chatId?: string): string {
    return chatId?.trim() || this.host?.getChatId()?.trim() || '__default__';
  }

  private readBoundary(): BoundarySnapshot {
    const chat = this.host?.getChat() ?? [];
    let lastAiFingerprint = '';
    for (let i = chat.length - 1; i >= 0; i -= 1) {
      const msg = chat[i];
      if (msg && isAiModelOutputFloor(msg)) {
        lastAiFingerprint = aiFloorFingerprint(i, msg);
        break;
      }
    }
    return {
      chatLength: chat.length,
      aiFloorCount: countAiModelOutputFloors(chat),
      lastAiFingerprint,
    };
  }

  armPendingTurn(turn: ContinuationBridgePendingTurn): void {
    const key = this.resolveChatKey(turn.chatId);
    // Snapshot chat length / last AI floor identity BEFORE the turn is sent so a
    // failed generation that produced no new AI floor can never be mistaken for
    // success by reading the previous AI floor (CT-01, master capture parity).
    const boundary = this.readBoundary();
    this.claimsByChat.set(key, {
      turn: { ...turn },
      generationSeq: null,
      started: false,
      armedAt: this.clock.now(),
      capturedChatLength: boundary.chatLength,
      capturedAiFloorCount: boundary.aiFloorCount,
      capturedLastAiFingerprint: boundary.lastAiFingerprint,
      phase: 'awaiting',
      retryMode: null,
    });
  }

  hasLiveClaim(chatId?: string): boolean {
    const claim = this.claimsByChat.get(this.resolveChatKey(chatId));
    return claim !== undefined && claim.phase !== 'retry_ready';
  }

  claimsGenerationEnded(context?: ContinuationGenerationEventContext): boolean {
    if (context?.quietLike || context?.dryRun) {
      return false;
    }
    const key = this.resolveChatKey(context?.chatId);
    const claim = this.claimsByChat.get(key);
    if (!claim || claim.phase === 'retry_ready') {
      return false;
    }
    // CT-04: automatic/regenerate generations may only claim the bridge's own
    // scheduled retry; unrelated manual/extension generations are never claimed.
    if (context?.automaticTrigger === true && claim.phase !== 'awaiting_retry') {
      return false;
    }
    if (
      context?.generationSeq !== undefined
      && claim.generationSeq !== null
      && context.generationSeq !== claim.generationSeq
    ) {
      return false;
    }
    return true;
  }

  onGenerationStarted(context?: ContinuationGenerationEventContext): boolean {
    if (context?.quietLike || context?.dryRun) {
      return false;
    }
    const key = this.resolveChatKey(context?.chatId);
    const claim = this.claimsByChat.get(key);
    if (!claim || claim.phase === 'retry_ready') {
      return false;
    }
    if (context?.automaticTrigger === true && claim.phase !== 'awaiting_retry') {
      return false;
    }
    if (claim.started && claim.generationSeq !== null) {
      const incoming = context?.generationSeq;
      return incoming === undefined || incoming === claim.generationSeq;
    }
    this.seqCounter += 1;
    claim.generationSeq = context?.generationSeq ?? this.seqCounter;
    claim.started = true;
    claim.phase = 'awaiting';
    return true;
  }

  async onGenerationStopped(context?: ContinuationGenerationEventContext): Promise<ContinuationGenerationEndedOutcome> {
    const key = this.resolveChatKey(context?.chatId);
    const claim = this.claimsByChat.get(key);
    if (!claim || claim.phase === 'retry_ready') {
      return { action: 'ignored' };
    }
    if (
      context?.generationSeq !== undefined
      && claim.generationSeq !== null
      && context.generationSeq !== claim.generationSeq
    ) {
      // Stale stop for a different generation: the bound generation is still in
      // flight, so the claim must survive (CT-04/CT-02).
      return { action: 'ignored' };
    }
    // CT-02 / master `failHostTurnForStoppedGeneration`: a user stop is not a
    // failed generation — the turn goes retry-ready without spending budget.
    claim.started = false;
    claim.generationSeq = null;
    claim.phase = 'retry_ready';
    claim.retryMode = null;
    this.emitOutcome({ action: 'retry_ready', turn: claim.turn, stoppedByUser: true });
    await this.onTurnStopped?.(claim.turn);
    return { action: 'retry_ready', stoppedByUser: true, retryCount: claim.turn.retryCount };
  }

  async onGenerationEnded(options: ContinuationGenerationEndedOptions = {}): Promise<ContinuationGenerationEndedOutcome> {
    if (!this.claimsGenerationEnded(options)) {
      return { action: 'ignored' };
    }
    const key = this.resolveChatKey(options.chatId);
    const claim = this.claimsByChat.get(key);
    if (!claim) {
      return { action: 'ignored' };
    }

    const turn = claim.turn;

    // CT-01: attribute the generation to a NEW AI floor beyond the pre-send
    // boundary. An explicit `generatedText` is caller-attributed; the host-read
    // path requires exactly one new AI model floor at the tail.
    let text: string;
    let attributed: 'explicit' | 'host_floor' | 'host_none';
    let resolvedMessageIndex: number | undefined = options.messageIndex;
    if (options.generatedText !== undefined) {
      text = options.generatedText;
      attributed = 'explicit';
    } else {
      const resolution = await this.resolveHostFloor(key, claim, options);
      if (resolution.kind === 'no_reply') {
        return this.handleInvalidGeneration(key, claim, 'no_reply', 'host_none');
      }
      if (resolution.kind === 'unsafe') {
        this.claimsByChat.delete(key);
        this.emitOutcome({ action: 'exhausted', turn, reason: 'no_reply' });
        await this.onTurnExhausted?.(turn, 'no_reply');
        return { action: 'exhausted', reason: 'no_reply', retryCount: turn.retryCount };
      }
      text = resolution.text;
      attributed = 'host_floor';
      resolvedMessageIndex = resolution.messageIndex;
    }

    // 0. Empty/whitespace-only replies are failed generations even when no
    // loopTags/min-generation gate is configured (master parity).
    if (!text.trim()) {
      return this.handleInvalidGeneration(key, claim, 'no_reply', attributed);
    }

    // 1. Validate loopTags
    if (!validateContinuationLoopTags(text, turn.loopTags)) {
      return this.handleInvalidGeneration(key, claim, 'missing_tags', attributed);
    }

    // 2. Validate minGenerationTokens
    if (turn.minGenerationTokens > 0) {
      let tokenCount: number;
      if (options.tokenCount !== undefined && Number.isFinite(options.tokenCount)) {
        tokenCount = options.tokenCount;
      } else if (this.host?.getTokenCountAsync) {
        tokenCount = await this.host.getTokenCountAsync(text);
      } else {
        tokenCount = await this.estimateTokens(text);
      }
      if (tokenCount < turn.minGenerationTokens) {
        return this.handleInvalidGeneration(key, claim, 'short_generation', attributed);
      }
    }

    // Valid generation: confirm turn
    this.claimsByChat.delete(key);
    this.emitOutcome({
      action: 'confirmed',
      turn,
      ...(resolvedMessageIndex !== undefined ? { messageIndex: resolvedMessageIndex } : {}),
    });
    await this.onTurnConfirmed?.(turn, resolvedMessageIndex);

    const withinStageCap =
      turn.maxAutomaticStages <= 0 ||
      (turn.autoStagesCompleted !== undefined
        ? turn.autoStagesCompleted < turn.maxAutomaticStages
        : turn.stageIndex + 1 <= turn.maxAutomaticStages);
    const autoContinue = turn.autoNextStage && withinStageCap;
    const delayMs = Math.max(0, Math.round(turn.loopDelaySeconds * 1000));

    if (autoContinue && this.onAutoContinue) {
      let handle: ReturnType<typeof setTimeout> | undefined;
      handle = this.scheduleFn(() => {
        if (handle !== undefined) this.timers.delete(handle);
        void this.onAutoContinue?.(turn);
      }, delayMs);
      this.timers.add(handle);
    }

    return { action: 'confirmed', autoContinue, delayMs };
  }

  invalidateChat(chatId?: string): boolean {
    return this.claimsByChat.delete(this.resolveChatKey(chatId));
  }

  dispose(): void {
    for (const handle of this.timers) {
      this.cancelScheduleFn(handle);
    }
    this.timers.clear();
    this.claimsByChat.clear();
  }

  /**
   * Subscribes this bridge directly to host generation events and returns a
   * detach function. Preferred wiring is via `HostEventRouter` (single event
   * consumer); this exists for standalone/embedder use.
   */
  attachToHostEvents(): () => void {
    if (!this.host) return () => undefined;
    const offStarted = this.host.onHostEvent('GENERATION_STARTED', () => {
      this.onGenerationStarted({});
    });
    const offStopped = this.host.onHostEvent('GENERATION_STOPPED', () => {
      void this.onGenerationStopped({});
    });
    const offEnded = this.host.onHostEvent('GENERATION_ENDED', (...args: unknown[]) => {
      const data = args[0];
      const endedOptions: ContinuationGenerationEndedOptions =
        data !== null && typeof data === 'object'
          ? (data as ContinuationGenerationEndedOptions)
          : {};
      void this.onGenerationEnded(endedOptions);
    });
    return () => {
      offStarted();
      offStopped();
      offEnded();
    };
  }

  /**
   * Master `resolveHostRetryMode_ACU` parity against the pre-send capture:
   * exactly one new AI floor at the tail -> `regenerate`; only the instruction
   * floor appended -> `generate`; any other shape is unsafe (fail closed).
   */
  private resolveHostRetryMode(claim: ActiveClaimState): ContinuationHostRetryMode | null {
    const chat = this.host?.getChat() ?? [];
    if (chat.length === 0) return null;
    const aiCount = countAiModelOutputFloors(chat);
    const last = chat[chat.length - 1];
    if (
      aiCount === claim.capturedAiFloorCount + 1
      && last !== undefined
      && isAiModelOutputFloor(last)
      && chat.length === claim.capturedChatLength + 2
    ) {
      return 'regenerate';
    }
    if (
      aiCount === claim.capturedAiFloorCount
      && !(last !== undefined && isAiModelOutputFloor(last))
      && chat.length === claim.capturedChatLength + 1
    ) {
      return 'generate';
    }
    return null;
  }

  private resolveHostFloor(
    key: string,
    claim: ActiveClaimState,
    options: ContinuationGenerationEndedOptions,
  ): Promise<
    | { readonly kind: 'resolved'; readonly text: string; readonly messageIndex: number }
    | { readonly kind: 'no_reply' }
    | { readonly kind: 'unsafe' }
  > {
    const retries = Math.max(0, Math.floor(options.materializeRetries ?? 3));
    const delayMs = Math.max(0, Math.floor(options.materializeDelayMs ?? 100));
    const attemptRead = (): { readonly kind: 'resolved'; readonly text: string; readonly messageIndex: number } | { readonly kind: 'no_reply' } | { readonly kind: 'unsafe' } => {
      if (!this.claimsByChat.has(key)) return { kind: 'unsafe' };
      const chat = this.host?.getChat() ?? [];
      if (options.messageIndex !== undefined) {
        const idx = options.messageIndex;
        if (idx < 0 || idx >= chat.length) return { kind: 'no_reply' };
        const msg = chat[idx];
        if (!msg || !isAiModelOutputFloor(msg)) return { kind: 'unsafe' };
        if (aiFloorFingerprint(idx, msg) === claim.capturedLastAiFingerprint) return { kind: 'no_reply' };
        return { kind: 'resolved', text: String(msg.mes ?? ''), messageIndex: idx };
      }
      const aiCount = countAiModelOutputFloors(chat);
      if (aiCount <= claim.capturedAiFloorCount) return { kind: 'no_reply' };
      if (aiCount > claim.capturedAiFloorCount + 1) return { kind: 'unsafe' };
      const lastIndex = chat.length - 1;
      const last = chat[lastIndex];
      if (!last || !isAiModelOutputFloor(last)) return { kind: 'unsafe' };
      if (aiFloorFingerprint(lastIndex, last) === claim.capturedLastAiFingerprint) return { kind: 'no_reply' };
      return { kind: 'resolved', text: String(last.mes ?? ''), messageIndex: lastIndex };
    };
    return (async (): Promise<
      | { readonly kind: 'resolved'; readonly text: string; readonly messageIndex: number }
      | { readonly kind: 'no_reply' }
      | { readonly kind: 'unsafe' }
    > => {
      let result = attemptRead();
      for (let attempt = 0; attempt < retries && result.kind === 'no_reply'; attempt += 1) {
        if (delayMs > 0) {
          await new Promise<void>((resolve) => { setTimeout(resolve, delayMs); });
        }
        result = attemptRead();
      }
      return result;
    })();
  }

  private async handleInvalidGeneration(
    key: string,
    claim: ActiveClaimState,
    reason: 'missing_tags' | 'short_generation' | 'no_reply',
    attributed: 'explicit' | 'host_floor' | 'host_none',
  ): Promise<ContinuationGenerationEndedOutcome> {
    const turn = claim.turn;
    const nextRetry = turn.retryCount + 1;
    if (nextRetry > turn.generationRetryLimit) {
      this.claimsByChat.delete(key);
      this.emitOutcome({ action: 'exhausted', turn, reason });
      await this.onTurnExhausted?.(turn, reason);
      return { action: 'exhausted', reason, retryCount: turn.retryCount };
    }

    // CT-01 retry-mode selection: a host-attributed invalid floor may only be
    // regenerated when the tail still matches the captured boundary; a
    // no-reply generation retries via generate (never deletes a floor).
    const boundaryMode = this.resolveHostRetryMode(claim);
    let retryMode: ContinuationHostRetryMode;
    if (attributed === 'host_none') {
      // No new AI floor was produced: generate against the instruction floor,
      // never delete an unrelated previous floor.
      retryMode = 'generate';
    } else if (attributed === 'host_floor') {
      if (boundaryMode !== 'regenerate') {
        this.claimsByChat.delete(key);
        this.emitOutcome({ action: 'exhausted', turn, reason });
        await this.onTurnExhausted?.(turn, reason);
        return { action: 'exhausted', reason, retryCount: turn.retryCount };
      }
      retryMode = 'regenerate';
    } else if (reason === 'no_reply') {
      retryMode = boundaryMode ?? 'generate';
    } else {
      retryMode = 'regenerate';
    }

    const updatedTurn: ContinuationBridgePendingTurn = {
      ...turn,
      retryCount: nextRetry,
    };
    claim.turn = updatedTurn;
    claim.started = false;
    claim.generationSeq = null;
    claim.phase = 'awaiting_retry';
    claim.retryMode = retryMode;
    const delayMs = Math.max(0, Math.round(turn.retryDelaySeconds * 1000));

    this.emitOutcome({ action: 'retry_scheduled', turn: updatedTurn, reason, retryMode });
    await this.onTurnRetry?.(updatedTurn, reason);

    // Without a usable host retry primitive the claim would hang forever;
    // fail loud as exhausted instead (a host-less bridge leaves retry to its driver).
    if (this.host) {
      const generateCapable = this.host as unknown as HostGenerateCapable;
      const hasRetryPrimitive = retryMode === 'regenerate'
        ? typeof this.host.triggerRegenerate === 'function'
        : typeof generateCapable.triggerGenerate === 'function'
          || (Boolean(updatedTurn.instruction)
            && typeof this.host.setSendTextareaValue === 'function'
            && typeof this.host.triggerSend === 'function');
      if (!hasRetryPrimitive) {
        this.claimsByChat.delete(key);
        this.emitOutcome({ action: 'exhausted', turn: updatedTurn, reason });
        await this.onTurnExhausted?.(updatedTurn, reason);
        return { action: 'exhausted', reason, retryCount: updatedTurn.retryCount, retryMode };
      }
    }

    const runRetry = async (): Promise<boolean> => {
      if (!this.claimsByChat.has(key)) return false;
      if (!this.host) return true;
      if (retryMode === 'regenerate') {
        // Without a host regenerate path the claim would hang forever; fail
        // loud as exhausted instead of silently dropping the turn.
        if (typeof this.host.triggerRegenerate !== 'function') {
          this.claimsByChat.delete(key);
          this.emitOutcome({ action: 'exhausted', turn: updatedTurn, reason });
          await this.onTurnExhausted?.(updatedTurn, reason);
          return false;
        }
        try {
          await this.host.deleteLastMessage();
        } catch {
          // Host delete failure still proceeds to regenerate attempt if configured
        }
        const regenerated = this.host.triggerRegenerate?.();
        if (regenerated === false) {
          this.claimsByChat.delete(key);
          this.emitOutcome({ action: 'exhausted', turn: updatedTurn, reason });
          await this.onTurnExhausted?.(updatedTurn, reason);
          return false;
        }
        return true;
      }
      // generate mode: never deleteLastMessage — no new AI floor belongs to
      // this turn, so deleting would remove an unrelated previous floor.
      const generateCapable = this.host as unknown as HostGenerateCapable;
      if (typeof generateCapable.triggerGenerate === 'function') {
        const generated = generateCapable.triggerGenerate('normal');
        if (generated !== false) return true;
      }
      const instruction = updatedTurn.instruction;
      if (instruction && sendInstructionViaHost(this.host, instruction)) return true;
      this.claimsByChat.delete(key);
      this.emitOutcome({ action: 'exhausted', turn: updatedTurn, reason });
      await this.onTurnExhausted?.(updatedTurn, reason);
      return false;
    };

    if (delayMs > 0) {
      let handle: ReturnType<typeof setTimeout> | undefined;
      handle = this.scheduleFn(() => {
        if (handle !== undefined) this.timers.delete(handle);
        void runRetry();
      }, delayMs);
      this.timers.add(handle);
    } else {
      await runRetry();
    }

    return { action: 'retry_scheduled', reason, retryCount: nextRetry, delayMs, retryMode };
  }
}

export interface HostGenerationTurnWaitResult {
  readonly ok: boolean;
  readonly output?: string;
  readonly error?: string;
  /** True when the bridge already exhausted its retry budget — runners must not retry again. */
  readonly nonRetryable?: boolean;
  /** True when the user stopped the host generation: turn is retry-ready, budget unspent (CT-02). */
  readonly stoppedByUser?: boolean;
}

/**
 * Waits for one armed bridge turn to confirm or exhaust. Safe against a
 * pre-aborted signal (cleanup is initialized before any early exit — no TDZ)
 * and keeps waiting across `retry_scheduled` regenerations.
 */
export function waitForPendingTurnOutcome(
  bridge: ContinuationHostGenerationBridge,
  turn: ContinuationBridgePendingTurn,
  signal?: AbortSignal,
): Promise<HostGenerationTurnWaitResult> {
  return new Promise<HostGenerationTurnWaitResult>((resolve) => {
    let settled = false;
    let unsubscribe: () => void = () => undefined;

    // Function declarations are hoisted/initialized first, so cleanup can
    // never hit a TDZ even when the signal is already aborted on entry.
    function cleanup(): void {
      unsubscribe();
      if (signal) signal.removeEventListener('abort', onAbort);
    }

    function finish(result: HostGenerationTurnWaitResult): void {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    }

    function onAbort(): void {
      bridge.invalidateChat(turn.chatId);
      finish({ ok: false, error: 'Continuation turn aborted', nonRetryable: true });
    }

    unsubscribe = bridge.subscribeTurnOutcome((event) => {
      if (event.turn.attemptId !== turn.attemptId || event.turn.sessionId !== turn.sessionId) return;
      if (event.action === 'retry_scheduled') return; // bridge is regenerating; keep waiting
      if (event.action === 'confirmed') {
        finish({ ok: true });
        return;
      }
      if (event.action === 'retry_ready') {
        // CT-02: user stop leaves the turn retry-ready; do not mark non-retryable.
        finish({ ok: false, error: 'Host generation stopped by user', stoppedByUser: true });
        return;
      }
      finish({
        ok: false,
        error: event.reason === 'stopped'
          ? 'Host generation stopped by user'
          : `Host generation invalid after retries (${event.reason})`,
        ...(event.reason === 'stopped' ? { stoppedByUser: true } : { nonRetryable: true }),
      });
    });

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
      if (signal.aborted) {
        onAbort();
        return;
      }
    }
  });
}

/**
 * Sends one continuation instruction through the host send box. Returns false
 * when the TT host exposes no usable send path (bare TT without input/send).
 */
export function sendInstructionViaHost(host: IHostGateway, instruction: string): boolean {
  if (typeof host.setSendTextareaValue !== 'function' || typeof host.triggerSend !== 'function') {
    return false;
  }
  const set = host.setSendTextareaValue(instruction);
  if (set === false) return false;
  return host.triggerSend() !== false;
}

/**
 * Arms one bridge turn, sends its instruction via the host, and waits for the
 * host generation outcome. This is the single turn driver runners should use
 * instead of per-turn ad-hoc bridge/listener wiring.
 */
export async function executeHostGenerationTurn(
  host: IHostGateway,
  bridge: ContinuationHostGenerationBridge,
  turn: ContinuationBridgePendingTurn,
  instruction: string,
  signal?: AbortSignal,
): Promise<HostGenerationTurnWaitResult> {
  if (signal?.aborted) {
    return { ok: false, error: 'Continuation turn aborted', nonRetryable: true };
  }
  bridge.armPendingTurn(turn.instruction !== undefined ? turn : { ...turn, instruction });
  if (!sendInstructionViaHost(host, instruction)) {
    bridge.invalidateChat(turn.chatId);
    return { ok: false, error: 'Host input unavailable for continuation turn', nonRetryable: true };
  }
  return waitForPendingTurnOutcome(bridge, turn, signal);
}
