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

function createChronicleCatalog(fields?: {
  rows?: readonly (readonly [string, string, string])[];
}): TableCatalog {
  const base = createSampleCatalog();
  const sheet = createEmptySheet({
    uid: 'sheet_chronicle',
    name: '纪要表',
    headers: [null, '标题', '正文'],
    orderNo: 1,
  });
  const rows = fields?.rows ?? [
    ['AM0001', '第一章', '原始纪要正文内容需要压缩处理以节省token。'],
    ['AM0002', '第二章', '第二条纪要的原始正文同样需要压缩处理。'],
  ] as const;
  for (const [rowId, title, text] of rows) {
    sheet.content.push([rowId, title, text]);
  }
  return { ...base, sheet_chronicle: sheet };
}

function setChronicleText(catalog: TableCatalog, rowId: string, text: string): void {
  const entry = catalog['sheet_chronicle'];
  if (!entry || !('content' in entry)) return;
  for (const row of entry.content) {
    if (String(row[0] ?? '') === rowId) row[2] = text;
  }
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
  catalog?: TableCatalog;
  tokenSavingsEnabled?: boolean;
  tokenSavingsAutoChronicle?: boolean;
  endedDebounceMs?: number;
  onNotice?: (level: 'info' | 'success' | 'warning' | 'error', message: string, title: string, options?: unknown) => void;
  onManualOptimizationReview?: (event: never) => unknown;
  mvuGate?: unknown;
  continuationBridge?: unknown;
  completionCompat?: {
    setTurnPromptInjection: (text: string | null) => void;
    setTurnBlockedWorldbookKeys: (keys: ReadonlySet<string>) => void;
    clearTurnInjections: () => void;
    invalidateBlockedWorldbookEntryTexts?: () => void;
  };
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

  const catalog = options?.catalog ?? createSampleCatalog();
  const fillRunEndedListeners = new Set<() => void>();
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
    onFillRunEnded: (listener: () => void) => {
      fillRunEndedListeners.add(listener);
      return () => {
        fillRunEndedListeners.delete(listener);
      };
    },
    runFillBatch,
    batchUpdateRows: vi.fn(async () => true),
    dispose: vi.fn(),
  } as unknown as ITableDomain & {
    runFillBatch: typeof runFillBatch;
    batchUpdateRows: ReturnType<typeof vi.fn>;
  };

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
    getTokenSavingsSettings: vi.fn(() => ({
      enabled: options?.tokenSavingsEnabled ?? false,
      autoChronicle: options?.tokenSavingsAutoChronicle ?? false,
      concurrency: 1,
      compressionPreset: '',
      auditPreset: '',
    })),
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
    endedDebounceMs: options?.endedDebounceMs,
    onNotice: options?.onNotice,
    onManualOptimizationReview: options?.onManualOptimizationReview as never,
    mvuGate: options?.mvuGate as never,
    continuationBridge: options?.continuationBridge as never,
    completionCompat: options?.completionCompat,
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
    emitFillRunEnded: () => {
      for (const listener of Array.from(fillRunEndedListeners)) {
        listener();
      }
    },
    fillRunEndedListenerCount: () => fillRunEndedListeners.size,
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

  it('W10-F PR-13: CHAT_DELETED normalizes .jsonl and cleans ALL isolation slots, but skips the current chat', async () => {
    const h = createHarness({
      settingsMutator: snap => ({
        ...snap,
        activeIsolationCode: 'branch_a',
        globalMeta: {
          ...snap.globalMeta,
          activeIsolationCode: 'branch_a',
          isolationCodeList: ['branch_a', 'branch_b'],
        },
        profiles: { ...snap.profiles, branch_b: snap.profile },
      }),
    });
    h.router.start();
    const flush = async (): Promise<void> => {
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
    };

    h.host.emitHostEvent(HOST_EVENT_NAMES.CHAT_DELETED, 'deleted_chat_1.jsonl');
    await flush();
    expect(h.vector.clearScopeCache).toHaveBeenCalledWith('deleted_chat_1', 'branch_a');
    expect(h.vector.clearScopeCache).toHaveBeenCalledWith('deleted_chat_1', 'branch_b');
    expect(h.vector.clearScopeCache).not.toHaveBeenCalledWith('deleted_chat_1.jsonl', 'branch_a');

    vi.mocked(h.vector.clearScopeCache).mockClear();
    h.host.emitHostEvent(HOST_EVENT_NAMES.CHAT_DELETED, 'chat_001.jsonl');
    await flush();
    expect(h.vector.clearScopeCache).not.toHaveBeenCalledWith('chat_001', 'branch_a');
    expect(h.vector.clearScopeCache).not.toHaveBeenCalledWith('chat_001.jsonl', 'branch_a');
  });

  it('W10-F PW-18: standalone recall error warns and proceeds (never stops send or deletes the user floor)', async () => {
    const onNotice = vi.fn();
    const h = createHarness({
      chat: [{ name: 'User', is_user: true, mes: '我们出发去山谷。' }],
      standaloneRecall: true,
      onNotice,
    });
    vi.mocked(h.recall.runRecall).mockResolvedValueOnce({
      status: 'error',
      engine: 'model',
      selected: [],
      codes: [],
      formattedBlock: '',
      durationMs: 1,
      error: 'judge exploded',
    } as never);
    h.router.start();

    await h.router.handleGenerationAfterCommands('normal', {}, false);

    expect(onNotice).toHaveBeenCalledWith(
      'warning',
      '决策召回出错，本次没带召回纪要、照常发送。详情见运行日志。',
      '决策召回',
    );
    expect(h.host.stopGeneration).not.toHaveBeenCalled();
    expect(h.host.deleteLastMessage).not.toHaveBeenCalled();
    expect(h.host.getChat()[0]?.mes).toBe('我们出发去山谷。');
  });

  it('W10-F PW-18: standalone recall throwing warns and proceeds with the send', async () => {
    const onNotice = vi.fn();
    const h = createHarness({
      chat: [{ name: 'User', is_user: true, mes: '我们出发去山谷。' }],
      standaloneRecall: true,
      onNotice,
    });
    vi.mocked(h.recall.runRecall).mockRejectedValueOnce(new Error('recall exploded'));
    h.router.start();

    await h.router.handleGenerationAfterCommands('normal', {}, false);

    expect(onNotice).toHaveBeenCalledWith(
      'warning',
      '决策召回出错，本次没带召回纪要、照常发送。详情见运行日志。',
      '决策召回',
    );
    expect(h.host.stopGeneration).not.toHaveBeenCalled();
    expect(h.host.deleteLastMessage).not.toHaveBeenCalled();
    expect(h.host.getChat()[0]?.mes).toBe('我们出发去山谷。');
  });

  it('W10-F PW-18: standalone manual abort still stops the send', async () => {
    const h = createHarness({
      chat: [{ name: 'User', is_user: true, mes: '我们出发去山谷。' }],
      standaloneRecall: true,
    });
    vi.mocked(h.recall.runRecall).mockResolvedValueOnce({
      status: 'aborted',
      engine: 'model',
      selected: [],
      codes: [],
      formattedBlock: '',
      durationMs: 1,
    } as never);
    h.router.start();

    await h.router.handleGenerationAfterCommands('normal', {}, false);

    expect(h.host.stopGeneration).toHaveBeenCalledTimes(1);
  });

  function createW10ChronicleCatalog(): TableCatalog {
    const sheet = createEmptySheet({
      uid: 'sheet_chronicle',
      name: '纪要表',
      headers: [null, '时间跨度', '地点', '概要', '编码索引', '纪要'],
      orderNo: 1,
    });
    sheet.content = [
      [null, '时间跨度', '地点', '概要', '编码索引', '纪要'],
      ['r1', '晨', '森林', '拾起怀表', 'E001', '主角拾起银色怀表'],
      ['r2', '夜', '码头', '灯塔信号', 'E002', '海边灯塔亮起信号灯'],
    ];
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
      sheet_chronicle: sheet,
    };
  }

  function setupW10CrossfireHarness(recentFixedInjectCount: number) {
    const h = createHarness({
      chat: [{ name: 'AI', is_user: false, mes: '上一楼' }],
      catalog: createW10ChronicleCatalog(),
      settingsMutator: snap => ({
        ...snap,
        globalMeta: { ...snap.globalMeta, summaryVectorIndexModeGlobal: true, plotEnabledGlobal: false },
        profile: {
          ...snap.profile,
          sections: {
            ...snap.profile.sections,
            worldbookConfig: { autoSync: true, targetBook: 'main_wb' },
          },
        },
      }),
    });
    vi.mocked(h.vector.getConfig).mockReturnValue({
      enabled: true,
      autoRetrieve: false,
      embeddingEndpoint: 'https://api.example.com/v1',
      embeddingApiKey: '',
      embeddingModel: 'embed-v1',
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
      summaryIndexKeywordMinRows: 1,
      recentFixedInjectCount,
    } as never);
    const writeCrossfire = vi.fn(async () => ({ ok: true }));
    (h.vector as unknown as Record<string, unknown>)['writeCrossfireSummaryIndexToWorldbook'] = writeCrossfire;
    h.router.start();
    return { h, writeCrossfire };
  }

  it('W10-F PW-26: empty_index skip does NOT overwrite/truncate the worldbook 纪要索引 entry and proceeds', async () => {
    const { h, writeCrossfire } = setupW10CrossfireHarness(1);
    vi.mocked(h.vector.search).mockResolvedValueOnce({
      ok: true,
      skipped: true,
      skippedReason: 'empty_index',
      hits: [],
      durationMs: 1,
    } as never);

    await h.router.handleGenerationAfterCommands('normal', {}, false);

    expect(writeCrossfire).not.toHaveBeenCalled();
    expect(h.host.stopGeneration).not.toHaveBeenCalled();
  });

  it('W10-F PW-25: unconfigured skip proceeds without writing the worldbook entry or stopping', async () => {
    const { h, writeCrossfire } = setupW10CrossfireHarness(1);
    vi.mocked(h.vector.search).mockResolvedValueOnce({
      ok: true,
      skipped: true,
      skippedReason: 'unconfigured',
      hits: [],
      durationMs: 1,
    } as never);

    await h.router.handleGenerationAfterCommands('normal', {}, false);

    expect(writeCrossfire).not.toHaveBeenCalled();
    expect(h.host.stopGeneration).not.toHaveBeenCalled();
  });

  it('W10-F PW-27: recent fixed rows are passed as excludeRowKeys and still written after hits', async () => {
    const { h, writeCrossfire } = setupW10CrossfireHarness(1);
    vi.mocked(h.vector.search).mockResolvedValueOnce({
      ok: true,
      hits: [{ rowKey: 'r1', text: '拾起怀表', score: 0.9, vectorScore: 0.9, lexicalScore: 0 }],
      durationMs: 1,
    } as never);

    await h.router.handleGenerationAfterCommands('normal', {}, false);

    expect(h.vector.search).toHaveBeenCalledWith(
      expect.objectContaining({ excludeRowKeys: expect.arrayContaining(['r2']) }),
    );
    expect(writeCrossfire).toHaveBeenCalledTimes(1);
    const writeArg = (writeCrossfire.mock.calls as unknown as readonly (readonly unknown[])[])[0]?.[0] as {
      recentFixedRows?: readonly { rowKey: string }[];
      isolationKey?: string;
    };
    expect(writeArg.recentFixedRows?.map(row => row.rowKey)).toEqual(['r2']);
    expect(writeArg.isolationKey).toBe('');
    expect(h.host.stopGeneration).not.toHaveBeenCalled();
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
    // Real-domain `formattedBlock` already embeds the user input exactly once
    // (via `buildDecisionRecallFinalMessage`); the router must use it as-is.
    const embeddedBlock = '以下是用户的本轮输入：\n<本轮用户输入>\n回顾一下我们刚才的约定。\n</本轮用户输入>\n\n以下编码是与本轮剧情相关的既定事实记忆的索引编码，按时间先后排列。请参考这些过去的记忆保持剧情连续性，不要在正文里直接引用编码：\n<recall>AM0001</recall>';
    vi.mocked(h.recall.runRecall).mockResolvedValueOnce({
      status: 'ok',
      engine: 'local',
      selected: [],
      codes: ['AM0001'],
      formattedBlock: embeddedBlock,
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
    expect(params['prompt']).toBe(embeddedBlock);
    expect(h.host.getChat()[0]?.mes).toBe(embeddedBlock);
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
    // TB-08: write-back persists `_acu_original_content` on the message extra.
    expect(h.host.setChatMessages).toHaveBeenCalledWith(
      [
        { name: 'User', is_user: true, mes: 'Hi' },
        expect.objectContaining({
          name: 'AI',
          is_user: false,
          mes: '润色后的回复内容。',
          extra: expect.objectContaining({
            _acu_original_content: '原始回复内容长度足够触发优化。',
            _acu_last_optimized_at: expect.any(Number),
          }),
        }),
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
    // Replacement injection parity with master: finalInjectionText replaces
    // the message cleanly without prepending userInput a second time.
    expect(params['prompt']).toBe('<plot>PLAN</plot>');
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
    // Replacement injection parity with master: never additive-prepend userInput.
    expect(textarea).toBe('<plot>森林伏击</plot>');
    expect(params['prompt']).toBe('<plot>森林伏击</plot>');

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

// ─── Wave 3-A regression tests ───────────────────────────────────────────────

function autoFillSettingsMutator(snap: SettingsSnapshot): SettingsSnapshot {
  return {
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
  };
}

const AI_CHAT: ChatMessageRecord[] = [
  { name: 'User', is_user: true, mes: 'Hi' },
  { name: 'AI', is_user: false, mes: '林风抵达青云山，准备闭关突破。' },
];

async function flushMicrotasks(times = 10): Promise<void> {
  for (let i = 0; i < times; i += 1) {
    await Promise.resolve();
  }
}

describe('HostEventRouter Wave3-A fixes', () => {
  it('dry-run STARTED does not poison pairing: the next real ENDED still fills', async () => {
    const h = createHarness({
      chat: AI_CHAT,
      endedDebounceMs: 0,
      settingsMutator: autoFillSettingsMutator,
    });
    h.router.start();

    // Two dry-runs (token counting / other extensions) emit STARTED only.
    h.host.emitHostEvent(HOST_EVENT_NAMES.GENERATION_STARTED, 'normal', {}, true);
    h.host.emitHostEvent(HOST_EVENT_NAMES.GENERATION_STARTED, 'normal', {}, true);
    expect(h.router.getGenerationState().activeGenerationCount).toBe(0);

    h.host.emitHostEvent(HOST_EVENT_NAMES.GENERATION_STARTED, 'normal');
    await h.router.handleGenerationEnded();

    expect(h.table.runFillBatch).toHaveBeenCalledTimes(1);
  });

  it('TT ENDED -> STOPPED order: a stop arriving right after ENDED cancels optimization and fill', async () => {
    const h = createHarness({
      chat: AI_CHAT,
      endedDebounceMs: 0,
      optimizationEnabled: true,
      optimizationAutoApply: true,
      settingsMutator: autoFillSettingsMutator,
    });
    h.router.start();

    h.host.emitHostEvent(HOST_EVENT_NAMES.GENERATION_STARTED, 'normal');
    const endedPromise = h.router.handleGenerationEnded();
    // TT dispatches STOPPED immediately after ENDED for a user stop.
    h.host.emitHostEvent(HOST_EVENT_NAMES.GENERATION_STOPPED);
    await endedPromise;

    expect(h.optimization.optimizeContent).not.toHaveBeenCalled();
    expect(h.table.runFillBatch).not.toHaveBeenCalled();

    // A subsequent normal generation still runs the chain.
    h.host.emitHostEvent(HOST_EVENT_NAMES.GENERATION_STARTED, 'normal');
    await h.router.handleGenerationEnded();
    expect(h.table.runFillBatch).toHaveBeenCalledTimes(1);
  });

  it('ambiguous concurrent pairing fails closed, then recovers after quarantine', async () => {
    const h = createHarness({
      chat: AI_CHAT,
      endedDebounceMs: 0,
      settingsMutator: autoFillSettingsMutator,
    });
    h.router.start();

    h.host.emitHostEvent(HOST_EVENT_NAMES.GENERATION_STARTED, 'normal');
    h.host.emitHostEvent(HOST_EVENT_NAMES.GENERATION_STARTED, 'quiet');
    // TT ENDED carries only a numeric message_id (no generation type).
    await h.router.handleGenerationEnded(3);
    expect(h.table.runFillBatch).not.toHaveBeenCalled();
    const ambiguousSpan = h.tracer.getRecentSpans().find(s => s.name === 'event.generation_ended');
    expect(ambiguousSpan?.meta?.['skipped']).toBe('ambiguous_generation_pairing');

    h.advanceClock(3_000);
    h.host.emitHostEvent(HOST_EVENT_NAMES.GENERATION_STARTED, 'normal');
    await h.router.handleGenerationEnded();
    expect(h.table.runFillBatch).toHaveBeenCalledTimes(1);
  });

  it('captures epoch before the MVU gate: a chat switch during the wait drops the whole chain', async () => {
    let releaseGate!: () => void;
    const gatePromise = new Promise<void>(resolve => {
      releaseGate = resolve;
    });
    const fakeGate = {
      waitForSettle: vi.fn(async () => {
        await gatePromise;
        return { reason: 'analysis_ended', delayed: true, suspended: true, elapsedMs: 1, depth: 0, mergedIntoExisting: false };
      }),
      resetChat: vi.fn(),
      cancelPendingWait: vi.fn(),
      attach: () => () => undefined,
      dispose: vi.fn(),
    };
    const h = createHarness({
      chat: AI_CHAT,
      endedDebounceMs: 0,
      optimizationEnabled: true,
      optimizationAutoApply: true,
      settingsMutator: autoFillSettingsMutator,
      mvuGate: fakeGate,
    });
    h.router.start();

    h.host.emitHostEvent(HOST_EVENT_NAMES.GENERATION_STARTED, 'normal');
    const endedPromise = h.router.handleGenerationEnded(1);
    await flushMicrotasks();
    expect(fakeGate.waitForSettle).toHaveBeenCalledTimes(1);

    // User switches chat while the MVU gate is still holding the chain.
    h.epochGuard.advance();
    h.setChatId('chat_B');
    h.setChat([
      { name: 'User', is_user: true, mes: '别的聊天' },
      { name: 'AI', is_user: false, mes: '新聊天的最后一条回复内容。' },
    ]);
    releaseGate();
    await endedPromise;

    expect(h.optimization.optimizeContent).not.toHaveBeenCalled();
    expect(h.table.runFillBatch).not.toHaveBeenCalled();
  });

  it('chat switch during pre-send recall aborts the send: host stop + notice, planned text never written', async () => {
    const onNotice = vi.fn();
    let releaseRecall!: () => void;
    const recallPromise = new Promise<void>(resolve => {
      releaseRecall = resolve;
    });
    let recallSignal: AbortSignal | undefined;
    const h = createHarness({
      chat: [{ name: 'User', is_user: true, mes: '原始输入' }],
      standaloneRecall: true,
      endedDebounceMs: 0,
      onNotice,
    });
    vi.mocked(h.recall.runRecall).mockImplementationOnce(async (opts) => {
      recallSignal = opts.signal;
      await recallPromise;
      return {
        status: 'ok' as const,
        engine: 'local' as const,
        selected: [],
        codes: ['AM0001'],
        formattedBlock: '<recall>STALE</recall>',
        durationMs: 5,
      };
    });
    h.router.start();

    const params: Record<string, unknown> = {};
    const pending = h.router.handleGenerationAfterCommands('normal', params, false);
    await flushMicrotasks();
    expect(recallSignal).toBeInstanceOf(AbortSignal);

    // Switch chats mid-recall (epoch advance + new chat id, as CHAT_CHANGED does).
    h.epochGuard.advance();
    h.setChatId('chat_B');
    releaseRecall();
    await pending;

    expect(h.host.stopGeneration).toHaveBeenCalled();
    expect(onNotice).toHaveBeenCalledWith('error', expect.stringContaining('聊天已切换'), expect.any(String));
    expect(params['prompt']).toBeUndefined();
    expect(h.host.getChat()[0]?.mes).toBe('原始输入');
  });

  it('user stop during pre-send planning aborts in-flight work without writing planned text', async () => {
    const onNotice = vi.fn();
    let releasePlot!: () => void;
    const plotPromise = new Promise<void>(resolve => {
      releasePlot = resolve;
    });
    let plotSignal: AbortSignal | undefined;
    const h = createHarness({
      chat: [{ name: 'User', is_user: true, mes: '出发探险' }],
      endedDebounceMs: 0,
      onNotice,
      settingsMutator: snap => ({
        ...snap,
        globalMeta: { ...snap.globalMeta, plotEnabledGlobal: true },
      }),
    });
    vi.mocked(h.plot.runPlotProgression).mockImplementationOnce(async (req) => {
      plotSignal = req.signal;
      await plotPromise;
      return {
        status: 'ok' as const,
        presetName: 'default',
        taskResults: [],
        mergedTags: {},
        finalInjectionText: '<plot>PLAN</plot>',
        durationMs: 5,
      };
    });
    h.router.start();

    const params: Record<string, unknown> = {};
    const pending = h.router.handleGenerationAfterCommands('normal', params, false);
    await flushMicrotasks();
    expect(plotSignal).toBeInstanceOf(AbortSignal);

    h.host.emitHostEvent(HOST_EVENT_NAMES.GENERATION_STOPPED);
    expect(plotSignal?.aborted).toBe(true);

    releasePlot();
    await pending;
    expect(params['prompt']).toBeUndefined();
    expect(h.host.getChat()[0]?.mes).toBe('出发探险');
    expect(onNotice).toHaveBeenCalledWith('warning', expect.stringContaining('已停止'), expect.any(String));
  });

  it('echo guard: a duplicate unpaired ENDED for an already-processed floor is dropped', async () => {
    const h = createHarness({
      chat: AI_CHAT,
      endedDebounceMs: 0,
      settingsMutator: autoFillSettingsMutator,
    });
    h.router.start();

    h.host.emitHostEvent(HOST_EVENT_NAMES.GENERATION_STARTED, 'normal');
    await h.router.handleGenerationEnded();
    expect(h.table.runFillBatch).toHaveBeenCalledTimes(1);

    // External plugin / duplicate host ENDED with no paired STARTED.
    await h.router.handleGenerationEnded(1);
    await h.router.handleGenerationEnded(1);
    expect(h.table.runFillBatch).toHaveBeenCalledTimes(1);
  });

  it('pendingFillRerun coalesces into a fill-only rerun and never consumes the next pairing', async () => {
    let releaseFill!: () => void;
    const fillPromise = new Promise<void>(resolve => {
      releaseFill = resolve;
    });
    const h = createHarness({
      chat: AI_CHAT,
      endedDebounceMs: 0,
      settingsMutator: autoFillSettingsMutator,
    });
    vi.mocked(h.table.runFillBatch).mockImplementationOnce(async () => {
      await fillPromise;
      return { ok: true, epoch: 1, groupsProcessed: 1, results: [] };
    });
    h.router.start();

    h.host.emitHostEvent(HOST_EVENT_NAMES.GENERATION_STARTED, 'normal');
    const first = h.router.handleGenerationEnded();
    await flushMicrotasks();
    expect(h.table.runFillBatch).toHaveBeenCalledTimes(1);

    // Second generation ends while the first fill is still in flight; its AI
    // reply is a new floor (index 3).
    h.host.emitHostEvent(HOST_EVENT_NAMES.GENERATION_STARTED, 'normal');
    h.setChat([
      ...AI_CHAT,
      { name: 'User', is_user: true, mes: '继续' },
      { name: 'AI', is_user: false, mes: '林风离开青云山，踏上新的旅程。' },
    ]);
    const second = h.router.handleGenerationEnded();
    await second;

    releaseFill();
    await first;
    await flushMicrotasks();

    // The coalesced fill-only rerun fills the NEW floor from generation 2
    // (messageIndex 3) instead of corrupting pairing or filling floor 1 twice.
    expect(h.table.runFillBatch).toHaveBeenCalledTimes(2);
    const secondFillCall = vi.mocked(h.table.runFillBatch).mock.calls[1] as unknown as
      | [{ readonly messageIndex?: number }]
      | undefined;
    expect(secondFillCall?.[0]).toEqual(expect.objectContaining({ messageIndex: 3 }));
    expect(h.router.getGenerationState().activeGenerationCount).toBe(0);

    // A genuinely new floor still fills (pairing queue is intact).
    h.setChat([
      ...AI_CHAT,
      { name: 'User', is_user: true, mes: '继续' },
      { name: 'AI', is_user: false, mes: '林风离开青云山，踏上新的旅程。' },
      { name: 'User', is_user: true, mes: '再继续' },
      { name: 'AI', is_user: false, mes: '林风抵达下一个山头，停下脚步。' },
    ]);
    h.host.emitHostEvent(HOST_EVENT_NAMES.GENERATION_STARTED, 'normal');
    await h.router.handleGenerationEnded();
    expect(h.table.runFillBatch).toHaveBeenCalledTimes(3);
  });

  it('recall skipped (empty/missing chronicle) proceeds smoothly: no stop, no floor deletion', async () => {
    const onNotice = vi.fn();
    const h = createHarness({
      chat: [{ name: 'User', is_user: true, mes: '你好' }],
      standaloneRecall: true,
      endedDebounceMs: 0,
      onNotice,
    });
    vi.mocked(h.recall.runRecall).mockResolvedValueOnce({
      status: 'empty' as never,
      engine: 'local' as const,
      selected: [],
      codes: [],
      formattedBlock: '',
      durationMs: 1,
      skipped: true,
      warning: '纪要表还没有纪要，本次召回已跳过。',
    } as never);
    h.router.start();

    await h.router.handleGenerationAfterCommands('normal', {}, false);

    expect(h.host.stopGeneration).not.toHaveBeenCalled();
    expect(h.host.deleteLastMessage).not.toHaveBeenCalled();
    expect(h.host.getChat()[0]?.mes).toBe('你好');
    expect(onNotice).toHaveBeenCalledWith('warning', expect.stringContaining('召回已跳过'), expect.any(String));
  });

  it('plot path does not force global worldbookText and applies preset contextTurns to AI floors', async () => {
    const h = createHarness({
      chat: [
        { name: 'AI', is_user: false, mes: '第一条AI回复内容' },
        { name: 'User', is_user: true, mes: '中间的用户消息' },
        { name: 'AI', is_user: false, mes: '第二条AI回复内容' },
      ],
      endedDebounceMs: 0,
      settingsMutator: snap => ({
        ...snap,
        globalMeta: { ...snap.globalMeta, plotEnabledGlobal: true },
      }),
    });
    vi.mocked(h.plot.getActivePreset).mockReturnValue({
      id: 'p1',
      name: 'test',
      enabled: true,
      stage: 1,
      order: 1,
      prompt: '',
      extractTags: '',
      tasks: [],
      contextTurns: 1,
    } as never);
    let textarea = '新输入';
    h.host.getSendTextareaValue = () => textarea;
    h.host.setSendTextareaValue = vi.fn((val: string) => {
      textarea = val;
      return true;
    });
    h.router.start();

    await h.router.handleGenerationAfterCommands('normal', {}, false);

    const plotCall = vi.mocked(h.plot.runPlotProgression).mock.calls[0]?.[0];
    expect(plotCall?.worldbookText).toBeUndefined();
    expect(plotCall?.recentMessages).toEqual(['第二条AI回复内容']);
    expect(plotCall?.signal).toBeInstanceOf(AbortSignal);
    expect(h.worldbook.collectWorldbookContext).not.toHaveBeenCalled();
  });

  it('buildWorldbookReadConfigFromSections reads plotSettings.plotWorldbookConfig with top-level fallback', async () => {
    const { buildWorldbookReadConfigFromSections } = await import('@app/runtime/host-event-router');
    const nested = buildWorldbookReadConfigFromSections({
      plotSettings: {
        plotWorldbookConfig: {
          source: 'manual',
          manualSelection: ['BookA', 'BookB'],
          enabledEntries: { BookA: [1, 2] },
          excludeDatabaseGenerated: true,
        },
      },
      worldbookConfig: { source: 'chat' },
    });
    expect(nested.sourceMode).toBe('manual');
    expect(nested.manualBookNames).toEqual(['BookA', 'BookB']);
    expect(nested.enabledEntriesByBook).toEqual({ BookA: [1, 2] });
    expect(nested.excludeDatabaseGenerated).toBe(true);

    const fallback = buildWorldbookReadConfigFromSections({
      worldbookConfig: { source: 'chat' },
    });
    expect(fallback.sourceMode).toBe('chat');
  });

  it('materializes the AI floor beneath trailing tool/system floors', async () => {
    const h = createHarness({
      chat: [
        ...AI_CHAT,
        { name: 'Tool', is_user: false, role: 'tool', mes: '工具输出不应被当作正文' } as ChatMessageRecord,
      ],
      endedDebounceMs: 0,
      settingsMutator: autoFillSettingsMutator,
    });
    h.router.start();

    h.host.emitHostEvent(HOST_EVENT_NAMES.GENERATION_STARTED, 'normal');
    await h.router.handleGenerationEnded();

    expect(h.table.runFillBatch).toHaveBeenCalledWith(
      expect.objectContaining({ messageIndex: 1 }),
    );
  });

  it('manual review handler returning apply runs optimization and writes back', async () => {
    const onManualOptimizationReview = vi.fn(async () => true);
    const h = createHarness({
      chat: AI_CHAT,
      endedDebounceMs: 0,
      optimizationEnabled: true,
      optimizationAutoApply: false,
      onManualOptimizationReview: onManualOptimizationReview as never,
      settingsMutator: autoFillSettingsMutator,
    });
    h.router.start();

    h.host.emitHostEvent(HOST_EVENT_NAMES.GENERATION_STARTED, 'normal');
    await h.router.handleGenerationEnded();

    expect(onManualOptimizationReview).toHaveBeenCalledTimes(1);
    expect(h.optimization.optimizeContent).toHaveBeenCalledTimes(1);
    expect(h.host.getChat()[1]?.mes).toBe('optimized');
  });

  it('manual review without a registered handler warns instead of silently skipping', async () => {
    const onNotice = vi.fn();
    const h = createHarness({
      chat: AI_CHAT,
      endedDebounceMs: 0,
      optimizationEnabled: true,
      optimizationAutoApply: false,
      onNotice,
      settingsMutator: autoFillSettingsMutator,
    });
    h.router.start();

    h.host.emitHostEvent(HOST_EVENT_NAMES.GENERATION_STARTED, 'normal');
    await h.router.handleGenerationEnded();

    expect(h.optimization.optimizeContent).not.toHaveBeenCalled();
    expect(onNotice).toHaveBeenCalledWith('warning', expect.stringContaining('确认界面'), expect.any(String));
  });

  it('agent approvals are reused on regenerate and greenlightGranted=false grants nothing', async () => {
    const skillComment = `<!-- ACU_SKILL_META_START\n${JSON.stringify({
      version: 1,
      skillName: 'skill-a',
      summary: 'A',
      triggers: ['a'],
      updatedAt: 1,
      updatedBy: 'manual',
    })}\nACU_SKILL_META_END -->`;
    const entry = (uid: number) => ({
      uid,
      comment: skillComment,
      content: `content-${uid}`,
      keys: [],
      secondaryKeys: [],
      constant: false,
      enabled: true,
      selective: false,
      order: 1,
      position: 0,
    });
    const completionCompat = {
      setTurnPromptInjection: vi.fn(),
      setTurnBlockedWorldbookKeys: vi.fn(),
      clearTurnInjections: vi.fn(),
    };
    const onNotice = vi.fn();
    const h = createHarness({
      chat: [{ name: 'User', is_user: true, mes: '打开山门' }],
      endedDebounceMs: 0,
      onNotice,
      completionCompat,
    });
    vi.mocked(h.worldbook.getAgentControlMode).mockReturnValue('agent' as never);
    vi.mocked(h.host.getWorldbookEntries).mockResolvedValue([entry(1), entry(2)] as never);
    vi.mocked(h.worldbook.evaluateAgentDecision).mockResolvedValueOnce({
      ok: true,
      greenlightGranted: true,
      selectedEntries: [
        { bookName: 'main_wb', entry: entry(1), displayLabel: 'A', matchedBy: 'agent_skill' },
      ],
    } as never);
    h.router.start();

    await h.router.handleGenerationAfterCommands('normal', {}, false);
    expect(h.worldbook.evaluateAgentDecision).toHaveBeenCalledTimes(1);
    expect(completionCompat.setTurnBlockedWorldbookKeys).toHaveBeenCalledWith(new Set(['main_wb\u00002']));

    // Regenerate reuses the approvals instead of dropping every controlled entry.
    vi.mocked(h.worldbook.evaluateAgentDecision).mockClear();
    await h.router.handleGenerationAfterCommands('regenerate', {}, false);
    expect(h.worldbook.evaluateAgentDecision).not.toHaveBeenCalled();
    expect(completionCompat.setTurnBlockedWorldbookKeys).toHaveBeenLastCalledWith(new Set(['main_wb\u00002']));

    // Explicit greenlight refusal: nothing granted, native state restored, user told.
    vi.mocked(h.worldbook.evaluateAgentDecision).mockResolvedValueOnce({
      ok: true,
      greenlightGranted: false,
      reasoning: '本轮不放行',
      selectedEntries: [
        { bookName: 'main_wb', entry: entry(1), displayLabel: 'A', matchedBy: 'agent_skill' },
      ],
    } as never);
    await h.router.handleGenerationAfterCommands('normal', {}, false);
    expect(completionCompat.setTurnBlockedWorldbookKeys).toHaveBeenLastCalledWith(new Set());
    expect(onNotice).toHaveBeenCalledWith('warning', expect.stringContaining('不放行'), expect.any(String));
  });

  it('late-bound manual review registration works on a live router instance', async () => {
    const h = createHarness({
      chat: AI_CHAT,
      endedDebounceMs: 0,
      optimizationEnabled: true,
      optimizationAutoApply: false,
      settingsMutator: autoFillSettingsMutator,
    });
    h.router.start();
    const handler = vi.fn(async () => 'apply' as const);
    h.router.setManualOptimizationReviewHandler(handler);

    h.host.emitHostEvent(HOST_EVENT_NAMES.GENERATION_STARTED, 'normal');
    await h.router.handleGenerationEnded();

    expect(handler).toHaveBeenCalledTimes(1);
    expect(h.optimization.optimizeContent).toHaveBeenCalledTimes(1);
  });
});

// ─── Wave 5-A regression tests (P0-1, P1-3, P1-4, P1-5, P1-6, P2-07) ───────

describe('HostEventRouter W5-A fixes', () => {
  it('P0-1: standalone recall uses formattedBlock as-is (user input exactly once, no re-prepend)', async () => {
    const h = createHarness({
      chat: [{ name: 'User', is_user: true, mes: '打开山门看看' }],
      standaloneRecall: true,
      endedDebounceMs: 0,
    });
    const embedded = '以下是用户的本轮输入：\n<本轮用户输入>\n打开山门看看\n</本轮用户输入>\n\n以下编码是与本轮剧情相关的既定事实记忆的索引编码，按时间先后排列。\n<recall>AM0001</recall>';
    vi.mocked(h.recall.runRecall).mockResolvedValueOnce({
      status: 'ok',
      engine: 'model',
      selected: [],
      codes: ['AM0001'],
      formattedBlock: embedded,
      durationMs: 3,
    } as never);
    h.router.start();

    await h.router.handleGenerationAfterCommands('normal', {}, false);

    const finalMes = String(h.host.getChat()[0]?.mes ?? '');
    expect(finalMes).toBe(embedded);
    expect(finalMes.split('打开山门看看').length - 1).toBe(1);
    expect(h.host.stopGeneration).not.toHaveBeenCalled();
  });

  it('P0-1: empty formattedBlock is treated as skipped (message unchanged, no stop)', async () => {
    const h = createHarness({
      chat: [{ name: 'User', is_user: true, mes: '保持原样' }],
      standaloneRecall: true,
      endedDebounceMs: 0,
    });
    vi.mocked(h.recall.runRecall).mockResolvedValueOnce({
      status: 'ok',
      engine: 'model',
      selected: [],
      codes: [],
      formattedBlock: '   ',
      durationMs: 3,
    } as never);
    h.router.start();

    await h.router.handleGenerationAfterCommands('normal', {}, false);

    expect(h.host.getChat()[0]?.mes).toBe('保持原样');
    expect(h.host.stopGeneration).not.toHaveBeenCalled();
  });

  it('P1-3: user stop during MVU settle (ignoreMvuUpdate) aborts auto-fill and resets the stop flag', async () => {
    let releaseGate!: () => void;
    const gatePromise = new Promise<void>(resolve => {
      releaseGate = resolve;
    });
    const fakeGate = {
      waitForSettle: vi.fn(async () => {
        await gatePromise;
        return { reason: 'invalidated', delayed: false, suspended: false, elapsedMs: 1, depth: 0, mergedIntoExisting: false };
      }),
      resetChat: vi.fn(),
      cancelPendingWait: vi.fn(),
      attach: () => () => undefined,
      dispose: vi.fn(),
    };
    const h = createHarness({
      chat: AI_CHAT,
      endedDebounceMs: 0,
      optimizationEnabled: false,
      settingsMutator: autoFillSettingsMutator,
      mvuGate: fakeGate,
    });
    vi.mocked(h.optimization.getOptimizationSettings).mockReturnValue({
      enabled: false,
      autoApply: false,
      parallelCount: 1,
      minContentLength: 5,
      ignoreMvuUpdate: true,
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
    } as never);
    h.router.start();

    h.host.emitHostEvent(HOST_EVENT_NAMES.GENERATION_STARTED, 'normal');
    const endedPromise = h.router.handleGenerationEnded();
    await flushMicrotasks(20);
    expect(fakeGate.waitForSettle).toHaveBeenCalledTimes(1);

    // The user stops the generation while the MVU gate is still settling.
    h.host.emitHostEvent(HOST_EVENT_NAMES.GENERATION_STOPPED);
    expect(h.router.getGenerationState().wasStoppedByUser).toBe(true);

    releaseGate();
    await endedPromise;

    expect(h.table.runFillBatch).not.toHaveBeenCalled();
    expect(h.router.getGenerationState().wasStoppedByUser).toBe(false);
  });

  it('P1-4: regenerate still runs crossfire vector recall after intent consumed/TTL, with prior user floor as query', async () => {
    const h = createHarness({
      chat: [
        { name: 'User', is_user: true, mes: '打开山门' },
        { name: 'AI', is_user: false, mes: '山门缓缓打开。' },
      ],
      endedDebounceMs: 0,
      settingsMutator: snap => ({
        ...snap,
        globalMeta: { ...snap.globalMeta, summaryVectorIndexModeGlobal: true, plotEnabledGlobal: false },
      }),
    });
    vi.mocked(h.vector.search).mockResolvedValue({
      ok: true,
      hits: [],
      pausedByRecall: false,
    } as never);
    h.router.start();

    // First normal turn consumes the send intent (planning runs, finds nothing).
    await h.router.handleMessageSent(0);
    await h.router.handleGenerationAfterCommands('normal', {}, false);
    expect(vi.mocked(h.vector.search).mock.calls.length).toBeGreaterThanOrEqual(1);

    // TTL expires; a regenerate must NOT be blocked by the stale intent.
    vi.mocked(h.vector.search).mockClear();
    h.advanceClock(13_000);
    await h.router.handleGenerationAfterCommands('regenerate', {}, false);

    expect(h.vector.search).toHaveBeenCalledTimes(1);
    expect(vi.mocked(h.vector.search).mock.calls[0]?.[0]).toEqual(
      expect.objectContaining({ query: '打开山门' }),
    );
  });

  it('P1-4: agent approvals are reused on regenerate with an AI tail via the clean prior user floor', async () => {
    const skillComment = `<!-- ACU_SKILL_META_START\n${JSON.stringify({
      version: 1,
      skillName: 'skill-a',
      summary: 'A',
      triggers: ['a'],
      updatedAt: 1,
      updatedBy: 'manual',
    })}\nACU_SKILL_META_END -->`;
    const entry = (uid: number) => ({
      uid,
      comment: skillComment,
      content: `content-${uid}`,
      keys: [],
      secondaryKeys: [],
      constant: false,
      enabled: true,
      selective: false,
      order: 1,
      position: 0,
    });
    const completionCompat = {
      setTurnPromptInjection: vi.fn(),
      setTurnBlockedWorldbookKeys: vi.fn(),
      clearTurnInjections: vi.fn(),
    };
    const h = createHarness({
      chat: [{ name: 'User', is_user: true, mes: '打开山门' }],
      endedDebounceMs: 0,
      completionCompat,
    });
    vi.mocked(h.worldbook.getAgentControlMode).mockReturnValue('agent' as never);
    vi.mocked(h.host.getWorldbookEntries).mockResolvedValue([entry(1), entry(2)] as never);
    vi.mocked(h.worldbook.evaluateAgentDecision).mockResolvedValue({
      ok: true,
      greenlightGranted: true,
      selectedEntries: [
        { bookName: 'main_wb', entry: entry(1), displayLabel: 'A', matchedBy: 'agent_skill' },
      ],
    } as never);
    h.router.start();

    await h.router.handleGenerationAfterCommands('normal', {}, false);
    expect(h.worldbook.evaluateAgentDecision).toHaveBeenCalledTimes(1);
    expect(vi.mocked(h.worldbook.evaluateAgentDecision).mock.calls[0]?.[0]).toEqual(
      expect.objectContaining({ userInput: '打开山门' }),
    );

    // The previous turn's standalone-recall block got embedded into the user
    // floor, and the AI reply is now the tail. Regenerate with empty composer
    // must unwrap the clean prior user text and hit the approval reuse path.
    h.setChat([
      {
        name: 'User',
        is_user: true,
        mes: '以下是用户的本轮输入：\n<本轮用户输入>\n打开山门\n</本轮用户输入>\n\n以下编码是与本轮剧情相关的既定事实记忆的索引编码，按时间先后排列。\n<recall>AM0001</recall>',
      },
      { name: 'AI', is_user: false, mes: '山门缓缓打开，灵气扑面而来。' },
    ]);
    vi.mocked(h.worldbook.evaluateAgentDecision).mockClear();
    await h.router.handleGenerationAfterCommands('regenerate', {}, false);

    expect(h.worldbook.evaluateAgentDecision).not.toHaveBeenCalled();
    expect(completionCompat.setTurnBlockedWorldbookKeys).toHaveBeenLastCalledWith(
      new Set(['main_wb\u00002']),
    );
  });

  it('P1-4: reuse turns without any prior user floor never run an empty-input agent decision', async () => {
    const h = createHarness({
      chat: [{ name: 'AI', is_user: false, mes: '只有 AI 回复。' }],
      endedDebounceMs: 0,
    });
    vi.mocked(h.worldbook.getAgentControlMode).mockReturnValue('agent' as never);
    h.router.start();

    await h.router.handleGenerationAfterCommands('swipe', {}, false);

    expect(h.worldbook.evaluateAgentDecision).not.toHaveBeenCalled();
  });

  it('P1-5: optimizeContent receives the current chatId; handleChatChanged forwards to optimization + invalidates blocked texts', async () => {
    const invalidate = vi.fn();
    const h = createHarness({
      chat: AI_CHAT,
      endedDebounceMs: 0,
      optimizationEnabled: true,
      optimizationAutoApply: true,
      settingsMutator: autoFillSettingsMutator,
      completionCompat: {
        setTurnPromptInjection: vi.fn(),
        setTurnBlockedWorldbookKeys: vi.fn(),
        clearTurnInjections: vi.fn(),
        invalidateBlockedWorldbookEntryTexts: invalidate,
      },
    });
    const handleChatChanged = vi.fn();
    (h.optimization as unknown as { handleChatChanged: typeof handleChatChanged }).handleChatChanged = handleChatChanged;
    h.router.start();

    h.host.emitHostEvent(HOST_EVENT_NAMES.GENERATION_STARTED, 'normal');
    await h.router.handleGenerationEnded();
    expect(h.optimization.optimizeContent).toHaveBeenCalledWith(
      expect.objectContaining({ chatId: 'chat_001', messageId: '1' }),
    );

    await h.router.handleChatChanged('chat_999');
    expect(handleChatChanged).toHaveBeenCalledWith('chat_999');
    expect(invalidate).toHaveBeenCalled();
  });

  it('P1-6: background compression diffs against the pre-fill snapshot, touches only the chronicle column, and drops concurrent edits', async () => {
    const chronicleSheet = createEmptySheet({
      uid: 'sheet_chronicle',
      name: '纪要表',
      headers: [null, '编码索引', '纪要', '概要'],
      orderNo: 1,
    });
    chronicleSheet.updateConfig = {
      uiSentinel: -1,
      contextDepth: 5,
      updateFrequency: 1,
      batchSize: 1,
      skipFloors: 0,
    };
    chronicleSheet.content.push(
      ['r1', 'AM0001', '历史纪要一的完整正文内容很长很长', '概要一'],
      ['r2', 'AM0002', '历史纪要二的完整正文内容很长', '概要二'],
    );
    const outlineSheet = createEmptySheet({
      uid: 'sheet_outline_summary',
      name: '总体大纲',
      headers: [null, '编码索引', '纪要'],
      orderNo: 0,
    });
    outlineSheet.updateConfig = {
      uiSentinel: -1,
      contextDepth: 5,
      updateFrequency: 1,
      batchSize: 1,
      skipFloors: 0,
    };
    outlineSheet.content.push(['o1', 'AM0000', '大纲正文绝不能被压缩处理触碰']);
    const catalog: TableCatalog = {
      mate: {
        type: 'chatSheets',
        version: 1,
        updateConfigUiSentinel: -1,
        globalInjectionConfig: {
          readableEntryPlacement: { position: 'at_depth_as_system', depth: 2, order: 10000 },
          wrapperPlacement: { position: 'at_depth_as_system', depth: 2, order: 10000 },
        },
      },
      sheet_chronicle: chronicleSheet,
      sheet_outline_summary: outlineSheet,
    };
    const h = createHarness({
      chat: AI_CHAT,
      endedDebounceMs: 0,
      settingsMutator: autoFillSettingsMutator,
    });
    vi.mocked(h.table.getCatalog).mockReturnValue(catalog);
    vi.mocked(h.optimization.getTokenSavingsSettings).mockReturnValue({
      enabled: true,
      autoChronicle: true,
      concurrency: 1,
      compressionPreset: '',
      auditPreset: '',
    } as never);
    const compressRequests: Array<Record<string, unknown>> = [];
    vi.mocked(h.optimization.compressChronicleEntries).mockImplementation(async req => {
      compressRequests.push(req as unknown as Record<string, unknown>);
      // Concurrent edit landing while compression is in flight: r3 changes.
      chronicleSheet.content[3] = ['r3', 'AM0003', '并发编辑后的全新纪要正文', '概要三'];
      return {
        status: 'ok' as const,
        compressedCount: 2,
        auditedCount: 2,
        savedChars: 10,
        outputs: [
          { rowId: 'r2', compressedText: '纪要二（压缩）', auditPassed: true },
          { rowId: 'r3', compressedText: '纪要三（压缩）', auditPassed: true },
        ],
      };
    });
    // The fill mutates only r2 and appends r3 (r1 stays untouched history).
    vi.mocked(h.table.runFillBatch).mockImplementationOnce(async () => {
      chronicleSheet.content[2] = ['r2', 'AM0002', '填充后的纪要二完整正文更新', '概要二'];
      chronicleSheet.content.push(['r3', 'AM0003', '填充新增的纪要三完整正文', '概要三']);
      return { ok: true, epoch: 1, groupsProcessed: 1, results: [] };
    });
    h.router.start();

    h.host.emitHostEvent(HOST_EVENT_NAMES.GENERATION_STARTED, 'normal');
    await h.router.handleGenerationEnded();
    await vi.waitFor(() => {
      expect(h.optimization.compressChronicleEntries).toHaveBeenCalledTimes(1);
    });
    await flushMicrotasks(30);

    expect(compressRequests).toHaveLength(1);
    const req = compressRequests[0] as unknown as {
      entries: Array<{ rowId: string; text: string }>;
      changedFrom?: Array<{ rowId: string; text: string }>;
      currentTextByRowId?: Record<string, string>;
    };
    // Only changed/new rows, and only the 纪要 column text (never 概要 cells).
    expect(req.entries.map(e => e.rowId).sort()).toEqual(['r2', 'r3']);
    expect(req.entries.find(e => e.rowId === 'r2')?.text).toBe('填充后的纪要二完整正文更新');
    expect(req.entries.every(e => !e.text.includes('概要'))).toBe(true);
    // Pre-fill snapshot carried through as changedFrom + write-back guard map.
    expect(req.changedFrom?.map(e => e.rowId).sort()).toEqual(['r1', 'r2']);
    expect(req.changedFrom?.find(e => e.rowId === 'r2')?.text).toBe('历史纪要二的完整正文内容很长');
    expect(req.currentTextByRowId?.['r2']).toBe('填充后的纪要二完整正文更新');

    // Write-back: only r2 (r3 concurrently edited -> dropped), only the 纪要
    // column replaced, 概要 cell untouched, and the 纪要表 sheet (not 总体大纲).
    const batchCalls = vi.mocked(h.table.batchUpdateRows).mock.calls as unknown as Array<
      [string, Array<{ rowId: string; values: unknown[] }>, number?]
    >;
    expect(batchCalls).toHaveLength(1);
    expect(batchCalls[0]?.[0]).toBe('sheet_chronicle');
    const updates = batchCalls[0]?.[1] ?? [];
    expect(updates.map(u => u.rowId)).toEqual(['r2']);
    expect(updates[0]?.values[2]).toBe('纪要二（压缩）');
    expect(updates[0]?.values[3]).toBe('概要二');
  });

  it('P2-07: cancelling the ended debounce clears the injected timer handle', async () => {
    const h = createHarness({
      chat: AI_CHAT,
      endedDebounceMs: 500,
    });
    h.router.start();

    h.host.emitHostEvent(HOST_EVENT_NAMES.GENERATION_STARTED, 'normal');
    const endedPromise = h.router.handleGenerationEnded();
    await flushMicrotasks();
    // The debounce armed the injected (manual) timer.
    expect(h.timer.pendingCount()).toBe(1);

    // STOPPED cancels the pending ended wait: the timer handle must be cleared.
    h.host.emitHostEvent(HOST_EVENT_NAMES.GENERATION_STOPPED);
    expect(h.timer.pendingCount()).toBe(0);

    await endedPromise;
  });

  it('Strategy 2 (disguise OFF): defers #send_textarea writeback until AFTER Agent decision & warming complete', async () => {
    let textarea = '我要推门进去';
    const order: string[] = [];
    let resolveAgent!: () => void;
    const agentGate = new Promise<void>(resolve => {
      resolveAgent = resolve;
    });

    const completionCompat = {
      setTurnPromptInjection: vi.fn(),
      setTurnBlockedWorldbookKeys: vi.fn(async () => {
        order.push('warm_blocked_start');
        await Promise.resolve();
        order.push('warm_blocked_done');
      }),
      clearTurnInjections: vi.fn(),
    };

    const h = createHarness({
      chat: [{ name: 'AI', is_user: false, mes: '门后传来低语。' }],
      endedDebounceMs: 0,
      completionCompat,
      settingsMutator: snap => ({
        ...snap,
        globalMeta: {
          ...snap.globalMeta,
          plotEnabledGlobal: true,
        },
        profile: {
          ...snap.profile,
          sections: {
            ...snap.profile.sections,
            plotSettings: { enabled: true, pendingDisguiseEnabled: false },
          },
        },
      }),
    });
    h.host.getSendTextareaValue = vi.fn(() => textarea);
    h.host.setSendTextareaValue = vi.fn((val: string) => {
      order.push(`set_textarea:${val}`);
      textarea = val;
      return true;
    });
    vi.mocked(h.plot.runPlotProgression).mockImplementation(async () => {
      order.push('plot_done');
      return {
        status: 'ok',
        presetName: 'default',
        taskResults: [],
        mergedTags: {},
        finalInjectionText: '<plot>门后隐藏着机关</plot>',
        durationMs: 10,
      };
    });
    vi.mocked(h.worldbook.getAgentControlMode).mockReturnValue('agent' as never);
    vi.mocked(h.host.getWorldbookEntries).mockResolvedValue([] as never);
    vi.mocked(h.worldbook.evaluateAgentDecision).mockImplementation(async () => {
      order.push('agent_start');
      await agentGate;
      order.push('agent_done');
      return {
        ok: true,
        greenlightGranted: true,
        selectedEntries: [],
      } as never;
    });

    h.router.start();
    const params: Record<string, unknown> = {};
    const gacPromise = h.router.handleGenerationAfterCommands('normal', params, false);

    // Wait until plot finished and Agent is awaiting: `#send_textarea` MUST
    // still contain only the user's original short text (never polluted early!).
    await flushMicrotasks();
    expect(order).toEqual(['plot_done', 'agent_start']);
    expect(textarea).toBe('我要推门进去');
    expect(h.host.setSendTextareaValue).not.toHaveBeenCalled();

    // Release Agent: warming completes FIRST, and `#send_textarea` writeback is
    // the VERY LAST synchronous step right before returning to the host.
    resolveAgent();
    await gacPromise;
    expect(order).toEqual([
      'plot_done',
      'agent_start',
      'agent_done',
      'warm_blocked_start',
      'warm_blocked_done',
      'set_textarea:<plot>门后隐藏着机关</plot>',
    ]);
    expect(textarea).toBe('<plot>门后隐藏着机关</plot>');
    expect(params['prompt']).toBe('<plot>门后隐藏着机关</plot>');
  });

  it('Strategy 2 (disguise OFF): stopping generation during Agent never writes injected plot into #send_textarea', async () => {
    let textarea = '我要推门进去';
    let resolveAgent!: () => void;
    const agentGate = new Promise<void>(resolve => {
      resolveAgent = resolve;
    });

    const h = createHarness({
      chat: [{ name: 'AI', is_user: false, mes: '门后传来低语。' }],
      endedDebounceMs: 0,
      settingsMutator: snap => ({
        ...snap,
        globalMeta: {
          ...snap.globalMeta,
          plotEnabledGlobal: true,
        },
        profile: {
          ...snap.profile,
          sections: {
            ...snap.profile.sections,
            plotSettings: { enabled: true, pendingDisguiseEnabled: false },
          },
        },
      }),
    });
    h.host.getSendTextareaValue = vi.fn(() => textarea);
    h.host.setSendTextareaValue = vi.fn((val: string) => {
      textarea = val;
      return true;
    });
    vi.mocked(h.plot.runPlotProgression).mockResolvedValue({
      status: 'ok',
      presetName: 'default',
      taskResults: [],
      mergedTags: {},
      finalInjectionText: '<plot>不应残留进输入框</plot>',
      durationMs: 10,
    });
    vi.mocked(h.worldbook.getAgentControlMode).mockReturnValue('agent' as never);
    vi.mocked(h.worldbook.evaluateAgentDecision).mockImplementation(async () => {
      await agentGate;
      return { ok: true, greenlightGranted: true, selectedEntries: [] } as never;
    });

    h.router.start();
    const gacPromise = h.router.handleGenerationAfterCommands('normal', {}, false);
    await flushMicrotasks();

    // User clicks Stop while Agent is still running
    h.host.emitHostEvent(HOST_EVENT_NAMES.GENERATION_STOPPED);
    resolveAgent();
    await gacPromise;

    expect(h.host.setSendTextareaValue).not.toHaveBeenCalled();
    expect(textarea).toBe('我要推门进去');
  });
});

// ─── Wave 6-G regression tests (#47 vector dirty flush, #56 scoped
// MESSAGE_EDITED abort, #73 mobile `key || code`, sidecar skill meta) ────────

function buildChatWithLatestAiAt(latestAiIndex: number): ChatMessageRecord[] {
  const chat: ChatMessageRecord[] = [{ name: 'User', is_user: true, mes: '开始' }];
  for (let i = 1; i <= latestAiIndex; i += 1) {
    chat.push({ name: 'AI', is_user: false, mes: `第 ${i} 楼 AI 回复正文，长度足够触发自动填表。` });
  }
  return chat;
}

async function startInFlightFillHarness(latestAiIndex: number) {
  let releaseFill!: () => void;
  const fillGate = new Promise<void>(resolve => {
    releaseFill = resolve;
  });
  const h = createHarness({
    chat: buildChatWithLatestAiAt(latestAiIndex),
    endedDebounceMs: 0,
    settingsMutator: autoFillSettingsMutator,
  });
  vi.mocked(h.optimization.getTokenSavingsSettings).mockReturnValue({
    enabled: false,
    autoChronicle: false,
    concurrency: 1,
    compressionPreset: '',
    auditPreset: '',
  } as never);
  vi.mocked(h.table.runFillBatch).mockImplementationOnce(async () => {
    await fillGate;
    return { ok: true, epoch: 1, groupsProcessed: 1, results: [] };
  });
  h.router.start();
  h.host.emitHostEvent(HOST_EVENT_NAMES.GENERATION_STARTED, 'normal');
  const ended = h.router.handleGenerationEnded();
  await flushMicrotasks(30);
  expect(h.table.runFillBatch).toHaveBeenCalledTimes(1);
  const getFillSignal = (): AbortSignal | undefined => {
    const call = vi.mocked(h.table.runFillBatch).mock.calls[0] as unknown as
      | [{ readonly signal?: AbortSignal }]
      | undefined;
    return call?.[0]?.signal;
  };
  expect(getFillSignal()).toBeInstanceOf(AbortSignal);
  return { h, ended, releaseFill: () => releaseFill(), getFillSignal };
}

describe('HostEventRouter W6-G fixes', () => {
  it('#47: deleted/swiped floors flush the vector chronicle index after reload; edited floors do not', async () => {
    const h = createHarness({ vectorEnabled: true });
    h.router.start();

    await h.router.handleChatMutated('deleted');
    expect(h.table.loadChatSession).toHaveBeenCalledTimes(1);
    expect(h.vector.syncChronicleIndex).toHaveBeenCalledTimes(1);
    expect(h.vector.syncChronicleIndex).toHaveBeenCalledWith({
      chatId: 'chat_001',
      isolationKey: h.settings.getActiveIsolationCode(),
      catalog: expect.anything(),
    });

    await h.router.handleChatMutated('swiped');
    expect(h.vector.syncChronicleIndex).toHaveBeenCalledTimes(2);

    // 'edited' never triggers the deleted/swiped dirty flush.
    await h.router.handleChatMutated('edited');
    expect(h.vector.syncChronicleIndex).toHaveBeenCalledTimes(2);
  });

  it('#47: flush is skipped when vector mode is disabled or flight mode is active, and sync failures are caught', async () => {
    const disabled = createHarness({
      vectorEnabled: false,
      settingsMutator: snap => ({
        ...snap,
        globalMeta: { ...snap.globalMeta, summaryVectorIndexModeGlobal: false },
      }),
    });
    disabled.router.start();
    await disabled.router.handleChatMutated('deleted');
    expect(disabled.table.loadChatSession).toHaveBeenCalledTimes(1);
    expect(disabled.vector.syncChronicleIndex).not.toHaveBeenCalled();

    const flight = createHarness({ vectorEnabled: true });
    (flight.table as unknown as Record<string, unknown>)['getFlightModeState'] = () => ({ enabled: true });
    flight.router.start();
    await flight.router.handleChatMutated('deleted');
    expect(flight.vector.syncChronicleIndex).not.toHaveBeenCalled();

    const failing = createHarness({ vectorEnabled: true });
    vi.mocked(failing.vector.syncChronicleIndex).mockRejectedValueOnce(new Error('embedding down'));
    failing.router.start();
    await expect(failing.router.handleChatMutated('deleted')).resolves.toBeUndefined();
    await flushMicrotasks(10);
    expect(failing.vector.syncChronicleIndex).toHaveBeenCalledTimes(1);
  });

  it('#56: editing an unrelated older floor does not abort the in-flight fill, and the reload is deferred until it settles', async () => {
    const { h, ended, releaseFill, getFillSignal } = await startInFlightFillHarness(20);
    const epochBefore = h.epochGuard.current();

    h.host.emitHostEvent(HOST_EVENT_NAMES.MESSAGE_EDITED, 2);
    h.timer.advanceBy(150);
    await flushMicrotasks(20);

    // Old-floor edit: no abort signal, no epoch advance, no reload yet.
    expect(getFillSignal()?.aborted).toBe(false);
    expect(h.epochGuard.current()).toBe(epochBefore);
    expect(h.table.loadChatSession).not.toHaveBeenCalled();

    // The in-flight fill completes normally (post-fill worldbook sync intact).
    releaseFill();
    await ended;
    await flushMicrotasks(20);
    expect(h.worldbook.syncCatalogToWorldbook).toHaveBeenCalled();

    // The deferred edited reload now runs after the debounce window.
    h.timer.advanceBy(150);
    await flushMicrotasks(20);
    expect(h.table.loadChatSession).toHaveBeenCalledTimes(1);
    expect(h.epochGuard.current()).toBe(epochBefore + 1);
  });

  it('#56: editing the target/latest AI floor aborts the in-flight fill', async () => {
    const { h, ended, releaseFill, getFillSignal } = await startInFlightFillHarness(20);

    h.host.emitHostEvent(HOST_EVENT_NAMES.MESSAGE_EDITED, 20);
    h.timer.advanceBy(150);
    await flushMicrotasks(20);

    expect(getFillSignal()?.aborted).toBe(true);
    expect(h.table.loadChatSession).toHaveBeenCalledTimes(1);

    // Epoch advanced by the mutation: post-fill syncs are dropped as stale.
    // (The one sync so far came from the mutation reload's own worldbook
    // refresh; completing the aborted fill must not add a post-fill sync.)
    const syncCallsAfterAbort = vi.mocked(h.worldbook.syncCatalogToWorldbook).mock.calls.length;
    releaseFill();
    await ended;
    expect(vi.mocked(h.worldbook.syncCatalogToWorldbook).mock.calls.length).toBe(syncCallsAfterAbort);
  });

  it('#56: MESSAGE_EDITED without an index fails closed and aborts the in-flight fill', async () => {
    const { h, ended, releaseFill, getFillSignal } = await startInFlightFillHarness(20);

    h.host.emitHostEvent(HOST_EVENT_NAMES.MESSAGE_EDITED);
    h.timer.advanceBy(150);
    await flushMicrotasks(20);

    expect(getFillSignal()?.aborted).toBe(true);

    releaseFill();
    await ended;
  });

  it('#73: send intent is captured from `code` when `key` is empty (mobile keyboards)', async () => {
    const keydownHandlers: Array<(event: Event) => void> = [];
    const fakeDoc = {
      addEventListener: (type: string, fn: (event: Event) => void): void => {
        if (type === 'keydown') keydownHandlers.push(fn);
      },
      removeEventListener: (): void => undefined,
    };
    const h = createHarness({ getWindow: () => ({ document: fakeDoc }) });
    h.router.start();

    expect(keydownHandlers).toHaveLength(1);
    const handler = keydownHandlers[0];
    const dispatch = (init: Record<string, unknown>): void => {
      handler?.({ target: { id: 'send_textarea' }, ...init } as unknown as Event);
    };

    // Empty `key` + `code: 'Enter'` (mobile WebView) still marks send intent.
    dispatch({ key: '', code: 'Enter', shiftKey: false, isComposing: false, keyCode: 13 });
    expect(h.router.getGenerationState().lastUserSendAt).toBe(1_000_000);

    // A non-Enter code does not refresh the intent timestamp.
    h.advanceClock(10);
    dispatch({ key: '', code: 'KeyA', shiftKey: false, isComposing: false, keyCode: 65 });
    expect(h.router.getGenerationState().lastUserSendAt).toBe(1_000_000);

    // Legacy `key: 'Enter'` path keeps working.
    dispatch({ key: 'Enter', code: '', shiftKey: false, isComposing: false, keyCode: 13 });
    expect(h.router.getGenerationState().lastUserSendAt).toBe(1_000_010);

    // Numpad Enter via `code` works too.
    h.advanceClock(10);
    dispatch({ key: '', code: 'NumpadEnter', shiftKey: false, isComposing: false, keyCode: 13 });
    expect(h.router.getGenerationState().lastUserSendAt).toBe(1_000_020);
  });

  it('sidecar skill meta: getStoredSkillMeta entries are recognized as Agent-controlled in the blockedKeys scan', async () => {
    const skillComment = `<!-- ACU_SKILL_META_START\n${JSON.stringify({
      version: 1,
      skillName: 'skill-a',
      summary: 'A',
      triggers: ['a'],
      updatedAt: 1,
      updatedBy: 'manual',
    })}\nACU_SKILL_META_END -->`;
    const makeEntry = (uid: number, comment: string) => ({
      uid,
      comment,
      content: `content-${uid}`,
      keys: [],
      secondaryKeys: [],
      constant: false,
      enabled: true,
      selective: false,
      order: 1,
      position: 0,
    });
    const completionCompat = {
      setTurnPromptInjection: vi.fn(),
      setTurnBlockedWorldbookKeys: vi.fn(),
      clearTurnInjections: vi.fn(),
    };
    const h = createHarness({
      chat: [{ name: 'User', is_user: true, mes: '打开山门' }],
      endedDebounceMs: 0,
      completionCompat,
    });
    vi.mocked(h.worldbook.getAgentControlMode).mockReturnValue('agent' as never);
    // uid 1: legacy comment meta (selected). uid 2: clean comment, sidecar
    // meta only. uid 3: clean comment, no meta anywhere.
    vi.mocked(h.host.getWorldbookEntries).mockResolvedValue([
      makeEntry(1, skillComment),
      makeEntry(2, 'clean comment two'),
      makeEntry(3, 'clean comment three'),
    ] as never);
    const getStoredSkillMeta = vi.fn((bookName: string, uid: number | string) =>
      String(uid) === '2'
        ? { version: 1, skillName: 'sidecar-skill', summary: 'S', triggers: ['side'], updatedAt: 1, updatedBy: 'manual' }
        : null);
    (h.worldbook as unknown as Record<string, unknown>)['getStoredSkillMeta'] = getStoredSkillMeta;
    vi.mocked(h.worldbook.evaluateAgentDecision).mockResolvedValueOnce({
      ok: true,
      greenlightGranted: true,
      selectedEntries: [
        { bookName: 'main_wb', entry: makeEntry(1, skillComment), displayLabel: 'A', matchedBy: 'agent_skill' },
      ],
    } as never);
    h.router.start();

    await h.router.handleGenerationAfterCommands('normal', {}, false);

    expect(getStoredSkillMeta).toHaveBeenCalledWith('main_wb', 2);
    expect(completionCompat.setTurnBlockedWorldbookKeys).toHaveBeenCalledWith(
      new Set(['main_wb\u00002']),
    );
  });

  it('sidecar skill meta: sections.agentWorldbookSkillMetas entries are recognized in the blockedKeys scan', async () => {
    const skillComment = `<!-- ACU_SKILL_META_START\n${JSON.stringify({
      version: 1,
      skillName: 'skill-a',
      summary: 'A',
      triggers: ['a'],
      updatedAt: 1,
      updatedBy: 'manual',
    })}\nACU_SKILL_META_END -->`;
    const makeEntry = (uid: number, comment: string) => ({
      uid,
      comment,
      content: `content-${uid}`,
      keys: [],
      secondaryKeys: [],
      constant: false,
      enabled: true,
      selective: false,
      order: 1,
      position: 0,
    });
    const completionCompat = {
      setTurnPromptInjection: vi.fn(),
      setTurnBlockedWorldbookKeys: vi.fn(),
      clearTurnInjections: vi.fn(),
    };
    const h = createHarness({
      chat: [{ name: 'User', is_user: true, mes: '打开山门' }],
      endedDebounceMs: 0,
      completionCompat,
      settingsMutator: snap => ({
        ...snap,
        profile: {
          ...snap.profile,
          sections: {
            ...snap.profile.sections,
            agentWorldbookSkillMetas: {
              main_wb: {
                '2': {
                  version: 1,
                  skillName: 'sidecar-skill',
                  summary: 'S',
                  triggers: ['side'],
                  updatedAt: 1,
                  updatedBy: 'manual',
                },
              },
            },
          },
        },
      }),
    });
    vi.mocked(h.worldbook.getAgentControlMode).mockReturnValue('agent' as never);
    vi.mocked(h.host.getWorldbookEntries).mockResolvedValue([
      makeEntry(1, skillComment),
      makeEntry(2, 'clean comment two'),
      makeEntry(3, 'clean comment three'),
    ] as never);
    vi.mocked(h.worldbook.evaluateAgentDecision).mockResolvedValueOnce({
      ok: true,
      greenlightGranted: true,
      selectedEntries: [
        { bookName: 'main_wb', entry: makeEntry(1, skillComment), displayLabel: 'A', matchedBy: 'agent_skill' },
      ],
    } as never);
    h.router.start();

    await h.router.handleGenerationAfterCommands('normal', {}, false);

    expect(completionCompat.setTurnBlockedWorldbookKeys).toHaveBeenCalledWith(
      new Set(['main_wb\u00002']),
    );
  });
});

// ─── Wave 9-F regression tests (P0-13 / TB-01 / P0-12) ───────────────────────

describe('HostEventRouter Wave9-F fixes', () => {
  const MUTATED_AM0002 = '手动填表改写后的第二条纪要正文内容。';

  function mockCompressionOk(h: ReturnType<typeof createHarness>, rowId = 'AM0002'): void {
    vi.mocked(h.optimization.compressChronicleEntries).mockResolvedValue({
      status: 'ok',
      compressedCount: 1,
      auditedCount: 1,
      savedChars: 10,
      outputs: [{ rowId, compressedText: '压缩后的第二条纪要。', auditPassed: true }],
    });
  }

  it('P0-13: deleted sole-snap floor grafts a materialized snap onto the latest surviving AI floor before reload', async () => {
    const iso = createDefaultSettingsSnapshot().activeIsolationCode;
    const h = createHarness({
      chat: [
        { name: 'User', is_user: true, mes: '你好' },
        {
          name: 'AI',
          is_user: false,
          mes: '幸存楼层回复',
          udb_v3: {
            [iso]: {
              v: 3,
              kind: 'delta',
              seq: 5,
              createdAt: 1,
              source: 'auto_fill',
              delta: { sheets: [{ sheetKey: 'sheet_chars', upsertRows: [[2, '苏晴', '闭关']] }] },
            },
          },
        },
      ],
    });
    h.router.start();
    await h.router.handleChatMutated('deleted');

    const setCalls = vi.mocked(h.host.setChatMessages).mock.calls;
    expect(setCalls).toHaveLength(1);
    const messages = setCalls[0]?.[0] as readonly ChatMessageRecord[];
    const envelope = messages[1]?.['udb_v3'] as Record<string, Record<string, unknown>> | undefined;
    const frame = envelope?.[iso];
    expect(frame?.['kind']).toBe('snap');
    expect(frame?.['seq']).toBe(6);
    const compact = frame?.['catalog'] as { sheets: { sheetKey: string; rows: unknown[][] }[] } | undefined;
    const chars = compact?.sheets.find(s => s.sheetKey === 'sheet_chars');
    expect(chars?.rows.flat()).toContain('林风');

    // The graft must land before the reload so replay sees the snap.
    const graftOrder = vi.mocked(h.host.setChatMessages).mock.invocationCallOrder[0] ?? 0;
    const loadOrder = vi.mocked(h.table.loadChatSession).mock.invocationCallOrder[0] ?? 0;
    expect(graftOrder).toBeLessThan(loadOrder);
    expect(h.table.loadChatSession).toHaveBeenCalledTimes(1);

    const span = h.tracer.getRecentSpans().find(s => s.name === 'event.chat_mutated');
    expect(span?.meta?.['checkpointGrafted']).toBe(true);
    expect(span?.meta?.['checkpointGraftFloor']).toBe(1);
  });

  it('P0-13: intact surviving snap needs no graft on swipe', async () => {
    const iso = createDefaultSettingsSnapshot().activeIsolationCode;
    const snapFrame = {
      v: 3,
      kind: 'snap',
      seq: 3,
      createdAt: 1,
      source: 'auto_fill',
      catalog: {
        mate: { type: 'chatSheets', version: 1 },
        sheets: [{
          sheetKey: 'sheet_chars',
          uid: 'sheet_chars',
          name: '角色表',
          headers: [null, '姓名', '状态'],
          rows: [[1, '林风', '正常']],
        }],
      },
    };
    const h = createHarness({
      chat: [
        { name: 'User', is_user: true, mes: '你好' },
        { name: 'AI', is_user: false, mes: '快照楼层', udb_v3: { [iso]: snapFrame } },
        {
          name: 'AI',
          is_user: false,
          mes: '增量楼层',
          udb_v3: { [iso]: { v: 3, kind: 'delta', seq: 4, createdAt: 2, source: 'auto_fill', delta: { sheets: [] } } },
        },
      ],
    });
    h.router.start();
    await h.router.handleChatMutated('swiped');

    expect(h.host.setChatMessages).not.toHaveBeenCalled();
    expect(h.table.loadChatSession).toHaveBeenCalledTimes(1);
    const span = h.tracer.getRecentSpans().find(s => s.name === 'event.chat_mutated');
    expect(span?.meta?.['checkpointGrafted']).toBeUndefined();
  });

  it('P0-13: chats without v3 frames are left untouched on deletion', async () => {
    const h = createHarness({
      chat: [
        { name: 'User', is_user: true, mes: '你好' },
        { name: 'AI', is_user: false, mes: '普通回复没有表格帧。' },
      ],
    });
    h.router.start();
    await h.router.handleChatMutated('deleted');

    expect(h.host.setChatMessages).not.toHaveBeenCalled();
    expect(h.table.loadChatSession).toHaveBeenCalledTimes(1);
  });

  it('TB-01: manual fill end queues background chronicle compression for changed entries only', async () => {
    const catalog = createChronicleCatalog();
    const h = createHarness({
      catalog,
      tokenSavingsEnabled: true,
      tokenSavingsAutoChronicle: true,
      chat: [
        { name: 'User', is_user: true, mes: '继续推进剧情。' },
        { name: 'AI', is_user: false, mes: '林风踏入藏经阁，开始参悟剑意。' },
      ],
    });
    mockCompressionOk(h);
    h.router.start();
    expect(h.fillRunEndedListenerCount()).toBe(1);

    // Simulate a manual fill rewriting one chronicle entry, then fill-end.
    setChronicleText(catalog, 'AM0002', MUTATED_AM0002);
    h.emitFillRunEnded();
    await flushMicrotasks(30);

    expect(h.optimization.compressChronicleEntries).toHaveBeenCalledTimes(1);
    const req = vi.mocked(h.optimization.compressChronicleEntries).mock.calls[0]?.[0] as
      | { entries: readonly { rowId: string; text: string }[] }
      | undefined;
    expect(req?.entries).toEqual([{ rowId: 'AM0002', text: MUTATED_AM0002 }]);
    expect(h.table.batchUpdateRows).toHaveBeenCalledTimes(1);
    const batchArgs = (h.table.batchUpdateRows as ReturnType<typeof vi.fn>).mock.calls[0] as
      | readonly [string, readonly { rowId: string; values: readonly unknown[] }[], number | undefined]
      | undefined;
    expect(batchArgs?.[0]).toBe('sheet_chronicle');
    expect(batchArgs?.[1]).toEqual([{ rowId: 'AM0002', values: ['AM0002', '第二章', '压缩后的第二条纪要。'] }]);
  });

  it('TB-01: fill end without token-savings auto chronicle queues nothing', async () => {
    const catalog = createChronicleCatalog();
    const h = createHarness({
      catalog,
      chat: [
        { name: 'User', is_user: true, mes: '继续推进剧情。' },
        { name: 'AI', is_user: false, mes: '林风踏入藏经阁，开始参悟剑意。' },
      ],
    });
    mockCompressionOk(h);
    h.router.start();

    setChronicleText(catalog, 'AM0002', MUTATED_AM0002);
    h.emitFillRunEnded();
    await flushMicrotasks(30);

    expect(h.optimization.compressChronicleEntries).not.toHaveBeenCalled();
    expect(h.table.batchUpdateRows).not.toHaveBeenCalled();
  });

  it('TB-01: fill-end notification during auto-fill does not duplicate the runAutoFill compression', async () => {
    const catalog = createChronicleCatalog();
    let hRef: ReturnType<typeof createHarness> | null = null;
    const h = createHarness({
      catalog,
      tokenSavingsEnabled: true,
      tokenSavingsAutoChronicle: true,
      endedDebounceMs: 0,
      chat: AI_CHAT,
      settingsMutator: autoFillSettingsMutator,
    });
    hRef = h;
    mockCompressionOk(h);
    vi.mocked(h.table.runFillBatch).mockImplementationOnce(async () => {
      setChronicleText(catalog, 'AM0002', '自动填表写入的第二条纪要正文。');
      // The concrete domain fires fill-end listeners synchronously inside
      // runFillBatch; the router must defer to runAutoFill's own queueing.
      hRef?.emitFillRunEnded();
      return { ok: true, epoch: 1, groupsProcessed: 1, results: [] };
    });
    h.router.start();

    await h.router.handleGenerationEnded();
    await flushMicrotasks(30);

    expect(h.table.runFillBatch).toHaveBeenCalledTimes(1);
    expect(h.optimization.compressChronicleEntries).toHaveBeenCalledTimes(1);
  });

  it('TB-01: dispose unsubscribes the fill-end hook', async () => {
    const catalog = createChronicleCatalog();
    const h = createHarness({
      catalog,
      tokenSavingsEnabled: true,
      tokenSavingsAutoChronicle: true,
      chat: [
        { name: 'User', is_user: true, mes: '继续推进剧情。' },
        { name: 'AI', is_user: false, mes: '林风踏入藏经阁，开始参悟剑意。' },
      ],
    });
    mockCompressionOk(h);
    h.router.start();
    expect(h.fillRunEndedListenerCount()).toBe(1);

    h.router.dispose();
    expect(h.fillRunEndedListenerCount()).toBe(0);

    setChronicleText(catalog, 'AM0002', MUTATED_AM0002);
    h.emitFillRunEnded();
    await flushMicrotasks(30);
    expect(h.optimization.compressChronicleEntries).not.toHaveBeenCalled();
  });

  it('P0-12: row-locked chronicle entries are excluded before queueing', async () => {
    const catalog = createChronicleCatalog();
    const h = createHarness({
      catalog,
      tokenSavingsEnabled: true,
      tokenSavingsAutoChronicle: true,
      chat: [
        { name: 'User', is_user: true, mes: '继续推进剧情。' },
        { name: 'AI', is_user: false, mes: '林风踏入藏经阁，开始参悟剑意。' },
      ],
      settingsMutator: snap => ({
        ...snap,
        profile: {
          ...snap.profile,
          tableUpdateLocks: {
            [`chat_001::${snap.activeIsolationCode}`]: {
              sheet_chronicle: { v: 2, rowIds: ['AM0001'], colNames: [], cells: [] },
            },
          },
        },
      }),
    });
    mockCompressionOk(h);
    h.router.start();

    setChronicleText(catalog, 'AM0001', '被手动改写的第一条纪要正文（锁定行）。');
    setChronicleText(catalog, 'AM0002', MUTATED_AM0002);
    h.emitFillRunEnded();
    await flushMicrotasks(30);

    expect(h.optimization.compressChronicleEntries).toHaveBeenCalledTimes(1);
    const req = vi.mocked(h.optimization.compressChronicleEntries).mock.calls[0]?.[0] as
      | { entries: readonly { rowId: string; text: string }[] }
      | undefined;
    expect(req?.entries).toEqual([{ rowId: 'AM0002', text: MUTATED_AM0002 }]);
    const batchArgs = (h.table.batchUpdateRows as ReturnType<typeof vi.fn>).mock.calls[0] as
      | readonly [string, readonly { rowId: string; values: readonly unknown[] }[], number | undefined]
      | undefined;
    expect(batchArgs?.[1]?.map(u => u.rowId)).toEqual(['AM0002']);
  });

  it('P0-12: column-locked chronicle body column blocks compression entirely', async () => {
    const catalog = createChronicleCatalog();
    const h = createHarness({
      catalog,
      tokenSavingsEnabled: true,
      tokenSavingsAutoChronicle: true,
      chat: [
        { name: 'User', is_user: true, mes: '继续推进剧情。' },
        { name: 'AI', is_user: false, mes: '林风踏入藏经阁，开始参悟剑意。' },
      ],
      settingsMutator: snap => ({
        ...snap,
        profile: {
          ...snap.profile,
          tableUpdateLocks: {
            [`chat_001::${snap.activeIsolationCode}`]: {
              sheet_chronicle: { v: 2, rowIds: [], colNames: ['正文'], cells: [] },
            },
          },
        },
      }),
    });
    mockCompressionOk(h);
    h.router.start();

    setChronicleText(catalog, 'AM0002', MUTATED_AM0002);
    h.emitFillRunEnded();
    await flushMicrotasks(30);

    expect(h.optimization.compressChronicleEntries).not.toHaveBeenCalled();
    expect(h.table.batchUpdateRows).not.toHaveBeenCalled();
  });

  it('P0-12: a lock taken while compression is in flight blocks the write-back', async () => {
    const catalog = createChronicleCatalog();
    const h = createHarness({
      catalog,
      tokenSavingsEnabled: true,
      tokenSavingsAutoChronicle: true,
      chat: [
        { name: 'User', is_user: true, mes: '继续推进剧情。' },
        { name: 'AI', is_user: false, mes: '林风踏入藏经阁，开始参悟剑意。' },
      ],
    });
    vi.mocked(h.optimization.compressChronicleEntries).mockImplementationOnce(async () => {
      const snap = h.settings.getSnapshot() as unknown as {
        profile: {
          tableUpdateLocks: Record<string, Record<string, {
            v: 2;
            rowIds: string[];
            colNames: string[];
            cells: [string, string][];
          }>>;
        };
      };
      snap.profile.tableUpdateLocks[`chat_001::${h.settings.getActiveIsolationCode()}`] = {
        sheet_chronicle: { v: 2, rowIds: ['AM0002'], colNames: [], cells: [] },
      };
      return {
        status: 'ok' as const,
        compressedCount: 1,
        auditedCount: 1,
        savedChars: 10,
        outputs: [{ rowId: 'AM0002', compressedText: '不应写入的压缩文本。', auditPassed: true }],
      };
    });
    h.router.start();

    setChronicleText(catalog, 'AM0002', MUTATED_AM0002);
    h.emitFillRunEnded();
    await flushMicrotasks(30);

    expect(h.optimization.compressChronicleEntries).toHaveBeenCalledTimes(1);
    expect(h.table.batchUpdateRows).not.toHaveBeenCalled();
  });
});

// ─── Wave 11-E (TB-05..TB-08) optimization feedback / gate / manual loops ───

describe('HostEventRouter W11-E optimization remediation', () => {
  // Fresh literals (not AI_CHAT): earlier tests in this file mutate AI_CHAT floors.
  const freshChat = (): ChatMessageRecord[] => [
    { name: 'User', is_user: true, mes: 'Hi' },
    { name: 'AI', is_user: false, mes: '林风抵达青云山，准备闭关突破。' },
  ];

  function stubOptSettings(h: ReturnType<typeof createHarness>, overrides: Record<string, unknown>): void {
    vi.mocked(h.optimization.getOptimizationSettings).mockReturnValue({
      enabled: true,
      autoApply: true,
      parallelCount: 1,
      parallelMode: false,
      loopCount: 1,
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
      ...overrides,
    } as never);
  }

  it('TB-05 showDiff&&!seamless: invokes onOptimizationApplied and emits no completion toast', async () => {
    const onNotice = vi.fn();
    const onApplied = vi.fn();
    const h = createHarness({
      chat: freshChat(),
      endedDebounceMs: 0,
      onNotice,
      optimizationEnabled: true,
      optimizationAutoApply: true,
      settingsMutator: autoFillSettingsMutator,
    });
    h.router.setOptimizationAppliedHandler(onApplied);
    stubOptSettings(h, { showDiff: true, seamlessMode: false, autoApply: true });
    vi.mocked(h.optimization.optimizeContent).mockResolvedValue({
      status: 'ok', selectedContent: '优化后的正文内容足够长。', appliedCount: 3, candidates: [],
    } as never);
    h.router.start();
    h.host.emitHostEvent(HOST_EVENT_NAMES.GENERATION_STARTED, 'normal');
    await h.router.handleGenerationEnded();

    expect(onApplied).toHaveBeenCalledTimes(1);
    expect(onApplied).toHaveBeenCalledWith(expect.objectContaining({
      floorIndex: 1, showDiff: true, seamlessMode: false, improvementCount: 3,
    }));
    const noticeTexts = onNotice.mock.calls.map(c => String(c[1]));
    expect(noticeTexts).not.toContain('正文优化已完成，可在正文替换页查看对比。');
    expect(noticeTexts.some(t => t.startsWith('正文优化完成'))).toBe(false);
    expect(h.host.getChat()[1]?.mes).toBe('优化后的正文内容足够长。');
    h.router.dispose();
  });

  it('TB-05 showDiff&&seamless: success toast with muteable:false 查看对比 action opening the review', async () => {
    const onNotice = vi.fn();
    const onApplied = vi.fn();
    const h = createHarness({
      chat: freshChat(),
      endedDebounceMs: 0,
      onNotice,
      optimizationEnabled: true,
      optimizationAutoApply: true,
      settingsMutator: autoFillSettingsMutator,
    });
    h.router.setOptimizationAppliedHandler(onApplied);
    stubOptSettings(h, { showDiff: true, seamlessMode: true, autoApply: false });
    vi.mocked(h.optimization.optimizeContent).mockResolvedValue({
      status: 'ok', selectedContent: '优化后的正文内容。', appliedCount: 2, candidates: [],
    } as never);
    h.router.start();
    h.host.emitHostEvent(HOST_EVENT_NAMES.GENERATION_STARTED, 'normal');
    await h.router.handleGenerationEnded();

    const call = onNotice.mock.calls.find(c =>
      c[0] === 'success'
      && String(c[1]).includes('累计 2 处改进')
      && (c[3] as { action?: { label?: string } } | undefined)?.action?.label === '查看对比');
    expect(call).toBeTruthy();
    expect((call?.[3] as { muteable?: boolean }).muteable).toBe(false);
    const action = (call?.[3] as { action: { onClick: () => Promise<void> } }).action;
    await action.onClick();
    expect(onApplied).toHaveBeenCalledWith(expect.objectContaining({ openReview: true, seamlessMode: true }));
    h.router.dispose();
  });

  it('TB-05 !showDiff: clear completion success toast including improvement count', async () => {
    const onNotice = vi.fn();
    const h = createHarness({
      chat: freshChat(),
      endedDebounceMs: 0,
      onNotice,
      optimizationEnabled: true,
      optimizationAutoApply: true,
      settingsMutator: autoFillSettingsMutator,
    });
    stubOptSettings(h, { showDiff: false, seamlessMode: false, autoApply: true });
    vi.mocked(h.optimization.optimizeContent).mockResolvedValue({
      status: 'ok', selectedContent: '优化后的正文内容。', appliedCount: 4, candidates: [],
    } as never);
    h.router.start();
    h.host.emitHostEvent(HOST_EVENT_NAMES.GENERATION_STARTED, 'normal');
    await h.router.handleGenerationEnded();

    expect(onNotice).toHaveBeenCalledWith('success', '正文优化完成，累计 4 处改进。', '正文替换', expect.anything());
    h.router.dispose();
  });

  it('TB-06 gate failure: warning toast while replacement still proceeds', async () => {
    const onNotice = vi.fn();
    const h = createHarness({
      chat: freshChat(),
      endedDebounceMs: 0,
      onNotice,
      optimizationEnabled: true,
      optimizationAutoApply: true,
      settingsMutator: autoFillSettingsMutator,
    });
    stubOptSettings(h, { showDiff: false });
    vi.mocked(h.optimization.optimizeContent).mockResolvedValue({
      status: 'ok',
      selectedContent: '优化后的正文内容。',
      appliedCount: 1,
      candidates: [],
      gateOutcome: { shouldOptimize: true, reason: 'error: decision exploded', skipped: false, durationMs: 5 },
    } as never);
    h.router.start();
    h.host.emitHostEvent(HOST_EVENT_NAMES.GENERATION_STARTED, 'normal');
    await h.router.handleGenerationEnded();

    expect(onNotice).toHaveBeenCalledWith('warning', '决策判定失败（decision exploded），本楼照常替换', '正文替换');
    expect(h.host.getChat()[1]?.mes).toBe('优化后的正文内容。');
    h.router.dispose();
  });

  it('TB-06 gate quality skip: info toast, floor recorded processed, duplicate ENDED does not re-run', async () => {
    const onNotice = vi.fn();
    const h = createHarness({
      chat: freshChat(),
      endedDebounceMs: 0,
      onNotice,
      optimizationEnabled: true,
      optimizationAutoApply: true,
      settingsMutator: autoFillSettingsMutator,
    });
    stubOptSettings(h, { showDiff: false });
    vi.mocked(h.optimization.optimizeContent).mockResolvedValue({
      status: 'skipped_by_gate',
      selectedContent: null,
      candidates: [],
      gateOutcome: { shouldOptimize: false, reason: '不好（好=10.0%，阈值=50%）', skipped: false, durationMs: 5 },
    } as never);
    h.router.start();
    h.host.emitHostEvent(HOST_EVENT_NAMES.GENERATION_STARTED, 'normal');
    await h.router.handleGenerationEnded();

    expect(onNotice).toHaveBeenCalledWith('info', '替换前判定：本楼正文质量良好，无需替换。', '正文替换');
    expect(h.host.getChat()[1]?.mes).toBe('林风抵达青云山，准备闭关突破。');
    expect(h.optimization.optimizeContent).toHaveBeenCalledTimes(1);

    // Duplicate (paired) ENDED for the same unchanged floor: no re-judge.
    h.host.emitHostEvent(HOST_EVENT_NAMES.GENERATION_STARTED, 'normal');
    await h.router.handleGenerationEnded();
    expect(h.optimization.optimizeContent).toHaveBeenCalledTimes(1);
    h.router.dispose();
  });

  it('TB-07 manual: skipping loop 1 does not skip loop 2 (working content preserved)', async () => {
    const seen: Array<{ currentLoop?: number; totalLoops?: number }> = [];
    const handler = vi.fn(async (event: { currentLoop?: number; totalLoops?: number; runOptimization?: () => Promise<string | null> }) => {
      seen.push({ currentLoop: event.currentLoop, totalLoops: event.totalLoops });
      const ran = await event.runOptimization?.();
      if (event.currentLoop === 1) return 'skip' as const;
      return { action: 'apply' as const, content: ran ?? undefined };
    });
    const h = createHarness({
      chat: freshChat(),
      endedDebounceMs: 0,
      optimizationEnabled: true,
      optimizationAutoApply: false,
      onManualOptimizationReview: handler as never,
      settingsMutator: autoFillSettingsMutator,
    });
    stubOptSettings(h, { autoApply: false, seamlessMode: false, showDiff: true, loopCount: 2 });
    const onApplied = vi.fn();
    h.router.setOptimizationAppliedHandler(onApplied);
    vi.mocked(h.optimization.optimizeContent).mockImplementation((async (req: { content: string }) => ({
      status: 'ok', selectedContent: `${req.content}【优化】`, appliedCount: 1, candidates: [],
    })) as never);
    h.router.start();
    h.host.emitHostEvent(HOST_EVENT_NAMES.GENERATION_STARTED, 'normal');
    await h.router.handleGenerationEnded();

    // Manual write-back is flagged so the handler does not auto-present a
    // second read-only review on top of the per-loop confirm dialogs.
    expect(onApplied).toHaveBeenCalledWith(expect.objectContaining({ manualMode: true }));
    expect(seen).toEqual([
      { currentLoop: 1, totalLoops: 2 },
      { currentLoop: 2, totalLoops: 2 },
    ]);
    const reqs = vi.mocked(h.optimization.optimizeContent).mock.calls.map(c => c[0] as unknown as { content: string; loopCount?: number; manual?: boolean });
    expect(reqs).toHaveLength(2);
    expect(reqs[0]).toMatchObject({ content: '林风抵达青云山，准备闭关突破。', loopCount: 1, manual: true });
    // Loop 2 ran from the ORIGINAL working content (loop 1 was skipped).
    expect(reqs[1]?.content).toBe('林风抵达青云山，准备闭关突破。');
    expect(h.host.getChat()[1]?.mes).toBe('林风抵达青云山，准备闭关突破。【优化】');
    h.router.dispose();
  });

  it('TB-07 manual: applying loop 1 then skipping loop 2 writes back the confirmed loop-1 content', async () => {
    const handler = vi.fn(async (event: { currentLoop?: number; runOptimization?: () => Promise<string | null> }) => {
      const ran = await event.runOptimization?.();
      if (event.currentLoop === 1) return { action: 'apply' as const, content: ran ?? undefined };
      return 'skip' as const;
    });
    const h = createHarness({
      chat: freshChat(),
      endedDebounceMs: 0,
      optimizationEnabled: true,
      optimizationAutoApply: false,
      onManualOptimizationReview: handler as never,
      settingsMutator: autoFillSettingsMutator,
    });
    stubOptSettings(h, { autoApply: false, seamlessMode: false, showDiff: true, loopCount: 2 });
    vi.mocked(h.optimization.optimizeContent).mockImplementation((async (req: { content: string }) => ({
      status: 'ok', selectedContent: `${req.content}【优化】`, appliedCount: 1, candidates: [],
    })) as never);
    h.router.start();
    h.host.emitHostEvent(HOST_EVENT_NAMES.GENERATION_STARTED, 'normal');
    await h.router.handleGenerationEnded();

    expect(h.optimization.optimizeContent).toHaveBeenCalledTimes(2);
    // Exactly one【优化】suffix: loop-1 confirmed content, loop-2 run discarded.
    expect(h.host.getChat()[1]?.mes).toBe('林风抵达青云山，准备闭关突破。【优化】');
    h.router.dispose();
  });

  it('TB-07 manual: reoptimize decision re-runs the same loop', async () => {
    let calls = 0;
    const handler = vi.fn(async (event: { currentLoop?: number; runOptimization?: () => Promise<string | null> }) => {
      calls += 1;
      if (calls === 1) return 'reoptimize' as const;
      const ran = await event.runOptimization?.();
      return { action: 'apply' as const, content: ran ?? undefined };
    });
    const h = createHarness({
      chat: freshChat(),
      endedDebounceMs: 0,
      optimizationEnabled: true,
      optimizationAutoApply: false,
      onManualOptimizationReview: handler as never,
      settingsMutator: autoFillSettingsMutator,
    });
    stubOptSettings(h, { autoApply: false, seamlessMode: false, showDiff: true, loopCount: 1 });
    vi.mocked(h.optimization.optimizeContent).mockImplementation((async (req: { content: string }) => ({
      status: 'ok', selectedContent: `${req.content}【优化】`, appliedCount: 1, candidates: [],
    })) as never);
    h.router.start();
    h.host.emitHostEvent(HOST_EVENT_NAMES.GENERATION_STARTED, 'normal');
    await h.router.handleGenerationEnded();

    expect(handler).toHaveBeenCalledTimes(2);
    expect(h.host.getChat()[1]?.mes).toBe('林风抵达青云山，准备闭关突破。【优化】');
    h.router.dispose();
  });

  it('TB-08 router write-back persists extra original (and never overwrites an existing one)', async () => {
    const h = createHarness({
      chat: [
        { name: 'User', is_user: true, mes: 'Hi' },
        {
          name: 'AI', is_user: false, mes: '当前正文内容',
          extra: { _acu_original_content: '最初原文', keep: 'x' },
        },
      ],
      endedDebounceMs: 0,
      optimizationEnabled: true,
      optimizationAutoApply: true,
      settingsMutator: autoFillSettingsMutator,
    });
    stubOptSettings(h, { showDiff: false });
    vi.mocked(h.optimization.optimizeContent).mockResolvedValue({
      status: 'ok', selectedContent: '优化后的正文内容。', appliedCount: 1, candidates: [],
    } as never);
    h.router.start();
    h.host.emitHostEvent(HOST_EVENT_NAMES.GENERATION_STARTED, 'normal');
    await h.router.handleGenerationEnded();

    const written = h.host.getChat()[1];
    expect(written?.mes).toBe('优化后的正文内容。');
    expect(written?.extra).toMatchObject({
      _acu_original_content: '最初原文',
      keep: 'x',
    });
    expect(typeof written?.extra?.['_acu_last_optimized_at']).toBe('number');
    h.router.dispose();
  });
});
