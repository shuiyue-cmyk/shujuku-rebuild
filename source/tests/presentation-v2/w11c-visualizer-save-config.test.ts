// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { NOOP_LOGGER } from '@core/contracts';
import type { TableSheet } from '@core/table-model';
import { createUdbAppRuntime } from '@app/runtime';
import { bindUiBridge, unbindUiBridge } from '@ui-bridge';
import {
  VisualizerDomainService,
  appendVisualizerDDLColumn,
  removeVisualizerDDLColumnAtIndex,
  replaceVisualizerTemporaryRowIds as replaceInDomain,
  updateVisualizerDDLColumnComment,
  validateVisualizerDDLAgainstHeaders,
} from '../../src/domain/assistants/visualizer-domain';
import { useVisualizerStore } from '../../src/presentation-v2/stores/visualizer-store';
import {
  replaceVisualizerTemporaryRowIds,
  useVisualizerSave,
} from '../../src/presentation-v2/composables/visualizer/useVisualizerSave';
import {
  getVisualizerPlacementFallback,
  useVisualizerConfigEditing,
} from '../../src/presentation-v2/composables/visualizer/useVisualizerConfigEditing';

const CHAT_ID = 'w11c-chat';

const CUSTOM_DDL = [
  'CREATE TABLE sheet_a (',
  '  row_id INTEGER PRIMARY KEY, -- 行号',
  '  name TEXT NOT NULL, -- 姓名',
  '  age INTEGER CHECK (age >= 0), -- 年龄',
  '  CONSTRAINT age_chk CHECK (age < 1000)',
  ');',
].join('\n');

const SWAPPED_DDL = [
  'CREATE TABLE sheet_a (',
  '  row_id INTEGER PRIMARY KEY, -- 行号',
  '  age INTEGER, -- 年龄',
  '  name TEXT -- 姓名',
  ');',
].join('\n');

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

function jsonClone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

const EDITED_MATE_GLOBAL = {
  readableEntryPlacement: { position: 'after_character_definition', depth: 3, order: 777 },
  wrapperPlacement: { position: 'before_character_definition', depth: 2, order: 778 },
};

interface Harness {
  runtime: Awaited<ReturnType<typeof createUdbAppRuntime>>;
}

async function setupRuntime(): Promise<Harness> {
  const messages = [
    { name: 'System', is_system: true, mes: 'system prompt' },
    { name: 'User', is_user: true, mes: 'hi' },
    { name: 'Char', is_user: false, mes: 'first reply' },
  ];
  const store: Record<string, unknown> = {};
  const win: Record<string, unknown> = {
    SillyTavern: {
      getContext: () => ({
        chat: messages,
        chatId: CHAT_ID,
        characterId: 0,
        characters: [{ avatar: 'char-A.png', name: 'W11C' }],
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
  return { runtime };
}

describe('W11-C visualizer save & config editing (AI-25/26/27, PW-30, TB-12, AI-21/29)', () => {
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

  function loadDraft(data: Record<string, unknown>, order: string[]): void {
    const visualizer = useVisualizerStore();
    visualizer.loadSnapshot(jsonClone(data), order);
    if (order[0]) visualizer.currentSheetKey = order[0];
  }

  // ─── AI-25 pure helper ────────────────────────────────────────────────────

  it('replaceVisualizerTemporaryRowIds assigns sequential canonical ids per sheet without collisions', () => {
    const data: Record<string, unknown> = {
      mate: { type: 'chatSheets', version: 1 },
      sheet_a: {
        content: [
          ['row_id', 'Name'],
          ['1', 'Alice'],
          ['4', 'Dan'],
          ['temp_100_1', 'Bob'],
          ['temp_100_2', 'Cara'],
          ['__acu_vis_tmp_row_x', 'Eve'],
        ],
      },
      sheet_b: {
        content: [
          ['row_id', 'Item'],
          ['temp_b1', 'Lantern'],
          ['2', 'Rope'],
        ],
      },
    };
    const mapping = replaceInDomain(data);
    const sheetA = data['sheet_a'] as { content: unknown[][] };
    expect(sheetA.content.slice(1).map(row => row[0])).toEqual(['1', '4', '5', '6', '7']);
    expect(mapping['temp_100_1']).toBe('5');
    expect(mapping['temp_100_2']).toBe('6');
    expect(mapping['__acu_vis_tmp_row_x']).toBe('7');
    const sheetB = data['sheet_b'] as { content: unknown[][] };
    expect(sheetB.content.slice(1).map(row => row[0])).toEqual(['3', '2']);
    expect(JSON.stringify(data)).not.toContain('temp_');
    // The save composable re-exports the same helper.
    expect(replaceVisualizerTemporaryRowIds).toBe(replaceInDomain);
  });

  // ─── AI-21 pure DDL helpers ───────────────────────────────────────────────

  it('DDL helpers preserve custom comments/constraints on rename, append and remove', () => {
    const headers = ['row_id', '姓名', '年龄'];
    expect(validateVisualizerDDLAgainstHeaders(CUSTOM_DDL, headers).valid).toBe(true);

    const renamed = updateVisualizerDDLColumnComment(CUSTOM_DDL, 'name', '名字');
    expect(renamed).toContain('-- 名字');
    expect(renamed).not.toContain('-- 姓名');
    expect(renamed).toContain('name TEXT NOT NULL');
    expect(renamed).toContain('CHECK (age >= 0)');
    expect(renamed).toContain('CONSTRAINT age_chk CHECK (age < 1000)');
    expect(renamed).toContain('-- 年龄');

    const appended = appendVisualizerDDLColumn(CUSTOM_DDL, '城市');
    expect(appended).toContain('-- 城市');
    expect(appended).toContain('CONSTRAINT age_chk CHECK (age < 1000)');
    expect(appended).toContain('age INTEGER CHECK (age >= 0), -- 年龄');
    expect(validateVisualizerDDLAgainstHeaders(appended, [...headers, '城市']).valid).toBe(true);

    const removed = removeVisualizerDDLColumnAtIndex(CUSTOM_DDL, 2);
    expect(removed).not.toContain('age INTEGER');
    expect(removed).toContain('name TEXT NOT NULL, -- 姓名');
    expect(removed).toContain('CONSTRAINT age_chk CHECK (age < 1000)');
    expect(validateVisualizerDDLAgainstHeaders(removed, ['row_id', '姓名']).valid).toBe(true);
  });

  it('DDL validation checks column names and order, not just count', () => {
    const headers = ['row_id', '姓名', '年龄'];
    const swapped = validateVisualizerDDLAgainstHeaders(SWAPPED_DDL, headers);
    expect(swapped.valid).toBe(false);
    expect(swapped.message).toContain('不匹配');

    const wrongName = validateVisualizerDDLAgainstHeaders(
      'CREATE TABLE sheet_a (row_id INTEGER PRIMARY KEY, title TEXT -- 标题, age INTEGER -- 年龄)',
      headers,
    );
    expect(wrongName.valid).toBe(false);
  });

  // ─── Config editing (AI-21 / AI-29), pinia only ───────────────────────────

  it('updateHeader/addColumn/deleteColumn preserve custom DDL in the editor', () => {
    const sheet = createSheet({
      content: [['row_id', '姓名', '年龄'], ['1', '张三', '20']],
      sourceData: {
        note: '', initNode: '', deleteNode: '', updateNode: '', insertNode: '', ddl: CUSTOM_DDL,
      },
    } as never);
    loadDraft({ mate: { type: 'chatSheets', version: 1 }, sheet_a: sheet }, ['sheet_a']);
    const editing = useVisualizerConfigEditing();
    const visualizer = useVisualizerStore();

    editing.updateHeader(0, '名字');
    let draft = visualizer.tempData!['sheet_a'] as TableSheet;
    expect(draft.content[0]).toEqual(['row_id', '名字', '年龄']);
    expect(draft.sourceData.ddl).toContain('-- 名字');
    expect(draft.sourceData.ddl).not.toContain('-- 姓名');
    expect(draft.sourceData.ddl).toContain('NOT NULL');
    expect(draft.sourceData.ddl).toContain('CHECK (age >= 0)');
    expect(editing.validateDDL().valid).toBe(true);

    editing.addColumn('城市');
    draft = visualizer.tempData!['sheet_a'] as TableSheet;
    expect(draft.content[0]).toContain('城市');
    expect(draft.sourceData.ddl).toContain('-- 城市');
    expect(draft.sourceData.ddl).toContain('CONSTRAINT age_chk CHECK (age < 1000)');
    expect(draft.sourceData.ddl).toContain('-- 年龄');
    expect(editing.validateDDL().valid).toBe(true);

    editing.deleteColumn(1);
    draft = visualizer.tempData!['sheet_a'] as TableSheet;
    expect(draft.content[0]).toEqual(['row_id', '名字', '城市']);
    expect(draft.sourceData.ddl).not.toContain('age INTEGER');
    expect(draft.sourceData.ddl).toContain('-- 名字');
    expect(draft.sourceData.ddl).toContain('-- 城市');
    expect(draft.sourceData.ddl).toContain('CONSTRAINT age_chk CHECK (age < 1000)');
    expect(editing.validateDDL().valid).toBe(true);
  });

  it('addColumn fails closed when the current DDL does not match the headers', () => {
    const sheet = createSheet({
      content: [['row_id', '姓名', '年龄'], ['1', '张三', '20']],
      sourceData: {
        note: '', initNode: '', deleteNode: '', updateNode: '', insertNode: '', ddl: SWAPPED_DDL,
      },
    } as never);
    loadDraft({ mate: { type: 'chatSheets', version: 1 }, sheet_a: sheet }, ['sheet_a']);
    const editing = useVisualizerConfigEditing();
    expect(editing.validateDDL().valid).toBe(false);

    editing.addColumn('城市');
    const draft = useVisualizerStore().tempData!['sheet_a'] as TableSheet;
    expect(draft.content[0]).toEqual(['row_id', '姓名', '年龄']);
    expect(draft.sourceData.ddl).toBe(SWAPPED_DDL);
  });

  it('placement fallbacks are per-table-type (AI-29) and global defaults are the legacy pair', () => {
    expect(getVisualizerPlacementFallback('fixedEntryPlacement', '总结表'))
      .toEqual({ position: 'at_depth_as_system', depth: 9999, order: 99987 });
    expect(getVisualizerPlacementFallback('fixedIndexPlacement', '总结表'))
      .toEqual({ position: 'at_depth_as_system', depth: 9999, order: 99988 });
    expect(getVisualizerPlacementFallback('fixedEntryPlacement', '纪要表').order).toBe(99987);
    expect(getVisualizerPlacementFallback('fixedEntryPlacement', '总体大纲'))
      .toEqual({ position: 'at_depth_as_system', depth: 9998, order: 99985 });
    expect(getVisualizerPlacementFallback('fixedIndexPlacement', '总体大纲').order).toBe(99986);
    expect(getVisualizerPlacementFallback('fixedEntryPlacement', '重要人物表'))
      .toEqual({ position: 'at_depth_as_system', depth: 10000, order: 99983 });
    expect(getVisualizerPlacementFallback('fixedIndexPlacement', '重要人物表').order).toBe(99984);
    expect(getVisualizerPlacementFallback('fixedEntryPlacement', '普通表'))
      .toEqual({ position: 'at_depth_as_system', depth: 2, order: 99990 });
    expect(getVisualizerPlacementFallback('entryPlacement', '总结表').order).toBe(10000);
    expect(getVisualizerPlacementFallback('extraIndexPlacement', '总结表').order).toBe(10010);

    const sheet = createSheet({ name: '总结表', exportConfig: undefined } as never);
    loadDraft({ mate: { type: 'chatSheets', version: 1 }, sheet_a: sheet }, ['sheet_a']);
    const editing = useVisualizerConfigEditing();
    expect(editing.getPlacement('fixedEntryPlacement').order).toBe(99987);
    expect(editing.getGlobalPlacement('readableEntryPlacement'))
      .toEqual({ position: 'before_character_definition', depth: 2, order: 99981 });
    expect(editing.getGlobalPlacement('wrapperPlacement'))
      .toEqual({ position: 'before_character_definition', depth: 2, order: 99980 });

    editing.updateGlobalPlacement('wrapperPlacement', 'order', 12345);
    const mate = useVisualizerStore().tempData!['mate'] as Record<string, unknown>;
    const globalCfg = mate['globalInjectionConfig'] as Record<string, Record<string, unknown>>;
    expect(globalCfg['wrapperPlacement']?.['order']).toBe(12345);
    expect(globalCfg['readableEntryPlacement']?.['order']).toBe(99981);
  });

  // ─── Domain service (AI-25 / AI-21) ───────────────────────────────────────

  it('VisualizerDomainService allocates canonical ids for temp rows and preserves custom DDL', async () => {
    const stored: Record<string, unknown> = {
      mate: { type: 'chatSheets', version: 1 },
      sheet_a: createSheet({
        content: [['row_id', 'Name'], ['1', 'Alice']],
        sourceData: {
          note: '', initNode: '', deleteNode: '', updateNode: '', insertNode: '',
          ddl: 'CREATE TABLE sheet_a (\n  row_id INTEGER PRIMARY KEY, -- 行号\n  name TEXT NOT NULL -- Name\n);',
        },
      } as never),
    };
    const stubTable = {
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
    const service = new VisualizerDomainService({ tableDomain: stubTable as never });

    const added = await service.addRow('sheet_a', ['temp_999_1', 'Carol']);
    expect(added.ok).toBe(true);
    const afterAdd = stored['sheet_a'] as TableSheet;
    expect(afterAdd.content[2]).toEqual(['2', 'Carol']);
    expect(JSON.stringify(stored)).not.toContain('temp_');

    const withColumn = await service.addColumn('sheet_a', 'Age');
    expect(withColumn.ok).toBe(true);
    const afterColumn = stored['sheet_a'] as TableSheet;
    expect(afterColumn.sourceData.ddl).toContain('NOT NULL');
    expect(afterColumn.sourceData.ddl).toContain('-- Age');

    const renamed = await service.renameColumn('sheet_a', 1, 'Full Name');
    expect(renamed.ok).toBe(true);
    const afterRename = stored['sheet_a'] as TableSheet;
    expect(afterRename.sourceData.ddl).toContain('-- Full Name');
    expect(afterRename.sourceData.ddl).toContain('NOT NULL');
    service.dispose();
  });

  // ─── Save routes with the real runtime (AI-25 / AI-26 / TB-12) ───────────

  it('saveDataToCurrentMessage canonicalizes temp ids, writes them back to the store, and persists mate', async () => {
    harness = await setupRuntime();
    const { runtime } = harness;
    await runtime.services.table.upsertSheet('sheet_a', createSheet());
    loadDraft({
      mate: { type: 'chatSheets', version: 1 },
      sheet_a: createSheet(),
    }, ['sheet_a']);
    const visualizer = useVisualizerStore();
    visualizer.addRow();
    visualizer.updateCell(1, 0, 'Bob');
    visualizer.tempData!['mate'] = {
      type: 'chatSheets',
      version: 1,
      globalInjectionConfig: jsonClone(EDITED_MATE_GLOBAL),
    };

    const save = useVisualizerSave();
    expect(await save.saveDataToCurrentMessage()).toBe(true);

    const catalog = runtime.services.table.getCatalog() as unknown as Record<string, unknown>;
    const sheet = catalog['sheet_a'] as TableSheet;
    expect(sheet.content.slice(1).map(row => row[0])).toEqual(['1', '2']);
    expect(JSON.stringify(catalog)).not.toContain('temp_');
    const mate = catalog['mate'] as Record<string, unknown>;
    expect(mate['globalInjectionConfig']).toEqual(EDITED_MATE_GLOBAL);
    const draftSheet = visualizer.tempData!['sheet_a'] as TableSheet;
    expect(draftSheet.content.slice(1).map(row => row[0])).toEqual(['1', '2']);
  });

  it('saveTemplateToCurrentChat persists mate and the actual template structure snapshot (TB-12)', async () => {
    harness = await setupRuntime();
    const { runtime } = harness;
    await runtime.services.table.upsertSheet('sheet_a', createSheet());
    loadDraft({
      mate: { type: 'chatSheets', version: 1 },
      sheet_a: createSheet(),
    }, ['sheet_a']);
    const visualizer = useVisualizerStore();
    visualizer.addRow();
    visualizer.updateCell(1, 0, 'Bob');
    visualizer.tempData!['mate'] = {
      type: 'chatSheets',
      version: 1,
      globalInjectionConfig: jsonClone(EDITED_MATE_GLOBAL),
    };

    const save = useVisualizerSave();
    expect(await save.saveTemplateToCurrentChat()).toBe(true);

    const catalog = runtime.services.table.getCatalog() as unknown as Record<string, unknown>;
    expect(JSON.stringify(catalog)).not.toContain('temp_');
    expect((catalog['mate'] as Record<string, unknown>)['globalInjectionConfig']).toEqual(EDITED_MATE_GLOBAL);

    const sections = runtime.services.settings.getActiveProfile().sections;
    const snapshots = sections['chatTemplateSnapshots'] as Record<string, unknown> | undefined;
    expect(snapshots?.[CHAT_ID]).toBeTypeOf('string');
    const snapshot = JSON.parse(String(snapshots?.[CHAT_ID])) as Record<string, unknown>;
    const snapshotSheet = snapshot['sheet_a'] as TableSheet;
    expect(snapshotSheet.content[0]).toEqual(['row_id', 'Name']);
    expect(snapshotSheet.content.slice(1).map(row => row[0])).toEqual(['1', '2']);
    expect((snapshot['mate'] as Record<string, unknown>)['globalInjectionConfig']).toEqual(EDITED_MATE_GLOBAL);
    const overrides = sections['chatTemplateOverrides'] as Record<string, unknown> | undefined;
    expect(overrides?.[CHAT_ID]).toBeDefined();
  });

  it('saveTemplateToGlobal persists mate/globalInjectionConfig into the preset payload', async () => {
    harness = await setupRuntime();
    const { runtime } = harness;
    await runtime.services.table.upsertSheet('sheet_a', createSheet());
    await runtime.services.settings.upsertTemplatePreset({
      name: 'GlobalA',
      templateJson: JSON.stringify({ mate: { type: 'chatSheets', version: 1 }, sheet_a: createSheet() }),
      updatedAt: 1,
    });
    await runtime.services.settings.withWrite(draft => {
      draft.profiles['']!.activeTemplatePresetName = 'GlobalA';
    });
    loadDraft({
      mate: { type: 'chatSheets', version: 1, globalInjectionConfig: jsonClone(EDITED_MATE_GLOBAL) },
      sheet_a: createSheet({ name: 'EditedViaGlobal' }),
    }, ['sheet_a']);

    const save = useVisualizerSave({ confirmOverwriteGlobalPreset: async () => true });
    expect(await save.saveTemplateToGlobal()).toBe(true);
    const presetJson = runtime.services.settings.getSnapshot().templatePresets['GlobalA']?.templateJson ?? '';
    const preset = JSON.parse(presetJson) as Record<string, unknown>;
    expect((preset['mate'] as Record<string, unknown>)['globalInjectionConfig']).toEqual(EDITED_MATE_GLOBAL);
    expect(((preset['sheet_a'] as TableSheet).name)).toBe('EditedViaGlobal');
  });

  // ─── AI-27 / PW-30 vector sync ────────────────────────────────────────────

  function loadFullCatalogDraft(runtime: Harness['runtime']): { sheetKeys: string[]; chronicleKey: string } {
    const catalog = runtime.services.table.getCatalog() as unknown as Record<string, TableSheet>;
    const sheetKeys = Object.keys(catalog).filter(key => key.startsWith('sheet_'));
    const chronicleKey = sheetKeys.find(key => String(catalog[key]?.name ?? '').trim() === '纪要表') ?? '';
    loadDraft(jsonClone(catalog) as Record<string, unknown>, sheetKeys);
    return { sheetKeys, chronicleKey };
  }

  it('saving a chronicle sheet triggers vector index sync when indexing is enabled', async () => {
    harness = await setupRuntime();
    const { runtime } = harness;
    // The runtime materializes the default template (incl. 纪要表) on
    // start; edit that sheet instead of seeding a colliding namesake.
    const { chronicleKey } = loadFullCatalogDraft(runtime);
    expect(chronicleKey).not.toBe('');
    const visualizer = useVisualizerStore();
    visualizer.currentSheetKey = chronicleKey;
    visualizer.addRow();
    visualizer.updateCell(0, 0, '新事件');

    const syncSpy = vi.spyOn(runtime.services.vector, 'syncChronicleIndex')
      .mockResolvedValue({ ok: true } as never);
    vi.spyOn(runtime.services.vector, 'getConfig').mockReturnValue({ enabled: true } as never);

    const save = useVisualizerSave();
    expect(await save.saveDataToCurrentMessage()).toBe(true);
    expect(syncSpy).toHaveBeenCalledTimes(1);
    expect(syncSpy.mock.calls[0]?.[0]).toMatchObject({ chatId: CHAT_ID });
  });

  it('deleting the last chronicle sheet cleans up the vector index scope', async () => {
    harness = await setupRuntime();
    const { runtime } = harness;
    const { sheetKeys, chronicleKey } = loadFullCatalogDraft(runtime);
    expect(chronicleKey).not.toBe('');
    const visualizer = useVisualizerStore();
    const catalogBefore = runtime.services.table.getCatalog() as unknown as Record<string, TableSheet>;
    // Delete every summary/outline sheet so none remains in the draft.
    for (const key of sheetKeys) {
      const name = String(catalogBefore[key]?.name ?? '').trim();
      if (name === '纪要表' || name === '总结表' || name === '总体大纲') {
        visualizer.deleteSheet(key);
      }
    }
    expect(visualizer.tempData?.[chronicleKey]).toBeUndefined();

    const deleteSpy = vi.spyOn(runtime.services.vector, 'deleteScopeIndex')
      .mockResolvedValue(true as never);
    vi.spyOn(runtime.services.vector, 'getConfig').mockReturnValue({ enabled: true } as never);
    const syncSpy = vi.spyOn(runtime.services.vector, 'syncChronicleIndex')
      .mockResolvedValue({ ok: true } as never);

    const save = useVisualizerSave();
    expect(await save.saveTemplateToCurrentChat()).toBe(true);
    expect(runtime.services.table.getCatalog()?.[chronicleKey]).toBeUndefined();
    expect(deleteSpy).toHaveBeenCalledWith(CHAT_ID, '');
    expect(syncSpy).not.toHaveBeenCalled();
  });

  // ─── TB-12 rollback ───────────────────────────────────────────────────────

  it('a mid-save failure rolls back the whole catalog snapshot', async () => {
    harness = await setupRuntime();
    const { runtime } = harness;
    await runtime.services.table.upsertSheet('sheet_a', createSheet());
    await runtime.services.table.upsertSheet('sheet_b', createSheet({
      uid: 'sheet_b',
      name: 'SheetB',
      content: [['row_id', 'Name'], ['1', 'Bob']],
      sourceData: {
        note: '', initNode: '', deleteNode: '', updateNode: '', insertNode: '',
        ddl: 'CREATE TABLE sheet_b (row_id INTEGER PRIMARY KEY, name TEXT)',
      },
    } as never));
    loadDraft({
      mate: { type: 'chatSheets', version: 1 },
      sheet_a: createSheet(),
      sheet_b: createSheet({
        uid: 'sheet_b',
        name: 'SheetB',
        content: [['row_id', 'Name'], ['1', 'Bob']],
        sourceData: {
          note: '', initNode: '', deleteNode: '', updateNode: '', insertNode: '',
          ddl: 'CREATE TABLE sheet_b (row_id INTEGER PRIMARY KEY, name TEXT)',
        },
      } as never),
    }, ['sheet_a', 'sheet_b']);
    const visualizer = useVisualizerStore();
    (visualizer.tempData!['sheet_a'] as TableSheet).content[1]![1] = 'Alicia';
    (visualizer.tempData!['sheet_b'] as TableSheet).content[1]![1] = 'Bobby';

    const table = runtime.services.table;
    const originalUpsert = table.upsertSheet.bind(table);
    let upsertCalls = 0;
    vi.spyOn(table, 'upsertSheet').mockImplementation(async (...args: Parameters<typeof originalUpsert>) => {
      upsertCalls += 1;
      if (upsertCalls === 2) throw new Error('boom-mid-save');
      return originalUpsert(...args);
    });

    const save = useVisualizerSave();
    expect(await save.saveDataToCurrentMessage()).toBe(false);
    const catalog = runtime.services.table.getCatalog();
    expect((catalog?.['sheet_a'] as TableSheet).content[1]).toEqual(['1', 'Alice']);
    expect((catalog?.['sheet_b'] as TableSheet).content[1]).toEqual(['1', 'Bob']);
  });
});
