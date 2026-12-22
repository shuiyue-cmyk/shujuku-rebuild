/**
 * Bridge between the Pinia UI stores and the service runtime.
 *
 * Stores never import `services/runtime` directly. `entry-extension.ts`
 * registers one implementation at boot via `registerUiRuntimeBridge`; until
 * then `getUiRuntimeBridge()` returns null and stores keep safe local defaults.
 */

import type {
  AgentWorldbookScope,
  ApiCallLogEntry,
  ApiConfig,
  ApiConnectionTestResult,
  ApiPreset,
  ContentOptimizationRequest,
  ContentOptimizationResult,
  ContinuationRunRequest,
  ContinuationRunResult,
  ContinuationSessionState,
  FeatureGateKey,
  FetchModelsResult,
  FlightModeTransitionResult,
  PlotPromptPreset,
  PlotSettings,
  ProfileMetadata,
  SqlMutationResult,
  SqlQueryResult,
  SupportAgentProgress,
  SupportAssistantResponse,
  SupportAssistantSettings,
  SupportChatTurn,
  SupportMessage,
  TableCellValue,
  TableDatabase,
  TableRow,
  TableSqlBindValue,
  TableUpdateResult,
  UnbirthSettings,
  VectorIndexStatus,
  VectorSearchQuery,
  VectorSearchResult,
  VisualizerSaveTarget,
  WorldbookEntry,
} from '../../core/types';
import type { LogEntry } from '../../core/utils/logger';

export type Awaitable<T> = T | Promise<T>;

// ─── Shared result contracts ────────────────────────────────────────────────

export interface UiActionResult {
  ok: boolean;
  error?: string;
  warnings?: string[];
}

export interface SettingsWriteResult {
  ok: boolean;
  code?: 'settings_loading' | 'save_failed' | 'stale_revision' | 'unknown';
  changed: string[];
  message?: string;
  warning?: string;
  postCommitWarnings: string[];
}

export interface SaveSettingsResult {
  saved: boolean;
  code?: string;
  error?: string;
  warning?: string;
  blockers?: string[];
  destructiveConfirmation?: { token: string; message: string };
}

export interface ApiPresetMutationResult {
  ok: boolean;
  code?: 'ok' | 'invalid_input' | 'not_found' | 'unknown';
  changed?: boolean;
  message?: string;
}

export interface UiRuntimeEventMap {
  'chat-changed': { type: 'chat-changed'; chatId: string };
  'chat-rebuild-settled': { type: 'chat-rebuild-settled'; chatId: string };
  'chat-mutated': { type: 'chat-mutated'; chatId: string };
  'template-runtime-changed': { type: 'template-runtime-changed' };
  'settings-changed': { type: 'settings-changed'; source: string };
}
export type UiRuntimeEvent = UiRuntimeEventMap[keyof UiRuntimeEventMap];

export interface UiChatScope {
  chatId: string;
  chatKey: string;
  isolationKey: string;
}

// ─── Settings / profile isolation ───────────────────────────────────────────

export interface UiSettingsBridge {
  getSettings(): UnbirthSettings;
  reloadSettings(): void;
  saveSettings(): Awaitable<SaveSettingsResult>;
  transactSettings(fields: readonly string[], mutate: (settings: UnbirthSettings) => void): SettingsWriteResult;
  resetSettingsToDefaults(): Awaitable<SettingsWriteResult>;
  listProfiles(): Promise<ProfileMetadata[]>;
  switchProfile(code: string): Awaitable<SettingsWriteResult>;
  getIsolationKey(): string;
  exportSettingsJson(): string;
  importSettingsJson(json: string): Awaitable<SettingsWriteResult>;
}

// ─── Runtime events / host status ───────────────────────────────────────────

export interface UiRuntimeBridgeEvents {
  isHostReady(): boolean;
  getChatScope(): UiChatScope;
  getFeatureGates(): Record<FeatureGateKey, boolean>;
  onRuntimeEvent(listener: (event: UiRuntimeEvent) => void): () => void;
}

// ─── Table updates / SQLite ─────────────────────────────────────────────────

export interface ManualTableUpdateOptions {
  sheetKeys?: string[];
  batchSize?: number;
  contextDepth?: number;
  extraRequirement?: string;
  mode?: 'manual' | 'catch_up' | 'resume';
}

export interface AutoTableUpdateOptions {
  sheetKeys?: string[];
  force?: boolean;
}

export interface BatchTableUpdateOptions {
  sheetKeys?: string[];
  batchSize?: number;
  mode?: 'continue' | 'catch_up';
}

export interface TableUpdateProgressSnapshot {
  running: boolean;
  action: string;
  message: string;
  progress: number | null;
}

export interface TableSqlExecutionResult {
  ok: boolean;
  kind: 'query' | 'mutation';
  query?: SqlQueryResult;
  mutation?: SqlMutationResult;
  error?: string;
}

export interface TableCrudResult {
  ok: boolean;
  rowId?: string;
  error?: string;
  warnings?: string[];
}

export interface UiTableBridge {
  getCurrentDatabase(): Awaitable<TableDatabase | null>;
  getUpdateStatus(): TableUpdateProgressSnapshot;
  subscribeUpdateProgress(listener: (snapshot: TableUpdateProgressSnapshot) => void): () => void;
  runManualTableUpdate(options?: ManualTableUpdateOptions): Promise<TableUpdateResult>;
  runAutoTableUpdate(options?: AutoTableUpdateOptions): Promise<TableUpdateResult>;
  runBatchTableUpdate(options?: BatchTableUpdateOptions): Promise<TableUpdateResult>;
  stopTableUpdate(): Awaitable<void>;
  updateTableCell(
    sheetKey: string,
    rowId: string,
    columnKey: string,
    value: TableCellValue,
  ): Promise<TableCrudResult>;
  addTableRow(sheetKey: string, cells?: TableRow): Promise<TableCrudResult>;
  deleteTableRow(sheetKey: string, rowId: string): Promise<TableCrudResult>;
  executeSql(
    sql: string,
    params?: readonly TableSqlBindValue[],
    options?: { strictDml?: boolean },
  ): Promise<TableSqlExecutionResult>;
}

// ─── API presets / models / call logs ───────────────────────────────────────

export interface UiApiBridge {
  saveApiPreset(preset: ApiPreset, originalName?: string): Awaitable<ApiPresetMutationResult>;
  deleteApiPreset(name: string): Awaitable<ApiPresetMutationResult>;
  setDefaultApiPreset(name: string): Awaitable<ApiPresetMutationResult>;
  selectApiPresetForChat(name: string): Awaitable<ApiPresetMutationResult>;
  setTableApiPreset(presetName: string): Awaitable<SettingsWriteResult>;
  setTableApiPresetOverride(tableName: string, presetName: string): Awaitable<SettingsWriteResult>;
  fetchModels(apiConfig: ApiConfig): Promise<FetchModelsResult>;
  testConnection(apiConfig: ApiConfig): Promise<ApiConnectionTestResult>;
  listApiCallLogs(): ApiCallLogEntry[];
  clearApiCallLogs(): Awaitable<void>;
  subscribeApiCallLogs(listener: () => void): () => void;
}

// ─── Worldbook sync / cleanup / agent scope ─────────────────────────────────

export type WorldbookSyncStatus = 'no-target' | 'stale' | 'unchanged' | 'updated' | 'failed';

export interface WorldbookSyncSummary {
  status: WorldbookSyncStatus;
  targetBook: string | null;
  created: number;
  updated: number;
  deleted: number;
  kept: number;
  error?: string;
}

export interface WorldbookCleanupSummary {
  ok: boolean;
  removed: number;
  skipped?: boolean;
  reason?: string;
  error?: string;
}

export interface UiWorldbookBridge {
  listWorldbooks(): Promise<string[]>;
  listWorldbookEntries(bookName: string): Promise<WorldbookEntry[]>;
  getSelectedTarget(): string;
  selectWorldbookTarget(target: string): Awaitable<SettingsWriteResult>;
  syncWorldbook(options?: { targetBook?: string }): Promise<WorldbookSyncSummary>;
  cleanupManagedEntries(bookName?: string): Promise<WorldbookCleanupSummary>;
  setAgentWorldbookScope(scope: AgentWorldbookScope): Awaitable<SettingsWriteResult>;
}

// ─── Plot / auto loop / flight mode ─────────────────────────────────────────

export interface UiAutoLoopSnapshot {
  enabled: boolean;
  active: boolean;
  iteration: number;
  deadlineAt: number | null;
}

export interface UiPlotBridge {
  getPlotSettings(): PlotSettings;
  runPlot(): Promise<UiActionResult>;
  savePlotPreset(preset: PlotPromptPreset, originalName?: string): Awaitable<UiActionResult>;
  deletePlotPreset(name: string): Awaitable<UiActionResult>;
  switchPlotPreset(name: string): Awaitable<UiActionResult>;
  setDefaultPlotPreset(name: string): Awaitable<UiActionResult>;
  startAutoLoop(): Promise<UiActionResult>;
  stopAutoLoop(): Promise<UiActionResult>;
  getAutoLoopState(): Awaitable<UiAutoLoopSnapshot>;
  setFlightMode(enabled: boolean): Promise<FlightModeTransitionResult>;
}

// ─── Vector index / search ──────────────────────────────────────────────────

export interface UiVectorStatusSnapshot {
  status: VectorIndexStatus | 'unknown';
  enabled: boolean;
  rowCount?: number;
  message?: string;
}

export interface UiVectorBridge {
  getStatus(): Awaitable<UiVectorStatusSnapshot>;
  subscribeStatus(listener: (status: UiVectorStatusSnapshot) => void): () => void;
  buildIndex(): Promise<UiActionResult>;
  clearCache(): Promise<UiActionResult>;
  deleteIndex(): Promise<UiActionResult>;
  search(query: VectorSearchQuery): Promise<VectorSearchResult>;
}

// ─── Content optimization / token savings ───────────────────────────────────

export interface UiOptimizationBridge {
  runContentOptimization(request: ContentOptimizationRequest): Promise<ContentOptimizationResult>;
  stopChronicleAutoCompression(): Awaitable<void>;
  runContentReplaceTest(text: string): Awaitable<UiActionResult>;
}

// ─── Continuation ───────────────────────────────────────────────────────────

export interface UiContinuationBridge {
  getSessionState(): Awaitable<ContinuationSessionState>;
  subscribeSession(listener: (state: ContinuationSessionState) => void): () => void;
  run(request: ContinuationRunRequest): Promise<ContinuationRunResult>;
  sendMessage(message: string): Promise<ContinuationRunResult>;
  stop(): Promise<UiActionResult>;
  setEnabled(enabled: boolean): Awaitable<SettingsWriteResult>;
}

// ─── Template presets / template assistant ──────────────────────────────────

export interface UiTemplatePresetSummary {
  name: string;
  isDefault: boolean;
  updatedAt?: number;
}

export interface UiTemplateAssistantReply {
  ok: boolean;
  reply: string;
  draftId?: string;
  changedSheets?: string[];
  error?: string;
}

export interface UiTemplateBridge {
  getCurrentTemplate(): Awaitable<TableDatabase | null>;
  listTemplatePresets(): Awaitable<UiTemplatePresetSummary[]>;
  saveTemplatePreset(name: string, template: TableDatabase): Awaitable<UiActionResult>;
  deleteTemplatePreset(name: string): Awaitable<UiActionResult>;
  setDefaultTemplatePreset(name: string): Awaitable<UiActionResult>;
  switchChatTemplate(name: string): Awaitable<SettingsWriteResult>;
  exportTemplateText(name?: string): Awaitable<string>;
  importTemplateText(text: string): Awaitable<UiActionResult>;
  sendTemplateAssistantMessage(
    message: string,
    options?: { signal?: AbortSignal | null },
  ): Promise<UiTemplateAssistantReply>;
  commitTemplateAssistantDraft(draftId: string): Promise<UiActionResult>;
}

// ─── Support assistant chat ─────────────────────────────────────────────────

export interface UiSupportAssistantState {
  messages: SupportMessage[];
  busy: boolean;
  error: string | null;
}

export interface UiSupportMessageOptions {
  history?: readonly SupportChatTurn[];
  onProgress?: (progress: SupportAgentProgress) => void;
  signal?: AbortSignal | null;
}

export interface UiAssistantBridge {
  getSupportState(): Awaitable<UiSupportAssistantState>;
  saveSupportSettings(settings: SupportAssistantSettings): Awaitable<SettingsWriteResult>;
  sendSupportMessage(
    question: string,
    options?: UiSupportMessageOptions,
  ): Promise<SupportAssistantResponse>;
  testSupportConnection(): Promise<UiActionResult>;
  clearSupportConversation(): Awaitable<void>;
  getSupportDiagnosticsPreview(): Awaitable<string>;
}

// ─── Visualizer commit ──────────────────────────────────────────────────────

export interface UiVisualizerCommitOptions {
  target: VisualizerSaveTarget;
  data: TableDatabase;
}

export interface UiVisualizerBridge {
  getSourceRevision(): Awaitable<string | null>;
  commit(options: UiVisualizerCommitOptions): Promise<UiActionResult>;
}

// ─── Logs / debug capture ───────────────────────────────────────────────────

export interface UiLogsBridge {
  getRecent(limit?: number): LogEntry[];
  clear(): void;
  subscribe(listener: (entry: LogEntry) => void): () => void;
  exportText(): string;
  startDebugCapture(): void;
  stopDebugCapture(): void;
}

// ─── Aggregated bridge + registry ───────────────────────────────────────────

export interface UiRuntimeBridge {
  settings: UiSettingsBridge;
  runtime: UiRuntimeBridgeEvents;
  table: UiTableBridge;
  api: UiApiBridge;
  worldbook: UiWorldbookBridge;
  plot: UiPlotBridge;
  vector: UiVectorBridge;
  optimization: UiOptimizationBridge;
  continuation: UiContinuationBridge;
  template: UiTemplateBridge;
  assistant: UiAssistantBridge;
  visualizer: UiVisualizerBridge;
  logs: UiLogsBridge;
}

type BridgeRegistrationListener = (bridge: UiRuntimeBridge | null) => void;

let activeBridge: UiRuntimeBridge | null = null;
const registrationListeners = new Set<BridgeRegistrationListener>();

export function registerUiRuntimeBridge(bridge: UiRuntimeBridge | null): void {
  activeBridge = bridge;
  for (const listener of [...registrationListeners]) {
    try {
      listener(bridge);
    } catch {
      // A broken subscriber must not prevent other stores from receiving the bridge.
    }
  }
}

export function getUiRuntimeBridge(): UiRuntimeBridge | null {
  return activeBridge;
}

export function getRequiredUiRuntimeBridge(): UiRuntimeBridge {
  if (!activeBridge) throw new Error('UI runtime bridge has not been registered yet.');
  return activeBridge;
}

export function subscribeUiRuntimeBridge(listener: BridgeRegistrationListener): () => void {
  registrationListeners.add(listener);
  listener(activeBridge);
  return () => {
    registrationListeners.delete(listener);
  };
}

export function resetUiRuntimeBridgeForTests(): void {
  registerUiRuntimeBridge(null);
}
