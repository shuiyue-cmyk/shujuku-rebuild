// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { NOOP_LOGGER } from '@core/contracts';
import { createEmptySheet, type TableCatalog, type TableSheet } from '@core/table-model';
import { createUdbAppRuntime } from '@app/runtime';
import { bindUiBridge, unbindUiBridge } from '@ui-bridge';
import {
  UDB_V3_FORMAT_VERSION,
  encodeCatalogCompact,
  type UdbV3SlotFrame,
} from '../../src/infra/persistence';
import { useManualUpdate } from '../../src/presentation-v2/composables/useManualUpdate';
import { useDashboardPage } from '../../src/presentation-v2/composables/useDashboardPage';
import { useFormFillSettings } from '../../src/presentation-v2/composables/useFormFillSettings';
import { useDormantData } from '../../src/presentation-v2/composables/useDormantData';
import { useDialogStore } from '../../src/presentation-v2/stores/dialog-store';
import { useToastStore } from '../../src/presentation-v2/stores/toast-store';

const flush = async (ms = 20): Promise<void> => {
  await new Promise(resolve => setTimeout(resolve, ms));
};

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

function aiChat(aiCount: number): Array<Record<string, unknown>> {
  const chat: Array<Record<string, unknown>> = [];
  for (let i = 1; i <= aiCount; i += 1) {
    chat.push({ is_user: true, is_system: false, mes: `u${i}` });
    chat.push({ is_user: false, is_system: false, mes: `a${i}` });
  }
  return chat;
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

describe('W4-A formfill/manual/dashboard/dormant', () => {
  let activeRuntime: Awaited<ReturnType<typeof createUdbAppRuntime>> | null = null;

  beforeEach(() => {
    setActivePinia(createPinia());
    localStorage.clear();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    unbindUiBridge();
    if (activeRuntime) {
      await activeRuntime.dispose();
      activeRuntime = null;
    }
  });

  async function setupRuntime(options: {
    chatId?: string;
    chat?: unknown[];
    catalog?: TableCatalog;
  } = {}) {
    const state = {
      chatId: options.chatId ?? 'chat-a',
      chat: (options.chat ?? []) as unknown[],
    };
    let currentCatalog: TableCatalog | null = options.catalog ?? null;
    const win: Record<string, unknown> = {
      SillyTavern: {
        getContext: () => ({
          chat: state.chat,
          get chatId() {
            return state.chatId;
          },
          extensionSettings: {},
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
    const runtime = createUdbAppRuntime({
      getWindow: () => win,
      mountGlobalApi: false,
      logger: NOOP_LOGGER,
    });
    await runtime.start();
    bindUiBridge(runtime);
    activeRuntime = runtime;
    vi.spyOn(runtime.services.table, 'getCatalog').mockImplementation(() => currentCatalog);
    return {
      runtime,
      state,
      setCatalog(next: TableCatalog | null): void {
        currentCatalog = next;
      },
    };
  }

  function stubDialogConfirm(result: boolean) {
    const dialog = useDialogStore();
    return vi.spyOn(dialog, 'confirm').mockResolvedValue(result);
  }

  it('manual fill routes through runFillBatch without custom buildMessages and batches by AI floors, not tables', async () => {
    const catalog = makeCatalog({
      sheet_alpha: makeSheet('sheet_alpha', 'alpha'),
      sheet_beta: makeSheet('sheet_beta', 'beta'),
    });
    const { runtime } = await setupRuntime({ catalog, chat: aiChat(5) });
    const runSpy = vi.spyOn(runtime.services.table, 'runFillBatch').mockResolvedValue(okFillResult as never);
    stubDialogConfirm(true);
    const syncSpy = vi.spyOn(runtime.services.worldbook, 'syncCatalogToWorldbook').mockResolvedValue({
      ok: true, targetBook: 'book', created: 0, updated: 0, deleted: 0,
    } as never);
    vi.spyOn(runtime.services.host, 'isWorldbookAvailable').mockReturnValue(true);
    vi.spyOn(runtime.services.host, 'getCharacterWorldbookBinding').mockResolvedValue({ primary: 'book1' } as never);
    vi.spyOn(runtime.services.vector, 'syncChronicleIndex').mockResolvedValue({ ok: true } as never);

    const manual = useManualUpdate();
    manual.setManualContextDepth(5);
    manual.setManualBatchSize(2);
    manual.manualExtraHint.value = '只记录名称';
    await flush();

    await manual.runManualUpdate();

    // 5 AI floors in batches of 2 => 3 calls, each with ALL selected tables.
    expect(runSpy).toHaveBeenCalledTimes(3);
    const requests = runSpy.mock.calls.map(call => call[0] as unknown as Record<string, unknown>);
    for (const request of requests) {
      expect(request['buildMessages']).toBeUndefined();
      expect(request['extraHint']).toBe('只记录名称');
      const groups = request['groups'] as Array<Record<string, unknown>>;
      expect(groups[0]?.['sheetKeys']).toEqual(['sheet_alpha', 'sheet_beta']);
    }
    expect(requests.map(r => r['contextDepth'])).toEqual([2, 2, 1]);
    expect(syncSpy).toHaveBeenCalledTimes(1);
    expect(manual.manualExtraHint.value).toBe('');
  });

  it('manual confirm cancel preserves the extra hint; worldbook sync failure is reported as warning, not success', async () => {
    const catalog = makeCatalog({ sheet_alpha: makeSheet('sheet_alpha', 'alpha') });
    const { runtime } = await setupRuntime({ catalog, chat: aiChat(2) });
    const toast = useToastStore();
    const updateSpy = vi.spyOn(toast, 'update');
    const confirmSpy = stubDialogConfirm(false);
    const manual = useManualUpdate();
    manual.manualExtraHint.value = '保留这段要求';

    await manual.runManualUpdate();
    expect(manual.manualExtraHint.value).toBe('保留这段要求');

    confirmSpy.mockResolvedValue(true);
    vi.spyOn(runtime.services.table, 'runFillBatch').mockResolvedValue(okFillResult as never);
    vi.spyOn(runtime.services.worldbook, 'syncCatalogToWorldbook').mockResolvedValue({
      ok: false, targetBook: '', created: 0, updated: 0, deleted: 0, skippedReason: 'worldbook_not_found',
    } as never);
    vi.spyOn(runtime.services.host, 'isWorldbookAvailable').mockReturnValue(true);
    vi.spyOn(runtime.services.host, 'getCharacterWorldbookBinding').mockResolvedValue({ primary: 'book1' } as never);
    vi.spyOn(runtime.services.vector, 'syncChronicleIndex').mockResolvedValue({ ok: true } as never);

    await manual.runManualUpdate();

    const warningCall = updateSpy.mock.calls.find(call => call[1] === 'warning');
    expect(warningCall?.[2]).toContain('世界书同步失败');
    expect(warningCall?.[2]).toContain('worldbook_not_found');
    expect(manual.manualExtraHint.value).toBe('');
  });

  it('P0-1: switching chats mid-run never restores Chat A backup into Chat B', async () => {
    const catalog = makeCatalog({ sheet_alpha: makeSheet('sheet_alpha', 'alpha', [['1', '旧数据']]) });
    const { runtime, state } = await setupRuntime({ catalog, chat: aiChat(2) });
    const upsertSpy = vi.spyOn(runtime.services.table, 'upsertSheet').mockResolvedValue({} as never);
    vi.spyOn(runtime.services.table, 'runFillBatch').mockImplementation(async () => {
      state.chatId = 'chat-b';
      return failedFillResult as never;
    });
    stubDialogConfirm(true);

    const manual = useManualUpdate();
    await manual.runManualUpdate();

    expect(upsertSpy).not.toHaveBeenCalled();
    expect(manual.canRestoreManualRefill.value).toBe(false);
  });

  it('P1-6: switching chats during the confirm dialog aborts before execution', async () => {
    const catalog = makeCatalog({ sheet_alpha: makeSheet('sheet_alpha', 'alpha') });
    const { runtime, state } = await setupRuntime({ catalog, chat: aiChat(2) });
    const runSpy = vi.spyOn(runtime.services.table, 'runFillBatch').mockResolvedValue(okFillResult as never);
    const dialog = useDialogStore();
    vi.spyOn(dialog, 'confirm').mockImplementation(async () => {
      state.chatId = 'chat-b';
      return true;
    });

    const manual = useManualUpdate();
    await manual.runManualUpdate();

    expect(runSpy).not.toHaveBeenCalled();
  });

  it('catch-up uses per-sheet progress and skipFloors instead of the global frame watermark', async () => {
    const catalog = makeCatalog({
      sheet_alpha: makeSheet('sheet_alpha', 'alpha'),
      sheet_beta: makeSheet('sheet_beta', 'beta'),
    });
    const { runtime } = await setupRuntime({ catalog, chat: aiChat(6) });
    await runtime.services.settings.withWrite(draft => {
      draft.profiles['']!.autoFill.skipFloors = 2;
      draft.profiles['']!.sections['manualFillProgressByScope'] = {
        'chat-a::': { sheet_alpha: 2 },
      };
    });
    await flush();
    const runSpy = vi.spyOn(runtime.services.table, 'runFillBatch').mockResolvedValue(okFillResult as never);
    stubDialogConfirm(true);
    vi.spyOn(runtime.services.host, 'isWorldbookAvailable').mockReturnValue(false);
    vi.spyOn(runtime.services.vector, 'syncChronicleIndex').mockResolvedValue({ ok: true } as never);

    const manual = useManualUpdate();
    manual.setManualBatchSize(3);
    await flush();
    await manual.runManualCatchUp();
    await flush();

    // Effective floors = 6 - skip(2) = 4. sheet_beta never filled => starts
    // at 0 (waves of 3 + 1); sheet_alpha filled through 2 => fills 3..4.
    const targets = runSpy.mock.calls.map(call => {
      const req = call[0] as unknown as { groups?: Array<{ sheetKeys: string[] }> };
      return req.groups?.[0]?.sheetKeys;
    });
    expect(targets).toContainEqual(['sheet_beta']);
    expect(targets).toContainEqual(['sheet_alpha']);
    expect(runSpy).toHaveBeenCalledTimes(3);

    const sections = runtime.services.settings.getActiveProfile().sections;
    const progress = (sections['manualFillProgressByScope'] as Record<string, Record<string, number>>)['chat-a::'];
    expect(progress?.['sheet_alpha']).toBe(4);
    expect(progress?.['sheet_beta']).toBe(4);
  });

  it('legacy flat manual settings are honored and saved into the canonical manualUpdate section', async () => {
    const catalog = makeCatalog({
      sheet_alpha: makeSheet('sheet_alpha', 'alpha'),
      sheet_beta: makeSheet('sheet_beta', 'beta'),
    });
    const { runtime } = await setupRuntime({ catalog, chat: aiChat(2) });
    await runtime.services.settings.withWrite(draft => {
      const sections = draft.profiles['']!.sections;
      delete sections['manualUpdate'];
      sections['manualUpdateContextDepth'] = 7;
      sections['manualUpdateBatchSize'] = 2;
      sections['manualSelectedTables'] = ['sheet_alpha'];
      sections['hasManualSelection'] = true;
    });
    await flush();

    const manual = useManualUpdate();
    expect(manual.manualContextDepth.value).toBe(7);
    expect(manual.manualBatchSize.value).toBe(2);
    expect(manual.selectedManualTableKeys.value).toEqual(['sheet_alpha']);

    manual.setManualBatchSize(4);
    await flush();
    const sections = runtime.services.settings.getActiveProfile().sections;
    const nested = sections['manualUpdate'] as Record<string, unknown>;
    expect(nested['batchSize']).toBe(4);
    expect(nested['contextDepth']).toBe(7);
    expect(nested['selectedKeys']).toEqual(['sheet_alpha']);
    expect(sections['manualSelectedTables']).toBeUndefined();
    expect(sections['manualUpdateBatchSize']).toBeUndefined();
  });

  it('dashboard per-sheet rows use recorded progress and fall back to the global watermark only without a record', async () => {
    const catalog = makeCatalog({
      sheet_alpha: makeSheet('sheet_alpha', 'alpha', [['1', '甲']]),
      sheet_beta: makeSheet('sheet_beta', 'beta', [['1', '乙']]),
    });
    const chat = aiChat(3); // AI floors at message indices 1, 3, 5
    const { runtime } = await setupRuntime({ catalog, chat });
    const origGetSessionState = runtime.services.table.getSessionState.bind(runtime.services.table);
    runtime.services.table.getSessionState = () => ({
      ...origGetSessionState(),
      lastFrameMessageIndex: 3,
    });

    const dashboard = useDashboardPage();
    await dashboard.refresh();
    // Global fallback: AI floors up to index 3 => 2 for every sheet.
    expect(dashboard.tableRows.value.find(r => r.key === 'sheet_alpha')?.lastUpdatedAiFloor).toBe(2);
    expect(dashboard.tableRows.value.find(r => r.key === 'sheet_beta')?.lastUpdatedAiFloor).toBe(2);

    await runtime.services.settings.withWrite(draft => {
      draft.profiles['']!.sections['manualFillProgressByScope'] = {
        'chat-a::': { sheet_alpha: 1 },
      };
    });
    await dashboard.refresh();
    const alpha = dashboard.tableRows.value.find(r => r.key === 'sheet_alpha');
    const beta = dashboard.tableRows.value.find(r => r.key === 'sheet_beta');
    expect(alpha?.lastUpdatedAiFloor).toBe(1);
    // Record exists but beta was never filled: no global inheritance.
    expect(beta?.lastUpdatedAiFloor).toBe(0);
    expect(beta?.hasTrackedUpdate).toBe(false);
  });

  it('withWrite ok:false rolls back form-fill settings and reports an error instead of claiming saved', async () => {
    const catalog = makeCatalog({ sheet_alpha: makeSheet('sheet_alpha', 'alpha') });
    const { runtime } = await setupRuntime({ catalog, chat: aiChat(1) });
    const toast = useToastStore();
    const errorSpy = vi.spyOn(toast, 'error');
    const settings = useFormFillSettings();
    const before = settings.numberFields.value.find(f => f.key === 'tableFillMinResponseLength')?.value;

    vi.spyOn(runtime.services.settings, 'withWrite').mockResolvedValueOnce({
      ok: false, persisted: false, error: 'disk full',
    } as never);
    settings.setNumber('tableFillMinResponseLength', 1234);
    await flush(40);

    expect(settings.numberFields.value.find(f => f.key === 'tableFillMinResponseLength')?.value).toBe(before);
    expect(settings.message.value?.kind).toBe('error');
    expect(errorSpy).toHaveBeenCalled();
  });

  it('tableFillMinResponseLength write clears the legacy section key and discard-unauthorized defaults to true', async () => {
    const catalog = makeCatalog({ sheet_alpha: makeSheet('sheet_alpha', 'alpha') });
    const { runtime } = await setupRuntime({ catalog, chat: aiChat(1) });
    const settings = useFormFillSettings();
    expect(settings.discardUnauthorizedTableEditsEnabled.value).toBe(true);

    await runtime.services.settings.withWrite(draft => {
      draft.profiles['']!.sections['tableFillMinResponseLength'] = 999;
    });
    settings.setNumber('tableFillMinResponseLength', 7);
    await flush(40);

    const profile = runtime.services.settings.getActiveProfile();
    expect(profile.autoFill.minResponseLength).toBe(7);
    expect(profile.sections['tableFillMinResponseLength']).toBeUndefined();
  });

  it('setFlightMode forwards confirmTemplateScopeChange and writes no dead profile flightMode section', async () => {
    const catalog = makeCatalog({ sheet_alpha: makeSheet('sheet_alpha', 'alpha') });
    const { runtime } = await setupRuntime({ catalog, chat: aiChat(1) });
    const transitionSpy = vi.spyOn(runtime.services.table, 'transitionFlightMode').mockResolvedValue({
      ok: false,
      state: { enabled: true, enabledAt: 0, hiddenRowIds: [], bigSummarySheetKey: '' },
      reason: 'template_scope_changed',
    } as never);

    const dashboard = useDashboardPage();
    const result = await dashboard.setFlightMode(false, { confirmTemplateScopeChange: true });

    expect(result.ok).toBe(false);
    expect(result.reason).toBe('template_scope_changed');
    expect(transitionSpy).toHaveBeenCalledWith(false, { confirmTemplateScopeChange: true });
    expect(runtime.services.settings.getActiveProfile().sections['flightMode']).toBeUndefined();
  });

  it('P2-15: dashboard flight toggle follows per-chat state, never the global flightMode section', async () => {
    const catalog = makeCatalog({ sheet_alpha: makeSheet('sheet_alpha', 'alpha') });
    const { runtime } = await setupRuntime({ catalog, chat: aiChat(1) });
    await runtime.services.settings.withWrite(draft => {
      draft.profiles['']!.sections['flightMode'] = { enabled: true };
    });
    const stateSpy = vi.spyOn(runtime.services.table, 'getFlightModeState');
    const dashboard = useDashboardPage();
    const flightToggle = () => dashboard.basicToggles.value.find(t => t.key === 'flightMode');

    // Global section says enabled, per-chat state says disabled: per-chat wins.
    stateSpy.mockReturnValue({ enabled: false, enabledAt: 0, hiddenRowIds: [], bigSummarySheetKey: '' } as never);
    await dashboard.refresh();
    expect(flightToggle()?.value).toBe(false);

    stateSpy.mockReturnValue({ enabled: true, enabledAt: 1, hiddenRowIds: [], bigSummarySheetKey: '' } as never);
    await dashboard.refresh();
    expect(flightToggle()?.value).toBe(true);

    // No bridge at all: report disabled directly instead of reading the
    // global sections.flightMode value.
    unbindUiBridge();
    await dashboard.refresh();
    expect(flightToggle()?.value).toBe(false);
  });

  it('P2-16: setNativeToolsEnabled reports synchronous persistence failure and applies nothing', async () => {
    const catalog = makeCatalog({ sheet_alpha: makeSheet('sheet_alpha', 'alpha') });
    await setupRuntime({ catalog, chat: aiChat(1) });
    const settings = useFormFillSettings();
    settings.refresh();
    expect(settings.nativeToolsEnabled.value).toBe(false);
    expect(settings.promptTemplateMode.value).toBe('default');
    const beforeSegments = JSON.parse(JSON.stringify(settings.promptSegments.value)) as unknown;

    // No bridge: writeFormFillPatch fails synchronously ({ok:false}) and
    // never reaches onFailure, so the setter must check the return value.
    unbindUiBridge();
    settings.setNativeToolsEnabled(true);

    expect(settings.nativeToolsEnabled.value).toBe(false);
    expect(settings.promptSegments.value).toEqual(beforeSegments);
    expect(settings.message.value?.kind).toBe('error');
    expect(settings.message.value?.text).toContain('运行时未初始化');
  });

  it('P2-16: setNativeToolsEnabled persists toggle with the default prompt in one patch and rolls back on async failure', async () => {
    const catalog = makeCatalog({ sheet_alpha: makeSheet('sheet_alpha', 'alpha') });
    const { runtime } = await setupRuntime({ catalog, chat: aiChat(1) });
    const settings = useFormFillSettings();
    settings.refresh();
    expect(settings.promptTemplateMode.value).toBe('default');

    settings.setNativeToolsEnabled(true);
    await flush(40);

    expect(settings.nativeToolsEnabled.value).toBe(true);
    expect(settings.message.value).toBeNull();
    const sections = runtime.services.settings.getActiveProfile().sections;
    expect(sections['tableFillNativeToolsEnabled']).toBe(true);
    // The default prompt rode along in the same patch, persisted in its
    // body form (never the tool-form main segment), while the editor shows
    // the tool-form default.
    const persisted = sections['charCardPrompt'] as Array<Record<string, unknown>>;
    expect(Array.isArray(persisted)).toBe(true);
    const persistedMain = persisted.find(s => s['mainSlot'] === 'A' || s['isMain'] === true);
    expect(String(persistedMain?.['content'] ?? '')).not.toContain('table_sql 工具提交');
    const shownMain = settings.promptSegments.value.find(s => s.mainSlot === 'A' || s.isMain);
    expect(String(shownMain?.content ?? '')).toContain('table_sql 工具提交');
    expect(settings.promptTemplateMode.value).toBe('default');

    // Async persistence failure rolls the toggle and prompt back.
    const toast = useToastStore();
    const errorSpy = vi.spyOn(toast, 'error');
    vi.spyOn(runtime.services.settings, 'withWrite').mockResolvedValueOnce({
      ok: false, persisted: false, error: 'disk full',
    } as never);
    settings.setNativeToolsEnabled(false);
    await flush(40);
    expect(settings.nativeToolsEnabled.value).toBe(true);
    expect(String(settings.promptSegments.value.find(s => s.mainSlot === 'A' || s.isMain)?.content ?? '')).toContain('table_sql 工具提交');
    expect(settings.message.value?.kind).toBe('error');
    expect(errorSpy).toHaveBeenCalled();
  });

  it('dormant tables are derived from frame history and can be woken with their archived rows', async () => {
    const ghost = createEmptySheet({ uid: 'sheet_ghost', name: 'ghost', headers: ['row_id', 'note'], orderNo: 1 });
    ghost.content = [['row_id', 'note'], ['1', '第一条'], ['2', '第二条']];
    const alpha = makeSheet('sheet_alpha', 'alpha', [['1', '甲']]);
    const catalogWithGhost = makeCatalog({ sheet_ghost: ghost, sheet_alpha: alpha });
    const catalogWithoutGhost = makeCatalog({ sheet_alpha: alpha });
    const snap = (catalog: TableCatalog, createdAt: number, seq: number): UdbV3SlotFrame => ({
      v: UDB_V3_FORMAT_VERSION,
      kind: 'snap',
      seq,
      createdAt,
      source: 'manual_fill',
      catalog: encodeCatalogCompact(catalog),
    });
    const chat = [
      { is_user: false, is_system: false, mes: 'a1', udb_v3: { '': snap(catalogWithGhost, 1000, 1) } },
      { is_user: false, is_system: false, mes: 'a2', udb_v3: { '': snap(catalogWithoutGhost, 2000, 2) } },
    ];
    const { runtime } = await setupRuntime({ catalog: catalogWithoutGhost, chat });
    const upsertSpy = vi.spyOn(runtime.services.table, 'upsertSheet').mockResolvedValue({} as never);
    stubDialogConfirm(true);

    const dormant = useDormantData();
    dormant.refresh();

    expect(dormant.dormantTables.value).toHaveLength(1);
    const entry = dormant.dormantTables.value[0]!;
    expect(entry.sheetKey).toBe('sheet_ghost');
    expect(entry.rowCount).toBe(2);
    expect(entry.canWake).toBe(true);
    expect(entry.hiddenAtMessageIndex).toBe(1);
    expect(entry.hiddenAtTime).toBe(2000);

    const woke = await dormant.wakeTable(entry);
    expect(woke).toBe(true);
    expect(upsertSpy).toHaveBeenCalledTimes(1);
    const wokeSheet = upsertSpy.mock.calls[0]?.[1] as TableSheet;
    expect(wokeSheet.content).toEqual([['row_id', 'note'], ['1', '第一条'], ['2', '第二条']]);
  });

  it('dormant columns from hiddenPhysicalColumns can be woken, and delta-only sheets surface integrity issues', async () => {
    const alpha = makeSheet('sheet_alpha', 'alpha', [['1', '甲']]);
    alpha.content = [['row_id', '名称', '秘密'], ['1', '甲', '不应见']];
    alpha.sourceData.hiddenPhysicalColumns = ['秘密'];
    const catalog = makeCatalog({ sheet_alpha: alpha });
    const deltaFrame: UdbV3SlotFrame = {
      v: UDB_V3_FORMAT_VERSION,
      kind: 'delta',
      seq: 5,
      createdAt: 3000,
      source: 'manual_fill',
      delta: { sheets: [{ sheetKey: 'sheet_deltaonly', upsertRows: [['1', 'x']] }] },
    };
    const snapFrame: UdbV3SlotFrame = {
      v: UDB_V3_FORMAT_VERSION,
      kind: 'snap',
      seq: 6,
      createdAt: 4000,
      source: 'manual_fill',
      catalog: encodeCatalogCompact(catalog),
    };
    const chat = [
      { is_user: false, is_system: false, mes: 'a1', udb_v3: { '': deltaFrame } },
      { is_user: false, is_system: false, mes: 'a2', udb_v3: { '': snapFrame } },
    ];
    const { runtime } = await setupRuntime({ catalog, chat });
    const upsertSpy = vi.spyOn(runtime.services.table, 'upsertSheet').mockResolvedValue({} as never);
    stubDialogConfirm(true);

    const dormant = useDormantData();
    dormant.refresh();

    expect(dormant.dormantColumns.value).toEqual([
      { sheetKey: 'sheet_alpha', sheetName: 'alpha', hiddenName: '秘密', header: '秘密' },
    ]);
    const deltaEntry = dormant.dormantTables.value.find(t => t.sheetKey === 'sheet_deltaonly');
    expect(deltaEntry?.canWake).toBe(false);
    expect(dormant.integrityIssues.value.some(i => i.kind === 'missing_restore_data')).toBe(true);

    const woke = await dormant.wakeColumn(dormant.dormantColumns.value[0]!);
    expect(woke).toBe(true);
    const wokeSheet = upsertSpy.mock.calls[0]?.[1] as TableSheet;
    expect(wokeSheet.sourceData.hiddenPhysicalColumns).toBeUndefined();
  });
});
