// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  countAiFloors,
  countAiModelOutputFloors,
  isAiFloor,
  isAiModelOutputFloor,
  isDataBearingMessage,
} from '@core/ai-floor';
import { EpochGuard } from '@core/concurrency';
import { NOOP_LOGGER, type HostEventListener, type HostEventSubscribeOptions, type IHostGateway } from '@core/contracts';
import type { TableCatalog } from '@core/table-model';
import type { ISettingsDomain, ITableDomain } from '@domain/contracts';
import type { IPlotDomain, IRecallDomain, IWorldbookDomain } from '@domain/m4-contracts';
import type { IContinuationDomain, IOptimizationDomain, IVectorDomain } from '@domain/m5-contracts';
import { evaluateAutoFillEligibility } from '@domain/table/fill-planner';
import { TauriTavernHostGateway } from '@infra/host/host-gateway';
import {
  COMPLETION_COMPAT_EVENT_NAMES,
  COMPLETION_INTERCEPTOR_NAME,
  CompletionCompatController,
} from '@app/runtime/completion-compat';
import { HostEventRouter } from '@app/runtime/host-event-router';
import type { IPerformanceTracer } from '@app/contracts';
import {
  REQUIRED_TAURITAVERN_VERSION,
  TT_MOBILE_SURFACE,
  TT_MOBILE_SURFACE_ATTR,
  UiSurfaceRegistry,
  applyTtMobileSurface,
  awaitTauriReady,
  compareVersions,
  getTauriReadyState,
  isTauriVersionOutdated,
  notifyTauriVersionIfOutdated,
  parseVersionParts,
  readPanelRuntimeSnapshot,
  readTauriVersion,
  waitForHostReady,
} from '@ui-bridge';

function createMinimalCatalog(): TableCatalog {
  return {
    mate: {
      type: 'chatSheets',
      version: 1,
      updateConfigUiSentinel: -1,
      globalInjectionConfig: {
        readableEntryPlacement: { position: 'before_character_definition', depth: 2, order: 99981 },
        wrapperPlacement: { position: 'before_character_definition', depth: 2, order: 99980 },
      },
    },
    sheet_0: {
      uid: 'sheet_0',
      name: 'Status',
      content: [['row_id', 'val']],
      sourceData: {
        note: '',
        initNode: '',
        deleteNode: '',
        updateNode: '',
        insertNode: '',
        ddl: 'CREATE TABLE status (row_id INTEGER PRIMARY KEY, val TEXT)',
      },
      updateConfig: {
        uiSentinel: -1,
        contextDepth: -1,
        updateFrequency: -1,
        batchSize: -1,
        skipFloors: -1,
      },
      exportConfig: {
        enabled: false,
        splitByRow: false,
        entryName: '',
        entryType: '',
        keywords: '',
        preventRecursion: false,
        injectionTemplate: '',
        extraIndexEnabled: false,
        extraIndexEntryName: '',
        extraIndexColumns: [],
        extraIndexColumnModes: {},
        extraIndexInjectionTemplate: '',
        entryPlacement: { position: 'at_depth_as_system', depth: 2, order: 100 },
        extraIndexPlacement: { position: 'at_depth_as_system', depth: 2, order: 100 },
        fixedEntryPlacement: { position: 'at_depth_as_system', depth: 2, order: 100 },
        fixedIndexPlacement: { position: 'at_depth_as_system', depth: 2, order: 100 },
      },
      orderNo: 0,
    },
  };
}

function createReadyStContext(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    chat: [],
    chatId: 'tt-test-chat',
    eventSource: {
      on: vi.fn(),
      makeFirst: vi.fn(),
      makeLast: vi.fn(),
      removeListener: vi.fn(),
      emit: vi.fn(),
    },
    eventTypes: {
      CHAT_CHANGED: 'chat_id_changed',
      MAIN_API_CHANGED: 'apiChanged',
      GENERATION_AFTER_COMMANDS: 'gac',
      CHAT_COMPLETION_SETTINGS_READY: 'ccsr',
      GENERATE_AFTER_DATA: 'gad',
      WORLDINFO_ENTRIES_LOADED: 'worldbooksLoaded',
    },
    saveSettingsDebounced: vi.fn(),
    ...overrides,
  };
}

function createStubTracer(): IPerformanceTracer {
  return {
    startSpan: (name, _meta, runId = 'run-1') => ({
      id: `span-${name}`,
      runId,
      end: () => ({ id: `span-${name}`, runId, name, startedAt: 0, endedAt: 0, durationMs: 0 }),
    }),
    getRecentSpans: () => [],
    getRun: () => [],
    clearSpans: () => {},
  };
}

describe('TauriTavern 2.3/2.4/2.5 compatibility suite', () => {
  afterEach(() => {
    document.body.innerHTML = '';
    delete (globalThis as Record<string, unknown>)[COMPLETION_INTERCEPTOR_NAME];
    vi.restoreAllMocks();
  });

  // 1. Canonical AI floor classification
  describe('Gap 1: core/ai-floor classification & TT 2.3+ tool/agentResume handling', () => {
    const unhiddenToolFloor = { role: 'tool', is_system: false, is_user: false, mes: 'tool output' };
    const systemToolFloor = { role: 'tool', is_system: true, is_user: false, mes: 'tool hidden' };
    const narratorFloor = { is_user: false, is_system: false, extra: { type: 'narrator' }, mes: 'narration' };
    const hiddenAiFloor = { is_user: false, is_system: true, mes: 'hidden ai' };
    const normalAiFloor = { is_user: false, is_system: false, mes: 'hello from ai' };
    const userFloor = { is_user: true, is_system: false, mes: 'hello from user' };

    it('classifies TT 2.3+ unhidden tool, hidden tool, narrator, hidden AI, AI, and user floors', () => {
      expect(isAiFloor(unhiddenToolFloor)).toBe(false);
      expect(isAiFloor(systemToolFloor)).toBe(false);
      expect(isAiFloor(narratorFloor)).toBe(true);
      expect(isAiFloor(hiddenAiFloor)).toBe(false);
      expect(isAiFloor(normalAiFloor)).toBe(true);
      expect(isAiFloor(userFloor)).toBe(false);
      expect(isAiFloor(null)).toBe(false);
      expect(isAiFloor(undefined)).toBe(false);
      expect(isAiFloor('string')).toBe(false);
      expect(isAiFloor([])).toBe(false);

      expect(isAiModelOutputFloor(unhiddenToolFloor)).toBe(false);
      expect(isAiModelOutputFloor(systemToolFloor)).toBe(false);
      expect(isAiModelOutputFloor(narratorFloor)).toBe(false);
      expect(isAiModelOutputFloor(hiddenAiFloor)).toBe(false);
      expect(isAiModelOutputFloor(normalAiFloor)).toBe(true);
      expect(isAiModelOutputFloor(userFloor)).toBe(false);

      expect(isDataBearingMessage(unhiddenToolFloor)).toBe(true);
      expect(isDataBearingMessage(systemToolFloor)).toBe(true);
      expect(isDataBearingMessage(narratorFloor)).toBe(true);
      expect(isDataBearingMessage(hiddenAiFloor)).toBe(true);
      expect(isDataBearingMessage(normalAiFloor)).toBe(true);
      expect(isDataBearingMessage(userFloor)).toBe(false);
      expect(isDataBearingMessage(null)).toBe(false);

      const chat = [
        userFloor,
        unhiddenToolFloor,
        systemToolFloor,
        narratorFloor,
        hiddenAiFloor,
        normalAiFloor,
      ];
      expect(countAiFloors(chat)).toBe(2);
      expect(countAiModelOutputFloors(chat)).toBe(1);
      expect(countAiFloors(null)).toBe(0);
      expect(countAiModelOutputFloors(undefined)).toBe(0);
    });

    it('rejects unhidden tool floor in fill-planner evaluateAutoFillEligibility', () => {
      const decision = evaluateAutoFillEligibility({
        enabled: true,
        latestMessage: unhiddenToolFloor,
        latestFloorIndex: 5,
        lastFilledFloorIndex: 0,
        recentMessageChars: 500,
        settings: {
          enabled: true,
          updateFrequency: 1,
          floorThreshold: 0,
          tokenThreshold: 0,
          minResponseLength: 0,
          skipFloors: 0,
          batchSize: 1,
        },
        catalog: createMinimalCatalog(),
      });
      expect(decision.shouldFill).toBe(false);
      expect(decision.reason).toBe('non_ai_message');
    });

    it('treats TT 2.3+ { agentResume: true } generation events as valid non-quiet AI generations in HostEventRouter', async () => {
      const listeners = new Map<string, Set<HostEventListener>>();
      const chat = [
        { is_user: true, is_system: false, mes: 'go' },
        { is_user: false, is_system: false, mes: 'resumed ai response with enough content' },
      ];
      const runFillBatch = vi.fn(async () => ({ ok: true, epoch: 0, groupsProcessed: 1 }));
      const catalog = createMinimalCatalog();

      const host = {
        isHostReady: () => true,
        getChat: () => chat,
        getChatLength: () => chat.length,
        getChatId: () => 'chat-resume',
        getCharacterId: () => 'c1',
        getUserName: () => 'U',
        getPersonaDescription: () => '',
        getCurrentCharacter: () => null,
        getExtensionSettings: () => null,
        saveSettingsDebounced: () => {},
        saveChat: async () => true,
        beginCoalescedSaveWindow: () => async () => {},
        onPostChatSave: () => () => {},
        setChatMessages: async () => true,
        deleteLastMessage: async () => true,
        stopGeneration: () => {},
        getRequestHeaders: () => ({}),
        onHostEvent: (name: string, listener: HostEventListener) => {
          const set = listeners.get(name) ?? new Set<HostEventListener>();
          set.add(listener);
          listeners.set(name, set);
          return () => set.delete(listener);
        },
        emitHostEvent: (name: string, ...args: unknown[]) => {
          for (const fn of [...(listeners.get(name) ?? [])]) fn(...args);
        },
        isWorldbookAvailable: () => false,
        listWorldbooks: async () => [],
        resolveRawWorldbookName: async () => null,
        getCharacterWorldbookBinding: async () => ({ primary: null, additional: [] }),
        getWorldbookEntries: async () => [],
        setWorldbookEntries: async () => false,
        createWorldbookEntries: async () => false,
        deleteWorldbookEntries: async () => false,
        dispose: () => {},
      } satisfies IHostGateway;

      const table = {
        getSessionState: () => ({
          chatId: 'chat-resume',
          isolationKey: '',
          epoch: 0,
          ready: true,
          origin: 'udb_v3' as const,
          catalog,
          lastFrameMessageIndex: 0,
          warnings: [],
        }),
        isSqlReadReady: () => true,
        loadChatSession: async () => {
          throw new Error('unused');
        },
        getCatalog: () => catalog,
        runFillBatch,
      } as unknown as ITableDomain;

      const settings = {
        getActiveProfile: () => ({
          autoFill: {
            enabled: true,
            updateFrequency: 1,
            floorThreshold: 0,
            tokenThreshold: 0,
            minResponseLength: 0,
            skipFloors: 0,
            batchSize: 1,
            contextDepth: 10,
          },
          sections: {},
        }),
        getActiveIsolationCode: () => '',
        getSnapshot: () => ({ globalMeta: { plotEnabledGlobal: false } }),
      } as unknown as ISettingsDomain;

      const router = new HostEventRouter({
        host,
        table,
        settings,
        worldbook: { syncCatalogToWorldbook: vi.fn(async () => ({ ok: true })) } as unknown as IWorldbookDomain,
        recall: { isStandaloneActive: () => false } as unknown as IRecallDomain,
        plot: { abortActiveRun: () => {} } as unknown as IPlotDomain,
        vector: { getConfig: () => ({ enabled: false }), clearScopeCache: () => {} } as unknown as IVectorDomain,
        optimization: {
          stopAutoCompression: () => {},
          getOptimizationSettings: () => ({ enabled: false, autoApply: false }),
        } as unknown as IOptimizationDomain,
        continuation: {} as unknown as IContinuationDomain,
        epochGuard: new EpochGuard(),
        tracer: createStubTracer(),
        materializationRetries: 0,
        logger: NOOP_LOGGER,
      });
      router.start();

      // Emit GENERATION_STARTED with `{ agentResume: true }` even alongside 'quiet' type
      host.emitHostEvent('generation_started', 'quiet', { agentResume: true, runId: 'r-1' });
      expect(router.getGenerationState().lastGenerationType).toBe('agent_resume');
      await router.handleGenerationEnded(1);
      expect(runFillBatch).toHaveBeenCalledTimes(1);

      // Unhidden tool floor must NOT trigger auto-fill
      chat.push(unhiddenToolFloor);
      host.emitHostEvent('generation_started', 'normal', { agentResume: true, runId: 'r-2' });
      await router.handleGenerationEnded(2);
      expect(runFillBatch).toHaveBeenCalledTimes(1);

      router.dispose();
    });
  });

  // 2. Exact TT mobile layout ABI
  describe('Gap 2: data-tt-mobile-surface layout ABI', () => {
    it('uses exact data-tt-mobile-surface attribute and supports all 6 canonical surface values', () => {
      expect(TT_MOBILE_SURFACE_ATTR).toBe('data-tt-mobile-surface');
      const surfaces = [
        TT_MOBILE_SURFACE.Backdrop,
        TT_MOBILE_SURFACE.FullscreenWindow,
        TT_MOBILE_SURFACE.FreeWindow,
        TT_MOBILE_SURFACE.ViewportHost,
        TT_MOBILE_SURFACE.EdgeWindow,
        TT_MOBILE_SURFACE.None,
      ];
      expect(surfaces).toEqual([
        'backdrop',
        'fullscreen-window',
        'free-window',
        'viewport-host',
        'edge-window',
        'none',
      ]);

      const el = document.createElement('div');
      for (const surface of surfaces) {
        expect(applyTtMobileSurface(el, surface)).toBe(true);
        expect(el.getAttribute('data-tt-mobile-surface')).toBe(surface);
      }
      expect(applyTtMobileSurface(el, 'invalid-surface' as typeof TT_MOBILE_SURFACE.None)).toBe(false);
    });
  });

  // 3. Async ready wait + rejection recovery + late-injected __TAURITAVERN__
  describe('Gap 3a: waitForHostReady async late-injection & rejection recovery', () => {
    it('waits for late-injected __TAURITAVERN__ and recovers after a rejected ready Promise', async () => {
      const stCtx = createReadyStContext();

      // Late-injected __TAURITAVERN__ whose first ready Promise rejects transiently,
      // followed by a replacement ready Promise that resolves.
      const lateWin: Record<string, unknown> = {};
      const transientReject = Promise.reject(new Error('transient init error'));
      transientReject.catch(() => {});
      setTimeout(() => {
        lateWin['__TAURITAVERN__'] = { ready: transientReject };
        lateWin['SillyTavern'] = { getContext: () => stCtx };
      }, 15);
      setTimeout(() => {
        lateWin['__TAURITAVERN__'] = { ready: Promise.resolve() };
      }, 140);

      expect(getTauriReadyState(lateWin).ready).toBe(false);
      expect(await waitForHostReady(lateWin, 1000)).toBe(true);

      // Also verify direct late-injection of __TAURITAVERN__ with a pending Promise.
      let resolveReady!: () => void;
      const readyPromise = new Promise<void>(resolve => {
        resolveReady = resolve;
      });
      const win: Record<string, unknown> = {
        SillyTavern: { getContext: () => stCtx },
        __TAURITAVERN__: { ready: readyPromise },
      };
      setTimeout(() => resolveReady(), 15);
      expect(await awaitTauriReady(win, 500)).toBe(true);
    });

    it('returns false when ready Promise rejects and never recovers before timeout', async () => {
      const stCtx = createReadyStContext();
      const rejected = Promise.reject(new Error('boom'));
      // Prevent unhandled rejection warning
      rejected.catch(() => {});
      const win: Record<string, unknown> = {
        SillyTavern: { getContext: () => stCtx },
        __TAURITAVERN__: { ready: rejected },
      };

      expect(await awaitTauriReady(win, 50)).toBe(false);
      expect(await waitForHostReady(win, 120)).toBe(false);
    });
  });

  // 4. Version gate & readTauriVersion
  describe('Gap 3b: readTauriVersion & 2.4.0 version gate', () => {
    it('parses and compares versions with fail-open semantics', () => {
      expect(REQUIRED_TAURITAVERN_VERSION).toBe('2.4.0');
      expect(parseVersionParts('2.4.0')).toEqual([2, 4, 0]);
      expect(parseVersionParts('v2.5.1-beta.1')).toEqual([2, 5, 1]);
      expect(parseVersionParts('invalid')).toBeNull();
      expect(parseVersionParts(null)).toBeNull();

      expect(compareVersions('2.3.9', '2.4.0')).toBe(-1);
      expect(compareVersions('2.4.0', '2.4.0')).toBe(0);
      expect(compareVersions('2.5.0', '2.4.0')).toBe(1);
      expect(compareVersions('2.4', '2.4.0')).toBe(0);
      expect(compareVersions('bad', '2.4.0')).toBeNull();

      expect(isTauriVersionOutdated('2.3.9')).toBe(true);
      expect(isTauriVersionOutdated('2.4.0')).toBe(false);
      expect(isTauriVersionOutdated('2.5.0')).toBe(false);
      expect(isTauriVersionOutdated(null)).toBe(false);
      expect(isTauriVersionOutdated('')).toBe(false);
      expect(isTauriVersionOutdated('not-a-version')).toBe(false);
    });

    it('reads tauriVersion from GET /version and ignores pkgVersion', async () => {
      const safeInvoke = vi.fn(async () => ({ tauriVersion: '2.5.0', pkgVersion: '1.18.0' }));
      const ttWin: Record<string, unknown> = {
        __TAURITAVERN__: { invoke: { safeInvoke } },
      };

      const fetchOk = vi.fn(async () => ({
        ok: true,
        json: async () => ({ tauriVersion: '2.4.2', pkgVersion: '1.18.0' }),
      })) as unknown as typeof fetch;

      expect(await readTauriVersion(ttWin, fetchOk)).toBe('2.4.2');
      expect(fetchOk).toHaveBeenCalledTimes(1);
      expect(safeInvoke).not.toHaveBeenCalled();

      // If /version only has pkgVersion (no tauriVersion), must ignore it and fall back to safeInvoke
      const fetchPkgOnly = vi.fn(async () => ({
        ok: true,
        json: async () => ({ pkgVersion: '1.18.0' }),
      })) as unknown as typeof fetch;

      expect(await readTauriVersion(ttWin, fetchPkgOnly)).toBe('2.5.0');
      expect(safeInvoke).toHaveBeenCalledWith('get_client_version');

      // Non-TT runtime returns null without calling fetch or safeInvoke
      const fetchUnused = vi.fn() as unknown as typeof fetch;
      expect(await readTauriVersion({}, fetchUnused)).toBeNull();
      expect(fetchUnused).not.toHaveBeenCalled();
    });

    it('notifies once per window when version < 2.4.0 and stays silent on >= 2.4.0 or non-TT', async () => {
      const toastSpy = vi.fn();
      const registry = new UiSurfaceRegistry();
      registry.register({ showToast: toastSpy });

      const oldWin: Record<string, unknown> = {
        __TAURITAVERN__: {
          invoke: { safeInvoke: vi.fn(async () => ({ tauriVersion: '2.3.9', pkgVersion: '1.18.0' })) },
        },
      };
      const fetchFail = vi.fn(async () => {
        throw new Error('network down');
      }) as unknown as typeof fetch;

      expect(await notifyTauriVersionIfOutdated(oldWin, { surfaceRegistry: registry, fetchFn: fetchFail })).toBe(true);
      expect(toastSpy).toHaveBeenCalledTimes(1);
      expect(toastSpy.mock.calls[0]?.[0]?.kind).toBe('warning');
      // Second call on same window is suppressed (once per page load)
      expect(await notifyTauriVersionIfOutdated(oldWin, { surfaceRegistry: registry, fetchFn: fetchFail })).toBe(false);
      expect(toastSpy).toHaveBeenCalledTimes(1);

      const newWin: Record<string, unknown> = {
        __TAURITAVERN__: {
          invoke: { safeInvoke: vi.fn(async () => ({ tauriVersion: '2.4.0', pkgVersion: '1.18.0' })) },
        },
      };
      expect(await notifyTauriVersionIfOutdated(newWin, { surfaceRegistry: registry, fetchFn: fetchFail })).toBe(false);
      expect(toastSpy).toHaveBeenCalledTimes(1);

      expect(await notifyTauriVersionIfOutdated({}, { surfaceRegistry: registry, fetchFn: fetchFail })).toBe(false);
      expect(toastSpy).toHaveBeenCalledTimes(1);
    });
  });

  // 5. Panel runtime snapshot
  describe('Gap 3c: readPanelRuntimeSnapshot', () => {
    it('reads tt:panelRuntimeProfile and __TAURITAVERN_PANEL_RUNTIME__ safely without throwing', () => {
      const win: Record<string, unknown> = {
        localStorage: {
          getItem: (key: string) => (key === 'tt:panelRuntimeProfile' ? 'compact' : null),
        },
        __TAURITAVERN_PANEL_RUNTIME__: { parkedCount: 3 },
      };

      const snap = readPanelRuntimeSnapshot(win);
      expect(snap.profile).toBe('compact');
      expect(snap.runtime).toEqual({ parkedCount: 3 });
      expect(snap.manager).toBe('present (count=3)');

      const throwingWin: Record<string, unknown> = {
        get localStorage(): never {
          throw new Error('SecurityError');
        },
      };
      expect(() => readPanelRuntimeSnapshot(throwingWin)).not.toThrow();
      expect(readPanelRuntimeSnapshot(throwingWin)).toEqual({
        profile: null,
        runtime: null,
        manager: 'absent',
      });
    });
  });

  // 6. TauriTavernHostGateway priority registration
  describe('Gap 4a: TauriTavernHostGateway.onHostEvent priority delegation', () => {
    it('delegates to makeFirst / makeLast / on and unsubscribes cleanly on dispose()', () => {
      const on = vi.fn();
      const makeFirst = vi.fn();
      const makeLast = vi.fn();
      const removeListener = vi.fn();
      const win: Record<string, unknown> = {
        SillyTavern: {
          getContext: () => ({
            eventSource: { on, makeFirst, makeLast, removeListener, emit: vi.fn() },
            eventTypes: {
              TEST_EVT: 'test_evt',
            },
          }),
        },
      };

      const gw = new TauriTavernHostGateway({ getWindow: () => win });
      const l1 = vi.fn();
      const l2 = vi.fn();
      const l3 = vi.fn();

      const u1 = gw.onHostEvent('TEST_EVT', l1);
      gw.onHostEvent('TEST_EVT', l2, { priority: 'first' });
      gw.onHostEvent('TEST_EVT', l3, { priority: 'last' });

      expect(on).toHaveBeenCalledWith('test_evt', l1);
      expect(makeFirst).toHaveBeenCalledWith('test_evt', l2);
      expect(makeLast).toHaveBeenCalledWith('test_evt', l3);

      u1();
      expect(removeListener).toHaveBeenCalledTimes(1);
      expect(removeListener).toHaveBeenCalledWith('test_evt', l1);

      gw.dispose();
      expect(removeListener).toHaveBeenCalledTimes(3);
      expect(removeListener).toHaveBeenCalledWith('test_evt', l2);
      expect(removeListener).toHaveBeenCalledWith('test_evt', l3);
    });
  });

  // 7. CompletionCompatController makeLast & WORLDINFO_ENTRIES_LOADED filtering
  describe('Gap 4b: CompletionCompatController makeLast & TT 2.5.0 WORLDINFO_ENTRIES_LOADED filtering', () => {
    it('registers key events with priority "last" and strips blocked worldbook entries in textgenerationwebui mode', async () => {
      const registrations: Array<{ name: string; priority: string; listener: HostEventListener }> = [];
      const listeners = new Map<string, Set<HostEventListener>>();

      const host = {
        isHostReady: () => true,
        getChat: () => [],
        getChatLength: () => 0,
        getChatId: () => 'chat-wb',
        getCharacterId: () => 'c1',
        getUserName: () => 'U',
        getPersonaDescription: () => '',
        getCurrentCharacter: () => null,
        getExtensionSettings: () => null,
        saveSettingsDebounced: () => {},
        saveChat: async () => true,
        beginCoalescedSaveWindow: () => async () => {},
        onPostChatSave: () => () => {},
        setChatMessages: async () => true,
        deleteLastMessage: async () => true,
        stopGeneration: () => {},
        getRequestHeaders: () => ({}),
        onHostEvent(eventName: string, listener: HostEventListener, options?: HostEventSubscribeOptions) {
          registrations.push({ name: eventName, priority: options?.priority ?? 'normal', listener });
          const set = listeners.get(eventName) ?? new Set<HostEventListener>();
          set.add(listener);
          listeners.set(eventName, set);
          return () => set.delete(listener);
        },
        emitHostEvent(eventName: string, ...args: unknown[]) {
          for (const fn of [...(listeners.get(eventName) ?? [])]) fn(...args);
        },
        isWorldbookAvailable: () => false,
        listWorldbooks: async () => [],
        resolveRawWorldbookName: async () => null,
        getCharacterWorldbookBinding: async () => ({ primary: null, additional: [] }),
        getWorldbookEntries: async () => [],
        setWorldbookEntries: async () => false,
        createWorldbookEntries: async () => false,
        deleteWorldbookEntries: async () => false,
        dispose: () => {},
      } satisfies IHostGateway;

      const ctx = {
        mainApi: 'textgenerationwebui',
        eventTypes: {
          MAIN_API_CHANGED: 'apiChanged',
          GENERATION_AFTER_COMMANDS: 'gac',
          CHAT_COMPLETION_SETTINGS_READY: 'ccsr',
          GENERATE_AFTER_DATA: 'gad',
          WORLDINFO_ENTRIES_LOADED: 'worldbooksLoaded',
        },
      };
      const fakeWin: Record<string, unknown> = {
        SillyTavern: { getContext: () => ctx },
      };

      const controller = new CompletionCompatController({
        getWindow: () => fakeWin,
        host,
        table: { getCatalog: () => null, isSqlReadReady: () => false } as unknown as ITableDomain,
        settings: {} as unknown as ISettingsDomain,
        resolveBlockedWorldbookEntries: async () =>
          new Set(['BookA\u00001', 'BookB\u00002', 'BookC\u00003', 'BookD\u00004']),
      });
      controller.start();

      // Verify priority: 'last' for all 4 required events
      const byName = new Map(registrations.map(r => [r.name, r.priority]));
      expect(byName.get('apiChanged')).toBe('last');
      expect(byName.get('ccsr')).toBe('last');
      expect(byName.get('gad')).toBe('last');
      expect(byName.get('worldbooksLoaded')).toBe('last');
      expect(COMPLETION_COMPAT_EVENT_NAMES.WORLDINFO_ENTRIES_LOADED).toBe('worldinfo_entries_loaded');

      // Run interceptor to populate async blocked set in textgenerationwebui mode
      const interceptor = (fakeWin as Record<string, unknown>)[COMPLETION_INTERCEPTOR_NAME] as (
        chat: unknown[],
        contextSize: number,
        abort: (immediately: boolean) => void,
      ) => Promise<void>;
      await interceptor([], 4000, () => {});

      const books = {
        globalLore: [
          { world: 'BookA', uid: 1, content: 'blocked' },
          { world: 'BookA', uid: 9, content: 'keep' },
        ],
        characterLore: [
          { world: 'BookB', uid: '2', content: 'blocked' },
          { world: 'BookB', uid: '8', content: 'keep' },
        ],
        chatLore: [
          { world: 'BookC', uid: ' 3 ', content: 'blocked' },
        ],
        personaLore: [
          { world: 'BookD', uid: 4, content: 'blocked' },
          { world: 'BookD', uid: 5, content: 'keep' },
        ],
      };

      host.emitHostEvent('worldbooksLoaded', books);
      expect(books.globalLore.map(e => e.uid)).toEqual([9]);
      expect(books.characterLore.map(e => e.uid)).toEqual(['8']);
      expect(books.chatLore).toEqual([]);
      expect(books.personaLore.map(e => e.uid)).toEqual([5]);

      // Mid-turn API switch prevents double-evaluation of prompt
      const rng = vi.fn(() => 0.5);
      const controller2 = new CompletionCompatController({
        getWindow: () => fakeWin,
        host,
        table: { getCatalog: () => null, isSqlReadReady: () => false } as unknown as ITableDomain,
        settings: {} as unknown as ISettingsDomain,
        rng,
      });
      controller.dispose();
      ctx.mainApi = 'openai';
      controller2.start();
      host.emitHostEvent('gac');
      // Switch mid-turn to textgenerationwebui -> neither ccsr nor gad should evaluate stale turn
      host.emitHostEvent('apiChanged', { apiId: 'textgenerationwebui' });
      const req = { prompt: '<random min="1" max="5" />', messages: [{ role: 'user', content: '<random min="1" max="5" />' }] };
      host.emitHostEvent('gad', req);
      host.emitHostEvent('ccsr', req);
      expect(req.prompt).toBe('<random min="1" max="5" />');
      expect(req.messages[0]?.content).toBe('<random min="1" max="5" />');
      expect(rng).not.toHaveBeenCalled();

      controller2.dispose();
    });
  });
});
