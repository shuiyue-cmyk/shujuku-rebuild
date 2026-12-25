import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChatMessageRecord, HostEventListener } from '@core/contracts';
import { mapSqlColumnIdentifiers, resolvePhysicalTableName } from '@core/sheet-identity';
import { LEGACY_SETTINGS_NAMESPACE, VNEXT_SETTINGS_NAMESPACE } from '@infra/host/storage-bridge';
import {
  LEGACY_STORAGE_KEY_GLOBAL_META,
  getLegacyProfileSettingsKey,
} from '@infra/migration/legacy-types';
import type { AutoCardUpdaterPublicApi, UdbAppRuntime, UdbAppServices, UiLauncherHooks } from '@app/contracts';
import { createUdbAppRuntime } from '@app/runtime/bootstrap-container';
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
