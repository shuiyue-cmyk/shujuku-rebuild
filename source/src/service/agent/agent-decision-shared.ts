import type { AgentWorldbookControl_ACU } from '../../shared/models/agent-worldbook-model';
import { stripAgentTakeoverMetaBlockStrict_ACU } from '../../shared/agent-worldbook-comment';
import { getChatArray_ACU } from '../../data/gateways/chat-gateway';
import type { StrictLorebookReadContext_ACU } from '../worldbook/pipeline';
import { getAgentRuntimeLorebookEntries_ACU } from './agent-worldbook-runtime-read';
import { normalizeNonNegativeInteger_ACU, normalizePositiveInteger_ACU } from '../../shared/utils';
import { normalizeTkBudgetNumber_ACU } from '../../shared/token-estimate';
import { countTextTokens_ACU } from '../ai/token-counter';
import { normalizePlotTask_ACU } from '../plot/plot-logic';
import { refreshPlotAgentWorldbookSnapshotFromWorldbooks_ACU } from './agent-worldbook-takeover';
import {
  parseWorldbookSkillMetaFromComment_ACU,
  stripWorldbookSkillMetaBlock_ACU,
} from './agent-worldbook-skill-meta';
import { normalizeAgentContextSettings_ACU } from './agent-prompt-template';
import {
  getWorldbookEntryKeywordsForSkillify_ACU,
  isWorldbookEntrySkillifyCandidate_ACU,
} from './agent-skillify-service';
import { resolveAgentWorldbookScopeBookNames_ACU } from './agent-worldbook-config-meta';
import { rankAgentWorldbookCandidates_ACU, type AgentWorldbookRankingQuery_ACU } from './agent-worldbook-ranking';
import { isAiFloor_ACU } from '../../shared/ai-floor';

export interface AgentWorldbookRef_ACU {
  bookName: string;
  uid: string | number;
  reason?: string;
  index?: number;
  tk?: number;
}

export interface AgentTaskPlanItem_ACU {
  taskId: string;
  run: boolean;
  effectiveStage: number;
  effectiveOrder: number;
  mode?: string;
  reason?: string;
}

export interface AgentDecisionResult_ACU {
  active: boolean;
  fallbackReason?: string;
  rawResponse?: string;
  taskPlan: AgentTaskPlanItem_ACU[];
  plotGreenlights: Record<string, AgentWorldbookRef_ACU[]>;
  finalGenerationGreenlights: AgentWorldbookRef_ACU[];
  effectiveTasks: any[];
}

export interface AgentWorldbookSummary_ACU extends AgentWorldbookRef_ACU {
  comment: string;
  keys: string[];
  description: string;
  triggerWhen: string;
  tk: number;
}

export interface AgentWorldbookDecisionCandidate_ACU {
  bookName: string;
  uid: string | number;
  comment: string;
  keys: string[];
  description: string;
  triggerWhen: string;
  content: string;
}

export interface CollectedWorldbookCandidates_ACU {
  candidates: AgentWorldbookDecisionCandidate_ACU[];
  simulatedCandidates: boolean;
  snapshotActive: boolean;
}

export class EmptyAgentDecisionResponseError_ACU extends Error {}

export function normalizeAgentDecisionId_ACU(value: unknown): string {
  return String(value || '').trim();
}

export function agentWorldbookRefKey_ACU(bookName: string, uid: string | number): string {
  return `${bookName}\u0000${String(uid)}`;
}

export type AgentContextMessage_ACU = Record<string, any>;

function getMessageText_ACU(message: AgentContextMessage_ACU | null | undefined): string {
  if (!message) return '';
  return String(message.mes ?? message.message ?? message.content ?? '').trim();
}

function getMessageSpeaker_ACU(message: AgentContextMessage_ACU | null | undefined, fallback: string): string {
  const name = String(message?.name || '').trim();
  return name || fallback;
}

function getPlotTextFromMessage_ACU(message: AgentContextMessage_ACU | null | undefined): string {
  if (!message) return '';
  const directPlot = typeof message.qrf_plot === 'string' ? message.qrf_plot.trim() : '';
  if (directPlot) return directPlot;
  const taskPlots = message.qrf_plot_tasks;
  if (!taskPlots || typeof taskPlots !== 'object' || Array.isArray(taskPlots)) return '';
  return Object.entries(taskPlots)
    .map(([taskId, content]) => {
      const text = typeof content === 'string' ? content.trim() : '';
      return text ? `【${taskId}】\n${text}` : '';
    })
    .filter(Boolean)
    .join('\n\n');
}

function normalizeMessageArray_ACU(value: unknown): AgentContextMessage_ACU[] {
  return Array.isArray(value) ? value.filter(item => item && typeof item === 'object') as AgentContextMessage_ACU[] : [];
}

export function resolveAgentContextMessages_ACU(sharedContext: Record<string, any>, key: string): AgentContextMessage_ACU[] {
  if (sharedContext && Object.prototype.hasOwnProperty.call(sharedContext, key)) {
    return normalizeMessageArray_ACU(sharedContext[key]);
  }
  const fallbackMessages = normalizeMessageArray_ACU(sharedContext?.recentContextMessages);
  if (fallbackMessages.length > 0) return fallbackMessages;
  try {
    return normalizeMessageArray_ACU(getChatArray_ACU());
  } catch {
    return [];
  }
}

function collectRecentAiLayerPairs_ACU(
  messages: AgentContextMessage_ACU[],
  layerLimit: number,
): Array<{ user?: AgentContextMessage_ACU; ai: AgentContextMessage_ACU }> {
  const limit = normalizePositiveInteger_ACU(layerLimit, 1);
  const pairs: Array<{ user?: AgentContextMessage_ACU; ai: AgentContextMessage_ACU }> = [];
  for (let i = messages.length - 1; i >= 0 && pairs.length < limit; i--) {
    const ai = messages[i];
    if (!isAiFloor_ACU(ai) || ai._qrf_from_planning) continue;
    const previous = i > 0 && messages[i - 1]?.is_user ? messages[i - 1] : undefined;
    pairs.unshift({ user: previous, ai });
  }
  return pairs;
}

export function formatRecentContextByAiLayers_ACU(messages: AgentContextMessage_ACU[], layerLimit: number): string {
  const pairs = collectRecentAiLayerPairs_ACU(messages, layerLimit);
  return pairs
    .map((pair, index) => {
      const isLatestLayer = index === pairs.length - 1;
      const lines = [`【最近上下文 AI层 ${index + 1}】`];
      if (isLatestLayer) {
        const userText = getMessageText_ACU(pair.user);
        if (userText) lines.push(`${getMessageSpeaker_ACU(pair.user, '用户')}: ${userText}`);
        const userPlot = getPlotTextFromMessage_ACU(pair.user);
        if (userPlot) lines.push(`剧情推进记录: ${userPlot}`);
      }
      const aiText = getMessageText_ACU(pair.ai);
      if (aiText) lines.push(`${getMessageSpeaker_ACU(pair.ai, 'AI')}: ${aiText}`);
      return lines.join('\n');
    })
    .filter(Boolean)
    .join('\n\n');
}

export function emptyAgentDecision_ACU(effectiveTasks: any[], fallbackReason: string): AgentDecisionResult_ACU {
  return {
    active: false,
    fallbackReason,
    taskPlan: [],
    plotGreenlights: {},
    finalGenerationGreenlights: [],
    effectiveTasks,
  };
}

export function isAgentModeEnabled_ACU(control: AgentWorldbookControl_ACU | null): boolean {
  return !!control && control.enabled === true && control.mode === 'agent';
}

export function resolveAgentWorldbookControl_ACU(params: {
  agentWorldbookControl?: AgentWorldbookControl_ACU | null;
  sharedContext?: Record<string, any>;
  plotSettings?: Record<string, any>;
}): AgentWorldbookControl_ACU | null {
  const direct = params.agentWorldbookControl;
  if (direct && typeof direct === 'object') return direct;
  const fromContext = params.sharedContext?.agentWorldbookControl;
  if (fromContext && typeof fromContext === 'object') return fromContext as AgentWorldbookControl_ACU;
  const fromPlotSettings = params.plotSettings?.agentWorldbookControl;
  return fromPlotSettings && typeof fromPlotSettings === 'object' ? fromPlotSettings as AgentWorldbookControl_ACU : null;
}

export function hasUsableWorldbookSkillMeta_ACU(meta: ReturnType<typeof parseWorldbookSkillMetaFromComment_ACU>): boolean {
  return !!meta && (!!String(meta.description || '').trim() || !!String(meta.triggerWhen || '').trim());
}

function buildFallbackWorldbookSummaryText_ACU(entry: Record<string, any>, comment: string, keys: string[]): { description: string; triggerWhen: string } {
  const normalizedComment = stripWorldbookSkillMetaBlock_ACU(stripAgentTakeoverMetaBlockStrict_ACU(comment)).trim();
  const name = String(entry?.name || '').trim();
  const description = normalizedComment || name || keys.join('、') || '未命名世界书条目';
  const triggerWhen = keys.length > 0
    ? `关键词：${keys.join('、')}`
    : '未提供 Skill 元数据；请根据条目名称与上下文判断是否相关';
  return { description, triggerWhen };
}

export function buildDecisionCandidate_ACU(bookName: string, entry: Record<string, any>): AgentWorldbookDecisionCandidate_ACU | null {
  const uid = entry?.uid;
  if (uid === null || uid === undefined || String(uid).trim() === '') return null;
  const comment = String(entry.comment || entry.name || '');
  const meta = parseWorldbookSkillMetaFromComment_ACU(comment);
  const keys = getWorldbookEntryKeywordsForSkillify_ACU(entry);
  const fallback = hasUsableWorldbookSkillMeta_ACU(meta) ? null : buildFallbackWorldbookSummaryText_ACU(entry, comment, keys);
  return {
    bookName,
    uid,
    comment,
    keys,
    description: meta?.description || fallback?.description || '',
    triggerWhen: meta?.triggerWhen || fallback?.triggerWhen || '',
    content: String(entry.content || ''),
  };
}

export async function summarizeDecisionCandidates_ACU(
  candidates: AgentWorldbookDecisionCandidate_ACU[],
  limit: number,
  query: AgentWorldbookRankingQuery_ACU,
): Promise<AgentWorldbookSummary_ACU[]> {
  const ranked = rankAgentWorldbookCandidates_ACU(candidates, query).slice(0, limit);
  return Promise.all(ranked.map(async (candidate, index) => ({
    bookName: candidate.bookName,
    uid: candidate.uid,
    index: index + 1,
    comment: candidate.comment,
    keys: candidate.keys,
    description: candidate.description,
    triggerWhen: candidate.triggerWhen,
    tk: await countTextTokens_ACU(candidate.content || candidate.comment),
  })));
}

export async function collectWorldbookCandidatePool_ACU(
  readContext?: StrictLorebookReadContext_ACU,
  options: { excludePending?: boolean; snapshotOverride?: { active: boolean; books?: Record<string, any[]> } } = {},
): Promise<CollectedWorldbookCandidates_ACU> {
  const snapshot = options.snapshotOverride
    ? options.snapshotOverride
    : await refreshPlotAgentWorldbookSnapshotFromWorldbooks_ACU(readContext);
  const snapshotActive = snapshot?.active === true;
  const snapshotCandidates: AgentWorldbookDecisionCandidate_ACU[] = [];

  for (const [bookName, snapshotEntries] of Object.entries(snapshot?.books || {})) {
    const entries = await getAgentRuntimeLorebookEntries_ACU(bookName, readContext);
    const entryByUid = new Map((entries || []).map(item => [String(item?.uid), item]));
    const list = Array.isArray(snapshotEntries) ? snapshotEntries : [];
    for (const snapshotEntry of list) {
      if (options.excludePending && snapshotEntry?.takeoverStatus === 'pending') continue;
      const uid = snapshotEntry?.uid;
      if (uid === null || uid === undefined || String(uid).trim() === '') continue;
      const entry = entryByUid.get(String(uid));
      if (!entry) continue;
      const candidate = buildDecisionCandidate_ACU(bookName, entry);
      if (candidate) snapshotCandidates.push(candidate);
    }
  }

  if (snapshotCandidates.length > 0) {
    return { candidates: snapshotCandidates, simulatedCandidates: !snapshotActive, snapshotActive };
  }

  const fallbackCandidates: AgentWorldbookDecisionCandidate_ACU[] = [];
  for (const bookName of await resolveAgentWorldbookScopeBookNames_ACU(undefined, readContext)) {
    const entries = await getAgentRuntimeLorebookEntries_ACU(bookName, readContext);
    for (const entry of entries) {
      if (!isWorldbookEntrySkillifyCandidate_ACU(entry)) continue;
      const candidate = buildDecisionCandidate_ACU(bookName, entry);
      if (candidate) fallbackCandidates.push(candidate);
    }
  }
  return { candidates: fallbackCandidates, simulatedCandidates: true, snapshotActive };
}

export async function collectWorldbookSummariesFromSnapshot_ACU(
  contextSettings: ReturnType<typeof normalizeAgentContextSettings_ACU>,
  readContext?: StrictLorebookReadContext_ACU,
  rankingQuery: AgentWorldbookRankingQuery_ACU = { userInput: '', recentContext: '', taskContext: '' },
  options: { excludePending?: boolean; snapshotOverride?: { active: boolean; books?: Record<string, any[]> } } = {},
): Promise<{ summaries: AgentWorldbookSummary_ACU[]; allowedKeys: Set<string>; candidates: AgentWorldbookDecisionCandidate_ACU[]; simulatedCandidates: boolean; snapshotActive: boolean }> {
  const pool = await collectWorldbookCandidatePool_ACU(readContext, options);
  const summaries = await summarizeDecisionCandidates_ACU(pool.candidates, contextSettings.decisionWorldbookCandidateLimit, rankingQuery);
  const allowedKeys = new Set(summaries.map(summary => agentWorldbookRefKey_ACU(summary.bookName, summary.uid)));
  return {
    summaries,
    allowedKeys,
    candidates: pool.candidates,
    simulatedCandidates: pool.simulatedCandidates,
    snapshotActive: pool.snapshotActive,
  };
}

export function applyGreenlightTkBudget_ACU(
  refs: AgentWorldbookRef_ACU[],
  summaries: AgentWorldbookSummary_ACU[],
  maxBudget: number,
  maxEntries?: unknown,
): AgentWorldbookRef_ACU[] {
  const entryLimit = normalizePositiveInteger_ACU(maxEntries, refs.length || 1);
  const tkLimit = normalizeTkBudgetNumber_ACU(maxBudget, 0);
  const tkByRef = new Map(summaries.map(summary => [agentWorldbookRefKey_ACU(summary.bookName, summary.uid), summary.tk]));
  const selected: AgentWorldbookRef_ACU[] = [];
  let usedTk = 0;
  for (const ref of refs) {
    if (selected.length >= entryLimit) break;
    const tk = normalizeTkBudgetNumber_ACU(tkByRef.get(agentWorldbookRefKey_ACU(ref.bookName, ref.uid)), 0);
    if (tkLimit > 0 && usedTk + tk > tkLimit) continue;
    usedTk += tk;
    selected.push({ bookName: ref.bookName, uid: ref.uid, reason: ref.reason });
  }
  return selected;
}

export function shouldSendPlotTaskToAgent_ACU(task: any): boolean {
  if (task?.agentControl?.selectable === false) return false;
  const description = String(task?.description || '').trim();
  const triggerWhen = String(task?.triggerWhen || '').trim();
  return !!(description || triggerWhen);
}

export function sortEffectiveTasks_ACU(tasks: any[]): any[] {
  return tasks
    .map((task, index) => ({ task, index }))
    .sort((left, right) => {
      const leftStage = normalizePositiveInteger_ACU(left.task?.stage, 1);
      const rightStage = normalizePositiveInteger_ACU(right.task?.stage, 1);
      if (leftStage !== rightStage) return leftStage - rightStage;
      const leftOrder = normalizeNonNegativeInteger_ACU(left.task?.order, 0);
      const rightOrder = normalizeNonNegativeInteger_ACU(right.task?.order, 0);
      if (leftOrder !== rightOrder) return leftOrder - rightOrder;
      return left.index - right.index;
    })
    .map(item => item.task);
}

export function taskDependencyIds_ACU(task: any): string[] {
  const dependencies: string[] = [];
  for (const dependency of Array.isArray(task?.agentControl?.dependsOnTaskIds)
    ? task.agentControl.dependsOnTaskIds
    : []) {
    const dependencyId = normalizeAgentDecisionId_ACU(dependency);
    if (dependencyId) dependencies.push(dependencyId);
  }
  return [...new Set(dependencies)];
}

export function validateAndTopoSortTaskGraph_ACU(
  effectiveTasks: any[],
  allKnownTasks: any[],
): { tasks: any[]; reason?: string } {
  const effectiveById = new Map(effectiveTasks.map((task, index) => [normalizeAgentDecisionId_ACU(task?.id), { task, index }]));
  const knownById = new Map(allKnownTasks.map(task => [normalizeAgentDecisionId_ACU(task?.id), task]));
  const effectiveIds = new Set(effectiveById.keys());
  const edges = new Map<string, string[]>();

  for (const taskId of effectiveIds) {
    const task = effectiveById.get(taskId)?.task;
    const dependencies = taskDependencyIds_ACU(task);
    for (const dependencyId of dependencies) {
      if (!knownById.has(dependencyId)) {
        return { tasks: effectiveTasks, reason: 'task_dependency_missing' };
      }
      if (!effectiveIds.has(dependencyId)) {
        return { tasks: effectiveTasks, reason: 'task_dependency_not_selected' };
      }
      const dependency = effectiveById.get(dependencyId)?.task;
      const dependencyStage = normalizePositiveInteger_ACU(dependency?.stage, 1);
      const taskStage = normalizePositiveInteger_ACU(task?.stage, 1);
      // 同 stage 会在 plot runtime 中 Promise.all 并发，无法保证 prerequisite 产出先于 dependent。
      if (dependencyStage >= taskStage) {
        return { tasks: effectiveTasks, reason: 'task_dependency_stage_conflict' };
      }
      const taskEdges = edges.get(dependencyId) || [];
      taskEdges.push(taskId);
      edges.set(dependencyId, taskEdges);
    }
  }

  const indegree = new Map([...effectiveIds].map(taskId => [taskId, 0]));
  for (const dependents of edges.values()) {
    for (const taskId of dependents) indegree.set(taskId, (indegree.get(taskId) || 0) + 1);
  }
  const compareTasks = (leftId: string, rightId: string): number => {
    const left = effectiveById.get(leftId);
    const right = effectiveById.get(rightId);
    const stageDiff = normalizePositiveInteger_ACU(left?.task?.stage, 1) - normalizePositiveInteger_ACU(right?.task?.stage, 1);
    if (stageDiff !== 0) return stageDiff;
    const orderDiff = normalizeNonNegativeInteger_ACU(left?.task?.order, 0) - normalizeNonNegativeInteger_ACU(right?.task?.order, 0);
    if (orderDiff !== 0) return orderDiff;
    return (left?.index || 0) - (right?.index || 0);
  };
  const ready = [...effectiveIds].filter(taskId => (indegree.get(taskId) || 0) === 0).sort(compareTasks);
  const ordered: any[] = [];
  while (ready.length > 0) {
    const taskId = ready.shift()!;
    ordered.push(effectiveById.get(taskId)!.task);
    for (const dependentId of edges.get(taskId) || []) {
      const next = (indegree.get(dependentId) || 0) - 1;
      indegree.set(dependentId, next);
      if (next === 0) {
        ready.push(dependentId);
        ready.sort(compareTasks);
      }
    }
  }
  if (ordered.length !== effectiveTasks.length) {
    return { tasks: effectiveTasks, reason: 'task_dependency_cycle' };
  }
  return { tasks: ordered };
}

export function normalizeTaskPlan_ACU(
  rawPlan: unknown,
  enabledTasks: any[],
  userOrderedTasks: any[] = [],
): { plan: AgentTaskPlanItem_ACU[]; effectiveTasks: any[]; reason?: string } {
  const normalizedTasks = enabledTasks.map((task, index) => normalizePlotTask_ACU(task, { index, fallbackTask: task }));
  const normalizedUserOrderedTasks = userOrderedTasks.map((task, index) => normalizePlotTask_ACU(task, { index, fallbackTask: task }));
  const allKnownTasks = [...normalizedTasks, ...normalizedUserOrderedTasks];
  if (!Array.isArray(rawPlan)) {
    if (normalizedTasks.length === 0 && normalizedUserOrderedTasks.length > 0) {
      const graph = validateAndTopoSortTaskGraph_ACU(sortEffectiveTasks_ACU(normalizedUserOrderedTasks), allKnownTasks);
      return graph.reason
        ? { plan: [], effectiveTasks: enabledTasks, reason: graph.reason }
        : { plan: [], effectiveTasks: graph.tasks };
    }
    if (normalizedTasks.length === 0) return { plan: [], effectiveTasks: [] };
    return { plan: [], effectiveTasks: enabledTasks, reason: 'missing_task_plan' };
  }
  const tasksById = new Map(normalizedTasks.map(task => [String(task.id), task]));
  const plan: AgentTaskPlanItem_ACU[] = [];
  const effectiveTasks: any[] = [];

  for (const item of rawPlan) {
    const taskId = normalizeAgentDecisionId_ACU((item as any)?.taskId);
    const sourceTask = tasksById.get(taskId);
    if (!sourceTask) continue;
    if (sourceTask.agentControl?.selectable === false) {
      plan.push({ taskId, run: false, effectiveStage: sourceTask.stage || 1, effectiveOrder: sourceTask.order || 0, mode: String((item as any)?.mode || '').trim(), reason: 'task_not_selectable' });
      continue;
    }
    const run = (item as any)?.run !== false;
    const effectiveStage = normalizePositiveInteger_ACU((item as any)?.effectiveStage, sourceTask.stage || 1);
    const effectiveOrder = normalizeNonNegativeInteger_ACU((item as any)?.effectiveOrder, sourceTask.order || 0);
    plan.push({ taskId, run, effectiveStage, effectiveOrder, mode: String((item as any)?.mode || '').trim(), reason: String((item as any)?.reason || '').trim() });
    if (run) {
      effectiveTasks.push({ ...sourceTask, stage: effectiveStage, order: effectiveOrder, __agentEffective: true });
    }
  }

  const effectiveIds = new Set(effectiveTasks.map(task => String(task.id)));
  for (const task of normalizedUserOrderedTasks) {
    if (!task.id || effectiveIds.has(String(task.id))) continue;
    effectiveIds.add(String(task.id));
    effectiveTasks.push(task);
  }

  if (plan.length === 0) {
    if (effectiveTasks.length > 0) {
      const graph = validateAndTopoSortTaskGraph_ACU(sortEffectiveTasks_ACU(effectiveTasks), allKnownTasks);
      return graph.reason
        ? { plan: [], effectiveTasks: enabledTasks, reason: graph.reason }
        : { plan: [], effectiveTasks: graph.tasks };
    }
    if (normalizedTasks.length === 0) return { plan: [], effectiveTasks: [] };
    return { plan: [], effectiveTasks: enabledTasks, reason: 'no_valid_task_plan_items' };
  }
  const graph = validateAndTopoSortTaskGraph_ACU(sortEffectiveTasks_ACU(effectiveTasks), allKnownTasks);
  if (graph.reason) {
    return { plan: [], effectiveTasks: enabledTasks, reason: graph.reason };
  }
  return { plan, effectiveTasks: graph.tasks };
}

export function buildTaskContextText_ACU(tasks: any[]): string {
  return tasks.map((task, index) => {
    const normalized = normalizePlotTask_ACU(task, { fallbackTask: task, index });
    return `${normalized.description || ''}\n${normalized.triggerWhen || ''}`;
  }).join('\n');
}
