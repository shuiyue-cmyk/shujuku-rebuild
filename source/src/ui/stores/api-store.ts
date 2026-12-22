/**
 * API configuration view: preset CRUD, active/default/table preset selection,
 * per-table preset overrides, client-header spoofing presets, model discovery,
 * connection testing and the API call log viewer. Settings writes are routed
 * through the runtime bridge; the settings mirror is re-synced afterwards.
 */

import { defineStore } from 'pinia';
import { computed, ref } from 'vue';
import type {
  ApiCallLogEntry,
  ApiConfig,
  ApiConnectionTestResult,
  ApiPreset,
  ClientHeaderPresetId,
  ClientHeaderPresetSelection,
  FetchModelsResult,
} from '../../core/types';
import {
  CLIENT_HEADER_PRESETS,
  matchClientHeaderPreset,
  normalizePresetList,
  resolveDisplayedActivePresetName,
  selectClientHeaderPreset,
} from '../../services/ai';
import {
  getUiRuntimeBridge,
  type ApiPresetMutationResult,
  type Awaitable,
  type SettingsWriteResult,
  type UiRuntimeBridge,
} from './runtime-bridge';
import { useSettingsStore } from './settings-store';

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function failedSettings(message: string): SettingsWriteResult {
  return { ok: false, code: 'unknown', changed: [], message, postCommitWarnings: [] };
}

function failedMutation(code: ApiPresetMutationResult['code'], message: string): ApiPresetMutationResult {
  return { ok: false, code, message };
}

function cloneValue<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

export const useApiStore = defineStore('ub-api', () => {
  const settingsStore = useSettingsStore();

  const busyingAction = ref<string | null>(null);
  const models = ref<string[]>([]);
  const loadingModels = ref(false);
  const modelsError = ref<string | null>(null);
  const testingConnection = ref(false);
  const connectionResult = ref<ApiConnectionTestResult | null>(null);
  const callLogs = ref<ApiCallLogEntry[]>([]);

  const settings = computed(() => settingsStore.settings);
  const presets = computed<ApiPreset[]>(() => normalizePresetList(settings.value.apiPresets));
  const defaultPresetName = computed(() => settings.value.defaultApiPresetName ?? '');
  const activePresetName = computed(() =>
    resolveDisplayedActivePresetName(settings.value, settingsStore.chatKey),
  );
  const activePreset = computed(
    () => presets.value.find((preset) => preset.name === activePresetName.value) ?? null,
  );
  const currentApiConfig = computed<ApiConfig>(() => settings.value.apiConfig);
  const tablePresetName = computed(() => settings.value.tableApiPreset ?? '');
  const tablePresetOverrides = computed<Record<string, string>>(
    () => settings.value.tableApiPresetOverridesByName ?? {},
  );
  const clientHeaderPresets = CLIENT_HEADER_PRESETS;
  const clientHeaderPreset = computed<ClientHeaderPresetId | ''>(() =>
    matchClientHeaderPreset(settings.value.apiConfig?.requestHeaders ?? ''),
  );
  const modelOptions = computed(() => models.value);
  const apiCallLogs = computed(() => callLogs.value);

  let unsubscribeCallLogs: (() => void) | null = null;

  function ensureCallLogSubscription(bridge: UiRuntimeBridge): void {
    if (unsubscribeCallLogs) return;
    unsubscribeCallLogs = bridge.api.subscribeApiCallLogs(() => {
      const current = getUiRuntimeBridge();
      if (current) callLogs.value = current.api.listApiCallLogs();
    });
  }

  function refreshCallLogs(): void {
    const bridge = getUiRuntimeBridge();
    if (!bridge) {
      callLogs.value = [];
      return;
    }
    ensureCallLogSubscription(bridge);
    callLogs.value = bridge.api.listApiCallLogs();
  }

  async function clearCallLogs(): Promise<void> {
    const bridge = getUiRuntimeBridge();
    if (!bridge) return;
    await bridge.api.clearApiCallLogs();
    refreshCallLogs();
  }

  async function runPresetMutation(
    action: string,
    run: (bridge: UiRuntimeBridge) => Awaitable<ApiPresetMutationResult>,
  ): Promise<ApiPresetMutationResult> {
    const bridge = getUiRuntimeBridge();
    if (!bridge) return failedMutation('unknown', '运行环境尚未就绪。');
    busyingAction.value = action;
    try {
      const result = await run(bridge);
      settingsStore.syncFromRuntime();
      return result;
    } catch (error) {
      settingsStore.syncFromRuntime();
      return failedMutation('unknown', errorMessage(error));
    } finally {
      busyingAction.value = null;
    }
  }

  async function runSettingsMutation(
    action: string,
    run: (bridge: UiRuntimeBridge) => Awaitable<SettingsWriteResult>,
  ): Promise<SettingsWriteResult> {
    const bridge = getUiRuntimeBridge();
    if (!bridge) return failedSettings('运行环境尚未就绪。');
    busyingAction.value = action;
    try {
      const result = await run(bridge);
      settingsStore.syncFromRuntime();
      return result;
    } catch (error) {
      settingsStore.syncFromRuntime();
      return failedSettings(errorMessage(error));
    } finally {
      busyingAction.value = null;
    }
  }

  function selectPresetForChat(name: string): Promise<ApiPresetMutationResult> {
    return runPresetMutation('select', (bridge) => bridge.api.selectApiPresetForChat(name));
  }

  function setDefaultPreset(name: string): Promise<ApiPresetMutationResult> {
    return runPresetMutation('default', (bridge) => bridge.api.setDefaultApiPreset(name));
  }

  function savePreset(preset: ApiPreset, originalName = ''): Promise<ApiPresetMutationResult> {
    return runPresetMutation('save', (bridge) =>
      bridge.api.saveApiPreset(cloneValue(preset), originalName),
    );
  }

  function deletePreset(name: string): Promise<ApiPresetMutationResult> {
    return runPresetMutation('delete', (bridge) => bridge.api.deleteApiPreset(name));
  }

  function renamePreset(oldName: string, newName: string): Promise<ApiPresetMutationResult> {
    const trimmed = newName.trim();
    if (!trimmed) return Promise.resolve(failedMutation('invalid_input', '预设名称不能为空。'));
    const source = presets.value.find((preset) => preset.name === oldName);
    if (!source) {
      return Promise.resolve(failedMutation('not_found', `预设「${oldName}」不存在。`));
    }
    return savePreset({ ...source, name: trimmed }, oldName);
  }

  function nextDuplicateName(baseName: string): string {
    const taken = new Set(presets.value.map((preset) => preset.name));
    let candidate = `${baseName} 副本`;
    for (let index = 2; taken.has(candidate); index += 1) {
      candidate = `${baseName} 副本 ${index}`;
    }
    return candidate;
  }

  function duplicatePreset(sourceName: string, newName?: string): Promise<ApiPresetMutationResult> {
    const source = presets.value.find((preset) => preset.name === sourceName);
    if (!source) {
      return Promise.resolve(failedMutation('not_found', `预设「${sourceName}」不存在。`));
    }
    const targetName = newName?.trim() || nextDuplicateName(sourceName);
    return savePreset({ ...cloneValue(source), name: targetName });
  }

  function setTablePreset(presetName: string): Promise<SettingsWriteResult> {
    return runSettingsMutation('table-preset', (bridge) => bridge.api.setTableApiPreset(presetName));
  }

  function setTablePresetOverride(tableName: string, presetName: string): Promise<SettingsWriteResult> {
    return runSettingsMutation('table-override', (bridge) =>
      bridge.api.setTableApiPresetOverride(tableName, presetName),
    );
  }

  /** Applies a client-header spoofing preset to the current config or a named preset. */
  async function setClientHeaderPreset(
    selection: ClientHeaderPresetSelection,
    options?: { presetName?: string },
  ): Promise<boolean> {
    if (options?.presetName) {
      const target = presets.value.find((preset) => preset.name === options.presetName);
      if (!target) return false;
      const nextConfig = {
        ...target.apiConfig,
        requestHeaders: selectClientHeaderPreset(target.apiConfig.requestHeaders ?? '', selection),
      };
      const result = await savePreset({ ...target, apiConfig: nextConfig }, target.name);
      return result.ok;
    }
    const nextConfig: ApiConfig = {
      ...settings.value.apiConfig,
      requestHeaders: selectClientHeaderPreset(settings.value.apiConfig?.requestHeaders ?? '', selection),
    };
    const result = settingsStore.patch({ apiConfig: nextConfig });
    return result.ok;
  }

  async function loadModels(apiConfig?: ApiConfig): Promise<FetchModelsResult> {
    const bridge = getUiRuntimeBridge();
    if (!bridge) {
      const result: FetchModelsResult = { success: false, error: '运行环境尚未就绪。' };
      modelsError.value = result.error ?? null;
      return result;
    }
    const target = apiConfig ?? settings.value.apiConfig;
    loadingModels.value = true;
    modelsError.value = null;
    try {
      const result = await bridge.api.fetchModels(target);
      if (result.success && result.models) {
        models.value = [...result.models];
      } else {
        modelsError.value = result.error || '获取模型列表失败。';
      }
      return result;
    } catch (error) {
      const message = errorMessage(error);
      modelsError.value = message;
      return { success: false, error: message };
    } finally {
      loadingModels.value = false;
    }
  }

  async function testConnection(
    apiConfig?: ApiConfig,
    options?: { presetName?: string },
  ): Promise<ApiConnectionTestResult> {
    const bridge = getUiRuntimeBridge();
    if (!bridge) {
      const result: ApiConnectionTestResult = { ok: false, elapsedMs: 0, error: '运行环境尚未就绪。' };
      connectionResult.value = result;
      return result;
    }
    const preset = options?.presetName
      ? presets.value.find((item) => item.name === options.presetName)
      : null;
    const target = preset ? preset.apiConfig : (apiConfig ?? settings.value.apiConfig);
    testingConnection.value = true;
    connectionResult.value = null;
    try {
      const result = await bridge.api.testConnection(target);
      connectionResult.value = result;
      return result;
    } catch (error) {
      const result: ApiConnectionTestResult = { ok: false, elapsedMs: 0, error: errorMessage(error) };
      connectionResult.value = result;
      return result;
    } finally {
      testingConnection.value = false;
    }
  }

  function refresh(): void {
    settingsStore.syncFromRuntime();
    refreshCallLogs();
  }

  return {
    busyingAction,
    models,
    loadingModels,
    modelsError,
    testingConnection,
    connectionResult,
    callLogs,
    presets,
    defaultPresetName,
    activePresetName,
    activePreset,
    currentApiConfig,
    tablePresetName,
    tablePresetOverrides,
    clientHeaderPresets,
    clientHeaderPreset,
    modelOptions,
    apiCallLogs,
    selectPresetForChat,
    setDefaultPreset,
    savePreset,
    deletePreset,
    renamePreset,
    duplicatePreset,
    setTablePreset,
    setTablePresetOverride,
    setClientHeaderPreset,
    loadModels,
    testConnection,
    refreshCallLogs,
    clearCallLogs,
    refresh,
  };
});
