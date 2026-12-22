/**
 * Plot advancement, integrated decision recall, auto loop, and flight mode
 * contracts. Persisted field names mirror `settings.plotSettings` and chat
 * scoped config verbatim.
 */

import type { PromptSegment } from './ai';
import type { AgentWorldbookControl } from './assistant';

export const DEFAULT_PLOT_TASK_ID = 'defaultPlotTask';
export const DEFAULT_PLOT_PRESET_SENTINEL = '__ACU_DEFAULT_PRESET__';
export const BUILTIN_TIME_RECALL_PRESET_ID = 'time-recall';
export const PLOT_WORLDBOOK_ALL_SELECTED_SENTINEL = '__ALL_SELECTED__';
export const PLOT_RATE_FIELDS = ['rateMain', 'ratePersonal', 'rateErotic', 'rateCuckold', 'recallCount'] as const;
export type PlotRateField = (typeof PLOT_RATE_FIELDS)[number];

export interface PlotRulePair {
  start: string;
  end: string;
}

export type PlotWorldbookSource = 'character' | 'manual';

export interface PlotWorldbookConfig {
  source: PlotWorldbookSource;
  manualSelection: string[];
  enabledEntries: Record<string, number[]>;
}

/** Legacy prompt card kept inside plot settings / presets. */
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

export interface PlotTask {
  id: string;
  name: string;
  enabled: boolean;
  promptGroup: PromptSegment[];
  extractTags: string;
  extractInjectTags: string;
  allowEmptyTags: boolean;
  finalDirectiveTemplate: string;
  minLength: number;
  maxRetries: number;
  mergeStrategy: string;
  stage: number;
  order: number;
  description: string;
  triggerWhen: string;
  agentControl: PlotTaskAgentControl;
}

/** Persisted entry in `plotSettings.promptPresets`. */
export interface PlotPreset {
  name: string;
  promptGroup: PromptSegment[];
  prompts?: PlotPromptEntry[];
  finalSystemDirective?: string;
  /** Legacy single-prompt mirrors accepted on read and exported for old presets. */
  mainPrompt?: string;
  systemPrompt?: string;
  extractTags: string;
  extractInjectTags?: string;
  allowEmptyTags?: boolean;
  recallCount?: number;
  rateMain?: number;
  ratePersonal?: number;
  rateErotic?: number;
  rateCuckold?: number;
  contextTurnCount?: number;
  contextExtractRules: PlotRulePair[];
  contextExcludeRules: PlotRulePair[];
  minLength?: number;
  plotTasks: PlotTask[];
  plotWorldbookConfig?: PlotWorldbookConfig;
  loopSettings?: Partial<AutoLoopConfig>;
  // Legacy worldbook selection fields carried by bundled presets.
  worldbookEnabled?: boolean;
  worldbookSource?: PlotWorldbookSource;
  selectedWorldbooks?: string[];
  disabledWorldbookEntries?: string | string[];
  globalRevision?: number;
  /** Built-in Time Recall markers written into bundled preset JSON and preserved on export. */
  _acuBuiltinPresetId?: string;
  _acuBuiltinPresetVersion?: string;
}

export interface PlotSettings {
  enabled: boolean;
  pendingDisguiseEnabled: boolean;
  plotTasks: PlotTask[];
  promptPresets: PlotPreset[];
  lastUsedPresetName: string;
  globalRevision: number;
  promptGroup: PromptSegment[];
  prompts: PlotPromptEntry[];
  finalSystemDirective: string;
  extractTags: string;
  recallCount: number;
  rateMain: number;
  ratePersonal: number;
  rateErotic: number;
  rateCuckold: number;
  contextTurnCount: number;
  contextExtractRules: PlotRulePair[];
  contextExcludeRules: PlotRulePair[];
  minLength: number;
  plotWorldbookConfig: PlotWorldbookConfig;
  plotApiPreset?: string;
  agentWorldbookControl?: AgentWorldbookControl;
  loopSettings: AutoLoopConfig;
  // Legacy fields normalized on read.
  mainPrompt?: string;
  systemPrompt?: string;
  finalDirective?: string;
  contextExtractTags?: string;
  contextExcludeTags?: string;
  worldbookSource?: PlotWorldbookSource;
  selectedWorldbooks?: string[];
  worldbookEnabled?: boolean;
  disabledWorldbookEntries?: string | string[];
}

export type PlotPresetBindingSource = 'inherit' | 'ui' | 'api';

export interface PlotPresetBinding {
  presetName: string;
  source: PlotPresetBindingSource;
  isExplicit: boolean;
  updatedAt: number;
}

export interface PlotTaskResult {
  taskId: string;
  taskName: string;
  success: boolean;
  rawResponse: string;
  extractedTags: Record<string, string>;
  injectedFragments: string[];
  injectOnlyTags?: string[];
  injectOnlyFragments?: string[];
  injectOnlyTagNames?: string[];
  error: string | null;
  attempts?: number;
  stage?: number;
  order?: number;
  /** Set only when API failures exhausted retries; content failures do not stop sending. */
  apiRetriesExhausted?: boolean;
}

export type PlotExecutionErrorType =
  | 'api_retries_exhausted'
  | 'stage_failure'
  | 'all_failed'
  | 'no_tasks'
  | 'scope_changed'
  | 'worldbook_preflight_failure'
  | 'exception';

export type PlotSkipReason = 'disabled' | 'inflight' | 'send_cancelled' | 'no_match' | 'no_tasks';

export interface PlotExecutionResult {
  success: boolean;
  /** Final text injected into the user message / input box when planning succeeded. */
  finalMessage: string | null;
  skipped?: boolean;
  reason?: PlotSkipReason;
  aborted?: boolean;
  manual?: boolean;
  restoreText?: string;
  errorType?: PlotExecutionErrorType;
  errorMessage?: string;
  apiRetriesExhausted?: boolean;
  scopeChanged?: boolean;
  failedStage?: number;
  enabledTaskCount?: number;
  successCount?: number;
  failCount?: number;
  aggregatedTagNames?: string[];
  hasPartialFailure?: boolean;
  taskResults?: PlotTaskResult[];
}

/** Input for the single pre-send planning slot owned by plot or standalone decision recall. */
export interface PlotInterceptorInput {
  userInput: string;
  hasExistingUserMessage: boolean;
  existingMessageIndex?: number;
  existingPlotTarget?: unknown;
  plotHistoryBoundary?: number;
  isCurrent?: () => boolean;
  signal?: AbortSignal | null;
  reportWarning?: (message: string) => void;
}

export interface PlotInterceptorResult {
  finalMessage: string | null;
  skipped: boolean;
  aborted?: boolean;
  manual?: boolean;
  restoreText?: string;
  blocked?: boolean;
  apiRetriesExhausted?: boolean;
  /** True when the host must stop the current send instead of continuing. */
  stopSend?: boolean;
  reason?: PlotSkipReason;
  errorMessage?: string;
}

/** Persisted `plotSettings.loopSettings` (retired legacy loop fields kept for lossless load). */
export interface AutoLoopConfig {
  quickReplyContent: unknown[];
  currentPromptIndex: number;
  loopTags: string;
  loopDelay: number;
  retryDelay: number;
  loopTotalDuration: number;
  maxRetries: number;
}

export type AutoLoopStopReason =
  | 'manual'
  | 'disabled'
  | 'completed'
  | 'duration_reached'
  | 'stage_limit_reached'
  | 'retry_exhausted'
  | 'error';

export interface AutoLoopState {
  enabled: boolean;
  active: boolean;
  currentIteration: number;
  retryCount: number;
  startedAt: number | null;
  deadlineAt: number | null;
  lastRunAt: number | null;
  stopReason: AutoLoopStopReason | null;
  lastError: string | null;
}

// ─── Decision recall ────────────────────────────────────────────────────────

export type DecisionRecallEngine = 'model' | 'local';
export type DecisionRecallMode = 'standalone' | 'plot_task';
export type DecisionRecallProvider = 'custom' | 'siliconflow' | 'openrouter' | 'aihubmix';
export type DecisionRecallScoringContent = 'summary' | 'full';
export type DecisionRecallWorldbookSource = 'character' | 'manual' | 'active';

export const DECISION_RECALL_PROVIDERS = ['custom', 'siliconflow', 'openrouter', 'aihubmix'] as const;

/** Persisted `settings_ACU.decisionRecallSettings`. */
export interface DecisionRecallConfig {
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

export interface DecisionRecallWorldbookConfig {
  source: DecisionRecallWorldbookSource;
  manualSelection: string[];
  enabledEntries: Record<string, number[]>;
}

export interface DecisionRecallEndpoint {
  label: string;
  url: string;
  apiKey: string;
  model: string;
  missing: string;
  endpointError?: string;
}

/** A summary-table row eligible for recall selection. */
export interface DecisionRecallCandidate {
  rowKey: string;
  /** Position in the summary table (larger = newer); also final display order. */
  rowOrder: number;
  indexCode: string;
  timeSpan: string;
  location: string;
  summary: string;
  chronicleText: string;
  recallTags?: string;
  keyDialogue?: string;
}

export interface DecisionRecallScoredCandidate {
  row: DecisionRecallCandidate;
  score: number;
  reasons?: string[];
}

export type DecisionRecallSkipReason = 'no_rows' | 'table_unavailable' | 'no_match';

export type DecisionRecallResult =
  | { status: 'aborted' }
  | { status: 'skipped'; reason: DecisionRecallSkipReason; message: string }
  | {
      status: 'ok';
      /** Fixed recent rows plus scored picks, sorted by `rowOrder`. */
      selected: DecisionRecallCandidate[];
      fixed: DecisionRecallCandidate[];
      scored: DecisionRecallScoredCandidate[];
      candidateCount: number;
      candidateSource: 'crossfire_index' | 'all_rows' | 'local';
      batchCount: number;
      failedBatchCount: number;
      judgeRuns: number;
      failedRunCount: number;
      unscoredCount: number;
      worldbookChars: number;
      missingKey: boolean;
      missingField?: string;
      providerLabel: string;
      errors: string[];
    };

// ─── Flight mode ────────────────────────────────────────────────────────────

export const FLIGHT_MODE_BIG_SUMMARY_SHEET_KEY = 'sheet_acu_flight_big_summary';
export const FLIGHT_MODE_BIG_SUMMARY_SHEET_NAME = '大总结';
export const FLIGHT_MODE_MAX_VISIBLE_CHRONICLE_ROWS = 15;
export const FLIGHT_MODE_CHRONICLE_SHEET_NAME = '纪要表';
export const FLIGHT_MODE_BIG_SUMMARY_INJECTION_TEMPLATE = '<大总结>\n$1\n</大总结>';

export interface FlightModePlacement {
  position: string;
  depth: number;
  order: number;
}

/** Static rules applied when flight mode rewrites the effective chat template. */
export interface FlightModeConfig {
  chronicleSheetName: string;
  bigSummarySheetName: string;
  /** Placeholder key used before template commit resolves the real sheet key. */
  bigSummarySheetPlaceholderKey: string;
  maxVisibleChronicleRows: number;
  injectionTemplate: string;
  placement: FlightModePlacement;
}

export interface FlightModeArchive {
  /** Opaque snapshot of the chronicle sheet exportConfig before flight mode enabled it. */
  chronicleExportConfig?: unknown;
  templateScope?: unknown;
  templateScopeWasAbsent?: boolean;
  /** Effective template text recorded after commit; guards against silent overwrite on disable. */
  enabledTemplateStr?: string;
}

/** Persisted `chatScopedConfig.flightModeByIsolationKey[isolationKey]`. */
export interface FlightModeState {
  enabled: boolean;
  enabledAt: number;
  hiddenRowIds: string[];
  /** Real sheet key resolved after template commit; never the placeholder constant at runtime. */
  bigSummarySheetKey: string;
  archive?: FlightModeArchive;
}

export interface FlightModeEnableCheck {
  canEnable: boolean;
  visibleChronicleRowCount: number;
  reason?: 'chronicle_not_found' | 'too_many_visible_chronicle_rows';
}

export type FlightModeTransitionErrorReason =
  | 'already_enabled'
  | 'already_disabled'
  | 'chronicle_not_found'
  | 'too_many_visible_chronicle_rows'
  | 'template_unavailable'
  | 'big_summary_sheet_key_conflict'
  | 'restore_archive_missing'
  | 'template_scope_changed'
  | 'commit_failed'
  | 'big_summary_sheet_key_unresolved'
  | 'state_persist_failed'
  | 'chat_switched';

export interface FlightModeTransitionResult {
  ok: boolean;
  reason?: FlightModeTransitionErrorReason;
  visibleChronicleRowCount?: number;
  error?: string;
  blockers?: string[];
}
