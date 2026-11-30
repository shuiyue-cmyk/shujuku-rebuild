
import type { ContinuationAgentExecutionContext_ACU } from '../stage-execution-engine';
import type {
  ContinuationInternalAiRequestIdentity_ACU,
  ContinuationPromptSegment_ACU,
  ContinuationSettings_ACU,
  StageTurnFunction_ACU,
  StageTurnMainlineDelta_ACU,
  StageTurnPacing_ACU,
  StageTurnTimeAdvance_ACU,
} from '../model';

export const AGENT_MODULE_FIELD_ACU = '_qrf_continuation_agent';

export const AGENT_MODULE_SCHEMA_VERSION_V1_ACU = 1 as const;

export const AGENT_MODULE_SCHEMA_VERSION_V2_ACU = 2 as const;

export const AGENT_MODULE_SCHEMA_VERSION_ACU = 4 as const;

export const AGENT_AUTO_FIX_MAX_ATTEMPTS_ACU = 3 as const;

export const AGENT_PENDING_FIX_CAP_ACU = 128 as const;

export const AGENT_CONVERSATION_FIELD_ACU = '_qrf_continuation_agent_chat';

export const AGENT_CONVERSATION_SCHEMA_VERSION_ACU = 1 as const;

export const AGENT_CONVERSATION_SEGMENT_SCHEMA_VERSION_ACU = 2 as const;

export const AGENT_CONVERSATION_MESSAGE_KINDS_ACU = ['user', 'agent', 'tool', 'runtime', 'turn', 'handoff'] as const;
export type AgentConversationMessageKind_ACU = typeof AGENT_CONVERSATION_MESSAGE_KINDS_ACU[number];

export interface AgentConversationMessage_ACU {
  id: number;
  kind: AgentConversationMessageKind_ACU;
  text: string;
  digest: string;
  turnKey: string;
  at: number;
  readKey?: string;
}

export interface AgentConversationSnapshot_ACU {
  schemaVersion: typeof AGENT_CONVERSATION_SCHEMA_VERSION_ACU;
  nextId: number;
  updatedAt: number;
  messages: AgentConversationMessage_ACU[];
}

export interface AgentConversationCompactionMarkV1_ACU {
  schemaVersion?: undefined;
  compactedThroughId: number;
  report: string;
  at: number;
}

export interface AgentHandoffSummaryStateV2_ACU {
  currentGoal: string;
  effectiveConstraints: string[];
  decisions: string[];
  completedItems: string[];
  pendingItems: string[];
  blockers: string[];
  continuityFacts: string[];
  readKeys: string[];
  recentTurns: string[];
}

export interface AgentConversationCompactionMetricsV2_ACU {
  sourceFromId: number;
  sourceThroughId: number;
  beforeTokens: number;
  afterTokens: number;
  fixedPromptTokens: number;
  reportTokens: number;
  targetTokens: number;
  triggerTokens: number;
  droppedMessages: number;
  droppedTurns: number;
  degraded: boolean;
  degradationReason?: string;
}

export interface AgentConversationCompactionMarkV2_ACU {
  schemaVersion: 2;
  compactedThroughId: number;
  report: string;
  summaryState: AgentHandoffSummaryStateV2_ACU;
  at: number;
  metrics: AgentConversationCompactionMetricsV2_ACU;
}

export type AgentConversationCompactionMark_ACU =
  | AgentConversationCompactionMarkV1_ACU
  | AgentConversationCompactionMarkV2_ACU;

export interface AgentConversationFloorRecord_ACU {
  schemaVersion: typeof AGENT_CONVERSATION_SEGMENT_SCHEMA_VERSION_ACU;
  updatedAt: number;
  segment: AgentConversationMessage_ACU[];
  compaction?: AgentConversationCompactionMark_ACU;
}

export interface AgentConversationAppend_ACU {
  kind: AgentConversationMessageKind_ACU;
  text: string;
  digest?: string;
  turnKey?: string;
  readKey?: string;
}

export const AGENT_STORY_WINDOW_DEFAULT_ACU = 20;

export const AGENT_STORY_TAIL_FLOORS_DEFAULT_ACU = 2;

export const AGENT_READ_TOKEN_BUDGET_DEFAULT_ACU = '20%';

export const AGENT_READ_FALLBACK_TOKENS_DEFAULT_ACU = 6000;

export const AGENT_HISTORY_TOKEN_BUDGET_DEFAULT_ACU = 120000;

export const AGENT_HISTORY_EMERGENCY_FACTOR_ACU = 2;

export const AGENT_HOT_HOOK_LIMIT_ACU = 8;

export const AGENT_BLOCK_CHAR_LIMIT_ACU = 4000;

export const AGENT_HOOK_STATUSES_ACU = ['planted', 'reinforced', 'misled', 'partially_paid', 'paid', 'abandoned'] as const;
export type AgentHookStatus_ACU = typeof AGENT_HOOK_STATUSES_ACU[number];

export const AGENT_HOOK_IMPORTANCES_ACU = ['high', 'mid', 'low'] as const;
export type AgentHookImportance_ACU = typeof AGENT_HOOK_IMPORTANCES_ACU[number];

export const AGENT_REVEAL_STATUSES_ACU = ['unrevealed', 'partial', 'revealed'] as const;
export type AgentRevealStatus_ACU = typeof AGENT_REVEAL_STATUSES_ACU[number];

export interface AgentHookEntry_ACU {
  id: string;
  summary: string;
  status: AgentHookStatus_ACU;
  importance: AgentHookImportance_ACU;
  plantedIndex: number;
  updatedIndex: number;
  plannedPayoff: string;
  retired: boolean;
  retiredReason: string;
}

export interface AgentCharacterKnowledge_ACU {
  name: string;
  knows: string;
}

export interface AgentInfoGapEntry_ACU {
  id: string;
  topic: string;
  objectiveFact: string;
  readerKnown: string;
  characterKnowledge: AgentCharacterKnowledge_ACU[];
  revealStatus: AgentRevealStatus_ACU;
  revealIndex: number | null;
  retired: boolean;
  retiredReason: string;
}

export interface AgentConstraintEntry_ACU {
  id: string;
  text: string;
  reason: string;
  createdIndex: number;
}

export const AGENT_STORY_ARC_SCOPES_ACU = ['story', 'volume'] as const;
export type AgentStoryArcScope_ACU = typeof AGENT_STORY_ARC_SCOPES_ACU[number];

export const AGENT_STORY_ARC_STATUSES_ACU = ['planned', 'active', 'done'] as const;
export type AgentStoryArcStatus_ACU = typeof AGENT_STORY_ARC_STATUSES_ACU[number];

export const AGENT_VOLUME_NARRATIVE_ROLES_ACU = ['setup', 'development', 'escalation', 'turn', 'payoff', 'aftermath'] as const;
export type AgentVolumeNarrativeRole_ACU = typeof AGENT_VOLUME_NARRATIVE_ROLES_ACU[number];

export interface AgentStoryArcEntry_ACU {
  id: string;
  scope: AgentStoryArcScope_ACU;
  title: string;
  direction: string;
  escalation: string;
  withheld: string;
  status: AgentStoryArcStatus_ACU;
  stageNumbers: number[];
  completionStageNumber: number | null;
  completionState: string;
  continuationRationale: string;
  narrativeRole?: AgentVolumeNarrativeRole_ACU;
  targetStageRange?: { min: number; max: number };
  targetTimeSpan?: string;
  progressCeiling?: string;
  sustainingThreads?: string[];
  payoffTargets?: string[];
  completionRationale?: string;
  retired: boolean;
  retiredReason: string;
}

export const AGENT_CHRONOLOGY_PRECISIONS_ACU = ['exact', 'approximate', 'unknown'] as const;
export type AgentChronologyPrecision_ACU = typeof AGENT_CHRONOLOGY_PRECISIONS_ACU[number];

export interface AgentChronologyEntry_ACU {
  id: string;
  anchor: string;
  elapsed: string;
  precision: AgentChronologyPrecision_ACU;
  transition: string;
  evidenceIndexes: number[];
  updatedIndex: number;
  retired: boolean;
  retiredReason: string;
}

export interface AgentModuleRevisions_ACU {
  hooks: number;
  infoGap: number;
  constraints: number;
  storyArc: number;
  chronology: number;
  webRefs: number;
  userRequirements: number;
}

export interface AgentModuleFieldWrite_ACU {
  value?: unknown;
  unset?: boolean;
}

export type AgentModuleFieldUpserts_ACU = Partial<Record<AgentWritableModule_ACU, Record<string, Record<string, AgentModuleFieldWrite_ACU>>>>;

export const AGENT_MODULE_FIELD_STATUSES_ACU = ['complete', 'partial', 'legacy_unknown'] as const;
export type AgentModuleFieldStatus_ACU = typeof AGENT_MODULE_FIELD_STATUSES_ACU[number];

export interface AgentModuleFieldValue_ACU {
  value: unknown;
  revision: number;
  updatedAt: number;
}

export interface AgentModuleFieldRecord_ACU {
  module: AgentWritableModule_ACU;
  id: string;
  status: AgentModuleFieldStatus_ACU;
  fields: Record<string, AgentModuleFieldValue_ACU>;
  missingFields: string[];
  updatedAt: number;
}

export interface AgentModuleFieldSnapshot_ACU {
  records: Partial<Record<AgentWritableModule_ACU, Record<string, AgentModuleFieldRecord_ACU>>>;
}

export interface AgentModuleFieldMatrixEntry_ACU {
  fields: readonly string[];
  required: readonly string[];
  consistencyGroups: ReadonlyArray<readonly string[]>;
}

export const AGENT_WEB_REF_SOURCES_ACU = ['moegirl', 'wikipedia_zh', 'wikipedia_en', 'baidu', 'web'] as const;
export type AgentWebRefSource_ACU = typeof AGENT_WEB_REF_SOURCES_ACU[number];

export const AGENT_WEB_REF_STATUSES_ACU = ['ok', 'unavailable', 'blocked'] as const;
export type AgentWebRefStatus_ACU = typeof AGENT_WEB_REF_STATUSES_ACU[number];

export interface AgentWebRefEntry_ACU {
  id: string;
  title: string;
  source: AgentWebRefSource_ACU;
  url: string;
  query: string;
  tags: string[];
  brief: string;
  summary: string;
  sourceStatus: AgentWebRefStatus_ACU;
  fetchedAt: number;
  retired: boolean;
  retiredReason: string;
}

export const AGENT_MODULE_FRAME_SCHEMA_VERSION_ACU = 3 as const;

export interface AgentModuleFloorDelta_ACU {
  seq: number;
  swipeId: string;
  writes: Partial<Pick<AgentModuleSnapshot_ACU, AgentWritableModule_ACU>>;
  userRequirements?: string[];
  removedIds?: Partial<Record<AgentWritableModule_ACU, string[]>>;
  fieldUpserts?: AgentModuleFieldUpserts_ACU;
  revisions: Partial<AgentModuleRevisions_ACU>;
  pendingFixes?: AgentPendingFix_ACU[];
  materialCompletion?: AgentMaterialCompletionRecord_ACU;
  settlementBoundary?: AgentSettlementBoundary_ACU;
  settledThroughIndex?: number;
  updatedAt: number;
}

export interface AgentModuleFloorFrame_ACU {
  schemaVersion: typeof AGENT_MODULE_FRAME_SCHEMA_VERSION_ACU;
  checkpoint?: {
    swipeId: string;
    snapshot: AgentModuleSnapshot_ACU;
  };
  deltas: AgentModuleFloorDelta_ACU[];
}

export interface AgentPendingFixViolation_ACU {
  path: string;
  message: string;
}

export const AGENT_MATERIAL_COMPLETION_STATES_ACU = [
  'complete_changed',
  'complete_no_change',
  'partial',
  'failed',
  'legacy_unknown',
] as const;
export type AgentMaterialCompletionState_ACU = typeof AGENT_MATERIAL_COMPLETION_STATES_ACU[number];

export const AGENT_PENDING_FIX_SOURCES_ACU = [
  'truncated',
  'contract_rejected',
  'protocol_failed',
  'invoke_failed',
  'transaction_rejected',
] as const;
export type AgentPendingFixSource_ACU = typeof AGENT_PENDING_FIX_SOURCES_ACU[number];

export interface AgentMaterialCompletionRecord_ACU {
  state: AgentMaterialCompletionState_ACU;
  rangeStartIndex: number;
  rangeEndIndex: number;
  modules: Partial<Record<AgentWritableModule_ACU, AgentMaterialCompletionState_ACU>>;
  updatedAt: number;
}

export interface AgentPendingFix_ACU {
  module: AgentWritableModule_ACU;
  agentName: string;
  violations: AgentPendingFixViolation_ACU[];
  attempts: number;
  firstFailedAtIndex: number;
  lastError: string;
  source: AgentPendingFixSource_ACU;
  completion: 'partial' | 'failed';
  rangeStartIndex: number;
  rangeEndIndex: number;
  acceptedKeys: string[];
  createdAt: number;
  updatedAt: number;
}

export interface AgentSettlementBoundary_ACU {
  startIndex: number;
  reason: string;
  userMessageId: number;
  updatedAt: number;
  skippedPendingFixes: AgentPendingFix_ACU[];
}

export interface AgentModuleSnapshot_ACU {
  schemaVersion: typeof AGENT_MODULE_SCHEMA_VERSION_ACU;
  settledThroughIndex: number;
  settledPrefixFingerprint?: string;
  updatedAt: number;
  revisions: AgentModuleRevisions_ACU;
  hooks: AgentHookEntry_ACU[];
  infoGap: AgentInfoGapEntry_ACU[];
  constraints: AgentConstraintEntry_ACU[];
  storyArc: AgentStoryArcEntry_ACU[];
  chronology: AgentChronologyEntry_ACU[];
  webRefs: AgentWebRefEntry_ACU[];
  userRequirements: string[];
  materialCompletion: AgentMaterialCompletionRecord_ACU;
  pendingFixes: AgentPendingFix_ACU[];
  settlementBoundary?: AgentSettlementBoundary_ACU;
}

export const AGENT_WRITABLE_MODULES_ACU = ['hooks', 'infoGap', 'constraints', 'storyArc', 'chronology', 'webRefs'] as const;
export type AgentWritableModule_ACU = typeof AGENT_WRITABLE_MODULES_ACU[number];

export const AGENT_MODULE_FIELD_MATRIX_ACU: Record<AgentWritableModule_ACU, AgentModuleFieldMatrixEntry_ACU> = {
  hooks: {
    fields: ['summary', 'status', 'importance', 'plantedIndex', 'updatedIndex', 'plannedPayoff', 'retired', 'retiredReason'],
    required: ['summary', 'status', 'importance', 'plantedIndex', 'plannedPayoff'],
    consistencyGroups: [],
  },
  infoGap: {
    fields: ['topic', 'objectiveFact', 'readerKnown', 'characterKnowledge', 'revealStatus', 'revealIndex', 'retired', 'retiredReason'],
    required: ['topic', 'objectiveFact', 'readerKnown', 'characterKnowledge', 'revealStatus'],
    consistencyGroups: [['revealStatus', 'revealIndex']],
  },
  constraints: {
    fields: ['text', 'reason', 'createdIndex'],
    required: ['text'],
    consistencyGroups: [],
  },
  storyArc: {
    fields: ['scope', 'title', 'direction', 'escalation', 'withheld', 'status', 'stageNumbers', 'completionStageNumber', 'completionState', 'continuationRationale', 'narrativeRole', 'targetStageRange', 'targetTimeSpan', 'progressCeiling', 'sustainingThreads', 'payoffTargets', 'completionRationale', 'retired', 'retiredReason'],
    required: ['scope', 'title', 'direction', 'escalation', 'withheld', 'status'],
    consistencyGroups: [],
  },
  chronology: {
    fields: ['anchor', 'elapsed', 'precision', 'transition', 'evidenceIndexes', 'updatedIndex', 'retired', 'retiredReason'],
    required: ['anchor', 'elapsed', 'precision', 'transition', 'evidenceIndexes'],
    consistencyGroups: [],
  },
  webRefs: {
    fields: ['title', 'source', 'url', 'query', 'tags', 'brief', 'summary', 'sourceStatus', 'fetchedAt', 'retired', 'retiredReason'],
    required: ['title', 'brief', 'url'],
    consistencyGroups: [],
  },
};

export const AGENT_SUBAGENT_NAMES_ACU = ['arc-architect', 'hook-cognition-maintainer', 'mainline-planner', 'beat-planner', 'continuity-reviewer', 'web-researcher', 'instruction-composer', 'requirements-maintainer'] as const;
export type AgentSubagentName_ACU = typeof AGENT_SUBAGENT_NAMES_ACU[number];

export type AgentModuleWriterRole_ACU = AgentSubagentName_ACU | 'main';

export const AGENT_WEB_RESEARCHER_NAME_ACU = 'web-researcher';

export const AGENT_REQUIREMENTS_MAINTAINER_NAME_ACU = 'requirements-maintainer';

export const AGENT_INSTRUCTION_COMPOSER_NAME_ACU = 'instruction-composer';

export type AgentSubagentKind_ACU = 'arc' | 'maintain' | 'plan' | 'review' | 'research' | 'compose';

export const AGENT_FINAL_REVIEWER_NAME_ACU = 'final-reviewer';

export const AGENT_OUTLINE_AGENT_NAME_ACU = 'outline-architect';

export type AgentOutlineOpKind_ACU = 'create' | 'revise' | 'continue';

export interface AgentOutlineOpResult_ACU {
  op: AgentOutlineOpKind_ACU;
  requiresReview: boolean;
  stopped: 'stage_limit_reached' | 'duration_reached' | null;
  summary: string;
}

export interface AgentDelegation_ACU {
  agentName: string;
  prompt: string;
  reads: string[];
}

export const AGENT_SEARCH_SCOPES_ACU = ['story', 'tables', 'modules', 'outline', 'worldbook'] as const;
export type AgentSearchScope_ACU = typeof AGENT_SEARCH_SCOPES_ACU[number];

export interface AgentReadCall_ACU {
  kind: 'read';
  reads: string[];
}

export interface AgentSearchCall_ACU {
  kind: 'search';
  query: string;
  scope: AgentSearchScope_ACU[];
  isRegex: boolean;
  maxResults: number;
}

export type AgentToolCall_ACU = AgentReadCall_ACU | AgentSearchCall_ACU;

export interface AgentEncyclopediaSearchCall_ACU {
  kind: 'encyclopedia_search';
  query: string;
  sources: Exclude<AgentWebRefSource_ACU, 'web'>[];
}

export interface AgentEncyclopediaReadCall_ACU {
  kind: 'encyclopedia_read';
  source: Exclude<AgentWebRefSource_ACU, 'web'>;
  title: string;
}

export interface AgentWebSearchCall_ACU {
  kind: 'web_search';
  query: string;
}

export interface AgentWebReadCall_ACU {
  kind: 'web_read';
  url: string;
}

export type AgentWebToolCall_ACU =
  | AgentEncyclopediaSearchCall_ACU
  | AgentEncyclopediaReadCall_ACU
  | AgentWebSearchCall_ACU
  | AgentWebReadCall_ACU;

export const AGENT_WEB_TOOL_ACTIONS_ACU = ['encyclopedia_search', 'encyclopedia_read', 'web_search', 'web_read'] as const;

export interface AgentToolsAction_ACU {
  kind: 'tools';
  thought: string;
  calls: AgentToolCall_ACU[];
}

export interface AgentFinalizeAction_ACU {
  kind: 'finalize';
  thought: string;
  instruction: string;
  summary: string;
  constraints: { add: string[]; retire: string[] } | null;
}

export interface AgentDelegateAction_ACU {
  kind: 'delegate';
  thought: string;
  delegations: AgentDelegation_ACU[];
}

export interface AgentBlockAction_ACU {
  kind: 'block';
  thought: string;
  reason: string;
  unresolved: string[];
}

export interface AgentOpenRoundAction_ACU {
  kind: 'open_round';
  thought: string;
  focus: string;
  summary: string;
  dispatchWebResearcher: boolean;
}

export type AgentOutlineEditOp_ACU =
  | {
      op: 'set_turn_goal';
      turnId: string;
      goal: string;
      pacing?: StageTurnPacing_ACU;
      function?: StageTurnFunction_ACU;
      mainlineDelta?: StageTurnMainlineDelta_ACU;
      timeAdvance?: StageTurnTimeAdvance_ACU;
      timeAnchor?: string | null;
    }
  | {
      op: 'insert_turn';
      nodeId: string;
      afterTurnId: string | null;
      goal: string;
      pacing?: StageTurnPacing_ACU;
      function?: StageTurnFunction_ACU;
      mainlineDelta?: StageTurnMainlineDelta_ACU;
      timeAdvance?: StageTurnTimeAdvance_ACU;
      timeAnchor?: string | null;
    }
  | { op: 'remove_turn'; turnId: string }
  | { op: 'set_node_goal'; nodeId: string; goal: string };

export interface AgentCorrectMaterialsAction_ACU {
  kind: 'correct_materials';
  thought: string;
  reason: string;
  sql?: string;
  settlementStartIndex?: number;
  userMessageId?: number;
}

export interface AgentAdjustProgressAction_ACU {
  kind: 'adjust_progress';
  thought: string;
  reason: string;
  stageId: string;
  revision: number;
  nextTurnId?: string;
  completeStage?: boolean;
}

export interface AgentAdjustProgressReceipt_ACU {
  status: 'committed' | 'rejected';
  message: string;
  stageId?: string;
  completedTurns?: number;
}

export type AgentMainAction_ACU = AgentFinalizeAction_ACU | AgentDelegateAction_ACU | AgentBlockAction_ACU | AgentToolsAction_ACU | AgentOpenRoundAction_ACU | AgentCorrectMaterialsAction_ACU | AgentAdjustProgressAction_ACU;

export interface AgentComposerOutput_ACU {
  summary: string;
  instruction: string;
  constraints: { add: string[]; retire: string[] } | null;
}

export interface AgentRunBudget_ACU {
  maxIterations: number;
  maxDelegations: number;
  maxSameAgent: number;
  maxConcurrent: number;
  maxReads: number;
  maxExtraReads: number;
}

export const DEFAULT_AGENT_RUN_BUDGET_ACU: AgentRunBudget_ACU = {
  maxIterations: 8,
  maxDelegations: 6,
  maxSameAgent: 2,
  maxConcurrent: 3,
  maxReads: 8,
  maxExtraReads: 3,
};

export interface AgentDelegationOutcome_ACU {
  agentName: string;
  ok: boolean;
  summary: string;
  detail: string;
  rejectedReason: string;
}

export interface AgentModuleDelta_ACU {
  expectedRevisions: Partial<AgentModuleRevisions_ACU>;
  hooks: AgentHookDeltaItem_ACU[];
  hookPatches: AgentHookPatch_ACU[];
  infoGap: AgentInfoGapDeltaItem_ACU[];
  infoGapPatches: AgentInfoGapPatch_ACU[];
  storyArc: AgentStoryArcDeltaItem_ACU[];
  storyArcPatches: AgentStoryArcPatch_ACU[];
  chronology: AgentChronologyDeltaItem_ACU[];
  chronologyPatches?: AgentChronologyPatch_ACU[];
  constraintProposals: string[];
}

export interface AgentWebRefDeltaItem_ACU {
  action: 'upsert' | 'retire';
  id: string;
  pageRef: string;
  title: string;
  tags: string[];
  brief: string;
  summary: string;
  reason: string;
}

export interface AgentWebRefResolvedItem_ACU {
  action: 'upsert' | 'retire';
  id: string;
  title: string;
  source: AgentWebRefSource_ACU;
  url: string;
  query: string;
  tags: string[];
  brief: string;
  summary: string;
  sourceStatus: AgentWebRefStatus_ACU;
  reason: string;
}

export interface AgentResearcherOutput_ACU {
  summary: string;
  expectedRevision: number | undefined;
  items: AgentWebRefResolvedItem_ACU[];
  patches?: AgentWebRefResolvedPatch_ACU[];
}

export interface AgentStoryArcPatch_ACU {
  id: string;
  title?: string;
  direction?: string;
  escalation?: string;
  withheld?: string;
  status?: AgentStoryArcStatus_ACU;
  stageNumbers?: number[];
  completionStageNumber?: number | null;
  completionState?: string;
  continuationRationale?: string;
  narrativeRole?: AgentVolumeNarrativeRole_ACU;
  targetStageRange?: { min: number; max: number };
  targetTimeSpan?: string;
  progressCeiling?: string;
  sustainingThreads?: string[];
  payoffTargets?: string[];
  completionRationale?: string;
}

export interface AgentStoryArcDeltaItem_ACU {
  action: 'upsert' | 'retire';
  id: string;
  scope: AgentStoryArcScope_ACU;
  title: string;
  direction: string;
  escalation: string;
  withheld: string;
  status: AgentStoryArcStatus_ACU;
  statusProvided?: boolean;
  stageNumbers: number[];
  completionStageNumber: number | null;
  completionState: string;
  continuationRationale: string;
  narrativeRole?: AgentVolumeNarrativeRole_ACU;
  targetStageRange?: { min: number; max: number };
  targetTimeSpan?: string;
  progressCeiling?: string;
  sustainingThreads?: string[];
  payoffTargets?: string[];
  completionRationale?: string;
  reason: string;
}

export interface AgentHookPatch_ACU {
  id: string;
  summary?: string;
  status?: AgentHookStatus_ACU;
  importance?: AgentHookImportance_ACU;
  plannedPayoff?: string;
}

export interface AgentInfoGapPatch_ACU {
  id: string;
  topic?: string;
  objectiveFact?: string;
  readerKnown?: string;
  characterKnowledge?: AgentCharacterKnowledge_ACU[];
  revealStatus?: AgentRevealStatus_ACU;
  revealIndex?: number | null;
}

export interface AgentHookDeltaItem_ACU {
  action: 'upsert' | 'retire';
  id: string;
  summary: string;
  status: AgentHookStatus_ACU;
  importance: AgentHookImportance_ACU;
  plantedIndex: number;
  plannedPayoff: string;
  reason: string;
}

export interface AgentInfoGapDeltaItem_ACU {
  action: 'upsert' | 'retire';
  id: string;
  topic: string;
  objectiveFact: string;
  readerKnown: string;
  characterKnowledge: AgentCharacterKnowledge_ACU[];
  revealStatus: AgentRevealStatus_ACU;
  revealIndex: number | null;
  reason: string;
}

export interface AgentChronologyDeltaItem_ACU {
  action: 'upsert' | 'retire';
  id: string;
  anchor: string;
  elapsed: string;
  precision: AgentChronologyPrecision_ACU;
  transition: string;
  evidenceIndexes: number[];
  reason: string;
}

export interface AgentChronologyPatch_ACU {
  id: string;
  anchor?: string;
  elapsed?: string;
  precision?: AgentChronologyPrecision_ACU;
  transition?: string;
  evidenceIndexes?: number[];
}

export interface AgentWebRefPatch_ACU {
  id: string;
  pageRef?: string;
  title?: string;
  tags?: string[];
  brief?: string;
  summary?: string;
}

export interface AgentWebRefResolvedPatch_ACU {
  id: string;
  title?: string;
  source?: AgentWebRefSource_ACU;
  url?: string;
  query?: string;
  tags?: string[];
  brief?: string;
  summary?: string;
  sourceStatus?: AgentWebRefStatus_ACU;
}

export interface AgentMaintainerOutput_ACU {
  summary: string;
  delta: AgentModuleDelta_ACU;
}

export interface AgentPlannerOutput_ACU {
  summary: string;
  recommendation: string;
  mustPreserve: string[];
  risks: string[];
}

export const AGENT_REVIEW_VERDICTS_ACU = ['pass', 'revise', 'block'] as const;
export type AgentReviewVerdict_ACU = typeof AGENT_REVIEW_VERDICTS_ACU[number];

export interface AgentReviewerOutput_ACU {
  verdict: AgentReviewVerdict_ACU;
  reason: string;
  fixes: string[];
}

export interface AgentFinalReviewerOutput_ACU {
  verdict: AgentReviewVerdict_ACU;
  summary: string;
  emotionFindings: string[];
  worldFindings: string[];
  logicFindings: string[];
  requiredFixes: string[];
  preserve: string[];
}

export interface ContinuationAgentTurnPlanResult_ACU {
  instruction: string;
  attempts: number;
  apiPreset: { presetName: string; source: 'current' | 'fixed'; reason: 'fixed_preset' | 'current_configuration' };
}

export interface ContinuationAgentTurnPlanRequest_ACU {
  settings: ContinuationSettings_ACU;
  readContext: () => ContinuationAgentExecutionContext_ACU;
  createInternalRequestIdentity: (attempt: number) => ContinuationInternalAiRequestIdentity_ACU & { source: 'turn_instruction' };
  isInternalRequestCurrent: (identity: ContinuationInternalAiRequestIdentity_ACU) => boolean;
  applyOutline?: (instruction: string) => Promise<AgentOutlineOpResult_ACU>;
  adjustProgress?: (action: AgentAdjustProgressAction_ACU) => Promise<AgentAdjustProgressReceipt_ACU>;
  signal?: AbortSignal | null;
}

export function isAgentSubagentName_ACU(value: unknown): value is AgentSubagentName_ACU {
  return typeof value === 'string' && (AGENT_SUBAGENT_NAMES_ACU as readonly string[]).includes(value);
}

export function isAgentWritableModule_ACU(value: unknown): value is AgentWritableModule_ACU {
  return typeof value === 'string' && (AGENT_WRITABLE_MODULES_ACU as readonly string[]).includes(value);
}

export function cloneAgentPromptSegments_ACU(segments: readonly ContinuationPromptSegment_ACU[]): ContinuationPromptSegment_ACU[] {
  return segments.map(segment => ({ ...segment }));
}
