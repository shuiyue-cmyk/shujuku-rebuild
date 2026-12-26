// @vitest-environment jsdom
/**
 * W13-D: Template Management / Recovery Guard / Dropdown-Archive-Import /
 * Content Replace draft parity with d681465c (UI-02, UI-03, UI-04, UI-05,
 * UI-10, UI-11, UI-12, TB-11).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { NOOP_LOGGER } from '@core/contracts';
import type { TableSheet } from '@core/table-model';
import { createUdbAppRuntime } from '@app/runtime';
import { UdbChatMetaStore } from '@infra/persistence/chat-meta-store';
import { bindUiBridge, unbindUiBridge } from '@ui-bridge';
import { useDialogStore } from '../../src/presentation-v2/stores/dialog-store';
import { useTablePresetManagement } from '../../src/presentation-v2/composables/useTablePresetManagement';
import { useTableTemplatePresets, normalizeImportedTemplateCatalog_ACU } from '../../src/presentation-v2/composables/useTableTemplatePresets';
import {
  ensureTemplateRecoveryReady_ACU,
  findBlockingTemplateRecoveryWarning_ACU,
} from '../../src/presentation-v2/composables/useTemplateRecoveryGuard';
import { useContentReplaceStore } from '../../src/presentation-v2/stores/content-replace-store';

const CHAT_ID = 'w13d-chat';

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

function catalogOf(sheet: TableSheet): Record<string, unknown> {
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

async function setupRuntime(): Promise<Harness> {
  const messages: Array<Record<string, unknown>> = [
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
        characters: [{ avatar: 'char-A.png', name: 'W13D' }],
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

function readOverrides(runtime: Harness['runtime']): Record<string, unknown> {
  const raw = runtime.services.settings.getActiveProfile().sections['chatTemplateOverrides'];
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
}

describe('W13-D template UI parity', () => {
  let harness: Harness | null = null;

  beforeEach(() => {
    setActivePinia(createPinia());
    localStorage.clear();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    unbindUiBridge();
    if (harness) {
      await harness.runtime.dispose();
      harness = null;
    }
  });

  describe('UI-10 recovery guard warning classification', () => {
    it('blocks on corrupt-frame, replay-failure, indeterminate and convergence warnings', () => {
      const blocking = [
        'Ignored corrupt udb_v3 frame at floor 1 for slot "".',
        'Failed to decode udb_v3 snapshot at floor 2 for slot "": boom',
        'Failed to apply udb_v3 delta at floor 3 for slot "": boom',
        'Found 2 orphan udb_v3 delta frame(s) without a preceding snapshot for slot "".',
        'replay_requires_checkpoint_convergence: slot ""',
        'V2 history_indeterminate: unexpected frame order',
        'history indeterminate for slot ""',
        'replay failed for slot ""',
        'No surviving udb_v3 snapshot or checkpoint backup for slot ""',
      ];
      for (const warning of blocking) {
        expect(findBlockingTemplateRecoveryWarning_ACU([warning]), warning).toBeDefined();
      }
    });

    it('does not block on successful-recovery notes or empty warnings', () => {
      expect(findBlockingTemplateRecoveryWarning_ACU([])).toBeUndefined();
      expect(findBlockingTemplateRecoveryWarning_ACU([
        'Recovered udb_v3 replay for slot "" from checkpoint backup seq 3 after snapshot floor loss; applied 2 orphan delta(s).',
      ])).toBeUndefined();
      expect(findBlockingTemplateRecoveryWarning_ACU([
        'Promoted recovered udb_v3 checkpoint for slot "" onto floor 3 after snapshot floor loss.',
      ])).toBeUndefined();
    });

    it('ensureTemplateRecoveryReady_ACU fails closed on a corrupt-frame warning', async () => {
      harness = await setupRuntime();
      const { runtime } = harness;
      const dialog = useDialogStore();
      const confirmSpy = vi.spyOn(dialog, 'confirm').mockResolvedValue(true);
      const tableSpy = vi.spyOn(runtime.services.table, 'getSessionState');
      tableSpy.mockReturnValue({
        warnings: ['Ignored corrupt udb_v3 frame at floor 1 for slot ""'],
      } as never);
      expect((await ensureTemplateRecoveryReady_ACU('switch-template')).success).toBe(false);
      expect(confirmSpy).toHaveBeenCalledTimes(1);

      tableSpy.mockReturnValue({ warnings: [] } as never);
      expect((await ensureTemplateRecoveryReady_ACU('switch-template')).success).toBe(true);
      expect(confirmSpy).toHaveBeenCalledTimes(1);
    });
  });

  describe('UI-02 createBlankPreset uses built-in default template', () => {
    it('does not copy the active chat-overridden / custom global template', async () => {
      harness = await setupRuntime();
      const { runtime } = harness;
      const customSheet = createSheet({ uid: 'sheet_custom', name: 'CustomSheet' });
      await runtime.services.table.upsertSheet('sheet_custom', customSheet);
      await runtime.services.settings.upsertTemplatePreset({
        name: 'CustomGlobal',
        templateJson: JSON.stringify(catalogOf(customSheet)),
        updatedAt: 1,
      });
      await runtime.services.settings.withWrite(draft => {
        const profile = draft.profiles['']!;
        profile.activeTemplatePresetName = 'CustomGlobal';
        profile.sections['chatTemplateOverrides'] = { [CHAT_ID]: 'CustomGlobal' };
      });

      const dialog = useDialogStore();
      vi.spyOn(dialog, 'prompt').mockResolvedValue('BlankFromDefault');
      const mgmt = useTablePresetManagement();
      await mgmt.createBlankPreset();

      const stored = runtime.services.settings.getSnapshot().templatePresets['BlankFromDefault'];
      expect(stored).toBeDefined();
      const parsed = JSON.parse(stored!.templateJson) as Record<string, unknown>;
      // Built-in default template sheets, NOT the custom override structure.
      expect(parsed['sheet_dCudvUnH']).toBeDefined();
      expect(parsed['sheet_custom']).toBeUndefined();
      expect(parsed['mate']).toMatchObject({ type: 'chatSheets' });
    });
  });

  describe('UI-03 preset management destructive confirmation, failure checks, override respect', () => {
    it('setAsDefault asks before dropping columns and cancelling leaves everything untouched', async () => {
      harness = await setupRuntime();
      const { runtime } = harness;
      const wide = createSheet({ content: [['row_id', 'Name', 'Extra'], ['1', 'Alice', 'x']] });
      await runtime.services.table.upsertSheet('sheet_a', wide);
      const sparse = createSheet({ content: [['row_id', 'Name']] });
      await runtime.services.settings.upsertTemplatePreset({
        name: 'Sparse',
        templateJson: JSON.stringify(catalogOf(sparse)),
        updatedAt: 1,
      });

      const dialog = useDialogStore();
      const confirmSpy = vi.spyOn(dialog, 'confirm').mockResolvedValue(false);
      const mgmt = useTablePresetManagement();
      await mgmt.setAsDefault('Sparse');

      expect(confirmSpy).toHaveBeenCalledWith(expect.objectContaining({ title: '确认破坏性模板变更' }));
      expect(runtime.services.settings.getActiveProfile().activeTemplatePresetName).toBe('');
      const catalog = runtime.services.table.getCatalog();
      expect((catalog?.['sheet_a'] as TableSheet).content[0]).toEqual(['row_id', 'Name', 'Extra']);
    });

    it('setAsDefault under a chat override does not rewrite the overridden chat tables', async () => {
      harness = await setupRuntime();
      const { runtime } = harness;
      await runtime.services.table.upsertSheet('sheet_a', createSheet());
      const keepSheet = createSheet({
        uid: 'sheet_keep',
        name: 'KeepSheet',
        content: [['row_id', 'Keep']],
        sourceData: {
          note: '', initNode: '', deleteNode: '', updateNode: '', insertNode: '',
          ddl: 'CREATE TABLE sheet_keep (row_id INTEGER PRIMARY KEY, keep TEXT)',
        },
      } as never);
      await runtime.services.settings.upsertTemplatePreset({
        name: 'KeepPreset',
        templateJson: JSON.stringify(catalogOf(keepSheet)),
        updatedAt: 1,
      });
      const newGlobalSheet = createSheet({ uid: 'sheet_newg', name: 'NewGlobalSheet' });
      await runtime.services.settings.upsertTemplatePreset({
        name: 'NewGlobal',
        templateJson: JSON.stringify(catalogOf(newGlobalSheet)),
        updatedAt: 1,
      });
      await runtime.services.settings.withWrite(draft => {
        draft.profiles['']!.sections['chatTemplateOverrides'] = { [CHAT_ID]: 'KeepPreset' };
      });

      const dialog = useDialogStore();
      const seenTitles: string[] = [];
      vi.spyOn(dialog, 'confirm').mockImplementation(async (opts: { title: string }) => {
        seenTitles.push(opts.title);
        return false; // decline "follow global" so the override must survive
      });
      const mgmt = useTablePresetManagement();
      await mgmt.setAsDefault('NewGlobal');

      expect(runtime.services.settings.getActiveProfile().activeTemplatePresetName).toBe('NewGlobal');
      expect(seenTitles).not.toContain('确认破坏性模板变更');
      expect(readOverrides(runtime)[CHAT_ID]).toBe('KeepPreset');
      const catalog = runtime.services.table.getCatalog();
      expect(catalog?.['sheet_a']).toBeDefined();
      expect(catalog?.['sheet_newg']).toBeUndefined();
    });

    it('setAsDefault rolls the global pointer back when applying to the chat fails', async () => {
      harness = await setupRuntime();
      const { runtime } = harness;
      await runtime.services.table.upsertSheet('sheet_a', createSheet());
      await runtime.services.settings.upsertTemplatePreset({
        name: 'SameSchema',
        templateJson: JSON.stringify(catalogOf(createSheet())),
        updatedAt: 1,
      });
      vi.spyOn(runtime.services.table, 'applyTemplateCatalog')
        .mockRejectedValueOnce(new Error('commit exploded'));

      const dialog = useDialogStore();
      vi.spyOn(dialog, 'confirm').mockResolvedValue(true);
      const mgmt = useTablePresetManagement();
      await mgmt.setAsDefault('SameSchema');

      expect(runtime.services.settings.getActiveProfile().activeTemplatePresetName).toBe('');
    });
  });

  describe('UI-04 deletePreset fallbacks and override cleanup', () => {
    it('deleting the global default falls back (with destructive confirmation) and aborts on cancel', async () => {
      harness = await setupRuntime();
      const { runtime } = harness;
      const delSheet = createSheet({
        uid: 'sheet_del',
        name: 'DelSheet',
        content: [['row_id', 'Name'], ['1', 'x']],
      });
      await runtime.services.table.upsertSheet('sheet_del', delSheet);
      await runtime.services.settings.upsertTemplatePreset({
        name: 'DelPreset',
        templateJson: JSON.stringify(catalogOf(delSheet)),
        updatedAt: 1,
      });
      await runtime.services.settings.withWrite(draft => {
        const profile = draft.profiles['']!;
        profile.activeTemplatePresetName = 'DelPreset';
        profile.sections['chatTemplateOverrides'] = { 'other-chat': 'DelPreset' };
      });

      const dialog = useDialogStore();
      vi.spyOn(dialog, 'confirm')
        .mockResolvedValueOnce(true) // 删除全局模板预设
        .mockResolvedValueOnce(false); // destructive fallback confirmation -> cancel
      const mgmt = useTablePresetManagement();
      await mgmt.deletePreset('DelPreset');

      // Cancelled fallback: nothing deleted, global pointer intact.
      expect(runtime.services.settings.getSnapshot().templatePresets['DelPreset']).toBeDefined();
      expect(runtime.services.settings.getActiveProfile().activeTemplatePresetName).toBe('DelPreset');
    });

    it('deleting the global default confirmed falls back to built-in default and clears stale overrides', async () => {
      harness = await setupRuntime();
      const { runtime } = harness;
      const delSheet = createSheet({
        uid: 'sheet_del',
        name: 'DelSheet',
        content: [['row_id', 'Name'], ['1', 'x']],
      });
      await runtime.services.table.upsertSheet('sheet_del', delSheet);
      await runtime.services.settings.upsertTemplatePreset({
        name: 'DelPreset',
        templateJson: JSON.stringify(catalogOf(delSheet)),
        updatedAt: 1,
      });
      await runtime.services.settings.withWrite(draft => {
        const profile = draft.profiles['']!;
        profile.activeTemplatePresetName = 'DelPreset';
        profile.sections['chatTemplateOverrides'] = { 'other-chat': 'DelPreset' };
      });

      const dialog = useDialogStore();
      vi.spyOn(dialog, 'confirm').mockResolvedValue(true);
      const mgmt = useTablePresetManagement();
      await mgmt.deletePreset('DelPreset');

      expect(runtime.services.settings.getSnapshot().templatePresets['DelPreset']).toBeUndefined();
      expect(runtime.services.settings.getActiveProfile().activeTemplatePresetName).toBe('');
      expect(readOverrides(runtime)['other-chat']).toBeUndefined();
      const catalog = runtime.services.table.getCatalog();
      expect(catalog?.['sheet_del']).toBeUndefined();
      expect(catalog?.['sheet_dCudvUnH']).toBeDefined();
    });

    it('deleting the chat-override preset falls the chat back to the default snapshot and keeps the global', async () => {
      harness = await setupRuntime();
      const { runtime } = harness;
      const keepGlobalSheet = createSheet({ uid: 'sheet_kg', name: 'KeepGlobalSheet' });
      await runtime.services.settings.upsertTemplatePreset({
        name: 'KeepGlobal',
        templateJson: JSON.stringify(catalogOf(keepGlobalSheet)),
        updatedAt: 1,
      });
      const delSheet = createSheet({
        uid: 'sheet_del2',
        name: 'DelSheet2',
        content: [['row_id', 'Name'], ['1', 'x']],
      });
      await runtime.services.table.upsertSheet('sheet_del2', delSheet);
      await runtime.services.settings.upsertTemplatePreset({
        name: 'DelPreset2',
        templateJson: JSON.stringify(catalogOf(delSheet)),
        updatedAt: 1,
      });
      await runtime.services.settings.withWrite(draft => {
        const profile = draft.profiles['']!;
        profile.activeTemplatePresetName = 'KeepGlobal';
        profile.sections['chatTemplateOverrides'] = { [CHAT_ID]: 'DelPreset2', 'other-chat': 'DelPreset2' };
      });

      const dialog = useDialogStore();
      vi.spyOn(dialog, 'confirm').mockResolvedValue(true);
      const mgmt = useTablePresetManagement();
      await mgmt.deletePreset('DelPreset2');

      expect(runtime.services.settings.getSnapshot().templatePresets['DelPreset2']).toBeUndefined();
      expect(runtime.services.settings.getActiveProfile().activeTemplatePresetName).toBe('KeepGlobal');
      const overrides = readOverrides(runtime);
      expect(overrides[CHAT_ID]).not.toBe('DelPreset2');
      expect(overrides['other-chat']).toBeUndefined();
      const catalog = runtime.services.table.getCatalog();
      expect(catalog?.['sheet_del2']).toBeUndefined();
      expect(catalog?.['sheet_dCudvUnH']).toBeDefined();
    });
  });

  describe('UI-05 content replace prompt save failure preserves draft', () => {
    function failNextWrite(runtime: Harness['runtime']): void {
      vi.spyOn(runtime.services.settings, 'withWrite').mockResolvedValueOnce({
        ok: false,
        persisted: false,
        error: 'storage exploded',
        snapshot: runtime.services.settings.getSnapshot(),
      } as never);
    }

    it('dirty draft survives a failed save and can be retried successfully', async () => {
      harness = await setupRuntime();
      const { runtime } = harness;
      const store = useContentReplaceStore();
      store.refreshFromSettings();
      store.updatePromptSegment(0, { content: '编辑后的提示词 $CONTENT' });
      expect(store.promptDirty).toBe(true);

      failNextWrite(runtime);
      expect(await store.saveToSettings()).toBe(false);
      expect(store.promptGroup[0]?.content).toContain('编辑后的提示词');
      expect(store.promptDirty).toBe(true);

      expect(await store.saveToSettings()).toBe(true);
      expect(store.promptDirty).toBe(false);
      store.refreshFromSettings();
      expect(store.promptGroup[0]?.content).toContain('编辑后的提示词');
    });

    it('attempted prompt group is restored even when it was not marked dirty', async () => {
      harness = await setupRuntime();
      const { runtime } = harness;
      const store = useContentReplaceStore();
      store.refreshFromSettings();
      // selectPreset-style assignment: promptGroup replaced without dirty flag.
      store.promptGroup = [{ role: 'USER', content: '直接赋值的草稿 $CONTENT', deletable: true }];
      store.promptDirty = false;

      failNextWrite(runtime);
      expect(await store.saveToSettings()).toBe(false);
      expect(store.promptGroup[0]?.content).toContain('直接赋值的草稿');
      expect(store.promptDirty).toBe(true);
    });
  });

  describe('UI-11 dropdown labels', () => {
    it('shows default sheet count, divergence suffix and library-missing indicator', async () => {
      harness = await setupRuntime();
      const { runtime } = harness;
      const diverged = createSheet({ content: [['row_id', 'Other'], ['1', 'Bob']] });
      await runtime.services.table.upsertSheet('sheet_a', diverged);
      await runtime.services.settings.upsertTemplatePreset({
        name: 'LibPreset',
        templateJson: JSON.stringify(catalogOf(createSheet())),
        updatedAt: 1,
      });
      await runtime.services.settings.withWrite(draft => {
        draft.profiles['']!.sections['chatTemplateOverrides'] = { [CHAT_ID]: 'LibPreset' };
      });

      const presets = useTableTemplatePresets();
      presets.refresh();
      const defaultItem = presets.chatPresetItems.value.find(item => item.value === 'global:');
      expect(defaultItem?.meta).toBe('8 张表');
      const snapshotItem = presets.chatPresetItems.value.find(item => item.value === 'snapshot:LibPreset');
      expect(snapshotItem).toBeDefined();
      expect(snapshotItem!.label).toContain('内容已偏离库预设');
      expect(snapshotItem!.meta).toContain('张表');
      expect(presets.chatSnapshotDiffersFromLibrary.value).toBe(true);

      // Preset deleted from the library: the snapshot item must say so.
      await runtime.services.settings.withWrite(draft => {
        draft.profiles['']!.sections['chatTemplateOverrides'] = { [CHAT_ID]: 'GhostPreset' };
      });
      presets.refresh();
      const ghostItem = presets.chatPresetItems.value.find(item => item.value === 'snapshot:GhostPreset');
      expect(ghostItem).toBeDefined();
      expect(ghostItem!.meta).toContain('库中已无同名预设');
      expect(ghostItem!.label).not.toContain('内容已偏离库预设');
    });
  });

  describe('UI-12 selectable archived templates', () => {
    it('restores the archive the user picks, not silently the latest', async () => {
      harness = await setupRuntime();
      const { runtime } = harness;
      await runtime.services.table.upsertSheet('sheet_a', createSheet());
      const arch1 = createSheet({
        uid: 'sheet_arch1',
        name: 'ArchOneSheet',
        content: [['row_id', 'A']],
        sourceData: {
          note: '', initNode: '', deleteNode: '', updateNode: '', insertNode: '',
          ddl: 'CREATE TABLE sheet_arch1 (row_id INTEGER PRIMARY KEY, a TEXT)',
        },
      } as never);
      const arch2 = createSheet({
        uid: 'sheet_arch2',
        name: 'ArchTwoSheet',
        content: [['row_id', 'B']],
        sourceData: {
          note: '', initNode: '', deleteNode: '', updateNode: '', insertNode: '',
          ddl: 'CREATE TABLE sheet_arch2 (row_id INTEGER PRIMARY KEY, b TEXT)',
        },
      } as never);
      const metaStore = new UdbChatMetaStore();
      expect(metaStore.setScopedConfig(harness.chatMessages as never, '', {
        templateArchives: [
          { label: '归档一', presetName: 'ArchOne', catalog: catalogOf(arch1) },
          { label: '归档二', presetName: 'ArchTwo', catalog: catalogOf(arch2) },
        ],
      })).toBe(true);

      const dialog = useDialogStore();
      const chooseSpy = vi.spyOn(dialog, 'choose');
      vi.spyOn(dialog, 'confirm').mockResolvedValue(true);
      const presets = useTableTemplatePresets();
      presets.refresh();
      expect(presets.chatArchiveItems.value.map(item => item.label)).toEqual(
        expect.arrayContaining(['归档一', '归档二']),
      );

      // Cancelling the picker changes nothing.
      chooseSpy.mockResolvedValueOnce(null as never);
      await presets.restoreArchivedChatTemplate();
      expect(runtime.services.table.getCatalog()?.['sheet_arch1']).toBeUndefined();
      expect(runtime.services.table.getCatalog()?.['sheet_a']).toBeDefined();

      // Picking the FIRST archive (not the latest) restores that snapshot.
      chooseSpy.mockResolvedValueOnce('archive:0' as never);
      await presets.restoreArchivedChatTemplate();
      const catalog = runtime.services.table.getCatalog();
      expect(catalog?.['sheet_arch1']).toBeDefined();
      expect(catalog?.['sheet_arch2']).toBeUndefined();
      expect(readOverrides(runtime)[CHAT_ID]).toBe('ArchOne');
    });
  });

  describe('TB-11 import normalization', () => {
    it('normalizeImportedTemplateCatalog_ACU fills mate/sourceData/updateConfig/exportConfig/orderNo/uid defaults', () => {
      const normalized = normalizeImportedTemplateCatalog_ACU({
        sheet_min: { name: '最小表', content: [['row_id', '列一']] },
        sheet_min2: {
          name: '第二表',
          content: [['row_id', '列二']],
          updateConfig: { uiSentinel: 0, updateFrequency: 0, skipFloors: 2 },
        },
      });
      expect(normalized).not.toBeNull();
      const mate = normalized!.mate as unknown as Record<string, unknown>;
      expect(mate['type']).toBe('chatSheets');
      expect(mate['updateConfigUiSentinel']).toBe(-1);
      expect(mate['globalInjectionConfig']).toMatchObject({
        readableEntryPlacement: expect.any(Object),
        wrapperPlacement: expect.any(Object),
      });

      const first = normalized!['sheet_min'] as unknown as Record<string, unknown>;
      expect(first['uid']).toBe('sheet_min');
      expect(first['orderNo']).toBe(0);
      expect(first['sourceData']).toMatchObject({
        note: '', initNode: '', deleteNode: '', updateNode: '', insertNode: '',
      });
      expect(first['updateConfig']).toMatchObject({
        uiSentinel: -1, contextDepth: -1, updateFrequency: -1, batchSize: -1, skipFloors: -1,
      });
      expect(first['exportConfig']).toMatchObject({
        entryName: '最小表',
        entryType: 'constant',
        enabled: false,
        preventRecursion: true,
        entryPlacement: expect.any(Object),
        extraIndexPlacement: expect.any(Object),
        fixedEntryPlacement: expect.any(Object),
        fixedIndexPlacement: expect.any(Object),
      });

      const second = normalized!['sheet_min2'] as unknown as Record<string, unknown>;
      expect(second['orderNo']).toBe(1);
      // Legacy 0 sentinel values migrate to -1; explicit non-zero values stay.
      expect(second['updateConfig']).toMatchObject({
        uiSentinel: -1, updateFrequency: -1, skipFloors: 2,
      });

      expect(normalizeImportedTemplateCatalog_ACU({ hello: 'world' })).toBeNull();
      expect(normalizeImportedTemplateCatalog_ACU({ sheet_bad: { name: 'X' } })).toBeNull();
      expect(normalizeImportedTemplateCatalog_ACU({ sheet_noname: { content: [['row_id', 'C']] } })).toBeNull();
      expect(normalizeImportedTemplateCatalog_ACU({
        mate: { type: 'notChatSheets' },
        sheet_x: { name: 'X表', content: [['row_id', 'C']] },
      })).toBeNull();
      expect(normalizeImportedTemplateCatalog_ACU('not json')).toBeNull();
    });

    it('keeps explicit sentinel values when the template is already migrated', () => {
      const normalized = normalizeImportedTemplateCatalog_ACU({
        mate: { type: 'chatSheets', version: 1, updateConfigUiSentinel: -1 },
        sheet_x: {
          name: 'X表',
          content: [['row_id', 'C']],
          updateConfig: { uiSentinel: -1, updateFrequency: 0, skipFloors: 0 },
        },
      });
      const sheet = normalized!['sheet_x'] as unknown as Record<string, unknown>;
      expect(sheet['updateConfig']).toMatchObject({ updateFrequency: 0, skipFloors: 0 });
    });

    it('importPresetForCurrentChat stores a normalized minimal template', async () => {
      harness = await setupRuntime();
      const { runtime } = harness;
      const dialog = useDialogStore();
      vi.spyOn(dialog, 'confirm').mockResolvedValue(true);
      const presets = useTableTemplatePresets();
      const minimal = {
        sheet_min: { name: '最小表', content: [['row_id', '列一']] },
      };
      const file = new File([JSON.stringify(minimal)], 'minimal-import.json', { type: 'application/json' });
      await presets.importPresetForCurrentChat(file);

      const stored = runtime.services.settings.getSnapshot().templatePresets['minimal-import'];
      expect(stored).toBeDefined();
      const parsed = JSON.parse(stored!.templateJson) as Record<string, unknown>;
      const sheet = parsed['sheet_min'] as Record<string, unknown>;
      expect(sheet['uid']).toBe('sheet_min');
      expect(sheet['orderNo']).toBe(0);
      expect(sheet['sourceData']).toMatchObject({ note: '', initNode: '', updateNode: '' });
      expect(parsed['mate']).toMatchObject({ type: 'chatSheets', updateConfigUiSentinel: -1 });
      expect(readOverrides(runtime)[CHAT_ID]).toBe('minimal-import');
    });
  });
});
