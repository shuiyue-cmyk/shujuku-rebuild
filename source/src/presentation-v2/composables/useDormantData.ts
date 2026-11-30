import { computed, ref } from 'vue';
import {
  type DormantColumnEntry_ACU,
  type DormantIntegrityIssue_ACU,
  type DormantTableEntry_ACU,
  auditDormantDataIntegrity_ACU,
  listDormantColumns_ACU,
  listDormantTables_ACU,
  wakeDormantColumn_ACU,
  wakeDormantTable_ACU,
} from '../../service/template/dormant-data-service';
import { useDialogStore } from '../stores/dialog-store';
import { useToastStore } from '../stores/toast-store';
import { CHAT_ACTION_SCOPE_CHANGED_MESSAGE_ACU, captureChatActionScope_ACU, isChatActionScopeCurrent_ACU } from './chat-action-scope';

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
      const tablesResult = listDormantTables_ACU();
      const columnsResult = listDormantColumns_ACU();
      const auditResult = auditDormantDataIntegrity_ACU();
      dormantTables.value = tablesResult.ok ? tablesResult.entries : [];
      dormantColumns.value = columnsResult.ok ? columnsResult.entries : [];
      integrityIssues.value = auditResult.ok ? auditResult.issues : [];
      const errors = [tablesResult, columnsResult]
        .filter(result => !result.ok)
        .map(result => result.error || '未知错误');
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
      const result = await wakeDormantTable_ACU(entry.sheetKey);
      if (!result.saved) {
        toast.error(result.error || `唤醒表「${entry.name}」失败。`);
        return false;
      }
      toast.success(`已唤醒表「${entry.name}」。`, { muteable: false });
      return true;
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
      const result = await wakeDormantColumn_ACU(entry.sheetKey, entry.hiddenName);
      if (!result.saved) {
        toast.error(result.error || `唤醒列「${entry.header}」失败。`);
        return false;
      }
      toast.success(`已唤醒表「${entry.sheetName}」的列「${entry.header}」。`, { muteable: false });
      return true;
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
