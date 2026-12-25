/**
 * domain/continuation/continuation-domain.ts — Smart Continuation domain service
 * implementing `IContinuationDomain`.
 *
 * Manages session lifecycle, materials, outline planning/approval, execution,
 * pausing, graceful stop-after-inflight, resumption, and disposal with zero
 * global mutable state.
 */

import { NOOP_LOGGER, SYSTEM_CLOCK, type Clock, type Logger } from '../../core/contracts';
import type { EpochGuard } from '../../core/concurrency';
import type { IAiGateway } from '../contracts';
import {
  RESUMABLE_CONTINUATION_STOP_REASONS,
  type ContinuationMaterial,
  type ContinuationSessionState,
  type IContinuationDomain,
  type StageOutline,
} from '../m5-contracts';
import {
  ContinuationRunner,
  DEFAULT_MAX_RETRIES_PER_TURN,
  DEFAULT_MAX_TURN_LOGS,
  isResumableSession,
  type ContinuationTurnExecutor,
} from './continuation-runner';
import { ContinuationMaterialStore } from './material-store';
import { OutlineValidationError, planContinuationStageOutline } from './outline-planner';

export const DEFAULT_MAX_CONTINUATION_STAGES = 10;
export const DEFAULT_MAX_CONTINUATION_DURATION_MS = 30 * 60 * 1000;

export interface ContinuationDomainOptions {
  readonly aiGateway: IAiGateway;
  readonly epochGuard?: EpochGuard;
  readonly clock?: Clock;
  readonly logger?: Logger;
  readonly maxRetriesPerTurn?: number;
  readonly maxTurnLogs?: number;
  readonly defaultMaxStages?: number;
  readonly defaultMaxDurationMs?: number;
}

function cloneOutline(outline: StageOutline): StageOutline {
  return {
    stageIndex: outline.stageIndex,
    title: outline.title,
    goal: outline.goal,
    beats: outline.beats.slice(),
    targetTurns: outline.targetTurns,
    status: outline.status,
  };
}

function cloneSession(session: ContinuationSessionState): ContinuationSessionState {
  const cloned: ContinuationSessionState = {
    sessionId: session.sessionId,
    chatId: session.chatId,
    status: session.status,
    ...(session.stopReason !== undefined ? { stopReason: session.stopReason } : {}),
    currentStageIndex: session.currentStageIndex,
    currentTurnInStage: session.currentTurnInStage,
    totalTurnsCompleted: session.totalTurnsCompleted,
    maxStages: session.maxStages,
    maxDurationMs: session.maxDurationMs,
    startedAt: session.startedAt,
    outlines: session.outlines.map(cloneOutline),
    turnLogs: session.turnLogs.map((entry) => ({
      turnIndex: entry.turnIndex,
      stageIndex: entry.stageIndex,
      instruction: entry.instruction,
      ...(entry.generatedSummary !== undefined ? { generatedSummary: entry.generatedSummary } : {}),
      timestamp: entry.timestamp,
    })),
    ...(session.lastError !== undefined ? { lastError: session.lastError } : {}),
  };
  return cloned;
}

export class ContinuationDomainService implements IContinuationDomain {
  private readonly aiGateway: IAiGateway;
  private readonly clock: Clock;
  private readonly logger: Logger;
  private readonly defaultMaxStages: number;
  private readonly defaultMaxDurationMs: number;
  private readonly materialStore = new ContinuationMaterialStore();
  private readonly runner: ContinuationRunner;
  private readonly sessions = new Map<string, ContinuationSessionState>();
  private sessionSeq = 0;
  private clearGeneration = 0;

  constructor(options: ContinuationDomainOptions) {
    this.aiGateway = options.aiGateway;
    this.clock = options.clock ?? SYSTEM_CLOCK;
    this.logger = options.logger ?? NOOP_LOGGER;
    this.defaultMaxStages = Math.max(
      1,
      Math.floor(options.defaultMaxStages ?? DEFAULT_MAX_CONTINUATION_STAGES),
    );
    this.defaultMaxDurationMs = Math.max(
      0,
      Math.floor(options.defaultMaxDurationMs ?? DEFAULT_MAX_CONTINUATION_DURATION_MS),
    );

    this.runner = new ContinuationRunner({
      aiGateway: this.aiGateway,
      materialStore: this.materialStore,
      ...(options.epochGuard !== undefined ? { epochGuard: options.epochGuard } : {}),
      clock: this.clock,
      logger: this.logger,
      maxRetriesPerTurn: options.maxRetriesPerTurn ?? DEFAULT_MAX_RETRIES_PER_TURN,
      maxTurnLogs: options.maxTurnLogs ?? DEFAULT_MAX_TURN_LOGS,
    });
  }

  getMaterialStore(): ContinuationMaterialStore {
    return this.materialStore;
  }

  getSession(sessionId: string): ContinuationSessionState | null {
    const session = this.sessions.get(sessionId);
    return session ? cloneSession(session) : null;
  }

  listSessions(): readonly ContinuationSessionState[] {
    const result: ContinuationSessionState[] = [];
    for (const session of this.sessions.values()) {
      result.push(cloneSession(session));
    }
    return result;
  }

  createSession(options: {
    chatId?: string | null;
    maxStages?: number;
    maxDurationMs?: number;
    seedOutlines?: readonly StageOutline[];
  }): ContinuationSessionState {
    this.sessionSeq += 1;
    const sessionId = `cont_${this.clock.now().toString(36)}_${this.sessionSeq}`;
    const seedOutlines = options.seedOutlines ? options.seedOutlines.map(cloneOutline) : [];

    const session: ContinuationSessionState = {
      sessionId,
      chatId: options.chatId ?? null,
      status: seedOutlines.length > 0 ? 'awaiting_outline_review' : 'drafting',
      currentStageIndex: 0,
      currentTurnInStage: 0,
      totalTurnsCompleted: 0,
      maxStages: options.maxStages ?? this.defaultMaxStages,
      maxDurationMs: options.maxDurationMs ?? this.defaultMaxDurationMs,
      startedAt: null,
      outlines: seedOutlines,
      turnLogs: [],
    };

    this.sessions.set(sessionId, session);
    return cloneSession(session);
  }

  upsertMaterial(material: ContinuationMaterial): void {
    this.materialStore.upsert(material);
  }

  listMaterials(moduleKey?: string): readonly ContinuationMaterial[] {
    return this.materialStore.list(moduleKey);
  }

  async planStageOutline(
    sessionId: string,
    prompt: string,
    signal?: AbortSignal,
  ): Promise<StageOutline> {
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new Error(`Continuation session "${sessionId}" not found`);
    }

    const stageIndex = session.outlines.length;
    const materials = this.materialStore.list();
    const materialsText = materials.length > 0
      ? materials
          .map((m) => (m.title.trim() ? `### ${m.title.trim()}\n${m.content.trim()}` : m.content.trim()))
          .filter((entry) => entry.length > 0)
          .join('\n\n')
      : undefined;

    try {
      const outline = await planContinuationStageOutline({
        sessionId,
        stageIndex,
        prompt,
        ...(materialsText !== undefined ? { materialsText } : {}),
        aiGateway: this.aiGateway,
        ...(signal !== undefined ? { signal } : {}),
      });

      const current = this.sessions.get(sessionId);
      if (current) {
        const nextStatus = current.status === 'running' || current.status === 'stopping_after_inflight'
          ? current.status
          : 'awaiting_outline_review';
        this.sessions.set(sessionId, {
          ...current,
          status: nextStatus,
          outlines: [...current.outlines, cloneOutline(outline)],
        });
      }

      return cloneOutline(outline);
    } catch (error) {
      if (error instanceof OutlineValidationError) {
        const current = this.sessions.get(sessionId);
        if (current) {
          this.sessions.set(sessionId, {
            ...current,
            stopReason: 'outline_validation_failed',
            lastError: error.message,
          });
        }
      }
      throw error;
    }
  }

  updateStageOutline(sessionId: string, outline: StageOutline): ContinuationSessionState {
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new Error(`Continuation session "${sessionId}" not found`);
    }

    const cloned = cloneOutline(outline);
    const existingIndex = session.outlines.findIndex(item => item.stageIndex === cloned.stageIndex);
    let nextOutlines: StageOutline[];

    if (existingIndex >= 0) {
      nextOutlines = session.outlines.map((item, idx) =>
        idx === existingIndex ? cloned : cloneOutline(item),
      );
    } else if (session.currentStageIndex >= 0 && session.currentStageIndex < session.outlines.length) {
      const targetStageIndex = session.outlines[session.currentStageIndex]!.stageIndex;
      nextOutlines = session.outlines.map((item, idx) =>
        idx === session.currentStageIndex
          ? { ...cloned, stageIndex: targetStageIndex }
          : cloneOutline(item),
      );
    } else {
      nextOutlines = [
        ...session.outlines.map(cloneOutline),
        { ...cloned, stageIndex: session.outlines.length },
      ];
    }

    const updated: ContinuationSessionState = {
      ...session,
      outlines: nextOutlines,
    };
    this.sessions.set(sessionId, updated);
    return cloneSession(updated);
  }

  approveOutline(sessionId: string): ContinuationSessionState {
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new Error(`Continuation session "${sessionId}" not found`);
    }
    if (session.outlines.length === 0) {
      throw new Error(`Continuation session "${sessionId}" has no outlines to approve`);
    }

    const updated: ContinuationSessionState = {
      sessionId: session.sessionId,
      chatId: session.chatId,
      status: 'paused',
      currentStageIndex: session.currentStageIndex,
      currentTurnInStage: session.currentTurnInStage,
      totalTurnsCompleted: session.totalTurnsCompleted,
      maxStages: session.maxStages,
      maxDurationMs: session.maxDurationMs,
      startedAt: session.startedAt,
      outlines: session.outlines.map(cloneOutline),
      turnLogs: session.turnLogs.slice(),
    };

    this.sessions.set(sessionId, updated);
    return cloneSession(updated);
  }

  async startOrResume(
    sessionId: string,
    turnExecutor: ContinuationTurnExecutor,
    signal?: AbortSignal,
  ): Promise<ContinuationSessionState> {
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new Error(`Continuation session "${sessionId}" not found`);
    }

    if (session.status === 'completed' || session.status === 'abandoned') {
      return cloneSession(session);
    }

    if (
      session.stopReason !== undefined &&
      !RESUMABLE_CONTINUATION_STOP_REASONS.has(session.stopReason)
    ) {
      return cloneSession(session);
    }

    if (session.outlines.length === 0) {
      const invalid: ContinuationSessionState = {
        ...session,
        status: 'paused',
        stopReason: 'state_invalid',
        lastError: 'Continuation session has no planned stage outlines',
      };
      this.sessions.set(sessionId, invalid);
      return cloneSession(invalid);
    }

    const clearGenAtStart = this.clearGeneration;
    const finalState = await this.runner.run({
      session,
      turnExecutor,
      ...(signal !== undefined ? { signal } : {}),
      onStateChange: (next) => {
        if (this.clearGeneration !== clearGenAtStart || !this.sessions.has(sessionId)) {
          return;
        }
        this.sessions.set(sessionId, cloneSession(next));
      },
    });

    if (this.clearGeneration !== clearGenAtStart || !this.sessions.has(sessionId)) {
      return cloneSession(finalState);
    }
    this.sessions.set(sessionId, cloneSession(finalState));
    return cloneSession(finalState);
  }

  pause(sessionId: string): ContinuationSessionState | null {
    const session = this.sessions.get(sessionId);
    if (!session) {
      return null;
    }

    this.runner.pause(sessionId);

    if (
      session.status === 'completed' ||
      session.status === 'abandoned' ||
      session.status === 'paused' ||
      session.status === 'failed'
    ) {
      return cloneSession(session);
    }

    const updated: ContinuationSessionState = {
      ...session,
      status: 'paused',
      stopReason: 'manual',
    };
    this.sessions.set(sessionId, updated);
    return cloneSession(updated);
  }

  stopAfterInflight(sessionId: string): ContinuationSessionState | null {
    const session = this.sessions.get(sessionId);
    if (!session) {
      return null;
    }

    const signalled = this.runner.stopAfterInflight(sessionId);
    if (signalled) {
      const updated: ContinuationSessionState = {
        ...session,
        status: 'stopping_after_inflight',
      };
      this.sessions.set(sessionId, updated);
      return cloneSession(updated);
    }

    if (session.status === 'running') {
      const updated: ContinuationSessionState = {
        ...session,
        status: 'paused',
        stopReason: 'manual',
      };
      this.sessions.set(sessionId, updated);
      return cloneSession(updated);
    }

    return cloneSession(session);
  }

  canResume(sessionId: string): boolean {
    const session = this.sessions.get(sessionId);
    if (!session) {
      return false;
    }
    return isResumableSession(session);
  }

  clearAll(): void {
    this.clearGeneration += 1;
    this.runner.abortAll();
    this.sessions.clear();
    this.materialStore.clear();
  }

  dispose(): void {
    this.runner.abortAll();
    for (const [sessionId, session] of this.sessions.entries()) {
      if (session.status === 'running' || session.status === 'stopping_after_inflight') {
        this.sessions.set(sessionId, {
          ...session,
          status: 'paused',
          stopReason: 'manual',
        });
      }
    }
  }
}
