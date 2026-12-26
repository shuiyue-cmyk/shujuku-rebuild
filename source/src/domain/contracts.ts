/**
 * domain/contracts.ts — Shared interfaces and DTOs across vnext domain services.
 *
 * Pure types and constants only. Allows settings, AI, and table domain modules
 * to collaborate through clean interfaces with zero circular dependencies.
 */

import type {
  Disposable,
  EpochToken,
  QueryResult,
  SqlCellValue,
} from '../core/contracts';
import type { TableCatalog, TableCellValue, TableRow, TableSheet } from '../core/table-model';
import type { ChatStateOrigin, CommitFrameResult, UdbV3MutationSource } from '../infra/persistence/types';

// ─── Settings & Preset Contracts ────────────────────────────────────────────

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

export type ApiProtocolFormat = 'openai' | 'anthropic' | 'gemini' | 'custom';

export const SCOPE_GUARD_TARGET_KEYS = [
  'fill',
  'plot',
  'continuation',
  'agent',
  'optimize',
  'template',
  'summary',
  'worldbook',
  'tokenSavings',
] as const;

export type ScopeGuardTarget = (typeof SCOPE_GUARD_TARGET_KEYS)[number];

export interface ExtraPromptsConfig {
  readonly scopeGuardTargets: readonly ScopeGuardTarget[];
  readonly safetyReviewTargets: readonly ScopeGuardTarget[];
}

export interface ApiPresetConfig {
  readonly id: string;
  readonly name: string;
  readonly protocol: ApiProtocolFormat;
  readonly endpoint: string;
  readonly apiKey: string;
  readonly model: string;
  readonly stream: boolean;
  readonly reasoningEffort: ReasoningEffort;
  readonly temperature: number;
  readonly maxTokens: number;
  readonly contextLimitTokens: number;
  readonly maxConcurrency: number;
  readonly rateLimitRpm: number;
  readonly customHeaders: Readonly<Record<string, string>>;
  readonly extraPrompts: ExtraPromptsConfig;
  readonly promptPostProcessing?: string;
  readonly sendChannel?: 'tavern' | 'direct';
  readonly customApiFormat?: string;
  readonly bodyParams?: string;
  readonly excludeBodyParams?: string;
  readonly requestHeadersRaw?: string;
  readonly preserveMultipleSystem?: boolean;
  readonly nonPrefillSupport?: boolean;
  readonly publicServiceMode?: boolean;
  readonly jsonFormatOutput?: boolean;
  readonly uniqueSessionHeaderEnabled?: boolean;
  readonly uniqueSessionHeaderName?: string;
  /** Sampling top-p override; adapters fall back to the legacy 0.95 default (direct Claude excluded). */
  readonly topP?: number;
}

export type FeaturePresetRole =
  | 'table'
  | 'plot'
  | 'recall'
  | 'agent'
  | 'agentSkill'
  | 'optimization'
  | 'continuation'
  | 'templateAssistant'
  | 'supportAssistant';

export interface TableLockBucket {
  readonly v: 2;
  readonly rowIds: readonly string[];
  readonly colNames: readonly string[];
  readonly cells: readonly (readonly [string, string])[];
}

export interface TemplatePresetRecord {
  readonly name: string;
  readonly templateJson: string;
  readonly updatedAt: number;
  readonly description?: string;
}

export interface GlobalMetaState {
  readonly version: number;
  readonly activeIsolationCode: string;
  readonly isolationCodeList: readonly string[];
  readonly summaryVectorIndexModeGlobal: boolean;
  readonly plotEnabledGlobal: boolean;
  readonly vectorMemoryConfigGlobal: Record<string, unknown> | null;
}

export interface AutoFillSettings {
  readonly enabled: boolean;
  readonly updateFrequency: number;
  readonly floorThreshold: number;
  readonly tokenThreshold: number;
  readonly minResponseLength: number;
  readonly skipFloors: number;
  readonly batchSize: number;
}

export interface ProfileSettingsState {
  readonly version: number;
  readonly apiPresets: readonly ApiPresetConfig[];
  readonly activeApiPresetId: string;
  readonly featurePresetIds: Readonly<Partial<Record<FeaturePresetRole, string>>>;
  readonly autoFill: AutoFillSettings;
  readonly activeTemplatePresetName: string;
  readonly tableUpdateLocks: Readonly<Record<string, Readonly<Record<string, TableLockBucket>>>>;
  readonly specialIndexLocks: Readonly<Record<string, boolean | Readonly<Record<string, boolean>>>>;
  /** Preserved domain-specific configuration sections (worldbook, plot, recall, vector, optimization, continuation, support, dev, etc.). */
  readonly sections: Readonly<Record<string, unknown>>;
}

export interface SettingsSnapshot {
  readonly version: number;
  readonly globalMeta: GlobalMetaState;
  readonly activeIsolationCode: string;
  readonly profile: ProfileSettingsState;
  readonly profiles: Readonly<Record<string, ProfileSettingsState>>;
  readonly customTemplates: Readonly<Record<string, string>>;
  readonly templatePresets: Readonly<Record<string, TemplatePresetRecord>>;
  readonly apiPresetRevision: number;
  readonly migratedFromLegacy: boolean;
}

export interface SettingsWriteResult {
  readonly ok: boolean;
  readonly persisted: boolean;
  readonly snapshot: SettingsSnapshot;
  readonly error?: string;
}

export type SettingsChangeListener = (snapshot: SettingsSnapshot) => void;

export interface ISettingsDomain extends Disposable {
  load(): Promise<SettingsSnapshot>;
  getSnapshot(): SettingsSnapshot;
  getActiveProfile(): ProfileSettingsState;
  getActiveIsolationCode(): string;
  withWrite(mutator: (draft: MutableSettingsDraft) => void): Promise<SettingsWriteResult>;
  resolveApiPreset(role?: FeaturePresetRole, explicitPresetId?: string): ApiPresetConfig | null;
  listApiPresets(): readonly ApiPresetConfig[];
  upsertApiPreset(preset: ApiPresetConfig): Promise<SettingsWriteResult>;
  deleteApiPreset(presetId: string): Promise<SettingsWriteResult>;
  switchIsolationCode(code: string): Promise<SettingsWriteResult>;
  listTemplatePresets(): readonly TemplatePresetRecord[];
  upsertTemplatePreset(preset: TemplatePresetRecord): Promise<SettingsWriteResult>;
  deleteTemplatePreset(name: string): Promise<SettingsWriteResult>;
  getActiveTemplateJson(): string;
  subscribe(listener: SettingsChangeListener): () => void;
}

export interface MutableSettingsDraft {
  globalMeta: {
    version: number;
    activeIsolationCode: string;
    isolationCodeList: string[];
    summaryVectorIndexModeGlobal: boolean;
    plotEnabledGlobal: boolean;
    vectorMemoryConfigGlobal: Record<string, unknown> | null;
  };
  profiles: Record<string, {
    version: number;
    apiPresets: ApiPresetConfig[];
    activeApiPresetId: string;
    featurePresetIds: Partial<Record<FeaturePresetRole, string>>;
    autoFill: {
      enabled: boolean;
      updateFrequency: number;
      floorThreshold: number;
      tokenThreshold: number;
      minResponseLength: number;
      skipFloors: number;
      batchSize: number;
    };
    activeTemplatePresetName: string;
    tableUpdateLocks: Record<string, Record<string, TableLockBucket>>;
    specialIndexLocks: Record<string, boolean | Record<string, boolean>>;
    sections: Record<string, unknown>;
  }>;
  customTemplates: Record<string, string>;
  templatePresets: Record<string, TemplatePresetRecord>;
}

// ─── AI Gateway Contracts ───────────────────────────────────────────────────

export type AiMessageRole = 'system' | 'user' | 'assistant';

/** Normalized native tool call (arguments always a JSON string). */
export interface AiToolCall {
  readonly id?: string;
  readonly type: 'function';
  /** Flat legacy shape, mirrored for consumers expecting `{ id, name, arguments }`. */
  readonly name: string;
  readonly arguments: string;
  /** Nested OpenAI shape, mirrored for consumers expecting `tool_calls[].function`. */
  readonly function: {
    readonly name: string;
    readonly arguments: string;
  };
}

/** Canonical tool definition accepted by all protocol adapters (OpenAI nested or flat shape). */
export interface AiToolDefinition {
  readonly type?: 'function';
  readonly function?: {
    readonly name: string;
    readonly description?: string;
    readonly parameters?: unknown;
    readonly strict?: boolean;
  };
  readonly name?: string;
  readonly description?: string;
  readonly parameters?: unknown;
  readonly strict?: boolean;
}

export type AiToolChoice =
  | 'auto'
  | 'none'
  | 'required'
  | string
  | {
      readonly type?: string;
      readonly function?: { readonly name?: string };
      readonly name?: string;
    };

/** Worldbook trim tiers in drop order (AI-15, legacy 5-tier priority). */
export type WorldbookTrimTier =
  | 'agent_skill'
  | 'additional_green'
  | 'primary_green'
  | 'additional_blue'
  | 'primary_blue';

export interface AiChatMessage {
  readonly role: AiMessageRole;
  readonly content: string;
  /** Native tool calls attached to an assistant message (multi-round tool flows). */
  readonly toolCalls?: readonly AiToolCall[];
  /** Tool-result correlation id; serialized as a tool/function result message per protocol. */
  readonly toolCallId?: string;
  /** Marks worldbook/trimmable content that context-limit trimming may drop first. */
  readonly trimmable?: boolean;
  /** Structured worldbook trim tier for context-limit trimming (AI-15). */
  readonly worldbookTier?: WorldbookTrimTier;
  /** Legacy alias field for `worldbookTier` (AI-15). */
  readonly trimTier?: WorldbookTrimTier;
}

export interface AiUsageMetadata {
  readonly promptTokens?: number;
  readonly completionTokens?: number;
  readonly totalTokens?: number;
  readonly reasoningTokens?: number;
  readonly cachedPromptTokens?: number;
  /** Cache-write tokens (Anthropic `cache_creation_input_tokens` etc., AI-14). */
  readonly cacheWriteTokens?: number;
}

export interface AiCompletionRequest {
  readonly messages: readonly AiChatMessage[];
  /** Functional call namespace (e.g. 'table-fill', 'plot', 'agent-decision', 'cont-123'). Omitted on connection test. */
  readonly namespace?: string;
  readonly role?: FeaturePresetRole;
  readonly presetId?: string;
  readonly presetOverride?: ApiPresetConfig;
  readonly temperature?: number;
  readonly maxTokens?: number;
  readonly stream?: boolean;
  readonly signal?: AbortSignal;
  readonly onToken?: (chunk: string) => void;
  readonly maxRetries?: number;
  readonly isConnectionTest?: boolean;
  readonly expectJson?: boolean;
  /** Native tool definitions (e.g. table_sql / table_fill_done); serialized per protocol. */
  readonly tools?: readonly AiToolDefinition[];
  readonly toolChoice?: AiToolChoice;
  /** Sampling top-p override; undefined keeps the legacy 0.95 default (direct Claude excluded). */
  readonly topP?: number;
  /**
   * Request `stream_options.include_usage` (tavern custom_include_body / direct OpenAI).
   * Only an explicit `true` attaches it (AI-11) — never unconditionally, so
   * incompatible proxies do not break on an unknown field.
   */
  readonly includeStreamUsage?: boolean;
  /** OpenAI-compatible prompt cache routing key; only `[A-Za-z0-9_-]` values are sent. */
  readonly promptCacheKey?: string;
  /** Unique-session scope (character card / chat key) for the unique session header seed. */
  readonly sessionScope?: string;
  /** Unique-session sub-scope (fill group / sheet set, continuation stage/task). */
  readonly sessionSubScope?: string;
  /** Current character-card key scoping the unique session header (AI-07). */
  readonly characterCardKey?: string;
  /** Current chat scope scoping the unique session header (AI-07). */
  readonly chatScope?: string;
  /** Human-readable call source (e.g. 连接测试) for unique-session feature keys (AI-07). */
  readonly callSource?: string;
  /** Structured worldbook trim tiers by ORIGINAL message index (AI-15). */
  readonly worldbookTiers?:
    | ReadonlyMap<number, WorldbookTrimTier>
    | readonly (WorldbookTrimTier | undefined | null)[];
  /** Optional host tokenizer callback for context-limit trimming (AI-15). */
  readonly countTokens?: (text: string) => number;
  /** Overall timeout for non-streaming attempts in ms; 0 disables. Defaults derive from maxTokens (min 120s). */
  readonly timeoutMs?: number;
  /** Idle timeout between streaming chunks in ms; 0 disables. Default 120s. */
  readonly streamIdleTimeoutMs?: number;
  /** Skips both the rate limiter and concurrency queue (connection tests always bypass). */
  readonly bypassRateAndConcurrency?: boolean;
}

export interface AiCompletionResult {
  readonly content: string;
  readonly reasoningContent?: string;
  readonly toolCalls?: readonly AiToolCall[];
  readonly model: string;
  readonly protocol: ApiProtocolFormat;
  readonly usage?: AiUsageMetadata;
  readonly finishReason?: string;
  readonly durationMs: number;
  readonly logId: string;
}

export interface AiCallLogEntry {
  readonly id: string;
  readonly timestamp: number;
  readonly namespace: string;
  readonly presetId: string;
  readonly presetName: string;
  readonly protocol: ApiProtocolFormat;
  readonly endpointHost: string;
  readonly model: string;
  readonly status: 'pending' | 'success' | 'error' | 'aborted';
  readonly durationMs?: number;
  readonly usage?: AiUsageMetadata;
  readonly errorMessage?: string;
  readonly requestMessageCount: number;
  readonly responseChars?: number;
  /** Extracted assistant text (reply preview / detail tab). */
  readonly responseText?: string;
  /** Extracted native tool calls, when the model emitted any. */
  readonly responseToolCalls?: unknown[];
  /** Raw provider payload (JSON or SSE text), always secret-redacted before storage. */
  readonly rawResponse?: string;
  readonly channel?: 'direct' | 'tavern';
}

export interface OpencodeGoUsageMeter {
  readonly percent: number;
  readonly limited: boolean;
  readonly resetsAt: number;
}

export interface OpencodeGoUsage {
  readonly rolling: OpencodeGoUsageMeter;
  readonly weekly: OpencodeGoUsageMeter;
  readonly monthly: OpencodeGoUsageMeter;
}

export interface IAiGateway extends Disposable {
  complete(request: AiCompletionRequest): Promise<AiCompletionResult>;
  testConnection(
    preset: ApiPresetConfig,
    signal?: AbortSignal,
  ): Promise<{ ok: boolean; latencyMs: number; model: string; reply?: string; note?: string; error?: string }>;
  /**
   * Returns usage meters for OpenCode Go endpoints, `null` for non-Go/unsafe endpoints.
   * Throws a descriptive Error for HTTP/auth/format/timeout failures so callers can
   * distinguish "not a Go endpoint" from "query failed".
   */
  fetchOpencodeGoUsage(endpointUrl: string, apiKey: string, signal?: AbortSignal): Promise<OpencodeGoUsage | null>;
  getCallLogs(): readonly AiCallLogEntry[];
  clearCallLogs(): void;
}

// ─── Table Domain Contracts ─────────────────────────────────────────────────

export interface TableSessionState {
  readonly chatId: string | null;
  readonly isolationKey: string;
  readonly epoch: EpochToken;
  readonly ready: boolean;
  readonly origin: ChatStateOrigin;
  readonly catalog: TableCatalog | null;
  readonly lastFrameMessageIndex: number | null;
  readonly warnings: readonly string[];
}

export interface TableUpdateEvent {
  readonly chatId: string | null;
  readonly isolationKey: string;
  readonly epoch: EpochToken;
  readonly persisted: boolean;
  readonly source: UdbV3MutationSource;
  readonly changedSheetKeys: readonly string[];
  readonly catalog: TableCatalog;
}

export interface TableFillStartEvent {
  readonly chatId: string | null;
  readonly isolationKey: string;
  readonly mode: 'auto' | 'manual' | 'group' | 'catch_up';
  readonly targetSheetKeys: readonly string[];
}

export interface FillTriggerDecision {
  readonly shouldFill: boolean;
  readonly reason: string;
  readonly eligibleSheetKeys: readonly string[];
}

export interface FillGroupPlan {
  readonly groupKey: string;
  readonly sheetKeys: readonly string[];
  readonly batchSize: number;
  readonly contextDepth: number;
  readonly groupId?: string;
  readonly presetId?: string;
}

export interface ManualFillWave {
  readonly waveIndex: number;
  readonly startMessageIndex: number;
  readonly endMessageIndex: number;
  readonly sheetKeys: readonly string[];
}

export interface RevertedLockItem {
  readonly sheetKey: string;
  readonly sheetName: string;
  readonly kind: 'row' | 'col' | 'cell' | 'special_index';
  readonly target: string;
}

export interface TableSqlApplyResult {
  readonly ok: boolean;
  readonly statementsExecuted: number;
  readonly totalChanges: number;
  readonly changedSheetKeys: readonly string[];
  readonly lockedViolationsBlocked: number;
  readonly revertedLockItems?: readonly RevertedLockItem[];
  readonly commitResult?: CommitFrameResult;
  readonly error?: string;
}

export interface ITableDomain extends Disposable {
  getSessionState(): TableSessionState;
  isSqlReadReady(): boolean;
  loadChatSession(isolationKey?: string, upToMessageIndex?: number): Promise<TableSessionState>;
  getCatalog(): TableCatalog | null;
  queryReadOnly(sql: string, params?: readonly SqlCellValue[]): QueryResult;
  executeRawSql(sql: string, options?: { messageIndex?: number; source?: UdbV3MutationSource; enforceLocks?: boolean }): Promise<TableSqlApplyResult>;
  insertRow(sheetKey: string, row: TableRow, messageIndex?: number): Promise<CommitFrameResult>;
  updateRow(sheetKey: string, rowId: string, values: readonly TableCellValue[], messageIndex?: number): Promise<CommitFrameResult>;
  deleteRow(sheetKey: string, rowId: string, messageIndex?: number): Promise<CommitFrameResult>;
  upsertSheet(sheetKey: string, sheet: TableSheet, messageIndex?: number): Promise<CommitFrameResult>;
  dropSheet(sheetKey: string, messageIndex?: number): Promise<CommitFrameResult>;
  applyAiFillResponse(rawResponse: string, options?: { targetSheetKeys?: readonly string[]; messageIndex?: number; source?: UdbV3MutationSource }): Promise<TableSqlApplyResult>;
  onTableUpdated(listener: (event: TableUpdateEvent) => void): () => void;
  onFillStart(listener: (event: TableFillStartEvent) => void): () => void;
  getFlightModeState?(): {
    readonly enabled: boolean;
    readonly enabledAt: number;
    readonly hiddenRowIds: readonly string[];
    readonly bigSummarySheetKey: string;
  };
  transitionFlightMode?(
    enabled: boolean,
    options?: { readonly messageIndex?: number },
  ): Promise<{
    readonly ok: boolean;
    readonly state: {
      readonly enabled: boolean;
      readonly enabledAt: number;
      readonly hiddenRowIds: readonly string[];
      readonly bigSummarySheetKey: string;
    };
    readonly reason?: string;
    readonly visibleCount?: number;
  }>;
}
