// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { HostContext } from '../../src/core/types/host';
import type { TableDatabase } from '../../src/core/types/table';
import { createHostEventBus } from '../../src/core/host/events';
import { resetLoggerForTests } from '../../src/core/utils/logger';
import { createChatGateway } from '../../src/data/gateways/chat-gateway';
import { resetChatSaveSchedulerForTests } from '../../src/data/storage/chat-history';
import {
  getTavernSettingsNamespace,
  resetTavernStorageForTests,
} from '../../src/data/storage/tavern-storage';
import {
  createInitialRuntimeState,
  RuntimeStateStore,
} from '../../src/services/runtime/state-store';
import { SettingsService } from '../../src/services/runtime/settings-service';
import { SendLeaseManager } from '../../src/services/runtime/send-lease';
import {
  EventOrchestrator,
  type AutoUpdateSchedulerPort,
} from '../../src/services/runtime/event-orchestrator';
import type { AutoCardUpdaterApi } from '../../src/services/runtime/global-api';
import {
  createUnbirthRuntime,
  disposeRuntime,
  getRuntime,
  initializeRuntime,
  type UnbirthRuntime,
} from '../../src/services/runtime';
import { resetWorldbookPipelineState } from '../../src/services/worldbook';

// ─── Test environment helpers ───────────────────────────────────────────────

interface FakeHostOptions {
  chat?: Array<Record<string, unknown>>;
  chatId?: string;
  extensionSettings?: Record<string, unknown>;
  saveSettings?: () => unknown;
  mainApi?: string;
}

interface FakeHost {
  context: Record<string, unknown> & HostContext;
  eventSource: {
    on: (event: string, listener: (...args: unknown[]) => unknown) => void;
    makeFirst: (event: string, listener: (...args: unknown[]) => unknown) => void;
    makeLast: (event: string, listener: (...args: unknown[]) => unknown) => void;
    removeListener: (event: string, listener: (...args: unknown[]) => unknown) => void;
    emit: (event: string, ...args: unknown[]) => void;
  };
  listeners: Map<string, Array<(...args: unknown[]) => unknown>>;
  emit: (eventName: string, ...args: unknown[]) => void;
}

const EVENT_TYPES = {
  CHAT_CHANGED: 'chat_changed',
  GENERATION_STARTED: 'generation_started',
  GENERATION_STOPPED: 'generation_stopped',
  GENERATION_ENDED: 'generation_ended',
  MESSAGE_RECEIVED: 'message_received',
  MESSAGE_DELETED: 'message_deleted',
  MESSAGE_SWIPED: 'message_swiped',
  MESSAGE_UPDATED: 'message_updated',
  MESSAGE_SENT: 'message_sent',
  MAIN_API_CHANGED: 'main_api_changed',
  GENERATION_AFTER_COMMANDS: 'generation_after_commands',
  CHAT_COMPLETION_SETTINGS_READY: 'chat_completion_settings_ready',
  GENERATE_AFTER_DATA: 'generate_after_data',
  WORLDINFO_ENTRIES_LOADED: 'worldinfo_entries_loaded',
};

function installFakeHost(options: FakeHostOptions = {}): FakeHost {
  const listeners = new Map<string, Array<(...args: unknown[]) => unknown>>();
  const add = (event: string, listener: (...args: unknown[]) => unknown): void => {
    const bucket = listeners.get(event) ?? [];
    bucket.push(listener);
    listeners.set(event, bucket);
  };
  const removeListener = (event: string, listener: (...args: unknown[]) => unknown): void => {
    const bucket = listeners.get(event);
    if (!bucket) return;
    const index = bucket.indexOf(listener);
    if (index >= 0) bucket.splice(index, 1);
  };
  const emit = (event: string, ...args: unknown[]): void => {
    for (const listener of [...(listeners.get(event) ?? [])]) listener(...args);
  };
  const eventSource = {
    on: add,
    makeFirst: add,
    makeLast: add,
    removeListener,
    emit,
  };
  const context = {
    chat: options.chat ?? [],
    chatId: options.chatId ?? 'chat-1',
    eventSource,
    eventTypes: EVENT_TYPES,
    extensionSettings: options.extensionSettings ?? {},
    saveSettingsDebounced: options.saveSettings ?? vi.fn(() => true),
    saveChat: vi.fn(async () => true),
    stopGeneration: vi.fn(),
    mainApi: options.mainApi ?? 'openai',
  } as unknown as Record<string, unknown> & HostContext;

  const st = { getContext: () => context };
  (window as unknown as Record<string, unknown>).SillyTavern = st;
  (globalThis as unknown as Record<string, unknown>).SillyTavern = st;
  return {
    context,
    eventSource,
    listeners,
    emit: (eventName, ...args) => emit(EVENT_TYPES[eventName as keyof typeof EVENT_TYPES] ?? eventName, ...args),
  };
}

function makeDatabase(): TableDatabase {
  return {
    mate: {
      type: 'chatSheets',
      version: 1,
      updateConfigUiSentinel: -1,
      globalInjectionConfig: {
        readableEntryPlacement: { position: 'after_character_definition', depth: 4, order: 100 },
        wrapperPlacement: { position: 'after_character_definition', depth: 4, order: 100 },
      },
    },
    sheet_items: {
      uid: 'items',
      name: 'items',
      orderNo: 0,
      content: [
        ['row_id', 'name'],
        ['1', '剑'],
      ],
      sourceData: { note: '', initNode: '', deleteNode: '', updateNode: '', insertNode: '' },
      updateConfig: { uiSentinel: -1, contextDepth: 3, updateFrequency: 1, batchSize: 3, skipFloors: 0 },
      exportConfig: {
        enabled: false,
        splitByRow: false,
        entryName: '',
        entryType: 'selective',
        keywords: '',
        preventRecursion: false,
        injectionTemplate: '',
        extraIndexEnabled: false,
        extraIndexEntryName: '',
        extraIndexColumns: [],
        extraIndexColumnModes: {},
        extraIndexInjectionTemplate: '',
        entryPlacement: { position: 'after_character_definition', depth: 4, order: 100 },
        extraIndexPlacement: { position: 'after_character_definition', depth: 4, order: 100 },
        fixedEntryPlacement: { position: 'after_character_definition', depth: 4, order: 100 },
        fixedIndexPlacement: { position: 'after_character_definition', depth: 4, order: 100 },
      },
    },
  } as unknown as TableDatabase;
}

function makeCheckpointMessage(data: TableDatabase): Record<string, unknown> {
  return {
    is_user: false,
    mes: '回复',
    TavernDB_ACU_IsolatedData: {
      '': {
        _acu_storage_version: 2,
        storageFrame: {
          version: 2,
          checkpoint: { kind: 'full', createdAt: 1, reason: 'init', data },
          logEntries: [],
        },
      },
    },
  };
}

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function createFakeLocalStorage(): Storage {
  const data = new Map<string, string>();
  return {
    get length() {
      return data.size;
    },
    clear: () => data.clear(),
    getItem: (key: string) => (data.has(key) ? data.get(key)! : null),
    key: (index: number) => Array.from(data.keys())[index] ?? null,
    removeItem: (key: string) => {
      data.delete(key);
    },
    setItem: (key: string, value: string) => {
      data.set(key, String(value));
    },
  } as Storage;
}

let activeRuntime: UnbirthRuntime | null = null;

beforeEach(() => {
  (globalThis as unknown as Record<string, unknown>).window = {
    localStorage: createFakeLocalStorage(),
  };
  resetTavernStorageForTests();
  resetChatSaveSchedulerForTests();
  resetLoggerForTests();
  resetWorldbookPipelineState();
  try {
    (window as unknown as { localStorage: Storage }).localStorage.clear();
  } catch {
    // ignore
  }
  delete (window as unknown as Record<string, unknown>).AutoCardUpdaterAPI;
  delete (window as unknown as Record<string, unknown>).unbirthDBPrepareCompletion;
  delete (globalThis as unknown as Record<string, unknown>).AutoCardUpdaterAPI;
  delete (globalThis as unknown as Record<string, unknown>).unbirthDBPrepareCompletion;
});

afterEach(() => {
  try {
    if (activeRuntime) activeRuntime.dispose();
  } finally {
    activeRuntime = null;
    disposeRuntime();
  }
  vi.restoreAllMocks();
  delete (window as unknown as Record<string, unknown>).SillyTavern;
  delete (globalThis as unknown as Record<string, unknown>).SillyTavern;
  delete (window as unknown as Record<string, unknown>).AutoCardUpdaterAPI;
  delete (window as unknown as Record<string, unknown>).unbirthDBPrepareCompletion;
  delete (globalThis as unknown as Record<string, unknown>).AutoCardUpdaterAPI;
  delete (globalThis as unknown as Record<string, unknown>).unbirthDBPrepareCompletion;
  delete (globalThis as unknown as Record<string, unknown>).window;
  resetTavernStorageForTests();
  resetChatSaveSchedulerForTests();
});

// ═══════════════════════════════════════════════════════════════════════════
// RuntimeStateStore
// ═══════════════════════════════════════════════════════════════════════════

describe('RuntimeStateStore', () => {
  it('notifies subscribers only when fields change and bumps epochs', () => {
    const store = new RuntimeStateStore();
    expect(store.getState()).toEqual(createInitialRuntimeState());

    const listener = vi.fn();
    const unsubscribe = store.subscribe(listener);
    store.setState({ currentChatId: 'chat-1' });
    expect(store.getState().currentChatId).toBe('chat-1');
    expect(listener).toHaveBeenCalledTimes(1);

    store.setState({ currentChatId: 'chat-1' });
    expect(listener).toHaveBeenCalledTimes(1);

    expect(store.bumpChatChangeEpoch()).toBe(1);
    expect(store.bumpStopEpoch()).toBe(1);
    expect(store.getState().chatChangeEpoch).toBe(1);
    expect(store.getState().stopEpoch).toBe(1);

    unsubscribe();
    store.setState({ lastError: 'boom' });
    expect(listener).toHaveBeenCalledTimes(3);
    store.dispose();
    store.setState({ lastError: 'after-dispose' });
    expect(store.getState().lastError).toBe('boom');
  });

  it('emits typed events and tolerates listener errors', () => {
    const store = new RuntimeStateStore();
    const seen: string[] = [];
    store.on('ui-event', (event) => seen.push(event.type));
    store.on('ui-event', () => {
      throw new Error('listener boom');
    });
    store.emitUiEvent({ type: 'chat-changed', chatId: 'c1' });
    store.emitUiEvent({ type: 'settings-changed', source: 'test' });
    expect(seen).toEqual(['chat-changed', 'settings-changed']);

    const errors: string[] = [];
    store.on('error', (payload) => errors.push(payload.message));
    store.setError('failed');
    expect(store.getState().lastError).toBe('failed');
    expect(errors).toEqual(['failed']);
    store.dispose();
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// SendLeaseManager
// ═══════════════════════════════════════════════════════════════════════════

describe('SendLeaseManager', () => {
  it('captures, supersedes and invalidates leases across chat changes and stops', () => {
    const leases = new SendLeaseManager({ now: () => 100 });
    const first = leases.capture({ chatId: 'c1', isolationKey: '' });
    expect(leases.isCurrent(first)).toBe(true);
    expect(leases.isValidFor(first, { chatId: 'c1', isolationKey: '' })).toBe(true);
    expect(leases.isValidFor(first, { chatId: 'other' })).toBe(false);

    const second = leases.capture({ chatId: 'c1', isolationKey: '' });
    expect(second.id).toBeGreaterThan(first.id);
    expect(leases.isCurrent(first)).toBe(false);
    expect(leases.isCurrent(second)).toBe(true);

    leases.onGenerationStopped();
    expect(leases.isCurrent(second)).toBe(false);
    expect(leases.getStopReason()).toBe('generation_stopped');

    const third = leases.capture({ chatId: 'c1', isolationKey: '' });
    leases.onChatChanged();
    expect(leases.isCurrent(third)).toBe(false);
    expect(leases.getChatEpoch()).toBe(1);
    expect(leases.getStopReason()).toBe('chat_changed');
  });

  it('guards re-entrant operations until released', () => {
    const leases = new SendLeaseManager();
    const release = leases.beginOperation('table-fill');
    expect(release).toBeTypeOf('function');
    expect(leases.getActiveOperation()).toBe('table-fill');
    expect(leases.beginOperation('plot')).toBeNull();
    release?.();
    expect(leases.getActiveOperation()).toBeNull();
    const second = leases.beginOperation('plot');
    expect(second).toBeTypeOf('function');
    second?.();
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// SettingsService
// ═══════════════════════════════════════════════════════════════════════════

describe('SettingsService', () => {
  it('refuses writes before load and loads defaults from empty storage', () => {
    installFakeHost();
    const service = new SettingsService();
    expect(service.save().saved).toBe(false);
    expect(service.save().code).toBe('settings_loading');
    expect(service.transact(['autoUpdateThreshold'], (s) => { s.autoUpdateThreshold = 5; }).code).toBe('settings_loading');

    const loaded = service.load();
    expect(loaded.autoUpdateThreshold).toBe(3);
    expect(service.isLoaded()).toBe(true);
    expect(service.getRevision()).toBe(1);
  });

  it('persists transactions and rolls back memory when storage rejects writes', () => {
    installFakeHost();
    const service = new SettingsService();
    service.load();

    const events: string[] = [];
    service.subscribe((_settings, meta) => events.push(meta.source));

    const result = service.transact(['autoUpdateThreshold', 'manualSelectedTables'], (settings) => {
      settings.autoUpdateThreshold = 7;
      settings.manualSelectedTables = ['sheet_items'];
    });
    expect(result.ok).toBe(true);
    expect(result.changed).toEqual(['autoUpdateThreshold', 'manualSelectedTables']);
    expect(events).toEqual(['transact']);

    const namespace = getTavernSettingsNamespace();
    expect(namespace).toBeTruthy();
    const stored = JSON.parse(String(namespace!['shujuku_v120_profile_v1____default____settings']));
    expect(stored.autoUpdateThreshold).toBe(7);

    resetTavernStorageForTests();
    installFakeHost({ saveSettings: () => false });
    const failing = new SettingsService();
    failing.load();
    const before = failing.getSettings().autoUpdateThreshold;
    const failed = failing.transact(['autoUpdateThreshold'], (settings) => {
      settings.autoUpdateThreshold = 99;
    });
    expect(failed.ok).toBe(false);
    expect(failed.code).toBe('save_failed');
    expect(failing.getSettings().autoUpdateThreshold).toBe(before);
  });

  it('updates patches and round-trips export/import JSON', () => {
    installFakeHost();
    const service = new SettingsService();
    service.load();

    const updated = service.updateSettings({ autoUpdateThreshold: 11, toastMuteEnabled: true });
    expect(updated.ok).toBe(true);
    expect(service.getSettings().autoUpdateThreshold).toBe(11);
    expect(service.getSettings().toastMuteEnabled).toBe(true);

    const exported = service.exportSettingsJson();
    const parsed = JSON.parse(exported);
    expect(parsed.autoUpdateThreshold).toBe(11);
    expect(parsed.dataIsolationHistory).toBeUndefined();

    const imported = service.importSettingsJson(JSON.stringify({ ...parsed, autoUpdateThreshold: 4 }));
    expect(imported.ok).toBe(true);
    expect(service.getSettings().autoUpdateThreshold).toBe(4);
    expect(service.importSettingsJson('{bad json').ok).toBe(false);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// EventOrchestrator
// ═══════════════════════════════════════════════════════════════════════════

describe('EventOrchestrator', () => {
  function createOrchestratorFixture(overrides: Partial<Parameters<typeof EventOrchestrator>[0]> = {}) {
    const host = installFakeHost({
      chat: [
        { is_user: true, mes: '用户输入' },
        { is_user: false, mes: 'AI 回复' },
      ],
      chatId: 'chat-1',
    });
    const settings = new SettingsService();
    settings.load();
    const store = new RuntimeStateStore();
    const sendLease = new SendLeaseManager();
    const db = makeDatabase();
    const loadDatabase = vi.fn(async () => db);
    const syncWorldbook = vi.fn(async () => ({ status: 'updated' }));
    const runOptimization = vi.fn(async () => ({ status: 'ok' }));
    const triggerNow = vi.fn(async () => true);
    const onChatChanged = vi.fn();
    const scheduler: AutoUpdateSchedulerPort = { triggerNow, onChatChanged };
    const handleGenerationEnd = vi.fn(async () => true);
    const eventBus = createHostEventBus(() => host.context);
    const chatGateway = createChatGateway(() => host.context);
    const uiEvents: Array<{ type: string; chatId?: string; source?: string }> = [];
    store.on('ui-event', (event) => uiEvents.push(event as { type: string; chatId?: string; source?: string }));

    const orchestrator = new EventOrchestrator({
      store,
      settings,
      eventBus,
      chatGateway,
      getIsolationKey: () => '',
      getActiveTemplate: () => null,
      loadDatabase,
      syncWorldbook,
      runOptimization,
      scheduler,
      autoLoop: { handleGenerationEnd },
      sendLease,
      rebuildDelayMs: 5,
      newMessageDebounceMs: 5,
      mutationDebounceMs: 5,
      ...overrides,
    });
    orchestrator.start();
    return {
      host,
      store,
      settings,
      sendLease,
      db,
      loadDatabase,
      syncWorldbook,
      runOptimization,
      triggerNow,
      onChatChanged,
      handleGenerationEnd,
      orchestrator,
      uiEvents,
    };
  }

  it('rebuilds table state after CHAT_CHANGED and settles once', async () => {
    const fixture = createOrchestratorFixture();
    fixture.host.emit('CHAT_CHANGED', 'chat-1');
    expect(fixture.store.getState().chatChangeEpoch).toBe(1);
    expect(fixture.store.getState().currentChatId).toBe('chat-1');
    expect(fixture.uiEvents[0]).toEqual({ type: 'chat-changed', chatId: 'chat-1' });

    await wait(25);
    expect(fixture.loadDatabase).toHaveBeenCalledTimes(1);
    expect(fixture.syncWorldbook).toHaveBeenCalledWith(expect.objectContaining({ chatId: 'chat-1', trigger: 'chat-rebuild' }));
    expect(fixture.store.getState().currentDb).toBe(fixture.db);
    expect(fixture.uiEvents.map((event) => event.type)).toEqual(['chat-changed', 'chat-rebuild-settled']);
    fixture.orchestrator.dispose();
  });

  it('runs optimization, auto-loop continuation and auto update on GENERATION_ENDED in order', async () => {
    const order: string[] = [];
    const fixture = createOrchestratorFixture({
      runOptimization: vi.fn(async () => {
        order.push('optimization');
        return { status: 'ok' };
      }),
      autoLoop: {
        handleGenerationEnd: vi.fn(async () => {
          order.push('auto-loop');
          return true;
        }),
      },
      scheduler: {
        triggerNow: vi.fn(async () => {
          order.push('update');
          return true;
        }),
        onChatChanged: vi.fn(),
      },
    });

    fixture.host.emit('GENERATION_ENDED', 1);
    await wait(25);
    expect(order).toEqual(['optimization', 'auto-loop', 'update']);
    expect(fixture.store.getState().currentDb).toBe(fixture.db);
    fixture.orchestrator.dispose();
  });

  it('cancels queued auto tasks on deletion and refreshes after mutation debounce', async () => {
    const fixture = createOrchestratorFixture();
    fixture.host.emit('MESSAGE_DELETED', 1);
    expect(fixture.onChatChanged).toHaveBeenCalledTimes(1);
    await wait(25);
    expect(fixture.loadDatabase).toHaveBeenCalledTimes(1);
    expect(fixture.uiEvents.some((event) => event.type === 'chat-mutated')).toBe(true);
    fixture.orchestrator.dispose();
  });

  it('bumps stop epoch and invalidates send lease on GENERATION_STOPPED, dropping pending work', async () => {
    const fixture = createOrchestratorFixture();
    const lease = fixture.sendLease.capture({ chatId: 'chat-1' });
    fixture.host.emit('GENERATION_ENDED', 1);
    fixture.host.emit('GENERATION_STOPPED');
    expect(fixture.store.getState().stopEpoch).toBe(1);
    expect(fixture.sendLease.isCurrent(lease)).toBe(false);
    await wait(25);
    expect(fixture.runOptimization).not.toHaveBeenCalled();
    fixture.orchestrator.dispose();
  });

  it('detaches host listeners and clears timers on dispose', async () => {
    const fixture = createOrchestratorFixture();
    fixture.host.emit('CHAT_CHANGED', 'chat-1');
    fixture.orchestrator.dispose();
    expect(fixture.host.listeners.get(EVENT_TYPES.CHAT_CHANGED)?.length ?? 0).toBe(0);
    await wait(25);
    expect(fixture.loadDatabase).not.toHaveBeenCalled();
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// Runtime + global API
// ═══════════════════════════════════════════════════════════════════════════

describe('createUnbirthRuntime & global API', () => {
  function createRuntimeFixture(options: Partial<Parameters<typeof createUnbirthRuntime>[0]> = {}) {
    const db = makeDatabase();
    const chat = [
      { is_user: true, mes: '用户输入' },
      makeCheckpointMessage(db),
    ];
    const host = installFakeHost({ chat, chatId: 'chat-1' });
    const eventBus = createHostEventBus(() => host.context);
    const chatGateway = createChatGateway(() => host.context);
    const worldbookSync = vi.fn(async () => ({ status: 'updated' }));
    const optimizer = vi.fn(async () => ({ status: 'ok' }));
    const updateRunner = vi.fn(async (plan) => ({
      success: true,
      mode: plan.mode,
      originalMode: plan.mode,
      runId: 'run-1',
      targetMessageIndex: plan.targetMessageIndex,
      totalGroups: 0,
      completedGroups: 0,
      failedGroups: 0,
      skippedGroupKeys: [],
      skippedSheetKeys: [],
      skipReasons: {},
      updatedSheetKeys: [],
      filledSheetKeys: [],
      changedSheetKeys: [],
      errors: [],
      warnings: [],
      committed: false,
      checkpointWritten: false,
      resumeState: {
        version: 1,
        originalMode: plan.mode,
        targetMessageIndex: plan.targetMessageIndex,
        planSignature: '',
        completedGroupKeys: [],
        updatedAt: 0,
      },
    }));
    const uiSurface = {
      openVisualizer: vi.fn(async () => true),
      openSettings: vi.fn(async () => true),
      togglePanel: vi.fn(async () => true),
    };
    const sqlEngine = {
      exec: vi.fn(),
      query: vi.fn((sql: string) => ({ columns: ['value'], values: [[1]] })),
      transaction: <T,>(fn: () => T): T => fn(),
      listTables: () => [] as string[],
    };
    const runtime = createUnbirthRuntime({
      hostEventBus: eventBus,
      chatGateway,
      worldbookSync,
      optimizer,
      updateRunner,
      uiSurface,
      sqlEngine,
      getActiveTemplate: () => null,
      rebuildDelayMs: 5,
      newMessageDebounceMs: 5,
      mutationDebounceMs: 5,
      ...options,
    });
    activeRuntime = runtime;
    return { runtime, host, db, chat, worldbookSync, optimizer, updateRunner, uiSurface, sqlEngine, eventBus };
  }

  it('installs AutoCardUpdaterAPI and unbirthDBPrepareCompletion and removes them on dispose', () => {
    const { runtime } = createRuntimeFixture();
    const api = (window as unknown as Record<string, unknown>).AutoCardUpdaterAPI as AutoCardUpdaterApi;
    expect(api).toBeTypeOf('object');
    for (const method of [
      'getSettings',
      'updateSettings',
      'getCurrentTableData',
      'exportTableAsJson',
      'manualUpdate',
      'refreshWorldbook',
      'runSql',
      'getStatus',
      'getVersion',
      'openVisualizer',
      'togglePanel',
      'stopAll',
      'exportTableSnapshotsAtMessages',
      'registerTableUpdateCallback',
      '_notifyTableUpdate',
    ]) {
      expect(typeof api[method]).toBe('function');
    }
    expect(typeof (globalThis as unknown as Record<string, unknown>).unbirthDBPrepareCompletion).toBe('function');

    runtime.dispose();
    activeRuntime = null;
    expect((window as unknown as Record<string, unknown>).AutoCardUpdaterAPI).toBeUndefined();
    expect((globalThis as unknown as Record<string, unknown>).unbirthDBPrepareCompletion).toBeUndefined();
  });

  it('exposes settings, status, callbacks, UI surface and table data through the facade', async () => {
    const { runtime, db, uiSurface, updateRunner, worldbookSync } = createRuntimeFixture();
    const api = (window as unknown as Record<string, unknown>).AutoCardUpdaterAPI as AutoCardUpdaterApi;

    expect(api.getVersion()).toBe('unknown');
    await runtime.refreshDatabase();
    const status = api.getStatus();
    expect(status.chatId).toBe('chat-1');
    expect(status.hasDatabase).toBe(true);
    expect(status.version).toBe('unknown');

    const exported = api.getCurrentTableData() as TableDatabase;
    expect(exported.sheet_items.content[1][1]).toBe('剑');
    (exported.sheet_items as { name: string }).name = 'mutated';
    expect((api.getCurrentTableData() as TableDatabase).sheet_items.name).toBe('items');

    const updateResult = api.updateSettings({ autoUpdateThreshold: 8 });
    expect(updateResult.ok).toBe(true);
    expect(api.getSettings().autoUpdateThreshold).toBe(8);

    const callback = vi.fn();
    api.registerTableUpdateCallback(callback);
    api._notifyTableUpdate({ persisted: false });
    expect(callback).toHaveBeenCalledTimes(1);
    expect(callback.mock.calls[0][0]).toMatchObject({ sheet_items: { name: 'items' } });
    expect(callback.mock.calls[0][1]).toEqual({ persisted: false });
    api.unregisterTableUpdateCallback(callback);
    api._notifyTableUpdate();
    expect(callback).toHaveBeenCalledTimes(1);

    expect(await api.openVisualizer()).toBe(true);
    expect(await api.togglePanel()).toBe(true);
    expect(uiSurface.openVisualizer).toHaveBeenCalledTimes(1);
    expect(uiSurface.togglePanel).toHaveBeenCalledTimes(1);

    expect(await api.manualUpdate()).toBe(true);
    expect(updateRunner).toHaveBeenCalledWith(
      expect.objectContaining({ mode: 'manual', targetMessageIndex: 1 }),
      expect.any(AbortSignal),
    );
    expect(await api.refreshWorldbook()).toEqual({ status: 'updated' });
    expect(worldbookSync).toHaveBeenCalled();

    const snapshots = await api.exportTableSnapshotsAtMessages([1]);
    expect(snapshots.success).toBe(true);
    if (snapshots.success) {
      expect(snapshots.snapshots[0].messageIndex).toBe(1);
      expect(snapshots.snapshots[0].data.sheet_items.content[1][1]).toBe('剑');
    }
    expect(await api.exportTableSnapshotsAtMessages([-1])).toMatchObject({ success: false, code: 'invalid_message_indices' });

    expect(await api.importTableAsJson(JSON.stringify(db))).toBe(true);
    expect(await api.importTableAsJson('not-json')).toBe(false);

    const stopBefore = runtime.getState().stopEpoch;
    api.stopAll();
    expect(runtime.getState().stopEpoch).toBe(stopBefore + 1);
  });

  it('executes read SQL against the injected SQLite executor', async () => {
    const { runtime, sqlEngine } = createRuntimeFixture();
    const api = (window as unknown as Record<string, unknown>).AutoCardUpdaterAPI as AutoCardUpdaterApi;

    const result = await api.runSql('SELECT 1 AS value');
    expect(result).toMatchObject({
      success: true,
      type: 'query',
      columns: ['value'],
      rows: [{ value: 1 }],
    });
    expect(sqlEngine.query).toHaveBeenCalledWith('SELECT 1 AS value', undefined);

    const invalid = await api.executeSqlBatch('SELECT 1');
    expect(invalid).toMatchObject({ success: false });
    expect(runtime.getLastSqlError()).toBeNull();
  });

  it('initializes as a singleton runtime and disposes cleanly', async () => {
    installFakeHost({ chat: [{ is_user: false, mes: 'AI' }], chatId: 'chat-1' });
    const first = initializeRuntime({
      hostEventBus: createHostEventBus(() => ({
        chat: [],
        eventTypes: EVENT_TYPES,
        eventSource: { on: vi.fn(), removeListener: vi.fn(), emit: vi.fn() },
      }) as unknown as HostContext),
      getActiveTemplate: () => null,
      installGlobals: false,
    });
    expect(getRuntime()).not.toBeNull();
    const second = initializeRuntime();
    expect(second).toBe(first);
    disposeRuntime();
    expect(getRuntime()).toBeNull();
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// Completion template expansion across chat/text completion switches
// ═══════════════════════════════════════════════════════════════════════════

describe('completion template compatibility', () => {
  function createFixture() {
    const db = makeDatabase();
    const chat = [
      { is_user: true, mes: '用户输入' },
      makeCheckpointMessage(db),
    ];
    const host = installFakeHost({ chat, chatId: 'chat-1', mainApi: 'openai' });
    const eventBus = createHostEventBus(() => host.context);
    const chatGateway = createChatGateway(() => host.context);
    const runtime = createUnbirthRuntime({
      hostEventBus: eventBus,
      chatGateway,
      worldbookSync: vi.fn(async () => ({ status: 'updated' })),
      updateRunner: vi.fn(async () => ({ success: true, errors: [] })),
      getActiveTemplate: () => null,
      rebuildDelayMs: 1,
      newMessageDebounceMs: 1,
      mutationDebounceMs: 1,
    });
    activeRuntime = runtime;
    const current = runtime.getSettings();
    runtime.updateSettings({
      plotSettings: { ...current.plotSettings, enabled: false },
      decisionRecallSettings: { ...current.decisionRecallSettings, enabled: false },
    });
    return { runtime, host };
  }

  it('expands <random> across openai -> textgenerationwebui -> openai switches', async () => {
    const { host } = createFixture();
    const template = '<random min="7" max="7" />';
    const observed: unknown[] = [];
    for (const mode of ['openai', 'textgenerationwebui', 'openai']) {
      host.context.mainApi = mode;
      host.emit('MAIN_API_CHANGED', { apiId: mode });
      host.emit('GENERATION_AFTER_COMMANDS', 'normal', {}, false);
      await (globalThis as unknown as {
        unbirthDBPrepareCompletion: (chat: unknown, budget: number, abort: (i: boolean) => void, type: string) => Promise<void>;
      }).unbirthDBPrepareCompletion([], 4000, () => { throw new Error('unexpected generation abort'); }, 'normal');
      if (mode === 'openai') {
        host.emit('GENERATE_AFTER_DATA', { prompt: [{ role: 'system', content: template }] }, false);
        const request = { messages: [{ role: 'system', content: template }] };
        host.emit('CHAT_COMPLETION_SETTINGS_READY', request);
        observed.push(request.messages[0].content);
      } else {
        const request = { type: 'normal', prompt: `### User\n${template}\n### Assistant\n` };
        host.emit('GENERATE_AFTER_DATA', request, false);
        observed.push(request.prompt);
      }
    }
    expect(observed).toEqual(['7', '### User\n7\n### Assistant\n', '7']);
  });

  it('supports random id refs, if blocks and table cell tags in chat completion', async () => {
    const { host, runtime } = createFixture();
    await runtime.refreshDatabase();
    const request = {
      messages: [
        { role: 'system', content: '<random id="x" min="1" max="6" />$random:x|<if cell="items/1/name == 剑">yes<else>no</if>' },
        { role: 'user', content: '<if seed="用户">hit</if><if seed="missing">miss</if>' },
        { role: 'assistant', content: [{ type: 'text', text: '<random min="3" max="3" />' }] },
      ],
    };
    host.emit('CHAT_COMPLETION_SETTINGS_READY', request);
    expect(request.messages[0].content).toMatch(/^[1-6]\|yes$/);
    expect(request.messages[1].content).toBe('hit');
    expect(request.messages[2].content[0].text).toBe('3');
  });

  it('does not expand text-completion prompts while chat completion is active', () => {
    const { host } = createFixture();
    host.context.mainApi = 'openai';
    host.emit('MAIN_API_CHANGED', { apiId: 'openai' });
    const request = { type: 'normal', prompt: '<random min="7" max="7" />' };
    host.emit('GENERATE_AFTER_DATA', request, false);
    expect(request.prompt).toBe('<random min="7" max="7" />');
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// Legacy AutoCardUpdaterAPI compatibility methods
// ═══════════════════════════════════════════════════════════════════════════

describe('AutoCardUpdaterAPI legacy compatibility', () => {
  function setup() {
    const db = makeDatabase();
    const chat = [
      { is_user: true, mes: '用户输入' },
      { is_user: false, mes: '第一段回复' },
      { is_user: false, mes: '第二段回复' },
      makeCheckpointMessage(db),
    ];
    const host = installFakeHost({ chat, chatId: 'chat-1' });
    const eventBus = createHostEventBus(() => host.context);
    const chatGateway = createChatGateway(() => host.context);
    const sqlEngine = {
      exec: vi.fn(),
      query: vi.fn(() => ({ columns: ['value'], values: [[1]] })),
      transaction: <T,>(fn: () => T): T => fn(),
      listTables: () => [] as string[],
    };
    const runtime = createUnbirthRuntime({
      hostEventBus: eventBus,
      chatGateway,
      worldbookSync: vi.fn(async () => ({ status: 'updated' })),
      updateRunner: vi.fn(async () => ({ success: true, errors: [] })),
      sqlEngine,
      getActiveTemplate: () => null,
      rebuildDelayMs: 1,
      newMessageDebounceMs: 1,
      mutationDebounceMs: 1,
    });
    activeRuntime = runtime;
    const api = (window as unknown as Record<string, unknown>).AutoCardUpdaterAPI as AutoCardUpdaterApi;
    return { runtime, api, sqlEngine };
  }

  it('exposes all legacy compat methods', () => {
    const { api } = setup();
    for (const method of [
      'callAI', 'getTableTemplate', 'switchTemplatePreset', 'getTemplatePresetNames',
      'switchPlotPreset', 'getPlotPresets', 'getApiPresets', 'saveApiPreset',
      'deleteApiPreset', 'loadApiPreset', 'queryTableRows', 'getStoryContext',
      'resetAllDefaults', 'exportCombinedSettings', 'importCombinedSettings',
      'deleteInjectedEntries', 'exportJsonData', 'exportTemplate', 'importTemplate',
    ]) {
      expect(typeof api[method], method).toBe('function');
    }
  });

  it('handles AI, plot preset, story context and deprecated preset APIs safely', async () => {
    const { api } = setup();
    expect(await api.callAI([])).toBeNull();
    expect(await api.callAI([{ role: 'user', content: 'hi' }], { apiKey: 'secret' })).toBeNull();
    expect(api.getApiPresets()).toEqual([]);
    expect(api.saveApiPreset({ name: 'x' })).toBe(false);
    expect(api.deleteApiPreset('x')).toBe(false);
    expect(api.loadApiPreset('x')).toBe(false);
    expect(Array.isArray(api.getPlotPresets())).toBe(true);
    expect(api.getPlotPresetNames().length).toBeGreaterThan(0);
    expect(api.switchPlotPreset('missing')).toBe(false);
    expect(api.getStoryContext(2)).toBe('第二段回复\n\n回复');
  });

  it('lists, switches and retrieves template presets', async () => {
    const { api } = setup();
    expect(api.getTemplatePresetNames().length).toBeGreaterThan(0);
    const template = api.getTableTemplate({ scope: 'chat' });
    expect(template).not.toBeNull();
    expect(template).toHaveProperty('mate');

    const switched = await api.switchTemplatePreset('', { scope: 'global' });
    expect(switched).toMatchObject({ success: true, scope: 'global' });
    const missing = await api.switchTemplatePreset('__missing__', { scope: 'global' });
    expect(missing).toMatchObject({ success: false });
  });

  it('queries table rows through the SQL engine with validated identifiers', async () => {
    const { api, sqlEngine } = setup();
    const result = await api.queryTableRows({
      tableName: 'items',
      columns: ['name'],
      where: { name: '剑' },
      orderBy: 'name DESC',
      limit: 5,
    });
    expect(result).toMatchObject({ success: true, type: 'query', rows: [{ value: 1 }] });
    expect(sqlEngine.query).toHaveBeenCalledWith(
      'SELECT "name" FROM "items" WHERE "name" = ? ORDER BY "name" DESC LIMIT ? OFFSET ?',
      ['剑', 5, 0],
    );
    expect(await api.queryTableRows({ tableName: 'inventory; DROP TABLE items' })).toBeNull();
    expect(await api.queryTableRows({ tableName: 'items', columns: ['nope'] })).toBeNull();
  });

  it('imports templates into the current chat scope and resets defaults', async () => {
    const { api } = setup();
    const templateJson = JSON.stringify({
      mate: { type: 'chatSheets', version: 1 },
      sheet_custom: {
        uid: 'sheet_custom',
        name: 'custom',
        orderNo: 0,
        content: [['row_id', 'name'], ['1', 'x']],
        sourceData: {},
        updateConfig: {},
        exportConfig: {},
      },
    });
    const imported = await api.importTemplate(templateJson, { scope: 'chat' });
    expect(imported).toBe(true);
    expect(api.getTableTemplate({ scope: 'chat' })).toMatchObject({ sheet_custom: { name: 'custom' } });
    expect(await api.importTemplate('not-json', { scope: 'chat' })).toBe(false);
    expect(await api.resetAllDefaults()).toBe(true);
  });
});
