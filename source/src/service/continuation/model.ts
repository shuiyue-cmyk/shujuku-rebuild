export const CONTINUATION_SCHEMA_VERSION_ACU = 1 as const;

export type ContinuationStageSize_ACU = 'short' | 'standard' | 'long' | 'custom';
export type ContinuationStoryArcVolumePlan_ACU = 'short' | 'medium' | 'long' | 'custom';
export type ContinuationTaskStatus_ACU = 'drafting' | 'awaiting_outline_review' | 'paused' | 'running' | 'stopping_after_inflight' | 'completed' | 'abandoned' | 'failed';
export type ContinuationStageStatus_ACU = 'planning' | 'awaiting_review' | 'running' | 'completed' | 'abandoned' | 'failed';
export type ContinuationRevisionReason_ACU = 'initial' | 'auto_next_stage' | 'manual_replan';
export type ContinuationInternalCallStatus_ACU = 'idle' | 'planning_outline' | 'generating_turn_instruction' | 'retry_waiting' | 'failed';
export type ContinuationStopReason_ACU = 'manual' | 'duration_reached' | 'stage_limit_reached' | 'outline_validation_failed' | 'internal_ai_retry_exhausted' | 'generation_retry_exhausted' | 'host_input_unavailable' | 'api_preset_missing' | 'state_invalid' | 'chat_changed' | 'completed';

export const CONTINUATION_RECOVERABLE_STOP_REASONS_ACU: readonly ContinuationStopReason_ACU[] = ['manual', 'state_invalid', 'host_input_unavailable', 'generation_retry_exhausted'];
export type ContinuationErrorPhase_ACU = 'load' | 'persist' | 'outline_prompt' | 'outline_call' | 'outline_parse' | 'outline_validate' | 'turn_prompt' | 'turn_call' | 'host_send' | 'generation_evaluate' | 'replan' | 'agent_loop' | 'agent_delegate' | 'agent_persist';

export type ContinuationErrorCode_ACU =
  | 'CONTINUATION_CONFIG_MISSING'
  | 'CONTINUATION_CONFIG_NOT_INTEGER'
  | 'CONTINUATION_CONFIG_OUT_OF_RANGE'
  | 'CONTINUATION_STAGE_SIZE_INVALID'
  | 'CONTINUATION_CUSTOM_RANGE_INVALID'
  | 'CONTINUATION_ENVELOPE_INVALID'
  | 'CONTINUATION_CHAT_UNAVAILABLE'
  | 'CONTINUATION_CHAT_CHANGED'
  | 'CONTINUATION_WRITE_GUARD_MISMATCH'
  | 'CONTINUATION_PERSIST_FAILED'
  | 'CONTINUATION_PROMPT_INVALID'
  | 'CONTINUATION_PROMPT_EMPTY'
  | 'CONTINUATION_API_PRESET_MISSING'
  | 'CONTINUATION_MIGRATION_INVALID'
  | 'CONTINUATION_OUTLINE_NOT_OBJECT'
  | 'CONTINUATION_OUTLINE_UNKNOWN_FIELD'
  | 'CONTINUATION_OUTLINE_FIELD_MISSING'
  | 'CONTINUATION_OUTLINE_FIELD_TYPE_INVALID'
  | 'CONTINUATION_OUTLINE_STRING_EMPTY'
  | 'CONTINUATION_OUTLINE_SCHEMA_VERSION_INVALID'
  | 'CONTINUATION_OUTLINE_TOTAL_TURNS_OUT_OF_RANGE'
  | 'CONTINUATION_OUTLINE_NODES_EMPTY'
  | 'CONTINUATION_OUTLINE_NODE_ID_DUPLICATE'
  | 'CONTINUATION_OUTLINE_TURN_ID_DUPLICATE'
  | 'CONTINUATION_OUTLINE_SUGGESTED_TURNS_INVALID'
  | 'CONTINUATION_OUTLINE_NODE_TURN_COUNT_MISMATCH'
  | 'CONTINUATION_OUTLINE_TOTAL_TURNS_MISMATCH'
  | 'CONTINUATION_OUTLINE_PACING_INVALID'
  | 'CONTINUATION_REPLAN_CONTEXT_INVALID'
  | 'CONTINUATION_REPLAN_COMPLETED_PREFIX_CHANGED'
  | 'CONTINUATION_REPLAN_REMAINING_TURNS_MISMATCH'
  | 'CONTINUATION_OUTLINE_JSON_INVALID'
  | 'CONTINUATION_INTERNAL_AI_REQUEST_FAILED'
  | 'CONTINUATION_OUTLINE_RETRY_EXHAUSTED'
  | 'CONTINUATION_REVISION_FROZEN'
  | 'CONTINUATION_TURN_INSTRUCTION_EMPTY'
  | 'CONTINUATION_TURN_INSTRUCTION_RETRY_EXHAUSTED'
  | 'CONTINUATION_INTERNAL_REQUEST_STALE'
  | 'CONTINUATION_OPERATION_BUSY'
  | 'CONTINUATION_ORIGIN_INSTRUCTION_EMPTY'
  | 'CONTINUATION_TASK_NOT_FOUND'
  | 'CONTINUATION_TASK_STATE_INVALID'
  | 'CONTINUATION_HOST_INPUT_UNAVAILABLE'
  | 'CONTINUATION_GENERATION_TAGS_MISSING'
  | 'CONTINUATION_GENERATION_FAILED'
  | 'CONTINUATION_GENERATION_TOO_SHORT'
  | 'CONTINUATION_AGENT_PROTOCOL_INVALID'
  | 'CONTINUATION_AGENT_ITERATIONS_EXHAUSTED'
  | 'CONTINUATION_AGENT_BLOCKED'
  | 'CONTINUATION_AGENT_SUBAGENT_FAILED'
  | 'CONTINUATION_AGENT_WRITE_REJECTED'
  | 'CONTINUATION_AGENT_OUTLINE_REPLANNED'
  | 'CONTINUATION_AGENT_SNAPSHOT_INVALID';

export interface ContinuationError_ACU {
  code: ContinuationErrorCode_ACU;
  message: string;
  phase: ContinuationErrorPhase_ACU;
  retryable: boolean;
  details?: Record<string, unknown>;
}

export class ContinuationValidationError_ACU extends Error {
  readonly error: ContinuationError_ACU;

  constructor(error: ContinuationError_ACU) {
    super(error.message);
    this.name = 'ContinuationValidationError_ACU';
    this.error = error;
  }
}

export type ContinuationResult_ACU<T> =
  | { ok: true; value: T }
  | { ok: false; error: ContinuationError_ACU };

export interface ContinuationRulePair_ACU {
  start: string;
  end: string;
}

export interface ContinuationPromptSegment_ACU {
  role: string;
  content: string;
  enabled?: boolean;
  deletable?: boolean;
  pinned?: boolean;
}

export interface ContinuationAgentPrompts_ACU {
  main: ContinuationPromptSegment_ACU[];
  arcArchitect: ContinuationPromptSegment_ACU[];
  maintainer: ContinuationPromptSegment_ACU[];
  mainlinePlanner: ContinuationPromptSegment_ACU[];
  beatPlanner: ContinuationPromptSegment_ACU[];
  reviewer: ContinuationPromptSegment_ACU[];
  finalReviewer: ContinuationPromptSegment_ACU[];
  webResearcher: ContinuationPromptSegment_ACU[];
  instructionComposer: ContinuationPromptSegment_ACU[];
  requirementsMaintainer: ContinuationPromptSegment_ACU[];
}

export const CONTINUATION_AGENT_PROMPT_KEYS_ACU = ['main', 'arcArchitect', 'maintainer', 'mainlinePlanner', 'beatPlanner', 'reviewer', 'finalReviewer', 'webResearcher', 'instructionComposer', 'requirementsMaintainer'] as const;

export type ContinuationAgentPromptKey_ACU = typeof CONTINUATION_AGENT_PROMPT_KEYS_ACU[number];

export const CONTINUATION_AGENT_API_PRESET_ROLES_ACU = ['main', 'outline', 'arcArchitect', 'maintainer', 'mainlinePlanner', 'beatPlanner', 'reviewer', 'finalReviewer', 'webResearcher', 'instructionComposer', 'requirementsMaintainer'] as const;

export type ContinuationAgentApiPresetRole_ACU = typeof CONTINUATION_AGENT_API_PRESET_ROLES_ACU[number];

export interface ContinuationAgentApiPresetChoice_ACU {
  mode: 'inherit' | 'current' | 'fixed';
  presetName: string;
}

export type ContinuationAgentApiPresets_ACU = Record<ContinuationAgentApiPresetRole_ACU, ContinuationAgentApiPresetChoice_ACU>;

export interface ContinuationWorkflowSettings_ACU {
  autoFixEnabled: boolean;
  autoFixMaxAttempts: number;
  reviseLimit: number;
  repairMaxExtraReads: number;
}

export interface ContinuationFinalReviewSettings_ACU {
  enabled: boolean;
  readTokenBudget: number | string;
  maxExtraReads: number;
}

export const CONTINUATION_WEB_SEARCH_PROVIDERS_ACU = ['duckduckgo', 'serper', 'tavily', 'searxng'] as const;
export type ContinuationWebSearchProvider_ACU = typeof CONTINUATION_WEB_SEARCH_PROVIDERS_ACU[number];

export interface ContinuationWebResearchSources_ACU {
  moegirl: boolean;
  wikipediaZh: boolean;
  wikipediaEn: boolean;
  baidu: boolean;
}

export interface ContinuationWebResearchSettings_ACU {
  enabled: boolean;
  sources: ContinuationWebResearchSources_ACU;
  searchProvider: ContinuationWebSearchProvider_ACU;
  searxngBaseUrl: string;
  maxToolRounds: number;
  maxPages: number;
  pageCharLimit: number;
  blockedDomains: string;
}

export interface ContinuationTurnRange_ACU {
  min: number;
  max: number;
}

export const STAGE_TURN_PACINGS_ACU = ['setup', 'pressure', 'turn', 'cooldown'] as const;
export type StageTurnPacing_ACU = typeof STAGE_TURN_PACINGS_ACU[number];

export const STAGE_TURN_FUNCTIONS_ACU = ['daily_bond', 'daily_world', 'recovery', 'preparation', 'training', 'economy', 'side_thread', 'conflict', 'reveal', 'payoff', 'transition'] as const;
export type StageTurnFunction_ACU = typeof STAGE_TURN_FUNCTIONS_ACU[number];

export const STAGE_TURN_MAINLINE_DELTAS_ACU = ['hold', 'micro', 'step', 'milestone'] as const;
export type StageTurnMainlineDelta_ACU = typeof STAGE_TURN_MAINLINE_DELTAS_ACU[number];

export const STAGE_TURN_TIME_ADVANCES_ACU = ['continuous', 'same_day', 'overnight', 'days', 'weeks', 'months', 'years'] as const;
export type StageTurnTimeAdvance_ACU = typeof STAGE_TURN_TIME_ADVANCES_ACU[number];

export const STAGE_TURN_DOWNTIME_PACINGS_ACU: readonly StageTurnPacing_ACU[] = ['setup', 'cooldown'];

export const STAGE_TEMPOS_ACU = ['buildup', 'mixed', 'surge', 'aftermath'] as const;
export type StageTempo_ACU = typeof STAGE_TEMPOS_ACU[number];

export const STAGE_ROLES_ACU = ['setup', 'development', 'escalation', 'turn', 'payoff', 'aftermath'] as const;
export type StageRole_ACU = typeof STAGE_ROLES_ACU[number];

export const STAGE_TURN_SOFT_FIELDS_ACU = ['function', 'mainlineDelta', 'timeAdvance'] as const;
export type StageTurnSoftField_ACU = typeof STAGE_TURN_SOFT_FIELDS_ACU[number];

export interface StageTurn_ACU {
  id: string;
  goal: string;
  pacing: StageTurnPacing_ACU;
  function?: StageTurnFunction_ACU;
  mainlineDelta?: StageTurnMainlineDelta_ACU;
  timeAdvance?: StageTurnTimeAdvance_ACU;
  timeAnchor?: string;
  inferred?: StageTurnSoftField_ACU[];
}

export interface StageNode_ACU {
  id: string;
  title: string;
  goal: string;
  suggestedTurns: number;
  turns: StageTurn_ACU[];
}

export interface StageOutline_ACU {
  schemaVersion: typeof CONTINUATION_SCHEMA_VERSION_ACU;
  title: string;
  goal: string;
  role?: StageRole_ACU;
  timeSpanGoal?: string;
  tempo: StageTempo_ACU;
  totalTurns: number;
  nodes: StageNode_ACU[];
}

export interface ContinuationAgentRunBudgetSettings_ACU {
  maxIterations: number;
  maxDelegations: number;
  maxSameAgent: number;
  maxConcurrent: number;
  maxReads: number;
  maxExtraReads: number;
}

export interface ContinuationSettings_ACU {
  stageSize: ContinuationStageSize_ACU;
  customTurnMin: number | null;
  customTurnMax: number | null;
  storyArcVolumePlan: ContinuationStoryArcVolumePlan_ACU;
  customStoryArcVolumeCount: number | null;
  outlinePreview: boolean;
  autoNextStage: boolean;
  maxAutomaticStages: number;
  loopTags: string;
  loopDelaySeconds: number;
  totalDurationMinutes: number;
  retryDelaySeconds: number;
  generationRetryLimit: number;
  internalAiRetryLimit: number;
  minGenerationTokens: number;
  maxConsecutivePressureTurns: number;
  storyWindowFloors: number;
  agentHistoryTokenBudget: number;
  storyTailFloors: number;
  agentReadTokenBudget: number | string;
  agentReadFallbackTokens: number;
  finalReview: ContinuationFinalReviewSettings_ACU;
  workflow: ContinuationWorkflowSettings_ACU;
  webResearch: ContinuationWebResearchSettings_ACU;
  contextExtractRules: ContinuationRulePair_ACU[];
  contextExcludeRules: ContinuationRulePair_ACU[];
  agentRunBudget: ContinuationAgentRunBudgetSettings_ACU;
  apiPresetMode: 'current' | 'fixed';
  fixedApiPresetName: string;
  promptCacheEnabled: boolean;
  agentApiPresets: ContinuationAgentApiPresets_ACU;
  outlinePrompt: ContinuationPromptSegment_ACU[];
  agentPrompts: ContinuationAgentPrompts_ACU;
  promptForceDefaultVersion?: string;
}

export type ContinuationPendingEvaluationSettings_ACU = Pick<ContinuationSettings_ACU, 'loopTags' | 'retryDelaySeconds' | 'minGenerationTokens' | 'generationRetryLimit'>;

export interface ContinuationEnvelope_ACU {
  schemaVersion: typeof CONTINUATION_SCHEMA_VERSION_ACU;
  settings: ContinuationSettings_ACU;
  activeTask: ContinuationTask_ACU | null;
}

export interface ContinuationTask_ACU {
  taskId: string;
  originInstruction: string;
  status: ContinuationTaskStatus_ACU;
  createdAt: number;
  updatedAt: number;
  runStartedAt: number | null;
  deadlineAt: number | null;
  runStageCount: number;
  stageBudgetBaseCount?: number;
  activeStageId: string | null;
  stages: ContinuationStage_ACU[];
  timeline: ContinuationTimelineEntry_ACU[];
  stopReason: ContinuationStopReason_ACU | null;
  lastError: ContinuationError_ACU | null;
  pendingHostTurn?: ContinuationPendingHostTurn_ACU | null;
  progressSelections?: { stageId: string; messageIndex: number; timelineOffset: number }[];
}

export interface ContinuationStage_ACU {
  stageId: string;
  stageNumber: number;
  status: ContinuationStageStatus_ACU;
  activeRevision: number;
  revisions: StageRevision_ACU[];
  activeNodeIndex: number;
  activeTurnIndex: number;
  completedTurns: number;
  progressAdjustments?: ContinuationProgressAdjustment_ACU[];
}

export interface ContinuationProgressAdjustment_ACU {
  revision: number;
  completedTurns: number;
  timelineOffset: number;
  messageIndex: number;
  reason: string;
}

export interface StageRevision_ACU {
  revision: number;
  createdAt: number;
  reason: ContinuationRevisionReason_ACU;
  replanInstruction: string;
  frozen: boolean;
  outline: StageOutline_ACU;
}

export interface TurnAttemptIdentity_ACU {
  chatIdentity: string;
  taskId: string;
  stageId: string;
  revision: number;
  nodeId: string;
  turnId: string;
  attemptId: string;
}

export interface ContinuationHostGenerationCapture_ACU {
  capturedAt: number;
  capturedChatLength: number;
  capturedAiFloorCount: number;
  generationSeq: number | null;
  instructionIndex?: number;
  instructionFingerprint?: string;
  boundaryFingerprint?: string;
}

export interface ContinuationPendingHostTurn_ACU {
  identity: TurnAttemptIdentity_ACU;
  capture: ContinuationHostGenerationCapture_ACU;
  retryCount: number;
  status: 'awaiting_generation' | 'retry_ready' | 'exhausted';
  evaluationSettings?: ContinuationPendingEvaluationSettings_ACU;
}

export type ContinuationInternalAiSource_ACU = 'outline' | 'turn_instruction' | 'agent_main' | 'agent_subagent' | 'handoff_summary';

export interface ContinuationInternalAiRequestIdentity_ACU {
  source: ContinuationInternalAiSource_ACU;
  requestId: string;
  chatIdentity: string;
  taskId: string;
  stageId: string;
  revision: number;
  nodeId?: string;
  turnId?: string;
  attemptId?: string;
}

export interface ContinuationTurnInstructionRequestIdentity_ACU extends TurnAttemptIdentity_ACU {
  requestId: string;
  source: 'turn_instruction';
}

export type ContinuationTimelineKind_ACU = 'task_created' | 'outline_ready' | 'turn_sent' | 'turn_completed' | 'turn_retry' | 'stage_completed' | 'paused' | 'stopped' | 'failed';

export interface ContinuationTimelineEntry_ACU {
  id: string;
  at: number;
  kind: ContinuationTimelineKind_ACU;
  stageId?: string;
  revision?: number;
  nodeId?: string;
  turnId?: string;
  attemptId?: string;
  messageIndex?: number;
  messageId?: string | number;
  messageFingerprint?: string;
  errorCode?: ContinuationErrorCode_ACU;
}

export interface ContinuationReplanConstraints_ACU {
  previousOutline: StageOutline_ACU;
  completedTurns: number;
  expectedRemainingTurns: number;
}


export interface ContinuationWriteGuard_ACU {
  chatIdentity: string;
  taskId?: string | null;
  stageId?: string | null;
  revision?: number | null;
}

export function createContinuationError_ACU(code: ContinuationErrorCode_ACU, phase: ContinuationErrorPhase_ACU, message: string, retryable = false, details?: Record<string, unknown>): ContinuationError_ACU {
  return details === undefined ? { code, phase, message, retryable } : { code, phase, message, retryable, details };
}
