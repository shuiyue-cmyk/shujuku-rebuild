/**
 * domain/m4-contracts.ts — Cross-domain contracts for Worldbook/Agent-Skill,
 * Chronicle Recall (local & decision model), and Plot Progression domains.
 *
 * Pure types and constants only. Zero runtime side effects or legacy imports.
 */

import type { Disposable, WorldbookEntryRecord } from '../core/contracts';
import type { TableCatalog } from '../core/table-model';

// ─── Worldbook & Agent/Skill Contracts ──────────────────────────────────────

export type WorldbookSourceMode = 'chat' | 'character' | 'manual';

export interface WorldbookReadConfig {
  readonly sourceMode: WorldbookSourceMode;
  readonly manualBookNames: readonly string[];
  readonly includeConstantEntries: boolean;
  readonly includeKeywordEntries: boolean;
  readonly excludeDatabaseGenerated: boolean;
  readonly maxTotalChars?: number;
  readonly enabledEntriesByBook?: Readonly<Record<string, readonly (number | string)[]>>;
  readonly excludeOutlineAndSummaryIndex?: boolean;
}

export interface CollectedWorldbookEntry {
  readonly bookName: string;
  readonly entry: WorldbookEntryRecord;
  readonly displayLabel: string;
  readonly matchedBy: 'constant' | 'keyword' | 'agent_skill';
}

export interface WorldbookSyncResult {
  readonly ok: boolean;
  readonly targetBook: string;
  readonly created: number;
  readonly updated: number;
  readonly deleted: number;
  readonly skippedReason?: string;
}

export type AgentWorldbookControlMode = 'disabled' | 'agent';

export interface AgentSkillMeta {
  readonly version: 1;
  readonly skillName: string;
  readonly summary: string;
  readonly triggers: readonly string[];
  readonly updatedAt: number;
  readonly updatedBy: 'manual' | 'ai' | 'import';
}

export interface AgentTakeoverMeta {
  readonly version: 1;
  readonly kind: 'agent_worldbook_takeover';
  readonly originalEnabled: boolean;
  readonly originalConstant: boolean;
  readonly originalKeys: readonly string[];
  readonly takenOverAt: number;
}

export interface AgentTakeoverResult {
  readonly ok: boolean;
  readonly updated: number;
  readonly skipped: number;
  readonly failed: number;
  readonly errors: readonly string[];
}

export interface AgentDecisionRequest {
  readonly userInput: string;
  readonly recentContext?: string;
  readonly bookNames?: readonly string[];
  readonly signal?: AbortSignal;
}

export interface AgentDecisionResult {
  readonly ok: boolean;
  readonly selectedEntries: readonly CollectedWorldbookEntry[];
  readonly greenlightGranted: boolean;
  readonly reasoning?: string;
  readonly error?: string;
}

export interface IWorldbookDomain extends Disposable {
  resolveTargetBooks(config: WorldbookReadConfig): Promise<string[]>;
  collectWorldbookContext(config: WorldbookReadConfig, matchText?: string): Promise<{
    entries: readonly CollectedWorldbookEntry[];
    formattedText: string;
  }>;
  syncCatalogToWorldbook(
    catalog: TableCatalog,
    targetBook: string,
    options?: { isolationKey?: string; suppressInGreeting?: boolean },
  ): Promise<WorldbookSyncResult>;
  deleteAllGeneratedEntries(targetBook: string, isolationKey?: string): Promise<number>;
  getAgentControlMode(): AgentWorldbookControlMode;
  setAgentControlMode(
    mode: AgentWorldbookControlMode,
    options?: { bookNames?: readonly string[]; runTakeover?: boolean; restoreOnDisable?: boolean },
  ): Promise<AgentTakeoverResult>;
  saveSkillMeta(bookName: string, uid: number | string, meta: AgentSkillMeta): Promise<boolean>;
  deleteSkillMeta(bookName: string, uid: number | string): Promise<boolean>;
  skillifyEntries(
    bookName: string,
    uids?: readonly (number | string)[],
    signal?: AbortSignal,
  ): Promise<{ updated: number; failed: number; errors: readonly string[] }>;
  evaluateAgentDecision(request: AgentDecisionRequest): Promise<AgentDecisionResult>;
  setOutlineEntryEnabled?(enabled: boolean): Promise<boolean>;
  resolveInjectionTarget?(rawTarget?: string): Promise<string | null>;
}

// ─── Chronicle Recall Contracts ─────────────────────────────────────────────

export type RecallEngineType = 'local' | 'model';
export type RecallMode = 'standalone' | 'plot_replace';
export type RecallProvider = 'custom' | 'openrouter' | 'siliconflow' | 'aihubmix' | 'default_preset';

export interface ChronicleRecallSettings {
  readonly enabled: boolean;
  readonly engine: RecallEngineType;
  readonly mode: RecallMode;
  readonly replacePlotRecallTasks: boolean;
  readonly localFixedCount: number;
  readonly maxRecallCount: number;
  readonly contextAiFloors: number;
  readonly provider: RecallProvider;
  readonly batchSize: number;
  readonly concurrency: number;
  readonly judgeRuns: number;
  readonly maxRetries: number;
  readonly customDirective: string;
  readonly presetId?: string;
  readonly scoringContent?: 'full' | 'summary';
  readonly endpoint?: string;
  readonly apiKey?: string;
  readonly model?: string;
}

export interface ChronicleRecallRow {
  readonly rowIndex: number;
  readonly rowId: string;
  readonly indexCode: string;
  readonly summary: string;
  readonly chronicle: string;
  readonly dialogue: string;
  readonly recallTags: string;
  readonly timeSpan: string;
  readonly location: string;
}

export interface RecallHit {
  readonly row: ChronicleRecallRow;
  readonly score: number;
  readonly pinned: boolean;
  readonly reasons: readonly string[];
}

export type RecallRunStatus = 'ok' | 'empty' | 'disabled' | 'aborted' | 'error';

export interface RecallRunResult {
  readonly status: RecallRunStatus;
  readonly engine: RecallEngineType;
  readonly selected: readonly RecallHit[];
  readonly codes: readonly string[];
  readonly formattedBlock: string;
  readonly durationMs: number;
  readonly error?: string;
}

export interface PlotTaskLike {
  readonly id?: string;
  readonly name?: string;
  readonly enabled?: boolean;
  readonly stage?: number;
  readonly order?: number;
  readonly extractTags?: string;
  readonly extractInjectTags?: string;
  readonly allowEmptyTags?: boolean;
  readonly prompt?: string;
  readonly presetId?: string;
  readonly [key: string]: unknown;
}

export type RecallPlotTaskOutcome =
  | { readonly kind: 'aborted' }
  | { readonly kind: 'done'; readonly rawResponse: string; readonly result: RecallRunResult };

export interface IRecallDomain extends Disposable {
  getSettings(): ChronicleRecallSettings;
  isStandaloneActive(): boolean;
  isReplacingPlotTasks(): boolean;
  shouldPauseVectorAutoRecall(): boolean;
  canReplacePlotTask(task: PlotTaskLike | null | undefined): boolean;
  runRecall(options: {
    userInput: string;
    recentMessages?: readonly string[];
    catalog?: TableCatalog | null;
    settingsOverride?: Partial<ChronicleRecallSettings>;
    signal?: AbortSignal;
    dryRun?: boolean;
  }): Promise<RecallRunResult>;
  runForPlotTask(
    task: PlotTaskLike,
    options: {
      userInput: string;
      recentMessages?: readonly string[];
      catalog?: TableCatalog | null;
      signal?: AbortSignal;
    },
  ): Promise<RecallPlotTaskOutcome>;
}

// ─── Plot Progression Contracts ─────────────────────────────────────────────

export interface PlotPromptSegment {
  readonly role: 'system' | 'user' | 'assistant';
  readonly content: string;
}

export interface PlotTaskConfig {
  readonly id: string;
  readonly name: string;
  readonly enabled: boolean;
  readonly stage: number;
  readonly order: number;
  readonly prompt: string;
  readonly systemPrompt?: string;
  readonly promptGroup?: readonly PlotPromptSegment[];
  readonly extractTags: string;
  readonly extractInjectTags?: string;
  readonly allowEmptyTags?: boolean;
  readonly presetId?: string;
  readonly minResponseLength?: number;
  readonly maxRetries?: number;
  readonly agentControl?: Readonly<Record<string, unknown>>;
}

export interface PlotPresetConfig {
  readonly id: string;
  readonly name: string;
  readonly builtin?: boolean;
  readonly description?: string;
  readonly tasks: readonly PlotTaskConfig[];
  readonly rateLimitMs?: number;
  readonly contextTurns?: number;
  readonly injectTemplate?: string;
  readonly finalSystemDirective?: string;
  readonly rateMain?: number;
  readonly ratePersonal?: number;
  readonly rateErotic?: number;
  readonly rateCuckold?: number;
  readonly recallCount?: number;
  readonly contextExtractRules?: string;
  readonly contextExcludeRules?: string;
  readonly replaceRules?: readonly unknown[];
}

export interface PlotTaskRunResult {
  readonly taskId: string;
  readonly taskName: string;
  readonly stage: number;
  readonly status: 'ok' | 'delegated_recall' | 'skipped' | 'aborted' | 'error';
  readonly rawResponse: string;
  readonly extractedTags: Readonly<Record<string, string>>;
  readonly durationMs: number;
  readonly error?: string;
}

export interface PlotRunRequest {
  readonly userInput: string;
  readonly presetId?: string;
  readonly presetOverride?: PlotPresetConfig;
  readonly recentMessages?: readonly string[];
  readonly worldbookText?: string;
  readonly catalog?: TableCatalog | null;
  readonly signal?: AbortSignal;
  readonly bypassRateLimit?: boolean;
}

export interface PlotRunResult {
  readonly status: 'ok' | 'paused_by_recall' | 'rate_limited' | 'aborted' | 'empty' | 'error';
  readonly presetName: string;
  readonly taskResults: readonly PlotTaskRunResult[];
  readonly mergedTags: Readonly<Record<string, string>>;
  readonly finalInjectionText: string;
  readonly durationMs: number;
  readonly error?: string;
  readonly failedStage?: number;
  readonly apiRetriesExhausted?: boolean;
  readonly blocked?: boolean;
}

export interface IPlotDomain extends Disposable {
  listPresets(): readonly PlotPresetConfig[];
  getActivePreset(): PlotPresetConfig;
  upsertPreset(preset: PlotPresetConfig): Promise<boolean>;
  deletePreset(presetId: string): Promise<boolean>;
  runPlotProgression(request: PlotRunRequest): Promise<PlotRunResult>;
  abortActiveRun(): void;
  getLastPlotHistory?(): string;
  savePlotToHistory?(text: string, messageIndex?: number): void;
}
