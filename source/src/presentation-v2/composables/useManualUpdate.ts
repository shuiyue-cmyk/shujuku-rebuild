import { computed, ref, type ComputedRef, type Ref } from 'vue';
import { getSortedSheets } from '../../core/table-model';
import { getUiBridge, getUiLogger, notifyTableFillRunEnded } from '../../ui-bridge/runtime-context';
import { useDialogStore } from '../stores/dialog-store';
import { useToastStore } from '../stores/toast-store';

type MessageKind = 'info' | 'success' | 'warning' | 'error';

export interface ManualUpdateState {
  selectedManualTableKeys: Ref<string[]>;
  manualContextDepth: Ref<number>;
  manualBatchSize: Ref<number>;
  manualExtraHint: Ref<string>;
  manualUpdateBusy: Ref<boolean>;
  catchUpBusy: Ref<boolean>;
  sheetKeys: ComputedRef<string[]>;
  sheetNames: ComputedRef<Record<string, string>>;
  runtimeReady: ComputedRef<boolean>;
  selectedSheetSummary: ComputedRef<string>;
  checkpointFloorsLabel: ComputedRef<string>;
  manualRefillRangeLabel: ComputedRef<string>;
  checkpointRiskMessage: ComputedRef<string>;
  vectorIndexWarning: ComputedRef<boolean>;
  refresh: () => void;
  setManualContextDepth: (value: number | string) => void;
  setManualBatchSize: (value: number | string) => void;
  setManualSelectedKeys: (keys: string[]) => void;
  selectAllManualTables: () => void;
  selectNoManualTables: () => void;
  runManualUpdate: () => Promise<void>;
  runManualRefillResume: () => Promise<void>;
  canRestoreManualRefill: ComputedRef<boolean>;
  restoreManualRefill: () => Promise<void>;
  manualRefillResumeLabel: ComputedRef<string>;
  runManualCatchUp: () => Promise<void>;
}

function normalizeNonNegativeInteger(value: unknown, fallback: number): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return Math.floor(n);
}

function normalizePositiveInteger(value: unknown, fallback: number): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 1) return fallback;
  return Math.floor(n);
}

function readManualSettings(): {
  contextDepth: number;
  batchSize: number;
  selectedKeys: string[];
  hasSelection: boolean;
} {
  const bridge = getUiBridge();
  if (!bridge) {
    return { contextDepth: 4, batchSize: 1, selectedKeys: [], hasSelection: false };
  }
  const profile = bridge.runtime.services.settings.getActiveProfile();
  const raw = profile.sections.manualUpdate;
  const record = raw && typeof raw === 'object' && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {};
  return {
    contextDepth: normalizeNonNegativeInteger(record.contextDepth, 4),
    batchSize: normalizePositiveInteger(record.batchSize, Math.max(1, profile.autoFill.batchSize)),
    selectedKeys: Array.isArray(record.selectedKeys)
      ? record.selectedKeys.filter((item): item is string => typeof item === 'string')
      : [],
    hasSelection: record.hasSelection === true,
  };
}

function runtimeExecutionSheetKeys(): string[] {
  const bridge = getUiBridge();
  const catalog = bridge?.runtime.services.table.getCatalog();
  if (!catalog) return [];
  return getSortedSheets(catalog).map(item => item.sheetKey);
}

function saveManualSection(patch: Record<string, unknown>): void {
  const bridge = getUiBridge();
  if (!bridge) return;
  const settings = bridge.runtime.services.settings;
  const activeCode = settings.getActiveIsolationCode();
  void settings.withWrite(draft => {
    const profile = draft.profiles[activeCode];
    if (!profile) return;
    const current = profile.sections.manualUpdate;
    const base = current && typeof current === 'object' && !Array.isArray(current)
      ? { ...(current as Record<string, unknown>) }
      : {};
    profile.sections.manualUpdate = { ...base, ...patch };
  });
}

function resolveManualSelection(keys: string[]): string[] {
  if (!keys.length) return [];
  const cfg = readManualSettings();
  if (!cfg.hasSelection) return keys.slice();
  const valid = new Set(keys);
  return cfg.selectedKeys.filter(key => valid.has(key));
}

function formatAiFloorRange(startAiFloor: number, endAiFloor: number): string {
  return startAiFloor === endAiFloor
    ? `第 ${startAiFloor} 条 AI 回复`
    : `第 ${startAiFloor}~${endAiFloor} 条 AI 回复`;
}

export function useManualUpdate(): ManualUpdateState {
  const dialogStore = useDialogStore();
  const toast = useToastStore();
  const logger = getUiLogger();
  const initialCfg = readManualSettings();
  const selectedManualTableKeys = ref<string[]>(resolveManualSelection(runtimeExecutionSheetKeys()));
  const manualContextDepth = ref(initialCfg.contextDepth);
  const manualBatchSize = ref(initialCfg.batchSize);
  const manualExtraHint = ref('');
  const manualUpdateBusy = ref(false);
  const catchUpBusy = ref(false);
  const refreshTick = ref(0);
  let abortController: AbortController | null = null;
  let progressToastId: string | null = null;

  function finishToast(kind: MessageKind, text: string): void {
    if (progressToastId) {
      if (toast.update(progressToastId, kind, text, { muteable: false })) {
        progressToastId = null;
        return;
      }
      progressToastId = null;
    }
    toast[kind](text, { muteable: false });
  }

  const sheetKeys = computed(() => {
    void refreshTick.value;
    return runtimeExecutionSheetKeys();
  });

  const runtimeReady = computed<boolean>(() => {
    void refreshTick.value;
    return runtimeExecutionSheetKeys().length > 0;
  });

  const sheetNames = computed<Record<string, string>>(() => {
    void refreshTick.value;
    const bridge = getUiBridge();
    const catalog = bridge?.runtime.services.table.getCatalog();
    const names: Record<string, string> = {};
    if (!catalog) return names;
    for (const { sheetKey, sheet } of getSortedSheets(catalog)) {
      names[sheetKey] = sheet.name || sheetKey;
    }
    return names;
  });

  const selectedSheetSummary = computed<string>(() => {
    const keys = selectedManualTableKeys.value;
    if (!keys.length) return '未选择表格';
    const names = sheetNames.value;
    return keys.map(key => `${names[key] || key}（${key}）`).join('、');
  });

  const checkpointFloorsLabel = computed<string>(() => {
    void refreshTick.value;
    const bridge = getUiBridge();
    const lastIdx = bridge?.runtime.services.table.getSessionState().lastFrameMessageIndex ?? null;
    if (lastIdx === null || lastIdx < 0) return '还没有记录过进度';
    return `第 ${lastIdx + 1} 条消息`;
  });

  const manualRefillRangeLabel = computed<string>(() => {
    void refreshTick.value;
    const bridge = getUiBridge();
    if (!bridge) return '暂无可重填的 AI 回复';
    const aiCount = bridge.runtime.services.host
      .getChat()
      .filter(msg => !msg.is_user && !msg.is_system && msg.role !== 'system').length;
    if (aiCount === 0) return '暂无可重填的 AI 回复';
    const depth = manualContextDepth.value;
    const start = depth > 0 ? Math.max(1, aiCount - depth + 1) : 1;
    return formatAiFloorRange(start, aiCount);
  });

  const checkpointRiskMessage = computed<string>(() => '');

  const vectorIndexWarning = computed<boolean>(() => {
    void refreshTick.value;
    return getUiBridge()?.runtime.services.settings.getSnapshot().globalMeta.summaryVectorIndexModeGlobal === true;
  });

  const canRestoreManualRefill = computed(() => false);
  const manualRefillResumeLabel = computed(() => '');

  function refresh(): void {
    const cfg = readManualSettings();
    selectedManualTableKeys.value = resolveManualSelection(runtimeExecutionSheetKeys());
    manualContextDepth.value = cfg.contextDepth;
    manualBatchSize.value = cfg.batchSize;
    manualExtraHint.value = '';
    refreshTick.value += 1;
  }

  function setManualContextDepth(value: number | string): void {
    const normalized = normalizeNonNegativeInteger(value, manualContextDepth.value);
    manualContextDepth.value = normalized;
    saveManualSection({ contextDepth: normalized });
  }

  function setManualBatchSize(value: number | string): void {
    const normalized = normalizePositiveInteger(value, manualBatchSize.value);
    manualBatchSize.value = normalized;
    saveManualSection({ batchSize: normalized });
  }

  function setManualSelectedKeys(keys: string[]): void {
    const valid = new Set(runtimeExecutionSheetKeys());
    const filtered = keys.filter(key => valid.has(key));
    selectedManualTableKeys.value = filtered;
    if (valid.size > 0) {
      saveManualSection({ selectedKeys: filtered, hasSelection: true });
    }
    refreshTick.value += 1;
  }

  function selectAllManualTables(): void {
    setManualSelectedKeys(runtimeExecutionSheetKeys());
  }

  function selectNoManualTables(): void {
    setManualSelectedKeys([]);
  }

  async function executeAiFill(targetKeys: string[], mode: 'manual' | 'catch_up'): Promise<void> {
    const bridge = getUiBridge();
    if (!bridge) {
      finishToast('error', '运行时未绑定，无法执行手动填表。');
      return;
    }
    const catalog = bridge.runtime.services.table.getCatalog();
    if (!catalog) {
      finishToast('warning', '当前表格运行时未就绪。');
      return;
    }
    const messages = bridge.runtime.services.host.getChat();
    const depth = manualContextDepth.value;
    const contextSlice = depth > 0 ? messages.slice(-depth) : messages;
    const contextText = contextSlice
      .map(msg => `${msg.is_user ? 'User' : msg.is_system ? 'System' : 'Assistant'}: ${String(msg.mes ?? '')}`)
      .join('\n\n');
    const schemaSummary = targetKeys
      .map(key => {
        const entry = catalog[key];
        if (!entry || typeof entry !== 'object' || !('content' in entry)) return '';
        const headers = (entry.content[0] ?? []).map(cell => (cell === null ? 'row_id' : String(cell)));
        return `- ${key} (${entry.name}): columns=[${headers.join(', ')}]`;
      })
      .filter(Boolean)
      .join('\n');

    abortController = new AbortController();
    progressToastId = toast.info(
      mode === 'catch_up' ? '开始补齐还没填的内容…' : '手动填表开始。',
      {
        durationMs: 0,
        muteable: false,
        dismissible: false,
        action: {
          label: '终止',
          variant: 'danger',
          dismissOnClick: false,
          onClick: () => abortController?.abort(),
        },
      },
    );

    try {
      const extra = manualExtraHint.value.trim();
      const completion = await bridge.runtime.services.ai.complete({
        namespace: 'table-fill',
        role: 'table',
        signal: abortController.signal,
        messages: [
          {
            role: 'system',
            content: 'You update SQLite tables using valid INSERT/UPDATE/DELETE SQL statements enclosed in ```sql blocks.',
          },
          {
            role: 'user',
            content: [
              'Target tables:',
              schemaSummary,
              '',
              'Recent conversation:',
              contextText,
              ...(extra ? ['', `Extra user instruction:\n${extra}`] : []),
            ].join('\n'),
          },
        ],
      });

      const applyResult = await bridge.runtime.services.table.applyAiFillResponse(completion.content, {
        targetSheetKeys: targetKeys,
        source: mode === 'catch_up' ? 'auto_fill' : 'manual_fill',
      });
      if (!applyResult.ok) {
        finishToast('error', applyResult.error || '手动填表失败。');
        return;
      }
      notifyTableFillRunEnded();
      finishToast(
        'success',
        mode === 'catch_up'
          ? `追平完成，共执行 ${applyResult.statementsExecuted} 条 SQL（${applyResult.totalChanges} 行受影响）。`
          : `手动填表完成，共执行 ${applyResult.statementsExecuted} 条 SQL（${applyResult.totalChanges} 行受影响）。`,
      );
    } catch (error) {
      if (abortController?.signal.aborted) {
        finishToast('warning', '手动填表任务已由用户终止。');
      } else {
        logger.error('[UDB-V3] manual update failed', error);
        finishToast('error', error instanceof Error ? error.message : '手动填表执行异常。');
      }
    } finally {
      abortController = null;
    }
  }

  async function runManualUpdate(): Promise<void> {
    if (manualUpdateBusy.value || catchUpBusy.value) return;
    const requestedKeys = selectedManualTableKeys.value.slice();
    if (!requestedKeys.length) {
      toast.warning('未选择需要手动填表的表格。');
      return;
    }
    const validSet = new Set(runtimeExecutionSheetKeys());
    if (validSet.size === 0 || !requestedKeys.every(key => validSet.has(key))) {
      toast.warning('当前表格运行时未就绪，无法执行手动填表。');
      return;
    }
    manualUpdateBusy.value = true;
    try {
      const confirmed = await dialogStore.confirm({
        title: '执行手动填表',
        message: `即将执行手动填表。\n\n本次范围：${manualRefillRangeLabel.value}\n选中表：${selectedSheetSummary.value}`,
        confirmLabel: '确认并继续',
        cancelLabel: '取消',
        confirmVariant: 'danger',
      });
      if (!confirmed) return;
      await executeAiFill(requestedKeys, 'manual');
    } finally {
      manualUpdateBusy.value = false;
      manualExtraHint.value = '';
      refresh();
    }
  }

  async function runManualRefillResume(): Promise<void> {
    toast.info('当前没有未完成的重填任务。');
  }

  async function restoreManualRefill(): Promise<void> {
    toast.info('当前没有可恢复的重填状态。');
  }

  async function runManualCatchUp(): Promise<void> {
    if (manualUpdateBusy.value || catchUpBusy.value) return;
    const requestedKeys = selectedManualTableKeys.value.slice();
    if (!requestedKeys.length) {
      toast.warning('请先选择要补填的表格。');
      return;
    }
    catchUpBusy.value = true;
    try {
      const confirmed = await dialogStore.confirm({
        title: '一键追平还没填的内容',
        message: `将补齐所选表格（${selectedSheetSummary.value}）的最新内容。`,
        confirmLabel: '开始追平',
        cancelLabel: '取消',
      });
      if (!confirmed) return;
      await executeAiFill(requestedKeys, 'catch_up');
    } finally {
      catchUpBusy.value = false;
      refresh();
    }
  }

  return {
    selectedManualTableKeys,
    manualContextDepth,
    manualBatchSize,
    manualExtraHint,
    manualUpdateBusy,
    catchUpBusy,
    sheetKeys,
    sheetNames,
    runtimeReady,
    selectedSheetSummary,
    checkpointFloorsLabel,
    manualRefillRangeLabel,
    checkpointRiskMessage,
    vectorIndexWarning,
    refresh,
    setManualContextDepth,
    setManualBatchSize,
    setManualSelectedKeys,
    selectAllManualTables,
    selectNoManualTables,
    runManualUpdate,
    runManualRefillResume,
    canRestoreManualRefill,
    restoreManualRefill,
    manualRefillResumeLabel,
    runManualCatchUp,
  };
}
