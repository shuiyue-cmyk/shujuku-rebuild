/**
 * service/agent/agent-choice-engine.ts — 世界书 Agent「决策模型」执行引擎。
 *
 * 与 LLM 引擎完全互斥：本模块只负责组批、并发请求、重试、评分和筛选，
 * 只返回计划与放行引用，不修改世界书、不触发接管/恢复、不回退到 LLM。
 */
import type { AgentWorldbookControl_ACU } from '../../shared/models/agent-worldbook-model';
import type { AgentChoiceSettings_ACU } from '../../shared/agent-choice-defaults';
import type { StrictLorebookReadContext_ACU } from '../worldbook/pipeline';
import { abortableDelay } from '../../shared/abortable-delay';
import { logWarn_ACU } from '../../shared/utils';
import { countTextTokens_ACU } from '../ai/token-counter';
import { normalizePlotTask_ACU } from '../plot/plot-logic';
import { isDecisionRecallPlotTask_ACU } from '../decision-recall/decision-recall-plot-task';
import { readErrorMessage_ACU, runWithDeadline_ACU } from '../optimization/decision-gate';
import { normalizeAgentContextSettings_ACU } from './agent-prompt-template';
import { rankAgentWorldbookCandidates_ACU } from './agent-worldbook-ranking';
import {
  acquireDecisionRequestScope_ACU,
  buildDecisionAuthHeaders_ACU,
  sanitizeDecisionError_ACU,
} from '../settings/decision-api-preset-service';
import {
  readAgentChoiceSettings_ACU,
  resolveAgentChoiceEndpoint_ACU,
  sanitizeAgentChoiceError_ACU,
} from './agent-choice-settings';
import {
  buildAgentChoiceState_ACU,
  buildEntryChoiceBatchBody_ACU,
  buildTaskChoiceBatchBody_ACU,
  chunkItems_ACU,
  interpretEntryChoiceBatchResponse_ACU,
  interpretTaskChoiceBatchResponse_ACU,
  selectScoredAgentChoiceEntries_ACU,
  type AgentChoiceChannelSelection_ACU,
  type AgentChoiceEntryItem_ACU,
  type AgentChoiceRequestBody_ACU,
  type AgentChoiceTaskItem_ACU,
} from './agent-choice-scoring';
import {
  EmptyAgentDecisionResponseError_ACU,
  agentWorldbookRefKey_ACU,
  buildTaskContextText_ACU,
  collectWorldbookCandidatePool_ACU,
  emptyAgentDecision_ACU,
  formatRecentContextByAiLayers_ACU,
  resolveAgentContextMessages_ACU,
  shouldSendPlotTaskToAgent_ACU,
  sortEffectiveTasks_ACU,
  validateAndTopoSortTaskGraph_ACU,
  type AgentDecisionResult_ACU,
  type AgentTaskPlanItem_ACU,
  type AgentWorldbookDecisionCandidate_ACU,
  type AgentWorldbookRef_ACU,
} from './agent-decision-shared';

const NON_RETRYABLE_STATUSES_ACU = new Set([400, 401, 402, 403, 404, 413, 422]);
const FATAL_STATUSES_ACU = new Set([401, 402, 403, 404]);

export interface AgentChoiceStageStats_ACU {
  stage: 'task' | 'finalGeneration' | 'taskEntries';
  taskId?: string;
  requests: number;
  retries: number;
  durationMs: number;
}

export interface AgentChoiceDiagnostics_ACU {
  simulatedCandidates: boolean;
  snapshotActive: boolean;
  totalRequests: number;
  stageStats: AgentChoiceStageStats_ACU[];
  bodySelection?: AgentChoiceChannelSelection_ACU;
  taskSelections: Record<string, AgentChoiceChannelSelection_ACU>;
  taskDecisions: Array<{ taskId: string; name: string; run: boolean; reason: string }>;
}

export interface AgentChoiceRunDeps_ACU {
  fetch?: typeof fetch;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  settings?: AgentChoiceSettings_ACU;
  snapshotOverride?: { active: boolean; books?: Record<string, any[]> };
  now?: () => number;
}

export class AgentChoiceError_ACU extends Error {
  readonly code: string;
  readonly status?: number;
  constructor(code: string, message?: string, status?: number) {
    super(message || code);
    this.code = code;
    this.status = status;
  }
}

interface HttpBatchOutcome_ACU {
  kind: 'ok' | 'empty_body' | 'http_error' | 'network_error' | 'timeout' | 'aborted';
  payload?: unknown;
  status?: number;
  retryable: boolean;
  fatal: boolean;
  errorCode: string;
}

class RequestBudgetTracker_ACU {
  used = 0;
  readonly limit: number;
  constructor(limit: number) {
    this.limit = Math.max(1, Math.trunc(limit) || 1);
  }
  remaining(): number {
    return Math.max(0, this.limit - this.used);
  }
  assertCanReserve(needed: number, stageLabel: string): void {
    if (this.used + needed > this.limit) {
      throw new AgentChoiceError_ACU(
        'request_budget_exhausted',
        `决策请求数超过上限（${stageLabel}需要至少 ${this.used + needed} 次，上限 ${this.limit} 次）`,
      );
    }
  }
  consume(needed = 1): void {
    if (this.used + needed > this.limit) {
      throw new AgentChoiceError_ACU(
        'request_budget_exhausted',
        `决策请求数超过上限（已用 ${this.used} 次，上限 ${this.limit} 次）`,
      );
    }
    this.used += needed;
  }
}

async function runWithConcurrency_ACU<T>(
  items: readonly T[],
  concurrency: number,
  signal: AbortSignal,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  let nextIndex = 0;
  const workerCount = Math.min(Math.max(1, concurrency), items.length);
  await Promise.all(Array.from({ length: workerCount }, async () => {
    while (nextIndex < items.length && !signal.aborted) {
      const current = nextIndex++;
      await worker(items[current]);
    }
  }));
}

function retryDelayMs_ACU(attempt: number, status?: number): number {
  return (status === 429 ? 1000 : 400) * (attempt + 1);
}

function makeAbortError_ACU(
  parentSignal: AbortSignal | null | undefined,
  totalTimedOut: () => boolean,
  fatalError: () => AgentChoiceError_ACU | null,
): Error {
  if (parentSignal?.aborted) return new AgentChoiceError_ACU('agent_decision_aborted', 'agent_decision_aborted');
  if (totalTimedOut()) return new AgentChoiceError_ACU('choice_total_timeout', '决策模型总时长超过时限');
  const fatal = fatalError();
  if (fatal) return fatal;
  return new AgentChoiceError_ACU('choice_cancelled', '决策批次已取消');
}

function toEntryItems_ACU(
  candidates: readonly AgentWorldbookDecisionCandidate_ACU[],
): AgentChoiceEntryItem_ACU[] {
  return candidates.map((candidate, index) => ({
    bookName: candidate.bookName,
    uid: candidate.uid,
    candidateOrder: index,
    description: candidate.description,
    triggerWhen: candidate.triggerWhen,
    keys: candidate.keys,
  }));
}

async function hydrateCandidateTokens_ACU(
  candidates: readonly AgentWorldbookDecisionCandidate_ACU[],
  entries: AgentChoiceEntryItem_ACU[],
  cache: Map<string, number>,
): Promise<void> {
  const byKey = new Map(candidates.map(c => [agentWorldbookRefKey_ACU(c.bookName, c.uid), c]));
  await Promise.all(entries.map(async (entry) => {
    const key = agentWorldbookRefKey_ACU(entry.bookName, entry.uid);
    const cached = cache.get(key);
    if (cached !== undefined) {
      entry.tk = cached;
      return;
    }
    const candidate = byKey.get(key);
    const tk = await countTextTokens_ACU(candidate?.content || candidate?.comment || entry.description);
    cache.set(key, tk);
    entry.tk = tk;
  }));
}

export async function runAgentChoiceDecision_ACU(params: {
  control: AgentWorldbookControl_ACU;
  userMessage: string;
  sharedContext: Record<string, any>;
  enabledTasks: any[];
  executionMode: 'sequential' | 'concurrent';
  requireCompleteDecision?: boolean;
  signal?: AbortSignal | null;
}, deps: AgentChoiceRunDeps_ACU = {}): Promise<{ result: AgentDecisionResult_ACU; diagnostics: AgentChoiceDiagnostics_ACU }> {
  const originalTasks = Array.isArray(params.enabledTasks) ? params.enabledTasks : [];
  const settings = deps.settings ?? readAgentChoiceSettings_ACU();
  const endpoint = resolveAgentChoiceEndpoint_ACU(settings);
  const now = deps.now ?? (() => Date.now());
  const emptyDiagnostics: AgentChoiceDiagnostics_ACU = {
    simulatedCandidates: false,
    snapshotActive: false,
    totalRequests: 0,
    stageStats: [],
    taskSelections: {},
    taskDecisions: [],
  };

  if (endpoint.status !== 'ok') {
    const message = endpoint.message || (endpoint.endpointError
      ? `决策模型接口地址无效：${endpoint.endpointError}`
      : `决策模型缺少${endpoint.missing}`);
    if (params.requireCompleteDecision) throw new AgentChoiceError_ACU('choice_config_incomplete', message);
    return { result: emptyAgentDecision_ACU(originalTasks, 'choice_config_incomplete'), diagnostics: emptyDiagnostics };
  }

  const contextSettings = normalizeAgentContextSettings_ACU(params.control.contextSettings);
  const readContext = params.sharedContext?.worldbookReadContext as StrictLorebookReadContext_ACU | undefined;
  const recentContext = formatRecentContextByAiLayers_ACU(
    resolveAgentContextMessages_ACU(params.sharedContext, 'recentContextMessages'),
    contextSettings.decisionRecentContextCharLimit,
  ) || String(params.sharedContext?.seedContentForConditional || '').trim();

  if (params.signal?.aborted) {
    throw new AgentChoiceError_ACU('agent_decision_aborted', 'agent_decision_aborted');
  }

  const poolResult = await collectWorldbookCandidatePool_ACU(readContext, {
    excludePending: true,
    snapshotOverride: deps.snapshotOverride,
  });
  emptyDiagnostics.simulatedCandidates = poolResult.simulatedCandidates;
  emptyDiagnostics.snapshotActive = poolResult.snapshotActive;

  if (params.signal?.aborted) {
    throw new AgentChoiceError_ACU('agent_decision_aborted', 'agent_decision_aborted');
  }
  if (poolResult.candidates.length === 0) {
    return {
      result: emptyAgentDecision_ACU(originalTasks, 'empty_worldbook_scope'),
      diagnostics: emptyDiagnostics,
    };
  }

  const normalizedTasks = originalTasks.map((task, index) => normalizePlotTask_ACU(task, { index, fallbackTask: task }));
  const selectableTasks = normalizedTasks.filter(task => task?.agentControl?.selectable !== false);
  const decidableTasks = selectableTasks.filter(task => shouldSendPlotTaskToAgent_ACU(task));
  const userOrderedTasks = selectableTasks.filter(task => !shouldSendPlotTaskToAgent_ACU(task));

  const fetchImpl = deps.fetch ?? globalThis.fetch;
  const sleep = deps.sleep ?? abortableDelay;
  const apiKey = endpoint.apiKey.replace(/[\r\n\0]+/g, '').trim();
  const budget = new RequestBudgetTracker_ACU(settings.maxRequestsPerRun);
  const tokenCache = new Map<string, number>();

  const requestScope = acquireDecisionRequestScope_ACU('agentChoice', endpoint.presetId, params.signal);
  const runController = new AbortController();
  let totalTimedOut = false;
  let fatalError: AgentChoiceError_ACU | null = null;
  let sawEmptyBody = false;

  const stopRun = (error?: AgentChoiceError_ACU) => {
    if (error && !fatalError) fatalError = error;
    if (!runController.signal.aborted) runController.abort();
  };
  const onParentAbort = () => stopRun();
  requestScope.signal.addEventListener('abort', onParentAbort, { once: true });
  const totalTimer = setTimeout(() => {
    totalTimedOut = true;
    stopRun();
  }, settings.totalTimeoutMs);

  const stageStats: AgentChoiceStageStats_ACU[] = [];
  let bodySelection: AgentChoiceChannelSelection_ACU | undefined;
  const taskSelections: Record<string, AgentChoiceChannelSelection_ACU> = {};
  const taskDecisions: Array<{ taskId: string; name: string; run: boolean; reason: string }> = [];

  const sendBatchRequest = async (body: AgentChoiceRequestBody_ACU): Promise<HttpBatchOutcome_ACU> => {
    if (runController.signal.aborted || !requestScope.isCurrent()) {
      return { kind: 'aborted', retryable: false, fatal: false, errorCode: 'choice_cancelled' };
    }
    const headers = buildDecisionAuthHeaders_ACU(apiKey);

    const outcome = await runWithDeadline_ACU<HttpBatchOutcome_ACU>(
      { timeoutMs: settings.requestTimeoutMs, signal: runController.signal },
      async requestSignal => {
        const response = await fetchImpl(endpoint.url, {
          method: 'POST',
          redirect: 'error',
          credentials: 'omit',
          headers,
          body: JSON.stringify(body),
          signal: requestSignal,
        });
        if (!response.ok) {
          const safeReason = sanitizeAgentChoiceError_ACU(await readErrorMessage_ACU(response), apiKey);
          const status = response.status;
          logWarn_ACU(`[Agent决策模型] HTTP ${status}${safeReason ? `：${safeReason}` : ''}`);
          return {
            kind: 'http_error',
            status,
            retryable: !NON_RETRYABLE_STATUSES_ACU.has(status),
            fatal: FATAL_STATUSES_ACU.has(status),
            errorCode: status === 429 ? 'choice_rate_limited' : `choice_http_${status}`,
          };
        }
        let text = '';
        if (typeof response.text === 'function') {
          text = await response.text();
          if (!text.trim()) {
            return { kind: 'empty_body', retryable: true, fatal: false, errorCode: 'empty_agent_response' };
          }
          try {
            return { kind: 'ok', payload: JSON.parse(text), retryable: false, fatal: false, errorCode: '' };
          } catch {
            return { kind: 'network_error', retryable: true, fatal: false, errorCode: 'invalid_choice_json' };
          }
        }
        const json = await response.json();
        return { kind: 'ok', payload: json, retryable: false, fatal: false, errorCode: '' };
      },
    );

    if (outcome.ok && outcome.value) {
      if (!requestScope.isCurrent()) {
        return { kind: 'aborted', retryable: false, fatal: false, errorCode: 'choice_cancelled' };
      }
      return outcome.value;
    }
    if (runController.signal.aborted || !requestScope.isCurrent()) {
      return { kind: 'aborted', retryable: false, fatal: false, errorCode: 'choice_cancelled' };
    }
    if (outcome.failure === '超时未响应') {
      return { kind: 'timeout', retryable: false, fatal: false, errorCode: 'choice_request_timeout' };
    }
    if (outcome.failure === '已取消') {
      return { kind: 'aborted', retryable: false, fatal: false, errorCode: 'choice_cancelled' };
    }
    return { kind: 'network_error', retryable: true, fatal: false, errorCode: sanitizeDecisionError_ACU('choice_network_error', apiKey) };
  };

  const executeTaskBatches = async (
    tasks: readonly AgentChoiceTaskItem_ACU[],
    state: string,
    reservedAfterStage: number,
  ): Promise<Map<string, boolean>> => {
    const batches = chunkItems_ACU(tasks, settings.batchSize);
    if (batches.length === 0) return new Map();
    budget.assertCanReserve(batches.length + reservedAfterStage, '任务判断');

    const startedAt = now();
    let requests = 0;
    let retries = 0;
    const decisions = new Map<string, boolean>();
    let batchError: AgentChoiceError_ACU | null = null;

    await runWithConcurrency_ACU(batches, settings.concurrency, runController.signal, async (initialBatch) => {
      let pending = initialBatch.slice();
      for (let attempt = 0; attempt <= settings.maxRetries && pending.length > 0; attempt++) {
        if (runController.signal.aborted) return;
        if (attempt > 0) retries += 1;
        try {
          budget.consume(1);
        } catch (err) {
          const budgetErr = err instanceof AgentChoiceError_ACU ? err : new AgentChoiceError_ACU('request_budget_exhausted');
          if (!batchError) batchError = budgetErr;
          stopRun(budgetErr);
          return;
        }
        requests += 1;
        const { body, keyToTaskId } = buildTaskChoiceBatchBody_ACU(endpoint.model, state, pending);
        const outcome = await sendBatchRequest(body);
        if (outcome.kind === 'aborted') return;
        if (outcome.kind === 'empty_body') {
          if (attempt >= settings.maxRetries) {
            sawEmptyBody = true;
            const err = new EmptyAgentDecisionResponseError_ACU('empty_agent_response');
            if (!batchError) batchError = new AgentChoiceError_ACU('empty_agent_response', err.message);
            stopRun();
            return;
          }
          await sleep(retryDelayMs_ACU(attempt), runController.signal).catch((): undefined => undefined);
          continue;
        }
        if (outcome.kind !== 'ok') {
          const err = new AgentChoiceError_ACU(outcome.errorCode, outcome.errorCode, outcome.status);
          if (outcome.fatal || !outcome.retryable || attempt >= settings.maxRetries) {
            if (!batchError) batchError = err;
            stopRun(err);
            return;
          }
          await sleep(retryDelayMs_ACU(attempt, outcome.status), runController.signal).catch((): undefined => undefined);
          continue;
        }

        const parsed = interpretTaskChoiceBatchResponse_ACU(outcome.payload, keyToTaskId);
        for (const [taskId, run] of parsed.decisions.entries()) {
          decisions.set(taskId, run);
        }
        if (parsed.missingKeys.length === 0) return;
        const missingIds = new Set(parsed.missingKeys.map(k => keyToTaskId.get(k)).filter((id): id is string => !!id));
        pending = pending.filter(task => missingIds.has(task.taskId));
        if (attempt >= settings.maxRetries) {
          const err = new AgentChoiceError_ACU('incomplete_choice_response', `任务判断缺答 ${pending.length} 项`);
          if (!batchError) batchError = err;
          stopRun(err);
          return;
        }
      }
    });

    stageStats.push({ stage: 'task', requests, retries, durationMs: Math.max(0, now() - startedAt) });
    if (runController.signal.aborted && !batchError) throw makeAbortError_ACU(requestScope.signal, () => totalTimedOut, () => fatalError);
    if (sawEmptyBody && !fatalError && (!batchError || batchError.code === 'empty_agent_response')) {
      throw new EmptyAgentDecisionResponseError_ACU('empty_agent_response');
    }
    if (batchError) throw batchError;
    if (decisions.size < tasks.length) {
      throw new AgentChoiceError_ACU('incomplete_choice_response', `任务判断不完整：${decisions.size}/${tasks.length}`);
    }
    return decisions;
  };

  const executeEntryBatches = async (
    entries: readonly AgentChoiceEntryItem_ACU[],
    state: string,
    purposeLabel: string,
    stage: 'finalGeneration' | 'taskEntries',
    taskId: string | undefined,
    reservedAfterStage: number,
  ): Promise<Map<string, number>> => {
    const batches = chunkItems_ACU(entries, settings.batchSize);
    if (batches.length === 0) return new Map();
    budget.assertCanReserve(batches.length + reservedAfterStage, taskId ? `任务 ${taskId} 选条` : '正文选条');

    const startedAt = now();
    let requests = 0;
    let retries = 0;
    const scoreMap = new Map<string, number>();
    let batchError: AgentChoiceError_ACU | null = null;

    await runWithConcurrency_ACU(batches, settings.concurrency, runController.signal, async (initialBatch) => {
      let pending = initialBatch.slice();
      for (let attempt = 0; attempt <= settings.maxRetries && pending.length > 0; attempt++) {
        if (runController.signal.aborted) return;
        if (attempt > 0) retries += 1;
        try {
          budget.consume(1);
        } catch (err) {
          const budgetErr = err instanceof AgentChoiceError_ACU ? err : new AgentChoiceError_ACU('request_budget_exhausted');
          if (!batchError) batchError = budgetErr;
          stopRun(budgetErr);
          return;
        }
        requests += 1;
        const { body, keyToRefKey } = buildEntryChoiceBatchBody_ACU(endpoint.model, state, pending, purposeLabel);
        const outcome = await sendBatchRequest(body);
        if (outcome.kind === 'aborted') return;
        if (outcome.kind === 'empty_body') {
          if (attempt >= settings.maxRetries) {
            sawEmptyBody = true;
            if (!batchError) batchError = new AgentChoiceError_ACU('empty_agent_response', 'empty_agent_response');
            stopRun();
            return;
          }
          await sleep(retryDelayMs_ACU(attempt), runController.signal).catch((): undefined => undefined);
          continue;
        }
        if (outcome.kind !== 'ok') {
          const err = new AgentChoiceError_ACU(outcome.errorCode, outcome.errorCode, outcome.status);
          if (outcome.fatal || !outcome.retryable || attempt >= settings.maxRetries) {
            if (!batchError) batchError = err;
            stopRun(err);
            return;
          }
          await sleep(retryDelayMs_ACU(attempt, outcome.status), runController.signal).catch((): undefined => undefined);
          continue;
        }

        const parsed = interpretEntryChoiceBatchResponse_ACU(outcome.payload, keyToRefKey);
        for (const [refKey, scored] of parsed.scores.entries()) {
          scoreMap.set(refKey, scored.score);
        }
        if (parsed.missingKeys.length === 0) return;
        const missingRefKeys = new Set(parsed.missingKeys.map(k => keyToRefKey.get(k)).filter((k): k is string => !!k));
        pending = pending.filter(entry => missingRefKeys.has(agentWorldbookRefKey_ACU(entry.bookName, entry.uid)));
        if (attempt >= settings.maxRetries) {
          const err = new AgentChoiceError_ACU('incomplete_choice_response', `条目评分缺答 ${pending.length} 项`);
          if (!batchError) batchError = err;
          stopRun(err);
          return;
        }
      }
    });

    stageStats.push({ stage, ...(taskId ? { taskId } : {}), requests, retries, durationMs: Math.max(0, now() - startedAt) });
    if (runController.signal.aborted && !batchError) throw makeAbortError_ACU(requestScope.signal, () => totalTimedOut, () => fatalError);
    if (sawEmptyBody && !fatalError && (!batchError || batchError.code === 'empty_agent_response')) {
      throw new EmptyAgentDecisionResponseError_ACU('empty_agent_response');
    }
    if (batchError) throw batchError;
    if (scoreMap.size < entries.length) {
      throw new AgentChoiceError_ACU('incomplete_choice_response', `条目评分不完整：${scoreMap.size}/${entries.length}`);
    }
    return scoreMap;
  };

  try {
    const taskContextForBody = params.executionMode === 'concurrent' ? '' : buildTaskContextText_ACU(originalTasks);
    const rankedBodyCandidates = rankAgentWorldbookCandidates_ACU(poolResult.candidates, {
      userInput: params.userMessage,
      recentContext,
      taskContext: taskContextForBody,
    }).slice(0, contextSettings.decisionWorldbookCandidateLimit);
    const bodyEntries = toEntryItems_ACU(rankedBodyCandidates);
    const bodyBatchCount = chunkItems_ACU(bodyEntries, settings.batchSize).length;
    const maxEntriesPerChannel = params.control.maxEntriesPerChannel || { plot: 20, tableFill: 20, finalGeneration: 20 };

    if (params.executionMode === 'concurrent') {
      const bodyState = buildAgentChoiceState_ACU({
        purpose: '撰写本轮正文需要哪些世界书设定条目',
        userMessage: params.userMessage,
        recentContext,
      });
      const bodyScores = await executeEntryBatches(bodyEntries, bodyState, '撰写本轮正文', 'finalGeneration', undefined, 0);
      await hydrateCandidateTokens_ACU(rankedBodyCandidates, bodyEntries, tokenCache);
      bodySelection = selectScoredAgentChoiceEntries_ACU(bodyEntries, bodyScores, {
        threshold: settings.threshold,
        maxEntries: maxEntriesPerChannel.finalGeneration,
        maxTkBudget: contextSettings.greenlightMaxTkBudget,
        minTkBudget: contextSettings.greenlightMinTkBudget,
      });

      const diagnostics: AgentChoiceDiagnostics_ACU = {
        simulatedCandidates: poolResult.simulatedCandidates,
        snapshotActive: poolResult.snapshotActive,
        totalRequests: budget.used,
        stageStats,
        bodySelection,
        taskSelections: {},
        taskDecisions: [],
      };
      return {
        result: {
          active: true,
          taskPlan: [],
          plotGreenlights: {},
          finalGenerationGreenlights: bodySelection.refs,
          effectiveTasks: originalTasks,
        },
        diagnostics,
      };
    }

    // ── 串行接管模式 ──
    const taskItems: AgentChoiceTaskItem_ACU[] = decidableTasks.map(task => ({
      taskId: String(task.id).trim(),
      name: String(task.name || task.id || '').trim(),
      description: String(task.description || '').trim(),
      triggerWhen: String(task.triggerWhen || '').trim(),
    }));

    const taskDecisionMap = taskItems.length > 0
      ? await executeTaskBatches(
        taskItems,
        buildAgentChoiceState_ACU({
          purpose: '判断本轮剧情需要执行哪些任务（保留用户原阶段和顺序）',
          userMessage: params.userMessage,
          recentContext,
        }),
        bodyBatchCount,
      )
      : new Map<string, boolean>();

    const plan: AgentTaskPlanItem_ACU[] = [];
    const selectedDecidableTasks: any[] = [];
    for (const task of decidableTasks) {
      const taskId = String(task.id).trim();
      const run = taskDecisionMap.get(taskId) === true;
      plan.push({
        taskId,
        run,
        effectiveStage: task.stage || 1,
        effectiveOrder: task.order || 0,
        mode: 'sequential',
        reason: run ? '决策模型判定执行' : '决策模型判定跳过',
      });
      taskDecisions.push({ taskId, name: String(task.name || taskId), run, reason: run ? '执行' : '跳过' });
      if (run) selectedDecidableTasks.push({ ...task, __agentEffective: true });
    }

    const effectiveTasksCandidate = sortEffectiveTasks_ACU([...selectedDecidableTasks, ...userOrderedTasks]);
    const allKnownTasks = [...decidableTasks, ...userOrderedTasks];
    const graph = validateAndTopoSortTaskGraph_ACU(effectiveTasksCandidate, allKnownTasks);
    if (graph.reason) {
      throw new AgentChoiceError_ACU(graph.reason, `任务依赖无效：${graph.reason}`);
    }

    // 仅对入选、允许选择、有描述/触发条件且未被纪要召回替换的任务独立出条目题。
    const tasksNeedingEntries = selectedDecidableTasks.filter(task => !isDecisionRecallPlotTask_ACU(task));
    const perTaskPlans = tasksNeedingEntries.map(task => {
      const taskId = String(task.id).trim();
      const taskQuery = `${task.description || ''}\n${task.triggerWhen || ''}`;
      const ranked = rankAgentWorldbookCandidates_ACU(poolResult.candidates, {
        userInput: params.userMessage,
        recentContext,
        taskContext: taskQuery,
      }).slice(0, settings.taskCandidateLimit);
      const entries = toEntryItems_ACU(ranked);
      return {
        task,
        taskId,
        ranked,
        entries,
        batchCount: chunkItems_ACU(entries, settings.batchSize).length,
      };
    });

    const totalTaskEntryBatches = perTaskPlans.reduce((sum, item) => sum + item.batchCount, 0);
    budget.assertCanReserve(bodyBatchCount + totalTaskEntryBatches, '正文及任务条目选择');

    const bodyState = buildAgentChoiceState_ACU({
      purpose: '撰写本轮正文需要哪些世界书设定条目',
      userMessage: params.userMessage,
      recentContext,
    });
    const bodyScores = await executeEntryBatches(bodyEntries, bodyState, '撰写本轮正文', 'finalGeneration', undefined, totalTaskEntryBatches);
    await hydrateCandidateTokens_ACU(rankedBodyCandidates, bodyEntries, tokenCache);
    bodySelection = selectScoredAgentChoiceEntries_ACU(bodyEntries, bodyScores, {
      threshold: settings.threshold,
      maxEntries: maxEntriesPerChannel.finalGeneration,
      maxTkBudget: contextSettings.greenlightMaxTkBudget,
      minTkBudget: contextSettings.greenlightMinTkBudget,
    });

    const plotGreenlights: Record<string, AgentWorldbookRef_ACU[]> = {};
    let remainingTaskBatches = totalTaskEntryBatches;
    for (const taskPlanItem of perTaskPlans) {
      remainingTaskBatches -= taskPlanItem.batchCount;
      const taskState = buildAgentChoiceState_ACU({
        purpose: `为剧情任务「${taskPlanItem.task.name || taskPlanItem.taskId}」选择需要的世界书设定条目`,
        userMessage: params.userMessage,
        recentContext,
        taskInfo: {
          name: String(taskPlanItem.task.name || taskPlanItem.taskId),
          description: String(taskPlanItem.task.description || '').trim(),
          triggerWhen: String(taskPlanItem.task.triggerWhen || '').trim(),
        },
      });
      const scores = await executeEntryBatches(
        taskPlanItem.entries,
        taskState,
        `执行任务「${taskPlanItem.task.name || taskPlanItem.taskId}」`,
        'taskEntries',
        taskPlanItem.taskId,
        remainingTaskBatches,
      );
      await hydrateCandidateTokens_ACU(taskPlanItem.ranked, taskPlanItem.entries, tokenCache);
      const selection = selectScoredAgentChoiceEntries_ACU(taskPlanItem.entries, scores, {
        threshold: settings.threshold,
        maxEntries: maxEntriesPerChannel.plot,
        maxTkBudget: contextSettings.greenlightMaxTkBudget,
        minTkBudget: contextSettings.greenlightMinTkBudget,
      });
      taskSelections[taskPlanItem.taskId] = selection;
      if (selection.refs.length > 0) plotGreenlights[taskPlanItem.taskId] = selection.refs;
    }

    const diagnostics: AgentChoiceDiagnostics_ACU = {
      simulatedCandidates: poolResult.simulatedCandidates,
      snapshotActive: poolResult.snapshotActive,
      totalRequests: budget.used,
      stageStats,
      bodySelection,
      taskSelections,
      taskDecisions,
    };
    return {
      result: {
        active: true,
        taskPlan: plan,
        plotGreenlights,
        finalGenerationGreenlights: bodySelection.refs,
        effectiveTasks: graph.tasks,
      },
      diagnostics,
    };
  } catch (error) {
    if (error instanceof EmptyAgentDecisionResponseError_ACU) {
      if (params.requireCompleteDecision) {
        return {
          result: emptyAgentDecision_ACU(originalTasks, 'empty_agent_response'),
          diagnostics: {
            simulatedCandidates: poolResult.simulatedCandidates,
            snapshotActive: poolResult.snapshotActive,
            totalRequests: budget.used,
            stageStats,
            bodySelection,
            taskSelections,
            taskDecisions,
          },
        };
      }
      throw error;
    }
    if (params.signal?.aborted || !requestScope.isCurrent()) {
      throw new AgentChoiceError_ACU('agent_decision_aborted', 'agent_decision_aborted');
    }
    throw error;
  } finally {
    clearTimeout(totalTimer);
    requestScope.release();
    requestScope.signal.removeEventListener('abort', onParentAbort);
  }
}
