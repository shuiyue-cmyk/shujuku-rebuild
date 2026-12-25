import { describe, expect, it, vi } from 'vitest';
import { EpochGuard } from '../../../src/core/concurrency';
import type { Clock } from '../../../src/core/contracts';
import type { AiCompletionRequest, AiCompletionResult, IAiGateway } from '../../../src/domain/contracts';
import {
  ContinuationDomainService,
  OutlineValidationError,
  compactTurnHistory,
  isResumableSession,
} from '../../../src/domain/continuation';
import type { ContinuationSessionState, StageOutline } from '../../../src/domain/m5-contracts';

function createFakeClock(initialMs = 1_000): { clock: Clock; advance: (ms: number) => void } {
  let now = initialMs;
  return {
    clock: { now: () => now },
    advance: (ms: number) => {
      now += ms;
    },
  };
}

function createMockAiGateway(
  handler: (req: AiCompletionRequest) => Promise<AiCompletionResult> | AiCompletionResult,
): IAiGateway {
  return {
    complete: vi.fn(async (req: AiCompletionRequest) => handler(req)),
    testConnection: vi.fn(async () => ({ ok: true, latencyMs: 1, model: 'mock' })),
    fetchOpencodeGoUsage: vi.fn(async () => null),
    getCallLogs: vi.fn(() => []),
    clearCallLogs: vi.fn(),
    dispose: vi.fn(),
  };
}

function makeCompletion(content: string): AiCompletionResult {
  return {
    content,
    model: 'mock-model',
    protocol: 'openai',
    durationMs: 5,
    logId: 'log-1',
  };
}

function makeOutline(stageIndex: number, title: string, targetTurns: number): StageOutline {
  return {
    stageIndex,
    title,
    goal: `Goal for ${title}`,
    beats: [`Beat A of ${title}`, `Beat B of ${title}`],
    targetTurns,
    status: 'awaiting_review',
  };
}

function createDeferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('continuation helpers', () => {
  it('compactTurnHistory keeps recent turns verbatim and compacts older turns', () => {
    const logs: ContinuationSessionState['turnLogs'] = Array.from({ length: 6 }, (_, i) => ({
      turnIndex: i + 1,
      stageIndex: Math.floor(i / 3),
      instruction: `Instruction ${i + 1}`,
      generatedSummary: `Summary ${i + 1}`,
      timestamp: 100 + i * 10,
    }));

    expect(compactTurnHistory(logs, 10)).toEqual(logs);

    const compacted = compactTurnHistory(logs, 4);
    expect(compacted.length).toBe(4);
    expect(compacted[0]?.instruction).toContain('Compacted 3 turns: 1-3');
    expect(compacted[0]?.generatedSummary).toContain('#1: Summary 1');
    expect(compacted[0]?.generatedSummary).toContain('#3: Summary 3');
    expect(compacted.slice(1)).toEqual(logs.slice(3));

    const single = compactTurnHistory(logs, 1);
    expect(single).toEqual([logs[5]!]);
  });

  it('isResumableSession distinguishes resumable vs non-resumable stop reasons', () => {
    const base: ContinuationSessionState = {
      sessionId: 's1',
      chatId: 'chat-1',
      status: 'paused',
      currentStageIndex: 0,
      currentTurnInStage: 0,
      totalTurnsCompleted: 0,
      maxStages: 5,
      maxDurationMs: 60_000,
      startedAt: 1000,
      outlines: [],
      turnLogs: [],
    };

    expect(isResumableSession({ ...base, status: 'paused' })).toBe(true);
    expect(isResumableSession({ ...base, status: 'paused', stopReason: 'manual' })).toBe(true);
    expect(isResumableSession({ ...base, status: 'paused', stopReason: 'generation_retry_exhausted' })).toBe(true);
    expect(isResumableSession({ ...base, status: 'failed', stopReason: 'host_input_unavailable' })).toBe(true);
    expect(isResumableSession({ ...base, status: 'paused', stopReason: 'state_invalid' })).toBe(true);

    expect(isResumableSession({ ...base, status: 'paused', stopReason: 'duration_reached' })).toBe(false);
    expect(isResumableSession({ ...base, status: 'paused', stopReason: 'stage_limit_reached' })).toBe(false);
    expect(isResumableSession({ ...base, status: 'paused', stopReason: 'chat_changed' })).toBe(false);
    expect(isResumableSession({ ...base, status: 'completed', stopReason: 'completed' })).toBe(false);
    expect(isResumableSession({ ...base, status: 'abandoned', stopReason: 'manual' })).toBe(false);
    expect(isResumableSession({ ...base, status: 'running' })).toBe(false);
    expect(isResumableSession({ ...base, status: 'stopping_after_inflight' })).toBe(false);
  });
});

describe('ContinuationDomainService', () => {
  it('executes a full multi-stage continuation to completed', async () => {
    const { clock, advance } = createFakeClock(10_000);
    const namespaces: (string | undefined)[] = [];
    let callCount = 0;

    const aiGateway = createMockAiGateway((req) => {
      namespaces.push(req.namespace);
      callCount += 1;
      if (req.messages.some((m) => m.content.includes('Plan stage'))) {
        return makeCompletion(
          JSON.stringify({
            title: `Planned Stage ${callCount}`,
            goal: 'Advance story arc',
            beats: ['Beat 1', 'Beat 2'],
            targetTurns: 2,
          }),
        );
      }
      return makeCompletion(`Turn directive #${callCount}`);
    });

    const domain = new ContinuationDomainService({
      aiGateway,
      clock,
      maxTurnLogs: 3,
    });

    domain.upsertMaterial({
      id: 'm1',
      moduleKey: 'world',
      title: 'Setting',
      content: 'Rainy port city',
      updatedAt: clock.now(),
    });
    expect(domain.listMaterials()).toHaveLength(1);

    const session = domain.createSession({ chatId: 'chat-a', maxStages: 4, maxDurationMs: 60_000 });
    expect(domain.listSessions()).toHaveLength(1);

    const outline0 = await domain.planStageOutline(session.sessionId, 'Plan stage 0');
    const outline1 = await domain.planStageOutline(session.sessionId, 'Plan stage 1');
    expect(outline0.stageIndex).toBe(0);
    expect(outline1.stageIndex).toBe(1);

    const approved = domain.approveOutline(session.sessionId);
    expect(approved.status).toBe('paused');
    expect(domain.canResume(session.sessionId)).toBe(true);

    const executedInstructions: string[] = [];
    const finalState = await domain.startOrResume(session.sessionId, async (instruction) => {
      executedInstructions.push(instruction);
      advance(1_000);
      return { ok: true, output: `Generated output for ${instruction}` };
    });

    expect(finalState.status).toBe('completed');
    expect(finalState.stopReason).toBe('completed');
    expect(finalState.currentStageIndex).toBe(2);
    expect(finalState.currentTurnInStage).toBe(0);
    expect(finalState.totalTurnsCompleted).toBe(4);
    expect(finalState.outlines.every((o) => o.status === 'completed')).toBe(true);
    expect(finalState.turnLogs).toHaveLength(3); // compacted to maxTurnLogs
    expect(executedInstructions).toHaveLength(4);
    expect(domain.canResume(session.sessionId)).toBe(false);
    expect(namespaces.every((ns) => ns === `cont-${session.sessionId}`)).toBe(true);

    domain.dispose();
  });

  it('supports stopAfterInflight graceful stop, canResume, and resuming to completion', async () => {
    const { clock } = createFakeClock(1_000);
    let instructionSeq = 0;
    const aiGateway = createMockAiGateway(() => {
      instructionSeq += 1;
      return makeCompletion(`Directive ${instructionSeq}`);
    });

    const domain = new ContinuationDomainService({ aiGateway, clock });
    const session = domain.createSession({
      chatId: 'chat-graceful',
      seedOutlines: [makeOutline(0, 'Stage One', 3)],
    });
    domain.approveOutline(session.sessionId);

    const firstTurnStarted = createDeferred<void>();
    const releaseFirstTurn = createDeferred<{ ok: boolean; output: string }>();
    const completedTurns: string[] = [];

    const runPromise = domain.startOrResume(session.sessionId, async (instruction) => {
      if (completedTurns.length === 0) {
        firstTurnStarted.resolve();
        const res = await releaseFirstTurn.promise;
        completedTurns.push(instruction);
        return res;
      }
      completedTurns.push(instruction);
      return { ok: true, output: `Done ${instruction}` };
    });

    await firstTurnStarted.promise;

    const stopping = domain.stopAfterInflight(session.sessionId);
    expect(stopping?.status).toBe('stopping_after_inflight');

    releaseFirstTurn.resolve({ ok: true, output: 'Turn 1 output' });
    const pausedState = await runPromise;

    expect(pausedState.status).toBe('paused');
    expect(pausedState.stopReason).toBe('manual');
    expect(pausedState.totalTurnsCompleted).toBe(1);
    expect(pausedState.currentTurnInStage).toBe(1);
    expect(completedTurns).toHaveLength(1);
    expect(domain.canResume(session.sessionId)).toBe(true);

    const resumedState = await domain.startOrResume(session.sessionId, async (instruction) => {
      completedTurns.push(instruction);
      return { ok: true, output: `Resumed ${instruction}` };
    });

    expect(resumedState.status).toBe('completed');
    expect(resumedState.stopReason).toBe('completed');
    expect(resumedState.totalTurnsCompleted).toBe(3);
    expect(completedTurns).toHaveLength(3);

    domain.dispose();
  });

  it('halts immediately with chat_changed when EpochGuard advances during async work', async () => {
    const epochGuard = new EpochGuard(0);
    const { clock } = createFakeClock(2_000);

    const aiGateway = createMockAiGateway(async () => makeCompletion('Directive A'));
    const domain = new ContinuationDomainService({ aiGateway, epochGuard, clock });

    const session = domain.createSession({
      chatId: 'chat-1',
      seedOutlines: [makeOutline(0, 'Stage One', 3)],
    });
    domain.approveOutline(session.sessionId);

    const result = await domain.startOrResume(session.sessionId, async () => {
      // Simulate user switching chat while turn is executing
      epochGuard.advance();
      return { ok: true, output: 'Stale output that must be discarded' };
    });

    expect(result.status).toBe('paused');
    expect(result.stopReason).toBe('chat_changed');
    expect(result.totalTurnsCompleted).toBe(0);
    expect(domain.canResume(session.sessionId)).toBe(false);

    // Calling startOrResume again should not proceed past chat_changed
    const noOp = await domain.startOrResume(session.sessionId, async () => {
      throw new Error('Should not execute');
    });
    expect(noOp.stopReason).toBe('chat_changed');

    domain.dispose();
  });

  it('stops with non-resumable duration_reached when maxDurationMs is exceeded', async () => {
    const { clock, advance } = createFakeClock(5_000);
    const aiGateway = createMockAiGateway(() => makeCompletion('Short directive'));

    const domain = new ContinuationDomainService({ aiGateway, clock });
    const session = domain.createSession({
      chatId: 'chat-dur',
      maxDurationMs: 10_000,
      seedOutlines: [makeOutline(0, 'Long Stage', 5)],
    });
    domain.approveOutline(session.sessionId);

    const result = await domain.startOrResume(session.sessionId, async () => {
      advance(6_000);
      return { ok: true, output: 'Turn completed' };
    });

    // Turn 1 starts at t=0, finishes at t=6000; turn 2 finishes at t=12000; before turn 3 elapsed >= 10000
    expect(result.status).toBe('paused');
    expect(result.stopReason).toBe('duration_reached');
    expect(result.totalTurnsCompleted).toBe(2);
    expect(domain.canResume(session.sessionId)).toBe(false);

    // Non-resumable: calling startOrResume returns current stopped state without running more turns
    const afterResumeAttempt = await domain.startOrResume(session.sessionId, async () => {
      throw new Error('Should not run after duration_reached');
    });
    expect(afterResumeAttempt.stopReason).toBe('duration_reached');
    expect(afterResumeAttempt.totalTurnsCompleted).toBe(2);

    domain.dispose();
  });

  it('stops with resumable generation_retry_exhausted and resumes successfully', async () => {
    const { clock } = createFakeClock(1_000);
    const aiGateway = createMockAiGateway(() => makeCompletion('Retry directive'));

    const domain = new ContinuationDomainService({
      aiGateway,
      clock,
      maxRetriesPerTurn: 2,
    });
    const session = domain.createSession({
      chatId: 'chat-retry',
      seedOutlines: [makeOutline(0, 'Flaky Stage', 2)],
    });
    domain.approveOutline(session.sessionId);

    let attempts = 0;
    const failedState = await domain.startOrResume(session.sessionId, async () => {
      attempts += 1;
      return { ok: false, error: `Upstream 500 (#${attempts})` };
    });

    expect(attempts).toBe(3); // 1 initial + 2 retries
    expect(failedState.status).toBe('paused');
    expect(failedState.stopReason).toBe('generation_retry_exhausted');
    expect(failedState.lastError).toBe('Upstream 500 (#3)');
    expect(failedState.totalTurnsCompleted).toBe(0);
    expect(domain.canResume(session.sessionId)).toBe(true);

    const recoveredState = await domain.startOrResume(session.sessionId, async () => {
      return { ok: true, output: 'Recovered turn output' };
    });

    expect(recoveredState.status).toBe('completed');
    expect(recoveredState.stopReason).toBe('completed');
    expect(recoveredState.totalTurnsCompleted).toBe(2);

    domain.dispose();
  });

  it('records outline_validation_failed on invalid planned outline and respects pause/dispose', async () => {
    const aiGateway = createMockAiGateway(() => makeCompletion('unparseable junk'));
    const domain = new ContinuationDomainService({ aiGateway });
    const session = domain.createSession({ chatId: 'chat-val' });

    await expect(domain.planStageOutline(session.sessionId, 'Plan invalid')).rejects.toBeInstanceOf(
      OutlineValidationError,
    );
    expect(domain.getSession(session.sessionId)?.stopReason).toBe('outline_validation_failed');

    // Immediate pause mid-flight
    const activeGateway = createMockAiGateway(() => makeCompletion('Run directive'));
    const activeDomain = new ContinuationDomainService({ aiGateway: activeGateway });
    const activeSession = activeDomain.createSession({
      chatId: 'chat-pause',
      seedOutlines: [makeOutline(0, 'Pause Stage', 3)],
    });
    activeDomain.approveOutline(activeSession.sessionId);

    const entered = createDeferred<void>();
    const runPromise = activeDomain.startOrResume(activeSession.sessionId, async (_inst, signal) => {
      entered.resolve();
      await new Promise<void>((_, reject) => {
        if (signal.aborted) {
          reject(new Error('aborted'));
          return;
        }
        signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      });
      return { ok: true };
    });

    await entered.promise;
    activeDomain.pause(activeSession.sessionId);
    const paused = await runPromise;
    expect(paused.status).toBe('paused');
    expect(paused.stopReason).toBe('manual');
    expect(activeDomain.canResume(activeSession.sessionId)).toBe(true);

    // Dispose aborts active run
    const disposeEntered = createDeferred<void>();
    const disposePromise = activeDomain.startOrResume(activeSession.sessionId, async (_inst, signal) => {
      disposeEntered.resolve();
      await new Promise<void>((_, reject) => {
        signal.addEventListener('abort', () => reject(new Error('disposed')), { once: true });
      });
      return { ok: true };
    });

    await disposeEntered.promise;
    activeDomain.dispose();
    const afterDispose = await disposePromise;
    expect(afterDispose.status).toBe('paused');
    expect(afterDispose.stopReason).toBe('manual');
  });

  it('persists outline edits via updateStageOutline and clears sessions + materials via clearAll', async () => {
    const aiGateway = createMockAiGateway(() => makeCompletion('Directive'));
    const domain = new ContinuationDomainService({ aiGateway });

    domain.upsertMaterial({
      id: 'mat-1',
      moduleKey: 'world',
      title: 'Lore',
      content: 'Ancient tower',
      updatedAt: 100,
    });
    const session = domain.createSession({
      chatId: 'chat-edit',
      seedOutlines: [makeOutline(0, 'Original Title', 2)],
    });

    const updated = domain.updateStageOutline(session.sessionId, {
      stageIndex: 0,
      title: 'Edited Title',
      goal: 'Updated goal',
      beats: ['Beat X', 'Beat Y', 'Beat Z'],
      targetTurns: 3,
      status: 'awaiting_review',
    });
    expect(updated.outlines[0]?.title).toBe('Edited Title');
    expect(updated.outlines[0]?.targetTurns).toBe(3);
    expect(domain.getSession(session.sessionId)?.outlines[0]?.beats).toEqual(['Beat X', 'Beat Y', 'Beat Z']);

    const approved = domain.approveOutline(session.sessionId);
    expect(approved.outlines[0]?.title).toBe('Edited Title');

    const entered = createDeferred<void>();
    const runPromise = domain.startOrResume(session.sessionId, async (_inst, signal) => {
      entered.resolve();
      await new Promise<void>((_, reject) => {
        signal.addEventListener('abort', () => reject(new Error('cleared')), { once: true });
      });
      return { ok: true };
    });
    await entered.promise;

    domain.clearAll();
    await runPromise;

    expect(domain.listSessions()).toHaveLength(0);
    expect(domain.listMaterials()).toHaveLength(0);
    expect(domain.getSession(session.sessionId)).toBeNull();
  });
});
