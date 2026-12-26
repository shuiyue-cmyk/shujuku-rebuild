// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { NOOP_LOGGER } from '@core/contracts';
import { createEmptySheet, type TableCatalog, type TableSheet } from '@core/table-model';
import { createUdbAppRuntime } from '@app/runtime';
import { UdbChatMetaStore } from '@infra/persistence/chat-meta-store';
import { bindUiBridge, unbindUiBridge } from '@ui-bridge';
import {
  UDB_V3_FORMAT_VERSION,
  encodeCatalogCompact,
  type UdbV3SlotFrame,
} from '../../src/infra/persistence';
import { useDataManagement } from '../../src/presentation-v2/composables/useDataManagement';
import { useDormantData } from '../../src/presentation-v2/composables/useDormantData';
import { useManualUpdate } from '../../src/presentation-v2/composables/useManualUpdate';
import { useDialogStore } from '../../src/presentation-v2/stores/dialog-store';
import { useToastStore } from '../../src/presentation-v2/stores/toast-store';

const downloads: Array<{ name: string; data: unknown }> = vi.hoisted(() => []);

vi.mock('../../src/presentation-v2/bootstrap/host-download', () => ({
  downloadJsonToHost_ACU: (name: string, data: unknown): void => {
    downloads.push({ name, data });
  },
  downloadTextToHost_ACU: (): void => undefined,
}));

const CHAT_ID = 'w9e-chat';

function makeSheet(sheetKey: string, name: string, rows: string[][] = []): TableSheet {
  const sheet = createEmptySheet({ uid: sheetKey, name, headers: ['row_id', '名称'], orderNo: 0 });
  sheet.content = [['row_id', '名称'], ...rows];
  return sheet;
}

function makeCatalog(sheets: Record<string, TableSheet>): TableCatalog {
  return {
    mate: {
      type: 'chatSheets',
      version: 1,
      updateConfigUiSentinel: -1,
      globalInjectionConfig: {
        readableEntryPlacement: { position: 'at_depth_as_system', depth: 2, order: 10000 },
        wrapperPlacement: { position: 'at_depth_as_system', depth: 2, order: 10000 },
      },
    },
    ...sheets,
  };
}

function isRecordOf(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function aiChat(aiCount: number): Array<Record<string, unknown>> {
  const chat: Array<Record<string, unknown>> = [];
  for (let i = 1; i <= aiCount; i += 1) {
    chat.push({ is_user: true, is_system: false, mes: `u${i}` });
    chat.push({ is_user: false, is_system: false, mes: `a${i}` });
  }
  return chat;
}

function snapFrame(catalog: TableCatalog, createdAt: number, seq: number): UdbV3SlotFrame {
  return {
    v: UDB_V3_FORMAT_VERSION,
    kind: 'snap',
    seq,
    createdAt,
    source: 'manual_fill',
    catalog: encodeCatalogCompact(catalog),
  };
}

function deltaFrame(
  sheets: Array<Record<string, unknown>>,
  createdAt: number,
  seq: number,
): UdbV3SlotFrame {
  return {
    v: UDB_V3_FORMAT_VERSION,
    kind: 'delta',
    seq,
    createdAt,
    source: 'manual_fill',
    delta: { sheets: sheets as never },
  };
}

const okFillResult = {
  ok: true,
  epoch: 0,
  groupsProcessed: 1,
  results: [{
    ok: true,
    statementsExecuted: 1,
    totalChanges: 1,
    changedSheetKeys: [],
    lockedViolationsBlocked: 0,
  }],
};

const failedFillResult = {
  ok: false,
  epoch: 0,
  groupsProcessed: 1,
  results: [{
    ok: false,
    statementsExecuted: 0,
    totalChanges: 0,
    changedSheetKeys: [],
    lockedViolationsBlocked: 0,
    error: 'boom',
  }],
};

interface Harness {
  runtime: Awaited<ReturnType<typeof createUdbAppRuntime>>;
  state: { chatId: string; chat: Array<Record<string, unknown>> };
  setCatalog(next: TableCatalog | null): void;
}

describe('W9-E data-management / dormant / manual-update remediation', () => {
  let harness: Harness | null = null;

  async function setupRuntime(options: {
    chat?: Array<Record<string, unknown>>;
    catalog?: TableCatalog | null;
  } = {}): Promise<Harness> {
    const state = {
      chatId: CHAT_ID,
      chat: options.chat ?? aiChat(2),
    };
    let currentCatalog: TableCatalog | null = options.catalog ?? null;
    const win: Record<string, unknown> = {
      SillyTavern: {
        getContext: () => ({
          chat: state.chat,
          get chatId() {
            return state.chatId;
          },
          characters: [{ avatar: 'char-A.png', name: 'W9E' }],
          characterId: 0,
          extensionSettings: {},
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
    vi.spyOn(runtime.services.table, 'getCatalog').mockImplementation(() => currentCatalog);
    const result: Harness = {
      runtime,
      state,
      setCatalog(next: TableCatalog | null): void {
        currentCatalog = next;
      },
    };
    harness = result;
    return result;
  }

  function stubDialogConfirm(result: boolean) {
    const dialog = useDialogStore();
    return vi.spyOn(dialog, 'confirm').mockResolvedValue(result);
  }

  function spyToasts(): void {
    const toast = useToastStore();
    vi.spyOn(toast, 'success');
    vi.spyOn(toast, 'error');
    vi.spyOn(toast, 'warning');
    vi.spyOn(toast, 'info');
    vi.spyOn(toast, 'update');
  }

  function allToastTexts(): string {
    const toast = useToastStore() as unknown as Record<string, unknown>;
    const parts: string[] = [];
    for (const key of ['success', 'error', 'warning', 'info', 'update']) {
      const spy = toast[key] as { mock?: { calls: unknown[][] } } | undefined;
      for (const call of spy?.mock?.calls ?? []) {
        for (const arg of call) {
          if (typeof arg === 'string') parts.push(arg);
        }
      }
    }
    return parts.join('\n');
  }

  beforeEach(() => {
    setActivePinia(createPinia());
    localStorage.clear();
    downloads.length = 0;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    unbindUiBridge();
    if (harness) {
      await harness.runtime.dispose();
      harness = null;
    }
  });

  it('PR-23: dormant wake replays later deltas (upsert/delete/metaPatch) and reports the source preset', async () => {
    const ghost = createEmptySheet({ uid: 'sheet_ghost', name: 'ghost', headers: ['row_id', 'note'], orderNo: 1 });
    ghost.content = [['row_id', 'note'], ['1', '第一条'], ['2', '第二条']];
    const alpha = makeSheet('sheet_alpha', 'alpha', [['1', '甲']]);
    const withGhost = makeCatalog({ sheet_ghost: ghost, sheet_alpha: alpha });
    const withoutGhost = makeCatalog({ sheet_alpha: alpha });
    const chat: Array<Record<string, unknown>> = [
      { is_user: false, is_system: false, mes: 'a1', udb_v3: { '': snapFrame(withGhost, 1000, 1) } },
      {
        is_user: false,
        is_system: false,
        mes: 'a2',
        udb_v3: {
          '': deltaFrame([{
            sheetKey: 'sheet_ghost',
            upsertRows: [['1', '已更新'], ['3', '第三条']],
            deleteRowIds: ['2'],
            metaPatch: { orderNo: 7 },
          }], 2000, 2),
        },
      },
      { is_user: false, is_system: false, mes: 'a3', udb_v3: { '': snapFrame(withoutGhost, 3000, 3) } },
    ];
    const { runtime } = await setupRuntime({ catalog: withoutGhost, chat });
    await runtime.services.settings.withWrite(draft => {
      draft.profiles['']!.sections['chatTemplateOverrides'] = { [CHAT_ID]: '来源模板预设' };
    });
    const upsertSpy = vi.spyOn(runtime.services.table, 'upsertSheet').mockResolvedValue({} as never);
    stubDialogConfirm(true);

    const dormant = useDormantData();
    dormant.refresh();
    const entry = dormant.dormantTables.value.find(t => t.sheetKey === 'sheet_ghost');
    expect(entry).toBeDefined();
    // Latest state after the delta: row 2 deleted, row 1 updated, row 3 appended.
    expect(entry!.rowCount).toBe(2);
    expect(entry!.sourcePresetName).toBe('来源模板预设');

    const woke = await dormant.wakeTable(entry!);
    expect(woke).toBe(true);
    const wokeSheet = upsertSpy.mock.calls[0]?.[1] as TableSheet;
    expect(wokeSheet.content).toEqual([['row_id', 'note'], ['1', '已更新'], ['3', '第三条']]);
    expect(wokeSheet.orderNo).toBe(7);
  });

  it('P0-24: manual refill clears the target range before refilling, and zero-commit failure restores the backup', async () => {
    const catalog = makeCatalog({
      sheet_alpha: makeSheet('sheet_alpha', 'alpha', [['1', '旧甲']]),
      sheet_beta: makeSheet('sheet_beta', 'beta', [['1', '旧乙']]),
    });
    const { runtime } = await setupRuntime({ catalog, chat: aiChat(3) });
    spyToasts();
    const deleteSpy = vi.spyOn(runtime.services.table, 'deleteDataInFloorRange').mockResolvedValue({
      ok: true, removedFrames: 2, modifiedFrames: 0, changedSheetKeys: [], catalog,
    } as never);
    const runSpy = vi.spyOn(runtime.services.table, 'runFillBatch').mockResolvedValue(okFillResult as never);
    stubDialogConfirm(true);
    vi.spyOn(runtime.services.host, 'isWorldbookAvailable').mockReturnValue(false);
    vi.spyOn(runtime.services.vector, 'syncChronicleIndex').mockResolvedValue({ ok: true } as never);

    const manual = useManualUpdate();
    manual.setManualContextDepth(2);
    await manual.runManualUpdate();

    expect(deleteSpy).toHaveBeenCalledTimes(1);
    expect(deleteSpy).toHaveBeenCalledWith(2, 3, ['sheet_alpha', 'sheet_beta']);
    expect(runSpy.mock.invocationCallOrder[0]!).toBeGreaterThan(deleteSpy.mock.invocationCallOrder[0]!);

    // Zero-commit failure: refill batches write nothing -> backup upserts.
    const upsertSpy = vi.spyOn(runtime.services.table, 'upsertSheet').mockResolvedValue({} as never);
    runSpy.mockResolvedValue(failedFillResult as never);
    await manual.runManualUpdate();
    expect(upsertSpy).toHaveBeenCalledTimes(2);
    expect(allToastTexts()).toContain('已自动恢复执行前备份');
  });

  it('TB-10: catch-up watermark derives from chat frame history for auto-filled sheets', async () => {
    const catalog = makeCatalog({
      sheet_alpha: makeSheet('sheet_alpha', 'alpha'),
      sheet_beta: makeSheet('sheet_beta', 'beta'),
    });
    const chat = aiChat(6);
    // sheet_beta was auto-filled through AI floor 4 (delta frames at
    // floors 3 and 4); only sheet_alpha has a manual progress record.
    (chat[5] as Record<string, unknown>)['udb_v3'] = {
      '': deltaFrame([{ sheetKey: 'sheet_beta', upsertRows: [['1', 'x']] }], 1000, 1),
    };
    (chat[7] as Record<string, unknown>)['udb_v3'] = {
      '': deltaFrame([{ sheetKey: 'sheet_beta', upsertRows: [['2', 'y']] }], 2000, 2),
    };
    const { runtime } = await setupRuntime({ catalog, chat });
    await runtime.services.settings.withWrite(draft => {
      draft.profiles['']!.sections['manualFillProgressByScope'] = {
        [`${CHAT_ID}::`]: { sheet_alpha: 2 },
      };
    });
    const runSpy = vi.spyOn(runtime.services.table, 'runFillBatch').mockResolvedValue(okFillResult as never);
    stubDialogConfirm(true);
    vi.spyOn(runtime.services.host, 'isWorldbookAvailable').mockReturnValue(false);
    vi.spyOn(runtime.services.vector, 'syncChronicleIndex').mockResolvedValue({ ok: true } as never);

    const manual = useManualUpdate();
    manual.setManualBatchSize(1);
    await manual.runManualCatchUp();

    const requests = runSpy.mock.calls.map(call => call[0] as unknown as {
      messageIndex?: number;
      groups?: Array<{ sheetKeys: string[] }>;
    });
    const alphaEnds = requests
      .filter(r => r.groups?.[0]?.sheetKeys.includes('sheet_alpha'))
      .map(r => r.messageIndex);
    const betaEnds = requests
      .filter(r => r.groups?.[0]?.sheetKeys.includes('sheet_beta'))
      .map(r => r.messageIndex);
    // AI floors are at message indices 1,3,5,7,9,11. Alpha recorded
    // through floor 2 -> ends at floors 3..6. Beta tracked through
    // floor 4 via chat history -> ends only at floors 5..6 (no refill
    // of already auto-filled floors).
    expect(alphaEnds).toEqual([5, 7, 9, 11]);
    expect(betaEnds).toEqual([9, 11]);
  });

  it('P0-15: hard purge clears every isolation key, legacy fields and the chat override, then verifies the save', async () => {
    const ghost = makeSheet('sheet_ghost', 'ghost', [['1', 'x']]);
    const catalog = makeCatalog({ sheet_ghost: ghost });
    const chat: Array<Record<string, unknown>> = [
      {
        is_system: true,
        is_user: false,
        mes: 'sys',
        udb_v3_meta: { v: 3, scopedConfigs: { '': { templateArchives: [{ id: 1 }] } } },
      },
      {
        is_user: false,
        is_system: false,
        mes: 'a1',
        udb_v3: { '': snapFrame(catalog, 1000, 1), otherIso: snapFrame(catalog, 1000, 1) },
        TavernDB_ACU_Data: { sheet_ghost: ghost },
      },
      {
        is_user: false,
        is_system: false,
        mes: 'a2',
        udb_v3: { '': deltaFrame([{ sheetKey: 'sheet_ghost', upsertRows: [['2', 'y']] }], 2000, 2) },
        TavernDB_ACU_ScopedConfig: { template: {} },
      },
    ];
    const { runtime, state } = await setupRuntime({ catalog, chat });
    const toast = useToastStore();
    const successSpy = vi.spyOn(toast, 'success');
    await runtime.services.settings.withWrite(draft => {
      draft.profiles['']!.sections['chatTemplateOverrides'] = {
        [CHAT_ID]: 'PresetX',
        'other-chat': 'KeepMe',
      };
    });
    vi.spyOn(runtime.services.table, 'purgeChatData').mockResolvedValue({
      ok: true, clearedFrames: 1, clearedMeta: true, persisted: true,
    } as never);
    const applySpy = vi.spyOn(runtime.services.table, 'applyTemplateCatalog').mockResolvedValue({
      ok: true, addedSheets: [], updatedSheets: [], preservedRowCount: 0, commitResult: {},
    } as never);
    const vectorSpy = vi.spyOn(runtime.services.vector, 'deleteScopeIndex').mockResolvedValue(true);
    const saveSpy = vi.spyOn(runtime.services.host, 'saveChat').mockResolvedValue(true);

    const dm = useDataManagement();
    dm.deleteRange.startFloor = 1;
    dm.deleteRange.endFloor = '';
    await dm.deleteLocalData('all');

    expect(chat[1]?.['udb_v3']).toBeUndefined();
    expect(chat[1]?.['TavernDB_ACU_Data']).toBeUndefined();
    expect(chat[2]?.['udb_v3']).toBeUndefined();
    expect(chat[2]?.['TavernDB_ACU_ScopedConfig']).toBeUndefined();
    expect(chat[0]?.['udb_v3_meta']).toBeUndefined();
    const overrides = runtime.services.settings.getActiveProfile().sections['chatTemplateOverrides'] as Record<string, unknown>;
    expect(overrides[CHAT_ID]).toBeUndefined();
    expect(overrides['other-chat']).toBe('KeepMe');
    expect(saveSpy).toHaveBeenCalledWith({ immediate: true });
    expect(vectorSpy.mock.calls.map(call => call[1]).sort()).toEqual(['', 'otherIso']);
    // Header-only fallback: every applied sheet keeps only its header row.
    expect(applySpy).toHaveBeenCalledTimes(1);
    const appliedCatalog = applySpy.mock.calls[0]?.[0] as TableCatalog;
    for (const key of Object.keys(appliedCatalog).filter(k => k.startsWith('sheet_'))) {
      const sheet = appliedCatalog[key] as TableSheet;
      expect(sheet.content).toHaveLength(1);
    }
    expect(successSpy.mock.calls.some(call => String(call[0]).includes('已清空'))).toBe(true);
    expect(state.chat).toHaveLength(3);
  });

  it('P0-15: failed strict save on purge rolls back and never shows success', async () => {
    const ghost = makeSheet('sheet_ghost', 'ghost', [['1', 'x']]);
    const catalog = makeCatalog({ sheet_ghost: ghost });
    const chat: Array<Record<string, unknown>> = [
      { is_system: true, is_user: false, mes: 'sys' },
      {
        is_user: false,
        is_system: false,
        mes: 'a1',
        udb_v3: { '': snapFrame(catalog, 1000, 1), otherIso: snapFrame(catalog, 1000, 1) },
        TavernDB_ACU_Data: { sheet_ghost: ghost },
      },
    ];
    const { runtime } = await setupRuntime({ catalog, chat });
    const toast = useToastStore();
    const successSpy = vi.spyOn(toast, 'success');
    const errorSpy = vi.spyOn(toast, 'error');
    await runtime.services.settings.withWrite(draft => {
      draft.profiles['']!.sections['chatTemplateOverrides'] = { [CHAT_ID]: 'PresetX' };
    });
    vi.spyOn(runtime.services.table, 'purgeChatData').mockResolvedValue({
      ok: true, clearedFrames: 1, clearedMeta: true, persisted: true,
    } as never);
    vi.spyOn(runtime.services.host, 'saveChat').mockResolvedValue(false);

    const dm = useDataManagement();
    dm.deleteRange.startFloor = 1;
    dm.deleteRange.endFloor = '';
    await dm.deleteLocalData('all');

    expect(successSpy).not.toHaveBeenCalled();
    expect(errorSpy.mock.calls.some(call => String(call[0]).includes('回滚'))).toBe(true);
    // Rollback restored the chat fields and the chat template override.
    expect(chat[1]?.['udb_v3']).toBeDefined();
    expect(chat[1]?.['TavernDB_ACU_Data']).toBeDefined();
    const overrides = runtime.services.settings.getActiveProfile().sections['chatTemplateOverrides'] as Record<string, unknown>;
    expect(overrides[CHAT_ID]).toBe('PresetX');
  });

  it('P0-15: floor-range delete handles pure-legacy chats instead of claiming there is no data', async () => {
    const catalog = makeCatalog({ sheet_alpha: makeSheet('sheet_alpha', 'alpha') });
    const chat = aiChat(3);
    (chat[3] as Record<string, unknown>)['TavernDB_ACU_Data'] = { sheet_alpha: { content: [['row_id']] } };
    const { runtime } = await setupRuntime({ catalog, chat });
    const toast = useToastStore();
    const successSpy = vi.spyOn(toast, 'success');
    vi.spyOn(runtime.services.table, 'deleteDataInFloorRange').mockResolvedValue({
      ok: true, removedFrames: 0, modifiedFrames: 0, changedSheetKeys: [], catalog,
    } as never);
    vi.spyOn(runtime.services.host, 'saveChat').mockResolvedValue(true);

    const dm = useDataManagement();
    dm.deleteRange.startFloor = 2;
    dm.deleteRange.endFloor = 2;
    await dm.deleteLocalData('current');

    expect((chat[3] as Record<string, unknown>)['TavernDB_ACU_Data']).toBeUndefined();
    expect(successSpy.mock.calls.some(call => String(call[0]).includes('旧格式数据'))).toBe(true);
  });

  it('PR-24: reset defaults clears the custom template slot and chat archives; skipped apply rolls back without success', async () => {
    const { runtime, state } = await setupRuntime({ chat: aiChat(2) });
    spyToasts();
    await runtime.services.table.upsertSheet(
      'sheet_a',
      makeSheet('sheet_a', 'SheetA', [['1', 'Alice']]),
    );
    const metaStore = new UdbChatMetaStore();
    expect(metaStore.writeChatMeta(state.chat as never, {
      v: UDB_V3_FORMAT_VERSION,
      updatedAt: 1,
      isolationTags: [''],
      scopedConfigs: { '': { templateArchives: [{ id: 'arch-1' }] } },
      sheetGuides: {},
    } as never)).toBe(true);
    await runtime.services.settings.withWrite(draft => {
      draft.customTemplates[''] = JSON.stringify({ sheet_custom: { name: 'x' } });
      const profile = draft.profiles['']!;
      profile.activeTemplatePresetName = 'CustomX';
      profile.sections['chatTemplateOverrides'] = { [CHAT_ID]: 'CustomX' };
    });
    const applySpy = vi.spyOn(runtime.services.table, 'applyTemplateCatalog').mockResolvedValue({
      ok: true, addedSheets: [], updatedSheets: [], preservedRowCount: 0, commitResult: {},
    } as never);

    const dm = useDataManagement();
    await dm.resetAllDefaults({
      restoreTemplateAndPrompts: true,
      clearTemplateSnapshots: true,
      clearPlotSnapshots: false,
      clearTableLocks: false,
      clearTableOrder: false,
    });

    expect(applySpy).toHaveBeenCalledTimes(1);
    const snap = runtime.services.settings.getSnapshot();
    expect(snap.customTemplates['']).toBeUndefined();
    expect(runtime.services.settings.getActiveProfile().activeTemplatePresetName).toBe('');
    const overrides = runtime.services.settings.getActiveProfile().sections['chatTemplateOverrides'] as Record<string, unknown>;
    expect(overrides[CHAT_ID]).toBeUndefined();
    const metaAfter = new UdbChatMetaStore().readChatMeta(state.chat as never);
    expect(metaAfter?.scopedConfigs['']?.['templateArchives']).toBeUndefined();
    expect(allToastTexts()).toContain('已按所选项目恢复默认配置');

    // Failed application must roll back settings + archives, no success.
    await runtime.services.settings.withWrite(draft => {
      draft.customTemplates[''] = JSON.stringify({ sheet_custom: { name: 'x' } });
      const profile = draft.profiles['']!;
      profile.activeTemplatePresetName = 'CustomX';
      profile.sections['chatTemplateOverrides'] = { [CHAT_ID]: 'CustomX' };
    });
    await runtime.services.table.upsertSheet(
      'sheet_a',
      makeSheet('sheet_a', 'SheetA', [['1', 'Alice']]),
    );
    const metaStore2 = new UdbChatMetaStore();
    const metaNow = metaStore2.readChatMeta(state.chat as never);
    if (metaNow) {
      metaStore2.writeChatMeta(state.chat as never, {
        ...metaNow,
        scopedConfigs: { '': { templateArchives: [{ id: 'arch-1' }] } },
      } as never);
    }
    applySpy.mockResolvedValue({ ok: false } as never);
    await dm.resetAllDefaults({
      restoreTemplateAndPrompts: true,
      clearTemplateSnapshots: true,
      clearPlotSnapshots: false,
      clearTableLocks: false,
      clearTableOrder: false,
    });
    expect(runtime.services.settings.getSnapshot().customTemplates['']).toContain('sheet_custom');
    expect(runtime.services.settings.getActiveProfile().activeTemplatePresetName).toBe('CustomX');
    const metaRolledBack = new UdbChatMetaStore().readChatMeta(state.chat as never);
    expect(metaRolledBack?.scopedConfigs['']?.['templateArchives']).toBeDefined();
    expect(allToastTexts()).toContain('回滚恢复默认设置更改');
  });

  it('PR-25: legacy combined import clears the active preset so the imported template takes effect; invalid bundles error', async () => {
    const { runtime } = await setupRuntime({ chat: aiChat(2) });
    await runtime.services.table.upsertSheet(
      'sheet_a',
      makeSheet('sheet_a', 'SheetA', []),
    );
    const existingTemplate = {
      mate: { type: 'chatSheets', version: 1 },
      sheet_existing: makeSheet('sheet_existing', 'Existing', []),
    };
    await runtime.services.settings.upsertTemplatePreset({
      name: 'ExistingPreset',
      templateJson: JSON.stringify(existingTemplate),
      updatedAt: 1,
    });
    await runtime.services.settings.withWrite(draft => {
      draft.profiles['']!.activeTemplatePresetName = 'ExistingPreset';
    });
    const applySpy = vi.spyOn(runtime.services.table, 'applyTemplateCatalog').mockResolvedValue({
      ok: true, addedSheets: [], updatedSheets: [], preservedRowCount: 0, commitResult: {},
    } as never);
    const toast = useToastStore();
    const successSpy = vi.spyOn(toast, 'success');
    const errorSpy = vi.spyOn(toast, 'error');

    const dm = useDataManagement();
    const importedTemplate = {
      mate: { type: 'chatSheets', version: 1 },
      sheet_imported: makeSheet('sheet_imported', 'Imported', []),
    };
    const legacyBundle = {
      prompt: [{ role: 'USER', content: '你好' }],
      template: importedTemplate,
      deleteStartFloor: null,
      deleteEndFloor: null,
    };
    const file = new File([JSON.stringify(legacyBundle)], 'legacy.json', { type: 'application/json' });
    await dm.importCombinedSettings(file);

    expect(runtime.services.settings.getActiveProfile().activeTemplatePresetName).toBe('');
    expect(runtime.services.settings.getSnapshot().customTemplates['']).toContain('sheet_imported');
    expect(applySpy).toHaveBeenCalledTimes(1);
    expect(successSpy.mock.calls.some(call => String(call[0]).includes('已导入'))).toBe(true);

    // Invalid legacy bundle (template missing): error, never "已导入 0 个".
    successSpy.mockClear();
    errorSpy.mockClear();
    const badFile = new File(
      [JSON.stringify({ prompt: [{ role: 'USER', content: 'x' }] })],
      'bad.json',
      { type: 'application/json' },
    );
    await dm.importCombinedSettings(badFile);
    expect(successSpy).not.toHaveBeenCalled();
    expect(errorSpy.mock.calls.some(call => String(call[0]).includes('导入合并配置失败'))).toBe(true);
    expect(allToastTexts()).not.toContain('已导入 0 个 API 预设与 0 个模板预设');
  });

  it('PR-26: V2 recovery exports the raw frame backup before the destructive rebuild and reports real per-isolation diagnostics', async () => {
    const sheet = makeSheet('sheet_a', 'SheetA', [['1', 'Alice']]);
    const chat: Array<Record<string, unknown>> = [
      { is_user: false, is_system: false, mes: 'a1' },
      { is_user: false, is_system: false, mes: 'a2' },
    ];
    spyToasts();
    const { runtime } = await setupRuntime({ chat, catalog: makeCatalog({ sheet_a: sheet }) });
    await runtime.services.table.upsertSheet('sheet_a', sheet);
    // A second isolation key with its own snapshot frame in the chat
    // (merged into the envelope the upsert just wrote for '').
    const envelope = isRecordOf(chat[1]?.['udb_v3']) ? { ...(chat[1]!['udb_v3'] as Record<string, unknown>) } : {};
    envelope['otherIso'] = snapFrame(makeCatalog({ sheet_other: makeSheet('sheet_other', 'Other', []) }), 500, 9);
    (chat[1] as Record<string, unknown>)['udb_v3'] = envelope;
    const tableSpy = vi.spyOn(runtime.services.table, 'getSessionState');
    const origGetSessionState = tableSpy.getMockImplementation();
    void origGetSessionState;
    tableSpy.mockReturnValue({
      warnings: ['Ignored corrupt udb_v3 frame at floor 1 for slot "".'],
    } as never);

    const dm = useDataManagement();
    await dm.scanV2IsolationDiagnostics();
    const other = dm.v2IsolationDiagnostics.value.find(d => d.isolationKey === 'otherIso');
    expect(other).toBeDefined();
    expect(other!.isCurrentIsolation).toBe(false);
    expect(other!.sheetCount).toBe(1);

    await dm.prepareV2Recovery();
    expect(dm.v2RecoverySummary.value?.status).toBe('v3_corrupt_frames');

    let downloadsAtPurge = -1;
    const purgeSpy = vi.spyOn(runtime.services.table, 'purgeChatData');
    purgeSpy.mockImplementation(async () => {
      downloadsAtPurge = downloads.length;
      return { ok: true, clearedFrames: 1, clearedMeta: true, persisted: true } as never;
    });

    await dm.commitV2Recovery(false);

    expect(downloadsAtPurge).toBeGreaterThanOrEqual(1);
    const backup = downloads[0]?.data as { rawFrames?: unknown[]; isolationKey?: string };
    expect(backup.rawFrames!.length).toBeGreaterThanOrEqual(1);
    expect(allToastTexts()).toContain('原始 frame 已导出备份');
  });
});
