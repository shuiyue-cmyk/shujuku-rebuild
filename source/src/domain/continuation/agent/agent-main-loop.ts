/**
 * domain/continuation/agent/agent-main-loop.ts — multi-turn continuation agent loop (Wave 8A-3).
 *
 * Clean port of the upstream `ContinuationAgentTurnPlanner.plan` loop semantics
 * (agent-main-loop.ts) into strict vnext TypeScript with dependency injection:
 * iterative tool batches (read/search/worldbook_search/web), subagent spawning
 * through the restricted runtime, staged writes, automatic protocol-correction
 * turns for malformed output, dynamic progress calibration with checkpoint
 * scheduling, `open_round` yield/resume around host generation, and a hard
 * budget + abort/timeout guard with structured session-log events.
 *
 * W8A-1/W8A-2 capabilities are reached only through `AgentToolRuntimePorts`
 * (defined in agent-protocol.ts); Wave 8B wires them with zero circular deps.
 * No global mutable singletons: every run's state is local to one invocation.
 */

import { SYSTEM_CLOCK, type Clock } from '../../../core/contracts';
import type { AiChatMessage } from '../../contracts';
import {
  AGENT_DEFAULT_PROMPTS_V39,
  compactAgentProtocolError,
  describeAgentActionLabel,
  normalizeAgentRunBudget,
  parseAgentMainOutput,
  renderAgentCorrectionGuide,
  type AgentCalibrateProgressAction,
  type AgentConstraintsDelta,
  type AgentOpeningWorkflowStep,
  type AgentPromptKeyV39,
  type AgentRunBudget,
  type AgentStageWriteRequest,
  type AgentStageWriteResult,
  type AgentToolRuntimePorts,
} from './agent-protocol';
import {
  executeAgentToolCalls,
  isSubagentWritableAgent,
  modelCallerFromGateway,
  runContinuationSubagent,
  type AgentModelCaller,
} from './agent-subagent-runtime';

export { modelCallerFromGateway, runContinuationSubagent };
export type { AgentModelCaller };

// ─── Progress state & calibration ───────────────────────────────────────────

export interface AgentMainLoopProgressState {
  readonly stageId: string | null;
  readonly revision: number;
  readonly currentTurnId: string | null;
  readonly completedTurns: number;
  readonly totalTurns: number | null;
  /** Cumulative signed delta applied by calibrate_progress actions in this run lineage. */
  readonly progressDeltaTotal: number;
  readonly stageCompleted: boolean;
  readonly completedStageIds: readonly string[];
}

export interface AgentMainLoopProgressInput {
  readonly stageId?: string | null;
  readonly revision?: number;
  readonly currentTurnId?: string | null;
  readonly completedTurns?: number;
  readonly totalTurns?: number | null;
  readonly completedStageIds?: readonly string[];
}

export function createInitialProgress(input?: AgentMainLoopProgressInput): AgentMainLoopProgressState {
  const completedStageIds = [...new Set(input?.completedStageIds ?? [])];
  const stageId = input?.stageId ?? null;
  return {
    stageId,
    revision: Math.max(0, Math.floor(input?.revision ?? 0)),
    currentTurnId: input?.currentTurnId ?? null,
    completedTurns: Math.max(0, Math.floor(input?.completedTurns ?? 0)),
    totalTurns: input?.totalTurns !== undefined && input?.totalTurns !== null
      ? Math.max(0, Math.floor(input.totalTurns))
      : null,
    progressDeltaTotal: 0,
    stageCompleted: stageId !== null && completedStageIds.includes(stageId),
    completedStageIds,
  };
}

export function isStageCompleted(progress: AgentMainLoopProgressState): boolean {
  return progress.stageCompleted;
}

/** Applies one calibrate_progress action purely; reports whether a stage just completed. */
export function applyCalibrateProgress(
  prev: AgentMainLoopProgressState,
  action: AgentCalibrateProgressAction,
): { readonly progress: AgentMainLoopProgressState; readonly stageCompletedNow: boolean } {
  const delta = action.progressDelta ?? 0;
  const ceiling = prev.totalTurns ?? Number.POSITIVE_INFINITY;
  const completedTurns = Math.min(ceiling, Math.max(0, prev.completedTurns + delta));
  const stageChanged = prev.stageId !== null && prev.stageId !== action.stageId;
  const completedStageIds = new Set(prev.completedStageIds);
  if (action.completeStage === true) {
    completedStageIds.add(action.stageId);
  }
  if (action.completeStage === false) {
    completedStageIds.delete(action.stageId);
  }
  const stageCompleted = action.completeStage ?? (stageChanged ? false : prev.stageCompleted);
  const next: AgentMainLoopProgressState = {
    stageId: action.stageId,
    revision: action.revision,
    currentTurnId: action.nextTurnId ?? (action.completeStage === true || stageChanged ? null : prev.currentTurnId),
    completedTurns,
    totalTurns: prev.totalTurns,
    progressDeltaTotal: prev.progressDeltaTotal + delta,
    stageCompleted,
    completedStageIds: [...completedStageIds],
  };
  const stageCompletedNow = stageCompleted && !prev.stageCompleted;
  return { progress: next, stageCompletedNow };
}

/**
 * Checkpoint scheduling (clean replacement for the upstream table-floor sync):
 * due when completedTurns crosses a cadence boundary, or a stage just completed
 * without a checkpoint recorded at the current turn count.
 */
export function shouldCheckpoint(
  progress: AgentMainLoopProgressState,
  everyTurns: number,
  lastCheckpointTurn: number,
): boolean {
  if (everyTurns <= 0) {
    return false;
  }
  const boundary = Math.floor(progress.completedTurns / everyTurns);
  const lastBoundary = Math.floor(Math.max(lastCheckpointTurn, 0) / everyTurns);
  if (boundary > lastBoundary) {
    return true;
  }
  return progress.stageCompleted && lastCheckpointTurn < progress.completedTurns;
}

export function resolveCheckpointEveryTurns(input?: { readonly everyTurns?: number }): number {
  if (input?.everyTurns === undefined || !Number.isFinite(input.everyTurns)) {
    return 5;
  }
  return Math.max(0, Math.floor(input.everyTurns));
}

// ─── Events ─────────────────────────────────────────────────────────────────

export type AgentMainLoopEventType =
  | 'run_started'
  | 'iteration_start'
  | 'model_output'
  | 'tool_result'
  | 'subagent_result'
  | 'protocol_correction'
  | 'write_result'
  | 'progress_calibrated'
  | 'stage_completed'
  | 'checkpoint_due'
  | 'open_round_yield'
  | 'workflow_step'
  | 'host_reply'
  | 'history_compacted'
  | 'prompt_drift'
  | 'handoff_summary'
  | 'finalized'
  | 'blocked'
  | 'aborted'
  | 'timeout'
  | 'budget_exhausted'
  | 'protocol_exhausted'
  | 'model_error';

export interface AgentMainLoopEvent {
  readonly type: AgentMainLoopEventType;
  readonly iteration: number;
  readonly timestamp: number;
  readonly detail?: string;
  readonly actionKind?: string;
}

export interface AgentMainLoopDelegationOutcome {
  readonly agentName: string;
  readonly ok: boolean;
  readonly summary: string;
  readonly detail: string;
  readonly rejectedReason: string;
}

/** Renders one wave of delegation outcomes as tool-result text (upstream parity). */
export function renderAgentToolResults(outcomes: readonly AgentMainLoopDelegationOutcome[]): string {
  if (!outcomes.length) {
    return '本轮尚未派工，还没有任何子代理结果。';
  }
  return outcomes
    .map((outcome: AgentMainLoopDelegationOutcome, index: number): string => {
      const head = `【结果 ${index + 1}｜${outcome.agentName}｜${outcome.ok ? '成功' : '失败'}】`;
      const body = outcome.ok
        ? [outcome.summary ? `摘要：${outcome.summary}` : '', outcome.detail].filter(Boolean).join('\n')
        : `未采用，原因：${outcome.rejectedReason}`;
      return `${head}\n${body}`;
    })
    .join('\n\n');
}

/** Renders the live budget line injected into the main agent context. */
export function renderAgentBudgetText(
  budget: AgentRunBudget,
  iteration: number,
  usage: { readonly delegationsUsed: number; readonly toolBatchesUsed: number },
): string {
  const isFinal = iteration >= budget.maxIterations;
  const lines: string[] = [
    `迭代：第 ${iteration} / ${budget.maxIterations} 次（read/search 工具批次不计入迭代，放心读取）`,
    `派工：已用 ${usage.delegationsUsed} / ${budget.maxDelegations} 次；同一代理最多 ${budget.maxSameAgent} 次；同一波次最多 ${budget.maxConcurrent} 个子代理`,
    `read/search：已用 ${usage.toolBatchesUsed} / ${budget.maxReads} 个工具批次`,
    isFinal
      ? 'FINAL_ITERATION：本轮已是最后一次迭代，spawn_subagent 已被禁用。请基于现有证据输出 finalize；关键信息确实缺失时输出 block，不许伪造。'
      : '预算充足。证据与建议都齐了就立刻 finalize，不要为「或许还能更好」反复加派。',
  ];
  return lines.join('\n');
}

// ─── Open-round turn instruction & resume state ─────────────────────────────

export interface AgentOpenRoundTurnInstruction {
  readonly focus: string;
  readonly summary: string;
  readonly dispatchWebResearcher: boolean;
  /**
   * Ready-to-send host generation instruction. When a fixed opening workflow
   * port is wired this is the composed instruction; otherwise the focus, verbatim.
   */
  readonly instruction: string;
  /** Fixed-workflow step outcomes when the opening workflow ran (P0-05). */
  readonly workflowSteps?: readonly AgentOpeningWorkflowStep[];
  /** Constraints registered by the workflow/finalize path, when any. */
  readonly constraints?: AgentConstraintsDelta | null;
}

export interface ContinuationAgentMainLoopResumeState {
  readonly messages: readonly AiChatMessage[];
  readonly progress: AgentMainLoopProgressState;
  readonly iterationsUsed: number;
  readonly delegationsUsed: number;
  readonly toolBatchesUsed: number;
  readonly handoffSummary?: string;
  /** Per-agent delegation counts preserved across resume (CT-22). */
  readonly perAgent?: Readonly<Record<string, number>>;
  /** Already-granted tool dedup keys preserved across resume (CT-22). */
  readonly granted?: readonly string[];
}

// ─── Loop input / result ────────────────────────────────────────────────────

export interface ContinuationAgentMainLoopInput {
  readonly modelCall: AgentModelCaller;
  /** Optional distinct model port for subagents; defaults to `modelCall`. */
  readonly subagentModelCall?: AgentModelCaller;
  readonly ports: AgentToolRuntimePorts;
  readonly systemPrompt?: string;
  readonly userPrompt?: string;
  /** Prior transcript to continue from (host-reply resume path #1). */
  readonly initialMessages?: readonly AiChatMessage[];
  /** Full resume state from an `open_round_yield` result (host-reply resume path #2). */
  readonly resumeFrom?: ContinuationAgentMainLoopResumeState;
  /** Host-generated text to inject as the next user turn before looping. */
  readonly hostReply?: string;
  /**
   * When provided, `open_round` calls this host generator, injects its reply and
   * keeps looping instead of yielding. When absent, `open_round` yields.
   */
  readonly hostGenerate?: (turnInstruction: AgentOpenRoundTurnInstruction) => Promise<string>;
  readonly signal?: AbortSignal;
  /** Overall run timeout in ms; 0 disables. Default 0 (no overall deadline). */
  readonly timeoutMs?: number;
  /** Per-subagent timeout in ms passed to the restricted runtime. */
  readonly subagentTimeoutMs?: number;
  readonly budget?: Partial<AgentRunBudget>;
  /** Malformed-output correction turns allowed before protocol exhaustion. Default 3. */
  readonly maxProtocolRetries?: number;
  readonly prefill?: string;
  readonly progress?: AgentMainLoopProgressInput;
  /** Checkpoint cadence in completed turns; 0 disables cadence checkpoints. Default 5. */
  readonly checkpointEveryTurns?: number;
  /** Compact history (via port) when the transcript exceeds this many messages. Default 24. */
  readonly compactThresholdMessages?: number;
  readonly clock?: Clock;
  readonly hasExecutableTurn?: boolean;
  readonly latestUserMessageId?: number | null;
  readonly moduleRevisions?: Readonly<Record<string, number>>;
  readonly onEvent?: (event: AgentMainLoopEvent) => void;
  /** Extra context section (budget/catalogs/outlines/floor directory; CT-23) appended to the opening user turn. */
  readonly contextText?: string;
  /**
   * When true, material-writer subagent roles (maintainer/arc-architect/
   * web-researcher) may commit `sql`/`delta` write sets through `stageWrite`
   * instead of being read-only (P0-05). Default false keeps the restricted
   * read-only subagent contract.
   */
  readonly allowSubagentWrites?: boolean;
}

interface AgentMainLoopResultBase {
  readonly iterations: number;
  readonly toolRounds: number;
  readonly delegationsUsed: number;
  readonly protocolRejections: number;
  readonly progress: AgentMainLoopProgressState;
  readonly events: readonly AgentMainLoopEvent[];
  readonly handoffSummary?: string;
}

export type ContinuationAgentMainLoopResult =
  | (AgentMainLoopResultBase & {
      readonly status: 'finalized';
      readonly instruction: string;
      readonly summary: string;
      readonly constraints: AgentConstraintsDelta | null;
    })
  | (AgentMainLoopResultBase & {
      readonly status: 'blocked';
      readonly reason: string;
      readonly unresolved: readonly string[];
      readonly resumeState: ContinuationAgentMainLoopResumeState;
    })
  | (AgentMainLoopResultBase & {
      readonly status: 'open_round_yield';
      readonly turnInstruction: AgentOpenRoundTurnInstruction;
      readonly resumeState: ContinuationAgentMainLoopResumeState;
    })
  | (AgentMainLoopResultBase & {
      readonly status: 'aborted' | 'timeout' | 'budget_exhausted' | 'protocol_exhausted' | 'model_error';
      readonly reason: string;
      readonly resumeState: ContinuationAgentMainLoopResumeState;
    });

// ─── Subagent prompt mapping ────────────────────────────────────────────────

const SUBAGENT_PROMPT_KEY_BY_NAME: Readonly<Record<string, AgentPromptKeyV39>> = {
  'arc-architect': 'arcArchitect',
  'hook-cognition-maintainer': 'maintainer',
  'cognition-maintainer': 'maintainer',
  maintainer: 'maintainer',
  'mainline-planner': 'mainlinePlanner',
  'beat-planner': 'beatPlanner',
  'final-reviewer': 'finalReviewer',
  'web-researcher': 'webResearcher',
  'instruction-composer': 'instructionComposer',
};

/** One row of the subagent catalog injected into the main-loop prompt (CT-23). */
export interface AgentSubagentCatalogEntry {
  readonly agentName: string;
  readonly promptKey: AgentPromptKeyV39 | null;
  readonly writable: boolean;
}

/** Fixed subagent catalog the main agent may delegate to (master role parity). */
export const AGENT_SUBAGENT_CATALOG: readonly AgentSubagentCatalogEntry[] = [
  { agentName: 'hook-cognition-maintainer', promptKey: 'maintainer', writable: true },
  { agentName: 'arc-architect', promptKey: 'arcArchitect', writable: true },
  { agentName: 'mainline-planner', promptKey: 'mainlinePlanner', writable: false },
  { agentName: 'beat-planner', promptKey: 'beatPlanner', writable: false },
  { agentName: 'web-researcher', promptKey: 'webResearcher', writable: true },
  { agentName: 'instruction-composer', promptKey: 'instructionComposer', writable: false },
  { agentName: 'final-reviewer', promptKey: 'finalReviewer', writable: false },
];

/** Renders the subagent catalog for prompt injection (CT-23). */
export function renderAgentSubagentCatalog(): string {
  const lines = AGENT_SUBAGENT_CATALOG.map((entry: AgentSubagentCatalogEntry): string =>
    `- ${entry.agentName}（promptKey=${entry.promptKey ?? 'main'}${entry.writable ? '，可写资料（write_sql/delta）' : '，只读'}）`);
  return ['可派工子代理目录（spawn_subagent 的 agentName 只能取下列名称）：', ...lines].join('\n');
}

function defaultSubagentSystemPrompt(agentName: string): string | undefined {
  const key = SUBAGENT_PROMPT_KEY_BY_NAME[agentName];
  return key ? AGENT_DEFAULT_PROMPTS_V39[key] : undefined;
}

function isAbortLikeMain(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) {
    return true;
  }
  return error instanceof Error && error.name === 'AbortError';
}

// ─── Main loop ──────────────────────────────────────────────────────────────

/**
 * Runs the autonomous multi-turn continuation agent loop to a structured outcome:
 * finalized instruction, blocked, open_round yield (with resume state), or a
 * budget/abort/protocol/model failure carrying resume state. Malformed model
 * output triggers correction turns (bounded), never an unbounded retry.
 */
export async function runContinuationAgentMainLoop(
  input: ContinuationAgentMainLoopInput,
): Promise<ContinuationAgentMainLoopResult> {
  const budget = normalizeAgentRunBudget(input.budget);
  const ports = input.ports;
  const clock = input.clock ?? SYSTEM_CLOCK;
  const maxProtocolRetries = Math.max(0, Math.floor(input.maxProtocolRetries ?? 3));
  const prefill = input.prefill ?? '';
  const checkpointEveryTurns = resolveCheckpointEveryTurns({ everyTurns: input.checkpointEveryTurns });
  const compactThreshold = Math.max(1, Math.floor(input.compactThresholdMessages ?? 24));
  const overallTimeoutMs = Math.max(0, Math.floor(input.timeoutMs ?? 0));
  const totalCallLimit = budget.maxIterations + budget.maxReads + maxProtocolRetries + 4;

  const controller = new AbortController();
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const onExternalAbort = (): void => {
    controller.abort(input.signal?.reason ?? new Error('agent main loop aborted'));
  };
  if (input.signal) {
    if (input.signal.aborted) {
      onExternalAbort();
    } else {
      input.signal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }
  if (overallTimeoutMs > 0) {
    timer = setTimeout((): void => {
      timedOut = true;
      controller.abort(new Error('agent main loop timeout'));
    }, overallTimeoutMs);
  }
  const internalSignal = controller.signal;
  const abortStatus = (): 'aborted' | 'timeout' => (timedOut ? 'timeout' : 'aborted');

  const events: AgentMainLoopEvent[] = [];
  const emit = (type: AgentMainLoopEventType, iteration: number, detail?: string, actionKind?: string): void => {
    const event: AgentMainLoopEvent = {
      type,
      iteration,
      timestamp: clock.now(),
      ...(detail !== undefined ? { detail } : {}),
      ...(actionKind !== undefined ? { actionKind } : {}),
    };
    events.push(event);
    try {
      input.onEvent?.(event);
    } catch {
      // Event sinks must never break the run.
    }
  };

  let progress: AgentMainLoopProgressState =
    input.resumeFrom?.progress ?? createInitialProgress(input.progress);
  let lastCheckpointTurn = -1;

  const messages: AiChatMessage[] = [];
  const resumed = input.resumeFrom?.messages ?? input.initialMessages;
  if (resumed && resumed.length > 0) {
    messages.push(...resumed.map((m: AiChatMessage): AiChatMessage => ({ ...m })));
    if (input.systemPrompt) {
      const first = messages[0];
      if (first && first.role === 'system') {
        messages[0] = { role: 'system', content: input.systemPrompt };
      }
    }
  } else {
    messages.push({ role: 'system', content: input.systemPrompt?.trim() || AGENT_DEFAULT_PROMPTS_V39.main });
    const openingUser = [input.userPrompt, input.contextText].filter((part: string | undefined): part is string => !!part && part.trim().length > 0).join('\n\n');
    if (openingUser) {
      messages.push({ role: 'user', content: openingUser });
    }
  }
  if (resumed && resumed.length > 0 && input.contextText?.trim()) {
    messages.push({ role: 'user', content: input.contextText });
  }
  if (input.hostReply) {
    messages.push({ role: 'user', content: `【宿主生成回复】\n${input.hostReply}` });
    emit('host_reply', 0, input.hostReply.slice(0, 300));
  }

  // Budget counters survive resume (CT-22): a resumed loop continues the same
  // lineage instead of resetting delegations/tool batches/granted reads.
  let iteration = Math.max(0, Math.floor(input.resumeFrom?.iterationsUsed ?? 0));
  let totalCalls = 0;
  let toolBatchesUsed = Math.max(0, Math.floor(input.resumeFrom?.toolBatchesUsed ?? 0));
  let delegationsUsed = Math.max(0, Math.floor(input.resumeFrom?.delegationsUsed ?? 0));
  let protocolRejections = 0;
  const perAgent = new Map<string, number>(Object.entries(input.resumeFrom?.perAgent ?? {}));
  const granted = new Set<string>(input.resumeFrom?.granted ?? []);

  const snapshotResume = (handoffSummary?: string): ContinuationAgentMainLoopResumeState => ({
    messages: messages.map((m: AiChatMessage): AiChatMessage => ({ ...m })),
    progress,
    iterationsUsed: iteration,
    delegationsUsed,
    toolBatchesUsed,
    perAgent: Object.fromEntries(perAgent),
    granted: [...granted],
    ...(handoffSummary !== undefined ? { handoffSummary } : {}),
  });

  const baseResult = (): AgentMainLoopResultBase => ({
    iterations: iteration,
    toolRounds: toolBatchesUsed,
    delegationsUsed,
    protocolRejections,
    progress,
    events: [...events],
  });

  const recordCacheSafe = async (kind: string, progressDelta?: number, detail?: string): Promise<void> => {
    if (!ports.recordRunCache) {
      return;
    }
    try {
      await ports.recordRunCache({
        kind,
        iteration,
        ...(progressDelta !== undefined ? { progressDelta } : {}),
        ...(detail !== undefined ? { detail } : {}),
        signal: internalSignal,
      });
    } catch {
      // Run-cache recording is telemetry; never fail the loop for it.
    }
  };

  const maybeCheckpoint = async (reason: string): Promise<void> => {
    if (!shouldCheckpoint(progress, checkpointEveryTurns, lastCheckpointTurn)) {
      return;
    }
    lastCheckpointTurn = progress.completedTurns;
    emit('checkpoint_due', iteration, `completedTurns=${progress.completedTurns} (${reason})`);
    await recordCacheSafe(`checkpoint:${reason}`, progress.progressDeltaTotal);
  };

  const summarizeHandoffSafe = async (reason: string): Promise<string | undefined> => {
    if (!ports.summarizeHandoff) {
      return undefined;
    }
    try {
      const summary = await ports.summarizeHandoff({ messages: [...messages], reason, signal: internalSignal });
      if (summary && summary.trim()) {
        emit('handoff_summary', iteration, summary.slice(0, 300));
        return summary;
      }
    } catch {
      return undefined;
    }
    return undefined;
  };

  const stageWriteSafe = async (request: AgentStageWriteRequest): Promise<AgentStageWriteResult> => {
    if (!ports.stageWrite) {
      return {
        status: 'rejected',
        message: 'stageWrite 端口未装配：写入未执行。请改用只读调阅后 finalize/open_round，或等待写入端口装配（Wave 8B 接线）。',
      };
    }
    try {
      return await ports.stageWrite({ ...request, signal: internalSignal });
    } catch (error) {
      if (isAbortLikeMain(error, internalSignal)) {
        return { status: 'rejected', message: `写入被中断：${compactAgentProtocolError(error)}` };
      }
      return { status: 'rejected', message: `写入端口失败：${compactAgentProtocolError(error)}` };
    }
  };

  const failedResult = (
    status: 'aborted' | 'timeout' | 'budget_exhausted' | 'protocol_exhausted' | 'model_error',
    reason: string,
  ): ContinuationAgentMainLoopResult => {
    emit(status, iteration, reason);
    return { ...baseResult(), status, reason, resumeState: snapshotResume() };
  };

  emit('run_started', 0, `maxIterations=${budget.maxIterations}`);

  // Prompt-drift check once at run start (diagnostic only; never fatal).
  if (ports.checkPromptDrift && !internalSignal.aborted) {
    try {
      const systemContent = messages.find((m: AiChatMessage): boolean => m.role === 'system')?.content ?? '';
      const drift = await ports.checkPromptDrift({ systemPrompt: systemContent, iteration: 0, scope: 'main', signal: internalSignal });
      emit('prompt_drift', 0, drift.drifted ? (drift.detail ?? '检测到提示词漂移') : '无漂移');
      if (drift.drifted) {
        messages.push({ role: 'user', content: `【提示词漂移提示】${drift.detail ?? '系统提示与预期不一致'}。请以系统提示的协议为准。` });
      }
    } catch {
      // Drift check failure is non-fatal.
    }
  }

  try {
    while (true) {
      if (internalSignal.aborted) {
        return failedResult(abortStatus(), timedOut ? '主循环超时' : '主循环被取消（AbortSignal）');
      }
      if (iteration >= budget.maxIterations) {
        return failedResult('budget_exhausted', `决策迭代已达上限 ${budget.maxIterations}，仍未交付最终指导`);
      }
      totalCalls += 1;
      if (totalCalls > totalCallLimit) {
        return failedResult('budget_exhausted', `总调用数已达硬上限 ${totalCallLimit}（决策迭代 + 工具批次 + 纠正轮），仍未交付`);
      }

      const currentIteration = iteration + 1;
      const allowSpawn = currentIteration < budget.maxIterations && delegationsUsed < budget.maxDelegations;
      emit('iteration_start', currentIteration, renderAgentBudgetText(budget, currentIteration, { delegationsUsed, toolBatchesUsed }));

      // History compaction through the port when the transcript grows past threshold.
      if (ports.compactHistory && messages.length > compactThreshold && !internalSignal.aborted) {
        try {
          const compacted = await ports.compactHistory({ messages: [...messages], iteration: currentIteration, signal: internalSignal });
          if (compacted.compacted && compacted.summary) {
            const system = messages.find((m: AiChatMessage): boolean => m.role === 'system');
            const tail = messages.slice(-4);
            messages.length = 0;
            if (system) {
              messages.push(system);
            }
            messages.push({ role: 'user', content: `【历史摘要】${compacted.summary}` });
            messages.push(...tail);
            emit('history_compacted', currentIteration, `dropped=${compacted.droppedCount ?? '?'}`);
          }
        } catch {
          // Compaction failure is non-fatal; the loop continues with full history.
        }
        if (internalSignal.aborted) {
          return failedResult(abortStatus(), timedOut ? '主循环超时' : '主循环被取消（AbortSignal）');
        }
      }

      let raw: string;
      try {
        raw = await input.modelCall([...messages], internalSignal);
      } catch (error) {
        if (internalSignal.aborted || isAbortLikeMain(error, internalSignal)) {
          return failedResult(abortStatus(), timedOut ? '主循环超时' : '主循环被取消（AbortSignal）');
        }
        return failedResult('model_error', `模型调用失败：${compactAgentProtocolError(error)}`);
      }
      if (internalSignal.aborted) {
        return failedResult(abortStatus(), timedOut ? '主循环超时' : '主循环被取消（AbortSignal）');
      }
      const rawText = typeof raw === 'string' ? raw : String(raw ?? '');

      // Parse; malformed output gets a bounded correction turn (no iteration spent).
      let action: ReturnType<typeof parseAgentMainOutput>;
      try {
        action = parseAgentMainOutput(rawText, prefill, allowSpawn);
      } catch (error) {
        const reason = compactAgentProtocolError(error);
        protocolRejections += 1;
        emit('protocol_correction', currentIteration, reason);
        if (protocolRejections > maxProtocolRetries) {
          return failedResult('protocol_exhausted', `连续 ${maxProtocolRetries + 1} 次输出不合规：${reason}`);
        }
        messages.push({ role: 'assistant', content: rawText || '(空输出)' });
        messages.push({
          role: 'user',
          content: renderAgentCorrectionGuide({
            reason,
            allowSpawnSubagent: allowSpawn,
            hasExecutableTurn: input.hasExecutableTurn ?? true,
            latestUserMessageId: input.latestUserMessageId ?? null,
            moduleRevisions: input.moduleRevisions,
          }),
        });
        continue;
      }
      emit('model_output', currentIteration, describeAgentActionLabel(action), action.kind);

      if (action.kind === 'tools') {
        if (toolBatchesUsed >= budget.maxReads) {
          messages.push({
            role: 'user',
            content: `read/search 工具批次已达上限（${budget.maxReads} 批）。请基于已有工具结果直接输出决策动作（open_round / finalize / block），不要再调阅。`,
          });
          emit('tool_result', currentIteration, 'tool budget exhausted');
          continue;
        }
        toolBatchesUsed += 1;
        try {
          const executed = await executeAgentToolCalls(action.calls, ports, { signal: internalSignal, granted });
          emit('tool_result', currentIteration, executed.expandedReads.join('；') || executed.text.slice(0, 200));
          messages.push({ role: 'assistant', content: rawText });
          messages.push({ role: 'user', content: executed.text });
        } catch (error) {
          if (isAbortLikeMain(error, internalSignal)) {
            return failedResult(abortStatus(), timedOut ? '主循环超时' : '主循环被取消（AbortSignal）');
          }
          messages.push({ role: 'assistant', content: rawText });
          messages.push({ role: 'user', content: `工具执行失败：${compactAgentProtocolError(error)}。请修正后重新输出，或直接输出决策动作。` });
        }
        continue;
      }

      // Every decision action below consumes one budget iteration.
      iteration += 1;

      if (action.kind === 'spawn_subagent') {
        const outcomes: AgentMainLoopDelegationOutcome[] = [];
        for (const delegation of action.delegations) {
          if (internalSignal.aborted) {
            break;
          }
          const name = delegation.agentName;
          const perAgentUsed = perAgent.get(name) ?? 0;
          if (delegationsUsed >= budget.maxDelegations) {
            outcomes.push({ agentName: name, ok: false, summary: '', detail: '', rejectedReason: `派工总数已达上限 ${budget.maxDelegations}，本次未执行` });
            continue;
          }
          if (perAgentUsed >= budget.maxSameAgent) {
            outcomes.push({ agentName: name, ok: false, summary: '', detail: '', rejectedReason: `同一代理 ${name} 已达上限 ${budget.maxSameAgent} 次，本次未执行` });
            continue;
          }
          delegationsUsed += 1;
          perAgent.set(name, perAgentUsed + 1);
          const subagentPrompt = defaultSubagentSystemPrompt(name);
          const result = await runContinuationSubagent({
            agentName: name,
            prompt: delegation.prompt,
            reads: delegation.reads,
            systemPrompt: subagentPrompt,
            modelCall: input.subagentModelCall ?? input.modelCall,
            ports,
            signal: internalSignal,
            timeoutMs: input.subagentTimeoutMs,
            maxToolRounds: budget.maxExtraReads,
            // Material-writer roles may commit sql/delta write sets when the
            // host opted in (P0-05); every other delegation stays read-only.
            ...(input.allowSubagentWrites === true && isSubagentWritableAgent(name) ? { allowWrites: true } : {}),
            onEvent: (subEvent): void => {
              emit('subagent_result', iteration, `${name}: ${subEvent.type}${subEvent.detail ? ` — ${subEvent.detail}` : ''}`);
            },
          });
          const detail = [
            result.detail,
            result.findings.length ? `发现：${result.findings.join('；')}` : '',
            result.writeStatements?.length ? `已落库写入 ${result.writeStatements.length} 条：${(result.writeReceipts ?? []).join('；')}` : '',
          ]
            .filter(Boolean)
            .join('\n');
          outcomes.push({
            agentName: name,
            ok: result.ok,
            summary: result.summary,
            detail,
            rejectedReason: result.ok ? '' : (result.rejectionReason ?? result.outcome),
          });
          emit('subagent_result', iteration, `${name}: ${result.outcome} — ${result.summary}`);
        }
        if (internalSignal.aborted) {
          return failedResult(abortStatus(), timedOut ? '主循环超时' : '主循环被取消（AbortSignal）');
        }
        granted.clear();
        messages.push({ role: 'assistant', content: rawText });
        messages.push({ role: 'user', content: renderAgentToolResults(outcomes) });
        continue;
      }

      if (action.kind === 'write_sql') {
        const written = await stageWriteSafe({
          sql: action.sql,
          role: 'main',
          source: 'main_write',
          reason: action.thought || undefined,
        });
        if (internalSignal.aborted) {
          return failedResult(abortStatus(), timedOut ? '主循环超时' : '主循环被取消（AbortSignal）');
        }
        emit('write_result', iteration, `${written.status}: ${written.message}`);
        if (written.status !== 'rejected') {
          granted.clear();
        }
        messages.push({ role: 'assistant', content: rawText });
        messages.push({
          role: 'user',
          content: `【写入回执】状态：${written.status}；${written.message}${written.receipt ? `；回执：${written.receipt}` : ''}\n只有 staged/committed 回执证明已保存；被拒时按回执修正，不要原样重发。`,
        });
        continue;
      }

      if (action.kind === 'correct_materials') {
        const corrected = await stageWriteSafe({
          sql: action.sql ?? '',
          role: 'main',
          source: 'correct_materials',
          reason: action.reason,
          settlementStartIndex: action.settlementStartIndex,
          userMessageId: action.userMessageId,
        });
        if (internalSignal.aborted) {
          return failedResult(abortStatus(), timedOut ? '主循环超时' : '主循环被取消（AbortSignal）');
        }
        emit('write_result', iteration, `${corrected.status}: ${corrected.message}`);
        if (corrected.status !== 'rejected') {
          granted.clear();
        }
        messages.push({ role: 'assistant', content: rawText });
        messages.push({
          role: 'user',
          content: `【纠正回执】状态：${corrected.status}；${corrected.message}${corrected.receipt ? `；回执：${corrected.receipt}` : ''}。保存成功后再 open_round，不要对同一超限范围原样重发。`,
        });
        continue;
      }

      if (action.kind === 'calibrate_progress') {
        const applied = applyCalibrateProgress(progress, action);
        progress = applied.progress;
        emit(
          'progress_calibrated',
          iteration,
          `stage=${progress.stageId} revision=${progress.revision} completedTurns=${progress.completedTurns} delta=${action.progressDelta ?? 0}`,
          action.kind,
        );
        if (applied.stageCompletedNow) {
          emit('stage_completed', iteration, `stage ${action.stageId} completed`);
        }
        await recordCacheSafe('progress_calibration', action.progressDelta, action.reason);
        await maybeCheckpoint('calibrate_progress');
        messages.push({ role: 'assistant', content: rawText });
        messages.push({
          role: 'user',
          content: `【进度校准回执】${JSON.stringify({ status: 'committed', stageId: progress.stageId, revision: progress.revision, currentTurnId: progress.currentTurnId, completedTurns: progress.completedTurns, stageCompleted: progress.stageCompleted })}`,
        });
        continue;
      }

      if (action.kind === 'open_round') {
        let turnInstruction: AgentOpenRoundTurnInstruction = {
          focus: action.focus,
          summary: action.summary,
          dispatchWebResearcher: action.dispatchWebResearcher,
          instruction: action.focus,
        };
        // Fixed opening workflow (P0-05 master parity): when the host wires
        // `runOpeningWorkflow`, open_round runs context maintenance → storyArc
        // → planning → instruction composition → final review (→ web research
        // when dispatched) and the composed instruction replaces bare focus.
        // Any workflow failure falls back to the focus verbatim.
        if (ports.runOpeningWorkflow && !internalSignal.aborted) {
          try {
            const workflow = await ports.runOpeningWorkflow({
              focus: action.focus,
              summary: action.summary,
              dispatchWebResearcher: action.dispatchWebResearcher,
              iteration,
              signal: internalSignal,
            });
            for (const step of workflow.steps ?? []) {
              emit('workflow_step', iteration, `${step.agentName}: ${step.status} — ${step.summary}`);
            }
            const composed = workflow.instruction?.trim() ?? '';
            if (composed && !internalSignal.aborted) {
              turnInstruction = {
                focus: action.focus,
                summary: workflow.summary?.trim() || action.summary,
                dispatchWebResearcher: action.dispatchWebResearcher,
                instruction: composed,
                ...(workflow.steps ? { workflowSteps: workflow.steps } : {}),
                ...(workflow.constraints !== undefined ? { constraints: workflow.constraints } : {}),
              };
            }
          } catch {
            // Workflow failure is non-fatal: yield the focus as before.
          }
        }
        emit('open_round_yield', iteration, turnInstruction.instruction);
        await maybeCheckpoint('open_round');
        const handoff = await summarizeHandoffSafe('open_round_yield');
        if (input.hostGenerate) {
          let reply: string;
          try {
            reply = await input.hostGenerate(turnInstruction);
          } catch (error) {
            if (internalSignal.aborted || isAbortLikeMain(error, internalSignal)) {
              return failedResult(abortStatus(), timedOut ? '主循环超时' : '主循环被取消（AbortSignal）');
            }
            // Host generation failed: yield so the caller can retry/resume cleanly.
            emit('open_round_yield', iteration, `hostGenerate failed: ${compactAgentProtocolError(error)}`);
            return {
              ...baseResult(),
              status: 'open_round_yield',
              turnInstruction,
              resumeState: snapshotResume(handoff),
              ...(handoff !== undefined ? { handoffSummary: handoff } : {}),
            };
          }
          if (internalSignal.aborted) {
            return failedResult(abortStatus(), timedOut ? '主循环超时' : '主循环被取消（AbortSignal）');
          }
          messages.push({ role: 'assistant', content: rawText });
          messages.push({ role: 'user', content: `【宿主生成回复】\n${reply}` });
          emit('host_reply', iteration, reply.slice(0, 300));
          granted.clear();
          continue;
        }
        return {
          ...baseResult(),
          status: 'open_round_yield',
          turnInstruction,
          resumeState: snapshotResume(handoff),
          ...(handoff !== undefined ? { handoffSummary: handoff } : {}),
        };
      }

      if (action.kind === 'finalize') {
        if (action.constraints && ports.stageWrite) {
          const registered = await stageWriteSafe({
            sql: '',
            role: 'finalize',
            source: 'finalize_constraints',
            constraints: action.constraints,
          });
          emit('write_result', iteration, `constraints ${registered.status}: ${registered.message}`);
          if (registered.status === 'rejected' && iteration < budget.maxIterations) {
            messages.push({ role: 'assistant', content: rawText });
            messages.push({
              role: 'user',
              content: `【约束登记被拒】${registered.message}。finalize 未被采纳，请修正 constraints（只写增量，retire 精确引用活跃条目）后重新 finalize；没有合法登记就去掉 constraints 直接交付。`,
            });
            continue;
          }
          // Last-iteration rejection downgrades to a warning (upstream parity):
          // never let a constraints problem burn the only delivery chance.
        }
        await recordCacheSafe('finalized', undefined, action.summary);
        emit('finalized', iteration, action.summary);
        return {
          ...baseResult(),
          status: 'finalized',
          instruction: action.instruction,
          summary: action.summary,
          constraints: action.constraints,
        };
      }

      // block
      const handoff = await summarizeHandoffSafe('blocked');
      emit('blocked', iteration, action.reason);
      return {
        ...baseResult(),
        status: 'blocked',
        reason: action.reason,
        unresolved: action.unresolved,
        resumeState: snapshotResume(handoff),
        ...(handoff !== undefined ? { handoffSummary: handoff } : {}),
      };
    }
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
    if (input.signal) {
      input.signal.removeEventListener('abort', onExternalAbort);
    }
  }
}

/** Object wrapper with injected defaults, matching the upstream planner class shape. */
export class ContinuationAgentMainLoop {
  private readonly defaultModelCall: AgentModelCaller | undefined;
  private readonly defaultPorts: AgentToolRuntimePorts | undefined;

  constructor(deps?: { readonly modelCall?: AgentModelCaller; readonly ports?: AgentToolRuntimePorts }) {
    this.defaultModelCall = deps?.modelCall;
    this.defaultPorts = deps?.ports;
  }

  async run(input: ContinuationAgentMainLoopInput): Promise<ContinuationAgentMainLoopResult> {
    const modelCall = input.modelCall ?? this.defaultModelCall;
    if (!modelCall) {
      return {
        status: 'model_error',
        reason: 'AgentMainLoop 缺少模型调用端口：input.modelCall 与默认模型端口均未装配',
        iterations: 0,
        toolRounds: 0,
        delegationsUsed: 0,
        protocolRejections: 0,
        progress: createInitialProgress(input.progress),
        events: [],
        resumeState: {
          messages: [],
          progress: createInitialProgress(input.progress),
          iterationsUsed: 0,
          delegationsUsed: 0,
          toolBatchesUsed: 0,
        },
      };
    }
    return runContinuationAgentMainLoop({ ...input, modelCall, ports: input.ports ?? this.defaultPorts ?? {} });
  }
}
