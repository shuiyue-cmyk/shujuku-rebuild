// @vitest-environment jsdom
/**
 * W13-E regressions (UI-06..UI-09, UI-13, UI-14, PR-39):
 * Skillify live progress toast + explicit-books cursor isolation,
 * manual/catch-up live progress + enriched confirms + sync-only retry,
 * dashboard API health / per-sheet history / O(1) log counts,
 * template-listener visualizer gating, launcher boolean propagation.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { createApp, h } from 'vue';
import { NOOP_LOGGER } from '@core/contracts';
import { createEmptySheet, type TableCatalog, type TableSheet } from '@core/table-model';
import { createUdbAppRuntime } from '@app/runtime';
import { bindUiBridge, unbindUiBridge } from '@ui-bridge';
import type { ApiPresetConfig } from '../../src/domain/contracts';
import {
  UDB_V3_FORMAT_VERSION,
  encodeCatalogCompact,
  type UdbV3SlotFrame,
} from '../../src/infra/persistence';
import { getUiLogBuffer } from '../../src/ui-bridge/runtime-context';
import { useManualUpdate } from '../../src/presentation-v2/composables/useManualUpdate';
import { useDashboardPage } from '../../src/presentation-v2/composables/useDashboardPage';
import { usePlotWorldbookAgentControl } from '../../src/presentation-v2/composables/usePlotWorldbookAgentControl';
import {
  useTemplateRuntimeChangeListener,
  useTemplateRuntimeChangeTick,
} from '../../src/presentation-v2/composables/useTemplateRuntimeChangeListener';
import { useToastStore } from '../../src/presentation-v2/stores/toast-store';

const dialogHarness = vi.hoisted(() => ({
  confirm: vi.fn(async (): Promise<boolean> => true),
}));
vi.mock('../../src/presentation-v2/stores/dialog-store', () => ({
  useDialogStore: () => ({ confirm: dialogHarness.confirm }),
}));

const visualizerHarness = vi.hoisted(() => ({
  openShell: vi.fn(async (): Promise<boolean> => false),
  openVisualizer: vi.fn(async (): Promise<boolean> => false),
  requestRefresh: vi.fn(async (): Promise<void> => undefined),
  isActive: vi.fn((): boolean => false),
  install: vi.fn((): void => undefined),
}));
vi.mock('../../src/presentation-v2/surfaces/visualizer/open-visualizer-surface', () => ({
  openAcuV2Shell_ACU: visualizerHarness.openShell,
  openVisualizerSurface_ACU: visualizerHarness.openVisualizer,
  requestVisualizerExternalRefresh_ACU: visualizerHarness.requestRefresh,
  isVisualizerSurfaceActive_ACU: visualizerHarness.isActive,
  installAutoCardUpdaterV2Api_ACU: visualizerHarness.install,
}));
vi.mock('../../src/presentation-v2/bootstrap/menu-button', () => ({
  registerAcuV2MenuButton: () => undefined,
}));
vi.mock('../../src/presentation-v2/bootstrap/mount', () => ({
  getAcuV2PiniaForBridge: () => null,
  openAcuV2App: vi.fn(async (): Promise<void> => undefined),
  closeAcuV2App: vi.fn((): void => undefined),
}));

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

function makeApiPreset(id: string, name: string, model: string): ApiPresetConfig {
  return {
    id,
    name,
    model,
    endpoint: `https://${id}.example.com/v1`,
    apiKey: 'sk-test',
    protocol: 'openai',
    stream: false,
  } as unknown as ApiPresetConfig;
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

describe('W13-E ui feedback / dashboard regressions', () => {
  let activeRuntime: Awaited<ReturnType<typeof createUdbAppRuntime>> | null = null;

  beforeEach(() => {
    setActivePinia(createPinia());
    localStorage.clear();
    dialogHarness.confirm.mockReset();
    dialogHarness.confirm.mockResolvedValue(true);
    visualizerHarness.openShell.mockReset();
    visualizerHarness.openShell.mockResolvedValue(false);
    visualizerHarness.openVisualizer.mockReset();
    visualizerHarness.openVisualizer.mockResolvedValue(false);
    visualizerHarness.requestRefresh.mockReset();
    visualizerHarness.requestRefresh.mockResolvedValue(undefined);
    visualizerHarness.isActive.mockReset();
    visualizerHarness.isActive.mockReturnValue(false);
    visualizerHarness.install.mockReset();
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

  function stubSuccessfulSync(runtime: Awaited<ReturnType<typeof createUdbAppRuntime>>) {
    vi.spyOn(runtime.services.worldbook, 'syncCatalogToWorldbook').mockResolvedValue({
      ok: true, targetBook: 'book1', created: 0, updated: 0, deleted: 0,
    } as never);
    vi.spyOn(runtime.services.host, 'isWorldbookAvailable').mockReturnValue(true);
    vi.spyOn(runtime.services.host, 'getCharacterWorldbookBinding').mockResolvedValue({
      primary: 'book1', additional: [],
    } as never);
    vi.spyOn(runtime.services.vector, 'syncChronicleIndex').mockResolvedValue({ ok: true } as never);
  }

  it('UI-06/UI-07: Skillify shows live progress and explicit skillifyBooks never touches the library cursor', async () => {
    const { runtime } = await setupRuntime({ catalog: makeCatalog({ sheet_alpha: makeSheet('sheet_alpha', 'alpha') }), chat: aiChat(1) });
    await runtime.services.settings.withWrite(draft => {
      draft.profiles['']!.sections['agentWorldbookControl'] = {
        mode: 'disabled',
        enabled: false,
        worldbookScope: { source: 'manual', manualSelection: ['BookA', 'BookB'] },
        contextSettings: { skillifyMaxEntries: 2, skillifyContentPreviewLimit: 1200, agentAiMaxRetries: 1 },
      };
    });
    await flush();

    type SeenCall = { bookName: string; cursorUid: unknown };
    const seen: SeenCall[] = [];
    let explicitMode = false;
    const skillifySpy = vi.spyOn(runtime.services.worldbook, 'skillifyEntries');
    skillifySpy.mockImplementation((async (...args: unknown[]) => {
      const bookName = String(args[0]);
      const callOptions = (args[3] ?? {}) as { cursorUid?: unknown };
      seen.push({ bookName, cursorUid: callOptions.cursorUid });
      if (!explicitMode) {
        return {
          updated: 2, failed: 0, skipped: 0, remaining: 1, truncated: true,
          totalMatched: 3, nextCursor: { uid: 2 }, errors: [],
        };
      }
      return {
        updated: 1, failed: 0, skipped: 0, remaining: 0, truncated: false,
        totalMatched: 1, errors: [],
      };
    }) as never);

    const toast = useToastStore();
    const infoSpy = vi.spyOn(toast, 'info');
    const updateSpy = vi.spyOn(toast, 'update');

    const control = usePlotWorldbookAgentControl();
    await control.retryInitialization();

    await control.skillifyAll();
    expect(control.skillifyCursor.value).toEqual({ bookName: 'BookA', uid: '2' });
    expect(seen[0]?.cursorUid).toBeUndefined();

    // Explicit favorite/selected books run: must scan from the first entry
    // (no cursorUid) and must leave the whole-library cursor untouched.
    infoSpy.mockClear();
    updateSpy.mockClear();
    seen.length = 0;
    explicitMode = true;

    await control.skillifyBooks(['BookA', 'BookB']);

    expect(seen.map(call => call.bookName)).toEqual(['BookA', 'BookB']);
    expect(seen.every(call => call.cursorUid === undefined)).toBe(true);
    expect(control.skillifyCursor.value).toEqual({ bookName: 'BookA', uid: '2' });

    // Persistent progress toast was created and live-updated per book.
    expect(infoSpy.mock.calls.some(call => (call[1] as { durationMs?: number } | undefined)?.durationMs === 0)).toBe(true);
    const updateTexts = updateSpy.mock.calls.map(call => String(call[2]));
    expect(updateTexts.some(text => text.includes('BookA') && text.includes('已处理'))).toBe(true);
    expect(updateTexts.some(text => text.includes('BookB') && text.includes('更新 2 条'))).toBe(true);
    // Progress toast was dismissed in finally: nothing persistent remains.
    expect(toast.items.some(item => item.durationMs === 0)).toBe(false);
  });

  it('UI-08/UI-09: manual update confirm shows checkpoint/range/sheets/resolved book and progress updates live', async () => {
    const catalog = makeCatalog({ sheet_alpha: makeSheet('sheet_alpha', 'alpha') });
    const { runtime } = await setupRuntime({ catalog, chat: aiChat(3) });
    stubSuccessfulSync(runtime);
    vi.spyOn(runtime.services.table, 'runFillBatch').mockResolvedValue(okFillResult as never);

    const toast = useToastStore();
    const updateSpy = vi.spyOn(toast, 'update');

    const manual = useManualUpdate();
    manual.setManualContextDepth(3);
    manual.setManualBatchSize(1);
    await flush();

    await manual.runManualUpdate();

    const confirmArg = dialogHarness.confirm.mock.calls[0]?.[0] as { message: string };
    expect(confirmArg.message).toContain('完整存档位置：还没有记录过进度');
    expect(confirmArg.message).toContain('本次重填范围：第 1~3 条 AI 回复');
    expect(confirmArg.message).toContain('alpha');
    expect(confirmArg.message).toContain('book1');

    const updateTexts = updateSpy.mock.calls.map(call => String(call[2]));
    expect(updateTexts.some(text => text.includes('调用 AI'))).toBe(true);
    expect(updateTexts.some(text => text.includes('批次 1/3'))).toBe(true);
    expect(updateTexts.some(text => text.includes('保存'))).toBe(true);
    expect(updateTexts.some(text => text.includes('同步世界书'))).toBe(true);
    expect(toast.items.some(item => item.durationMs === 0)).toBe(false);
  });

  it('UI-09: worldbook sync failure offers「仅同步重试」that re-syncs without re-running AI fill', async () => {
    const catalog = makeCatalog({ sheet_alpha: makeSheet('sheet_alpha', 'alpha') });
    const { runtime } = await setupRuntime({ catalog, chat: aiChat(2) });
    const runSpy = vi.spyOn(runtime.services.table, 'runFillBatch').mockResolvedValue(okFillResult as never);
    const syncSpy = vi.spyOn(runtime.services.worldbook, 'syncCatalogToWorldbook')
      .mockResolvedValueOnce({
        ok: false, targetBook: '', created: 0, updated: 0, deleted: 0, skippedReason: 'worldbook_not_found',
      } as never)
      .mockResolvedValue({
        ok: true, targetBook: 'book1', created: 0, updated: 0, deleted: 0,
      } as never);
    vi.spyOn(runtime.services.host, 'isWorldbookAvailable').mockReturnValue(true);
    vi.spyOn(runtime.services.host, 'getCharacterWorldbookBinding').mockResolvedValue({
      primary: 'book1', additional: [],
    } as never);
    vi.spyOn(runtime.services.vector, 'syncChronicleIndex').mockResolvedValue({ ok: true } as never);

    const toast = useToastStore();
    const updateSpy = vi.spyOn(toast, 'update');

    const manual = useManualUpdate();
    manual.setManualContextDepth(2);
    manual.setManualBatchSize(2);
    await flush();

    await manual.runManualUpdate();

    expect(runSpy).toHaveBeenCalledTimes(1);
    expect(syncSpy).toHaveBeenCalledTimes(1);
    const pendingItem = toast.items.find(item => item.action?.label === '仅同步重试');
    expect(pendingItem?.text).toContain('世界书同步失败');
    expect(pendingItem?.text).toContain('worldbook_not_found');
    const warningCall = updateSpy.mock.calls.find(call => call[1] === 'warning');
    expect((warningCall?.[3] as { muteable?: boolean } | undefined)?.muteable).toBe(false);

    await pendingItem!.action!.onClick();
    await flush();

    // Only the sync was retried: no second AI fill batch ran.
    expect(syncSpy).toHaveBeenCalledTimes(2);
    expect(runSpy).toHaveBeenCalledTimes(1);
    expect(toast.items.some(item => item.kind === 'success' && item.text.includes('世界书同步已完成'))).toBe(true);
  });

  it('UI-13: dashboard API health follows the active preset, falling back to the table preset only when unset', async () => {
    const catalog = makeCatalog({ sheet_alpha: makeSheet('sheet_alpha', 'alpha', [['1', '甲']]) });
    const { runtime } = await setupRuntime({ catalog, chat: aiChat(1) });
    await runtime.services.settings.withWrite(draft => {
      draft.profiles['']!.apiPresets = [
        makeApiPreset('active-id', 'ActivePreset', 'active-model'),
        makeApiPreset('table-id', 'TablePreset', 'table-model'),
      ];
      draft.profiles['']!.activeApiPresetId = 'active-id';
      draft.profiles['']!.featurePresetIds = { table: 'table-id' };
    });
    await flush();

    const dashboard = useDashboardPage();
    await dashboard.refresh();
    const apiItem = dashboard.healthItems.value.find(item => item.key === 'api');
    expect(apiItem?.summary).toContain('ActivePreset');
    expect(apiItem?.summary).toContain('active-model');
    expect(apiItem?.summary).not.toContain('TablePreset');

    // Chat-bound preset wins over the active preset (API page per-chat
    // display / master resolveCurrentApiPreset order).
    await runtime.services.settings.withWrite(draft => {
      draft.profiles['']!.sections['apiPresetBindingsByChat'] = {
        'chat-a': { presetName: 'TablePreset' },
      };
    });
    await dashboard.refresh();
    expect(dashboard.healthItems.value.find(item => item.key === 'api')?.summary).toContain('TablePreset');

    await runtime.services.settings.withWrite(draft => {
      draft.profiles['']!.activeApiPresetId = '';
      draft.profiles['']!.sections['apiPresetBindingsByChat'] = {};
    });
    await dashboard.refresh();
    const fallbackItem = dashboard.healthItems.value.find(item => item.key === 'api');
    expect(fallbackItem?.summary).toContain('TablePreset');
    expect(fallbackItem?.summary).toContain('table-model');
  });

  it('UI-13: dashboard per-sheet status derives watermarks from real chat history frames', async () => {
    const alpha = makeSheet('sheet_alpha', 'alpha', [['1', '甲']]);
    const beta = makeSheet('sheet_beta', 'beta', [['1', '乙']]);
    const bothCatalog = makeCatalog({ sheet_alpha: alpha, sheet_beta: beta });
    const alphaOnlyCatalog = makeCatalog({ sheet_alpha: alpha });
    const snapFrame = (catalog: TableCatalog, seq: number): UdbV3SlotFrame => ({
      v: UDB_V3_FORMAT_VERSION,
      kind: 'snap',
      seq,
      createdAt: 1000 + seq,
      source: 'auto_fill',
      catalog: encodeCatalogCompact(catalog),
    });
    const chat = [
      { is_user: true, is_system: false, mes: 'u1' },
      { is_user: false, is_system: false, mes: 'a1', udb_v3: { '': snapFrame(bothCatalog, 1) } },
      { is_user: true, is_system: false, mes: 'u2' },
      { is_user: false, is_system: false, mes: 'a2', udb_v3: { '': snapFrame(alphaOnlyCatalog, 2) } },
      { is_user: true, is_system: false, mes: 'u3' },
      { is_user: false, is_system: false, mes: 'a3' },
    ];
    const { runtime } = await setupRuntime({ catalog: bothCatalog, chat });
    await runtime.services.settings.withWrite(draft => {
      draft.profiles['']!.sections['manualFillProgressByScope'] = {
        'chat-a::': { sheet_alpha: 1 },
      };
    });
    await flush();

    const dashboard = useDashboardPage();
    await dashboard.refresh();

    const alphaRow = dashboard.tableRows.value.find(row => row.key === 'sheet_alpha');
    const betaRow = dashboard.tableRows.value.find(row => row.key === 'sheet_beta');
    // alpha: history floor 2 beats the manual record of 1.
    expect(alphaRow?.lastUpdatedAiFloor).toBe(2);
    expect(alphaRow?.hasTrackedUpdate).toBe(true);
    // beta: no manual record, but the a1 frame touched it at floor 1 —
    // auto-fill history must surface even though a manual record exists.
    expect(betaRow?.lastUpdatedAiFloor).toBe(1);
    expect(betaRow?.hasTrackedUpdate).toBe(true);
  });

  it('UI-13: dashboard log health uses seeded O(1) counters instead of rescanning getEntries per log', async () => {
    const catalog = makeCatalog({ sheet_alpha: makeSheet('sheet_alpha', 'alpha') });
    await setupRuntime({ catalog, chat: aiChat(1) });
    const buffer = getUiLogBuffer();
    buffer.setWarnCaptureEnabled(true);
    const getEntriesSpy = vi.spyOn(buffer, 'getEntries');

    const dashboard = useDashboardPage();
    const seeded = dashboard.logHealthItem.value;
    expect(seeded.kind).toBe('ok');
    const callsAfterSeed = getEntriesSpy.mock.calls.length;
    expect(callsAfterSeed).toBeGreaterThanOrEqual(1);

    buffer.error('[W13E] boom');
    buffer.warn('[W13E] careful');
    const afterError = dashboard.logHealthItem.value;
    expect(afterError.kind).toBe('error');
    expect(afterError.badge).toContain('1');
    // No full-buffer rescan for the incremental update.
    expect(getEntriesSpy.mock.calls.length).toBe(callsAfterSeed);

    buffer.clear('w13e-test');
    const afterClear = dashboard.logHealthItem.value;
    expect(afterClear.kind).toBe('ok');
    expect(getEntriesSpy.mock.calls.length).toBe(callsAfterSeed);
  });

  it('UI-14: settings writes only refresh the visualizer for template-relevant changes; table updates always do', async () => {
    const catalog = makeCatalog({ sheet_alpha: makeSheet('sheet_alpha', 'alpha') });
    const { runtime } = await setupRuntime({ catalog, chat: aiChat(1) });

    let tableCallback: (() => void) | null = null;
    vi.spyOn(runtime.services.table, 'onTableUpdated').mockImplementation(((cb: (event: unknown) => void) => {
      tableCallback = () => cb({});
      return () => {
        tableCallback = null;
      };
    }) as never);

    const tick = useTemplateRuntimeChangeTick();
    const tickBefore = tick.value;
    const hostEl = document.createElement('div');
    document.body.appendChild(hostEl);
    const app = createApp({
      setup() {
        useTemplateRuntimeChangeListener();
        return () => h('div');
      },
    });
    app.mount(hostEl);
    try {
      await flush();
      visualizerHarness.requestRefresh.mockClear();

      // Unrelated settings write (e.g. a UI toggle / API preset save):
      // the tick may repaint pages, but no spurious external refresh.
      await runtime.services.settings.withWrite(draft => {
        draft.profiles['']!.sections['someUiToggle'] = true;
      });
      await flush();
      expect(visualizerHarness.requestRefresh).not.toHaveBeenCalled();

      // Template-relevant write: external refresh fires.
      await runtime.services.settings.withWrite(draft => {
        draft.profiles['']!.activeTemplatePresetName = 'TplW13E';
      });
      await flush();
      expect(visualizerHarness.requestRefresh).toHaveBeenCalledTimes(1);

      visualizerHarness.requestRefresh.mockClear();
      tableCallback?.();
      await flush();
      expect(visualizerHarness.requestRefresh).toHaveBeenCalledTimes(1);
      expect(tick.value).toBeGreaterThan(tickBefore);
    } finally {
      app.unmount();
      hostEl.remove();
    }
  });

  it('PR-39: bootstrap launcher hooks propagate the real openSettings/openVisualizer booleans', async () => {
    const catalog = makeCatalog({ sheet_alpha: makeSheet('sheet_alpha', 'alpha') });
    const { runtime } = await setupRuntime({ catalog, chat: aiChat(1) });
    const hooksSpy = vi.spyOn(runtime, 'setUiLauncherHooks');

    const { bootstrapAcuV2 } = await import('../../src/presentation-v2/bootstrap/index');
    bootstrapAcuV2();

    const hooks = hooksSpy.mock.calls[hooksSpy.mock.calls.length - 1]?.[0] as {
      openSettings?: () => Promise<unknown>;
      openVisualizer?: () => Promise<unknown>;
    } | undefined;
    expect(hooks?.openSettings).toBeTypeOf('function');
    expect(hooks?.openVisualizer).toBeTypeOf('function');

    visualizerHarness.openShell.mockResolvedValue(false);
    await expect(hooks!.openSettings!()).resolves.toBe(false);
    visualizerHarness.openShell.mockResolvedValue(true);
    await expect(hooks!.openSettings!()).resolves.toBe(true);

    visualizerHarness.openVisualizer.mockResolvedValue(false);
    await expect(hooks!.openVisualizer!()).resolves.toBe(false);
    visualizerHarness.openVisualizer.mockResolvedValue(true);
    await expect(hooks!.openVisualizer!()).resolves.toBe(true);
  });
});
