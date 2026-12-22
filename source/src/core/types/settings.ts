/**
 * Complete persisted settings contract (`shujuku_v120_allSettings_v2` and
 * per-profile settings payloads). Top-level and nested property names match
 * the legacy saved JSON so existing profiles load without a migration pass.
 *
 * Global-only fields (`dataIsolationHistory`, `dataIsolationEnabled`,
 * `vectorMemoryConfig`) are projected at runtime and omitted from profile saves.
 */

import type { SheetExportConfig, TableDatabase } from './table';

export type ApiMode = 'custom';

export type CustomApiFormat =
  | 'openai_compat'
  | 'openai_responses'
  | 'claude_messages'
  | 'gemini_interactions'
  | 'gemini_generate_content';

export type ApiSendChannel = 'tavern' | 'direct';

export type ApiPromptPostProcessing =
  | ''
  | 'merge'
  | 'semi'
  | 'strict'
  | 'single'
  | 'merge_tools'
  | 'semi_tools'
  | 'strict_tools';

export type ReasoningEffort =
  | 'minimal'
  | 'low'
  | 'medium'
  | 'high'
  | 'xhigh'
  | 'max'
  | 'ultra'
  | 'false'
  | 'auto';

export type ScopeGuardTarget =
  | 'fill'
  | 'plot'
  | 'continuation'
  | 'agent'
  | 'optimize'
  | 'template'
  | 'summary'
  | 'worldbook'
  | 'tokenSavings';

export interface ExtraPromptTargets extends Record<ScopeGuardTarget, boolean> {}

export interface ExtraPromptsConfig {
  scopeGuard: ExtraPromptTargets;
  safetyReview: ExtraPromptTargets;
}

export interface ApiConfig {
  url: string;
  apiKey: string;
  model: string;
  max_tokens: number;
  /** Legacy alias normalized alongside `max_tokens`. */
  maxTokens?: number;
  temperature: number;
  bodyParams?: string;
  excludeBodyParams?: string;
  requestHeaders?: string;
  customApiFormat: CustomApiFormat;
  promptPostProcessing: ApiPromptPostProcessing;
  preserveMultipleSystem?: boolean;
  sendChannel?: ApiSendChannel;
  extraPrompts?: ExtraPromptsConfig;
  contextLimitTokens?: number;
  maxConcurrency?: number;
  streamingEnabled?: boolean;
  reasoningEffort?: ReasoningEffort;
  uniqueSessionHeaderEnabled?: boolean;
  uniqueSessionHeaderName?: string;
  /** Provider-specific passthrough fields (e.g. `top_p`) must survive normalization. */
  [key: string]: unknown;
}

export interface ApiPresetSettings {
  name: string;
  apiMode: ApiMode;
  apiConfig: ApiConfig;
  nonPrefillSupport?: boolean;
  publicServiceMode?: boolean;
  jsonFormatOutput?: boolean;
}

export interface ApiPresetBinding {
  presetName: string;
  updatedAt: number;
}

export interface PromptSegmentConfig {
  role: string;
  content: string;
  deletable: boolean;
  mainSlot?: string;
  isMain?: boolean;
  isMain2?: boolean;
  enabled?: boolean;
  pinned?: boolean;
}

export interface TagRule {
  start: string;
  end: string;
}

// ─── Worldbook / plot settings ────────────────────────────────────────────

export interface WorldbookConfig {
  source: 'character' | 'manual';
  manualSelection: string[];
  enabledEntries: Record<string, string[]>;
  injectionTarget: string;
  outlineEntryEnabled: boolean;
  zeroTkOccupyMode: boolean;
  summaryVectorIndexModeEnabled: boolean;
  summaryVectorMirrorEnabled: boolean;
  /** Legacy embedded copy; global vector config lives in `GlobalMetaRecord`. */
  vectorMemory?: VectorMemoryConfig;
}

export interface PlotWorldbookConfig {
  source: 'character' | 'manual';
  manualSelection: string[];
  enabledEntries: Record<string, string[]>;
}

export type DecisionRecallWorldbookSource = 'character' | 'manual' | 'active';

export interface DecisionRecallWorldbookConfig {
  source: DecisionRecallWorldbookSource;
  manualSelection: string[];
  enabledEntries: Record<string, number[]>;
}

export type AgentWorldbookControlMode = 'disabled' | 'passive' | 'agent';
export type AgentPlotExecutionMode = 'sequential' | 'concurrent';
export type AgentSkillMetadataPolicy = 'comment_block' | 'content_block' | 'settings_map';

export interface AgentContextSettings {
  /** Compatibility name: interpreted as recent AI layer count (1 layer = AI reply + preceding user input). */
  decisionRecentContextCharLimit: number;
  /** @deprecated Kept for persisted compatibility. */
  decisionPreviousPlotCharLimit: number;
  /** @deprecated Kept for persisted compatibility. */
  decisionWorldbookContentPreviewLimit: number;
  decisionWorldbookCandidateLimit: number;
  /** @deprecated Kept for persisted compatibility. */
  skillifyContentPreviewLimit: number;
  skillifyMaxEntries: number;
  plotWorldbookScanMessageLimit: number;
  agentAiMaxRetries: number;
  greenlightMinTkBudget: number;
  greenlightMaxTkBudget: number;
}

export interface AgentWorldbookPromptTemplates {
  agentDecisionPromptSegments: PromptSegmentConfig[];
  agentSkillifyPromptSegments: PromptSegmentConfig[];
}

export interface AgentWorldbookScope {
  source: 'character' | 'manual';
  manualSelection: string[];
}

export interface AgentWorldbookControl {
  enabled: boolean;
  mode: AgentWorldbookControlMode;
  agentPlotExecutionMode: AgentPlotExecutionMode;
  worldbookScope: AgentWorldbookScope;
  /** @deprecated Compatibility field; scope is authoritative in `worldbookScope`. */
  scopeMode: 'follow_worldbook_page_selection';
  agentApiPreset: string;
  agentSkillApiPreset: string;
  skillMetadataPolicy: AgentSkillMetadataPolicy;
  managedEntryPrefix: string;
  finalInjectionMode: 'prompt_template';
  restoreOnDisable: boolean;
  agentDecisionConcurrency: number;
  maxSkillifyConcurrency: number;
  contextSettings: AgentContextSettings;
  contextSettingsConfigured?: boolean;
  agentDecisionPromptSegments: PromptSegmentConfig[];
  agentSkillifyPromptSegments: PromptSegmentConfig[];
  maxEntriesPerChannel: {
    plot: number;
    tableFill: number;
    finalGeneration: number;
  };
}

export interface AgentWorldbookControlSnapshotEntry {
  uid: string | number;
  takeoverStatus?: 'pending' | 'applied';
  previousEnabled: boolean;
  previousKeys?: string[];
  previousType?: string;
  commentHash?: string;
}

export interface AgentWorldbookControlSnapshot {
  active: boolean;
  selectionSignature: string;
  createdAt: number;
  books: Record<string, AgentWorldbookControlSnapshotEntry[]>;
}

export interface PlotLoopSettings {
  quickReplyContent: string[];
  currentPromptIndex: number;
  loopTags: string;
  loopDelay: number;
  retryDelay: number;
  loopTotalDuration: number;
  maxRetries: number;
}

export interface PlotPromptEntry {
  id: string;
  name: string;
  role: string;
  content: string;
  deletable: boolean;
}

export interface PlotTaskAgentControl {
  enabled: boolean;
  selectable: boolean;
  defaultSelected: boolean;
  allowSequential: boolean;
  allowParallel: boolean;
  dependsOnTaskIds: string[];
  blocksTaskIds: string[];
  preferredStage?: number;
  preferredOrder?: number;
}

export interface PlotTaskSettings {
  id: string;
  name: string;
  enabled: boolean;
  promptGroup: PromptSegmentConfig[];
  extractTags: string;
  extractInjectTags: string;
  allowEmptyTags: boolean;
  finalDirectiveTemplate: string;
  minLength: number;
  maxRetries: number;
  mergeStrategy: string;
  stage: number;
  order: number;
  description?: string;
  triggerWhen?: string;
  agentControl: PlotTaskAgentControl;
  /** Runtime-only override; never persisted into presets or templates. */
  taskApiPreset?: string;
}

export interface PlotPromptPreset {
  name: string;
  prompts?: PlotPromptEntry[];
  promptGroup?: PromptSegmentConfig[];
  plotTasks?: PlotTaskSettings[];
  recallCount?: number;
  extractTags?: string;
  extractInjectTags?: string;
  minLength?: number;
  contextTurnCount?: number;
  contextExtractTags?: string;
  contextExcludeTags?: string;
  contextExtractRules?: TagRule[];
  contextExcludeRules?: TagRule[];
  finalSystemDirective?: string;
  rateMain?: number;
  ratePersonal?: number;
  rateErotic?: number;
  rateCuckold?: number;
  loopSettings?: Partial<PlotLoopSettings>;
  _acuBuiltinPresetId?: string;
  _acuBuiltinPresetVersion?: number;
}

export interface PlotSettings {
  /** Current preset display name (runtime scope mirror). */
  name?: string;
  enabled: boolean;
  pendingDisguiseEnabled: boolean;
  rateMain: number;
  ratePersonal: number;
  rateErotic: number;
  rateCuckold: number;
  minLength: number;
  contextTurnCount: number;
  contextExtractTags: string;
  contextExcludeTags: string;
  contextExtractRules?: TagRule[];
  contextExcludeRules?: TagRule[];
  worldbookEnabled: boolean;
  worldbookSource: string;
  selectedWorldbooks: string[];
  disabledWorldbookEntries: string;
  plotWorldbookConfig: PlotWorldbookConfig;
  agentWorldbookControl: AgentWorldbookControl;
  agentWorldbookControlSnapshot: AgentWorldbookControlSnapshot;
  agentPromptTemplates?: AgentWorldbookPromptTemplates;
  loopSettings: PlotLoopSettings;
  plotTasks: PlotTaskSettings[];
  promptGroup?: PromptSegmentConfig[];
  promptPresets: PlotPromptPreset[];
  prompts?: PlotPromptEntry[];
  extractTags?: string;
  extractInjectTags?: string;
  allowEmptyTags?: boolean;
  recallCount?: number;
  finalSystemDirective?: string;
  lastUsedPresetName: string;
  globalRevision: number;
}

/** @deprecated Compatibility name for the plot loop configuration. */
export type AutoLoopSettings = PlotLoopSettings;

export interface PlotPresetBinding {
  presetName: string;
  source: 'inherit' | 'ui' | 'api';
  isExplicit: boolean;
  updatedAt: number;
}

export interface FlightModeArchiveSettings {
  chronicleExportConfig?: SheetExportConfig;
  templateScope?: Partial<TemplateScopeSettings>;
  templateScopeWasAbsent?: boolean;
  enabledTemplateStr?: string;
}

export interface FlightModeSettings {
  enabled: boolean;
  enabledAt?: number;
  hiddenRowIds?: string[];
  bigSummarySheetKey?: string;
  archive?: FlightModeArchiveSettings;
}

export interface TemplateScopeSettings {
  mode: 'inherit_global' | 'chat_override' | 'preset_link';
  isolationKey: string;
  presetName: string;
  templateStr: string;
  guideData: TableDatabase | null;
  originGlobalName: string;
  originGlobalRevision: number;
  updatedAt: number;
  source: string;
}

// ─── Vector / optimization / recall / support ─────────────────────────────

export interface VectorMemoryKeywordPromptSegment {
  role: string;
  content: string;
  deletable: boolean;
}

export interface VectorMemoryConfig {
  enabled: boolean;
  summaryIndexArchiveMaxConcurrency: number;
  summaryIndexArchiveMaxInputChars: number;
  summaryIndexArchiveEmbeddingConcurrency: number;
  topK: number;
  minScore: number;
  embeddingEndpoint: string;
  embeddingApiKey: string;
  embeddingModel: string;
  rerankEndpoint: string;
  rerankApiKey: string;
  rerankModel: string;
  rerankInstruction: string;
  rerankBatchSize: number;
  vectorNamespace: string;
  hybridRetrievalEnabled: boolean;
  bm25CandidateLimit: number;
  rrfK: number;
  summaryIndexKeywordMinRows: number;
  summaryChunkSentenceCount: number;
  summaryIndexChunkChronicleBySentence?: boolean;
  recentFixedInjectCount: number;
  summaryIndexV2WriteEnabled: boolean;
  summaryIndexV2WriteScopeAllowlist: string[];
  summaryIndexRollingDeltaEnabled: boolean;
  summaryIndexRollingDeltaFoldThreshold: number;
  summaryIndexContentPackWriteEnabled: boolean;
  summaryIndexContentPackWriteScopeAllowlist: string[];
  keywordApiPreset: string;
  keywordGenerationEnabled: boolean;
  keywordContextPairCount: number;
  keywordGenerationMaxAttempts: number;
  keywordPromptGroup: VectorMemoryKeywordPromptSegment[];
  recallCandidateLimit: number;
  /** One-shot migration markers persisted alongside the config. */
  summaryIndexV2WriteForceEnableVersion?: string;
  defaultsRefreshVersion?: string;
  recallParamsForceOverrideVersion?: string;
  keywordPromptForceDefaultVersion?: string;
}

export type DecisionProvider = 'openrouter' | 'siliconflow';

export interface DecisionGateSettings {
  enabled: boolean;
  provider: DecisionProvider;
  /** OpenRouter key (legacy field name). */
  apiKey: string;
  /** OpenRouter model (legacy field name). */
  model: string;
  siliconflowApiKey: string;
  siliconflowModel: string;
  /** Percentage threshold (0–100) for the "good" probability. */
  threshold: number;
}

export interface ContentOptimizationPromptPreset {
  name: string;
  promptGroup: PromptSegmentConfig[];
}

export interface ContentOptimizationSettings {
  enabled: boolean;
  apiPreset: string;
  seamlessMode: boolean;
  autoApply: boolean;
  showDiff: boolean;
  parallelMode?: boolean;
  ignoreMvuUpdate: boolean;
  decisionGate: DecisionGateSettings;
  minLength: number;
  maxOptimizations: number;
  loopCount: number;
  retryCount: number;
  extractTags?: string;
  extractRules?: TagRule[];
  excludeTags?: string;
  excludeRules?: TagRule[];
  promptGroup: PromptSegmentConfig[];
  promptPresets?: ContentOptimizationPromptPreset[];
}

export type DecisionRecallEngine = 'model' | 'local';
export type DecisionRecallMode = 'standalone' | 'plot_task';
export type DecisionRecallProvider = 'custom' | 'siliconflow' | 'openrouter' | 'aihubmix';
export type DecisionRecallScoringContent = 'summary' | 'full';

export interface DecisionRecallSettings {
  enabled: boolean;
  engine: DecisionRecallEngine;
  localFixedCount: number;
  mode: DecisionRecallMode;
  replacePlotRecallTasks: boolean;
  provider: DecisionRecallProvider;
  customUrl: string;
  customApiKey: string;
  customModel: string;
  openrouterApiKey: string;
  openrouterModel: string;
  siliconflowApiKey: string;
  siliconflowModel: string;
  aihubmixApiKey: string;
  aihubmixModel: string;
  recallCount: number;
  contextAiFloors: number;
  batchSize: number;
  judgeRuns: number;
  concurrency: number;
  scoringContent: DecisionRecallScoringContent;
  maxRetries: number;
  directive: string;
}

export type SupportApiSource = 'preset' | 'custom';

export interface SupportCustomApiConfig {
  url: string;
  apiKey: string;
  model: string;
  customApiFormat: CustomApiFormat;
  sendChannel: ApiSendChannel;
  maxTokens: number;
  temperature: number;
}

export interface SupportAssistantSettings {
  apiSource: SupportApiSource;
  apiPresetName: string;
  customApiConfig: SupportCustomApiConfig;
  includeDiagnostics: boolean;
}

export interface TokenSavingsSettings {
  enabled: boolean;
  autoChronicle: boolean;
  concurrency: number;
  compressionPreset?: string;
  auditPreset?: string;
}

// ─── Continuation settings (global mirror + optional alias) ───────────────

export type ContinuationStageSize = 'short' | 'standard' | 'long' | 'custom';
export type ContinuationStoryArcVolumePlan = 'short' | 'medium' | 'long' | 'custom';
export type ContinuationWebSearchProvider = 'duckduckgo' | 'serper' | 'tavily' | 'searxng';
export type ContinuationApiPresetMode = 'current' | 'fixed';
export type ContinuationAgentApiPresetRole =
  | 'main'
  | 'outline'
  | 'arcArchitect'
  | 'maintainer'
  | 'mainlinePlanner'
  | 'beatPlanner'
  | 'reviewer'
  | 'finalReviewer'
  | 'webResearcher'
  | 'instructionComposer'
  | 'requirementsMaintainer';

export interface ContinuationAgentApiPresetChoice {
  mode: 'inherit' | 'current' | 'fixed';
  presetName: string;
}

export type ContinuationAgentApiPresets = Record<ContinuationAgentApiPresetRole, ContinuationAgentApiPresetChoice>;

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

export interface ContinuationRulePair {
  start: string;
  end: string;
}

export interface ContinuationPromptSegment {
  role: string;
  content: string;
  enabled?: boolean;
  deletable?: boolean;
  pinned?: boolean;
}

export type ContinuationAgentPromptKey =
  | 'main'
  | 'arcArchitect'
  | 'maintainer'
  | 'mainlinePlanner'
  | 'beatPlanner'
  | 'reviewer'
  | 'finalReviewer'
  | 'webResearcher'
  | 'instructionComposer'
  | 'requirementsMaintainer';

export type ContinuationAgentPrompts = Record<ContinuationAgentPromptKey, ContinuationPromptSegment[]>;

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
  agentReadTokenBudget: number | string;
  agentReadFallbackTokens: number;
  finalReview: ContinuationFinalReviewSettings;
  workflow: ContinuationWorkflowSettings;
  webResearch: ContinuationWebResearchSettings;
  contextExtractRules: ContinuationRulePair[];
  contextExcludeRules: ContinuationRulePair[];
  agentRunBudget: ContinuationAgentRunBudgetSettings;
  apiPresetMode: ContinuationApiPresetMode;
  fixedApiPresetName: string;
  promptCacheEnabled: boolean;
  agentApiPresets: ContinuationAgentApiPresets;
  outlinePrompt: ContinuationPromptSegment[];
  agentPrompts: ContinuationAgentPrompts;
  promptForceDefaultVersion?: string;
}

// ─── Per-character, locks, template, dev options, top-level ───────────────

export interface CharacterSettings {
  worldbookConfig: WorldbookConfig;
  decisionRecallWorldbookConfig?: DecisionRecallWorldbookConfig;
  /** Per-character extension bag preserved across loads. */
  [key: string]: unknown;
}

export interface PromptTemplateSettings {
  enabled: boolean;
  maxNestingDepth: number;
  debugMode: boolean;
}

export interface LegacyTableLockBucket {
  rows?: number[];
  cols?: number[];
  cells?: string[];
}

export interface TableLockBucketV2 {
  v: 2;
  rowIds: string[];
  colNames: string[];
  cells: [string, string][];
}

export type TableLockBucket = TableLockBucketV2 | LegacyTableLockBucket;

/** Keyed by `${chatKey}::${isolationKey}`, then by `sheetKey`. */
export type TableUpdateLocks = Record<string, Record<string, TableLockBucket>>;

/** Keyed by `${chatKey}::${isolationKey}`, then by `sheetKey`. */
export type SpecialIndexLocks = Record<string, Record<string, boolean>>;

export interface DevOptionsSettings {
  developerOptionsEnabled?: boolean;
  plotAdvanced?: boolean;
  warnLogEnabled?: boolean;
  apiReconfirm?: boolean;
}

export interface UnbirthSettings {
  /** Persisted storage selector; native mode is retired but the key is retained. */
  storageMode: 'sqlite' | 'native';

  // API presets & prompts
  apiMode: ApiMode;
  apiConfig: ApiConfig;
  apiPresets: ApiPresetSettings[];
  defaultApiPresetName: string;
  apiPresetBindingsByChat: Record<string, ApiPresetBinding>;
  tableApiPreset: string;
  plotApiPreset: string;
  tableApiPresetOverridesByName: Record<string, string>;
  plotTaskApiPresetOverridesById: Record<string, string>;
  discardUnauthorizedTableEditsEnabled: boolean;
  tableFillNativeToolsEnabled: boolean;
  streamingEnabled: boolean;
  tavernProfile?: string;
  reasoningEffort?: ReasoningEffort;
  nonPrefillSupport?: boolean;
  charCardPrompt: PromptSegmentConfig[];
  templateAssistantPromptSegments: PromptSegmentConfig[];
  tableFillPromptForceDefaultVersion: string;
  templateAssistantPromptForceDefaultVersion: string;
  userPrefillProfileForceDefaultVersion?: string;

  // Auto-fill scheduling
  autoUpdateEnabled: boolean;
  autoUpdateThreshold: number;
  autoUpdateFrequency: number;
  autoUpdateTokenThreshold: number;
  tableFillMinResponseLength: number;
  updateBatchSize: number;
  maxConcurrentGroups: number;
  standardizedTableFillEnabled: boolean;
  toastMuteEnabled: boolean;
  skipUpdateFloors: number;
  retainRecentLayers: number;
  tableMaxRetries?: number;
  manualUpdateBatchSize?: number;
  manualUpdateContextDepth?: number;
  importSplitSize: number;
  importPromptExcludeImportedWorldbookEntries: boolean;
  manualSelectedTables: string[];
  hasManualSelection?: boolean;
  importSelectedTables?: string[];
  hasImportTableSelection?: boolean;
  tableKeyOrder?: string[];
  tableUpdateLocks: TableUpdateLocks;
  specialIndexLocks: SpecialIndexLocks;

  // Context tag rules
  tableContextExtractTags: string;
  tableContextExtractRules: TagRule[];
  tableContextExcludeTags: string;
  tableContextExcludeRules: TagRule[];
  tableEditLastPairOnly: boolean;
  removeTags?: string;

  // Plot & templates
  plotSettings: PlotSettings;
  plotPresetBindings: Record<string, PlotPresetBinding>;
  plotWorldbookConfigByCharacter?: Record<string, PlotWorldbookConfig>;
  currentTemplatePresetName: string;
  tableTemplateDefaultsRefreshVersion: string;
  promptTemplateSettings: PromptTemplateSettings;

  // Vector & data features
  summaryVectorIndexModeDefault: boolean;
  zeroTkOccupyModeDefault?: boolean;
  dataIsolationCode: string;
  dataIsolationEnabled?: boolean;
  dataIsolationHistory?: string[];
  characterSettings: Record<string, CharacterSettings>;
  /** Legacy top-level worldbook config migrated into `characterSettings`. */
  worldbookConfig?: WorldbookConfig;
  knownCustomEntryNames: string[];
  deleteStartFloor: number | null;
  deleteEndFloor: number | null;
  tokenSavings: TokenSavingsSettings;
  contentOptimizationSettings: ContentOptimizationSettings;
  decisionRecallSettings: DecisionRecallSettings;
  supportAssistantSettings: SupportAssistantSettings;
  /** Runtime projection of `GlobalMetaRecord.vectorMemoryConfigGlobal`. */
  vectorMemoryConfig: VectorMemoryConfig | null;

  // Continuation / feature gates / diagnostics
  continuationGlobalSettings?: ContinuationSettings;
  continuationPageEnabled?: boolean;
  seedMigrationEnabled?: boolean;
  performanceDiagnosticsEnabled?: boolean;

  // Field aliases used by newer consumers; canonical values above remain authoritative.
  tableApiPresetOverrides?: Record<string, string>;
  batchSize?: number;
  autoLoopConfig?: AutoLoopSettings;
  decisionRecallConfig?: DecisionRecallSettings;
  flightModeConfig?: FlightModeSettings;
  vectorConfig?: VectorMemoryConfig;
  continuationSettings?: ContinuationSettings;
  agentWorldbookConfig?: AgentWorldbookControl;
  supportAssistantConfig?: SupportAssistantSettings;
  templateScope?: TemplateScopeSettings;
  devOptions?: DevOptionsSettings;
}
