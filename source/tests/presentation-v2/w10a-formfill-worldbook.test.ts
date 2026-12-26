// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { NOOP_LOGGER } from '@core/contracts';
import { createUdbAppRuntime } from '@app/runtime';
import { bindUiBridge, unbindUiBridge } from '@ui-bridge';
import { normalizeApiPreset } from '../../src/domain/settings/api-preset-manager';
import { useFormFillWorldbookConfig } from '../../src/presentation-v2/composables/useFormFillWorldbookConfig';
import { useFormFillInjectionTarget } from '../../src/presentation-v2/composables/useFormFillInjectionTarget';
import { useFormFillWorldbookEntries } from '../../src/presentation-v2/composables/useFormFillWorldbookEntries';
import { useApiPresetStore } from '../../src/presentation-v2/stores/api-preset-store';

function createHostWindow(): Record<string, unknown> {
  const store: Record<string, unknown> = {};
  return {
    SillyTavern: {
      getContext: () => ({
        chat: [],
        chatId: 'chat-a',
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

interface CharacterSettingsEntry {
  worldbookConfig?: Record<string, unknown>;
  decisionRecallWorldbookConfig?: Record<string, unknown>;
}

function characterSettingsOf(runtime: Awaited<ReturnType<typeof createUdbAppRuntime>>): Record<string, CharacterSettingsEntry> {
  const sections = runtime.services.settings.getActiveProfile().sections;
  return (sections['characterSettings'] ?? {}) as Record<string, CharacterSettingsEntry>;
}

describe('W10-A per-character form-fill worldbook config (P0-11) + stable preset ids (P0-20)', () => {
  let runtime: Awaited<ReturnType<typeof createUdbAppRuntime>> | null = null;
  let avatar = 'alice.png';
  let characterName = 'Alice';

  beforeEach(() => {
    setActivePinia(createPinia());
    localStorage.clear();
    avatar = 'alice.png';
    characterName = 'Alice';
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
    const win = createHostWindow();
    runtime = createUdbAppRuntime({ getWindow: () => win, mountGlobalApi: false, logger: NOOP_LOGGER });
    await runtime.start();
    bindUiBridge(runtime);
    vi.spyOn(runtime.services.host, 'getChatId').mockImplementation(() => 'chat-a');
    vi.spyOn(runtime.services.host, 'getCharacterAvatar').mockImplementation(() => avatar);
    vi.spyOn(runtime.services.host, 'getCharacterId').mockImplementation(() => '42');
    vi.spyOn(runtime.services.host, 'getCurrentCharacter').mockImplementation(() =>
      ({ id: '42', name: characterName, raw: { avatar } }) as never);
    return runtime;
  }

  async function seedWorldbookSettings(): Promise<void> {
    const rt = runtime!;
    await rt.services.settings.withWrite(draft => {
      const profile = draft.profiles['']!;
      profile.sections['characterSettings'] = {
        'char:alice.png': {
          worldbookConfig: {
            source: 'manual',
            manualSelection: ['AliceBook'],
            enabledEntries: { AliceBook: [1] },
            injectionTarget: 'AliceBook',
          },
          decisionRecallWorldbookConfig: { source: 'manual', manualSelection: ['RecallBook'] },
        },
        'char:bob.png': {
          worldbookConfig: {
            source: 'character',
            manualSelection: [],
            enabledEntries: {},
            injectionTarget: 'character',
          },
        },
      };
      profile.sections['worldbookConfig'] = {
        source: 'character',
        manualSelection: ['ProfileBook'],
        enabledEntries: {},
        injectionTarget: 'ProfileBook',
      };
    });
  }

  it('reads per-character source/selection/injection target, falling back to the profile-wide config', async () => {
    await setupRuntime();
    await seedWorldbookSettings();

    const config = useFormFillWorldbookConfig();
    const injection = useFormFillInjectionTarget();

    avatar = 'alice.png'; characterName = 'Alice';
    config.refreshFromSettings();
    injection.refreshFromSettings();
    expect(config.source.value).toBe('manual');
    expect(config.manualSelection.value).toEqual(['AliceBook']);
    expect(injection.target.value).toBe('AliceBook');

    avatar = 'bob.png'; characterName = 'Bob';
    config.refreshFromSettings();
    injection.refreshFromSettings();
    expect(config.source.value).toBe('character');
    expect(config.manualSelection.value).toEqual([]);
    expect(injection.target.value).toBe('character');

    avatar = 'carol.png'; characterName = 'Carol';
    config.refreshFromSettings();
    injection.refreshFromSettings();
    expect(config.source.value).toBe('character');
    expect(config.manualSelection.value).toEqual(['ProfileBook']);
    expect(injection.target.value).toBe('ProfileBook');
  });

  it('writes source/selection/target/entry toggles to the current character only', async () => {
    const rt = await setupRuntime();
    await seedWorldbookSettings();

    avatar = 'bob.png'; characterName = 'Bob';
    const config = useFormFillWorldbookConfig();
    config.refreshFromSettings();
    config.setSource('manual');
    config.setManualSelection(['BobBook']);
    await vi.waitFor(() => {
      expect(characterSettingsOf(rt)['char:bob.png']?.worldbookConfig?.['manualSelection']).toEqual(['BobBook']);
    });

    const injection = useFormFillInjectionTarget();
    injection.setTarget('BobBook');
    await vi.waitFor(() => {
      expect(characterSettingsOf(rt)['char:bob.png']?.worldbookConfig?.['injectionTarget']).toBe('BobBook');
    });

    avatar = 'alice.png'; characterName = 'Alice';
    const entries = useFormFillWorldbookEntries();
    entries.toggleEntry('AliceBook', 7, true);
    await vi.waitFor(() => {
      expect(characterSettingsOf(rt)['char:alice.png']?.worldbookConfig?.['enabledEntries']).toEqual({
        AliceBook: [1, 7],
      });
    });

    const settings = characterSettingsOf(rt);
    // Other character + sibling fields + profile-wide fallback are untouched.
    expect(settings['char:alice.png']?.worldbookConfig).toMatchObject({
      source: 'manual',
      manualSelection: ['AliceBook'],
      injectionTarget: 'AliceBook',
    });
    expect(settings['char:alice.png']?.decisionRecallWorldbookConfig).toEqual({
      source: 'manual',
      manualSelection: ['RecallBook'],
    });
    expect(settings['char:bob.png']?.worldbookConfig).toMatchObject({ source: 'manual' });
    const sections = rt.services.settings.getActiveProfile().sections;
    expect(sections['worldbookConfig']).toMatchObject({
      manualSelection: ['ProfileBook'],
      injectionTarget: 'ProfileBook',
    });
  });

  it('P0-20: editing/renaming a preset preserves its canonical preset_* id and feature bindings', async () => {
    const rt = await setupRuntime();
    await rt.services.settings.withWrite(draft => {
      const profile = draft.profiles['']!;
      profile.apiPresets = [normalizeApiPreset({
        id: 'preset_main',
        name: 'Main',
        protocol: 'openai',
        endpoint: 'https://example.com/v1',
        apiKey: 'sk-main',
        model: 'model-1',
        topP: 0.66,
      })];
      profile.activeApiPresetId = 'preset_main';
      profile.featurePresetIds = { table: 'preset_main', plot: 'preset_main' };
      profile.sections['defaultApiPresetName'] = 'Main';
      profile.sections['apiConfig'] = { url: 'https://example.com/v1', apiKey: 'sk-main', model: 'model-1' };
    });

    const store = useApiPresetStore();
    store.refreshFromSettings();
    expect(store.presets[0]?.id).toBe('preset_main');
    expect(store.presets[0]?.apiConfig.topP).toBe(0.66);

    const edited = {
      ...store.presets[0]!,
      apiConfig: { ...store.presets[0]!.apiConfig, model: 'model-2' },
    };
    expect(await store.savePreset(edited, 'Main')).toBe(true);
    let profile = rt.services.settings.getActiveProfile();
    expect(profile.apiPresets[0]?.id).toBe('preset_main');
    expect(profile.apiPresets[0]?.model).toBe('model-2');
    expect(profile.apiPresets[0]?.topP).toBe(0.66);
    expect(profile.featurePresetIds).toMatchObject({ table: 'preset_main', plot: 'preset_main' });

    const renamed = { ...edited, name: 'Renamed', apiConfig: { ...edited.apiConfig, model: 'model-3' } };
    expect(await store.savePreset(renamed, 'Main')).toBe(true);
    profile = rt.services.settings.getActiveProfile();
    expect(profile.apiPresets[0]?.id).toBe('preset_main');
    expect(profile.apiPresets[0]?.name).toBe('Renamed');
    expect(profile.featurePresetIds).toMatchObject({ table: 'preset_main', plot: 'preset_main' });
    expect(profile.activeApiPresetId).toBe('preset_main');
  });
});
