/**
 * Wave 13-A remediation tests (BEHAVIOR-DIFF PR-01/02/04/05, PR-16/17/18/19/20, PR-38):
 * - PR-01/02/05: global API mounted synchronously at `start()` entry, kept after a failed start.
 * - PR-04: initial chat loaded exactly once; stale-superseded load retried; late chatId polled.
 * - PR-16/38: `tableUpdated` emitted after `loadChatSession()` on chat change; serialized/coalesced.
 * - PR-17: MVU W5 rerun with ignore-MVU passes `fillOnly: true` (gate → bootstrap → router).
 * - PR-18: `automatic_trigger` generations skip the vector crossfire recall.
 * - PR-19: duplicate unpaired ENDED on the exact same AI floor signature dropped (in-flight too).
 * - PR-20: Strategy 2 writeback still applied when Step 3 throws a non-abort error.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EpochGuard, StaleEpochError, type TimerAdapter } from '@core/concurrency';
import type {
  ChatMessageRecord,
  HostEventListener,
  IHostGateway,
  ISqliteEngine,
} from '@core/contracts';
import { createEmptySheet, type TableCatalog } from '@core/table-model';
import type { IAiGateway, ISettingsDomain, ITableDomain, SettingsSnapshot, TableSessionState, TableUpdateEvent } from '@domain/contracts';
import type { IPlotDomain, IRecallDomain, IWorldbookDomain } from '@domain/m4-contracts';
import type { IContinuationDomain, IOptimizationDomain, IVectorDomain } from '@domain/m5-contracts';
import { createDefaultSettingsSnapshot } from '@domain/settings/defaults';
import { HOST_EVENT_NAMES, type AutoCardUpdaterPublicApi } from '@app/contracts';
import { createUdbAppRuntime } from '@app/runtime/bootstrap-container';
import { HostEventRouter } from '@app/runtime/host-event-router';
import {
  MVU_ANALYSIS_ENDED_EVENT,
  MvuAnalysisGate,
} from '@app/runtime/mvu-analysis-gate';
import { PerformanceTracer } from '@app/runtime/performance-tracer';

function createManualTimer(): TimerAdapter & { pendingCount: () => number } {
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
  };
}

function createSampleCatalog(): TableCatalog {
  const sheet = createEmptySheet({
    uid: 'sheet_chars',
    name: '角色表',
    headers: [null, '姓名', '状态'],
    orderNo: 0,
  });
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

async function flushMicrotasks(times = 20): Promise<void> {
  for (let i = 0; i < times; i += 1) {
    await Promise.resolve();
  }
}

const AI_CHAT: ChatMessageRecord[] = [
  { name: 'User', is_user: true, mes: 'Hi' },
  { name: 'AI', is_user: false, mes: '林风抵达青云山，准备闭关突破。' },
];

interface RouterHarnessOptions {
  chat?: ChatMessageRecord[];
  chatId?: string | null;
  vectorEnabled?: boolean;
  plotEnabled?: boolean;
  optimizationEnabled?: boolean;
  optimizationAutoApply?: boolean;
  ignoreMvuUpdate?: boolean;
  autoFillEnabled?: boolean;
}

function createRouterHarness(options: RouterHarnessOptions = {}) {
  let chat: ChatMessageRecord[] = options.chat ? [...options.chat] : [];
  let chatId: string | null = options.chatId !== undefined ? options.chatId : 'chat_001';
  const listeners = new Map<string, Set<HostEventListener>>();
  const clock = { now: () => 1_000_000 };
  const timer = createManualTimer();
  const catalog = createSampleCatalog();
  const optSettings = {
    enabled: options.optimizationEnabled ?? false,
    autoApply: options.optimizationAutoApply ?? false,
    seamlessMode: false,
    parallelMode: false,
    showDiff: false,
    loopCount: 1,
    ignoreMvuUpdate: options.ignoreMvuUpdate ?? false,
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
  };

  const baseSnapshot = createDefaultSettingsSnapshot();
  const snapshot: SettingsSnapshot = {
    ...baseSnapshot,
    globalMeta: {
      ...baseSnapshot.globalMeta,
      summaryVectorIndexModeGlobal: options.vectorEnabled ?? false,
      plotEnabledGlobal: options.plotEnabled ?? false,
    },
    profile: {
      ...baseSnapshot.profile,
      autoFill: {
        enabled: options.autoFillEnabled ?? false,
        updateFrequency: 1,
        floorThreshold: 0,
        tokenThreshold: 0,
        minResponseLength: 5,
        skipFloors: 0,
        batchSize: 1,
      },
      sections: {
        ...baseSnapshot.profile.sections,
        worldbook: { autoSync: true, targetBook: 'main_wb' },
      },
    },
  };

  let sessionReady = true;
  let sessionChatId: string | null = null;
  const sessionState = (): TableSessionState => ({
    chatId: sessionChatId ?? chatId,
    isolationKey: '',
    epoch: 1,
    ready: sessionReady,
    origin: 'udb_v3',
    catalog,
    lastFrameMessageIndex: chat.length > 0 ? chat.length - 1 : null,
    warnings: [],
  });

  const tableUpdatedListeners = new Set<(event: TableUpdateEvent) => void>();
  const order: string[] = [];
  const emitTableUpdated = vi.fn((event: TableUpdateEvent) => {
    order.push('emit');
    for (const listener of [...tableUpdatedListeners]) listener(event);
  });
  const loadChatSession = vi.fn(async (): Promise<TableSessionState> => {
    order.push('load');
    sessionReady = true;
    return sessionState();
  });
  const runFillBatch = vi.fn(async () => ({ ok: true, epoch: 1, groupsProcessed: 1, results: [] }));

  const host = {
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
    beginCoalescedSaveWindow: () => async () => undefined,
    onPostChatSave: () => () => undefined,
    setChatMessages: vi.fn(async () => true),
    deleteLastMessage: vi.fn(async () => true),
    stopGeneration: vi.fn(),
    emitMessageUpdated: vi.fn(),
    getRequestHeaders: () => ({}),
    getSendTextareaValue: () => '',
    setSendTextareaValue: vi.fn(() => true),
    onHostEvent: vi.fn((eventName: string, listener: HostEventListener) => {
      let set = listeners.get(eventName);
      if (!set) {
        set = new Set();
        listeners.set(eventName, set);
      }
      set.add(listener);
      return () => {
        set?.delete(listener);
      };
    }),
    emitHostEvent: (eventName: string, ...args: unknown[]) => {
      const set = listeners.get(eventName);
      if (!set) return;
      for (const listener of [...set]) listener(...args);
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
  } as unknown as IHostGateway;

  const table = {
    getSessionState: vi.fn((): TableSessionState => sessionState()),
    isSqlReadReady: vi.fn(() => sessionReady),
    loadChatSession,
    getCatalog: vi.fn(() => catalog),
    queryReadOnly: vi.fn(() => ({ columns: [], values: [] })),
    executeRawSql: vi.fn(),
    insertRow: vi.fn(),
    updateRow: vi.fn(),
    deleteRow: vi.fn(),
    upsertSheet: vi.fn(),
    dropSheet: vi.fn(),
    applyAiFillResponse: vi.fn(),
    onTableUpdated: (listener: (event: TableUpdateEvent) => void) => {
      tableUpdatedListeners.add(listener);
      return () => {
        tableUpdatedListeners.delete(listener);
      };
    },
    emitTableUpdated,
    onFillStart: () => () => undefined,
    onFillRunEnded: () => () => undefined,
    runFillBatch,
    batchUpdateRows: vi.fn(async () => true),
    dispose: vi.fn(),
  } as unknown as ITableDomain & {
    runFillBatch: typeof runFillBatch;
    emitTableUpdated: typeof emitTableUpdated;
  };

  const settings = {
    load: vi.fn(async () => snapshot),
    getSnapshot: vi.fn(() => snapshot),
    getActiveProfile: vi.fn(() => snapshot.profile),
    getActiveIsolationCode: vi.fn(() => snapshot.activeIsolationCode),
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

  const worldbook = {
    resolveTargetBooks: vi.fn(async () => []),
    collectWorldbookContext: vi.fn(async () => ({ entries: [], formattedText: '' })),
    syncCatalogToWorldbook: vi.fn(async () => ({ ok: true, targetBook: 'main_wb', created: 0, updated: 0, deleted: 0 })),
    deleteAllGeneratedEntries: vi.fn(async () => 0),
    getAgentControlMode: vi.fn(() => 'disabled' as const),
    setAgentControlMode: vi.fn(),
    resolveInjectionTarget: vi.fn(async () => 'main_wb'),
    saveSkillMeta: vi.fn(async () => true),
    deleteSkillMeta: vi.fn(async () => true),
    skillifyEntries: vi.fn(async () => ({ updated: 0, failed: 0, errors: [] })),
    evaluateAgentDecision: vi.fn(),
    dispose: vi.fn(),
  } as unknown as IWorldbookDomain;

  const recall = {
    getSettings: vi.fn(() => undefined),
    isStandaloneActive: vi.fn(() => false),
    isReplacingPlotTasks: vi.fn(() => false),
    shouldPauseVectorAutoRecall: vi.fn(() => false),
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
    getActivePreset: vi.fn(() => undefined),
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
    getLastPlotHistory: vi.fn(() => ''),
    dispose: vi.fn(),
  } as unknown as IPlotDomain;

  const vector = {
    getConfig: vi.fn(() => ({
      enabled: options.vectorEnabled ?? false,
      autoRetrieve: false,
      embeddingEndpoint: '',
      embeddingApiKey: '',
      embeddingModel: '',
      rerankEnabled: false,
      rerankEndpoint: '',
      rerankApiKey: '',
      rerankModel: '',
      timeoutMs: 1000,
      directive: '',
      topK: 5,
      minScore: 0.3,
      summaryIndexKeywordMinRows: 0,
      recentFixedInjectCount: 0,
    })),
    syncChronicleIndex: vi.fn(async () => ({ ok: true, pausedByRecall: false, indexedRows: 1, skippedRows: 0, removedRows: 0, mirrorRef: null })),
    search: vi.fn(async () => ({
      ok: true,
      hits: [{ rowKey: 'AM0001', text: '旧约定', score: 0.9, vectorScore: 0.9, lexicalScore: 0 }],
      durationMs: 1,
    })),
    writeCrossfireSummaryIndexToWorldbook: vi.fn(async () => ({ ok: true })),
    getPackRefs: vi.fn(() => []),
    clearScopeCache: vi.fn(),
    dispose: vi.fn(),
  } as unknown as IVectorDomain;

  const optimization = {
    getOptimizationSettings: vi.fn(() => optSettings),
    getTokenSavingsSettings: vi.fn(() => ({
      enabled: false,
      autoChronicle: false,
      concurrency: 1,
      compressionPreset: '',
      auditPreset: '',
    })),
    optimizeContent: vi.fn(async () => ({
      status: 'ok' as const,
      originalContent: '',
      candidates: [],
      selectedContent: '优化后的正文内容更长一些。',
    })),
    getCachedOriginal: vi.fn(() => null),
    restoreCachedOriginal: vi.fn(() => null),
    compressChronicleEntries: vi.fn(),
    stopAutoCompression: vi.fn(),
    cancelContentOptimization: vi.fn(),
    handleChatChanged: vi.fn(),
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
    loadFromHost: vi.fn(),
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
    endedDebounceMs: 0,
    sleep: async () => undefined,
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
    epochGuard,
    tracer,
    order,
    optSettings,
    catalog,
    setChat: (next: ChatMessageRecord[]) => {
      chat = next;
    },
    setChatId: (next: string | null) => {
      chatId = next;
    },
    setSessionReady: (ready: boolean) => {
      sessionReady = ready;
    },
    setSessionChatId: (next: string | null) => {
      sessionChatId = next;
    },
  };
}

describe('W13-A router: chat-change load notification & serialization (PR-04/16/38)', () => {
  it('emits tableUpdated after loadChatSession finishes, with the new chat catalog', async () => {
    const h = createRouterHarness();
    const received: TableUpdateEvent[] = [];
    h.table.onTableUpdated(event => {
      received.push(event);
    });
    h.setChatId('chat-new');
    h.router.start();

    await h.router.handleChatChanged('chat-new');

    expect(h.order).toEqual(['load', 'emit']);
    expect(received).toHaveLength(1);
    expect(received[0]?.chatId).toBe('chat-new');
    expect(received[0]?.catalog).toBe(h.catalog);
    expect(received[0]?.persisted).toBe(false);
  });

  it('syncInitialChatSession skips the load when the session is already ready for this chat', async () => {
    const h = createRouterHarness({ chatId: 'chat-1' });
    h.router.start();

    await h.router.syncInitialChatSession('chat-1');

    expect(h.table.loadChatSession).not.toHaveBeenCalled();
    expect(h.table.emitTableUpdated).toHaveBeenCalledTimes(1);
  });

  it('syncInitialChatSession loads when the ready session belongs to another chat', async () => {
    const h = createRouterHarness({ chatId: 'chat-2' });
    h.setSessionChatId('chat-1');
    h.router.start();

    await h.router.syncInitialChatSession('chat-2');

    expect(h.table.loadChatSession).toHaveBeenCalledTimes(1);
  });

  it('serializes concurrent chat changes and coalesces queued requests to the latest', async () => {
    const h = createRouterHarness({ chatId: 'chat-a' });
    let releaseLoad!: () => void;
    const loadGate = new Promise<void>(resolve => {
      releaseLoad = resolve;
    });
    let loadsInFlight = 0;
    let maxLoadsInFlight = 0;
    vi.mocked(h.table.loadChatSession).mockImplementation(async () => {
      loadsInFlight += 1;
      maxLoadsInFlight = Math.max(maxLoadsInFlight, loadsInFlight);
      await loadGate;
      loadsInFlight -= 1;
      return {
        chatId: h.host.getChatId(),
        isolationKey: '',
        epoch: 1,
        ready: true,
        origin: 'udb_v3' as const,
        catalog: h.catalog,
        lastFrameMessageIndex: null,
        warnings: [],
      };
    });
    h.router.start();

    const first = h.router.handleChatChanged('chat-a');
    await flushMicrotasks();
    const second = h.router.handleChatChanged('chat-b');
    const third = h.router.handleChatChanged('chat-c');

    releaseLoad();
    await Promise.all([first, second, third]);

    // One in-flight run + one coalesced rerun for the latest queued chat.
    expect(maxLoadsInFlight).toBe(1);
    expect(h.table.loadChatSession).toHaveBeenCalledTimes(2);
  });
});

describe('W13-A router: MVU fill-only rerun, automatic trigger, ENDED dedupe, Strategy 2 (PR-17/18/19/20)', () => {
  it('rerunProcessedFloor({ fillOnly: true }) reruns fill only — optimization never fires again', async () => {
    const h = createRouterHarness({
      chat: AI_CHAT,
      autoFillEnabled: true,
      optimizationEnabled: true,
      optimizationAutoApply: true,
      ignoreMvuUpdate: false,
    });
    h.router.start();
    h.host.emitHostEvent(HOST_EVENT_NAMES.GENERATION_STARTED, 'normal');
    await h.router.handleGenerationEnded();
    expect(h.table.runFillBatch).toHaveBeenCalledTimes(1);
    expect(h.optimization.optimizeContent).toHaveBeenCalledTimes(1);

    const floorKey = h.router.getLatestFloorKey();
    expect(floorKey).not.toBeNull();
    h.router.clearProcessedFloor(floorKey ?? '', false);
    await h.router.rerunProcessedFloor({ fillOnly: true });
    expect(h.table.runFillBatch).toHaveBeenCalledTimes(2);
    expect(h.optimization.optimizeContent).toHaveBeenCalledTimes(1);
  });

  it('rerunProcessedFloor() with ignoreMvuUpdate on is fill-only even without an explicit option', async () => {
    const h = createRouterHarness({
      chat: AI_CHAT,
      autoFillEnabled: true,
      optimizationEnabled: true,
      optimizationAutoApply: true,
      ignoreMvuUpdate: true,
    });
    h.router.start();
    h.host.emitHostEvent(HOST_EVENT_NAMES.GENERATION_STARTED, 'normal');
    await h.router.handleGenerationEnded();
    expect(h.optimization.optimizeContent).toHaveBeenCalledTimes(1);

    const floorKey = h.router.getLatestFloorKey();
    h.router.clearProcessedFloor(floorKey ?? '', false);
    await h.router.rerunProcessedFloor();
    expect(h.table.runFillBatch).toHaveBeenCalledTimes(2);
    expect(h.optimization.optimizeContent).toHaveBeenCalledTimes(1);
  });

  it('automatic_trigger generations skip the vector crossfire recall (param flag and type forms)', async () => {
    const h = createRouterHarness({
      chat: [{ name: 'AI', is_user: false, mes: '上一楼回复' }],
      vectorEnabled: true,
    });
    h.router.start();

    await h.router.handleGenerationAfterCommands('normal', { automatic_trigger: true }, false);
    expect(h.vector.search).not.toHaveBeenCalled();
    expect(h.host.stopGeneration).not.toHaveBeenCalled();

    await h.router.handleGenerationAfterCommands('automatic_trigger', {}, false);
    expect(h.vector.search).not.toHaveBeenCalled();
    expect(h.host.stopGeneration).not.toHaveBeenCalled();
  });

  it('a duplicate unpaired ENDED during in-flight processing of the same floor signature is dropped', async () => {
    let releaseFill!: () => void;
    const fillGate = new Promise<void>(resolve => {
      releaseFill = resolve;
    });
    const h = createRouterHarness({ chat: AI_CHAT, autoFillEnabled: true });
    vi.mocked(h.table.runFillBatch).mockImplementationOnce(async () => {
      await fillGate;
      return { ok: true, epoch: 1, groupsProcessed: 1, results: [] };
    });
    h.router.start();

    h.host.emitHostEvent(HOST_EVENT_NAMES.GENERATION_STARTED, 'normal');
    const firstEnded = h.router.handleGenerationEnded();
    await flushMicrotasks();
    expect(h.table.runFillBatch).toHaveBeenCalledTimes(1);

    // Duplicate foreign ENDED (no paired STARTED) while fill is in flight.
    await h.router.handleGenerationEnded(1);
    expect(h.table.runFillBatch).toHaveBeenCalledTimes(1);

    releaseFill();
    await firstEnded;
    expect(h.table.runFillBatch).toHaveBeenCalledTimes(1);
  });

  it('Strategy 2 writeback is still applied when Step 3 Agent control throws a non-abort error', async () => {
    const h = createRouterHarness({
      chat: [{ name: 'AI', is_user: false, mes: '门后传来低语。' }],
      plotEnabled: true,
    });
    let textarea = '我要推门进去';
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
      finalInjectionText: '<plot>门后机关</plot>',
      durationMs: 5,
    });
    vi.mocked(h.worldbook.getAgentControlMode).mockReturnValue('agent' as never);
    // Step 3 scope resolution throws (unexpected, non-abort) before any decision.
    vi.mocked(h.host.getCharacterWorldbookBinding).mockRejectedValueOnce(new Error('binding boom'));
    h.router.start();

    const params: Record<string, unknown> = {};
    await h.router.handleGenerationAfterCommands('normal', params, false);

    expect(textarea).toBe('<plot>门后机关</plot>');
    expect(params['prompt']).toBe('<plot>门后机关</plot>');
    const span = h.tracer.getRecentSpans().find(s => s.name === 'event.generation_after_commands');
    expect(span?.meta?.['strategy2WritebackAfterError']).toBe(true);
    expect(span?.meta?.['error']).toContain('binding boom');
  });
});

describe('W13-A MVU gate: W5 rerun passes fillOnly under ignore-MVU (PR-17)', () => {
  function createGateHost() {
    const map = new Map<string, Set<HostEventListener>>();
    const host = {
      getChatId: () => 'chat_1',
      onHostEvent: (name: string, fn: HostEventListener) => {
        const set = map.get(name) ?? new Set<HostEventListener>();
        set.add(fn);
        map.set(name, set);
        return () => {
          set.delete(fn);
        };
      },
    } as unknown as IHostGateway;
    return {
      host,
      emit(name: string) {
        for (const fn of map.get(name) ?? []) void fn();
      },
    };
  }

  it('ignore-MVU rerun clears only the fill record and requests fillOnly', async () => {
    vi.useFakeTimers();
    try {
      const { host, emit } = createGateHost();
      const onRerun = vi.fn();
      const clearProcessedFloor = vi.fn();
      let ignoreMvu = true;
      const gate = new MvuAnalysisGate({
        host,
        getWindow: () => ({ Mvu: { isDuringExtraAnalysis: () => false } }),
        getIgnoreMvuUpdate: () => ignoreMvu,
        getLatestFloorKey: () => 'floor_5',
        hasProcessedFloor: vi.fn(() => true),
        clearProcessedFloor,
        onRerun,
        rerunDebounceMs: 100,
      });
      gate.attach();

      emit(MVU_ANALYSIS_ENDED_EVENT);
      vi.advanceTimersByTime(120);
      expect(clearProcessedFloor).toHaveBeenCalledWith('floor_5', false);
      expect(onRerun).toHaveBeenCalledWith({ fillOnly: true });

      ignoreMvu = false;
      emit(MVU_ANALYSIS_ENDED_EVENT);
      vi.advanceTimersByTime(120);
      expect(clearProcessedFloor).toHaveBeenLastCalledWith('floor_5', true);
      expect(onRerun).toHaveBeenLastCalledWith({ fillOnly: false });
      gate.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});

// ─── Bootstrap-container PR-01/02/04/05 ───

function createBootstrapFakes(options?: {
  chatId?: string | null;
  settingsLoad?: () => Promise<SettingsSnapshot>;
  onLoadChatSession?: (call: number) => Promise<TableSessionState> | TableSessionState;
}) {
  let chatId: string | null = options?.chatId !== undefined ? options.chatId : 'chat-1';
  const snapshot = createDefaultSettingsSnapshot();
  const catalog = createSampleCatalog();
  const state: { ready: boolean; chatId: string | null; catalog: TableCatalog | null } = {
    ready: false,
    chatId: null,
    catalog: null,
  };
  const loadedChatIds: Array<string | null> = [];

  const hostListeners = new Map<string, Set<HostEventListener>>();
  const host = {
    isHostReady: () => true,
    getChat: () => [],
    getChatLength: () => 0,
    getChatId: () => chatId,
    getCharacterId: () => null,
    getUserName: () => 'User',
    getPersonaDescription: () => '',
    getCurrentCharacter: () => null,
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
      let set = hostListeners.get(eventName);
      if (!set) {
        set = new Set();
        hostListeners.set(eventName, set);
      }
      set.add(listener);
      return () => {
        set?.delete(listener);
      };
    },
    emitHostEvent: (eventName: string, ...args: unknown[]) => {
      for (const listener of [...(hostListeners.get(eventName) ?? [])]) void listener(...args);
    },
    isWorldbookAvailable: () => true,
    listWorldbooks: vi.fn(async () => ['BookA']),
    resolveRawWorldbookName: vi.fn(async (name: string) => name),
    getCharacterWorldbookBinding: vi.fn(async () => ({ primary: 'BookA', additional: [] })),
    getWorldbookEntries: vi.fn(async () => []),
    setWorldbookEntries: vi.fn(async () => true),
    createWorldbookEntries: vi.fn(async () => true),
    deleteWorldbookEntries: vi.fn(async () => true),
    dispose: vi.fn(),
  } as unknown as IHostGateway;

  const settings = {
    load: vi.fn(async () => {
      if (options?.settingsLoad) return options.settingsLoad();
      return snapshot;
    }),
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

  const session = (): TableSessionState => ({
    chatId: state.chatId,
    isolationKey: '',
    epoch: 1,
    ready: state.ready,
    origin: 'udb_v3',
    catalog: state.catalog,
    lastFrameMessageIndex: null,
    warnings: [],
  });

  let loadCalls = 0;
  const loadChatSession = vi.fn(async (): Promise<TableSessionState> => {
    loadCalls += 1;
    loadedChatIds.push(chatId);
    if (options?.onLoadChatSession) return options.onLoadChatSession(loadCalls);
    state.ready = true;
    state.chatId = chatId;
    state.catalog = catalog;
    return session();
  });

  const table = {
    getSessionState: vi.fn((): TableSessionState => session()),
    isSqlReadReady: vi.fn(() => state.ready),
    loadChatSession,
    getCatalog: vi.fn(() => state.catalog),
    queryReadOnly: vi.fn(() => ({ columns: [], values: [] })),
    executeRawSql: vi.fn(async () => ({ ok: true, statementsExecuted: 0, totalChanges: 0, changedSheetKeys: [], lockedViolationsBlocked: 0 })),
    insertRow: vi.fn(),
    updateRow: vi.fn(),
    deleteRow: vi.fn(),
    upsertSheet: vi.fn(),
    dropSheet: vi.fn(),
    applyAiFillResponse: vi.fn(),
    onTableUpdated: () => () => undefined,
    emitTableUpdated: vi.fn(),
    onFillStart: () => () => undefined,
    onFillRunEnded: () => () => undefined,
    runFillBatch: vi.fn(async () => ({ ok: true, epoch: 1, groupsProcessed: 0, results: [] })),
    batchUpdateRows: vi.fn(async () => true),
    dispose: vi.fn(),
  } as unknown as ITableDomain;

  const sqliteState = { isOpen: false };
  const sqliteEngine = {
    get isOpen() {
      return sqliteState.isOpen;
    },
    init: vi.fn(async () => {
      sqliteState.isOpen = true;
    }),
    close: vi.fn(() => {
      sqliteState.isOpen = false;
    }),
    transaction: vi.fn((fn: () => unknown) => fn()),
    query: vi.fn(() => ({ columns: [], values: [] })),
    execute: vi.fn(),
    getTableNames: vi.fn(() => []),
    dispose: vi.fn(),
  } as unknown as ISqliteEngine;

  const worldbook = {
    resolveTargetBooks: vi.fn(async () => []),
    collectWorldbookContext: vi.fn(async () => ({ entries: [], formattedText: 'WB' })),
    syncCatalogToWorldbook: vi.fn(async () => ({ ok: true, targetBook: 'BookA', created: 0, updated: 0, deleted: 0 })),
    deleteAllGeneratedEntries: vi.fn(async () => 0),
    getAgentControlMode: vi.fn(() => 'disabled' as const),
    setAgentControlMode: vi.fn(),
    resolveInjectionTarget: vi.fn(async (rawTarget?: string) => (rawTarget && rawTarget !== 'character' ? rawTarget : 'BookA')),
    saveSkillMeta: vi.fn(async () => true),
    deleteSkillMeta: vi.fn(async () => true),
    skillifyEntries: vi.fn(async () => ({ updated: 0, failed: 0, errors: [] })),
    evaluateAgentDecision: vi.fn(),
    dispose: vi.fn(),
  } as unknown as IWorldbookDomain;

  const ai = {
    complete: vi.fn(async () => ({ content: '{}', model: 'test', durationMs: 1, logId: 'log-1' })),
    testConnection: vi.fn(),
    fetchOpencodeGoUsage: vi.fn(),
    getCallLogs: () => [],
    clearCallLogs: () => undefined,
    dispose: vi.fn(),
  } as unknown as IAiGateway;

  return {
    host,
    settings,
    table,
    sqliteEngine,
    worldbook,
    ai,
    catalog,
    loadedChatIds,
    setChatId: (next: string | null) => {
      chatId = next;
    },
    getChatId: () => chatId,
    markLoaded: (loadedChatId: string | null) => {
      state.ready = true;
      state.chatId = loadedChatId;
      state.catalog = catalog;
      return session();
    },
  };
}

describe('W13-A bootstrap: early API mount, single initial load, stale absorb, chatId poll (PR-01/02/04)', () => {
  const runtimes: Array<{ dispose(): Promise<void> | void }> = [];
  afterEach(async () => {
    while (runtimes.length > 0) {
      await runtimes.pop()?.dispose();
    }
  });

  function buildBootstrapRuntime(
    fakes: ReturnType<typeof createBootstrapFakes>,
    win: Record<string, unknown>,
    extra?: Parameters<typeof createUdbAppRuntime>[0],
  ) {
    const fakeApi = { probe: true } as unknown as AutoCardUpdaterPublicApi;
    const runtime = createUdbAppRuntime({
      getWindow: () => win,
      publicApiFactory: () => fakeApi,
      overrides: {
        host: fakes.host,
        settings: fakes.settings,
        table: fakes.table,
        sqliteEngine: fakes.sqliteEngine,
        worldbook: fakes.worldbook,
        ai: fakes.ai,
      },
      ...extra,
    });
    runtimes.push(runtime);
    return { runtime, fakeApi };
  }

  it('mounts window.AutoCardUpdaterAPI synchronously at start() and keeps it after a failed startup', async () => {
    let rejectLoad!: (error: Error) => void;
    const loadPromise = new Promise<SettingsSnapshot>((_resolve, reject) => {
      rejectLoad = reject;
    });
    const fakes = createBootstrapFakes({ settingsLoad: () => loadPromise });
    const win: Record<string, unknown> = {};
    const { runtime, fakeApi } = buildBootstrapRuntime(fakes, win);

    const startPromise = runtime.start();
    // Not awaited: the API must already be visible before start completes.
    expect(win['AutoCardUpdaterAPI']).toBe(fakeApi);

    rejectLoad(new Error('settings boom'));
    await expect(startPromise).rejects.toThrow('settings boom');
    // Kept (not restored) so the Debug panel / log export stays reachable.
    expect(win['AutoCardUpdaterAPI']).toBe(fakeApi);

    await runtime.dispose();
    expect(Object.prototype.hasOwnProperty.call(win, 'AutoCardUpdaterAPI')).toBe(false);
  });

  it('loads the initial chat exactly once (no duplicate handleChatChanged load)', async () => {
    const fakes = createBootstrapFakes({ chatId: 'chat-1' });
    const win: Record<string, unknown> = {};
    const { runtime, fakeApi } = buildBootstrapRuntime(fakes, win);

    await runtime.start();

    expect(runtime.getStatus()).toBe('running');
    expect(fakes.table.loadChatSession).toHaveBeenCalledTimes(1);
    expect(win['AutoCardUpdaterAPI']).toBe(fakeApi);

    await runtime.dispose();
    expect(Object.prototype.hasOwnProperty.call(win, 'AutoCardUpdaterAPI')).toBe(false);
  });

  it('absorbs a StaleEpochError from the initial load and retries against the newest chat', async () => {
    const fakes = createBootstrapFakes({
      chatId: 'chat-2',
      onLoadChatSession: call => {
        if (call === 1) {
          throw new StaleEpochError(1, 2, 'loadChatSession superseded during hydration (epoch 1).');
        }
        return fakes.markLoaded('chat-2');
      },
    });
    const win: Record<string, unknown> = {};
    const { runtime } = buildBootstrapRuntime(fakes, win);

    await runtime.start();

    expect(runtime.getStatus()).toBe('running');
    expect(fakes.table.loadChatSession).toHaveBeenCalledTimes(2);

    await runtime.dispose();
  });

  it('polls for a late-arriving chatId before the initial load', async () => {
    const fakes = createBootstrapFakes({
      chatId: null,
      settingsLoad: async () => {
        await new Promise<void>(resolve => {
          setTimeout(() => {
            fakes.setChatId('late-chat');
            resolve();
          }, 15);
        });
        return createDefaultSettingsSnapshot();
      },
    });
    const win: Record<string, unknown> = {};
    const { runtime } = buildBootstrapRuntime(fakes, win, {
      startupChatIdPollAttempts: 50,
      startupChatIdPollDelayMs: 5,
    });

    await runtime.start();

    expect(runtime.getStatus()).toBe('running');
    expect(fakes.loadedChatIds).toContain('late-chat');
    expect(fakes.table.getSessionState().chatId).toBe('late-chat');

    await runtime.dispose();
  });
});
