/**
 * Reactive mirror of the runtime `UnbirthSettings`. Every write goes through
 * the runtime bridge transaction so validation, persistence and rollback stay
 * in the service layer; on both success and failure the mirror is re-read.
 */

import { defineStore } from 'pinia';
import { ref } from 'vue';
import { createDefaultSettings } from '../../core/defaults';
import type { ProfileMetadata, UnbirthSettings } from '../../core/types';
import { logWarn } from '../../core/utils/logger';
import {
  getUiRuntimeBridge,
  type SaveSettingsResult,
  type SettingsWriteResult,
} from './runtime-bridge';

function failedWrite(code: SettingsWriteResult['code'], message: string): SettingsWriteResult {
  return { ok: false, code, changed: [], message, postCommitWarnings: [] };
}

function cloneValue<T>(value: T): T {
  if (value === undefined) return value;
  try {
    return JSON.parse(JSON.stringify(value)) as T;
  } catch {
    return value;
  }
}

export const useSettingsStore = defineStore('ub-settings', () => {
  const settings = ref<UnbirthSettings>(createDefaultSettings());
  const profiles = ref<ProfileMetadata[]>([]);
  const isolationKey = ref('');
  const chatKey = ref('');
  const revision = ref(0);
  const saving = ref(false);
  const lastResult = ref<SettingsWriteResult | null>(null);

  /** Re-reads the authoritative runtime settings into the reactive mirror. */
  function syncFromRuntime(): void {
    const bridge = getUiRuntimeBridge();
    if (!bridge) return;
    settings.value = cloneValue(bridge.settings.getSettings());
    isolationKey.value = bridge.settings.getIsolationKey();
    const scope = bridge.runtime.getChatScope();
    chatKey.value = scope.chatKey || scope.chatId || '';
    revision.value += 1;
    saving.value = false;
  }

  async function refreshProfiles(): Promise<void> {
    const bridge = getUiRuntimeBridge();
    if (!bridge) return;
    try {
      profiles.value = await bridge.settings.listProfiles();
    } catch (error) {
      logWarn('设置', '读取配置档案列表失败:', error);
    }
  }

  async function load(): Promise<void> {
    if (!getUiRuntimeBridge()) return;
    syncFromRuntime();
    await refreshProfiles();
  }

  /**
   * Applies a partial settings update through a runtime transaction.
   * Returns the transaction result; the mirror always reflects runtime state.
   */
  function patch(partial: Partial<UnbirthSettings>): SettingsWriteResult {
    const bridge = getUiRuntimeBridge();
    if (!bridge) return failedWrite('unknown', '运行环境尚未就绪。');
    const fields = Object.keys(partial);
    if (fields.length === 0) {
      return { ok: true, changed: [], postCommitWarnings: [] };
    }
    const source = partial as Record<string, unknown>;
    const copies = fields.map((key) => cloneValue(source[key]));
    let result: SettingsWriteResult;
    try {
      result = bridge.settings.transactSettings(fields, (draft) => {
        const target = draft as unknown as Record<string, unknown>;
        fields.forEach((key, index) => {
          target[key] = copies[index];
        });
      });
    } catch (error) {
      result = failedWrite('save_failed', error instanceof Error ? error.message : String(error));
    }
    lastResult.value = result;
    syncFromRuntime();
    return result;
  }

  async function resetDefaults(): Promise<SettingsWriteResult> {
    const bridge = getUiRuntimeBridge();
    if (!bridge) return failedWrite('unknown', '运行环境尚未就绪。');
    let result: SettingsWriteResult;
    try {
      result = await bridge.settings.resetSettingsToDefaults();
    } catch (error) {
      result = failedWrite('save_failed', error instanceof Error ? error.message : String(error));
    }
    lastResult.value = result;
    if (result.ok) syncFromRuntime();
    return result;
  }

  async function switchProfile(code: string): Promise<SettingsWriteResult> {
    const bridge = getUiRuntimeBridge();
    if (!bridge) return failedWrite('unknown', '运行环境尚未就绪。');
    let result: SettingsWriteResult;
    try {
      result = await bridge.settings.switchProfile(code);
    } catch (error) {
      result = failedWrite('save_failed', error instanceof Error ? error.message : String(error));
    }
    lastResult.value = result;
    if (result.ok) {
      syncFromRuntime();
      await refreshProfiles();
    }
    return result;
  }

  async function saveNow(): Promise<SaveSettingsResult> {
    const bridge = getUiRuntimeBridge();
    if (!bridge) return { saved: false, error: '运行环境尚未就绪。' };
    const result = await bridge.settings.saveSettings();
    if (result.saved) syncFromRuntime();
    return result;
  }

  function exportJson(): string {
    const bridge = getUiRuntimeBridge();
    if (bridge) return bridge.settings.exportSettingsJson();
    return JSON.stringify(settings.value, null, 2);
  }

  async function importJson(json: string): Promise<SettingsWriteResult> {
    const bridge = getUiRuntimeBridge();
    if (!bridge) return failedWrite('unknown', '运行环境尚未就绪。');
    if (!json.trim()) return failedWrite('unknown', '导入内容为空。');
    let result: SettingsWriteResult;
    try {
      result = await bridge.settings.importSettingsJson(json);
    } catch (error) {
      result = failedWrite('save_failed', error instanceof Error ? error.message : String(error));
    }
    lastResult.value = result;
    if (result.ok) syncFromRuntime();
    return result;
  }

  return {
    settings,
    profiles,
    isolationKey,
    chatKey,
    revision,
    saving,
    lastResult,
    syncFromRuntime,
    refreshProfiles,
    load,
    patch,
    resetDefaults,
    switchProfile,
    saveNow,
    exportJson,
    importJson,
  };
});
