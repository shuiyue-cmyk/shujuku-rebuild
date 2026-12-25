/**
 * domain/continuation/continuation-runner.ts — Turn-by-turn continuation runner
 * with EpochGuard chat-switch safety, retry exhaustion handling, rolling turn
 * log compaction, immediate pause, and stop-after-inflight support.
 *
 * Zero global mutable state, zero side-effect imports, zero legacy dependencies.
 */

import { NOOP_LOGGER, SYSTEM_CLOCK, type Clock, type Logger } from '../../core/contracts';
import type { EpochGuard } from '../../core/concurrency';
import type { AiChatMessage, IAiGateway } from '../contracts';
import {
  RESUMABLE_CONTINUATION_STOP_REASONS,
  type ContinuationSessionState,
  type ContinuationStopReason,
  type StageOutline,
} from '../m5-contracts';
import {
  applyContinuationContextRules,
  type ContinuationContextRule,
  type ContinuationMaterialStore,
} from './material-store';

export const DEFAULT_MAX_TURN_LOGS = 20;
export const DEFAULT_MAX_RETRIES_PER_TURN = 2;
export const DEFAULT_INTERNAL_AI_RETRY_LIMIT = 2;

const MAX_SNIPPET_CHARS = 80;

export interface ContinuationTurnExecutorResult {
  readonly ok: boolean;
  readonly output?: string;
  readonly error?: string;
  /**
   * When true the executor (e.g. the host-generation bridge) has already
   * exhausted its own retry budget; the runner must not resend the turn.
   */
  readonly nonRetryable?: boolean;
  /** Alias for `nonRetryable` used by host-bridge executors. */
  readonly exhausted?: boolean;
}

export type ContinuationTurnExecutor = (
  instruction: string,
  signal: AbortSignal,
) => Promise<ContinuationTurnExecutorResult>;

export interface ContinuationFinalReviewConfig {
  readonly enabled?: boolean;
  readonly reviseLimit?: number;
}

export interface ContinuationWorkflowConfig {
  readonly autoFixEnabled?: boolean;
  readonly autoFixMaxAttempts?: number;
  readonly reviseLimit?: number;
}

export interface ContinuationRunnerOptions {
  readonly aiGateway: IAiGateway;
  readonly materialStore: ContinuationMaterialStore;
  readonly epochGuard?: EpochGuard;
  readonly clock?: Clock;
  readonly logger?: Logger;
  readonly maxRetriesPerTurn?: number;
  readonly maxTurnLogs?: number;
  readonly internalAiRetryLimit?: number;
  /** Per-agent prompt texts keyed by agent role (`main`, `instructionComposer`, `reviewer`, `finalReviewer`). */
  readonly agentPrompts?: Readonly<Record<string, string>>;
  readonly finalReview?: ContinuationFinalReviewConfig;
  readonly workflow?: ContinuationWorkflowConfig;
  readonly historyTokenBudget?: number;
  readonly maxConsecutivePressureTurns?: number;
  readonly contextExtractRules?: readonly ContinuationContextRule[];
  readonly contextExcludeRules?: readonly ContinuationContextRule[];
  /**
   * Optional web-research provider (host-injected fetch/search). Only called
   * when a run explicitly enables web research through the TT channel guard.
   */
  readonly webResearchProvider?: (query: string) => Promise<string>;
}

export interface RunContinuationSessionOptions {
  readonly session: ContinuationSessionState;
  readonly turnExecutor: ContinuationTurnExecutor;
  readonly signal?: AbortSignal;
  readonly onStateChange?: (state: ContinuationSessionState) => void;
  /** Per-run overrides (fresh settings snapshot); fall back to constructor options. */
  readonly maxRetriesPerTurn?: number;
  readonly internalAiRetryLimit?: number;
  readonly agentPrompts?: Readonly<Record<string, string>>;
  readonly finalReview?: ContinuationFinalReviewConfig;
  readonly workflow?: ContinuationWorkflowConfig;
  readonly historyTokenBudget?: number;
  readonly maxConsecutivePressureTurns?: number;
  readonly maxAutomaticStages?: number;
  readonly contextExtractRules?: readonly ContinuationContextRule[];
  readonly contextExcludeRules?: readonly ContinuationContextRule[];
  /** True only when the TT web-research guard passed for this run. */
  readonly webResearchEnabled?: boolean;
}

type StopMode = 'none' | 'immediate' | 'after_inflight';

interface ActiveRunControl {
  readonly controller: AbortController;
  stopMode: StopMode;
}

function truncateText(text: string, maxChars: number): string {
  const normalized = text.replace(/\s+/g, ' ').trim();
  if (normalized.length <= maxChars) {
    return normalized;
  }
  if (maxChars <= 3) {
    return normalized.slice(0, Math.max(0, maxChars));
  }
  return `${normalized.slice(0, maxChars - 3)}...`;
}

function updateOutlineStatus(
  outlines: readonly StageOutline[],
  stageIndex: number,
  status: StageOutline['status'],
): readonly StageOutline[] {
  return outlines.map((outline, idx) =>
    idx === stageIndex ? { ...outline, status } : outline,
  );
}

/**
 * Compacts older turn logs into a bounded rolling window while keeping the most
 * recent turns verbatim.
 */
export function compactTurnHistory(
  turnLogs: ContinuationSessionState['turnLogs'],
  maxEntries: number = DEFAULT_MAX_TURN_LOGS,
): ContinuationSessionState['turnLogs'] {
  const limit = Math.max(1, Math.floor(maxEntries));
  if (turnLogs.length <= limit) {
    return turnLogs.slice();
  }

  if (limit === 1) {
    const latest = turnLogs[turnLogs.length - 1];
    return latest ? [latest] : [];
  }

  const keepRecentCount = limit - 1;
  const splitIndex = turnLogs.length - keepRecentCount;
  const older = turnLogs.slice(0, splitIndex);
  const recent = turnLogs.slice(splitIndex);

  const first = older[0]!;
  const last = older[older.length - 1]!;
  const snippets = older
    .map((entry) => {
      const text = entry.generatedSummary ?? entry.instruction;
      return `#${entry.turnIndex}: ${truncateText(text, MAX_SNIPPET_CHARS)}`;
    })
    .join(' | ');

  const summaryEntry: ContinuationSessionState['turnLogs'][number] = {
    turnIndex: first.turnIndex,
    stageIndex: first.stageIndex,
    instruction: `[Compacted ${older.length} turns: ${first.turnIndex}-${last.turnIndex}]`,
    generatedSummary: snippets,
    timestamp: last.timestamp,
  };

  return [summaryEntry, ...recent];
}

/**
 * Returns `true` when a continuation session can safely be resumed.
 * Completed and abandoned sessions are never resumable. Sessions with an
 * explicit `stopReason` must be in `RESUMABLE_CONTINUATION_STOP_REASONS`.
 */
export function isResumableSession(session: ContinuationSessionState): boolean {
  if (
    session.status === 'completed' ||
    session.status === 'abandoned' ||
    session.status === 'running' ||
    session.status === 'stopping_after_inflight'
  ) {
    return false;
  }

  if (session.stopReason !== undefined) {
    return RESUMABLE_CONTINUATION_STOP_REASONS.has(session.stopReason);
  }

  return session.status === 'paused';
}

const DEFAULT_INSTRUCTION_SYSTEM_PROMPT = [
  '你是智能续写的指令生成器（instructionComposer，又称 writer）。',
  '请基于当前阶段目标、节拍与本地资料，为下一轮正文生成一条简洁、可直接发送给宿主生成的续写指令。',
  '指令应明确本轮要推进的剧情节拍、人物动作与收尾画面，不要复述大纲，不要输出正文，不要输出标签外解释。',
].join('\n');

interface TurnInstructionBuildOptions {
  readonly agentPrompts?: Readonly<Record<string, string>>;
  readonly historyTokenBudget?: number;
  readonly contextExtractRules?: readonly ContinuationContextRule[];
  readonly contextExcludeRules?: readonly ContinuationContextRule[];
  readonly webResearchText?: string;
}

function buildTurnInstructionMessages(
  session: ContinuationSessionState,
  stage: StageOutline,
  materialStore: ContinuationMaterialStore,
  buildOptions: TurnInstructionBuildOptions = {},
): AiChatMessage[] {
  const materials = materialStore.list(undefined, session.chatId ?? undefined);
  let materialBlock = materials.length > 0
    ? materials
        .map((m) => (m.title.trim() ? `### ${m.title.trim()}\n${m.content.trim()}` : m.content.trim()))
        .filter((s) => s.length > 0)
        .join('\n\n')
    : '';
  if (materialBlock.length > 0 && ((buildOptions.contextExtractRules?.length ?? 0) > 0 || (buildOptions.contextExcludeRules?.length ?? 0) > 0)) {
    materialBlock = applyContinuationContextRules(
      materialBlock,
      buildOptions.contextExtractRules ?? [],
      buildOptions.contextExcludeRules ?? [],
    ).trim();
  }

  // History limited by token budget (approximated as chars/4, newest first).
  const budgetChars = buildOptions.historyTokenBudget !== undefined && buildOptions.historyTokenBudget > 0
    ? Math.floor(buildOptions.historyTokenBudget) * 4
    : Number.POSITIVE_INFINITY;
  const recentLogs: string[] = [];
  let usedChars = 0;
  for (let i = session.turnLogs.length - 1; i >= 0 && recentLogs.length < 5; i -= 1) {
    const log = session.turnLogs[i]!;
    const summary = log.generatedSummary ? ` -> ${truncateText(log.generatedSummary, 160)}` : '';
    const line = `- Turn ${log.turnIndex} (Stage ${log.stageIndex}): ${truncateText(log.instruction, 120)}${summary}`;
    if (usedChars + line.length > budgetChars && recentLogs.length > 0) break;
    usedChars += line.length;
    recentLogs.unshift(line);
  }
  const historyBlock = recentLogs.length > 0 ? recentLogs.join('\n') : 'None yet.';

  const userParts: string[] = [
    `Stage ${stage.stageIndex}: ${stage.title}`,
    `Goal: ${stage.goal}`,
    `Beats:\n${stage.beats.map((b, i) => `${i + 1}. ${b}`).join('\n')}`,
    `Turn in stage: ${session.currentTurnInStage + 1} / ${stage.targetTurns}`,
    `Recent history:\n${historyBlock}`,
  ];
  if (materialBlock.length > 0) {
    userParts.push(`Materials:\n${materialBlock}`);
  }
  if (buildOptions.webResearchText && buildOptions.webResearchText.trim().length > 0) {
    userParts.push(`Web research:\n${buildOptions.webResearchText.trim()}`);
  }

  const composerPrompt = buildOptions.agentPrompts?.['instructionComposer']?.trim()
    || buildOptions.agentPrompts?.['main']?.trim()
    || DEFAULT_INSTRUCTION_SYSTEM_PROMPT;

  return [
    {
      role: 'system',
      content: composerPrompt,
    },
    {
      role: 'user',
      content: userParts.join('\n\n'),
    },
  ];
}

/** Parses a reviewer/final-reviewer verdict: `APPROVE`, `REVISE: <text>`, or unknown. */
export function parseReviewVerdict(content: string): { verdict: 'approve' | 'revise' | 'unknown'; revised?: string } {
  const trimmed = String(content ?? '').trim();
  if (/^approve\b/i.test(trimmed) || trimmed === '通过') return { verdict: 'approve' };
  const reviseMatch = /^revise\s*[:：]\s*([\s\S]+)$/i.exec(trimmed);
  if (reviseMatch && reviseMatch[1]?.trim()) return { verdict: 'revise', revised: reviseMatch[1].trim() };
  return { verdict: 'unknown' };
}

function formatErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

/**
 * Stateful runner coordinating active continuation session loops.
 */
export class ContinuationRunner {
  private readonly aiGateway: IAiGateway;
  private readonly materialStore: ContinuationMaterialStore;
  private readonly epochGuard: EpochGuard | undefined;
  private readonly clock: Clock;
  private readonly logger: Logger;
  private readonly maxRetriesPerTurn: number;
  private readonly maxTurnLogs: number;
  private readonly internalAiRetryLimit: number;
  private readonly agentPrompts: Readonly<Record<string, string>>;
  private readonly finalReview: ContinuationFinalReviewConfig;
  private readonly workflow: ContinuationWorkflowConfig;
  private readonly historyTokenBudget: number;
  private readonly maxConsecutivePressureTurns: number;
  private readonly contextExtractRules: readonly ContinuationContextRule[];
  private readonly contextExcludeRules: readonly ContinuationContextRule[];
  private readonly webResearchProvider: ((query: string) => Promise<string>) | undefined;
  private readonly activeRuns = new Map<string, ActiveRunControl>();

  constructor(options: ContinuationRunnerOptions) {
    this.aiGateway = options.aiGateway;
    this.materialStore = options.materialStore;
    this.epochGuard = options.epochGuard;
    this.clock = options.clock ?? SYSTEM_CLOCK;
    this.logger = options.logger ?? NOOP_LOGGER;
    this.maxRetriesPerTurn = Math.max(
      0,
      Math.floor(options.maxRetriesPerTurn ?? DEFAULT_MAX_RETRIES_PER_TURN),
    );
    this.maxTurnLogs = Math.max(1, Math.floor(options.maxTurnLogs ?? DEFAULT_MAX_TURN_LOGS));
    this.internalAiRetryLimit = Math.max(
      0,
      Math.floor(options.internalAiRetryLimit ?? DEFAULT_INTERNAL_AI_RETRY_LIMIT),
    );
    this.agentPrompts = options.agentPrompts ?? {};
    this.finalReview = options.finalReview ?? {};
    this.workflow = options.workflow ?? {};
    this.historyTokenBudget = Math.max(0, Math.floor(options.historyTokenBudget ?? 0));
    this.maxConsecutivePressureTurns = Math.max(0, Math.floor(options.maxConsecutivePressureTurns ?? 0));
    this.contextExtractRules = options.contextExtractRules ?? [];
    this.contextExcludeRules = options.contextExcludeRules ?? [];
    this.webResearchProvider = options.webResearchProvider;
  }

  isRunning(sessionId: string): boolean {
    return this.activeRuns.has(sessionId);
  }

  pause(sessionId: string): boolean {
    const control = this.activeRuns.get(sessionId);
    if (!control) {
      return false;
    }
    control.stopMode = 'immediate';
    control.controller.abort(new Error('Continuation paused manually'));
    return true;
  }

  stopAfterInflight(sessionId: string): boolean {
    const control = this.activeRuns.get(sessionId);
    if (!control) {
      return false;
    }
    if (control.stopMode === 'none') {
      control.stopMode = 'after_inflight';
    }
    return true;
  }

  abortAll(): void {
    for (const control of this.activeRuns.values()) {
      control.stopMode = 'immediate';
      control.controller.abort(new Error('Continuation runner disposed'));
    }
    this.activeRuns.clear();
  }

  async run(options: RunContinuationSessionOptions): Promise<ContinuationSessionState> {
    const { turnExecutor, signal: externalSignal, onStateChange } = options;
    let state = options.session;
    const sessionId = state.sessionId;

    if (this.activeRuns.has(sessionId)) {
      throw new Error(`Continuation session "${sessionId}" is already running`);
    }

    const emitState = (next: ContinuationSessionState): ContinuationSessionState => {
      state = next;
      onStateChange?.(next);
      return next;
    };

    const stopWith = (
      status: ContinuationSessionState['status'],
      stopReason: ContinuationStopReason,
      lastError?: string,
    ): ContinuationSessionState => {
      const next: ContinuationSessionState = {
        sessionId: state.sessionId,
        chatId: state.chatId,
        status,
        stopReason,
        currentStageIndex: state.currentStageIndex,
        currentTurnInStage: state.currentTurnInStage,
        totalTurnsCompleted: state.totalTurnsCompleted,
        maxStages: state.maxStages,
        maxDurationMs: state.maxDurationMs,
        startedAt: state.startedAt,
        outlines: state.outlines,
        turnLogs: state.turnLogs,
        ...(lastError !== undefined ? { lastError } : {}),
      };
      return emitState(next);
    };

    if (externalSignal?.aborted) {
      return stopWith('paused', 'manual');
    }

    const controller = new AbortController();
    const control: ActiveRunControl = {
      controller,
      stopMode: 'none',
    };
    this.activeRuns.set(sessionId, control);

    const onExternalAbort = (): void => {
      control.stopMode = 'immediate';
      controller.abort(externalSignal?.reason ?? new Error('Continuation aborted'));
    };
    if (externalSignal) {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }

    const getStopMode = (): StopMode => control.stopMode;
    const isImmediateStop = (): boolean => getStopMode() === 'immediate' || Boolean(externalSignal?.aborted);
    const isAnyStopRequested = (): boolean => getStopMode() !== 'none' || Boolean(externalSignal?.aborted);

    const startEpoch = this.epochGuard ? this.epochGuard.current() : undefined;
    const hasEpochDrifted = (): boolean =>
      this.epochGuard !== undefined &&
      startEpoch !== undefined &&
      !this.epochGuard.isCurrent(startEpoch);

    // Per-run settings snapshot (fresh per startOrResume call).
    const runMaxRetries = Math.max(0, Math.floor(options.maxRetriesPerTurn ?? this.maxRetriesPerTurn));
    const runInternalRetries = Math.max(0, Math.floor(options.internalAiRetryLimit ?? this.internalAiRetryLimit));
    const runAgentPrompts = options.agentPrompts ?? this.agentPrompts;
    const runFinalReview = options.finalReview ?? this.finalReview;
    const runWorkflow = { ...this.workflow, ...(options.workflow ?? {}) };
    const runHistoryBudget = options.historyTokenBudget ?? this.historyTokenBudget;
    const runPressureLimit = Math.max(0, Math.floor(options.maxConsecutivePressureTurns ?? this.maxConsecutivePressureTurns));
    const runMaxAutomaticStages = options.maxAutomaticStages !== undefined
      ? Math.max(0, Math.floor(options.maxAutomaticStages))
      : 0;
    let stagesCompletedThisRun = 0;
    let consecutivePressureTurns = 0;
    let webResearchText: string | undefined;
    let webResearchFetched = false;

    try {
      const startedAt = state.startedAt ?? this.clock.now();
      emitState({
        sessionId: state.sessionId,
        chatId: state.chatId,
        status: 'running',
        currentStageIndex: state.currentStageIndex,
        currentTurnInStage: state.currentTurnInStage,
        totalTurnsCompleted: state.totalTurnsCompleted,
        maxStages: state.maxStages,
        maxDurationMs: state.maxDurationMs,
        startedAt,
        outlines: state.outlines,
        turnLogs: state.turnLogs,
      });

      while (true) {
        if (hasEpochDrifted()) {
          this.logger.warn(`Continuation ${sessionId} halted: chat epoch changed`);
          return stopWith('paused', 'chat_changed');
        }

        if (isAnyStopRequested()) {
          return stopWith('paused', 'manual');
        }

        if (state.currentStageIndex >= state.outlines.length) {
          return stopWith('completed', 'completed');
        }

        if (state.maxStages > 0 && state.currentStageIndex >= state.maxStages) {
          return stopWith('paused', 'stage_limit_reached');
        }

        // Automatic-stage cap is per-run, not a total-stage cap: reaching it
        // pauses for user confirmation; approving/continuing starts a new run.
        if (
          runMaxAutomaticStages > 0 &&
          stagesCompletedThisRun >= runMaxAutomaticStages &&
          state.currentStageIndex < state.outlines.length
        ) {
          return stopWith('paused', 'stage_limit_reached');
        }

        if (state.maxDurationMs > 0 && state.startedAt !== null) {
          const elapsed = this.clock.now() - state.startedAt;
          if (elapsed >= state.maxDurationMs) {
            return stopWith('paused', 'duration_reached');
          }
        }

        const currentStage = state.outlines[state.currentStageIndex];
        if (!currentStage) {
          return stopWith('paused', 'state_invalid', 'Current stage outline is missing');
        }

        if (state.currentTurnInStage >= currentStage.targetTurns) {
          const completedOutlines = updateOutlineStatus(
            state.outlines,
            state.currentStageIndex,
            'completed',
          );
          emitState({
            ...state,
            outlines: completedOutlines,
            currentStageIndex: state.currentStageIndex + 1,
            currentTurnInStage: 0,
          });
          continue;
        }

        if (currentStage.status !== 'running') {
          emitState({
            ...state,
            outlines: updateOutlineStatus(state.outlines, state.currentStageIndex, 'running'),
          });
        }

        const activeStage = state.outlines[state.currentStageIndex]!;

        // Web research runs at most once per run, and only through the TT
        // channel guard (`webResearchEnabled` is set by the domain solely
        // when SearXNG-with-URL is the configured channel).
        if (!webResearchFetched && options.webResearchEnabled === true && this.webResearchProvider) {
          webResearchFetched = true;
          try {
            const query = state.outlines.map((o) => o.title).filter(Boolean).join(' ');
            webResearchText = await this.webResearchProvider(query);
          } catch (error) {
            this.logger.warn(`Continuation ${sessionId} web research failed (continuing without it): ${formatErrorMessage(error)}`);
            webResearchText = undefined;
          }
        }

        let instruction = '';
        let pressureThisTurn = false;
        {
          const totalAiAttempts = 1 + runInternalRetries;
          let lastAiError = '';
          let generated = false;
          for (let aiAttempt = 1; aiAttempt <= totalAiAttempts; aiAttempt += 1) {
            try {
              const aiResult = await this.aiGateway.complete({
                namespace: `cont-${state.sessionId}`,
                role: 'continuation',
                messages: buildTurnInstructionMessages(state, activeStage, this.materialStore, {
                  agentPrompts: runAgentPrompts,
                  historyTokenBudget: runHistoryBudget,
                  contextExtractRules: options.contextExtractRules ?? this.contextExtractRules,
                  contextExcludeRules: options.contextExcludeRules ?? this.contextExcludeRules,
                  webResearchText,
                }),
                signal: controller.signal,
              });
              instruction = aiResult.content.trim();
              generated = instruction.length > 0;
              if (aiAttempt > 1) pressureThisTurn = true;
              break;
            } catch (error) {
              if (hasEpochDrifted()) {
                return stopWith('paused', 'chat_changed');
              }
              if (isImmediateStop() || controller.signal.aborted) {
                return stopWith('paused', 'manual');
              }
              lastAiError = formatErrorMessage(error);
              pressureThisTurn = true;
              this.logger.warn(
                `Continuation ${sessionId} AI instruction attempt ${aiAttempt}/${totalAiAttempts} failed: ${lastAiError}`,
              );
            }
          }
          if (!generated) {
            this.logger.error(`Continuation ${sessionId} AI instruction failed: ${lastAiError}`);
            return stopWith('failed', 'internal_ai_retry_exhausted', lastAiError || 'Internal AI returned an empty instruction');
          }
        }

        // Reviewer pass (only when a reviewer prompt is configured; unknown
        // verdicts keep the draft, `REVISE:` replaces it — the fixer step).
        const reviewerPrompt = runAgentPrompts['reviewer']?.trim();
        if (reviewerPrompt && runWorkflow.autoFixEnabled !== false) {
          const fixAttempts = Math.max(0, Math.floor(runWorkflow.autoFixMaxAttempts ?? runWorkflow.reviseLimit ?? 2));
          for (let fixRound = 0; fixRound < fixAttempts; fixRound += 1) {
            try {
              const review = await this.aiGateway.complete({
                namespace: `cont-${state.sessionId}`,
                role: 'continuation',
                messages: [
                  { role: 'system', content: reviewerPrompt },
                  { role: 'user', content: `请审查下一轮续写指令；通过请只回复 APPROVE，需要修正请回复 REVISE: <修正后的指令>。\n\n阶段目标：${activeStage.goal}\n待审指令：${instruction}` },
                ],
                signal: controller.signal,
              });
              const verdict = parseReviewVerdict(review.content);
              if (verdict.verdict === 'revise' && verdict.revised) {
                instruction = verdict.revised;
                pressureThisTurn = true;
                continue;
              }
              break;
            } catch {
              break; // Review failure is non-fatal: keep the draft instruction.
            }
          }
        }

        // Pre-send final review gate.
        if (runFinalReview.enabled === true) {
          const finalPrompt = runAgentPrompts['finalReviewer']?.trim()
            || '你是发送前终审器。只回复 APPROVE 或 REVISE: <修正后的指令>。';
          const reviseLimit = Math.max(0, Math.floor(runFinalReview.reviseLimit ?? runWorkflow.reviseLimit ?? 2));
          for (let reviseRound = 0; reviseRound < reviseLimit; reviseRound += 1) {
            try {
              const review = await this.aiGateway.complete({
                namespace: `cont-${state.sessionId}`,
                role: 'continuation',
                messages: [
                  { role: 'system', content: finalPrompt },
                  { role: 'user', content: `待终审指令：${instruction}` },
                ],
                signal: controller.signal,
              });
              const verdict = parseReviewVerdict(review.content);
              if (verdict.verdict === 'revise' && verdict.revised) {
                instruction = verdict.revised;
                pressureThisTurn = true;
                continue;
              }
              break;
            } catch {
              break;
            }
          }
        }

        if (hasEpochDrifted()) {
          return stopWith('paused', 'chat_changed');
        }

        if (isImmediateStop()) {
          return stopWith('paused', 'manual');
        }

        const totalAttempts = 1 + runMaxRetries;
        let turnSucceeded = false;
        let turnOutput: string | undefined;
        let lastTurnError = 'Turn execution failed';

        for (let attempt = 1; attempt <= totalAttempts; attempt += 1) {
          if (hasEpochDrifted()) {
            return stopWith('paused', 'chat_changed');
          }
          if (isImmediateStop()) {
            return stopWith('paused', 'manual');
          }

          try {
            const execResult = await turnExecutor(instruction, controller.signal);
            if (hasEpochDrifted()) {
              return stopWith('paused', 'chat_changed');
            }
            if (isImmediateStop()) {
              return stopWith('paused', 'manual');
            }

            if (execResult.ok) {
              turnSucceeded = true;
              turnOutput = execResult.output;
              if (attempt > 1) pressureThisTurn = true;
              break;
            }
            lastTurnError = execResult.error ?? 'Turn executor returned ok: false';
            if (execResult.nonRetryable === true || execResult.exhausted === true) {
              // Bridge/host already spent its retry budget; never resend here.
              break;
            }
            if (attempt > 1 || attempt < totalAttempts) pressureThisTurn = true;
          } catch (error) {
            if (hasEpochDrifted()) {
              return stopWith('paused', 'chat_changed');
            }
            if (isImmediateStop() || controller.signal.aborted) {
              return stopWith('paused', 'manual');
            }
            lastTurnError = formatErrorMessage(error);
            pressureThisTurn = true;
          }

          this.logger.warn(
            `Continuation ${sessionId} turn attempt ${attempt}/${totalAttempts} failed: ${lastTurnError}`,
          );
        }

        if (!turnSucceeded) {
          return stopWith('paused', 'generation_retry_exhausted', lastTurnError);
        }

        const nextTotalTurns = state.totalTurnsCompleted + 1;
        const nextTurnInStage = state.currentTurnInStage + 1;
        const newLogEntry: ContinuationSessionState['turnLogs'][number] = {
          turnIndex: nextTotalTurns,
          stageIndex: state.currentStageIndex,
          instruction,
          ...(turnOutput !== undefined ? { generatedSummary: turnOutput } : {}),
          timestamp: this.clock.now(),
        };
        const compactedLogs = compactTurnHistory(
          [...state.turnLogs, newLogEntry],
          this.maxTurnLogs,
        );

        let nextOutlines = state.outlines;
        let nextStageIndex = state.currentStageIndex;
        let resolvedTurnInStage = nextTurnInStage;

        if (nextTurnInStage >= activeStage.targetTurns) {
          nextOutlines = updateOutlineStatus(state.outlines, state.currentStageIndex, 'completed');
          nextStageIndex = state.currentStageIndex + 1;
          resolvedTurnInStage = 0;
          stagesCompletedThisRun += 1;
        }

        consecutivePressureTurns = pressureThisTurn ? consecutivePressureTurns + 1 : 0;

        state = {
          sessionId: state.sessionId,
          chatId: state.chatId,
          status: getStopMode() === 'after_inflight' ? 'stopping_after_inflight' : 'running',
          currentStageIndex: nextStageIndex,
          currentTurnInStage: resolvedTurnInStage,
          totalTurnsCompleted: nextTotalTurns,
          maxStages: state.maxStages,
          maxDurationMs: state.maxDurationMs,
          startedAt: state.startedAt,
          outlines: nextOutlines,
          turnLogs: compactedLogs,
        };

        if (nextStageIndex >= nextOutlines.length) {
          return stopWith('completed', 'completed');
        }

        if (isAnyStopRequested()) {
          return stopWith('paused', 'manual');
        }

        if (runPressureLimit > 0 && consecutivePressureTurns >= runPressureLimit) {
          return stopWith(
            'paused',
            'manual',
            `Consecutive pressure turns (${consecutivePressureTurns}) reached the configured limit (${runPressureLimit}); paused for review`,
          );
        }

        emitState(state);
      }
    } finally {
      if (externalSignal) {
        externalSignal.removeEventListener('abort', onExternalAbort);
      }
      if (this.activeRuns.get(sessionId) === control) {
        this.activeRuns.delete(sessionId);
      }
    }
  }
}
