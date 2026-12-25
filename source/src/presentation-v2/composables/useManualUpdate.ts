import { computed, ref, type ComputedRef, type Ref } from 'vue';
import { isAiFloor } from '../../core/ai-floor';
import { getSortedSheets, type TableCatalog } from '../../core/table-model';
import type { FillGroupPlan } from '../../domain/contracts';
import type { WorldbookReadConfig } from '../../domain/m4-contracts';
import { buildFillGroupPlans, buildManualCatchUpWaves } from '../../domain/table/fill-planner';
import {
  buildTableFillMessages,
  parseBoundaryRulePairs,
  parseCharCardPrompt,
} from '../../domain/table/fill-prompt-builder';
import type { RunFillBatchRequest, RunFillBatchResult } from '../../domain/table/table-domain';
import { getUiBridge, getUiLogger, notifyTableFillRunEnded } from '../../ui-bridge/runtime-context';
import { useDialogStore } from '../stores/dialog-store';
import { useToastStore } from '../stores/toast-store';

interface RunnableTableDomain {
  runFillBatch(request?: RunFillBatchRequest): Promise<RunFillBatchResult>;
}

function hasRunFillBatch(table: unknown): table is RunnableTableDomain {
  return (
    table !== null
    && typeof table === 'object'
    && 'runFillBatch' in table
    && typeof (table as Record<string, unknown>)['runFillBatch'] === 'function'
  );
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function buildWorldbookReadConfigFromSections(
  sections: Readonly<Record<string, unknown>>,
): WorldbookReadConfig {
  const raw = isPlainRecord(sections['worldbookConfig']) ? sections['worldbookConfig'] : {};
  const rawSource = raw['source'];
  const sourceMode: WorldbookReadConfig['sourceMode'] =
    rawSource === 'manual' ? 'manual' : rawSource === 'active' ? 'chat' : 'character';
  const manualBookNames = Array.isArray(raw['manualSelection'])
    ? raw['manualSelection'].filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    : [];
  return {
    sourceMode,
    manualBookNames,
    includeConstantEntries: true,
    includeKeywordEntries: true,
    excludeDatabaseGenerated: true,
  };
}

function readInjectionTargetSetting(sections: Readonly<Record<string, unknown>>): string {
  const raw = isPlainRecord(sections['worldbookConfig']) ? sections['worldbookConfig'] : {};
  const target = typeof raw['injectionTarget'] === 'string' ? raw['injectionTarget'].trim() : '';
  return target || 'character';
}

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
  const refillBackupCatalog = ref<TableCatalog | null>(null);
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
      .filter(msg => isAiFloor(msg)).length;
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

  const canRestoreManualRefill = computed(() => refillBackupCatalog.value !== null);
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
    const tableDomain = bridge.runtime.services.table;
    const catalog = tableDomain.getCatalog();
    if (!catalog) {
      finishToast('warning', '当前表格运行时未就绪。');
      return;
    }
    const host = bridge.runtime.services.host;
    const chat = host.getChat();
    const profile = bridge.runtime.services.settings.getActiveProfile();
    const sections = profile.sections;
    const depth = manualContextDepth.value;
    const extra = manualExtraHint.value.trim();

    const aiMessageIndices: number[] = [];
    for (let i = 0; i < chat.length; i += 1) {
      if (isAiFloor(chat[i])) {
        aiMessageIndices.push(i);
      }
    }

    const lastFrameIdx = tableDomain.getSessionState().lastFrameMessageIndex;
    const catchUpWaves = mode === 'catch_up'
      ? buildManualCatchUpWaves({
          startMessageIndex: lastFrameIdx !== null && lastFrameIdx >= 0 ? lastFrameIdx + 1 : 0,
          endMessageIndex: Math.max(0, chat.length - 1),
          sheetKeys: targetKeys,
          batchSize: manualBatchSize.value,
          aiMessageIndices,
        })
      : [];

    if (mode === 'catch_up' && catchUpWaves.length === 0) {
      finishToast('info', '当前已追平到最新 AI 楼层，无需补填。');
      return;
    }

    const recentContextText = chat
      .slice(depth > 0 ? Math.max(0, chat.length - depth * 2) : 0)
      .map(msg => (typeof msg.mes === 'string' ? msg.mes : ''))
      .join('\n');

    let worldbookText = '';
    try {
      const wbConfig = buildWorldbookReadConfigFromSections(sections);
      const collected = await bridge.runtime.services.worldbook.collectWorldbookContext(
        wbConfig,
        recentContextText,
      );
      worldbookText = collected.formattedText;
    } catch (wbErr) {
      logger.warn('[UDB-V3] collectWorldbookContext failed during manual fill', wbErr);
    }

    const charCardPrompt = parseCharCardPrompt(sections['charCardPrompt']);
    const extractRules = parseBoundaryRulePairs(sections['tableContextExtractRules']);
    const excludeRules = parseBoundaryRulePairs(sections['tableContextExcludeRules']);
    const userName = host.getUserName();
    const characterDescription = host.getCurrentCharacter()?.description;

    const buildMessagesForFill = (
      group: FillGroupPlan,
      activeCatalog: TableCatalog,
      maxContextMessageIndex?: number,
    ) =>
      buildTableFillMessages({
        group,
        catalog: activeCatalog,
        chat,
        contextDepth: depth,
        tableContextExtractRules: extractRules,
        tableContextExcludeRules: excludeRules,
        charCardPrompt,
        worldbookText,
        extraHint: extra,
        userName,
        characterDescription,
        maxContextMessageIndex,
      });

    abortController = new AbortController();
    progressToastId = toast.info(
      mode === 'catch_up'
        ? `开始追平（共 ${catchUpWaves.length} 波）…`
        : '手动填表开始。',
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

    let totalStatements = 0;
    let totalChanges = 0;
    let backupSnapshot: TableCatalog | null = null;
    if (mode === 'manual') {
      backupSnapshot = JSON.parse(JSON.stringify(catalog)) as TableCatalog;
      refillBackupCatalog.value = backupSnapshot;
    }

    const restoreBackupIfNeeded = async (): Promise<boolean> => {
      if (mode !== 'manual' || !backupSnapshot || totalStatements > 0 || totalChanges > 0) {
        return false;
      }
      try {
        for (const { sheetKey, sheet } of getSortedSheets(backupSnapshot)) {
          await tableDomain.upsertSheet(sheetKey, sheet);
        }
        refillBackupCatalog.value = null;
        return true;
      } catch (restoreErr) {
        logger.warn('[UDB-V3] manual refill backup restore failed', restoreErr);
        return false;
      }
    };

    try {
      if (hasRunFillBatch(tableDomain)) {
        if (mode === 'catch_up') {
          for (const wave of catchUpWaves) {
            if (abortController.signal.aborted) {
              finishToast('warning', '追平任务已由用户终止。');
              return;
            }
            const waveResult = await tableDomain.runFillBatch({
              mode: 'catch_up',
              targetSheetKeys: wave.sheetKeys,
              messageIndex: wave.endMessageIndex,
              source: 'auto_fill',
              signal: abortController.signal,
              buildMessages: (group, activeCatalog) =>
                buildMessagesForFill(group, activeCatalog, wave.endMessageIndex),
            });
            for (const res of waveResult.results) {
              totalStatements += res.statementsExecuted;
              totalChanges += res.totalChanges;
            }
            if (!waveResult.ok) {
              const firstError = waveResult.results.find(r => !r.ok)?.error;
              finishToast('error', firstError || `追平第 ${wave.waveIndex + 1} 波失败。`);
              return;
            }
          }
        } else {
          const batchSize = Math.max(1, Math.floor(manualBatchSize.value) || 1);
          const keyBatches: string[][] = [];
          for (let i = 0; i < targetKeys.length; i += batchSize) {
            keyBatches.push(targetKeys.slice(i, i + batchSize));
          }
          for (let batchIdx = 0; batchIdx < keyBatches.length; batchIdx += 1) {
            const batchKeys = keyBatches[batchIdx]!;
            if (abortController.signal.aborted) {
              const restored = await restoreBackupIfNeeded();
              finishToast(
                'warning',
                restored ? '手动填表任务已终止，已恢复执行前备份。' : '手动填表任务已由用户终止。',
              );
              return;
            }
            const fillResult = await tableDomain.runFillBatch({
              mode: 'manual',
              targetSheetKeys: batchKeys,
              source: 'manual_fill',
              signal: abortController.signal,
              buildMessages: (group, activeCatalog) => buildMessagesForFill(group, activeCatalog),
            });
            for (const res of fillResult.results) {
              totalStatements += res.statementsExecuted;
              totalChanges += res.totalChanges;
            }
            if (!fillResult.ok) {
              const restored = await restoreBackupIfNeeded();
              const firstError = fillResult.results.find(r => !r.ok)?.error;
              finishToast(
                'error',
                restored
                  ? `${firstError || '手动填表失败'}（已自动恢复执行前备份）`
                  : (firstError || `手动填表第 ${batchIdx + 1} 批失败。`),
              );
              return;
            }
          }
        }
      } else {
        const plans = buildFillGroupPlans(catalog, targetKeys);
        const plan = plans[0] ?? {
          groupKey: 'manual:default',
          sheetKeys: targetKeys,
          batchSize: manualBatchSize.value,
          contextDepth: depth,
        };
        const completion = await bridge.runtime.services.ai.complete({
          namespace: 'table-fill',
          role: 'table',
          signal: abortController.signal,
          messages: buildMessagesForFill(plan, catalog),
        });
        const applyResult = await tableDomain.applyAiFillResponse(completion.content, {
          targetSheetKeys: targetKeys,
          source: mode === 'catch_up' ? 'auto_fill' : 'manual_fill',
        });
        if (!applyResult.ok) {
          const restored = await restoreBackupIfNeeded();
          finishToast(
            'error',
            restored
              ? `${applyResult.error || '手动填表失败'}（已自动恢复执行前备份）`
              : (applyResult.error || '手动填表失败。'),
          );
          return;
        }
        totalStatements = applyResult.statementsExecuted;
        totalChanges = applyResult.totalChanges;
      }

      if (mode === 'manual') {
        refillBackupCatalog.value = null;
      }

      // Sync updated catalog back to target worldbook (resolving 'character' sentinel) and vector index.
      const updatedCatalog = tableDomain.getCatalog();
      if (updatedCatalog) {
        const isolationKey = bridge.runtime.services.settings.getActiveIsolationCode();
        if (host.isWorldbookAvailable()) {
          try {
            const rawTarget = readInjectionTargetSetting(sections);
            const resolvedBook = rawTarget === 'character'
              ? (await host.getCharacterWorldbookBinding()).primary
              : rawTarget;
            if (resolvedBook) {
              await bridge.runtime.services.worldbook.syncCatalogToWorldbook(
                updatedCatalog,
                resolvedBook,
                { isolationKey },
              );
            }
          } catch (syncErr) {
            logger.warn('[UDB-V3] worldbook sync after manual fill failed', syncErr);
          }
        }
        const chatId = host.getChatId() ?? '';
        if (chatId) {
          try {
            await bridge.runtime.services.vector.syncChronicleIndex({
              chatId,
              isolationKey,
              catalog: updatedCatalog,
            });
          } catch (vecErr) {
            logger.warn('[UDB-V3] vector sync after manual fill failed', vecErr);
          }
        }
      }

      finishToast(
        'success',
        mode === 'catch_up'
          ? `追平完成（${catchUpWaves.length} 波），共执行 ${totalStatements} 条 SQL（${totalChanges} 行受影响）。`
          : `手动填表完成，共执行 ${totalStatements} 条 SQL（${totalChanges} 行受影响）。`,
      );
    } catch (error) {
      const restored = await restoreBackupIfNeeded();
      if (abortController?.signal.aborted) {
        finishToast(
          'warning',
          restored ? '手动填表任务已终止，已恢复执行前备份。' : '手动填表任务已由用户终止。',
        );
      } else {
        logger.error('[UDB-V3] manual update failed', error);
        const msg = error instanceof Error ? error.message : '手动填表执行异常。';
        finishToast('error', restored ? `${msg}（已自动恢复执行前备份）` : msg);
      }
    } finally {
      abortController = null;
      notifyTableFillRunEnded();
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
    const backup = refillBackupCatalog.value;
    if (!backup) {
      toast.info('当前没有可恢复的重填状态。');
      return;
    }
    const bridge = getUiBridge();
    if (!bridge) {
      toast.error('运行时未绑定，无法恢复备份。');
      return;
    }
    try {
      const tableDomain = bridge.runtime.services.table;
      for (const { sheetKey, sheet } of getSortedSheets(backup)) {
        await tableDomain.upsertSheet(sheetKey, sheet);
      }
      refillBackupCatalog.value = null;
      refresh();
      toast.success('已恢复手动重填前的表格备份。', { muteable: false });
    } catch (error) {
      logger.error('[UDB-V3] restoreManualRefill failed', error);
      toast.error(`恢复重填备份失败：${error instanceof Error ? error.message : '未知错误'}`, { muteable: false });
    }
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
