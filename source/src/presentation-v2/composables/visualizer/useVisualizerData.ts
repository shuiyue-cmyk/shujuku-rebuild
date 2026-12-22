import { ref } from 'vue';
import { TABLE_ORDER_FIELD_ACU } from '../../../services/ui-bridge/core-bridge';
import { logWarn_ACU } from '../../../services/ui-bridge/core-bridge';
import { allocateStableSheetKeys_ACU, canonicalizeDisplayName_ACU } from '../../../services/ui-bridge/core-bridge';
import { generateDDL } from '../../../services/ui-bridge/table-viz-bridge';
import {
  currentChatFileIdentifier_ACU,
  currentJsonTableData_ACU,
  getCurrentIsolationKey_ACU,
  _set_currentJsonTableData_ACU,
} from '../../../services/ui-bridge/runtime-settings-bridge';
import {
  getTableLocksForSheet_ACU,
  isSpecialIndexLockEnabled_ACU,
  mergeAllIndependentTables_ACU,
} from '../../../services/ui-bridge/runtime-settings-bridge';
import {
  getSortedSheetKeys_ACU,
  reorderDataBySheetKeys_ACU,
} from '../../../services/ui-bridge/template-bridge';
import { getActiveTemplatePresetMeta_ACU } from '../../../services/ui-bridge/template-bridge';
import { loadAllChatMessages_ACU } from '../../../services/ui-bridge/worldbook-bridge';
import { readVisualizerSourceRevision_ACU } from '../../../services/ui-bridge/table-viz-bridge';
import { COLD_REPLAY_YIELD_BUDGET_MS_ACU } from '../../../services/ui-bridge/table-viz-bridge';
import { buildDefaultExportConfig_ACU } from '../../../services/ui-bridge/worldbook-bridge';
import { useToastStore } from '../../stores/toast-store';
import { useVisualizerStore, type VisualizerLockDraft } from '../../stores/visualizer-store';

function hasSheetData(data: any): boolean {
  return !!data && typeof data === 'object' && Object.keys(data).some(key => key.startsWith('sheet_'));
}

function cloneData<T>(value: T): T {
  return JSON.parse(JSON.stringify(value));
}

function buildOrderedKeys(data: Record<string, any>): string[] {
  const allKeys = getSortedSheetKeys_ACU(data, { ignoreChatGuide: true });
  const guidedKeys = getSortedSheetKeys_ACU(data, { ignoreChatGuide: false });
  const base = Array.isArray(guidedKeys) && guidedKeys.length ? guidedKeys : allKeys;
  const missing = allKeys.filter((key: string) => !base.includes(key));
  return [...base, ...missing];
}

function createDefaultSheet(key: string, name: string): Record<string, any> {
  const sheet = {
    uid: key,
    name,
    domain: 'chat',
    type: 'dynamic',
    enable: true,
    required: false,
    content: [['row_id', '列1', '列2']],
    sourceData: {
      note: '新表格说明',
      initNode: '',
      insertNode: '',
      updateNode: '',
      deleteNode: '',
    } as { note: string; initNode: string; insertNode: string; updateNode: string; deleteNode: string; ddl?: string },
    updateConfig: {
      uiSentinel: -1,
      contextDepth: -1,
      updateFrequency: -1,
      batchSize: -1,
      skipFloors: -1,
      sendLatestRows: -1,
      groupId: -1,
    },
    exportConfig: buildDefaultExportConfig_ACU(name),
    [TABLE_ORDER_FIELD_ACU]: 999999,
  };
  sheet.sourceData.ddl = generateDDL(sheet as any, key);
  return sheet;
}

function currentVisualizerContextKey(): string {
  return `${String(currentChatFileIdentifier_ACU || '')}::${String(getCurrentIsolationKey_ACU() || '')}`;
}

function buildLockDrafts(orderedKeys: string[], data: Record<string, any>): Record<string, VisualizerLockDraft> {
  const drafts: Record<string, VisualizerLockDraft> = {};
  orderedKeys.forEach(key => {
    // 身份锁按载入快照的 content 解析为索引草稿。
    const locks = getTableLocksForSheet_ACU(key, data?.[key]?.content);
    drafts[key] = {
      rows: Array.from(locks.rows || []).map(Number).filter(Number.isFinite),
      cols: Array.from(locks.cols || []).map(Number).filter(Number.isFinite),
      cells: Array.from(locks.cells || []).map(String),
      specialIndexLocked: isSpecialIndexLockEnabled_ACU(key),
    };
  });
  return drafts;
}

export function useVisualizerData() {
  const visualizer = useVisualizerStore();
  const toastStore = useToastStore();
  const templatePresetLabel = ref('');

  function refreshTemplatePresetLabel(): void {
    try {
      const meta = getActiveTemplatePresetMeta_ACU();
      templatePresetLabel.value = `${meta.displayName}（${meta.scopeLabel}）`;
    } catch {
      templatePresetLabel.value = '当前生效模板预设';
    }
  }

  async function loadFromCurrentContext(): Promise<boolean> {
    const contextKey = currentVisualizerContextKey();
    visualizer.setLoading(true);
    refreshTemplatePresetLabel();

    try {
      let data = currentJsonTableData_ACU;
      if (!hasSheetData(data)) {
        await loadAllChatMessages_ACU();
        if (currentVisualizerContextKey() !== contextKey) return false;
        // 冷打开（内存无表数据）：全量冷回放按统一预算让出事件循环，避免长聊天打开时主线程长冻结。
        // 让出窗口内切聊/切表由紧随其后的 contextKey 校验拦截。
        const merged = await mergeAllIndependentTables_ACU({ yieldBudgetMs: COLD_REPLAY_YIELD_BUDGET_MS_ACU });
        if (currentVisualizerContextKey() !== contextKey) return false;
        if (hasSheetData(merged)) {
          const stableKeys = getSortedSheetKeys_ACU(merged);
          data = reorderDataBySheetKeys_ACU(merged, stableKeys);
          _set_currentJsonTableData_ACU(cloneData(data));
        }
      }

      if (!hasSheetData(data)) {
        // revision 在「数据已就绪」的时点读取：冷加载分支上面刚发布过合并结果，
        // 此刻的令牌才代表草稿真正读到的那一版。
        visualizer.loadSnapshot({ mate: { type: 'chatSheets', version: 1 } }, [], contextKey, readVisualizerSourceRevision_ACU());
        visualizer.loadLockDrafts({});
        return true;
      }

      const orderedKeys = buildOrderedKeys(data);
      if (currentVisualizerContextKey() !== contextKey) return false;
      visualizer.loadSnapshot(data, orderedKeys, contextKey, readVisualizerSourceRevision_ACU());
      visualizer.loadLockDrafts(buildLockDrafts(orderedKeys, data));
      return true;
    } catch (error) {
      const message = error instanceof Error ? error.message : '数据库编辑器载入失败。';
      visualizer.setLoadError(message);
      logWarn_ACU('[ACU-V2 Visualizer] load failed:', error);
      toastStore.warning(message, { muteable: false });
      return false;
    }
  }

  async function forceReloadFromCurrentContext(): Promise<boolean> {
    const loaded = await loadFromCurrentContext();
    if (loaded) toastStore.info('已重新载入当前聊天的数据。');
    return loaded;
  }

  function addSheet(name: string): void {
    const normalizedName = String(name || '').trim();
    if (!normalizedName) return;
    const existingSheets = Object.entries(visualizer.tempData || {})
      .filter(([key, sheet]) => key.startsWith('sheet_') && !!sheet)
      .map(([sheetKey, sheet]: [string, any]) => ({ sheetKey, canonicalName: sheet.name }));
    if (existingSheets.some(sheet => canonicalizeDisplayName_ACU(sheet.canonicalName) === canonicalizeDisplayName_ACU(normalizedName))) {
      toastStore.warning(`表名「${normalizedName}」与现有表重复，已拒绝新增。`, { muteable: false });
      return;
    }
    const allocation = allocateStableSheetKeys_ACU([normalizedName], { existing: existingSheets });
    if (allocation.diagnostics.length > 0 || !allocation.keys[0]) {
      toastStore.warning(`无法为表「${normalizedName}」生成稳定 key。`, { muteable: false });
      return;
    }
    const key = allocation.keys[0];
    visualizer.addSheet(key, createDefaultSheet(key, normalizedName));
  }

  function deleteSheet(key: string): void {
    visualizer.deleteSheet(key);
  }

  return {
    templatePresetLabel,
    loadFromCurrentContext,
    forceReloadFromCurrentContext,
    addSheet,
    deleteSheet,
  };
}
