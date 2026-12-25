/**
 * 新版界面（v3）测试夹具：最小 settings + vnext 运行时 + 挂载 + 渲染异常收集。
 * 全链路走真实 `src/vnext/` 运行时与 `bindUiBridge`，不再 mock 旧版 `src/service/*` 单例。
 */
import { nextTick } from 'vue';
import { vi } from 'vitest';
import type { ISqliteEngine } from '../../src/core/contracts';
import type { TableCatalog } from '../../src/core/table-model';
import { createUdbApp, type UdbAppRuntime, type UdbAppServices } from '../../src/app';
import { createDefaultSettingsSnapshot, deepCloneValue } from '../../src/domain/settings/defaults';
import { normalizeApiPreset } from '../../src/domain/settings/api-preset-manager';
import { VNEXT_SETTINGS_NAMESPACE } from '../../src/infra/host/storage-bridge';
import { bindUiBridge, unbindUiBridge } from '../../src/ui-bridge';
import type { SettingsSnapshot } from '../../src/domain/contracts';

export const STORAGE_KEY = 'acu_v2_ui_state';

let activeRuntime: UdbAppRuntime | null = null;

export function createV3Settings(): any {
  return {
    apiMode: 'custom',
    apiConfig: { url: 'https://api.example.com/v1', apiKey: '', model: 'gpt-4', max_tokens: 60000, temperature: 1 },
    tavernProfile: '',
    streamingEnabled: false,
    apiPresets: [
      { name: 'alpha', apiMode: 'custom', apiConfig: { url: 'https://alpha.test/v1', apiKey: '', model: 'ma', max_tokens: 1000, temperature: 0.7 } },
      { name: 'beta', apiMode: 'custom', apiConfig: { url: 'https://beta.test/v1', apiKey: '', model: 'mb', max_tokens: 2000, temperature: 1 } },
    ],
    defaultApiPresetName: 'alpha',
    apiPresetBindingsByChat: { 'chat-v3': { presetName: 'beta', updatedAt: 1 } },
    tableApiPreset: '',
    tableApiPresetOverridesByName: {},
    autoUpdateEnabled: true,
    continuationPageEnabled: true,
    toastMuteEnabled: false,
    promptTemplateSettings: { enabled: true },
    summaryVectorIndexModeDefault: false,
    vectorMemoryConfig: { embeddingEndpoint: '', embeddingModel: '', rerankEndpoint: '', rerankModel: '' },
    autoUpdateFrequency: 3,
    autoUpdateThreshold: 3,
    updateBatchSize: 3,
    skipUpdateFloors: 0,
    manualSelectedTables: [],
    hasManualSelection: false,
    contentOptimizationSettings: { apiPreset: '' },
    plotSettings: { enabled: true, plotTasks: [], promptPresets: [], plotWorldbookConfig: { worldbookName: '', enabledEntries: [] } },
    plotApiPreset: '',
    plotTaskApiPresetOverridesById: {},
  };
}

export function createMemorySqliteEngine(): ISqliteEngine {
  let open = false;
  return {
    get isOpen() {
      return open;
    },
    async init() {},
    async open() {
      open = true;
    },
    exportBytes() {
      return new Uint8Array();
    },
    query() {
      return { columns: [], values: [] };
    },
    run() {
      return { changes: 0, lastInsertRowid: 0 };
    },
    runBatch() {
      return { totalChanges: 0, statementsExecuted: 0 };
    },
    transaction<T>(fn: () => T): T {
      return fn();
    },
    getTableNames() {
      return [];
    },
    getTableColumns() {
      return [];
    },
    tableExists() {
      return false;
    },
    close() {
      open = false;
    },
    dispose() {
      open = false;
    },
  };
}

function buildInitialVnextSnapshot(rawSettings: Record<string, unknown>): SettingsSnapshot {
  const base = createDefaultSettingsSnapshot();
  const sections = deepCloneValue(rawSettings);
  const rawPresets = Array.isArray(rawSettings['apiPresets']) ? rawSettings['apiPresets'] : [];
  const apiPresets = rawPresets
    .filter((item): item is Record<string, unknown> => !!item && typeof item === 'object' && !Array.isArray(item))
    .map(item => {
      const cfg = (item['apiConfig'] && typeof item['apiConfig'] === 'object' && !Array.isArray(item['apiConfig']))
        ? (item['apiConfig'] as Record<string, unknown>)
        : {};
      const name = String(item['name'] ?? '');
      const fmt = String(cfg['customApiFormat'] ?? '');
      const protocol = fmt === 'claude_messages'
        ? 'anthropic'
        : (fmt === 'gemini_generate_content' || fmt === 'gemini_interactions')
          ? 'gemini'
          : 'openai';
      return normalizeApiPreset({
        id: name,
        name,
        protocol,
        endpoint: String(cfg['url'] ?? ''),
        apiKey: String(cfg['apiKey'] ?? ''),
        model: String(cfg['model'] ?? ''),
        stream: item['streamingEnabled'] !== false,
        reasoningEffort: item['reasoningEffort'],
        temperature: cfg['temperature'],
        maxTokens: cfg['max_tokens'],
        contextLimitTokens: cfg['contextLimitTokens'] ?? item['contextLimitTokens'] ?? 0,
        maxConcurrency: cfg['maxConcurrency'] ?? item['maxConcurrency'] ?? 0,
        customHeaders: cfg['requestHeaders'],
        extraPrompts: item['extraPrompts'] ?? cfg['extraPrompts'],
        promptPostProcessing: cfg['promptPostProcessing'],
        sendChannel: cfg['sendChannel'],
        customApiFormat: cfg['customApiFormat'],
        bodyParams: cfg['bodyParams'],
        excludeBodyParams: cfg['excludeBodyParams'],
        preserveMultipleSystem: cfg['preserveMultipleSystem'],
        nonPrefillSupport: item['nonPrefillSupport'],
        publicServiceMode: item['publicServiceMode'],
        jsonFormatOutput: item['jsonFormatOutput'] ?? cfg['jsonFormatOutput'],
        uniqueSessionHeaderEnabled: cfg['uniqueSessionHeaderEnabled'],
        uniqueSessionHeaderName: cfg['uniqueSessionHeaderName'],
      });
    });

  const defaultPresetName = typeof rawSettings['defaultApiPresetName'] === 'string'
    ? rawSettings['defaultApiPresetName'].trim()
    : '';
  const activeApiPresetId = apiPresets.some(p => p.id === defaultPresetName)
    ? defaultPresetName
    : (apiPresets[0]?.id ?? '');

  const plotSettings = (rawSettings['plotSettings'] && typeof rawSettings['plotSettings'] === 'object')
    ? (rawSettings['plotSettings'] as Record<string, unknown>)
    : {};

  const profile = {
    ...base.profile,
    apiPresets,
    activeApiPresetId,
    autoFill: {
      ...base.profile.autoFill,
      enabled: rawSettings['autoUpdateEnabled'] !== false,
      updateFrequency: typeof rawSettings['autoUpdateFrequency'] === 'number' ? rawSettings['autoUpdateFrequency'] : base.profile.autoFill.updateFrequency,
      floorThreshold: typeof rawSettings['autoUpdateThreshold'] === 'number' ? rawSettings['autoUpdateThreshold'] : base.profile.autoFill.floorThreshold,
      batchSize: typeof rawSettings['updateBatchSize'] === 'number' ? rawSettings['updateBatchSize'] : base.profile.autoFill.batchSize,
      skipFloors: typeof rawSettings['skipUpdateFloors'] === 'number' ? rawSettings['skipUpdateFloors'] : base.profile.autoFill.skipFloors,
    },
    sections,
  };

  return {
    ...base,
    globalMeta: {
      ...base.globalMeta,
      summaryVectorIndexModeGlobal: rawSettings['summaryVectorIndexModeDefault'] === true,
      plotEnabledGlobal: plotSettings['enabled'] === true,
    },
    profile,
    profiles: { '': profile },
  };
}

function syncSectionsToMutableSettings(target: Record<string, unknown>, snapshot: SettingsSnapshot): void {
  const sections = snapshot.profile.sections;
  for (const [key, value] of Object.entries(sections)) {
    target[key] = deepCloneValue(value);
  }
}

export interface V3TestRuntimeOptions {
  settings?: any;
  tableData?: any;
  chatId?: string;
  overrides?: Partial<UdbAppServices>;
  hostContext?: Record<string, unknown>;
  /** Pass dynamically imported `bindUiBridge`/`unbindUiBridge` when called after `vi.resetModules()`. */
  uiBridge?: {
    bindUiBridge: typeof bindUiBridge;
    unbindUiBridge: typeof unbindUiBridge;
  };
}

export interface V3TestRuntimeHandle {
  runtime: UdbAppRuntime;
  settings: any;
  saveSettings: ReturnType<typeof vi.fn>;
  setChatId: (nextChatId: string) => void;
  emitHostEvent: (eventName: string, ...args: unknown[]) => void;
  extensionSettings: Record<string, unknown>;
  dispose: () => Promise<void>;
}

export async function createV3TestRuntime(options: V3TestRuntimeOptions = {}): Promise<V3TestRuntimeHandle> {
  const bindBridge = options.uiBridge?.bindUiBridge ?? bindUiBridge;
  const unbindBridge = options.uiBridge?.unbindUiBridge ?? unbindUiBridge;

  if (activeRuntime) {
    unbindBridge();
    unbindUiBridge();
    try {
      await activeRuntime.dispose();
    } catch {
      // Ignore teardown errors from previous test.
    }
    activeRuntime = null;
  }

  const settings = (options.settings ?? createV3Settings()) as Record<string, unknown>;
  let currentChatId = options.chatId ?? 'chat-v3';
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>();

  const saveSettings = vi.fn(() => ({ saved: true, storageType: 'memory' }));
  const initialSnapshot = buildInitialVnextSnapshot(settings);
  const extensionSettings: Record<string, unknown> = {
    [VNEXT_SETTINGS_NAMESPACE]: initialSnapshot,
  };

  const eventSource = {
    on(event: string, fn: (...args: unknown[]) => void) {
      let set = listeners.get(event);
      if (!set) {
        set = new Set();
        listeners.set(event, set);
      }
      set.add(fn);
    },
    removeListener(event: string, fn: (...args: unknown[]) => void) {
      listeners.get(event)?.delete(fn);
    },
    emit(event: string, ...args: unknown[]) {
      const set = listeners.get(event);
      if (!set) return;
      for (const fn of [...set]) {
        fn(...args);
      }
    },
  };

  const hostWindow: Record<string, unknown> = {
    SillyTavern: {
      getContext: () => ({
        chat: [],
        get chatId() {
          return currentChatId;
        },
        extensionSettings,
        eventSource,
        eventTypes: {
          CHAT_CHANGED: 'chat_id_changed',
          CHAT_DELETED: 'chat_deleted',
          GROUP_CHAT_DELETED: 'group_chat_deleted',
          CHAT_COMPLETION_SETTINGS_READY: 'chat_completion_settings_ready',
          GENERATION_STARTED: 'generation_started',
          GENERATION_AFTER_COMMANDS: 'generation_after_commands',
          GENERATION_ENDED: 'generation_ended',
          GENERATION_STOPPED: 'generation_stopped',
          MESSAGE_SENT: 'message_sent',
          MESSAGE_DELETED: 'message_deleted',
          MESSAGE_SWIPED: 'message_swiped',
          MESSAGE_EDITED: 'message_edited',
          MAIN_API_CHANGED: 'apiChanged',
          GENERATE_AFTER_DATA: 'gad',
        },
        saveSettingsDebounced: () => {
          const next = extensionSettings[VNEXT_SETTINGS_NAMESPACE] as SettingsSnapshot | undefined;
          if (next && next.profile) {
            syncSectionsToMutableSettings(settings, next);
          }
          saveSettings();
        },
        saveChat: async () => {},
        ...(options.hostContext ?? {}),
      }),
    },
  };

  const runtime = createUdbApp({
    getWindow: () => hostWindow,
    createSqliteEngine: createMemorySqliteEngine,
    mountGlobalApi: false,
    overrides: options.overrides,
  });

  await runtime.start();

  // Seed tableData into session/catalog when provided (for visualizer tests, etc.).
  if (options.tableData && typeof options.tableData === 'object') {
    const seededCatalog = deepCloneValue(options.tableData) as TableCatalog;
    const origGetCatalog = runtime.services.table.getCatalog.bind(runtime.services.table);
    runtime.services.table.getCatalog = () => seededCatalog ?? origGetCatalog();
    runtime.services.visualizer.getCatalog = () => seededCatalog ?? origGetCatalog();
    const origLoadSession = runtime.services.table.loadChatSession.bind(runtime.services.table);
    runtime.services.table.loadChatSession = async (chatId?: string) => {
      const base = await origLoadSession(chatId);
      return { ...base, catalog: seededCatalog };
    };
  }

  bindBridge(runtime);
  activeRuntime = runtime;

  return {
    runtime,
    settings,
    saveSettings,
    extensionSettings,
    setChatId(nextChatId: string) {
      currentChatId = nextChatId;
      eventSource.emit('chat_id_changed', nextChatId);
    },
    emitHostEvent(eventName: string, ...args: unknown[]) {
      eventSource.emit(eventName, ...args);
    },
    async dispose() {
      unbindBridge();
      if (activeRuntime === runtime) {
        activeRuntime = null;
      }
      await runtime.dispose();
    },
  };
}

export async function disposeV3TestRuntime(): Promise<void> {
  unbindUiBridge();
  if (activeRuntime) {
    const current = activeRuntime;
    activeRuntime = null;
    await current.dispose();
  }
}

export interface V3MountOptions {
  settings?: any;
  uiState?: Record<string, unknown>;
  /** 当前聊天的表格数据（数据库编辑器载入用）；缺省为空。 */
  tableData?: any;
  chatId?: string;
  overrides?: Partial<UdbAppServices>;
  hostContext?: Record<string, unknown>;
  onRuntimeReady?: (runtime: UdbAppRuntime) => void | Promise<void>;
}

export async function mountV3(options: V3MountOptions = {}) {
  vi.resetModules();
  document.body.innerHTML = '';
  document.head.innerHTML = '';
  localStorage.setItem(STORAGE_KEY, JSON.stringify({
    uiMode: { mode: 'advanced' },
    router: { activePageId: 'dashboard' },
    ...(options.uiState || {}),
  }));

  // Import ui-bridge AFTER `vi.resetModules()` so `mount.ts` and the test runtime
  // share the exact same `runtime-context.ts` module instance.
  const freshBridge = await import('../../src/ui-bridge');

  const runtimeHandle = await createV3TestRuntime({
    settings: options.settings,
    tableData: options.tableData,
    chatId: options.chatId,
    overrides: options.overrides,
    hostContext: options.hostContext,
    uiBridge: freshBridge,
  });

  if (options.onRuntimeReady) {
    await options.onRuntimeReady(runtimeHandle.runtime);
  }

  const mount = await import('../../src/presentation-v2/bootstrap/mount');
  const errors: string[] = [];
  await mount.openAcuV2App();
  const app = mount.__getAcuV2AppForTests()!;
  app.config.errorHandler = (err: unknown, _inst: unknown, info: string) => {
    errors.push(`${info}: ${err instanceof Error ? err.stack || err.message : String(err)}`);
  };
  await flush();
  const { useRouterStore } = await import('../../src/presentation-v2/stores/router-store');
  const { getAcuV2PiniaForBridge } = mount;
  const router = useRouterStore(getAcuV2PiniaForBridge()!);

  // Wrap reset so callers using `mount.__resetAcuV2MountForTests()` also unbind the vnext bridge.
  const origReset = mount.__resetAcuV2MountForTests.bind(mount);
  const patchedMount = Object.assign({}, mount, {
    __resetAcuV2MountForTests: () => {
      origReset();
      freshBridge.unbindUiBridge();
    },
  });

  return {
    mount: patchedMount,
    runtime: runtimeHandle.runtime,
    settings: runtimeHandle.settings,
    saveSettings: runtimeHandle.saveSettings,
    setChatId: runtimeHandle.setChatId,
    emitHostEvent: runtimeHandle.emitHostEvent,
    disposeRuntime: runtimeHandle.dispose,
    errors,
    router,
  };
}

export async function flush(rounds = 4): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await nextTick();
    await new Promise(resolve => setTimeout(resolve, 0));
  }
}

export function byText<T extends Element = HTMLElement>(selector: string, text: string, root: ParentNode = document): T | null {
  return (Array.from(root.querySelectorAll<T>(selector)).find(el => el.textContent?.includes(text)) ?? null) as T | null;
}
