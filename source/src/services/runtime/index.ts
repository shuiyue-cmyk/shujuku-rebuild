/**
 * Headless runtime facade: composes settings, state store, send leases, event
 * orchestration, table update execution and global compatibility globals.
 *
 * Zero Vue/Pinia/DOM imports; safe to run in tests and inside the extension
 * bundle. UI layers consume this module through `initializeRuntime()` and the
 * exported helpers below.
 */

import type { ChatMessageRole } from '../../core/types/ai';
import type { ChatMessage } from '../../core/types/host';
import type { AutoLoopState } from '../../core/types/plot';
import { createDefaultSettings } from '../../core/defaults/settings';
import type { UnbirthSettings, WorldbookConfig } from '../../core/types/settings';
import type { IsolationTagData } from '../../core/types/storage';
import type { TableDatabase } from '../../core/types/table';
import { deepClone } from '../../core/utils/json';
import { logWarn } from '../../core/utils/logger';
import { saveChatDebounced } from '../../data/storage/chat-history';
import { getCharacterSettingsOverride, readProfileTemplate } from '../../data/storage/config-storage';
import { readIsolatedSlot, writeIsolatedSlot } from '../../data/storage/frame-codec';
import {
  getCurrentCharacterScopeKey,
  getCurrentIsolationKey,
} from '../../data/storage/isolation-repo';
import { getActiveProfileCode } from '../../data/storage/profile-repo';
import type { SqliteExecutorLike } from '../../data/sqlite/sync-bridge';
import { applySqlMutations, loadDatabaseIntoSqlite } from '../../data/sqlite/sync-bridge';
import { SqliteEngine } from '../../data/sqlite/sqlite-engine';
import { createChatGateway, type ChatGateway } from '../../data/gateways/chat-gateway';
import { AiClient, JSON_OBJECT_RESPONSE_FORMAT } from '../ai';
import { ContentOptimizationService } from '../optimization';
import { AutoLoopController, readFlightModeState } from '../plot';
import type { GenerateInterceptorDeps } from '../plot/interceptor';
import {
  TableUpdateOrchestrator,
  TableUpdateScheduler,
  collectScheduleSummaryFromFrames,
  getLatestAiMessageIndex,
  replayFramesToFloorDetailed,
  type SaveDbToFloorPayload,
  type SqlReplayApplier,
  type TableFillScheduleSettings,
  type TableUpdatePlan,
  type TableUpdateProgressEvent,
  type TableUpdateRunResult,
} from '../table';
import { ChatTemplateScopeService, TemplatePresetService, normalizePresetSelectionName } from '../template';
import { createGatewayWorldbookStore, isDatabaseGeneratedEntry, resolveInjectionTarget, syncWorldbook } from '../worldbook';
import { deleteWorldbookEntries } from '../../data/gateways/worldbook-gateway';
import {
  EventOrchestrator,
  type AutoUpdateSchedulerPort,
  type DatabaseLoadContext,
  type EventOrchestratorTimers,
  type OptimizationAutoRunContext,
  type WorldbookSyncContext,
} from './event-orchestrator';
import {
  installGlobalApi,
  type GlobalApiHandle,
  type GlobalApiRuntime,
  type PublicTableHistoryResult,
  type RunSqlOptions,
  type RuntimeUiSurface,
  type SqlApiResult,
} from './global-api';
import { SendLeaseManager } from './send-lease';
import {
  SettingsService,
  type ImportSettingsResult,
  type SaveSettingsResult,
  type SettingsWriteResult,
} from './settings-service';
import { RuntimeStateStore, type RuntimeSnapshot, type RuntimeUiEvent } from './state-store';

export * from './state-store';
export * from './settings-service';
export * from './send-lease';
export * from './event-orchestrator';
export * from './global-api';

export type UpdateRunnerPort = (plan: TableUpdatePlan, signal: AbortSignal) => Promise<TableUpdateRunResult>;

export interface UnbirthRuntimeOptions {
  store?: RuntimeStateStore;
  settingsService?: SettingsService;
  sendLease?: SendLeaseManager;
  hostEventBus?: import('../../core/host/events').HostEventBus;
  chatGateway?: ChatGateway;
  uiSurface?: RuntimeUiSurface | null;
  autoLoop?: AutoLoopController | null;
  autoUpdateScheduler?: AutoUpdateSchedulerPort;
  sqlEngine?: SqliteExecutorLike;
  sqlApplier?: SqlReplayApplier;
  aiClient?: AiClient;
  optimizer?: (context: OptimizationAutoRunContext) => Promise<unknown> | unknown;
  updateRunner?: UpdateRunnerPort;
  worldbookSync?: (context: WorldbookSyncContext) => Promise<unknown> | unknown;
  loadDatabase?: (context: DatabaseLoadContext) => Promise<TableDatabase | null> | TableDatabase | null;
  getActiveTemplate?: () => TableDatabase | null;
  timers?: EventOrchestratorTimers;
  rebuildDelayMs?: number;
  newMessageDebounceMs?: number;
  mutationDebounceMs?: number;
  installGlobals?: boolean;
  characterScopeKey?: () => string;
}

export interface RuntimeHandle {
  dispose(): void;
}

export interface UnbirthRuntime extends RuntimeHandle, GlobalApiRuntime {
  readonly events: EventOrchestrator;
  readonly scheduler: AutoUpdateSchedulerPort;
  readonly globalApi: GlobalApiHandle | null;
  getState(): RuntimeSnapshot;
  getSettings(): UnbirthSettings;
  getChatScope(): { chatId: string; isolationKey: string };
  transactSettings(fields: readonly string[], mutate: (settings: UnbirthSettings) => void): SettingsWriteResult;
  reloadSettings(): void;
  saveSettings(): SaveSettingsResult;
  onRuntimeEvent(listener: (event: RuntimeUiEvent) => void): () => void;
  setUiSurface(surface: RuntimeUiSurface | null): void;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return String(error ?? '').trim() || '未知错误';
}

function normalizeChatRole(role: string): ChatMessageRole {
  const normalized = String(role ?? '').trim().toLowerCase();
  if (normalized === 'system' || normalized === 'assistant' || normalized === 'tool') return normalized;
  return 'user';
}

function normalizeSqlParams(params: unknown): Array<string | number | null> | undefined {
  if (!Array.isArray(params)) return undefined;
  return params.map((item) => {
    if (item === undefined || item === null) return null;
    if (typeof item === 'number') return Number.isFinite(item) ? item : String(item);
    if (typeof item === 'boolean') return item ? 1 : 0;
    return String(item);
  });
}

function isReadSql(statement: string): boolean {
  const stripped = statement
    .replace(/^\s*(?:--[^\n]*\n|\/\*[\s\S]*?\*\/\s*)*/g, '')
    .trim()
    .toLowerCase();
  return stripped.startsWith('select')
    || stripped.startsWith('pragma')
    || stripped.startsWith('explain')
    || stripped.startsWith('with')
    || stripped.startsWith('values');
}

function buildScheduleSettings(settings: UnbirthSettings): TableFillScheduleSettings {
  return {
    autoUpdateEnabled: settings.autoUpdateEnabled,
    autoUpdateThreshold: settings.autoUpdateThreshold,
    autoUpdateFrequency: settings.autoUpdateFrequency,
    autoUpdateTokenThreshold: settings.autoUpdateTokenThreshold,
    updateBatchSize: settings.updateBatchSize,
    skipUpdateFloors: settings.skipUpdateFloors,
    maxConcurrentGroups: settings.maxConcurrentGroups,
    manualUpdateBatchSize: settings.manualUpdateBatchSize ?? settings.updateBatchSize,
    manualUpdateContextDepth: settings.manualUpdateContextDepth ?? settings.autoUpdateThreshold,
    tableMaxRetries: settings.tableMaxRetries ?? 3,
    tableFillMinResponseLength: settings.tableFillMinResponseLength,
  };
}

function createReplaySqlApplier(engine: SqliteExecutorLike): SqlReplayApplier {
  return (state, operation) => {
    if (operation.kind === 'sql_sheet_batch' || operation.kind === 'sql_batch') {
      return applySqlMutations(engine, state, operation.statements, {
        validateDml: false,
        allowSchemaStatements: true,
      }).database;
    }
    if (operation.kind === 'table_edit_dsl') {
      return applySqlMutations(engine, state, operation.text, {
        validateDml: false,
        allowSchemaStatements: true,
      }).database;
    }
    throw new Error(`[Runtime] 不支持的 SQL 回放操作：${operation.kind}`);
  };
}

function downloadJsonFile(filename: string, data: unknown): boolean {
  try {
    if (typeof document === 'undefined' || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
      return false;
    }
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = filename;
    anchor.style.display = 'none';
    (document.body ?? document.documentElement)?.appendChild(anchor);
    try {
      anchor.click();
    } finally {
      anchor.remove();
      setTimeout(() => {
        try {
          URL.revokeObjectURL(url);
        } catch {
          // URL already revoked or environment torn down.
        }
      }, 1000);
    }
    return true;
  } catch {
    return false;
  }
}

function resolveWorldbookInjectionTarget(current: UnbirthSettings): string | undefined {
  try {
    return getCharacterSettingsOverride(current, getCurrentCharacterScopeKey())?.worldbookConfig?.injectionTarget
      ?? current.worldbookConfig?.injectionTarget;
  } catch {
    return current.worldbookConfig?.injectionTarget;
  }
}

let currentRuntime: UnbirthRuntime | null = null;

export function createUnbirthRuntime(options: UnbirthRuntimeOptions = {}): UnbirthRuntime {
  const store = options.store ?? new RuntimeStateStore();
  const settings = options.settingsService ?? new SettingsService({ characterScopeKey: options.characterScopeKey });
  if (!settings.isLoaded()) settings.load();
  const chatGateway = options.chatGateway ?? createChatGateway();
  const sendLease = options.sendLease ?? new SendLeaseManager();
  const aiClient = options.aiClient ?? new AiClient({ getSettings: () => settings.getSettings() });

  let uiSurface: RuntimeUiSurface | null = options.uiSurface ?? null;
  let globalApi: GlobalApiHandle | null = null;
  let disposed = false;

  const resolveIsolationKey = (): string => getCurrentIsolationKey(settings.getSettings());

  const presetService = new TemplatePresetService();
  const templateScope = new ChatTemplateScopeService(presetService, {
    getGlobalTemplate: () => {
      try {
        return readProfileTemplate(getActiveProfileCode());
      } catch {
        return null;
      }
    },
    getGlobalPresetName: () => settings.getSettings().currentTemplatePresetName,
    getIsolationKey: () => resolveIsolationKey(),
    getChatArray: () => chatGateway.getChatMessages(),
  });

  const resolveActiveTemplate = (): TableDatabase | null => {
    try {
      const chat = chatGateway.getChatMessages();
      return templateScope.resolveActiveTemplate({ chat, isolationKey: resolveIsolationKey() }).template;
    } catch (error) {
      logWarn('[Runtime] 解析当前模板失败，回退空模板:', error);
      return null;
    }
  };
  const getActiveTemplate = options.getActiveTemplate ?? resolveActiveTemplate;

  // ── SQLite engine / replay applier ────────────────────────────────────────

  let ownedEngine: SqliteEngine | null = null;
  let enginePromise: Promise<SqliteExecutorLike | null> | null = null;

  const ensureEngine = async (): Promise<SqliteExecutorLike | null> => {
    if (options.sqlEngine) return options.sqlEngine;
    if (ownedEngine?.isOpen()) return ownedEngine;
    if (!enginePromise) {
      enginePromise = (async () => {
        try {
          const engine = new SqliteEngine();
          await engine.open();
          ownedEngine = engine;
          return engine;
        } catch (error) {
          logWarn('[Runtime] SQLite 引擎初始化失败:', error);
          enginePromise = null;
          return null;
        }
      })();
    }
    return enginePromise;
  };

  const resolveSqlApplier = async (): Promise<SqlReplayApplier | undefined> => {
    if (options.sqlApplier) return options.sqlApplier;
    if (options.sqlEngine) return createReplaySqlApplier(options.sqlEngine);
    const engine = await ensureEngine();
    return engine ? createReplaySqlApplier(engine) : undefined;
  };

  const loadDatabase = async (context: DatabaseLoadContext): Promise<TableDatabase | null> => {
    if (options.loadDatabase) return options.loadDatabase(context);
    if (!Array.isArray(context.chat) || context.chat.length === 0) return null;
    const applier = await resolveSqlApplier();
    const result = replayFramesToFloorDetailed(
      context.chat,
      context.isolationKey,
      context.chat.length - 1,
      context.template,
      applier ? { sqlApplier: applier } : {},
    );
    return result.data ?? null;
  };

  // ── Flight mode / worldbook / optimization ────────────────────────────────

  const isFlightModeActive = (): boolean => {
    try {
      return readFlightModeState(chatGateway.getChatMessages(), resolveIsolationKey())?.enabled === true;
    } catch {
      return false;
    }
  };

  const syncWorldbookWithDatabase = async (
    database: TableDatabase | null,
    trigger: WorldbookSyncContext['trigger'],
  ): Promise<unknown> => {
    if (options.worldbookSync) {
      return options.worldbookSync({
        chatId: chatGateway.getChatId(),
        isolationKey: resolveIsolationKey(),
        database,
        chat: chatGateway.getChatMessages(),
        trigger,
      });
    }
    if (!database) return { status: 'no-target' };
    const current = settings.getSettings();
    let worldbookConfig: WorldbookConfig | undefined;
    try {
      worldbookConfig = getCharacterSettingsOverride(current, getCurrentCharacterScopeKey())?.worldbookConfig;
    } catch {
      worldbookConfig = undefined;
    }
    try {
      return await syncWorldbook({
        database,
        isolationCode: current.dataIsolationCode,
        isolationEnabled: current.dataIsolationEnabled,
        injectionTarget: worldbookConfig?.injectionTarget,
        outlineEntryEnabled: worldbookConfig?.outlineEntryEnabled,
        zeroTkOccupyMode: worldbookConfig?.zeroTkOccupyMode,
        summaryVectorIndexModeEnabled: worldbookConfig?.summaryVectorIndexModeEnabled ?? current.summaryVectorIndexModeDefault,
        knownCustomEntryNames: current.knownCustomEntryNames,
        chatIdentifier: chatGateway.getChatId(),
      });
    } catch (error) {
      logWarn('[Runtime] 世界书同步失败:', error);
      return { status: 'failed', error: errorMessage(error) };
    }
  };

  let optimizerService: ContentOptimizationService | null = null;
  const getOptimizerService = (): ContentOptimizationService => {
    if (!optimizerService) {
      optimizerService = new ContentOptimizationService({
        ai: {
          complete: async (messages, opts) => {
            const response = await aiClient.complete({
              messages: messages.map((message) => ({
                role: normalizeChatRole(message.role),
                content: message.content,
              })),
              ...(opts.presetName ? { presetName: opts.presetName } : {}),
              ...(opts.signal ? { signal: opts.signal } : {}),
              ...(opts.needsJsonFormat ? { responseFormat: { ...JSON_OBJECT_RESPONSE_FORMAT } } : {}),
              namespace: 'content-replace',
            });
            return response.text;
          },
        },
        chat: {
          getChatKey: () => chatGateway.getChatId(),
          getMessages: () => chatGateway.getChatMessages(),
          saveMessage: (index, patch) => chatGateway.updateMessage(index, { mes: patch.mes, extra: patch.extra }),
        },
      });
    }
    return optimizerService;
  };

  const runOptimization = async (context: OptimizationAutoRunContext): Promise<unknown> => {
    if (isFlightModeActive()) return null;
    const config = settings.getSettings().contentOptimizationSettings;
    if (!config?.enabled) return null;
    return getOptimizerService().autoOptimizeAfterGeneration(context.messageIndex, {
      config,
      signal: context.signal,
    });
  };

  // ── Table update execution ────────────────────────────────────────────────

  let activeUpdateController: AbortController | null = null;
  let lastSqlError: unknown = null;

  const persistDbToFloor = (payload: SaveDbToFloorPayload): void => {
    const chat = chatGateway.getChatMessages();
    const isolationKey = resolveIsolationKey();
    const message = chat[payload.targetMessageIndex];
    let persisted = false;
    if (message) {
      try {
        const existing = readIsolatedSlot(message, isolationKey);
        const slot: IsolationTagData = {
          independentData: existing?.independentData ?? {},
          modifiedKeys: existing?.modifiedKeys ?? [],
          updateGroupKeys: existing?.updateGroupKeys ?? [],
          ...(existing ?? {}),
          storageFrame: payload.delta,
          _acu_storage_version: 2,
        };
        persisted = writeIsolatedSlot(message, isolationKey, slot);
        if (persisted) saveChatDebounced();
      } catch (error) {
        logWarn('[Runtime] 写入表格存储帧失败:', error);
      }
    }
    store.setState({ currentDb: payload.nextDb });
    store.emit('table-updated', { persisted, data: payload.nextDb });
  };

  const applyProgressEvent = (event: TableUpdateProgressEvent): void => {
    const running = event.kind !== 'run_complete' && event.kind !== 'run_aborted';
    const total = event.totalGroups ?? 0;
    const done = event.completedGroups ?? 0;
    const progress = total > 0 ? Math.max(0, Math.min(1, done / total)) : null;
    store.setState({
      isUpdating: running,
      updateProgress: {
        running,
        action: event.mode,
        message: event.message ?? '',
        progress,
        runId: event.runId,
        mode: event.mode,
      },
      ...(event.kind === 'run_complete' && event.error ? { lastError: event.error } : {}),
    });
  };

  const executeUpdatePlan = async (
    plan: TableUpdatePlan,
    signal: AbortSignal,
  ): Promise<TableUpdateRunResult> => {
    if (options.updateRunner) return options.updateRunner(plan, signal);
    const engine = await ensureEngine();
    const orchestrator = new TableUpdateOrchestrator({
      aiComplete: (request) => aiClient.complete(request),
      loadCurrentDb: () => refreshDatabase(),
      saveDbToFloor: (payload) => {
        persistDbToFloor(payload);
      },
      onProgress: applyProgressEvent,
      syncWorldbook: async () => {
        await syncWorldbookWithDatabase(store.getState().currentDb, 'update');
      },
      sqlEngineFactory: engine ? () => engine : undefined,
      sqlite: Boolean(engine),
    });
    return orchestrator.run(plan, signal);
  };

  const runWithUpdateState = async (
    action: string,
    plan: TableUpdatePlan,
    externalSignal?: AbortSignal,
  ): Promise<TableUpdateRunResult | null> => {
    if (action === 'auto' && isFlightModeActive()) return null;
    const controller = new AbortController();
    activeUpdateController = controller;
    const onExternalAbort = (): void => controller.abort();
    externalSignal?.addEventListener('abort', onExternalAbort, { once: true });
    if (externalSignal?.aborted) controller.abort();
    store.setState({
      isUpdating: true,
      lastError: null,
      updateProgress: {
        running: true,
        action,
        message: '准备填表…',
        progress: null,
        runId: null,
        mode: action,
      },
    });
    try {
      const result = await executeUpdatePlan(plan, controller.signal);
      const success = result.success === true;
      const firstError = result.errors?.[0] ?? null;
      store.setState({
        isUpdating: false,
        updateProgress: {
          running: false,
          action,
          message: success ? '填表完成。' : (firstError ?? '填表结束。'),
          progress: success ? 1 : null,
          runId: result.runId ?? null,
          mode: action,
        },
        ...(success ? {} : firstError ? { lastError: firstError } : {}),
      });
      return result;
    } catch (error) {
      const message = errorMessage(error);
      store.setState({
        isUpdating: false,
        updateProgress: {
          running: false,
          action,
          message,
          progress: null,
          runId: null,
          mode: action,
        },
        lastError: message,
      });
      return null;
    } finally {
      externalSignal?.removeEventListener('abort', onExternalAbort);
      if (activeUpdateController === controller) activeUpdateController = null;
    }
  };

  const refreshDatabase = async (): Promise<TableDatabase | null> => {
    const chat = chatGateway.getChatMessages();
    const chatId = chatGateway.getChatId();
    const isolationKey = resolveIsolationKey();
    const template = getActiveTemplate();
    let database: TableDatabase | null = null;
    try {
      database = (await loadDatabase({ chat, isolationKey, template, chatId })) ?? null;
    } catch (error) {
      store.setError(errorMessage(error), error);
    }
    const flightMode = readFlightModeState(chat, isolationKey);
    store.setState({
      currentChatId: chatId,
      isolationKey,
      currentDb: database,
      activeTemplate: template,
      flightMode,
    });
    return database;
  };

  const syncWorldbookNow = async (): Promise<unknown> => {
    const database = await refreshDatabase();
    return syncWorldbookWithDatabase(database, 'manual');
  };

  const runManualUpdate = async (): Promise<boolean> => {
    const release = sendLease.beginOperation('table-fill');
    if (!release) return false;
    try {
      const current = settings.getSettings();
      const chat = chatGateway.getChatMessages();
      const targetMessageIndex = getLatestAiMessageIndex(chat);
      if (targetMessageIndex < 0) return false;
      const sheetKeys = current.hasManualSelection
        && Array.isArray(current.manualSelectedTables)
        && current.manualSelectedTables.length > 0
        ? [...current.manualSelectedTables]
        : undefined;
      const plan: TableUpdatePlan = {
        mode: 'manual',
        targetMessageIndex,
        chat,
        ...(sheetKeys ? { sheetKeys } : {}),
        settings: buildScheduleSettings(current),
        ...(current.tableApiPreset ? { presetName: current.tableApiPreset } : {}),
        apiPresetOverridesByName: current.tableApiPresetOverridesByName,
        manualContextDepth: current.manualUpdateContextDepth ?? current.autoUpdateThreshold,
      };
      const result = await runWithUpdateState('manual', plan);
      return result?.success === true;
    } finally {
      release();
    }
  };

  const scheduler: AutoUpdateSchedulerPort = options.autoUpdateScheduler ?? new TableUpdateScheduler({
    runUpdate: async (context) => {
      if (isFlightModeActive()) return null;
      const release = sendLease.beginOperation('table-fill');
      if (!release) return null;
      try {
        const current = settings.getSettings();
        const lastFilledAiFloorBySheet: Record<string, number> = {};
        for (const sheet of context.trigger.sheets) {
          if (Number.isFinite(sheet.lastFilledAiFloor)) {
            lastFilledAiFloorBySheet[sheet.sheetKey] = sheet.lastFilledAiFloor;
          }
        }
        const plan: TableUpdatePlan = {
          mode: 'auto',
          targetMessageIndex: context.targetMessageIndex,
          chat: chatGateway.getChatMessages(),
          aiMessageIndices: context.trigger.effectiveAiMessageIndices,
          lastFilledAiFloorBySheet,
          sheetKeys: context.trigger.triggeredSheetKeys,
          settings: context.settings,
          chatEpoch: context.chatEpoch,
          ...(current.tableApiPreset ? { presetName: current.tableApiPreset } : {}),
          apiPresetOverridesByName: current.tableApiPresetOverridesByName,
        };
        return await runWithUpdateState('auto', plan, context.signal);
      } finally {
        release();
      }
    },
    getChat: () => chatGateway.getChatMessages(),
    getSettings: () => buildScheduleSettings(settings.getSettings()),
    loadDatabase: () => refreshDatabase(),
    getLastFilledAiFloorBySheet: () => {
      try {
        const summary = collectScheduleSummaryFromFrames(
          chatGateway.getChatMessages(),
          resolveIsolationKey(),
        );
        const result: Record<string, number> = {};
        for (const [sheetKey, value] of Object.entries(summary)) {
          if (typeof value?.lastFilledAiFloor === 'number') result[sheetKey] = value.lastFilledAiFloor;
        }
        return result;
      } catch {
        return {};
      }
    },
    onEvent: (event) => {
      if (event.kind === 'run_failed') store.setError(event.error ?? '自动填表失败。');
    },
    onError: (error) => store.setError(errorMessage(error), error),
  });

  // ── SQL / history ─────────────────────────────────────────────────────────

  const runSql = async (
    sql: string,
    params?: unknown[],
    sqlOptions?: RunSqlOptions,
  ): Promise<SqlApiResult> => {
    const statement = String(sql ?? '').trim();
    if (!statement) {
      const error = 'sql is required.';
      lastSqlError = { message: error, at: Date.now() };
      return { success: false, error };
    }
    const engine = await ensureEngine();
    if (!engine) {
      const error = 'SQLite 引擎不可用。';
      lastSqlError = { message: error, sql: statement, at: Date.now() };
      return { success: false, error };
    }
    const database = await refreshDatabase();
    if (!database) {
      const error = '未找到当前表格数据。';
      lastSqlError = { message: error, sql: statement, at: Date.now() };
      return { success: false, error };
    }
    const mode = sqlOptions?.mode ?? (isReadSql(statement) ? 'query' : 'mutation');
    try {
      if (mode === 'query') {
        loadDatabaseIntoSqlite(engine, database);
        const queryResult = engine.query(statement, normalizeSqlParams(params));
        const columns = Array.isArray(queryResult.columns) ? queryResult.columns : [];
        const values = Array.isArray(queryResult.values) ? queryResult.values : [];
        const rows = values.map((row) => {
          const record: Record<string, unknown> = {};
          columns.forEach((column, index) => {
            record[column] = row[index] ?? null;
          });
          return record;
        });
        return { success: true, type: 'query', columns, values, rows, sql: statement };
      }
      const applied = applySqlMutations(engine, database, statement, {
        validateDml: sqlOptions?.strictDml === true,
        allowSchemaStatements: false,
      });
      store.setState({ currentDb: applied.database });
      store.emit('table-updated', { persisted: false, data: applied.database });
      return {
        success: true,
        type: 'mutation',
        database: applied.database,
        affectedSheetKeys: applied.affectedSheetKeys,
        statements: applied.statements,
        sql: statement,
      };
    } catch (error) {
      const message = errorMessage(error);
      lastSqlError = { message, sql: statement, at: Date.now() };
      return { success: false, error: message };
    }
  };

  const exportTableSnapshotsAtMessages = async (messageIndices: unknown): Promise<PublicTableHistoryResult> => {
    if (
      !Array.isArray(messageIndices)
      || messageIndices.some((index) => !Number.isSafeInteger(index) || Number(index) < 0)
    ) {
      return { success: false, code: 'invalid_message_indices', error: 'messageIndices 必须是非负整数消息索引数组。' };
    }
    const indices = Array.from(new Set(messageIndices.map((index) => Number(index))));
    if (indices.length === 0) return { success: true, snapshots: [] };

    const applier = await resolveSqlApplier();
    const chat = chatGateway.getChatMessages();
    const chatId = chatGateway.getChatId();
    if (!chatId || !Array.isArray(chat)) {
      return { success: false, code: 'host_unavailable', error: '当前聊天尚未就绪。' };
    }
    if (indices.some((index) => index >= chat.length)) {
      return { success: false, code: 'invalid_message_indices', error: '消息索引超出当前聊天范围。' };
    }
    const isolationKey = resolveIsolationKey();
    try {
      const snapshots = indices.map((messageIndex) => {
        const result = replayFramesToFloorDetailed(
          chat,
          isolationKey,
          messageIndex,
          null,
          applier ? { sqlApplier: applier } : {},
        );
        if (!result.data) throw new Error(`未取得消息 ${messageIndex} 的历史快照。`);
        return { messageIndex, data: deepClone(result.data) };
      });
      return { success: true, snapshots };
    } catch (error) {
      return { success: false, code: 'replay_failed', error: errorMessage(error) };
    }
  };

  // ── Event orchestration ───────────────────────────────────────────────────

  const events = new EventOrchestrator({
    store,
    settings,
    eventBus: options.hostEventBus,
    chatGateway,
    getIsolationKey: resolveIsolationKey,
    getActiveTemplate,
    loadDatabase: options.loadDatabase ?? loadDatabase,
    sqlApplier: options.sqlApplier,
    syncWorldbook: (context) => syncWorldbookWithDatabase(context.database, context.trigger),
    runOptimization: options.optimizer ?? runOptimization,
    scheduler,
    autoLoop: options.autoLoop ?? null,
    sendLease,
    readFlightMode: (chat, isolationKey) => readFlightModeState(chat, isolationKey),
    isFlightModeActive,
    timers: options.timers,
    rebuildDelayMs: options.rebuildDelayMs,
    newMessageDebounceMs: options.newMessageDebounceMs,
    mutationDebounceMs: options.mutationDebounceMs,
  });

  // ── Runtime object ────────────────────────────────────────────────────────

  let unsubscribeSettings: () => void = () => undefined;

  const runtime: UnbirthRuntime = {
    store,
    settings,
    sendLease,
    events,
    scheduler,
    get globalApi() {
      return globalApi;
    },
    getChatGateway: () => chatGateway,
    getState: () => store.getState(),
    getSettings: () => settings.getSettings(),
    getCurrentDb: () => store.getState().currentDb,
    setCurrentDb: (database) => {
      store.setState({ currentDb: database });
      store.emit('table-updated', { persisted: false, data: database });
    },
    getChatScope: () => ({
      chatId: chatGateway.getChatId() || store.getState().currentChatId,
      isolationKey: resolveIsolationKey() || store.getState().isolationKey,
    }),
    updateSettings: (patch, updateOptions) => settings.updateSettings(patch, updateOptions),
    transactSettings: (fields, mutate) => settings.transact(fields, mutate),
    saveSettings: () => settings.save(),
    reloadSettings: () => {
      settings.reload();
    },
    refreshDatabase,
    exportTableSnapshotsAtMessages,
    syncWorldbookNow,
    runManualUpdate,
    runSql,
    getLastSqlError: () => lastSqlError,
    stopAll: () => {
      store.bumpStopEpoch();
      sendLease.onGenerationStopped();
      activeUpdateController?.abort();
      events.abortOptimization('stop_all');
      scheduler.onChatChanged();
      options.autoLoop?.stop?.('manual');
      store.setState({
        isUpdating: false,
        updateProgress: {
          running: false,
          action: 'stop',
          message: '已停止所有任务。',
          progress: null,
          runId: null,
          mode: null,
        },
      });
    },
    cancelOptimization: () => events.abortOptimization('manual'),
    onRuntimeEvent: (listener) => store.on('ui-event', listener),
    setUiSurface: (surface) => {
      uiSurface = surface;
    },
    getUiSurface: () => uiSurface,
    callAi: async (messages, options = {}) => {
      const normalized = messages.map((message) => {
        const record = (message && typeof message === 'object' ? message : {}) as Record<string, unknown>;
        return {
          role: normalizeChatRole(String(record.role ?? 'user')),
          content: String(record.content ?? ''),
        };
      });
      const presetName = typeof options.presetName === 'string' ? options.presetName.trim() : '';
      const maxTokensRaw = options.max_tokens ?? options.maxTokens;
      const maxTokens = maxTokensRaw === undefined || !Number.isFinite(Number(maxTokensRaw))
        ? undefined
        : Math.max(1, Math.floor(Number(maxTokensRaw)));
      const response = await aiClient.complete({
        messages: normalized,
        ...(presetName ? { presetName } : {}),
        ...(maxTokens !== undefined ? { maxTokens } : {}),
        namespace: 'worldbook-ai',
      });
      return response.text.trim() || null;
    },
    getTemplatePresetNames: () => presetService.listNames(),
    getTableTemplate: (options = {}) => {
      const scope = String(options.scope ?? 'chat') === 'global' ? 'global' : 'chat';
      const presetName = typeof options.presetName === 'string' ? options.presetName : undefined;
      const resolved = templateScope.resolveTemplateForExport(scope, {
        ...(presetName ? { selectedPresetName: presetName } : {}),
        allowRuntimeFallback: scope !== 'global',
      });
      if (resolved) return resolved.template;
      if (scope !== 'global') {
        const fallback = templateScope.resolveTemplateForExport('global', {
          ...(presetName ? { selectedPresetName: presetName } : {}),
          allowRuntimeFallback: true,
        });
        return fallback?.template ?? null;
      }
      return null;
    },
    switchTemplatePreset: async (presetName, options = {}) => {
      const scope = String(options.scope ?? 'global') === 'chat' ? 'chat' : 'global';
      const name = normalizePresetSelectionName(presetName);
      const template = presetService.resolvePresetTemplate(name);
      if (!template) {
        return {
          success: false,
          scope,
          message: `${scope === 'global' ? '全局模板预设' : '当前聊天模板预设'}切换失败：未找到预设「${name || '默认预设'}」`,
          error: 'preset_not_found',
        };
      }
      if (scope === 'chat') {
        const state = templateScope.setChatOverride(chatGateway.getChatMessages(), resolveIsolationKey(), {
          template,
          presetName: name,
          source: 'api',
        });
        if (!state) return { success: false, scope, message: '模板预设切换失败：当前聊天不可用。' };
      } else {
        const result = settings.transact(['currentTemplatePresetName'], (draft) => {
          draft.currentTemplatePresetName = name;
        });
        if (!result.ok) return { success: false, scope, message: '模板预设切换失败：设置保存失败。' };
      }
      await refreshDatabase();
      return {
        success: true,
        scope,
        message: `${scope === 'global' ? '全局模板预设' : '当前聊天模板预设'}已切换：${name || '默认预设'}`,
      };
    },
    exportTemplate: async (options = {}) => {
      const scope = String(options.scope ?? 'chat') === 'global' ? 'global' : 'chat';
      const presetName = typeof options.presetName === 'string' ? options.presetName : undefined;
      const resolved = templateScope.resolveTemplateForExport(scope, {
        ...(presetName ? { selectedPresetName: presetName } : {}),
        allowRuntimeFallback: true,
      });
      if (!resolved) return false;
      return downloadJsonFile('TavernDB_Template.json', resolved.template);
    },
    importTemplate: async (input, options = {}) => {
      if (input === undefined || input === null) return false;
      let parsed: ReturnType<TemplatePresetService['parseImportedTemplate']>;
      try {
        parsed = presetService.parseImportedTemplate(input);
      } catch {
        return false;
      }
      const requestedName = typeof options.presetName === 'string' ? options.presetName.trim() : '';
      const scope = String(options.scope ?? (requestedName ? 'global' : 'chat'));
      if (scope === 'global' || requestedName) {
        const result = presetService.importJson(parsed.template, {
          name: requestedName || parsed.name || undefined,
          overwrite: options.overwrite === true,
        });
        return result.saved;
      }
      const state = templateScope.setChatOverride(chatGateway.getChatMessages(), resolveIsolationKey(), {
        template: parsed.template,
        presetName: parsed.name ?? '',
        source: 'api_import_template',
      });
      if (!state) return false;
      await refreshDatabase();
      return true;
    },
    exportJsonData: async () => {
      const database = store.getState().currentDb ?? await refreshDatabase();
      if (!database) return false;
      return downloadJsonFile('TavernDB_Data.json', database);
    },
    exportCombinedSettings: async () => {
      const template = resolveActiveTemplate();
      const payload = {
        settings: JSON.parse(settings.exportSettingsJson()) as unknown,
        ...(template ? { template } : {}),
      };
      return downloadJsonFile('TavernDB_Combined_Settings.json', payload);
    },
    importCombinedSettings: async (payload) => {
      let parsed: unknown = payload;
      if (typeof payload === 'string') {
        try {
          parsed = JSON.parse(payload);
        } catch {
          return false;
        }
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
      const record = parsed as Record<string, unknown>;
      const settingsSource = record.settings && typeof record.settings === 'object' && !Array.isArray(record.settings)
        ? record.settings
        : record;
      const imported = settings.importSettingsJson(JSON.stringify(settingsSource));
      if (!imported.ok) return false;
      const templateSource = record.template ?? record.templateObj ?? record.templateStr;
      if (templateSource !== undefined) {
        const snapshot = presetService.parseImportedTemplate(templateSource);
        const state = templateScope.setChatOverride(chatGateway.getChatMessages(), resolveIsolationKey(), {
          template: snapshot.template,
          presetName: '',
          source: 'import_combined',
        });
        if (!state) return false;
        await refreshDatabase();
      }
      return true;
    },
    resetAllDefaults: async () => {
      const result = settings.importSettingsJson(JSON.stringify(createDefaultSettings()));
      if (result.ok) await refreshDatabase();
      return result.ok;
    },
    deleteInjectedEntries: async () => {
      const current = settings.getSettings();
      const worldbookStore = createGatewayWorldbookStore();
      const book = await resolveInjectionTarget(worldbookStore, {
        injectionTarget: resolveWorldbookInjectionTarget(current),
      });
      if (!book) return false;
      await deleteWorldbookEntries(book, (entry) => isDatabaseGeneratedEntry(entry));
      if (Array.isArray(current.knownCustomEntryNames) && current.knownCustomEntryNames.length > 0) {
        settings.transact(['knownCustomEntryNames'], (draft) => {
          draft.knownCustomEntryNames = [];
        });
      }
      return true;
    },
    getInterceptorDeps: (): GenerateInterceptorDeps => ({
      getPlotSettings: () => settings.getSettings().plotSettings as unknown as import('../plot/plot-service').PlotSettingsLike,
      getPlotBindings: () => settings.getSettings().plotPresetBindings,
      getDecisionRecallSettings: () => settings.getSettings().decisionRecallSettings,
      getChatId: () => chatGateway.getChatId(),
      getIsolationKey: () => resolveIsolationKey(),
      isFlightModeActive: () => isFlightModeActive(),
      ai: { complete: (request) => aiClient.complete(request) },
      onWarning: (message) => logWarn('[发送拦截]', message),
      abort: () => {
        chatGateway.stopGeneration();
      },
    }),
    dispose: () => {
      if (disposed) return;
      disposed = true;
      unsubscribeSettings();
      events.dispose();
      scheduler.dispose?.();
      globalApi?.dispose();
      globalApi = null;
      settings.dispose();
      store.dispose();
      sendLease.dispose();
      activeUpdateController?.abort();
      try {
        ownedEngine?.close();
      } catch {
        // Engine teardown is best-effort.
      }
      ownedEngine = null;
      enginePromise = null;
      if (currentRuntime === runtime) currentRuntime = null;
    },
  };

  unsubscribeSettings = settings.subscribe((_current, meta) => {
    const isolationKey = resolveIsolationKey();
    if (store.getState().isolationKey !== isolationKey) store.setState({ isolationKey });
    store.emit('settings-changed', { source: meta.source });
    store.emitUiEvent({ type: 'settings-changed', source: meta.source });
  });

  if (options.installGlobals !== false) {
    globalApi = installGlobalApi(runtime);
  }
  events.start();
  currentRuntime = runtime;
  return runtime;
}

export function getRuntime(): UnbirthRuntime | null {
  return currentRuntime;
}

export function initializeRuntime(options?: UnbirthRuntimeOptions): RuntimeHandle {
  if (currentRuntime) return currentRuntime;
  return createUnbirthRuntime(options);
}

export function disposeRuntime(): void {
  const runtime = currentRuntime;
  currentRuntime = null;
  runtime?.dispose();
}

function requireRuntime(): UnbirthRuntime {
  if (!currentRuntime) throw new Error('Unbirth runtime 尚未初始化。');
  return currentRuntime;
}

export function getSettings(): UnbirthSettings {
  return requireRuntime().getSettings();
}

export function getChatScope(): { chatId: string; isolationKey: string } {
  return requireRuntime().getChatScope();
}

export function transactSettings(
  fields: readonly string[],
  mutate: (settings: UnbirthSettings) => void,
): SettingsWriteResult {
  return requireRuntime().transactSettings(fields, mutate);
}

export function reloadSettings(): void {
  requireRuntime().reloadSettings();
}

export function saveSettings(): SaveSettingsResult {
  return requireRuntime().saveSettings();
}

export function onRuntimeEvent(listener: (event: RuntimeUiEvent) => void): () => void {
  const runtime = currentRuntime;
  return runtime ? runtime.onRuntimeEvent(listener) : () => undefined;
}

export type { AutoLoopState, ImportSettingsResult };
