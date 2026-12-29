/**
 * service/agent/agent-worldbook-preview.ts — 世界书 Agent「测试选择」只读预览。
 *
 * 与正式运行共用候选、组题和筛选逻辑，但使用独立快照副本、独立取消信号与只读上下文。
 * 绝不写入世界书、不修改放行、不触发接管/恢复、不执行剧情任务、不刷新运行期缓存。
 */
import type { AgentWorldbookControl_ACU } from '../../shared/models/agent-worldbook-model';
import type { AgentChoiceSettings_ACU } from '../../shared/agent-choice-defaults';
import { getChatArray_ACU } from '../../data/gateways/chat-gateway';
import { settings_ACU } from '../runtime/state-manager';
import { normalizePlotTask_ACU, normalizePlotTasks_ACU } from '../plot/plot-logic';
import { readAgentWorldbookStateFromWorldbooks_ACU } from './agent-worldbook-config-meta';
import type { StrictLorebookReadContext_ACU } from '../worldbook/pipeline';
import { normalizeAgentContextSettings_ACU } from './agent-prompt-template';
import { rankAgentWorldbookCandidates_ACU } from './agent-worldbook-ranking';
import {
  estimateAgentChoiceRequests_ACU,
  type AgentChoiceChannelSelection_ACU,
  type AgentChoiceRequestEstimate_ACU,
} from './agent-choice-scoring';
import {
  runAgentChoiceDecision_ACU,
  type AgentChoiceRunDeps_ACU,
  type AgentChoiceStageStats_ACU,
} from './agent-choice-engine';
import { readAgentChoiceSettings_ACU, resolveAgentChoiceEndpoint_ACU } from './agent-choice-settings';
import { runAgentDecisionForPlot_ACU } from './agent-decision-engine';
import {
  buildTaskContextText_ACU,
  collectWorldbookCandidatePool_ACU,
  formatRecentContextByAiLayers_ACU,
  shouldSendPlotTaskToAgent_ACU,
  type AgentDecisionResult_ACU,
} from './agent-decision-shared';

export interface AgentSelectionPreviewEstimate_ACU {
  engine: 'llm' | 'decision';
  executionMode: 'sequential' | 'concurrent';
  simulatedCandidates: boolean;
  snapshotActive: boolean;
  poolCandidateCount: number;
  bodyCandidateCount: number;
  decidableTaskCount: number;
  estimatedRequests: number;
  breakdown?: AgentChoiceRequestEstimate_ACU;
  endpointMissing?: string;
  endpointError?: string;
  endpointMessage?: string;
}

export interface AgentSelectionPreviewResult_ACU {
  engine: 'llm' | 'decision';
  executionMode: 'sequential' | 'concurrent';
  simulatedCandidates: boolean;
  snapshotActive: boolean;
  active: boolean;
  fallbackReason?: string;
  totalRequests: number;
  durationMs: number;
  stageStats: AgentChoiceStageStats_ACU[];
  bodySelection?: AgentChoiceChannelSelection_ACU;
  taskSelections: Record<string, AgentChoiceChannelSelection_ACU>;
  taskDecisions: Array<{ taskId: string; name: string; run: boolean; reason: string }>;
  llmDecision?: AgentDecisionResult_ACU;
  errorMessage?: string;
}

function cloneSnapshot_ACU(snapshot: { active: boolean; books?: Record<string, any[]> }): { active: boolean; books: Record<string, any[]> } {
  return JSON.parse(JSON.stringify({
    active: snapshot?.active === true,
    books: snapshot?.books && typeof snapshot.books === 'object' ? snapshot.books : {},
  }));
}

function createPreviewReadContext_ACU(): StrictLorebookReadContext_ACU {
  return {
    runId: `agent-preview-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    bookEntriesPromises: new Map(),
  };
}

async function readPreviewSnapshotClone_ACU(
  readContext: StrictLorebookReadContext_ACU,
  snapshotOverride?: { active: boolean; books?: Record<string, any[]> },
): Promise<{ active: boolean; books: Record<string, any[]> }> {
  if (snapshotOverride) return cloneSnapshot_ACU(snapshotOverride);
  // 预览只读持久化快照副本，不调用会刷新运行期缓存的 takeover refresh。
  const state = await readAgentWorldbookStateFromWorldbooks_ACU(readContext);
  return cloneSnapshot_ACU(state.snapshot);
}
function readPreviewEnabledTasks_ACU(plotSettings?: Record<string, any>): any[] {
  const effectivePlotSettings = plotSettings ?? (settings_ACU?.plotSettings as Record<string, any> | undefined) ?? {};
  try {
    return normalizePlotTasks_ACU(effectivePlotSettings).filter((task: any) => task?.enabled !== false);
  } catch {
    return [];
  }
}

function readPreviewMessages_ACU(): any[] {
  try {
    const raw = getChatArray_ACU();
    return Array.isArray(raw) ? raw.map(item => (item && typeof item === 'object' ? { ...item } : item)) : [];
  } catch {
    return [];
  }
}

function extractLatestUserMessage_ACU(messages: readonly any[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg?.is_user) {
      return String(msg.mes ?? msg.message ?? msg.content ?? '').trim();
    }
  }
  return '';
}

export async function estimateAgentSelectionPreview_ACU(params: {
  control: AgentWorldbookControl_ACU;
  plotSettings?: Record<string, any>;
  enabledTasks?: any[];
  choiceSettings?: AgentChoiceSettings_ACU;
  snapshotOverride?: { active: boolean; books?: Record<string, any[]> };
}): Promise<AgentSelectionPreviewEstimate_ACU> {
  const control = params.control;
  const engine: 'llm' | 'decision' = control.decisionEngine === 'decision' ? 'decision' : 'llm';
  const executionMode: 'sequential' | 'concurrent' = control.agentPlotExecutionMode === 'sequential' ? 'sequential' : 'concurrent';
  const contextSettings = normalizeAgentContextSettings_ACU(control.contextSettings);
  const readContext = createPreviewReadContext_ACU();
  const snapshotClone = await readPreviewSnapshotClone_ACU(readContext, params.snapshotOverride);
  const poolResult = await collectWorldbookCandidatePool_ACU(readContext, {
    excludePending: engine === 'decision',
    snapshotOverride: snapshotClone,
  });
  const tasks = params.enabledTasks ?? readPreviewEnabledTasks_ACU(params.plotSettings);
  const decidableTasks = tasks
    .map((task, index) => normalizePlotTask_ACU(task, { index, fallbackTask: task }))
    .filter(task => shouldSendPlotTaskToAgent_ACU(task));
  const bodyCandidateCount = Math.min(poolResult.candidates.length, contextSettings.decisionWorldbookCandidateLimit);

  if (engine === 'decision') {
    const choiceSettings = params.choiceSettings ?? readAgentChoiceSettings_ACU();
    const endpoint = resolveAgentChoiceEndpoint_ACU(choiceSettings);
    const breakdown = estimateAgentChoiceRequests_ACU({
      executionMode,
      bodyCandidateCount,
      decidableTaskCount: decidableTasks.length,
      taskCandidateLimit: choiceSettings.taskCandidateLimit,
      batchSize: choiceSettings.batchSize,
      poolCandidateCount: poolResult.candidates.length,
    });
    return {
      engine,
      executionMode,
      simulatedCandidates: poolResult.simulatedCandidates,
      snapshotActive: poolResult.snapshotActive,
      poolCandidateCount: poolResult.candidates.length,
      bodyCandidateCount,
      decidableTaskCount: decidableTasks.length,
      estimatedRequests: breakdown.totalRequests,
      breakdown,
      ...(endpoint.missing ? { endpointMissing: endpoint.missing } : {}),
      ...(endpoint.endpointError ? { endpointError: endpoint.endpointError } : {}),
      ...(endpoint.message ? { endpointMessage: endpoint.message } : {}),
    };
  }

  const shardCount = bodyCandidateCount === 0
    ? 0
    : Math.min(bodyCandidateCount, Math.max(1, Math.trunc(Number(control.agentDecisionConcurrency) || 1)));
  return {
    engine,
    executionMode,
    simulatedCandidates: poolResult.simulatedCandidates,
    snapshotActive: poolResult.snapshotActive,
    poolCandidateCount: poolResult.candidates.length,
    bodyCandidateCount,
    decidableTaskCount: decidableTasks.length,
    estimatedRequests: shardCount,
  };
}

export async function runAgentSelectionPreview_ACU(params: {
  control: AgentWorldbookControl_ACU;
  userMessage?: string;
  plotSettings?: Record<string, any>;
  enabledTasks?: any[];
  recentContextMessages?: any[];
  signal?: AbortSignal | null;
}, deps: AgentChoiceRunDeps_ACU = {}): Promise<AgentSelectionPreviewResult_ACU> {
  const startedAt = (deps.now ?? (() => Date.now()))();
  const control: AgentWorldbookControl_ACU = JSON.parse(JSON.stringify(params.control));
  const engine: 'llm' | 'decision' = control.decisionEngine === 'decision' ? 'decision' : 'llm';
  const executionMode: 'sequential' | 'concurrent' = control.agentPlotExecutionMode === 'sequential' ? 'sequential' : 'concurrent';

  if (control.decisionEngineInvalid) {
    return {
      engine,
      executionMode,
      simulatedCandidates: false,
      snapshotActive: false,
      active: false,
      fallbackReason: 'invalid_decision_engine',
      totalRequests: 0,
      durationMs: 0,
      stageStats: [],
      taskSelections: {},
      taskDecisions: [],
      errorMessage: '当前卡级配置中的决策引擎值无效，请先重新选择「大语言模型」或「决策模型」。',
    };
  }

  const previewControl: AgentWorldbookControl_ACU = {
    ...control,
    enabled: true,
    mode: 'agent',
  };
  const plotSettings = params.plotSettings
    ? { ...params.plotSettings, agentWorldbookControl: previewControl }
    : { ...(settings_ACU?.plotSettings as Record<string, any> | undefined), agentWorldbookControl: previewControl };
  const messages = params.recentContextMessages ?? readPreviewMessages_ACU();
  const userMessage = params.userMessage !== undefined ? params.userMessage : extractLatestUserMessage_ACU(messages);
  const enabledTasks = params.enabledTasks ?? readPreviewEnabledTasks_ACU(plotSettings);
  const readContext = createPreviewReadContext_ACU();
  const snapshotClone = await readPreviewSnapshotClone_ACU(readContext, deps.snapshotOverride);
  const readonlyContext = {
    recentContextMessages: messages,
    agentWorldbookControl: previewControl,
    worldbookReadContext: readContext,
    snapshotOverride: snapshotClone,
  };

  if (engine === 'decision') {
    try {
      const { result, diagnostics } = await runAgentChoiceDecision_ACU({
        control: previewControl,
        userMessage,
        sharedContext: readonlyContext,
        enabledTasks,
        executionMode,
        requireCompleteDecision: true,
        signal: params.signal,
      }, { ...deps, snapshotOverride: snapshotClone });
      return {
        engine,
        executionMode,
        simulatedCandidates: diagnostics.simulatedCandidates,
        snapshotActive: diagnostics.snapshotActive,
        active: result.active,
        fallbackReason: result.fallbackReason,
        totalRequests: diagnostics.totalRequests,
        durationMs: Math.max(0, (deps.now ?? (() => Date.now()))() - startedAt),
        stageStats: diagnostics.stageStats,
        bodySelection: diagnostics.bodySelection,
        taskSelections: diagnostics.taskSelections,
        taskDecisions: diagnostics.taskDecisions,
      };
    } catch (error: any) {
      return {
        engine,
        executionMode,
        simulatedCandidates: !snapshotClone.active,
        snapshotActive: snapshotClone.active,
        active: false,
        fallbackReason: error?.code || 'preview_failed',
        totalRequests: 0,
        durationMs: Math.max(0, (deps.now ?? (() => Date.now()))() - startedAt),
        stageStats: [],
        taskSelections: {},
        taskDecisions: [],
        errorMessage: String(error?.message || '决策模型测试失败'),
      };
    }
  }

  // LLM 分支预览：不编造分数，保留原有理由；仅调用返回决策的服务，绝不写入世界书或放行。
  const contextSettings = normalizeAgentContextSettings_ACU(previewControl.contextSettings);
  const recentContext = formatRecentContextByAiLayers_ACU(messages, contextSettings.decisionRecentContextCharLimit);
  const poolResult = await collectWorldbookCandidatePool_ACU(readContext, { snapshotOverride: snapshotClone });
  const bodyCandidateCount = rankAgentWorldbookCandidates_ACU(poolResult.candidates, {
    userInput: userMessage,
    recentContext,
    taskContext: buildTaskContextText_ACU(enabledTasks),
  }).slice(0, contextSettings.decisionWorldbookCandidateLimit).length;
  const shardCount = bodyCandidateCount === 0
    ? 0
    : Math.min(bodyCandidateCount, Math.max(1, Math.trunc(Number(previewControl.agentDecisionConcurrency) || 1)));

  const llmDecision = await runAgentDecisionForPlot_ACU({
    plotSettings,
    agentWorldbookControl: previewControl,
    userMessage,
    sharedContext: readonlyContext,
    enabledTasks,
    requireTaskPlan: executionMode === 'sequential',
    signal: params.signal,
  });
  return {
    engine,
    executionMode,
    simulatedCandidates: poolResult.simulatedCandidates,
    snapshotActive: poolResult.snapshotActive,
    active: llmDecision.active,
    fallbackReason: llmDecision.fallbackReason,
    totalRequests: shardCount,
    durationMs: Math.max(0, (deps.now ?? (() => Date.now()))() - startedAt),
    stageStats: [{ stage: 'finalGeneration', requests: shardCount, retries: 0, durationMs: Math.max(0, (deps.now ?? (() => Date.now()))() - startedAt) }],
    taskSelections: {},
    taskDecisions: llmDecision.taskPlan.map(item => ({
      taskId: item.taskId,
      name: item.taskId,
      run: item.run,
      reason: item.reason || (item.run ? '执行' : '跳过'),
    })),
    llmDecision,
  };
}
