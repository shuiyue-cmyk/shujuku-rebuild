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
}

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

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Validates that every tag listed in comma-separated `loopTags` appears as a closed block. */
export function validateContinuationLoopTags(text: string, loopTagsCsv: string): boolean {
  const tags = String(loopTagsCsv ?? '')
    .split(/[,，;；\s]+/)
    .map(t => t.trim().replace(/^<\/?|\/?>$/g, ''))
    .filter(Boolean);
  if (tags.length === 0) return true;
  for (const tag of tags) {
    const escaped = escapeRegExp(tag);
    const regex = new RegExp(`<${escaped}(?:\\s[^>]*)?>[\\s\\S]*?</${escaped}\\s*>`, 'i');
    if (!regex.test(text)) {
      return false;
    }
  }
  return true;
}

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
  private seqCounter = 0;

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
      : this.readLatestAiText(options.messageIndex);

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
    await this.onTurnConfirmed?.(turn, options.messageIndex);

    const withinStageCap =
      turn.maxAutomaticStages <= 0 || turn.stageIndex + 1 <= turn.maxAutomaticStages;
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

    await this.onTurnRetry?.(updatedTurn, reason);

    const runRetry = async (): Promise<void> => {
      if (!this.claimsByChat.has(key)) return;
      if (this.host) {
        try {
          await this.host.deleteLastMessage();
        } catch {
          // Host delete failure still proceeds to regenerate attempt if configured
        }
        this.host.triggerRegenerate?.();
      }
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
