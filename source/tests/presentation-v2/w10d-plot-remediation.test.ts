// @vitest-environment jsdom
/**
 * W10-D remediation tests (presentation layer) — PW-10 defaults and PW-13
 * single-object preset import duplicate-name confirmation.
 * Harness mirrors `w4c-plot-preset-ui.test.ts`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { createUdbAppRuntime } from '@app/runtime';
import { bindUiBridge, unbindUiBridge } from '@ui-bridge';
import {
  getDefaultPlotPresetRawForV2,
  getDefaultPlotRateValueForV2,
  usePlotPresetStore,
} from '../../src/presentation-v2/stores/plot-preset-store';
import { useDialogStore } from '../../src/presentation-v2/stores/dialog-store';
import { usePlotPresetManagement } from '../../src/presentation-v2/composables/usePlotPresetManagement';

function createHostWindow(chatId = 'w10d-chat'): Record<string, unknown> {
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

describe('W10-D plot preset store defaults & import confirmation', () => {
  let activeRuntime: Awaited<ReturnType<typeof createUdbAppRuntime>> | null = null;

  beforeEach(() => {
    setActivePinia(createPinia());
    localStorage.clear();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    unbindUiBridge();
    if (activeRuntime) {
      await activeRuntime.dispose();
      activeRuntime = null;
    }
  });

  async function setupRuntime(chatId = 'w10d-chat') {
    const win = createHostWindow(chatId);
    const runtime = createUdbAppRuntime({
      getWindow: () => win,
      mountGlobalApi: false,
    });
    await runtime.start();
    bindUiBridge(runtime);
    activeRuntime = runtime;
    return runtime;
  }

  async function seedPlotSettings(
    runtime: Awaited<ReturnType<typeof createUdbAppRuntime>>,
    promptPresets: Record<string, unknown>[],
    lastUsedPresetName = 'DupPreset',
  ): Promise<void> {
    await runtime.services.settings.withWrite(draft => {
      draft.profiles['']!.sections['plotSettings'] = {
        enabled: true,
        promptPresets,
        lastUsedPresetName,
      };
    });
  }

  function readPersistedPresets(
    runtime: Awaited<ReturnType<typeof createUdbAppRuntime>>,
  ): Record<string, unknown>[] {
    const sections = runtime.services.settings.getActiveProfile().sections;
    const plotSettings = sections['plotSettings'] as Record<string, unknown>;
    return (plotSettings['promptPresets'] as Record<string, unknown>[]) ?? [];
  }

  it('PW-10: new-preset defaults are recallCount 25 and rateErotic 0', () => {
    expect(getDefaultPlotRateValueForV2('recallCount')).toBe(25);
    expect(getDefaultPlotRateValueForV2('rateErotic')).toBe(0);
    const raw = getDefaultPlotPresetRawForV2();
    expect(raw['recallCount']).toBe(25);
    expect(raw['rateErotic']).toBe(0);
  });

  it('PW-13: single-object import of an existing name goes through the overwrite confirmation', async () => {
    const runtime = await setupRuntime();
    await seedPlotSettings(runtime, [
      {
        id: 'dup_existing',
        name: 'DupPreset',
        description: 'ORIGINAL',
        finalSystemDirective: 'ORIGINAL-DIRECTIVE',
        plotTasks: [
          { id: 'orig_task', name: 'Orig', enabled: true, stage: 1, order: 0, prompt: 'ORIGINAL-GO', extractTags: 'plot' },
        ],
      },
    ]);

    const store = usePlotPresetStore();
    store.refreshFromSettings();
    expect(store.presets.map(p => p.name)).toContain('DupPreset');

    const management = usePlotPresetManagement();
    const dialog = useDialogStore();
    const confirmSpy = vi.spyOn(dialog, 'confirm').mockResolvedValue(false);

    const singleObjectJson = JSON.stringify({
      id: 'dup_vnext',
      name: 'DupPreset',
      finalSystemDirective: 'REPLACED-DIRECTIVE',
      tasks: [
        { id: 'new_task', name: 'New', enabled: true, stage: 1, order: 0, prompt: 'NEW-GO', extractTags: 'plot' },
      ],
    });

    // Declined confirmation: nothing is overwritten.
    const declined = await management.importFromJsonText(singleObjectJson);
    expect(declined).toBe(false);
    expect(confirmSpy).toHaveBeenCalledTimes(1);
    expect(confirmSpy).toHaveBeenCalledWith(expect.objectContaining({
      title: '覆盖同名预设',
      confirmLabel: '覆盖导入',
    }));
    let persisted = readPersistedPresets(runtime).filter(p => p['name'] === 'DupPreset');
    expect(persisted).toHaveLength(1);
    expect(persisted[0]?.['description']).toBe('ORIGINAL');
    expect(persisted[0]?.['finalSystemDirective']).toBe('ORIGINAL-DIRECTIVE');

    // Confirmed confirmation: the import proceeds and replaces the preset.
    confirmSpy.mockResolvedValue(true);
    const accepted = await management.importFromJsonText(singleObjectJson);
    expect(accepted).toBe(true);
    expect(confirmSpy).toHaveBeenCalledTimes(2);
    persisted = readPersistedPresets(runtime).filter(p => p['name'] === 'DupPreset');
    expect(persisted).toHaveLength(1);
    expect(persisted[0]?.['finalSystemDirective']).toBe('REPLACED-DIRECTIVE');
  });

  it('PW-13: single-object import of a new name needs no confirmation', async () => {
    const runtime = await setupRuntime();
    await seedPlotSettings(runtime, [
      {
        id: 'existing',
        name: 'Existing',
        plotTasks: [
          { id: 't', name: 'T', enabled: true, stage: 1, order: 0, prompt: 'GO', extractTags: 'plot' },
        ],
      },
    ], 'Existing');

    const store = usePlotPresetStore();
    store.refreshFromSettings();
    const management = usePlotPresetManagement();
    const dialog = useDialogStore();
    const confirmSpy = vi.spyOn(dialog, 'confirm').mockResolvedValue(false);

    const imported = await management.importFromJsonText(JSON.stringify({
      id: 'fresh_vnext',
      name: 'FreshPreset',
      tasks: [
        { id: 't1', name: 'T', enabled: true, stage: 1, order: 0, prompt: 'GO', extractTags: 'plot' },
      ],
    }));
    expect(imported).toBe(true);
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(readPersistedPresets(runtime).map(p => p['name'])).toContain('FreshPreset');
  });
});
