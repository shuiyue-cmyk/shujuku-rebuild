// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { NOOP_LOGGER } from '@core/contracts';
import type { TableSheet } from '@core/table-model';
import { createUdbAppRuntime } from '@app/runtime';
import { computeCatalogFingerprint, TemplateAssistantService } from '@domain/assistants/template-assistant';
import { VisualizerDomainService } from '@domain/assistants/visualizer-domain';
import { UdbChatMetaStore } from '@infra/persistence/chat-meta-store';
import { bindUiBridge, computeCheckpointPayloadHash, getUiBridge, unbindUiBridge } from '@ui-bridge';
import { useDialogStore } from '../../src/presentation-v2/stores/dialog-store';
import { useToastStore } from '../../src/presentation-v2/stores/toast-store';
import { useVisualizerStore } from '../../src/presentation-v2/stores/visualizer-store';
import {
  useDataManagement,
  type TableCheckpointFileV1_ACU,
} from '../../src/presentation-v2/composables/useDataManagement';
import { useTableTemplatePresets } from '../../src/presentation-v2/composables/useTableTemplatePresets';
import {
  parseTemplateCatalogJson,
  runFollowGlobalTemplateFlow_ACU,
} from '../../src/presentation-v2/composables/templateFollowGlobalFlow';
import { ensureTemplateRecoveryReady_ACU } from '../../src/presentation-v2/composables/useTemplateRecoveryGuard';
import { useVisualizerSave } from '../../src/presentation-v2/composables/visualizer/useVisualizerSave';
import { useVisualizerData } from '../../src/presentation-v2/composables/visualizer/useVisualizerData';
import { useVisualizerAssistant } from '../../src/presentation-v2/composables/visualizer/useVisualizerAssistant';

const downloads: Array<{ name: string; data: unknown }> = vi.hoisted(() => []);

vi.mock('../../src/presentation-v2/bootstrap/host-download', () => ({
  downloadJsonToHost_ACU: (name: string, data: unknown): void => {
    downloads.push({ name, data });
  },
  downloadTextToHost_ACU: (): void => undefined,
}));

const CHAT_ID = 'w4g-chat';
const SCOPE_KEY = `${CHAT_ID}::`;

function createSheet(overrides: Partial<TableSheet> & Record<string, unknown> = {}): TableSheet {
  const base: TableSheet = {
    uid: 'sheet_a',
    name: 'SheetA',
    content: [
      ['row_id', 'Name'],
      ['1', 'Alice'],
    ],
    sourceData: {
      note: '',
      initNode: '',
      deleteNode: '',
      updateNode: '',
      insertNode: '',
      ddl: 'CREATE TABLE sheet_a (row_id INTEGER PRIMARY KEY, name TEXT)',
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
      entryName: 'SheetA',
      entryType: 'constant',
      keywords: '',
      preventRecursion: true,
      injectionTemplate: '',
      extraIndexEnabled: false,
      extraIndexEntryName: 'SheetA-idx',
      extraIndexColumns: [],
      extraIndexColumnModes: {},
      extraIndexInjectionTemplate: '',
      entryPlacement: { position: 'at_depth_as_system', depth: 2, order: 100 },
      extraIndexPlacement: { position: 'at_depth_as_system', depth: 2, order: 100 },
      fixedEntryPlacement: { position: 'at_depth_as_system', depth: 2, order: 100 },
      fixedIndexPlacement: { position: 'at_depth_as_system', depth: 2, order: 100 },
    },
    orderNo: 0,
  };
  return { ...base, ...overrides } as TableSheet;
}

function blankCatalogOf(sheet: TableSheet): Record<string, unknown> {
  const clone = JSON.parse(JSON.stringify(sheet)) as TableSheet;
  clone.content = [clone.content[0] ?? ['row_id']];
  return {
    mate: { type: 'chatSheets', version: 1 },
    [String(clone.uid)]: clone,
  };
}

interface Harness {
  runtime: Awaited<ReturnType<typeof createUdbAppRuntime>>;
  chatMessages: Array<Record<string, unknown>>;
}

async function setupRuntime(chatMessages?: Array<Record<string, unknown>>): Promise<Harness> {
  const messages = chatMessages ?? [
    { name: 'System', is_system: true, mes: 'system prompt' },
    { name: 'User', is_user: true, mes: 'hi' },
    { name: 'Char', is_user: false, mes: 'first reply' },
    { name: 'Char', is_user: false, mes: 'second reply' },
  ];
  const store: Record<string, unknown> = {};
  const win: Record<string, unknown> = {
    SillyTavern: {
      getContext: () => ({
        chat: messages,
        chatId: CHAT_ID,
        characterId: 0,
        characters: [{ avatar: 'char-A.png', name: 'W4G' }],
        extensionSettings: store,
        eventSource: { on: () => undefined, removeListener: () => undefined, emit: () => undefined },
        eventTypes: {
          CHAT_CHANGED: 'chat_id_changed',
          MAIN_API_CHANGED: 'apiChanged',
          GENERATION_AFTER_COMMANDS: 'gac',
          CHAT_COMPLETION_SETTINGS_READY: 'ccsr',
          GENERATE_AFTER_DATA: 'gad',
        },
        saveSettingsDebounced: () => undefined,
        saveChat: async () => true,
      }),
    },
  };
  const runtime = createUdbAppRuntime({
    getWindow: () => win,
    mountGlobalApi: false,
    logger: NOOP_LOGGER,
  });
  await runtime.start();
  bindUiBridge(runtime);
  return { runtime, chatMessages: messages };
}

function checkpointFile(payload: unknown, name = 'checkpoint.json'): File {
  return new File([JSON.stringify(payload)], name, { type: 'application/json' });
}

function readOverride(runtime: Harness['runtime']): Record<string, unknown> {
  const raw = runtime.services.settings.getActiveProfile().sections['chatTemplateOverrides'];
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
}

describe('W4-G visualizer / datamgmt / templates', () => {
  let harness: Harness | null = null;

  beforeEach(() => {
    setActivePinia(createPinia());
    localStorage.clear();
    downloads.length = 0;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    unbindUiBridge();
    if (harness) {
      await harness.runtime.dispose();
      harness = null;
    }
  });

  it('exports a complete checkpoint (catalog+template+guide+locks+metadata) and restores it', async () => {
    harness = await setupRuntime();
    const { runtime } = harness;
    const sheet = createSheet({
      updateConfig: {
        uiSentinel: -1, contextDepth: -1, updateFrequency: -1, batchSize: -1, skipFloors: -1,
        groupId: 3, sendLatestRows: 2, sendRowsSqlTemplate: 'SELECT row_id, name FROM sheet_a',
      },
    } as never);
    await runtime.services.table.upsertSheet('sheet_a', sheet);
    await runtime.services.settings.upsertTemplatePreset({
      name: 'PresetA',
      templateJson: JSON.stringify(blankCatalogOf(sheet)),
      updatedAt: 1,
    });
    const metaStore = new UdbChatMetaStore();
    expect(metaStore.setSheetGuide(harness.chatMessages as never, '', {
      version: 1,
      updatedAt: 42,
      sheets: [{ sheetKey: 'sheet_a', uid: 'sheet_a', name: 'SheetA', headers: ['row_id', 'Name'] }],
    })).toBe(true);
    await runtime.services.settings.withWrite(draft => {
      const profile = draft.profiles['']!;
      profile.sections['chatTemplateOverrides'] = { [CHAT_ID]: 'PresetA' };
      profile.tableUpdateLocks[SCOPE_KEY] = {
        sheet_a: { rows: ['1'], cols: [], cells: [] },
      } as never;
      profile.specialIndexLocks[SCOPE_KEY] = { sheet_a: false };
      profile.specialIndexLocks['sheet_a'] = false;
    });

    const dm = useDataManagement();
    dm.exportTableCheckpoint();
    expect(downloads).toHaveLength(1);
    const exported = downloads[0]?.data as TableCheckpointFileV1_ACU;
    expect(Object.keys(exported.catalog)).toContain('sheet_a');
    expect(exported.templateSnapshot?.templateJson).toBeTruthy();
    expect(exported.guideSnapshot?.guide?.sheets?.[0]?.sheetKey).toBe('sheet_a');
    expect(exported.locks?.tableUpdateLocks['sheet_a']).toBeDefined();
    expect(exported.locks?.specialIndexLocks['sheet_a']).toBe(false);
    expect(exported.metadata?.sheetKeys).toContain('sheet_a');

    // Mutate, then restore the exported file through the parse path.
    await runtime.services.table.upsertSheet('sheet_a', createSheet({ name: 'Changed' }));
    const parsed = await dm.parseTableCheckpoint(checkpointFile(exported));
    expect(parsed).not.toBeNull();
    await dm.restoreTableCheckpoint(parsed!);

    const restored = runtime.services.table.getCatalog()?.['sheet_a'] as TableSheet | undefined;
    expect(restored?.name).toBe('SheetA');
    const restoredGuide = metaStore.getSheetGuide(harness.chatMessages as never, '');
    expect(restoredGuide?.sheets?.[0]?.sheetKey).toBe('sheet_a');
    const profile = runtime.services.settings.getActiveProfile();
    expect(profile.tableUpdateLocks[SCOPE_KEY]?.['sheet_a']).toBeDefined();
    expect((profile.specialIndexLocks[SCOPE_KEY] as Record<string, boolean>)?.['sheet_a']).toBe(false);
    expect(readOverride(runtime)[CHAT_ID]).toBe('PresetA');
  });

  it('imports a legacy acu-table-checkpoint, restores template+guide+locks and clamps restored floor', async () => {
    harness = await setupRuntime();
    const { runtime } = harness;
    await runtime.services.table.upsertSheet('sheet_old', createSheet({
      uid: 'sheet_old',
      name: 'OldSheet',
      sourceData: {
        note: '', initNode: '', deleteNode: '', updateNode: '', insertNode: '',
        ddl: 'CREATE TABLE sheet_old (row_id INTEGER PRIMARY KEY, name TEXT)',
      },
    } as never));
    await runtime.services.settings.withWrite(draft => {
      draft.profiles['']!.sections['chatTemplateOverrides'] = { [CHAT_ID]: 'OldPreset' };
    });

    const tableSheet = createSheet();
    const templateSheet = createSheet({ content: [['row_id', 'Name']] });
    const guideSheet = createSheet({ content: [['row_id', 'Name']] });
    const legacyPayload = {
      format: 'acu-table-checkpoint',
      version: 1,
      createdAt: 1700000000000,
      source: { storageMode: 'sqlite' },
      tableSnapshot: { mate: { type: 'chatSheets', version: 1 }, sheet_a: tableSheet },
      templateSnapshot: {
        data: { mate: { type: 'chatSheets', version: 1 }, sheet_a: templateSheet },
        presetName: 'LegacyPreset',
      },
      guideSnapshot: {
        data: { mate: { type: 'chatSheets', version: 1 }, sheet_a: guideSheet },
      },
    };
    const legacy = {
      ...legacyPayload,
      integrity: { algorithm: 'fnv1a', payloadHash: computeCheckpointPayloadHash(legacyPayload) },
    };

    const dm = useDataManagement();
    const parsed = await dm.parseTableCheckpoint(checkpointFile(legacy, 'legacy.json'));
    expect(parsed).not.toBeNull();
    expect(parsed?.catalog['sheet_a']).toBeDefined();
    expect(parsed?.templateSnapshot?.chatOverridePresetName).toBe('LegacyPreset');
    expect(parsed?.guideSnapshot?.data?.['sheet_a']).toBeDefined();

    parsed!.locks = {
      tableUpdateLocks: { sheet_a: { rows: ['1'], cols: [], cells: [] } },
      specialIndexLocks: { sheet_a: false },
    };
    await dm.restoreTableCheckpoint(parsed!, { restoredUpToAiFloor: 99 });

    const catalog = runtime.services.table.getCatalog();
    expect((catalog?.['sheet_a'] as TableSheet | undefined)?.content?.[1]).toEqual(['1', 'Alice']);
    expect(catalog?.['sheet_old']).toBeUndefined();
    // Template registered in the library and pointed to by the chat override.
    expect(runtime.services.settings.getSnapshot().templatePresets['LegacyPreset']).toBeDefined();
    expect(readOverride(runtime)[CHAT_ID]).toBe('LegacyPreset');
    // Legacy catalog-shaped guide converted into a v3 meta guide.
    const guide = new UdbChatMetaStore().getSheetGuide(harness.chatMessages as never, '');
    expect(guide?.sheets?.[0]?.sheetKey).toBe('sheet_a');
    expect(guide?.sheets?.[0]?.headers).toEqual(['row_id', 'Name']);
    // Locks restored for this scope only, floor clamped to the 2 real AI floors.
    const profile = runtime.services.settings.getActiveProfile();
    expect(profile.tableUpdateLocks[SCOPE_KEY]?.['sheet_a']).toBeDefined();
    const dmSection = profile.sections['dataManagement'] as Record<string, unknown>;
    expect(dmSection['restoredUpToAiFloor']).toBe(2);
  });

  it('follow-global applies the global template before clearing the override (cancel keeps override)', async () => {
    harness = await setupRuntime();
    const { runtime } = harness;
    const dialog = useDialogStore();
    const toast = useToastStore();
    await runtime.services.table.upsertSheet('sheet_a', createSheet());
    const globalSheet = createSheet({
      uid: 'sheet_g',
      name: 'GlobalSheet',
      content: [['row_id', 'Other']],
      sourceData: {
        note: '', initNode: '', deleteNode: '', updateNode: '', insertNode: '',
        ddl: 'CREATE TABLE sheet_g (row_id INTEGER PRIMARY KEY, other TEXT)',
      },
    } as never);
    await runtime.services.settings.upsertTemplatePreset({
      name: 'G2',
      templateJson: JSON.stringify({ mate: { type: 'chatSheets', version: 1 }, sheet_g: globalSheet }),
      updatedAt: 1,
    });
    await runtime.services.settings.withWrite(draft => {
      const profile = draft.profiles['']!;
      profile.activeTemplatePresetName = 'G2';
      profile.sections['chatTemplateOverrides'] = { [CHAT_ID]: 'OldPreset' };
    });

    // Cancel at the destructive confirmation: override and catalog survive.
    vi.spyOn(dialog, 'confirm').mockResolvedValue(false);
    const cancelled = await runFollowGlobalTemplateFlow_ACU({ dialogStore: dialog, toast });
    expect(cancelled).toBe(false);
    expect(readOverride(runtime)[CHAT_ID]).toBe('OldPreset');
    expect(runtime.services.table.getCatalog()?.['sheet_a']).toBeDefined();

    // Confirm: global template applied first, then override cleared.
    vi.spyOn(dialog, 'confirm').mockResolvedValue(true);
    const followed = await runFollowGlobalTemplateFlow_ACU({ dialogStore: dialog, toast });
    expect(followed).toBe(true);
    expect(readOverride(runtime)[CHAT_ID]).toBeUndefined();
    const catalog = runtime.services.table.getCatalog();
    expect(catalog?.['sheet_g']).toBeDefined();
    expect(catalog?.['sheet_a']).toBeUndefined();
  });

  it('follow-global with an identical global template needs no confirmation and clears the override', async () => {
    harness = await setupRuntime();
    const { runtime } = harness;
    const dialog = useDialogStore();
    const toast = useToastStore();
    const confirmSpy = vi.spyOn(dialog, 'confirm').mockResolvedValue(true);
    await runtime.services.table.applyTemplateCatalog({
      mate: { type: 'chatSheets', version: 1 },
      sheet_a: createSheet(),
    } as never);
    await runtime.services.settings.upsertTemplatePreset({
      name: 'SameG',
      templateJson: JSON.stringify(blankCatalogOf(createSheet())),
      updatedAt: 1,
    });
    await runtime.services.settings.withWrite(draft => {
      const profile = draft.profiles['']!;
      profile.activeTemplatePresetName = 'SameG';
      profile.sections['chatTemplateOverrides'] = { [CHAT_ID]: 'OldPreset' };
    });
    const followed = await runFollowGlobalTemplateFlow_ACU({ dialogStore: dialog, toast });
    expect(followed).toBe(true);
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(readOverride(runtime)[CHAT_ID]).toBeUndefined();
    expect(runtime.services.table.getCatalog()?.['sheet_a']).toBeDefined();
  });

  it('parseTemplateCatalogJson unwraps double-encoded JSON and fills legacy mate defaults', () => {
    const sheet = createSheet({ content: [['row_id', 'Name']] });
    const catalogWithoutMate: Record<string, unknown> = { sheet_a: JSON.parse(JSON.stringify(sheet)) as unknown };

    const single = parseTemplateCatalogJson(JSON.stringify(catalogWithoutMate));
    expect(single?.['sheet_a']).toBeDefined();
    expect(single?.mate.globalInjectionConfig).toEqual({
      readableEntryPlacement: { position: 'before_character_definition', depth: 2, order: 99981 },
      wrapperPlacement: { position: 'before_character_definition', depth: 2, order: 99980 },
    });

    const doubleEncoded = JSON.stringify(JSON.stringify(catalogWithoutMate));
    const parsed = parseTemplateCatalogJson(doubleEncoded);
    expect(parsed?.['sheet_a']).toBeDefined();
    expect(parsed?.mate.type).toBe('chatSheets');
    expect(parsed?.mate.globalInjectionConfig).toEqual({
      readableEntryPlacement: { position: 'before_character_definition', depth: 2, order: 99981 },
      wrapperPlacement: { position: 'before_character_definition', depth: 2, order: 99980 },
    });

    // Explicit mate placements are honored verbatim; only missing fields fill.
    const explicit = parseTemplateCatalogJson(JSON.stringify({
      mate: {
        type: 'chatSheets',
        version: 1,
        globalInjectionConfig: {
          readableEntryPlacement: { position: 'before_char', depth: 5, order: 123 },
        },
      },
      sheet_a: JSON.parse(JSON.stringify(sheet)) as unknown,
    }));
    expect(explicit?.mate.globalInjectionConfig.readableEntryPlacement).toEqual({
      position: 'before_char',
      depth: 5,
      order: 123,
    });
    expect(explicit?.mate.globalInjectionConfig.wrapperPlacement).toEqual({
      position: 'before_character_definition',
      depth: 2,
      order: 99980,
    });

    expect(parseTemplateCatalogJson('')).toBeNull();
    expect(parseTemplateCatalogJson(JSON.stringify(JSON.stringify({ hello: 'world' })))).toBeNull();
    expect(parseTemplateCatalogJson('not json')).toBeNull();
  });

  it('follow-global applies a double-encoded global template without mate', async () => {
    harness = await setupRuntime();
    const { runtime } = harness;
    const dialog = useDialogStore();
    const toast = useToastStore();
    vi.spyOn(dialog, 'confirm').mockResolvedValue(true);
    await runtime.services.table.upsertSheet('sheet_a', createSheet());
    const globalSheet = createSheet({
      uid: 'sheet_g',
      name: 'GlobalSheet',
      content: [['row_id', 'Other']],
      sourceData: {
        note: '', initNode: '', deleteNode: '', updateNode: '', insertNode: '',
        ddl: 'CREATE TABLE sheet_g (row_id INTEGER PRIMARY KEY, other TEXT)',
      },
    } as never);
    const catalogWithoutMate = {
      sheet_g: JSON.parse(JSON.stringify(globalSheet)) as unknown,
    };
    await runtime.services.settings.upsertTemplatePreset({
      name: 'DoubleG',
      templateJson: JSON.stringify(JSON.stringify(catalogWithoutMate)),
      updatedAt: 1,
    });
    await runtime.services.settings.withWrite(draft => {
      const profile = draft.profiles['']!;
      profile.activeTemplatePresetName = 'DoubleG';
      profile.sections['chatTemplateOverrides'] = { [CHAT_ID]: 'OldPreset' };
    });
    const followed = await runFollowGlobalTemplateFlow_ACU({ dialogStore: dialog, toast });
    expect(followed).toBe(true);
    expect(readOverride(runtime)[CHAT_ID]).toBeUndefined();
    const catalog = runtime.services.table.getCatalog();
    expect(catalog?.['sheet_g']).toBeDefined();
    expect(catalog?.mate.globalInjectionConfig.readableEntryPlacement.order).toBe(99981);
  });

  it('global preset switch cancelled at confirmation is not surfaced as an error and rolls nothing', async () => {
    harness = await setupRuntime();
    const { runtime } = harness;
    const dialog = useDialogStore();
    vi.spyOn(dialog, 'confirm').mockResolvedValue(false);
    await runtime.services.table.upsertSheet('sheet_a', createSheet());
    await runtime.services.settings.upsertTemplatePreset({
      name: 'OtherG',
      templateJson: JSON.stringify(blankCatalogOf(createSheet({ uid: 'sheet_z', name: 'ZSheet' }))),
      updatedAt: 1,
    });
    const presets = useTableTemplatePresets();
    await presets.selectGlobalPreset('OtherG');
    expect(presets.message.value?.kind).toBe('info');
    expect(runtime.services.settings.getActiveProfile().activeTemplatePresetName).toBe('');
  });

  it('importing a template file validates shape and requires destructive confirmation', async () => {
    harness = await setupRuntime();
    const { runtime } = harness;
    const dialog = useDialogStore();
    await runtime.services.table.upsertSheet('sheet_a', createSheet());
    const presets = useTableTemplatePresets();

    await presets.importPresetForCurrentChat(checkpointFile({ hello: 'world' }, 'bad.json'));
    expect(presets.message.value?.kind).toBe('error');
    expect(runtime.services.settings.listTemplatePresets()).toHaveLength(0);

    const incoming = {
      mate: { type: 'chatSheets', version: 1 },
      sheet_new: createSheet({
        uid: 'sheet_new',
        name: 'NewSheet',
        content: [['row_id', 'Other']],
        sourceData: {
          note: '', initNode: '', deleteNode: '', updateNode: '', insertNode: '',
          ddl: 'CREATE TABLE sheet_new (row_id INTEGER PRIMARY KEY, other TEXT)',
        },
      } as never),
    };
    vi.spyOn(dialog, 'confirm').mockResolvedValue(false);
    await presets.importPresetForCurrentChat(checkpointFile(incoming, 'incoming.json'));
    expect(runtime.services.settings.listTemplatePresets()).toHaveLength(0);
    expect(readOverride(runtime)[CHAT_ID]).toBeUndefined();

    vi.spyOn(dialog, 'confirm').mockResolvedValue(true);
    await presets.importPresetForCurrentChat(checkpointFile(incoming, 'incoming.json'));
    expect(runtime.services.settings.listTemplatePresets().map(p => p.name)).toContain('incoming');
    expect(readOverride(runtime)[CHAT_ID]).toBe('incoming');
    expect(runtime.services.table.getCatalog()?.['sheet_new']).toBeDefined();
  });

  it('refresh computes runtime/chat-snapshot differs flags from schema fingerprints', async () => {
    harness = await setupRuntime();
    const { runtime } = harness;
    await runtime.services.table.applyTemplateCatalog({
      mate: { type: 'chatSheets', version: 1 },
      sheet_a: createSheet(),
    } as never);
    await runtime.services.settings.upsertTemplatePreset({
      name: 'P1',
      templateJson: JSON.stringify(blankCatalogOf(createSheet())),
      updatedAt: 1,
    });
    await runtime.services.settings.withWrite(draft => {
      draft.profiles['']!.sections['chatTemplateOverrides'] = { [CHAT_ID]: 'P1' };
    });
    const presets = useTableTemplatePresets();
    presets.refresh();
    expect(presets.chatSnapshotDiffersFromLibrary.value).toBe(false);

    await runtime.services.table.upsertSheet('sheet_a', createSheet({ name: 'RenamedSheet' }));
    presets.refresh();
    expect(presets.runtimeDiffersFromLibrary.value).toBe(true);
    expect(presets.chatSnapshotDiffersFromLibrary.value).toBe(true);
  });

  it('resetAllDefaults clears only the current scope locks and applies the default template', async () => {
    harness = await setupRuntime();
    const { runtime } = harness;
    await runtime.services.table.upsertSheet('sheet_a', createSheet());
    await runtime.services.settings.withWrite(draft => {
      const profile = draft.profiles['']!;
      profile.activeTemplatePresetName = 'CustomX';
      profile.sections['chatTemplateOverrides'] = { [CHAT_ID]: 'CustomX' };
      profile.tableUpdateLocks = {
        [SCOPE_KEY]: { sheet_a: { rows: ['1'], cols: [], cells: [] } },
        'other-chat::': { sheet_a: { rows: ['r9'], cols: [], cells: [] } },
      } as never;
      profile.specialIndexLocks = {
        [SCOPE_KEY]: { sheet_a: false },
        'other-chat::': { sheet_a: true },
      };
    });
    const dm = useDataManagement();
    await dm.resetAllDefaults({
      restoreTemplateAndPrompts: false,
      clearTemplateSnapshots: false,
      clearPlotSnapshots: false,
      clearTableLocks: true,
      clearTableOrder: false,
    });
    let profile = runtime.services.settings.getActiveProfile();
    expect(profile.tableUpdateLocks[SCOPE_KEY]).toBeUndefined();
    expect(profile.tableUpdateLocks['other-chat::']?.['sheet_a']).toBeDefined();
    expect(profile.specialIndexLocks['other-chat::']).toBeDefined();

    await dm.resetAllDefaults({
      restoreTemplateAndPrompts: true,
      clearTemplateSnapshots: false,
      clearPlotSnapshots: false,
      clearTableLocks: false,
      clearTableOrder: false,
    });
    profile = runtime.services.settings.getActiveProfile();
    expect(profile.activeTemplatePresetName).toBe('');
    expect(readOverride(runtime)[CHAT_ID]).toBeUndefined();
    const catalog = runtime.services.table.getCatalog();
    const keys = Object.keys(catalog ?? {}).filter(k => k.startsWith('sheet_'));
    expect(keys.length).toBeGreaterThan(1);
    expect(keys).not.toContain('sheet_a');
  });

  it('setRetainRecentLayers writes every reader container and aborts honestly on write failure', async () => {
    harness = await setupRuntime();
    const { runtime } = harness;
    const dm = useDataManagement();
    expect(await dm.setRetainRecentLayers(7)).toBe(true);
    const sections = runtime.services.settings.getActiveProfile().sections;
    expect(sections['retainRecentLayers']).toBe(7);
    for (const key of ['dataManagement', 'storageSettings', 'dataSettings', 'tableSettings']) {
      expect((sections[key] as Record<string, unknown>)['retainRecentLayers']).toBe(7);
    }
    vi.spyOn(runtime.services.settings, 'withWrite').mockResolvedValueOnce({
      ok: false, persisted: false, snapshot: runtime.services.settings.getSnapshot(), error: 'boom',
    } as never);
    expect(await dm.setRetainRecentLayers(9)).toBe(false);
    expect(dm.retainRecentLayers.value).toBe(7);
  });

  it('recovery guard blocks on corrupt-frame and convergence warnings (W13-D UI-10); diagnostics are real', async () => {
    harness = await setupRuntime();
    const { runtime } = harness;
    const dialog = useDialogStore();
    vi.spyOn(dialog, 'confirm').mockResolvedValue(true);
    const tableSpy = vi.spyOn(runtime.services.table, 'getSessionState');
    // W13-D UI-10 supersedes the Wave-4 relaxation: corrupt-frame warnings
    // now block template writes like every other recovery warning.
    tableSpy.mockReturnValue({
      warnings: ['Ignored corrupt udb_v3 frame at floor 1 for slot "".'],
    } as never);
    expect((await ensureTemplateRecoveryReady_ACU('switch-template')).success).toBe(false);

    const dm = useDataManagement();
    await dm.scanV2IsolationDiagnostics();
    // Corrupt-frame warnings are now blocking recovery warnings (UI-10), so
    // the diagnostic correctly escalates to needs_recovery.
    expect(dm.v2IsolationDiagnostics.value[0]?.status).toBe('needs_recovery');
    await dm.prepareV2Recovery();
    expect(dm.v2RecoverySummary.value?.status).toBe('v3_corrupt_frames');

    tableSpy.mockReturnValue({
      warnings: ['replay_requires_checkpoint_convergence: slot ""'],
    } as never);
    expect((await ensureTemplateRecoveryReady_ACU('save-template')).success).toBe(false);
  });

  it('saveTemplateToCurrentChat registers the chat override; global save under override targets the override preset', async () => {
    harness = await setupRuntime();
    const { runtime } = harness;
    await runtime.services.table.upsertSheet('sheet_a', createSheet());
    await runtime.services.settings.upsertTemplatePreset({
      name: 'GlobalA',
      templateJson: JSON.stringify(blankCatalogOf(createSheet())),
      updatedAt: 1,
    });
    await runtime.services.settings.upsertTemplatePreset({
      name: 'ChatPreset',
      templateJson: JSON.stringify(blankCatalogOf(createSheet())),
      updatedAt: 1,
    });
    await runtime.services.settings.withWrite(draft => {
      draft.profiles['']!.activeTemplatePresetName = 'GlobalA';
    });
    const visualizer = useVisualizerStore();
    visualizer.loadSnapshot({
      mate: { type: 'chatSheets', version: 1 },
      sheet_a: createSheet(),
    }, ['sheet_a']);

    const save = useVisualizerSave();
    expect(await save.saveTemplateToCurrentChat()).toBe(true);
    expect(readOverride(runtime)[CHAT_ID]).toBe('GlobalA');

    // Now overridden: saving to global must target ChatPreset, not GlobalA.
    await runtime.services.settings.withWrite(draft => {
      draft.profiles['']!.sections['chatTemplateOverrides'] = { [CHAT_ID]: 'ChatPreset' };
    });
    const globalBefore = runtime.services.settings.getSnapshot().templatePresets['GlobalA']?.templateJson;
    let confirmedTarget = '';
    const save2 = useVisualizerSave({
      confirmOverwriteGlobalPreset: async (name: string) => {
        confirmedTarget = name;
        return true;
      },
    });
    visualizer.loadSnapshot({
      mate: { type: 'chatSheets', version: 1 },
      sheet_a: createSheet({ name: 'EditedViaChat' }),
    }, ['sheet_a']);
    expect(await save2.saveTemplateToGlobal()).toBe(true);
    expect(confirmedTarget).toBe('ChatPreset');
    expect(runtime.services.settings.getActiveProfile().activeTemplatePresetName).toBe('GlobalA');
    expect(runtime.services.settings.getSnapshot().templatePresets['GlobalA']?.templateJson).toBe(globalBefore);
    expect(runtime.services.settings.getSnapshot().templatePresets['ChatPreset']?.templateJson).toContain('EditedViaChat');
  });

  it('column migration choices have unique ids and remap_by_position preserves history by position', async () => {
    harness = await setupRuntime();
    const { runtime } = harness;
    await runtime.services.table.upsertSheet('sheet_a', createSheet({
      content: [['row_id', '姓名', '年龄'], ['1', '张三', '20']],
    } as never));

    const runScenario = async (choice: string): Promise<{ summaryIds: string[]; row: unknown }> => {
      const visualizer = useVisualizerStore();
      visualizer.loadSnapshot({
        mate: { type: 'chatSheets', version: 1 },
        sheet_a: createSheet({ content: [['row_id', '姓名', '年龄'], ['1', '张三', '20']] }),
      }, ['sheet_a']);
      const draft = visualizer.tempData!['sheet_a'] as TableSheet;
      draft.content = [['row_id', '名字', '城市'], ['1', '张三', null]];
      let summaryIds: string[] = [];
      const save = useVisualizerSave({
        confirmDestructiveSchemaChange: async () => true,
        requestSchemaMigrationChoice: async summary => {
          summaryIds = [...summary.choices.map(c => c.id), summary.rebaseChoiceId];
          return choice;
        },
      });
      expect(await save.saveDataToCurrentMessage()).toBe(true);
      const sheet = runtime.services.table.getCatalog()?.['sheet_a'] as TableSheet | undefined;
      return { summaryIds, row: sheet?.content?.[1] };
    };

    const remapped = await runScenario('remap_by_position');
    expect(new Set(remapped.summaryIds).size).toBe(remapped.summaryIds.length);
    expect(remapped.row).toEqual(['1', '张三', '20']);

    const dropped = await runScenario('drop_and_add');
    expect(dropped.row).toEqual(['1', '张三', null]);
  });

  it('special-index locks use the two-level scope format and deleted sheets lose their lock buckets', async () => {
    harness = await setupRuntime();
    const { runtime } = harness;
    await runtime.services.table.upsertSheet('sheet_a', createSheet());
    await runtime.services.table.upsertSheet('sheet_b', createSheet({
      uid: 'sheet_b',
      name: 'SheetB',
      sourceData: {
        note: '', initNode: '', deleteNode: '', updateNode: '', insertNode: '',
        ddl: 'CREATE TABLE sheet_b (row_id INTEGER PRIMARY KEY, name TEXT)',
      },
    } as never));
    await runtime.services.settings.withWrite(draft => {
      const profile = draft.profiles['']!;
      profile.specialIndexLocks = {
        [SCOPE_KEY]: { sheet_a: false },
        sheet_a: true,
      };
      profile.tableUpdateLocks = {
        [SCOPE_KEY]: { sheet_b: { rows: ['1'], cols: [], cells: [] } },
      } as never;
    });

    // Read side: scoped layer wins over the stale flat mirror.
    const data = useVisualizerData();
    expect(await data.loadFromCurrentContext()).toBe(true);
    const visualizer = useVisualizerStore();
    expect(visualizer.tableLockDrafts['sheet_a']?.specialIndexLocked).toBe(false);

    // Save side: scoped + flat both written; deleting sheet_b cleans its bucket.
    visualizer.applyLockChangesToDraft([{ sheetKey: 'sheet_a', specialIndexLocked: true }]);
    visualizer.deleteSheet('sheet_b');
    const save = useVisualizerSave();
    expect(await save.saveTemplateToCurrentChat()).toBe(true);
    const profile = runtime.services.settings.getActiveProfile();
    expect((profile.specialIndexLocks[SCOPE_KEY] as Record<string, boolean>)['sheet_a']).toBe(true);
    expect(profile.specialIndexLocks['sheet_a']).toBe(true);
    expect(profile.tableUpdateLocks[SCOPE_KEY]?.['sheet_b']).toBeUndefined();
    expect((profile.specialIndexLocks[SCOPE_KEY] as Record<string, boolean>)['sheet_b']).toBeUndefined();
  });

  it('visualizer save preserves groupId/sendLatestRows/sendRowsSqlTemplate extras', async () => {
    harness = await setupRuntime();
    const { runtime } = harness;
    await runtime.services.table.upsertSheet('sheet_a', createSheet());
    const visualizer = useVisualizerStore();
    visualizer.loadSnapshot({
      mate: { type: 'chatSheets', version: 1 },
      sheet_a: {
        ...createSheet(),
        updateConfig: {
          uiSentinel: -1, contextDepth: -1, updateFrequency: -1, batchSize: -1, skipFloors: -1,
          groupId: 3, sendLatestRows: 2, sendRowsSqlTemplate: 'SELECT 1',
        },
      },
    }, ['sheet_a']);
    const save = useVisualizerSave();
    expect(await save.saveDataToCurrentMessage()).toBe(true);
    const sheet = runtime.services.table.getCatalog()?.['sheet_a'] as TableSheet | undefined;
    const updateConfig = sheet?.updateConfig as unknown as Record<string, unknown>;
    expect(updateConfig['groupId']).toBe(3);
    expect(updateConfig['sendLatestRows']).toBe(2);
    expect(updateConfig['sendRowsSqlTemplate']).toBe('SELECT 1');
  });

  it('loadSnapshot preserves table-management mode across reloads', async () => {
    harness = await setupRuntime();
    const visualizer = useVisualizerStore();
    visualizer.loadSnapshot({ mate: { type: 'chatSheets', version: 1 }, sheet_a: createSheet() }, ['sheet_a']);
    visualizer.setMode('table-management');
    visualizer.loadSnapshot({ mate: { type: 'chatSheets', version: 1 }, sheet_a: createSheet() }, ['sheet_a']);
    expect(visualizer.mode).toBe('table-management');
  });

  it('assistant apply wires lock changes + focus, blocks stale fingerprints and mixed schema+data drafts', async () => {
    harness = await setupRuntime();
    const { runtime } = harness;
    const bridge = getUiBridge()!;
    const originalCatalog = {
      mate: { type: 'chatSheets', version: 1 },
      sheet_a: createSheet(),
      sheet_b: createSheet({
        uid: 'sheet_b',
        name: 'SheetB',
        sourceData: {
          note: '', initNode: '', deleteNode: '', updateNode: '', insertNode: '',
          ddl: 'CREATE TABLE sheet_b (row_id INTEGER PRIMARY KEY, name TEXT)',
        },
      } as never),
    };
    await runtime.services.table.upsertSheet('sheet_a', originalCatalog.sheet_a);
    await runtime.services.table.upsertSheet('sheet_b', originalCatalog.sheet_b as TableSheet);
    const visualizer = useVisualizerStore();
    visualizer.loadSnapshot(
      JSON.parse(JSON.stringify(originalCatalog)) as Record<string, unknown>,
      ['sheet_a', 'sheet_b'],
    );
    visualizer.currentSheetKey = 'sheet_a';
    // Fingerprint must be taken from the loaded draft (orderNos normalized
    // by loadSnapshot), matching what run() stamps at compile time.
    const fingerprint = computeCatalogFingerprint(
      JSON.parse(JSON.stringify(visualizer.tempData)) as never,
    );

    const assistant = useVisualizerAssistant();
    assistant.userRequest.value = '加一列';
    vi.spyOn(bridge.runtime.services.templateAssistant, 'proposeChangesFromAi').mockResolvedValue({
      valid: true,
      operations: [{ kind: 'add_column', sheetKey: 'sheet_a', columnName: 'Age' }],
      previewCatalog: originalCatalog,
      errors: [],
      warnings: [],
      baseCatalogFingerprint: fingerprint,
    } as never);
    expect(await assistant.run()).toBe(true);
    const turn = visualizer.assistantTurns.find(t => t.type === 'final') as never;
    expect(turn).toBeDefined();

    // Stale fingerprint: DDL-only edit leaves the local baseline intact but
    // must still block via the Wave 2 domain fingerprint.
    const sheetA = visualizer.tempData!['sheet_a'] as TableSheet;
    const originalDdl = sheetA.sourceData.ddl;
    sheetA.sourceData.ddl = 'CREATE TABLE sheet_a (row_id INTEGER PRIMARY KEY, other TEXT)';
    expect(assistant.getTurnApplyBlockReason(turn)).toContain('已失效');
    sheetA.sourceData.ddl = originalDdl;

    // Lock changes + focus from the payload are applied to the draft.
    const finalTurn = turn as unknown as {
      result: { compileResult: Record<string, unknown> };
    };
    finalTurn.result.compileResult['lockChanges'] = [
      { sheetKey: 'sheet_a', rows: [{ rowIndex: 0, locked: true }] },
    ];
    finalTurn.result.compileResult['focusSheetKey'] = 'sheet_b';
    expect(assistant.getTurnApplyBlockReason(turn)).toBe('');
    expect(assistant.applyTurnDraft(turn)).toBe(true);
    expect(visualizer.tableLockDrafts['sheet_a']?.rows).toEqual([0]);
    expect(visualizer.currentSheetKey).toBe('sheet_b');
  });

  it('assistant blocks a draft that changes both schema and rows on the same sheet', async () => {
    harness = await setupRuntime();
    const { runtime } = harness;
    const bridge = getUiBridge()!;
    const originalCatalog = {
      mate: { type: 'chatSheets', version: 1 },
      sheet_a: createSheet(),
    };
    await runtime.services.table.upsertSheet('sheet_a', originalCatalog.sheet_a);
    const fingerprint = computeCatalogFingerprint(originalCatalog as never);
    const mixedCatalog = {
      mate: { type: 'chatSheets', version: 1 },
      sheet_a: createSheet({
        content: [['row_id', 'Name', 'Age'], ['1', 'Alice', '30'], ['2', 'Bob', '40']],
      } as never),
    };
    const visualizer = useVisualizerStore();
    visualizer.loadSnapshot(JSON.parse(JSON.stringify(originalCatalog)), ['sheet_a']);
    const assistant = useVisualizerAssistant();
    assistant.userRequest.value = '改表并加一行';
    vi.spyOn(bridge.runtime.services.templateAssistant, 'proposeChangesFromAi').mockResolvedValue({
      valid: true,
      operations: [{ kind: 'add_column', sheetKey: 'sheet_a', columnName: 'Age' }],
      previewCatalog: mixedCatalog,
      errors: [],
      warnings: [],
      baseCatalogFingerprint: fingerprint,
    } as never);
    expect(await assistant.run()).toBe(true);
    const turn = visualizer.assistantTurns.find(t => t.type === 'final') as never;
    expect(assistant.getTurnApplyBlockReason(turn)).toContain('分两步');
  });

  it('assistant savePrompt waits for the write result; AbortError is a silent cancel', async () => {
    harness = await setupRuntime();
    const { runtime } = harness;
    const bridge = getUiBridge()!;
    const visualizer = useVisualizerStore();
    visualizer.loadSnapshot({ mate: { type: 'chatSheets', version: 1 }, sheet_a: createSheet() }, ['sheet_a']);
    const assistant = useVisualizerAssistant();
    assistant.updatePromptSegment(0, { content: '新提示词' });
    expect(assistant.promptDirty.value).toBe(true);
    vi.spyOn(runtime.services.settings, 'withWrite').mockResolvedValueOnce({
      ok: false, persisted: false, snapshot: runtime.services.settings.getSnapshot(), error: 'boom',
    } as never);
    expect(await assistant.savePrompt()).toBe(false);
    expect(assistant.promptDirty.value).toBe(true);

    vi.spyOn(bridge.runtime.services.templateAssistant, 'proposeChangesFromAi').mockImplementation(
      async () => {
        throw Object.assign(new Error('The operation was aborted'), { name: 'AbortError' });
      },
    );
    assistant.userRequest.value = '改表';
    const turnsBefore = visualizer.assistantTurns.length;
    expect(await assistant.run()).toBe(false);
    // User turn appended, but no error turn and no error message.
    expect(visualizer.assistantTurns).toHaveLength(turnsBefore + 1);
    expect(visualizer.assistantTurns.some(t => t.type === 'error')).toBe(false);
    expect(visualizer.assistantErrorMessage).toBe('');
  });

  it('P1-13 follow-global checkpoint restore mints no duplicate preset and writes no chat override', async () => {
    harness = await setupRuntime();
    const { runtime } = harness;
    const sheet = createSheet();
    await runtime.services.table.applyTemplateCatalog({
      mate: { type: 'chatSheets', version: 1 },
      sheet_a: sheet,
    } as never);
    await runtime.services.settings.upsertTemplatePreset({
      name: 'GlobalSame',
      templateJson: JSON.stringify(blankCatalogOf(sheet)),
      updatedAt: 1,
    });
    await runtime.services.settings.withWrite(draft => {
      draft.profiles['']!.activeTemplatePresetName = 'GlobalSame';
    });
    expect(readOverride(runtime)[CHAT_ID]).toBeUndefined();

    const dm = useDataManagement();
    dm.exportTableCheckpoint();
    expect(downloads).toHaveLength(1);
    const exported = downloads[0]?.data as TableCheckpointFileV1_ACU;
    expect(exported.templateSnapshot?.chatOverridePresetName ?? null).toBeNull();
    const presetsBefore = runtime.services.settings.listTemplatePresets().map(p => p.name);
    expect(presetsBefore).toEqual(['GlobalSame']);

    // Mutate the live catalog so the restore is observable.
    await runtime.services.table.upsertSheet('sheet_a', createSheet({ name: 'Changed' }));
    const parsed = await dm.parseTableCheckpoint(checkpointFile(exported));
    expect(parsed).not.toBeNull();
    await dm.restoreTableCheckpoint(parsed!);

    expect((runtime.services.table.getCatalog()?.['sheet_a'] as TableSheet | undefined)?.name).toBe('SheetA');
    // Regression: the tautology used to mint "GlobalSame (2)" and point the
    // chat override at it even though the checkpoint simply followed global.
    expect(runtime.services.settings.listTemplatePresets().map(p => p.name)).toEqual(presetsBefore);
    expect(runtime.services.settings.getSnapshot().templatePresets['GlobalSame (2)']).toBeUndefined();
    expect(readOverride(runtime)[CHAT_ID]).toBeUndefined();
  });

  it('P2-21a switching the global preset back to default requires destructive confirmation', async () => {
    harness = await setupRuntime();
    const { runtime } = harness;
    const dialog = useDialogStore();
    const sheet = createSheet();
    await runtime.services.table.upsertSheet('sheet_a', sheet);
    await runtime.services.settings.upsertTemplatePreset({
      name: 'SameSchema',
      templateJson: JSON.stringify(blankCatalogOf(sheet)),
      updatedAt: 1,
    });
    await runtime.services.settings.withWrite(draft => {
      draft.profiles['']!.activeTemplatePresetName = 'SameSchema';
    });

    const presets = useTableTemplatePresets();
    // Cancel: the default template would drop sheet_a, so confirmation must
    // be asked (against the actual default, not the stale SameSchema JSON).
    const confirmSpy = vi.spyOn(dialog, 'confirm').mockResolvedValue(false);
    await presets.selectGlobalPreset('');
    expect(confirmSpy).toHaveBeenCalled();
    expect(runtime.services.settings.getActiveProfile().activeTemplatePresetName).toBe('SameSchema');
    expect(runtime.services.table.getCatalog()?.['sheet_a']).toBeDefined();

    // Confirm: switch to default and apply the built-in default template.
    vi.spyOn(dialog, 'confirm').mockResolvedValue(true);
    await presets.selectGlobalPreset('');
    expect(runtime.services.settings.getActiveProfile().activeTemplatePresetName).toBe('');
    const keys = Object.keys(runtime.services.table.getCatalog() ?? {}).filter(k => k.startsWith('sheet_'));
    expect(keys.length).toBeGreaterThan(1);
    expect(keys).not.toContain('sheet_a');
    expect(keys).toContain('sheet_dCudvUnH');
  });

  it('P2-21a switching the chat preset back to default requires destructive confirmation', async () => {
    harness = await setupRuntime();
    const { runtime } = harness;
    const dialog = useDialogStore();
    const sheet = createSheet();
    await runtime.services.table.upsertSheet('sheet_a', sheet);
    await runtime.services.settings.upsertTemplatePreset({
      name: 'SameSchema',
      templateJson: JSON.stringify(blankCatalogOf(sheet)),
      updatedAt: 1,
    });
    await runtime.services.settings.upsertTemplatePreset({
      name: 'ChatSame',
      templateJson: JSON.stringify(blankCatalogOf(sheet)),
      updatedAt: 1,
    });
    await runtime.services.settings.withWrite(draft => {
      const profile = draft.profiles['']!;
      profile.activeTemplatePresetName = 'SameSchema';
      profile.sections['chatTemplateOverrides'] = { [CHAT_ID]: 'ChatSame' };
    });

    const presets = useTableTemplatePresets();
    const confirmSpy = vi.spyOn(dialog, 'confirm').mockResolvedValue(false);
    await presets.selectChatPreset('');
    expect(confirmSpy).toHaveBeenCalled();
    expect(readOverride(runtime)[CHAT_ID]).toBe('ChatSame');
    expect(runtime.services.table.getCatalog()?.['sheet_a']).toBeDefined();

    vi.spyOn(dialog, 'confirm').mockResolvedValue(true);
    await presets.selectChatPreset('');
    expect(readOverride(runtime)[CHAT_ID]).toBe('');
    const keys = Object.keys(runtime.services.table.getCatalog() ?? {}).filter(k => k.startsWith('sheet_'));
    expect(keys.length).toBeGreaterThan(1);
    expect(keys).not.toContain('sheet_a');
    expect(keys).toContain('sheet_dCudvUnH');
  });

  it('P2-21b template assistant compile+apply and visualizer mutations preserve sheet extras', async () => {
    const extrasSheet = createSheet({
      updateConfig: {
        uiSentinel: -1, contextDepth: -1, updateFrequency: -1, batchSize: -1, skipFloors: -1,
        groupId: 3, sendLatestRows: 2, sendRowsSqlTemplate: 'SELECT row_id FROM sheet_a',
      },
    } as never);
    const mate = {
      type: 'chatSheets',
      version: 1,
      updateConfigUiSentinel: -1,
      globalInjectionConfig: {
        readableEntryPlacement: { position: 'at_depth_as_system', depth: 2, order: 10000 },
        wrapperPlacement: { position: 'at_depth_as_system', depth: 2, order: 10000 },
      },
    };
    const jsonClone = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
    const expectExtras = (sheet: TableSheet | undefined): void => {
      const updateConfig = sheet?.updateConfig as unknown as Record<string, unknown>;
      expect(updateConfig['groupId']).toBe(3);
      expect(updateConfig['sendLatestRows']).toBe(2);
      expect(updateConfig['sendRowsSqlTemplate']).toBe('SELECT row_id FROM sheet_a');
    };

    // Template assistant: compile preview and applied upserts keep extras.
    const catalog = { mate, sheet_a: extrasSheet };
    let stored: Record<string, unknown> = jsonClone(catalog);
    const templateTableDomain = {
      getCatalog: (): Record<string, unknown> => jsonClone(stored),
      upsertSheet: async (sheetKey: string, sheet: unknown): Promise<unknown> => {
        stored[sheetKey] = jsonClone(sheet);
        return { written: true };
      },
      dropSheet: async (sheetKey: string): Promise<unknown> => {
        delete stored[sheetKey];
        return { written: true };
      },
      onTableUpdated: (): (() => void) => () => undefined,
    };
    const templateService = new TemplateAssistantService({ tableDomain: templateTableDomain as never });
    const compiled = templateService.compileProposal(catalog as never, [
      { kind: 'add_column', sheetKey: 'sheet_a', columnName: 'Age' },
    ]);
    expect(compiled.valid).toBe(true);
    const previewSheet = compiled.previewCatalog?.['sheet_a'] as TableSheet | undefined;
    expect(previewSheet?.content?.[0]).toContain('Age');
    expectExtras(previewSheet);
    expect(await templateService.applyCompiledProposal(compiled)).toEqual({ ok: true });
    const appliedSheet = stored['sheet_a'] as TableSheet;
    expect(appliedSheet.content?.[0]).toContain('Age');
    expectExtras(appliedSheet);
    templateService.dispose();

    // Visualizer domain: cell edit + column add keep extras on the upsert.
    stored = jsonClone(catalog);
    const visualizerTableDomain = {
      getCatalog: (): Record<string, unknown> => jsonClone(stored),
      upsertSheet: async (sheetKey: string, sheet: unknown): Promise<unknown> => {
        stored[sheetKey] = jsonClone(sheet);
        return { written: true };
      },
      dropSheet: async (sheetKey: string): Promise<unknown> => {
        delete stored[sheetKey];
        return { written: true };
      },
      onTableUpdated: (): (() => void) => () => undefined,
    };
    const visualizer = new VisualizerDomainService({ tableDomain: visualizerTableDomain as never });
    const updated = await visualizer.updateCell('sheet_a', '1', 1, 'Bob');
    expect(updated.ok).toBe(true);
    expectExtras(updated.sheet);
    expectExtras(stored['sheet_a'] as TableSheet);
    const added = await visualizer.addColumn('sheet_a', 'Age');
    expect(added.ok).toBe(true);
    expectExtras(stored['sheet_a'] as TableSheet);
    expect((stored['sheet_a'] as TableSheet).content?.[0]).toContain('Age');
    visualizer.dispose();
  });
});
