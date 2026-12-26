/**
 * app/contracts.ts — Application orchestration, host event names, DI tokens,
 * and full `AutoCardUpdaterAPI` external contract definitions.
 *
 * Pure types and tokens only. Zero global mutable state or legacy imports.
 */

import type {
  Clock,
  Disposable,
  IHostGateway,
  ISqliteEngine,
  Logger,
} from '../core/contracts';
import { createToken } from '../core/container';
import type { AppContainer } from '../core/container';
import type { EpochGuard } from '../core/concurrency';
import type { SettingsStorageBridge } from '../infra/host/storage-bridge';
import type { UdbChatMetaStore } from '../infra/persistence/chat-meta-store';
import type { UdbV3JournalStore } from '../infra/persistence/journal-store';
import type { LegacySettingsMigrator } from '../infra/migration/settings-migrator';
import type { LegacyChatImporter } from '../infra/migration/chat-migrator';
import type { UnifiedChatPersistence } from '../infra/migration/unified-chat-loader';
import type {
  IAiGateway,
  ISettingsDomain,
  ITableDomain,
} from '../domain/contracts';
import type {
  IPlotDomain,
  IRecallDomain,
  IWorldbookDomain,
} from '../domain/m4-contracts';
import type {
  IContinuationDomain,
  IOptimizationDomain,
  ISupportAssistantDomain,
  ITemplateAssistantDomain,
  IVectorDomain,
  IVisualizerDomain,
} from '../domain/m5-contracts';
import type { ContinuationHostGenerationBridge } from '../domain/continuation/host-generation-bridge';
import type { ChatMessageRecord } from '../core/contracts';

// ─── Runtime Notice & Manual Optimization Review Contracts ──────────────────

export type UdbNoticeLevel = 'info' | 'success' | 'warning' | 'error';

export type UdbNoticeCategory =
  | 'error'
  | 'table_ok'
  | 'plan_ok'
  | 'planning'
  | 'manual_table'
  | 'merge_table'
  | 'import';

export interface UdbNoticeAction {
  readonly label: string;
  readonly onClick: () => void | Promise<void>;
}

export interface UdbNoticeOptions {
  /** Categorizes core notices that remain visible even when "静默提示框" is enabled. */
  readonly category?: UdbNoticeCategory;
  /** Explicit mute override: `false` bypasses "静默提示框"; `true` respects it. */
  readonly muteable?: boolean;
  /** Persistent progress toast (`0` = stays until dismissed). */
  readonly durationMs?: number;
  /** Marks a live progress toast that bypasses dedupe and is dismissed explicitly. */
  readonly persistent?: boolean;
  /** Optional action button (e.g. "终止" / "取消优化"). */
  readonly action?: UdbNoticeAction;
}

export interface UdbNoticeHandle {
  update?(message: string, level?: UdbNoticeLevel): void;
  dismiss(): void;
}

export type UdbNoticeHandler = (
  level: UdbNoticeLevel,
  message: string,
  title: string,
  options?: UdbNoticeOptions,
) => UdbNoticeHandle | void;

export interface ManualOptimizationReviewEventContract {
  readonly floorIndex: number;
  readonly message: ChatMessageRecord & { mes: string };
  readonly recentContext: string;
  readonly showDiff?: boolean;
  readonly originalContent?: string;
  /** Runs the optimization domain for this floor and resolves with its selected content (not yet applied). */
  readonly runOptimization?: () => Promise<string | null>;
}

export type ManualOptimizationReviewDecision =
  | boolean
  | 'apply'
  | 'skip'
  | 'cancel'
  | 'reoptimize'
  | { readonly action: 'apply' | 'skip' | 'cancel' | 'reoptimize'; readonly content?: string }
  | string
  | void;

export type ManualOptimizationReviewHandler = (
  event: ManualOptimizationReviewEventContract,
) => ManualOptimizationReviewDecision | Promise<ManualOptimizationReviewDecision>;

// ─── Host Event Constants ───────────────────────────────────────────────────

export const HOST_EVENT_NAMES = {
  CHAT_CHANGED: 'chat_id_changed',
  CHAT_DELETED: 'chat_deleted',
  GROUP_CHAT_DELETED: 'group_chat_deleted',
  CHAT_COMPLETION_SETTINGS_READY: 'chat_completion_settings_ready',
  GENERATION_STARTED: 'generation_started',
  GENERATION_AFTER_COMMANDS: 'generation_after_commands',
  GENERATION_ENDED: 'generation_ended',
  GENERATION_STOPPED: 'generation_stopped',
  MESSAGE_SENT: 'message_sent',
  MESSAGE_DELETED: 'message_deleted',
  MESSAGE_SWIPED: 'message_swiped',
  MESSAGE_EDITED: 'message_edited',
} as const;

export type HostEventKey = keyof typeof HOST_EVENT_NAMES;

// ─── Performance Span Diagnostics ───────────────────────────────────────────

export interface PerformanceSpanRecord {
  readonly id: string;
  readonly runId: string;
  readonly name: string;
  readonly startedAt: number;
  readonly endedAt?: number;
  readonly durationMs?: number;
  readonly meta?: Readonly<Record<string, unknown>>;
}

export interface IPerformanceTracer {
  startSpan(name: string, meta?: Readonly<Record<string, unknown>>, runId?: string): {
    readonly id: string;
    readonly runId: string;
    end(extraMeta?: Readonly<Record<string, unknown>>): PerformanceSpanRecord;
  };
  getRecentSpans(limit?: number): readonly PerformanceSpanRecord[];
  getRun(runId: string): readonly PerformanceSpanRecord[];
  clearSpans(): void;
}

// ─── UI Launcher Hooks (Injected by M7 ui-bridge) ───────────────────────────

export interface UiLauncherHooks {
  openVisualizer?: () => void | Promise<void>;
  openSettings?: (pageId?: string) => void | Promise<void>;
}

// ─── Host Event Router Contract ─────────────────────────────────────────────

export interface IHostEventRouter extends Disposable {
  start(): void;
  stop(): void;
  isRunning(): boolean;
  handleChatChanged(chatId?: string): Promise<void>;
  handleGenerationEnded(generationData?: unknown): Promise<void>;
  handleMessageSent(messageIndex?: number): Promise<void>;
  handleChatMutated(reason: 'deleted' | 'swiped' | 'edited'): Promise<void>;
  /** Optional late-bound hooks (implemented by HostEventRouter; absent on lightweight test doubles). */
  markStoppedSendForRetry?: () => void;
  setNoticeHandler?: (handler: UdbNoticeHandler | null | undefined) => void;
  registerNoticeHandler?: (handler: UdbNoticeHandler | null | undefined) => void;
  setManualOptimizationReviewHandler?: (handler: ManualOptimizationReviewHandler | null | undefined) => void;
  registerManualOptimizationReviewHandler?: (handler: ManualOptimizationReviewHandler | null | undefined) => void;
  getLatestFloorKey?: () => string | null;
  hasProcessedFloor?: (floorKey: string, includeOptimization: boolean) => boolean;
  clearProcessedFloor?: (floorKey: string, includeOptimization: boolean) => void;
  rerunProcessedFloor?: () => Promise<void>;
}

// ─── Runtime-Gated SQL Read Method Names ────────────────────────────────────

export const RUNTIME_GATED_SQL_READ_METHODS = [
  'executeSqlQuery',
  'querySql',
  'queryTableRows',
] as const;

export type RuntimeGatedSqlReadMethodName = (typeof RUNTIME_GATED_SQL_READ_METHODS)[number];

export interface PublicSqlError {
  readonly method: string;
  readonly message: string;
  readonly sql?: string;
  readonly timestamp: number;
}

// ─── Public External API Contract (`window.AutoCardUpdaterAPI`) ─────────────

export type PublicApiMethod = (...args: unknown[]) => unknown;

export interface AutoCardUpdaterPublicApi {
  // Callback group
  registerTableUpdateCallback: PublicApiMethod;
  unregisterTableUpdateCallback: PublicApiMethod;
  _notifyTableUpdate: PublicApiMethod;
  registerTableFillStartCallback: PublicApiMethod;
  unregisterTableFillStartCallback: PublicApiMethod;
  _notifyTableFillStart: PublicApiMethod;

  // Core data & history group
  exportTableAsJson: PublicApiMethod;
  importTableAsJson: PublicApiMethod;
  restoreTableAsJson: PublicApiMethod;
  triggerUpdate: PublicApiMethod;
  exportTableSnapshotsAtMessages: PublicApiMethod;

  // SQL group (first 3 are runtime-gated getters returning undefined when not ready)
  readonly executeSqlQuery: PublicApiMethod | undefined;
  readonly querySql: PublicApiMethod | undefined;
  readonly queryTableRows: PublicApiMethod | undefined;
  getLastSqlApiError: PublicApiMethod;
  executeSqlMutation: PublicApiMethod;
  executeSqlBatch: PublicApiMethod;
  executeSql: PublicApiMethod;

  // Table CRUD group
  updateCell: PublicApiMethod;
  updateRow: PublicApiMethod;
  insertRow: PublicApiMethod;
  deleteRow: PublicApiMethod;

  // Table lock group
  getTableLockState: PublicApiMethod;
  setTableLockState: PublicApiMethod;
  clearTableLocks: PublicApiMethod;
  lockTableRowById: PublicApiMethod;
  lockTableRow: PublicApiMethod;
  lockTableCol: PublicApiMethod;
  lockTableCell: PublicApiMethod;
  toggleTableRowLock: PublicApiMethod;
  toggleTableColLock: PublicApiMethod;
  toggleTableCellLock: PublicApiMethod;
  getSpecialIndexLockEnabled: PublicApiMethod;
  setSpecialIndexLockEnabled: PublicApiMethod;

  // Settings, UI launcher, API presets & Agent prompt config group
  openVisualizer: PublicApiMethod;
  openSettings: PublicApiMethod;
  manualUpdate: PublicApiMethod;
  getUpdateConfigParams: PublicApiMethod;
  setUpdateConfigParams: PublicApiMethod;
  getManualSelectedTables: PublicApiMethod;
  setManualSelectedTables: PublicApiMethod;
  clearManualSelectedTables: PublicApiMethod;
  getApiPresets: PublicApiMethod;
  getTableApiPreset: PublicApiMethod;
  setTableApiPreset: PublicApiMethod;
  getPlotApiPreset: PublicApiMethod;
  setPlotApiPreset: PublicApiMethod;
  saveApiPreset: PublicApiMethod;
  loadApiPreset: PublicApiMethod;
  deleteApiPreset: PublicApiMethod;
  getAgentPromptConfig: PublicApiMethod;
  getAgentPromptTemplates: PublicApiMethod;
  setAgentPromptTemplates: PublicApiMethod;
  resetAgentPromptTemplates: PublicApiMethod;
  getAgentContextSettings: PublicApiMethod;
  setAgentContextSettings: PublicApiMethod;
  resetAgentContextSettings: PublicApiMethod;
  getAgentDecisionPromptSegments: PublicApiMethod;
  setAgentDecisionPromptSegments: PublicApiMethod;
  resetAgentDecisionPromptSegments: PublicApiMethod;
  getAgentSkillifyPromptSegments: PublicApiMethod;
  setAgentSkillifyPromptSegments: PublicApiMethod;
  resetAgentSkillifyPromptSegments: PublicApiMethod;

  // Template preset group
  getTemplatePresetNames: PublicApiMethod;
  switchTemplatePreset: PublicApiMethod;
  injectTemplatePresetToCurrentChat: PublicApiMethod;
  importTemplateFromData: PublicApiMethod;
  getTableTemplate: PublicApiMethod;

  // Plot preset group
  getPlotPresets: PublicApiMethod;
  getCurrentPlotPreset: PublicApiMethod;
  switchPlotPreset: PublicApiMethod;
  injectPlotPresetToCurrentChat: PublicApiMethod;
  getPlotPresetDetails: PublicApiMethod;
  getPlotPresetNames: PublicApiMethod;
  importPlotPresetFromData: PublicApiMethod;
  importPlotPresetsFromData: PublicApiMethod;
  exportAllPlotPresets: PublicApiMethod;
  initGameSession: PublicApiMethod;

  // Worldbook, Agent/Skill & AI group
  getAgentWorldbookControl: PublicApiMethod;
  setAgentWorldbookMode: PublicApiMethod;
  clearAgentWorldbookSkillMetas: PublicApiMethod;
  runAgentWorldbookSkillify: PublicApiMethod;
  saveAgentWorldbookSkillMeta: PublicApiMethod;
  deleteAgentWorldbookSkillMeta: PublicApiMethod;
  // Legacy aliases (master `agent-worldbook-api.ts`, PR-35). Optional in
  // the type so lightweight test doubles typed as this interface remain
  // valid; the real facade always installs them.
  skillifyWorldbookEntries?: PublicApiMethod;
  saveWorldbookEntrySkillMeta?: PublicApiMethod;
  deleteWorldbookEntrySkillMeta?: PublicApiMethod;
  syncWorldbookEntries: PublicApiMethod;
  refreshDataAndWorldbook: PublicApiMethod;
  reoptimizeMessage: PublicApiMethod;
  cancelContentOptimization: PublicApiMethod;
  deleteInjectedEntries: PublicApiMethod;
  setOutlineEntryEnabled: PublicApiMethod;
  getWorldbookEntrySkillMeta: PublicApiMethod;
  listWorldbookSkillMetas: PublicApiMethod;
  callAI: PublicApiMethod;
  getStoryContext: PublicApiMethod;

  // Data admin & performance diagnostics group
  importTemplate: PublicApiMethod;
  exportTemplate: PublicApiMethod;
  resetTemplate: PublicApiMethod;
  resetAllDefaults: PublicApiMethod;
  exportJsonData: PublicApiMethod;
  importCombinedSettings: PublicApiMethod;
  exportCombinedSettings: PublicApiMethod;
  overrideWithTemplate: PublicApiMethod;
  migrateLegacyVectorIndex: PublicApiMethod;
  scanSeedPollution: PublicApiMethod;
  prepareSeedMigration: PublicApiMethod;
  commitSeedMigration: PublicApiMethod;
  rollbackSeedMigration: PublicApiMethod;
  prepareV2Recovery: PublicApiMethod;
  commitV2Recovery: PublicApiMethod;
  getRecentPerformanceSpans: PublicApiMethod;
  getPerformanceRun: PublicApiMethod;
  clearPerformanceSpans: PublicApiMethod;
}

// ─── AppContainer Service Tokens ────────────────────────────────────────────

export const APP_TOKENS = {
  Clock: createToken<Clock>('Clock'),
  Logger: createToken<Logger>('Logger'),
  EpochGuard: createToken<EpochGuard>('EpochGuard'),
  HostGateway: createToken<IHostGateway>('HostGateway'),
  SettingsStorageBridge: createToken<SettingsStorageBridge>('SettingsStorageBridge'),
  SqliteEngine: createToken<ISqliteEngine>('SqliteEngine'),
  JournalStore: createToken<UdbV3JournalStore>('JournalStore'),
  ChatMetaStore: createToken<UdbChatMetaStore>('ChatMetaStore'),
  LegacySettingsMigrator: createToken<LegacySettingsMigrator>('LegacySettingsMigrator'),
  LegacyChatImporter: createToken<LegacyChatImporter>('LegacyChatImporter'),
  UnifiedChatPersistence: createToken<UnifiedChatPersistence>('UnifiedChatPersistence'),
  SettingsDomain: createToken<ISettingsDomain>('SettingsDomain'),
  AiGateway: createToken<IAiGateway>('AiGateway'),
  TableDomain: createToken<ITableDomain>('TableDomain'),
  WorldbookDomain: createToken<IWorldbookDomain>('WorldbookDomain'),
  RecallDomain: createToken<IRecallDomain>('RecallDomain'),
  PlotDomain: createToken<IPlotDomain>('PlotDomain'),
  VectorDomain: createToken<IVectorDomain>('VectorDomain'),
  OptimizationDomain: createToken<IOptimizationDomain>('OptimizationDomain'),
  ContinuationDomain: createToken<IContinuationDomain>('ContinuationDomain'),
  TemplateAssistant: createToken<ITemplateAssistantDomain>('TemplateAssistant'),
  SupportAssistant: createToken<ISupportAssistantDomain>('SupportAssistant'),
  VisualizerDomain: createToken<IVisualizerDomain>('VisualizerDomain'),
  PerformanceTracer: createToken<IPerformanceTracer>('PerformanceTracer'),
  EventRouter: createToken<IHostEventRouter>('EventRouter'),
  UiLauncher: createToken<UiLauncherHooks>('UiLauncher'),
} as const;

// ─── Application Runtime Handle ─────────────────────────────────────────────

export type AppLifecycleStatus = 'created' | 'starting' | 'running' | 'disposed';

export interface UdbAppServices {
  readonly host: IHostGateway;
  readonly storageBridge: SettingsStorageBridge;
  readonly sqliteEngine: ISqliteEngine;
  readonly persistence: UnifiedChatPersistence;
  readonly settings: ISettingsDomain;
  readonly ai: IAiGateway;
  readonly table: ITableDomain;
  readonly worldbook: IWorldbookDomain;
  readonly recall: IRecallDomain;
  readonly plot: IPlotDomain;
  readonly vector: IVectorDomain;
  readonly optimization: IOptimizationDomain;
  readonly continuation: IContinuationDomain;
  readonly templateAssistant: ITemplateAssistantDomain;
  readonly supportAssistant: ISupportAssistantDomain;
  readonly visualizer: IVisualizerDomain;
  readonly tracer: IPerformanceTracer;
  readonly eventRouter: IHostEventRouter;
  readonly epochGuard: EpochGuard;
  /** Smart-continuation host generation bridge wired by the runtime (absent when a custom router override is used). */
  readonly continuationBridge?: ContinuationHostGenerationBridge;
}

export interface UdbAppRuntime extends Disposable {
  readonly container: AppContainer;
  readonly services: UdbAppServices;
  getStatus(): AppLifecycleStatus;
  start(): Promise<void>;
  getPublicApi(): AutoCardUpdaterPublicApi;
  setUiLauncherHooks(hooks: UiLauncherHooks): void;
  /** Late-bound Wave-4 UI registration points (safe to call before or after start). */
  setNoticeHandler?: (handler: UdbNoticeHandler | null | undefined) => void;
  registerNoticeHandler?: (handler: UdbNoticeHandler | null | undefined) => void;
  setManualOptimizationReviewHandler?: (handler: ManualOptimizationReviewHandler | null | undefined) => void;
  registerManualOptimizationReviewHandler?: (handler: ManualOptimizationReviewHandler | null | undefined) => void;
}
