/**
 * Worldbook view: available books, selected injection target, entry list,
 * sync / managed-entry cleanup and Agent worldbook scope toggles. The target
 * book and Agent scope live in runtime settings; the settings mirror is
 * re-synced after each mutation.
 */

import { defineStore } from 'pinia';
import { computed, ref } from 'vue';
import type { AgentWorldbookScope, WorldbookEntry } from '../../core/types';
import {
  getUiRuntimeBridge,
  type SettingsWriteResult,
  type WorldbookCleanupSummary,
  type WorldbookSyncSummary,
} from './runtime-bridge';
import { useSettingsStore } from './settings-store';

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const FALLBACK_AGENT_SCOPE: AgentWorldbookScope = { source: 'character', manualSelection: [] };

export const useWorldbookStore = defineStore('ub-worldbook', () => {
  const settingsStore = useSettingsStore();

  const worldbooks = ref<string[]>([]);
  const selectedTarget = ref('');
  const entries = ref<WorldbookEntry[]>([]);
  const isLoading = ref(false);
  const loadingEntries = ref(false);
  const syncing = ref(false);
  const cleaning = ref(false);
  const lastSync = ref<WorldbookSyncSummary | null>(null);
  const lastCleanup = ref<WorldbookCleanupSummary | null>(null);
  const lastError = ref<string | null>(null);

  const entryCount = computed(() => entries.value.length);
  const agentWorldbookScope = computed<AgentWorldbookScope>(() => {
    const scope = settingsStore.settings.plotSettings?.agentWorldbookControl?.worldbookScope;
    if (!scope) return { ...FALLBACK_AGENT_SCOPE, manualSelection: [] };
    return { source: scope.source, manualSelection: [...scope.manualSelection] };
  });
  const agentScopeSource = computed(() => agentWorldbookScope.value.source);
  const agentScopeManualSelection = computed(() => agentWorldbookScope.value.manualSelection);

  async function loadEntries(bookName?: string): Promise<void> {
    const bridge = getUiRuntimeBridge();
    const target = bookName ?? selectedTarget.value;
    if (!bridge || !target) {
      entries.value = [];
      return;
    }
    loadingEntries.value = true;
    try {
      entries.value = await bridge.worldbook.listWorldbookEntries(target);
      lastError.value = null;
    } catch (error) {
      entries.value = [];
      lastError.value = errorMessage(error);
    } finally {
      loadingEntries.value = false;
    }
  }

  async function refresh(): Promise<void> {
    const bridge = getUiRuntimeBridge();
    if (!bridge) return;
    isLoading.value = true;
    lastError.value = null;
    try {
      worldbooks.value = await bridge.worldbook.listWorldbooks();
      const runtimeTarget = bridge.worldbook.getSelectedTarget();
      selectedTarget.value = runtimeTarget || worldbooks.value[0] || '';
      await loadEntries(selectedTarget.value);
    } catch (error) {
      lastError.value = errorMessage(error);
    } finally {
      isLoading.value = false;
    }
  }

  async function selectTarget(bookName: string): Promise<SettingsWriteResult | null> {
    const bridge = getUiRuntimeBridge();
    if (!bridge) return null;
    try {
      const result = await bridge.worldbook.selectWorldbookTarget(bookName);
      if (result.ok) {
        settingsStore.syncFromRuntime();
        selectedTarget.value = bookName;
        await loadEntries(bookName);
      }
      return result;
    } catch (error) {
      lastError.value = errorMessage(error);
      return null;
    }
  }

  async function syncNow(options?: { targetBook?: string }): Promise<WorldbookSyncSummary | null> {
    const bridge = getUiRuntimeBridge();
    if (!bridge) return null;
    if (syncing.value) return lastSync.value;
    syncing.value = true;
    lastError.value = null;
    try {
      const targetBook = options?.targetBook ?? selectedTarget.value;
      const summary = await bridge.worldbook.syncWorldbook(targetBook ? { targetBook } : undefined);
      lastSync.value = summary;
      if (summary.status === 'failed') {
        lastError.value = summary.error || '世界书同步失败。';
      } else {
        await loadEntries();
      }
      return summary;
    } catch (error) {
      lastError.value = errorMessage(error);
      return null;
    } finally {
      syncing.value = false;
    }
  }

  async function cleanupManagedEntries(bookName?: string): Promise<WorldbookCleanupSummary | null> {
    const bridge = getUiRuntimeBridge();
    if (!bridge) return null;
    if (cleaning.value) return lastCleanup.value;
    const target = bookName ?? selectedTarget.value;
    if (!target) return null;
    cleaning.value = true;
    lastError.value = null;
    try {
      const summary = await bridge.worldbook.cleanupManagedEntries(target);
      lastCleanup.value = summary;
      if (!summary.ok) {
        lastError.value = summary.error || '清理托管条目失败。';
      } else {
        await loadEntries(target);
      }
      return summary;
    } catch (error) {
      lastError.value = errorMessage(error);
      return null;
    } finally {
      cleaning.value = false;
    }
  }

  async function saveAgentScope(scope: AgentWorldbookScope): Promise<SettingsWriteResult | null> {
    const bridge = getUiRuntimeBridge();
    if (!bridge) return null;
    try {
      const result = await bridge.worldbook.setAgentWorldbookScope(scope);
      if (result.ok) settingsStore.syncFromRuntime();
      return result;
    } catch (error) {
      lastError.value = errorMessage(error);
      return null;
    }
  }

  function setAgentScopeSource(source: AgentWorldbookScope['source']): Promise<SettingsWriteResult | null> {
    const current = agentWorldbookScope.value;
    return saveAgentScope({ source, manualSelection: [...current.manualSelection] });
  }

  function setAgentScopeManualSelection(bookNames: readonly string[]): Promise<SettingsWriteResult | null> {
    return saveAgentScope({ source: 'manual', manualSelection: [...new Set(bookNames)] });
  }

  function toggleAgentScopeBook(bookName: string): Promise<SettingsWriteResult | null> {
    const current = agentWorldbookScope.value;
    const selected = new Set(current.manualSelection);
    if (selected.has(bookName)) selected.delete(bookName);
    else selected.add(bookName);
    return saveAgentScope({ source: 'manual', manualSelection: [...selected] });
  }

  function isBookInAgentScope(bookName: string): boolean {
    const scope = agentWorldbookScope.value;
    return scope.source === 'character' || scope.manualSelection.includes(bookName);
  }

  return {
    worldbooks,
    selectedTarget,
    entries,
    isLoading,
    loadingEntries,
    syncing,
    cleaning,
    lastSync,
    lastCleanup,
    lastError,
    entryCount,
    agentWorldbookScope,
    agentScopeSource,
    agentScopeManualSelection,
    refresh,
    loadEntries,
    selectTarget,
    syncNow,
    cleanupManagedEntries,
    setAgentScopeSource,
    setAgentScopeManualSelection,
    toggleAgentScopeBook,
    isBookInAgentScope,
  };
});
