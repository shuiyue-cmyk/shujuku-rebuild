/**
 * W12-A E2E wiring test (P0-01 / CT-01..CT-04): a real `createUdbAppRuntime()`
 * must share ONE `ContinuationHostGenerationBridge` between the real
 * `ContinuationDomainService` and the real `HostEventRouter`, and host
 * GENERATION_STARTED/ENDED/STOPPED events must drive continuation turns
 * (confirmed, user-stopped retry-ready, no-reply/empty failure) without
 * short-circuiting the post-generation auto-fill pipeline.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChatMessageRecord, HostEventListener, IHostGateway } from '../../../src/core/contracts';
import { createEmptySheet, type TableCatalog } from '../../../src/core/table-model';
import { HOST_EVENT_NAMES, type UdbAppRuntime } from '../../../src/app/contracts';
import { createUdbAppRuntime } from '../../../src/app/runtime/bootstrap-container';
import type {
  ContinuationBridgePendingTurn,
  ContinuationHostGenerationBridge,
  ContinuationTurnOutcomeEvent,
} from '../../../src/domain/continuation/host-generation-bridge';
import { waitForPendingTurnOutcome } from '../../../src/domain/continuation/host-generation-bridge';
import { CONTINUATION_SETTINGS_SECTION } from '../../../src/domain/continuation/continuation-domain';
import type { IAiGateway, ISettingsDomain, ITableDomain } from '../../../src/domain/contracts';
import type { IWorldbookDomain } from '../../../src/domain/m4-contracts';
import { createDefaultSettingsSnapshot } from '../../../src/domain/settings/defaults';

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

interface FakeHostCtx {
  readonly host: IHostGateway;
  readonly chat: ChatMessageRecord[];
  readonly deleteLastMessage: ReturnType<typeof vi.fn>;
  readonly triggerRegenerate: ReturnType<typeof vi.fn>;
  readonly triggerGenerate: ReturnType<typeof vi.fn>;
  emit(eventName: string, ...args: unknown[]): void;
}

function createFakeHost(initialChat: ChatMessageRecord[]): FakeHostCtx {
  const chat: ChatMessageRecord[] = [...initialChat];
  const listeners = new Map<string, Set<HostEventListener>>();
  const deleteLastMessage = vi.fn(async (): Promise<boolean> => true);
  const triggerRegenerate = vi.fn((): boolean => true);
  const triggerGenerate = vi.fn((): boolean => true);
  const host = {
    isHostReady: () => true,
    getChat: () => chat,
    getChatLength: () => chat.length,
    getChatId: () => 'chat-w12a',
    getCharacterId: () => 'char_1',
    getUserName: () => 'User',
    getPersonaDescription: () => '',
    getCurrentCharacter: () => null,
    getCharacterAvatar: () => 'hero.png',
    getExtensionSettings: () => null,
    saveSettingsDebounced: vi.fn(),
    saveChat: vi.fn(async (): Promise<boolean> => true),
    beginCoalescedSaveWindow: () => async (): Promise<void> => undefined,
    onPostChatSave: () => () => undefined,
    setChatMessages: vi.fn(async (): Promise<boolean> => true),
    deleteLastMessage,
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
      return (): void => {
        set?.delete(listener);
      };
    },
    emitHostEvent: (eventName: string, ...args: unknown[]): void => {
      const set = listeners.get(eventName);
      if (!set) return;
      for (const listener of Array.from(set)) {
        void (listener(...args) as Promise<void> | undefined);
      }
    },
    isWorldbookAvailable: () => true,
    listWorldbooks: vi.fn(async (): Promise<string[]> => ['BookA']),
    resolveRawWorldbookName: vi.fn(async (name: string): Promise<string> => name),
    getCharacterWorldbookBinding: vi.fn(async () => ({ primary: 'BookA', additional: [] })),
    getWorldbookEntries: vi.fn(async (): Promise<never[]> => []),
    setWorldbookEntries: vi.fn(async (): Promise<boolean> => true),
    createWorldbookEntries: vi.fn(async (): Promise<boolean> => true),
    deleteWorldbookEntries: vi.fn(async (): Promise<boolean> => true),
    setSendTextareaValue: vi.fn((): boolean => true),
    triggerSend: vi.fn((): boolean => true),
    triggerRegenerate,
    triggerGenerate,
    dispose: vi.fn(),
  } as unknown as IHostGateway;
  return {
    host,
    chat,
    deleteLastMessage,
    triggerRegenerate,
    triggerGenerate,
    emit: (eventName: string, ...args: unknown[]): void => {
      host.emitHostEvent(eventName, ...args);
    },
  };
}

function createFakeSettings(): ISettingsDomain {
  const base = createDefaultSettingsSnapshot();
  const snapshot = {
    ...base,
    profile: {
      ...base.profile,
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
        ...base.profile.sections,
        [CONTINUATION_SETTINGS_SECTION]: {
          loopTags: '',
          minGenerationTokens: 0,
          generationRetryLimit: 2,
          retryDelaySeconds: 0,
          autoNextStage: false,
          maxAutomaticStages: 0,
          loopDelaySeconds: 0,
        },
      },
    },
  };
  return {
    load: vi.fn(async () => snapshot),
    getSnapshot: () => snapshot,
    getActiveProfile: () => snapshot.profile,
    getActiveIsolationCode: () => snapshot.activeIsolationCode,
    withWrite: vi.fn(async (cb: () => Promise<void> | void): Promise<void> => {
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

function createFakeTable(catalog: TableCatalog): {
  readonly domain: ITableDomain;
  readonly runFillBatch: ReturnType<typeof vi.fn>;
} {
  const runFillBatch = vi.fn(async () => ({ ok: true, epoch: 1, groupsProcessed: 1, results: [] }));
  const state = () => ({
    chatId: 'chat-w12a',
    isolationKey: '',
    epoch: 1,
    ready: true,
    origin: 'udb_v3',
    catalog,
    lastFrameMessageIndex: null,
    warnings: [],
  });
  const domain = {
    getSessionState: state,
    loadChatSession: vi.fn(async () => state()),
    getCatalog: () => catalog,
    isSqlReadReady: () => true,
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
    runFillBatch,
    batchUpdateRows: vi.fn(async () => true),
    dispose: vi.fn(),
  } as unknown as ITableDomain;
  return { domain, runFillBatch };
}

function createFakeWorldbook(): IWorldbookDomain {
  return {
    resolveTargetBooks: vi.fn(async () => []),
    collectWorldbookContext: vi.fn(async () => ({ entries: [], formattedText: '' })),
    syncCatalogToWorldbook: vi.fn(async () => ({ ok: true, targetBook: 'BookA', created: 1, updated: 0, deleted: 0 })),
    deleteAllGeneratedEntries: vi.fn(async () => 0),
    getAgentControlMode: vi.fn(() => 'disabled' as const),
    setAgentControlMode: vi.fn(),
    resolveInjectionTarget: vi.fn(async (rawTarget?: string) =>
      (rawTarget && rawTarget !== 'character' ? rawTarget : 'BookA')),
    saveSkillMeta: vi.fn(async () => true),
    skillifyEntries: vi.fn(async () => ({ updated: 0, failed: 0, errors: [] })),
    evaluateAgentDecision: vi.fn(),
    dispose: vi.fn(),
  } as unknown as IWorldbookDomain;
}

function createFakeAi(): IAiGateway {
  return {
    complete: vi.fn(async () => ({ content: '{}', model: 'mock', protocol: 'openai' as const, durationMs: 1, logId: 'log-1' })),
    testConnection: vi.fn(),
    fetchOpencodeGoUsage: vi.fn(),
    getCallLogs: () => [],
    clearCallLogs: () => undefined,
    dispose: () => undefined,
  } as unknown as IAiGateway;
}

type ContinuationDomainInternals = {
  getHostGenerationBridge(): ContinuationHostGenerationBridge | undefined;
  createHostGenerationTurnExecutor(sessionId: string): (
    instruction: string,
    signal: AbortSignal,
  ) => Promise<{ ok: boolean; error?: string; nonRetryable?: boolean }>;
  createSession(options: { chatId?: string | null }): { sessionId: string };
};

describe('W12-A continuation bridge wiring (P0-01/CT-01..CT-04)', () => {
  const runtimes: UdbAppRuntime[] = [];

  afterEach(async (): Promise<void> => {
    while (runtimes.length > 0) {
      await runtimes.pop()?.dispose();
    }
    vi.unstubAllGlobals();
  });

  async function buildRuntime(initialChat: ChatMessageRecord[], fetchFn?: typeof fetch): Promise<{
    readonly runtime: UdbAppRuntime;
    readonly hostCtx: FakeHostCtx;
    readonly runFillBatch: ReturnType<typeof vi.fn>;
  }> {
    const hostCtx = createFakeHost(initialChat);
    const table = createFakeTable(createSampleCatalog());
    const runtime = createUdbAppRuntime({
      getWindow: (): Record<string, unknown> => ({}),
      mountGlobalApi: false,
      endedDebounceMs: 1,
      materializationRetryDelayMs: 1,
      ...(fetchFn ? { fetchFn } : {}),
      overrides: {
        host: hostCtx.host,
        settings: createFakeSettings(),
        table: table.domain,
        worldbook: createFakeWorldbook(),
        ai: createFakeAi(),
      },
    });
    runtimes.push(runtime);
    await runtime.start();
    return { runtime, hostCtx, runFillBatch: table.runFillBatch };
  }

  function bridgeOf(runtime: UdbAppRuntime): NonNullable<UdbAppRuntime['services']['continuationBridge']> {
    const bridge = runtime.services.continuationBridge;
    expect(bridge).toBeDefined();
    if (!bridge) throw new Error('runtime must expose the shared continuation bridge');
    return bridge;
  }

  it('shares ONE bridge instance across ContinuationDomainService, HostEventRouter and services', async (): Promise<void> => {
    const { runtime } = await buildRuntime([{ name: 'User', is_user: true, mes: 'Hello' }]);
    const bridge = bridgeOf(runtime);
    const domain = runtime.services.continuation as unknown as ContinuationDomainInternals;
    expect(domain.getHostGenerationBridge()).toBe(bridge);
    const routerBridge = (runtime.services.eventRouter as unknown as { continuationBridge?: unknown }).continuationBridge;
    expect(routerBridge).toBe(bridge);
  });

  it('GENERATION_ENDED through the domain executor confirms and auto-fill still runs (CT-03)', async (): Promise<void> => {
    const { runtime, hostCtx, runFillBatch } = await buildRuntime([
      { name: 'User', is_user: true, mes: 'Hello' },
      { name: 'AI', is_user: false, mes: '上一轮正文已经确认完成，继续推进剧情。' },
    ]);
    const bridge = bridgeOf(runtime);
    const outcomes: ContinuationTurnOutcomeEvent[] = [];
    bridge.subscribeTurnOutcome((event) => outcomes.push(event));

    const domain = runtime.services.continuation as unknown as ContinuationDomainInternals;
    const session = domain.createSession({ chatId: 'chat-w12a' });
    const executor = domain.createHostGenerationTurnExecutor(session.sessionId);
    const execPromise = executor('续写后续剧情', new AbortController().signal);
    expect(bridge.hasLiveClaim('chat-w12a')).toBe(true);

    hostCtx.chat.push({ name: 'User', is_user: true, mes: '续写后续剧情' });
    hostCtx.chat.push({ name: 'AI', is_user: false, mes: '林风抵达青云山，准备闭关突破，剧情继续推进下去。' });
    hostCtx.emit(HOST_EVENT_NAMES.GENERATION_STARTED, 'normal');
    hostCtx.emit(HOST_EVENT_NAMES.GENERATION_ENDED, { type: 'normal' });

    const result = await execPromise;
    expect(result.ok).toBe(true);
    expect(outcomes.some((e) => e.action === 'confirmed')).toBe(true);
    // CT-03: claiming the continuation floor must not short-circuit auto-fill.
    await vi.waitFor((): void => {
      expect(runFillBatch).toHaveBeenCalledTimes(1);
    });
  });

  it('GENERATION_STOPPED leaves the turn retry-ready without burning retries (CT-02)', async (): Promise<void> => {
    const { runtime, hostCtx } = await buildRuntime([
      { name: 'User', is_user: true, mes: 'Hello' },
      { name: 'AI', is_user: false, mes: '上一轮正文。' },
    ]);
    const bridge = bridgeOf(runtime);
    const outcomes: ContinuationTurnOutcomeEvent[] = [];
    bridge.subscribeTurnOutcome((event) => outcomes.push(event));
    const turn: ContinuationBridgePendingTurn = {
      chatId: 'chat-w12a',
      sessionId: 's-w12a',
      stageIndex: 0,
      turnIndex: 0,
      attemptId: 'attempt-stop',
      loopTags: '',
      minGenerationTokens: 0,
      retryDelaySeconds: 0,
      generationRetryLimit: 2,
      retryCount: 0,
      autoNextStage: false,
      maxAutomaticStages: 0,
      loopDelaySeconds: 0,
    };
    bridge.armPendingTurn(turn);
    const waiting = waitForPendingTurnOutcome(bridge, turn);
    hostCtx.emit(HOST_EVENT_NAMES.GENERATION_STARTED, 'normal');
    hostCtx.emit(HOST_EVENT_NAMES.GENERATION_STOPPED);

    const waitResult = await waiting;
    expect(waitResult.ok).toBe(false);
    expect(waitResult.stoppedByUser).toBe(true);
    expect(waitResult.nonRetryable).toBeUndefined();
    const retryReady = outcomes.find((e) => e.action === 'retry_ready');
    expect(retryReady).toBeDefined();
    if (retryReady?.action === 'retry_ready') {
      expect(retryReady.stoppedByUser).toBe(true);
      expect(retryReady.turn.retryCount).toBe(0);
    }
    expect(outcomes.some((e) => e.action === 'exhausted')).toBe(false);
    expect(bridge.claimsGenerationEnded({ chatId: 'chat-w12a' })).toBe(false);
  });

  it('no_reply generation (no new AI floor) retries via generate without deleting the previous floor (CT-01)', async (): Promise<void> => {
    const { runtime, hostCtx } = await buildRuntime([
      { name: 'User', is_user: true, mes: 'Hello' },
      { name: 'AI', is_user: false, mes: '上一轮正文，林风登上青云山。' },
    ]);
    const bridge = bridgeOf(runtime);
    const turn: ContinuationBridgePendingTurn = {
      chatId: 'chat-w12a',
      sessionId: 's-w12a',
      stageIndex: 0,
      turnIndex: 0,
      attemptId: 'attempt-noreply',
      loopTags: '',
      minGenerationTokens: 0,
      retryDelaySeconds: 0,
      generationRetryLimit: 1,
      retryCount: 0,
      autoNextStage: false,
      maxAutomaticStages: 0,
      loopDelaySeconds: 0,
      instruction: '续写后续剧情',
    };
    bridge.armPendingTurn(turn);
    const waiting = waitForPendingTurnOutcome(bridge, turn);
    // Host generation fails: only the instruction floor materializes.
    hostCtx.chat.push({ name: 'User', is_user: true, mes: '续写后续剧情' });
    hostCtx.emit(HOST_EVENT_NAMES.GENERATION_STARTED, 'normal');
    hostCtx.emit(HOST_EVENT_NAMES.GENERATION_ENDED, { type: 'normal' });

    await vi.waitFor((): void => {
      expect(hostCtx.triggerGenerate).toHaveBeenCalledTimes(1);
    });
    expect(hostCtx.deleteLastMessage).not.toHaveBeenCalled();
    expect(hostCtx.triggerRegenerate).not.toHaveBeenCalled();
    // Previous AI floor must be untouched (never mistaken for this turn).
    expect(hostCtx.chat.some((m) => typeof m.mes === 'string' && m.mes.includes('上一轮正文'))).toBe(true);

    // The generate retry now produces a real new AI floor: turn confirms.
    hostCtx.chat.push({ name: 'AI', is_user: false, mes: '林风走进闭关洞府，开始冲击境界。' });
    hostCtx.emit(HOST_EVENT_NAMES.GENERATION_STARTED, 'normal');
    hostCtx.emit(HOST_EVENT_NAMES.GENERATION_ENDED, { type: 'normal' });
    const waitResult = await waiting;
    expect(waitResult.ok).toBe(true);
  });

  it('whitespace-only new AI floor is rejected even with no loopTags/minTokens gates (CT-01)', async (): Promise<void> => {
    const { runtime, hostCtx } = await buildRuntime([
      { name: 'User', is_user: true, mes: 'Hello' },
      { name: 'AI', is_user: false, mes: '上一轮正文。' },
    ]);
    const bridge = bridgeOf(runtime);
    const turn: ContinuationBridgePendingTurn = {
      chatId: 'chat-w12a',
      sessionId: 's-w12a',
      stageIndex: 0,
      turnIndex: 0,
      attemptId: 'attempt-empty',
      loopTags: '',
      minGenerationTokens: 0,
      retryDelaySeconds: 0,
      generationRetryLimit: 1,
      retryCount: 0,
      autoNextStage: false,
      maxAutomaticStages: 0,
      loopDelaySeconds: 0,
    };
    bridge.armPendingTurn(turn);
    hostCtx.chat.push({ name: 'User', is_user: true, mes: '续写后续剧情' });
    hostCtx.chat.push({ name: 'AI', is_user: false, mes: '   ' });
    hostCtx.emit(HOST_EVENT_NAMES.GENERATION_STARTED, 'normal');
    hostCtx.emit(HOST_EVENT_NAMES.GENERATION_ENDED, { type: 'normal' });

    await vi.waitFor((): void => {
      expect(hostCtx.deleteLastMessage).toHaveBeenCalledTimes(1);
      expect(hostCtx.triggerRegenerate).toHaveBeenCalledTimes(1);
    });
    expect(bridge.claimsGenerationEnded({ chatId: 'chat-w12a' })).toBe(true);
  });

  it('forwards AbortSignal into the webResearch provider fetch (CT-05)', async (): Promise<void> => {
    let seenSignal: AbortSignal | undefined;
    const fetchFn = vi.fn<typeof fetch>(async (_input: RequestInfo | URL, init?: RequestInit) => {
      seenSignal = init?.signal ?? undefined;
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(new DOMException('Aborted', 'AbortError'));
        }, { once: true });
      });
    });
    const { runtime } = await buildRuntime([], fetchFn);
    const holder = runtime.services.continuation as unknown as {
      runner: { webResearchProvider?: (query: string, signal?: AbortSignal) => Promise<string> };
    };
    const provider = holder.runner.webResearchProvider;
    expect(provider).toBeDefined();
    if (!provider) throw new Error('bootstrap must wire a webResearchProvider');
    const controller = new AbortController();
    const pending = provider('测试查询', controller.signal);
    await vi.waitFor((): void => {
      expect(seenSignal).toBeDefined();
    });
    controller.abort();
    await expect(pending).rejects.toThrow();
    expect(fetchFn).toHaveBeenCalled();
  });
});
