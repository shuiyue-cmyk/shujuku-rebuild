import { getChatArray_ACU } from '../../data/gateways/chat-gateway';
import { isAiFloor_ACU } from '../../shared/ai-floor';
import { sha256HexSync_ACU } from '../../shared/sha256-sync';
import { buildDefaultContinuationSettings_ACU } from './defaults';
import { FirstFloorContinuationStore_ACU } from './continuation-store';
import { cursorFromCompletedTurns_ACU, getStableMessageIdentity_ACU, reconcileTaskCursorFromChat_ACU } from './stage-cursor';
import { resolveHostRetryMode_ACU } from './host-retry-mode';
import { acceptPlannedStageRevision_ACU, ContinuationOutlinePlanner_ACU, createPlannedStageRevision_ACU, freezePlannedStageRevision_ACU, type ContinuationOutlinePlanningResult_ACU } from './outline-planner';
import { listStageOutlineTurns_ACU, resolveContinuationTurnRange_ACU, resolveStageOutlinePacingContext_ACU, validateReplannedStageOutline_ACU, validateStageOutlinePacing_ACU } from './outline-schema';
import { CONTINUATION_RECOVERABLE_STOP_REASONS_ACU, ContinuationValidationError_ACU, createContinuationError_ACU, type ContinuationEnvelope_ACU, type ContinuationError_ACU, type ContinuationHostGenerationCapture_ACU, type ContinuationPendingEvaluationSettings_ACU, type ContinuationReplanConstraints_ACU, type ContinuationRevisionReason_ACU, type ContinuationSettings_ACU, type ContinuationStage_ACU, type ContinuationTask_ACU, type ContinuationWriteGuard_ACU, type StageOutline_ACU, type StageRevision_ACU, type TurnAttemptIdentity_ACU } from './model';
import { StageExecutionEngine_ACU, type ContinuationPreparedTurnInstruction_ACU, type ContinuationExecutionSnapshot_ACU } from './stage-execution-engine';
import { AGENT_WRITABLE_MODULES_ACU, type AgentAdjustProgressAction_ACU, type AgentAdjustProgressReceipt_ACU, type AgentConversationAppend_ACU, type AgentModuleSnapshot_ACU, type AgentOutlineEditOp_ACU, type AgentOutlineOpResult_ACU, type AgentWritableModule_ACU } from './agent/agent-model';
import { CONTINUATION_REPAIRABLE_MODULES_ACU, type ContinuationWorkflowStep_ACU } from './agent/agent-workflow';
import { appendAgentConversationToChat_ACU, clearAgentConversationField_ACU } from './agent/agent-conversation-store';
import { clearAgentModuleField_ACU, readAgentModuleSnapshot_ACU, writeAgentModuleSnapshot_ACU, alignAgentModuleSnapshotToFloor_ACU } from './agent/agent-module-store';
import { seedAgentUserRequirementsIfEmpty_ACU } from './agent/agent-user-requirements';
import { clearAgentRunState_ACU } from './agent/agent-run-cache';
import { clearAgentSessionLog_ACU, logAgentSession_ACU } from './agent/agent-session-log';
import type { ContinuationPromptPlaceholder_ACU } from './prompt-template';

export interface SendAgentMessageInput_ACU { text: string; }
export type SendAgentMessageDisposition_ACU = 'continue_now' | 'queued_after_host' | 'accepted_without_resume';
export interface SendAgentMessageResult_ACU extends ContinuationOrchestratorResult_ACU {
  created: boolean;
  interrupted: boolean;
  disposition: SendAgentMessageDisposition_ACU;
  detail?: string;
  shouldContinue: boolean;
}
export interface ReplaceActiveOutlineInput_ACU {
  outline: StageOutline_ACU;
  expectedStageId?: string;
  expectedRevision?: number;
}
export interface ClearContinuationDataResult_ACU { envelope: ContinuationEnvelope_ACU; clearedModules: boolean; clearedConversation: boolean; }
export interface ContinuationPlanningContext_ACU { envelope: ContinuationEnvelope_ACU; task: ContinuationTask_ACU; stage: ContinuationStage_ACU | null; reason: ContinuationRevisionReason_ACU; replanInstruction: string; }
export interface CreateContinuationTaskInput_ACU { originInstruction: string; }
export interface ReplanContinuationInput_ACU { instruction?: string; }
export interface AcceptOutlineInput_ACU { outline?: StageOutline_ACU; }
export interface ReplaceContinuationSettingsInput_ACU { settings: ContinuationEnvelope_ACU['settings']; }
export interface RepairContinuationMaterialsInput_ACU { modules: readonly AgentWritableModule_ACU[]; }
export interface RepairContinuationMaterialsResult_ACU extends ContinuationOrchestratorResult_ACU {
  repairedModules: AgentWritableModule_ACU[];
  failedModules: AgentWritableModule_ACU[];
  steps: ContinuationWorkflowStep_ACU[];
}
export interface ContinuationOrchestratorResult_ACU { envelope: ContinuationEnvelope_ACU; task: ContinuationTask_ACU; planning?: Pick<ContinuationOutlinePlanningResult_ACU, 'attempts' | 'apiPreset' | 'requiresReview'>; }
export interface ContinuationHostTurnActionResult_ACU extends ContinuationOrchestratorResult_ACU {
  preparedTurn?: ContinuationPreparedTurnInstruction_ACU;
  retryHostGeneration?: boolean;
}
export interface RecordHostTurnInput_ACU { identity: TurnAttemptIdentity_ACU; capture: ContinuationHostGenerationCapture_ACU; }
export interface RejectHostTurnInput_ACU { identity: TurnAttemptIdentity_ACU; messageIndex: number; }
export interface ContinuationPendingHostTurnSnapshot_ACU { settings: ContinuationEnvelope_ACU['settings']; pending: NonNullable<ContinuationTask_ACU['pendingHostTurn']>;  taskStopped: boolean;  taskRunning: boolean; }

export interface ContinuationOrchestratorDependencies_ACU {
  store: FirstFloorContinuationStore_ACU;
  planner: ContinuationOutlinePlanner_ACU;
  executionEngine: StageExecutionEngine_ACU;
  getChatIdentity: () => string;
  now: () => number;
  allocateId: (prefix: string) => string;
  createOutlineResolvers: (context: ContinuationPlanningContext_ACU) => Partial<Record<ContinuationPromptPlaceholder_ACU, () => string | Promise<string | null | undefined> | null | undefined>>;
  hasLiveHostClaim?: (chatIdentity: string) => boolean;
  invalidateHostClaim?: (chatIdentity: string) => void;
  stopHostGeneration?: (chatIdentity: string) => void;
  appendAgentConversation?: (appends: readonly AgentConversationAppend_ACU[]) => Promise<boolean>;
  clearAgentModules?: () => Promise<boolean>;
  clearAgentConversation?: () => Promise<boolean>;
  buildFallbackSettings?: () => ContinuationSettings_ACU;
  onSettingsReplaced?: (settings: ContinuationSettings_ACU) => void;
}

type Lease_ACU = { id: string; epoch: number };
const leasesByChat_ACU = new Map<string, Lease_ACU>();
const epochsByChat_ACU = new Map<string, number>();
const abortControllersByChat_ACU = new Map<string, AbortController>();
const deadlineTimersByChat_ACU = new Map<string, ReturnType<typeof setTimeout>>();

function fail_ACU(code: 'CONTINUATION_OPERATION_BUSY' | 'CONTINUATION_ORIGIN_INSTRUCTION_EMPTY' | 'CONTINUATION_TASK_NOT_FOUND' | 'CONTINUATION_TASK_STATE_INVALID', message: string): never {
  throw new ContinuationValidationError_ACU(createContinuationError_ACU(code, 'persist', message, false));
}

interface ContinuationMaterialAnchor_ACU {
  chatIdentity: string;
  messageIndex: number;
  messageKey: string;
  swipeId: string;
  contentDigest: string;
  chatLength: number;
}

function rejectMaterialRepair_ACU(
  code: 'CONTINUATION_AGENT_SNAPSHOT_INVALID' | 'CONTINUATION_INTERNAL_REQUEST_STALE',
  message: string,
  details?: Record<string, unknown>,
): never {
  throw new ContinuationValidationError_ACU(createContinuationError_ACU(code, 'agent_persist', message, false, details));
}

function messageContent_ACU(message: Record<string, unknown>): string {
  return typeof message.mes === 'string' ? message.mes : typeof message.message === 'string' ? message.message : '';
}

function resolveContinuationMaterialAnchor_ACU(chat: any[], chatIdentity: string): ContinuationMaterialAnchor_ACU {
  let messageIndex = -1;
  for (let index = chat.length - 1; index >= 0; index -= 1) {
    if (isAiFloor_ACU(chat[index])) { messageIndex = index; break; }
  }
  const message = messageIndex >= 0 && chat[messageIndex] && typeof chat[messageIndex] === 'object' && !Array.isArray(chat[messageIndex])
    ? chat[messageIndex] as Record<string, unknown>
    : null;
  if (!chatIdentity || !message) {
    rejectMaterialRepair_ACU('CONTINUATION_AGENT_SNAPSHOT_INVALID', '当前聊天没有可承载资料补足结果的楼层');
  }
  const rawMessageId = message.message_id;
  const messageId = typeof rawMessageId === 'string' || typeof rawMessageId === 'number' ? rawMessageId : messageIndex;
  const swipeId = typeof message.swipe_id === 'number' && Number.isInteger(message.swipe_id) && message.swipe_id >= 0
    ? String(message.swipe_id)
    : '0';
  return {
    chatIdentity,
    messageIndex,
    messageKey: `${typeof messageId}:${String(messageId)}`,
    swipeId,
    contentDigest: sha256HexSync_ACU(messageContent_ACU(message)),
    chatLength: chat.length,
  };
}

function assertContinuationMaterialAnchorCurrent_ACU(anchor: ContinuationMaterialAnchor_ACU, chat: any[], chatIdentity: string): void {
  if (chat.length !== anchor.chatLength) {
    rejectMaterialRepair_ACU('CONTINUATION_INTERNAL_REQUEST_STALE', '资料补足期间聊天楼层已变化，拒绝写入迟到结果');
  }
  const current = resolveContinuationMaterialAnchor_ACU(chat, chatIdentity);
  if (current.chatIdentity !== anchor.chatIdentity || current.messageIndex !== anchor.messageIndex
    || current.messageKey !== anchor.messageKey
    || current.swipeId !== anchor.swipeId || current.contentDigest !== anchor.contentDigest) {
    rejectMaterialRepair_ACU('CONTINUATION_INTERNAL_REQUEST_STALE', '资料补足的冻结楼层或 swipe 已变化，拒绝写入迟到结果', { expected: anchor, actual: current });
  }
}

export const __resolveContinuationMaterialAnchorForTests_ACU = resolveContinuationMaterialAnchor_ACU;

export const __assertContinuationMaterialAnchorCurrentForTests_ACU = assertContinuationMaterialAnchorCurrent_ACU;

function materialAuthorityFingerprint_ACU(snapshot: AgentModuleSnapshot_ACU): string {
  return sha256HexSync_ACU(JSON.stringify(snapshot));
}

function assertContinuationMaterialWriteSet_ACU(
  before: AgentModuleSnapshot_ACU,
  after: AgentModuleSnapshot_ACU,
  targets: readonly AgentWritableModule_ACU[],
): void {
  const allowed = new Set(targets);
  if (before.schemaVersion !== after.schemaVersion || before.settledThroughIndex !== after.settledThroughIndex
    || before.materialCompletion.rangeStartIndex !== after.materialCompletion.rangeStartIndex
    || before.materialCompletion.rangeEndIndex !== after.materialCompletion.rangeEndIndex) {
    rejectMaterialRepair_ACU('CONTINUATION_AGENT_SNAPSHOT_INVALID', '定向补足越权修改了资料版本、水位或结算范围');
  }
  for (const module of AGENT_WRITABLE_MODULES_ACU) {
    if (allowed.has(module)) continue;
    if (JSON.stringify(before[module]) !== JSON.stringify(after[module])
      || before.revisions[module] !== after.revisions[module]
      || before.materialCompletion.modules[module] !== after.materialCompletion.modules[module]) {
      rejectMaterialRepair_ACU('CONTINUATION_AGENT_SNAPSHOT_INVALID', `定向补足越权修改了非目标模块：${module}`);
    }
  }
  const beforePending = before.pendingFixes.filter(item => !allowed.has(item.module));
  const afterPending = after.pendingFixes.filter(item => !allowed.has(item.module));
  if (JSON.stringify(beforePending) !== JSON.stringify(afterPending)) {
    rejectMaterialRepair_ACU('CONTINUATION_AGENT_SNAPSHOT_INVALID', '定向补足越权修改了非目标模块的 pendingFixes');
  }
}

function cloneOutline_ACU(outline: StageOutline_ACU): StageOutline_ACU {
  return { ...outline, nodes: outline.nodes.map(node => ({ ...node, turns: node.turns.map(turn => ({ ...turn })) })) };
}

function pendingEvaluationSettings_ACU(settings: ContinuationSettings_ACU): ContinuationPendingEvaluationSettings_ACU {
  return {
    loopTags: settings.loopTags,
    retryDelaySeconds: settings.retryDelaySeconds,
    minGenerationTokens: settings.minGenerationTokens,
    generationRetryLimit: settings.generationRetryLimit,
  };
}

function rejectOutlineEdit_ACU(message: string, details?: Record<string, unknown>): never {
  throw new ContinuationValidationError_ACU(createContinuationError_ACU('CONTINUATION_AGENT_WRITE_REJECTED', 'agent_loop', message, false, details));
}

function applyOutlineEditOps_ACU(outline: StageOutline_ACU, edits: readonly AgentOutlineEditOp_ACU[], allocateId: (prefix: string) => string): StageOutline_ACU {
  const draft = cloneOutline_ACU(outline);
  const applyTurnMetadata = (turn: StageOutline_ACU['nodes'][number]['turns'][number], edit: Extract<AgentOutlineEditOp_ACU, { op: 'set_turn_goal' | 'insert_turn' }>): void => {
    if (edit.pacing !== undefined) turn.pacing = edit.pacing;
    if (edit.function !== undefined) turn.function = edit.function;
    if (edit.mainlineDelta !== undefined) turn.mainlineDelta = edit.mainlineDelta;
    if (edit.timeAdvance !== undefined) turn.timeAdvance = edit.timeAdvance;
    if (edit.timeAnchor === null) {
      delete turn.timeAnchor;
    } else if (edit.timeAnchor !== undefined) {
      turn.timeAnchor = edit.timeAnchor;
    }
  };
  for (const edit of edits) {
    if (edit.op === 'set_turn_goal') {
      const turn = draft.nodes.flatMap(node => node.turns).find(item => item.id === edit.turnId);
      if (!turn) rejectOutlineEdit_ACU(`set_turn_goal 找不到轮次：${edit.turnId}`, { turnId: edit.turnId });
      turn.goal = edit.goal;
      applyTurnMetadata(turn, edit);
      continue;
    }
    if (edit.op === 'set_node_goal') {
      const node = draft.nodes.find(item => item.id === edit.nodeId);
      if (!node) rejectOutlineEdit_ACU(`set_node_goal 找不到节点：${edit.nodeId}`, { nodeId: edit.nodeId });
      node.goal = edit.goal;
      continue;
    }
    if (edit.op === 'insert_turn') {
      const node = draft.nodes.find(item => item.id === edit.nodeId);
      if (!node) rejectOutlineEdit_ACU(`insert_turn 找不到节点：${edit.nodeId}`, { nodeId: edit.nodeId });
      const newTurn: StageOutline_ACU['nodes'][number]['turns'][number] = {
        id: allocateId('turn'),
        goal: edit.goal,
        pacing: edit.pacing ?? 'setup',
        function: edit.function ?? 'transition',
        mainlineDelta: edit.mainlineDelta ?? 'hold',
        timeAdvance: edit.timeAdvance ?? 'continuous',
        ...(edit.timeAnchor ? { timeAnchor: edit.timeAnchor } : {}),
      };
      if (edit.afterTurnId === null) {
        node.turns.unshift(newTurn);
        continue;
      }
      const anchor = node.turns.findIndex(item => item.id === edit.afterTurnId);
      if (anchor < 0) rejectOutlineEdit_ACU(`insert_turn 的 afterTurnId 不在节点 ${edit.nodeId} 内：${edit.afterTurnId}`, { nodeId: edit.nodeId, afterTurnId: edit.afterTurnId });
      node.turns.splice(anchor + 1, 0, newTurn);
      continue;
    }
    const node = draft.nodes.find(item => item.turns.some(turn => turn.id === edit.turnId));
    if (!node) rejectOutlineEdit_ACU(`remove_turn 找不到轮次：${edit.turnId}`, { turnId: edit.turnId });
    node.turns = node.turns.filter(turn => turn.id !== edit.turnId);
  }
  const nodes = draft.nodes.map(node => ({ ...node, suggestedTurns: node.turns.length }));
  return { ...draft, nodes, totalTurns: nodes.reduce((sum, node) => sum + node.turns.length, 0) };
}

function guardForTask_ACU(chatIdentity: string, task: ContinuationTask_ACU | null): ContinuationWriteGuard_ACU {
  const stage = task?.activeStageId ? task.stages.find(item => item.stageId === task.activeStageId) : null;
  return task
    ? { chatIdentity, taskId: task.taskId, stageId: task.activeStageId, revision: stage?.activeRevision }
    : { chatIdentity };
}

function getActiveStage_ACU(task: ContinuationTask_ACU): ContinuationStage_ACU {
  const stage = task.activeStageId ? task.stages.find(item => item.stageId === task.activeStageId) : null;
  if (!stage) fail_ACU('CONTINUATION_TASK_STATE_INVALID', '任务缺少活动阶段');
  return stage;
}

function getActiveRevision_ACU(stage: ContinuationStage_ACU): StageRevision_ACU {
  const revision = stage.revisions.find(item => item.revision === stage.activeRevision);
  if (!revision) fail_ACU('CONTINUATION_TASK_STATE_INVALID', '阶段缺少活动 revision');
  return revision;
}

function taskResult_ACU(envelope: ContinuationEnvelope_ACU, planning?: ContinuationOrchestratorResult_ACU['planning']): ContinuationOrchestratorResult_ACU {
  if (!envelope.activeTask) fail_ACU('CONTINUATION_TASK_NOT_FOUND', '当前聊天没有智能续写任务');
  return { envelope, task: envelope.activeTask, ...(planning ? { planning } : {}) };
}

function normalizeOriginInstruction_ACU(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) fail_ACU('CONTINUATION_ORIGIN_INSTRUCTION_EMPTY', '初始续写要求不能为空');
  return value.trim();
}

function automaticStagesInWindow_ACU(task: ContinuationTask_ACU): number {
  return task.runStageCount - (task.stageBudgetBaseCount ?? 0);
}

function deadlineForNewRunWindow_ACU(settings: ContinuationSettings_ACU, now: number): number | null {
  return settings.totalDurationMinutes > 0 ? now + settings.totalDurationMinutes * 60_000 : null;
}

function userMessageResumeBlockDetail_ACU(task: ContinuationTask_ACU): string | null {
  if (task.status === 'awaiting_outline_review') return '当前大纲正在等待确认，确认后才能继续执行。';
  if (task.status === 'stopping_after_inflight') return '当前任务正在等待在途操作结束。';
  if (!['paused', 'running'].includes(task.status)) return `当前任务状态 ${task.status} 暂不能恢复。`;
  const stage = task.activeStageId ? task.stages.find(item => item.stageId === task.activeStageId) ?? null : null;
  if (!stage || stage.status === 'completed') return null;
  if (stage.status !== 'running') return '当前阶段尚未具备可执行的大纲。';
  return getActiveRevision_ACU(stage).frozen ? null : '当前阶段的大纲尚未冻结。';
}

function stageForOutline_ACU(stageId: string, stageNumber: number, revision: StageRevision_ACU, status: ContinuationStage_ACU['status']): ContinuationStage_ACU {
  return { stageId, stageNumber, status, activeRevision: revision.revision, revisions: [revision], activeNodeIndex: 0, activeTurnIndex: 0, completedTurns: 0 };
}

function identityMatchesCurrentTurn_ACU(task: ContinuationTask_ACU, identity: TurnAttemptIdentity_ACU): boolean {
  if (task.taskId !== identity.taskId || task.activeStageId !== identity.stageId) return false;
  const stage = task.stages.find(item => item.stageId === identity.stageId);
  if (!stage || stage.activeRevision !== identity.revision) return false;
  const revision = stage.revisions.find(item => item.revision === stage.activeRevision);
  const node = revision?.outline.nodes[stage.activeNodeIndex];
  const turn = node?.turns[stage.activeTurnIndex];
  if (node?.id !== identity.nodeId || turn?.id !== identity.turnId) return false;
  const pending = task.pendingHostTurn;
  return !pending || (
    pending.identity.chatIdentity === identity.chatIdentity
    && pending.identity.taskId === identity.taskId && pending.identity.stageId === identity.stageId
    && pending.identity.revision === identity.revision && pending.identity.nodeId === identity.nodeId
    && pending.identity.turnId === identity.turnId && pending.identity.attemptId === identity.attemptId
  );
}

function advanceConfirmedTurn_ACU(task: ContinuationTask_ACU, now: number, timeline: (kind: ContinuationTask_ACU['timeline'][number]['kind'], at: number, fields?: Omit<ContinuationTask_ACU['timeline'][number], 'id' | 'at' | 'kind'>) => ContinuationTask_ACU['timeline'][number], messageIndex?: number, messageIdentity?: { messageId?: string | number; messageFingerprint?: string }): ContinuationTask_ACU {
  const stage = getActiveStage_ACU(task);
  const revision = getActiveRevision_ACU(stage);
  const node = revision.outline.nodes[stage.activeNodeIndex];
  const turn = node?.turns[stage.activeTurnIndex];
  if (!node || !turn) fail_ACU('CONTINUATION_TASK_STATE_INVALID', '已确认轮次的阶段游标无效');
  const completedTurns = stage.completedTurns + 1;
  const isFinalTurn = completedTurns === revision.outline.totalTurns;
  const nextStage = isFinalTurn
    ? { ...stage, status: 'completed' as const, completedTurns }
    : stage.activeTurnIndex + 1 < node.turns.length
      ? { ...stage, activeTurnIndex: stage.activeTurnIndex + 1, completedTurns }
      : { ...stage, activeNodeIndex: stage.activeNodeIndex + 1, activeTurnIndex: 0, completedTurns };
  const entries = [...task.timeline, timeline('turn_completed', now, {
    stageId: stage.stageId,
    revision: stage.activeRevision,
    nodeId: node.id,
    turnId: turn.id,
    ...(messageIndex !== undefined ? { messageIndex } : {}),
    ...(messageIdentity?.messageId !== undefined ? { messageId: messageIdentity.messageId } : {}),
    ...(messageIdentity?.messageFingerprint !== undefined ? { messageFingerprint: messageIdentity.messageFingerprint } : {}),
  })];
  if (isFinalTurn) entries.push(timeline('stage_completed', now, { stageId: stage.stageId, revision: stage.activeRevision }));
  return { ...task, updatedAt: now, stages: task.stages.map(item => item.stageId === stage.stageId ? nextStage : item), timeline: entries };
}


export class ContinuationOrchestrator_ACU {
  constructor(private readonly dependencies: ContinuationOrchestratorDependencies_ACU) {}

  private readEnvelopeWithReconciledCursor_ACU(): ContinuationEnvelope_ACU {
    const envelope = this.requireEnvelope_ACU(this.dependencies.store.readPersisted());
    const task = this.requireTask_ACU(envelope);
    const chat = getChatArray_ACU();
    const nextTask = reconcileTaskCursorFromChat_ACU(task, Array.isArray(chat) ? chat.length : 0, Array.isArray(chat) ? chat : undefined);
    return nextTask === task ? envelope : { ...envelope, activeTask: nextTask };
  }

  async createTask(input: CreateContinuationTaskInput_ACU): Promise<ContinuationOrchestratorResult_ACU> {
    const originInstruction = normalizeOriginInstruction_ACU(input.originInstruction);
    return this.withLease_ACU(async chatIdentity => {
      const existing = this.dependencies.store.readPersisted()?.activeTask ?? null;
      if (existing && !['completed', 'abandoned', 'failed'].includes(existing.status)) {
        fail_ACU('CONTINUATION_TASK_STATE_INVALID', '当前聊天已有未完成的智能续写任务');
      }
      const now = this.dependencies.now();
      const taskId = this.dependencies.allocateId('task');
      const base = this.baseEnvelope_ACU();
      const candidate: ContinuationEnvelope_ACU = {
        schemaVersion: base.schemaVersion,
        settings: base.settings,
        activeTask: {
          taskId, originInstruction, status: 'paused', createdAt: now, updatedAt: now, runStartedAt: null, deadlineAt: null,
          runStageCount: 0, stageBudgetBaseCount: 0, activeStageId: null, stages: [], timeline: [this.timeline_ACU('task_created', now)], stopReason: null, lastError: null,
        },
      };
      await this.dependencies.store.replaceAtomically(candidate, guardForTask_ACU(chatIdentity, existing));
      await seedAgentUserRequirementsIfEmpty_ACU(originInstruction);
      return taskResult_ACU(candidate);
    });
  }

  async acceptOutline(input: AcceptOutlineInput_ACU = {}): Promise<ContinuationOrchestratorResult_ACU> {
    return this.withLease_ACU(async chatIdentity => {
      let result: ContinuationEnvelope_ACU | null = null;
      await this.dependencies.store.updatePersistedAtomically(current => {
        const envelope = this.requireEnvelope_ACU(current);
        const chat = getChatArray_ACU();
        const task = reconcileTaskCursorFromChat_ACU(this.requireTask_ACU(envelope), Array.isArray(chat) ? chat.length : 0, Array.isArray(chat) ? chat : undefined);
        const stage = getActiveStage_ACU(task);
        const revision = getActiveRevision_ACU(stage);
        if (task.status !== 'awaiting_outline_review' || stage.status !== 'awaiting_review' || revision.frozen) {
          fail_ACU('CONTINUATION_TASK_STATE_INVALID', '当前任务没有可确认的大纲预览');
        }
        const previous = revision.reason === 'manual_replan'
          ? stage.revisions.find(item => item.revision === revision.revision - 1)
          : null;
        const candidateOutline = cloneOutline_ACU(input.outline ?? revision.outline);
        const constraints = previous
          ? { previousOutline: previous.outline, completedTurns: stage.completedTurns, expectedRemainingTurns: candidateOutline.nodes.reduce((sum, node) => sum + node.turns.length, 0) - stage.completedTurns }
          : undefined;
        const accepted = acceptPlannedStageRevision_ACU({ ...revision, outline: candidateOutline }, envelope.settings, constraints);
        const now = this.dependencies.now();
        const nextStage = { ...stage, status: 'running' as const, revisions: stage.revisions.map(item => item.revision === accepted.revision ? accepted : item) };
        result = { ...envelope, activeTask: { ...task, status: 'paused', updatedAt: now, stages: task.stages.map(item => item.stageId === stage.stageId ? nextStage : item) } };
        return result;
      }, { chatIdentity });
      return taskResult_ACU(result!);
    });
  }

  async replaceSettings(input: ReplaceContinuationSettingsInput_ACU): Promise<ContinuationEnvelope_ACU> {
    return this.withLease_ACU(async chatIdentity => {
      let result: ContinuationEnvelope_ACU | null = null;
      await this.dependencies.store.updatePersistedAtomically(current => {
        const envelope = this.requireEnvelope_ACU(current);
        result = { ...envelope, settings: input.settings };
        return result;
      }, { chatIdentity });
      this.dependencies.onSettingsReplaced?.(input.settings);
      return result!;
    });
  }

  async repairPendingMaterials(input: RepairContinuationMaterialsInput_ACU): Promise<RepairContinuationMaterialsResult_ACU> {
    return this.withLease_ACU(async (chatIdentity, lease) => {
      const allowed = new Set<AgentWritableModule_ACU>(CONTINUATION_REPAIRABLE_MODULES_ACU);
      const rawModules: readonly unknown[] = Array.isArray(input.modules) ? input.modules : [];
      const invalid = rawModules.filter(module => typeof module !== 'string' || !allowed.has(module as AgentWritableModule_ACU));
      if (!rawModules.length || invalid.length) {
        rejectMaterialRepair_ACU(
          'CONTINUATION_AGENT_SNAPSHOT_INVALID',
          invalid.length ? `这些资料模块没有安全的定向补足入口：${invalid.join(', ')}` : '请选择至少一个可补足的资料模块',
        );
      }
      const targets = [...new Set(rawModules as readonly AgentWritableModule_ACU[])];

      const envelope = this.requireEnvelope_ACU(this.dependencies.store.readPersisted());
      const task = this.requireTask_ACU(envelope);
      if (task.status !== 'paused') fail_ACU('CONTINUATION_TASK_STATE_INVALID', '只有续写暂停空档允许补足资料');
      if (this.dependencies.hasLiveHostClaim?.(chatIdentity)) fail_ACU('CONTINUATION_OPERATION_BUSY', '宿主正文仍在生成，暂不能补足资料');

      const chat = getChatArray_ACU();
      const anchor = resolveContinuationMaterialAnchor_ACU(chat, chatIdentity);
      const liveSnapshot = readAgentModuleSnapshot_ACU(chat);
      const baseSnapshot = JSON.parse(JSON.stringify(liveSnapshot)) as AgentModuleSnapshot_ACU;
      const baseFingerprint = materialAuthorityFingerprint_ACU(baseSnapshot);
      const pendingModules = new Set(baseSnapshot.pendingFixes.map(item => item.module));
      const legacyOverall = baseSnapshot.materialCompletion.state === 'legacy_unknown';
      const ineligible = targets.filter(module => !pendingModules.has(module)
        && baseSnapshot.materialCompletion.modules[module] !== 'legacy_unknown'
        && !legacyOverall);
      if (ineligible.length) {
        rejectMaterialRepair_ACU('CONTINUATION_AGENT_SNAPSHOT_INVALID', `这些模块当前没有待补足缺口：${ineligible.join(', ')}`);
      }

      const controller = new AbortController();
      abortControllersByChat_ACU.set(chatIdentity, controller);
      try {
        const repair = await this.dependencies.executionEngine.repairMaterials(
          baseSnapshot,
          targets,
          () => this.isLeaseCurrent_ACU(chatIdentity, lease),
          controller.signal,
        );
        this.assertLeaseCurrent_ACU(chatIdentity, lease);
        if (controller.signal.aborted) {
          rejectMaterialRepair_ACU('CONTINUATION_INTERNAL_REQUEST_STALE', '资料补足已被中断，拒绝写入迟到结果');
        }
        const currentEnvelope = this.requireEnvelope_ACU(this.dependencies.store.readPersisted());
        const currentTask = this.requireTask_ACU(currentEnvelope);
        if (currentTask.taskId !== task.taskId || currentTask.status !== 'paused') {
          rejectMaterialRepair_ACU('CONTINUATION_INTERNAL_REQUEST_STALE', '资料补足对应的续写任务状态已变化，拒绝写入迟到结果');
        }
        const currentChat = getChatArray_ACU();
        assertContinuationMaterialAnchorCurrent_ACU(anchor, currentChat, this.dependencies.getChatIdentity());
        const currentSnapshot = readAgentModuleSnapshot_ACU(currentChat);
        if (materialAuthorityFingerprint_ACU(currentSnapshot) !== baseFingerprint) {
          rejectMaterialRepair_ACU('CONTINUATION_INTERNAL_REQUEST_STALE', '资料补足期间模块 revision、pending 或完成状态已变化，拒绝覆盖更新资料');
        }
        assertContinuationMaterialWriteSet_ACU(baseSnapshot, repair.snapshot, targets);
        const anchoredSnapshot = alignAgentModuleSnapshotToFloor_ACU(repair.snapshot, currentChat, anchor.messageIndex);
        await writeAgentModuleSnapshot_ACU(currentChat, anchor.messageIndex, anchoredSnapshot);
        logAgentSession_ACU({
          kind: repair.failedModules.length ? 'run_failed' : 'run_completed',
          title: repair.failedModules.length ? '定向资料补足部分完成' : '定向资料补足完成',
          detail: `目标：${targets.join('、')}；完成：${repair.repairedModules.join('、') || '无'}；待补：${repair.failedModules.join('、') || '无'}`,
          ok: repair.failedModules.length === 0,
        });
        return { ...taskResult_ACU(currentEnvelope), repairedModules: repair.repairedModules, failedModules: repair.failedModules, steps: repair.steps };
      } finally {
        if (abortControllersByChat_ACU.get(chatIdentity) === controller) abortControllersByChat_ACU.delete(chatIdentity);
      }
    });
  }

  async continueTask(): Promise<ContinuationHostTurnActionResult_ACU> {
    return this.withLease_ACU(async (chatIdentity, lease) => {
      let started: ContinuationEnvelope_ACU | null = null;
      await this.dependencies.store.updatePersistedAtomically(current => {
        const envelope = this.requireEnvelope_ACU(current);
        const chat = getChatArray_ACU();
        const chatLength = Array.isArray(chat) ? chat.length : 0;
        const task = reconcileTaskCursorFromChat_ACU(this.requireTask_ACU(envelope), chatLength, Array.isArray(chat) ? chat : undefined);
        const staleAwaitingTurn = task.pendingHostTurn?.status === 'awaiting_generation';
        if (staleAwaitingTurn && this.dependencies.hasLiveHostClaim?.(chatIdentity)) {
          fail_ACU('CONTINUATION_OPERATION_BUSY', '当前轮次正在等待宿主生成结果');
        }
        if (task.status === 'awaiting_outline_review' || task.status === 'stopping_after_inflight' || task.status === 'abandoned' || task.status === 'completed' || task.status === 'failed') {
          fail_ACU('CONTINUATION_TASK_STATE_INVALID', '当前任务不可继续');
        }
        if (task.stopReason !== null && !CONTINUATION_RECOVERABLE_STOP_REASONS_ACU.includes(task.stopReason)) {
          fail_ACU('CONTINUATION_TASK_STATE_INVALID', '已停止的任务不可继续');
        }
        const pending = task.pendingHostTurn;
        const retryFloorsIntact = !!pending && resolveHostRetryMode_ACU(getChatArray_ACU(), pending.capture) !== null;
        const promoteHostRetry = retryFloorsIntact && (pending.status === 'retry_ready'
          || (pending.status === 'exhausted' && task.stopReason === 'generation_retry_exhausted'));
        const discardPending = staleAwaitingTurn || (!!pending && pending.status !== 'awaiting_generation' && !promoteHostRetry);
        const stage = task.activeStageId ? task.stages.find(item => item.stageId === task.activeStageId) ?? null : null;
        if (stage && stage.status !== 'completed' && (stage.status !== 'running' || !getActiveRevision_ACU(stage).frozen)) {
          fail_ACU('CONTINUATION_TASK_STATE_INVALID', '当前阶段不可继续');
        }
        const now = this.dependencies.now();
        if (task.deadlineAt !== null && now >= task.deadlineAt) {
          started = this.stopEnvelope_ACU({ ...envelope, activeTask: task }, 'duration_reached', now);
          return started;
        }
        const deadlineAt = task.deadlineAt ?? (envelope.settings.totalDurationMinutes > 0 ? now + envelope.settings.totalDurationMinutes * 60_000 : null);
        started = {
          ...envelope,
          activeTask: {
            ...task,
            status: 'running',
            runStartedAt: task.runStartedAt ?? now,
            deadlineAt,
            stopReason: null,
            lastError: null,
            updatedAt: now,
            pendingHostTurn: promoteHostRetry && pending
              ? { ...pending, status: 'retry_ready' }
              : discardPending ? null : pending,
          },
        };
        return started;
      }, { chatIdentity });
      const task = started!.activeTask!;
      if (task.status !== 'running') {
        this.clearDeadlineTimer_ACU(chatIdentity);
        return taskResult_ACU(started!);
      }
      this.scheduleDeadline_ACU(chatIdentity, task.taskId, task.deadlineAt);
      if (task.pendingHostTurn?.status === 'retry_ready') {
        const stoppedForDeadline = await this.stopIfDeadlineReached_ACU(chatIdentity, task.taskId, lease);
        if (stoppedForDeadline) return taskResult_ACU(stoppedForDeadline);
        return { ...taskResult_ACU(started!), retryHostGeneration: true };
      }
      const controller = new AbortController();
      abortControllersByChat_ACU.set(chatIdentity, controller);
      try {
        const preparedTurn = await this.dependencies.executionEngine.prepareCurrentTurnInstruction(
          () => this.isLeaseCurrent_ACU(chatIdentity, lease),
          async instruction => (await this.applyOutlineOpWithinLease_ACU(chatIdentity, lease, instruction, 'running')).opResult,
          controller.signal,
          async action => this.adjustAgentProgressWithinLease_ACU(chatIdentity, lease, task.taskId, action),
        );
        const stoppedForDeadline = await this.stopIfDeadlineReached_ACU(chatIdentity, task.taskId, lease);
        if (stoppedForDeadline) return taskResult_ACU(stoppedForDeadline);
        this.assertLeaseCurrent_ACU(chatIdentity, lease, 'turn_call');
        return { ...taskResult_ACU(this.dependencies.store.readPersisted() ?? started!), preparedTurn };
      } catch (error) {
        if (error instanceof ContinuationValidationError_ACU && error.error.code === 'CONTINUATION_AGENT_OUTLINE_REPLANNED'
          && this.isLeaseCurrent_ACU(chatIdentity, lease)) {
          const waiting = this.dependencies.store.readPersisted();
          if (waiting?.activeTask?.taskId === task.taskId && waiting.activeTask.status === 'awaiting_outline_review') {
            return taskResult_ACU(waiting);
          }
        }
        await this.pauseWithError_ACU(chatIdentity, task.taskId, error, 'turn_call', '每轮指令生成失败', lease);
        throw error;
      } finally {
        if (abortControllersByChat_ACU.get(chatIdentity) === controller) abortControllersByChat_ACU.delete(chatIdentity);
      }
    });
  }

  async retryCurrentTurn(): Promise<ContinuationHostTurnActionResult_ACU> {
    return this.withLease_ACU(async (chatIdentity, lease) => {
      let started: ContinuationEnvelope_ACU | null = null;
      await this.dependencies.store.updatePersistedAtomically(current => {
        this.assertLeaseCurrent_ACU(chatIdentity, lease, 'generation_evaluate');
        const envelope = this.requireEnvelope_ACU(current);
        const task = this.requireTask_ACU(envelope);
        if (task.pendingHostTurn?.status !== 'retry_ready') {
          fail_ACU('CONTINUATION_TASK_STATE_INVALID', '当前没有可重试的宿主正文轮次');
        }
        const now = this.dependencies.now();
        if (task.deadlineAt !== null && now >= task.deadlineAt) {
          started = this.stopEnvelope_ACU(envelope, 'duration_reached', now);
          return started;
        }
        started = { ...envelope, activeTask: { ...task, status: 'running', stopReason: null, lastError: null, updatedAt: now } };
        return started;
      }, { chatIdentity });
      this.assertLeaseCurrent_ACU(chatIdentity, lease, 'generation_evaluate');
      const activeTask = started!.activeTask!;
      if (activeTask.status !== 'running') {
        this.clearDeadlineTimer_ACU(chatIdentity);
        return taskResult_ACU(started!);
      }
      this.scheduleDeadline_ACU(chatIdentity, activeTask.taskId, activeTask.deadlineAt);
      return { ...taskResult_ACU(started!), retryHostGeneration: true };
    });
  }

  async recordHostTurn(input: RecordHostTurnInput_ACU): Promise<ContinuationOrchestratorResult_ACU> {
    const chatIdentity = this.requireChatIdentity_ACU();
    if (input.identity.chatIdentity !== chatIdentity) {
      throw new ContinuationValidationError_ACU(createContinuationError_ACU('CONTINUATION_INTERNAL_REQUEST_STALE', 'host_send', '宿主发送所属聊天已变化', false));
    }
    return this.withLease_ACU(async (currentChatIdentity, lease) => {
      let result: ContinuationEnvelope_ACU | null = null;
      await this.dependencies.store.updatePersistedAtomically(current => {
        this.assertLeaseCurrent_ACU(currentChatIdentity, lease, 'host_send');
        const envelope = this.requireEnvelope_ACU(current);
        const task = this.requireTask_ACU(envelope);
        const existing = task.pendingHostTurn;
        const retrying = existing?.status === 'retry_ready';
        const statusOk = task.status === 'running' || (task.status === 'paused' && retrying);
        if (!statusOk || !identityMatchesCurrentTurn_ACU(task, input.identity) || (existing != null && !retrying)) {
          throw new ContinuationValidationError_ACU(createContinuationError_ACU('CONTINUATION_INTERNAL_REQUEST_STALE', 'host_send', '待发送正文已不属于当前轮次', false));
        }
        const retryCount = retrying ? existing.retryCount : 0;
        const now = this.dependencies.now();
        result = {
          ...envelope,
          activeTask: {
            ...task,
            status: 'running',
            updatedAt: now,
            pendingHostTurn: {
              identity: input.identity,
              capture: input.capture,
              retryCount,
              status: 'awaiting_generation',
              evaluationSettings: retrying && existing?.evaluationSettings
                ? existing.evaluationSettings
                : pendingEvaluationSettings_ACU(envelope.settings),
            },
            timeline: [...task.timeline, this.timeline_ACU('turn_sent', now, { stageId: input.identity.stageId, revision: input.identity.revision, nodeId: input.identity.nodeId, turnId: input.identity.turnId, attemptId: input.identity.attemptId })],
          },
        };
        return result;
      }, { chatIdentity });
      this.assertLeaseCurrent_ACU(currentChatIdentity, lease, 'host_send');
      return taskResult_ACU(result!);
    });
  }

  async pauseForHostInputFailure(identity: TurnAttemptIdentity_ACU): Promise<ContinuationOrchestratorResult_ACU> {
    return this.pauseHostTurn_ACU(identity, 'CONTINUATION_HOST_INPUT_UNAVAILABLE', '酒馆输入框或发送按钮不可用', 'host_input_unavailable');
  }

  async bindHostTurnGeneration(identity: TurnAttemptIdentity_ACU, generationSeq: number): Promise<void> {
    const chatIdentity = this.requireChatIdentity_ACU();
    if (identity.chatIdentity !== chatIdentity) throw new ContinuationValidationError_ACU(createContinuationError_ACU('CONTINUATION_INTERNAL_REQUEST_STALE', 'host_send', '宿主生成所属聊天已变化', false));
    await this.withLease_ACU(async (currentChatIdentity, lease) => {
      await this.dependencies.store.updatePersistedAtomically(current => {
        this.assertLeaseCurrent_ACU(currentChatIdentity, lease, 'host_send');
        const envelope = this.requireEnvelope_ACU(current);
        const task = this.requireTask_ACU(envelope);
        const pending = task.pendingHostTurn;
        if (!pending || pending.status !== 'awaiting_generation' || !identityMatchesCurrentTurn_ACU(task, identity) || pending.capture.generationSeq !== null) {
          throw new ContinuationValidationError_ACU(createContinuationError_ACU('CONTINUATION_INTERNAL_REQUEST_STALE', 'host_send', '宿主生成开始事件不属于当前轮次', false));
        }
        return { ...envelope, activeTask: { ...task, pendingHostTurn: { ...pending, capture: { ...pending.capture, generationSeq } } } };
      }, { chatIdentity });
      this.assertLeaseCurrent_ACU(currentChatIdentity, lease, 'host_send');
    });
  }

  readAutoContinueState(): { eligible: boolean; delaySeconds: number; chatIdentity: string | undefined; taskId: string | null } {
    const chatIdentity = this.dependencies.getChatIdentity();
    const envelope = this.dependencies.store.readPersisted();
    const task = envelope?.activeTask;
    if (!envelope || !task) return { eligible: false, delaySeconds: 0, chatIdentity, taskId: null };
    const stage = task.activeStageId ? task.stages.find(item => item.stageId === task.activeStageId) ?? null : null;
    const stageContinuable = !stage || ['running', 'completed'].includes(stage.status);
    const eligible = task.status === 'paused'
      && task.stopReason === null
      && task.lastError === null
      && !task.pendingHostTurn
      && stageContinuable;
    return { eligible, delaySeconds: Math.max(0, envelope.settings.loopDelaySeconds), chatIdentity, taskId: task.taskId };
  }

  readPendingHostTurn(): ContinuationPendingHostTurnSnapshot_ACU | null {
    const envelope = this.dependencies.store.readPersisted();
    const task = envelope?.activeTask;
    if (!envelope || !task || !task.pendingHostTurn || task.pendingHostTurn.status === 'exhausted') return null;
    if (task.pendingHostTurn.identity.chatIdentity !== this.dependencies.getChatIdentity()) return null;
    const taskStopped = task.stopReason !== null || task.status === 'failed';
    const evaluationSettings = task.pendingHostTurn.evaluationSettings;
    return {
      settings: evaluationSettings ? { ...envelope.settings, ...evaluationSettings } : envelope.settings,
      pending: task.pendingHostTurn,
      taskStopped,
      taskRunning: task.status === 'running',
    };
  }

  async pauseForHostResultFailure(identity: TurnAttemptIdentity_ACU): Promise<ContinuationOrchestratorResult_ACU> {
    return this.pauseHostTurn_ACU(identity, 'CONTINUATION_TASK_STATE_INVALID', '宿主正文无法唯一归属当前轮次', 'state_invalid');
  }

  async rejectHostTurnForMissingTags(input: RejectHostTurnInput_ACU): Promise<ContinuationOrchestratorResult_ACU> {
    const error = createContinuationError_ACU('CONTINUATION_GENERATION_TAGS_MISSING', 'generation_evaluate', '宿主正文缺少必需标签', true, { messageIndex: input.messageIndex });
    return this.rejectHostTurnAttempt_ACU(input.identity, error, input.messageIndex);
  }

  async rejectHostTurnForShortGeneration(input: RejectHostTurnInput_ACU & { tokenCount: number; threshold: number }): Promise<ContinuationOrchestratorResult_ACU> {
    const error = createContinuationError_ACU(
      'CONTINUATION_GENERATION_TOO_SHORT',
      'generation_evaluate',
      `宿主正文约 ${input.tokenCount} tokens，低于阈值 ${input.threshold}，视为截断或出错`,
      true,
      { messageIndex: input.messageIndex, tokenCount: input.tokenCount, threshold: input.threshold },
    );
    return this.rejectHostTurnAttempt_ACU(input.identity, error, input.messageIndex);
  }

  async rejectHostTurnForFailedGeneration(identity: TurnAttemptIdentity_ACU): Promise<ContinuationOrchestratorResult_ACU> {
    const error = createContinuationError_ACU('CONTINUATION_GENERATION_FAILED', 'generation_evaluate', '宿主生成失败或未产出正文，将自动重试当前轮次', true);
    return this.rejectHostTurnAttempt_ACU(identity, error);
  }

  private async rejectHostTurnAttempt_ACU(identity: TurnAttemptIdentity_ACU, error: ContinuationError_ACU, messageIndex?: number): Promise<ContinuationOrchestratorResult_ACU> {
    const chatIdentity = this.requireChatIdentity_ACU();
    if (identity.chatIdentity !== chatIdentity) {
      throw new ContinuationValidationError_ACU(createContinuationError_ACU('CONTINUATION_INTERNAL_REQUEST_STALE', 'generation_evaluate', '正文结果所属聊天已变化', false));
    }
    return this.withLease_ACU(async (currentChatIdentity, lease) => {
      let result: ContinuationEnvelope_ACU | null = null;
      await this.dependencies.store.updatePersistedAtomically(current => {
        this.assertLeaseCurrent_ACU(currentChatIdentity, lease, 'generation_evaluate');
        const envelope = this.requireEnvelope_ACU(current);
        const task = this.requireTask_ACU(envelope);
        const pending = task.pendingHostTurn;
        if (task.status !== 'running' || !pending || pending.status !== 'awaiting_generation' || !identityMatchesCurrentTurn_ACU(task, identity)) {
          throw new ContinuationValidationError_ACU(createContinuationError_ACU('CONTINUATION_INTERNAL_REQUEST_STALE', 'generation_evaluate', '正文失败登记已不属于当前轮次', false));
        }
        const now = this.dependencies.now();
        const timelineFields = { stageId: identity.stageId, revision: identity.revision, nodeId: identity.nodeId, turnId: identity.turnId, attemptId: identity.attemptId, ...(messageIndex !== undefined ? { messageIndex } : {}), errorCode: error.code };
        const retryLimit = pending.evaluationSettings?.generationRetryLimit ?? envelope.settings.generationRetryLimit;
        if (pending.retryCount >= retryLimit) {
          result = { ...envelope, activeTask: { ...task, status: 'paused', updatedAt: now, stopReason: 'generation_retry_exhausted', lastError: { ...error, retryable: false }, pendingHostTurn: { ...pending, status: 'exhausted' }, timeline: [...task.timeline, this.timeline_ACU('failed', now, timelineFields)] } };
          return result;
        }
        result = { ...envelope, activeTask: { ...task, status: 'paused', updatedAt: now, lastError: error, pendingHostTurn: { ...pending, retryCount: pending.retryCount + 1, status: 'retry_ready' }, timeline: [...task.timeline, this.timeline_ACU('turn_retry', now, timelineFields)] } };
        return result;
      }, { chatIdentity });
      this.assertLeaseCurrent_ACU(currentChatIdentity, lease, 'generation_evaluate');
      return taskResult_ACU(result!);
    });
  }

  async failHostTurnForStoppedGeneration(identity: TurnAttemptIdentity_ACU): Promise<ContinuationOrchestratorResult_ACU> {
    const chatIdentity = this.requireChatIdentity_ACU();
    if (identity.chatIdentity !== chatIdentity) {
      throw new ContinuationValidationError_ACU(createContinuationError_ACU('CONTINUATION_INTERNAL_REQUEST_STALE', 'generation_evaluate', '生成中止事件所属聊天已变化', false));
    }
    return this.withLease_ACU(async (currentChatIdentity, lease) => {
      let result: ContinuationEnvelope_ACU | null = null;
      await this.dependencies.store.updatePersistedAtomically(current => {
        this.assertLeaseCurrent_ACU(currentChatIdentity, lease, 'generation_evaluate');
        const envelope = this.requireEnvelope_ACU(current);
        const task = this.requireTask_ACU(envelope);
        const pending = task.pendingHostTurn;
        if (task.status !== 'running' || !pending || pending.status !== 'awaiting_generation' || !identityMatchesCurrentTurn_ACU(task, identity)) {
          throw new ContinuationValidationError_ACU(createContinuationError_ACU('CONTINUATION_INTERNAL_REQUEST_STALE', 'generation_evaluate', '生成中止事件已不属于当前轮次', false));
        }
        const now = this.dependencies.now();
        const error = createContinuationError_ACU('CONTINUATION_TASK_STATE_INVALID', 'generation_evaluate', '宿主生成被中止，可重试当前轮次', true);
        result = { ...envelope, activeTask: { ...task, status: 'paused', updatedAt: now, lastError: error, pendingHostTurn: { ...pending, status: 'retry_ready' }, timeline: [...task.timeline, this.timeline_ACU('turn_retry', now, { stageId: identity.stageId, revision: identity.revision, nodeId: identity.nodeId, turnId: identity.turnId, attemptId: identity.attemptId, errorCode: error.code })] } };
        return result;
      }, { chatIdentity });
      this.assertLeaseCurrent_ACU(currentChatIdentity, lease, 'generation_evaluate');
      return taskResult_ACU(result!);
    });
  }

  async confirmCurrentTurn(identity: TurnAttemptIdentity_ACU, messageIndex?: number): Promise<ContinuationOrchestratorResult_ACU> {
    const chatIdentity = this.requireChatIdentity_ACU();
    if (identity.chatIdentity !== chatIdentity) {
      throw new ContinuationValidationError_ACU(createContinuationError_ACU('CONTINUATION_INTERNAL_REQUEST_STALE', 'generation_evaluate', '正文结果所属聊天已变化', false));
    }
    return this.withLease_ACU(async (_currentChatIdentity, lease) => {
      const preEnvelope = this.requireEnvelope_ACU(this.dependencies.store.readPersisted());
      const preTask = this.requireTask_ACU(preEnvelope);
      if (preTask.status !== 'running' || preTask.pendingHostTurn?.status !== 'awaiting_generation' || !identityMatchesCurrentTurn_ACU(preTask, identity)) {
        throw new ContinuationValidationError_ACU(createContinuationError_ACU('CONTINUATION_INTERNAL_REQUEST_STALE', 'generation_evaluate', '正文结果已不属于当前轮次', false));
      }
      this.assertLeaseCurrent_ACU(chatIdentity, lease);
      let advanced: ContinuationEnvelope_ACU | null = null;
      await this.dependencies.store.updatePersistedAtomically(current => {
        this.assertLeaseCurrent_ACU(chatIdentity, lease, 'generation_evaluate');
        const envelope = this.requireEnvelope_ACU(current);
        const task = this.requireTask_ACU(envelope);
        if (task.status !== 'running' || task.pendingHostTurn?.status !== 'awaiting_generation' || !identityMatchesCurrentTurn_ACU(task, identity)) {
          throw new ContinuationValidationError_ACU(createContinuationError_ACU('CONTINUATION_INTERNAL_REQUEST_STALE', 'generation_evaluate', '正文结果已不属于当前轮次', false));
        }
        const now = this.dependencies.now();
        const stage = getActiveStage_ACU(task);
        const isLastTurn = stage.completedTurns + 1 === getActiveRevision_ACU(stage).outline.totalTurns;
        const chat = getChatArray_ACU();
        const message = typeof messageIndex === 'number' ? chat[messageIndex] : undefined;
        const messageIdentity = message && typeof message === 'object' && !Array.isArray(message)
          ? getStableMessageIdentity_ACU(message)
          : undefined;
        const progressed = advanceConfirmedTurn_ACU(task, now, this.timeline_ACU.bind(this), messageIndex, messageIdentity);
        const completedTurn: ContinuationTask_ACU = {
          ...progressed,
          pendingHostTurn: null,
          lastError: null,
          stopReason: null,
        };
        if (!isLastTurn) {
          advanced = { ...envelope, activeTask: { ...completedTurn, status: 'paused', updatedAt: now } };
          return advanced;
        }
        if (task.deadlineAt !== null && now >= task.deadlineAt) {
          advanced = this.stopEnvelope_ACU({ ...envelope, activeTask: completedTurn }, 'duration_reached', now);
          return advanced;
        }
        if (automaticStagesInWindow_ACU(task) >= envelope.settings.maxAutomaticStages) {
          advanced = this.stopEnvelope_ACU({ ...envelope, activeTask: completedTurn }, 'stage_limit_reached', now);
          return advanced;
        }
        advanced = { ...envelope, activeTask: { ...completedTurn, status: 'paused', updatedAt: now } };
        return advanced;
      }, { chatIdentity });
      this.assertLeaseCurrent_ACU(chatIdentity, lease, 'generation_evaluate');
      if (advanced!.activeTask!.stopReason !== null) this.clearDeadlineTimer_ACU(chatIdentity);
      else this.scheduleDeadline_ACU(chatIdentity, advanced!.activeTask!.taskId, advanced!.activeTask!.deadlineAt);
      return taskResult_ACU(advanced!);
    });
  }

  async stopTask(): Promise<ContinuationOrchestratorResult_ACU> {
    const chatIdentity = this.requireChatIdentity_ACU();
    this.clearDeadlineTimer_ACU(chatIdentity);
    const task = this.requireTask_ACU(this.requireEnvelope_ACU(this.dependencies.store.readPersisted()));
    const guard = guardForTask_ACU(chatIdentity, task);
    this.invalidateLease_ACU(chatIdentity);
    this.invalidateHostClaim_ACU(chatIdentity);
    return this.withLease_ACU(async () => {
      let stopped: ContinuationEnvelope_ACU | null = null;
      await this.dependencies.store.updatePersistedAtomically(current => {
        const envelope = this.requireEnvelope_ACU(current);
        stopped = this.stopEnvelope_ACU(envelope, 'manual', this.dependencies.now());
        return stopped;
      }, guard);
      return taskResult_ACU(stopped!);
    });
  }

  async sendAgentMessage(input: SendAgentMessageInput_ACU): Promise<SendAgentMessageResult_ACU> {
    const text = normalizeOriginInstruction_ACU(input.text);
    const chatIdentity = this.requireChatIdentity_ACU();
    const existing = this.dependencies.store.readPersisted()?.activeTask ?? null;
    const hasLiveTask = !!existing && !['completed', 'abandoned', 'failed'].includes(existing.status);
    if (!hasLiveTask) {
      const created = await this.createTask({ originInstruction: text });
      await this.recordUserMessage_ACU(text, '创建续写任务', true);
      let envelope: ContinuationEnvelope_ACU | null = null;
      await this.withLease_ACU(async () => {
        await this.dependencies.store.updatePersistedAtomically(current => {
          const currentEnvelope = this.requireEnvelope_ACU(current);
          const task = this.requireTask_ACU(currentEnvelope);
          if (task.taskId !== created.task.taskId) {
            throw new ContinuationValidationError_ACU(createContinuationError_ACU('CONTINUATION_INTERNAL_REQUEST_STALE', 'agent_persist', '创建后的续写任务已被其他操作替换', false));
          }
          const now = this.dependencies.now();
          envelope = {
            ...currentEnvelope,
            activeTask: {
              ...task,
              status: 'paused',
              updatedAt: now,
              runStartedAt: now,
              deadlineAt: deadlineForNewRunWindow_ACU(currentEnvelope.settings, now),
              stageBudgetBaseCount: task.runStageCount,
              stopReason: null,
              lastError: null,
            },
          };
          return envelope;
        }, guardForTask_ACU(chatIdentity, created.task));
      });
      if (envelope?.activeTask) this.scheduleDeadline_ACU(chatIdentity, envelope.activeTask.taskId, envelope.activeTask.deadlineAt);
      return { ...taskResult_ACU(envelope!), created: true, interrupted: false, disposition: 'continue_now', shouldContinue: true };
    }

    const initialMessageDigest = existing!.status === 'running' && existing!.pendingHostTurn?.status !== 'awaiting_generation'
      ? '打断并插话'
      : '会话输入';
    await this.recordUserMessage_ACU(text, initialMessageDigest, true);
    const beforeResume = this.requireTask_ACU(this.requireEnvelope_ACU(this.dependencies.store.readPersisted()));
    if (beforeResume.taskId !== existing!.taskId) {
      throw new ContinuationValidationError_ACU(createContinuationError_ACU('CONTINUATION_INTERNAL_REQUEST_STALE', 'agent_persist', '用户消息写入期间续写任务已变化', false));
    }
    const hasLiveHostClaim = beforeResume.pendingHostTurn?.status === 'awaiting_generation'
      && this.dependencies.hasLiveHostClaim?.(chatIdentity) === true;
    if (hasLiveHostClaim) {
      return { ...taskResult_ACU(this.requireEnvelope_ACU(this.dependencies.store.readPersisted())), created: false, interrupted: false, disposition: 'queued_after_host', shouldContinue: false };
    }
    const blockDetail = userMessageResumeBlockDetail_ACU(beforeResume);
    if (blockDetail) {
      return { ...taskResult_ACU(this.requireEnvelope_ACU(this.dependencies.store.readPersisted())), created: false, interrupted: false, disposition: 'accepted_without_resume', detail: blockDetail, shouldContinue: false };
    }
    const wasRunning = beforeResume.status === 'running' && beforeResume.pendingHostTurn?.status !== 'awaiting_generation';
    if (wasRunning) this.invalidateLease_ACU(chatIdentity);


    let envelope: ContinuationEnvelope_ACU | null = null;
    let disposition: SendAgentMessageDisposition_ACU = 'continue_now';
    let detail: string | undefined;
    await this.withLease_ACU(async () => {
      await this.dependencies.store.updatePersistedAtomically(current => {
        const currentEnvelope = this.requireEnvelope_ACU(current);
        const task = this.requireTask_ACU(currentEnvelope);
        if (task.taskId !== beforeResume.taskId) {
          throw new ContinuationValidationError_ACU(createContinuationError_ACU('CONTINUATION_INTERNAL_REQUEST_STALE', 'agent_persist', '用户消息恢复前提已失效', false));
        }
        const liveHostClaim = task.pendingHostTurn?.status === 'awaiting_generation'
          && this.dependencies.hasLiveHostClaim?.(chatIdentity) === true;
        if (liveHostClaim) {
          disposition = 'queued_after_host';
          envelope = currentEnvelope;
          return currentEnvelope;
        }
        const currentBlockDetail = userMessageResumeBlockDetail_ACU(task);
        if (currentBlockDetail) {
          disposition = 'accepted_without_resume';
          detail = currentBlockDetail;
          envelope = currentEnvelope;
          return currentEnvelope;
        }
        const now = this.dependencies.now();
        const staleAwaitingTurn = task.pendingHostTurn?.status === 'awaiting_generation';
        envelope = {
          ...currentEnvelope,
          activeTask: {
            ...task,
            status: 'paused',
            updatedAt: now,
            runStartedAt: now,
            deadlineAt: deadlineForNewRunWindow_ACU(currentEnvelope.settings, now),
            stageBudgetBaseCount: task.runStageCount,
            stopReason: null,
            lastError: null,
            ...(staleAwaitingTurn ? { pendingHostTurn: null } : {}),
          },
        };
        return envelope;
      }, guardForTask_ACU(chatIdentity, beforeResume));
    });
    if (envelope?.activeTask && disposition === 'continue_now') this.scheduleDeadline_ACU(chatIdentity, envelope.activeTask.taskId, envelope.activeTask.deadlineAt);

    return {
      ...taskResult_ACU(envelope!),
      created: false,
      interrupted: disposition === 'continue_now' && wasRunning,
      disposition,
      ...(detail ? { detail } : {}),
      shouldContinue: disposition === 'continue_now',
    };
  }

  async replaceActiveOutline(input: ReplaceActiveOutlineInput_ACU): Promise<ContinuationOrchestratorResult_ACU> {
    return this.withLease_ACU(async chatIdentity => {
      const envelope = this.readEnvelopeWithReconciledCursor_ACU();
      const task = this.requireTask_ACU(envelope);
      if (task.status === 'running' || task.status === 'stopping_after_inflight') {
        fail_ACU('CONTINUATION_OPERATION_BUSY', '循环正在运行，请先停止再手动编辑大纲');
      }
      const stage = getActiveStage_ACU(task);
      const current = getActiveRevision_ACU(stage);
      if (stage.status !== 'running' || !current.frozen) {
        fail_ACU('CONTINUATION_TASK_STATE_INVALID', '当前没有可手动编辑的已冻结大纲');
      }
      if (
        (input.expectedStageId !== undefined && input.expectedStageId !== stage.stageId)
        || (input.expectedRevision !== undefined && input.expectedRevision !== current.revision)
      ) {
        fail_ACU('CONTINUATION_TASK_STATE_INVALID', '大纲在你编辑期间已被更新，草稿基于旧版本，未保存；请放弃草稿后基于最新大纲重新编辑');
      }
      await this.commitEditedOutline_ACU(chatIdentity, envelope, task, stage, current, cloneOutline_ACU(input.outline), '用户手动编辑', '已保存手动编辑的大纲（', 'paused');
      return taskResult_ACU(this.requireEnvelope_ACU(this.dependencies.store.readPersisted()));
    });
  }

  async clearContinuationData(): Promise<ClearContinuationDataResult_ACU> {
    const chatIdentity = this.requireChatIdentity_ACU();
    this.clearDeadlineTimer_ACU(chatIdentity);
    const existing = this.dependencies.store.readPersisted()?.activeTask ?? null;
    this.invalidateLease_ACU(chatIdentity);
    this.invalidateHostClaim_ACU(chatIdentity);
    this.stopHostGeneration_ACU(chatIdentity);
    const envelope = await this.withLease_ACU(async () => {
      let result: ContinuationEnvelope_ACU | null = null;
      await this.dependencies.store.updatePersistedAtomically(current => {
        const currentEnvelope = this.requireEnvelope_ACU(current);
        result = { ...currentEnvelope, activeTask: null };
        return result;
      }, guardForTask_ACU(chatIdentity, existing));
      return result!;
    });
    clearAgentRunState_ACU(chatIdentity);
    const clearedModules = await (this.dependencies.clearAgentModules ?? clearAgentModuleField_ACU)();
    const clearedConversation = await (this.dependencies.clearAgentConversation ?? clearAgentConversationField_ACU)();
    clearAgentSessionLog_ACU();
    return { envelope, clearedModules, clearedConversation };
  }

  async replanRemaining(input: ReplanContinuationInput_ACU = {}): Promise<ContinuationOrchestratorResult_ACU> {
    const replanInstruction = typeof input.instruction === 'string' ? input.instruction.trim() : '';
    const chatIdentity = this.requireChatIdentity_ACU();
    this.invalidateLease_ACU(chatIdentity);
    if (replanInstruction) await this.recordUserMessage_ACU(replanInstruction, '要求重新规划大纲');
    return this.withLease_ACU(async (_identity, lease) => {
      const controller = new AbortController();
      abortControllersByChat_ACU.set(chatIdentity, controller);
      try {
        const taskId = this.requireTask_ACU(this.readEnvelopeWithReconciledCursor_ACU()).taskId;
        const stoppedBeforeReplan = await this.stopIfDeadlineReached_ACU(chatIdentity, taskId, lease);
        if (stoppedBeforeReplan) return taskResult_ACU(stoppedBeforeReplan);
        try {
          const outcome = await this.applyOutlineOpWithinLease_ACU(chatIdentity, lease, replanInstruction, 'paused');
          if (outcome.envelope.activeTask?.stopReason === 'duration_reached') this.clearDeadlineTimer_ACU(chatIdentity);
          else if (outcome.envelope.activeTask) this.scheduleDeadline_ACU(chatIdentity, outcome.envelope.activeTask.taskId, outcome.envelope.activeTask.deadlineAt);
          return taskResult_ACU(outcome.envelope, outcome.planning);
        } catch (error) {
          await this.pauseWithError_ACU(chatIdentity, taskId, error, 'outline_call', '阶段规划失败', lease);
          throw error;
        }
      } finally {
        if (abortControllersByChat_ACU.get(chatIdentity) === controller) abortControllersByChat_ACU.delete(chatIdentity);
      }
    });
  }

  private async adjustAgentProgressWithinLease_ACU(chatIdentity: string, lease: Lease_ACU, taskId: string, action: AgentAdjustProgressAction_ACU): Promise<AgentAdjustProgressReceipt_ACU> {
    this.assertLeaseCurrent_ACU(chatIdentity, lease);
    let receipt: AgentAdjustProgressReceipt_ACU = { status: 'rejected', message: '当前进度不可调整' };
    await this.dependencies.store.updatePersistedAtomically(current => {
      this.assertLeaseCurrent_ACU(chatIdentity, lease);
      const envelope = this.requireEnvelope_ACU(current);
      const task = this.requireTask_ACU(envelope);
      if (task.taskId !== taskId || task.status !== 'running' || task.stopReason !== null || task.pendingHostTurn) {
        receipt = { status: 'rejected', message: '任务已变化或正文轮次仍在等待，不能调整进度' };
        return envelope;
      }
      const stage = task.stages.find(item => item.stageId === action.stageId);
      const revision = stage?.revisions.find(item => item.revision === stage.activeRevision);
      const reject = (message: string) => { receipt = { status: 'rejected', message }; return envelope; };
      if (!stage || !revision?.frozen || action.revision !== stage.activeRevision) return reject('阶段不存在、版本已变化或大纲尚未冻结，请重新读取大纲状态');
      if (!['running', 'completed', 'abandoned', 'failed'].includes(stage.status)) return reject('待确认的阶段须先确认大纲');
      if (!action.reason.trim() || (!!action.nextTurnId === (action.completeStage !== undefined))) return reject('必须提供依据，并且只选择下一轮或阶段完结状态之一');
      const turns = revision.outline.nodes.flatMap(node => node.turns);
      const completedTurns = action.completeStage === true ? turns.length
        : action.completeStage === false ? Math.min(stage.completedTurns, turns.length - 1)
          : turns.findIndex(turn => turn.id === action.nextTurnId);
      if (completedTurns < 0) return reject('nextTurnId 不属于该阶段当前大纲');
      const chat = getChatArray_ACU();
      if (!Array.isArray(chat) || chat.length === 0) return reject('当前聊天没有可保存校准依据的楼层');
      const cursor = cursorFromCompletedTurns_ACU(revision, completedTurns);
      const nextStage: ContinuationStage_ACU = {
        ...stage, status: action.completeStage ? 'completed' : 'running', completedTurns,
        activeNodeIndex: cursor.nodeIndex, activeTurnIndex: cursor.turnIndex,
        progressAdjustments: [...(stage.progressAdjustments ?? []), {
          revision: stage.activeRevision, completedTurns, timelineOffset: task.timeline.length,
          messageIndex: chat.length - 1, reason: action.reason.trim(),
        }],
      };
      const selectsStage = action.completeStage !== true || task.activeStageId === stage.stageId;
      const nextTask = reconcileTaskCursorFromChat_ACU({
        ...task, stages: task.stages.map(item => item.stageId === stage.stageId ? nextStage : item),
        updatedAt: this.dependencies.now(),
        ...(selectsStage ? {
          activeStageId: stage.stageId,
          progressSelections: [...(task.progressSelections ?? []), { stageId: stage.stageId, messageIndex: chat.length - 1, timelineOffset: task.timeline.length }],
        } : {}),
      }, chat.length);
      receipt = { status: 'committed', message: action.completeStage === true ? '阶段已标记完结'
        : action.completeStage === false ? '阶段已重新开启并设为当前阶段' : '当前阶段与续写轮次已校准', stageId: stage.stageId, completedTurns };
      return { ...envelope, activeTask: nextTask };
    }, { chatIdentity });
    this.assertLeaseCurrent_ACU(chatIdentity, lease);
    return receipt;
  }

  async applyOutlineOpWithinLease_ACU(chatIdentity: string, lease: Lease_ACU, instruction: string, endStatus: 'running' | 'paused'): Promise<{ opResult: AgentOutlineOpResult_ACU; envelope: ContinuationEnvelope_ACU; planning?: ContinuationOrchestratorResult_ACU['planning'] }> {
    const envelope = this.readEnvelopeWithReconciledCursor_ACU();
    const task = this.requireTask_ACU(envelope);
    if (task.stopReason !== null) fail_ACU('CONTINUATION_TASK_STATE_INVALID', '已停止的任务不可规划大纲');
    const stage = task.activeStageId ? task.stages.find(item => item.stageId === task.activeStageId) ?? null : null;
    if (!stage) return this.createOutlineOp_ACU(chatIdentity, lease, envelope, task, instruction, endStatus);
    if (stage.status === 'completed') return this.continueOutlineOp_ACU(chatIdentity, lease, envelope, task, stage, instruction, endStatus);
    if (stage.status === 'running' || stage.status === 'failed') return this.reviseOutlineOp_ACU(chatIdentity, lease, envelope, task, stage, instruction, endStatus);
    fail_ACU('CONTINUATION_TASK_STATE_INVALID', '当前阶段状态不允许大纲操作');
  }

  async applyOutlineEditsWithinLease_ACU(chatIdentity: string, _lease: Lease_ACU, edits: readonly AgentOutlineEditOp_ACU[], endStatus: 'running' | 'paused'): Promise<{ summary: string }> {
    const envelope = this.readEnvelopeWithReconciledCursor_ACU();
    const task = this.requireTask_ACU(envelope);
    if (task.stopReason !== null) fail_ACU('CONTINUATION_TASK_STATE_INVALID', '已停止的任务不可编辑大纲');
    const stage = task.activeStageId ? task.stages.find(item => item.stageId === task.activeStageId) ?? null : null;
    if (!stage || stage.status !== 'running') {
      throw new ContinuationValidationError_ACU(createContinuationError_ACU('CONTINUATION_AGENT_WRITE_REJECTED', 'agent_loop', '当前没有可编辑的执行中大纲；请先派工 outline-architect 创建或继续大纲', false));
    }
    const current = getActiveRevision_ACU(stage);
    if (!current.frozen) {
      throw new ContinuationValidationError_ACU(createContinuationError_ACU('CONTINUATION_AGENT_WRITE_REJECTED', 'agent_loop', '当前大纲尚未冻结（可能等待确认），不可编辑', false));
    }
    const edited = applyOutlineEditOps_ACU(current.outline, edits, this.dependencies.allocateId);
    return this.commitEditedOutline_ACU(chatIdentity, envelope, task, stage, current, edited, `Agent 工具编辑：${edits.length} 处`, `已按工具编辑改写大纲（${edits.length} 处`, endStatus, true);
  }

  private async commitEditedOutline_ACU(
    chatIdentity: string,
    envelope: ContinuationEnvelope_ACU,
    task: ContinuationTask_ACU,
    stage: ContinuationStage_ACU,
    current: StageRevision_ACU,
    candidate: StageOutline_ACU,
    reasonNote: string,
    summaryHead: string,
    endStatus: 'running' | 'paused',
    enforcePacing = false,
  ): Promise<{ summary: string }> {
    const oldCursorTurn = current.outline.nodes.flatMap(node => node.turns)[stage.completedTurns] ?? null;
    const newFlattened = candidate.nodes.flatMap(node => node.turns);
    const newCursorTurn = newFlattened[stage.completedTurns] ?? null;
    if (!oldCursorTurn || !newCursorTurn || newCursorTurn.id !== oldCursorTurn.id) {
      throw new ContinuationValidationError_ACU(createContinuationError_ACU('CONTINUATION_AGENT_WRITE_REJECTED', 'agent_loop', '编辑不能移除或替换当前正在执行的轮次（可以改它的目标句）', false, { cursorTurnId: oldCursorTurn?.id ?? null }));
    }
    const range = resolveContinuationTurnRange_ACU(envelope.settings.stageSize, envelope.settings.customTurnMin ?? undefined, envelope.settings.customTurnMax ?? undefined);
    const validated = validateReplannedStageOutline_ACU(candidate, range, {
      previousOutline: current.outline,
      completedTurns: stage.completedTurns,
      expectedRemainingTurns: newFlattened.length - stage.completedTurns,
    });
    if (enforcePacing) {
      const pacingContext = resolveStageOutlinePacingContext_ACU(task.stages, stage.stageId);
      try {
        validateStageOutlinePacing_ACU(listStageOutlineTurns_ACU(validated), {
          tempo: validated.tempo,
          previousTempo: pacingContext.previousTempo,
          leadingPressureStreak: pacingContext.leadingPressureStreak,
          maxConsecutivePressureTurns: envelope.settings.maxConsecutivePressureTurns,
          skipTurns: stage.completedTurns,
        });
      } catch (error) {
        if (!(error instanceof ContinuationValidationError_ACU)) throw error;
        rejectOutlineEdit_ACU(error.error.message, error.error.details ?? undefined);
      }
    }
    const nextRevisionNumber = current.revision + 1;
    const summary = `${summaryHead}，revision ${nextRevisionNumber}，共 ${validated.totalTurns} 轮）`;
    await this.dependencies.store.updatePersistedAtomically(currentEnvelope => {
      const env = this.requireEnvelope_ACU(currentEnvelope);
      const t = this.requireTask_ACU(env);
      const activeStage = getActiveStage_ACU(t);
      if (t.taskId !== task.taskId || activeStage.stageId !== stage.stageId || activeStage.activeRevision !== current.revision || t.stopReason !== null) {
        fail_ACU('CONTINUATION_TASK_STATE_INVALID', '大纲编辑结果已失效');
      }
      const at = this.dependencies.now();
      const revision = freezePlannedStageRevision_ACU(createPlannedStageRevision_ACU(validated, nextRevisionNumber, 'manual_replan', reasonNote, at));
      const nextStage = { ...activeStage, activeRevision: nextRevisionNumber, revisions: [...activeStage.revisions, revision] };
      return { ...env, activeTask: { ...t, status: endStatus, updatedAt: at, lastError: null, stages: t.stages.map(item => item.stageId === nextStage.stageId ? nextStage : item), timeline: [...t.timeline, this.timeline_ACU('outline_ready', at, { stageId: nextStage.stageId, revision: nextRevisionNumber })] } };
    }, guardForTask_ACU(chatIdentity, task));
    return { summary };
  }

  private async createOutlineOp_ACU(chatIdentity: string, lease: Lease_ACU, envelope: ContinuationEnvelope_ACU, task: ContinuationTask_ACU, instruction: string, endStatus: 'running' | 'paused'): Promise<{ opResult: AgentOutlineOpResult_ACU; envelope: ContinuationEnvelope_ACU; planning?: ContinuationOrchestratorResult_ACU['planning'] }> {
    const stageId = this.dependencies.allocateId('stage');
    const context: ContinuationPlanningContext_ACU = { envelope, task, stage: null, reason: 'initial', replanInstruction: instruction };
    const planned = await this.planOutline_ACU(context, chatIdentity, lease, stageId, 1);
    this.assertLeaseCurrent_ACU(chatIdentity, lease);
    const stoppedForDeadline = await this.stopIfDeadlineReached_ACU(chatIdentity, task.taskId, lease);
    if (stoppedForDeadline) return { opResult: { op: 'create', requiresReview: false, stopped: 'duration_reached', summary: '总时长已到，任务已停止' }, envelope: stoppedForDeadline };
    const stageNumber = task.runStageCount + 1;
    let result: ContinuationEnvelope_ACU | null = null;
    await this.dependencies.store.updatePersistedAtomically(current => {
      const env = this.requireEnvelope_ACU(current);
      const t = this.requireTask_ACU(env);
      if (t.taskId !== task.taskId || t.activeStageId !== null || t.stopReason !== null) {
        throw new ContinuationValidationError_ACU(createContinuationError_ACU('CONTINUATION_INTERNAL_REQUEST_STALE', 'outline_call', '大纲创建前提已失效', false));
      }
      const now = this.dependencies.now();
      const revision = createPlannedStageRevision_ACU(planned.outline, 1, 'initial', instruction, now);
      const nextStage = stageForOutline_ACU(stageId, stageNumber, planned.requiresReview ? revision : acceptPlannedStageRevision_ACU(revision, env.settings), planned.requiresReview ? 'awaiting_review' : 'running');
      result = { ...env, activeTask: { ...t, status: planned.requiresReview ? 'awaiting_outline_review' : endStatus, updatedAt: now, activeStageId: stageId, runStageCount: stageNumber, stages: [...t.stages, nextStage], lastError: null, timeline: [...t.timeline, this.timeline_ACU('outline_ready', now, { stageId, revision: 1 })] } };
      return result;
    }, guardForTask_ACU(chatIdentity, task));
    return {
      opResult: { op: 'create', requiresReview: planned.requiresReview, stopped: null, summary: `已创建第 ${stageNumber} 阶段大纲「${planned.outline.title}」（共 ${planned.outline.totalTurns} 轮）` },
      envelope: result!,
      planning: this.planningSummary_ACU(planned),
    };
  }

  private async continueOutlineOp_ACU(chatIdentity: string, lease: Lease_ACU, envelope: ContinuationEnvelope_ACU, task: ContinuationTask_ACU, stage: ContinuationStage_ACU, instruction: string, endStatus: 'running' | 'paused'): Promise<{ opResult: AgentOutlineOpResult_ACU; envelope: ContinuationEnvelope_ACU; planning?: ContinuationOrchestratorResult_ACU['planning'] }> {
    const now = this.dependencies.now();
    if (task.deadlineAt !== null && now >= task.deadlineAt) {
      const stopped = this.stopEnvelope_ACU(envelope, 'duration_reached', now);
      await this.dependencies.store.replaceAtomically(stopped, guardForTask_ACU(chatIdentity, task));
      return { opResult: { op: 'continue', requiresReview: false, stopped: 'duration_reached', summary: '总时长已到，任务已停止，不再创建下一阶段' }, envelope: stopped };
    }
    if (automaticStagesInWindow_ACU(task) >= envelope.settings.maxAutomaticStages) {
      const stopped = this.stopEnvelope_ACU(envelope, 'stage_limit_reached', now);
      await this.dependencies.store.replaceAtomically(stopped, guardForTask_ACU(chatIdentity, task));
      return { opResult: { op: 'continue', requiresReview: false, stopped: 'stage_limit_reached', summary: '阶段数已达上限，任务已停止，不再创建下一阶段' }, envelope: stopped };
    }
    const nextStageId = this.dependencies.allocateId('stage');
    const context: ContinuationPlanningContext_ACU = { envelope, task, stage: null, reason: 'auto_next_stage', replanInstruction: instruction };
    const planned = await this.planOutline_ACU(context, chatIdentity, lease, nextStageId, 1);
    this.assertLeaseCurrent_ACU(chatIdentity, lease);
    const stoppedForDeadline = await this.stopIfDeadlineReached_ACU(chatIdentity, task.taskId, lease);
    if (stoppedForDeadline) return { opResult: { op: 'continue', requiresReview: false, stopped: 'duration_reached', summary: '总时长已到，任务已停止' }, envelope: stoppedForDeadline };
    const stageNumber = task.runStageCount + 1;
    let result: ContinuationEnvelope_ACU | null = null;
    await this.dependencies.store.updatePersistedAtomically(current => {
      const env = this.requireEnvelope_ACU(current);
      const t = this.requireTask_ACU(env);
      const completedStage = t.activeStageId ? t.stages.find(item => item.stageId === t.activeStageId) : null;
      if (t.taskId !== task.taskId || completedStage?.stageId !== stage.stageId || completedStage.status !== 'completed' || t.stopReason !== null) {
        throw new ContinuationValidationError_ACU(createContinuationError_ACU('CONTINUATION_INTERNAL_REQUEST_STALE', 'outline_call', '下一阶段规划前提已失效', false));
      }
      const at = this.dependencies.now();
      const revision = createPlannedStageRevision_ACU(planned.outline, 1, 'auto_next_stage', instruction, at);
      const nextStage = stageForOutline_ACU(nextStageId, stageNumber, planned.requiresReview ? revision : acceptPlannedStageRevision_ACU(revision, env.settings), planned.requiresReview ? 'awaiting_review' : 'running');
      result = { ...env, activeTask: { ...t, status: planned.requiresReview ? 'awaiting_outline_review' : endStatus, updatedAt: at, activeStageId: nextStageId, runStageCount: stageNumber, stages: [...t.stages, nextStage], lastError: null, timeline: [...t.timeline, this.timeline_ACU('outline_ready', at, { stageId: nextStageId, revision: 1 })] } };
      return result;
    }, guardForTask_ACU(chatIdentity, task));
    return {
      opResult: { op: 'continue', requiresReview: planned.requiresReview, stopped: null, summary: `已继续大纲：第 ${stageNumber} 阶段「${planned.outline.title}」（共 ${planned.outline.totalTurns} 轮）` },
      envelope: result!,
      planning: this.planningSummary_ACU(planned),
    };
  }

  private async reviseOutlineOp_ACU(chatIdentity: string, lease: Lease_ACU, envelope: ContinuationEnvelope_ACU, task: ContinuationTask_ACU, stage: ContinuationStage_ACU, instruction: string, endStatus: 'running' | 'paused'): Promise<{ opResult: AgentOutlineOpResult_ACU; envelope: ContinuationEnvelope_ACU; planning?: ContinuationOrchestratorResult_ACU['planning'] }> {
    if (!['running', 'paused', 'failed'].includes(task.status)) {
      fail_ACU('CONTINUATION_TASK_STATE_INVALID', '当前任务状态不可改写大纲');
    }
    const current = getActiveRevision_ACU(stage);
    const constraints: ContinuationReplanConstraints_ACU = { previousOutline: current.outline, completedTurns: stage.completedTurns, expectedRemainingTurns: current.outline.totalTurns - stage.completedTurns };
    const context: ContinuationPlanningContext_ACU = { envelope, task, stage, reason: 'manual_replan', replanInstruction: instruction };
    const nextRevisionNumber = current.revision + 1;
    const planned = await this.planOutline_ACU(context, chatIdentity, lease, stage.stageId, nextRevisionNumber, constraints);
    this.assertLeaseCurrent_ACU(chatIdentity, lease);
    const stoppedForDeadline = await this.stopIfDeadlineReached_ACU(chatIdentity, task.taskId, lease);
    if (stoppedForDeadline) return { opResult: { op: 'revise', requiresReview: false, stopped: 'duration_reached', summary: '总时长已到，任务已停止' }, envelope: stoppedForDeadline };
    let result: ContinuationEnvelope_ACU | null = null;
    await this.dependencies.store.updatePersistedAtomically(currentEnvelope => {
      const env = this.requireEnvelope_ACU(currentEnvelope);
      const t = this.requireTask_ACU(env);
      const activeStage = getActiveStage_ACU(t);
      if (t.taskId !== task.taskId || activeStage.stageId !== stage.stageId || activeStage.activeRevision !== current.revision || t.stopReason !== null) {
        fail_ACU('CONTINUATION_TASK_STATE_INVALID', '重新规划结果已失效');
      }
      const at = this.dependencies.now();
      const pending = createPlannedStageRevision_ACU(cloneOutline_ACU(planned.outline), nextRevisionNumber, 'manual_replan', instruction, at);
      const acceptConstraints: ContinuationReplanConstraints_ACU = { previousOutline: current.outline, completedTurns: stage.completedTurns, expectedRemainingTurns: planned.outline.totalTurns - stage.completedTurns };
      const accepted = planned.requiresReview ? pending : acceptPlannedStageRevision_ACU(pending, env.settings, acceptConstraints);
      const nextStage = { ...activeStage, status: (planned.requiresReview ? 'awaiting_review' : 'running') as ContinuationStage_ACU['status'], activeRevision: nextRevisionNumber, revisions: [...activeStage.revisions, accepted] };
      result = { ...env, activeTask: { ...t, status: planned.requiresReview ? 'awaiting_outline_review' : endStatus, updatedAt: at, lastError: null, stages: t.stages.map(item => item.stageId === nextStage.stageId ? nextStage : item), timeline: [...t.timeline, this.timeline_ACU('outline_ready', at, { stageId: nextStage.stageId, revision: nextRevisionNumber })] } };
      return result;
    }, guardForTask_ACU(chatIdentity, task));
    return {
      opResult: { op: 'revise', requiresReview: planned.requiresReview, stopped: null, summary: `已改写第 ${stage.stageNumber} 阶段大纲（revision ${nextRevisionNumber}，已完成的 ${stage.completedTurns} 轮保持不变）` },
      envelope: result!,
      planning: this.planningSummary_ACU(planned),
    };
  }

  async abandonAndCreate(input: CreateContinuationTaskInput_ACU & { confirmAbandon?: boolean }): Promise<ContinuationOrchestratorResult_ACU> {
    if (input.confirmAbandon !== true) {
      fail_ACU('CONTINUATION_TASK_STATE_INVALID', '放弃当前任务并新建必须经过明确确认');
    }
    const chatIdentity = this.requireChatIdentity_ACU();
    this.clearDeadlineTimer_ACU(chatIdentity);
    const sourceTask = this.requireTask_ACU(this.requireEnvelope_ACU(this.dependencies.store.readPersisted()));
    const sourceGuard = guardForTask_ACU(chatIdentity, sourceTask);
    this.invalidateLease_ACU(chatIdentity);
    this.invalidateHostClaim_ACU(chatIdentity);
    this.stopHostGeneration_ACU(chatIdentity);
    await this.withLease_ACU(async () => {
      await this.dependencies.store.updatePersistedAtomically(current => {
        const envelope = this.requireEnvelope_ACU(current);
        const task = this.requireTask_ACU(envelope);
        return { ...envelope, activeTask: { ...task, status: 'abandoned', updatedAt: this.dependencies.now(), stopReason: 'manual', timeline: [...task.timeline, this.timeline_ACU('stopped', this.dependencies.now())] } };
      }, sourceGuard);
    });
    return this.createTask(input);
  }

  private async planOutline_ACU(context: ContinuationPlanningContext_ACU, chatIdentity: string, lease: Lease_ACU, stageId: string, revision: number, replanConstraints?: ContinuationReplanConstraints_ACU): Promise<ContinuationOutlinePlanningResult_ACU> {
    return this.dependencies.planner.plan({
      settings: context.envelope.settings,
      reason: context.reason,
      replanInstruction: context.replanInstruction,
      replanConstraints,
      pacingContext: resolveStageOutlinePacingContext_ACU(context.task.stages, context.stage?.stageId ?? null),
      allocateId: this.dependencies.allocateId,
      resolvers: this.dependencies.createOutlineResolvers(context),
      createInternalRequestIdentity: attempt => ({ source: 'outline', requestId: this.dependencies.allocateId('outline-request'), chatIdentity, taskId: context.task.taskId, stageId, revision, attemptId: `outline-${attempt}` }),
      isInternalRequestCurrent: identity => this.isLeaseCurrent_ACU(chatIdentity, lease) && identity.chatIdentity === chatIdentity && identity.taskId === context.task.taskId && identity.stageId === stageId && identity.revision === revision,
      signal: abortControllersByChat_ACU.get(chatIdentity)?.signal ?? null,
    });
  }

  private async pauseWithError_ACU(chatIdentity: string, taskId: string, error: unknown, phase: 'turn_call' | 'outline_call', fallbackMessage: string, lease?: Lease_ACU): Promise<void> {
    if (error instanceof ContinuationValidationError_ACU && error.error.code === 'CONTINUATION_INTERNAL_REQUEST_STALE') return;
    if (lease && !this.isLeaseCurrent_ACU(chatIdentity, lease)) return;
    const lastError = error instanceof ContinuationValidationError_ACU ? error.error : createContinuationError_ACU('CONTINUATION_INTERNAL_AI_REQUEST_FAILED', phase, fallbackMessage, false);
    try {
      await this.dependencies.store.updatePersistedAtomically(current => {
        const envelope = this.requireEnvelope_ACU(current);
        if (lease && !this.isLeaseCurrent_ACU(chatIdentity, lease)) return envelope;
        const task = this.requireTask_ACU(envelope);
        if (task.taskId !== taskId || task.stopReason !== null || !['running', 'paused', 'failed'].includes(task.status)) return envelope;
        return { ...envelope, activeTask: { ...task, status: 'paused', updatedAt: this.dependencies.now(), lastError, timeline: [...task.timeline, this.timeline_ACU('failed', this.dependencies.now(), { errorCode: lastError.code })] } };
      }, { chatIdentity });
    } catch {  }
  }

  private async recordUserMessage_ACU(text: string, digest: string, requirePersistence = false): Promise<void> {
    const append = this.dependencies.appendAgentConversation ?? appendAgentConversationToChat_ACU;
    try {
      const persisted = await append([{ kind: 'user', text, digest }]);
      if (!persisted) {
        throw new Error('用户消息未写入持久会话记录（当前聊天没有可承载会话记录的楼层）');
      }
      logAgentSession_ACU({ kind: 'user_message', title: digest, detail: text });
    } catch (error) {
      const reason = error instanceof ContinuationValidationError_ACU ? error.error.message : error instanceof Error ? error.message : String(error);
      logAgentSession_ACU({
        kind: 'run_failed',
        title: '这条消息未能写入持久会话记录',
        detail: `${reason}\n本条消息只存在于当前界面，页面重载后会消失。`,
        ok: false,
      });
      if (requirePersistence) {
        throw new ContinuationValidationError_ACU(createContinuationError_ACU('CONTINUATION_PERSIST_FAILED', 'agent_persist', `用户消息保存失败：${reason}`, false));
      }
    }
  }

  private planningSummary_ACU(result: ContinuationOutlinePlanningResult_ACU): ContinuationOrchestratorResult_ACU['planning'] {
    return { attempts: result.attempts, apiPreset: result.apiPreset, requiresReview: result.requiresReview };
  }

  private fallbackSettings_ACU(): ContinuationSettings_ACU {
    return this.dependencies.buildFallbackSettings?.() ?? buildDefaultContinuationSettings_ACU();
  }

  private baseEnvelope_ACU(): ContinuationEnvelope_ACU {
    return this.dependencies.store.readPersisted() ?? { schemaVersion: 1, settings: this.fallbackSettings_ACU(), activeTask: null };
  }

  private requireEnvelope_ACU(value: ContinuationEnvelope_ACU | null): ContinuationEnvelope_ACU {
    if (!value) return { schemaVersion: 1, settings: this.fallbackSettings_ACU(), activeTask: null };
    return value;
  }

  private requireTask_ACU(envelope: ContinuationEnvelope_ACU): ContinuationTask_ACU {
    if (!envelope.activeTask) fail_ACU('CONTINUATION_TASK_NOT_FOUND', '当前聊天没有智能续写任务');
    return envelope.activeTask;
  }

  private clearDeadlineTimer_ACU(chatIdentity: string): void {
    const timer = deadlineTimersByChat_ACU.get(chatIdentity);
    if (timer !== undefined) {
      clearTimeout(timer);
      deadlineTimersByChat_ACU.delete(chatIdentity);
    }
  }

  private scheduleDeadline_ACU(chatIdentity: string, taskId: string, deadlineAt: number | null): void {
    this.clearDeadlineTimer_ACU(chatIdentity);
    if (deadlineAt === null || !Number.isFinite(deadlineAt)) return;
    const arm = (): void => {
      const current = this.dependencies.store.readPersisted()?.activeTask ?? null;
      if (!current || current.taskId !== taskId || current.deadlineAt !== deadlineAt || current.stopReason !== null) {
        this.clearDeadlineTimer_ACU(chatIdentity);
        return;
      }
      const remaining = deadlineAt - this.dependencies.now();
      if (remaining > 0) {
        deadlineTimersByChat_ACU.set(chatIdentity, setTimeout(arm, Math.min(remaining, 2_147_000_000)));
        return;
      }
      void this.expireDeadline_ACU(chatIdentity, taskId, deadlineAt).catch((): void => undefined);
    };
    const remaining = deadlineAt - this.dependencies.now();
    if (remaining <= 0) {
      void this.expireDeadline_ACU(chatIdentity, taskId, deadlineAt).catch((): void => undefined);
      return;
    }
    deadlineTimersByChat_ACU.set(chatIdentity, setTimeout(arm, Math.min(remaining, 2_147_000_000)));
  }

  private async expireDeadline_ACU(chatIdentity: string, taskId: string, deadlineAt: number): Promise<void> {
    const current = this.dependencies.store.readPersisted()?.activeTask ?? null;
    if (!current || current.taskId !== taskId || current.deadlineAt !== deadlineAt || current.stopReason !== null) {
      this.clearDeadlineTimer_ACU(chatIdentity);
      return;
    }
    if (this.dependencies.now() < deadlineAt) {
      this.scheduleDeadline_ACU(chatIdentity, taskId, deadlineAt);
      return;
    }
    this.invalidateLease_ACU(chatIdentity);
    try { this.stopHostGeneration_ACU(chatIdentity); } catch {  }
    try {
      await this.withLease_ACU(async (currentChatIdentity, lease) => {
        await this.dependencies.store.updatePersistedAtomically(currentEnvelope => {
          this.assertLeaseCurrent_ACU(currentChatIdentity, lease);
          const envelope = this.requireEnvelope_ACU(currentEnvelope);
          const task = this.requireTask_ACU(envelope);
          if (task.taskId !== taskId || task.deadlineAt !== deadlineAt || task.stopReason !== null || this.dependencies.now() < deadlineAt) return envelope;
          return this.stopEnvelope_ACU(envelope, 'duration_reached', this.dependencies.now());
        }, { chatIdentity });
      });
      this.clearDeadlineTimer_ACU(chatIdentity);
    } catch {
    }
  }

  private async stopIfDeadlineReached_ACU(chatIdentity: string, taskId: string, lease: Lease_ACU): Promise<ContinuationEnvelope_ACU | null> {
    const now = this.dependencies.now();
    const envelope = this.requireEnvelope_ACU(this.dependencies.store.readPersisted());
    const task = this.requireTask_ACU(envelope);
    if (task.stopReason !== null) return task.stopReason === 'duration_reached' ? envelope : null;
    if (task.taskId !== taskId || task.deadlineAt === null || now < task.deadlineAt) return null;
    let stopped: ContinuationEnvelope_ACU | null = null;
    try {
      await this.dependencies.store.updatePersistedAtomically(currentEnvelope => {
        if (!this.isLeaseCurrent_ACU(chatIdentity, lease)) throw new ContinuationValidationError_ACU(createContinuationError_ACU('CONTINUATION_INTERNAL_REQUEST_STALE', 'turn_call', '智能续写操作已失效', false));
        const current = this.requireEnvelope_ACU(currentEnvelope);
        const currentTask = this.requireTask_ACU(current);
        if (currentTask.taskId !== taskId || currentTask.stopReason !== null || currentTask.deadlineAt === null || this.dependencies.now() < currentTask.deadlineAt) return current;
        stopped = this.stopEnvelope_ACU(current, 'duration_reached', this.dependencies.now());
        return stopped;
      }, { chatIdentity });
    } catch (error) {
      if (!(error instanceof ContinuationValidationError_ACU && error.error.code === 'CONTINUATION_INTERNAL_REQUEST_STALE')) throw error;
    }
    if (stopped) this.clearDeadlineTimer_ACU(chatIdentity);
    return stopped;
  }

  private stopEnvelope_ACU(envelope: ContinuationEnvelope_ACU, reason: 'manual' | 'duration_reached' | 'stage_limit_reached', now: number): ContinuationEnvelope_ACU {
    const task = this.requireTask_ACU(envelope);
    const pendingHostTurn = task.pendingHostTurn?.status === 'awaiting_generation' ? null : task.pendingHostTurn;
    return { ...envelope, activeTask: { ...task, status: 'paused', updatedAt: now, stopReason: reason, ...(pendingHostTurn !== task.pendingHostTurn ? { pendingHostTurn } : {}), timeline: [...task.timeline, this.timeline_ACU('stopped', now)] } };
  }

  private async pauseHostTurn_ACU(identity: TurnAttemptIdentity_ACU, code: 'CONTINUATION_HOST_INPUT_UNAVAILABLE' | 'CONTINUATION_TASK_STATE_INVALID', message: string, stopReason: 'host_input_unavailable' | 'state_invalid'): Promise<ContinuationOrchestratorResult_ACU> {
    const chatIdentity = this.requireChatIdentity_ACU();
    if (identity.chatIdentity !== chatIdentity) throw new ContinuationValidationError_ACU(createContinuationError_ACU('CONTINUATION_INTERNAL_REQUEST_STALE', 'host_send', '宿主发送所属聊天已变化', false));
    return this.withLease_ACU(async (currentChatIdentity, lease) => {
      let result: ContinuationEnvelope_ACU | null = null;
      await this.dependencies.store.updatePersistedAtomically(current => {
        this.assertLeaseCurrent_ACU(currentChatIdentity, lease, 'host_send');
        const envelope = this.requireEnvelope_ACU(current);
        const task = this.requireTask_ACU(envelope);
        if (!task.pendingHostTurn || task.pendingHostTurn.status !== 'awaiting_generation' || !identityMatchesCurrentTurn_ACU(task, identity)) {
          throw new ContinuationValidationError_ACU(createContinuationError_ACU('CONTINUATION_INTERNAL_REQUEST_STALE', 'host_send', '宿主发送失败已不属于当前轮次', false));
        }
        const now = this.dependencies.now();
        const error = createContinuationError_ACU(code, 'host_send', message, false);
        result = { ...envelope, activeTask: { ...task, status: 'paused', updatedAt: now, stopReason, lastError: error, pendingHostTurn: { ...task.pendingHostTurn, status: 'exhausted' }, timeline: [...task.timeline, this.timeline_ACU('failed', now, { stageId: identity.stageId, revision: identity.revision, nodeId: identity.nodeId, turnId: identity.turnId, attemptId: identity.attemptId, errorCode: error.code })] } };
        return result;
      }, { chatIdentity });
      this.assertLeaseCurrent_ACU(currentChatIdentity, lease, 'host_send');
      return taskResult_ACU(result!);
    });
  }

  private timeline_ACU(kind: ContinuationTask_ACU['timeline'][number]['kind'], at: number, fields: Omit<ContinuationTask_ACU['timeline'][number], 'id' | 'at' | 'kind'> = {}): ContinuationTask_ACU['timeline'][number] {
    return { id: this.dependencies.allocateId('timeline'), at, kind, ...fields };
  }

  private requireChatIdentity_ACU(): string {
    const identity = this.dependencies.getChatIdentity();
    if (!identity) fail_ACU('CONTINUATION_TASK_STATE_INVALID', '当前聊天身份不可用');
    return identity;
  }

  private async withLease_ACU<T>(work: (chatIdentity: string, lease: Lease_ACU) => Promise<T>): Promise<T> {
    const chatIdentity = this.requireChatIdentity_ACU();
    if (leasesByChat_ACU.has(chatIdentity)) fail_ACU('CONTINUATION_OPERATION_BUSY', '当前聊天已有智能续写操作正在执行');
    const lease: Lease_ACU = { id: this.dependencies.allocateId('lease'), epoch: epochsByChat_ACU.get(chatIdentity) ?? 0 };
    leasesByChat_ACU.set(chatIdentity, lease);
    try {
      const result = await work(chatIdentity, lease);
      this.assertLeaseCurrent_ACU(chatIdentity, lease);
      return result;
    } catch (error) {
      if (!this.isLeaseCurrent_ACU(chatIdentity, lease) && !(error instanceof ContinuationValidationError_ACU && error.error.code === 'CONTINUATION_INTERNAL_REQUEST_STALE')) {
        throw new ContinuationValidationError_ACU(createContinuationError_ACU('CONTINUATION_INTERNAL_REQUEST_STALE', 'outline_call', '智能续写操作已失效', false));
      }
      throw error;
    } finally { if (leasesByChat_ACU.get(chatIdentity) === lease) leasesByChat_ACU.delete(chatIdentity); }
  }

  private invalidateLease_ACU(chatIdentity: string): void {
    epochsByChat_ACU.set(chatIdentity, (epochsByChat_ACU.get(chatIdentity) ?? 0) + 1);
    leasesByChat_ACU.delete(chatIdentity);
    const controller = abortControllersByChat_ACU.get(chatIdentity);
    if (controller) {
      abortControllersByChat_ACU.delete(chatIdentity);
      try { controller.abort(); } catch {  }
    }
  }

  private isLeaseCurrent_ACU(chatIdentity: string, lease: Lease_ACU): boolean {
    return this.dependencies.getChatIdentity() === chatIdentity && (epochsByChat_ACU.get(chatIdentity) ?? 0) === lease.epoch && leasesByChat_ACU.get(chatIdentity) === lease;
  }

  private invalidateHostClaim_ACU(chatIdentity: string): void {
    try {
      this.dependencies.invalidateHostClaim?.(chatIdentity);
    } catch {
    }
  }

  private stopHostGeneration_ACU(chatIdentity: string): void {
    this.dependencies.stopHostGeneration?.(chatIdentity);
  }

  private assertLeaseCurrent_ACU(chatIdentity: string, lease: Lease_ACU, phase: 'outline_call' | 'turn_call' | 'host_send' | 'generation_evaluate' | 'agent_persist' = 'outline_call'): void {
    if (!this.isLeaseCurrent_ACU(chatIdentity, lease)) {
      throw new ContinuationValidationError_ACU(createContinuationError_ACU('CONTINUATION_INTERNAL_REQUEST_STALE', phase, '智能续写操作已失效', false));
    }
  }
}
