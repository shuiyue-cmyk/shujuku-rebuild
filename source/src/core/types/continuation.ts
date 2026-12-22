/**
 * Smart continuation (智能续写) contracts: durable envelope, outline model,
 * materials, agent pending fixes, and UI session/run shapes.
 *
 * The first-floor envelope stored under `_qrf_continuation` uses these exact
 * field names; strict validators reject unknown fields.
 */

export const CONTINUATION_SCHEMA_VERSION = 1 as const;

export const CONTINUATION_MATERIAL_MODULE_IDS = [
  'hooks',
  'infoGap',
  'constraints',
  'storyArc',
  'chronology',
  'webRefs',
  'userRequirements',
] as const;
export type ContinuationMaterialModuleId = (typeof CONTINUATION_MATERIAL_MODULE_IDS)[number];
export type ContinuationWritableModuleId = Exclude<ContinuationMaterialModuleId, 'userRequirements'>;

export type ContinuationStageSize = 'short' | 'standard' | 'long' | 'custom';
export type ContinuationStoryArcVolumePlan = 'short' | 'medium' | 'long' | 'custom';

export type ContinuationTaskStatus =
  | 'drafting'
  | 'awaiting_outline_review'
  | 'paused'
  | 'running'
  | 'stopping_after_inflight'
  | 'completed'
  | 'abandoned'
  | 'failed';

export type ContinuationStageStatus =
  | 'planning'
  | 'awaiting_review'
  | 'running'
  | 'completed'
  | 'abandoned'
  | 'failed';

export type ContinuationRevisionReason = 'initial' | 'auto_next_stage' | 'manual_replan';

export type ContinuationStopReason =
  | 'manual'
  | 'duration_reached'
  | 'stage_limit_reached'
  | 'outline_validation_failed'
  | 'internal_ai_retry_exhausted'
  | 'generation_retry_exhausted'
  | 'host_input_unavailable'
  | 'api_preset_missing'
  | 'state_invalid'
  | 'chat_changed'
  | 'completed';

export const CONTINUATION_RECOVERABLE_STOP_REASONS: readonly ContinuationStopReason[] = [
  'manual',
  'state_invalid',
  'host_input_unavailable',
  'generation_retry_exhausted',
];

export type ContinuationErrorPhase =
  | 'load'
  | 'persist'
  | 'outline_prompt'
  | 'outline_call'
  | 'outline_parse'
  | 'outline_validate'
  | 'turn_prompt'
  | 'turn_call'
  | 'host_send'
  | 'generation_evaluate'
  | 'replan'
  | 'agent_loop'
  | 'agent_delegate'
  | 'agent_persist';

export interface ContinuationError {
  /** Stable `CONTINUATION_*` error code. */
  code: string;
  message: string;
  phase: ContinuationErrorPhase;
  retryable: boolean;
  details?: Record<string, unknown>;
}

export interface ContinuationPromptSegment {
  role: string;
  content: string;
  enabled?: boolean;
  deletable?: boolean;
  pinned?: boolean;
}

export const STAGE_TURN_PACINGS = ['setup', 'pressure', 'turn', 'cooldown'] as const;
export type StageTurnPacing = (typeof STAGE_TURN_PACINGS)[number];

export const STAGE_TURN_FUNCTIONS = [
  'daily_bond',
  'daily_world',
  'recovery',
  'preparation',
  'training',
  'economy',
  'side_thread',
  'conflict',
  'reveal',
  'payoff',
  'transition',
] as const;
export type StageTurnFunction = (typeof STAGE_TURN_FUNCTIONS)[number];

export const STAGE_TURN_MAINLINE_DELTAS = ['hold', 'micro', 'step', 'milestone'] as const;
export type StageTurnMainlineDelta = (typeof STAGE_TURN_MAINLINE_DELTAS)[number];

export const STAGE_TURN_TIME_ADVANCES = [
  'continuous',
  'same_day',
  'overnight',
  'days',
  'weeks',
  'months',
  'years',
] as const;
export type StageTurnTimeAdvance = (typeof STAGE_TURN_TIME_ADVANCES)[number];

export const STAGE_TURN_SOFT_FIELDS = ['function', 'mainlineDelta', 'timeAdvance'] as const;
export type StageTurnSoftField = (typeof STAGE_TURN_SOFT_FIELDS)[number];

export const STAGE_TEMPOS = ['buildup', 'mixed', 'surge', 'aftermath'] as const;
export type StageTempo = (typeof STAGE_TEMPOS)[number];

export const STAGE_ROLES = ['setup', 'development', 'escalation', 'turn', 'payoff', 'aftermath'] as const;
export type StageRole = (typeof STAGE_ROLES)[number];

export interface ContinuationTurnRange {
  min: number;
  max: number;
}

export interface StageTurn {
  id: string;
  goal: string;
  pacing: StageTurnPacing;
  function?: StageTurnFunction;
  mainlineDelta?: StageTurnMainlineDelta;
  timeAdvance?: StageTurnTimeAdvance;
  timeAnchor?: string;
  /** Soft fields filled in conservatively by the runtime, not authored explicitly. */
  inferred?: StageTurnSoftField[];
}

export interface StageNode {
  id: string;
  title: string;
  goal: string;
  suggestedTurns: number;
  turns: StageTurn[];
}

export interface StageOutline {
  schemaVersion: typeof CONTINUATION_SCHEMA_VERSION;
  title: string;
  goal: string;
  role?: StageRole;
  timeSpanGoal?: string;
  tempo: StageTempo;
  totalTurns: number;
  nodes: StageNode[];
}

// ─── Continuation settings ──────────────────────────────────────────────────

export interface ContinuationRulePair {
  start: string;
  end: string;
}

export interface ContinuationWorkflowSettings {
  autoFixEnabled: boolean;
  autoFixMaxAttempts: number;
  reviseLimit: number;
  repairMaxExtraReads: number;
}

export interface ContinuationFinalReviewSettings {
  enabled: boolean;
  readTokenBudget: number | string;
  maxExtraReads: number;
}

export const CONTINUATION_WEB_SEARCH_PROVIDERS = ['duckduckgo', 'serper', 'tavily', 'searxng'] as const;
export type ContinuationWebSearchProvider = (typeof CONTINUATION_WEB_SEARCH_PROVIDERS)[number];

export interface ContinuationWebResearchSources {
  moegirl: boolean;
  wikipediaZh: boolean;
  wikipediaEn: boolean;
  baidu: boolean;
}

export interface ContinuationWebResearchSettings {
  enabled: boolean;
  sources: ContinuationWebResearchSources;
  searchProvider: ContinuationWebSearchProvider;
  searxngBaseUrl: string;
  maxToolRounds: number;
  maxPages: number;
  pageCharLimit: number;
  blockedDomains: string;
}

export interface ContinuationAgentRunBudgetSettings {
  maxIterations: number;
  maxDelegations: number;
  maxSameAgent: number;
  maxConcurrent: number;
  maxReads: number;
  maxExtraReads: number;
}

export const CONTINUATION_AGENT_PROMPT_KEYS = [
  'main',
  'arcArchitect',
  'maintainer',
  'mainlinePlanner',
  'beatPlanner',
  'reviewer',
  'finalReviewer',
  'webResearcher',
  'instructionComposer',
  'requirementsMaintainer',
] as const;
export type ContinuationAgentPromptKey = (typeof CONTINUATION_AGENT_PROMPT_KEYS)[number];
export type ContinuationAgentPrompts = Record<ContinuationAgentPromptKey, ContinuationPromptSegment[]>;

export const CONTINUATION_AGENT_API_PRESET_ROLES = [
  'main',
  'outline',
  'arcArchitect',
  'maintainer',
  'mainlinePlanner',
  'beatPlanner',
  'reviewer',
  'finalReviewer',
  'webResearcher',
  'instructionComposer',
  'requirementsMaintainer',
] as const;
export type ContinuationAgentApiPresetRole = (typeof CONTINUATION_AGENT_API_PRESET_ROLES)[number];

export interface ContinuationAgentApiPresetChoice {
  /** `inherit` follows the global `apiPresetMode` / `fixedApiPresetName`. */
  mode: 'inherit' | 'current' | 'fixed';
  presetName: string;
}

export type ContinuationAgentApiPresets = Record<ContinuationAgentApiPresetRole, ContinuationAgentApiPresetChoice>;

export interface ContinuationSettings {
  stageSize: ContinuationStageSize;
  customTurnMin: number | null;
  customTurnMax: number | null;
  storyArcVolumePlan: ContinuationStoryArcVolumePlan;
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
  /** Absolute token count or percentage string such as `"20%"`. */
  agentReadTokenBudget: number | string;
  agentReadFallbackTokens: number;
  finalReview: ContinuationFinalReviewSettings;
  workflow: ContinuationWorkflowSettings;
  webResearch: ContinuationWebResearchSettings;
  contextExtractRules: ContinuationRulePair[];
  contextExcludeRules: ContinuationRulePair[];
  agentRunBudget: ContinuationAgentRunBudgetSettings;
  apiPresetMode: 'current' | 'fixed';
  fixedApiPresetName: string;
  promptCacheEnabled: boolean;
  agentApiPresets: ContinuationAgentApiPresets;
  outlinePrompt: ContinuationPromptSegment[];
  agentPrompts: ContinuationAgentPrompts;
  promptForceDefaultVersion?: string;
}

// ─── Durable envelope ───────────────────────────────────────────────────────

export interface TurnAttemptIdentity {
  chatIdentity: string;
  taskId: string;
  stageId: string;
  revision: number;
  nodeId: string;
  turnId: string;
  attemptId: string;
}

export interface ContinuationHostGenerationCapture {
  capturedAt: number;
  capturedChatLength: number;
  capturedAiFloorCount: number;
  generationSeq: number | null;
  instructionIndex?: number;
  instructionFingerprint?: string;
  boundaryFingerprint?: string;
}

export type ContinuationPendingEvaluationSettings = Pick<
  ContinuationSettings,
  'loopTags' | 'retryDelaySeconds' | 'minGenerationTokens' | 'generationRetryLimit'
>;

export interface ContinuationPendingHostTurn {
  identity: TurnAttemptIdentity;
  capture: ContinuationHostGenerationCapture;
  retryCount: number;
  status: 'awaiting_generation' | 'retry_ready' | 'exhausted';
  evaluationSettings?: ContinuationPendingEvaluationSettings;
}

export interface StageRevision {
  revision: number;
  createdAt: number;
  reason: ContinuationRevisionReason;
  replanInstruction: string;
  frozen: boolean;
  outline: StageOutline;
}

export interface ContinuationProgressAdjustment {
  revision: number;
  completedTurns: number;
  timelineOffset: number;
  messageIndex: number;
  reason: string;
}

export interface ContinuationStage {
  stageId: string;
  stageNumber: number;
  status: ContinuationStageStatus;
  activeRevision: number;
  revisions: StageRevision[];
  activeNodeIndex: number;
  activeTurnIndex: number;
  completedTurns: number;
  progressAdjustments?: ContinuationProgressAdjustment[];
}

export type ContinuationTimelineKind =
  | 'task_created'
  | 'outline_ready'
  | 'turn_sent'
  | 'turn_completed'
  | 'turn_retry'
  | 'stage_completed'
  | 'paused'
  | 'stopped'
  | 'failed';

export interface ContinuationTimelineEntry {
  id: string;
  at: number;
  kind: ContinuationTimelineKind;
  stageId?: string;
  revision?: number;
  nodeId?: string;
  turnId?: string;
  attemptId?: string;
  messageIndex?: number;
  messageId?: string | number;
  messageFingerprint?: string;
  errorCode?: string;
}

export interface ContinuationProgressSelection {
  stageId: string;
  messageIndex: number;
  timelineOffset: number;
}

export interface ContinuationTask {
  taskId: string;
  originInstruction: string;
  status: ContinuationTaskStatus;
  createdAt: number;
  updatedAt: number;
  runStartedAt: number | null;
  deadlineAt: number | null;
  runStageCount: number;
  stageBudgetBaseCount?: number;
  activeStageId: string | null;
  stages: ContinuationStage[];
  timeline: ContinuationTimelineEntry[];
  stopReason: ContinuationStopReason | null;
  lastError: ContinuationError | null;
  pendingHostTurn?: ContinuationPendingHostTurn | null;
  progressSelections?: ContinuationProgressSelection[];
}

export interface ContinuationEnvelope {
  schemaVersion: typeof CONTINUATION_SCHEMA_VERSION;
  settings: ContinuationSettings;
  activeTask: ContinuationTask | null;
}

export interface ContinuationWriteGuard {
  chatIdentity: string;
  taskId?: string | null;
  stageId?: string | null;
  revision?: number | null;
}

// ─── Materials and pending fixes ────────────────────────────────────────────

export interface ContinuationMaterialItem {
  module: ContinuationMaterialModuleId;
  id: string;
  title: string;
  /** Human-readable summary or serialized JSON of the entry. */
  content: string;
  /** Structured entry stored in the floor-anchored module snapshot. */
  data?: unknown;
  updatedAt?: number;
}

export interface AgentPendingFixViolation {
  path: string;
  message: string;
}

export const AGENT_PENDING_FIX_SOURCES = [
  'truncated',
  'contract_rejected',
  'protocol_failed',
  'invoke_failed',
  'transaction_rejected',
] as const;
export type AgentPendingFixSource = (typeof AGENT_PENDING_FIX_SOURCES)[number];

export interface AgentPendingFix {
  module: ContinuationWritableModuleId;
  agentName: string;
  violations: AgentPendingFixViolation[];
  attempts: number;
  firstFailedAtIndex: number;
  lastError: string;
  source: AgentPendingFixSource;
  completion: 'partial' | 'failed';
  rangeStartIndex: number;
  rangeEndIndex: number;
  acceptedKeys: string[];
  createdAt: number;
  updatedAt: number;
}

/** Display card projected from an `AgentPendingFix`. */
export interface PendingFixCard {
  module: ContinuationWritableModuleId;
  title: string;
  attempts: number;
  detail: string;
  meta: string;
}

// ─── Run / session shapes ───────────────────────────────────────────────────

export interface ContinuationPreparedTurn {
  instruction: string;
  identity: TurnAttemptIdentity;
}

export interface ContinuationSessionState {
  enabled: boolean;
  chatIdentity: string;
  taskId: string | null;
  status: ContinuationTaskStatus | null;
  stageNumber: number | null;
  completedTurns: number;
  totalTurns: number | null;
  running: boolean;
  awaitingHost: boolean;
  stopReason: ContinuationStopReason | null;
  lastError: ContinuationError | null;
  deadlineAt: number | null;
  updatedAt: number | null;
}

export type ContinuationRunAction =
  | 'create'
  | 'continue'
  | 'retry'
  | 'replan'
  | 'accept_outline'
  | 'send_message'
  | 'replace_settings'
  | 'stop';

export interface ContinuationRunRequest {
  action: ContinuationRunAction;
  originInstruction?: string;
  message?: string;
  replanInstruction?: string;
  outline?: StageOutline;
  settings?: ContinuationSettings;
  /** Expected chat identity; mutations are rejected if the active chat changed. */
  chatIdentity?: string;
  signal?: AbortSignal | null;
}

export interface ContinuationRunResult {
  ok: boolean;
  action: ContinuationRunAction;
  status?: ContinuationTaskStatus;
  stopReason?: ContinuationStopReason | null;
  error?: ContinuationError | string | null;
  envelope?: ContinuationEnvelope | null;
  task?: ContinuationTask | null;
  awaitingHost?: boolean;
  preparedTurn?: ContinuationPreparedTurn | null;
  retryHostGeneration?: boolean;
  aborted?: boolean;
  restoredText?: string;
}
