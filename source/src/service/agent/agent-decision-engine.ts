import { throwIfAborted_ACU } from '../../shared/abort-signal';
import type { AgentWorldbookControl_ACU } from '../../shared/models/agent-worldbook-model';
import type { StrictLorebookReadContext_ACU } from '../worldbook/pipeline';
import { normalizePositiveInteger_ACU, logWarn_ACU } from '../../shared/utils';
import { normalizeTkBudgetNumber_ACU } from '../../shared/token-estimate';
import { callAIWithPreset_ACU, isRetryableAiRequestError_ACU } from '../ai/api-call';
import { normalizePlotTask_ACU } from '../plot/plot-logic';
import {
  getDefaultAgentDecisionPromptSegments_ACU,
  normalizeAgentContextSettings_ACU,
  renderAgentPromptSegments_ACU,
} from './agent-prompt-template';
import { runAgentChoiceDecision_ACU } from './agent-choice-engine';
import {
  EmptyAgentDecisionResponseError_ACU,
  agentWorldbookRefKey_ACU,
  applyGreenlightTkBudget_ACU,
  buildTaskContextText_ACU,
  collectWorldbookSummariesFromSnapshot_ACU,
  emptyAgentDecision_ACU,
  formatRecentContextByAiLayers_ACU,
  isAgentModeEnabled_ACU,
  normalizeAgentDecisionId_ACU,
  normalizeTaskPlan_ACU,
  resolveAgentContextMessages_ACU,
  resolveAgentWorldbookControl_ACU,
  shouldSendPlotTaskToAgent_ACU,
  type AgentDecisionResult_ACU,
  type AgentTaskPlanItem_ACU,
  type AgentWorldbookRef_ACU,
  type AgentWorldbookSummary_ACU,
} from './agent-decision-shared';

export type {
  AgentDecisionResult_ACU,
  AgentTaskPlanItem_ACU,
  AgentWorldbookRef_ACU,
};

function resolveLegacyPreviousPlotPlaceholder_ACU(recentContext: string, legacyPlotContent: unknown): string {
  if (recentContext) return recentContext;
  return String(legacyPlotContent || '').trim();
}

function extractJsonObjectText_ACU(text: string): string | null {
  const cleaned = String(text || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/```$/i, '').trim();
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  return cleaned.slice(start, end + 1);
}

function parseAgentDecisionResponse_ACU(responseText: string): any | null {
  const jsonText = extractJsonObjectText_ACU(responseText);
  if (!jsonText) return null;
  try {
    return JSON.parse(jsonText);
  } catch {
    return null;
  }
}

function formatWorldbookPromptEntries_ACU(
  summaries: AgentWorldbookSummary_ACU[],
  limit: number,
): Array<Pick<AgentWorldbookSummary_ACU, 'index' | 'bookName' | 'uid' | 'description' | 'triggerWhen' | 'tk'> & { tokenEstimate: number; tokenDescription: string }> {
  return summaries.slice(0, limit).map((summary, index) => ({
    index: summary.index || index + 1,
    bookName: summary.bookName,
    uid: summary.uid,
    description: summary.description || '',
    triggerWhen: summary.triggerWhen || '',
    tk: summary.tk,
    tokenEstimate: summary.tk,
    tokenDescription: `预计消耗 ${summary.tk} Token；tk 是兼容字段，与 tokenEstimate 含义相同`,
  }));
}

function trimGreenlightReason_ACU(value: unknown): string {
  const reason = String(value || '').trim();
  return reason.length > 120 ? `${reason.slice(0, 120)}…` : reason;
}

function findWorldbookSummaryByIndex_ACU(index: unknown, summaries: AgentWorldbookSummary_ACU[]): AgentWorldbookSummary_ACU | null {
  const rawIndex = Number(index);
  if (!Number.isFinite(rawIndex) || rawIndex <= 0) return null;
  const normalizedIndex = Math.trunc(rawIndex);
  return summaries.find(summary => summary.index === normalizedIndex) || summaries[normalizedIndex - 1] || null;
}

function pushWorldbookRef_ACU(
  refs: AgentWorldbookRef_ACU[],
  seen: Set<string>,
  allowedKeys: Set<string>,
  bookName: string,
  uid: string | number,
  reason: unknown,
): void {
  if (!bookName || uid === null || uid === undefined || String(uid).trim() === '') return;
  const key = agentWorldbookRefKey_ACU(bookName, uid);
  if (!allowedKeys.has(key) || seen.has(key)) return;
  seen.add(key);
  refs.push({ bookName, uid, reason: trimGreenlightReason_ACU(reason) });
}

function normalizeIndexedWorldbookRefs_ACU(
  item: unknown,
  summaries: AgentWorldbookSummary_ACU[],
  allowedKeys: Set<string>,
  refs: AgentWorldbookRef_ACU[],
  seen: Set<string>,
): boolean {
  if (typeof item === 'number' || typeof item === 'string') {
    const summary = findWorldbookSummaryByIndex_ACU(item, summaries);
    if (!summary) return true;
    pushWorldbookRef_ACU(refs, seen, allowedKeys, summary.bookName, summary.uid, '');
    return true;
  }
  if (!item || typeof item !== 'object') return false;
  const raw = item as Record<string, unknown>;
  if (Array.isArray(raw.entries)) {
    for (const index of raw.entries) {
      const summary = findWorldbookSummaryByIndex_ACU(index, summaries);
      if (summary) pushWorldbookRef_ACU(refs, seen, allowedKeys, summary.bookName, summary.uid, raw.reason);
    }
    return true;
  }
  if (Object.prototype.hasOwnProperty.call(raw, 'index')) {
    const summary = findWorldbookSummaryByIndex_ACU(raw.index, summaries);
    if (summary) pushWorldbookRef_ACU(refs, seen, allowedKeys, summary.bookName, summary.uid, raw.reason);
    return true;
  }
  return false;
}

function normalizeWorldbookRefs_ACU(value: unknown, allowedKeys: Set<string>, summaries: AgentWorldbookSummary_ACU[]): AgentWorldbookRef_ACU[] {
  if (!Array.isArray(value)) return [];
  const refs: AgentWorldbookRef_ACU[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (normalizeIndexedWorldbookRefs_ACU(item, summaries, allowedKeys, refs, seen)) continue;
    const bookName = String((item as any)?.bookName || '').trim();
    const uid = (item as any)?.uid;
    pushWorldbookRef_ACU(refs, seen, allowedKeys, bookName, uid, (item as any)?.reason);
  }
  return refs;
}

interface AgentDecisionShard_ACU {
  index: number;
  summaries: AgentWorldbookSummary_ACU[];
  allowedKeys: Set<string>;
  minTkBudget: number;
  maxTkBudget: number;
}

interface AgentDecisionShardResult_ACU {
  shard: AgentDecisionShard_ACU;
  rawResponse: string;
  parsed: any;
}

function createAgentDecisionShards_ACU(
  summaries: AgentWorldbookSummary_ACU[],
  candidateLimit: number,
  configuredConcurrency: unknown,
  minTkBudget: number,
  maxTkBudget: number,
): AgentDecisionShard_ACU[] {
  const candidates = summaries.slice(0, normalizePositiveInteger_ACU(candidateLimit, summaries.length || 1));
  if (candidates.length === 0) return [];
  const shardCount = Math.min(candidates.length, Math.max(1, Math.min(Number.MAX_SAFE_INTEGER, Math.trunc(Number(configuredConcurrency) || 1))));
  const entriesPerShard = Math.floor(candidates.length / shardCount);
  const entryRemainder = candidates.length % shardCount;
  const totalMinBudget = normalizeTkBudgetNumber_ACU(minTkBudget, 0);
  const budgetPerShard = Math.floor(totalMinBudget / shardCount);
  const budgetRemainder = totalMinBudget % shardCount;
  const totalMaxBudget = normalizeTkBudgetNumber_ACU(maxTkBudget, 0);
  const maxBudgetPerShard = Math.floor(totalMaxBudget / shardCount);
  const maxBudgetRemainder = totalMaxBudget % shardCount;
  const shards: AgentDecisionShard_ACU[] = [];
  let offset = 0;
  for (let index = 0; index < shardCount; index++) {
    const size = entriesPerShard + (index < entryRemainder ? 1 : 0);
    const shardSummaries = candidates.slice(offset, offset + size).map((summary, localIndex) => ({ ...summary, index: localIndex + 1 }));
    offset += size;
    shards.push({
      index,
      summaries: shardSummaries,
      allowedKeys: new Set(shardSummaries.map(summary => agentWorldbookRefKey_ACU(summary.bookName, summary.uid))),
      minTkBudget: budgetPerShard + (index < budgetRemainder ? 1 : 0),
      maxTkBudget: maxBudgetPerShard + (index < maxBudgetRemainder ? 1 : 0),
    });
  }
  return shards;
}

function mergeWorldbookRefs_ACU(groups: AgentWorldbookRef_ACU[][]): AgentWorldbookRef_ACU[] {
  const seen = new Set<string>();
  const result: AgentWorldbookRef_ACU[] = [];
  for (const refs of groups) {
    for (const ref of refs) {
      const key = agentWorldbookRefKey_ACU(ref.bookName, ref.uid);
      if (seen.has(key)) continue;
      seen.add(key);
      result.push(ref);
    }
  }
  return result;
}

function buildAgentDecisionPrompt_ACU(params: {
  plotSettings: Record<string, any>;
  userMessage: string;
  sharedContext: Record<string, any>;
  enabledTasks: any[];
  worldbookSummaries: AgentWorldbookSummary_ACU[];
  contextSettings: ReturnType<typeof normalizeAgentContextSettings_ACU>;
  minTkBudget?: number;
  maxTkBudget?: number;
  shardIndex?: number;
  shardCount?: number;
}): Array<{ role: string; content: string }> {
  const taskSummaries = params.enabledTasks.map((task, index) => {
    const normalized = normalizePlotTask_ACU(task, { index, fallbackTask: task });
    return {
      taskId: normalized.id,
      name: normalized.name,
      stage: normalized.stage,
      order: normalized.order,
      description: normalized.description || '',
      triggerWhen: normalized.triggerWhen || '',
      agentControl: normalized.agentControl || {},
    };
  }).filter(task => shouldSendPlotTaskToAgent_ACU(task));

  const control = params.plotSettings?.agentWorldbookControl || {};
  const recentContextMessages = resolveAgentContextMessages_ACU(params.sharedContext, 'recentContextMessages');
  const recentContext = formatRecentContextByAiLayers_ACU(recentContextMessages, params.contextSettings.decisionRecentContextCharLimit)
    || String(params.sharedContext?.seedContentForConditional || '').trim();
  const previousPlot = resolveLegacyPreviousPlotPlaceholder_ACU(recentContext, params.sharedContext?.lastPlotContent);

  const placeholders = {
    'agent.userMessage': params.userMessage || '',
    'agent.previousPlot': previousPlot,
    'agent.recentContext': recentContext,
    'agent.tasksJson': taskSummaries,
    'agent.worldbookEntriesJson': formatWorldbookPromptEntries_ACU(params.worldbookSummaries, params.contextSettings.decisionWorldbookCandidateLimit),
    'agent.maxEntriesPerChannelJson': control.maxEntriesPerChannel || {},
    'agent.greenlightTkBudgetJson': {
      unit: 'Token',
      min: params.minTkBudget ?? params.contextSettings.greenlightMinTkBudget,
      max: params.maxTkBudget ?? params.contextSettings.greenlightMaxTkBudget,
      selectionRule: '每个通道和每个任务必须优先选择相关条目；相关条目足够时尽可能超过 min；相关条目总 Token 不足 min 时全选相关条目；任何情况下不得超过 max；不得为凑 min 选择无关条目。',
    },
    'agent.shard.index': (params.shardIndex ?? 0) + 1,
    'agent.shard.count': params.shardCount ?? 1,
    'agent.shard.candidateCount': params.worldbookSummaries.length,
    'agent.outputSchemaJson': {
      taskPlan: [{ taskId: '...', run: true, effectiveStage: 1, effectiveOrder: 0, mode: 'sequential', reason: '...' }],
      plotGreenlights: { taskId: [{ entries: [1, 2], reason: '每个编号一句话说明；也兼容旧 bookName/uid 格式' }] },
      finalGenerationGreenlights: [{ entries: [1], reason: '一句话说明；也兼容旧 bookName/uid 格式' }],
      fallbackMode: false,
      reason: '...',
    },
  };
  const messages = renderAgentPromptSegments_ACU(
    control.agentDecisionPromptSegments || getDefaultAgentDecisionPromptSegments_ACU(),
    placeholders,
    { enableSqlRender: true, promptKind: 'decision' },
  );

  return messages.length > 0
    ? messages
    : renderAgentPromptSegments_ACU(getDefaultAgentDecisionPromptSegments_ACU(), placeholders, { enableSqlRender: true, promptKind: 'decision' });
}

function normalizePlotGreenlights_ACU(
  raw: unknown,
  allowedKeys: Set<string>,
  enabledTaskIds: Set<string>,
  summaries: AgentWorldbookSummary_ACU[],
  maxBudget: number,
  maxEntriesPerChannel: Record<string, unknown>,
  applyLimits = true,
): Record<string, AgentWorldbookRef_ACU[]> {
  const result: Record<string, AgentWorldbookRef_ACU[]> = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return result;
  for (const [taskIdRaw, refs] of Object.entries(raw as Record<string, unknown>)) {
    const taskId = normalizeAgentDecisionId_ACU(taskIdRaw);
    if (!enabledTaskIds.has(taskId)) continue;
    const resolvedRefs = normalizeWorldbookRefs_ACU(refs, allowedKeys, summaries);
    const normalizedRefs = applyLimits
      ? applyGreenlightTkBudget_ACU(resolvedRefs, summaries, maxBudget, maxEntriesPerChannel.plot)
      : resolvedRefs;
    if (normalizedRefs.length > 0) result[taskId] = normalizedRefs;
  }
  return result;
}

async function runAgentDecisionShard_ACU(params: {
  shard: AgentDecisionShard_ACU;
  shardCount: number;
  plotSettings: Record<string, any>;
  userMessage: string;
  sharedContext: Record<string, any>;
  enabledTasks: any[];
  contextSettings: ReturnType<typeof normalizeAgentContextSettings_ACU>;
  presetName: string;
  maxAiAttempts: number;
  signal?: AbortSignal | null;
}): Promise<AgentDecisionShardResult_ACU> {
  const messages = buildAgentDecisionPrompt_ACU({
    plotSettings: params.plotSettings,
    userMessage: params.userMessage,
    sharedContext: params.sharedContext,
    enabledTasks: params.enabledTasks,
    worldbookSummaries: params.shard.summaries,
    contextSettings: params.contextSettings,
    minTkBudget: params.shard.minTkBudget,
    maxTkBudget: params.shard.maxTkBudget,
    shardIndex: params.shard.index,
    shardCount: params.shardCount,
  });
  let rawResponse: string | null = null;
  let failureReason = 'empty_agent_response';
  let lastResponseWasEmpty = false;
  for (let attempt = 1; attempt <= params.maxAiAttempts; attempt++) {
    throwIfAborted_ACU(params.signal);
    try {
      rawResponse = await callAIWithPreset_ACU(messages, params.presetName, undefined, params.signal || null, { needsJsonFormat: true, sessionNamespace: 'agent-decision' });
    } catch (error: any) {
      if (params.signal?.aborted || error?.name === 'AbortError') {
        throw new Error(`agent_decision_shard_${params.shard.index + 1}_aborted`);
      }
      lastResponseWasEmpty = false;
      failureReason = 'agent_request_error';
      const retryable = isRetryableAiRequestError_ACU(error);
      logWarn_ACU(`[Agent决策] 分片 ${params.shard.index + 1}/${params.shardCount} 第 ${attempt}/${params.maxAiAttempts} 次请求失败；${retryable ? '允许重试' : '不可重试'}；候选 ${params.shard.summaries.length} 条：${String(error?.message || 'unknown')}`);
      if (!retryable) break;
      continue;
    }
    lastResponseWasEmpty = !rawResponse?.trim();
    if (!rawResponse || lastResponseWasEmpty) {
      failureReason = 'empty_agent_response';
      continue;
    }
    const parsed = parseAgentDecisionResponse_ACU(rawResponse);
    if (parsed && parsed.fallbackMode !== true) return { shard: params.shard, rawResponse, parsed };
    failureReason = parsed?.reason || 'invalid_agent_response';
  }
  const message = `agent_decision_shard_${params.shard.index + 1}_failed:${failureReason}`;
  throw lastResponseWasEmpty ? new EmptyAgentDecisionResponseError_ACU(message) : new Error(message);
}

export async function runAgentDecisionForPlot_ACU(params: {
  plotSettings: Record<string, any>;
  agentWorldbookControl?: AgentWorldbookControl_ACU | null;
  userMessage: string;
  sharedContext: Record<string, any>;
  enabledTasks: any[];
  requireTaskPlan?: boolean;
  /**
   * 剧情推进专用：不应用部分选择。空回复单独标记供调用方收回放行，其余失败抛错。
   */
  requireCompleteDecision?: boolean;
  signal?: AbortSignal | null;
}): Promise<AgentDecisionResult_ACU> {
  const originalTasks = Array.isArray(params.enabledTasks) ? params.enabledTasks : [];
  try {
    const control = resolveAgentWorldbookControl_ACU(params);
    if (!isAgentModeEnabled_ACU(control)) return emptyAgentDecision_ACU(originalTasks, 'agent_mode_disabled');

    const rawEngine = (control as Record<string, any> | null)?.decisionEngine;
    const isUnknownRawEngine = rawEngine !== undefined && rawEngine !== null && rawEngine !== '' && rawEngine !== 'llm' && rawEngine !== 'decision';
    if (control?.decisionEngineInvalid || isUnknownRawEngine) {
      if (params.requireCompleteDecision) throw new Error('invalid_decision_engine');
      return emptyAgentDecision_ACU(originalTasks, 'invalid_decision_engine');
    }

    // 互斥路由在生成提示词、创建分片或读取另一引擎凭据之前锁定；失败/取消/限流绝不切换引擎。
    const engine = rawEngine === 'decision' ? 'decision' : 'llm';
    if (engine === 'decision') {
      const executionMode = params.requireTaskPlan === false ? 'concurrent' : 'sequential';
      const { result } = await runAgentChoiceDecision_ACU({
        control: control!,
        userMessage: params.userMessage,
        sharedContext: params.sharedContext,
        enabledTasks: originalTasks,
        executionMode,
        requireCompleteDecision: params.requireCompleteDecision,
        signal: params.signal,
      });
      return result;
    }

    const effectivePlotSettings = { ...params.plotSettings, agentWorldbookControl: control };
    const contextSettings = normalizeAgentContextSettings_ACU(control.contextSettings);
    const maxAiAttempts = Math.max(1, Math.min(Number.MAX_SAFE_INTEGER, Math.trunc(Number(contextSettings.agentAiMaxRetries) || 1)));
    const readContext = params.sharedContext?.worldbookReadContext as StrictLorebookReadContext_ACU | undefined;
    const recentContext = formatRecentContextByAiLayers_ACU(
      resolveAgentContextMessages_ACU(params.sharedContext, 'recentContextMessages'),
      contextSettings.decisionRecentContextCharLimit,
    ) || String(params.sharedContext?.seedContentForConditional || '').trim();
    const taskContext = buildTaskContextText_ACU(originalTasks);
    const snapshotOverride = params.sharedContext?.snapshotOverride as { active: boolean; books?: Record<string, any[]> } | undefined;
    const { summaries } = await collectWorldbookSummariesFromSnapshot_ACU(contextSettings, readContext, {
      userInput: params.userMessage,
      recentContext,
      taskContext,
    }, snapshotOverride ? { snapshotOverride } : undefined);
    throwIfAborted_ACU(params.signal);
    const shards = createAgentDecisionShards_ACU(
      summaries,
      contextSettings.decisionWorldbookCandidateLimit,
      control.agentDecisionConcurrency,
      contextSettings.greenlightMinTkBudget,
      contextSettings.greenlightMaxTkBudget,
    );
    if (shards.length === 0) return emptyAgentDecision_ACU(originalTasks, 'empty_worldbook_scope');
    const agentDecidableTasks = originalTasks.filter(task => shouldSendPlotTaskToAgent_ACU(normalizePlotTask_ACU(task, { fallbackTask: task })));
    const userOrderedTasks = originalTasks.filter(task => !shouldSendPlotTaskToAgent_ACU(normalizePlotTask_ACU(task, { fallbackTask: task })) && task?.agentControl?.selectable !== false);
    const presetName = String(control.agentApiPreset || '').trim();
    const settled = await Promise.allSettled(shards.map(shard => runAgentDecisionShard_ACU({
      shard,
      shardCount: shards.length,
      plotSettings: effectivePlotSettings,
      userMessage: params.userMessage,
      sharedContext: params.sharedContext,
      enabledTasks: agentDecidableTasks,
      contextSettings,
      presetName,
      maxAiAttempts,
      signal: params.signal,
    })));
    if (params.requireCompleteDecision) {
      const rejected = settled.filter((result): result is PromiseRejectedResult => result.status === 'rejected');
      const otherFailure = rejected.find(result => !(result.reason instanceof EmptyAgentDecisionResponseError_ACU));
      if (otherFailure) throw otherFailure.reason;
      if (rejected.length > 0) return emptyAgentDecision_ACU(originalTasks, 'empty_agent_response');
    }
    const successfulShards = settled
      .filter((result): result is PromiseFulfilledResult<AgentDecisionShardResult_ACU> => result.status === 'fulfilled')
      .map(result => result.value)
      .sort((left, right) => left.shard.index - right.shard.index);
    if (successfulShards.length === 0) {
      const firstFailure = settled.find((result): result is PromiseRejectedResult => result.status === 'rejected');
      const reason = String(firstFailure?.reason?.message || 'agent_decision_error').split(':').pop() || 'agent_decision_error';
      logWarn_ACU(`[Agent决策] 全部分片决策失败（共 ${shards.length} 片），已回退原逻辑（原剧情推进逻辑）。失败原因: ${reason}`, {
        phase: 'agent_decision_all_failed',
        shardCount: shards.length,
      });
      return emptyAgentDecision_ACU(originalTasks, reason);
    }
    if (successfulShards.length !== shards.length) {
      logWarn_ACU(`[Agent决策] 分片部分失败，成功 ${successfulShards.length}/${shards.length}；仅合并成功分片结果。`);
    }

    const authority = successfulShards.find(result => result.shard.index === 0);
    const normalizedPlan = params.requireTaskPlan === false || !authority
      ? { plan: [] as AgentTaskPlanItem_ACU[], effectiveTasks: originalTasks }
      : normalizeTaskPlan_ACU(authority.parsed.taskPlan, agentDecidableTasks, userOrderedTasks);
    if (authority && params.requireTaskPlan !== false && normalizedPlan.reason) {
      if (params.requireCompleteDecision) throw new Error(normalizedPlan.reason);
      return emptyAgentDecision_ACU(originalTasks, normalizedPlan.reason);
    }
    const effectivePlan = normalizedPlan.reason
      ? { plan: [] as AgentTaskPlanItem_ACU[], effectiveTasks: originalTasks }
      : normalizedPlan;

    const enabledTaskIds = new Set(agentDecidableTasks
      .map((task, index) => normalizePlotTask_ACU(task, { index, fallbackTask: task }))
      .filter(task => task.agentControl?.selectable !== false)
      .map(task => task.id)
      .filter(Boolean));
    const maxEntriesPerChannel: AgentWorldbookControl_ACU['maxEntriesPerChannel'] = control?.maxEntriesPerChannel || {
      plot: 0,
      tableFill: 0,
      finalGeneration: 0,
    };
    const plotRefsByTask: Record<string, AgentWorldbookRef_ACU[][]> = {};
    const finalRefGroups: AgentWorldbookRef_ACU[][] = [];
    for (const result of successfulShards) {
      const shardPlotGreenlights = normalizePlotGreenlights_ACU(
        result.parsed.plotGreenlights,
        result.shard.allowedKeys,
        enabledTaskIds,
        result.shard.summaries,
        contextSettings.greenlightMaxTkBudget,
        maxEntriesPerChannel,
        false,
      );
      for (const [taskId, refs] of Object.entries(shardPlotGreenlights)) {
        (plotRefsByTask[taskId] ||= []).push(refs);
      }
      finalRefGroups.push(normalizeWorldbookRefs_ACU(result.parsed.finalGenerationGreenlights, result.shard.allowedKeys, result.shard.summaries));
    }
    const plotGreenlights: Record<string, AgentWorldbookRef_ACU[]> = {};
    for (const [taskId, groups] of Object.entries(plotRefsByTask)) {
      const refs = applyGreenlightTkBudget_ACU(mergeWorldbookRefs_ACU(groups), summaries, contextSettings.greenlightMaxTkBudget, maxEntriesPerChannel.plot);
      if (refs.length > 0) plotGreenlights[taskId] = refs;
    }
    const finalGenerationGreenlights = applyGreenlightTkBudget_ACU(
      mergeWorldbookRefs_ACU(finalRefGroups),
      summaries,
      contextSettings.greenlightMaxTkBudget,
      maxEntriesPerChannel.finalGeneration,
    );

    return {
      active: true,
      rawResponse: authority?.rawResponse || successfulShards[0].rawResponse,
      taskPlan: effectivePlan.plan,
      plotGreenlights,
      finalGenerationGreenlights,
      effectiveTasks: effectivePlan.effectiveTasks,
    };
  } catch (error) {
    if (params.requireCompleteDecision) throw error;
    if (params.signal?.aborted) return emptyAgentDecision_ACU(originalTasks, 'agent_decision_aborted');
    logWarn_ACU('[Agent决策] 决策失败，回退原剧情推进逻辑:', error);
    return emptyAgentDecision_ACU(originalTasks, 'agent_decision_error');
  }
}
