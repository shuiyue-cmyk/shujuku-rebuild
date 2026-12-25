/**
 * API preset store: chat-bound projection, write-failure reporting,
 * rename/delete reference cleanup, default-preset isolation, SSRF guard.
 *
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { NOOP_LOGGER } from '@core/contracts';
import { createUdbAppRuntime } from '@app/runtime';
import { normalizeApiPreset } from '../../../src/domain/settings/api-preset-manager';
import { bindUiBridge, unbindUiBridge } from '@ui-bridge';
import { useApiPresetStore, type AcuV2ApiPreset } from '../../../src/presentation-v2/stores/api-preset-store';
import { apiPresetFromDraft, createEmptyApiPresetDraft } from '../../../src/presentation-v2/composables/useApiPresetManagement';

function createHostWindow(chatId: string): Record<string, unknown> {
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
          GENERATE_AFTER_DATA: 'gad',
        },
        saveSettingsDebounced: () => {},
        saveChat: async () => {},
      }),
    },
  };
}

function acuPreset(name: string, model: string): AcuV2ApiPreset {
  return {
    name,
    apiMode: 'custom',
    apiConfig: {
      url: `https://${name}.example.com/v1`,
      apiKey: `${name}-key`,
      model,
      max_tokens: 1000,
      temperature: 0.7,
      customApiFormat: 'openai_compat',
      sendChannel: 'tavern',
    },
  };
}

describe('api-preset-store (W1-F)', () => {
  let runtime: Awaited<ReturnType<typeof createUdbAppRuntime>> | null = null;
  let activeChatId = 'chat-a';

  beforeEach(() => {
    setActivePinia(createPinia());
    localStorage.clear();
    activeChatId = 'chat-a';
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    unbindUiBridge();
    if (runtime) {
      await runtime.dispose();
      runtime = null;
    }
  });

  async function setupRuntime(): Promise<Awaited<ReturnType<typeof createUdbAppRuntime>>> {
    const win = createHostWindow('chat-a');
    runtime = createUdbAppRuntime({ getWindow: () => win, mountGlobalApi: false, logger: NOOP_LOGGER });
    await runtime.start();
    bindUiBridge(runtime);
    vi.spyOn(runtime.services.host, 'getChatId').mockImplementation(() => activeChatId);
    return runtime;
  }

  async function seedPresets(): Promise<void> {
    const rt = runtime!;
    await rt.services.settings.withWrite(draft => {
      const profile = draft.profiles['']!;
      profile.apiPresets = [acuPreset('alpha', 'alpha-model'), acuPreset('beta', 'beta-model')].map(p =>
        normalizeApiPreset({
          id: p.name,
          name: p.name,
          protocol: 'openai',
          endpoint: p.apiConfig.url,
          apiKey: p.apiConfig.apiKey,
          model: p.apiConfig.model,
        }),
      );
      profile.activeApiPresetId = 'alpha';
      profile.featurePresetIds = { table: 'alpha', plot: 'beta' };
      profile.sections['apiPresets'] = [acuPreset('alpha', 'alpha-model'), acuPreset('beta', 'beta-model')];
      profile.sections['defaultApiPresetName'] = 'alpha';
      profile.sections['apiPresetBindingsByChat'] = {
        'chat-a': { presetName: 'alpha', updatedAt: 1 },
        'chat-b': { presetName: 'beta', updatedAt: 1 },
      };
      profile.sections['apiConfig'] = acuPreset('alpha', 'alpha-model').apiConfig;
      profile.sections['tableApiPreset'] = 'alpha';
      profile.sections['plotApiPreset'] = 'beta';
      profile.sections['tokenSavings'] = { compressionPreset: 'alpha', auditPreset: 'beta' };
      profile.sections['contentOptimizationSettings'] = { apiPreset: 'beta' };
      profile.sections['tableApiPresetOverridesByName'] = { Sheet1: 'beta', Sheet2: 'alpha' };
      profile.sections['plotTaskApiPresetOverridesById'] = { task1: 'beta' };
      profile.sections['vectorMemoryConfigGlobal'] = { keywordApiPreset: 'alpha' };
      draft.globalMeta.vectorMemoryConfigGlobal = { keywordApiPreset: 'alpha' };
    });
  }

  it('projects the chat-bound preset into runtime settings on chat switch (not just display)', async () => {
    const rt = await setupRuntime();
    await seedPresets();
    const store = useApiPresetStore();
    store.refreshFromSettings();
    expect(store.activePresetName).toBe('alpha');
    expect(rt.services.settings.resolveApiPreset()?.name).toBe('alpha');

    activeChatId = 'chat-b';
    const ok = await store.projectBoundPresetForCurrentChat();
    expect(ok).toBe(true);
    expect(store.activePresetName).toBe('beta');
    expect(rt.services.settings.getActiveProfile().activeApiPresetId).toBe('beta');
    expect(rt.services.settings.resolveApiPreset()?.name).toBe('beta');
    const sections = rt.services.settings.getActiveProfile().sections;
    expect((sections['apiConfig'] as { model: string }).model).toBe('beta-model');
  });

  it('unbound new chat falls back to the star default and clears sticky selection', async () => {
    const rt = await setupRuntime();
    await seedPresets();
    const store = useApiPresetStore();
    store.refreshFromSettings();
    await store.setActivePresetForCurrentChat('beta');
    expect(rt.services.settings.getActiveProfile().activeApiPresetId).toBe('beta');
    expect(store.selectedPresetName).toBe('beta');

    activeChatId = 'chat-new';
    store.refreshFromSettings();
    expect(store.selectedPresetName).toBe('');
    expect(store.activePresetName).toBe('alpha');
    // Auto-projection fires from refresh on chat change.
    await vi.waitFor(() => {
      expect(rt.services.settings.getActiveProfile().activeApiPresetId).toBe('alpha');
    });
  });

  it('setDefaultPreset only writes the default name and never moves the active preset', async () => {
    const rt = await setupRuntime();
    await seedPresets();
    const store = useApiPresetStore();
    store.refreshFromSettings();
    const ok = await store.setDefaultPreset('beta');
    expect(ok).toBe(true);
    const profile = rt.services.settings.getActiveProfile();
    expect(profile.sections['defaultApiPresetName']).toBe('beta');
    expect(profile.activeApiPresetId).toBe('alpha');
    expect((profile.sections['apiConfig'] as { model: string }).model).toBe('alpha-model');
  });

  it('reports withWrite failure: savePreset returns false, surfaces error, and keeps old state', async () => {
    const rt = await setupRuntime();
    await seedPresets();
    const store = useApiPresetStore();
    store.refreshFromSettings();
    vi.spyOn(rt.services.settings, 'withWrite').mockResolvedValueOnce({
      ok: false,
      persisted: false,
      snapshot: rt.services.settings.getSnapshot(),
      error: 'QuotaExceededError',
    } as never);

    const ok = await store.savePreset(acuPreset('gamma', 'gamma-model'));
    expect(ok).toBe(false);
    expect(store.lastWriteError).toContain('QuotaExceededError');
    expect(rt.services.settings.listApiPresets().some(p => p.name === 'gamma')).toBe(false);
    expect(store.presets.some(p => p.name === 'gamma')).toBe(false);
  });

  it('rename updates featurePresetIds and every section reference', async () => {
    const rt = await setupRuntime();
    await seedPresets();
    const store = useApiPresetStore();
    store.refreshFromSettings();
    const renamed = acuPreset('beta', 'beta-model');
    renamed.name = 'beta2';
    const ok = await store.savePreset(renamed, 'beta');
    expect(ok).toBe(true);

    const profile = rt.services.settings.getActiveProfile();
    expect(profile.featurePresetIds.plot).toBe('beta2');
    expect(profile.featurePresetIds.table).toBe('alpha');
    const s = profile.sections;
    expect(s['plotApiPreset']).toBe('beta2');
    expect((s['tokenSavings'] as Record<string, string>).auditPreset).toBe('beta2');
    expect((s['contentOptimizationSettings'] as Record<string, string>).apiPreset).toBe('beta2');
    expect((s['tableApiPresetOverridesByName'] as Record<string, string>)['Sheet1']).toBe('beta2');
    expect((s['plotTaskApiPresetOverridesById'] as Record<string, string>)['task1']).toBe('beta2');
    expect((s['vectorMemoryConfigGlobal'] as Record<string, string>).keywordApiPreset).toBe('alpha');
    const bindings = s['apiPresetBindingsByChat'] as Record<string, { presetName: string }>;
    expect(bindings['chat-b']?.presetName).toBe('beta2');
  });

  it('deleting an unrelated preset keeps the active preset; deleting the active one reprojects', async () => {
    const rt = await setupRuntime();
    await seedPresets();
    const store = useApiPresetStore();
    store.refreshFromSettings();
    // chat-a is bound/active on alpha. Delete beta (unrelated to chat-a runtime).
    expect(await store.deletePreset('beta')).toBe(true);
    let profile = rt.services.settings.getActiveProfile();
    expect(profile.activeApiPresetId).toBe('alpha');
    expect((profile.sections['apiConfig'] as { model: string }).model).toBe('alpha-model');
    expect(profile.featurePresetIds.plot).toBeUndefined();
    expect((profile.sections['tokenSavings'] as Record<string, string>).auditPreset).toBe('');

    // Now create gamma, bind chat-a to it, then delete it: must reproject to default alpha.
    expect(await store.savePreset(acuPreset('gamma', 'gamma-model'))).toBe(true);
    expect(await store.setActivePresetForCurrentChat('gamma')).toBe(true);
    expect(rt.services.settings.getActiveProfile().activeApiPresetId).toBe('gamma');
    expect(await store.deletePreset('gamma')).toBe(true);
    profile = rt.services.settings.getActiveProfile();
    expect(profile.activeApiPresetId).toBe('alpha');
    expect((profile.sections['apiConfig'] as { model: string }).model).toBe('alpha-model');
  });

  it('testConnectionForConfig rejects cloud-metadata/non-HTTP endpoints before calling the gateway, while allowing LAN relays', async () => {
    const rt = await setupRuntime();
    await seedPresets();
    const testSpy = vi.spyOn(rt.services.ai, 'testConnection').mockResolvedValue({
      ok: true,
      latencyMs: 5,
    });
    const store = useApiPresetStore();
    const metaResult = await store.testConnectionForConfig({
      url: 'http://169.254.169.254/latest/meta-data',
      apiKey: 'k',
      model: 'm',
    });
    expect(metaResult.ok).toBe(false);
    expect(metaResult.error).toBeTruthy();
    expect(testSpy).not.toHaveBeenCalled();

    const lanResult = await store.testConnectionForConfig({
      url: 'http://192.168.1.5:8080/v1',
      apiKey: 'k',
      model: 'm',
    });
    expect(lanResult.ok).toBe(true);
    expect(testSpy).toHaveBeenCalledTimes(1);
  });

  it('apiPresetFromDraft clamps temperature into 0..2', () => {
    const draft = createEmptyApiPresetDraft();
    draft.name = 't';
    draft.url = 'https://example.com/v1';
    draft.model = 'm';
    draft.temperature = 999;
    expect(apiPresetFromDraft(draft).apiConfig.temperature).toBe(2);
    draft.temperature = -3;
    expect(apiPresetFromDraft(draft).apiConfig.temperature).toBe(0);
    draft.temperature = 0.73;
    expect(apiPresetFromDraft(draft).apiConfig.temperature).toBe(0.73);
  });

  it('loadModelsForConfig caches success per store instance and force bypasses it', async () => {
    await setupRuntime();
    const store = useApiPresetStore();
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ data: [{ id: 'm1' }, { id: 'm2' }] }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const cfg = { url: 'https://models.example.com/v1', apiKey: 'sekrit', customApiFormat: 'openai_compat', sendChannel: 'direct' as const };

    expect(await store.loadModelsForConfig(cfg)).toBe(true);
    expect(store.modelOptions).toEqual(['m1', 'm2']);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    expect(await store.loadModelsForConfig(cfg)).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    expect(await store.loadModelsForConfig(cfg, { force: true })).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
