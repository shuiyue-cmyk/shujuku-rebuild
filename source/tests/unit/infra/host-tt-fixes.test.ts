/**
 * @vitest-environment jsdom
 *
 * W1-B regression suite: bare-TT worldbook binding/reading via the verified
 * host world-info module, native save list refresh, raw-name preservation,
 * `ready:false` fallback, Tauri version gate retry/modal behaviour,
 * build-stamp/host-version exposure, and download revoke delay.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TauriTavernHostGateway } from '../../../src/infra/host/host-gateway';
import { DOWNLOAD_REVOKE_DELAY_MS_ACU } from '../../../src/presentation-v2/bootstrap/host-download';
import {
  awaitTauriReady,
  buildTauriVersionWarningHtml,
  getTauriReadyState,
  readBuildStamp,
  readBuildVersion,
  readCachedTauriVersion,
  readTauriVersion,
  notifyTauriVersionIfOutdated,
  showHostToast,
  UiSurfaceRegistry,
  HOST_TOAST_CONTAINER_ID,
} from '../../../src/ui-bridge/host-surface';

const quietLogger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
};

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  delete (globalThis as Record<string, unknown>)['__ACU_BUILD_STAMP__'];
  delete (globalThis as Record<string, unknown>)['__ACU_BUILD_VERSION__'];
  delete (globalThis as Record<string, unknown>)['__ACU_TAURI_VERSION__'];
  document.getElementById(HOST_TOAST_CONTAINER_ID)?.remove();
});

interface FakeWorldInfoModule {
  world_info: { charLore: Array<{ name: string; extraBooks: string[] }> };
  loadWorldInfo: unknown;
  charUpdateAddAuxWorld: ReturnType<typeof vi.fn>;
}

function makeFakeModule(
  ctxLoadWorldInfo: unknown,
  extraBooks: string[],
  opts: { persist?: boolean } = {},
): FakeWorldInfoModule {
  const charLore = [{ name: 'alice', extraBooks: [...extraBooks] }];
  return {
    world_info: { charLore },
    loadWorldInfo: ctxLoadWorldInfo,
    charUpdateAddAuxWorld: vi.fn(async (_avatar: string, name: string | string[]) => {
      if (opts.persist === false) return; // simulate a host that drops the write
      const names = Array.isArray(name) ? name : [name];
      charLore[0]!.extraBooks.push(...names);
    }),
  };
}

function createBareTtHost(extraBooks: string[], moduleOverrides?: Partial<FakeWorldInfoModule>) {
  const loadWorldInfo = vi.fn(async () => ({ entries: {} }));
  const ctx: Record<string, unknown> = {
    chat: [],
    chatId: 'chat-1',
    characterId: 0,
    characters: [
      {
        name: 'Alice',
        avatar: 'alice.png',
        data: { extensions: { world: ' Primary Book ' } },
      },
    ],
    extensionSettings: {},
    loadWorldInfo,
    saveWorldInfo: vi.fn(async () => undefined),
    updateWorldInfoList: vi.fn(async () => undefined),
    getWorldInfoNames: () => [' Primary Book ', 'Manual Extra', 'New Book'],
  };
  const mod = { ...makeFakeModule(loadWorldInfo, extraBooks), ...moduleOverrides };
  const importer = vi.fn(async (_url: string) => mod);
  const win: Record<string, unknown> = {
    SillyTavern: { getContext: () => ctx },
    document: { baseURI: 'https://host.example/' },
    performance: { getEntriesByType: () => [] },
  };
  const gateway = new TauriTavernHostGateway({
    getWindow: () => win,
    logger: quietLogger,
    importWorldInfoModule: importer,
  });
  return { gateway, ctx, win, mod, loadWorldInfo };
}

describe('bare-TT worldbook binding via verified host world-info module', () => {
  it('reads primary (raw, untrimmed) + additional from charLore.extraBooks', async () => {
    const { gateway } = createBareTtHost([' Manual Extra']);
    const binding = await gateway.getCharacterWorldbookBinding();
    expect(binding.primary).toBe(' Primary Book ');
    expect(binding.additional).toEqual([' Manual Extra']);
  });

  it('binds through charUpdateAddAuxWorld and verifies persistence', async () => {
    const { gateway, mod } = createBareTtHost([]);
    expect(await gateway.bindWorldbookToCharacter('New Book')).toBe(true);
    expect(mod.charUpdateAddAuxWorld).toHaveBeenCalledWith('alice.png', 'New Book');
    const binding = await gateway.getCharacterWorldbookBinding();
    expect(binding.additional).toContain('New Book');
  });

  it('returns false (no fake success) when the module identity does not match the context', async () => {
    const { gateway, mod } = createBareTtHost([], {
      loadWorldInfo: vi.fn(async () => ({ entries: {} })),
    });
    expect(await gateway.bindWorldbookToCharacter('New Book')).toBe(false);
    expect(mod.charUpdateAddAuxWorld).not.toHaveBeenCalled();
  });

  it('returns false when charUpdateAddAuxWorld does not persist the book', async () => {
    const loadWorldInfo = vi.fn(async () => ({ entries: {} }));
    const ctx: Record<string, unknown> = {
      chat: [],
      chatId: 'chat-1',
      characterId: 0,
      characters: [{ name: 'Alice', avatar: 'alice.png', data: { extensions: {} } }],
      extensionSettings: {},
      loadWorldInfo,
      getWorldInfoNames: () => ['New Book'],
    };
    const mod = makeFakeModule(loadWorldInfo, [], { persist: false });
    const win: Record<string, unknown> = {
      SillyTavern: { getContext: () => ctx },
      document: { baseURI: 'https://host.example/' },
      performance: { getEntriesByType: () => [] },
    };
    const gateway = new TauriTavernHostGateway({
      getWindow: () => win,
      logger: quietLogger,
      importWorldInfoModule: vi.fn(async () => mod),
    });
    expect(await gateway.bindWorldbookToCharacter('New Book')).toBe(false);
  });

  it('aborts a TavernHelper rebind when the character switches mid-flight', async () => {
    const ctx: Record<string, unknown> = {
      chat: [],
      chatId: 'chat-1',
      characterId: 0,
      characters: [
        { name: 'Alice', avatar: 'alice.png', data: { extensions: {} } },
        { name: 'Bob', avatar: 'bob.png', data: { extensions: {} } },
      ],
      extensionSettings: {},
      getWorldInfoNames: () => ['Some Book'],
    };
    const rebindCharWorldbooks = vi.fn(async () => undefined);
    const helper: Record<string, unknown> = {
      getCharWorldbookNames: vi.fn(async () => {
        ctx['characterId'] = 1; // user switches card during the await window
        return { primary: null, additional: [] };
      }),
      rebindCharWorldbooks,
    };
    const win: Record<string, unknown> = {
      SillyTavern: { getContext: () => ctx },
      TavernHelper: helper,
    };
    const gateway = new TauriTavernHostGateway({ getWindow: () => win, logger: quietLogger });
    expect(await gateway.bindWorldbookToCharacter('Some Book')).toBe(false);
    expect(rebindCharWorldbooks).not.toHaveBeenCalled();
  });

  it('honours an explicit expected character that no longer matches', async () => {
    const { gateway, mod } = createBareTtHost([]);
    expect(
      await gateway.bindWorldbookToCharacter('New Book', { avatar: 'carol.png', name: 'Carol' }),
    ).toBe(false);
    expect(mod.charUpdateAddAuxWorld).not.toHaveBeenCalled();
  });
});

describe('native worldbook saves refresh the host list and preserve raw names', () => {
  it('set/create/delete/createWorldbook all call saveWorldInfo(name, data, true) + updateWorldInfoList', async () => {
    const saveWorldInfo = vi.fn(async () => undefined);
    const updateWorldInfoList = vi.fn(async () => undefined);
    const loadWorldInfo = vi.fn(async () => ({
      entries: { '0': { uid: 0, comment: 'seed', content: 'x', key: [], position: 0 } },
    }));
    const ctx: Record<string, unknown> = {
      chat: [],
      chatId: 'chat-1',
      characterId: 0,
      characters: [{ name: 'Alice', avatar: 'alice.png' }],
      extensionSettings: {},
      loadWorldInfo,
      saveWorldInfo,
      updateWorldInfoList,
      getWorldInfoNames: () => ['Spaced Book'],
    };
    const win: Record<string, unknown> = { SillyTavern: { getContext: () => ctx } };
    const gateway = new TauriTavernHostGateway({ getWindow: () => win, logger: quietLogger });

    expect(await gateway.setWorldbookEntries('Spaced Book', [{ uid: 0, comment: 'c', content: 'y' }])).toBe(true);
    expect(await gateway.createWorldbookEntries('Spaced Book', [{ comment: 'n', content: 'z' }])).toBe(true);
    expect(await gateway.deleteWorldbookEntries('Spaced Book', [0])).toBe(true);
    expect(await gateway.createWorldbook(' Spaced Book ', [])).toBe(true);

    expect(updateWorldInfoList).toHaveBeenCalledTimes(4);
    for (const call of saveWorldInfo.mock.calls) {
      expect(call[2]).toBe(true);
    }
    // Raw name semantics: created under the exact spaced name, not trimmed.
    expect(saveWorldInfo.mock.calls[3]?.[0]).toBe(' Spaced Book ');
  });

  it('new-API createWorldbook receives the nested strategy/position shape', async () => {
    const createWorldbook = vi.fn(async () => true);
    const ctx: Record<string, unknown> = {
      chat: [],
      chatId: 'chat-1',
      characterId: 0,
      characters: [{ name: 'Alice', avatar: 'alice.png' }],
      extensionSettings: {},
    };
    const win: Record<string, unknown> = {
      SillyTavern: { getContext: () => ctx },
      TavernHelper: { createWorldbook },
    };
    const gateway = new TauriTavernHostGateway({ getWindow: () => win, logger: quietLogger });

    expect(
      await gateway.createWorldbook('Nested Book', [
        {
          comment: 'Entry',
          content: 'Body',
          keys: ['k1'],
          secondaryKeys: ['s1'],
          constant: true,
          enabled: true,
          position: 'at_depth_as_user',
          depth: 3,
          order: 5,
        },
      ]),
    ).toBe(true);

    expect(createWorldbook).toHaveBeenCalledWith('Nested Book', [
      expect.objectContaining({
        name: 'Entry',
        content: 'Body',
        enabled: true,
        strategy: { type: 'constant', keys: ['k1'], keys_secondary: { keys: ['s1'] } },
        position: { type: 'at_depth', role: 'user', depth: 3, order: 5 },
      }),
    ]);
  });
});

describe('TT ready-state fallback', () => {
  it('ready:false falls back to __TAURITAVERN_MAIN_READY__ boolean', () => {
    const win: Record<string, unknown> = {
      __TAURITAVERN__: { ready: false },
      __TAURITAVERN_MAIN_READY__: true,
    };
    expect(getTauriReadyState(win)).toEqual({ ready: true, promise: null });
  });

  it('ready:false falls back to a pending __TAURITAVERN_MAIN_READY__ promise and awaits it', async () => {
    const win: Record<string, unknown> = {
      __TAURITAVERN__: { ready: false },
      __TAURITAVERN_MAIN_READY__: Promise.resolve('main'),
    };
    const state = getTauriReadyState(win);
    expect(state.ready).toBe(false);
    expect(state.promise).not.toBeNull();
    await expect(awaitTauriReady(win, 1000)).resolves.toBe(true);
  });

  it('a promise on __TAURITAVERN__.ready still takes precedence', () => {
    const promise = Promise.resolve('ok');
    const win: Record<string, unknown> = {
      __TAURITAVERN__: { ready: promise },
      __TAURITAVERN_MAIN_READY__: true,
    };
    expect(getTauriReadyState(win).promise).toBe(promise);
  });

  it('clears the timeout timer after the ready promise wins the race', async () => {
    vi.useFakeTimers();
    const clearSpy = vi.spyOn(globalThis, 'clearTimeout');
    const win: Record<string, unknown> = {
      __TAURITAVERN__: { ready: Promise.resolve('ok') },
    };
    await expect(awaitTauriReady(win, 60_000)).resolves.toBe(true);
    expect(clearSpy).toHaveBeenCalled();
  });
});

describe('Tauri version gate', () => {
  function makeGateWindow(version: string | null, withPopup = true) {
    const callGenericPopup = vi.fn(async () => 1);
    const ctx: Record<string, unknown> = withPopup
      ? { callGenericPopup, POPUP_TYPE: { TEXT: 1 } }
      : {};
    const win: Record<string, unknown> = {
      __TAURITAVERN__: {
        invoke: {
          safeInvoke: vi.fn(async () => {
            if (version === null) throw new Error('invoke down');
            return { tauriVersion: version };
          }),
        },
      },
      SillyTavern: { getContext: () => ctx },
    };
    return { win, callGenericPopup };
  }

  it('does not burn the reminder on a transient version-read failure, then shows the modal', async () => {
    const { win, callGenericPopup } = makeGateWindow('2.3.9');
    const toastSpy = vi.fn();
    const registry = new UiSurfaceRegistry();
    registry.register({ showToast: toastSpy });
    const failingFetch = vi.fn(async () => {
      throw new Error('network down');
    }) as unknown as typeof fetch;
    const safeInvoke = (win['__TAURITAVERN__'] as { invoke: { safeInvoke: ReturnType<typeof vi.fn> } }).invoke
      .safeInvoke;
    safeInvoke.mockRejectedValueOnce(new Error('invoke down'));

    // First attempt: /version fails and safeInvoke fails -> no reminder, no burn.
    expect(await notifyTauriVersionIfOutdated(win, { surfaceRegistry: registry, fetchFn: failingFetch })).toBe(false);
    expect(callGenericPopup).not.toHaveBeenCalled();

    // Second attempt: version reads successfully -> modal popup with risk/links.
    expect(await notifyTauriVersionIfOutdated(win, { surfaceRegistry: registry, fetchFn: failingFetch })).toBe(true);
    expect(callGenericPopup).toHaveBeenCalledTimes(1);
    const html = String(callGenericPopup.mock.calls[0]?.[0]);
    expect(html).toContain('2.3.9');
    expect(html).toContain('2.4.0');
    expect(html).toContain('RUSTSEC-2026-0381');
    expect(html).toContain('github.com/Darkatse/TauriTavern/releases');
    expect(toastSpy).not.toHaveBeenCalled();

    // Third attempt: suppressed for this page lifecycle.
    expect(await notifyTauriVersionIfOutdated(win, { surfaceRegistry: registry, fetchFn: failingFetch })).toBe(false);
    expect(callGenericPopup).toHaveBeenCalledTimes(1);
  });

  it('falls back to toast when the popup API is unavailable', async () => {
    const { win } = makeGateWindow('2.3.0', false);
    const toastSpy = vi.fn();
    const registry = new UiSurfaceRegistry();
    registry.register({ showToast: toastSpy });
    const failingFetch = vi.fn(async () => {
      throw new Error('down');
    }) as unknown as typeof fetch;
    expect(await notifyTauriVersionIfOutdated(win, { surfaceRegistry: registry, fetchFn: failingFetch })).toBe(true);
    expect(toastSpy).toHaveBeenCalledTimes(1);
    expect(String(toastSpy.mock.calls[0]?.[0]?.text)).toContain('RUSTSEC-2026-0381');
  });

  it('buildTauriVersionWarningHtml escapes injected markup', () => {
    const html = buildTauriVersionWarningHtml('<img src=x onerror=alert(1)>', '2.4.0', '1.0"0');
    expect(html).not.toContain('<img');
    expect(html).toContain('&lt;img');
  });
});

describe('build metadata & cached host version', () => {
  it('readBuildStamp / readBuildVersion read the build globals', () => {
    const g = globalThis as Record<string, unknown>;
    g['__ACU_BUILD_STAMP__'] = '2026-01-02-0304';
    g['__ACU_BUILD_VERSION__'] = '9.9.9-test';
    expect(readBuildStamp()).toBe('2026-01-02-0304');
    expect(readBuildVersion()).toBe('9.9.9-test');
  });

  it('readTauriVersion caches the version for synchronous Debug reads', async () => {
    const win: Record<string, unknown> = {
      __TAURITAVERN__: { invoke: { safeInvoke: vi.fn(async () => ({ tauriVersion: '2.5.1' })) } },
    };
    const fetchOk = vi.fn(async () => ({
      ok: true,
      json: async () => ({ tauriVersion: '2.5.1' }),
    })) as unknown as typeof fetch;
    expect(await readTauriVersion(win, fetchOk)).toBe('2.5.1');
    expect(win['__ACU_TAURI_VERSION__']).toBe('2.5.1');
    expect(readCachedTauriVersion(win)).toBe('2.5.1');
    expect(readCachedTauriVersion({})).toBe('unavailable');
  });
});

describe('DOM fallback toast & download delay', () => {
  it('dedupes identical toasts within the window and positions with safe-area insets', () => {
    const payload = { kind: 'warning' as const, text: 'dedupe-me-unique', durationMs: 0 };
    expect(showHostToast(payload, document)).toBe(true);
    expect(showHostToast(payload, document)).toBe(true);
    const container = document.getElementById(HOST_TOAST_CONTAINER_ID);
    expect(container).not.toBeNull();
    expect(container!.childElementCount).toBe(1);
    expect(container!.style.cssText).toContain('safe-area-inset-top');

    expect(showHostToast({ kind: 'error', text: 'different-text-unique', durationMs: 0 }, document)).toBe(true);
    expect(container!.childElementCount).toBe(2);
    const firstToast = container!.children[0] as HTMLElement;
    expect(firstToast.style.cssText).toContain('var(--acu-bg-1');
    expect(firstToast.style.cssText).toContain('var(--acu-text-1');
  });

  it('download revoke delay is at least 1500ms for WebView2', () => {
    expect(DOWNLOAD_REVOKE_DELAY_MS_ACU).toBeGreaterThanOrEqual(1500);
  });
});
