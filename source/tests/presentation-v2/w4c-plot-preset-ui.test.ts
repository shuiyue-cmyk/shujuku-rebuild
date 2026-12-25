// @vitest-environment jsdom
/**
 * W4-C regression tests — Plot preset store & plot task editing UI.
 *
 * Covers:
 * - P0-F3: raw preset/task/segment fields survive load → edit → save
 *   (description, triggerWhen, mergeStrategy, finalDirectiveTemplate,
 *   taskApiPreset, contextTurns, context rules, segment
 *   deletable/mainSlot/isMain/isMain2 + unknown extras) and the persisted
 *   entry stays in UI (`plotTasks`) shape instead of being rewritten as a
 *   normalized domain copy.
 * - P0-F4: chat-scoped preset selection no longer bounces back to the
 *   global default while the bindings write is in flight, and never
 *   overwrites the global default (lastUsedPresetName / activePresetId).
 * - withWrite failure honesty: save/bind/import report failure (toast +
 *   false/null) and roll back instead of claiming success.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { NOOP_LOGGER } from '@core/contracts';
import { createUdbAppRuntime } from '@app/runtime';
import { bindUiBridge, unbindUiBridge } from '@ui-bridge';
import {
  getDefaultPlotPresetRawForV2,
  usePlotPresetStore,
} from '../../src/presentation-v2/stores/plot-preset-store';
import { usePlotPresetManagement } from '../../src/presentation-v2/composables/usePlotPresetManagement';
import { usePlotTaskEditing } from '../../src/presentation-v2/composables/usePlotTaskEditing';
import { useToastStore } from '../../src/presentation-v2/stores/toast-store';

function createHostWindow(chatId = 'w4c-chat'): Record<string, unknown> {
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

function richPreset(name: string): Record<string, unknown> {
  return {
    name,
    description: 'preset 级描述',
    contextTurns: 7,
    contextExtractRules: [{ start: '<keep', end: '</keep>' }],
    contextExcludeRules: [{ start: '<thinking', end: '</thinking>' }],
    customPresetField: { nested: [1, 2, 3] },
    rateMain: 2,
    finalSystemDirective: 'FIN $8',
    plotTasks: [
      {
        id: 'rich_task',
        name: 'Rich Task',
        enabled: true,
        stage: 2,
        order: 0,
        promptGroup: [
          { id: 'seg_sys', name: '系统段', role: 'SYSTEM', content: 'SYS', deletable: false, mainSlot: 'A', isMain: true, customSegField: 7 },
          { role: 'USER', content: 'USR', deletable: true, mainSlot: 'B', isMain2: true },
          { role: 'USER', content: 'EXTRA', deletable: true, isMain: true },
        ],
        extractTags: 'plot',
        extractInjectTags: 'inject',
        description: 'task desc',
        triggerWhen: 'when poison',
        mergeStrategy: 'replace',
        finalDirectiveTemplate: 'FDTPL',
        taskApiPreset: 'api-fast',
        customTaskField: 'keep-me',
        minLength: 5,
        maxRetries: 4,
        agentControl: {
          enabled: true,
          selectable: true,
          customAgentField: 'ac-keep',
          dependsOnTaskIds: [],
          blocksTaskIds: [],
        },
      },
    ],
  };
}

describe('W4-C plot preset store & task editing', () => {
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

  async function setupRuntime(chatId = 'w4c-chat') {
    const win = createHostWindow(chatId);
    const runtime = createUdbAppRuntime({
      getWindow: () => win,
      mountGlobalApi: false,
      logger: NOOP_LOGGER,
    });
    await runtime.start();
    bindUiBridge(runtime);
    activeRuntime = runtime;
    return runtime;
  }

  async function seedPlotSettings(
    runtime: Awaited<ReturnType<typeof createUdbAppRuntime>>,
    promptPresets: Record<string, unknown>[],
    lastUsedPresetName = 'PresetA',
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

  function readSections(
    runtime: Awaited<ReturnType<typeof createUdbAppRuntime>>,
  ): Record<string, unknown> {
    return runtime.services.settings.getActiveProfile().sections;
  }

  it('P0-F4: chat-scoped selection applies immediately (no bounce) and never touches the global default', async () => {
    const runtime = await setupRuntime('w4c-chat');
    await seedPlotSettings(runtime, [richPreset('PresetA'), richPreset('PresetB')]);
    const store = usePlotPresetStore();
    store.refreshFromSettings();
    expect(store.defaultPresetName).toBe('PresetA');
    expect(store.activePresetName).toBe('PresetA');

    const globalSpy = vi.spyOn(runtime.services.plot, 'setActivePreset');

    const pending = store.setActivePresetForCurrentChat('PresetB');
    // Synchronous optimistic state: already the requested preset, even
    // though the bindings write has not settled yet.
    expect(store.activePresetName).toBe('PresetB');

    await expect(pending).resolves.toBe(true);
    expect(store.activePresetName).toBe('PresetB');
    expect(store.defaultPresetName).toBe('PresetA');

    const sections = readSections(runtime);
    const bindings = sections['plotPresetBindingsByChat'] as Record<string, unknown>;
    expect(bindings['w4c-chat']).toBe('PresetB');
    const legacyBindings = sections['plotPresetBindings'] as Record<string, unknown>;
    expect(legacyBindings['w4c-chat']).toBe('PresetB');
    // Global default untouched by the chat-scoped choice.
    const plotSettings = sections['plotSettings'] as Record<string, unknown>;
    expect(plotSettings['lastUsedPresetName']).toBe('PresetA');
    expect(globalSpy).not.toHaveBeenCalled();
    expect(runtime.services.plot.getActivePreset().name).toBe('PresetB');

    // Clearing the chat binding falls back to the global default.
    await expect(store.setActivePresetForCurrentChat('')).resolves.toBe(true);
    expect(store.activePresetName).toBe('PresetA');
    const afterClear = readSections(runtime);
    const cleared = afterClear['plotPresetBindingsByChat'] as Record<string, unknown>;
    expect(cleared['w4c-chat']).toBeUndefined();
    expect((afterClear['plotSettings'] as Record<string, unknown>)['lastUsedPresetName']).toBe('PresetA');
  });

  it('setDefaultPreset is the only path that moves the global default', async () => {
    const runtime = await setupRuntime('w4c-chat');
    await seedPlotSettings(runtime, [richPreset('PresetA'), richPreset('PresetB')]);
    const store = usePlotPresetStore();
    store.refreshFromSettings();

    await expect(store.setDefaultPreset('PresetB')).resolves.toBe(true);
    expect(store.defaultPresetName).toBe('PresetB');
    const sections = readSections(runtime);
    expect((sections['plotSettings'] as Record<string, unknown>)['lastUsedPresetName']).toBe('PresetB');
    const plotPresetsSection = sections['plotPresets'] as Record<string, unknown>;
    expect(String(plotPresetsSection['activePresetId'])).toContain('PresetB');

    // A subsequent chat-scoped choice must not move it again.
    await expect(store.setActivePresetForCurrentChat('PresetA')).resolves.toBe(true);
    expect(store.defaultPresetName).toBe('PresetB');
    expect((readSections(runtime)['plotSettings'] as Record<string, unknown>)['lastUsedPresetName']).toBe('PresetB');
  });

  it('P0-F3: edit round-trip through the management drawer preserves every raw field', async () => {
    const runtime = await setupRuntime('w4c-chat');
    await seedPlotSettings(runtime, [richPreset('Rich'), richPreset('Other')]);
    const store = usePlotPresetStore();
    store.refreshFromSettings();
    const management = usePlotPresetManagement();

    management.openEdit('Rich');
    expect(management.taskEditing.tasks.value).toHaveLength(1);
    expect(management.taskEditing.currentTask.value?.description).toBe('task desc');
    expect(management.contextRules.excludeRules).toEqual([{ start: '<thinking', end: '</thinking>' }]);

    const saved = await management.saveDraft();
    expect(saved).toBe(true);

    const persisted = readPersistedPresets(runtime).find(p => p['name'] === 'Rich');
    expect(persisted).toBeDefined();
    // Preset-level raw fields.
    expect(persisted?.['description']).toBe('preset 级描述');
    expect(persisted?.['contextTurns']).toBe(7);
    expect(persisted?.['contextExtractRules']).toEqual([{ start: '<keep', end: '</keep>' }]);
    expect(persisted?.['contextExcludeRules']).toEqual([{ start: '<thinking', end: '</thinking>' }]);
    expect(persisted?.['customPresetField']).toEqual({ nested: [1, 2, 3] });
    expect(persisted?.['finalSystemDirective']).toBe('FIN $8');
    // The persisted entry stays in UI shape — not rewritten to `tasks`.
    expect(Array.isArray(persisted?.['plotTasks'])).toBe(true);

    const task = (persisted?.['plotTasks'] as Record<string, unknown>[])[0]!;
    expect(task['description']).toBe('task desc');
    expect(task['triggerWhen']).toBe('when poison');
    expect(task['mergeStrategy']).toBe('replace');
    expect(task['finalDirectiveTemplate']).toBe('FDTPL');
    expect(task['taskApiPreset']).toBe('api-fast');
    expect(task['customTaskField']).toBe('keep-me');
    expect(task['minLength']).toBe(5);
    expect(task['minResponseLength']).toBe(5);
    expect((task['agentControl'] as Record<string, unknown>)['customAgentField']).toBe('ac-keep');

    const segments = task['promptGroup'] as Record<string, unknown>[];
    expect(segments[0]).toMatchObject({
      id: 'seg_sys', name: '系统段', deletable: false, mainSlot: 'A', isMain: true, customSegField: 7,
    });
    expect(segments[1]).toMatchObject({ deletable: true, mainSlot: 'B', isMain2: true });
    // Standalone isMain (no mainSlot) survives serialization too.
    expect(segments[2]).toMatchObject({ isMain: true });
    expect(segments[2]?.['mainSlot']).toBeUndefined();

    // The unrelated preset is untouched by the save.
    const other = readPersistedPresets(runtime).find(p => p['name'] === 'Other');
    expect(other?.['description']).toBe('preset 级描述');
  });

  it('P0-F3: domain-shaped presets (tasks, JSON-string rules) load and save without losing tasks or rules', async () => {
    const runtime = await setupRuntime('w4c-chat');
    const domainShaped: Record<string, unknown> = {
      name: 'DomainShape',
      contextTurns: 4,
      contextExcludeRules: JSON.stringify([{ start: '<secret', end: '</secret>' }]),
      tasks: [
        {
          id: 'dt',
          name: 'Domain Task',
          enabled: true,
          stage: 1,
          order: 0,
          prompt: 'P',
          promptGroup: [{ role: 'user', content: 'hello', deletable: false, mainSlot: 'A' }],
          extractTags: 'plot',
          description: 'domain desc',
        },
      ],
    };
    await seedPlotSettings(runtime, [domainShaped]);
    const store = usePlotPresetStore();
    store.refreshFromSettings();
    const management = usePlotPresetManagement();

    management.openEdit('DomainShape');
    expect(management.taskEditing.tasks.value).toHaveLength(1);
    expect(management.taskEditing.currentTask.value?.name).toBe('Domain Task');
    expect(management.contextRules.excludeRules).toEqual([{ start: '<secret', end: '</secret>' }]);

    await expect(management.saveDraft()).resolves.toBe(true);
    const persisted = readPersistedPresets(runtime).find(p => p['name'] === 'DomainShape');
    const tasks = persisted?.['plotTasks'] as Record<string, unknown>[];
    expect(tasks).toHaveLength(1);
    expect(tasks[0]?.['description']).toBe('domain desc');
    expect(persisted?.['contextTurns']).toBe(4);
    expect(persisted?.['contextExcludeRules']).toEqual([{ start: '<secret', end: '</secret>' }]);
  });

  it('usePlotTaskEditing round-trips unknown task/segment/agentControl fields', () => {
    const editing = usePlotTaskEditing();
    editing.loadFromRaw([
      {
        id: 't1',
        name: 'T1',
        description: 'd',
        triggerWhen: 'w',
        mergeStrategy: 'replace',
        finalDirectiveTemplate: 'fdt',
        presetId: 'api-only-preset-id',
        weirdTaskKey: { deep: true },
        promptGroup: [
          { role: 'SYSTEM', content: 's', deletable: false, mainSlot: '', isMain: true, legacySegId: 'x1' },
        ],
        agentControl: { enabled: true, weirdAcKey: 42 },
      },
    ], 'directive');
    const raw = editing.serializeIntoPresetRaw({ name: 'RoundTrip', contextTurns: 9 });
    expect(raw['contextTurns']).toBe(9);
    expect(raw['finalSystemDirective']).toBe('directive');
    const task = (raw['plotTasks'] as Record<string, unknown>[])[0]!;
    expect(task['taskApiPreset']).toBe('api-only-preset-id');
    expect(task['weirdTaskKey']).toEqual({ deep: true });
    expect(task['mergeStrategy']).toBe('replace');
    expect(task['finalDirectiveTemplate']).toBe('fdt');
    const seg = (task['promptGroup'] as Record<string, unknown>[])[0]!;
    expect(seg).toMatchObject({ legacySegId: 'x1', deletable: false, isMain: true });
    expect(seg['mainSlot']).toBeUndefined();
    expect((task['agentControl'] as Record<string, unknown>)['weirdAcKey']).toBe(42);
    expect((task['agentControl'] as Record<string, unknown>)['extra']).toBeUndefined();
  });

  it('withWrite failure: preset save reports failure, rolls back, and never claims success', async () => {
    const runtime = await setupRuntime('w4c-chat');
    await seedPlotSettings(runtime, [richPreset('PresetA')]);
    const store = usePlotPresetStore();
    store.refreshFromSettings();
    const toast = useToastStore();
    const errSpy = vi.spyOn(toast, 'error');

    vi.spyOn(runtime.services.settings, 'withWrite').mockResolvedValueOnce({
      ok: false,
      persisted: false,
      error: 'disk full',
    } as never);

    const ok = await store.savePreset({ name: 'NewPreset', raw: richPreset('NewPreset') }, '');
    expect(ok).toBe(false);
    expect(errSpy).toHaveBeenCalled();
    // Nothing was persisted and the in-memory list rolled back.
    expect(readPersistedPresets(runtime).some(p => p['name'] === 'NewPreset')).toBe(false);
    store.refreshFromSettings();
    expect(store.presets.map(p => p.name)).toEqual(['PresetA']);
  });

  it('withWrite failure: chat binding reports failure and reverts instead of bouncing or claiming saved', async () => {
    const runtime = await setupRuntime('w4c-chat');
    await seedPlotSettings(runtime, [richPreset('PresetA'), richPreset('PresetB')]);
    const store = usePlotPresetStore();
    store.refreshFromSettings();
    const toast = useToastStore();
    const errSpy = vi.spyOn(toast, 'error');

    vi.spyOn(runtime.services.settings, 'withWrite').mockResolvedValue({
      ok: false,
      persisted: false,
      error: 'disk full',
    } as never);

    await expect(store.setActivePresetForCurrentChat('PresetB')).resolves.toBe(false);
    expect(errSpy).toHaveBeenCalled();
    expect(store.activePresetName).toBe('PresetA');
    const bindings = (readSections(runtime)['plotPresetBindingsByChat'] ?? {}) as Record<string, unknown>;
    expect(bindings['w4c-chat']).toBeUndefined();
  });

  it('P2-18: domain sync failure for a chat binding is reported and resolves false instead of claiming success', async () => {
    const runtime = await setupRuntime('w4c-chat');
    await seedPlotSettings(runtime, [richPreset('PresetA'), richPreset('PresetB')]);
    const store = usePlotPresetStore();
    store.refreshFromSettings();
    const toast = useToastStore();
    const errSpy = vi.spyOn(toast, 'error');
    // The bindings write succeeds, but the domain chat-binding setter
    // rejects (returns false): the store must not ignore that result.
    vi.spyOn(runtime.services.plot, 'setActivePresetForCurrentChat').mockResolvedValue(false);

    await expect(store.setActivePresetForCurrentChat('PresetB')).resolves.toBe(false);
    expect(errSpy).toHaveBeenCalledWith(expect.stringContaining('运行时同步失败'), { muteable: false });
    // Global default untouched by the failed chat-scoped sync.
    const plotSettings = readSections(runtime)['plotSettings'] as Record<string, unknown>;
    expect(plotSettings['lastUsedPresetName']).toBe('PresetA');
    expect(store.defaultPresetName).toBe('PresetA');
  });

  it('import preserves raw fields, activates the chat preset, and leaves the global default alone', async () => {
    const runtime = await setupRuntime('w4c-chat');
    await seedPlotSettings(runtime, [richPreset('PresetA')]);
    const store = usePlotPresetStore();
    store.refreshFromSettings();
    const management = usePlotPresetManagement();

    const imported = await management.importFromJsonText(JSON.stringify([richPreset('Imported')]));
    expect(imported).toBe(true);
    expect(store.activePresetName).toBe('Imported');
    expect(store.defaultPresetName).toBe('PresetA');
    expect((readSections(runtime)['plotSettings'] as Record<string, unknown>)['lastUsedPresetName']).toBe('PresetA');

    const persisted = readPersistedPresets(runtime).find(p => p['name'] === 'Imported');
    expect(persisted?.['contextTurns']).toBe(7);
    expect(persisted?.['customPresetField']).toEqual({ nested: [1, 2, 3] });
    const task = (persisted?.['plotTasks'] as Record<string, unknown>[])[0]!;
    expect(task['triggerWhen']).toBe('when poison');
  });

  it('rename rewrites chat bindings and the global default to the new name', async () => {
    const runtime = await setupRuntime('w4c-chat');
    await seedPlotSettings(runtime, [richPreset('PresetA'), richPreset('PresetB')], 'PresetA');
    await runtime.services.settings.withWrite(draft => {
      draft.profiles['']!.sections['plotPresetBindingsByChat'] = { 'w4c-chat': 'PresetA' };
    });
    const store = usePlotPresetStore();
    store.refreshFromSettings();
    expect(store.activePresetName).toBe('PresetA');
    expect(store.defaultPresetName).toBe('PresetA');

    const renamed = richPreset('PresetA2');
    await expect(store.savePreset({ name: 'PresetA2', raw: renamed }, 'PresetA')).resolves.toBe(true);
    expect(store.presets.map(p => p.name)).toContain('PresetA2');
    expect(store.presets.map(p => p.name)).not.toContain('PresetA');
    expect(store.defaultPresetName).toBe('PresetA2');
    expect(store.activePresetName).toBe('PresetA2');
    const sections = readSections(runtime);
    expect((sections['plotPresetBindingsByChat'] as Record<string, unknown>)['w4c-chat']).toBe('PresetA2');
    // No ghost of the old name remains in the domain mirror list either.
    expect(runtime.services.plot.listPresets().map(p => p.name)).not.toContain('PresetA');
  });

  it('default preset raw carries builtin contextTurns, exclude rules and final directive', () => {
    const raw = getDefaultPlotPresetRawForV2();
    expect(raw['contextTurns']).toBe(3);
    expect(String(raw['finalSystemDirective'] ?? '')).toContain('$8');
    const rules = raw['contextExcludeRules'] as Array<{ start: string; end: string }>;
    expect(Array.isArray(rules)).toBe(true);
    expect(rules.length).toBeGreaterThanOrEqual(10);
    expect(rules.some(r => r.start.includes('thinking'))).toBe(true);
    expect(Array.isArray(raw['plotTasks'])).toBe(true);
  });
});
