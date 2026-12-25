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
import type { ContinuationMaterialStore } from './material-store';

export const DEFAULT_MAX_TURN_LOGS = 20;
export const DEFAULT_MAX_RETRIES_PER_TURN = 2;

const MAX_SNIPPET_CHARS = 80;

export type ContinuationTurnExecutor = (
  instruction: string,
  signal: AbortSignal,
) => Promise<{ ok: boolean; output?: string; error?: string }>;

export interface ContinuationRunnerOptions {
  readonly aiGateway: IAiGateway;
  readonly materialStore: ContinuationMaterialStore;
  readonly epochGuard?: EpochGuard;
  readonly clock?: Clock;
  readonly logger?: Logger;
  readonly maxRetriesPerTurn?: number;
  readonly maxTurnLogs?: number;
}

export interface RunContinuationSessionOptions {
  readonly session: ContinuationSessionState;
  readonly turnExecutor: ContinuationTurnExecutor;
  readonly signal?: AbortSignal;
  readonly onStateChange?: (state: ContinuationSessionState) => void;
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

function buildTurnInstructionMessages(
  session: ContinuationSessionState,
  stage: StageOutline,
  materialStore: ContinuationMaterialStore,
): AiChatMessage[] {
  const materials = materialStore.list();
  const materialBlock = materials.length > 0
    ? materials
        .map((m) => (m.title.trim() ? `### ${m.title.trim()}\n${m.content.trim()}` : m.content.trim()))
        .filter((s) => s.length > 0)
        .join('\n\n')
    : '';

  const recentLogs = session.turnLogs.slice(-5);
  const historyBlock = recentLogs.length > 0
    ? recentLogs
        .map((log) => {
          const summary = log.generatedSummary ? ` -> ${truncateText(log.generatedSummary, 160)}` : '';
          return `- Turn ${log.turnIndex} (Stage ${log.stageIndex}): ${truncateText(log.instruction, 120)}${summary}`;
        })
        .join('\n')
    : 'None yet.';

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

  return [
    {
      role: 'system',
      content: 'Generate a concise, actionable continuation instruction for the next narrative turn.',
    },
    {
      role: 'user',
      content: userParts.join('\n\n'),
    },
  ];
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
        let instruction: string;
        try {
          const aiResult = await this.aiGateway.complete({
            namespace: `cont-${state.sessionId}`,
            role: 'continuation',
            messages: buildTurnInstructionMessages(state, activeStage, this.materialStore),
            signal: controller.signal,
          });
          instruction = aiResult.content.trim();
        } catch (error) {
          if (hasEpochDrifted()) {
            return stopWith('paused', 'chat_changed');
          }
          if (isImmediateStop() || controller.signal.aborted) {
            return stopWith('paused', 'manual');
          }
          const msg = formatErrorMessage(error);
          this.logger.error(`Continuation ${sessionId} AI instruction failed: ${msg}`);
          return stopWith('failed', 'internal_ai_retry_exhausted', msg);
        }

        if (hasEpochDrifted()) {
          return stopWith('paused', 'chat_changed');
        }

        if (isImmediateStop()) {
          return stopWith('paused', 'manual');
        }

        const totalAttempts = 1 + this.maxRetriesPerTurn;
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
              break;
            }
            lastTurnError = execResult.error ?? 'Turn executor returned ok: false';
          } catch (error) {
            if (hasEpochDrifted()) {
              return stopWith('paused', 'chat_changed');
            }
            if (isImmediateStop() || controller.signal.aborted) {
              return stopWith('paused', 'manual');
            }
            lastTurnError = formatErrorMessage(error);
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
        }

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
