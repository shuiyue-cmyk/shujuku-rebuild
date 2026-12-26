/**
 * domain/m5-contracts.ts — Cross-domain contracts for Vector/Crossfire,
 * Content Optimization & Token Savings, Smart Continuation, and Assistants
 * (Template Assistant, Support Assistant, Visualizer).
 *
 * Pure types and constants only. Zero runtime side effects or legacy imports.
 */

import type { Disposable } from '../core/contracts';
import type { TableCatalog, TableCellValue, TableSheet } from '../core/table-model';
import type { UdbV3VectorMirrorRef, UdbV3VectorPackRef } from '../infra/persistence/types';

// ─── Vector / Crossfire Contracts ───────────────────────────────────────────

export interface VectorEmbeddingIdentity {
  readonly endpointFingerprint: string;
  readonly model: string;
  readonly dimension: number;
  readonly sourceTextVersion: number;
}

export interface VectorMemoryConfig {
  readonly enabled: boolean;
  readonly autoRetrieve: boolean;
  readonly embeddingEndpoint: string;
  readonly embeddingApiKey: string;
  readonly embeddingModel: string;
  readonly rerankEnabled: boolean;
  readonly rerankEndpoint: string;
  readonly rerankApiKey: string;
  readonly rerankModel: string;
  readonly rerankBatchSize: number;
  readonly topK: number;
  readonly minScore: number;
  readonly lexicalWeight: number;
  readonly vectorWeight: number;
  readonly batchSize: number;
  readonly rerankInstruction?: string;
  readonly hybridRetrievalEnabled?: boolean;
  readonly recentFixedInjectCount?: number;
  readonly summaryIndexKeywordMinRows?: number;
  readonly recallCandidateLimit?: number;
  readonly vectorNamespace?: string;
}

export interface VectorChunkRecord {
  readonly chunkId: string;
  readonly rowKey: string;
  readonly rowOrder: number;
  readonly text: string;
  readonly vector: Float32Array;
  readonly textHash: string;
}

export interface VectorSearchHit {
  readonly rowKey: string;
  readonly text: string;
  readonly score: number;
  readonly vectorScore: number;
  readonly lexicalScore: number;
  readonly rerankScore?: number;
}

export interface VectorSyncResult {
  readonly ok: boolean;
  readonly pausedByRecall?: boolean;
  readonly indexedRows: number;
  readonly skippedRows: number;
  readonly removedRows: number;
  readonly mirrorRef: UdbV3VectorMirrorRef | null;
  readonly error?: string;
}

export interface VectorSearchResult {
  readonly ok: boolean;
  readonly pausedByRecall?: boolean;
  readonly hits: readonly VectorSearchHit[];
  readonly durationMs: number;
  readonly error?: string;
}

export interface IExternalVectorFileStore {
  writeJson(path: string, data: unknown): Promise<{ ok: boolean; byteLength: number; error?: string }>;
  readJson<T = unknown>(path: string): Promise<T | null>;
  deleteFile(path: string): Promise<boolean>;
}

export interface IVectorDomain extends Disposable {
  getConfig(): VectorMemoryConfig;
  syncChronicleIndex(options: {
    chatId: string;
    isolationKey: string;
    catalog: TableCatalog;
    forceRebuild?: boolean;
    signal?: AbortSignal;
  }): Promise<VectorSyncResult>;
  search(options: {
    chatId: string;
    isolationKey: string;
    query: string;
    topK?: number;
    signal?: AbortSignal;
  }): Promise<VectorSearchResult>;
  getPackRefs(chatId: string, isolationKey: string): readonly UdbV3VectorPackRef[];
  clearScopeCache(chatId: string, isolationKey: string): void;
  deleteScopeIndex?(chatId: string, isolationKey: string): Promise<boolean>;
}

// ─── Content Optimization & Token Savings Contracts ─────────────────────────

export type DecisionGateProvider = 'custom' | 'openrouter' | 'siliconflow' | 'aihubmix' | 'default_preset';

export interface DecisionGateSettings {
  readonly enabled: boolean;
  readonly provider: DecisionGateProvider;
  readonly endpoint: string;
  readonly apiKey: string;
  readonly model: string;
  readonly timeoutMs: number;
  readonly directive: string;
  readonly threshold?: number;
  readonly siliconflowModel?: string;
}

export interface DecisionGateOutcome {
  readonly shouldOptimize: boolean;
  readonly reason: string;
  readonly skipped: boolean;
  readonly durationMs: number;
}

export interface ContentOptimizationSettings {
  readonly enabled: boolean;
  readonly autoApply: boolean;
  readonly parallelCount: number;
  readonly parallelMode?: boolean;
  readonly seamlessMode?: boolean;
  readonly showDiff?: boolean;
  readonly ignoreMvuUpdate?: boolean;
  readonly maxOptimizations?: number;
  readonly loopCount?: number;
  readonly retryCount?: number;
  readonly extractTags?: string;
  readonly excludeTags?: string;
  readonly extractRules?: string;
  readonly excludeRules?: string;
  readonly promptGroup?: readonly { readonly role: 'system' | 'user' | 'assistant'; readonly content: string }[];
  readonly minContentLength: number;
  readonly presetId?: string;
  readonly systemPrompt: string;
  readonly userPromptTemplate: string;
  readonly decisionGate: DecisionGateSettings;
}

export interface ContentOptimizationCandidate {
  readonly index: number;
  readonly content: string;
  readonly model: string;
  readonly durationMs: number;
}

export interface ContentOptimizationResult {
  readonly status: 'ok' | 'skipped_by_gate' | 'disabled' | 'aborted' | 'error';
  readonly originalContent: string;
  readonly candidates: readonly ContentOptimizationCandidate[];
  readonly selectedContent: string | null;
  readonly gateOutcome?: DecisionGateOutcome;
  readonly error?: string;
}

export interface TokenSavingsSettings {
  readonly enabled: boolean;
  readonly autoChronicle: boolean;
  readonly concurrency: number;
  readonly compressionPreset: string;
  readonly auditPreset: string;
}

export interface ChronicleCompressionBatchResult {
  readonly status: 'ok' | 'aborted' | 'disabled' | 'error';
  readonly compressedCount: number;
  readonly auditedCount: number;
  readonly savedChars: number;
  readonly outputs: readonly { readonly rowId: string; readonly compressedText: string; readonly auditPassed: boolean }[];
  readonly error?: string;
}

export interface IOptimizationDomain extends Disposable {
  getOptimizationSettings(): ContentOptimizationSettings;
  getTokenSavingsSettings(): TokenSavingsSettings;
  optimizeContent(request: {
    messageId: string;
    content: string;
    recentContext?: string;
    bypassGate?: boolean;
    signal?: AbortSignal;
  }): Promise<ContentOptimizationResult>;
  getCachedOriginal(messageId: string): string | null;
  restoreCachedOriginal(messageId: string): string | null;
  compressChronicleEntries(request: {
    entries: readonly { readonly rowId: string; readonly text: string }[];
    signal?: AbortSignal;
  }): Promise<ChronicleCompressionBatchResult>;
  stopAutoCompression(): void;
  cancelContentOptimization?(reason?: string): void;
}

// ─── Smart Continuation Contracts ───────────────────────────────────────────

export type ContinuationStageSize = 'short' | 'standard' | 'long' | 'custom';
export type ContinuationTaskStatus =
  | 'drafting'
  | 'awaiting_outline_review'
  | 'paused'
  | 'running'
  | 'stopping_after_inflight'
  | 'completed'
  | 'abandoned'
  | 'failed';
export type ContinuationStageStatus = 'planning' | 'awaiting_review' | 'running' | 'completed' | 'abandoned' | 'failed';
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

export const RESUMABLE_CONTINUATION_STOP_REASONS: ReadonlySet<ContinuationStopReason> = new Set([
  'manual',
  'state_invalid',
  'host_input_unavailable',
  'generation_retry_exhausted',
]);

/** V39 stage rhythm (upstream `d681465c` `stage_tempo` values). */
export type ContinuationStageTempo = 'buildup' | 'mixed' | 'surge' | 'aftermath';
/** V39 stage structural role (upstream `stage_role` values). */
export type ContinuationStageRole = 'setup' | 'development' | 'escalation' | 'turn' | 'payoff' | 'aftermath';
/** V39 per-turn pacing values. */
export type ContinuationTurnPacing = 'setup' | 'pressure' | 'turn' | 'cooldown';
/** V39 per-turn narrative-function values. */
export type ContinuationTurnFunction =
  | 'daily_bond' | 'daily_world' | 'recovery' | 'preparation' | 'training'
  | 'economy' | 'side_thread' | 'conflict' | 'reveal' | 'payoff' | 'transition';
/** V39 per-turn mainline-delta values. */
export type ContinuationTurnMainlineDelta = 'hold' | 'micro' | 'step' | 'milestone';
/** V39 per-turn story-time advance values. */
export type ContinuationTurnTimeAdvance = 'continuous' | 'same_day' | 'overnight' | 'days' | 'weeks' | 'months' | 'years';

/**
 * One planned turn with its V39 4D attributes. Alias fields (`mainline`,
 * `time`, `anchor`) mirror the XML/JSON attribute names and are kept in sync
 * with their canonical counterparts whenever the source carried them.
 */
export interface StageOutlineTurn {
  readonly goal: string;
  readonly pacing?: ContinuationTurnPacing;
  readonly function?: ContinuationTurnFunction;
  readonly mainlineDelta?: ContinuationTurnMainlineDelta;
  /** Alias of `mainlineDelta` (attribute name `mainline`). */
  readonly mainline?: ContinuationTurnMainlineDelta;
  readonly timeAdvance?: ContinuationTurnTimeAdvance;
  /** Alias of `timeAdvance` (attribute name `time`). */
  readonly time?: ContinuationTurnTimeAdvance;
  readonly timeAnchor?: string;
  /** Alias of `timeAnchor` (attribute name `anchor`). */
  readonly anchor?: string;
  /** 0-based node index when the turn came from a `<node>` / JSON node. */
  readonly nodeIndex?: number;
  /** Unrecognized enum spellings preserved for diagnostics (never a valid enum value). */
  readonly rawInvalid?: Readonly<Partial<Record<'pacing' | 'function' | 'mainlineDelta' | 'timeAdvance', string>>>;
}

export interface StageOutlineNode {
  readonly title: string;
  readonly goal: string;
  readonly turns: readonly StageOutlineTurn[];
}

/** Stage-level enum spellings that failed normalization (`stage_tempo` / `stage_role`). */
export interface StageOutlineRawInvalid {
  readonly tempo?: string;
  readonly role?: string;
}

/**
 * Stage outline. The V39 rich fields (`tempo`, `role`, `timeSpanGoal`,
 * `turns`, `nodes`) are optional for backward compatibility with legacy
 * `beats`-only outlines, but when present they MUST survive clone, sanitize
 * and persistence round-trips (master `d681465c` outline-schema semantics).
 */
export interface StageOutline {
  readonly stageIndex: number;
  readonly title: string;
  readonly goal: string;
  readonly beats: readonly string[];
  readonly targetTurns: number;
  readonly status: ContinuationStageStatus;
  readonly tempo?: ContinuationStageTempo;
  /** Alias of `tempo` (XML tag name `stage_tempo`). */
  readonly stageTempo?: ContinuationStageTempo;
  readonly role?: ContinuationStageRole;
  /** Alias of `role` (XML tag name `stage_role`). */
  readonly stageRole?: ContinuationStageRole;
  readonly timeSpanGoal?: string;
  /** Flat per-turn beats aligned with `beats` (same order, plus 4D attributes). */
  readonly turns?: readonly StageOutlineTurn[];
  readonly nodes?: readonly StageOutlineNode[];
  readonly rawInvalid?: StageOutlineRawInvalid;
}

/** Floor-anchor diagnostics for continuation materials (real chat floor indices). */
export interface ContinuationMaterialsDiagnostics {
  readonly chatId: string | null;
  /** Real AI floor index materials are settled through (-1 = nothing settled). */
  readonly settledThroughIndex: number;
  /** Floor carrying the material anchor frame (mirrors the settled waterline). */
  readonly anchorFloorIndex: number;
  /** Last AI floor index currently present in the chat (-1 = none). */
  readonly lastAiFloorIndex: number;
  readonly floorCount: number;
}

export interface ContinuationMaterial {
  readonly id: string;
  readonly moduleKey: string;
  readonly title: string;
  readonly content: string;
  readonly updatedAt: number;
}

export interface ContinuationSessionState {
  readonly sessionId: string;
  readonly chatId: string | null;
  readonly status: ContinuationTaskStatus;
  readonly stopReason?: ContinuationStopReason;
  readonly currentStageIndex: number;
  readonly currentTurnInStage: number;
  readonly totalTurnsCompleted: number;
  readonly maxStages: number;
  readonly maxDurationMs: number;
  readonly startedAt: number | null;
  readonly outlines: readonly StageOutline[];
  readonly turnLogs: readonly {
    readonly turnIndex: number;
    readonly stageIndex: number;
    readonly instruction: string;
    readonly generatedSummary?: string;
    readonly timestamp: number;
  }[];
  readonly lastError?: string;
}

export interface IContinuationDomain extends Disposable {
  getSession(sessionId: string): ContinuationSessionState | null;
  listSessions(): readonly ContinuationSessionState[];
  createSession(options: {
    chatId?: string | null;
    maxStages?: number;
    maxDurationMs?: number;
    seedOutlines?: readonly StageOutline[];
  }): ContinuationSessionState;
  upsertMaterial(material: ContinuationMaterial): void;
  listMaterials(): readonly ContinuationMaterial[];
  planStageOutline(sessionId: string, prompt: string, signal?: AbortSignal): Promise<StageOutline>;
  approveOutline(sessionId: string): ContinuationSessionState;
  startOrResume(
    sessionId: string,
    turnExecutor: (instruction: string, signal: AbortSignal) => Promise<{ ok: boolean; output?: string; error?: string }>,
    signal?: AbortSignal,
  ): Promise<ContinuationSessionState>;
  pause(sessionId: string): ContinuationSessionState | null;
  stopAfterInflight(sessionId: string): ContinuationSessionState | null;
  canResume(sessionId: string): boolean;
}

// ─── Assistants & Visualizer Contracts ──────────────────────────────────────

export interface TemplateChangeOperation {
  readonly kind: 'add_sheet' | 'drop_sheet' | 'rename_sheet' | 'add_column' | 'drop_column' | 'rename_column' | 'update_ddl';
  readonly sheetKey: string;
  readonly sheetName?: string;
  readonly columnName?: string;
  readonly newColumnName?: string;
  readonly ddl?: string;
  readonly headers?: readonly TableCellValue[];
}

export interface TemplateProposalCompileResult {
  readonly valid: boolean;
  readonly operations: readonly TemplateChangeOperation[];
  readonly previewCatalog: TableCatalog | null;
  readonly errors: readonly string[];
  readonly warnings: readonly string[];
}

export type SupportApiSource = 'preset' | 'custom';
export type SupportCustomApiFormat =
  | 'openai_compat'
  | 'openai_responses'
  | 'claude_messages'
  | 'gemini_interactions'
  | 'gemini_generate_content';

export interface SupportAssistantSettings {
  readonly apiSource: SupportApiSource;
  readonly apiPresetName: string;
  readonly customApiConfig: {
    readonly url: string;
    readonly apiKey: string;
    readonly model: string;
    readonly customApiFormat: SupportCustomApiFormat;
    readonly sendChannel?: 'tavern' | 'direct';
    readonly maxTokens: number;
    readonly temperature: number;
  };
  readonly includeDiagnostics: boolean;
}

export interface SupportKbTopicMeta {
  readonly id: string;
  readonly title: string;
  readonly category: 'core' | 'features' | 'tools';
  readonly keywords: readonly string[];
  readonly summary: string;
}

export interface SupportKbArticle extends SupportKbTopicMeta {
  readonly content: string;
}

export interface SupportChatTurnResult {
  readonly ok: boolean;
  readonly reply: string;
  readonly consultedTopics: readonly string[];
  readonly diagnosticsAttached: boolean;
  readonly error?: string;
}

export interface VisualizerSheetMutationResult {
  readonly ok: boolean;
  readonly revision: number;
  readonly sheet?: TableSheet;
  readonly error?: string;
}

export interface ITemplateAssistantDomain extends Disposable {
  compileProposal(catalog: TableCatalog, operations: readonly TemplateChangeOperation[]): TemplateProposalCompileResult;
  proposeChangesFromAi(catalog: TableCatalog, userRequest: string, signal?: AbortSignal): Promise<TemplateProposalCompileResult>;
  applyCompiledProposal(result: TemplateProposalCompileResult): Promise<{ ok: boolean; error?: string }>;
}

export interface ISupportAssistantDomain extends Disposable {
  getSettings(): SupportAssistantSettings;
  listKnowledgeTopics(): readonly SupportKbTopicMeta[];
  getKnowledgeArticle(topicId: string): SupportKbArticle | null;
  ask(request: {
    question: string;
    history?: readonly { readonly role: 'user' | 'assistant'; readonly content: string }[];
    diagnosticsProvider?: () => Record<string, unknown>;
    signal?: AbortSignal;
  }): Promise<SupportChatTurnResult>;
}

export interface IVisualizerDomain extends Disposable {
  getSourceRevision(): number;
  bumpRevision(): number;
  getCatalog(): TableCatalog | null;
  updateCell(sheetKey: string, rowId: string, colIndex: number, value: TableCellValue): Promise<VisualizerSheetMutationResult>;
  addRow(sheetKey: string, values?: readonly TableCellValue[]): Promise<VisualizerSheetMutationResult>;
  deleteRow(sheetKey: string, rowId: string): Promise<VisualizerSheetMutationResult>;
  addColumn(sheetKey: string, columnName: string, defaultValue?: TableCellValue): Promise<VisualizerSheetMutationResult>;
  renameColumn(sheetKey: string, colIndex: number, newName: string): Promise<VisualizerSheetMutationResult>;
  dropColumn(sheetKey: string, colIndex: number): Promise<VisualizerSheetMutationResult>;
  reorderSheets(orderedSheetKeys: readonly string[]): Promise<VisualizerSheetMutationResult>;
  exportSheetJson(sheetKey: string): string | null;
}
