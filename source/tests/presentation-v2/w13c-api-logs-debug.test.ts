/**
 * Wave 13 W13-C: API editor async writes / forced model fetch, preset
 * staleness persistence, log redaction tightening, debug export fields,
 * and API call-log IDB hydration collisions.
 *
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp, defineComponent, h, nextTick } from 'vue';
import { createPinia, setActivePinia } from 'pinia';
import { NOOP_LOGGER } from '@core/contracts';
import { createUdbAppRuntime } from '@app/runtime';
import {
  isSensitiveSecretKey,
  maskSensitiveLogText,
  sanitizeHeaderValue,
} from '../../src/ui-bridge/log-buffer';
import { UiApiCallLogStore } from '../../src/ui-bridge/api-call-log-store';
import { bindUiBridge, unbindUiBridge } from '@ui-bridge';
import {
  bumpApiPresetRevision_ACU,
  confirmApiPresetStaleness_ACU,
  getConfirmedApiPresetRevision_ACU,
  isApiPresetStale_ACU,
  useApiPresetStaleness,
} from '../../src/presentation-v2/composables/useApiPresetStaleness';
import { useApiPresetStore } from '../../src/presentation-v2/stores/api-preset-store';
import {
  buildDebugExportPayload_ACU,
  useDebugPanel,
} from '../../src/presentation-v2/composables/useDebugPanel';
import { getUiLogBuffer } from '../../src/ui-bridge/runtime-context';

// ---------------------------------------------------------------- log redaction

describe('W13-C log redaction (PR-27)', () => {
  it('does not mangle benign key/auth/basic prose or JSON', () => {
    expect(maskSensitiveLogText('{"key":"sheet_a"}')).toBe('{"key":"sheet_a"}');
    expect(maskSensitiveLogText('key: value')).toBe('key: value');
    expect(maskSensitiveLogText('basic settings')).toBe('basic settings');
    expect(maskSensitiveLogText('auth mode: none')).toBe('auth mode: none');
    expect(maskSensitiveLogText({ key: 'sheet_a' })).toBe('{"key":"sheet_a"}');
    expect(isSensitiveSecretKey('key')).toBe(false);
    expect(isSensitiveSecretKey('max_tokens')).toBe(false);
  });

  it('still redacts every real credential shape', () => {
    const cases: Array<[string, string]> = [
      ['apiKey=sk-live-1234567890abcd', 'sk-live-1234567890abcd'],
      ['{"api_key":"sk-plain-1234567890abcd"}', 'sk-plain-1234567890abcd'],
      ['x-api-key: sk-header-1234567890abcd', 'sk-header-1234567890abcd'],
      ['Authorization: Bearer abc123secret', 'abc123secret'],
      ['Bearer abc123secret', 'abc123secret'],
      ['Basic dXNlcjpwYXNzd29yZA==', 'dXNlcjpwYXNzd29yZA'],
      ['basic user:passwordsecret', 'user:passwordsecret'],
      ['bearer AbCdEfGhIjKlMnOp', 'AbCdEfGhIjKlMnOp'],
      ['sk-1234567890abcdefgh', 'sk-1234567890abcdefgh'],
      ['AIzaSy1234567890abcdef', 'AIzaSy1234567890abcdef'],
      ['password=hunter2secret', 'hunter2secret'],
      ['secret: mysecretvalue1', 'mysecretvalue1'],
      ['access_token=tok-live-123456', 'tok-live-123456'],
      ['refresh_token: tok-refresh-123456', 'tok-refresh-123456'],
      ['private_key=privkey-live-123456', 'privkey-live-123456'],
      ['Cookie: session=abcsecret123', 'abcsecret123'],
      ['https://x.test/v1?key=AIzaSy1234567890abcdef', 'AIzaSy1234567890abcdef'],
    ];
    for (const [input, secret] of cases) {
      const masked = maskSensitiveLogText(input);
      expect(masked, input).not.toContain(secret);
      expect(masked, input).toContain('***');
    }
    expect(sanitizeHeaderValue('Authorization', 'Bearer short')).toBe('Bearer ***');
    expect(isSensitiveSecretKey('apiKey')).toBe(true);
    expect(isSensitiveSecretKey('api_key')).toBe(true);
    expect(isSensitiveSecretKey('x-api-key')).toBe(true);
    expect(isSensitiveSecretKey('access_token')).toBe(true);
    expect(isSensitiveSecretKey('refresh_token')).toBe(true);
    expect(isSensitiveSecretKey('private_key')).toBe(true);
    expect(isSensitiveSecretKey('authorization')).toBe(true);
    const obj = maskSensitiveLogText({
      private_key: 'privkey-object-secret',
      nested: { access_token: 'acctok-object-secret', key: 'sheet_a' },
    });
    expect(obj).not.toContain('privkey-object-secret');
    expect(obj).not.toContain('acctok-object-secret');
    expect(obj).toContain('sheet_a');
  });

  it('api-call log entries preserve benign key text while masking secrets', async () => {
    const store = new UiApiCallLogStore(10, { indexedDB: null, storage: localStorage });
    store.start({
      channel: 'direct',
      url: 'https://x.test/v1?key=AIzaSy1234567890abcdef',
      requestMessages: [{
        role: 'user',
        content: 'key: sheet_a basic settings apiKey=sk-live-1234567890abcd',
      }],
      requestBody: { key: 'sheet_a', password: 'pw-secret-123456' },
    });
    const entry = store.getEntries()[0]!;
    expect(entry.requestMessages?.[0]?.content).toContain('key: sheet_a');
    expect(entry.requestMessages?.[0]?.content).toContain('basic settings');
    expect(entry.requestMessages?.[0]?.content).not.toContain('sk-live-1234567890abcd');
    expect(entry.url).not.toContain('AIzaSy1234567890abcdef');
    expect(entry.requestBodyText).toContain('"sheet_a"');
    expect(entry.requestBodyText).not.toContain('pw-secret-123456');
    await store.flushPersistence();
  });
});

// ---------------------------------------------------------------- staleness

describe('W13-C preset staleness persistence (PR-11)', () => {
  it('acknowledged revisions survive a fresh module load (reload)', async () => {
    bumpApiPresetRevision_ACU();
    expect(isApiPresetStale_ACU('w13c-reload-sel')).toBe(true);
    confirmApiPresetStaleness_ACU('w13c-reload-sel');
    expect(isApiPresetStale_ACU('w13c-reload-sel')).toBe(false);

    vi.resetModules();
    const fresh = await import('../../src/presentation-v2/composables/useApiPresetStaleness');
    expect(fresh.isApiPresetStale_ACU('w13c-reload-sel')).toBe(false);
    expect(fresh.getConfirmedApiPresetRevision_ACU('w13c-reload-sel')).not.toBeNull();
    fresh.bumpApiPresetRevision_ACU();
    expect(fresh.isApiPresetStale_ACU('w13c-reload-sel')).toBe(true);
  });

  it('composable markConfirmed persists and does not re-highlight on remount', async () => {
    const mountSel = () => {
      let api: ReturnType<typeof useApiPresetStaleness> | null = null;
      const hostEl = document.createElement('div');
      document.body.appendChild(hostEl);
      const app = createApp(defineComponent({
        setup() {
          api = useApiPresetStaleness('w13c-composable-sel');
          return () => h('div');
        },
      }));
      app.mount(hostEl);
      if (!api) throw new Error('staleness composable not mounted');
      return { api, app, hostEl };
    };
    bumpApiPresetRevision_ACU();
    const first = mountSel();
    await nextTick();
    expect(first.api.isStale.value).toBe(true);
    first.api.markConfirmed();
    await nextTick();
    expect(first.api.isStale.value).toBe(false);
    first.app.unmount();
    first.hostEl.remove();

    const second = mountSel();
    await nextTick();
    expect(second.api.isStale.value).toBe(false);
    second.app.unmount();
    second.hostEl.remove();
  });

  it('reads and writes uiPreferences.acknowledgedApiPresetRevisions via settings', async () => {
    const writeCalls: string[] = [];
    let snapshot: any = {
      apiPresetRevision: 2,
      activeIsolationCode: '',
      profile: {
        sections: {
          uiPreferences: { acknowledgedApiPresetRevisions: { 'w13c-settings-sel': 2 } },
        },
      },
    };
    const fakeSettings: any = {
      getSnapshot: () => snapshot,
      getActiveIsolationCode: () => '',
      subscribe: () => () => undefined,
      withWrite: async (mutator: (draft: any) => void) => {
        writeCalls.push('withWrite');
        const draft: any = {
          profiles: {
            '': { sections: structuredClone(snapshot.profile.sections) },
          },
        };
        mutator(draft);
        snapshot = {
          ...snapshot,
          profile: { sections: draft.profiles[''].sections },
        };
        return { ok: true, persisted: true, snapshot };
      },
    };
    bindUiBridge({ services: { settings: fakeSettings } } as any);
    try {
      expect(isApiPresetStale_ACU('w13c-settings-sel')).toBe(false);
      snapshot = { ...snapshot, apiPresetRevision: 3 };
      expect(isApiPresetStale_ACU('w13c-settings-sel')).toBe(true);
      confirmApiPresetStaleness_ACU('w13c-settings-sel');
      await Promise.resolve();
      expect(writeCalls).toContain('withWrite');
      expect(snapshot.profile.sections.uiPreferences.acknowledgedApiPresetRevisions['w13c-settings-sel']).toBe(3);
      // Fresh localStorage (new device) still honours the settings copy.
      localStorage.removeItem('acu-preset-stale-confirmed:w13c-settings-sel');
      expect(getConfirmedApiPresetRevision_ACU('w13c-settings-sel')).toBe(3);
      expect(isApiPresetStale_ACU('w13c-settings-sel')).toBe(false);
    } finally {
      unbindUiBridge();
    }
  });

  it('setDefaultPreset bumps revision only when the default actually changes', async () => {
    const store = useApiPresetStore();
    const mk = (name: string) => ({
      name,
      apiMode: 'custom' as const,
      apiConfig: { url: `https://${name}.example.com/v1`, apiKey: 'k', model: 'm1' },
    });
    expect(await store.savePreset(mk('w13c-def-a'))).toBe(true);
    expect(await store.savePreset(mk('w13c-def-b'))).toBe(true);
    expect(isApiPresetStale_ACU('w13c-def-sel')).toBe(false);
    expect(await store.setDefaultPreset('w13c-def-b')).toBe(true);
    expect(isApiPresetStale_ACU('w13c-def-sel')).toBe(true);
    confirmApiPresetStaleness_ACU('w13c-def-sel');
    expect(await store.setDefaultPreset('w13c-def-b')).toBe(true);
    expect(isApiPresetStale_ACU('w13c-def-sel')).toBe(false);
    expect(await store.setDefaultPreset('w13c-def-a')).toBe(true);
    expect(isApiPresetStale_ACU('w13c-def-sel')).toBe(true);
  });
});

// ---------------------------------------------------------------- model force

describe('W13-C model loading force (AI-04, store level)', () => {
  it('non-force uses the 5-minute cache; force always refetches', async () => {
    const store = useApiPresetStore();
    const fetchMock = vi.fn(async () => new Response(
      JSON.stringify({ data: [{ id: 'm1' }, { id: 'm2' }] }),
      { status: 200 },
    ));
    vi.stubGlobal('fetch', fetchMock);
    const cfg = {
      url: 'https://w13c-models.example.com/v1',
      apiKey: 'sekrit',
      customApiFormat: 'openai_compat',
      sendChannel: 'direct' as const,
    };
    expect(await store.loadModelsForConfig(cfg)).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(await store.loadModelsForConfig(cfg)).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(await store.loadModelsForConfig(cfg, { force: true })).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('awaited write actions resolve a real boolean and set lastWriteError', async () => {
    const store = useApiPresetStore();
    const pending = store.savePreset({
      name: 'w13c-dup',
      apiMode: 'custom',
      apiConfig: { url: 'https://dup.example.com/v1', apiKey: '', model: 'm' },
    });
    expect(pending).toBeInstanceOf(Promise);
    expect(await pending).toBe(true);
    const dup = await store.savePreset({
      name: 'w13c-dup',
      apiMode: 'custom',
      apiConfig: { url: 'https://dup.example.com/v1', apiKey: '', model: 'm' },
    }, 'some-other-original');
    expect(dup).toBe(false);
    expect(store.lastWriteError).toContain('已存在');
  });
});

// ---------------------------------------------------------------- IDB hydration

class FakeRequest<T> {
  result!: T;
  error: Error | null = null;
  onsuccess: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onupgradeneeded: (() => void) | null = null;
  onblocked: (() => void) | null = null;
}
class FakeTransaction {
  oncomplete: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onabort: (() => void) | null = null;
  error: Error | null = null;
  constructor(private readonly db: FakeDatabase) {}
  objectStore(_name: string): FakeObjectStore {
    return new FakeObjectStore(this.db, this);
  }
  completeSoon(): void {
    queueMicrotask(() => this.oncomplete?.());
  }
}
class FakeObjectStore {
  constructor(
    private readonly db: FakeDatabase,
    private readonly tx: FakeTransaction,
  ) {}
  private succeed<T>(value: T, completeTx: boolean): FakeRequest<T> {
    const req = new FakeRequest<T>();
    req.result = value;
    queueMicrotask(() => {
      req.onsuccess?.();
      if (completeTx) this.tx.completeSoon();
    });
    return req;
  }
  get(key: string): FakeRequest<unknown> {
    const hit = this.db.data.get(key);
    return this.succeed(hit === undefined ? undefined : structuredClone(hit), false);
  }
  put(value: unknown, key: string): FakeRequest<unknown> {
    this.db.data.set(key, structuredClone(value));
    return this.succeed(key, true);
  }
  delete(key: string): FakeRequest<unknown> {
    this.db.data.delete(key);
    return this.succeed(undefined, true);
  }
}
class FakeDatabase {
  readonly data = new Map<string, unknown>();
  private stores = new Set<string>();
  readonly objectStoreNames = {
    contains: (name: string): boolean => this.stores.has(name),
  };
  createObjectStore(name: string): void {
    this.stores.add(name);
  }
  transaction(_name: string, _mode: string): FakeTransaction {
    return new FakeTransaction(this);
  }
}
class FakeIDBFactory {
  readonly db = new FakeDatabase();
  open(_name: string, _version?: number): FakeRequest<FakeDatabase> {
    const req = new FakeRequest<FakeDatabase>();
    req.result = this.db;
    queueMicrotask(() => {
      if (!this.db.objectStoreNames.contains('kv')) {
        req.onupgradeneeded?.();
      }
      req.onsuccess?.();
    });
    return req;
  }
}

function histEntry(id: number, model: string, startedAt: number): Record<string, unknown> {
  return {
    id,
    startedAt,
    status: 'success',
    channel: 'tavern',
    kind: 'chat',
    source: '历史',
    model,
    stream: false,
    method: 'POST',
    url: 'https://relay.example.com/v1',
    requestHeaders: [],
    responseText: `done-${model}`,
  };
}

describe('W13-C API call log IDB hydration (PR-29)', () => {
  it('in-flight live entries never overwrite historical entries with the same ids', async () => {
    const factory = new FakeIDBFactory();
    factory.db.data.set('entries', [histEntry(1, 'hist-1', 1000), histEntry(2, 'hist-2', 2000)]);
    const store = new UiApiCallLogStore(50, {
      indexedDB: factory as unknown as IDBFactory,
      storage: localStorage,
    });
    // Started synchronously, before the async IDB load resolves: id 1.
    const liveId = store.start({
      channel: 'direct',
      url: 'https://live.example.com/v1',
      model: 'live-model',
    });
    expect(liveId).toBe(1);

    await new Promise(resolve => setTimeout(resolve, 30));
    await store.flushPersistence();

    const entries = store.getEntries();
    expect(entries).toHaveLength(3);
    expect(new Set(entries.map(e => e.id)).size).toBe(3);
    expect(entries.map(e => e.model).sort()).toEqual(['hist-1', 'hist-2', 'live-model']);

    // The caller's handle still finishes the live entry, not history.
    store.finish(liveId, { status: 'success', responseText: 'live done' });
    const live = store.getEntries().find(e => e.model === 'live-model')!;
    expect(live.responseText).toBe('live done');
    const hist1 = store.getEntries().find(e => e.model === 'hist-1')!;
    expect(hist1.responseText).toBe('done-hist-1');

    await store.flushPersistence();
    const persisted = factory.db.data.get('entries') as Array<Record<string, unknown>>;
    expect(persisted.map(e => e['model']).sort()).toEqual(['hist-1', 'hist-2', 'live-model']);
  });
});

// ---------------------------------------------------------------- debug export

function createDebugHostWindow(chatId: string): Record<string, unknown> {
  const store: Record<string, unknown> = {};
  return {
    SillyTavern: {
      getContext: () => ({
        chat: [],
        chatId,
        extensionSettings: store,
        eventSource: { on: () => {}, removeListener: () => {}, emit: () => {} },
        eventTypes: {
          CHAT_CHANGED: 'chat_id_changed',
          MAIN_API_CHANGED: 'apiChanged',
          GENERATION_AFTER_COMMANDS: 'gac',
          CHAT_COMPLETION_SETTINGS_READY: 'ccsr',
          GENERATION_ENDED: 'generation_ended',
          GENERATION_STOPPED: 'generation_stopped',
          MESSAGE_SENT: 'message_sent',
          MESSAGE_DELETED: 'message_deleted',
          MESSAGE_SWIPED: 'message_swiped',
          MESSAGE_EDITED: 'message_edited',
          GENERATE_AFTER_DATA: 'gad',
        },
        saveSettingsDebounced: () => {},
        saveChat: async () => {},
      }),
    },
  };
}

describe('W13-C debug export completeness (PR-28)', () => {
  let runtime: Awaited<ReturnType<typeof createUdbAppRuntime>> | null = null;

  afterEach(async () => {
    unbindUiBridge();
    if (runtime) {
      await runtime.dispose();
      runtime = null;
    }
  });

  it('full export carries globalMeta, other profiles, vector config, real apiMode, chat-fallback worldbook source, and manual clear history', async () => {
    const win = createDebugHostWindow('w13c-debug-chat');
    runtime = createUdbAppRuntime({ getWindow: () => win, mountGlobalApi: false, logger: NOOP_LOGGER });
    await runtime.start();
    bindUiBridge(runtime);

    await runtime.services.settings.withWrite(draft => {
      const profile = draft.profiles['']!;
      profile.sections['apiMode'] = 'real-mode-w13c';
      delete profile.sections['worldbookConfig'];
      profile.sections['characterSettings'] = {
        'w13c-debug-chat': { worldbookConfig: { source: 'chat-fallback-source' } },
      };
      draft.globalMeta.vectorMemoryConfigGlobal = {
        embeddingEndpoint: 'https://embed.example.com/v1',
        embeddingApiKey: 'sk-vector-secret-w13c-123456',
      };
      const other = structuredClone(profile) as typeof profile;
      other.activeTemplatePresetName = 'other-template-w13c';
      other.sections['marker'] = 'other-profile-marker';
      draft.profiles['other-profile'] = other;
    });

    const buffer = getUiLogBuffer();
    buffer.info('hello w13c');
    buffer.clear('logViewer.clearAll');

    const host = document.createElement('div');
    document.body.appendChild(host);
    let panel: ReturnType<typeof useDebugPanel> | null = null;
    const app = createApp({
      setup() {
        panel = useDebugPanel();
        return () => null;
      },
    });
    app.use(createPinia());
    app.mount(host);
    try {
      panel!.startDebug('full');
      const payload = buildDebugExportPayload_ACU([
        { timestamp: Date.now(), level: 'info', tag: 'API', message: 'hello w13c' },
      ]) as unknown as Record<string, any>;
      expect(payload['env']['apiMode']).toBe('real-mode-w13c');
      expect(payload['env']['worldbookSource']).toBe('chat-fallback-source');
      const snap = payload['settingsSnapshot'] as Record<string, any>;
      expect(snap['globalMeta']['vectorMemoryConfigGlobal']['embeddingEndpoint']).toBe('https://embed.example.com/v1');
      expect(snap['globalMeta']['vectorMemoryConfigGlobal']['embeddingApiKey']).toBe('***');
      expect(snap['vectorMemoryConfigGlobal']['embeddingEndpoint']).toBe('https://embed.example.com/v1');
      expect(snap['profiles']['other-profile']['activeTemplatePresetName']).toBe('other-template-w13c');
      expect(snap['profiles']['other-profile']['sections']['marker']).toBe('other-profile-marker');
      expect(snap['profileSummaries']['other-profile']['activeTemplatePresetName']).toBe('other-template-w13c');
      const clearHistory = payload['clearHistory'] as Array<{ reason?: string }>;
      expect(clearHistory.some(r => r.reason === 'logViewer.clearAll')).toBe(true);
      expect(JSON.stringify(payload)).not.toContain('sk-vector-secret-w13c');
    } finally {
      panel!.stopDebug();
      app.unmount();
      host.remove();
    }
  });
});

// ---------------------------------------------------------------- editor mount

describe('W13-C ApiPresetEditor awaited writes & forced model fetch (UI-01/AI-04)', () => {
  it('explicit load always refetches+logs; a failed async save surfaces the real error instead of fake success', { timeout: 60_000 }, async () => {
    const { byText, flush, mountV3 } = await import('../presentation-v3/v3-harness');
    const settings: any = {
      apiMode: 'custom',
      apiConfig: { url: 'https://alpha.test', apiKey: '', model: 'ma', max_tokens: 1000, temperature: 0.7 },
      tavernProfile: '',
      streamingEnabled: false,
      apiPresets: [
        { name: 'alpha', apiMode: 'custom', apiConfig: { url: 'https://alpha.test', apiKey: '', model: 'ma', max_tokens: 1000, temperature: 0.7 } },
        { name: 'beta', apiMode: 'custom', apiConfig: { url: 'https://beta.test', apiKey: '', model: 'beta-model', max_tokens: 60000, temperature: 1 } },
      ],
      defaultApiPresetName: 'alpha',
      apiPresetBindingsByChat: { 'chat-v3': { presetName: 'beta', updatedAt: 1 } },
      tableApiPresetOverridesByName: {},
      contentOptimizationSettings: { apiPreset: '' },
    };
    const fetchModels = vi.fn(async () => new Response(
      JSON.stringify({ data: [{ id: 'w13c-m1' }] }),
      { status: 200 },
    ));
    vi.stubGlobal('fetch', fetchModels);
    const ctx = await mountV3({
      settings,
      chatId: 'chat-v3',
      uiState: { router: { activePageId: 'api' } },
    });
    const cleanupMount = ctx.mount.__resetAcuV2MountForTests;
    try {
      const page = () => document.querySelector<HTMLElement>('[data-ub-main]')!;
      const freshBridge = await import('../../src/ui-bridge');
      const logStore = freshBridge.getUiBridge()!.apiCallLogStore;
      logStore.clear();

      byText<HTMLButtonElement>('button', '加载模型', page())!.click();
      await flush();
      expect(fetchModels).toHaveBeenCalledTimes(1);
      byText<HTMLButtonElement>('button', '加载模型', page())!.click();
      await flush();
      // force:true bypasses the 5-minute cache on the explicit second click.
      expect(fetchModels).toHaveBeenCalledTimes(2);
      expect(logStore.getEntries().filter(e => e.kind === 'models')).toHaveLength(2);

      // Make the next settings write fail for real.
      vi.spyOn(ctx.runtime.services.settings, 'withWrite').mockResolvedValue({
        ok: false,
        persisted: false,
        snapshot: ctx.runtime.services.settings.getSnapshot(),
        error: '模拟写入失败 w13c',
      });
      const nameInput = page().querySelector<HTMLInputElement>('[data-ub-row="预设名称"] input')!;
      nameInput.value = 'beta-renamed-w13c';
      nameInput.dispatchEvent(new Event('input', { bubbles: true }));
      await flush();
      byText<HTMLButtonElement>('button', '保存当前预设', page())!.click();
      await flush();
      await new Promise(resolve => setTimeout(resolve, 20));
      await flush();

      expect(page().textContent).toContain('模拟写入失败 w13c');
      expect(document.body.textContent).toContain('模拟写入失败 w13c');
      expect(document.body.textContent).not.toContain('已保存当前 API 预设');
      expect(settings.apiPresets.some((p: any) => p.name === 'beta-renamed-w13c')).toBe(false);
      expect(nameInput.value).toBe('beta-renamed-w13c');
    } finally {
      cleanupMount();
      await ctx.disposeRuntime();
    }
  });
});

beforeEach(() => {
  localStorage.clear();
  document.body.innerHTML = '';
  setActivePinia(createPinia());
  unbindUiBridge();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  unbindUiBridge();
  localStorage.clear();
});
