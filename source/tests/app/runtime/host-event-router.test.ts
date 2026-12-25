import { describe, expect, it, vi } from 'vitest';
import { EpochGuard, type TimerAdapter } from '@core/concurrency';
import type { ChatMessageRecord, HostEventListener, IHostGateway } from '@core/contracts';
import { createEmptySheet, type TableCatalog } from '@core/table-model';
import type { ISettingsDomain, ITableDomain, SettingsSnapshot, TableSessionState } from '@domain/contracts';
import type { IPlotDomain, IRecallDomain, IWorldbookDomain } from '@domain/m4-contracts';
import type {
  IContinuationDomain,
  IOptimizationDomain,
  IVectorDomain,
} from '@domain/m5-contracts';
import { createDefaultSettingsSnapshot } from '@domain/settings/defaults';
import { HOST_EVENT_NAMES } from '@app/contracts';
import { HostEventRouter } from '@app/runtime/host-event-router';
import { PerformanceTracer } from '@app/runtime/performance-tracer';

function createManualTimer(): TimerAdapter & {
  pendingCount: () => number;
  advanceBy: (ms: number) => void;
  flushAll: () => void;
} {
  let now = 0;
  let nextId = 1;
  const tasks = new Map<number, { fireAt: number; fn: () => void }>();

  return {
    setTimeout(fn: () => void, ms: number) {
      const id = nextId++;
      tasks.set(id, { fireAt: now + ms, fn });
      return id;
    },
    clearTimeout(handle: unknown) {
      tasks.delete(handle as number);
    },
    pendingCount: () => tasks.size,
    advanceBy(ms: number) {
      now += ms;
      const due = Array.from(tasks.entries())
        .filter(([, task]) => task.fireAt <= now)
        .sort((a, b) => a[1].fireAt - b[1].fireAt);
      for (const [id, task] of due) {
        if (tasks.has(id)) {
          tasks.delete(id);
          task.fn();
        }
      }
    },
    flushAll() {
      const all = Array.from(tasks.entries()).sort((a, b) => a[1].fireAt - b[1].fireAt);
      tasks.clear();
      for (const [, task] of all) {
        task.fn();
      }
    },
  };
}

function createSampleCatalog(): TableCatalog {
  const sheet = createEmptySheet({
    uid: 'sheet_chars',
    name: '角色表',
    headers: [null, '姓名', '状态'],
    orderNo: 0,
  });
  sheet.updateConfig = {
    uiSentinel: -1,
    contextDepth: 5,
    updateFrequency: 1,
    batchSize: 1,
    skipFloors: 0,
  };
  sheet.content.push([1, '林风', '正常']);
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
    sheet_chars: sheet,
  };
}

function createHarness(options?: {
  chat?: ChatMessageRecord[];
  chatId?: string | null;
  settingsMutator?: (snapshot: SettingsSnapshot) => SettingsSnapshot;
  standaloneRecall?: boolean;
  vectorEnabled?: boolean;
  vectorPausedByRecall?: boolean;
  optimizationEnabled?: boolean;
  optimizationAutoApply?: boolean;
  materializationRetries?: number;
  materializationRetryDelayMs?: number;
  mutationDebounceMs?: number;
  sleep?: (ms: number) => Promise<void>;
  getWindow?: () => Record<string, unknown> | null;
  tableReady?: boolean;
}) {
  let chat: ChatMessageRecord[] = options?.chat ? [...options.chat] : [];
  let chatId: string | null = options?.chatId !== undefined ? options.chatId : 'chat_001';
  const listeners = new Map<string, Set<HostEventListener>>();
  const timer = createManualTimer();
  let currentTime = 1_000_000;
  const clock = { now: () => currentTime };

  const baseSnapshot = createDefaultSettingsSnapshot();
  const mutableSnapshot = JSON.parse(JSON.stringify(baseSnapshot)) as SettingsSnapshot;
  const snapshot: SettingsSnapshot = options?.settingsMutator
    ? options.settingsMutator(mutableSnapshot)
    : mutableSnapshot;

  const host: IHostGateway = {
    isHostReady: () => true,
    getChat: () => chat,
    getChatLength: () => chat.length,
    getChatId: () => chatId,
    getCharacterId: () => 'char_1',
    getUserName: () => 'User',
    getPersonaDescription: () => '',
    getCurrentCharacter: () => null,
    getExtensionSettings: () => null,
    saveSettingsDebounced: vi.fn(),
    saveChat: vi.fn(async () => true),
    beginCoalescedSaveWindow: () => async () => {},
    onPostChatSave: () => () => {},
    setChatMessages: vi.fn(async () => true),
    deleteLastMessage: vi.fn(async () => true),
    stopGeneration: vi.fn(),
    getRequestHeaders: () => ({}),
    onHostEvent: vi.fn((eventName: string, listener: HostEventListener) => {
      let set = listeners.get(eventName);
      if (!set) {
        set = new Set();
        listeners.set(eventName, set);
      }
      set.add(listener);
      return () => {
        set?.delete(listener);
        if (set && set.size === 0) {
          listeners.delete(eventName);
        }
      };
    }),
    emitHostEvent: (eventName: string, ...args: unknown[]) => {
      const set = listeners.get(eventName);
      if (!set) return;
      for (const listener of Array.from(set)) {
        listener(...args);
      }
    },
    isWorldbookAvailable: () => true,
    listWorldbooks: vi.fn(async () => ['main_wb']),
    resolveRawWorldbookName: vi.fn(async (name: string) => name),
    getCharacterWorldbookBinding: vi.fn(async () => ({ primary: 'main_wb', additional: [] })),
    getWorldbookEntries: vi.fn(async () => []),
    setWorldbookEntries: vi.fn(async () => true),
    createWorldbookEntries: vi.fn(async () => true),
    deleteWorldbookEntries: vi.fn(async () => true),
    dispose: vi.fn(),
  };

  const catalog = createSampleCatalog();
  const tableReady = options?.tableReady ?? true;
  const loadChatSession = vi.fn(async (): Promise<TableSessionState> => ({
    chatId,
    isolationKey: snapshot.activeIsolationCode,
    epoch: 1,
    ready: tableReady,
    origin: 'udb_v3',
    catalog,
    lastFrameMessageIndex: chat.length > 0 ? chat.length - 1 : null,
    warnings: [],
  }));
  const runFillBatch = vi.fn(async () => ({
    ok: true,
    epoch: 1,
    groupsProcessed: 1,
    results: [],
  }));

  const table = {
    getSessionState: vi.fn((): TableSessionState => ({
      chatId,
      isolationKey: snapshot.activeIsolationCode,
      epoch: 1,
      ready: tableReady,
      origin: 'udb_v3',
      catalog,
      lastFrameMessageIndex: chat.length > 0 ? chat.length - 1 : null,
      warnings: [],
    })),
    isSqlReadReady: vi.fn(() => tableReady),
    loadChatSession,
    getCatalog: vi.fn(() => (tableReady ? catalog : null)),
    queryReadOnly: vi.fn(() => ({ columns: [], values: [] })),
    executeRawSql: vi.fn(),
    insertRow: vi.fn(),
    updateRow: vi.fn(),
    deleteRow: vi.fn(),
    upsertSheet: vi.fn(),
    dropSheet: vi.fn(),
    applyAiFillResponse: vi.fn(),
    onTableUpdated: () => () => {},
    onFillStart: () => () => {},
    runFillBatch,
    dispose: vi.fn(),
  } as unknown as ITableDomain & { runFillBatch: typeof runFillBatch };

  const settings = {
    load: vi.fn(async () => snapshot),
    getSnapshot: vi.fn(() => snapshot),
    getActiveProfile: vi.fn(() => snapshot.profile),
    getActiveIsolationCode: vi.fn(() => snapshot.activeIsolationCode),
    withWrite: vi.fn(),
    resolveApiPreset: vi.fn(() => null),
    listApiPresets: vi.fn(() => []),
    upsertApiPreset: vi.fn(),
    deleteApiPreset: vi.fn(),
    switchIsolationCode: vi.fn(),
    listTemplatePresets: vi.fn(() => []),
    upsertTemplatePreset: vi.fn(),
    deleteTemplatePreset: vi.fn(),
    getActiveTemplateJson: vi.fn(() => '{}'),
    subscribe: () => () => {},
    dispose: vi.fn(),
  } as unknown as ISettingsDomain;

  const worldbook = {
    resolveTargetBooks: vi.fn(async () => []),
    collectWorldbookContext: vi.fn(async () => ({ entries: [], formattedText: '' })),
    syncCatalogToWorldbook: vi.fn(async () => ({
      ok: true,
      targetBook: 'main_wb',
      created: 1,
      updated: 0,
      deleted: 0,
    })),
    deleteAllGeneratedEntries: vi.fn(async () => 0),
    getAgentControlMode: vi.fn(() => 'disabled' as const),
    setAgentControlMode: vi.fn(),
    saveSkillMeta: vi.fn(),
    deleteSkillMeta: vi.fn(),
    skillifyEntries: vi.fn(),
    evaluateAgentDecision: vi.fn(),
    dispose: vi.fn(),
  } as unknown as IWorldbookDomain;

  const recall = {
    getSettings: vi.fn(),
    isStandaloneActive: vi.fn(() => options?.standaloneRecall ?? false),
    isReplacingPlotTasks: vi.fn(() => false),
    shouldPauseVectorAutoRecall: vi.fn(() => options?.vectorPausedByRecall ?? false),
    canReplacePlotTask: vi.fn(() => false),
    runRecall: vi.fn(async () => ({
      status: 'ok' as const,
      engine: 'local' as const,
      selected: [],
      codes: [],
      formattedBlock: '',
      durationMs: 1,
    })),
    runForPlotTask: vi.fn(),
    dispose: vi.fn(),
  } as unknown as IRecallDomain;

  const plot = {
    listPresets: vi.fn(() => []),
    getActivePreset: vi.fn(),
    upsertPreset: vi.fn(),
    deletePreset: vi.fn(),
    runPlotProgression: vi.fn(async () => ({
      status: 'ok' as const,
      presetName: 'default',
      taskResults: [],
      mergedTags: {},
      finalInjectionText: '',
      durationMs: 1,
    })),
    abortActiveRun: vi.fn(),
    dispose: vi.fn(),
  } as unknown as IPlotDomain;

  const vector = {
    getConfig: vi.fn(() => ({
      enabled: options?.vectorEnabled ?? false,
      autoRetrieve: false,
      embeddingEndpoint: '',
      embeddingApiKey: '',
      embeddingModel: '',
      rerankEnabled: false,
      rerankEndpoint: '',
      rerankApiKey: '',
      rerankModel: '',
      rerankBatchSize: 10,
      topK: 5,
      minScore: 0.3,
      lexicalWeight: 0.4,
      vectorWeight: 0.6,
      batchSize: 10,
    })),
    syncChronicleIndex: vi.fn(async () => ({
      ok: true,
      pausedByRecall: options?.vectorPausedByRecall ?? false,
      indexedRows: options?.vectorPausedByRecall ? 0 : 1,
      skippedRows: 0,
      removedRows: 0,
      mirrorRef: null,
    })),
    search: vi.fn(),
    getPackRefs: vi.fn(() => []),
    clearScopeCache: vi.fn(),
    dispose: vi.fn(),
  } as unknown as IVectorDomain;

  const optimization = {
    getOptimizationSettings: vi.fn(() => ({
      enabled: options?.optimizationEnabled ?? false,
      autoApply: options?.optimizationAutoApply ?? false,
      parallelCount: 1,
      minContentLength: 5,
      systemPrompt: '',
      userPromptTemplate: '',
      decisionGate: {
        enabled: false,
        provider: 'custom' as const,
        endpoint: '',
        apiKey: '',
        model: '',
        timeoutMs: 1000,
        directive: '',
      },
    })),
    getTokenSavingsSettings: vi.fn(),
    optimizeContent: vi.fn(async () => ({
      status: 'ok' as const,
      originalContent: '',
      candidates: [],
      selectedContent: 'optimized',
    })),
    getCachedOriginal: vi.fn(() => null),
    restoreCachedOriginal: vi.fn(() => null),
    compressChronicleEntries: vi.fn(),
    stopAutoCompression: vi.fn(),
    dispose: vi.fn(),
  } as unknown as IOptimizationDomain;

  const continuation = {
    getSession: vi.fn(() => null),
    listSessions: vi.fn(() => []),
    createSession: vi.fn(),
    upsertMaterial: vi.fn(),
    listMaterials: vi.fn(() => []),
    planStageOutline: vi.fn(),
    approveOutline: vi.fn(),
    startOrResume: vi.fn(),
    pause: vi.fn(),
    stopAfterInflight: vi.fn(),
    canResume: vi.fn(() => false),
    dispose: vi.fn(),
  } as unknown as IContinuationDomain;

  const epochGuard = new EpochGuard();
  const tracer = new PerformanceTracer({ clock });

  const router = new HostEventRouter({
    host,
    table,
    settings,
    worldbook,
    recall,
    plot,
    vector,
    optimization,
    continuation,
    epochGuard,
    tracer,
    clock,
    timer,
    materializationRetries: options?.materializationRetries ?? 3,
    materializationRetryDelayMs: options?.materializationRetryDelayMs ?? 10,
    mutationDebounceMs: options?.mutationDebounceMs ?? 150,
    sleep: options?.sleep ?? (async () => {}),
    getWindow: options?.getWindow,
  });

  return {
    router,
    host,
    table,
    settings,
    worldbook,
    recall,
    plot,
    vector,
    optimization,
    continuation,
    epochGuard,
    tracer,
    timer,
    listeners,
    setChat: (next: ChatMessageRecord[]) => {
      chat = next;
    },
    setChatId: (next: string | null) => {
      chatId = next;
    },
    advanceClock: (ms: number) => {
      currentTime += ms;
    },
    totalListenerCount: () => {
      let total = 0;
      for (const set of listeners.values()) {
        total += set.size;
      }
      return total;
    },
  };
}

describe('HostEventRouter', () => {
  it('CHAT_CHANGED aborts plot/compression, advances epoch, cancels pending mutation reload, and reloads table', async () => {
    const h = createHarness();
    h.router.start();

    // Schedule a mutation reload that must be cancelled by CHAT_CHANGED.
    h.host.emitHostEvent(HOST_EVENT_NAMES.MESSAGE_EDITED);
    expect(h.timer.pendingCount()).toBe(1);

    const epochBefore = h.epochGuard.current();
    await h.router.handleChatChanged('chat_002');

    expect(h.epochGuard.current()).toBe(epochBefore + 1);
    expect(h.plot.abortActiveRun).toHaveBeenCalledTimes(1);
    expect(h.optimization.stopAutoCompression).toHaveBeenCalledTimes(1);
    expect(h.table.loadChatSession).toHaveBeenCalledTimes(1);
    expect(h.timer.pendingCount()).toBe(0);

    // Advancing timer must NOT trigger cancelled mutation reload.
    h.timer.advanceBy(500);
    expect(h.table.loadChatSession).toHaveBeenCalledTimes(1);

    const spanNames = h.tracer.getRecentSpans().map(s => s.name);
    expect(spanNames).toContain('event.chat_changed');
    expect(spanNames).toContain('table.load_chat_session');
  });

  it('coalesces rapid MESSAGE_DELETED / MESSAGE_SWIPED / MESSAGE_EDITED into a single rollback reload', async () => {
    const h = createHarness({ mutationDebounceMs: 150 });
    h.router.start();

    h.host.emitHostEvent(HOST_EVENT_NAMES.MESSAGE_DELETED);
    h.timer.advanceBy(50);
    h.host.emitHostEvent(HOST_EVENT_NAMES.MESSAGE_SWIPED);
    h.timer.advanceBy(50);
    h.host.emitHostEvent(HOST_EVENT_NAMES.MESSAGE_EDITED);

    // Still within debounce quiet window.
    expect(h.table.loadChatSession).toHaveBeenCalledTimes(0);

    h.timer.advanceBy(150);
    await Promise.resolve();
    await Promise.resolve();

    expect(h.table.loadChatSession).toHaveBeenCalledTimes(1);
    expect(h.epochGuard.current()).toBe(1);
    const mutatedSpan = h.tracer.getRecentSpans().find(s => s.name === 'event.chat_mutated');
    expect(mutatedSpan?.meta?.['reason']).toBe('deleted');
  });

  it('GENERATION_ENDED waits for bounded floor materialization then executes auto-fill, worldbook sync, vector sync, and optimization', async () => {
    let attempts = 0;
    const h = createHarness({
      chat: [{ name: 'User', is_user: true, mes: 'Hello' }],
      materializationRetries: 3,
      materializationRetryDelayMs: 50,
      vectorEnabled: true,
      vectorPausedByRecall: true,
      optimizationEnabled: true,
      optimizationAutoApply: true,
      settingsMutator: snap => ({
        ...snap,
        profile: {
          ...snap.profile,
          autoFill: {
            enabled: true,
            updateFrequency: 1,
            floorThreshold: 0,
            tokenThreshold: 0,
            minResponseLength: 5,
            skipFloors: 0,
            batchSize: 1,
          },
          sections: {
            ...snap.profile.sections,
            worldbook: { autoSync: true, targetBook: 'main_wb' },
          },
        },
      }),
      sleep: async () => {
        attempts += 1;
        if (attempts === 2) {
          h.setChat([
            { name: 'User', is_user: true, mes: 'Hello' },
            { name: 'AI', is_user: false, mes: '林风抵达青云山，准备闭关突破。' },
          ]);
        }
      },
    });
    h.router.start();

    await h.router.handleGenerationEnded();

    expect(attempts).toBe(2);
    expect(h.table.runFillBatch).toHaveBeenCalledTimes(1);
    expect(h.table.runFillBatch).toHaveBeenCalledWith(
      expect.objectContaining({
        mode: 'auto',
        targetSheetKeys: ['sheet_chars'],
        messageIndex: 1,
      }),
    );
    expect(h.worldbook.syncCatalogToWorldbook).toHaveBeenCalledTimes(1);
    expect(h.vector.syncChronicleIndex).toHaveBeenCalledTimes(1);
    expect(h.optimization.optimizeContent).toHaveBeenCalledWith(
      expect.objectContaining({
        messageId: '1',
        content: '林风抵达青云山，准备闭关突破。',
      }),
    );

    const endSpan = h.tracer.getRecentSpans().find(s => s.name === 'event.generation_ended');
    expect(endSpan?.meta?.['vectorPausedByRecall']).toBe(true);
    expect(endSpan?.meta?.['fillOk']).toBe(true);
  });

  it('GENERATION_ENDED skips gracefully when floor never materializes within retry budget', async () => {
    const sleep = vi.fn(async () => {});
    const h = createHarness({
      chat: [{ name: 'User', is_user: true, mes: 'Hello' }],
      materializationRetries: 3,
      sleep,
    });
    h.router.start();

    await h.router.handleGenerationEnded();

    expect(sleep).toHaveBeenCalledTimes(3);
    expect(h.table.runFillBatch).not.toHaveBeenCalled();
    const endSpan = h.tracer.getRecentSpans().find(s => s.name === 'event.generation_ended');
    expect(endSpan?.meta?.['skipped']).toBe('floor_not_materialized');
  });

  it('GENERATION_ENDED skips when stopped by user or quiet/impersonate generation', async () => {
    const h = createHarness({
      chat: [
        { name: 'User', is_user: true, mes: 'Hi' },
        { name: 'AI', is_user: false, mes: 'A sufficiently long AI reply for testing.' },
      ],
      settingsMutator: snap => ({
        ...snap,
        profile: {
          ...snap.profile,
          autoFill: {
            ...snap.profile.autoFill,
            enabled: true,
            minResponseLength: 5,
            floorThreshold: 0,
            tokenThreshold: 0,
            skipFloors: 0,
          },
        },
      }),
    });
    h.router.start();

    // User-stopped generation
    h.host.emitHostEvent(HOST_EVENT_NAMES.GENERATION_STARTED, 'normal');
    h.host.emitHostEvent(HOST_EVENT_NAMES.GENERATION_STOPPED);
    await h.router.handleGenerationEnded();
    expect(h.table.runFillBatch).not.toHaveBeenCalled();

    // Quiet generation
    h.host.emitHostEvent(HOST_EVENT_NAMES.GENERATION_STARTED, 'quiet');
    await h.router.handleGenerationEnded();
    expect(h.table.runFillBatch).not.toHaveBeenCalled();

    // Impersonate generation
    h.host.emitHostEvent(HOST_EVENT_NAMES.GENERATION_STARTED, 'impersonate');
    await h.router.handleGenerationEnded();
    expect(h.table.runFillBatch).not.toHaveBeenCalled();

    // Subsequent normal generation DOES run auto-fill!
    h.host.emitHostEvent(HOST_EVENT_NAMES.GENERATION_STARTED, 'normal');
    await h.router.handleGenerationEnded();
    expect(h.table.runFillBatch).toHaveBeenCalledTimes(1);
  });

  it('GENERATION_ENDED drops post-fill syncs if epoch changed during runFillBatch', async () => {
    let hRef: ReturnType<typeof createHarness> | null = null;
    const h = createHarness({
      chat: [
        { name: 'User', is_user: true, mes: 'Hi' },
        { name: 'AI', is_user: false, mes: 'Long enough AI response text.' },
      ],
      vectorEnabled: true,
      optimizationEnabled: true,
      optimizationAutoApply: true,
      settingsMutator: snap => ({
        ...snap,
        profile: {
          ...snap.profile,
          autoFill: {
            ...snap.profile.autoFill,
            enabled: true,
            minResponseLength: 5,
            floorThreshold: 0,
            tokenThreshold: 0,
            skipFloors: 0,
          },
          sections: {
            ...snap.profile.sections,
            worldbook: { autoSync: true, targetBook: 'main_wb' },
          },
        },
      }),
    });
    hRef = h;
    h.table.runFillBatch.mockImplementationOnce(async () => {
      hRef?.epochGuard.advance();
      return { ok: true, epoch: 0, groupsProcessed: 1, results: [] };
    });
    h.router.start();

    await h.router.handleGenerationEnded();

    expect(h.table.runFillBatch).toHaveBeenCalledTimes(1);
    expect(h.worldbook.syncCatalogToWorldbook).not.toHaveBeenCalled();
    expect(h.vector.syncChronicleIndex).not.toHaveBeenCalled();
    // In decoupled sequential auto-apply mode, optimization ran BEFORE runFillBatch.
    expect(h.optimization.optimizeContent).toHaveBeenCalledTimes(1);
  });

  it('MESSAGE_SENT only records user send timestamp and message index (never invokes pre-gen)', async () => {
    const h = createHarness({
      chat: [{ name: 'User', is_user: true, mes: '你还记得上次的约定吗？' }],
      standaloneRecall: true,
      settingsMutator: snap => ({
        ...snap,
        globalMeta: {
          ...snap.globalMeta,
          plotEnabledGlobal: true,
        },
      }),
    });
    h.router.start();

    await h.router.handleMessageSent(0);

    expect(h.recall.runRecall).not.toHaveBeenCalled();
    expect(h.plot.runPlotProgression).not.toHaveBeenCalled();
    expect(h.router.getGenerationState().lastUserMessageIndex).toBe(0);
    expect(h.router.getGenerationState().lastUserSendAt).toBeGreaterThan(0);
  });

  it('GENERATION_AFTER_COMMANDS runs standalone recall when recall.isStandaloneActive() is true', async () => {
    const h = createHarness({
      chat: [{ name: 'User', is_user: true, mes: '你还记得上次的约定吗？' }],
      standaloneRecall: true,
      settingsMutator: snap => ({
        ...snap,
        globalMeta: {
          ...snap.globalMeta,
          plotEnabledGlobal: true,
        },
      }),
    });
    h.router.start();

    await h.router.handleGenerationAfterCommands('normal', {}, false);

    expect(h.recall.runRecall).toHaveBeenCalledTimes(1);
    expect(h.plot.runPlotProgression).not.toHaveBeenCalled();
  });

  it('GENERATION_AFTER_COMMANDS runs plot progression when plot is enabled and standalone recall is inactive', async () => {
    const h = createHarness({
      chat: [{ name: 'User', is_user: true, mes: '我们出发去山谷。' }],
      standaloneRecall: false,
      settingsMutator: snap => ({
        ...snap,
        globalMeta: {
          ...snap.globalMeta,
          plotEnabledGlobal: true,
        },
      }),
    });
    h.router.start();

    await h.router.handleGenerationAfterCommands('normal', {}, false);

    expect(h.recall.runRecall).not.toHaveBeenCalled();
    expect(h.plot.runPlotProgression).toHaveBeenCalledTimes(1);
  });

  it('CHAT_DELETED and GROUP_CHAT_DELETED clear vector scope cache', async () => {
    const h = createHarness({
      settingsMutator: snap => ({
        ...snap,
        activeIsolationCode: 'branch_a',
      }),
    });
    h.router.start();

    h.host.emitHostEvent(HOST_EVENT_NAMES.CHAT_DELETED, 'deleted_chat_1');
    h.host.emitHostEvent(HOST_EVENT_NAMES.GROUP_CHAT_DELETED, 'deleted_group_2');
    await Promise.resolve();

    expect(h.vector.clearScopeCache).toHaveBeenCalledWith('deleted_chat_1', 'branch_a');
    expect(h.vector.clearScopeCache).toHaveBeenCalledWith('deleted_group_2', 'branch_a');
  });

  it('reads dynamic eventTypes from host window when available', async () => {
    const mockWin: Record<string, unknown> = {
      SillyTavern: {
        getContext: () => ({
          eventTypes: {
            CHAT_CHANGED: 'custom_chat_switch_event',
          },
        }),
      },
    };
    const h = createHarness({ getWindow: () => mockWin });
    h.router.start();

    h.host.emitHostEvent('custom_chat_switch_event', 'chat_custom');
    await Promise.resolve();
    await Promise.resolve();

    expect(h.table.loadChatSession).toHaveBeenCalledTimes(1);
  });

  it('dispose() removes all host event listeners and cancels pending work', () => {
    const h = createHarness();
    h.router.start();
    expect(h.router.isRunning()).toBe(true);
    expect(h.totalListenerCount()).toBeGreaterThan(0);

    h.host.emitHostEvent(HOST_EVENT_NAMES.MESSAGE_EDITED);
    expect(h.timer.pendingCount()).toBe(1);

    h.router.dispose();
    expect(h.router.isRunning()).toBe(false);
    expect(h.totalListenerCount()).toBe(0);
    expect(h.timer.pendingCount()).toBe(0);

    // Emitting after dispose must not invoke any handler.
    h.host.emitHostEvent(HOST_EVENT_NAMES.CHAT_CHANGED, 'chat_after_dispose');
    expect(h.table.loadChatSession).not.toHaveBeenCalled();
  });

  it('keeps generation-gate state strictly isolated per router instance', () => {
    const h1 = createHarness();
    const h2 = createHarness();
    h1.router.start();
    h2.router.start();

    h1.host.emitHostEvent(HOST_EVENT_NAMES.GENERATION_STARTED, 'quiet');
    h1.host.emitHostEvent(HOST_EVENT_NAMES.GENERATION_STOPPED);

    expect(h1.router.getGenerationState().wasStoppedByUser).toBe(true);
    expect(h2.router.getGenerationState().wasStoppedByUser).toBe(false);
    expect(h2.router.getGenerationState().lastGenerationType).toBeNull();
  });

  it('GENERATION_AFTER_COMMANDS ignores dryRun/quiet/impersonate/agentResume, deduplicates pre-gen, injects prompts, and pauses continuations on CHAT_CHANGED', async () => {
    const completionCompat = {
      setTurnPromptInjection: vi.fn(),
      setTurnBlockedWorldbookKeys: vi.fn(),
      clearTurnInjections: vi.fn(),
    };
    const h = createHarness({
      chat: [{ name: 'User', is_user: true, mes: '回顾一下我们刚才的约定。' }],
      standaloneRecall: true,
    });
    const setExtensionPrompt = vi.fn();
    h.host.setExtensionPrompt = setExtensionPrompt;
    vi.mocked(h.recall.runRecall).mockResolvedValueOnce({
      status: 'ok',
      engine: 'local',
      selected: [],
      codes: ['AM0001'],
      formattedBlock: '<recall>AM0001</recall>',
      durationMs: 2,
    });
    vi.mocked(h.continuation.listSessions).mockReturnValue([
      {
        sessionId: 'sess_1',
        chatId: 'chat_001',
        status: 'running',
        currentStageIndex: 0,
        currentTurnInStage: 0,
        totalTurnsCompleted: 0,
        maxStages: 1,
        maxDurationMs: 1000,
        startedAt: 1,
        outlines: [],
        turnLogs: [],
      },
    ]);

    const router = new HostEventRouter({
      host: h.host,
      table: h.table,
      settings: h.settings,
      worldbook: h.worldbook,
      recall: h.recall,
      plot: h.plot,
      vector: h.vector,
      optimization: h.optimization,
      continuation: h.continuation,
      epochGuard: h.epochGuard,
      tracer: h.tracer,
      completionCompat,
      timer: h.timer,
      sleep: async () => {},
    });
    router.start();

    // Ignored triggers
    await router.handleGenerationAfterCommands('normal', {}, true);
    await router.handleGenerationAfterCommands('quiet');
    await router.handleGenerationAfterCommands('impersonate');
    await router.handleGenerationAfterCommands({ agentResume: true });
    expect(h.recall.runRecall).not.toHaveBeenCalled();

    // Valid pre-gen trigger (Strategy 1 writes back directly without duplicate setExtensionPrompt)
    const params: Record<string, unknown> = {};
    await router.handleGenerationAfterCommands('normal', params, false);
    // MESSAGE_SENT does not re-trigger pre-gen
    await router.handleMessageSent(0);

    expect(h.recall.runRecall).toHaveBeenCalledTimes(1);
    expect(params['prompt']).toBe('回顾一下我们刚才的约定。\n\n<recall>AM0001</recall>');
    expect(h.host.getChat()[0]?.mes).toBe('回顾一下我们刚才的约定。\n\n<recall>AM0001</recall>');
    expect(setExtensionPrompt).not.toHaveBeenCalledWith('udb_recall', '<recall>AM0001</recall>', 1, 4);
    expect(completionCompat.setTurnPromptInjection).not.toHaveBeenCalledWith('<recall>AM0001</recall>');

    // CHAT_CHANGED pauses running continuation sessions and clears extension prompts
    await router.handleChatChanged('chat_002');
    expect(h.continuation.pause).toHaveBeenCalledWith('sess_1');
    expect(completionCompat.clearTurnInjections).toHaveBeenCalled();
    expect(setExtensionPrompt).toHaveBeenCalledWith('udb_recall', '');
    expect(setExtensionPrompt).toHaveBeenCalledWith('udb_plot', '');

    router.dispose();
  });

  it('GENERATION_ENDED writes back optimized content and resolves worldbookConfig target=character', async () => {
    const h = createHarness({
      chat: [
        { name: 'User', is_user: true, mes: 'Hi' },
        { name: 'AI', is_user: false, mes: '原始回复内容长度足够触发优化。' },
      ],
      optimizationEnabled: true,
      optimizationAutoApply: true,
      settingsMutator: snap => ({
        ...snap,
        profile: {
          ...snap.profile,
          autoFill: {
            enabled: true,
            updateFrequency: 1,
            floorThreshold: 0,
            tokenThreshold: 0,
            minResponseLength: 5,
            skipFloors: 0,
            batchSize: 1,
          },
          sections: {
            ...snap.profile.sections,
            worldbookConfig: { autoSync: true, targetBook: 'character' },
          },
        },
      }),
    });
    vi.mocked(h.optimization.optimizeContent).mockResolvedValueOnce({
      status: 'ok',
      originalContent: '原始回复内容长度足够触发优化。',
      candidates: [],
      selectedContent: '润色后的回复内容。',
    });
    h.router.start();

    await h.router.handleGenerationEnded();

    expect(h.worldbook.syncCatalogToWorldbook).toHaveBeenCalledWith(
      expect.anything(),
      'main_wb',
      expect.objectContaining({ isolationKey: h.settings.getActiveIsolationCode() }),
    );
    expect(h.host.setChatMessages).toHaveBeenCalledWith(
      [
        { name: 'User', is_user: true, mes: 'Hi' },
        { name: 'AI', is_user: false, mes: '润色后的回复内容。' },
      ],
      { refresh: 'affected' },
    );
    expect(h.router.getGenerationState().lastAutoFillEchoFingerprint).toBe(
      `1:${'润色后的回复内容。'.length}:润色后的回复内容。`,
    );
  });

  it('GENERATION_AFTER_COMMANDS returns a Promise so host awaits planning before sending', async () => {
    let resolvePlot!: () => void;
    const h = createHarness({
      chat: [{ name: 'User', is_user: true, mes: '出发' }],
      settingsMutator: snap => ({
        ...snap,
        globalMeta: { ...snap.globalMeta, plotEnabledGlobal: true },
      }),
    });
    vi.mocked(h.plot.runPlotProgression).mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolvePlot = () =>
            resolve({
              status: 'ok',
              presetName: 'default',
              taskResults: [],
              mergedTags: {},
              finalInjectionText: '<plot>PLAN</plot>',
              durationMs: 5,
            });
        }),
    );

    let capturedReturn: unknown;
    const origOnHostEvent = h.host.onHostEvent;
    h.host.onHostEvent = (eventName, listener, opts) => {
      if (eventName === HOST_EVENT_NAMES.GENERATION_AFTER_COMMANDS) {
        return origOnHostEvent(eventName, (...args) => {
          capturedReturn = listener(...args);
          return capturedReturn;
        }, opts);
      }
      return origOnHostEvent(eventName, listener, opts);
    };

    h.router.start();
    const params: Record<string, unknown> = {};
    h.host.emitHostEvent(HOST_EVENT_NAMES.GENERATION_AFTER_COMMANDS, 'normal', params, false);
    expect(capturedReturn).toBeInstanceOf(Promise);

    let settled = false;
    void (capturedReturn as Promise<void>).then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);

    resolvePlot();
    await (capturedReturn as Promise<void>);
    expect(settled).toBe(true);
    expect(params['prompt']).toBe('出发\n\n<plot>PLAN</plot>');
  });

  it('Strategy 1 aborts, stops generation, deletes new user floor, and restores textarea on failed/exhausted planning', async () => {
    const userMsg = { name: 'User', is_user: true, mes: '危险的请求' };
    const h = createHarness({
      chat: [userMsg],
      settingsMutator: snap => ({
        ...snap,
        globalMeta: { ...snap.globalMeta, plotEnabledGlobal: true },
      }),
    });
    let textarea = '';
    h.host.getSendTextareaValue = () => textarea;
    h.host.setSendTextareaValue = vi.fn((val: string) => {
      textarea = val;
      return true;
    });
    vi.mocked(h.plot.runPlotProgression).mockResolvedValueOnce({
      status: 'error',
      presetName: 'default',
      taskResults: [],
      mergedTags: {},
      finalInjectionText: '',
      durationMs: 10,
      apiRetriesExhausted: true,
    });
    h.router.start();

    await h.router.handleGenerationAfterCommands('normal', {}, false);

    expect(h.host.stopGeneration).toHaveBeenCalledTimes(1);
    expect(h.host.deleteLastMessage).toHaveBeenCalledTimes(1);
    expect(textarea).toBe('危险的请求');

    // Self-stop within 2s does NOT flip wasStoppedByUser
    h.host.emitHostEvent(HOST_EVENT_NAMES.GENERATION_STOPPED);
    expect(h.router.getGenerationState().wasStoppedByUser).toBe(false);
  });

  it('Strategy 2 writes planned text to textarea and stops+marks retry on manual abort', async () => {
    const h = createHarness({
      chat: [{ name: 'AI', is_user: false, mes: '上一轮回复' }],
      settingsMutator: snap => ({
        ...snap,
        globalMeta: { ...snap.globalMeta, plotEnabledGlobal: true },
      }),
    });
    let textarea = '前往森林';
    h.host.getSendTextareaValue = () => textarea;
    h.host.setSendTextareaValue = vi.fn((val: string) => {
      textarea = val;
      return true;
    });
    vi.mocked(h.plot.runPlotProgression).mockResolvedValueOnce({
      status: 'ok',
      presetName: 'default',
      taskResults: [],
      mergedTags: {},
      finalInjectionText: '<plot>森林伏击</plot>',
      durationMs: 5,
    });
    h.router.start();

    const params: Record<string, unknown> = {};
    await h.router.handleGenerationAfterCommands('normal', params, false);
    expect(textarea).toBe('前往森林\n\n<plot>森林伏击</plot>');
    expect(params['prompt']).toBe('前往森林\n\n<plot>森林伏击</plot>');

    // Manual abort -> stopGeneration + markStoppedSendForRetry
    vi.mocked(h.plot.runPlotProgression).mockResolvedValueOnce({
      status: 'aborted',
      presetName: 'default',
      taskResults: [],
      mergedTags: {},
      finalInjectionText: '',
      durationMs: 5,
    });
    await h.router.handleGenerationAfterCommands('normal', {}, false);
    expect(h.host.stopGeneration).toHaveBeenCalledTimes(1);
    expect(h.router.getGenerationState().stoppedSendRetry).toBe(true);
  });

  it('Crossfire vector recall runs BEFORE planning and stops generation on failure', async () => {
    const order: string[] = [];
    const onNotice = vi.fn();
    const h = createHarness({
      chat: [{ name: 'AI', is_user: false, mes: '上一楼' }],
      settingsMutator: snap => ({
        ...snap,
        globalMeta: {
          ...snap.globalMeta,
          summaryVectorIndexModeGlobal: true,
          plotEnabledGlobal: true,
        },
        profile: {
          ...snap.profile,
          sections: {
            ...snap.profile.sections,
            worldbookConfig: { autoSync: true, targetBook: 'main_wb' },
          },
        },
      }),
    });
    const writeCrossfire = vi.fn(async () => {
      order.push('crossfire_write');
      return { ok: true };
    });
    (h.vector as unknown as Record<string, unknown>)['writeCrossfireSummaryIndexToWorldbook'] = writeCrossfire;
    vi.mocked(h.vector.search).mockImplementationOnce(async () => {
      order.push('vector_search');
      return { ok: true, hits: [{ rowKey: 'AM0001', text: '旧约定', score: 0.9, vectorScore: 0.9, lexicalScore: 0 }], durationMs: 1 };
    });
    vi.mocked(h.plot.runPlotProgression).mockImplementationOnce(async () => {
      order.push('plot');
      return { status: 'ok', presetName: 'default', taskResults: [], mergedTags: {}, finalInjectionText: '', durationMs: 1 };
    });

    const router = new HostEventRouter({
      host: h.host,
      table: h.table,
      settings: h.settings,
      worldbook: h.worldbook,
      recall: h.recall,
      plot: h.plot,
      vector: h.vector,
      optimization: h.optimization,
      continuation: h.continuation,
      epochGuard: h.epochGuard,
      tracer: h.tracer,
      onNotice,
      timer: h.timer,
      sleep: async () => {},
    });
    router.start();

    await router.handleGenerationAfterCommands('normal', {}, false);
    expect(order).toEqual(['vector_search', 'crossfire_write', 'plot']);

    // Vector failure stops generation & notifies & skips plot
    vi.mocked(h.vector.search).mockResolvedValueOnce({
      ok: false,
      hits: [],
      durationMs: 1,
      error: 'embedding down',
    });
    vi.mocked(h.plot.runPlotProgression).mockClear();
    await router.handleGenerationAfterCommands('normal', {}, false);
    expect(h.host.stopGeneration).toHaveBeenCalledTimes(1);
    expect(router.getGenerationState().stoppedSendRetry).toBe(true);
    expect(onNotice).toHaveBeenCalledWith('error', expect.any(String), '交火召回失败');
    expect(h.plot.runPlotProgression).not.toHaveBeenCalled();

    router.dispose();
  });

  it('decouples optimization from auto-fill across parallelMode and manual review modes', async () => {
    const onManualOptimizationReview = vi.fn();
    const h = createHarness({
      chat: [
        { name: 'User', is_user: true, mes: 'Hi' },
        { name: 'AI', is_user: false, mes: '足够长度的AI正文回复内容用于测试解耦调度。' },
      ],
      optimizationEnabled: true,
      optimizationAutoApply: false,
      settingsMutator: snap => ({
        ...snap,
        profile: {
          ...snap.profile,
          autoFill: {
            enabled: false,
            updateFrequency: 1,
            floorThreshold: 0,
            tokenThreshold: 0,
            minResponseLength: 5,
            skipFloors: 0,
            batchSize: 1,
          },
          sections: {
            contentOptimizationSettings: { enabled: true, autoApply: false },
          },
        },
      }),
    });
    const router = new HostEventRouter({
      host: h.host,
      table: h.table,
      settings: h.settings,
      worldbook: h.worldbook,
      recall: h.recall,
      plot: h.plot,
      vector: h.vector,
      optimization: h.optimization,
      continuation: h.continuation,
      epochGuard: h.epochGuard,
      tracer: h.tracer,
      onManualOptimizationReview,
      timer: h.timer,
      sleep: async () => {},
    });
    router.start();

    await router.handleGenerationEnded();
    expect(onManualOptimizationReview).toHaveBeenCalledTimes(1);
    expect(h.table.runFillBatch).not.toHaveBeenCalled();
    router.dispose();
  });

  it('bypasses debounce and refreshes worldbook immediately on MESSAGE_DELETED after regenerate start', async () => {
    const h = createHarness({
      mutationDebounceMs: 500,
      settingsMutator: snap => ({
        ...snap,
        profile: {
          ...snap.profile,
          sections: {
            worldbookConfig: { autoSync: true, targetBook: 'main_wb' },
          },
        },
      }),
    });
    h.router.start();

    h.host.emitHostEvent(HOST_EVENT_NAMES.GENERATION_STARTED, 'regenerate', {}, false);
    expect(h.router.getGenerationState().regenerateAwaitingDeletion).toBe(true);

    h.host.emitHostEvent(HOST_EVENT_NAMES.MESSAGE_DELETED);
    await Promise.resolve();
    await Promise.resolve();

    // Executed immediately WITHOUT advancing the 500ms debounce timer!
    expect(h.router.getGenerationState().regenerateAwaitingDeletion).toBe(false);
    expect(h.table.loadChatSession).toHaveBeenCalledTimes(1);
    expect(h.worldbook.syncCatalogToWorldbook).toHaveBeenCalled();
  });
});
