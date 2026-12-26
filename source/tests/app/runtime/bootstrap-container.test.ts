import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChatMessageRecord, HostEventListener, IHostGateway } from '@core/contracts';
import { mapSqlColumnIdentifiers, resolvePhysicalTableName } from '@core/sheet-identity';
import { createEmptySheet, type TableCatalog, type TableRow } from '@core/table-model';
import { LEGACY_SETTINGS_NAMESPACE, VNEXT_SETTINGS_NAMESPACE } from '@infra/host/storage-bridge';
import {
  LEGACY_STORAGE_KEY_GLOBAL_META,
  getLegacyProfileSettingsKey,
} from '@infra/migration/legacy-types';
import type { AiCompletionRequest, IAiGateway, ISettingsDomain, ITableDomain, SettingsSnapshot } from '@domain/contracts';
import type { IWorldbookDomain, WorldbookReadConfig } from '@domain/m4-contracts';
import { createDefaultSettingsSnapshot } from '@domain/settings/defaults';
import type { AutoCardUpdaterPublicApi, UdbAppRuntime, UdbAppServices, UiLauncherHooks } from '@app/contracts';
import {
  createBootstrapVectorStores,
  createUdbAppRuntime,
  detectStFilesVectorStoreEnvironment,
  findCrossfireIndexEntryContent,
} from '@app/runtime/bootstrap-container';
import { createInMemoryVectorFileStore } from '@domain/vector/vector-index-store';
import { COMPLETION_INTERCEPTOR_NAME } from '@app/runtime/completion-compat';
import type { HostEventRouter } from '@app/runtime/host-event-router';
import { OptimizationDomainService } from '@domain/optimization/optimization-domain';
import { ContinuationHostGenerationBridge } from '@domain/continuation/host-generation-bridge';
import { VectorDomainService } from '@domain/vector/vector-domain';
import { GOLDEN_ERA2_CHAT, GOLDEN_ERA3_CHAT } from '../../infra/migration/fixtures/legacy-golden-fixtures';

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function createMockHostWindow(options: {
  chat: ChatMessageRecord[];
  chatId: string;
  legacySettings: Record<string, unknown>;
}) {
  const listeners = new Map<string, Set<HostEventListener>>();
  const extensionSettings: Record<string, unknown> = {
    [LEGACY_SETTINGS_NAMESPACE]: cloneJson(options.legacySettings),
  };

  const eventSource = {
    on(event: string, listener: HostEventListener) {
      let set = listeners.get(event);
      if (!set) {
        set = new Set();
        listeners.set(event, set);
      }
      set.add(listener);
    },
    removeListener(event: string, listener: HostEventListener) {
      listeners.get(event)?.delete(listener);
    },
    emit(event: string, ...args: unknown[]) {
      const set = listeners.get(event);
      if (!set) return;
      for (const listener of Array.from(set)) {
        listener(...args);
      }
    },
  };

  const context = {
    chat: options.chat,
    chatId: options.chatId,
    characterId: 'char_hero',
    name1: 'Player',
    extensionSettings,
    saveSettingsDebounced: vi.fn(),
    saveChat: vi.fn(async () => true),
    eventSource,
    eventTypes: {
      CHAT_CHANGED: 'chat_id_changed',
      CHAT_DELETED: 'chat_deleted',
      GROUP_CHAT_DELETED: 'group_chat_deleted',
      GENERATION_STARTED: 'generation_started',
      GENERATION_ENDED: 'generation_ended',
      GENERATION_STOPPED: 'generation_stopped',
      MESSAGE_SENT: 'message_sent',
      MESSAGE_DELETED: 'message_deleted',
      MESSAGE_SWIPED: 'message_swiped',
      MESSAGE_EDITED: 'message_edited',
    },
  };

  const win: Record<string, unknown> = {
    SillyTavern: {
      getContext: () => context,
    },
  };

  const countListeners = (): number => {
    let total = 0;
    for (const set of listeners.values()) {
      total += set.size;
    }
    return total;
  };

  return { win, context, extensionSettings, listeners, countListeners };
}

function createFakePublicApi(
  _services: UdbAppServices,
  uiLauncher: UiLauncherHooks,
): AutoCardUpdaterPublicApi {
  const stub = vi.fn(() => undefined);
  return {
    registerTableUpdateCallback: stub,
    unregisterTableUpdateCallback: stub,
    _notifyTableUpdate: stub,
    registerTableFillStartCallback: stub,
    unregisterTableFillStartCallback: stub,
    _notifyTableFillStart: stub,
    exportTableAsJson: stub,
    importTableAsJson: stub,
    restoreTableAsJson: stub,
    triggerUpdate: stub,
    exportTableSnapshotsAtMessages: stub,
    get executeSqlQuery() {
      return undefined;
    },
    get querySql() {
      return undefined;
    },
    get queryTableRows() {
      return undefined;
    },
    getLastSqlApiError: stub,
    executeSqlMutation: stub,
    executeSqlBatch: stub,
    executeSql: stub,
    updateCell: stub,
    updateRow: stub,
    insertRow: stub,
    deleteRow: stub,
    getTableLockState: stub,
    setTableLockState: stub,
    clearTableLocks: stub,
    lockTableRowById: stub,
    lockTableRow: stub,
    lockTableCol: stub,
    lockTableCell: stub,
    toggleTableRowLock: stub,
    toggleTableColLock: stub,
    toggleTableCellLock: stub,
    getSpecialIndexLockEnabled: stub,
    setSpecialIndexLockEnabled: stub,
    openVisualizer: () => uiLauncher.openVisualizer?.(),
    openSettings: (pageId?: unknown) =>
      uiLauncher.openSettings?.(typeof pageId === 'string' ? pageId : undefined),
    manualUpdate: stub,
    getUpdateConfigParams: stub,
    setUpdateConfigParams: stub,
    getManualSelectedTables: stub,
    setManualSelectedTables: stub,
    clearManualSelectedTables: stub,
    getApiPresets: stub,
    getTableApiPreset: stub,
    setTableApiPreset: stub,
    getPlotApiPreset: stub,
    setPlotApiPreset: stub,
    saveApiPreset: stub,
    loadApiPreset: stub,
    deleteApiPreset: stub,
    getAgentPromptConfig: stub,
    getAgentPromptTemplates: stub,
    setAgentPromptTemplates: stub,
    resetAgentPromptTemplates: stub,
    getAgentContextSettings: stub,
    setAgentContextSettings: stub,
    resetAgentContextSettings: stub,
    getAgentDecisionPromptSegments: stub,
    setAgentDecisionPromptSegments: stub,
    resetAgentDecisionPromptSegments: stub,
    getAgentSkillifyPromptSegments: stub,
    setAgentSkillifyPromptSegments: stub,
    resetAgentSkillifyPromptSegments: stub,
    getTemplatePresetNames: stub,
    switchTemplatePreset: stub,
    injectTemplatePresetToCurrentChat: stub,
    importTemplateFromData: stub,
    getTableTemplate: stub,
    getPlotPresets: stub,
    getCurrentPlotPreset: stub,
    switchPlotPreset: stub,
    injectPlotPresetToCurrentChat: stub,
    getPlotPresetDetails: stub,
    getPlotPresetNames: stub,
    importPlotPresetFromData: stub,
    importPlotPresetsFromData: stub,
    exportAllPlotPresets: stub,
    initGameSession: stub,
    getAgentWorldbookControl: stub,
    setAgentWorldbookMode: stub,
    clearAgentWorldbookSkillMetas: stub,
    runAgentWorldbookSkillify: stub,
    saveAgentWorldbookSkillMeta: stub,
    deleteAgentWorldbookSkillMeta: stub,
    syncWorldbookEntries: stub,
    refreshDataAndWorldbook: stub,
    reoptimizeMessage: stub,
    cancelContentOptimization: stub,
    deleteInjectedEntries: stub,
    setOutlineEntryEnabled: stub,
    getWorldbookEntrySkillMeta: stub,
    listWorldbookSkillMetas: stub,
    callAI: stub,
    getStoryContext: stub,
    importTemplate: stub,
    exportTemplate: stub,
    resetTemplate: stub,
    resetAllDefaults: stub,
    exportJsonData: stub,
    importCombinedSettings: stub,
    exportCombinedSettings: stub,
    overrideWithTemplate: stub,
    migrateLegacyVectorIndex: stub,
    scanSeedPollution: stub,
    prepareSeedMigration: stub,
    commitSeedMigration: stub,
    rollbackSeedMigration: stub,
    prepareV2Recovery: stub,
    commitV2Recovery: stub,
    getRecentPerformanceSpans: stub,
    getPerformanceRun: stub,
    clearPerformanceSpans: stub,
  };
}

function snapshotLegacyChatFields(chat: readonly ChatMessageRecord[]): string {
  return JSON.stringify(
    chat.map(msg => {
      const legacyOnly: Record<string, unknown> = {};
      for (const key of Object.keys(msg).sort()) {
        if (key.startsWith('TavernDB_ACU_')) {
          legacyOnly[key] = msg[key];
        }
      }
      return legacyOnly;
    }),
  );
}

describe('createUdbAppRuntime (bootstrap-container integration)', () => {
  const runtimes: UdbAppRuntime[] = [];

  afterEach(async () => {
    while (runtimes.length > 0) {
      await runtimes.pop()?.dispose();
    }
  });

  it('boots in order with REAL SqliteEngine WASM, migrates legacy settings read-only, hydrates Era 2 legacy chat, mounts global API, and disposes cleanly', async () => {
    const legacySettings: Record<string, unknown> = {
      [LEGACY_STORAGE_KEY_GLOBAL_META]: {
        version: 1,
        activeIsolationCode: '',
        isolationCodeList: [''],
        plotEnabledGlobal: true,
      },
      [getLegacyProfileSettingsKey('')]: {
        apiMode: 'custom',
        apiConfig: {
          url: 'https://api.example.com/v1',
          apiKey: 'sk-legacy-secret',
          model: 'gpt-4o-mini',
          max_tokens: 2048,
          temperature: 0.7,
        },
        autoUpdateEnabled: true,
        autoUpdateFrequency: 2,
        autoUpdateThreshold: 3,
      },
    };
    const legacySettingsBefore = JSON.stringify(legacySettings);
    const chat = cloneJson(GOLDEN_ERA2_CHAT);
    const legacyChatBefore = snapshotLegacyChatFields(chat);

    const mock = createMockHostWindow({
      chat,
      chatId: 'era2_chat_01',
      legacySettings,
    });

    const sentinelPrevApi = { legacySentinel: true };
    mock.win['AutoCardUpdaterAPI'] = sentinelPrevApi;

    const runtime = createUdbAppRuntime({
      getWindow: () => mock.win,
      publicApiFactory: createFakePublicApi,
    });
    runtimes.push(runtime);

    expect(runtime.getStatus()).toBe('created');
    await runtime.start();
    expect(runtime.getStatus()).toBe('running');

    // 1. Legacy settings migrated into vnext domain without mutating legacy namespace.
    const settingsSnap = runtime.services.settings.getSnapshot();
    expect(settingsSnap.migratedFromLegacy).toBe(true);
    expect(settingsSnap.globalMeta.plotEnabledGlobal).toBe(true);
    expect(settingsSnap.profile.autoFill.enabled).toBe(true);
    expect(settingsSnap.profile.autoFill.floorThreshold).toBe(3);
    expect(JSON.stringify(mock.extensionSettings[LEGACY_SETTINGS_NAMESPACE])).toBe(
      legacySettingsBefore,
    );
    expect(mock.extensionSettings[VNEXT_SETTINGS_NAMESPACE]).toBeDefined();

    // 2. Real SQLite engine is open and hydrated with Era 2 legacy chat rows.
    expect(runtime.services.sqliteEngine.isOpen).toBe(true);
    const tableState = runtime.services.table.getSessionState();
    expect(tableState.ready).toBe(true);
    expect(tableState.origin).toBe('legacy_migrated');
    expect(tableState.catalog).not.toBeNull();

    const tables = runtime.services.sqliteEngine.getTableNames();
    expect(tables.length).toBeGreaterThan(0);

    // Query real rows via read-only SQL gate.
    const sampleSheetKey = Object.keys(tableState.catalog!).find(k => k.startsWith('sheet_'))!;
    const sampleSheet = tableState.catalog![sampleSheetKey]!;
    if (sampleSheet && typeof sampleSheet === 'object' && 'name' in sampleSheet && 'content' in sampleSheet) {
      const physicalName = resolvePhysicalTableName(sampleSheet.name, sampleSheetKey);
      const colInfo = mapSqlColumnIdentifiers(sampleSheet.content[0] ?? []).mappings;
      const colExpr = colInfo[1]?.sqlName ?? 'row_id';
      const queryRes = runtime.services.table.queryReadOnly(`SELECT ${colExpr} FROM ${physicalName};`);
      expect(queryRes.values.length).toBeGreaterThan(0);
    }

    // Legacy chat fields remain byte-for-byte untouched!
    expect(snapshotLegacyChatFields(chat)).toBe(legacyChatBefore);

    // 3. Event router started and attached listeners.
    expect(runtime.services.eventRouter.isRunning()).toBe(true);
    expect(mock.countListeners()).toBeGreaterThan(0);

    // 4. Global API mounted onto mock window.
    expect(mock.win['AutoCardUpdaterAPI']).toBe(runtime.getPublicApi());

    // 5. setUiLauncherHooks works dynamically post-mount.
    const openViz = vi.fn();
    const openSet = vi.fn();
    runtime.setUiLauncherHooks({ openVisualizer: openViz, openSettings: openSet });
    const api = runtime.getPublicApi();
    api.openVisualizer();
    api.openSettings('api');
    expect(openViz).toHaveBeenCalledTimes(1);
    expect(openSet).toHaveBeenCalledWith('api');

    // 6. Bootstrap performance spans recorded under a single runId.
    const spans = runtime.services.tracer.getRecentSpans();
    const bootSpan = spans.find(s => s.name === 'app.bootstrap');
    expect(bootSpan).toBeDefined();
    const bootRun = runtime.services.tracer.getRun(bootSpan!.runId);
    expect(bootRun.map(s => s.name)).toEqual([
      'app.bootstrap',
      'bootstrap.settings_load',
      'bootstrap.sqlite_init',
      'bootstrap.load_chat_session',
    ]);

    // 7. Dispose stops router, removes all listeners, restores prior global property, and closes SQLite.
    await runtime.dispose();
    expect(runtime.getStatus()).toBe('disposed');
    expect(runtime.services.eventRouter.isRunning()).toBe(false);
    expect(mock.countListeners()).toBe(0);
    expect(mock.win['AutoCardUpdaterAPI']).toBe(sentinelPrevApi);
    expect(runtime.services.sqliteEngine.isOpen).toBe(false);
  });

  it('hydrates Era 3 legacy chat into real SQLite and deletes newly mounted global API on dispose', async () => {
    const chat = cloneJson(GOLDEN_ERA3_CHAT);
    const legacyChatBefore = snapshotLegacyChatFields(chat);
    const mock = createMockHostWindow({
      chat,
      chatId: 'era3_chat_01',
      legacySettings: {},
    });

    const runtime = createUdbAppRuntime({
      getWindow: () => mock.win,
      publicApiFactory: createFakePublicApi,
    });
    runtimes.push(runtime);

    await runtime.start();

    expect(runtime.services.sqliteEngine.isOpen).toBe(true);
    expect(runtime.services.table.getSessionState().ready).toBe(true);
    expect(runtime.services.table.getSessionState().origin).toBe('legacy_migrated');
    expect(snapshotLegacyChatFields(chat)).toBe(legacyChatBefore);
    expect(Object.prototype.hasOwnProperty.call(mock.win, 'AutoCardUpdaterAPI')).toBe(true);

    await runtime.dispose();
    expect(Object.prototype.hasOwnProperty.call(mock.win, 'AutoCardUpdaterAPI')).toBe(false);
    expect(mock.countListeners()).toBe(0);
  });

  it('honors overrides without instantiating default eventRouter or mounting when mountGlobalApi is false', async () => {
    const customRouter = {
      start: vi.fn(),
      stop: vi.fn(),
      isRunning: vi.fn(() => true),
      handleChatChanged: vi.fn(async () => {}),
      handleGenerationEnded: vi.fn(async () => {}),
      handleMessageSent: vi.fn(async () => {}),
      handleChatMutated: vi.fn(async () => {}),
      dispose: vi.fn(),
    };
    const win: Record<string, unknown> = {};

    const runtime = createUdbAppRuntime({
      getWindow: () => win,
      mountGlobalApi: false,
      publicApiFactory: createFakePublicApi,
      overrides: {
        eventRouter: customRouter,
      },
    });
    runtimes.push(runtime);

    await runtime.start();

    expect(customRouter.start).toHaveBeenCalledTimes(1);
    expect(Object.prototype.hasOwnProperty.call(win, 'AutoCardUpdaterAPI')).toBe(false);

    await runtime.dispose();
    expect(customRouter.stop).toHaveBeenCalledTimes(1);
  });

  it('wires continuation bridge, vector IndexedDB store, notice/manual-review registration, and initial chat sync', async () => {
    const chat = cloneJson(GOLDEN_ERA3_CHAT);
    const mock = createMockHostWindow({
      chat,
      chatId: 'era3_wire_01',
      legacySettings: {},
    });
    const onNotice = vi.fn();
    const onManualOptimizationReview = vi.fn();

    const runtime = createUdbAppRuntime({
      getWindow: () => mock.win,
      publicApiFactory: createFakePublicApi,
      onNotice,
      onManualOptimizationReview,
      endedDebounceMs: 0,
    });
    runtimes.push(runtime);

    await runtime.start();
    expect(runtime.getStatus()).toBe('running');

    // Continuation bridge is created by the bootstrap and exposed on services.
    expect(runtime.services.continuationBridge).toBeInstanceOf(ContinuationHostGenerationBridge);
    // W12-A P0-01: the SAME single bridge instance is attached to the
    // ContinuationDomainService (never a lazily-spawned third bridge).
    const continuationInternals = runtime.services.continuation as unknown as {
      getHostGenerationBridge?: () => ContinuationHostGenerationBridge | undefined;
    };
    expect(continuationInternals.getHostGenerationBridge?.()).toBe(runtime.services.continuationBridge);
    // Vector domain is the real service backed by the explicit external store.
    expect(runtime.services.vector).toBeInstanceOf(VectorDomainService);

    // Initial sync ran handleChatChanged (its own tracer run): draft restore +
    // worldbook refresh for the initially-open chat, even though the router
    // subscribed before SQLite hydration finished.
    const spanNames = runtime.services.tracer.getRecentSpans().map(s => s.name);
    expect(spanNames).toContain('event.chat_changed');

    // Late-bound Wave-4 registration points exist and accept handlers.
    expect(typeof runtime.setManualOptimizationReviewHandler).toBe('function');
    expect(typeof runtime.registerManualOptimizationReviewHandler).toBe('function');
    expect(typeof runtime.setNoticeHandler).toBe('function');
    const lateManual = vi.fn(async () => true);
    runtime.setManualOptimizationReviewHandler?.(lateManual);
    const lateNotice = vi.fn();
    runtime.setNoticeHandler?.(lateNotice);
    expect(lateManual).not.toHaveBeenCalled();
    expect(lateNotice).not.toHaveBeenCalled();

    await runtime.dispose();
    expect(runtime.getStatus()).toBe('disposed');
    expect(mock.countListeners()).toBe(0);
  });
});

// ─── Wave 5-A bootstrap wiring tests (P1-1, P1-2, P1-5, P2-05, P2-06, P2-19) ───

function createW5FakeHost(options?: {
  chat?: ChatMessageRecord[];
  chatId?: string;
  avatar?: string | null;
  characterId?: string | null;
  characterName?: string | null;
  entriesDelayMs?: number;
  entriesForBook?: (bookName: string) => unknown[];
}): {
  host: IHostGateway;
  listeners: Map<string, Set<HostEventListener>>;
  setChat: (chat: ChatMessageRecord[]) => void;
  setChatId: (chatId: string | null) => void;
  worldbookEntryCalls: string[];
} {
  let chat: ChatMessageRecord[] = options?.chat ? [...options.chat] : [];
  let chatId: string | null = options?.chatId ?? 'chat-1';
  const listeners = new Map<string, Set<HostEventListener>>();
  const worldbookEntryCalls: string[] = [];
  const host = {
    isHostReady: () => true,
    getChat: () => chat,
    getChatLength: () => chat.length,
    getChatId: () => chatId,
    getCharacterId: () => options?.characterId ?? null,
    getUserName: () => 'User',
    getPersonaDescription: () => '测试人设',
    getCurrentCharacter: () => (options?.characterName
      ? { id: options.characterId ?? 'char_1', name: options.characterName, raw: {} }
      : null),
    getCharacterAvatar: () => options?.avatar ?? null,
    getExtensionSettings: () => null,
    saveSettingsDebounced: vi.fn(),
    saveChat: vi.fn(async () => true),
    beginCoalescedSaveWindow: () => async () => undefined,
    onPostChatSave: () => () => undefined,
    setChatMessages: vi.fn(async () => true),
    deleteLastMessage: vi.fn(async () => true),
    stopGeneration: vi.fn(),
    getRequestHeaders: () => ({}),
    getChatMetadata: () => null,
    onHostEvent: (eventName: string, listener: HostEventListener) => {
      let set = listeners.get(eventName);
      if (!set) {
        set = new Set();
        listeners.set(eventName, set);
      }
      set.add(listener);
      return () => {
        set?.delete(listener);
      };
    },
    emitHostEvent: (eventName: string, ...args: unknown[]) => {
      const set = listeners.get(eventName);
      if (!set) return;
      for (const listener of [...set]) {
        void listener(...args);
      }
    },
    isWorldbookAvailable: () => true,
    listWorldbooks: vi.fn(async () => ['BookA']),
    resolveRawWorldbookName: vi.fn(async (name: string) => name),
    getCharacterWorldbookBinding: vi.fn(async () => ({ primary: 'BookA', additional: [] })),
    getWorldbookEntries: vi.fn(async (bookName: string) => {
      worldbookEntryCalls.push(bookName);
      if (options?.entriesDelayMs && options.entriesDelayMs > 0) {
        await new Promise(resolve => setTimeout(resolve, options.entriesDelayMs));
      }
      return (options?.entriesForBook?.(bookName) ?? []) as never;
    }),
    setWorldbookEntries: vi.fn(async () => true),
    createWorldbookEntries: vi.fn(async () => true),
    deleteWorldbookEntries: vi.fn(async () => true),
    dispose: vi.fn(),
  } as unknown as IHostGateway;
  return {
    host,
    listeners,
    setChat: next => {
      chat = next;
    },
    setChatId: next => {
      chatId = next;
    },
    worldbookEntryCalls,
  };
}

function createW5FakeSettings(
  sections: Record<string, unknown>,
  mutateSnapshot?: (snapshot: SettingsSnapshot) => SettingsSnapshot,
): ISettingsDomain {
  const base = createDefaultSettingsSnapshot();
  let snapshot: SettingsSnapshot = {
    ...base,
    profile: {
      ...base.profile,
      sections: { ...base.profile.sections, ...sections },
    },
  };
  if (mutateSnapshot) snapshot = mutateSnapshot(snapshot);
  return {
    load: vi.fn(async () => snapshot),
    getSnapshot: () => snapshot,
    getActiveProfile: () => snapshot.profile,
    getActiveIsolationCode: () => snapshot.activeIsolationCode,
    withWrite: vi.fn(async (cb: () => Promise<void> | void) => {
      await cb();
    }),
    resolveApiPreset: () => null,
    listApiPresets: () => [],
    upsertApiPreset: vi.fn(),
    deleteApiPreset: vi.fn(),
    switchIsolationCode: vi.fn(),
    listTemplatePresets: () => [],
    upsertTemplatePreset: vi.fn(),
    deleteTemplatePreset: vi.fn(),
    getActiveTemplateJson: () => '{}',
    subscribe: () => () => undefined,
    dispose: vi.fn(),
  } as unknown as ISettingsDomain;
}

function createW5FakeTable(catalog: TableCatalog | null): ITableDomain {
  const state = () => ({
    chatId: 'chat-1',
    isolationKey: '',
    epoch: 1,
    ready: catalog !== null,
    origin: 'udb_v3',
    catalog,
    lastFrameMessageIndex: null,
    warnings: [],
  });
  return {
    getSessionState: state,
    loadChatSession: vi.fn(async () => state()),
    getCatalog: () => catalog,
    isSqlReadReady: () => false,
    queryReadOnly: () => ({ columns: [], values: [] }),
    executeRawSql: vi.fn(async () => ({
      ok: true,
      statementsExecuted: 0,
      totalChanges: 0,
      changedSheetKeys: [],
      lockedViolationsBlocked: 0,
    })),
    insertRow: vi.fn(),
    updateRow: vi.fn(),
    deleteRow: vi.fn(),
    upsertSheet: vi.fn(),
    dropSheet: vi.fn(),
    applyAiFillResponse: vi.fn(),
    onTableUpdated: () => () => undefined,
    onFillStart: () => () => undefined,
    runFillBatch: vi.fn(async () => ({ ok: true, epoch: 1, groupsProcessed: 0, results: [] })),
    batchUpdateRows: vi.fn(async () => true),
    dispose: vi.fn(),
  } as unknown as ITableDomain;
}

function createW5FakeWorldbook(): {
  domain: IWorldbookDomain;
  collectCalls: Array<{ config: WorldbookReadConfig; matchText: string }>;
  evaluateAgentDecision: ReturnType<typeof vi.fn>;
  getAgentControlMode: ReturnType<typeof vi.fn>;
} {
  const collectCalls: Array<{ config: WorldbookReadConfig; matchText: string }> = [];
  const evaluateAgentDecision = vi.fn();
  const getAgentControlMode = vi.fn(() => 'disabled' as const);
  const domain = {
    resolveTargetBooks: vi.fn(async () => []),
    collectWorldbookContext: vi.fn(async (config: WorldbookReadConfig, matchText?: string) => {
      collectCalls.push({ config, matchText: matchText ?? '' });
      return { entries: [], formattedText: 'WB-TEXT-1' };
    }),
    syncCatalogToWorldbook: vi.fn(async () => ({
      ok: true,
      targetBook: 'BookA',
      created: 0,
      updated: 0,
      deleted: 0,
    })),
    deleteAllGeneratedEntries: vi.fn(async () => 0),
    getAgentControlMode,
    setAgentControlMode: vi.fn(),
    resolveInjectionTarget: vi.fn(async (rawTarget?: string) =>
      (rawTarget && rawTarget !== 'character' ? rawTarget : 'BookA')),
    saveSkillMeta: vi.fn(async () => true),
    deleteSkillMeta: vi.fn(async () => true),
    skillifyEntries: vi.fn(async () => ({ updated: 0, failed: 0, errors: [] })),
    evaluateAgentDecision,
    dispose: vi.fn(),
  } as unknown as IWorldbookDomain;
  return { domain, collectCalls, evaluateAgentDecision, getAgentControlMode };
}

function createW5FakeAi(): { gateway: IAiGateway; requests: AiCompletionRequest[] } {
  const requests: AiCompletionRequest[] = [];
  const gateway = {
    complete: vi.fn(async (request: AiCompletionRequest) => {
      requests.push(request);
      return {
        content: '{}',
        model: 'test-model',
        protocol: 'openai' as const,
        durationMs: 1,
        logId: `log-${requests.length}`,
      };
    }),
    testConnection: vi.fn(),
    fetchOpencodeGoUsage: vi.fn(),
    getCallLogs: () => [],
    clearCallLogs: () => undefined,
    dispose: () => undefined,
  } as unknown as IAiGateway;
  return { gateway, requests };
}

function createW5ChronicleCatalog(rows: TableRow[]): TableCatalog {
  const sheet = createEmptySheet({ uid: 'sheet_summary', name: '纪要表', orderNo: 0 });
  sheet.content = rows;
  return {
    mate: {
      type: 'chatSheets',
      version: 1,
      updateConfigUiSentinel: -1,
      globalInjectionConfig: {
        readableEntryPlacement: { position: 'at_depth_as_system', depth: 2, order: 10000 },
        wrapperPlacement: { position: 'at_depth_as_system', depth: 2, order: 10000 },
      },
    },
    sheet_summary: sheet,
  };
}

describe('createUdbAppRuntime Wave5-A wiring', () => {
  const runtimes: UdbAppRuntime[] = [];

  afterEach(async () => {
    while (runtimes.length > 0) {
      await runtimes.pop()?.dispose();
    }
    vi.unstubAllGlobals();
  });

  function buildRuntime(options: {
    host: IHostGateway;
    settings: ISettingsDomain;
    table?: ITableDomain;
    worldbook?: IWorldbookDomain;
    ai?: IAiGateway;
    vector?: UdbAppServices['vector'];
    recall?: UdbAppServices['recall'];
    getWindow?: () => Record<string, unknown> | null;
    onNotice?: (level: 'info' | 'success' | 'warning' | 'error', message: string, title: string, options?: unknown) => void;
  }): UdbAppRuntime {
    const runtime = createUdbAppRuntime({
      getWindow: options.getWindow ?? (() => ({})),
      mountGlobalApi: false,
      onNotice: options.onNotice,
      overrides: {
        host: options.host,
        settings: options.settings,
        table: options.table ?? createW5FakeTable(null),
        worldbook: options.worldbook ?? createW5FakeWorldbook().domain,
        ai: options.ai ?? createW5FakeAi().gateway,
        ...(options.vector ? { vector: options.vector } : {}),
        ...(options.recall ? { recall: options.recall } : {}),
      },
    });
    runtimes.push(runtime);
    return runtime;
  }

  it('P1-1: resolveCharacterKey wiring merges the per-character recall worldbook config', () => {
    const fakeHost = createW5FakeHost({
      avatar: 'hero.png',
      characterId: 'char_42',
      characterName: '林风',
    });
    const settings = createW5FakeSettings({
      decisionRecallSettings: { enabled: true, engine: 'local', mode: 'standalone' },
      characterSettings: {
        'hero.png': {
          decisionRecallWorldbookConfig: { source: 'manual', manualSelection: ['BookHero'] },
        },
      },
    });
    const runtime = buildRuntime({ host: fakeHost.host, settings });

    const merged = runtime.services.recall.getSettings() as unknown as {
      decisionRecallWorldbookConfig?: { source?: string; manualSelection?: string[] };
    };
    expect(merged.decisionRecallWorldbookConfig).toEqual(
      expect.objectContaining({ source: 'manual', manualSelection: ['BookHero'] }),
    );
  });

  it('P1-1: characterWorldbookConfigProvider wiring feeds scoring via the charname: legacy key', async () => {
    const fetchMock = vi.fn<typeof fetch>(async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      const questions = (body['questions'] ?? {}) as Record<string, unknown>;
      const answers: Record<string, unknown> = {};
      for (const key of Object.keys(questions)) {
        answers[key] = { choice: '强相关', probabilities: { '强相关': 1 } };
      }
      return new Response(JSON.stringify({ answers }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const fakeHost = createW5FakeHost({
      avatar: 'hero.png',
      characterId: 'char_42',
      characterName: '林风',
    });
    const worldbook = createW5FakeWorldbook();
    const settings = createW5FakeSettings({
      // NOTE: no per-character config under the canonical avatar key — the
      // domain's settings merge cannot see this `charname:` entry; only the
      // provider (walking full identity candidates) can.
      decisionRecallSettings: {
        enabled: true,
        engine: 'model',
        mode: 'standalone',
        provider: 'openrouter',
        openrouterApiKey: 'sk-or-test',
        maxRecallCount: 2,
        batchSize: 20,
        concurrency: 1,
        judgeRuns: 1,
        maxRetries: 0,
        contextAiFloors: 0,
      },
      characterSettings: {
        'charname:林风': {
          decisionRecallWorldbookConfig: { source: 'manual', manualSelection: ['BookHero'] },
        },
      },
    });
    const rows: TableRow[] = [['row_id', '编码索引', '概要', '纪要', '召回标签']];
    for (let i = 1; i <= 8; i += 1) {
      rows.push([`r${i}`, `AM${String(i).padStart(4, '0')}`, `事件概要 ${i}`, `事件正文 ${i}`, `标签${i}`]);
    }
    const runtime = buildRuntime({
      host: fakeHost.host,
      settings,
      worldbook: worldbook.domain,
      table: createW5FakeTable(createW5ChronicleCatalog(rows)),
    });

    const result = await runtime.services.recall.runRecall({
      userInput: '去港城找老友',
      catalog: createW5ChronicleCatalog(rows),
    });

    expect(result.status).toBe('ok');
    expect(fetchMock).toHaveBeenCalled();
    expect(worldbook.collectCalls.length).toBeGreaterThanOrEqual(1);
    expect(worldbook.collectCalls[0]?.config.manualBookNames).toEqual(['BookHero']);
  });

  it('P1-5: initial chatId is seeded into the optimization domain and forwarded on chat change', async () => {
    const fakeHost = createW5FakeHost({ chatId: 'chat-seed-1', chat: [] });
    const settings = createW5FakeSettings({
      worldbookConfig: { targetBook: 'main_wb' },
    });
    const runtime = buildRuntime({
      host: fakeHost.host,
      settings,
      table: createW5FakeTable(createW5ChronicleCatalog([
        ['row_id', '编码索引', '纪要'],
        ['r1', 'AM0001', '纪要正文'],
      ])),
    });

    const optimization = runtime.services.optimization as unknown as OptimizationDomainService;
    expect(optimization).toBeInstanceOf(OptimizationDomainService);
    expect(optimization.getCurrentChatId()).toBe('chat-seed-1');

    await runtime.services.eventRouter.handleChatChanged('chat-B');
    expect(optimization.getCurrentChatId()).toBe('chat-B');
  });

  it('P2-19: optimization placeholder context populates $1 (worldbook) and $5 (chronicle index)', async () => {
    const fakeHost = createW5FakeHost({
      chatId: 'chat-1',
      chat: [
        { name: 'User', is_user: true, mes: '打开山门' },
        { name: 'AI', is_user: false, mes: '山门打开了。' },
      ],
    });
    const ai = createW5FakeAi();
    const settings = createW5FakeSettings({
      contentOptimizationSettings: {
        enabled: true,
        minContentLength: 1,
        systemPrompt: 'WB=$1 IDX=$5',
        userPromptTemplate: '$CONTENT',
        decisionGate: { enabled: false },
      },
    });
    const runtime = buildRuntime({
      host: fakeHost.host,
      settings,
      ai: ai.gateway,
      table: createW5FakeTable(createW5ChronicleCatalog([
        ['row_id', '编码索引', '纪要', '概要'],
        ['r1', 'AM0001', '纪要正文一', '概要一'],
      ])),
    });

    await runtime.start();

    const optimization = runtime.services.optimization as unknown as OptimizationDomainService;
    await optimization.optimizeContent({
      messageId: '1',
      content: '这是足够长的正文内容用于优化。',
      chatId: 'chat-1',
      bypassGate: true,
    });

    const allMessageText = ai.requests
      .flatMap(req => req.messages)
      .map(msg => msg.content)
      .join('\n---\n');
    expect(allMessageText).toContain('WB-TEXT-1');
    // PW-01 (plot $5 master parity): the summary index is the compact
    // 概要+编码索引 two-column index, so the 概要 value appears, not the body.
    expect(allMessageText).toContain('概要一');
    expect(allMessageText).not.toContain('$1');
    expect(allMessageText).not.toContain('$5');
  });

  it('P1-2: async blocked-entry population wins the CCSR race; chat change invalidates the cache', async () => {
    const skillComment = `<!-- ACU_SKILL_META_START\n${JSON.stringify({
      version: 1,
      skillName: 'skill-b',
      summary: 'B',
      triggers: ['b'],
      updatedAt: 1,
      updatedBy: 'manual',
    })}\nACU_SKILL_META_END -->`;
    const entry = (uid: number, content: string) => ({
      uid,
      comment: skillComment,
      content,
      keys: [],
      secondaryKeys: [],
      constant: false,
      enabled: true,
      selective: false,
      order: 1,
      position: 0,
    });
    const fakeHost = createW5FakeHost({
      chatId: 'chat-1',
      chat: [{ name: 'User', is_user: true, mes: '打开山门' }],
      entriesDelayMs: 15,
      entriesForBook: bookName => (bookName === 'BookA' ? [entry(1, 'SECRET1'), entry(2, 'SECRET2')] : []),
    });
    const worldbook = createW5FakeWorldbook();
    worldbook.getAgentControlMode.mockReturnValue('agent' as never);
    worldbook.evaluateAgentDecision.mockResolvedValue({
      ok: true,
      greenlightGranted: true,
      selectedEntries: [
        { bookName: 'BookA', entry: entry(1, 'SECRET1'), displayLabel: 'B', matchedBy: 'agent_skill' },
      ],
    });
    const settings = createW5FakeSettings(
      { agentWorldbookControl: { mode: 'agent' } },
      snap => ({
        ...snap,
        globalMeta: { ...snap.globalMeta, plotEnabledGlobal: false },
      }),
    );
    const fakeWindow: Record<string, unknown> = {
      SillyTavern: {
        getContext: () => ({
          mainApi: 'openai',
          eventTypes: {
            MAIN_API_CHANGED: 'main_api_changed',
            GROUP_WRAPPER_STARTED: 'group_wrapper_started',
            GROUP_WRAPPER_FINISHED: 'group_wrapper_finished',
            GENERATION_AFTER_COMMANDS: 'gac',
            GENERATION_ENDED: 'generation_ended',
            GENERATION_STOPPED: 'generation_stopped',
            CHAT_CHANGED: 'chat_id_changed',
            CHAT_COMPLETION_SETTINGS_READY: 'ccsr',
            GENERATE_AFTER_DATA: 'generate_after_data',
            WORLDINFO_ENTRIES_LOADED: 'worldinfo_entries_loaded',
          },
        }),
      },
    };
    const runtime = buildRuntime({
      host: fakeHost.host,
      settings,
      worldbook: worldbook.domain,
      getWindow: () => fakeWindow,
    });
    const router = runtime.services.eventRouter as unknown as HostEventRouter;

    await runtime.start();

    // Agent turn: router sets blocked keys (BookA uid 2) through the bootstrap
    // bridge, which starts async entry-text population (15ms host delay).
    await router.handleGenerationAfterCommands('normal', {}, false);
    expect(worldbook.evaluateAgentDecision).toHaveBeenCalled();

    // The interceptor (awaited by the host, before CCSR) must warm the cache.
    const interceptor = fakeWindow[COMPLETION_INTERCEPTOR_NAME] as
      | ((chat: unknown[], contextSize: number, abort: (immediately: boolean) => void, type?: string) => Promise<void>)
      | undefined;
    expect(typeof interceptor).toBe('function');
    await interceptor!([], 4096, () => undefined, 'normal');
    const callsAfterWarm = fakeHost.worldbookEntryCalls.length;
    expect(callsAfterWarm).toBeGreaterThanOrEqual(1);

    // CCSR filtering now hits the warm cache: no refetch, secret stripped.
    const req = {
      messages: [{ identifier: 'worldInfoBefore', role: 'system', content: 'SECRET2' }],
    };
    const ccsrListeners = fakeHost.listeners.get('ccsr') ?? new Set<HostEventListener>();
    for (const listener of [...ccsrListeners]) {
      await listener(req);
    }
    expect(req.messages[0]?.content).toBe('');
    expect(fakeHost.worldbookEntryCalls.length).toBe(callsAfterWarm);

    // Chat switch invalidates the cache: the next agent turn refetches.
    fakeHost.setChatId('chat-2');
    await router.handleChatChanged('chat-2');
    await router.handleGenerationAfterCommands('normal', {}, false);
    await interceptor!([], 4096, () => undefined, 'normal');
    expect(fakeHost.worldbookEntryCalls.length).toBeGreaterThan(callsAfterWarm);
  });

  it('P2-05: clearing the notice handler restores the default fallback instead of killing router notices', async () => {
    const fakeHost = createW5FakeHost({
      chatId: 'chat-1',
      chat: [{ name: 'User', is_user: true, mes: '打开山门' }],
    });
    const fallbackSpy = vi.fn();
    const settings = createW5FakeSettings(
      {},
      snap => ({
        ...snap,
        globalMeta: {
          ...snap.globalMeta,
          summaryVectorIndexModeGlobal: true,
          plotEnabledGlobal: false,
        },
      }),
    );
    const search = vi.fn(async () => ({ ok: false, hits: [], pausedByRecall: false }));
    const vector = {
      getConfig: () => ({ enabled: false }),
      search,
      syncChronicleIndex: vi.fn(async () => ({
        ok: true,
        pausedByRecall: false,
        indexedRows: 0,
        skippedRows: 0,
        mirrorRef: null,
      })),
      clearScopeCache: vi.fn(),
      dispose: vi.fn(),
    } as unknown as UdbAppServices['vector'];
    const recall = {
      getSettings: () => undefined,
      isStandaloneActive: () => false,
      isReplacingPlotTasks: () => false,
      shouldPauseVectorAutoRecall: () => false,
      canReplacePlotTask: () => false,
      runRecall: vi.fn(async () => ({
        status: 'disabled' as const,
        engine: 'local' as const,
        selected: [],
        codes: [],
        formattedBlock: '',
        durationMs: 1,
      })),
      runForPlotTask: vi.fn(),
      dispose: vi.fn(),
    } as unknown as UdbAppServices['recall'];
    const runtime = buildRuntime({
      host: fakeHost.host,
      settings,
      vector,
      recall,
      onNotice: fallbackSpy,
    });
    const router = runtime.services.eventRouter as unknown as HostEventRouter;

    const customSpy = vi.fn();
    runtime.setNoticeHandler?.(customSpy);
    await router.handleGenerationAfterCommands('normal', {}, false);
    expect(customSpy).toHaveBeenCalledTimes(1);
    expect(fallbackSpy).not.toHaveBeenCalled();

    // Clearing must NOT overwrite the router's onNotice with undefined: the
    // bootstrap default bridge (options.onNotice here) takes over again.
    runtime.setNoticeHandler?.(null);
    await router.handleGenerationAfterCommands('normal', {}, false);
    expect(customSpy).toHaveBeenCalledTimes(1);
    expect(fallbackSpy).toHaveBeenCalledTimes(1);
  });
});

// ─── Wave 8B-2 bootstrap web-research wiring (#17) ───

interface W8b2RecordedCall {
  readonly url: string;
  readonly init: RequestInit | undefined;
}

function createW8b2FakeResponse(body: { readonly json?: unknown; readonly text?: string }): Response {
  const fake: Record<string, unknown> = {
    ok: true,
    status: 200,
    json: (): Promise<unknown> => Promise.resolve(body.json ?? {}),
    text: (): Promise<string> => Promise.resolve(body.text ?? ''),
  };
  return fake as unknown as Response;
}

function createW8b2Fetch(): { fetchFn: typeof fetch; calls: W8b2RecordedCall[] } {
  const calls: W8b2RecordedCall[] = [];
  const fetchFn: typeof fetch = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url: string = typeof input === 'string'
      ? input
      : input instanceof URL
        ? input.toString()
        : input.url;
    calls.push({ url, init });
    if (url.startsWith('/api/search/searxng')) {
      const html: string = '<article class="result"><h3><a href="https://example.org/a">标题甲</a></h3>'
        + '<p class="content">摘要甲</p></article>';
      return Promise.resolve(createW8b2FakeResponse({ text: html }));
    }
    const parsed: URL = new URL(url);
    if (parsed.searchParams.get('action') === 'opensearch') {
      return Promise.resolve(createW8b2FakeResponse({
        json: ['q', ['初音未来'], ['desc'], ['https://zh.moegirl.org.cn/初音未来']],
      }));
    }
    if (parsed.searchParams.get('prop') === 'extracts') {
      const title: string = parsed.searchParams.get('titles') ?? '';
      return Promise.resolve(createW8b2FakeResponse({
        json: { query: { pages: { 1: { title, extract: `${title} 词条正文。` } } } },
      }));
    }
    return Promise.resolve(createW8b2FakeResponse({
      json: { query: { search: [{ title: '初音未来', snippet: '摘要' }] } },
    }));
  };
  return { fetchFn, calls };
}

describe('createUdbAppRuntime Wave10-F vector/bootstrap wiring', () => {
  const runtimes: UdbAppRuntime[] = [];

  afterEach(async () => {
    while (runtimes.length > 0) {
      await runtimes.pop()?.dispose();
    }
    vi.unstubAllGlobals();
  });

  it('PW-24: ST/TT browser detection uses the ST files store with host CSRF headers', async () => {
    expect(detectStFilesVectorStoreEnvironment({ SillyTavern: { getContext: () => ({}) } })).toBe(true);
    expect(detectStFilesVectorStoreEnvironment({ TavernHelper: {} })).toBe(true);
    expect(detectStFilesVectorStoreEnvironment({})).toBe(false);
    expect(detectStFilesVectorStoreEnvironment(null)).toBe(false);

    const uploads: Array<{ path: string; headers: Record<string, string> }> = [];
    const fetchFn = vi.fn(async (_input: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { name: string; data: string };
      uploads.push({ path: body.name, headers: (init?.headers ?? {}) as Record<string, string> });
      return new Response('{}', { status: 200 });
    });
    const stores = createBootstrapVectorStores({
      getWindow: () => ({ SillyTavern: { getContext: () => ({}) } }),
      fetchFn: fetchFn as unknown as typeof fetch,
      host: { getRequestHeaders: () => ({ 'X-CSRF-Token': 'tok-1' }) },
      indexedDb: null,
    });
    expect(stores.usesStFilesVectorStore).toBe(true);
    expect(stores.hotCacheStore).toBeDefined();
    const written = await stores.externalStore.writeJson('udb_vectors/packs/x.json', { hello: '世界' });
    expect(written.ok).toBe(true);
    expect(uploads).toHaveLength(1);
    expect(uploads[0]?.path).toBe('udb_vectors/packs/x.json');
    expect(uploads[0]?.headers['X-CSRF-Token']).toBe('tok-1');
  });

  it('PW-24: headless/test environments fall back cleanly to the local store; explicit override wins', async () => {
    const headless = createBootstrapVectorStores({ getWindow: () => ({}), indexedDb: null });
    expect(headless.usesStFilesVectorStore).toBe(false);
    expect(headless.hotCacheStore).toBeUndefined();
    const written = await headless.externalStore.writeJson('udb_vectors/packs/y.json', { a: 1 });
    expect(written.ok).toBe(true);
    await expect(headless.externalStore.readJson('udb_vectors/packs/y.json')).resolves.toEqual({ a: 1 });

    const custom = createInMemoryVectorFileStore();
    const overridden = createBootstrapVectorStores({
      getWindow: () => ({ SillyTavern: { getContext: () => ({}) } }),
      vectorExternalStore: custom,
      indexedDb: null,
    });
    expect(overridden.externalStore).toBe(custom);
  });

  it('PW-21: crossfire index lookup requires the exact isolation-prefixed comment', () => {
    const entries = [
      { comment: '随便聊聊纪要索引条目', content: 'WRONG' },
      { comment: 'ACU-[other]-TavernDB-ACU-CustomExport-纪要索引', content: 'OTHER' },
      { comment: 'ACU-[branch_a]-TavernDB-ACU-CustomExport-纪要索引', content: 'RIGHT' },
      { comment: 'TavernDB-ACU-CustomExport-纪要索引', content: 'UNPREFIXED' },
    ];
    expect(findCrossfireIndexEntryContent(entries, 'branch_a')).toBe('RIGHT');
    expect(findCrossfireIndexEntryContent(entries, '')).toBe('UNPREFIXED');
    expect(findCrossfireIndexEntryContent(entries, 'missing_iso')).toBeNull();
  });

  it('PW-35/PW-36: startup invokes pending-greenlight recovery and legacy hidden-entry migration best-effort', async () => {
    const wb = createW5FakeWorldbook();
    const recoverPendingGreenlights = vi.fn(async () => 2);
    const migrateLegacyHiddenAgentEntriesIfNeeded = vi.fn(async () => undefined);
    const wbRecord = wb.domain as unknown as Record<string, unknown>;
    wbRecord['recoverPendingGreenlights'] = recoverPendingGreenlights;
    wbRecord['migrateLegacyHiddenAgentEntriesIfNeeded'] = migrateLegacyHiddenAgentEntriesIfNeeded;

    const runtime = createUdbAppRuntime({
      getWindow: () => ({}),
      mountGlobalApi: false,
      overrides: {
        host: createW5FakeHost().host,
        settings: createW5FakeSettings({}),
        table: createW5FakeTable(null),
        worldbook: wb.domain,
        ai: createW5FakeAi().gateway,
      },
    });
    runtimes.push(runtime);

    await runtime.start();
    expect(recoverPendingGreenlights).toHaveBeenCalledTimes(1);
    expect(migrateLegacyHiddenAgentEntriesIfNeeded).toHaveBeenCalledTimes(1);
    expect(runtime.getStatus()).toBe('running');
  });

  it('PW-35/PW-36: a throwing startup recovery never breaks startup', async () => {
    const wb = createW5FakeWorldbook();
    const wbRecord = wb.domain as unknown as Record<string, unknown>;
    wbRecord['recoverPendingGreenlights'] = vi.fn(async () => { throw new Error('recovery exploded'); });
    wbRecord['migrateLegacyHiddenAgentEntriesIfNeeded'] = vi.fn(async () => { throw new Error('migration exploded'); });

    const runtime = createUdbAppRuntime({
      getWindow: () => ({}),
      mountGlobalApi: false,
      overrides: {
        host: createW5FakeHost().host,
        settings: createW5FakeSettings({}),
        table: createW5FakeTable(null),
        worldbook: wb.domain,
        ai: createW5FakeAi().gateway,
      },
    });
    runtimes.push(runtime);

    await runtime.start();
    expect(runtime.getStatus()).toBe('running');
  });

  it('PW-31: embedding calls from the wired vector domain are forwarded to the runtime API call log', async () => {
    const starts: Array<Record<string, unknown>> = [];
    const finishes: Array<Record<string, unknown>> = [];
    const fetchFn = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/api/files/upload')) {
        return new Response('{}', { status: 200 });
      }
      if (url.includes('embed.example')) {
        const parsed = JSON.parse(String(init?.body)) as { input: string[] };
        return new Response(JSON.stringify({
          data: parsed.input.map((_, index) => ({ index, embedding: [1, 0] })),
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response('not found', { status: 404 });
    });
    const catalog = createW5ChronicleCatalog([
      ['row_id', '时间跨度', '地点', '概要', '编码索引', '纪要'],
      ['r1', '晨', '森林', '拾起怀表', 'E001', '主角拾起银色怀表'],
    ]);
    const settings = createW5FakeSettings({}, snap => ({
      ...snap,
      globalMeta: {
        ...snap.globalMeta,
        summaryVectorIndexModeGlobal: true,
        vectorMemoryConfigGlobal: {
          enabled: true,
          embeddingEndpoint: 'https://embed.example/v1',
          embeddingModel: 'embed-v1',
          summaryIndexKeywordMinRows: 1,
          topK: 5,
          minScore: 0,
        },
      },
    }));
    const runtime = createUdbAppRuntime({
      getWindow: () => ({}),
      mountGlobalApi: false,
      fetchFn: fetchFn as unknown as typeof fetch,
      onAiCallLog: {
        onStart: event => { starts.push(event as unknown as Record<string, unknown>); },
        onFinish: event => { finishes.push(event as unknown as Record<string, unknown>); },
      },
      overrides: {
        host: createW5FakeHost().host,
        settings,
        table: createW5FakeTable(catalog),
        worldbook: createW5FakeWorldbook().domain,
        ai: createW5FakeAi().gateway,
      },
    });
    runtimes.push(runtime);

    const sync = await runtime.services.vector.syncChronicleIndex({
      chatId: 'chat-1',
      isolationKey: '',
      catalog,
    });
    expect(sync.ok).toBe(true);
    expect(starts.some(entry => entry['kind'] === 'embedding')).toBe(true);
    expect(finishes.some(entry => entry['status'] === 'success' && entry['httpStatus'] === 200)).toBe(true);
  });
});

describe('createUdbAppRuntime W8B-2 webResearchProvider wiring (#17)', () => {
  const runtimes: UdbAppRuntime[] = [];

  afterEach(async (): Promise<void> => {
    while (runtimes.length > 0) {
      await runtimes.pop()?.dispose();
    }
    vi.unstubAllGlobals();
  });

  function buildWebRuntime(options: {
    readonly fetchFn: typeof fetch;
    readonly settings: ISettingsDomain;
    readonly ai?: IAiGateway;
  }): UdbAppRuntime {
    const fakeHost = createW5FakeHost({ chatId: 'chat-web-1', chat: [] });
    const mutableHost = fakeHost.host as unknown as { getRequestHeaders: () => Record<string, string> };
    mutableHost.getRequestHeaders = (): Record<string, string> => ({ 'x-csrf-token': 'csrf-w8b2' });
    const runtime: UdbAppRuntime = createUdbAppRuntime({
      getWindow: (): Record<string, unknown> => ({}),
      mountGlobalApi: false,
      fetchFn: options.fetchFn,
      overrides: {
        host: fakeHost.host,
        settings: options.settings,
        table: createW5FakeTable(null),
        worldbook: createW5FakeWorldbook().domain,
        ai: options.ai ?? createW5FakeAi().gateway,
      },
    });
    runtimes.push(runtime);
    return runtime;
  }

  function extractWebProvider(runtime: UdbAppRuntime): (query: string) => Promise<string> {
    const holder = runtime.services.continuation as unknown as {
      runner: { readonly webResearchProvider?: (query: string) => Promise<string> };
    };
    const provider: ((query: string) => Promise<string>) | undefined = holder.runner.webResearchProvider;
    expect(provider).toBeDefined();
    if (!provider) throw new Error('bootstrap did not wire a webResearchProvider');
    return provider;
  }

  it('wires a real provider: encyclopedia + TT SearXNG execute with CSRF headers and live settings', async (): Promise<void> => {
    const { fetchFn, calls } = createW8b2Fetch();
    const settings: ISettingsDomain = createW5FakeSettings({
      continuationSettings: {
        webResearch: {
          enabled: true,
          sources: { moegirl: true, wikipediaZh: true, wikipediaEn: false, baidu: false },
          searchProvider: 'searxng',
          searxngBaseUrl: 'https://searx.example.org',
          pageCharLimit: 4000,
          blockedDomains: '',
        },
      },
    });
    const runtime: UdbAppRuntime = buildWebRuntime({ fetchFn, settings });
    const provider: (query: string) => Promise<string> = extractWebProvider(runtime);

    const text: string = await provider('初音未来');
    expect(text).toContain('萌娘百科');
    expect(text).toContain('中文维基百科');
    expect(text).toContain('SearXNG 搜索结果');
    expect(text).toContain('标题甲');
    expect(calls.some((c: W8b2RecordedCall): boolean => c.url.includes('zh.moegirl.org.cn'))).toBe(true);
    expect(calls.some((c: W8b2RecordedCall): boolean => c.url.includes('zh.wikipedia.org'))).toBe(true);
    const searxCall: W8b2RecordedCall | undefined = calls.find(
      (c: W8b2RecordedCall): boolean => c.url.startsWith('/api/search/searxng'),
    );
    expect(searxCall).toBeDefined();
    expect(searxCall?.init?.method).toBe('POST');
    const headers: Record<string, unknown> = (searxCall?.init?.headers ?? {}) as Record<string, unknown>;
    expect(headers['x-csrf-token']).toBe('csrf-w8b2');
    const body: Record<string, unknown> = JSON.parse(String(searxCall?.init?.body ?? '{}')) as Record<string, unknown>;
    expect(body['baseUrl']).toBe('https://searx.example.org');
    expect(body['query']).toBe('初音未来');

    // Live settings: switching sources is honoured on the next invocation
    // (the provider re-reads the settings section instead of a frozen copy).
    const sections = settings.getActiveProfile().sections as Record<string, unknown>;
    sections['continuationSettings'] = {
      webResearch: {
        enabled: true,
        sources: { moegirl: false, wikipediaZh: false, wikipediaEn: true, baidu: false },
        searchProvider: 'searxng',
        searxngBaseUrl: '',
        pageCharLimit: 4000,
        blockedDomains: '',
      },
    };
    const before: number = calls.length;
    const switched: string = await provider('Hatsune Miku');
    const batch: W8b2RecordedCall[] = calls.slice(before);
    expect(switched).toContain('英文维基百科');
    expect(switched).not.toContain('萌娘百科：');
    expect(batch.some((c: W8b2RecordedCall): boolean => c.url.includes('moegirl'))).toBe(false);
    expect(batch.some((c: W8b2RecordedCall): boolean => c.url.startsWith('/api/search/searxng'))).toBe(false);
    expect(batch.some((c: W8b2RecordedCall): boolean => c.url.includes('en.wikipedia.org'))).toBe(true);

    const beforeEmpty: number = calls.length;
    await expect(provider('   ')).resolves.toBe('');
    expect(calls).toHaveLength(beforeEmpty);
  });

  it('a real continuation run executes the provider instead of silently skipping web research', async (): Promise<void> => {
    const { fetchFn, calls } = createW8b2Fetch();
    const settings: ISettingsDomain = createW5FakeSettings({
      continuationSettings: {
        webResearch: {
          enabled: true,
          sources: { moegirl: true, wikipediaZh: true, wikipediaEn: false, baidu: false },
          searchProvider: 'searxng',
          searxngBaseUrl: 'https://searx.example.org',
          pageCharLimit: 4000,
          blockedDomains: '',
        },
      },
    });
    const ai: { gateway: IAiGateway; requests: AiCompletionRequest[] } = createW5FakeAi();
    const runtime: UdbAppRuntime = buildWebRuntime({ fetchFn, settings, ai: ai.gateway });
    const continuation = runtime.services.continuation as unknown as {
      createSession: (options: {
        chatId?: string | null;
        seedOutlines?: readonly {
          stageIndex: number; title: string; goal: string; beats: string[];
          targetTurns: number; status: 'awaiting_review';
        }[];
      }) => { readonly sessionId: string };
      approveOutline: (sessionId: string) => unknown;
      startOrResume: (
        sessionId: string,
        executor: (instruction: string, signal: AbortSignal) => Promise<{ ok: boolean }>,
      ) => Promise<{ readonly status: string }>;
    };

    const session: { readonly sessionId: string } = continuation.createSession({
      chatId: 'chat-web-1',
      seedOutlines: [{
        stageIndex: 0,
        title: '初音未来',
        goal: '介绍初音未来',
        beats: ['介绍初音未来'],
        targetTurns: 1,
        status: 'awaiting_review',
      }],
    });
    continuation.approveOutline(session.sessionId);
    const final: { readonly status: string } = await continuation.startOrResume(
      session.sessionId,
      async (_instruction: string, _signal: AbortSignal): Promise<{ ok: boolean }> => ({ ok: true }),
    );

    expect(final.status).not.toBe('failed');
    // The provider really ran: encyclopedia + SearXNG fetches were issued...
    expect(calls.some((c: W8b2RecordedCall): boolean => c.url.includes('moegirl') || c.url.includes('wikipedia.org'))).toBe(true);
    expect(calls.some((c: W8b2RecordedCall): boolean => c.url.startsWith('/api/search/searxng'))).toBe(true);
    // ...and its text reached the turn-instruction AI request.
    const aiText: string = ai.requests
      .flatMap((req: AiCompletionRequest): string[] => req.messages.map((m): string => m.content))
      .join('\n');
    expect(aiText).toContain('萌娘百科');
  });
});
