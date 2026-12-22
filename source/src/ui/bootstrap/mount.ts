/**
 * UI bootstrap: Pinia + runtime bridge + host-document Vue mount + menu entry +
 * `AutoCardUpdaterV2API`. The Vue app is created lazily on the first shell
 * open so SFC styles and Vue runtime stay off the host page until requested.
 */
import { createPinia, setActivePinia, type Pinia } from 'pinia';
import { watch, type App as VueApp } from 'vue';
import {
  APP_ROOT_ID,
  GLOBAL_V2_API_NAME,
  readBuildVersion,
} from '../../core/constants';
import { isHostContextReady } from '../../core/host';
import {
  createDefaultAgentWorldbookControl,
  createDefaultFlightModeSettings,
  createDefaultPlotSettings,
  createDefaultSettings,
  createDefaultSupportAssistantSettings,
  createDefaultWorldbookConfig,
} from '../../core/defaults';
import type {
  AgentWorldbookScope,
  ApiCallLogEntry,
  ApiConfig,
  ApiConnectionTestResult,
  FeatureGateKey,
  ProfileMetadata,
  TableCellValue,
  TableDatabase,
  TableRow,
  TableSqlBindValue,
  UiToastPayload,
  UnbirthSettings,
  WorldbookEntry,
} from '../../core/types';
import type {
  ContinuationRunRequest,
  ContinuationRunResult,
  ContinuationSessionState,
} from '../../core/types/continuation';
import type {
  ContentOptimizationResult,
  VectorSearchQuery,
  VectorSearchResult,
} from '../../core/types/vector';
import {
  clearLogEntries,
  exportLogsText,
  getRecentLogs,
  startDebugCapture,
  stopDebugCapture,
  subscribeLogs,
} from '../../core/utils/logger';
import { logWarn } from '../../core/utils/logger';
import type { RuntimeHandle, UnbirthRuntime } from '../../services/runtime';
import * as aiPresets from '../../services/ai/api-presets';
import { apiCallLogger } from '../../services/ai/call-logger';
import { AiClient } from '../../services/ai/ai-client';
import { deleteRow as deleteTableRowCrud, insertRow as insertTableRowCrud } from '../../services/table/table-crud';
import { createGatewayWorldbookStore, resolveInjectionTarget } from '../../services/worldbook/pipeline';
import { deleteAllGeneratedEntries } from '../../services/worldbook/cleaner';
import { resolveIsolationPrefix } from '../../services/worldbook/injection-engine';
import { TemplatePresetService } from '../../services/template/preset-service';
import {
  registerUiRuntimeBridge,
  type ApiPresetMutationResult,
  type SettingsWriteResult,
  type UiActionResult,
  type UiRuntimeBridge,
  type UiRuntimeEvent,
  type WorldbookSyncSummary,
} from '../stores';
import {
  installHostToastRenderer,
  registerPanelToastHandler,
  setToastMuteProvider,
  showToast,
} from './toast-bus';
import { useAppStore } from '../stores/app-store';
import { useSettingsStore } from '../stores/settings-store';
import { useTableStore } from '../stores/table-store';
import { AppShell } from '../shell';
import { getHostDocument, getHostSource, getHostWindow } from './host-document';
import { createHostDocumentApp } from './host-renderer';
import { registerMenuButton, resetMenuButtonForTests } from './menu-button';
import { setBuildBadgeVisible } from './build-badge';
import {
  BUILTIN_THEMES,
  applyAppearance,
  applyHostStyleSkin,
  applyTheme,
  hostStyleSkinFor,
  resolveEffectiveTheme,
  resolveThemeById,
  systemPrefersDark,
  watchSystemColorScheme,
} from './theme-engine';
import type { UiPageId } from '../../core/types/ui';
import { UI_PAGE_IDS } from '../../core/types/ui';

export interface UiHandle {
  pinia: Pinia;
  root: HTMLElement | null;
  open(): Promise<boolean>;
  close(): void;
  toggle(): Promise<boolean>;
  navigate(pageId: UiPageId): boolean;
  openVisualizer(): Promise<boolean>;
  closeVisualizer(): void;
  isMounted(): boolean;
  unmount(): void;
  destroy(): void;
}

export interface MountStateSnapshot {
  mounted: boolean;
  isOpen: boolean;
  activePage: UiPageId | null;
  visualizerOpen: boolean;
  layoutMode: 'drawer' | 'modal';
  hostReady: boolean;
  version: string;
}

let activeHandle: UiHandle | null = null;
let piniaInstance: Pinia | null = null;
let hostRoot: HTMLElement | null = null;
let vueApp: VueApp | null = null;
let appStoreRef: ReturnType<typeof useAppStore> | null = null;
let runtimeRef: UnbirthRuntime | null = null;
let bridgeRef: UiRuntimeBridge | null = null;
let disposers: Array<() => void> = [];
let previousWindowV2Api: unknown;
let previousGlobalV2Api: unknown;
let apiInstalledOnWindow: Record<string, unknown> | null = null;
let apiInstalledOnGlobal: Record<string, unknown> | null = null;
let mountedApp = false;

function errorMessage(error: unknown): string {
  return error instanceof Error && error.message ? error.message : String(error ?? '未知错误');
}

function cloneValue<T>(value: T): T {
  if (value === undefined) return value;
  try {
    return JSON.parse(JSON.stringify(value)) as T;
  } catch {
    return value;
  }
}

function isUnbirthRuntime(value: unknown): value is UnbirthRuntime {
  if (!value || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  return typeof record.getState === 'function' && typeof record.getSettings === 'function';
}

function computeFeatureGates(settings: UnbirthSettings): Record<FeatureGateKey, boolean> {
  const decisionRecall = settings.decisionRecallSettings ?? settings.decisionRecallConfig;
  const recallStandalone = decisionRecall?.enabled === true && decisionRecall?.mode === 'standalone';
  return {
    'content-replace': settings.contentOptimizationSettings?.enabled === true,
    'token-savings': settings.tokenSavings?.enabled === true,
    plot: settings.plotSettings?.enabled !== false,
    continuation: settings.continuationPageEnabled !== false,
    'vector-index': (settings.vectorMemoryConfig ?? settings.vectorConfig)?.enabled === true,
    'decision-recall': decisionRecall?.enabled === true,
    'plot-paused': recallStandalone,
  };
}

function createUiRuntimeBridge(runtime: UnbirthRuntime): UiRuntimeBridge {
  const readScope = () => {
    const scope = runtime.getChatScope();
    return { chatId: scope.chatId || '', isolationKey: scope.isolationKey || '' };
  };

  let selectedWorldbookTarget = '';
  const templatePresets = new TemplatePresetService();
  const aiClient = new AiClient({
    getSettings: () => runtime.getSettings() as unknown as aiPresets.ApiPresetSettingsSource,
  });
  const sessionListeners = new Set<(state: ContinuationSessionState) => void>();

  const currentDatabase = (): TableDatabase | null => runtime.getState().currentDb ?? runtime.getCurrentDb();

  const tableBridge: UiRuntimeBridge['table'] = {
    getCurrentDatabase: async () => {
      const existing = currentDatabase();
      if (existing) return existing;
      try {
        return await runtime.refreshDatabase();
      } catch {
        return null;
      }
    },
    getUpdateStatus: () => {
      const state = runtime.getState();
      return {
        running: state.updateProgress.running,
        action: state.updateProgress.action ?? '',
        message: state.updateProgress.message ?? '',
        progress: state.updateProgress.progress,
      };
    },
    subscribeUpdateProgress: (listener) => {
      try {
        return runtime.store.on('state-changed', ({ state }) => {
          listener({
            running: state.updateProgress.running,
            action: state.updateProgress.action ?? '',
            message: state.updateProgress.message ?? '',
            progress: state.updateProgress.progress,
          });
        });
      } catch {
        return () => undefined;
      }
    },
    runManualTableUpdate: async () => {
      try {
        const ok = await runtime.runManualUpdate();
        return ok
          ? { ok: true, changedSheetKeys: [], filledSheetKeys: [], targetMessageIndex: -1, aiFloor: 0 }
          : { ok: false, error: '手动填表未执行或失败。', errorCategory: 'precondition' };
      } catch (error) {
        return { ok: false, error: errorMessage(error), errorCategory: 'infrastructure' };
      }
    },
    runAutoTableUpdate: async () => {
      try {
        const ok = await runtime.runManualUpdate();
        return ok
          ? { ok: true, changedSheetKeys: [], filledSheetKeys: [], targetMessageIndex: -1, aiFloor: 0 }
          : { ok: false, error: '自动填表未执行或失败。', errorCategory: 'precondition' };
      } catch (error) {
        return { ok: false, error: errorMessage(error), errorCategory: 'infrastructure' };
      }
    },
    runBatchTableUpdate: async () => {
      try {
        const ok = await runtime.runManualUpdate();
        return ok
          ? { ok: true, changedSheetKeys: [], filledSheetKeys: [], targetMessageIndex: -1, aiFloor: 0 }
          : { ok: false, error: '批量填表未执行或失败。', errorCategory: 'precondition' };
      } catch (error) {
        return { ok: false, error: errorMessage(error), errorCategory: 'infrastructure' };
      }
    },
    stopTableUpdate: () => {
      try {
        runtime.stopAll();
      } catch (error) {
        logWarn('[UbBridge] 停止填表失败:', error);
      }
    },
    updateTableCell: async (sheetKey: string, rowId: string, columnKey: string, value: TableCellValue) => {
      try {
        const database = currentDatabase();
        if (!database) return { ok: false, error: '当前没有可编辑的数据库。' };
        const next = updateCellInDatabase(database, sheetKey, rowId, columnKey, value);
        runtime.setCurrentDb(next);
        return { ok: true, rowId };
      } catch (error) {
        return { ok: false, error: errorMessage(error) };
      }
    },
    addTableRow: async (sheetKey: string, cells?: TableRow) => {
      try {
        const database = currentDatabase();
        if (!database) return { ok: false, error: '当前没有可编辑的数据库。' };
        const next = insertTableRowCrud(database, sheetKey, cells ?? {});
        runtime.setCurrentDb(next);
        const sheet = (next as Record<string, unknown>)[sheetKey] as { content?: unknown[][] } | undefined;
        const lastRow = sheet?.content?.[sheet.content.length - 1];
        return { ok: true, rowId: Array.isArray(lastRow) ? String(lastRow[0] ?? '') : undefined };
      } catch (error) {
        return { ok: false, error: errorMessage(error) };
      }
    },
    deleteTableRow: async (sheetKey: string, rowId: string) => {
      try {
        const database = currentDatabase();
        if (!database) return { ok: false, error: '当前没有可编辑的数据库。' };
        const next = deleteTableRowCrud(database, sheetKey, rowId);
        runtime.setCurrentDb(next);
        return { ok: true, rowId };
      } catch (error) {
        return { ok: false, error: errorMessage(error) };
      }
    },
    executeSql: async (sql: string, params?: readonly TableSqlBindValue[], options?: { strictDml?: boolean }) => {
      try {
        const raw = await runtime.runSql(
          sql,
          params ? [...params] : undefined,
          options?.strictDml === undefined ? undefined : { strictDml: options.strictDml === true },
        ) as unknown as {
          success: boolean;
          error?: string;
          type?: string;
          columns?: string[];
          values?: unknown[][];
        };
        if (raw.success !== true) {
          return { ok: false, kind: 'query', error: raw.error || 'SQL 执行失败。' };
        }
        if (raw.type === 'query') {
          return {
            ok: true,
            kind: 'query',
            query: {
              columns: raw.columns ?? [],
              values: (raw.values ?? []) as Array<Array<string | number | Uint8Array | null>>,
              rowCount: (raw.values ?? []).length,
            },
          };
        }
        return {
          ok: true,
          kind: 'mutation',
          mutation: { changes: 0, errors: [] },
        };
      } catch (error) {
        return { ok: false, kind: 'query', error: errorMessage(error) };
      }
    },
  };

  const settingsBridge: UiRuntimeBridge['settings'] = {
    getSettings: () => runtime.getSettings(),
    reloadSettings: () => runtime.reloadSettings(),
    saveSettings: () => runtime.saveSettings(),
    transactSettings: (fields, mutate) => runtime.transactSettings(fields, mutate),
    resetSettingsToDefaults: async () => {
      const current = runtime.getSettings();
      const defaults = createDefaultSettings() as unknown as Record<string, unknown>;
      // Resetting preferences must not switch the active data-isolation profile.
      defaults.dataIsolationCode = current.dataIsolationCode;
      defaults.dataIsolationEnabled = current.dataIsolationEnabled;
      if (Array.isArray(current.dataIsolationHistory)) {
        defaults.dataIsolationHistory = [...current.dataIsolationHistory];
      }
      return runtime.updateSettings(defaults, { source: 'reset-defaults' });
    },
    listProfiles: async (): Promise<ProfileMetadata[]> => {
      const settings = runtime.getSettings();
      const activeCode = settings.dataIsolationCode ?? '';
      const codes = Array.from(new Set(['', ...(settings.dataIsolationHistory ?? []), activeCode]));
      return codes.map((code) => ({
        code,
        slot: code ? encodeURIComponent(code) : '__default__',
        displayName: code || '默认配置',
        isDefault: code === '',
        active: code === activeCode,
      }));
    },
    switchProfile: async (code: string) => {
      try {
        const result = runtime.settings.switchProfile(code) as unknown as { ok?: boolean; error?: string };
        return {
          ok: result.ok === true,
          changed: result.ok ? ['dataIsolationCode', 'dataIsolationEnabled'] : [],
          message: result.error,
          postCommitWarnings: [],
        };
      } catch (error) {
        return { ok: false, code: 'unknown', changed: [], message: errorMessage(error), postCommitWarnings: [] };
      }
    },
    getIsolationKey: () => runtime.getChatScope().isolationKey,
    exportSettingsJson: () => runtime.settings.exportSettingsJson(),
    importSettingsJson: async (json: string) => {
      try {
        const result = runtime.settings.importSettingsJson(json);
        return {
          ok: result.ok === true,
          changed: result.ok ? ['*'] : [],
          message: result.error,
          postCommitWarnings: [],
        };
      } catch (error) {
        return { ok: false, code: 'unknown', changed: [], message: errorMessage(error), postCommitWarnings: [] };
      }
    },
  };

  const runtimeBridge: UiRuntimeBridge['runtime'] = {
    isHostReady: () => {
      try {
        return isHostContextReady();
      } catch {
        return false;
      }
    },
    getChatScope: () => {
      const scope = readScope();
      return { chatId: scope.chatId, chatKey: scope.chatId, isolationKey: scope.isolationKey };
    },
    getFeatureGates: () => computeFeatureGates(runtime.getSettings()),
    onRuntimeEvent: (listener) => {
      try {
        return runtime.onRuntimeEvent((event) => listener(event as UiRuntimeEvent));
      } catch {
        return () => undefined;
      }
    },
  };

  const runApiPresetWrite = (
    fields: string[],
    mutate: (source: aiPresets.ApiPresetSettingsSource, chatKey: string) => aiPresets.ApiPresetWriteResult,
  ): ApiPresetMutationResult => {
    const chatKey = readScope().chatId || 'unknown_chat';
    let outcome: aiPresets.ApiPresetWriteResult = { ok: false, code: 'invalid_input', changed: false, message: '预设写入失败。' };
    const result = runtime.transactSettings(fields, (draft) => {
      outcome = mutate(draft as unknown as aiPresets.ApiPresetSettingsSource, chatKey);
      if (!outcome.ok) throw new Error(outcome.message || '预设写入失败。');
    });
    if (!outcome.ok) {
      return {
        ok: false,
        code: outcome.code === 'not_found' ? 'not_found' : outcome.code === 'invalid_input' ? 'invalid_input' : 'unknown',
        changed: false,
        message: outcome.message,
      };
    }
    if (!result.ok) {
      return { ok: false, code: 'unknown', message: result.message };
    }
    return { ok: true, code: 'ok', changed: outcome.changed };
  };

  const apiBridge: UiRuntimeBridge['api'] = {
    saveApiPreset: (preset, originalName) => runApiPresetWrite(
      [
        'apiPresets', 'defaultApiPresetName', 'apiPresetBindingsByChat', 'apiMode', 'apiConfig',
        'tableApiPreset', 'plotApiPreset', 'contentOptimizationSettings', 'tokenSavings',
        'tableApiPresetOverridesByName', 'plotTaskApiPresetOverridesById',
      ],
      (source, chatKey) => aiPresets.saveApiPreset(source, preset, originalName, { chatKey }),
    ),
    deleteApiPreset: (name) => runApiPresetWrite(
      [
        'apiPresets', 'defaultApiPresetName', 'apiPresetBindingsByChat', 'apiMode', 'apiConfig',
        'tableApiPreset', 'plotApiPreset', 'contentOptimizationSettings', 'tokenSavings',
        'tableApiPresetOverridesByName', 'plotTaskApiPresetOverridesById',
      ],
      (source, chatKey) => aiPresets.deleteApiPreset(source, name, { chatKey }),
    ),
    setDefaultApiPreset: (name) => runApiPresetWrite(
      ['defaultApiPresetName'],
      (source) => aiPresets.setDefaultApiPreset(source, name),
    ),
    selectApiPresetForChat: (name) => runApiPresetWrite(
      ['apiPresetBindingsByChat', 'apiMode', 'apiConfig'],
      (source, chatKey) => aiPresets.setActivePresetForChat(source, name, chatKey),
    ),
    setTableApiPreset: async (presetName: string): Promise<SettingsWriteResult> => runtime.transactSettings(
      ['tableApiPreset'],
      (draft) => { draft.tableApiPreset = presetName; },
    ),
    setTableApiPresetOverride: async (tableName: string, presetName: string): Promise<SettingsWriteResult> => runtime.transactSettings(
      ['tableApiPresetOverridesByName'],
      (draft) => {
        const next = { ...(draft.tableApiPresetOverridesByName ?? {}) };
        if (presetName) next[tableName] = presetName;
        else delete next[tableName];
        draft.tableApiPresetOverridesByName = next;
      },
    ),
    fetchModels: async (): Promise<{ success: boolean; models?: string[]; error?: string }> => ({
      success: false,
      error: '当前版本请手动填写模型名。',
    }),
    testConnection: async (apiConfig: ApiConfig): Promise<ApiConnectionTestResult> => {
      try {
        return await aiClient.testConnection(apiConfig);
      } catch (error) {
        return { ok: false, elapsedMs: 0, error: errorMessage(error) };
      }
    },
    listApiCallLogs: (): ApiCallLogEntry[] => apiCallLogger.listEntries(),
    clearApiCallLogs: async () => { apiCallLogger.clearEntries(); },
    subscribeApiCallLogs: (listener) => apiCallLogger.subscribe(listener),
  };

  const worldbookBridge: UiRuntimeBridge['worldbook'] = {
    listWorldbooks: async () => {
      try {
        return await createGatewayWorldbookStore().listNames();
      } catch (error) {
        logWarn('[UbBridge] 读取世界书列表失败:', error);
        return [];
      }
    },
    listWorldbookEntries: async (bookName: string): Promise<WorldbookEntry[]> => {
      try {
        return await createGatewayWorldbookStore().readEntries(bookName);
      } catch (error) {
        logWarn('[UbBridge] 读取世界书条目失败:', error);
        return [];
      }
    },
    getSelectedTarget: () => {
      const target = runtime.getSettings().worldbookConfig?.injectionTarget ?? '';
      if (target && target !== 'character') return target;
      return selectedWorldbookTarget;
    },
    selectWorldbookTarget: async (target: string) => {
      const result = runtime.transactSettings(['worldbookConfig'], (draft) => {
        const base = createDefaultWorldbookConfig();
        const current = draft.worldbookConfig ?? base;
        draft.worldbookConfig = {
          ...base,
          ...current,
          source: target ? 'manual' : 'character',
          injectionTarget: target || 'character',
        };
      });
      if (result.ok) selectedWorldbookTarget = target;
      return result;
    },
    syncWorldbook: async (options?: { targetBook?: string }): Promise<WorldbookSyncSummary> => {
      if (options?.targetBook) {
        const targetResult = runtime.transactSettings(['worldbookConfig'], (draft) => {
          const base = createDefaultWorldbookConfig();
          draft.worldbookConfig = {
            ...base,
            ...(draft.worldbookConfig ?? {}),
            source: 'manual',
            injectionTarget: options.targetBook as string,
          };
        });
        if (!targetResult.ok) {
          return {
            status: 'failed',
            targetBook: options.targetBook,
            created: 0,
            updated: 0,
            deleted: 0,
            kept: 0,
            error: targetResult.message || '切换世界书目标失败。',
          };
        }
        selectedWorldbookTarget = options.targetBook;
      }
      try {
        const raw = (await runtime.syncWorldbookNow()) as Partial<Record<string, unknown>> | null;
        const status = typeof raw?.status === 'string' ? raw.status : 'failed';
        return {
          status: (status === 'no-target' || status === 'stale' || status === 'unchanged' || status === 'updated' || status === 'failed')
            ? status
            : 'failed',
          targetBook: typeof raw?.targetBook === 'string' ? raw.targetBook : (selectedWorldbookTarget || null),
          created: Number(raw?.created ?? 0) || 0,
          updated: Number(raw?.updated ?? 0) || 0,
          deleted: Number(raw?.deleted ?? 0) || 0,
          kept: Number(raw?.kept ?? 0) || 0,
          error: typeof raw?.error === 'string' ? raw.error : undefined,
        };
      } catch (error) {
        return { status: 'failed', targetBook: selectedWorldbookTarget || null, created: 0, updated: 0, deleted: 0, kept: 0, error: errorMessage(error) };
      }
    },
    cleanupManagedEntries: async (bookName?: string) => {
      try {
        const settings = runtime.getSettings();
        const store = createGatewayWorldbookStore();
        const resolved = bookName || await resolveInjectionTarget(store, {
          injectionTarget: settings.worldbookConfig?.injectionTarget,
          targetBook: selectedWorldbookTarget || undefined,
        });
        if (!resolved) {
          return { ok: false, removed: 0, reason: 'no-target', error: '未找到可清理的世界书目标。' };
        }
        const result = await deleteAllGeneratedEntries(resolved, {
          scope: {
            isolationPrefix: resolveIsolationPrefix({
              isolationCode: settings.dataIsolationCode,
              isolationEnabled: settings.dataIsolationEnabled,
            }),
            isolationEnabled: settings.dataIsolationEnabled,
            knownCustomEntryNames: settings.knownCustomEntryNames,
          },
        });
        return {
          ok: result.status === 'ok',
          removed: result.removed,
          reason: result.reason,
          error: result.status === 'failed' ? '清理托管世界书条目失败。' : undefined,
        };
      } catch (error) {
        return { ok: false, removed: 0, error: errorMessage(error) };
      }
    },
    setAgentWorldbookScope: async (scope: AgentWorldbookScope) => runtime.transactSettings(['plotSettings'], (draft) => {
      const base = createDefaultAgentWorldbookControl();
      const current = draft.plotSettings.agentWorldbookControl ?? base;
      draft.plotSettings = {
        ...draft.plotSettings,
        agentWorldbookControl: {
          ...base,
          ...current,
          worldbookScope: { source: scope.source, manualSelection: [...scope.manualSelection] },
        },
      };
    }),
  };

  const plotBridge: UiRuntimeBridge['plot'] = {
    getPlotSettings: () => runtime.getSettings().plotSettings,
    runPlot: async (): Promise<UiActionResult> => ({ ok: false, error: '剧情推进由聊天发送流程触发。' }),
    savePlotPreset: async (preset, originalName) => {
      const result = runtime.transactSettings(['plotSettings'], (draft) => {
        const plot = draft.plotSettings ?? createDefaultPlotSettings();
        const presets = Array.isArray(plot.promptPresets) ? [...plot.promptPresets] : [];
        const oldName = String(originalName ?? '').trim();
        const nextPreset = cloneValue(preset) as unknown as (typeof presets)[number];
        const index = presets.findIndex((item) => item.name === (oldName || nextPreset.name));
        if (index >= 0) presets.splice(index, 1, nextPreset);
        else presets.push(nextPreset);
        draft.plotSettings = {
          ...plot,
          promptPresets: presets,
          lastUsedPresetName: plot.lastUsedPresetName === oldName && oldName
            ? nextPreset.name
            : plot.lastUsedPresetName,
        };
      });
      return { ok: result.ok, error: result.message };
    },
    deletePlotPreset: async (name) => {
      const result = runtime.transactSettings(['plotSettings'], (draft) => {
        const plot = draft.plotSettings ?? createDefaultPlotSettings();
        const presets = (Array.isArray(plot.promptPresets) ? plot.promptPresets : []).filter((item) => item.name !== name);
        draft.plotSettings = {
          ...plot,
          promptPresets: presets,
          lastUsedPresetName: plot.lastUsedPresetName === name ? (presets[0]?.name ?? '') : plot.lastUsedPresetName,
        };
      });
      return { ok: result.ok, error: result.message };
    },
    switchPlotPreset: async (name) => {
      const settings = runtime.getSettings();
      const plot = settings.plotSettings ?? createDefaultPlotSettings();
      const exists = (plot.promptPresets ?? []).some((item) => item.name === name);
      if (!exists) return { ok: false, error: `剧情推进预设 "${name}" 不存在。` };
      const scope = readScope();
      const result = runtime.transactSettings(['plotSettings', 'plotPresetBindings'], (draft) => {
        draft.plotSettings = { ...draft.plotSettings, lastUsedPresetName: name };
        const bindings = { ...(draft.plotPresetBindings ?? {}) };
        bindings[scope.isolationKey || scope.chatId] = {
          presetName: name,
          source: 'ui',
          isExplicit: true,
          updatedAt: Date.now(),
        };
        draft.plotPresetBindings = bindings;
      });
      return { ok: result.ok, error: result.message };
    },
    setDefaultPlotPreset: async (name) => {
      const result = runtime.transactSettings(['plotSettings'], (draft) => {
        draft.plotSettings = { ...draft.plotSettings, lastUsedPresetName: name };
      });
      return { ok: result.ok, error: result.message };
    },
    startAutoLoop: async (): Promise<UiActionResult> => ({ ok: false, error: '自动循环控制器尚未启用。' }),
    stopAutoLoop: async (): Promise<UiActionResult> => ({ ok: true }),
    getAutoLoopState: async () => {
      const state = runtime.getState().autoLoopState;
      return {
        enabled: state.enabled === true,
        active: state.active === true,
        iteration: Number(state.currentIteration) || 0,
        deadlineAt: state.deadlineAt ?? null,
      };
    },
    setFlightMode: async (enabled: boolean) => {
      const result = runtime.transactSettings(['flightModeConfig'], (draft) => {
        const base = createDefaultFlightModeSettings();
        draft.flightModeConfig = { ...base, ...(draft.flightModeConfig ?? {}), enabled };
      });
      return result.ok
        ? { ok: true }
        : { ok: false, error: result.message || '切换飞行模式失败。' };
    },
  };

  const vectorBridge: UiRuntimeBridge['vector'] = {
    getStatus: async () => {
      const settings = runtime.getSettings();
      const config = settings.vectorMemoryConfig ?? settings.vectorConfig;
      return {
        status: 'unknown',
        enabled: config?.enabled === true,
        rowCount: 0,
      };
    },
    subscribeStatus: () => () => undefined,
    buildIndex: async (): Promise<UiActionResult> => ({ ok: false, error: '向量索引服务尚未接入当前运行环境。' }),
    clearCache: async (): Promise<UiActionResult> => ({ ok: false, error: '向量缓存服务尚未接入当前运行环境。' }),
    deleteIndex: async (): Promise<UiActionResult> => ({ ok: false, error: '向量索引服务尚未接入当前运行环境。' }),
    search: async (_query: VectorSearchQuery): Promise<VectorSearchResult> => ({
      hits: [],
      rerankStatus: 'not_configured',
    }),
  };

  const optimizationBridge: UiRuntimeBridge['optimization'] = {
    runContentOptimization: async (): Promise<ContentOptimizationResult> => ({
      success: false,
      error: '正文优化服务尚未接入当前运行环境。',
    }),
    stopChronicleAutoCompression: async () => undefined,
    runContentReplaceTest: async (): Promise<UiActionResult> => ({ ok: false, error: '正文替换测试服务尚未接入当前运行环境。' }),
  };

  const continuationBridge: UiRuntimeBridge['continuation'] = {
    getSessionState: async (): Promise<ContinuationSessionState> => {
      const settings = runtime.getSettings();
      const scope = readScope();
      return {
        enabled: settings.continuationPageEnabled !== false,
        chatIdentity: scope.chatId,
        taskId: null,
        status: null,
        stageNumber: null,
        completedTurns: 0,
        totalTurns: null,
        running: false,
        awaitingHost: false,
        stopReason: null,
        lastError: null,
        deadlineAt: null,
        updatedAt: null,
      };
    },
    subscribeSession: (listener) => {
      sessionListeners.add(listener);
      return () => { sessionListeners.delete(listener); };
    },
    run: async (request: ContinuationRunRequest): Promise<ContinuationRunResult> => ({
      ok: false,
      action: request.action,
      error: '智能续写服务尚未接入当前运行环境。',
    }),
    sendMessage: async (message: string): Promise<ContinuationRunResult> => ({
      ok: false,
      action: 'send_message',
      error: message.trim() ? '智能续写服务尚未接入当前运行环境。' : '请输入续写指令。',
    }),
    stop: async (): Promise<UiActionResult> => ({ ok: true }),
    setEnabled: async (enabled: boolean) => runtime.transactSettings(['continuationPageEnabled'], (draft) => {
      draft.continuationPageEnabled = enabled;
    }),
  };

  const templateBridge: UiRuntimeBridge['template'] = {
    getCurrentTemplate: async () => runtime.getState().activeTemplate ?? null,
    listTemplatePresets: async () => {
      try {
        const current = runtime.getSettings().currentTemplatePresetName ?? '';
        return templatePresets.list().map((item) => ({
          name: item.name,
          isDefault: item.name === current || item.builtin === true,
          updatedAt: item.updatedAt,
        }));
      } catch (error) {
        logWarn('[UbBridge] 读取表格模板预设失败:', error);
        return [];
      }
    },
    saveTemplatePreset: async (name: string, template: TableDatabase): Promise<UiActionResult> => {
      try {
        return { ok: templatePresets.save(name, template) };
      } catch (error) {
        return { ok: false, error: errorMessage(error) };
      }
    },
    deleteTemplatePreset: async (name: string): Promise<UiActionResult> => {
      try {
        return { ok: templatePresets.delete(name) };
      } catch (error) {
        return { ok: false, error: errorMessage(error) };
      }
    },
    setDefaultTemplatePreset: async (name: string): Promise<UiActionResult> => {
      const result = runtime.transactSettings(['currentTemplatePresetName'], (draft) => {
        draft.currentTemplatePresetName = name;
      });
      return { ok: result.ok, error: result.message };
    },
    switchChatTemplate: async (name: string): Promise<SettingsWriteResult> => runtime.transactSettings(
      ['currentTemplatePresetName'],
      (draft) => { draft.currentTemplatePresetName = name; },
    ),
    exportTemplateText: async (name?: string): Promise<string> => {
      try {
        if (name) return templatePresets.exportPresetJson(name, { pretty: true }) ?? '';
        const template = runtime.getState().activeTemplate;
        return template ? templatePresets.exportTemplateJson(template, { pretty: true }) : '';
      } catch (error) {
        logWarn('[UbBridge] 导出表格模板失败:', error);
        return '';
      }
    },
    importTemplateText: async (text: string): Promise<UiActionResult> => {
      try {
        const result = templatePresets.importJson(text);
        return { ok: !result.error, error: result.error };
      } catch (error) {
        return { ok: false, error: errorMessage(error) };
      }
    },
    sendTemplateAssistantMessage: async () => ({
      ok: false,
      reply: '',
      error: '改表助手服务尚未接入当前运行环境。',
    }),
    commitTemplateAssistantDraft: async () => ({
      ok: false,
      error: '改表助手服务尚未接入当前运行环境。',
    }),
  };

  const assistantBridge: UiRuntimeBridge['assistant'] = {
    getSupportState: async () => ({
      messages: [],
      busy: false,
      error: null,
    }),
    saveSupportSettings: async (settings) => runtime.transactSettings(['supportAssistantSettings'], (draft) => {
      draft.supportAssistantSettings = {
        ...createDefaultSupportAssistantSettings(),
        ...settings,
      };
    }),
    sendSupportMessage: async (question: string) => ({
      reply: question.trim() ? 'AI 客服服务尚未接入当前运行环境。' : '',
      matchedTopics: [],
      lookupRounds: 0,
      usedDiagnostics: false,
      apiLabel: '',
      model: '',
    }),
    testSupportConnection: async (): Promise<UiActionResult> => ({ ok: false, error: 'AI 客服服务尚未接入当前运行环境。' }),
    clearSupportConversation: async () => undefined,
    getSupportDiagnosticsPreview: async () => '',
  };

  const visualizerBridge: UiRuntimeBridge['visualizer'] = {
    getSourceRevision: async () => null,
    commit: async (options) => {
      try {
        runtime.setCurrentDb(cloneValue(options.data));
        return { ok: true };
      } catch (error) {
        return { ok: false, error: errorMessage(error) };
      }
    },
  };

  const logsBridge: UiRuntimeBridge['logs'] = {
    getRecent: (limit?: number) => getRecentLogs(limit ?? 200),
    clear: () => { clearLogEntries('ui'); },
    subscribe: (listener) => subscribeLogs(listener),
    exportText: () => exportLogsText(),
    startDebugCapture: () => { startDebugCapture(); },
    stopDebugCapture: () => { stopDebugCapture(); },
  };

  return {
    settings: settingsBridge,
    runtime: runtimeBridge,
    table: tableBridge,
    api: apiBridge,
    worldbook: worldbookBridge,
    plot: plotBridge,
    vector: vectorBridge,
    optimization: optimizationBridge,
    continuation: continuationBridge,
    template: templateBridge,
    assistant: assistantBridge,
    visualizer: visualizerBridge,
    logs: logsBridge,
  };
}

function updateCellInDatabase(
  database: TableDatabase,
  sheetKey: string,
  rowId: string,
  columnKey: string,
  value: TableCellValue,
): TableDatabase {
  const sheet = (database as Record<string, unknown>)[sheetKey] as { content?: unknown[][] } | undefined;
  const content = sheet?.content;
  if (!Array.isArray(content) || content.length === 0) throw new Error(`表格不存在：${sheetKey}`);
  const header = content[0] ?? [];
  let columnIndex = header.findIndex((name) => String(name ?? '').trim() === columnKey);
  if (columnIndex < 0 && /^\d+$/.test(columnKey)) columnIndex = Number(columnKey);
  if (columnIndex <= 0 || columnIndex >= header.length) throw new Error(`列不存在：${columnKey}`);
  const rowIndex = content.findIndex((row, index) => index > 0 && Array.isArray(row) && String(row[0] ?? '').trim() === rowId);
  if (rowIndex < 0) throw new Error(`行不存在：${rowId}`);
  const next = cloneValue(database);
  const nextSheet = (next as unknown as Record<string, unknown>)[sheetKey] as { content: unknown[][] };
  const row = nextSheet.content[rowIndex];
  while (row.length <= columnIndex) row.push(null);
  row[columnIndex] = value;
  return next;
}

function getAppStore(): ReturnType<typeof useAppStore> {
  if (!appStoreRef) {
    throw new Error('UnbirthDB UI has not been bootstrapped.');
  }
  return appStoreRef;
}
void getAppStore;

function syncThemeToHost(): void {
  if (!appStoreRef) return;
  try {
    const doc = getHostDocument();
    const win = getHostWindow();
    const active = resolveThemeById(appStoreRef.themeId, []) ?? BUILTIN_THEMES[1] ?? BUILTIN_THEMES[0];
    const effective = resolveEffectiveTheme(active, {
      uiStyle: appStoreRef.uiStyle,
      colorMode: 'system',
      systemPrefersDark: systemPrefersDark(win),
    });
    applyTheme(effective);
    applyHostStyleSkin(hostStyleSkinFor(effective));
    const scale = appStoreRef.uiScale;
    applyAppearance({
      value: scale,
      cssScale: scale === '125' ? '1.25' : scale === '110' ? '1.1' : '1',
    });
    const appRoot = doc.getElementById(APP_ROOT_ID);
    if (appRoot) appRoot.setAttribute('data-ub-color-scheme', effective.colorScheme);
  } catch (error) {
    logWarn('[UbMount] 同步主题失败:', error);
  }
}

function ensureRootElement(): HTMLElement {
  const doc = getHostDocument();
  if (hostRoot && hostRoot.isConnected && hostRoot.ownerDocument === doc) return hostRoot;
  let root = doc.getElementById('ub-vnext-root');
  if (!root) {
    root = doc.createElement('div');
    root.id = 'ub-vnext-root';
    root.className = 'ub-vnext-root';
    (doc.body || doc.documentElement).appendChild(root);
  }
  root.style.display = 'none';
  root.setAttribute('data-acu-host-source', getHostSource());
  const hostWin = getHostWindow() as Window & { innerWidth?: number };
  root.setAttribute('data-acu-host-width', String(hostWin.innerWidth ?? 0));
  root.setAttribute('data-tt-mobile-surface', 'fullscreen-window');
  hostRoot = root as HTMLElement;
  return hostRoot;
}

function ensureAppMounted(): void {
  if (vueApp || mountedApp) return;
  if (!piniaInstance || !appStoreRef) return;
  const doc = getHostDocument();
  const root = ensureRootElement();
  syncThemeToHost();
  const app = createHostDocumentApp(AppShell, { onClose: closeShell }, doc);
  app.use(piniaInstance);
  app.mount(root);
  vueApp = app;
  mountedApp = true;

  disposers.push(watch(
    () => [appStoreRef?.themeId, appStoreRef?.uiStyle, appStoreRef?.uiScale],
    () => syncThemeToHost(),
  ));
  try {
    disposers.push(watchSystemColorScheme(getHostWindow(), () => syncThemeToHost()));
  } catch {
    // System color scheme observation is optional.
  }
}

export function isShellMounted(): boolean {
  return mountedApp && !!vueApp;
}

export async function openShell(): Promise<boolean> {
  if (!activeHandle || !appStoreRef) return false;
  try {
    ensureAppMounted();
    appStoreRef.setOpen(true);
    const root = ensureRootElement();
    root.style.display = '';
    setBuildBadgeVisible(true);
    return true;
  } catch (error) {
    logWarn('[UbMount] 打开面板失败:', error);
    return false;
  }
}

export function closeShell(): void {
  if (appStoreRef) appStoreRef.setOpen(false);
  if (hostRoot) hostRoot.style.display = 'none';
  setBuildBadgeVisible(false);
}

export async function toggleShell(): Promise<boolean> {
  if (appStoreRef?.isOpen) {
    closeShell();
    return false;
  }
  return openShell();
}

export function navigateUi(pageId: UiPageId): boolean {
  if (!(UI_PAGE_IDS as readonly string[]).includes(pageId)) return false;
  if (!appStoreRef) return false;
  appStoreRef.setActivePage(pageId);
  if (!appStoreRef.isOpen) void openShell();
  return true;
}

export async function openVisualizer(): Promise<boolean> {
  if (!activeHandle || !appStoreRef) return false;
  try {
    const opened = await openShell();
    if (!opened) return false;
    appStoreRef.setVisualizerOpen(true);
    return true;
  } catch (error) {
    logWarn('[UbMount] 打开可视化编辑器失败:', error);
    return false;
  }
}

export function closeVisualizer(): void {
  if (appStoreRef) appStoreRef.setVisualizerOpen(false);
}

export function getUiPinia(): Pinia | null {
  return piniaInstance;
}

export function getUiStateSnapshot(): MountStateSnapshot {
  return {
    mounted: isShellMounted(),
    isOpen: appStoreRef?.isOpen ?? false,
    activePage: (appStoreRef?.activePage as UiPageId | undefined) ?? null,
    visualizerOpen: appStoreRef?.visualizerOpen ?? false,
    layoutMode: appStoreRef?.layoutMode ?? 'drawer',
    hostReady: appStoreRef?.hostReady ?? false,
    version: readBuildVersion() || 'unknown',
  };
}

export function getActiveUiHandle(): UiHandle | null {
  return activeHandle;
}

function installV2Api(handle: UiHandle): void {
  const hostWindow = getHostWindow() as unknown as Record<string, unknown>;
  const globalObject = globalThis as unknown as Record<string, unknown>;
  previousWindowV2Api = hostWindow[GLOBAL_V2_API_NAME];
  previousGlobalV2Api = globalObject[GLOBAL_V2_API_NAME];

  const methods: Record<string, unknown> = {
    open: () => handle.open(),
    openApp: () => handle.open(),
    openShell: () => handle.open(),
    close: () => handle.close(),
    closeShell: () => handle.close(),
    toggle: () => handle.toggle(),
    togglePanel: () => handle.toggle(),
    navigate: (page: unknown) => handle.navigate(String(page ?? '') as UiPageId),
    openVisualizer: () => handle.openVisualizer(),
    openSettings: () => handle.open(),
    closeVisualizer: () => handle.closeVisualizer(),
    refreshVisualizer: () => Promise.resolve(),
    getState: () => getUiStateSnapshot(),
    showToast: (payload: UiToastPayload) => {
      if (payload && typeof payload === 'object') showToast(payload);
    },
    destroy: () => handle.unmount(),
  };

  const mergeExisting = (existing: unknown): Record<string, unknown> =>
    existing && typeof existing === 'object' && !Array.isArray(existing)
      ? { ...(existing as Record<string, unknown>) }
      : {};

  const windowApi = { ...mergeExisting(previousWindowV2Api), ...methods };
  hostWindow[GLOBAL_V2_API_NAME] = windowApi;
  apiInstalledOnWindow = windowApi;
  if (globalObject !== hostWindow) {
    const globalApi = { ...mergeExisting(previousGlobalV2Api), ...methods };
    globalObject[GLOBAL_V2_API_NAME] = globalApi;
    apiInstalledOnGlobal = globalApi;
  }
}

function restoreKey(target: Record<string, unknown>, key: string, previous: unknown, installed: unknown): void {
  if (target[key] !== installed) return;
  if (previous === undefined) delete target[key];
  else target[key] = previous;
}

function uninstallV2Api(): void {
  const hostWindow = getHostWindow() as unknown as Record<string, unknown>;
  const globalObject = globalThis as unknown as Record<string, unknown>;
  if (apiInstalledOnWindow) restoreKey(hostWindow, GLOBAL_V2_API_NAME, previousWindowV2Api, apiInstalledOnWindow);
  if (apiInstalledOnGlobal) restoreKey(globalObject, GLOBAL_V2_API_NAME, previousGlobalV2Api, apiInstalledOnGlobal);
  apiInstalledOnWindow = null;
  apiInstalledOnGlobal = null;
}

export async function bootstrapUi(runtimeArg?: RuntimeHandle | UnbirthRuntime): Promise<UiHandle> {
  if (activeHandle) return activeHandle;
  const runtime = isUnbirthRuntime(runtimeArg) ? runtimeArg : null;
  if (!runtime) throw new Error('UnbirthRuntime 尚未初始化，无法启动 UI。');
  runtimeRef = runtime;

  const pinia = createPinia();
  setActivePinia(pinia);
  piniaInstance = pinia;

  const bridge = createUiRuntimeBridge(runtime);
  bridgeRef = bridge;
  registerUiRuntimeBridge(bridge);
  (globalThis as unknown as Record<string, unknown>).__UB_UI_BRIDGE__ = bridge;

  const appStore = useAppStore();
  appStoreRef = appStore;
  const settingsStore = useSettingsStore();

  setToastMuteProvider(() => {
    try {
      return runtime.getSettings().toastMuteEnabled === true;
    } catch {
      return false;
    }
  });
  registerPanelToastHandler((payload) => {
    if (!appStore.isOpen || !mountedApp) return false;
    showToast(payload);
    return true;
  });
  installHostToastRenderer();

  try {
    settingsStore.syncFromRuntime();
  } catch (error) {
    logWarn('[UbMount] 初始化设置镜像失败:', error);
  }

  disposers.push(runtime.onRuntimeEvent((event) => {
    try {
      if (event.type === 'settings-changed' || event.type === 'chat-changed' || event.type === 'chat-rebuild-settled') {
        settingsStore.syncFromRuntime();
      }
      if (event.type === 'chat-rebuild-settled' && mountedApp) {
        void useTableStore().refresh();
      }
    } catch (error) {
      logWarn('[UbMount] 处理运行时事件失败:', error);
    }
  }));

  try {
    runtime.setUiSurface({
      openSettings: () => openShell(),
      openVisualizer: () => openVisualizer(),
      togglePanel: () => toggleShell(),
    });
  } catch (error) {
    logWarn('[UbMount] 注册 UI surface 失败:', error);
  }

  const handle: UiHandle = {
    pinia,
    get root() {
      return hostRoot;
    },
    open: openShell,
    close: closeShell,
    toggle: toggleShell,
    navigate: navigateUi,
    openVisualizer,
    closeVisualizer,
    isMounted: isShellMounted,
    unmount: () => {
      if (activeHandle !== handle) return;
      for (const dispose of disposers.splice(0)) {
        try {
          dispose();
        } catch {
          // ignore cleanup errors
        }
      }
      disposeRuntimeBindings();
      activeHandle = null;
    },
    destroy: () => {
      handle.unmount();
    },
  };
  activeHandle = handle;

  registerMenuButton({ onOpen: () => { void openShell(); } });
  installV2Api(handle);
  return handle;
}

function disposeRuntimeBindings(): void {
  try {
    uninstallV2Api();
  } catch {
    // ignore
  }
  try {
    runtimeRef?.setUiSurface(null);
  } catch {
    // ignore
  }
  try {
    registerPanelToastHandler(null);
    setToastMuteProvider(() => false);
    registerUiRuntimeBridge(null);
    if ((globalThis as unknown as Record<string, unknown>).__UB_UI_BRIDGE__ === bridgeRef) {
      delete (globalThis as unknown as Record<string, unknown>).__UB_UI_BRIDGE__;
    }
  } catch {
    // ignore
  }
  try {
    vueApp?.unmount();
  } catch {
    // ignore
  }
  vueApp = null;
  mountedApp = false;
  try {
    hostRoot?.remove();
  } catch {
    // ignore
  }
  hostRoot = null;
  try {
    resetMenuButtonForTests();
  } catch {
    // ignore
  }
  setBuildBadgeVisible(false);
  appStoreRef = null;
  piniaInstance = null;
  runtimeRef = null;
  bridgeRef = null;
}

export function resetMountForTests(): void {
  if (activeHandle) {
    const handle = activeHandle;
    handle.unmount();
    activeHandle = null;
  }
  disposers = [];
  try {
    getHostDocument().getElementById('ub-vnext-root')?.remove();
  } catch {
    // ignore
  }
  hostRoot = null;
  vueApp = null;
  mountedApp = false;
  appStoreRef = null;
  piniaInstance = null;
  runtimeRef = null;
  bridgeRef = null;
  previousWindowV2Api = undefined;
  previousGlobalV2Api = undefined;
  apiInstalledOnWindow = null;
  apiInstalledOnGlobal = null;
  try {
    setActivePinia(undefined as unknown as Pinia);
  } catch {
    // ignore
  }
}

export const closeUiShell = closeShell;
export const openUiShell = openShell;
export const getAppStoreInstance = getAppStore;
