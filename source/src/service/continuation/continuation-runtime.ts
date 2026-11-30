import { getChatArray_ACU } from '../../data/gateways/chat-gateway';
import { getActiveChatStorageIdentity_ACU } from '../../data/storage/chat-history';
import { FirstFloorContinuationStore_ACU } from './continuation-store';
import { CONTINUATION_FIRST_FLOOR_FIELD_ACU, buildMigratedContinuationEnvelope_ACU, stripLegacyContinuationLoopFields_ACU, validateContinuationSettings_ACU } from './continuation-store';
import { CONTINUATION_PROMPT_FORCE_DEFAULT_VERSION_V39_ACU, buildDefaultContinuationSettings_ACU } from './defaults';
import { ContinuationOrchestrator_ACU, type ContinuationPlanningContext_ACU } from './continuation-orchestrator';
import { ContinuationOutlinePlanner_ACU } from './outline-planner';
import { StageExecutionEngine_ACU, type ContinuationExecutionSnapshot_ACU } from './stage-execution-engine';
import { ContinuationAgentTurnPlanner_ACU } from './agent/agent-main-loop';
import {
  extractAgentRecallCodesFromChat_ACU,
  renderAgentStoryOverview_ACU,
  renderAgentStoryTail_ACU,
  type AgentContextRules_ACU,
} from './agent/agent-placeholder-resolver';
import { readAgentModuleSnapshot_ACU, renderAgentChronology_ACU, renderAgentConstraints_ACU, renderAgentHooksByIds_ACU, renderAgentInfoGapByIds_ACU, renderAgentStoryArc_ACU } from './agent/agent-module-store';
import { renderAgentUserRequirements_ACU } from './agent/agent-user-requirements';
import { ContinuationWorldbookContext_ACU } from './worldbook-context';
import { createSillyTavernContinuationHostBridge_ACU } from './sillytavern-host-bridge';
import { registerContinuationHostGenerationBridge_ACU } from './host-generation-bridge-registry';
import { settings_ACU } from '../runtime/state-manager';
import { saveSettings_ACU } from '../settings/settings-service';
import type { ContinuationHostGenerationBridge_ACU } from './host-generation-bridge';
import type { ContinuationPromptPlaceholder_ACU } from './prompt-template';
import { logWarn_ACU } from '../../shared/utils';
import type { ContinuationEnvelope_ACU, ContinuationSettings_ACU, ContinuationStage_ACU, ContinuationTask_ACU, StageRevision_ACU, StageTurn_ACU } from './model';

export interface ContinuationRuntime_ACU {
  orchestrator: ContinuationOrchestrator_ACU;
  bridge: ContinuationHostGenerationBridge_ACU;
  initialize(): Promise<ContinuationEnvelope_ACU | null>;
  read(): ContinuationEnvelope_ACU | null;
  dispose(): void;
}

let runtime_ACU: ContinuationRuntime_ACU | null = null;
let idSequence_ACU = 0;

function allocateContinuationId_ACU(prefix: string): string {
  idSequence_ACU += 1;
  const random = globalThis.crypto?.randomUUID?.() ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  return `${prefix}-${random}-${idSequence_ACU}`;
}

const STAGE_HISTORY_DETAILED_STAGES_ACU = 2;

function serializeStageTurnMeta_ACU(turn: StageTurn_ACU): string {
  const anchor = turn.timeAnchor ? `，anchor=${turn.timeAnchor}` : '';
  return `pacing=${turn.pacing}，function=${turn.function ?? '未标注'}，mainline=${turn.mainlineDelta ?? '未标注'}，time=${turn.timeAdvance ?? '未标注'}${anchor}`;
}

export function serializeStageHistory_ACU(task: ContinuationTask_ACU): string {
  if (!task.stages.length) return '还没有任何阶段，本次是第一个阶段。';
  const detailedFrom = Math.max(0, task.stages.length - STAGE_HISTORY_DETAILED_STAGES_ACU);
  const sections = task.stages.map((stage, index) => {
    const revision = stage.revisions.find(item => item.revision === stage.activeRevision) ?? null;
    const head = `## 第 ${stage.stageNumber} 阶段（${stage.status}，已完成 ${stage.completedTurns}/${revision?.outline.totalTurns ?? 0} 轮）`;
    if (!revision) return `${head}\n（该阶段没有可读的大纲。）`;
    const lines = [
      head,
      `标题：${revision.outline.title}`,
      `目标：${revision.outline.goal}`,
      `结构职责：${revision.outline.role ?? '未标注'}`,
      `时间目标：${revision.outline.timeSpanGoal ?? '未设定'}`,
    ];
    for (const node of revision.outline.nodes) {
      lines.push(`- 节点「${node.title}」：${node.goal}`);
      if (index >= detailedFrom) for (const turn of node.turns) lines.push(`  · [${serializeStageTurnMeta_ACU(turn)}] ${turn.goal}`);
    }
    if (index < detailedFrom) lines.push('（该阶段较早，已省略逐轮目标；其事实已进入纪要。）');
    return lines.join('\n');
  });
  return sections.join('\n\n');
}

export function renderEnabledStageOutline_ACU(stage: ContinuationStage_ACU | null, revision: StageRevision_ACU | null): string {
  if (!stage || !revision) return '当前没有正在启用的阶段大纲。';
  const lines = [
    `第 ${stage.stageNumber} 阶段（${stage.status}，活动 revision ${revision.revision}）`,
    `标题：${revision.outline.title}`,
    `目标：${revision.outline.goal}`,
    `节奏形态：${revision.outline.tempo}`,
    `结构职责：${revision.outline.role ?? '未标注'}`,
    `时间目标：${revision.outline.timeSpanGoal ?? '未设定'}`,
    `已完成轮数：${stage.completedTurns} / ${revision.outline.totalTurns}`,
  ];
  let turnNumber = 0;
  for (const node of revision.outline.nodes) {
    lines.push(`节点「${node.title}」：${node.goal}`);
    for (const turn of node.turns) {
      turnNumber += 1;
      const done = turnNumber <= stage.completedTurns ? '已完成' : '未完成';
      lines.push(`  ${turnNumber}. [${done}] [${serializeStageTurnMeta_ACU(turn)}] ${turn.goal}`);
    }
  }
  return lines.join('\n');
}

function completedPrefix_ACU(stage: ContinuationStage_ACU | null, revision: StageRevision_ACU | null): string {
  if (!stage || !revision || stage.completedTurns <= 0) return '';
  let remaining = stage.completedTurns;
  let turnNumber = 0;
  const parts: string[] = [];
  for (const node of revision.outline.nodes) {
    if (remaining <= 0) break;
    const turns = node.turns.slice(0, Math.min(remaining, node.turns.length));
    remaining -= turns.length;
    if (!turns.length) continue;
    const lines = [`节点「${node.title}」：${node.goal}`];
    for (const turn of turns) {
      turnNumber += 1;
      lines.push(`已完成第 ${turnNumber} 轮：[${serializeStageTurnMeta_ACU(turn)}] ${turn.goal}`);
    }
    parts.push(lines.join('\n'));
  }
  return parts.join('\n\n');
}

function buildResolvers_ACU(task: ContinuationTask_ACU, stage: ContinuationStage_ACU | null, revision: StageRevision_ACU | null, worldbook: ContinuationWorldbookContext_ACU, settings: ContinuationSettings_ACU, current?: ContinuationExecutionSnapshot_ACU): Partial<Record<ContinuationPromptPlaceholder_ACU, () => string | Promise<string>>> {
  const contextRules: AgentContextRules_ACU = { extractRules: settings.contextExtractRules, excludeRules: settings.contextExcludeRules };
  const storySource = () => ({ chat: getChatArray_ACU(), storyWindowFloors: settings.storyWindowFloors, storyTailFloors: settings.storyTailFloors, contextRules });
  const storyTail = () => renderAgentStoryTail_ACU(storySource());
  const background = () => worldbook.readRelevantBackground(`${task.originInstruction}\n${storyTail()}`);
  return {
    $ORIGIN_INSTRUCTION: () => task.originInstruction,
    $USER_REQUIREMENTS: () => renderAgentUserRequirements_ACU(readAgentModuleSnapshot_ACU(getChatArray_ACU()), task.originInstruction),
    $1: background,
    $STORY_OVERVIEW: () => renderAgentStoryOverview_ACU({ recallCodes: extractAgentRecallCodesFromChat_ACU(getChatArray_ACU()) }),
    $STORY_TAIL: storyTail,
    $STAGE_HISTORY: () => serializeStageHistory_ACU(task),
    $COMPLETED_STAGE_PART: () => completedPrefix_ACU(stage, revision),
    $REPLAN_INSTRUCTION: () => revision?.replanInstruction ?? '',
    $REMAINING_TURNS: () => revision ? String(revision.outline.totalTurns - (stage?.completedTurns ?? 0)) : '',
    $CURRENT_STAGE: () => stage && revision ? `阶段 ${stage.stageNumber}: ${revision.outline.title}\n${revision.outline.goal}` : '',
    $CURRENT_NODE: () => current ? `${current.node.title}\n${current.node.goal}` : '',
    $CURRENT_TURN_GOAL: () => current?.turn.goal ?? '',
    $STORY_ARC: () => renderAgentStoryArc_ACU(
      readAgentModuleSnapshot_ACU(getChatArray_ACU()),
      task.stages.filter(item => item.status === 'completed').map(item => item.stageNumber),
    ),
    $OUTLINE_WINDOW: () => renderEnabledStageOutline_ACU(stage, revision),
    $HOOKS_LEDGER: () => renderAgentHooksByIds_ACU(readAgentModuleSnapshot_ACU(getChatArray_ACU())),
    $INFO_GAP: () => renderAgentInfoGapByIds_ACU(readAgentModuleSnapshot_ACU(getChatArray_ACU())),
    $CHRONOLOGY: () => renderAgentChronology_ACU(readAgentModuleSnapshot_ACU(getChatArray_ACU())),
    $ACTIVE_CONSTRAINTS: () => renderAgentConstraints_ACU(readAgentModuleSnapshot_ACU(getChatArray_ACU())),
    $TURN_NUMBER: () => current ? String(current.turnNumber) : '',
    $NODE_TURN_NUMBER: () => current ? String(current.nodeTurnNumber) : '',
  };
}

function getChatIdentity_ACU(): string {
  return getActiveChatStorageIdentity_ACU(getChatArray_ACU());
}

function hasLegacyContinuationLoopFields_ACU(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const loopSettings = (value as Record<string, unknown>).loopSettings;
  if (!loopSettings || typeof loopSettings !== 'object' || Array.isArray(loopSettings)) return false;
  return Object.prototype.hasOwnProperty.call(loopSettings, 'quickReplyContent')
    || Object.prototype.hasOwnProperty.call(loopSettings, 'currentPromptIndex');
}

const GLOBAL_CONTINUATION_SETTINGS_KEY_ACU = 'continuationGlobalSettings';

export function readGlobalContinuationSettings_ACU(): ContinuationSettings_ACU | null {
  const raw = (settings_ACU as Record<string, unknown> | undefined)?.[GLOBAL_CONTINUATION_SETTINGS_KEY_ACU];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  try {
    return validateContinuationSettings_ACU(JSON.parse(JSON.stringify(raw)));
  } catch (error) {
    logWarn_ACU('全局续写设置副本无效，回落内置默认:', error);
    return null;
  }
}

export function writeGlobalContinuationSettings_ACU(settings: ContinuationSettings_ACU): void {
  const record = settings_ACU as Record<string, unknown> | undefined;
  if (!record) return;
  const previous = record[GLOBAL_CONTINUATION_SETTINGS_KEY_ACU];
  record[GLOBAL_CONTINUATION_SETTINGS_KEY_ACU] = JSON.parse(JSON.stringify(settings));
  try {
    if (!saveSettings_ACU().saved) {
      record[GLOBAL_CONTINUATION_SETTINGS_KEY_ACU] = previous;
      logWarn_ACU('全局续写设置副本保存失败，已回滚内存态');
    }
  } catch (error) {
    record[GLOBAL_CONTINUATION_SETTINGS_KEY_ACU] = previous;
    logWarn_ACU('全局续写设置副本保存异常，已回滚内存态:', error);
  }
}

export function buildInitialContinuationSettings_ACU(): ContinuationSettings_ACU {
  return readGlobalContinuationSettings_ACU() ?? buildDefaultContinuationSettings_ACU();
}

async function migrateLegacySettings_ACU(store: FirstFloorContinuationStore_ACU): Promise<ContinuationEnvelope_ACU | null> {
  const existing = store.readPersisted();
  const legacyPlotSettings = settings_ACU?.plotSettings;
  if (!existing) {
    const migration = buildMigratedContinuationEnvelope_ACU(legacyPlotSettings, buildInitialContinuationSettings_ACU());
    if (!migration.didMigrate) return null;
    await store.replaceAtomically(migration.envelope);
  } else {
    const first = getChatArray_ACU()?.[0] as Record<string, unknown> | undefined;
    const raw = first?.[CONTINUATION_FIRST_FLOOR_FIELD_ACU] as { settings?: { promptForceDefaultVersion?: string } } | undefined;
    if (raw && raw.settings?.promptForceDefaultVersion !== CONTINUATION_PROMPT_FORCE_DEFAULT_VERSION_V39_ACU) {
      await store.updatePersistedAtomically(current => current ? { ...current, settings: validateContinuationSettings_ACU(current.settings) } : existing);
    }
  }
  if (!hasLegacyContinuationLoopFields_ACU(legacyPlotSettings)) return store.read();
  const stripped = stripLegacyContinuationLoopFields_ACU(legacyPlotSettings);
  if (stripped && typeof stripped === 'object' && !Array.isArray(stripped)) {
    const previous = settings_ACU.plotSettings;
    settings_ACU.plotSettings = stripped as Record<string, unknown>;
    try {
      if (!saveSettings_ACU().saved) settings_ACU.plotSettings = previous;
    } catch (error) {
      settings_ACU.plotSettings = previous;
      throw error;
    }
  }
  return store.read();
}

function createRuntime_ACU(): ContinuationRuntime_ACU {
  const store = new FirstFloorContinuationStore_ACU();
  const worldbook = new ContinuationWorldbookContext_ACU();
  const planner = new ContinuationOutlinePlanner_ACU();
  const agentPlanner = new ContinuationAgentTurnPlanner_ACU();
  let bridgeRef: ContinuationHostGenerationBridge_ACU | null = null;
  const executionEngine = new StageExecutionEngine_ACU({
    readEnvelope: () => store.readPersisted(),
    getChatIdentity: getChatIdentity_ACU,
    allocateId: allocateContinuationId_ACU,
    planner: agentPlanner,
  });
  const orchestrator = new ContinuationOrchestrator_ACU({
    store,
    planner,
    executionEngine,
    getChatIdentity: getChatIdentity_ACU,
    now: () => Date.now(),
    allocateId: allocateContinuationId_ACU,
    createOutlineResolvers: (context: ContinuationPlanningContext_ACU) => {
      const stage = context.stage;
      const revision = stage?.revisions.find(item => item.revision === stage.activeRevision) ?? null;
      return buildResolvers_ACU(context.task, stage, revision, worldbook, context.envelope.settings);
    },
    hasLiveHostClaim: chatIdentity => bridgeRef?.hasLiveClaim(chatIdentity) ?? false,
    invalidateHostClaim: chatIdentity => { bridgeRef?.invalidateStartedByChat(chatIdentity); },
    stopHostGeneration: () => { bridgeRef?.stopHostGeneration(); },
    buildFallbackSettings: buildInitialContinuationSettings_ACU,
    onSettingsReplaced: writeGlobalContinuationSettings_ACU,
  });
  const bridge = createSillyTavernContinuationHostBridge_ACU(orchestrator);
  bridgeRef = bridge;
  const unregister = registerContinuationHostGenerationBridge_ACU(bridge);
  return {
    orchestrator,
    bridge,
    initialize: () => migrateLegacySettings_ACU(store),
    read: () => {
      const persisted = store.readPersisted();
      const task = persisted?.activeTask;
      if (persisted && task?.status === 'running' && task.pendingHostTurn?.status === 'awaiting_generation' && bridge.hasLiveClaim(getChatIdentity_ACU())) {
        return persisted;
      }
      return store.read();
    },
    dispose: () => {
      unregister();
      if (runtime_ACU?.orchestrator === orchestrator) runtime_ACU = null;
    },
  };
}

export function getContinuationRuntime_ACU(): ContinuationRuntime_ACU {
  if (!runtime_ACU) runtime_ACU = createRuntime_ACU();
  return runtime_ACU;
}

export function resetContinuationRuntimeForTests_ACU(): void {
  runtime_ACU?.dispose();
  runtime_ACU = null;
  idSequence_ACU = 0;
}
