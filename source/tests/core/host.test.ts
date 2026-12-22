// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  HostEventBus,
  awaitTauriReady,
  checkAndMarkInstance,
  createHostEventBus,
  detectHostEnvironment,
  getHostWindow,
  getSendButton,
  getSendTextarea,
  getSillyTavernContext,
  getTauriReadyState,
  getTavernHelper,
  hasTavernHelper,
  isExtensionMode,
  isHostContextReady,
  isTauriRuntime,
  normalizeHostWorldbookEntry,
  releaseInstanceMark,
  resolveHostEventName,
  setHostInputText,
  toHostWorldbookEntry,
  triggerHostSend,
  waitForHostReady,
} from '../../src/core/host';
import { APP_ROOT_ID, INSTANCE_FLAG } from '../../src/core/constants';
import type {
  HostContext,
  HostEventSource,
  HostEventTypes,
  NativeWorldbookEntry,
  WorldbookEntry,
} from '../../src/core/types/host';
import { getLogEntries, resetLoggerForTests, setWarnLogEnabled } from '../../src/core/utils/logger';

function clearHostGlobals(): void {
  const keys = [
    'SillyTavern',
    'Luker',
    '__TAURITAVERN__',
    '__TAURITAVERN_MAIN_READY__',
    'TavernHelper',
    'Generate',
    '$',
    'jQuery',
    'toastr',
    INSTANCE_FLAG,
  ];
  for (const key of keys) {
    try { delete (window as unknown as Record<string, unknown>)[key]; } catch { /* ignore */ }
    try { delete (globalThis as unknown as Record<string, unknown>)[key]; } catch { /* ignore */ }
  }
}

function createReadyContext(overrides: Partial<HostContext> = {}): HostContext {
  return {
    chat: [],
    eventSource: {
      on: vi.fn(),
      removeListener: vi.fn(),
      emit: vi.fn(),
    },
    eventTypes: {
      CHAT_CHANGED: 'chat_changed',
      GENERATION_ENDED: 'generation_ended',
    },
    saveSettingsDebounced: vi.fn(),
    ...overrides,
  };
}

function installReadyHost(context: HostContext = createReadyContext()): HostContext {
  (window as unknown as Record<string, unknown>).SillyTavern = {
    getContext: () => context,
  };
  return context;
}

beforeEach(() => {
  clearHostGlobals();
  document.body.innerHTML = '';
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  clearHostGlobals();
  document.body.innerHTML = '';
  resetLoggerForTests();
});

// ═══════════════════════════════════════════════════════════════
// runtime-env.ts
// ═══════════════════════════════════════════════════════════════
describe('core/host/runtime-env', () => {
  it('detects unknown / SillyTavern (incl. Luker) / TauriTavern environments', () => {
    expect(detectHostEnvironment()).toBe('unknown');
    expect(isExtensionMode()).toBe(false);

    (window as unknown as Record<string, unknown>).SillyTavern = { getContext: () => ({}) };
    expect(detectHostEnvironment()).toBe('silly-tavern');
    expect(isExtensionMode()).toBe(true);

    delete (window as unknown as Record<string, unknown>).SillyTavern;
    (window as unknown as Record<string, unknown>).Luker = { getContext: () => ({}) };
    expect(detectHostEnvironment()).toBe('silly-tavern');

    (window as unknown as Record<string, unknown>).SillyTavern = { getContext: () => ({}) };
    (window as unknown as Record<string, unknown>).__TAURITAVERN__ = { ready: true };
    expect(detectHostEnvironment()).toBe('tauri-tavern');
    expect(isExtensionMode()).toBe(true);
  });

  it('marks first instance, blocks a second live instance, and releases the mark', () => {
    setWarnLogEnabled(true);
    document.body.innerHTML = `<div id="${APP_ROOT_ID}"></div>`;

    expect(checkAndMarkInstance()).toBe(false);
    expect((window as unknown as Record<string, unknown>)[INSTANCE_FLAG]).toBe(true);

    expect(checkAndMarkInstance()).toBe(true);
    expect(getLogEntries().some((entry) => entry.level === 'warn' && entry.message.includes('另一个实例'))).toBe(true);

    releaseInstanceMark();
    expect((window as unknown as Record<string, unknown>)[INSTANCE_FLAG]).toBeUndefined();
    expect(checkAndMarkInstance()).toBe(false);
  });

  it('allows takeover when the stale mark has no UI root, but conservatively skips when probing fails', () => {
    (window as unknown as Record<string, unknown>)[INSTANCE_FLAG] = true;
    expect(checkAndMarkInstance()).toBe(false);
    expect((window as unknown as Record<string, unknown>)[INSTANCE_FLAG]).toBe(true);

    vi.spyOn(document, 'getElementById').mockImplementation(() => {
      throw new Error('probe failed');
    });
    (window as unknown as Record<string, unknown>)[INSTANCE_FLAG] = true;
    expect(checkAndMarkInstance()).toBe(true);
  });
});

// ═══════════════════════════════════════════════════════════════
// bridge.ts
// ═══════════════════════════════════════════════════════════════
describe('core/host/bridge — context bridge', () => {
  it('exposes the host window and resolves undefined context gracefully', () => {
    expect(getHostWindow()).toBe(window);
    expect(getSillyTavernContext()).toBeUndefined();
    expect(isHostContextReady()).toBe(false);
    expect(isTauriRuntime()).toBe(false);
  });

  it('returns a live Proxy that re-reads the fresh getContext snapshot on every access', () => {
    let snapshot: Record<string, unknown> = { chat: ['first'], extraField: 1 };
    let getContextCalls = 0;
    (window as unknown as Record<string, unknown>).SillyTavern = {
      getContext: () => {
        getContextCalls += 1;
        return snapshot;
      },
    };

    const context = getSillyTavernContext();
    expect(context).toBeDefined();
    expect(context?.chat).toEqual(['first']);
    expect(context?.extraField).toBe(1);
    expect('extraField' in (context as object)).toBe(true);

    snapshot = { chat: ['second', 'third'] };
    expect(context?.chat).toEqual(['second', 'third']);
    expect('extraField' in (context as object)).toBe(false);
    expect(Object.keys(context ?? {})).toEqual(['chat']);
    expect(getContextCalls).toBeGreaterThan(1);

    // Same raw host object reuses its proxy so consumers keep a stable live reference.
    expect(getSillyTavernContext()).toBe(context);
  });

  it('returns undefined from the live proxy when getContext is missing or throws, and falls back to raw host', () => {
    (window as unknown as Record<string, unknown>).SillyTavern = {
      getContext: () => undefined,
    };
    expect(getSillyTavernContext()?.chat).toBeUndefined();

    (window as unknown as Record<string, unknown>).SillyTavern = {
      getContext: () => {
        throw new Error('not ready');
      },
    };
    expect(getSillyTavernContext()?.chat).toBeUndefined();
    expect(isHostContextReady()).toBe(false);

    const raw = { eventSource: { on: vi.fn() }, eventTypes: {}, saveSettingsDebounced: vi.fn() };
    (window as unknown as Record<string, unknown>).SillyTavern = raw;
    expect(getSillyTavernContext()).toBe(raw);
    expect(isHostContextReady()).toBe(true);
  });

  it('requires eventSource, eventTypes and a saveSettingsDebounced function for readiness', () => {
    const base = createReadyContext();
    (window as unknown as Record<string, unknown>).SillyTavern = { getContext: () => base };
    expect(isHostContextReady()).toBe(true);

    (window as unknown as Record<string, unknown>).SillyTavern = {
      getContext: () => createReadyContext({ eventSource: undefined }),
    };
    expect(isHostContextReady()).toBe(false);

    (window as unknown as Record<string, unknown>).SillyTavern = {
      getContext: () => createReadyContext({ eventTypes: undefined }),
    };
    expect(isHostContextReady()).toBe(false);

    (window as unknown as Record<string, unknown>).SillyTavern = {
      getContext: () => createReadyContext({ saveSettingsDebounced: undefined }),
    };
    expect(isHostContextReady()).toBe(false);

    (window as unknown as Record<string, unknown>).SillyTavern = {
      getContext: () => createReadyContext({ saveSettingsDebounced: true as unknown as () => void }),
    };
    expect(isHostContextReady()).toBe(false);
  });

  it('waitForHostReady resolves immediately for a ready non-Tauri host without TavernHelper/jQuery/toastr', async () => {
    expect((window as unknown as Record<string, unknown>).TavernHelper).toBeUndefined();
    expect((window as unknown as Record<string, unknown>).jQuery).toBeUndefined();
    expect((window as unknown as Record<string, unknown>).toastr).toBeUndefined();
    installReadyHost();

    expect(await waitForHostReady(1000)).toBe(true);
    expect(hasTavernHelper()).toBe(false);
    expect(getTavernHelper()).toBeUndefined();
  });

  it('waitForHostReady polls until a non-Tauri context becomes ready', async () => {
    vi.useFakeTimers();
    const readyContext = createReadyContext();
    let ready = false;
    (window as unknown as Record<string, unknown>).SillyTavern = {
      getContext: () => (ready ? readyContext : { chat: [] }),
    };

    const pending = waitForHostReady(500);
    let settled: boolean | undefined;
    void pending.then((value) => { settled = value; });

    await vi.advanceTimersByTimeAsync(50);
    expect(settled).toBeUndefined();
    ready = true;
    await vi.advanceTimersByTimeAsync(100);
    await expect(pending).resolves.toBe(true);
  });

  it('waitForHostReady returns false on timeout when context never becomes ready', async () => {
    vi.useFakeTimers();
    const pending = waitForHostReady(250);
    await vi.advanceTimersByTimeAsync(400);
    await expect(pending).resolves.toBe(false);
  });

  it('TauriTavern awaits __TAURITAVERN__.ready promise before resolving', async () => {
    vi.useFakeTimers();
    const readyContext = createReadyContext();
    (window as unknown as Record<string, unknown>).SillyTavern = { getContext: () => readyContext };
    let resolveReady!: () => void;
    const readyPromise = new Promise<void>((resolve) => { resolveReady = resolve; });
    (window as unknown as Record<string, unknown>).__TAURITAVERN__ = { ready: readyPromise };

    const pending = waitForHostReady(1000);
    let settled: boolean | undefined;
    void pending.then((value) => { settled = value; });

    await vi.advanceTimersByTimeAsync(100);
    expect(settled).toBeUndefined();
    expect(isTauriRuntime()).toBe(true);

    resolveReady();
    await vi.advanceTimersByTimeAsync(0);
    await Promise.resolve();
    expect(settled).toBe(true);
    await expect(pending).resolves.toBe(true);
  });

  it('TauriTavern treats boolean/object ready flags as ready immediately', async () => {
    installReadyHost();
    (window as unknown as Record<string, unknown>).__TAURITAVERN__ = { ready: true };
    expect(await waitForHostReady(1000)).toBe(true);

    (window as unknown as Record<string, unknown>).__TAURITAVERN__ = { ready: { done: true } };
    expect(await waitForHostReady(1000)).toBe(true);

    (window as unknown as Record<string, unknown>).__TAURITAVERN__ = {};
    (window as unknown as Record<string, unknown>).__TAURITAVERN_MAIN_READY__ = true;
    expect(getTauriReadyState()).toEqual({ ready: true, promise: null });
    expect(await waitForHostReady(1000)).toBe(true);
  });

  it('TauriTavern retries after a rejected ready promise and succeeds once ready flag appears', async () => {
    vi.useFakeTimers();
    installReadyHost();
    (window as unknown as Record<string, unknown>).__TAURITAVERN__ = {
      ready: Promise.reject(new Error('host not ready')),
    };

    const pending = waitForHostReady(500);
    await vi.advanceTimersByTimeAsync(0);
    (window as unknown as Record<string, Record<string, unknown>>).__TAURITAVERN__.ready = true;
    await vi.advanceTimersByTimeAsync(150);
    await expect(pending).resolves.toBe(true);
  });

  it('TauriTavern times out when its ready promise never settles', async () => {
    vi.useFakeTimers();
    installReadyHost();
    (window as unknown as Record<string, unknown>).__TAURITAVERN__ = { ready: new Promise(() => {}) };

    const pending = waitForHostReady(150);
    await vi.advanceTimersByTimeAsync(400);
    await expect(pending).resolves.toBe(false);
  });

  it('awaitTauriReady reports single-shot readiness for absent/boolean/promise states', async () => {
    expect(await awaitTauriReady(10)).toBe(false);

    (window as unknown as Record<string, unknown>).__TAURITAVERN__ = { ready: true };
    expect(await awaitTauriReady(10)).toBe(true);

    (window as unknown as Record<string, unknown>).__TAURITAVERN__ = { ready: Promise.resolve() };
    const state = getTauriReadyState();
    expect(state.ready).toBe(false);
    expect(state.promise).toBeInstanceOf(Promise);
    expect(await awaitTauriReady(100)).toBe(true);

    (window as unknown as Record<string, unknown>).__TAURITAVERN__ = {
      ready: Promise.reject(new Error('rejected')),
    };
    expect(await awaitTauriReady(100)).toBe(false);

    (window as unknown as Record<string, unknown>).__TAURITAVERN__ = { ready: Promise.resolve() };
    expect(await awaitTauriReady(0)).toBe(true);
  });
});

// ═══════════════════════════════════════════════════════════════
// compat.ts
// ═══════════════════════════════════════════════════════════════
const canonicalEntry: WorldbookEntry = {
  uid: 42,
  display_index: 5,
  comment: '主角设定',
  enabled: true,
  type: 'selective',
  position: 'at_depth_as_system',
  depth: 3,
  order: 120,
  probability: 90,
  keys: ['主角', '勇者'],
  logic: 'and_all',
  filters: ['回忆'],
  scan_depth: 6,
  case_sensitive: true,
  match_whole_words: false,
  use_group_scoring: true,
  automation_id: 'auto-7',
  exclude_recursion: true,
  prevent_recursion: false,
  delay_until_recursion: 2,
  content: '主角设定正文',
  group: '主要角色',
  group_prioritized: true,
  group_weight: 70,
  sticky: 4,
  cooldown: 5,
  delay: 6,
};

const nativeEntry: NativeWorldbookEntry = {
  uid: 7,
  key: ['主角', '勇者'],
  keysecondary: ['回忆'],
  comment: '重要角色',
  content: '正文',
  constant: false,
  vectorized: false,
  selective: true,
  selectiveLogic: 3,
  order: 42,
  position: 4,
  disable: false,
  excludeRecursion: true,
  preventRecursion: false,
  delayUntilRecursion: 2,
  probability: 80,
  useProbability: true,
  depth: 6,
  role: 2,
  group: '主要角色',
  groupOverride: true,
  groupWeight: 55,
  scanDepth: 12,
  caseSensitive: true,
  matchWholeWords: false,
  useGroupScoring: true,
  automationId: 'auto-1',
  sticky: 5,
  cooldown: 7,
  delay: 9,
  displayIndex: 3,
};

describe('core/host/compat — optional TavernHelper fallback', () => {
  it('detects absent TavernHelper gracefully and returns the object when present', () => {
    expect(hasTavernHelper()).toBe(false);
    expect(getTavernHelper()).toBeUndefined();

    (window as unknown as Record<string, unknown>).TavernHelper = 'not-an-object';
    expect(hasTavernHelper()).toBe(false);

    (window as unknown as Record<string, unknown>).TavernHelper = null;
    expect(getTavernHelper()).toBeUndefined();

    const helper = { getLorebookEntries: vi.fn(), triggerSlash: vi.fn() };
    (window as unknown as Record<string, unknown>).TavernHelper = helper;
    expect(hasTavernHelper()).toBe(true);
    expect(getTavernHelper()).toBe(helper);

    delete (window as unknown as Record<string, unknown>).TavernHelper;
    (globalThis as unknown as Record<string, unknown>).TavernHelper = helper;
    expect(getTavernHelper()).toBe(helper);
  });

  it('normalizes native SillyTavern entries into the complete canonical flat contract', () => {
    expect(normalizeHostWorldbookEntry(nativeEntry)).toEqual({
      uid: 7,
      display_index: 3,
      comment: '重要角色',
      enabled: true,
      type: 'selective',
      position: 'at_depth_as_assistant',
      depth: 6,
      order: 42,
      probability: 80,
      keys: ['主角', '勇者'],
      logic: 'and_all',
      filters: ['回忆'],
      scan_depth: 12,
      case_sensitive: true,
      match_whole_words: false,
      use_group_scoring: true,
      automation_id: 'auto-1',
      exclude_recursion: true,
      prevent_recursion: false,
      delay_until_recursion: 2,
      content: '正文',
      group: '主要角色',
      group_prioritized: true,
      group_weight: 55,
      sticky: 5,
      cooldown: 7,
      delay: 9,
    });
  });

  it('maps all native positions, types, disabled and optional flags', () => {
    const base = { uid: 1, key: ['k'] };
    expect(normalizeHostWorldbookEntry({ ...base, position: 0 }).position).toBe('before_character_definition');
    expect(normalizeHostWorldbookEntry({ ...base, position: 1 }).position).toBe('after_character_definition');
    expect(normalizeHostWorldbookEntry({ ...base, position: 2 }).position).toBe('before_author_note');
    expect(normalizeHostWorldbookEntry({ ...base, position: 3 }).position).toBe('after_author_note');
    expect(normalizeHostWorldbookEntry({ ...base, position: 5 }).position).toBe('before_example_messages');
    expect(normalizeHostWorldbookEntry({ ...base, position: 6 }).position).toBe('after_example_messages');
    expect(normalizeHostWorldbookEntry({ ...base, position: 4, role: 0, depth: 2 }).position).toBe('at_depth_as_system');
    expect(normalizeHostWorldbookEntry({ ...base, position: 4, role: 1, depth: 2 }).position).toBe('at_depth_as_user');
    expect(normalizeHostWorldbookEntry({ ...base, position: 4, role: 2, depth: 2 }).position).toBe('at_depth_as_assistant');
    expect(normalizeHostWorldbookEntry({ ...base, position: 4, role: 9, depth: null })).toMatchObject({
      position: 'at_depth_as_system',
      depth: null,
    });
    expect(normalizeHostWorldbookEntry({ ...base, position: 99 }).position).toBe('before_character_definition');

    expect(normalizeHostWorldbookEntry({ ...base, type: undefined, constant: true })).toMatchObject({ type: 'constant' });
    expect(normalizeHostWorldbookEntry({ ...base, type: undefined, vectorized: true })).toMatchObject({ type: 'vectorized' });

    const sparse = normalizeHostWorldbookEntry({
      ...base,
      disable: true,
      selectiveLogic: 9,
      delayUntilRecursion: 0,
      automationId: '',
      scanDepth: null,
      caseSensitive: null,
      matchWholeWords: null,
      useGroupScoring: null,
    });
    expect(sparse).toMatchObject({
      enabled: false,
      logic: 'and_any',
      delay_until_recursion: false,
      automation_id: null,
      scan_depth: 'same_as_global',
      case_sensitive: 'same_as_global',
      match_whole_words: 'same_as_global',
      use_group_scoring: 'same_as_global',
      order: 100,
      probability: 100,
      depth: null,
      group: '',
      group_prioritized: false,
      group_weight: 100,
      sticky: null,
      cooldown: null,
      delay: null,
    });
  });

  it('round-trips complete canonical entries and handles nested TavernHelper entries', () => {
    expect(normalizeHostWorldbookEntry(canonicalEntry)).toEqual(canonicalEntry);

    const nested = {
      uid: 11,
      name: '嵌套条目',
      enabled: true,
      content: '嵌套正文',
      probability: 90,
      strategy: {
        type: 'constant',
        keys: [/foo/i, 'bar'],
        keys_secondary: { logic: 'not_all', keys: ['baz'] },
        scan_depth: 4,
      },
      position: { type: 'at_depth', role: 'user', depth: 3, order: 77 },
      recursion: { prevent_incoming: true, prevent_outgoing: true, delay_until: 2 },
      effect: { sticky: 1, cooldown: 2, delay: 3 },
    };
    expect(normalizeHostWorldbookEntry(nested, 8)).toMatchObject({
      uid: 11,
      display_index: 8,
      comment: '嵌套条目',
      enabled: true,
      type: 'constant',
      position: 'at_depth_as_user',
      depth: 3,
      order: 77,
      probability: 90,
      keys: ['/foo/i', 'bar'],
      logic: 'not_all',
      filters: ['baz'],
      scan_depth: 4,
      exclude_recursion: true,
      prevent_recursion: true,
      delay_until_recursion: 2,
      content: '嵌套正文',
      sticky: 1,
      cooldown: 2,
      delay: 3,
    });
    expect(normalizeHostWorldbookEntry(nested)).toMatchObject({ display_index: 0 });
  });

  it('normalizes invalid/partial inputs safely without throwing', () => {
    for (const input of [null, undefined, 42, 'text', [], {}]) {
      const normalized = normalizeHostWorldbookEntry(input);
      expect(normalized).toMatchObject({
        uid: 0,
        display_index: 0,
        comment: '',
        enabled: true,
        type: 'selective',
        position: 'before_character_definition',
        depth: null,
        order: 100,
        probability: 100,
        keys: [],
        logic: 'and_any',
        filters: [],
        scan_depth: 'same_as_global',
        case_sensitive: 'same_as_global',
        match_whole_words: 'same_as_global',
        use_group_scoring: 'same_as_global',
        automation_id: null,
        exclude_recursion: false,
        prevent_recursion: false,
        delay_until_recursion: false,
        content: '',
        group: '',
        group_prioritized: false,
        group_weight: 100,
        sticky: null,
        cooldown: null,
        delay: null,
      });
    }

    expect(normalizeHostWorldbookEntry({ uid: '12', name: '仅名称' })).toMatchObject({
      uid: 12,
      comment: '仅名称',
    });
  });

  it('converts canonical entries into complete native host entries', () => {
    expect(toHostWorldbookEntry(canonicalEntry)).toEqual({
      uid: 42,
      displayIndex: 5,
      key: ['主角', '勇者'],
      keysecondary: ['回忆'],
      comment: '主角设定',
      content: '主角设定正文',
      constant: false,
      vectorized: false,
      selective: true,
      selectiveLogic: 3,
      addMemo: true,
      order: 120,
      position: 4,
      disable: false,
      excludeRecursion: true,
      preventRecursion: false,
      matchPersonaDescription: false,
      matchCharacterDescription: false,
      matchCharacterPersonality: false,
      matchCharacterDepthPrompt: false,
      matchScenario: false,
      matchCreatorNotes: false,
      delayUntilRecursion: 2,
      probability: 90,
      useProbability: true,
      depth: 3,
      group: '主要角色',
      groupOverride: true,
      groupWeight: 70,
      scanDepth: 6,
      caseSensitive: true,
      matchWholeWords: false,
      useGroupScoring: true,
      automationId: 'auto-7',
      role: 0,
      sticky: 4,
      cooldown: 5,
      delay: 6,
    });
  });

  it('maps every canonical position/role and delay flag to native numeric values', () => {
    const positions: Record<WorldbookEntry['position'], [number, number]> = {
      before_character_definition: [0, 0],
      after_character_definition: [1, 0],
      before_author_note: [2, 0],
      after_author_note: [3, 0],
      at_depth_as_system: [4, 0],
      at_depth_as_user: [4, 1],
      at_depth_as_assistant: [4, 2],
      before_example_messages: [5, 0],
      after_example_messages: [6, 0],
    };
    for (const [position, [nativePosition, role]] of Object.entries(positions) as Array<[WorldbookEntry['position'], [number, number]]>) {
      const converted = toHostWorldbookEntry({ uid: 1, keys: ['k'], position });
      expect(converted.position).toBe(nativePosition);
      expect(converted.role).toBe(role);
    }

    expect(toHostWorldbookEntry({ uid: 1, keys: [], delay_until_recursion: false }).delayUntilRecursion).toBe(0);
    expect(toHostWorldbookEntry({ uid: 1, keys: [], delay_until_recursion: true }).delayUntilRecursion).toBe(1);
    expect(toHostWorldbookEntry({ uid: 1, keys: [], delay_until_recursion: 4 }).delayUntilRecursion).toBe(4);

    expect(toHostWorldbookEntry({ uid: 1, keys: [], scan_depth: 'same_as_global' })).toMatchObject({
      scanDepth: null,
      caseSensitive: null,
      matchWholeWords: null,
      useGroupScoring: null,
      automationId: '',
      depth: 4,
      order: 100,
      probability: 100,
      disable: false,
      selective: true,
      constant: false,
      vectorized: false,
      group: '',
      groupOverride: false,
      groupWeight: 100,
      sticky: null,
      cooldown: null,
      delay: null,
    });
  });

  it('round-trips native entries through canonical normalization without losing fields', () => {
    const converted = toHostWorldbookEntry(normalizeHostWorldbookEntry(nativeEntry));
    expect(converted).toMatchObject({
      uid: 7,
      displayIndex: 3,
      key: ['主角', '勇者'],
      keysecondary: ['回忆'],
      comment: '重要角色',
      content: '正文',
      selective: true,
      constant: false,
      vectorized: false,
      selectiveLogic: 3,
      order: 42,
      position: 4,
      role: 2,
      depth: 6,
      disable: false,
      excludeRecursion: true,
      preventRecursion: false,
      delayUntilRecursion: 2,
      probability: 80,
      group: '主要角色',
      groupOverride: true,
      groupWeight: 55,
      scanDepth: 12,
      caseSensitive: true,
      matchWholeWords: false,
      useGroupScoring: true,
      automationId: 'auto-1',
      sticky: 5,
      cooldown: 7,
      delay: 9,
    });

    const snapshot = JSON.parse(JSON.stringify(canonicalEntry));
    toHostWorldbookEntry(canonicalEntry);
    expect(canonicalEntry).toEqual(snapshot);
  });
});

// ═══════════════════════════════════════════════════════════════
// input.ts
// ═══════════════════════════════════════════════════════════════
describe('core/host/input — send textarea and send button helpers', () => {
  function installInputDom(): { textarea: HTMLTextAreaElement; button: HTMLButtonElement } {
    document.body.innerHTML = `
      <div id="root">
        <textarea id="send_textarea"></textarea>
        <button id="send_but"></button>
      </div>
    `;
    return {
      textarea: document.getElementById('send_textarea') as HTMLTextAreaElement,
      button: document.getElementById('send_but') as HTMLButtonElement,
    };
  }

  it('locates the host textarea/button and returns null when absent', () => {
    expect(getSendTextarea()).toBeNull();
    expect(getSendButton()).toBeNull();

    const { textarea, button } = installInputDom();
    expect(getSendTextarea()).toBe(textarea);
    expect(getSendButton()).toBe(button);
  });

  it('writes text, dispatches a bubbling native input event, and reports missing textarea', () => {
    expect(setHostInputText('ignored')).toBe(false);

    const { textarea } = installInputDom();
    const received: Array<{ bubbles: boolean; target: EventTarget | null }> = [];
    document.getElementById('root')!.addEventListener('input', (event) => {
      received.push({ bubbles: event.bubbles, target: event.target });
    });

    expect(setHostInputText('你好，世界')).toBe(true);
    expect(textarea.value).toBe('你好，世界');
    expect(received).toEqual([{ bubbles: true, target: textarea }]);

    expect(setHostInputText('')).toBe(true);
    expect(textarea.value).toBe('');
    expect(received).toHaveLength(2);
  });

  it('clicks the send button when present and prefers it over generate fallback', () => {
    const { button } = installInputDom();
    const click = vi.fn();
    button.addEventListener('click', click);
    const generate = vi.fn();
    installReadyHost(createReadyContext({ generate }));

    expect(triggerHostSend()).toBe(true);
    expect(click).toHaveBeenCalledTimes(1);
    expect(generate).not.toHaveBeenCalled();
  });

  it('falls back to host context generate("normal") then window.Generate when no button exists', () => {
    expect(triggerHostSend()).toBe(false);

    const generate = vi.fn();
    installReadyHost(createReadyContext({ generate }));
    expect(triggerHostSend()).toBe(true);
    expect(generate).toHaveBeenCalledWith('normal');

    installReadyHost(createReadyContext({ generate: undefined }));
    const windowGenerate = vi.fn();
    (window as unknown as Record<string, unknown>).Generate = windowGenerate;
    expect(triggerHostSend()).toBe(true);
    expect(windowGenerate).toHaveBeenCalledWith('normal');
  });

  it('falls back to generate when the send button exists but its click throws', () => {
    const { button } = installInputDom();
    button.click = () => {
      throw new Error('click failed');
    };
    const generate = vi.fn();
    installReadyHost(createReadyContext({ generate }));

    expect(triggerHostSend()).toBe(true);
    expect(generate).toHaveBeenCalledWith('normal');
  });
});

// ═══════════════════════════════════════════════════════════════
// events.ts
// ═══════════════════════════════════════════════════════════════
type AnyListener = (...args: unknown[]) => unknown;

interface FakeEventSource {
  source: HostEventSource;
  listeners: Map<string, AnyListener[]>;
  count(event?: string): number;
  on: ReturnType<typeof vi.fn>;
  once?: ReturnType<typeof vi.fn>;
  makeFirst?: ReturnType<typeof vi.fn>;
  makeLast?: ReturnType<typeof vi.fn>;
  removeListener?: ReturnType<typeof vi.fn>;
  off?: ReturnType<typeof vi.fn>;
  emit?: ReturnType<typeof vi.fn>;
}

interface FakeEventSourceOptions {
  once?: boolean;
  makeFirst?: boolean;
  makeLast?: boolean;
  removeListener?: boolean;
  off?: boolean;
  emit?: boolean;
  onThrows?: boolean;
  emitThrows?: boolean;
}

function createFakeEventSource(options: FakeEventSourceOptions = {}): FakeEventSource {
  const listeners = new Map<string, AnyListener[]>();
  const sourceObj: Record<string, unknown> = {};

  const count = (event?: string): number => {
    if (event !== undefined) return listeners.get(event)?.length ?? 0;
    let total = 0;
    for (const list of listeners.values()) total += list.length;
    return total;
  };

  const add = (event: string, listener: AnyListener, placement: 'on' | 'first' | 'last'): void => {
    const list = listeners.get(event) ?? [];
    if (placement === 'first') list.unshift(listener);
    else list.push(listener);
    listeners.set(event, list);
  };

  const remove = (event: string, listener: AnyListener): void => {
    const list = listeners.get(event);
    if (!list) return;
    const index = list.findIndex((item) => item === listener || (item as { listener?: AnyListener }).listener === listener);
    if (index >= 0) list.splice(index, 1);
    if (list.length === 0) listeners.delete(event);
  };

  const on = vi.fn((event: string, listener: AnyListener) => {
    if (options.onThrows) throw new Error('on failed');
    add(event, listener, 'on');
    return sourceObj;
  });
  sourceObj.on = on;

  let once: ReturnType<typeof vi.fn> | undefined;
  if (options.once !== false) {
    once = vi.fn((event: string, listener: AnyListener) => {
      const wrapper: AnyListener = (...args) => {
        remove(event, wrapper);
        return listener(...args);
      };
      (wrapper as { listener?: AnyListener }).listener = listener;
      add(event, wrapper, 'on');
      return sourceObj;
    });
    sourceObj.once = once;
  }

  let makeFirst: ReturnType<typeof vi.fn> | undefined;
  if (options.makeFirst !== false) {
    makeFirst = vi.fn((event: string, listener: AnyListener) => {
      add(event, listener, 'first');
      return sourceObj;
    });
    sourceObj.makeFirst = makeFirst;
  }

  let makeLast: ReturnType<typeof vi.fn> | undefined;
  if (options.makeLast !== false) {
    makeLast = vi.fn((event: string, listener: AnyListener) => {
      add(event, listener, 'last');
      return sourceObj;
    });
    sourceObj.makeLast = makeLast;
  }

  let removeListener: ReturnType<typeof vi.fn> | undefined;
  let off: ReturnType<typeof vi.fn> | undefined;
  if (options.removeListener !== false) {
    removeListener = vi.fn((event: string, listener: AnyListener) => {
      remove(event, listener);
      return sourceObj;
    });
    sourceObj.removeListener = removeListener;
  }
  if (options.off) {
    off = vi.fn((event: string, listener: AnyListener) => {
      remove(event, listener);
      return sourceObj;
    });
    sourceObj.off = off;
  }

  let emit: ReturnType<typeof vi.fn> | undefined;
  if (options.emit !== false) {
    emit = vi.fn((event: string, ...args: unknown[]) => {
      if (options.emitThrows) throw new Error('emit failed');
      for (const listener of [...(listeners.get(event) ?? [])]) {
        listener(...args);
      }
      return true;
    });
    sourceObj.emit = emit;
  }

  return {
    source: sourceObj as unknown as HostEventSource,
    listeners,
    count,
    on,
    once,
    makeFirst,
    makeLast,
    removeListener,
    off,
    emit,
  };
}

function createBusContext(
  source: HostEventSource,
  eventTypes: HostEventTypes = {
    CHAT_CHANGED: 'chat_changed',
    MESSAGE_UPDATED: 'message_updated',
    GENERATION_ENDED: 'generation_ended',
  },
): HostContext {
  return {
    chat: [],
    eventSource: source,
    eventTypes,
    saveSettingsDebounced: vi.fn(),
  };
}

describe('core/host/events — HostEventBus lifecycle', () => {
  it('resolves event names through eventTypes, legacy fallbacks, and raw names', () => {
    expect(resolveHostEventName('CHAT_CHANGED', { CHAT_CHANGED: 'custom_changed' })).toBe('custom_changed');
    expect(resolveHostEventName('MESSAGE_UPDATED', {})).toBe('message_updated');
    expect(resolveHostEventName('GROUP_CHAT_DELETED', {})).toBe('group_chat_deleted');
    expect(resolveHostEventName('APP_READY', {})).toBe('app_ready');
    expect(resolveHostEventName('MVU_ANALYSIS_STARTED', {})).toBe('mag_variable_update_started');
    expect(resolveHostEventName('MVU_ANALYSIS_ENDED', {})).toBe('mag_variable_update_ended');
    expect(resolveHostEventName('GENERATE_AFTER_DATA', {})).toBe('generate_after_data');
    expect(resolveHostEventName('MESSAGE_UPDATED', { MESSAGE_UPDATED: 'mapped_updated' })).toBe('mapped_updated');
    expect(resolveHostEventName('message_updated', {})).toBe('message_updated');
    expect(resolveHostEventName('custom-event', {})).toBe('custom-event');
  });

  it('subscribes via eventTypes, returns an idempotent unsubscribe, and detaches the listener', () => {
    const fake = createFakeEventSource();
    const bus = new HostEventBus(createBusContext(fake.source));
    const handler = vi.fn();

    const unsubscribe = bus.on('CHAT_CHANGED', handler);
    expect(fake.on).toHaveBeenCalledTimes(1);
    expect(fake.on.mock.calls[0][0]).toBe('chat_changed');
    expect(fake.count('chat_changed')).toBe(1);
    expect(bus.size).toBe(1);

    unsubscribe();
    expect(fake.count('chat_changed')).toBe(0);
    expect(fake.removeListener).toHaveBeenCalledTimes(1);
    expect(fake.removeListener!.mock.calls[0][0]).toBe('chat_changed');
    expect(bus.size).toBe(0);

    unsubscribe();
    expect(fake.removeListener).toHaveBeenCalledTimes(1);
  });

  it('supports first/last/once placements and falls back to on when host lacks them', () => {
    const fake = createFakeEventSource();
    const bus = new HostEventBus(createBusContext(fake.source));
    const order: string[] = [];
    bus.on('CHAT_CHANGED', () => order.push('normal'));
    bus.on('CHAT_CHANGED', () => order.push('first'), 'first');
    bus.on('CHAT_CHANGED', () => order.push('last'), 'last');
    expect(fake.makeFirst).toHaveBeenCalledTimes(1);
    expect(fake.makeLast).toHaveBeenCalledTimes(1);

    const onceHandler = vi.fn();
    bus.on('GENERATION_ENDED', onceHandler, 'once');
    expect(fake.once).toHaveBeenCalledWith('generation_ended', expect.any(Function));

    fake.emit?.('chat_changed', 'chat-a');
    expect(order).toEqual(['first', 'normal', 'last']);

    fake.emit?.('generation_ended', 5);
    expect(onceHandler).toHaveBeenCalledTimes(1);
    expect(onceHandler).toHaveBeenCalledWith(5);
    expect(fake.count('generation_ended')).toBe(0);
    expect(bus.size).toBe(3);

    fake.emit?.('generation_ended', 6);
    expect(onceHandler).toHaveBeenCalledTimes(1);

    const minimal = createFakeEventSource({ once: false, makeFirst: false, makeLast: false });
    const minimalBus = new HostEventBus(createBusContext(minimal.source));
    const minimalHandler = vi.fn();
    const unsubFirst = minimalBus.on('CHAT_CHANGED', minimalHandler, 'first');
    const unsubLast = minimalBus.on('CHAT_CHANGED', minimalHandler, 'last');
    const unsubOnce = minimalBus.once('CHAT_CHANGED', minimalHandler);
    expect(minimal.on).toHaveBeenCalledTimes(3);
    expect(minimal.count('chat_changed')).toBe(3);

    minimal.emit?.('chat_changed', 'x');
    expect(minimalHandler).toHaveBeenCalledTimes(3);
    expect(minimal.count('chat_changed')).toBe(2);
    expect(minimalBus.size).toBe(2);

    unsubFirst();
    unsubLast();
    unsubOnce();
    expect(minimal.count('chat_changed')).toBe(0);
    expect(minimalBus.size).toBe(0);
  });

  it('off/unsubscribe remove one listener or all listeners for an event', () => {
    const fake = createFakeEventSource();
    const bus = new HostEventBus(createBusContext(fake.source));
    const a = vi.fn();
    const b = vi.fn();
    bus.subscribe('CHAT_CHANGED', a);
    bus.on('CHAT_CHANGED', b);
    bus.on('MESSAGE_UPDATED', a);

    bus.off('CHAT_CHANGED', a);
    expect(fake.count('chat_changed')).toBe(1);
    expect(bus.size).toBe(2);

    bus.unsubscribe('CHAT_CHANGED');
    expect(fake.count('chat_changed')).toBe(0);
    expect(fake.count('message_updated')).toBe(1);
    expect(bus.size).toBe(1);
  });

  it('dispose detaches every subscription from its original emitter and blocks new work', () => {
    const fakeA = createFakeEventSource();
    const fakeB = createFakeEventSource();
    let context = createBusContext(fakeA.source);
    const bus = new HostEventBus(() => context);

    bus.on('CHAT_CHANGED', vi.fn());
    bus.once('GENERATION_ENDED', vi.fn());
    bus.on('MESSAGE_UPDATED', vi.fn(), 'first');
    bus.on('CHAT_CHANGED', vi.fn(), 'last');
    expect(bus.size).toBe(4);
    expect(fakeA.count()).toBe(4);

    // Context swaps emitters after subscriptions; dispose must still detach from fakeA.
    context = createBusContext(fakeB.source);
    bus.dispose();

    expect(fakeA.count()).toBe(0);
    expect(fakeB.count()).toBe(0);
    expect(fakeA.removeListener).toHaveBeenCalledTimes(4);
    expect(bus.size).toBe(0);
    expect(bus.isDisposed).toBe(true);

    const removeCalls = fakeA.removeListener!.mock.calls.length;
    bus.dispose();
    expect(fakeA.removeListener).toHaveBeenCalledTimes(removeCalls);

    const late = vi.fn();
    const noop = bus.on('CHAT_CHANGED', late);
    expect(typeof noop).toBe('function');
    noop();
    expect(fakeB.on).not.toHaveBeenCalled();
    expect(bus.emit('CHAT_CHANGED', 'late')).toBe(false);
    expect(bus.size).toBe(0);
  });

  it('falls back to off when removeListener is unavailable and cleans tracking even when detach throws', () => {
    const fake = createFakeEventSource({ removeListener: false, off: true });
    const bus = new HostEventBus(createBusContext(fake.source));
    const handler = vi.fn();
    const unsubscribe = bus.on('CHAT_CHANGED', handler);
    unsubscribe();
    expect(fake.off).toHaveBeenCalledWith('chat_changed', expect.any(Function));
    expect(bus.size).toBe(0);

    const throwingSource: HostEventSource = {
      on: vi.fn(),
      removeListener: vi.fn(() => {
        throw new Error('detach failed');
      }),
    };
    const throwingBus = new HostEventBus(createBusContext(throwingSource));
    throwingBus.on('CHAT_CHANGED', handler);
    expect(() => throwingBus.dispose()).not.toThrow();
    expect(throwingBus.size).toBe(0);
  });

  it('emit delegates with resolved event names and reports unavailable/erroring emitters', () => {
    const fake = createFakeEventSource();
    const bus = new HostEventBus(createBusContext(fake.source));
    expect(bus.emit('CHAT_CHANGED', 'chat-1')).toBe(true);
    expect(fake.emit).toHaveBeenCalledWith('chat_changed', 'chat-1');
    expect(bus.emit('message_updated', 3)).toBe(true);
    expect(fake.emit).toHaveBeenLastCalledWith('message_updated', 3);
    expect(bus.resolveEventName('MESSAGE_UPDATED')).toBe('message_updated');

    const noEmit = createFakeEventSource({ emit: false });
    const noEmitBus = new HostEventBus(createBusContext(noEmit.source));
    expect(noEmitBus.emit('CHAT_CHANGED', 'x')).toBe(false);

    const throwing = createFakeEventSource({ emitThrows: true });
    const throwingBus = new HostEventBus(createBusContext(throwing.source));
    expect(throwingBus.emit('CHAT_CHANGED', 'x')).toBe(false);
  });

  it('handles missing context, missing/throw-on source, and default window-backed construction', () => {
    const emptyBus = new HostEventBus(() => undefined);
    const handler = vi.fn();
    const unsubscribe = emptyBus.on('CHAT_CHANGED', handler);
    expect(typeof unsubscribe).toBe('function');
    unsubscribe();
    expect(emptyBus.size).toBe(0);
    expect(emptyBus.emit('CHAT_CHANGED', 'x')).toBe(false);
    expect(() => emptyBus.off('CHAT_CHANGED')).not.toThrow();
    expect(() => emptyBus.dispose()).not.toThrow();

    const throwing = createFakeEventSource({ onThrows: true });
    const throwingBus = new HostEventBus(createBusContext(throwing.source));
    const failedUnsub = throwingBus.on('CHAT_CHANGED', handler);
    failedUnsub();
    expect(throwingBus.size).toBe(0);

    const fake = createFakeEventSource();
    installReadyHost(createBusContext(fake.source));
    const defaultBus = new HostEventBus();
    defaultBus.on('CHAT_CHANGED', vi.fn());
    expect(fake.on).toHaveBeenCalledWith('chat_changed', expect.any(Function));
    defaultBus.dispose();

    const factoryBus = createHostEventBus(createBusContext(fake.source));
    factoryBus.on('MESSAGE_UPDATED', vi.fn());
    expect(fake.on).toHaveBeenLastCalledWith('message_updated', expect.any(Function));
    factoryBus.dispose();
  });

  it('keeps listeners isolated to the emitter they were attached to when context swaps', () => {
    const fakeA = createFakeEventSource();
    const fakeB = createFakeEventSource();
    let context = createBusContext(fakeA.source);
    const bus = new HostEventBus(() => context);
    const handler = vi.fn();

    const unsubscribe = bus.on('CHAT_CHANGED', handler);
    context = createBusContext(fakeB.source);
    bus.on('CHAT_CHANGED', vi.fn());
    expect(fakeA.count('chat_changed')).toBe(1);
    expect(fakeB.count('chat_changed')).toBe(1);

    unsubscribe();
    expect(fakeA.count('chat_changed')).toBe(0);
    expect(fakeB.count('chat_changed')).toBe(1);
    bus.dispose();
    expect(fakeB.count('chat_changed')).toBe(0);
  });
});
