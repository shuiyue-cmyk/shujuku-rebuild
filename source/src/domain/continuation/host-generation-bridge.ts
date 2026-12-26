/**
 * domain/continuation/host-generation-bridge.ts — Bridges smart continuation turns
 * with host `GENERATION_STARTED` / `GENERATION_STOPPED` / `GENERATION_ENDED` events.
 *
 * Designed for direct mounting inside Wave 2's `HostEventRouter`:
 * - `claimsGenerationEnded(context?)`
 * - `onGenerationStarted(context?)`
 * - `onGenerationStopped(context?)`
 * - `onGenerationEnded(options)` (validates `loopTags` & `minGenerationTokens`,
 *   triggers delete-last-message + regenerate retry up to `generationRetryLimit`,
 *   and schedules auto-continue subject to `maxAutomaticStages`).
 *
 * Zero global mutable state, zero `any`, zero `replaceAll`.
 */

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
}

export type ContinuationTurnOutcomeEvent =
  | { readonly action: 'confirmed'; readonly turn: ContinuationBridgePendingTurn; readonly messageIndex?: number }
  | { readonly action: 'retry_scheduled'; readonly turn: ContinuationBridgePendingTurn; readonly reason: 'missing_tags' | 'short_generation' }
  | { readonly action: 'exhausted'; readonly turn: ContinuationBridgePendingTurn; readonly reason: 'missing_tags' | 'short_generation' | 'stopped' };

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
  | { readonly action: 'retry_scheduled'; readonly reason: 'missing_tags' | 'short_generation'; readonly retryCount: number; readonly delayMs: number }
  | { readonly action: 'exhausted'; readonly reason: 'missing_tags' | 'short_generation' | 'stopped'; readonly retryCount: number };

export interface ContinuationHostGenerationBridgeOptions {
  readonly host?: IHostGateway;
  readonly clock?: Clock;
  readonly estimateTokens?: (text: string) => Promise<number> | number;
  readonly onTurnConfirmed?: (turn: ContinuationBridgePendingTurn, messageIndex?: number) => Promise<void> | void;
  readonly onTurnRetry?: (turn: ContinuationBridgePendingTurn, reason: 'missing_tags' | 'short_generation') => Promise<void> | void;
  readonly onTurnExhausted?: (turn: ContinuationBridgePendingTurn, reason: 'missing_tags' | 'short_generation' | 'stopped') => Promise<void> | void;
  readonly onAutoContinue?: (turn: ContinuationBridgePendingTurn) => Promise<void> | void;
  readonly schedule?: (fn: () => void, delayMs: number) => ReturnType<typeof setTimeout>;
  readonly cancelSchedule?: (handle: ReturnType<typeof setTimeout>) => void;
}

interface ActiveClaimState {
  turn: ContinuationBridgePendingTurn;
  generationSeq: number | null;
  started: boolean;
  armedAt: number;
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
    this.onTurnExhausted = options.onTurnExhausted;
    this.onAutoContinue = options.onAutoContinue;
    this.scheduleFn = options.schedule ?? ((fn, delayMs) => setTimeout(fn, delayMs));
    this.cancelScheduleFn = options.cancelSchedule ?? ((handle) => clearTimeout(handle));
  }

  private resolveChatKey(chatId?: string): string {
    return chatId?.trim() || this.host?.getChatId()?.trim() || '__default__';
  }

  armPendingTurn(turn: ContinuationBridgePendingTurn): void {
    const key = this.resolveChatKey(turn.chatId);
    this.claimsByChat.set(key, {
      turn: { ...turn },
      generationSeq: null,
      started: false,
      armedAt: this.clock.now(),
    });
  }

  hasLiveClaim(chatId?: string): boolean {
    return this.claimsByChat.has(this.resolveChatKey(chatId));
  }

  claimsGenerationEnded(context?: ContinuationGenerationEventContext): boolean {
    if (context?.quietLike || context?.dryRun) {
      return false;
    }
    const key = this.resolveChatKey(context?.chatId);
    return this.claimsByChat.has(key);
  }

  onGenerationStarted(context?: ContinuationGenerationEventContext): boolean {
    if (context?.quietLike || context?.dryRun) {
      return false;
    }
    const key = this.resolveChatKey(context?.chatId);
    const claim = this.claimsByChat.get(key);
    if (!claim) {
      return false;
    }
    this.seqCounter += 1;
    claim.generationSeq = context?.generationSeq ?? this.seqCounter;
    claim.started = true;
    return true;
  }

  async onGenerationStopped(context?: ContinuationGenerationEventContext): Promise<ContinuationGenerationEndedOutcome> {
    const key = this.resolveChatKey(context?.chatId);
    const claim = this.claimsByChat.get(key);
    if (!claim) {
      return { action: 'ignored' };
    }
    this.claimsByChat.delete(key);
    this.emitOutcome({ action: 'exhausted', turn: claim.turn, reason: 'stopped' });
    await this.onTurnExhausted?.(claim.turn, 'stopped');
    return { action: 'exhausted', reason: 'stopped', retryCount: claim.turn.retryCount };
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
    const text = options.generatedText !== undefined
      ? options.generatedText
      : await this.readLatestAiTextWithMaterializeRetry(options);

    // 1. Validate loopTags
    if (!validateContinuationLoopTags(text, turn.loopTags)) {
      return this.handleInvalidGeneration(key, claim, 'missing_tags');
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
        return this.handleInvalidGeneration(key, claim, 'short_generation');
      }
    }

    // Valid generation: confirm turn
    this.claimsByChat.delete(key);
    this.emitOutcome({
      action: 'confirmed',
      turn,
      ...(options.messageIndex !== undefined ? { messageIndex: options.messageIndex } : {}),
    });
    await this.onTurnConfirmed?.(turn, options.messageIndex);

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

  private async readLatestAiTextWithMaterializeRetry(
    options: ContinuationGenerationEndedOptions,
  ): Promise<string> {
    const retries = Math.max(0, Math.floor(options.materializeRetries ?? 3));
    const delayMs = Math.max(0, Math.floor(options.materializeDelayMs ?? 100));
    let text = this.readLatestAiText(options.messageIndex);
    for (let attempt = 0; attempt < retries && text.length === 0; attempt += 1) {
      if (delayMs > 0) {
        await new Promise<void>((resolve) => { setTimeout(resolve, delayMs); });
      }
      text = this.readLatestAiText(options.messageIndex);
    }
    return text;
  }

  private readLatestAiText(messageIndex?: number): string {
    const chat = this.host?.getChat();
    if (!Array.isArray(chat) || chat.length === 0) return '';
    if (messageIndex !== undefined && messageIndex >= 0 && messageIndex < chat.length) {
      return String(chat[messageIndex]?.mes ?? '');
    }
    for (let i = chat.length - 1; i >= 0; i -= 1) {
      const msg = chat[i];
      if (msg && !msg.is_user && !msg.is_system) {
        return String(msg.mes ?? '');
      }
    }
    return '';
  }

  private async handleInvalidGeneration(
    key: string,
    claim: ActiveClaimState,
    reason: 'missing_tags' | 'short_generation',
  ): Promise<ContinuationGenerationEndedOutcome> {
    const turn = claim.turn;
    const nextRetry = turn.retryCount + 1;
    if (nextRetry > turn.generationRetryLimit) {
      this.claimsByChat.delete(key);
      this.emitOutcome({ action: 'exhausted', turn, reason });
      await this.onTurnExhausted?.(turn, reason);
      return { action: 'exhausted', reason, retryCount: turn.retryCount };
    }

    const updatedTurn: ContinuationBridgePendingTurn = {
      ...turn,
      retryCount: nextRetry,
    };
    claim.turn = updatedTurn;
    claim.started = false;
    claim.generationSeq = null;
    const delayMs = Math.max(0, Math.round(turn.retryDelaySeconds * 1000));

    this.emitOutcome({ action: 'retry_scheduled', turn: updatedTurn, reason });
    await this.onTurnRetry?.(updatedTurn, reason);

    // Without a host regenerate path the claim would hang forever; fail loud
    // as exhausted instead (a host-less bridge leaves retry to its driver).
    if (this.host && typeof this.host.triggerRegenerate !== 'function') {
      this.claimsByChat.delete(key);
      this.emitOutcome({ action: 'exhausted', turn: updatedTurn, reason });
      await this.onTurnExhausted?.(updatedTurn, reason);
      return { action: 'exhausted', reason, retryCount: updatedTurn.retryCount };
    }

    const runRetry = async (): Promise<boolean> => {
      if (!this.claimsByChat.has(key)) return false;
      if (!this.host) return true;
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

    return { action: 'retry_scheduled', reason, retryCount: nextRetry, delayMs };
  }
}

export interface HostGenerationTurnWaitResult {
  readonly ok: boolean;
  readonly output?: string;
  readonly error?: string;
  /** True when the bridge already exhausted its retry budget — runners must not retry again. */
  readonly nonRetryable?: boolean;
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
      finish({
        ok: false,
        error: event.reason === 'stopped'
          ? 'Host generation stopped by user'
          : `Host generation invalid after retries (${event.reason})`,
        nonRetryable: true,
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
  bridge.armPendingTurn(turn);
  if (!sendInstructionViaHost(host, instruction)) {
    bridge.invalidateChat(turn.chatId);
    return { ok: false, error: 'Host input unavailable for continuation turn', nonRetryable: true };
  }
  return waitForPendingTurnOutcome(bridge, turn, signal);
}
