import type { TableDataObject_ACU } from '../../shared/models/table-data';
import type { SqlMutationResult } from '../../shared/table-storage-provider';
import type { TableFillTargetGuard_ACU } from './table-fill-target-guard';
import { logError_ACU, logWarn_ACU } from '../../shared/utils';
import { currentChatFileIdentifier_ACU, currentJsonTableData_ACU, getCurrentIsolationKey_ACU, isAutoUpdatingCard_ACU, _set_currentJsonTableData_ACU } from '../runtime/state-manager';
import { ensureLegacyStorageMigratedBeforeWrite_ACU, persistTablesToChatMessage_ACU } from './table-service';
import { ensureStorageProviderReady_ACU, getRuntimeLifecycleEpoch_ACU, hydrateStorageProviderFromSnapshot_ACU, reloadStorageProvider } from './table-storage-strategy';
import { getCurrentStorageMode } from './storage-mode';
import { createCanonicalSnapshotEnvelope_ACU } from './canonical-snapshot-envelope';
import { runTableWriteTransaction_ACU, type TableWriteTransactionContext_ACU } from './table-write-transaction';
import { ensureNoActiveProvisionalBridgeForCurrentScope_ACU } from './manual-catch-up-provisional-bridge';
import { isAppendedOperationsWriteRejection_ACU, isCompatReadonlyWriteRejection_ACU } from './storage-frame-v2-replay';
import type { ReplaceExistingIncrementalOptions_ACU } from './storage-frame-v2-persist';
import type { ManualRefillSession_ACU } from './manual-refill-session';
import type { ManualRefillProgressV2_ACU, TableCheckpointV2_ACU, TableMutationOperationV2_ACU, TableMutationSourceV2_ACU, TableWriteConflictUnitV2_ACU } from './storage-frame-v2-types';
import { buildSqlSheetBatchOperations_ACU, rebindSqlMutationIdentifiers_ACU } from './sql-table-service';
import { notifyTableFillCommitted_ACU } from './table-fill-committed';
import {
  extractPendingSheetKeysFromWriteSet_ACU,
  hasRuntimeOnlyPendingSheets_ACU,
  markRuntimeOnlyPendingSheets_ACU,
  runRegisteredRuntimeOnlyPendingFlush_ACU,
} from './runtime-only-pending-state';

export interface TableUpdateCommitApplyContext_ACU {
  transactionContext: TableWriteTransactionContext_ACU;
  workingData: TableDataObject_ACU | null;
}

export interface TableUpdateCommitPersistOverride_ACU {
  beforePersist?: (tableData: TableDataObject_ACU) => Promise<{ rollback?: () => void | Promise<void> } | void> | { rollback?: () => void | Promise<void> } | void;
  targetMessageIndex?: number;
  targetSheetKeys?: string[] | null;
  updateGroupKeys?: string[] | null;
  trackingSheetKeys?: string[] | null;
  trackAsUpdate?: boolean;
  operations?: TableMutationOperationV2_ACU[];
  revisionWriteSet?: TableWriteConflictUnitV2_ACU[];
  forceCheckpoint?: boolean;
  checkpointReason?: TableCheckpointV2_ACU['reason'];
  manualRefillProgress?: ManualRefillProgressV2_ACU;
  replaceExistingIncremental?: ReplaceExistingIncrementalOptions_ACU;
  strictSave?: boolean;
}

export type TableUpdateCommitErrorCategory_ACU = 'model' | 'infrastructure' | 'precondition';

export interface TableUpdateCommitApplyResult_ACU<T> {
  success: boolean;
  value?: T;
  tableData?: TableDataObject_ACU;
  mutationResult?: SqlMutationResult;
  persist?: TableUpdateCommitPersistOverride_ACU;
  error?: string;
  errorCategory?: TableUpdateCommitErrorCategory_ACU;
  runtimeMutated?: boolean;
}

export interface RunTableUpdateCommitOptions_ACU {
  source: TableMutationSourceV2_ACU;
  reason: string;
  chatKey?: string;
  writeSet: TableWriteConflictUnitV2_ACU[];
  revisionWriteSet?: TableWriteConflictUnitV2_ACU[];
  isolationKey?: string;
  baseRevision?: string | null;
  workingDataMode?: 'clone' | 'none';
  initialData?: TableDataObject_ACU | null;
  targetMessageIndex: number;
  targetGuard?: TableFillTargetGuard_ACU;
  targetSheetKeys: string[] | null;
  updateGroupKeys?: string[] | null;
  trackingSheetKeys?: string[] | null;
  trackAsUpdate?: boolean;
  operations?: TableMutationOperationV2_ACU[];
  manualRefillProgress?: ManualRefillProgressV2_ACU;
  manualRefillSession?: ManualRefillSession_ACU;
  replaceExistingIncremental?: ReplaceExistingIncrementalOptions_ACU;
  strictSave?: boolean;
  manualCatchUpRunId?: string;
  performanceRunId?: string;
  performanceParentSpanId?: string;
  skipChatSave?: boolean;
  skipRuntimeOnlyPendingFlush?: boolean;
  applyMutatesRuntime?: boolean;
  commitMode?: 'persist_v2' | 'stage_only';
}

export interface RunTableUpdateCommitResult_ACU<T> {
  success: boolean;
  value?: T;
  tableData?: TableDataObject_ACU;
  mutationResult?: SqlMutationResult;
  saved?: boolean;
  messageIndex?: number;
  error?: string;
  errorCategory?: TableUpdateCommitErrorCategory_ACU;
}

class TableUpdateCommitError_ACU extends Error {
  constructor(message: string, readonly category: TableUpdateCommitErrorCategory_ACU) {
    super(message);
    this.name = 'TableUpdateCommitError';
  }
}

function cloneTableData_ACU(data: TableDataObject_ACU): TableDataObject_ACU {
  return JSON.parse(JSON.stringify(data));
}

function classifyPersistRejection_ACU(error: string | undefined): TableUpdateCommitErrorCategory_ACU {
  if (isAppendedOperationsWriteRejection_ACU(error)) return 'model';
  if (isCompatReadonlyWriteRejection_ACU(error)) return 'precondition';
  return 'infrastructure';
}

function normalizeSqlBindParams_ACU(params: (string | number | null)[] | undefined): (string | number | null)[][] | undefined {
  return Array.isArray(params) && params.length > 0 ? [params.map(value => value ?? null)] : undefined;
}

function assertPersistableRowIdentities_ACU(
  data: TableDataObject_ACU,
  reason: string,
  targetSheetKeys?: string[] | null,
): void {
  const scopedKeys = Array.isArray(targetSheetKeys) && targetSheetKeys.length > 0 ? new Set(targetSheetKeys) : null;
  for (const [sheetKey, sheet] of Object.entries(data)) {
    if (!sheetKey.startsWith('sheet_')) continue;
    if (scopedKeys && !scopedKeys.has(sheetKey)) continue;
    const content = (sheet as any)?.content;
    if (!Array.isArray(content) || content.length === 0) continue;
    const headers = content[0];
    if (!Array.isArray(headers) || String(headers[0] ?? '') !== 'row_id') {
      throw new Error(`[TableUpdateCommit] ${reason}: sheetKey=${sheetKey} 缺少 row_id 首列表头。`);
    }
    const rowIds = new Set<string>();
    for (let rowIndex = 1; rowIndex < content.length; rowIndex += 1) {
      const row = content[rowIndex];
      if (!Array.isArray(row)) {
        throw new Error(`[TableUpdateCommit] ${reason}: sheetKey=${sheetKey}, rowIndex=${rowIndex} 不是数组行。`);
      }
      const rowId = String(row[0] ?? '').trim();
      if (!rowId) {
        throw new Error(`[TableUpdateCommit] ${reason}: sheetKey=${sheetKey}, rowIndex=${rowIndex} 的 row_id 为空。`);
      }
      if (rowIds.has(rowId)) {
        throw new Error(`[TableUpdateCommit] ${reason}: sheetKey=${sheetKey}, rowIndex=${rowIndex} 的 row_id 重复：${rowId}。`);
      }
      rowIds.add(rowId);
    }
  }
}

const EXTERNAL_MUTATION_SOURCES_ACU: ReadonlySet<TableMutationSourceV2_ACU> = new Set([
  'manual_crud',
  'raw_sql_mutation',
  'raw_sql_batch',
]);

function resolveCommitScope_ACU(options: RunTableUpdateCommitOptions_ACU): { chatKey: string; isolationKey: string } {
  return {
    chatKey: String(options.chatKey ?? currentChatFileIdentifier_ACU ?? ''),
    isolationKey: String(options.isolationKey ?? getCurrentIsolationKey_ACU() ?? ''),
  };
}

function markRuntimeOnlyPendingAfterSkipChatSave_ACU(
  options: RunTableUpdateCommitOptions_ACU,
  revisionWriteSet: TableWriteConflictUnitV2_ACU[] | undefined,
  tableData: TableDataObject_ACU,
  preApplyData: TableDataObject_ACU | null,
): void {
  if (!EXTERNAL_MUTATION_SOURCES_ACU.has(options.source)) return;
  const candidate = extractPendingSheetKeysFromWriteSet_ACU(revisionWriteSet ?? options.writeSet);
  const postSheetKeys = Object.keys(tableData || {}).filter(key => key.startsWith('sheet_'));
  const preSheetKeys = Object.keys(preApplyData || {}).filter(key => key.startsWith('sheet_'));
  const postSheetKeySet = new Set(postSheetKeys);
  const deletedSheetKeys = (candidate.all ? preSheetKeys : candidate.sheetKeys)
    .filter(sheetKey => !postSheetKeySet.has(sheetKey));
  const pending = candidate.all
    ? { all: false, sheetKeys: postSheetKeys }
    : candidate;
  if (!pending.all && pending.sheetKeys.length === 0 && deletedSheetKeys.length === 0) return;
  markRuntimeOnlyPendingSheets_ACU(resolveCommitScope_ACU(options), {
    ...pending,
    deletedSheetKeys,
  });
}

async function flushRuntimeOnlyPendingBeforeCommit_ACU(options: RunTableUpdateCommitOptions_ACU): Promise<void> {
  if (options.skipChatSave || options.skipRuntimeOnlyPendingFlush) return;
  try {
    await runRegisteredRuntimeOnlyPendingFlush_ACU(resolveCommitScope_ACU(options), options.reason);
  } catch (error) {
    logWarn_ACU(`[TableUpdateCommit] ${options.reason}: 运行时未落盘变更写回聊天失败，继续本次提交。`, error);
  }
}

async function restoreRuntimeKeepingPendingWrites_ACU(
  options: RunTableUpdateCommitOptions_ACU,
  preApplySnapshot: TableDataObject_ACU | null,
): Promise<boolean> {
  if (!preApplySnapshot) return false;
  const scope = resolveCommitScope_ACU(options);
  if (!hasRuntimeOnlyPendingSheets_ACU(scope)) return false;
  if (String(currentChatFileIdentifier_ACU ?? '') !== scope.chatKey || String(getCurrentIsolationKey_ACU() ?? '') !== scope.isolationKey) {
    return false;
  }
  try {
    if (getCurrentStorageMode() === 'sqlite') {
      const envelope = createCanonicalSnapshotEnvelope_ACU({
        data: preApplySnapshot,
        chatIdentity: scope.chatKey,
        isolationKey: scope.isolationKey,
        storageMode: 'sqlite',
        lifecycleEpoch: getRuntimeLifecycleEpoch_ACU(),
        source: 'failed_commit_rollback',
      });
      if (!envelope) return false;
      const hydrated = await hydrateStorageProviderFromSnapshot_ACU(envelope);
      if (!hydrated.ok) return false;
    }
    _set_currentJsonTableData_ACU(cloneTableData_ACU(preApplySnapshot));
    logWarn_ACU(`[TableUpdateCommit] ${options.reason}: 提交失败，已把运行时恢复到提交前（保留尚未写回聊天的脚本写入）。`);
    return true;
  } catch (error) {
    logWarn_ACU(`[TableUpdateCommit] ${options.reason}: 按提交前快照恢复运行时失败，改为整体重载。`, error);
    return false;
  }
}

function assertNoActiveFillForExternalMutation_ACU(options: RunTableUpdateCommitOptions_ACU): void {
  if (!EXTERNAL_MUTATION_SOURCES_ACU.has(options.source)) return;
  if (!isAutoUpdatingCard_ACU) return;
  throw new TableUpdateCommitError_ACU(
    `[TableUpdateCommit] ${options.reason}: AI 填表正在进行中，已拒绝外部表格写入（source=${options.source}），请等待填表完成后重试。`,
    'precondition',
  );
}

function commitScopeIsCurrent_ACU(options: RunTableUpdateCommitOptions_ACU): boolean {
  return String(currentChatFileIdentifier_ACU || 'current-chat') === String(options.chatKey || 'current-chat')
    && String(getCurrentIsolationKey_ACU() || '') === String(options.isolationKey || '');
}

function assertExpectedCommitScope_ACU(
  options: RunTableUpdateCommitOptions_ACU,
  phase: string,
  targetMessageIndex: number = options.targetMessageIndex,
): void {
  if (options.targetGuard && !options.targetGuard.isCurrent(targetMessageIndex)) {
    throw new TableUpdateCommitError_ACU(
      `[TableUpdateCommit] ${options.reason}: ${phase} 检测到目标楼层已换成另一条回复（滑动或重新生成），已放弃本次填表结果。`,
      'precondition',
    );
  }
  if (!commitScopeIsCurrent_ACU(options)) {
    throw new TableUpdateCommitError_ACU(
      `[TableUpdateCommit] ${options.reason}: ${phase} 检测到聊天或隔离标识已切换，已拒绝提交。请在当前聊天重新执行填表。`,
      'precondition',
    );
  }
}

export async function runTableUpdateCommit_ACU<T>(
  options: RunTableUpdateCommitOptions_ACU,
  apply: (context: TableUpdateCommitApplyContext_ACU) => Promise<TableUpdateCommitApplyResult_ACU<T>> | TableUpdateCommitApplyResult_ACU<T>,
): Promise<RunTableUpdateCommitResult_ACU<T>> {
  options = { ...options, ...resolveCommitScope_ACU(options) };
  let requiresRuntimeReload = false;
  let preApplySnapshotForRollback: TableDataObject_ACU | null = null;
  try {
    assertNoActiveFillForExternalMutation_ACU(options);
    assertExpectedCommitScope_ACU(options, '提交前');
    const commitMode = options.commitMode ?? 'persist_v2';
    if (commitMode === 'stage_only') {
      return await runTableWriteTransaction_ACU({
        source: options.source,
        reason: options.reason,
        chatKey: options.chatKey,
        isolationKey: options.isolationKey ?? getCurrentIsolationKey_ACU(),
        writeSet: options.writeSet,
        baseRevision: options.baseRevision,
        workingDataMode: options.workingDataMode,
        initialData: options.initialData !== undefined ? options.initialData : currentJsonTableData_ACU,
      }, async (transactionContext, workingData) => {
        let commitRevisionWriteSet = options.revisionWriteSet;
        return transactionContext.runCommit(async () => {
          assertExpectedCommitScope_ACU(options, 'stage 应用前');
          const applied = await apply({ transactionContext, workingData });
          if (!applied.success || !applied.tableData) {
            throw new TableUpdateCommitError_ACU(applied.error || `${options.reason}: stage apply failed`, applied.errorCategory || 'infrastructure');
          }
          commitRevisionWriteSet = applied.persist?.revisionWriteSet ?? options.revisionWriteSet;
          _set_currentJsonTableData_ACU(cloneTableData_ACU(applied.tableData));
          return {
            success: true,
            value: applied.value,
            tableData: applied.tableData,
            mutationResult: applied.mutationResult,
            saved: false,
            messageIndex: undefined as number | undefined,
          };
        }, () => commitRevisionWriteSet);
      });
    }
    if (!options.manualCatchUpRunId) {
      const bridgeGate = await ensureNoActiveProvisionalBridgeForCurrentScope_ACU({
        chatKey: options.chatKey,
        isolationKey: options.isolationKey ?? getCurrentIsolationKey_ACU(),
      });
      if (!bridgeGate.ok) {
        return {
          success: false,
          error: (bridgeGate as { ok: false; error: string }).error,
          errorCategory: 'precondition',
        };
      }
    }
    const migration = await ensureLegacyStorageMigratedBeforeWrite_ACU(options.reason);
    if (!migration.success) {
      return {
        success: false,
        error: migration.error || '旧存储迁移失败，已阻止本次写入。',
        errorCategory: 'infrastructure',
      };
    }
    if (migration.migrated) {
      await reloadStorageProvider();
    }
    assertExpectedCommitScope_ACU(options, '迁移后');
    await flushRuntimeOnlyPendingBeforeCommit_ACU(options);
    assertExpectedCommitScope_ACU(options, '未落盘变更写回后');

    return await runTableWriteTransaction_ACU({
      source: options.source,
      reason: options.reason,
      chatKey: options.chatKey,
      isolationKey: options.isolationKey ?? getCurrentIsolationKey_ACU(),
      writeSet: options.writeSet,
      baseRevision: options.baseRevision,
      workingDataMode: options.workingDataMode,
      initialData: options.initialData !== undefined ? options.initialData : currentJsonTableData_ACU,
    }, async (transactionContext, workingData) => {
      let commitRevisionWriteSet = options.revisionWriteSet;
      return transactionContext.runCommit(async () => {
        let rollbackBeforePersist: (() => void | Promise<void>) | undefined;
        try {
          assertExpectedCommitScope_ACU(options, '应用前');
          const preApplyData = workingData
            ? cloneTableData_ACU(workingData)
            : options.initialData
              ? cloneTableData_ACU(options.initialData)
              : null;
          const liveDataBeforeApply = currentJsonTableData_ACU;
          preApplySnapshotForRollback = preApplyData;
          const reloadOnFailure = options.applyMutatesRuntime !== false && !options.skipChatSave;
          const applied = await apply({ transactionContext, workingData });
          if (!applied.success || !applied.tableData) {
            if (applied.runtimeMutated && reloadOnFailure) requiresRuntimeReload = true;
            throw new TableUpdateCommitError_ACU(applied.error || `${options.reason}: update apply failed`, applied.errorCategory || 'infrastructure');
          }
          if (reloadOnFailure) requiresRuntimeReload = true;

          let saved = true;
          let messageIndex: number | undefined;
          const persistOptions = applied.persist || {};
          const revisionWriteSet = persistOptions.revisionWriteSet ?? options.revisionWriteSet;
          const targetSheetKeys = persistOptions.targetSheetKeys !== undefined ? persistOptions.targetSheetKeys : options.targetSheetKeys;
          const operations = persistOptions.operations ?? options.operations;
          commitRevisionWriteSet = revisionWriteSet;
          const staged = persistOptions.beforePersist
            ? await persistOptions.beforePersist(applied.tableData)
            : undefined;
          if (staged && typeof staged.rollback === 'function') {
            rollbackBeforePersist = staged.rollback;
          }
          if (!options.skipChatSave) {
            const persistTargetIndex = persistOptions.targetMessageIndex ?? options.targetMessageIndex;
            assertExpectedCommitScope_ACU(options, '持久化前', persistTargetIndex);
            assertPersistableRowIdentities_ACU(applied.tableData, options.reason, targetSheetKeys);
            const saveResult = await persistTablesToChatMessage_ACU({
              targetMessageIndex: persistTargetIndex,
              targetSheetKeys,
              updateGroupKeys: persistOptions.updateGroupKeys !== undefined ? persistOptions.updateGroupKeys : (options.updateGroupKeys ?? null),
              trackingSheetKeys: persistOptions.trackingSheetKeys !== undefined ? persistOptions.trackingSheetKeys : (options.trackingSheetKeys ?? []),
              tableData: applied.tableData,
              trackAsUpdate: persistOptions.trackAsUpdate ?? options.trackAsUpdate ?? false,
              source: options.source,
              operations,
              revisionWriteSet,
              forceCheckpoint: persistOptions.forceCheckpoint,
              checkpointReason: persistOptions.checkpointReason,
              manualRefillProgress: persistOptions.manualRefillProgress ?? options.manualRefillProgress,
              ...(options.manualRefillSession ? { manualRefillSession: options.manualRefillSession } : {}),
              replaceExistingIncremental: persistOptions.replaceExistingIncremental ?? options.replaceExistingIncremental,
              strictSave: persistOptions.strictSave ?? options.strictSave,
              manualCatchUpRunId: options.manualCatchUpRunId,
              performanceRunId: options.performanceRunId,
              performanceParentSpanId: options.performanceParentSpanId,
              assumeCommitLock: true,
              transactionContext,
            });
            saved = saveResult.saved;
            messageIndex = saveResult.messageIndex;
            if (!saveResult.saved) {
              logWarn_ACU(`[TableUpdateCommit] persist failed after runtime update${reloadOnFailure ? '; reload after releasing transaction locks' : ''}: ${saveResult.error || 'unknown error'}`);
              throw new TableUpdateCommitError_ACU(
                saveResult.error || `${options.reason}: persist failed`,
                classifyPersistRejection_ACU(saveResult.error),
              );
            }
            if (!commitScopeIsCurrent_ACU(options)) {
              const message = `[TableUpdateCommit] ${options.reason}: 已写进原聊天，但存盘期间切换了聊天，没有带进当前聊天的表格。`;
              logWarn_ACU(message);
              return { success: false, error: message, errorCategory: 'precondition' as const };
            }
          } else {
            markRuntimeOnlyPendingAfterSkipChatSave_ACU(options, revisionWriteSet, applied.tableData, preApplyData);
          }

          requiresRuntimeReload = false;
          _set_currentJsonTableData_ACU(cloneTableData_ACU(applied.tableData));
          if (!options.skipChatSave && (persistOptions.trackAsUpdate ?? options.trackAsUpdate)
            && (options.source === 'auto_fill' || options.source === 'manual_fill' || options.source === 'group_fill')) {
            notifyTableFillCommitted_ACU({ before: liveDataBeforeApply, after: applied.tableData, sheetKeys: targetSheetKeys });
          }
          return {
            success: true,
            value: applied.value,
            tableData: applied.tableData,
            mutationResult: applied.mutationResult,
            saved,
            messageIndex,
          };
        } catch (error) {
          if (rollbackBeforePersist) await rollbackBeforePersist();
          throw error;
        }
      }, () => commitRevisionWriteSet);
    });
  } catch (error: any) {
    if (requiresRuntimeReload && !(await restoreRuntimeKeepingPendingWrites_ACU(options, preApplySnapshotForRollback))) {
      try {
        await reloadStorageProvider();
      } catch (reloadError) {
        logError_ACU(`[TableUpdateCommit] ${options.reason} failed to reload runtime after persistence failure:`, reloadError);
      }
    }
    const message = error?.message || String(error);
    const errorCategory: TableUpdateCommitErrorCategory_ACU = error instanceof TableUpdateCommitError_ACU
      ? error.category
      : 'infrastructure';
    if (errorCategory === 'infrastructure') {
      logError_ACU(`[TableUpdateCommit] ${options.reason} failed:`, error);
    } else {
      logWarn_ACU(`[TableUpdateCommit] ${options.reason} 已跳过（${errorCategory}）：${message} 统一指引：外部写入请等待 AI 填表完成后重试；范围校验失败请切回当前聊天重新执行填表。`, error);
    }
    return {
      success: false,
      error: message,
      errorCategory,
    };
  }
}

export interface RunSqliteRuntimeMutationCommitOptions_ACU<T> extends RunTableUpdateCommitOptions_ACU {
  sql: string;
  params?: (string | number | null)[];
  validate?: (input: { mutationResult: SqlMutationResult; tableData: TableDataObject_ACU }) => string | null;
  mapValue: (input: { mutationResult: SqlMutationResult; tableData: TableDataObject_ACU }) => T;
}

export async function runSqliteRuntimeMutationCommit_ACU<T>(
  options: RunSqliteRuntimeMutationCommitOptions_ACU<T>,
): Promise<RunTableUpdateCommitResult_ACU<T>> {
  return runTableUpdateCommit_ACU(options, async ({ workingData }) => {
    const provider = await ensureStorageProviderReady_ACU();
    const runtimeData = (workingData || currentJsonTableData_ACU) as TableDataObject_ACU | null;
    const runtimeSql = runtimeData
      ? rebindSqlMutationIdentifiers_ACU([options.sql], runtimeData)[0]
      : options.sql;
    const mutationResult = provider.executeMutation(runtimeSql, options.params);
    if (mutationResult.errors?.length) {
      return { success: false, error: mutationResult.errors.join(', '), mutationResult };
    }
    const tableData = mutationResult.syncedView ?? provider.getCurrentData();
    if (!tableData) {
      return { success: false, error: 'SQLite runtime data export failed', mutationResult };
    }
    const validationError = options.validate?.({ mutationResult, tableData: tableData as TableDataObject_ACU });
    if (validationError) {
      return { success: false, error: validationError, mutationResult, tableData: tableData as TableDataObject_ACU };
    }
    const runtimeOperations = options.operations ? undefined : buildSqlSheetBatchOperations_ACU(
      [runtimeSql],
      tableData as TableDataObject_ACU,
      {
        params: normalizeSqlBindParams_ACU(options.params),
        fallbackTargetSheetKeys: options.targetSheetKeys || undefined,
        allowSingleTargetFallback: true,
        keepLegacyForUnclassified: true,
        reason: 'manual_crud',
      },
    ).operations;
    return {
      success: true,
      value: options.mapValue({ mutationResult, tableData: tableData as TableDataObject_ACU }),
      tableData: tableData as TableDataObject_ACU,
      mutationResult,
      ...(runtimeOperations ? { persist: { operations: runtimeOperations } } : {}),
    };
  });
}
