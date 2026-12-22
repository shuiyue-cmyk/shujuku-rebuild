// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp, h, nextTick, type App, type Component } from 'vue';
import { createPinia, setActivePinia } from 'pinia';
import {
  createDefaultSettings,
  createDefaultWorldbookConfig,
  createDefaultPlotSettings,
  createDefaultSupportAssistantSettings,
} from '../../src/core/defaults';
import type { TableDatabase, TableSheet } from '../../src/core/types/table';
import type { UnbirthSettings } from '../../src/core/types/settings';
import { DEFAULT_MATE_CONFIG } from '../../src/core/defaults/templates';
import {
  getUiRuntimeBridge,
  registerUiRuntimeBridge,
  resetUiRuntimeBridgeForTests,
  type SettingsWriteResult,
  type UiRuntimeBridge,
} from '../../src/ui/stores/runtime-bridge';
import { useAppStore } from '../../src/ui/stores/app-store';
import { useTableStore } from '../../src/ui/stores/table-store';
import {
  cancelAllConfirms,
  clearToasts,
  resetToastBusForTests,
} from '../../src/ui/bootstrap/toast-bus';
import { resetHostDocumentCache } from '../../src/ui/bootstrap/host-document';
import { resetUiStateForTests } from '../../src/ui/bootstrap/ui-state';
import BasicConfigPage from '../../src/ui/pages/BasicConfigPage.vue';
import DashboardPage from '../../src/ui/pages/DashboardPage.vue';
import FormFillPage from '../../src/ui/pages/FormFillPage.vue';
import TablesPage from '../../src/ui/pages/TablesPage.vue';
import TemplatesPage from '../../src/ui/pages/TemplatesPage.vue';
import PlotPage from '../../src/ui/pages/PlotPage.vue';
import WorldbookPage from '../../src/ui/pages/WorldbookPage.vue';
import ApiConfigPage from '../../src/ui/pages/ApiConfigPage.vue';
import ContinuationPage from '../../src/ui/pages/ContinuationPage.vue';
import VectorPage from '../../src/ui/pages/VectorPage.vue';
import OptimizationPage from '../../src/ui/pages/OptimizationPage.vue';
import DataMgmtPage from '../../src/ui/pages/DataMgmtPage.vue';
import SupportPage from '../../src/ui/pages/SupportPage.vue';
import DeveloperPage from '../../src/ui/pages/DeveloperPage.vue';
import VisualizerSurface from '../../src/ui/surfaces/VisualizerSurface.vue';
import SqlConsolePanel from '../../src/ui/surfaces/SqlConsolePanel.vue';
import { DECISION_RECALL_COPY } from '../../src/ui/copy';

vi.mock('../../src/services/runtime', () => ({
  getRuntime: () => null,
  initializeRuntime: () => ({ dispose: () => undefined }),
  disposeRuntime: () => undefined,
  getSettings: () => ({}),
  getChatScope: () => ({ chatId: '', isolationKey: '' }),
  transactSettings: () => ({ ok: false, changed: [], postCommitWarnings: [] }),
  reloadSettings: () => undefined,
  saveSettings: () => ({ saved: false }),
  onRuntimeEvent: () => () => undefined,
}));

const ALL_PAGES: Array<{ id: string; component: Component }> = [
  { id: 'basic-config', component: BasicConfigPage },
  { id: 'dashboard', component: DashboardPage },
  { id: 'form-fill', component: FormFillPage },
  { id: 'table', component: TablesPage },
  { id: 'templates', component: TemplatesPage },
  { id: 'plot', component: PlotPage },
  { id: 'agent', component: WorldbookPage },
  { id: 'api', component: ApiConfigPage },
  { id: 'continuation', component: ContinuationPage },
  { id: 'vector-index', component: VectorPage },
  { id: 'optimization', component: OptimizationPage },
  { id: 'data-mgmt', component: DataMgmtPage },
  { id: 'ai-support', component: SupportPage },
  { id: 'developer', component: DeveloperPage },
];

function makeSheet(overrides: Partial<TableSheet> = {}): TableSheet {
  return {
    uid: 'sheet-role',
    name: '角色状态',
    sourceData: { note: '', ddl: 'CREATE TABLE sheet_role (\n  row_id INTEGER PRIMARY KEY,\n  name TEXT\n);' },
    content: [
      ['row_id', '角色', '状态'],
      ['1', '爱丽丝', '正常'],
      ['2', '鲍勃', '受伤'],
    ],
    updateConfig: { uiSentinel: -1, contextDepth: 3, updateFrequency: 1, batchSize: 3, skipFloors: 0 },
    exportConfig: {
      enabled: true,
      splitByRow: false,
      entryName: '角色状态',
      entryType: 'constant',
      keywords: '',
      preventRecursion: true,
      injectionTemplate: '',
      extraIndexEnabled: false,
      extraIndexEntryName: '角色状态-索引',
      extraIndexColumns: [],
      extraIndexColumnModes: {},
      extraIndexInjectionTemplate: '',
      entryPlacement: { position: 'at_depth_as_system', depth: 2, order: 10000 },
      extraIndexPlacement: { position: 'at_depth_as_system', depth: 2, order: 10010 },
      fixedEntryPlacement: { position: 'before_char', depth: 2, order: 99981 },
      fixedIndexPlacement: { position: 'before_char', depth: 2, order: 99980 },
    },
    orderNo: 1,
    ...overrides,
  };
}

function makeDatabase(): TableDatabase {
  return {
    mate: JSON.parse(JSON.stringify(DEFAULT_MATE_CONFIG)),
    sheet_role: makeSheet(),
  };
}

interface MockEnvironment {
  bridge: UiRuntimeBridge;
  settings: UnbirthSettings;
  database: TableDatabase;
  calls: {
    commit: Array<{ target: string; data: TableDatabase }>;
    executeSql: string[];
    manualUpdated: number;
    assistantQuestions: string[];
  };
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function okSettings(extra: Partial<SettingsWriteResult> = {}): SettingsWriteResult {
  return { ok: true, changed: [], postCommitWarnings: [], ...extra };
}

function createMockEnvironment(): MockEnvironment {
  const settings = createDefaultSettings();
  settings.storageMode = 'sqlite';
  settings.autoUpdateEnabled = true;
  settings.currentTemplatePresetName = '';
  settings.worldbookConfig = createDefaultWorldbookConfig();
  settings.supportAssistantSettings = createDefaultSupportAssistantSettings();
  settings.apiPresets = [
    {
      name: '默认 API 预设',
      apiMode: 'custom',
      apiConfig: { ...clone(settings.apiConfig), url: 'https://example.test/v1/chat', model: 'test-model' } as typeof settings.apiConfig,
    },
  ];
  settings.defaultApiPresetName = '默认 API 预设';
  settings.plotSettings = {
    ...createDefaultPlotSettings(),
    enabled: true,
    promptPresets: createDefaultPlotSettings().promptPresets,
  };
  const database = makeDatabase();
  const calls: MockEnvironment['calls'] = {
    commit: [],
    executeSql: [],
    manualUpdated: 0,
    assistantQuestions: [],
  };

  const transact = (
    fields: readonly string[],
    mutate: (draft: UnbirthSettings) => void,
  ): SettingsWriteResult => {
    const draft = clone(settings);
    try {
      mutate(draft);
    } catch (error) {
      return {
        ok: false,
        code: 'unknown',
        changed: [],
        message: error instanceof Error ? error.message : String(error),
        postCommitWarnings: [],
      };
    }
    Object.assign(settings, draft);
    return { ok: true, changed: [...fields], postCommitWarnings: [] };
  };

  const bridge: UiRuntimeBridge = {
    settings: {
      getSettings: () => settings,
      reloadSettings: () => undefined,
      saveSettings: async () => ({ saved: true }),
      transactSettings: transact,
      resetSettingsToDefaults: async () => {
        Object.assign(settings, createDefaultSettings());
        return okSettings();
      },
      listProfiles: async () => [
        { code: '', displayName: '默认档案', active: true, isDefault: true },
      ],
      switchProfile: async () => okSettings(),
      getIsolationKey: () => 'iso-smoke',
      exportSettingsJson: () => JSON.stringify(settings),
      importSettingsJson: async (json: string) => {
        try {
          Object.assign(settings, JSON.parse(json) as UnbirthSettings);
          return okSettings();
        } catch (error) {
          return okSettings({ ok: false, message: error instanceof Error ? error.message : String(error) });
        }
      },
    },
    runtime: {
      isHostReady: () => true,
      getChatScope: () => ({ chatId: 'chat-smoke', chatKey: 'chat-smoke', isolationKey: 'iso-smoke' }),
      getFeatureGates: () => ({
        'content-replace': false,
        'token-savings': false,
        plot: true,
        continuation: true,
        'vector-index': false,
        'decision-recall': false,
        'plot-paused': false,
      }),
      onRuntimeEvent: () => () => undefined,
    },
    table: {
      getCurrentDatabase: async () => clone(database),
      getUpdateStatus: () => ({ running: false, action: '', message: '', progress: null }),
      subscribeUpdateProgress: () => () => undefined,
      runManualTableUpdate: async () => {
        calls.manualUpdated += 1;
        return {
          ok: true,
          changedSheetKeys: ['sheet_role'],
          filledSheetKeys: ['sheet_role'],
          targetMessageIndex: 2,
          aiFloor: 2,
        };
      },
      runAutoTableUpdate: async () => ({
        ok: true,
        changedSheetKeys: [],
        filledSheetKeys: [],
        targetMessageIndex: 2,
        aiFloor: 2,
      }),
      runBatchTableUpdate: async () => ({
        ok: true,
        changedSheetKeys: ['sheet_role'],
        filledSheetKeys: ['sheet_role'],
        targetMessageIndex: 2,
        aiFloor: 2,
      }),
      stopTableUpdate: async () => undefined,
      updateTableCell: async (sheetKey, rowId, columnKey) => {
        const sheet = database[sheetKey] as TableSheet | undefined;
        if (!sheet) return { ok: false, error: 'sheet not found' };
        const header = sheet.content[0] ?? [];
        const colIndex = header.indexOf(columnKey);
        const row = sheet.content.find((item) => Array.isArray(item) && item[0] === rowId);
        if (!row || colIndex < 0) return { ok: false, error: 'cell not found' };
        row[colIndex] = '已更新';
        return { ok: true };
      },
      addTableRow: async (sheetKey) => {
        const sheet = database[sheetKey] as TableSheet | undefined;
        if (!sheet) return { ok: false, error: 'sheet not found' };
        const rowId = `row-${sheet.content.length}`;
        sheet.content.push([rowId, '新角色', '空闲']);
        return { ok: true, rowId };
      },
      deleteTableRow: async (sheetKey, rowId) => {
        const sheet = database[sheetKey] as TableSheet | undefined;
        if (!sheet) return { ok: false, error: 'sheet not found' };
        sheet.content = sheet.content.filter((item) => !(Array.isArray(item) && item[0] === rowId));
        return { ok: true };
      },
      executeSql: async (sql: string) => {
        calls.executeSql.push(sql);
        if (/^\s*select/i.test(sql)) {
          return {
            ok: true,
            kind: 'query',
            query: {
              columns: ['name', 'total'],
              values: [['角色状态', 2]],
              rowCount: 1,
            },
          };
        }
        return { ok: true, kind: 'mutation', mutation: { changes: 1, errors: [] } };
      },
    },
    api: {
      saveApiPreset: async (preset) => {
        const list = [...(settings.apiPresets ?? [])];
        const index = list.findIndex((item) => item.name === preset.name);
        if (index >= 0) list.splice(index, 1, preset);
        else list.push(preset);
        settings.apiPresets = list;
        return { ok: true, changed: true };
      },
      deleteApiPreset: async (name) => {
        settings.apiPresets = (settings.apiPresets ?? []).filter((item) => item.name !== name);
        return { ok: true, changed: true };
      },
      setDefaultApiPreset: async (name) => {
        settings.defaultApiPresetName = name;
        return { ok: true, changed: true };
      },
      selectApiPresetForChat: async (name) => {
        settings.apiPresetBindingsByChat = { ...(settings.apiPresetBindingsByChat ?? {}), 'chat-smoke': name };
        return { ok: true, changed: true };
      },
      setTableApiPreset: async (presetName) => {
        settings.tableApiPreset = presetName;
        return okSettings();
      },
      setTableApiPresetOverride: async (tableName, presetName) => {
        settings.tableApiPresetOverridesByName = {
          ...(settings.tableApiPresetOverridesByName ?? {}),
          [tableName]: presetName,
        };
        return okSettings();
      },
      fetchModels: async () => ({ success: true, models: ['test-model', 'other-model'] }),
      testConnection: async () => ({ ok: true, elapsedMs: 12, status: 200 }),
      listApiCallLogs: () => [],
      clearApiCallLogs: async () => undefined,
      subscribeApiCallLogs: () => () => undefined,
    },
    worldbook: {
      listWorldbooks: async () => ['主世界书', '备用世界书'],
      listWorldbookEntries: async () => [
        {
          uid: 1,
          comment: '角色状态',
          keys: ['角色'],
          content: '角色状态表',
          enabled: true,
          position: 'before_char',
          depth: 2,
          order: 1,
          type: 'constant',
        },
      ],
      getSelectedTarget: () => '主世界书',
      selectWorldbookTarget: async (target) => {
        settings.worldbookConfig = { ...(settings.worldbookConfig ?? createDefaultWorldbookConfig()), injectionTarget: target };
        return okSettings();
      },
      syncWorldbook: async () => ({
        status: 'updated',
        targetBook: '主世界书',
        created: 1,
        updated: 0,
        deleted: 0,
        kept: 2,
      }),
      cleanupManagedEntries: async () => ({ ok: true, removed: 1 }),
      setAgentWorldbookScope: async (scope) => {
        settings.plotSettings = {
          ...settings.plotSettings,
          agentWorldbookControl: {
            ...(settings.plotSettings.agentWorldbookControl ?? { enabled: false, mode: 'disabled' as const }),
            worldbookScope: { source: scope.source, manualSelection: [...scope.manualSelection] },
          },
        };
        return okSettings();
      },
    },
    plot: {
      getPlotSettings: () => settings.plotSettings,
      runPlot: async () => ({ ok: true }),
      savePlotPreset: async (preset) => {
        const presets = [...(settings.plotSettings.promptPresets ?? [])];
        const index = presets.findIndex((item) => item.name === preset.name);
        if (index >= 0) presets.splice(index, 1, preset as (typeof presets)[number]);
        else presets.push(preset as (typeof presets)[number]);
        settings.plotSettings = { ...settings.plotSettings, promptPresets: presets };
        return { ok: true };
      },
      deletePlotPreset: async (name) => {
        settings.plotSettings = {
          ...settings.plotSettings,
          promptPresets: (settings.plotSettings.promptPresets ?? []).filter((item) => item.name !== name),
        };
        return { ok: true };
      },
      switchPlotPreset: async () => ({ ok: true }),
      setDefaultPlotPreset: async () => ({ ok: true }),
      startAutoLoop: async () => ({ ok: true }),
      stopAutoLoop: async () => ({ ok: true }),
      getAutoLoopState: async () => ({ enabled: false, active: false, iteration: 0, deadlineAt: null }),
      setFlightMode: async () => ({ ok: true }),
    },
    vector: {
      getStatus: async () => ({ status: 'ready', enabled: true, rowCount: 4 }),
      subscribeStatus: () => () => undefined,
      buildIndex: async () => ({ ok: true }),
      clearCache: async () => ({ ok: true }),
      deleteIndex: async () => ({ ok: true }),
      search: async () => ({ hits: [], rerankStatus: 'not_configured' }),
    },
    optimization: {
      runContentOptimization: async () => ({ success: true, optimizedContent: '优化后文本', optimizations: [] }),
      stopChronicleAutoCompression: async () => undefined,
      runContentReplaceTest: async () => ({ ok: true }),
    },
    continuation: {
      getSessionState: async () => ({
        enabled: true,
        chatIdentity: 'chat-smoke',
        taskId: 'task-1',
        status: 'running',
        stageNumber: 1,
        completedTurns: 1,
        totalTurns: 3,
        running: true,
        awaitingHost: false,
        stopReason: null,
        lastError: null,
        deadlineAt: null,
        updatedAt: Date.now(),
      }),
      subscribeSession: () => () => undefined,
      run: async (request) => ({ ok: true, action: request.action }),
      sendMessage: async () => ({ ok: true, action: 'send_message' }),
      stop: async () => ({ ok: true }),
      setEnabled: async (enabled) => {
        settings.continuationPageEnabled = enabled;
        return okSettings();
      },
    },
    template: {
      getCurrentTemplate: async () => clone(database),
      listTemplatePresets: async () => [],
      saveTemplatePreset: async () => ({ ok: true }),
      deleteTemplatePreset: async () => ({ ok: true }),
      setDefaultTemplatePreset: async (name) => {
        settings.currentTemplatePresetName = name;
        return { ok: true };
      },
      switchChatTemplate: async (name) => {
        settings.currentTemplatePresetName = name;
        return okSettings();
      },
      exportTemplateText: async () => JSON.stringify(database),
      importTemplateText: async () => ({ ok: true }),
      sendTemplateAssistantMessage: async () => ({ ok: true, reply: '建议新增列', draftId: 'draft-1' }),
      commitTemplateAssistantDraft: async () => ({ ok: true }),
    },
    assistant: {
      getSupportState: async () => ({
        messages: [
          {
            id: 'm-1',
            role: 'assistant',
            content: '欢迎使用 AI 客服。',
            createdAt: Date.now(),
          },
        ],
        busy: false,
        error: null,
      }),
      saveSupportSettings: async (next) => {
        settings.supportAssistantSettings = next;
        return okSettings();
      },
      sendSupportMessage: async (question) => {
        calls.assistantQuestions.push(question);
        return {
          reply: `已收到：${question}`,
          matchedTopics: [],
          lookupRounds: 1,
          usedDiagnostics: false,
          apiLabel: '当前活动 API 预设',
          model: 'test-model',
        };
      },
      testSupportConnection: async () => ({ ok: true }),
      clearSupportConversation: async () => undefined,
      getSupportDiagnosticsPreview: async () => '诊断预览内容',
    },
    visualizer: {
      getSourceRevision: async () => 'rev-1',
      commit: async (options) => {
        calls.commit.push({ target: options.target, data: clone(options.data) });
        if (options.target === 'data') Object.assign(database, clone(options.data));
        return { ok: true };
      },
    },
    logs: {
      getRecent: () => [],
      clear: () => undefined,
      subscribe: () => () => undefined,
      exportText: () => '',
      startDebugCapture: () => undefined,
      stopDebugCapture: () => undefined,
    },
  };

  return { bridge, settings, database, calls };
}

const mountedApps: App[] = [];
const consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
let vueWarnings: string[] = [];
let vueErrors: unknown[] = [];

function mountComponent(component: Component): { app: App; container: HTMLElement; pinia: ReturnType<typeof createPinia> } {
  const pinia = createPinia();
  setActivePinia(pinia);
  const container = document.createElement('div');
  document.body.appendChild(container);
  const app = createApp({ render: () => h(component) });
  app.use(pinia);
  app.config.warnHandler = (message, _instance, trace) => {
    vueWarnings.push(`${message}${trace}`.trim());
  };
  app.config.errorHandler = (error) => {
    vueErrors.push(error);
  };
  app.mount(container);
  mountedApps.push(app);
  return { app, container, pinia };
}

async function flush(): Promise<void> {
  await Promise.resolve();
  await new Promise<void>((resolveTimer) => setTimeout(resolveTimer, 0));
  await nextTick();
}

async function flushAll(rounds = 4): Promise<void> {
  for (let index = 0; index < rounds; index += 1) await flush();
}

function findButton(root: ParentNode, text: string): HTMLButtonElement | null {
  const buttons = Array.from(root.querySelectorAll('button'));
  return buttons.find((button) => (button.textContent ?? '').includes(text)) ?? null;
}

async function click(element: Element | null): Promise<void> {
  expect(element).not.toBeNull();
  (element as HTMLElement).click();
  await flushAll();
}

beforeEach(() => {
  resetUiRuntimeBridgeForTests();
  resetHostDocumentCache();
  resetUiStateForTests();
  resetToastBusForTests();
  cancelAllConfirms();
  clearToasts();
  localStorage.clear();
  document.body.innerHTML = '';
  document.head.innerHTML = '';
  const portal = document.createElement('div');
  portal.id = 'ub-portal';
  document.body.appendChild(portal);
  vueWarnings = [];
  vueErrors = [];
  consoleWarnSpy.mockClear();
  consoleErrorSpy.mockClear();
});

afterEach(() => {
  while (mountedApps.length > 0) {
    const app = mountedApps.pop();
    try {
      app?.unmount();
    } catch {
      // Unmount cleanup itself is not under test.
    }
  }
  cancelAllConfirms();
  clearToasts();
  resetUiRuntimeBridgeForTests();
  resetToastBusForTests();
  resetUiStateForTests();
  resetHostDocumentCache();
  document.body.innerHTML = '';
  document.head.innerHTML = '';
});

describe('page smoke mounting', () => {
  for (const { id, component } of ALL_PAGES) {
    it(`mounts page "${id}" with non-empty content and no Vue warnings/errors`, async () => {
      const env = createMockEnvironment();
      registerUiRuntimeBridge(env.bridge);
      const { container } = mountComponent(component);
      await flushAll();
      expect(container.textContent?.trim().length ?? 0).toBeGreaterThan(0);
      expect(vueWarnings).toEqual([]);
      expect(vueErrors).toEqual([]);
    });
  }

  it('mounts VisualizerSurface and SqlConsolePanel with no Vue warnings/errors', async () => {
    const env = createMockEnvironment();
    registerUiRuntimeBridge(env.bridge);
    const visualizer = mountComponent(VisualizerSurface);
    await flushAll();
    expect(visualizer.container.querySelector('[data-ub-viz-root]')).not.toBeNull();
    expect(visualizer.container.textContent).toContain('角色状态');

    const consolePanel = mountComponent(SqlConsolePanel);
    await flushAll();
    expect(consolePanel.container.querySelector('.sql-console')).not.toBeNull();
    expect(vueWarnings).toEqual([]);
    expect(vueErrors).toEqual([]);
  });
});

describe('interactive smoke flows', () => {
  it('Dashboard quick actions trigger table updates and open the visualizer', async () => {
    const env = createMockEnvironment();
    registerUiRuntimeBridge(env.bridge);
    const { container } = mountComponent(DashboardPage);
    await flushAll();

    await click(findButton(container, '打开可视化编辑器'));
    const appStore = useAppStore();
    expect(appStore.visualizerOpen).toBe(true);

    await click(findButton(container, '手动填表'));
    expect(env.calls.manualUpdated).toBe(1);
    expect(container.textContent).toContain('上次更新完成：变化 1 张表');
    expect(vueErrors).toEqual([]);
  });

  it('DataMgmt and Developer pages switch tabs into the SQL console', async () => {
    const env = createMockEnvironment();
    registerUiRuntimeBridge(env.bridge);

    const dataMgmt = mountComponent(DataMgmtPage);
    await flushAll();
    const advancedTab = findButton(dataMgmt.container, '高级工具');
    await click(advancedTab);
    expect(dataMgmt.container.querySelector('.sql-console')).not.toBeNull();

    const developer = mountComponent(DeveloperPage);
    await flushAll();
    await click(findButton(developer.container, 'SQL 控制台'));
    expect(developer.container.querySelector('.sql-console')).not.toBeNull();
    expect(vueWarnings).toEqual([]);
    expect(vueErrors).toEqual([]);
  });

  it('SqlConsolePanel runs quick queries and renders rows', async () => {
    const env = createMockEnvironment();
    registerUiRuntimeBridge(env.bridge);
    const { container, pinia } = mountComponent(SqlConsolePanel);
    await flushAll();
    await useTableStore(pinia).refresh();
    await flushAll();

    const chips = Array.from(container.querySelectorAll('.sql-chip')) as HTMLButtonElement[];
    expect(chips.length).toBeGreaterThanOrEqual(4);
    const sampleChip = chips.find((chip) => (chip.textContent ?? '').includes('预览')) as HTMLButtonElement;
    expect(sampleChip?.title).toBe('SELECT * FROM "juesezhuangtai" LIMIT 20;');
    const countChip = chips.find((chip) => (chip.textContent ?? '').includes('统计')) as HTMLButtonElement;
    expect(countChip?.title).toBe('SELECT COUNT(*) AS total FROM "juesezhuangtai";');

    const quickChip = chips[0];
    await click(quickChip);
    const editor = container.querySelector('textarea.sql-editor') as HTMLTextAreaElement | null;
    expect(editor?.value).toContain('sqlite_master');

    await click(container.querySelector('.sql-toolbar__actions .ub-btn'));
    expect(env.calls.executeSql.length).toBe(1);
    expect(container.querySelector('.sql-result__table')).not.toBeNull();
    expect(container.textContent).toContain('角色状态');
    expect(container.querySelector('.sql-history__item')).not.toBeNull();
    expect(vueErrors).toEqual([]);
  });

  it('VisualizerSurface edits a cell, saves to runtime, and supports undo', async () => {
    const env = createMockEnvironment();
    registerUiRuntimeBridge(env.bridge);
    const { container } = mountComponent(VisualizerSurface);
    await flushAll();

    const cellInput = container.querySelector('.viz-cell-input') as HTMLInputElement | null;
    expect(cellInput).not.toBeNull();
    expect(cellInput?.value).toBe('爱丽丝');

    cellInput!.value = '修改后的角色';
    cellInput!.dispatchEvent(new Event('change', { bubbles: true }));
    await flushAll();

    expect(container.querySelector('[data-ub-viz-pending]')).not.toBeNull();
    const saveButton = container.querySelector('[data-ub-viz-save]') as HTMLButtonElement | null;
    expect(saveButton).not.toBeNull();
    expect(saveButton?.disabled).toBe(false);

    await click(findButton(container, '撤销'));
    const revertedCell = container.querySelector('.viz-cell-input') as HTMLInputElement | null;
    expect(revertedCell?.value).toBe('爱丽丝');
    expect(container.querySelector('[data-ub-viz-pending]')).toBeNull();

    await click(findButton(container, '重做'));
    const redoneCell = container.querySelector('.viz-cell-input') as HTMLInputElement | null;
    expect(redoneCell?.value).toBe('修改后的角色');
    expect(container.querySelector('[data-ub-viz-pending]')).not.toBeNull();

    await click(container.querySelector('[data-ub-viz-save]'));
    expect(env.calls.commit.length).toBe(1);
    expect(env.calls.commit[0].target).toBe('data');
    const savedSheet = env.calls.commit[0].data.sheet_role as TableSheet;
    expect(savedSheet.content[1][1]).toBe('修改后的角色');
    expect(vueWarnings).toEqual([]);
    expect(vueErrors).toEqual([]);
  });

  it('SupportPage sends quick questions and renders assistant replies', async () => {
    const env = createMockEnvironment();
    registerUiRuntimeBridge(env.bridge);
    const { container } = mountComponent(SupportPage);
    await flushAll();

    const quickButton = container.querySelector('.chip--question') as HTMLButtonElement | null;
    expect(quickButton).not.toBeNull();
    await click(quickButton);
    await flushAll();
    expect(env.calls.assistantQuestions.length).toBe(1);
    expect(container.textContent).toContain('已收到：');
    expect(vueErrors).toEqual([]);
  });

  it('WorldbookPage lists entries and syncs the selected worldbook', async () => {
    const env = createMockEnvironment();
    registerUiRuntimeBridge(env.bridge);
    const { container } = mountComponent(WorldbookPage);
    await flushAll();

    expect(container.textContent).toContain('主世界书');
    await click(findButton(container, '立即同步世界书'));
    expect(container.textContent).toContain('已同步');
    expect(vueErrors).toEqual([]);
  });

  it('TablesPage toggles export config through the visualizer commit bridge', async () => {
    const env = createMockEnvironment();
    registerUiRuntimeBridge(env.bridge);
    const { container } = mountComponent(TablesPage);
    await flushAll();

    const switches = Array.from(container.querySelectorAll('.ub-switch__input')) as HTMLInputElement[];
    expect(switches.length).toBeGreaterThanOrEqual(3);
    const exportSwitch = switches[1];
    expect(exportSwitch.checked).toBe(true);
    exportSwitch.checked = false;
    exportSwitch.dispatchEvent(new Event('change', { bubbles: true }));
    await flushAll();
    expect(env.calls.commit.length).toBe(1);
    expect(env.calls.commit[0].target).toBe('template-chat');
    const committed = env.calls.commit[0].data.sheet_role as TableSheet;
    expect(committed.exportConfig.enabled).toBe(false);
    expect(vueErrors).toEqual([]);
  });

  it('ApiConfigPage saves an edited API preset', async () => {
    const env = createMockEnvironment();
    registerUiRuntimeBridge(env.bridge);
    const { container } = mountComponent(ApiConfigPage);
    await flushAll();

    expect(container.textContent).toContain('默认 API 预设');
    const urlInput = Array.from(container.querySelectorAll('input')).find(
      (input) => input.value === 'https://example.test/v1/chat',
    ) as HTMLInputElement | undefined;
    expect(urlInput).toBeDefined();
    urlInput!.value = 'https://example.test/v2/chat';
    urlInput!.dispatchEvent(new Event('input', { bubbles: true }));
    await flushAll();
    await click(findButton(container, '保存预设'));
    const saved = env.settings.apiPresets?.find((preset) => preset.name === '默认 API 预设');
    expect(saved?.apiConfig.url).toBe('https://example.test/v2/chat');
    expect(vueErrors).toEqual([]);
  });

  it('FormFillPage persists manual context depth and batch size to settings', async () => {
    const env = createMockEnvironment();
    registerUiRuntimeBridge(env.bridge);
    const { container } = mountComponent(FormFillPage);
    await flushAll();

    const inputByLabel = (label: string): HTMLInputElement => {
      const field = Array.from(container.querySelectorAll('.ub-field')).find(
        (element) => (element.querySelector('.ub-field__label')?.textContent ?? '').trim() === label,
      );
      expect(field).toBeDefined();
      const input = field?.querySelector('input') as HTMLInputElement | null;
      expect(input).not.toBeNull();
      return input as HTMLInputElement;
    };

    const depthInput = inputByLabel('最近 AI 回复数');
    depthInput.value = '7';
    depthInput.dispatchEvent(new Event('input', { bubbles: true }));
    await flushAll();
    expect(env.settings.manualUpdateContextDepth).toBe(7);

    const batchInput = inputByLabel('每批合并层数');
    batchInput.value = '4';
    batchInput.dispatchEvent(new Event('input', { bubbles: true }));
    await flushAll();
    expect(env.settings.manualUpdateBatchSize).toBe(4);

    batchInput.value = '';
    batchInput.dispatchEvent(new Event('input', { bubbles: true }));
    await flushAll();
    expect(env.settings.manualUpdateBatchSize).toBe(4);
    expect(vueErrors).toEqual([]);
  });

  it('PlotPage clamps decision recall numeric inputs to their configured bounds', async () => {
    const env = createMockEnvironment();
    registerUiRuntimeBridge(env.bridge);
    const { container } = mountComponent(PlotPage);
    await flushAll();

    await click(findButton(container, '本地纪要召回'));
    const field = Array.from(container.querySelectorAll('.ub-field')).find(
      (element) => (element.querySelector('.ub-field__label')?.textContent ?? '').trim()
        === DECISION_RECALL_COPY.rule.recallCount,
    );
    expect(field).toBeDefined();
    const input = field?.querySelector('input') as HTMLInputElement | null;
    expect(input).not.toBeNull();

    input!.value = '999';
    input!.dispatchEvent(new Event('input', { bubbles: true }));
    await flushAll();
    expect(env.settings.decisionRecallSettings.recallCount).toBe(45);

    input!.value = '0';
    input!.dispatchEvent(new Event('input', { bubbles: true }));
    await flushAll();
    expect(env.settings.decisionRecallSettings.recallCount).toBe(1);
    expect(vueErrors).toEqual([]);
  });

  it('WorldbookPage keeps the previous depth when the numeric field is cleared', async () => {
    const env = createMockEnvironment();
    registerUiRuntimeBridge(env.bridge);
    const { container } = mountComponent(WorldbookPage);
    await flushAll();

    const depthField = Array.from(container.querySelectorAll('.ub-field')).find(
      (element) => (element.querySelector('.ub-field__label')?.textContent ?? '').trim() === '注入深度',
    );
    expect(depthField).toBeDefined();
    const depthInput = depthField?.querySelector('input') as HTMLInputElement | null;
    expect(depthInput).not.toBeNull();
    expect(depthInput?.value).toBe('2');

    depthInput!.value = '';
    depthInput!.dispatchEvent(new Event('input', { bubbles: true }));
    await flushAll();

    await click(findButton(container, '保存注入位置'));
    expect(env.calls.commit.length).toBe(1);
    expect(env.calls.commit[0].target).toBe('template-chat');
    const placement = env.calls.commit[0].data.mate.globalInjectionConfig.readableEntryPlacement;
    expect(placement.depth).toBe(2);
    expect(vueErrors).toEqual([]);
  });

  it('DeveloperPage exports diagnostics with a single download', async () => {
    const env = createMockEnvironment();
    registerUiRuntimeBridge(env.bridge);
    const originalCreate = Object.getOwnPropertyDescriptor(URL, 'createObjectURL');
    const originalRevoke = Object.getOwnPropertyDescriptor(URL, 'revokeObjectURL');
    const createObjectUrl = vi.fn(() => 'blob:diagnostics');
    const revokeObjectUrl = vi.fn();
    Object.defineProperty(URL, 'createObjectURL', { value: createObjectUrl, configurable: true });
    Object.defineProperty(URL, 'revokeObjectURL', { value: revokeObjectUrl, configurable: true });
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    try {
      const { container } = mountComponent(DeveloperPage);
      await flushAll();
      await click(findButton(container, '调试诊断'));
      await click(findButton(container, '导出调试报告'));
      await flushAll();
      expect(createObjectUrl).toHaveBeenCalledTimes(1);
      expect(clickSpy).toHaveBeenCalledTimes(1);
      expect(vueErrors).toEqual([]);
    } finally {
      clickSpy.mockRestore();
      if (originalCreate) Object.defineProperty(URL, 'createObjectURL', originalCreate);
      else delete (URL as unknown as Record<string, unknown>).createObjectURL;
      if (originalRevoke) Object.defineProperty(URL, 'revokeObjectURL', originalRevoke);
      else delete (URL as unknown as Record<string, unknown>).revokeObjectURL;
    }
  });
});
