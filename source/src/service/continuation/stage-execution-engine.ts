import { ContinuationValidationError_ACU, createContinuationError_ACU, type ContinuationEnvelope_ACU, type ContinuationInternalAiRequestIdentity_ACU, type ContinuationStage_ACU, type ContinuationTask_ACU, type StageNode_ACU, type StageRevision_ACU, type StageTurn_ACU, type TurnAttemptIdentity_ACU } from './model';
import type { AgentAdjustProgressAction_ACU, AgentAdjustProgressReceipt_ACU, AgentModuleSnapshot_ACU, AgentOutlineOpResult_ACU, AgentWritableModule_ACU, ContinuationAgentTurnPlanResult_ACU } from './agent/agent-model';
import type { ContinuationMaterialRepairResult_ACU } from './agent/agent-workflow';
import type { ContinuationAgentTurnPlanner_ACU } from './agent/agent-main-loop';

export interface ContinuationExecutionSnapshot_ACU {
  envelope: ContinuationEnvelope_ACU;
  task: ContinuationTask_ACU;
  stage: ContinuationStage_ACU;
  revision: StageRevision_ACU;
  node: StageNode_ACU;
  turn: StageTurn_ACU;
  turnNumber: number;
  nodeTurnNumber: number;
}

export interface ContinuationAgentExecutionContext_ACU {
  envelope: ContinuationEnvelope_ACU;
  task: ContinuationTask_ACU;
  stage: ContinuationStage_ACU | null;
  revision: StageRevision_ACU | null;
  node: StageNode_ACU | null;
  turn: StageTurn_ACU | null;
  turnNumber: number | null;
  nodeTurnNumber: number | null;
}

export interface ContinuationPreparedTurnInstruction_ACU {
  identity: TurnAttemptIdentity_ACU;
  instruction: ContinuationAgentTurnPlanResult_ACU;
}

export interface StageExecutionEngineDependencies_ACU {
  readEnvelope: () => ContinuationEnvelope_ACU | null;
  getChatIdentity: () => string;
  allocateId: (prefix: string) => string;
  planner: ContinuationAgentTurnPlanner_ACU;
}

function fail_ACU(code: 'CONTINUATION_TASK_NOT_FOUND' | 'CONTINUATION_TASK_STATE_INVALID', message: string): never {
  throw new ContinuationValidationError_ACU(createContinuationError_ACU(code, 'turn_call', message, false));
}

function currentSnapshot_ACU(envelope: ContinuationEnvelope_ACU | null): ContinuationExecutionSnapshot_ACU {
  const task = envelope?.activeTask;
  if (!task) fail_ACU('CONTINUATION_TASK_NOT_FOUND', '当前聊天没有智能续写任务');
  if (task.status !== 'running' || !task.activeStageId) fail_ACU('CONTINUATION_TASK_STATE_INVALID', '当前任务不允许生成每轮指令');
  const stage = task.stages.find(item => item.stageId === task.activeStageId);
  if (!stage || stage.status !== 'running') fail_ACU('CONTINUATION_TASK_STATE_INVALID', '当前阶段不允许生成每轮指令');
  const revision = stage.revisions.find(item => item.revision === stage.activeRevision);
  if (!revision || !revision.frozen) fail_ACU('CONTINUATION_TASK_STATE_INVALID', '当前阶段大纲尚未冻结');
  const node = revision.outline.nodes[stage.activeNodeIndex];
  const turn = node?.turns[stage.activeTurnIndex];
  if (!node || !turn) fail_ACU('CONTINUATION_TASK_STATE_INVALID', '当前阶段游标无效');
  const previousTurns = revision.outline.nodes.slice(0, stage.activeNodeIndex).reduce((total, item) => total + item.turns.length, 0) + stage.activeTurnIndex;
  if (stage.completedTurns !== previousTurns) fail_ACU('CONTINUATION_TASK_STATE_INVALID', '当前阶段游标与已完成轮数不一致');
  return { envelope, task, stage, revision, node, turn, turnNumber: previousTurns + 1, nodeTurnNumber: stage.activeTurnIndex + 1 };
}

export function currentAgentContext_ACU(envelope: ContinuationEnvelope_ACU | null): ContinuationAgentExecutionContext_ACU {
  const task = envelope?.activeTask;
  if (!task) fail_ACU('CONTINUATION_TASK_NOT_FOUND', '当前聊天没有智能续写任务');
  if (task.status !== 'running' || task.stopReason !== null) fail_ACU('CONTINUATION_TASK_STATE_INVALID', '当前任务不允许生成每轮指令');
  const empty: ContinuationAgentExecutionContext_ACU = { envelope: envelope!, task, stage: null, revision: null, node: null, turn: null, turnNumber: null, nodeTurnNumber: null };
  const stage = task.activeStageId ? task.stages.find(item => item.stageId === task.activeStageId) ?? null : null;
  if (!stage) return empty;
  const revision = stage.revisions.find(item => item.revision === stage.activeRevision) ?? null;
  if (stage.status !== 'running' || !revision || !revision.frozen) return { ...empty, stage, revision };
  const node = revision.outline.nodes[stage.activeNodeIndex] ?? null;
  const turn = node?.turns[stage.activeTurnIndex] ?? null;
  if (!node || !turn) return { ...empty, stage, revision };
  const previousTurns = revision.outline.nodes.slice(0, stage.activeNodeIndex).reduce((total, item) => total + item.turns.length, 0) + stage.activeTurnIndex;
  return { envelope: envelope!, task, stage, revision, node, turn, turnNumber: previousTurns + 1, nodeTurnNumber: stage.activeTurnIndex + 1 };
}

function currentMaterialRepairContext_ACU(envelope: ContinuationEnvelope_ACU | null): ContinuationAgentExecutionContext_ACU {
  const task = envelope?.activeTask;
  if (!task) fail_ACU('CONTINUATION_TASK_NOT_FOUND', '当前聊天没有可承载资料补足的智能续写任务');
  if (task.status !== 'paused') fail_ACU('CONTINUATION_TASK_STATE_INVALID', '只有暂停空档允许补足智能续写资料');
  const empty: ContinuationAgentExecutionContext_ACU = { envelope: envelope!, task, stage: null, revision: null, node: null, turn: null, turnNumber: null, nodeTurnNumber: null };
  const stage = task.activeStageId ? task.stages.find(item => item.stageId === task.activeStageId) ?? null : null;
  if (!stage) return empty;
  const revision = stage.revisions.find(item => item.revision === stage.activeRevision) ?? null;
  if (!revision) return { ...empty, stage };
  const node = revision.outline.nodes[stage.activeNodeIndex] ?? null;
  const turn = node?.turns[stage.activeTurnIndex] ?? null;
  if (!node || !turn) return { ...empty, stage, revision };
  const previousTurns = revision.outline.nodes.slice(0, stage.activeNodeIndex).reduce((total, item) => total + item.turns.length, 0) + stage.activeTurnIndex;
  return { envelope: envelope!, task, stage, revision, node, turn, turnNumber: previousTurns + 1, nodeTurnNumber: stage.activeTurnIndex + 1 };
}

export class StageExecutionEngine_ACU {
  constructor(private readonly dependencies: StageExecutionEngineDependencies_ACU) {}

  async prepareCurrentTurnInstruction(
    isLeaseCurrent: () => boolean = () => true,
    applyOutline?: (instruction: string) => Promise<AgentOutlineOpResult_ACU>,
    signal?: AbortSignal | null,
    adjustProgress?: (action: AgentAdjustProgressAction_ACU) => Promise<AgentAdjustProgressReceipt_ACU>,
  ): Promise<ContinuationPreparedTurnInstruction_ACU> {
    const chatIdentity = this.dependencies.getChatIdentity();
    const initial = currentAgentContext_ACU(this.dependencies.readEnvelope());
    const taskId = initial.task.taskId;
    const isCurrent = (candidate: ContinuationInternalAiRequestIdentity_ACU): boolean => {
      if (!isLeaseCurrent() || candidate.chatIdentity !== chatIdentity || candidate.taskId !== taskId) return false;
      if (this.dependencies.getChatIdentity() !== chatIdentity) return false;
      const task = this.dependencies.readEnvelope()?.activeTask;
      return !!task && task.taskId === taskId && task.status === 'running' && task.stopReason === null;
    };

    const attemptId = this.dependencies.allocateId('attempt');
    const readContext = () => currentAgentContext_ACU(this.dependencies.readEnvelope());
    const instruction = await this.dependencies.planner.plan({
      settings: initial.envelope.settings,
      readContext,
      createInternalRequestIdentity: () => {
        const context = readContext();
        return {
          source: 'turn_instruction',
          requestId: this.dependencies.allocateId('turn-request'),
          chatIdentity,
          taskId,
          stageId: context.stage?.stageId ?? 'pre-outline',
          revision: context.revision?.revision ?? 0,
          nodeId: context.node?.id,
          turnId: context.turn?.id,
          attemptId,
        };
      },
      isInternalRequestCurrent: isCurrent,
      applyOutline,
      adjustProgress,
      signal,
    });

    const snapshot = currentSnapshot_ACU(this.dependencies.readEnvelope());
    return {
      identity: {
        chatIdentity, taskId: snapshot.task.taskId, stageId: snapshot.stage.stageId,
        revision: snapshot.revision.revision, nodeId: snapshot.node.id, turnId: snapshot.turn.id, attemptId,
      },
      instruction,
    };
  }

  async repairMaterials(
    snapshot: AgentModuleSnapshot_ACU,
    targetModules: readonly AgentWritableModule_ACU[],
    isLeaseCurrent: () => boolean = () => true,
    signal?: AbortSignal | null,
  ): Promise<ContinuationMaterialRepairResult_ACU> {
    const chatIdentity = this.dependencies.getChatIdentity();
    const initial = currentMaterialRepairContext_ACU(this.dependencies.readEnvelope());
    const taskId = initial.task.taskId;
    const attemptId = this.dependencies.allocateId('material-repair-attempt');
    const readContext = () => currentMaterialRepairContext_ACU(this.dependencies.readEnvelope());
    const isCurrent = (candidate: ContinuationInternalAiRequestIdentity_ACU): boolean => {
      if (!isLeaseCurrent() || candidate.chatIdentity !== chatIdentity || candidate.taskId !== taskId) return false;
      if (this.dependencies.getChatIdentity() !== chatIdentity || signal?.aborted) return false;
      const task = this.dependencies.readEnvelope()?.activeTask;
      return !!task && task.taskId === taskId && task.status === 'paused';
    };
    return this.dependencies.planner.repairMaterials({
      settings: initial.envelope.settings,
      readContext,
      snapshot,
      targetModules,
      createInternalRequestIdentity: attempt => {
        const context = readContext();
        return {
          source: 'turn_instruction',
          requestId: this.dependencies.allocateId('material-repair-request'),
          chatIdentity,
          taskId,
          stageId: context.stage?.stageId ?? 'material-repair',
          revision: context.revision?.revision ?? 0,
          nodeId: context.node?.id,
          turnId: context.turn?.id,
          attemptId: `${attemptId}-${attempt}`,
        };
      },
      isInternalRequestCurrent: isCurrent,
      signal,
    });
  }
}
