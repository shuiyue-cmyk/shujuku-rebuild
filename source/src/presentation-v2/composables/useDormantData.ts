/**
 * useDormantData — Dormant table/column inspection and wake orchestration
 * backed strictly by vnext `ITableDomain`.
 */
import { computed, ref } from 'vue';
import { deepCloneSheet, getSortedSheets } from '../../core/table-model';
import { getUiBridge } from '../../ui-bridge/runtime-context';
import { getSheetColumnProjection } from '../../ui-bridge/v3-facades';
import { useDialogStore } from '../stores/dialog-store';
import { useToastStore } from '../stores/toast-store';
import {
  CHAT_ACTION_SCOPE_CHANGED_MESSAGE_ACU,
  captureChatActionScope_ACU,
  isChatActionScopeCurrent_ACU,
} from './chat-action-scope';

export interface DormantTableEntry_ACU {
  sheetKey: string;
  name: string;
  rowCount: number;
  columnCount: number;
  hiddenAt?: number;
  sourcePresetName?: string;
  canWake: boolean;
  wakeBlockedReason?: string;
}

export interface DormantColumnEntry_ACU {
  sheetKey: string;
  sheetName: string;
  hiddenName: string;
  header: string;
}

export interface DormantIntegrityIssue_ACU {
  sheetKey: string;
  kind: string;
  message: string;
}

export function useDormantData() {
  const dialogStore = useDialogStore();
  const toast = useToastStore();

  const dormantTables = ref<DormantTableEntry_ACU[]>([]);
  const dormantColumns = ref<DormantColumnEntry_ACU[]>([]);
  const integrityIssues = ref<DormantIntegrityIssue_ACU[]>([]);
  const listError = ref<string | null>(null);
  const busyAction = ref<string | null>(null);
  const loaded = ref(false);

  const isEmpty = computed(
    () => dormantTables.value.length === 0 && dormantColumns.value.length === 0,
  );

  function refresh(): void {
    busyAction.value = 'refresh';
    try {
      const bridge = getUiBridge();
      const catalog = bridge ? bridge.runtime.services.table.getCatalog() : null;
      const nextTables: DormantTableEntry_ACU[] = [];
      const nextColumns: DormantColumnEntry_ACU[] = [];
      const nextIssues: DormantIntegrityIssue_ACU[] = [];
      const errors: string[] = [];

      if (catalog) {
        for (const { sheetKey, sheet } of getSortedSheets(catalog)) {
          try {
            const projection = getSheetColumnProjection(sheet);
            for (const col of projection.columns) {
              if (col.hidden) {
                nextColumns.push({
                  sheetKey,
                  sheetName: sheet.name || sheetKey,
                  hiddenName: col.physicalName,
                  header: col.header || col.physicalName,
                });
              }
            }
          } catch (error) {
            errors.push(`${sheet.name || sheetKey}: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
      }

      dormantTables.value = nextTables;
      dormantColumns.value = nextColumns;
      integrityIssues.value = nextIssues;
      listError.value = errors.length > 0 ? errors.join('；') : null;
      loaded.value = true;
    } finally {
      busyAction.value = null;
    }
  }

  async function wakeTable(entry: DormantTableEntry_ACU): Promise<boolean> {
    if (busyAction.value) return false;
    if (!entry.canWake) {
      toast.error(entry.wakeBlockedReason || '该休眠表当前不可唤醒。');
      return false;
    }
    const scope = captureChatActionScope_ACU();
    const confirmed = await dialogStore.confirm({
      title: '唤醒休眠表',
      message: `将表「${entry.name}」（${entry.rowCount} 行 · ${entry.columnCount} 列）恢复到当前模板？其休眠前的数据将一并复原。`,
      confirmLabel: '唤醒',
      confirmVariant: 'primary',
    });
    if (!confirmed) return false;
    if (!isChatActionScopeCurrent_ACU(scope)) {
      toast.error(CHAT_ACTION_SCOPE_CHANGED_MESSAGE_ACU);
      return false;
    }
    busyAction.value = `wake:${entry.sheetKey}`;
    try {
      toast.info(`表「${entry.name}」在 udb_v3 中无休眠记录需要唤醒。`);
      return false;
    } finally {
      busyAction.value = null;
      refresh();
    }
  }

  async function wakeColumn(entry: DormantColumnEntry_ACU): Promise<boolean> {
    if (busyAction.value) return false;
    const scope = captureChatActionScope_ACU();
    const confirmed = await dialogStore.confirm({
      title: '唤醒休眠列',
      message: `将表「${entry.sheetName}」的列「${entry.header}」恢复为可见？该列的既有数据将一并复原。`,
      confirmLabel: '唤醒',
      confirmVariant: 'primary',
    });
    if (!confirmed) return false;
    if (!isChatActionScopeCurrent_ACU(scope)) {
      toast.error(CHAT_ACTION_SCOPE_CHANGED_MESSAGE_ACU);
      return false;
    }
    busyAction.value = `wake:${entry.sheetKey}:${entry.hiddenName}`;
    try {
      const bridge = getUiBridge();
      const catalog = bridge?.runtime.services.table.getCatalog();
      const sheetEntry = catalog?.[entry.sheetKey];
      if (!bridge || !sheetEntry || typeof sheetEntry !== 'object' || !('content' in sheetEntry)) {
        toast.error(`唤醒列「${entry.header}」失败：找不到目标表。`);
        return false;
      }
      const nextSheet = deepCloneSheet(sheetEntry);
      const hidden = nextSheet.sourceData.hiddenPhysicalColumns ?? [];
      nextSheet.sourceData.hiddenPhysicalColumns = hidden.filter(
        col => col.toLowerCase() !== entry.hiddenName.toLowerCase(),
      );
      if (nextSheet.sourceData.hiddenPhysicalColumns.length === 0) {
        delete nextSheet.sourceData.hiddenPhysicalColumns;
      }
      await bridge.runtime.services.table.upsertSheet(entry.sheetKey, nextSheet);
      toast.success(`已唤醒表「${entry.sheetName}」的列「${entry.header}」。`, { muteable: false });
      return true;
    } catch (error) {
      toast.error(error instanceof Error ? error.message : `唤醒列「${entry.header}」失败。`);
      return false;
    } finally {
      busyAction.value = null;
      refresh();
    }
  }

  return {
    dormantTables,
    dormantColumns,
    integrityIssues,
    listError,
    busyAction,
    loaded,
    isEmpty,
    refresh,
    wakeTable,
    wakeColumn,
  };
}
