/**
 * service/table/update-orchestrator.ts — 表格更新编排（service 层：纯业务逻辑）
 * 从 presentation/triggers/update-process.ts 提取。
 * service 层不驱动 UI，只返回结果/状态，presentation 层根据返回值自行决定 UI 操作。
 */

import { throwIfAborted_ACU } from '../../shared/abort-signal';
import { currentChatFileIdentifier_ACU, manualExtraHint_ACU, fillRunTargetsStillInPlace_ACU, getTableFillStopSeq_ACU, isAutoUpdatingCard_ACU, isTableFillRunCurrent_ACU, isTableFillStopRequested_ACU, latchTableFillStopRequestedSince_ACU, pendingFinalGenerationGreenlights_ACU, _set_isAutoUpdatingCard_ACU, _set_manualExtraHint_ACU, _set_wasStoppedByUser_ACU } from '../runtime/state-manager';
import { readIsolatedTagData_ACU } from '../../data/repositories/chat-message-data-repo';
import { callCustomOpenAI_ACU, RetryableAiResponseError_ACU } from '../ai/prompt-builder';
import type { TableFillToolStageResult_ACU } from '../ai/prompt-builder/table-fill-tool-rounds';
import type { TableFillRetryTurn_ACU } from '../ai/prompt-builder/table-fill-retry';
import { clearManualRefillSheetDataInRange_ACU, cleanupCheckpointVectorIndexManifestsAfterCommit_ACU, commitManualRefillSheetSnapshotInRangeAtomic_ACU, ensureManualCatchUpAnchorBeforeTarget_ACU, ensureV2BoundaryCheckpointForRetainedBuffer_ACU, establishManualRefillTemplateRoot_ACU, getChatArray_ACU, rollbackManualRefillRangeSnapshotAtomic_ACU, shouldRotateV2BoundaryCheckpointForRetainedBuffer_ACU } from '../chat/chat-service';
import type { ManualRefillRangeRollbackHandle_ACU } from '../chat/chat-service';
import { coreApisAreReady_ACU, currentJsonTableData_ACU, getCurrentIsolationKey_ACU, settings_ACU, _set_currentJsonTableData_ACU } from '../runtime/state-manager';
import { resolveManualUpdateBatchSize_ACU, resolveManualUpdateContextDepth_ACU } from './manual-update-settings';
import { ensureStableRowIdsForSheetContent_ACU, filterSheetKeysByTemplateScope_ACU, getChatSheetGuideDataForIsolationKey_ACU, getCurrentChatTemplateScopeState_ACU, getEffectiveSeedRowsForSheet_ACU, getGlobalTemplateSnapshotForCurrentProfile_ACU, resolveTemplateScope_ACU, sanitizeTemplateSnapshotForChat_ACU, shouldUseInitialSeedRows_ACU } from '../template/chat-scope';
import type { TemplateScope_ACU } from '../template/chat-scope';
import { loadAllChatMessages_ACU, updateReadableLorebookEntry_ACU } from '../worldbook/pipeline';
import type { TableUpdatePostCommitWarning_ACU } from '../../shared/post-commit-warnings';
export type { TableUpdatePostCommitWarning_ACU } from '../../shared/post-commit-warnings';
export { formatPostCommitWarnings_ACU } from '../../shared/post-commit-warnings';
import { logAutoFillSkip_ACU, logAutoFillStage_ACU } from '../../shared/trigger-diagnostics';
import { abortableDelay } from '../../shared/abortable-delay';
import { maskSensitiveText_ACU } from '../../shared/log-buffer';
import { enqueueSummaryVectorIndexFlush_ACU } from '../vector/summary-vector-index-flush-queue';
import {
  ensureSummaryVectorMirrorAfterTableFill_ACU,
  publishSummaryVectorMirrorRowRemovalSnapshotNow_ACU,
  rebuildCurrentSummaryVectorIndexNow_ACU,
  snapshotSummaryVectorMirrorExcludingRowsNow_ACU,
  type SummaryVectorMirrorRowRemovalSnapshot_ACU,
} from '../vector/summary-vector-index-rebuild-service';
import { getAggregatedSummaryVectorIndexSnapshot_ACU } from '../vector/summary-vector-index-state-service';
import { findSummaryTable_ACU } from '../vector/summary-vector-index-archive-service';
import { getCurrentWorldbookConfig_ACU } from '../settings/settings-readers';
import { getLatestV2FullCheckpointMessageIndex_ACU, resolveTableHistoryStateFromChat_ACU } from './table-history';
import { planManualCatchUpWaves_ACU, type ManualCatchUpPlan_ACU } from './manual-fill-planner';
import type { ManualRefillProgressV2_ACU } from './storage-frame-v2-types';
import type { ITableStorageProvider, SqlTableApplyScope_ACU } from '../../shared/table-storage-provider';
import type { TableDataObject_ACU } from '../../shared/models/table-data';
import { rebindSheetKeysThroughTableAliases_ACU, resolveHistoricalSheetKeyMigrations_ACU, SheetTableAliasResolutionError_ACU } from '../../shared/sql-read-resolver';
import { recoverProvisionalBridgeSession_ACU, hasActiveProvisionalBridgeAnywhere_ACU } from './manual-catch-up-provisional-bridge';
import {
  assembleBucketWorkingView_ACU,
  collectV2SchemaBoundaryIndices_ACU,
  commitStagedSheetsAtFullBoundaryAtomic_ACU,
  createTableFillStagingRunContext_ACU,
  planTableFillBoundaryStaging_ACU,
  publishVerifiedBoundaryHead_ACU,
  readOriginalFullFrameFingerprint_ACU,
  splitMessageIndicesAtSchemaBoundaries_ACU,
  type BoundarySegment_ACU,
  type TableFillBoundaryDiagnosticCode_ACU,
  type TableFillBoundaryStagingPlan_ACU,
  type TableFillStagingRunContext_ACU,
} from './table-fill-boundary-staging';
import { createTableFillStagingSession_ACU, type TableFillStagingSession_ACU } from './table-fill-staging-session';
import { getTableDataFingerprint_ACU } from './table-data-upgrade-audit';
import {
    advanceManualRefillSession_ACU, getManualRefillChatFingerprint_ACU, getManualRefillDataFingerprint_ACU,
    MANUAL_REFILL_CHAT_FINGERPRINT_PREFIX_ACU, readManualRefillSession_ACU, type ManualRefillSession_ACU,
} from './manual-refill-session';

import { isSummaryOrOutlineTable_ACU, logDebug_ACU, logError_ACU, logWarn_ACU, parseTableTemplateJson_ACU } from '../../shared/utils';
import { startRuntimePerformanceSpan_ACU } from '../../shared/runtime-performance';
import { showUiSurfaceToast_ACU } from '../../shared/ui-surface-registry';
import { createLorebookReadContext_ACU, type LorebookReadContext_ACU } from '../worldbook/read-context';

import { applyTableDelta_ACU, isDeltaTagData_ACU } from './table-delta';
import { resolveTableApiPresetOverride_ACU as resolveTableApiPresetOverrideFrom_ACU } from '../../shared/table-api-preset-override';
/** 按表名查表级 API 预设覆盖；空字符串表示使用全局 tableApiPreset。 */
function resolveTableApiPresetOverride_ACU(tableName: any): string {
    return resolveTableApiPresetOverrideFrom_ACU(settings_ACU.tableApiPresetOverridesByName, tableName);
}
import { checkIfFirstTimeInit_ACU, ensureLegacyStorageMigratedBeforeWrite_ACU } from './table-service';
import { assertSingleActiveFullCheckpointV2_ACU, assertWriteTargetNotBeforeReplayRoot_ACU, hasAnyV2Checkpoint_ACU } from './storage-frame-v2-persist';
import { parseAndApplyTableEditsToData_ACU, prepareAIInput_ACU } from '../ai/prompt-builder';
import { extractCompleteTableEditBlock_ACU, isSqlContent } from '../ai/prompt-builder/table-edit-parser';
import { buildGuidedBaseDataFromSheetGuide_ACU, getSortedSheetKeys_ACU } from '../template/chat-scope';
import { isSqliteMode } from './storage-mode';
import type { TableMutationOperationV2_ACU } from './storage-frame-v2-types';
import { applySqlEditsToTableDataSnapshot_ACU, assertNoHiddenPhysicalColumnMutations_ACU, buildSqlSheetBatchOperations_ACU, captureSqlTableApplyScope_ACU, extractRowIdsFromSqlSheetBatch_ACU, extractTableNamesFromStatements, mapSqlTableNamesToSheetKeys_ACU, normalizeSqlStatementsForRuntimeLog_ACU, rebindSqlMutationIdentifiers_ACU, splitSqlStatements, SqlRowIdMaterializationError_ACU, SqlRuntimeSchemaInvalidError_ACU, SqlRuntimeSchemaStaleError_ACU, SqlRuntimeSnapshotError_ACU } from './sql-table-service';
import { buildCompatReadonlyGuidance_ACU, hasStructuralReplayCompatibilityRepairs_ACU, hasUnanchoredReplayArtifactsForChatV2_ACU, loadTableStateFromFramesV2Detailed_ACU } from './storage-frame-v2-replay';
import { hasAnyTableLocksInCurrentScope_ACU } from '../runtime/helpers-table-lock';
import { createDetachedSqlTableService_ACU, ensureStorageProviderReady_ACU, getStorageProvider, reloadStorageProvider } from './table-storage-strategy';
import { applySpecialIndexSequenceToSummaryTables_ACU } from '../runtime/helpers-remaining';
import { isSameSheetHeader_ACU } from '../template/guide-metadata-overlay';
import { captureTableRuntimeRevisionForWriteSet_ACU, TableWriteChatSwitchedError_ACU } from './table-write-transaction';
import { runTableUpdateCommit_ACU, type TableUpdateCommitErrorCategory_ACU } from './table-update-commit';
import { notifyTableFillCommitted_ACU } from './table-fill-committed';
import { beginChatSaveCoalescing_ACU, confirmCoalescedChatSave_ACU, endChatSaveCoalescing_ACU } from '../../data/gateways/chat-gateway';
import { captureChatPositions_ACU } from '../../shared/chat-positions';
import { flushRuntimeOnlyPendingChanges_ACU } from './runtime-only-pending-flush';
import { commitPreparedV2Recovery_ACU, prepareV2Recovery_ACU } from './table-v2-recovery-service';
import { isV2TagData_ACU, resolveTableStorageStrategy_ACU } from './storage-strategy-resolver';
import { getHiddenChronicleRowIdsAfterBigSummaryInsert_ACU } from '../flight-mode/flight-mode-hidden-rows';
import { getCurrentFlightModeState_ACU, stageFlightModeHiddenRowIds_ACU } from '../flight-mode/flight-mode-state';
import { isAiFloor_ACU, isDataBearingMessage_ACU } from '../../shared/ai-floor';
import { stripHtmlCommentMarkersOutsideSqlLiterals_ACU } from './sql-protocol-markers';
import { captureTableFillTargetGuard_ACU, type TableFillTargetGuard_ACU } from './table-fill-target-guard';
import { watchTableFillTarget_ACU } from './table-fill-target-watch';

interface ManualRefillSummaryVectorCleanup_ACU {
    sourceTableKey: string;
    removedRowIds: string[];
}

function collectManualRefillSummaryVectorCleanup_ACU(targetMessageIndices: number[], targetSheetKeys: string[]): ManualRefillSummaryVectorCleanup_ACU[] {
    const tableData = currentJsonTableData_ACU || {};
    const summarySourceTableKeys = [...new Set(targetSheetKeys)].filter((sheetKey) => {
        const table = (tableData as any)[sheetKey];
        return !!table?.name && isSummaryOrOutlineTable_ACU(String(table.name));
    });
    if (summarySourceTableKeys.length === 0) return [];

    const sourceTableKeySet = new Set(summarySourceTableKeys);
    const removedRowIdsBySourceTable = new Map(summarySourceTableKeys.map((sheetKey) => [sheetKey, new Set<string>()]));
    // [整表重建] 无法从历史操作精确识别受影响 row_id 的纪要表：**不再中止整次重填**，改为「该表整表重建索引」
    // —— 把它的当前索引全部 row_id 一并排除，随后由索引重建流程重新建好。
    // 依据：①整表替换类操作（sheet_replace 等）天生没有行级信息；②交火索引是**派生数据**，多排除只会多一次
    // 重建，不会破坏表数据；③原实现的 throw 发生在破坏性清理**之前**，会让用户整次重填白做（上游 issue #18 第八条）。
    // 定向枚举成功的表仍走精确排除，不受影响。
    const rebuildWholeIndexTableKeys = new Set<string>();
    const markWholeIndexRebuild = (sheetKey: string): void => {
        if (sourceTableKeySet.has(sheetKey)) {
            rebuildWholeIndexTableKeys.add(sheetKey);
            logWarn_ACU(`[交火模式纪要索引] 手动重填清理无法精确识别纪要表 ${sheetKey} 的受影响 row_id，改为整表重建索引。`);
            return;
        }
        // 操作无法归属到具体表：对所有纪要表整表重建（保守方向：不会留下陈旧行）。
        summarySourceTableKeys.forEach((key) => rebuildWholeIndexTableKeys.add(key));
        logWarn_ACU('[交火模式纪要索引] 手动重填清理遇到无法归属的纪要表操作，改为整表重建索引。');
    };
    const chat = getChatArray_ACU();
    for (const messageIndex of targetMessageIndices) {
        const message = chat?.[messageIndex];
        const frame = readIsolatedTagData_ACU(message, getCurrentIsolationKey_ACU())?.storageFrame;
        for (const entry of Array.isArray(frame?.logEntries) ? frame.logEntries : []) {
            for (const operation of Array.isArray(entry?.operations) ? entry.operations : []) {
                const rowOperation = operation as { kind?: string; sheetKey?: string; rowId?: string };
                const kind = String(rowOperation.kind || '');
                const sheetKey = String(rowOperation.sheetKey || '');
                if (kind === 'row_upsert' || kind === 'row_delete') {
                    if (!sourceTableKeySet.has(sheetKey)) continue;
                    const rowId = String(rowOperation.rowId || '').trim();
                    if (!rowId) {
                        markWholeIndexRebuild(sheetKey);
                        continue;
                    }
                    removedRowIdsBySourceTable.get(sheetKey)!.add(rowId);
                    continue;
                }
                if (kind === 'meta_update') continue;
                if (kind === 'sql_sheet_batch') {
                    if (!sourceTableKeySet.has(sheetKey)) continue;
                    const extracted = extractRowIdsFromSqlSheetBatch_ACU(operation);
                    if (!extracted.ok) {
                        markWholeIndexRebuild(sheetKey);
                        continue;
                    }
                    extracted.rowIds.forEach((rowId) => removedRowIdsBySourceTable.get(sheetKey)!.add(rowId));
                    continue;
                }
                if (kind === 'sheet_replace' || kind === 'data_replace' || kind === 'sql_batch' || kind === 'table_edit_dsl') {
                    markWholeIndexRebuild(sheetKey);
                    continue;
                }
                if (sourceTableKeySet.has(sheetKey)) {
                    markWholeIndexRebuild(sheetKey);
                    continue;
                }
                if (!kind || !sheetKey) {
                    markWholeIndexRebuild(sheetKey);
                }
            }
        }
    }


    const aggregatedIndex = getAggregatedSummaryVectorIndexSnapshot_ACU();
    // 索引行按「层的 sourceTableKey」归属：聚合快照只保留最新一层的表身份，只按它判断会让
    // 其它纪要表被报成「整表重建」却只排除枚举集 —— 既然要整表重建，就必须真的排除该表全部索引行。
    const indexRowIdsBySourceTable = new Map<string, Set<string>>();
    for (const layer of aggregatedIndex?.layers || []) {
        const state = layer?.summaryVectorIndexState as any;
        const ownerTableKey = typeof state?.sourceTableKey === 'string' ? state.sourceTableKey : '';
        if (!ownerTableKey) continue;
        const bucket = indexRowIdsBySourceTable.get(ownerTableKey) || new Set<string>();
        for (const row of state.rows || []) {
            if (row?.status === 'removed') continue;
            const rowId = String(row?.rowId || '').trim();
            if (rowId) bucket.add(rowId);
        }
        indexRowIdsBySourceTable.set(ownerTableKey, bucket);
    }
    // 层里读不到该表的身份时回落到聚合快照（单一纪要表场景下两者等价）。
    const aggregatedIndexRowIds_ACU = (sourceTableKey: string): string[] => {
        const state = aggregatedIndex?.summaryVectorIndexState as any;
        if (state?.sourceTableKey !== sourceTableKey || !Array.isArray(state.rows)) return [];
        return state.rows
            .filter((row: any) => row?.status !== 'removed' && String(row?.rowId || '').trim())
            .map((row: any) => String(row.rowId));
    };
    // 整表排除要生效，必须满足两个前提：①排除集是按 rowId **全局**匹配的（selectRetainedVectorMirrorRows），
    // 跨表并入整表行号会误删镜像表里同号的活行；②整表排除靠「镜像被清空 ⇒ 随后的 initial 重建补回来」，
    // 而重建只服务 findSummaryTable_ACU() 认定的第一张纪要表。⇒ 只有「本次只清这一张纪要表、且它就是那张表」
    // 时整表排除才既有效又安全；其余情况保持精确排除并如实记录，不谎报整表重建。
    const mirrorRebuildTableKey = findSummaryTable_ACU()?.summaryKey || '';
    const wholeIndexRebuildAllowed = summarySourceTableKeys.length === 1 && summarySourceTableKeys[0] === mirrorRebuildTableKey;
    return summarySourceTableKeys.map((sourceTableKey) => {
        const enumerated = Array.from(removedRowIdsBySourceTable.get(sourceTableKey) || []);
        const layerRowIds = Array.from(indexRowIdsBySourceTable.get(sourceTableKey) || []);
        const indexRowIds = layerRowIds.length > 0 ? layerRowIds : aggregatedIndexRowIds_ACU(sourceTableKey);
        // 定向枚举为空的兜底沿用原意图（原有索引在、却一条都没识别出来 ⇒ 不能默认「无需清理」），
        // 只是处置从「中止」改成「整表重建」。
        const rebuildWholeIndex = rebuildWholeIndexTableKeys.has(sourceTableKey)
            || (enumerated.length === 0 && indexRowIds.length > 0);
        if (!rebuildWholeIndex) return { sourceTableKey, removedRowIds: enumerated.sort() };
        if (!rebuildWholeIndexTableKeys.has(sourceTableKey)) {
            logWarn_ACU(`[交火模式纪要索引] 手动重填清理未能从目标范围识别纪要表 ${sourceTableKey} 的 row_id（索引在、证据为空），改为整表重建索引。`);
        }
        if (!wholeIndexRebuildAllowed) {
            logWarn_ACU(`[交火模式纪要索引] 本次不整表排除纪要表 ${sourceTableKey} 的索引行：整表排除依赖「镜像被清空 ⇒ 首张纪要表 initial 重建补回」，前提是「本次只清这一张纪要表且它就是镜像所属表 ${mirrorRebuildTableKey || '未识别'}」，本次清理了 ${summarySourceTableKeys.length} 张纪要表（首张 ${summarySourceTableKeys[0] || '无'}）；而排除集在镜像侧是按 rowId 全局匹配的，跨表并入整表行号会误删镜像表的同号活行。该表索引行待其自身完整重建时收敛。`);
            return { sourceTableKey, removedRowIds: enumerated.sort() };
        }
        return { sourceTableKey, removedRowIds: [...new Set([...enumerated, ...indexRowIds])].sort() };
    });
}

function collectManualRefillExcludedSummaryRowIds_ACU(cleanups: ManualRefillSummaryVectorCleanup_ACU[]): string[] {
    // 排除行按 rowId 合并，镜像快照只使用第一张纪要表。
    // 若两张纪要表有相同 rowId，另一张表的排除项也会匹配当前镜像。
    return [...new Set(cleanups.flatMap((cleanup) => cleanup.removedRowIds.map((rowId) => String(rowId || '').trim()).filter(Boolean)))].sort();
}

async function snapshotManualRefillSummaryVectors_ACU(
    cleanups: ManualRefillSummaryVectorCleanup_ACU[],
): Promise<SummaryVectorMirrorRowRemovalSnapshot_ACU | null> {
    const excludedRowIds = collectManualRefillExcludedSummaryRowIds_ACU(cleanups);
    if (excludedRowIds.length === 0) return null;
    const worldbook = getCurrentWorldbookConfig_ACU();
    if (worldbook.summaryVectorIndexModeEnabled !== true) return null;
    if (worldbook.summaryVectorMirrorEnabled === false) return null;
    return snapshotSummaryVectorMirrorExcludingRowsNow_ACU({
        excludedRowIds,
        sourceTableKey: cleanups[0]?.sourceTableKey,
    });
}

async function publishManualRefillSummaryVectors_ACU(
    snapshot: SummaryVectorMirrorRowRemovalSnapshot_ACU | null,
): Promise<void> {
    if (!snapshot) return;
    const result = await publishSummaryVectorMirrorRowRemovalSnapshotNow_ACU(snapshot);
    if (!result.success) {
        throw new Error(result.errors.join('; ') || result.reason || '纪要表清理后交火索引发布失败。');
    }
}

function findModifiedSummaryTableKey_ACU(tableData: Record<string, any>, modifiedKeys: string[]): string | undefined {
    return modifiedKeys.find((sheetKey) => {
        const table = tableData?.[sheetKey];
        return !!table?.name && isSummaryOrOutlineTable_ACU(String(table.name));
    });
}

/**
 * 填表完成后的向量收尾：
 * - 手动重填完成必须按当前纪要表 rebuild_repair。清楼层后 head 仍可能带着旧 rowId，
 *   ensure 会因 vector_data_present 跳过，flush 又把这些 id 当成 alreadyMirrored，快照不会更新。
 * - 自动填表：当前环境没有任何交火向量镜像时直接 initial 重建；已有镜像时再按改动过的纪要表入队增量 flush。
 */
export async function runSummaryVectorFollowupAfterTableFill_ACU(options: {
    tableData: Record<string, any>;
    modifiedKeys: string[];
    sourceTableKeys?: string[];
    targetMessageIndex?: number;
    reason: string;
}): Promise<void> {
    if (options.reason === 'manual_refill_complete') {
        const worldbook = getCurrentWorldbookConfig_ACU();
        if (worldbook.summaryVectorIndexModeEnabled !== true) return;
        if (worldbook.summaryVectorMirrorEnabled === false) return;
        try {
            const result = await rebuildCurrentSummaryVectorIndexNow_ACU({ reason: 'rebuild_repair' });
            if (!result.success) {
                logWarn_ACU(`[交火模式纪要索引] 手动重填完成后交火索引重建失败：${result.errors.join('; ') || result.reason || 'unknown'}`);
            }
        } catch (error: any) {
            logWarn_ACU('[交火模式纪要索引] 手动重填完成后交火索引重建异常:', error?.message || error);
        }
        return;
    }

    const ensured = await ensureSummaryVectorMirrorAfterTableFill_ACU();
    if (ensured.attempted) return;
    if (getCurrentWorldbookConfig_ACU().summaryVectorIndexModeEnabled !== true) return;

    const sourceTableKeys = options.sourceTableKeys?.length
        ? [...new Set(options.sourceTableKeys.filter(Boolean))]
        : [findModifiedSummaryTableKey_ACU(options.tableData, options.modifiedKeys)].filter((key): key is string => !!key);

    for (const sourceTableKey of sourceTableKeys) {
        const result = await enqueueSummaryVectorIndexFlush_ACU({
            sourceTableKey,
            reason: options.reason,
        });
        if (result.skipped) {
            logWarn_ACU(`[交火模式纪要索引] 填表完成后防抖归档被跳过：${result.reason || 'unknown'}, scopeKey=${result.scopeKey || ''}`);
            continue;
        }
        if (result.queued) {
            logDebug_ACU(`[交火模式纪要索引] 填表完成后已入队防抖归档, scopeKey=${result.scopeKey}, debounceUntil=${result.debounceUntil}`);
        }
    }
}

// ============================================================
// 类型定义：返回值 + 进度事件（service 层不驱动 UI）
// ============================================================

/** 卡片更新进度事件阶段 */
export type CardUpdatePhase =
    | 'preparing'        // 准备 AI 输入
    | 'calling_ai'       // 调用 AI（含重试信息）
    | 'parsing'          // 解析 AI 返回
    | 'saving'           // 保存到聊天记录
    | 'chunk_done'       // 分块处理成功（import 模式）
    | 'complete'         // 完成
    | 'retry'            // 重试中
    | 'error';           // 出错

/** 卡片更新进度事件 */
export interface CardUpdateProgressEvent {
    phase: CardUpdatePhase;
    attempt?: number;
    maxRetries?: number;
    message?: string;
    currentBatch?: number;
    totalBatches?: number;
}

/** 批处理进度上下文 */
export interface BatchUpdateProgressContext {
    currentBatch: number;
    totalBatches: number;
    batchBaseSnapshot?: Record<string, any>;
    planOwnsHistoryCleanup?: boolean;
    stopSeqAtStart?: number;
}


/**
 * 表格已提交后刷新可读世界书：失败只记成告警，不算填表失败、也不触发重试
 * （否则用户看到「填表失败」而表格其实已存上；上游 issue #34）。
 */
export async function refreshCommittedWorldbook_ACU(tableData: Record<string, any>): Promise<TableUpdatePostCommitWarning_ACU[]> {
    try {
        await updateReadableLorebookEntry_ACU(true, false, null, tableData);
        return [];
    } catch (error: any) {
        const reason = sanitizeRetryFeedback_ACU(error?.message || String(error), MAX_WARN_ERROR_LENGTH_ACU);
        const message = `表格已保存，但世界书刷新失败：${reason}。请仅重试世界书同步，无需重新填表。`;
        logWarn_ACU(`[TableUpdate] ${message}`);
        return [{ code: 'worldbook_sync_failed', message }];
    }
}

/** executeCardUpdateCore 的返回值 */
export interface CardUpdateResult {
    success: boolean;
    modifiedKeys: string[];
    /** 仅在提交后刷新失败时出现；success 与 modifiedKeys 仍表示表格变更结果。 */
    postCommitWarnings?: TableUpdatePostCommitWarning_ACU[];
    tableData?: Record<string, any>;
    error?: string;
    errorCategory?: TableUpdateCommitErrorCategory_ACU;
    aborted?: boolean;
    /**
     * 面向 UI/恢复诊断的稳定失败分类；不得解析 error 文案。
     * 与 ManualUpdateResult.diagnosticCode 同一套治理约定。
     */
    diagnosticCode?: WriteTargetAdmissionDiagnosticCode_ACU;
    /** 稳定结构化诊断上下文（与 diagnosticCode 成对出现）。 */
    diagnostic?: WriteTargetAdmissionDiagnostic_ACU;
}

/** processUpdatesBatch 的返回值 */
export interface BatchUpdateResult {
    success: boolean;
    postCommitWarnings?: TableUpdatePostCommitWarning_ACU[];
    failedBatch?: number;
    error?: string;
    /** 稳定失败分类，供 UI 与日志按 code 判断，不解析 error 文案。 */
    diagnosticCode?: WriteTargetAdmissionDiagnosticCode_ACU;
    /** 稳定结构化诊断上下文（与 diagnosticCode 成对出现）。 */
    diagnostic?: WriteTargetAdmissionDiagnostic_ACU;
}

/** 写目标回放根准入诊断码（稳定契约，禁止改字符串值）。 */
export type WriteTargetAdmissionDiagnosticCode_ACU =
    | 'write_target_before_replay_root'
    | 'staging_runner_unavailable';

/** 写目标回放根准入的稳定结构化诊断字段。 */
export interface WriteTargetAdmissionDiagnostic_ACU {
    /** 准入发生时所在的执行路径。 */
    executionPath: 'legacy_auto' | 'grouped_auto' | 'manual' | 'import';
    /** 本次写目标楼层。 */
    targetMessageIndex: number;
    /** 最新 V2 full checkpoint（replay 根）楼层；无根时为 -1。 */
    latestReplayRootIndex: number;
    /** 分组 id（自动 grouped/staging 路径），非分组路径为 0。 */
    groupId?: number;
    /** 是否需要边界 staging（跨 replay 根）。 */
    requiresBoundaryStaging?: boolean;
}

/** orchestrateManualUpdate 的返回值 */
export interface ManualUpdateResult {
    success: boolean;
    error?: string;
    postCommitWarnings?: TableUpdatePostCommitWarning_ACU[];
    /** 是否触发了自动合并 */
    checkpointWarning?: string;
    outcome?: 'complete' | 'no_work' | 'stopped' | 'sync_pending' | 'blocked' | 'integrity_failed' | 'progress_metadata_failed';
    committedBucketCount?: number;
    /**
     * 真正写入过表数据的批次计数（依据 applyResult.modifiedKeys 非空，即解析器报告改动过表/行）。
     * committedBucketCount 含「零 operation 的伪提交」——persist 对「零 operation + 有填表事件」
     * 仍返回 saved:true，帧里只有进度/事件，没有表数据；UI 只能按本计数宣称「已保留数据」，
     * 否则会把伪提交说成已保留成果（上游 issue #18 第三条）。
     * 口径边界：只初始化建表（keysToSave 含 initializedKeys 而 modifiedKeys 为空）的批次不计入，
     * 即本计数只会**少报**、不会把没写数据的批次算成写了——UI 因此是「宁少说不多说」的方向。
     */
    committedDataBucketCount?: number;
    /** 是否至少有一个 bucket 已严格提交到聊天记录。 */
    dataCommitted?: boolean;
    /** 至少一次终态 bounded replay 已确认可读取已提交状态。 */
    replayVerified?: boolean;
    /** terminal manualRefillProgress 是否已严格保存。 */
    terminalProgressSaved?: boolean;
    /**
     * 手动重填失败时是否已回滚清理（仅零提交失败会发生）。
     * true 表示聊天里的旧数据已按清理前快照完整恢复并落盘——UI 必须如实告知用户，
     * 否则用户会以为数据已删（上游 issue #18 第四条）。
     */
    rolledBackCleanup?: boolean;
    /** 面向 UI/恢复诊断的稳定失败分类；不得依赖错误文案解析。 */
    diagnosticCode?: 'anchor_preflight_blocked' | 'replay_anchor_missing' | 'replay_missing_selected_sheet' | 'replay_requires_checkpoint_convergence' | 'replay_data_mismatch' | 'replay_failed' | 'catch_up_migration_failed' | 'catch_up_migration_reload_failed' | 'catch_up_migration_changed_topology' | 'catch_up_runtime_changed_after_confirmation' | 'catch_up_chat_changed_after_confirmation' | 'catch_up_chat_changed_before_ai' | 'provisional_bridge_required' | 'provisional_baseline_unreconstructable' | 'provisional_bridge_conflict' | 'bridge_finalize_failed' | 'bridge_replay_mismatch' | 'provisional_recovery_required' | 'stale_bucket_after_boundary_checkpoint' | 'staging_plan_failed' | 'boundary_commit_failed' | TableFillBoundaryDiagnosticCode_ACU;
    catchUpPlan?: ManualCatchUpPlan_ACU;
}

export interface ManualCatchUpPlanningResult_ACU {
    success: boolean;
    error?: string;
    plan?: ManualCatchUpPlan_ACU;
}

/**
 * 跨 full checkpoint staging 的收尾：把 run 级目标表 overlay 原子折叠回原正式根，
 * 再把候选 replay 验证过的 head 快照发布到 runtime，最后释放 detached staging 会话。
 * 汇合失败同样要释放会话（detached SQLite 不能泄漏），只是不发布 runtime。
 */
async function settleStagedBoundaryAndPublish_ACU(
    stagingRun: TableFillStagingRunContext_ACU,
    originalFullIndex: number,
    session: TableFillStagingSession_ACU | null,
    manualRefillSession?: ManualRefillSession_ACU,
    isAborted?: () => boolean,
): Promise<{ ok: true } | { ok: false; error: string; committed?: true; diagnosticCode?: ManualUpdateResult['diagnosticCode'] }> {
    const before = currentJsonTableData_ACU;
    const commitResult = await commitStagedSheetsAtFullBoundaryAtomic_ACU(stagingRun.runId, {
        chatKey: stagingRun.chatKey,
        isolationKey: stagingRun.isolationKey,
        originalFullIndex,
        originalFullFingerprint: stagingRun.originalFullFingerprint,
        templateFingerprint: stagingRun.templateFingerprint,
        stagedSnapshot: stagingRun.overlay.sheets,
        targetSheetKeys: stagingRun.targetSheetKeys,
        ...(manualRefillSession ? { manualRefillSession } : {}),
        ...(isAborted ? { isAborted } : {}),
    });
    if (commitResult.ok === false) {
        await session?.discard();
        return {
            ok: false,
            error: commitResult.error,
            diagnosticCode: commitResult.diagnosticCode ?? 'boundary_commit_failed',
        };
    }
    const published = await publishVerifiedBoundaryHead_ACU({
        verifiedHeadSnapshot: commitResult.verifiedHeadSnapshot,
        chatKey: stagingRun.chatKey,
        isolationKey: stagingRun.isolationKey,
    });
    if (published.ok && currentJsonTableData_ACU) {
        notifyTableFillCommitted_ACU({ before, after: currentJsonTableData_ACU, sheetKeys: stagingRun.targetSheetKeys });
    }
    await session?.discard();
    if (published.ok === false) return { ...published, committed: true };
    return { ok: true };
}

export interface GroupFillJob_ACU {
    groupKey: string;
    groupId: number;
    batchNumber: number;
    targetSheetKeys: string[] | null;
    messagesForContext: any[];
    saveTargetIndex: number;
    updateMode: string;
    requestOptions: Record<string, any> | null;
    baseSnapshot: Record<string, any>;
    baseRevision?: string | null;
    isImportMode?: boolean;
    /** AI 请求发起前锁定的提交作用域；后续不得重新读取全局当前聊天。 */
    chatKey?: string;
    isolationKey?: string;
    templateScope?: TemplateScope_ACU;
    sqlApplyScope?: SqlTableApplyScope_ACU;
    /** 与提交阶段同一个目标楼层守卫：失效时不发请求，在途请求随删楼 / 滑动事件中止。导入模式不带。 */
    targetGuard?: Pick<TableFillTargetGuard_ACU, 'isCurrent'>;
    performanceRunId?: string;
    performanceParentSpanId?: string;
}

export interface GroupFillResponse_ACU {
    success: boolean;
    attempt: number;
    job: GroupFillJob_ACU;
    aiResponse?: string;
    /** 本组最后一次可读的原回复（正文 + 工具参数），供统一提交失败后的重试回灌。 */
    rawAiResponse?: string;
    /** 本组至今的纠错历史（不含本次成功的回复）。 */
    retryHistory?: TableFillRetryTurn_ACU[];
    tableEditText?: string;
    error?: string;
    rawError?: string;
    errorCategory?: TableUpdateCommitErrorCategory_ACU;
    continuationExhausted?: boolean;
    aborted?: boolean;
}

export interface UnifiedApplyAttempt_ACU {
    saveTargetIndex: number;
    responseCount: number;
    attempt: number;
    error?: string;
}

interface FillExecutionScope_ACU {
    isCurrent: () => boolean;
    chatKey: string;
    isolationKey: string;
    promptMessages: any[];
    /** 与 promptMessages 同一时刻冻结的楼层身份：写回前目标楼层换成另一条回复就放弃结果。 */
    targetGuard: TableFillTargetGuard_ACU;
    templateScope: TemplateScope_ACU;
    sqlApplyScope?: SqlTableApplyScope_ACU;
}

function buildTemplateScopeFromData_ACU(data: Record<string, any> | null | undefined): TemplateScope_ACU {
    if (!data || typeof data !== 'object') return null;
    const sheetKeys = new Set<string>();
    const sheets: Record<string, any> = {};
    Object.keys(data).forEach(sheetKey => {
        if (!sheetKey.startsWith('sheet_') || !data[sheetKey] || typeof data[sheetKey] !== 'object') return;
        sheetKeys.add(sheetKey);
        sheets[sheetKey] = data[sheetKey];
    });
    // 空集合表示“已确认无活动表”（SQL 活动模板投影后全部被过滤），绝不能折叠成 null：
    // null 在契约中表示“范围未知、不过滤”，会把所有运行时表重新放进来。
    return { sheetKeys, sheets };
}

function resolveManualRefillTemplateData_ACU(chat: any[], isolationKey: string): Record<string, any> | null {
    const scopedState = getCurrentChatTemplateScopeState_ACU({ chat, isolationKey });
    const globalSnapshot = scopedState ? null : getGlobalTemplateSnapshotForCurrentProfile_ACU();
    const effectiveTemplate = scopedState?.templateObj || scopedState?.templateStr
        || globalSnapshot?.templateObj || globalSnapshot?.templateStr;
    const snapshot = sanitizeTemplateSnapshotForChat_ACU(effectiveTemplate || null);
    if (!snapshot?.templateObj || typeof snapshot.templateObj !== 'object' || Array.isArray(snapshot.templateObj)) {
        return null;
    }
    return snapshot.templateObj as Record<string, any>;
}

function capturePromptMessageSnapshot_ACU(messages: any[]): any[] {
    return messages.map(message => {
        if (!message || typeof message !== 'object') return {};
        return {
            is_user: message.is_user === true,
            ...(typeof message.name === 'string' ? { name: message.name } : {}),
            ...(typeof message.mes === 'string' ? { mes: message.mes } : {}),
            ...(typeof message.message === 'string' ? { message: message.message } : {}),
        };
    });
}

/**
 * AI 请求前捕获请求级执行作用域：
 * - 模板上下文（stripped / with rows / active sheet keys）
 * - live SQLite provider 的 runtime schema 冻结视图（窄 schema + digest + 完整 runtimeData）
 *
 * schema 冻结失败（provider 未 ready / 导出失败 / 解析失败）时，不在捕获阶段抛错冒泡
 * （调用点控制流复杂），而是把结构化失败标记写入 scope.runtimeSchemaFailure；所有
 * 消费方必须在使用 scope 前检查并 fail-closed。绝不回退 baseSnapshot 冒充 live schema。
 */
async function captureFillExecutionScope_ACU(
    performanceContext?: { runId?: string; parentSpanId?: string },
): Promise<FillExecutionScope_ACU> {
    const performanceSpan = startRuntimePerformanceSpan_ACU('fill-execution-scope-capture', {
        ...performanceContext,
        settings: settings_ACU,
        metrics: { sqlite: isSqliteMode() },
    });
    const chatKey = String(currentChatFileIdentifier_ACU || 'current-chat');
    const isolationKey = getCurrentIsolationKey_ACU();
    const liveChat = getChatArray_ACU() || [];
    const firstMessage = liveChat[0];
    const isCurrent = () => String(currentChatFileIdentifier_ACU || 'current-chat') === chatKey
        && getCurrentIsolationKey_ACU() === isolationKey && getChatArray_ACU()?.[0] === firstMessage;
    // 提示词和写回目标须在同一次读取中冻结。等待期间滑动回复后，重新取目标会把旧输入的结果写到新楼。
    const promptMessages = capturePromptMessageSnapshot_ACU(liveChat);
    // 与 promptMessages 同一时刻（下面的 await 之前）冻结：否则等待期间滑动，基线会变成新回复
    const targetGuard = captureTableFillTargetGuard_ACU(liveChat, () => getChatArray_ACU() || []);
    let sqlApplyScope: SqlTableApplyScope_ACU | undefined;
    if (isSqliteMode()) {
        let runtimeData: TableDataObject_ACU | null = null;
        let runtimeSchemaFailure: SqlTableApplyScope_ACU['runtimeSchemaFailure'] | undefined;
        try {
            const provider = await ensureStorageProviderReady_ACU();
            if (provider.mode !== 'sqlite') {
                runtimeSchemaFailure = { code: 'provider_unavailable', message: 'SQLite 模式需要 SQLite provider，当前未就绪。' };
            } else {
                runtimeData = provider.getCurrentData();
                if (!runtimeData) {
                    runtimeSchemaFailure = { code: 'SQL_RUNTIME_SCHEMA_INVALID_ACU', message: 'SQLite runtime 未导出表格数据，无法冻结 schema。' };
                }
            }
        } catch (e: any) {
            runtimeSchemaFailure = { code: 'provider_unavailable', message: `SQLite 运行时未就绪，已阻止本轮填表：${String(e?.message || e)}` };
        }
        sqlApplyScope = captureSqlTableApplyScope_ACU({ chat: liveChat, isolationKey, runtimeData });
        if (runtimeSchemaFailure) {
            sqlApplyScope = { ...sqlApplyScope, runtimeSchemaFailure };
        }
    }
    const templateScope = sqlApplyScope
        ? buildTemplateScopeFromData_ACU(sqlApplyScope.templateData)
        : resolveTemplateScope_ACU(isolationKey);
    const result = { chatKey, isolationKey, isCurrent, promptMessages, targetGuard, templateScope, sqlApplyScope };
    performanceSpan.end({ messageCount: liveChat.length });
    return result;
}

interface ManualRuntimeUpdateGroup_ACU {
    indices: number[];
    batchSize: number;
    groupId: number;
    sheetKeys: string[];
    requestOptions: Record<string, any> | null;
}

export interface GroupedRuntimeUpdateGroup_ACU {
    key: string;
    groupId: number;
    indices: number[];
    batchSize: number;
    sheetKeys: string[];
    requestOptions: Record<string, any> | null;
    /**
     * 仅供“按 wave 追平”使用的基底边界下界。
     * 实际边界取 max(本值, bucketFirstMessageIndex - 1)，因此同一 wave 内的
     * 后续 bucket 仍能看到前一 bucket 刚提交的增量。
     */
    mergeBaseMaxMessageIndex?: number;
}

interface PlannedGroupedRuntimeJob_ACU {
    group: GroupedRuntimeUpdateGroup_ACU;
    batchNumber: number;
    firstMessageIndexOfBatch: number;
    lastMessageIndexOfBatch: number;
    messageIndices: number[];
    saveTargetIndex: number;
    updateMode: string;
}

const MAX_RETRY_FEEDBACK_LENGTH_ACU = 500;
const MAX_WARN_ERROR_LENGTH_ACU = 800;

class ModelOutputRetryError_ACU extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'ModelOutputRetryError';
    }
}

class UpdateAttemptError_ACU extends Error {
    constructor(message: string, readonly category: TableUpdateCommitErrorCategory_ACU) {
        super(message);
        this.name = 'UpdateAttemptError';
    }
}

/**
 * 填表重试反馈脱敏 + 限长。
 * 密钥形态（Authorization 头、Bearer/Basic 长令牌、api_key=/cookie= 等
 * 裸键值、?key= 查询参数、裸 sk-/AIza）统一走 shared 的 maskSensitiveText_ACU——
 * 此前本函数自带一份平行清单（漏裸 sk-，?key= 只认 api_key= 变体）。
 * 这里只保留重试反馈专用处理：协议标记剥离、URL 整体抹除（比 shared 更严的口径，
 * 保留）、控制/零宽字符清理、空白折叠与限长。
 */
function sanitizeRetryFeedback_ACU(value: unknown, maxLength = MAX_RETRY_FEEDBACK_LENGTH_ACU): string {
    return maskSensitiveText_ACU(String(value || ''))
        .replace(/<!--\s*(?:SQL_ERROR_FEEDBACK|UNIFIED_GROUP_ERROR_FEEDBACK)\s*-->/gi, '')
        .replace(/(https?:\/\/)[^\s/@:]+:[^\s/@]+@/gi, '$1[REDACTED]@')
        .replace(/https?:\/\/[^\s]+/gi, '[REDACTED_URL]')
        .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
        .replace(/[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g, '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, maxLength);
}

function formatGroupAttemptLabel_ACU(job: GroupFillJob_ACU): string {
    return `groupId=${job.groupId},batch=${job.batchNumber},targets=${job.targetSheetKeys?.length || 0}`;
}

function formatGroupReference_ACU(group: Pick<GroupedRuntimeUpdateGroup_ACU, 'groupId' | 'sheetKeys'>): string {
    return `groupId=${group.groupId},targets=${group.sheetKeys?.length || 0}`;
}

function formatResponseGroupReference_ACU(response: GroupFillResponse_ACU): string {
    return formatGroupAttemptLabel_ACU(response.job);
}

// ============================================================
// 核心业务函数
// ============================================================

/**
 * 加载批次基础数据：从聊天记录中为每个表格查找最新数据
 * 纯业务逻辑，不涉及任何 UI 操作
 */
/**
 * [辅助] 从聊天记录加载旧数据覆盖 sheet 后，恢复指导表基底中的关键结构字段。
 *
 * 背景：loadBatchBaseData_ACU 从聊天记录中加载旧数据时，会整体覆盖 mergedBatchData[sheetKey]。
 * 基底（guideSnapshots）中可能包含用户在可视化编辑器中修改过的 sourceData.ddl 和表头（content[0]），
 * 这些结构信息不应该被聊天记录中的旧数据覆盖；而 name/uid/updateConfig/exportConfig 保留聊天记录中的值，
 * 因为它们可能在聊天过程中被合法修改。
 *
 * 结构权归属：运行时/回放数据持结构权。表头（content[0]）是数据形状定义，不是元数据；
 * 无校验地用基底表头覆盖运行时会产出「表头 N 列 + 数据行 M 列」的错位填表基底。
 * 仅当表头与权威数据完全一致时才继承基底的 sourceData.ddl；不一致时保留权威 ddl 并记录 warning。
 */
function restoreGuideStructure(mergedSheet: any, guideSheet: any): void {
    if (!guideSheet || typeof guideSheet !== 'object') return;
    if (!mergedSheet || typeof mergedSheet !== 'object') return;

    // 基底表头若存在，必须校验首列为 row_id
    const guideHeader = Array.isArray(guideSheet.content) ? guideSheet.content[0] : null;
    if (guideHeader && (!Array.isArray(guideHeader) || String(guideHeader[0] ?? '') !== 'row_id')) {
        throw new Error(`Sheet Guide 表头缺少 row_id 首列：${String(guideSheet.uid || guideSheet.name || 'unknown')}`);
    }

    const mergedHeader = Array.isArray(mergedSheet.content) ? mergedSheet.content[0] : null;
    const headerMatches = !!guideHeader && !!mergedHeader && isSameSheetHeader_ACU(guideHeader, mergedHeader);

    // 表头不一致时：保留权威结构，不覆盖、不 padding、不截断，仅记录 warning。
    if (guideHeader && mergedHeader && !headerMatches) {
        logWarn_ACU(
            `[MergeBase] 表「${String(mergedSheet.name || guideSheet.name || mergedSheet.uid)}」的基底表头`
            + `与权威数据不一致，已保留权威结构：guide=${guideHeader.length} 列, data=${mergedHeader.length} 列。`,
        );
    }
    // 仅当合并数据完全没有表头时，才用基底表头补位（无权威结构可循）。
    if (!mergedHeader && Array.isArray(guideHeader) && Array.isArray(mergedSheet.content)) {
        mergedSheet.content[0] = JSON.parse(JSON.stringify(guideHeader));
    }

    // 只恢复结构字段 sourceData.ddl：表头一致时继承基底 ddl，否则保留权威 ddl。
    // 不触碰 name/uid/updateConfig/exportConfig/orderNo（保留聊天记录中的值）。
    if (guideSheet.sourceData && typeof guideSheet.sourceData === 'object') {
        const targetSourceData = (mergedSheet.sourceData && typeof mergedSheet.sourceData === 'object')
            ? mergedSheet.sourceData
            : (mergedSheet.sourceData = {});
        if (headerMatches && guideSheet.sourceData.ddl !== undefined) {
            targetSourceData.ddl = JSON.parse(JSON.stringify(guideSheet.sourceData.ddl));
        }
    }
}

export function loadBatchBaseData_ACU(
    chatHistory: any[],
    firstMessageIndexOfBatch: number,
    batchIsolationKey: string,
    batchSheetKeys: string[],
    mergedBatchData: Record<string, any>
): { foundCount: number; totalCount: number } {
    const batchFoundSheets: Record<string, boolean> = {};
    batchSheetKeys.forEach(k => batchFoundSheets[k] = false);

    // 收集 delta 楼层的增量数据（逆序收集，后续正序叠加）
    const pendingDeltas: { msgIndex: number; incrementalData: Record<string, any> }[] = [];

    // [修复] 保存指导表基底中每个 sheet 的结构快照（sourceData/DDL/表头/表名等），
    // 以便从聊天记录加载旧数据覆盖后恢复。防止旧数据中的旧 DDL/旧表头覆盖用户在可视化编辑器中的修改。
    const guideSnapshots: Record<string, any> = {};
    batchSheetKeys.forEach(k => {
        if (mergedBatchData[k] && typeof mergedBatchData[k] === 'object') {
            guideSnapshots[k] = mergedBatchData[k];
        }
    });

    for (let j = firstMessageIndexOfBatch - 1; j >= 0; j--) {
        const msg = chatHistory[j];
        if (msg.is_user) continue;

        // [优先级1] 新版按标签分组存储
        if (msg.TavernDB_ACU_IsolatedData && msg.TavernDB_ACU_IsolatedData[batchIsolationKey]) {
            const tagData = msg.TavernDB_ACU_IsolatedData[batchIsolationKey];

            // delta 楼层：收集增量，不做整表覆盖
            if (isDeltaTagData_ACU(tagData)) {
                if (tagData.incrementalData) {
                    pendingDeltas.push({ msgIndex: j, incrementalData: tagData.incrementalData });
                }
                continue;
            }

            // checkpoint / legacy 楼层：原 first-write-wins 逻辑
            const independentData = tagData.independentData || {};
            Object.keys(independentData).forEach(storedSheetKey => {
                if (batchFoundSheets[storedSheetKey] === false && mergedBatchData[storedSheetKey]) {
                    mergedBatchData[storedSheetKey] = JSON.parse(JSON.stringify(independentData[storedSheetKey]));
                    restoreGuideStructure(mergedBatchData[storedSheetKey], guideSnapshots[storedSheetKey]);
                    batchFoundSheets[storedSheetKey] = true;
                }
            });
        }

        // [优先级2] 兼容旧版存储格式
        const msgIdentity = msg.TavernDB_ACU_Identity;
        let isLegacyMatch = false;
        if (settings_ACU.dataIsolationEnabled) {
            isLegacyMatch = (msgIdentity === settings_ACU.dataIsolationCode);
        } else {
            isLegacyMatch = !msgIdentity;
        }

        if (isLegacyMatch) {
            if (msg.TavernDB_ACU_IndependentData) {
                const independentData = msg.TavernDB_ACU_IndependentData;
                Object.keys(independentData).forEach(storedSheetKey => {
                    if (batchFoundSheets[storedSheetKey] === false && mergedBatchData[storedSheetKey]) {
                        mergedBatchData[storedSheetKey] = JSON.parse(JSON.stringify(independentData[storedSheetKey]));
                        restoreGuideStructure(mergedBatchData[storedSheetKey], guideSnapshots[storedSheetKey]);
                        batchFoundSheets[storedSheetKey] = true;
                    }
                });
            }

            if (msg.TavernDB_ACU_Data) {
                const standardData = msg.TavernDB_ACU_Data;
                Object.keys(standardData).forEach(k => {
                    if (k.startsWith('sheet_') && batchFoundSheets[k] === false && mergedBatchData[k]) {
                        mergedBatchData[k] = JSON.parse(JSON.stringify(standardData[k]));
                        restoreGuideStructure(mergedBatchData[k], guideSnapshots[k]);
                        batchFoundSheets[k] = true;
                    }
                });
            }

            if (msg.TavernDB_ACU_SummaryData) {
                const summaryData = msg.TavernDB_ACU_SummaryData;
                Object.keys(summaryData).forEach(k => {
                    if (k.startsWith('sheet_') && batchFoundSheets[k] === false && mergedBatchData[k]) {
                        mergedBatchData[k] = JSON.parse(JSON.stringify(summaryData[k]));
                        restoreGuideStructure(mergedBatchData[k], guideSnapshots[k]);
                        batchFoundSheets[k] = true;
                    }
                });
            }
        }

        if (Object.values(batchFoundSheets).every(v => v === true)) {
            break;
        }
    }

    // 正序叠加 delta 增量到已找到的 base 数据上
    if (pendingDeltas.length > 0) {
        pendingDeltas.reverse(); // 逆序收集 → 正序叠加
        for (const { incrementalData } of pendingDeltas) {
            for (const sheetKey of Object.keys(incrementalData)) {
                if (!mergedBatchData[sheetKey] || batchFoundSheets[sheetKey] === undefined) continue;
                try {
                    mergedBatchData[sheetKey] = applyTableDelta_ACU(mergedBatchData[sheetKey], incrementalData[sheetKey], sheetKey);
                    restoreGuideStructure(mergedBatchData[sheetKey], guideSnapshots[sheetKey]);
                    if (Array.isArray(mergedBatchData[sheetKey]?.content)) {
                        mergedBatchData[sheetKey].content = ensureStableRowIdsForSheetContent_ACU(mergedBatchData[sheetKey].content);
                    }
                    batchFoundSheets[sheetKey] = true;
                } catch (e: any) {
                    logWarn_ACU(`[表格增量] loadBatchBaseData: 叠加 delta 失败 (sheet=${sheetKey}): ${e?.message || e}`);
                }
            }
        }
    }

    const foundCount = Object.values(batchFoundSheets).filter(v => v === true).length;
    const totalCount = batchSheetKeys.length;
    return { foundCount, totalCount };
}

/**
 * 构建批次合并基底数据
 * 纯业务逻辑，不涉及任何 UI 操作
 */
function cloneTableDataSnapshot_ACU(data: Record<string, any> | null | undefined): Record<string, any> | null {
    if (!data || typeof data !== 'object') return null;
    return JSON.parse(JSON.stringify(data));
}

function hasUsableRuntimeTableData_ACU(data: Record<string, any> | null): boolean {
    if (!data || typeof data !== 'object') return false;
    return Object.keys(data).some(k => k.startsWith('sheet_') && Array.isArray(data[k]?.content));
}

function buildWriteSetForSheetKeys_ACU(sheetKeys: string[] | null | undefined, fallbackData?: Record<string, any> | null) {
    const keys = Array.isArray(sheetKeys) && sheetKeys.length > 0
        ? sheetKeys
        : getSortedSheetKeys_ACU(fallbackData || currentJsonTableData_ACU || {});
    const normalized = [...new Set(keys.filter(sheetKey => typeof sheetKey === 'string' && sheetKey.startsWith('sheet_')))].sort();
    return normalized.length > 0
        ? normalized.map(sheetKey => ({ kind: 'sheet' as const, sheetKey }))
        : [{ kind: 'all' as const }];
}

function buildFlightModeHiddenRowsBeforePersist_ACU(
    beforeData: Record<string, any>,
    isImportMode: boolean,
): (afterData: Record<string, any>) => { rollback?: () => void } | void {
    return (afterData) => {
        if (isImportMode) return;
        const state = getCurrentFlightModeState_ACU();
        if (!state.enabled) return;
        const hiddenRowIds = getHiddenChronicleRowIdsAfterBigSummaryInsert_ACU(beforeData, afterData, state);
        if (!hiddenRowIds) return;
        const rollback = stageFlightModeHiddenRowIds_ACU(hiddenRowIds);
        return rollback ? { rollback } : undefined;
    };
}




function buildSqlSheetBatchOperationsFromText_ACU(
    sqlText: string,
    tableData: Record<string, any>,
    targetSheetKeys: string[] | null | undefined,
): { success: true; operations: TableMutationOperationV2_ACU[] } | { success: false; error: string } {
    const statements = normalizeSqlStatementsForRuntimeLog_ACU(sqlText);
    if (statements.length === 0) return { success: true, operations: [] };
    const buildResult = buildSqlSheetBatchOperations_ACU(statements, tableData as any, {
        fallbackTargetSheetKeys: Array.isArray(targetSheetKeys) ? targetSheetKeys : [],
        allowSingleTargetFallback: true,
        keepLegacyForUnclassified: true,
        reason: 'system',
    });
    if (buildResult.ambiguousStatements.length > 0) {
        return { success: false, error: 'SQL 表身份存在歧义，拒绝生成可回放操作。' };
    }
    if (buildResult.unknownStatements.some(statement => extractTableNamesFromStatements([statement]).length > 0)) {
        return { success: false, error: 'SQL 显式引用了未知表名，拒绝生成可回放操作。' };
    }
    return { success: true, operations: buildResult.operations };
}

const NONDETERMINISTIC_SQL_PATTERN_ACU = /\b(?:random|randomblob)\s*\(|\bcurrent_(?:timestamp|date|time)\b|['"](?:now|localtime)['"]/i;

/**
 * 回放会原样重新执行 SQL：含随机数/当前时间的语句每次载入都会算出不同的值。
 * 涉及这类语句（或 DDL 带此类 DEFAULT）的表改为以执行后的表快照（sheet_replace）落盘，
 * 其 SQL 操作整体移除。快照取自 afterData；自动编号前后调用均可（编号表另有 sheet_replace 追加在后）。
 */
function stabilizeNondeterministicSqlOperations_ACU(
    operations: TableMutationOperationV2_ACU[],
    afterData: Record<string, any>,
): TableMutationOperationV2_ACU[] {
    // 无法按表归属的旧式多表 sql_batch 存在时不改写，避免拆散跨表语句的回放顺序。
    if (operations.some(operation => operation.kind === 'sql_batch')) return operations;
    const unstableSheetKeys = new Set<string>();
    for (const operation of operations) {
        if (operation.kind !== 'sql_sheet_batch') continue;
        const ddl = String(afterData?.[operation.sheetKey]?.sourceData?.ddl || '');
        if (NONDETERMINISTIC_SQL_PATTERN_ACU.test(ddl)
            || operation.statements.some(statement => NONDETERMINISTIC_SQL_PATTERN_ACU.test(statement))) {
            unstableSheetKeys.add(operation.sheetKey);
        }
    }
    if (unstableSheetKeys.size === 0) return operations;
    return [
        ...operations.filter(operation => !(operation.kind === 'sql_sheet_batch' && unstableSheetKeys.has(operation.sheetKey))),
        ...buildSheetReplaceOperationsFromData_ACU(afterData, [...unstableSheetKeys], 'system'),
    ];
}

function buildSheetReplaceOperationsFromData_ACU(
    afterData: Record<string, any> | null | undefined,
    sheetKeys: string[] | null | undefined,
    reason: 'manual_crud' | 'import' | 'system',
): TableMutationOperationV2_ACU[] {
    if (!afterData || typeof afterData !== 'object' || !Array.isArray(sheetKeys) || sheetKeys.length === 0) return [];
    const seen = new Set<string>();
    const operations: TableMutationOperationV2_ACU[] = [];
    sheetKeys.forEach(sheetKey => {
        if (typeof sheetKey !== 'string' || !sheetKey.startsWith('sheet_') || seen.has(sheetKey)) return;
        const sheet = afterData[sheetKey];
        if (!sheet || typeof sheet !== 'object') return;
        seen.add(sheetKey);
        operations.push({ kind: 'sheet_replace', sheetKey, sheet: JSON.parse(JSON.stringify(sheet)), reason });
    });
    return operations;
}

/**
 * 对 afterData 中给定持久化范围内的总结/大纲表应用自动编号，返回内容实际变化的表键。
 *
 * 编号只作用于本次会被持久化的表（scopeKeys）：编号变更必须随 afterData 一起落盘，
 * 否则 persist 的 replay === afterData 校验会失败或编号静默丢失。调用方须对返回的
 * 表键追加 sheet_replace 操作——sql_sheet_batch 回放不应用编号，必须由 replace 覆盖
 * 才能保证回放结果与 afterData 一致（回放零语义改动）。
 */
function applyAutoNumberingWithinScope_ACU(afterData: Record<string, any>, scopeKeys: readonly string[]): string[] {
    if (!afterData || typeof afterData !== 'object' || !Array.isArray(scopeKeys) || scopeKeys.length === 0) return [];
    const view: Record<string, any> = {};
    const before = new Map<string, string>();
    for (const sheetKey of scopeKeys) {
        if (typeof sheetKey !== 'string' || !sheetKey.startsWith('sheet_')) continue;
        const sheet = afterData[sheetKey];
        if (!isSummaryOrOutlineTable_ACU(sheet?.name) || !Array.isArray(sheet?.content)) continue;
        view[sheetKey] = { ...sheet, content: sheet.content.map((row: unknown) => Array.isArray(row) ? [...row] : row) };
        before.set(sheetKey, JSON.stringify(sheet.content));
    }
    applySpecialIndexSequenceToSummaryTables_ACU(view);
    const renumbered: string[] = [];
    for (const [sheetKey, snapshot] of before) {
        if (JSON.stringify(view[sheetKey].content) === snapshot) continue;
        afterData[sheetKey] = view[sheetKey];
        renumbered.push(sheetKey);
    }
    return renumbered;
}

function syncAutoNumberedColumns_ACU(
    provider: ITableStorageProvider,
    before: TableDataObject_ACU,
    after: Record<string, any>,
    changedSheetKeys: readonly string[],
) {
    const liveSheetKeys = changedSheetKeys.filter(key => Boolean(before[key]));
    if (liveSheetKeys.length === 0) return null;
    try {
        if (!provider.syncAutoNumberedColumns_ACU) throw new Error('当前 SQLite 存储不支持同步编号。');
        provider.syncAutoNumberedColumns_ACU(before, after as TableDataObject_ACU, liveSheetKeys);
        return null;
    } catch (error) {
        return {
            success: false as const,
            error: sanitizeRetryFeedback_ACU(`自动编号保存失败：${error instanceof Error ? error.message : String(error)}`),
            errorCategory: 'infrastructure' as const,
            runtimeMutated: true,
        };
    }
}

function getTouchedSheetKeysFromSqlText_ACU(sqlText: string, tableData: Record<string, any>): string[] {
    const statements = normalizeSqlStatementsForRuntimeLog_ACU(sqlText);
    if (statements.length === 0) return [];
    const tableNames = extractTableNamesFromStatements(statements);
    return mapSqlTableNamesToSheetKeys_ACU(tableData as any, tableNames);
}

function shouldDiscardUnauthorizedTableEdits_ACU(): boolean {
    return settings_ACU.discardUnauthorizedTableEditsEnabled !== false;
}

type SqlTargetAuthorization_ACU =
    | { ok: true; statements: string[]; discardedKeys: string[] }
    | { ok: false; reason: 'unauthorized'; unauthorizedKeys: string[] }
    | { ok: false; reason: 'all_discarded' };

/**
 * SQL 执行前的目标表授权（统一路径与 legacy 路径共用，必须在 live 引擎执行之前调用）。
 * 只触及非目标表的语句在允许丢弃时剔除；同时触及目标与非目标表的语句一律拒绝。
 */
function authorizeSqlStatementsForTargets_ACU(
    statements: readonly string[],
    allowedSheetKeys: readonly string[],
    lookupData: Record<string, any>,
): SqlTargetAuthorization_ACU {
    const allowed = new Set(allowedSheetKeys);
    const retained: string[] = [];
    const discardedKeys = new Set<string>();
    for (const statement of statements) {
        const touchedKeys = getTouchedSheetKeysFromSqlText_ACU(statement, lookupData);
        const unauthorizedKeys = touchedKeys.filter(sheetKey => !allowed.has(sheetKey));
        if (unauthorizedKeys.length === 0) {
            retained.push(statement);
            continue;
        }
        const touchesAuthorized = touchedKeys.some(sheetKey => allowed.has(sheetKey));
        if (!shouldDiscardUnauthorizedTableEdits_ACU() || touchesAuthorized) {
            return { ok: false, reason: 'unauthorized', unauthorizedKeys };
        }
        unauthorizedKeys.forEach(sheetKey => discardedKeys.add(sheetKey));
    }
    if (retained.length === 0) return { ok: false, reason: 'all_discarded' };
    return { ok: true, statements: retained, discardedKeys: [...discardedKeys].sort() };
}

type GroupToolStaging_ACU = { provider?: ReturnType<typeof createDetachedSqlTableService_ACU> };

async function stageGroupFillToolSql_ACU(
    job: GroupFillJob_ACU,
    sql: string,
    previous: readonly string[],
    signal: AbortSignal,
    session: GroupToolStaging_ACU,
): Promise<TableFillToolStageResult_ACU> {
    const scope = job.sqlApplyScope;
    const lookupData = scope?.runtimeData || job.baseSnapshot;
    let statements: string[];
    let discardedKeys: string[] = [];
    try {
        statements = rebindSqlMutationIdentifiers_ACU(
            normalizeSqlStatementsForRuntimeLog_ACU(sql), lookupData as TableDataObject_ACU, scope?.templateData,
            {
                requireKnownTables: true,
                targetSheetKeys: scope?.activeSheetKeys ? new Set(scope.activeSheetKeys) : undefined,
                requireKnownInsertColumns: true,
            },
        );
        if (!statements.length) return { error: '本批没有可执行的语句。确认完成时请提交空字符串。' };
        assertNoHiddenPhysicalColumnMutations_ACU(statements, lookupData);
        if (job.targetSheetKeys?.length) {
            const allowed = filterSheetKeysByTemplateScope_ACU(job.targetSheetKeys, job.templateScope);
            const authorization = authorizeSqlStatementsForTargets_ACU(statements, allowed, lookupData);
            if (authorization.ok === false) {
                return { error: `本批包含当前任务不允许写入的表。允许写入表：${formatAllowedSheetKeys_ACU(allowed)}。` };
            }
            statements = authorization.statements;
            discardedKeys = authorization.discardedKeys;
        }
    } catch (error) {
        return { error: sanitizeRetryFeedback_ACU(error instanceof Error ? error.message : error) };
    }

    const notes = [`本批已暂存 ${statements.length} 条操作。`];
    if (discardedKeys.length) notes.push(`范围外的表未接收：${discardedKeys.join('、')}。`);
    // Reads materialize against the original batch baseline. Locks also apply at the batch boundary.
    const canAppend = !hasAnyTableLocksInCurrentScope_ACU()
        && ![...previous, ...statements].some(statement => /\b(?:SELECT|WITH|DELETE|REPLACE|RETURNING|CONFLICT)\b/i.test(statement));
    if (!canAppend) {
        session.provider?.dispose();
        session.provider = undefined;
    }
    const existing = session.provider;
    const staging = existing ?? createDetachedSqlTableService_ACU();
    let retain = Boolean(existing);
    try {
        if (!existing) {
            const loaded = await staging.loadFromData(job.baseSnapshot as TableDataObject_ACU);
            throwIfAborted_ACU(signal);
            if (loaded.error || !staging.isReady()) throw new Error(loaded.error || '填表暂存数据库未能就绪。');
        }
        try {
            const toApply = existing ? statements : [...previous, ...statements];
            const result = staging.applyEditsWithSystemRowIds(
                [toApply.join(';\n')],
                job.updateMode,
                scope && { ...scope, runtimeSchema: undefined },
            );
            if (!result.success) return { error: sanitizeRetryFeedback_ACU(result.error || '本批填表操作暂存失败。') };
            if (canAppend) {
                session.provider = staging;
                retain = true;
            }
        } catch (error) {
            return { error: sanitizeRetryFeedback_ACU(error instanceof Error ? error.message : error) };
        }
    } finally {
        if (!retain) staging.dispose();
    }
    return { accepted: statements, note: notes.join('') };
}

/**
 * 填表基底来自聊天回放，而 SQL 却在 live runtime 上执行。外部脚本用 skipChatSave /
 * isImportMode 写入的行只存在于 runtime，必须在构建任何基底前先写回聊天，
 * 否则 AI 会把这些行当作不存在重新 INSERT。失败只记 warn，不阻断填表。
 */
async function flushRuntimeOnlyChangesBeforeFill_ACU(reason: string): Promise<void> {
    try {
        const result = await flushRuntimeOnlyPendingChanges_ACU(reason);
        if (result.flushed) {
            logDebug_ACU(`[${reason}] 已在填表前写回运行时未落盘变更：${result.sheetKeys.join('、')}（messageIndex=${result.messageIndex}）。`);
        } else if (result.error) {
            logWarn_ACU(`[${reason}] 填表前写回运行时未落盘变更失败，基底可能缺少前端写入的行：${result.error}`);
        }
    } catch (error) {
        logWarn_ACU(`[${reason}] 填表前写回运行时未落盘变更异常，基底可能缺少前端写入的行。`, error);
    }
}

function formatAllowedSheetKeys_ACU(sheetKeys: readonly string[]): string {
    const normalized = [...new Set(sheetKeys.filter(key => typeof key === 'string' && key.startsWith('sheet_')))].sort();
    return normalized.length > 0 ? normalized.join(', ') : '无（当前任务未授权任何目标表）';
}

function findSqlFailureGroupKey_ACU(sqlTexts: string[], responses: GroupFillResponse_ACU[], errorMessage: string): string | null {
    const match = String(errorMessage || '').match(/第\s*(\d+)\s*条语句失败/);
    const failedIndex = match ? Number.parseInt(match[1], 10) : NaN;
    if (!Number.isFinite(failedIndex) || failedIndex <= 0) return null;

    let cursor = 0;
    for (let i = 0; i < sqlTexts.length; i += 1) {
        const count = normalizeSqlStatementsForRuntimeLog_ACU(sqlTexts[i]).length;
        if (failedIndex > cursor && failedIndex <= cursor + count) {
            return responses[i]?.job?.groupKey || null;
        }
        cursor += count;
    }
    return null;
}

function getRuntimeTableDataSnapshot_ACU(fallbackData: Record<string, any> | null = null): Record<string, any> | null {
    const explicitFallback = cloneTableDataSnapshot_ACU(fallbackData || null);
    if (hasUsableRuntimeTableData_ACU(explicitFallback)) return explicitFallback;

    try {
        const providerData = getStorageProvider().getCurrentData();
        const cloned = cloneTableDataSnapshot_ACU(providerData as any);
        if (hasUsableRuntimeTableData_ACU(cloned)) return cloned;
    } catch (error) {
        logWarn_ACU('[RuntimeSnapshot] 无法从运行时存储导出当前表格快照，改用内存快照兜底。', error);
    }

    const fallback = cloneTableDataSnapshot_ACU(currentJsonTableData_ACU || null);
    if (hasUsableRuntimeTableData_ACU(fallback)) return fallback;
    return null;
}



function mergeGuideStructureIntoBaseData_ACU(base: Record<string, any>): Record<string, any> {
    const batchIsoKey = getCurrentIsolationKey_ACU();
    const sheetGuideForBatch = getChatSheetGuideDataForIsolationKey_ACU(batchIsoKey);
    if (!sheetGuideForBatch || typeof sheetGuideForBatch !== 'object' || !Object.keys(sheetGuideForBatch).some(k => k.startsWith('sheet_'))) {
        return base;
    }

    const guideBase = buildGuidedBaseDataFromSheetGuide_ACU(sheetGuideForBatch);
    const historicalKeyMigrations = resolveHistoricalSheetKeyMigrations_ACU(base, guideBase);
    for (const [sourceKey, targetKey] of historicalKeyMigrations) {
        base[targetKey] = base[sourceKey];
        if (base[targetKey] && typeof base[targetKey] === 'object') base[targetKey].uid = targetKey;
        delete base[sourceKey];
        logDebug_ACU(`[MergeBase] 已按规范表名将历史 Sheet key 对齐：${sourceKey} -> ${targetKey}`);
    }

    if (!base.mate && guideBase?.mate) base.mate = JSON.parse(JSON.stringify(guideBase.mate));
    Object.keys(guideBase || {}).forEach(sheetKey => {
        if (!sheetKey.startsWith('sheet_')) return;
        if (base[sheetKey]) {
            restoreGuideStructure(base[sheetKey], guideBase[sheetKey]);
        } else {
            base[sheetKey] = JSON.parse(JSON.stringify(guideBase[sheetKey]));
        }
    });
    return base;
}

async function loadV2ReplayMergeBase_ACU(
    batchNumber: number,
    options: { maxMessageIndex?: number } = {},
    replayEvidence?: import('./v2-replay-session').V2ReplayEvidence_ACU | null,
): Promise<{ data: Record<string, any> | null; attempted: boolean; failed?: string }> {
    const chat = getChatArray_ACU();
    if (!Array.isArray(chat) || chat.length === 0) return { data: null, attempted: false };

    const isolationKey = getCurrentIsolationKey_ACU();
    const strategy = resolveTableStorageStrategy_ACU(chat, isolationKey, {
        enabled: settings_ACU.dataIsolationEnabled,
        code: settings_ACU.dataIsolationCode,
    });
    if (strategy.mode !== 'v2') return { data: null, attempted: false };

    try {
        const replayResult = await loadTableStateFromFramesV2Detailed_ACU(chat, isolationKey, {
            ...options,
            updateRuntimeState: false,
            allowTemporaryTemplateBaseline: true,
            throwOnRecoveryRequired: true,
            ...(replayEvidence ? { replayEvidence } : {}),
        });
        // 回放宽容、写入严格：Tier-1 宽容回放结果可读，但不是严格可写历史，不能作为
        // 填表 merge base 喂给 AI（否则本轮生成基于兼容态数据，提交时才被 persist 写前门
        // 拒绝，浪费 AI 调用）。在 AI 调用前中止本批（catch 会转为 failed 并阻止本批继续）；
        // 历史修复走数据管理的显式恢复，不在写路径里隐式改历史。
        if (replayResult?.baseKind === 'compat_tolerant_replay') {
            throw new Error(
                `V2 replay 仅可经兼容宽容回放读出（严格回放失败：${replayResult.legacyToleranceDiagnosis?.strictError || '未知错误'}），不能作为填表基底；`
                + buildCompatReadonlyGuidance_ACU(replayResult.legacyToleranceDiagnosis),
            );
        }
        if (hasStructuralReplayCompatibilityRepairs_ACU(replayResult?.compatibilityRepairs)) {
            const affectedSheetKeys = [...new Set((replayResult.compatibilityRepairs || []).map(item => item.sheetKey))];
            throw new Error(`V2 replay 存在结构性兼容修复（${affectedSheetKeys.join('、') || '未知 Sheet'}）；请先执行 V2 恢复或边界 compaction，再继续生成新表格增量。`);
        }
        const cloned = cloneTableDataSnapshot_ACU(replayResult?.data as any);
        if (!hasUsableRuntimeTableData_ACU(cloned)) return { data: null, attempted: true };
        const mergedData = mergeGuideStructureIntoBaseData_ACU(cloned as Record<string, any>);
        const scope = Number.isInteger(options.maxMessageIndex) ? `<=${options.maxMessageIndex}` : 'latest';
        const baseKind = replayResult?.baseKind === 'temporary_template_baseline' ? 'temporary-template' : 'checkpoint';
        logDebug_ACU(`[Batch ${batchNumber}] Using V2 replay state as merge base (${scope}, base=${baseKind}).`);
        return { data: mergedData, attempted: true };
    } catch (error) {
        // 回放异常与「边界内确实没有数据」必须区分开。
        // 回放坏掉时若退化成空模板基底，AI 会以为表是空的并生成 INSERT，
        // 写下的增量与真实基底同 row_id 冲突（UNIQUE constraint failed），坏数据继续扩散。
        const message = error instanceof Error ? error.message : String(error);
        logError_ACU(`[Batch ${batchNumber}] V2 replay merge base failed; 已中止本批填表以避免写出冲突增量。`, error);
        return { data: null, attempted: true, failed: message };
    }
}


/** 空基底退化提示的节流窗口：同一次手动补齐会按批次多次命中，30 秒内只提示一次。 */
const EMPTY_BASE_FALLBACK_TOAST_THROTTLE_MS_ACU = 30_000;
let lastEmptyBaseFallbackToastAt_ACU = 0;

/**
 * 有界填表在目标楼层前找不到任何可回放表格基底时，会从空指导表/模板结构起底填表。
 * 该退化语义上是安全的（避免把边界后的未来状态喂给本批次），但必须让用户知道
 * 「本次填表不含任何历史数据」，否则会误以为历史数据参与了填表。提示绝不抛错，且做节流去重。
 */
function notifyBoundedEmptyBaseFallback_ACU(batchNumber: number): void {
    try {
        const now = Date.now();
        if (now - lastEmptyBaseFallbackToastAt_ACU < EMPTY_BASE_FALLBACK_TOAST_THROTTLE_MS_ACU) return;
        lastEmptyBaseFallbackToastAt_ACU = now;
        showUiSurfaceToast_ACU({
            kind: 'info',
            text: `目标楼层及其之前没有可用的表格历史基底，本次填表（批次 ${batchNumber} 起）将从空白模板结构开始，不包含任何历史表格数据。`,
        });
    } catch (_) {}
}

function buildGuideOrTemplateMergeBase_ACU(batchNumber: number): { data: Record<string, any> | null; error: string | null } {
    const batchIsoKey = getCurrentIsolationKey_ACU();
    const sheetGuideForBatch = getChatSheetGuideDataForIsolationKey_ACU(batchIsoKey);
    if (sheetGuideForBatch && typeof sheetGuideForBatch === 'object' && Object.keys(sheetGuideForBatch).some(k => k.startsWith('sheet_'))) {
        const data = buildGuidedBaseDataFromSheetGuide_ACU(sheetGuideForBatch);
        logDebug_ACU(`[Batch ${batchNumber}] Using chat sheet guide as merge base.`);
        return { data, error: null };
    }
    const data = parseTableTemplateJson_ACU({ stripSeedRows: true });
    logDebug_ACU(`[Batch ${batchNumber}] No chat sheet guide found, using template as merge base.`);
    return { data, error: null };
}

/**
 * 解析有界填表 bucket 的基底回放边界（消息索引，含）。
 *
 * persist 把本 bucket 的 operations 追加到 saveTargetIndex 帧的既有内容之后，回放时它们
 * 叠加在「≤ saveTargetIndex 的全部既有帧」之上。基底若只回放到 bucket 首楼 - 1，目标楼层上
 * 已经存在的内容——典型是前端开局脚本通过 CRUD API 写入、落成 init full checkpoint 的行——
 * 不会进入 prompt：AI 把这些表当成空表重新 INSERT，提交时撞 live SQLite 的 UNIQUE 约束，
 * 或在回放中把同一批行翻倍。基底边界必须与 persist 前 replayBeforeAppend 的 boundary 一致。
 *
 * - 追加模式（普通自动/手动填表）：边界提升到 saveTargetIndex；
 * - 增量替换模式（追平、跨根 post 段）：目标楼层内旧增量会被裁剪、full checkpoint 保留，
 *   因此只把边界提升到落在 (lowerBound, saveTargetIndex] 内的 replay root；
 * - preserveLowerBound（stage_only 与手动重填）：前者刻意从根之前起算，后者依赖临时基线
 *   逐 bucket 累积并在末尾原子重建根，保持 lowerBound 不变。
 */
export function resolveBucketMergeBaseMaxMessageIndex_ACU(params: {
    lowerBound: number;
    saveTargetIndex: number;
    chat: any[] | null | undefined;
    isolationKey: string;
    replaceExistingIncremental?: boolean;
    preserveLowerBound?: boolean;
}): number {
    const { lowerBound, saveTargetIndex } = params;
    if (params.preserveLowerBound) return lowerBound;
    if (!Number.isInteger(saveTargetIndex) || saveTargetIndex <= lowerBound) return lowerBound;
    if (params.replaceExistingIncremental) {
        const rootIndex = getLatestV2FullCheckpointMessageIndex_ACU(params.chat || [], params.isolationKey);
        return rootIndex > lowerBound && rootIndex <= saveTargetIndex ? rootIndex : lowerBound;
    }
    return saveTargetIndex;
}

/**
 * SQLite 持久化提交的 SQL 直接在 live runtime 上执行，因此 prompt 基底必须就是 live runtime
 * 的当前快照——历史版本的 SQL 模式 prompt 一直如此读取，前端 CRUD 写入的行天然在基底里，
 * AI 不会重复 INSERT。若改用「≤ 首楼-1 的聊天回放」作基底，目标楼层帧 / 尚未进入回放的
 * 运行时行会从 prompt 消失，AI 对已存在的行重新 INSERT，撞 live SQLite 的 UNIQUE 约束或把行数翻倍。
 * 逐 bucket 现取快照，多批重填第二桶起也能看到前一桶结果（不再是请求前冻结的空表）。
 *
 * 只对写 live runtime 的持久化 bucket 生效；stage_only 走隔离 detached provider，
 * 仍以聊天回放为基底。runtime 不可用（含导出失败的陈旧回落）时回落到聊天回放链路。
 */
async function readLiveSqliteRuntimeMergeBase_ACU(batchNumber: number): Promise<Record<string, any> | null> {
    if (!isSqliteMode()) return null;
    try {
        const provider = await ensureStorageProviderReady_ACU();
        if (provider.mode !== 'sqlite') return null;
        // 本库 dataStale 契约：getCurrentData 在导出失败时回落共享视图，那份视图可能陈旧；
        // 严格导出不可用时返回 null，让基底回落到聊天回放，而不是拿陈旧 runtime 去填表。
        const strictExport = (provider as { exportLiveRuntimeDataStrict_ACU?: () => TableDataObject_ACU | null }).exportLiveRuntimeDataStrict_ACU;
        const liveData = typeof strictExport === 'function' ? strictExport.call(provider) : provider.getCurrentData();
        const snapshot = cloneTableDataSnapshot_ACU(liveData as any);
        if (!hasUsableRuntimeTableData_ACU(snapshot)) return null;
        logDebug_ACU(`[Batch ${batchNumber}] Using live SQLite runtime snapshot as merge base (SQL executes against it).`);
        return mergeGuideStructureIntoBaseData_ACU(snapshot as Record<string, any>);
    } catch (error) {
        logWarn_ACU(`[Batch ${batchNumber}] live SQLite runtime 快照不可用，回落到聊天回放基底。`, error);
        return null;
    }
}

export async function buildBatchMergeBase_ACU(
    batchNumber: number,
    options: {
        maxMessageIndex?: number;
        /** 本批 SQL 将在 live runtime 上执行（非 stage_only）：SQLite 模式下以 live runtime 快照为基底。 */
        liveRuntimeAuthoritative?: boolean;
    } = {},
    replayEvidence?: import('./v2-replay-session').V2ReplayEvidence_ACU | null,
): Promise<{ data: Record<string, any> | null; error: string | null }> {
    try {
        const hasBoundedScope = Number.isInteger(options.maxMessageIndex);
        const replayOptions = hasBoundedScope ? { maxMessageIndex: options.maxMessageIndex } : {};
        // 本批 SQL 直接在 live runtime 上执行时，基底必须就是 live runtime（即使有 maxMessageIndex）：
        // 若改用边界内回放，AI 看不到已存在的行，会重复 INSERT 撞 UNIQUE 或把行数翻倍。
        // 下方「不越过 maxMessageIndex」的约束只约束非 live 执行的路径（stage_only / 非 SQLite / runtime 不可用）。
        if (options.liveRuntimeAuthoritative) {
            const liveRuntimeBase = await readLiveSqliteRuntimeMergeBase_ACU(batchNumber);
            if (liveRuntimeBase) return { data: liveRuntimeBase, error: null };
        }
        if (hasBoundedScope) {
            const v2ReplayResult = await loadV2ReplayMergeBase_ACU(batchNumber, replayOptions, replayEvidence);
            if (v2ReplayResult.data) return { data: v2ReplayResult.data, error: null };
            if (v2ReplayResult.failed) {
                // 回放坏了：绝不能退化为空基底去填表，否则 AI 会按空表生成 INSERT，
                // 与真实基底的同 row_id 冲突，把损坏继续放大。
                return {
                    data: null,
                    error: `历史表格数据回放失败（已自动尝试全部兼容读取层仍失败），已中止填表以避免写出冲突增量。请在数据管理中导出原始数据后执行 V2 恢复：${v2ReplayResult.failed}`,
                };
            }
            // （非 live 执行路径）有历史边界时不能让 SQLite latest runtime 越过 maxMessageIndex；
            // 若当前聊天已进入 V2 replay 语义但边界内无可用基底，同样不能退回最新 runtime，
            // 否则会把目标范围之后的未来表格状态带回 prompt。只有非 SQLite 且未命中 V2 replay
            // 的旧路径才允许沿用 runtime fallback，以保留连续 bucket 的既有行为。
            if (isSqliteMode() || v2ReplayResult.attempted) {
                notifyBoundedEmptyBaseFallback_ACU(batchNumber);
                return buildGuideOrTemplateMergeBase_ACU(batchNumber);
            }
        }

        const runtimeData = getRuntimeTableDataSnapshot_ACU();
        if (runtimeData && isSqliteMode()) {
            logDebug_ACU(`[Batch ${batchNumber}] Using SQLite runtime storage snapshot as merge base.`);
            return { data: mergeGuideStructureIntoBaseData_ACU(runtimeData), error: null };
        }

        const v2ReplayResult = await loadV2ReplayMergeBase_ACU(batchNumber, replayOptions, replayEvidence);
        if (v2ReplayResult.data) return { data: v2ReplayResult.data, error: null };
        if (v2ReplayResult.failed) {
            return {
                data: null,
                error: `历史表格数据回放失败（已自动尝试全部兼容读取层仍失败），已中止填表以避免写出冲突增量。请在数据管理中导出原始数据后执行 V2 恢复：${v2ReplayResult.failed}`,
            };
        }

        // 指定了历史边界时，若当前聊天是 V2 但边界前没有可重放 checkpoint，不能退回“最新运行时快照”，
        // 否则会把目标楼之后的表格数据喂给本批次；此时应按空指导表/模板从零开始。
        if (!isSqliteMode() && v2ReplayResult.attempted && hasBoundedScope) {
            notifyBoundedEmptyBaseFallback_ACU(batchNumber);
            return buildGuideOrTemplateMergeBase_ACU(batchNumber);
        }

        if (runtimeData) {
            logDebug_ACU(`[Batch ${batchNumber}] Using runtime storage snapshot as merge base.`);
            return { data: mergeGuideStructureIntoBaseData_ACU(runtimeData), error: null };
        }

        return buildGuideOrTemplateMergeBase_ACU(batchNumber);
    } catch (e) {
        logError_ACU(`[Batch ${batchNumber}] Failed to build merge base from guide/template.`, e);
        return { data: null, error: '无法构建合并基底，操作已终止。' };
    }
}


/**
 * 确定更新模式
 * 纯业务逻辑
 */
export function resolveUpdateMode_ACU(mode: string): string {
    if (mode === 'auto_unified' || mode === 'manual_unified' || mode === 'full') {
        return mode;
    } else if (mode === 'auto_summary_silent') {
        return 'auto_summary_silent';
    } else if (mode && mode.startsWith('manual')) {
        if (mode.includes('summary')) return 'manual_summary';
        else if (mode === 'manual_independent') return 'manual_independent';
        else return 'manual_standard';
    } else {
        if (mode && mode.includes('summary')) return 'auto_summary';
        else return 'auto_standard';
    }
}

/** 统一提交 / 格式失败后的组级重试反馈：报错 + 该组上一轮回复 + 该组已有纠错历史。 */
function buildGroupRetryFeedback_ACU(error: string, previous: GroupFillResponse_ACU | undefined) {
    return {
        lastUnifiedError: error,
        lastAiResponse: previous?.rawAiResponse || previous?.aiResponse || '',
        retryHistory: previous?.retryHistory,
    };
}

type GroupFillFeedback_ACU = {
    lastSqlError?: string | null;
    lastUnifiedError?: string | null;
    /** 触发本次重试的那次回复（与 lastSqlError / lastUnifiedError 配对）。 */
    lastAiResponse?: string;
    /** 更早的纠错历史。 */
    retryHistory?: readonly TableFillRetryTurn_ACU[];
};

type GroupFillCollectOptions_ACU = {
    onProgress?: (event: CardUpdateProgressEvent) => void;
    maxRetriesOverride?: number;
    respectGlobalStop?: boolean;
    worldbookReadContext?: LorebookReadContext_ACU;
};

const STALE_FILL_TARGET_ERROR_ACU = '目标楼层已被删除、重新生成或切换了回复版本，已中止本次填表请求，结果不会写入。';
const FILL_RUN_CHAT_CHANGED_ERROR_ACU = '本轮填表开始后聊天已改动（删楼或切换聊天），已停止剩余批次；下一轮自动填表会补上漏掉的楼层。';

/**
 * 收集一组填表回复。目标楼层守卫判定失效（删楼 / 滑动 / 重新生成）时不发请求；
 * 请求在途期间登记到目标楼层监视，宿主派发删楼 / 滑动事件时当场中止，不等回复回来再在提交阶段被拒。
 */
export async function collectGroupFillResponse_ACU(
    job: GroupFillJob_ACU,
    feedback?: GroupFillFeedback_ACU,
    abortController: AbortController | null = new AbortController(),
    options: GroupFillCollectOptions_ACU = {},
): Promise<GroupFillResponse_ACU> {
    const effectiveAbortController = abortController || new AbortController();
    const targetGuard = job.targetGuard;
    const isTargetStale = () => !!targetGuard && !targetGuard.isCurrent(job.saveTargetIndex);
    const staleResult = (attempt: number): GroupFillResponse_ACU => {
        logWarn_ACU(`[${formatGroupAttemptLabel_ACU(job)}] ${STALE_FILL_TARGET_ERROR_ACU}`);
        return {
            job,
            success: false,
            attempt,
            aborted: true,
            error: STALE_FILL_TARGET_ERROR_ACU,
            rawError: STALE_FILL_TARGET_ERROR_ACU,
            errorCategory: 'precondition',
        };
    };
    if (isTargetStale()) return staleResult(0);
    const unwatch = targetGuard ? watchTableFillTarget_ACU(targetGuard, job.saveTargetIndex, effectiveAbortController) : null;
    try {
        const response = await collectGroupFillResponseCore_ACU(job, feedback, effectiveAbortController, options);
        return response.aborted && isTargetStale() ? staleResult(response.attempt) : response;
    } finally {
        unwatch?.();
    }
}

async function collectGroupFillResponseCore_ACU(
    job: GroupFillJob_ACU,
    feedback: GroupFillFeedback_ACU | undefined,
    effectiveAbortController: AbortController,
    options: GroupFillCollectOptions_ACU,
): Promise<GroupFillResponse_ACU> {
    const stopSeqAtStart = getTableFillStopSeq_ACU();
    const isStopped = () => effectiveAbortController.signal.aborted || (options.respectGlobalStop !== false && (getTableFillStopSeq_ACU() !== stopSeqAtStart || isTableFillStopRequested_ACU()));
    const maxRetries = options.maxRetriesOverride || settings_ACU.tableMaxRetries || 3;
    // 准备期诊断（移植上游 ece65f80）：仅自动填表链路开启时留痕，不记业务载荷。
    const diagnoseInput = (diagnosticCode: string, attempt = 0): void => {
        if (job.requestOptions?.autoFillDiagnostics) logAutoFillSkip_ACU('input_preparation_failed', {
            runId: job.performanceRunId || job.requestOptions.performanceRunId,
            batchNumber: job.batchNumber, stage: 'prepare', diagnosticCode, attempt,
        });
    };
    if (isStopped()) {
        diagnoseInput('user_aborted');
        return { job, success: false, attempt: 0, aborted: true };
    }
    // 请求前冻结 runtime schema 失败 = 本地基础设施失败：模型无法通过重试修复。
    // 必须在 AI 调用前 fail-closed，避免消耗 token 后在提交阶段才失败。
    const runtimeSchemaFailure = job.sqlApplyScope?.runtimeSchemaFailure;
    if (runtimeSchemaFailure) {
        diagnoseInput('runtime_schema_unavailable');
        const error = `SQLite runtime schema 冻结失败（${runtimeSchemaFailure.code}）：${runtimeSchemaFailure.message}`;
        return {
            job,
            success: false,
            attempt: 0,
            error,
            rawError: error,
            errorCategory: 'infrastructure',
        };
    }
    options.onProgress?.({ phase: 'preparing', attempt: 1, maxRetries: 1 });
    const prepareSpan = startRuntimePerformanceSpan_ACU('table-fill-prepare-ai-input', {
        runId: job.performanceRunId,
        parentSpanId: job.performanceParentSpanId,
        settings: settings_ACU,
        metrics: {
            messageCount: job.messagesForContext.length,
            sheetCount: Array.isArray(job.targetSheetKeys) ? job.targetSheetKeys.length : 0,
            sqlite: isSqliteMode(),
        },
    });
    let dynamicContent: any = null;
    try {
        dynamicContent = await prepareAIInput_ACU(job.messagesForContext, job.updateMode, job.targetSheetKeys, {
            tableData: job.baseSnapshot,
            excludeImportTaggedWorldbookEntries: job.isImportMode === true && settings_ACU.importPromptExcludeImportedWorldbookEntries !== false,
            agentGreenlights: Array.isArray(pendingFinalGenerationGreenlights_ACU) ? [...pendingFinalGenerationGreenlights_ACU] : [],
            isolationKey: job.isolationKey,
            templateScope: job.templateScope,
            sqlApplyScope: job.sqlApplyScope,
            signal: effectiveAbortController.signal,
            worldbookReadContext: options.worldbookReadContext,
        });
    } catch (error: any) {
        prepareSpan.end({ success: false });
        if (error?.name === 'AbortError' || isStopped()) {
            diagnoseInput('user_aborted');
            return { job, success: false, attempt: 0, aborted: true };
        }
        diagnoseInput('prepare_input_exception');
        throw error;
    }
    prepareSpan.end({ success: Boolean(dynamicContent) });
    if (dynamicContent && typeof dynamicContent === 'object' && dynamicContent.ok === false) {
        const failure = dynamicContent as { failureCode?: string; message?: string };
        diagnoseInput(failure.failureCode || 'provider_load_failed');
        const error = `无法准备AI输入（${failure.failureCode || 'provider_load_failed'}）：${failure.message || 'SQLite 运行时未就绪。'}`;
        return {
            job,
            success: false,
            attempt: 0,
            error,
            rawError: error,
            errorCategory: 'infrastructure',
        };
    }

    if (!dynamicContent) {
        diagnoseInput('table_data_unavailable');
        return {
            job,
            success: false,
            attempt: 0,
            error: '无法准备AI输入，数据库未加载。',
            rawError: '无法准备AI输入，数据库未加载。',
            errorCategory: 'infrastructure',
        };
    }
    let lastErrorMessage = 'AI响应中未找到完整有效的 <tableEdit> 标签';
    let lastErrorCategory: TableUpdateCommitErrorCategory_ACU = 'model';
    // 纠错历史（思路移植上游 789f960b）：报错不再拼进 $0 表格数据，而是连同上次回复按对话回灌。
    const retryHistory: TableFillRetryTurn_ACU[] = [...(feedback?.retryHistory || [])];
    const previousError = feedback?.lastUnifiedError || (isSqliteMode() ? feedback?.lastSqlError : null);
    if (previousError) {
        retryHistory.push({ response: feedback?.lastAiResponse || '', error: sanitizeRetryFeedback_ACU(previousError) });
    }
    let lastAiResponse = '';
    // 响应期诊断（移植上游 ece65f80）：仅自动填表链路开启时留痕。
    const diagnoseResponse = (diagnosticCode: string, attempt: number): void => {
        if (job.requestOptions?.autoFillDiagnostics) logAutoFillSkip_ACU('execution_failed', {
            runId: job.performanceRunId || job.requestOptions.performanceRunId,
            batchNumber: job.batchNumber, stage: 'response', attempt, diagnosticCode,
        });
    };

    for (let attempt = 1; attempt <= maxRetries; attempt++) {
        if (isStopped()) {
            diagnoseResponse('user_aborted', attempt);
            return { job, success: false, attempt, aborted: true };
        }

        options.onProgress?.({ phase: 'calling_ai', attempt, maxRetries });
        lastAiResponse = '';

        try {
            const aiWaitSpan = startRuntimePerformanceSpan_ACU('table-fill-ai-wait', {
                runId: job.performanceRunId,
                parentSpanId: job.performanceParentSpanId,
                settings: settings_ACU,
                metrics: { sheetCount: Array.isArray(job.targetSheetKeys) ? job.targetSheetKeys.length : 0 },
            });
            let aiResponse: string;
            let toolSql: string | undefined;
            const toolStaging: GroupToolStaging_ACU = {};
            try {
                aiResponse = await callCustomOpenAI_ACU(dynamicContent, effectiveAbortController, {
                    ...(job.requestOptions || {}),
                    groupId: job.groupId,
                    tableData: job.baseSnapshot,
                    targetSheetKeys: job.targetSheetKeys,
                    tableFillRetryHistory: [...retryHistory],
                    stageTableFillSql: (sql: string, previous: readonly string[]) =>
                        stageGroupFillToolSql_ACU(job, sql, previous, effectiveAbortController.signal, toolStaging),
                    onTableFillResponse: (response: string, finalSql?: string) => {
                        lastAiResponse = response;
                        toolSql = finalSql;
                    },
                });
                if (!lastAiResponse) lastAiResponse = aiResponse || '';
                aiWaitSpan.end({ success: true });
            } catch (error) {
                aiWaitSpan.end({ success: false });
                throw error;
            } finally {
                toolStaging.provider?.dispose();
            }
            if (isStopped()) {
                diagnoseResponse('user_aborted', attempt);
                return { job, success: false, attempt, aborted: true };
            }

            // 工具提交已按操作校验并确认完成，短小的有效修改与空提交无需再靠回复字数判定。
            const minReplyLength = settings_ACU.tableFillMinResponseLength || 0;
            if (toolSql === undefined && aiResponse && minReplyLength > 0 && aiResponse.length < minReplyLength) {
                diagnoseResponse('response_below_threshold', attempt);
                throw new ModelOutputRetryError_ACU(`AI回复过短 (${aiResponse.length} 字符)，低于阈值 (${minReplyLength} 字符)`);
            }
            const tableEditText = toolSql ?? extractCompleteTableEditBlock_ACU(aiResponse || '', settings_ACU.tableEditLastPairOnly !== false);
            if (tableEditText === null) {
                diagnoseResponse('table_edit_block_missing', attempt);
                throw new ModelOutputRetryError_ACU('AI响应中未找到完整有效的 <tableEdit> 标签');
            }
            if (isSqliteMode() && tableEditText && isSqlContent(tableEditText)) {
                try {
                    // 隐藏列保护使用请求前冻结的 live runtime schema 证据，而不是 baseSnapshot：
                    // 历史快照可能缺失 descriptor 或含旧表头，会把 live 合法列误判为隐藏列。
                    assertNoHiddenPhysicalColumnMutations_ACU(
                        // 与提交路径同口径：先去 HTML 注释标记再分句（分句器把 -- 视为 SQL 注释）。
                        splitSqlStatements(stripHtmlCommentMarkersOutsideSqlLiterals_ACU(tableEditText)),
                        job.sqlApplyScope?.runtimeData ? job.sqlApplyScope.runtimeData as any : job.baseSnapshot,
                    );
                } catch (error: any) {
                    diagnoseResponse('sql_column_mutation_rejected', attempt);
                    throw new ModelOutputRetryError_ACU(error?.message || 'SQLite 填表 SQL 无效。');
                }
            }

            return { job, success: true, attempt, aiResponse, tableEditText, rawAiResponse: lastAiResponse, retryHistory };
        } catch (error: any) {
            if (!lastAiResponse && typeof error?.rawResponse === 'string') lastAiResponse = error.rawResponse;
            lastErrorMessage = error?.message || '未知错误';
            lastErrorCategory = error instanceof ModelOutputRetryError_ACU
                || error instanceof RetryableAiResponseError_ACU
                ? 'model'
                : 'infrastructure';
            const warnMessage = sanitizeRetryFeedback_ACU(lastErrorMessage, MAX_WARN_ERROR_LENGTH_ACU);
            logWarn_ACU(`[${formatGroupAttemptLabel_ACU(job)}] 第 ${attempt} 次尝试失败: ${warnMessage}`);
            if (error?.name === 'AbortError' || String(lastErrorMessage).toLowerCase().includes('aborted') || isStopped()) {
                diagnoseResponse('user_aborted', attempt);
                return { job, success: false, attempt, aborted: true };
            }
            if (error instanceof RetryableAiResponseError_ACU && error.continuationExhausted) {
                diagnoseResponse('tool_continuation_exhausted', attempt);
                return { job, success: false, attempt, error: warnMessage, rawError: warnMessage, errorCategory: 'model', continuationExhausted: true };
            }
            if (lastErrorCategory !== 'model') {
                diagnoseResponse('request_failed', attempt);
                const safeError = sanitizeRetryFeedback_ACU(lastErrorMessage, MAX_WARN_ERROR_LENGTH_ACU);
                return {
                    job,
                    success: false,
                    attempt,
                    error: safeError,
                    rawError: safeError,
                    errorCategory: lastErrorCategory,
                };
            }
            if (attempt < maxRetries) {
                retryHistory.push({ response: lastAiResponse, error: sanitizeRetryFeedback_ACU(lastErrorMessage) });
                options.onProgress?.({ phase: 'retry', attempt, maxRetries, message: sanitizeRetryFeedback_ACU(lastErrorMessage, 50) });
                // 等待可被终止打断：停止后立即收尾，不再发下一次请求
                await abortableDelay(5000, effectiveAbortController.signal);
                if (isStopped()) {
                    diagnoseResponse('user_aborted', attempt);
                    return { job, success: false, attempt, aborted: true };
                }
            }
        }
    }

    const safeError = sanitizeRetryFeedback_ACU(lastErrorMessage, MAX_WARN_ERROR_LENGTH_ACU);
    return {
        job,
        success: false,
        attempt: maxRetries,
        error: `填表在 ${maxRetries} 次尝试后仍失败: ${safeError}`,
        rawError: safeError,
        errorCategory: lastErrorCategory,
        rawAiResponse: lastAiResponse,
        retryHistory,
    };
}

function buildSqlInitializationBase_ACU(baseSnapshot: Record<string, any>, targetSheetKeys: string[]) {
    const workingTableData = JSON.parse(JSON.stringify(baseSnapshot || {}));
    const initializedSheetKeys = new Set<string>();

    let templateData: Record<string, any> | null = null;
    let guideData: Record<string, any> | null = null;
    let guidedBaseData: Record<string, any> | null = null;

    try {
        templateData = parseTableTemplateJson_ACU({ stripSeedRows: false }) as Record<string, any> | null;
    } catch (error) {
        logWarn_ACU('[SQL Init] parseTableTemplateJson_ACU failed, fallback to baseSnapshot only.', error);
    }
    try {
        guideData = getChatSheetGuideDataForIsolationKey_ACU(getCurrentIsolationKey_ACU());
        guidedBaseData = guideData ? buildGuidedBaseDataFromSheetGuide_ACU(guideData) : null;
    } catch (error) {
        logWarn_ACU('[SQL Init] getChatSheetGuideDataForIsolationKey_ACU failed, fallback to template/baseSnapshot only.', error);
    }

    const identityTargetData = guidedBaseData && Object.keys(guidedBaseData).some(key => key.startsWith('sheet_'))
        ? guidedBaseData
        : templateData;
    if (identityTargetData) {
        const historicalKeyMigrations = resolveHistoricalSheetKeyMigrations_ACU(workingTableData, identityTargetData);
        for (const [sourceKey, targetKey] of historicalKeyMigrations) {
            workingTableData[targetKey] = workingTableData[sourceKey];
            if (workingTableData[targetKey] && typeof workingTableData[targetKey] === 'object') workingTableData[targetKey].uid = targetKey;
            delete workingTableData[sourceKey];
        }
    }

    if (!workingTableData.mate && templateData?.mate) {
        workingTableData.mate = JSON.parse(JSON.stringify(templateData.mate));
    }

    for (const sheetKey of Array.isArray(targetSheetKeys) ? targetSheetKeys : []) {
        if (!sheetKey || !String(sheetKey).startsWith('sheet_')) continue;

        const templateSheet = templateData?.[sheetKey];
        const guidedSheet = guidedBaseData?.[sheetKey];
        const existingSheet = workingTableData?.[sheetKey];
        const sourceSheet = guidedSheet || templateSheet;
        if ((!existingSheet || typeof existingSheet !== 'object') && (!sourceSheet || typeof sourceSheet !== 'object')) continue;

        let sheetChanged = false;
        if (!existingSheet || typeof existingSheet !== 'object') {
            workingTableData[sheetKey] = {};
            sheetChanged = true;
        }

        const targetSheet = workingTableData[sheetKey];
        const fallbackUid = guidedSheet?.uid || templateSheet?.uid;
        const fallbackName = guidedSheet?.name || templateSheet?.name;
        const fallbackSourceData = guidedSheet?.sourceData && typeof guidedSheet.sourceData === 'object'
            ? guidedSheet.sourceData
            : (templateSheet?.sourceData && typeof templateSheet.sourceData === 'object' ? templateSheet.sourceData : null);
        const fallbackUpdateConfig = guidedSheet?.updateConfig && typeof guidedSheet.updateConfig === 'object'
            ? guidedSheet.updateConfig
            : (templateSheet?.updateConfig && typeof templateSheet.updateConfig === 'object' ? templateSheet.updateConfig : null);
        const fallbackExportConfig = guidedSheet?.exportConfig && typeof guidedSheet.exportConfig === 'object'
            ? guidedSheet.exportConfig
            : (templateSheet?.exportConfig && typeof templateSheet.exportConfig === 'object' ? templateSheet.exportConfig : null);
        const fallbackOrderNo = guidedSheet?.orderNo !== undefined ? guidedSheet.orderNo : templateSheet?.orderNo;
        const headerRow = Array.isArray(targetSheet?.content?.[0])
            ? targetSheet.content[0]
            : (Array.isArray(guidedSheet?.content?.[0])
                ? guidedSheet.content[0]
                : (Array.isArray(templateSheet?.content?.[0]) ? templateSheet.content[0] : null));

        if (!targetSheet.uid && fallbackUid) { targetSheet.uid = fallbackUid; sheetChanged = true; }
        if (!targetSheet.name && fallbackName) { targetSheet.name = fallbackName; sheetChanged = true; }
        if ((!targetSheet.sourceData || typeof targetSheet.sourceData !== 'object') && fallbackSourceData) {
            targetSheet.sourceData = JSON.parse(JSON.stringify(fallbackSourceData));
            sheetChanged = true;
        } else if (!targetSheet?.sourceData?.ddl && fallbackSourceData?.ddl) {
            targetSheet.sourceData = { ...(targetSheet.sourceData || {}), ddl: fallbackSourceData.ddl };
            sheetChanged = true;
        }
        if ((!targetSheet.updateConfig || typeof targetSheet.updateConfig !== 'object') && fallbackUpdateConfig) {
            targetSheet.updateConfig = JSON.parse(JSON.stringify(fallbackUpdateConfig));
            sheetChanged = true;
        }
        if ((!targetSheet.exportConfig || typeof targetSheet.exportConfig !== 'object') && fallbackExportConfig) {
            targetSheet.exportConfig = JSON.parse(JSON.stringify(fallbackExportConfig));
            sheetChanged = true;
        }
        if ((targetSheet.orderNo === undefined || targetSheet.orderNo === null) && fallbackOrderNo !== undefined) {
            targetSheet.orderNo = fallbackOrderNo;
            sheetChanged = true;
        }

        if (!Array.isArray(targetSheet.content)) {
            targetSheet.content = headerRow ? [JSON.parse(JSON.stringify(headerRow))] : [];
            sheetChanged = true;
        } else if (targetSheet.content.length === 0 && headerRow) {
            targetSheet.content = [JSON.parse(JSON.stringify(headerRow))];
            sheetChanged = true;
        } else if (!Array.isArray(targetSheet.content[0]) && headerRow) {
            targetSheet.content[0] = JSON.parse(JSON.stringify(headerRow));
            sheetChanged = true;
        }

        if (shouldUseInitialSeedRows_ACU() && Array.isArray(targetSheet.content) && targetSheet.content.length <= 1) {
            let seedRows = getEffectiveSeedRowsForSheet_ACU(sheetKey, { guideData, allowTemplateFallback: true });
            if ((!Array.isArray(seedRows) || seedRows.length === 0) && Array.isArray(sourceSheet?.content) && sourceSheet.content.length > 1) {
                seedRows = JSON.parse(JSON.stringify(sourceSheet.content.slice(1)));
            }
            if (Array.isArray(seedRows) && seedRows.length > 0) {
                targetSheet.content = [targetSheet.content[0] || [], ...JSON.parse(JSON.stringify(seedRows))];
                targetSheet.content = ensureStableRowIdsForSheetContent_ACU(targetSheet.content);
                sheetChanged = true;
            }
        }

        if (sheetChanged) initializedSheetKeys.add(sheetKey);
    }

    return { workingTableData, initializedSheetKeys };
}

function sortGroupFillResponses_ACU(responses: GroupFillResponse_ACU[]): GroupFillResponse_ACU[] {
    return [...responses].sort((a, b) => {
        const jobA = a.job;
        const jobB = b.job;
        return (jobA?.saveTargetIndex || 0) - (jobB?.saveTargetIndex || 0)
            || (jobA?.batchNumber || 0) - (jobB?.batchNumber || 0)
            || (jobA?.groupId || 0) - (jobB?.groupId || 0)
            || String(jobA?.groupKey || '').localeCompare(String(jobB?.groupKey || ''));
    });
}

function isGroupFillSqlResponse_ACU(response: GroupFillResponse_ACU): boolean {
    return typeof response.tableEditText === 'string' && isSqlContent(response.tableEditText);
}

function getMixedSqliteNonSqlResponses_ACU(responses: GroupFillResponse_ACU[]): GroupFillResponse_ACU[] {
    if (!isSqliteMode()) return [];
    const hasSql = responses.some(isGroupFillSqlResponse_ACU);
    if (!hasSql) return [];
    return responses.filter(response => response.tableEditText !== '' && !isGroupFillSqlResponse_ACU(response));
}

function buildMixedSqliteFormatError_ACU(nonSqlResponses: GroupFillResponse_ACU[]): string {
    const groupLabels = nonSqlResponses.map(formatResponseGroupReference_ACU).join(', ');
    return `SQLite 严格模式下同一批分组填表禁止混合 SQL/非 SQL 输出；以下分组未返回 SQL tableEdit：${groupLabels}。请只重试这些分组，并输出 SQL。`;
}

async function applyUnifiedGroupFillResponsesCore_ACU(
    responses: GroupFillResponse_ACU[],
    baseSnapshot: Record<string, any>,
    options: {
        saveTargetIndex: number;
        updateMode: string;
        isImportMode: boolean;
        chatKey?: string;
        isolationKey?: string;
        targetGuard?: TableFillTargetGuard_ACU;
        isAborted?: () => boolean;
        templateScope?: TemplateScope_ACU;
        sqlApplyScope?: SqlTableApplyScope_ACU;
        replaceExistingIncremental?: { targetMessageIndices: number[]; targetSheetKeys: string[] };
        manualRefillProgress?: ManualRefillProgressV2_ACU;
        manualRefillSession?: ManualRefillSession_ACU;
        syncAfterCommit?: boolean;
        baseRevision?: string | null;
        manualCatchUpRunId?: string;
        commitMode?: 'persist_v2' | 'stage_only';
        stagingSession?: TableFillStagingSession_ACU;
        performanceRunId?: string;
        performanceParentSpanId?: string;
    }
): Promise<CardUpdateResult> {
    if (options.isAborted?.()) return { success: false, modifiedKeys: [], aborted: true };
    if (!Array.isArray(responses) || responses.length === 0) {
        return { success: false, modifiedKeys: [], error: '统一提交失败：responses 为空。', errorCategory: 'precondition' };
    }
    if (!baseSnapshot || typeof baseSnapshot !== 'object') {
        return { success: false, modifiedKeys: [], error: '统一提交失败：baseSnapshot 无效。', errorCategory: 'precondition' };
    }

    const sortedResponses = sortGroupFillResponses_ACU(responses);
    const firstJob = sortedResponses[0]?.job;
    const capturedChatKey = options.chatKey ?? firstJob?.chatKey;
    const capturedIsolationKey = options.isolationKey ?? firstJob?.isolationKey ?? getCurrentIsolationKey_ACU();
    const capturedSqlApplyScope = options.sqlApplyScope ?? firstJob?.sqlApplyScope;
    const capturedTemplateScope = options.templateScope !== undefined
        ? options.templateScope
        : firstJob?.templateScope !== undefined
        ? firstJob.templateScope
        : capturedSqlApplyScope
        ? buildTemplateScopeFromData_ACU(capturedSqlApplyScope.templateData)
        : resolveTemplateScope_ACU(capturedIsolationKey);

    // 请求前冻结 runtime schema 失败 = 本地前置条件/infrastructure 失败：
    // 模型无法通过重试修复，不得进入 UNIFIED_GROUP_ERROR_FEEDBACK、不得触发第二次模型调用。
    const runtimeSchemaFailure = capturedSqlApplyScope?.runtimeSchemaFailure;
    if (runtimeSchemaFailure) {
        return {
            success: false,
            modifiedKeys: [],
            error: `统一提交失败：SQLite runtime schema 冻结失败（${runtimeSchemaFailure.code}）。${sanitizeRetryFeedback_ACU(runtimeSchemaFailure.message)}`,
            errorCategory: 'infrastructure' as const,
        };
    }

    const seenTargetSheetKeys = new Set<string>();
    const allTargetSheetKeySet = new Set<string>();
    for (const response of sortedResponses) {
        if (!response.success || !response.aiResponse || response.tableEditText === undefined || response.tableEditText === null || !response.job) {
            return { success: false, modifiedKeys: [], error: '统一提交失败：存在未完成或无效的 group 响应。', errorCategory: 'precondition' };
        }
        for (const sheetKey of response.job.targetSheetKeys || []) {
            if (seenTargetSheetKeys.has(sheetKey)) {
                return { success: false, modifiedKeys: [], error: `统一提交失败：targetSheetKeys 存在重叠冲突 (${sheetKey})。`, errorCategory: 'precondition' };
            }
            seenTargetSheetKeys.add(sheetKey);
            allTargetSheetKeySet.add(sheetKey);
        }
    }

    const hasSqlResponse = isSqliteMode() && sortedResponses.some(isGroupFillSqlResponse_ACU);
    const nonSqlResponsesInMixedSqlite = getMixedSqliteNonSqlResponses_ACU(sortedResponses);
    if (hasSqlResponse && nonSqlResponsesInMixedSqlite.length > 0) {
        return {
            success: false,
            modifiedKeys: [],
            error: buildMixedSqliteFormatError_ACU(nonSqlResponsesInMixedSqlite),
            errorCategory: 'model',
        };
    }

    if (hasSqlResponse) {
        const operations: TableMutationOperationV2_ACU[] = [];
        const sqlTexts: string[] = [];
        // 与 sqlTexts 一一对应的 response，避免屏蔽后按索引取值错位。
        const sqlResponses: typeof sortedResponses = [];
        // 模板只起指导作用：范围外的表连 SQL 一起屏蔽。
        // 只屏蔽写入而仍执行 SQL，会在运行时改动范围外的表并产生无法回放的孤立增量。
        const sqlScope = capturedTemplateScope;
        const sqlScopedKeys = (keys: readonly string[]) => filterSheetKeysByTemplateScope_ACU(keys, sqlScope);

        for (const response of sortedResponses) {
            if (response.tableEditText === '') continue;
            const scopedTargets = sqlScopedKeys(response.job.targetSheetKeys || []);
            if ((response.job.targetSheetKeys || []).length > 0 && scopedTargets.length === 0) {
                logDebug_ACU(`[TemplateScope] ${formatResponseGroupReference_ACU(response)} 的目标表不在模板范围内，已屏蔽其 SQL。`);
                continue;
            }
            let reboundStatements: string[];
            try {
                // 列 registry 只注册本次请求的 SQL 活动表（scope 已过滤非首列空表头表）：
                // 休眠表即使被 AI 猜中也不进入 registry，杜绝把它当作可写目标。
                const activeSheetKeySet = capturedSqlApplyScope?.activeSheetKeys
                    ? new Set(capturedSqlApplyScope.activeSheetKeys)
                    : undefined;
                // [统一 schema 权威] 重绑 targetData 使用请求前冻结的 live runtime schema 视图，
                // 而不是 baseSnapshot（历史 replay/merge 基底只承担数据/CAS/操作职责）。
                // baseSnapshot 含旧空表头时不再阻断对 live 合法表的 SQL 校验（test31 根因修复）。
                const rebindTargetData = (capturedSqlApplyScope?.runtimeData
                    ? capturedSqlApplyScope.runtimeData
                    : baseSnapshot) as any;
                reboundStatements = rebindSqlMutationIdentifiers_ACU(
                    normalizeSqlStatementsForRuntimeLog_ACU(response.tableEditText || ''),
                    rebindTargetData,
                    capturedSqlApplyScope?.templateData,
                    { requireKnownTables: true, targetSheetKeys: activeSheetKeySet, requireKnownInsertColumns: true },
                );
                // collect 不是安全边界。执行前再次校验 AI SQL，防止导出函数被直接调用时绕过白名单。
                assertNoHiddenPhysicalColumnMutations_ACU(reboundStatements, capturedSqlApplyScope?.runtimeData ? capturedSqlApplyScope.runtimeData as any : baseSnapshot);
            } catch (error: any) {
                // 歧义英文表名属于前置条件失败：AI 无法通过重试解决，回灌错误只会浪费模型调用并等待 5 秒。
                // 分类为 precondition，不包装 ModelOutputRetryError_ACU、不回灌、不重试。
                const isAliasAmbiguous = error?.code === 'SQL_ALIAS_AMBIGUOUS_ACU';
                // 本地 runtime schema 问题（冻结失败/漂移）也是前置条件/infrastructure 失败：
                // 模型无法修复，禁止回灌 UNIFIED_GROUP_ERROR_FEEDBACK。
                const isRuntimeSchemaError = error instanceof SqlRuntimeSchemaInvalidError_ACU
                    || error instanceof SqlRuntimeSchemaStaleError_ACU
                    || error?.code === 'SQL_RUNTIME_SCHEMA_INVALID_ACU'
                    || error?.code === 'SQL_RUNTIME_SCHEMA_STALE_ACU';
                return {
                    success: false,
                    modifiedKeys: [],
                    error: isAliasAmbiguous || isRuntimeSchemaError
                        ? `统一提交失败：${formatResponseGroupReference_ACU(response)} ${sanitizeRetryFeedback_ACU(error?.message || String(error))}`
                        : `统一提交失败：${formatResponseGroupReference_ACU(response)} SQL 校验失败。${sanitizeRetryFeedback_ACU(error?.message || String(error))}`,
                    errorCategory: isAliasAmbiguous || isRuntimeSchemaError ? 'precondition' : 'model',
                };
            }

            if (Array.isArray(response.job.targetSheetKeys) && response.job.targetSheetKeys.length > 0) {
                // 授权集合必须与"已按 TemplateScope 过滤的目标"一致：隐藏表已从 scope 移除，
                // 即使 AI 仍把它写进 targetSheetKeys，也不得授权写入（阶段3：统一 allowed）。
                // 表名归属以冻结 runtime 视图为准：baseSnapshot 可能是旧 schema/空表头，
                // 用它反查会让真实表被误判为"未授权"或"范围外"。
                const authorization = authorizeSqlStatementsForTargets_ACU(
                    reboundStatements,
                    scopedTargets,
                    capturedSqlApplyScope?.runtimeData ? capturedSqlApplyScope.runtimeData as any : baseSnapshot,
                );
                if (authorization.ok === false) {
                    return {
                        success: false,
                        modifiedKeys: [],
                        error: authorization.reason === 'unauthorized'
                            ? `统一提交失败：${formatResponseGroupReference_ACU(response)} 越权修改了非目标表 (${authorization.unauthorizedKeys.join(', ')})。允许写入表：${formatAllowedSheetKeys_ACU(scopedTargets)}。`
                            : `统一提交失败：${formatResponseGroupReference_ACU(response)} 的 SQL 仅修改非目标表，已全部丢弃。允许写入表：${formatAllowedSheetKeys_ACU(scopedTargets)}。请仅生成允许表的写入。`,
                        errorCategory: 'model',
                    };
                }
                if (authorization.discardedKeys.length > 0) {
                    logWarn_ACU(`[TargetScope] ${formatResponseGroupReference_ACU(response)} 已丢弃仅影响非目标表的 SQL statement: ${authorization.discardedKeys.join(', ')}`);
                }
                reboundStatements = authorization.statements;
            }
            const sqlText = reboundStatements.join(';\n');
            sqlTexts.push(sqlText);
            sqlResponses.push(response);
        }

        if (sqlTexts.length === 0) {
            // 全部目标表都在模板范围外：无需执行也无需提交，避免写出空 entry。
            logDebug_ACU('[TemplateScope] 本次 SQL 填表的目标表全部在模板范围外，已跳过提交。');
            return { success: true, modifiedKeys: [], tableData: baseSnapshot as any };
        }

        // 边界前 staging：SQL 只在 detached provider 上执行，结果收口进目标表 overlay，
        // 不进入公共提交模型，因此聊天 V2 frame 与共享 runtime 都不被改写。
        if (options.commitMode === 'stage_only' && options.stagingSession) {
            const staged = await options.stagingSession.applyBucket({
                historicalBase: baseSnapshot,
                saveTargetIndex: options.saveTargetIndex,
                updateMode: options.updateMode,
                sqlTexts,
                sqlApplyScope: capturedSqlApplyScope,
            });
            if (staged.ok === false) {
                return {
                    success: false,
                    modifiedKeys: [],
                    error: sanitizeRetryFeedback_ACU(staged.error, MAX_WARN_ERROR_LENGTH_ACU),
                    errorCategory: staged.errorCategory,
                };
            }
            return { success: true, modifiedKeys: [...options.stagingSession.getTargetOverlay().targetSheetKeys], tableData: staged.tableData as any };
        }

        const commitResult = await runTableUpdateCommit_ACU<{ modifiedKeys: string[] }>({
            source: 'group_fill',
            reason: 'applyUnifiedGroupFillResponses:runtime_sql',
            chatKey: capturedChatKey,
            isolationKey: capturedIsolationKey,
            targetGuard: options.targetGuard,
            isAborted: options.isAborted,
            writeSet: buildWriteSetForSheetKeys_ACU([...allTargetSheetKeySet].filter(sheetKey => sqlScopedKeys([sheetKey]).length > 0), baseSnapshot),
            baseRevision: options.baseRevision,
            workingDataMode: 'none',
            initialData: baseSnapshot as any,
            targetMessageIndex: options.saveTargetIndex,
            targetSheetKeys: null,
            updateGroupKeys: null,
            trackingSheetKeys: null,
            trackAsUpdate: true,
            replaceExistingIncremental: options.replaceExistingIncremental,
            manualRefillProgress: options.manualRefillProgress,
            ...(options.manualRefillSession ? { manualRefillSession: options.manualRefillSession } : {}),
            manualCatchUpRunId: options.manualCatchUpRunId,
            commitMode: options.commitMode,
            skipChatSave: options.isImportMode,
        }, async () => {
            const liveChatKey = currentChatFileIdentifier_ACU;
            const liveFirstMessage = getChatArray_ACU()?.[0];
            const liveBeforeSql = currentJsonTableData_ACU;
            const scopeStillCurrent = () => currentChatFileIdentifier_ACU === liveChatKey
                && getCurrentIsolationKey_ACU() === capturedIsolationKey && getChatArray_ACU()?.[0] === liveFirstMessage;
            const provider = await ensureStorageProviderReady_ACU();
            if (!scopeStillCurrent()) {
                return { success: false, error: FILL_RUN_CHAT_CHANGED_ERROR_ACU, errorCategory: 'precondition' as const };
            }
            if (typeof provider.applyEditsWithSystemRowIds !== 'function') {
                return {
                    success: false,
                    error: '统一提交失败：SQLite provider 不支持原子 row_id 分配。',
                    errorCategory: 'infrastructure' as const,
                };
            }
            let parseResult: any;
            try {
                parseResult = provider.applyEditsWithSystemRowIds(sqlTexts, options.updateMode, capturedSqlApplyScope);
                sqlTexts.splice(0, sqlTexts.length, ...parseResult.materializedSqlTexts);
            } catch (error: any) {
                if (scopeStillCurrent() && currentJsonTableData_ACU !== liveBeforeSql) _set_currentJsonTableData_ACU(liveBeforeSql);
                const rawErrorMessage = error?.message || String(error);
                const isInfrastructureError = error instanceof SqlRuntimeSnapshotError_ACU
                    || error instanceof SqlRuntimeSchemaInvalidError_ACU
                    || error instanceof SqlRuntimeSchemaStaleError_ACU;
                // 优先用执行方按实际执行语句换算出的分组下标；倒推只作为兜底。
                const failedGroupIndex = typeof error?.failedGroupIndex === 'number' ? error.failedGroupIndex : -1;
                const failedGroupKey = (failedGroupIndex >= 0 ? sqlResponses[failedGroupIndex]?.job?.groupKey : null)
                    || findSqlFailureGroupKey_ACU(sqlTexts, sqlResponses, rawErrorMessage);
                return {
                    success: false,
                    error: error instanceof SqlRowIdMaterializationError_ACU
                        ? `统一提交失败：AI SQL 行身份分配失败。${sanitizeRetryFeedback_ACU(rawErrorMessage)}`
                        : failedGroupKey
                        ? `统一提交失败：${formatResponseGroupReference_ACU(sortedResponses.find(response => response.job.groupKey === failedGroupKey) || sortedResponses[0])} SQL 执行失败。${sanitizeRetryFeedback_ACU(rawErrorMessage)}`
                        : `统一提交失败：SQL 执行失败。${sanitizeRetryFeedback_ACU(rawErrorMessage)}`,
                    errorCategory: isInfrastructureError ? 'infrastructure' as const : 'model' as const,
                };
            }
            if (!parseResult?.success) {
                return {
                    success: false,
                    error: parseResult?.error ? `统一提交失败：SQL 执行失败。${sanitizeRetryFeedback_ACU(parseResult.error)}` : '统一提交失败：SQL 执行失败。',
                    errorCategory: 'model',
                };
            }

            // 自动编号只复制会修改的纪要/大纲表，其余表共享这次执行的只读快照。
            const runtimeData = { ...parseResult.tableData } as Record<string, any>;
            operations.length = 0;
            const parsedModifiedKeys: string[] = Array.isArray(parseResult.modifiedKeys)
                ? parseResult.modifiedKeys.filter((key: unknown): key is string => typeof key === 'string')
                : [];
            const modifiedKeys: string[] = Array.from(new Set<string>(parsedModifiedKeys)).sort();
            const isFirstTimeInit = await checkIfFirstTimeInit_ACU();
            // 模板只起指导作用：快照只覆盖模板声明的表；范围外的表保持休眠。
            const snapshotScope = capturedTemplateScope;
            const scopedKeys = (keys: readonly string[]) => filterSheetKeysByTemplateScope_ACU(keys, snapshotScope);
            const allRuntimeSheetKeys: string[] = scopedKeys(getSortedSheetKeys_ACU(runtimeData));
            const initializedKeys = scopedKeys([...allTargetSheetKeySet])
                .filter(sheetKey => Boolean((runtimeData as any)?.[sheetKey]) && !Boolean((baseSnapshot as any)?.[sheetKey]))
                .sort();
            const keysToSave = isFirstTimeInit
                ? allRuntimeSheetKeys
                : scopedKeys([...new Set([...modifiedKeys, ...initializedKeys])].sort());
            const keysToTrack = scopedKeys([...new Set([...modifiedKeys, ...initializedKeys])].sort());
            // 自动编号（live SQL 填表出口）：作用于本次持久化范围内启用锁的总结/大纲表。
            const renumberedSheetKeys = applyAutoNumberingWithinScope_ACU(runtimeData, keysToSave);
            const numberingFailure = syncAutoNumberedColumns_ACU(provider, parseResult.tableData, runtimeData, renumberedSheetKeys);
            if (numberingFailure) return numberingFailure;
            // 与快照路径同理：缺少 full checkpoint 锚点时本次写入是初始
            // checkpoint，只接受 afterData，不能附带 sql_sheet_batch operations；但若已存在
            // 可由模板临时基线回放的 orphan artifacts，则必须保留本次 operations，供 persist
            // 层校验 replay + operations === afterData 后升级为 integrity_repair checkpoint。
            // Prompt 上下文保持执行开始时的冻结快照；但 checkpoint 拓扑是持久化事实，
            // 首个 bucket 成功后必须立即对后续 bucket 可见，不能继续使用旧快照。
            const persistChat = getChatArray_ACU() || [];
            const persistIsolationKey = capturedIsolationKey;
            const hasCheckpointAnchor = hasAnyV2Checkpoint_ACU(
                persistChat,
                persistIsolationKey,
                options.saveTargetIndex,
            );
            const hasTemporaryReplayArtifacts = !hasCheckpointAnchor
                && hasUnanchoredReplayArtifactsForChatV2_ACU(persistChat, persistIsolationKey, { maxMessageIndex: options.saveTargetIndex });
            if (hasCheckpointAnchor || hasTemporaryReplayArtifacts) {
                // 只遍历实际执行过的 SQL（范围外的表已在收集阶段整条屏蔽），
                // 因此 sqlResponses 与 sqlTexts 一一对应，不会错位。
                for (let index = 0; index < sqlResponses.length; index += 1) {
                    const response = sqlResponses[index];
                    const operationBuild = buildSqlSheetBatchOperationsFromText_ACU(sqlTexts[index] || '', runtimeData, scopedKeys(response.job.targetSheetKeys || []));
                    if (operationBuild.success === false) {
                        return {
                            success: false,
                            error: `统一提交失败：${formatResponseGroupReference_ACU(response)} ${sanitizeRetryFeedback_ACU(operationBuild.error)}`,
                            errorCategory: 'model' as const,
                            // SQL 已在 live 引擎提交：让提交方重载运行时，避免孤儿行。
                            runtimeMutated: true,
                        };
                    }
                    operations.push(...operationBuild.operations);
                }
                operations.splice(0, operations.length, ...stabilizeNondeterministicSqlOperations_ACU(operations, runtimeData));
                // sql_sheet_batch 回放不应用自动编号：对编号实际变化的表追加 sheet_replace
                // 覆盖，保证回放结果与 afterData（含编号）逐字节一致。
                operations.push(...buildSheetReplaceOperationsFromData_ACU(runtimeData, renumberedSheetKeys, 'system'));
            } else {
                logDebug_ACU(
                    `[V2 Fill] 目标楼层 #${options.saveTargetIndex} 前无承载目标表的 full checkpoint，`
                    + `本次以初始 checkpoint 形式提交 SQL 运行时快照（tracked=${keysToTrack.join(',') || '无'}）。`,
                );
            }
            const fillAttemptKeys = scopedKeys([...allTargetSheetKeySet])
                .filter(sheetKey => Boolean((runtimeData as any)?.[sheetKey]))
                .sort();
            const revisionWriteSet = modifiedKeys.map(sheetKey => ({ kind: 'sheet' as const, sheetKey }));

            return {
                success: true,
                value: { modifiedKeys },
                tableData: runtimeData as any,
                mutationResult: { changes: parseResult.appliedEdits || 0, errors: [] },
                persist: {
                    targetSheetKeys: keysToSave,
                    updateGroupKeys: fillAttemptKeys,
                    trackingSheetKeys: keysToTrack,
                    trackAsUpdate: true,
                    operations,
                    revisionWriteSet,
                    beforePersist: buildFlightModeHiddenRowsBeforePersist_ACU(baseSnapshot, options.isImportMode),
                },
            };
        });

        if (!commitResult.success || !commitResult.value) {
            return {
                success: false,
                modifiedKeys: [],
                error: sanitizeRetryFeedback_ACU(commitResult.error || '统一提交失败。', MAX_WARN_ERROR_LENGTH_ACU),
                errorCategory: commitResult.errorCategory || 'infrastructure',
            };
        }
        const postCommitWarnings: TableUpdatePostCommitWarning_ACU[] = [];
        if (!options.isImportMode && options.syncAfterCommit !== false && commitResult.tableData) {
            postCommitWarnings.push(...await refreshCommittedWorldbook_ACU(commitResult.tableData));
        }
        return { success: true, modifiedKeys: commitResult.value.modifiedKeys, tableData: commitResult.tableData as any, ...(postCommitWarnings.length ? { postCommitWarnings } : {}) };
    }

    const postCommitWarnings: TableUpdatePostCommitWarning_ACU[] = [];
    const sqlInitialization = isSqliteMode()
        ? buildSqlInitializationBase_ACU(baseSnapshot, [...allTargetSheetKeySet])
        : { workingTableData: JSON.parse(JSON.stringify(baseSnapshot)), initializedSheetKeys: new Set<string>() };

    let workingTableData = sqlInitialization.workingTableData;
    const initializedSheetKeys = sqlInitialization.initializedSheetKeys;
    const modifiedKeySet = new Set<string>();
    const operations: TableMutationOperationV2_ACU[] = [];

    for (const response of sortedResponses) {
        if (response.tableEditText === '') continue;
        let parseResult: any;
        if (isSqliteMode() && typeof response.tableEditText === 'string' && isSqlContent(response.tableEditText)) {
            parseResult = await applySqlEditsToTableDataSnapshot_ACU(
                response.tableEditText,
                workingTableData,
                options.updateMode,
                {
                    targetSheetKeys: response.job.targetSheetKeys,
                    requireSheetScopedOperations: true,
                    allowSingleTargetFallback: true,
                },
            );
            if (parseResult?.success && parseResult.workingData) {
                workingTableData = parseResult.workingData;
                if (Array.isArray(parseResult.operations)) operations.push(...parseResult.operations);
            }
        } else {
            parseResult = parseAndApplyTableEditsToData_ACU(response.aiResponse!, workingTableData, options.updateMode);
        }
        const parseResultObject = typeof parseResult === 'object' && parseResult !== null ? parseResult : null;
        const parseSuccess = parseResultObject ? parseResultObject.success : !!parseResult;
        const parsedKeys = parseResultObject ? (parseResultObject.modifiedKeys || []) : (response.job?.targetSheetKeys || []);
        const appliedEdits = parseResultObject && typeof parseResultObject.appliedEdits === 'number'
            ? parseResultObject.appliedEdits
            : (Array.isArray(parsedKeys) ? parsedKeys.length : 0);
        const parseError = parseResultObject && typeof parseResultObject.error === 'string'
            ? parseResultObject.error.trim()
            : '';
        if (!parseSuccess) {
            // 空指令零操作提交（v9.1.5 行为恢复）：全部指令被模式门静默过滤
            // （appliedEdits===0 && failedEdits===0，仅 tableEdit 解析器带 failedEdits 计数），
            // 按零操作 precondition 处理，不进入 AI 重试；failedEdits>0 仍是模型问题。
            const zeroOpRejection = parseResultObject
                && appliedEdits === 0
                && typeof parseResultObject.failedEdits === 'number'
                && parseResultObject.failedEdits === 0;
            if (zeroOpRejection) {
                return {
                    success: false,
                    modifiedKeys: [],
                    error: `统一提交失败：${formatResponseGroupReference_ACU(response)} 零操作提交（${typeof parseResultObject.totalCommands === 'number' ? parseResultObject.totalCommands : 0} 条指令均未应用且未失败）。`,
                    errorCategory: 'precondition',
                };
            }
            return {
                success: false,
                modifiedKeys: [],
                error: parseError
                    ? `统一提交失败：${formatResponseGroupReference_ACU(response)} 解析或应用失败。${sanitizeRetryFeedback_ACU(parseError)}`
                    : `统一提交失败：${formatResponseGroupReference_ACU(response)} 解析或应用失败。`,
                errorCategory: 'model',
            };
        }
        if (Array.isArray(response.job.targetSheetKeys) && response.job.targetSheetKeys.length > 0) {
            const allowedSheetKeys = new Set(response.job.targetSheetKeys);
            const unauthorizedKeys = parsedKeys.filter((sheetKey: string) => !allowedSheetKeys.has(sheetKey));
            if (unauthorizedKeys.length > 0) {
                return {
                    success: false,
                    modifiedKeys: [],
                    error: `统一提交失败：${formatResponseGroupReference_ACU(response)} 越权修改了非目标表 (${unauthorizedKeys.join(', ')})。允许写入表：${formatAllowedSheetKeys_ACU(response.job.targetSheetKeys)}。`,
                    errorCategory: 'model',
                };
            }
        }
        parsedKeys.forEach((sheetKey: string) => modifiedKeySet.add(sheetKey));
    }

    applySpecialIndexSequenceToSummaryTables_ACU(workingTableData);

    const modifiedKeys = [...modifiedKeySet].sort();
    if (!options.isImportMode) {
        const isFirstTimeInit = await checkIfFirstTimeInit_ACU();
        // 模板只起指导作用：快照只覆盖模板声明的表。
        // 模板范围外的表保持休眠，其数据留在更早的帧与保留边界 checkpoint 中，不被覆盖也不被删除。
        const snapshotScope = capturedTemplateScope;
        const scopedKeys = (keys: readonly string[]) => filterSheetKeysByTemplateScope_ACU(keys, snapshotScope);
        const allUnifiedSheetKeys = scopedKeys(getSortedSheetKeys_ACU(workingTableData));
        const initializedKeys = [...initializedSheetKeys].sort();
        const keysToSave = isFirstTimeInit
            ? allUnifiedSheetKeys
            : scopedKeys([...new Set([...modifiedKeys, ...initializedKeys])].sort());
        const keysToTrack = scopedKeys([...new Set([...modifiedKeys, ...initializedKeys])].sort());
        const fillAttemptKeys = [...allTargetSheetKeySet]
            .filter(sheetKey => Boolean((workingTableData as any)?.[sheetKey]))
            .filter(sheetKey => scopedKeys([sheetKey]).length > 0)
            .sort();
        // 目标楼层前没有 full checkpoint 锚点时，本次写入会被 persist 层当作初始
        // full checkpoint；pristine 场景只接受 afterData 快照。若已有可临时回放的
        // orphan artifacts，则必须保留本次 operations，由 persist 验证
        // temporary replay + operations === afterData 后升级为 integrity_repair checkpoint。
        // 同 SQLite 路径：只冻结 AI 上下文，不冻结存储锚点事实。
        // 否则首 bucket 建立 checkpoint 后，后续 bucket 仍会被误判为无锚点。
        const persistChat = getChatArray_ACU() || [];
        const persistIsolationKey = capturedIsolationKey;
        const hasCheckpointAnchor = hasAnyV2Checkpoint_ACU(
            persistChat,
            persistIsolationKey,
            options.saveTargetIndex,
        );
        const hasTemporaryReplayArtifacts = !hasCheckpointAnchor
            && hasUnanchoredReplayArtifactsForChatV2_ACU(persistChat, persistIsolationKey, { maxMessageIndex: options.saveTargetIndex });
        let effectiveOperations: TableMutationOperationV2_ACU[] = [];
        if (hasCheckpointAnchor || hasTemporaryReplayArtifacts) {
            // operations 必须与 keysToSave 用同一份模板范围：若为范围外的表写增量，
            // 而 checkpoint 又不含该表，回放时会建不出表并以 no such table 失败。
            const scopedOperations = operations.filter(operation => {
                const sheetKey = (operation as any)?.sheetKey;
                if (typeof sheetKey !== 'string' || !sheetKey.startsWith('sheet_')) return true;
                return scopedKeys([sheetKey]).length > 0;
            });
            effectiveOperations = [...scopedOperations, ...buildSheetReplaceOperationsFromData_ACU(workingTableData, keysToSave, 'system')];
        } else {
            // 本次写入将成为初始 full checkpoint，afterData 快照已包含全部结果；
            // 记录日志便于区分“按设计走 checkpoint”与“锚点判定异常导致数据未落增量”。
            logDebug_ACU(
                `[V2 Fill] 目标楼层 #${options.saveTargetIndex} 前无承载目标表的 full checkpoint，`
                + `本次以初始 checkpoint 形式提交快照（tracked=${keysToTrack.join(',') || '无'}）。`,
            );
        }
        const revisionWriteSet = modifiedKeys.map(sheetKey => ({ kind: 'sheet' as const, sheetKey }));
        // 边界前 staging：DSL 已在隔离副本上应用完毕，这里只把目标表收口进 overlay。
        if (options.commitMode === 'stage_only' && options.stagingSession) {
            const staged = await options.stagingSession.applyBucket({
                historicalBase: baseSnapshot,
                saveTargetIndex: options.saveTargetIndex,
                updateMode: options.updateMode,
                appliedTableData: workingTableData,
            });
            if (staged.ok === false) {
                return {
                    success: false,
                    modifiedKeys,
                    error: sanitizeRetryFeedback_ACU(staged.error, MAX_WARN_ERROR_LENGTH_ACU),
                    errorCategory: staged.errorCategory,
                };
            }
            return { success: true, modifiedKeys, tableData: staged.tableData as any };
        }
        const commitResult = await runTableUpdateCommit_ACU<{ modifiedKeys: string[] }>({
            source: 'group_fill',
            reason: 'applyUnifiedGroupFillResponses:snapshot',
            chatKey: capturedChatKey,
            isolationKey: capturedIsolationKey,
            targetGuard: options.targetGuard,
            isAborted: options.isAborted,
            writeSet: buildWriteSetForSheetKeys_ACU([...allTargetSheetKeySet], baseSnapshot),
            revisionWriteSet,
            baseRevision: options.baseRevision,
            performanceRunId: options.performanceRunId,
            performanceParentSpanId: options.performanceParentSpanId,
            workingDataMode: 'none',
            initialData: baseSnapshot as any,
            targetMessageIndex: options.saveTargetIndex,
            targetSheetKeys: keysToSave,
            updateGroupKeys: fillAttemptKeys,
            trackingSheetKeys: keysToTrack,
            trackAsUpdate: true,
            operations: effectiveOperations,
            replaceExistingIncremental: options.replaceExistingIncremental,
            manualRefillProgress: options.manualRefillProgress,
            ...(options.manualRefillSession ? { manualRefillSession: options.manualRefillSession } : {}),
            manualCatchUpRunId: options.manualCatchUpRunId,
            commitMode: options.commitMode,
        }, () => ({
            success: true,
            value: { modifiedKeys },
            tableData: workingTableData as any,
            persist: {
                beforePersist: buildFlightModeHiddenRowsBeforePersist_ACU(baseSnapshot, options.isImportMode),
            },
        }));
        if (!commitResult.success) {
            return {
                success: false,
                modifiedKeys,
                error: sanitizeRetryFeedback_ACU(commitResult.error || '统一提交失败：保存聊天记录失败。', MAX_WARN_ERROR_LENGTH_ACU),
                errorCategory: commitResult.errorCategory || 'infrastructure',
            };
        }

        if (options.syncAfterCommit !== false) {
            const lorebookSpan = startRuntimePerformanceSpan_ACU('table-fill-worldbook-sync', {
                runId: options.performanceRunId,
                parentSpanId: options.performanceParentSpanId,
                settings: settings_ACU,
                metrics: { targetMessageIndex: options.saveTargetIndex },
            });
            postCommitWarnings.push(...await refreshCommittedWorldbook_ACU(workingTableData));
            lorebookSpan.end({ success: postCommitWarnings.length === 0 });
            // 刷新失败时照旧跳过向量收尾，但不推翻已完成的表格提交。
            if (postCommitWarnings.length === 0 && getCurrentWorldbookConfig_ACU().summaryVectorIndexModeEnabled === true) {
                const vectorSpan = startRuntimePerformanceSpan_ACU('table-fill-vector-flush', {
                    runId: options.performanceRunId,
                    parentSpanId: options.performanceParentSpanId,
                    settings: settings_ACU,
                    metrics: { targetMessageIndex: options.saveTargetIndex },
                });
                try {
                    await runSummaryVectorFollowupAfterTableFill_ACU({
                        tableData: workingTableData as Record<string, any>,
                        modifiedKeys,
                        targetMessageIndex: options.saveTargetIndex,
                        reason: 'unified_group_fill_complete',
                    });
                    vectorSpan.end({ success: true });
                } catch (error) {
                    vectorSpan.end({ success: false });
                    throw error;
                }
            }
        }
    }

    return { success: true, modifiedKeys, tableData: workingTableData as any, ...(postCommitWarnings.length ? { postCommitWarnings } : {}) };
}

export function applyUnifiedGroupFillResponses_ACU(
    ...args: Parameters<typeof applyUnifiedGroupFillResponsesCore_ACU>
): ReturnType<typeof applyUnifiedGroupFillResponsesCore_ACU> {
    const responses = args[0];
    const options = args[2];
    const performanceSpan = startRuntimePerformanceSpan_ACU('table-fill-apply', {
        runId: options.performanceRunId,
        parentSpanId: options.performanceParentSpanId,
        settings: settings_ACU,
        metrics: {
            groupCount: Array.isArray(responses) ? responses.length : 0,
            targetMessageIndex: options.saveTargetIndex,
        },
    });
    // 提交期诊断（移植上游 ece65f80）：仅诊断任务留痕。
    const autoFill = responses?.some(response => response?.job?.requestOptions?.autoFillDiagnostics === true);
    if (autoFill) logAutoFillStage_ACU('commit_started', { runId: options.performanceRunId, groupCount: responses.length });
    return applyUnifiedGroupFillResponsesCore_ACU(args[0], args[1], {
        ...options,
        performanceParentSpanId: performanceSpan.id,
    }).then(result => {
        performanceSpan.end({ success: result.success, changedSheetCount: result.modifiedKeys.length });
        if (autoFill) {
            logAutoFillStage_ACU('commit_result', { runId: options.performanceRunId, success: result.success, sheetCount: result.modifiedKeys.length });
            if (!result.success) logAutoFillSkip_ACU('commit_failed', {
                runId: options.performanceRunId, stage: 'commit',
                diagnosticCode: result.diagnosticCode, errorCategory: result.errorCategory,
            });
        }
        return result;
    }, error => {
        performanceSpan.end({ success: false });
        if (autoFill) logAutoFillSkip_ACU('commit_failed', {
            runId: options.performanceRunId, stage: 'commit', diagnosticCode: 'commit_exception',
        });
        throw error;
    });
}

async function processGroupedRuntimeChunkCore_ACU(
    groups: GroupedRuntimeUpdateGroup_ACU[],
    mode: string,
    options: {
        isImportMode?: boolean;
        abortController?: AbortController;
        replaceExistingIncremental?: boolean;
        buildManualRefillSession?: (bucket: { saveTargetIndex: number; sheetKeys: string[] }) => ManualRefillSession_ACU;
        buildManualRefillProgress?: (bucket: {
            saveTargetIndex: number;
            messageIndices: number[];
            sheetKeys: string[];
            committedBucketCount: number;
        }) => ManualRefillProgressV2_ACU;
        onBucketCommitted?: (bucket: {
            saveTargetIndex: number;
            messageIndices: number[];
            sheetKeys: string[];
            committedBucketCount: number;
        }) => void;
        syncAfterCommit?: boolean;
        onProgress?: (event: CardUpdateProgressEvent) => void;
        respectGlobalStop?: boolean;
        stopSeqAtStart?: number;
        /** 手动追平 run 专用标记：执行阶段再次发生 migration 视为 topology drift 并中止。 */
        manualCatchUpRun?: boolean;
        /** 手动追平 run 的 runId，用于 provisional bridge 写入准入（t5）。 */
        manualCatchUpRunId?: string;
        /** 手动重填专用豁免：清旧数据后从头重填，中间 bucket 目标早于
         *  清理前保留的旧 full checkpoint 是预期行为（commitManualRefillSheetSnapshotInRangeAtomic_ACU
         *  在全部 bucket 提交后才原子写新 checkpoint）。豁免仅限重填路径。
         *  同时表示基底边界保持「bucket 首楼 - 1」：重填依赖临时基线逐 bucket 累积，
         *  不能把目标楼层上（已清理/待重建）的帧纳入基底。 */
        skipWriteTargetAdmission?: boolean;
        /** 提交模式：stage_only 只更新 run 级 staging 目标表 overlay，不写聊天 V2 frame。 */
        commitMode?: 'persist_v2' | 'stage_only';
        /** stage_only 期间的 detached 执行会话；缺省时 bucket 仍走普通持久化提交。 */
        stagingSession?: TableFillStagingSession_ACU;
        performanceRunId?: string;
        performanceParentSpanId?: string;
    } = {}
): Promise<{ success: boolean; failedGroups: string[]; error?: string; aborted?: boolean; committedBucketCount: number; committedDataBucketCount: number; diagnosticCode?: ManualUpdateResult['diagnosticCode']; postCommitWarnings?: TableUpdatePostCommitWarning_ACU[] }> {
    if (!Array.isArray(groups) || groups.length === 0) {
        return { success: true, failedGroups: [], committedBucketCount: 0, committedDataBucketCount: 0 };
    }
    const stopSeqAtStart = options.stopSeqAtStart ?? getTableFillStopSeq_ACU();
    if (getTableFillStopSeq_ACU() !== stopSeqAtStart || options.abortController?.signal.aborted) {
        return { success: false, failedGroups: groups.map(group => group.key), aborted: true, committedBucketCount: 0, committedDataBucketCount: 0 };
    }
    const schedulingIdentitySnapshot = cloneTableDataSnapshot_ACU(currentJsonTableData_ACU);

    const migration = await ensureLegacyStorageMigratedBeforeWrite_ACU('processGroupedRuntimeChunk');
    if (!migration.success) {
        return {
            success: false,
            failedGroups: groups.map(group => group.key),
            error: sanitizeRetryFeedback_ACU(migration.error || '旧存储迁移失败，已阻止本次填表。', MAX_WARN_ERROR_LENGTH_ACU),
            committedBucketCount: 0,
            committedDataBucketCount: 0,
        };
    }
    if (migration.migrated) {
        // 手动追平 run 已在规划前完成迁移；执行阶段再次发生迁移意味着 preflight 之后
        // 拓扑被外部改动（聊天切换、另一 run 抢先迁移等）。继续按旧 plan 写入会把
        // bucket 写到新锚点之前，等价于截图事故的重演，必须视为 topology drift 中止。
        if (mode === 'manual_independent' && options.manualCatchUpRun === true) {
            return {
                success: false,
                failedGroups: groups.map(group => group.key),
                error: sanitizeRetryFeedback_ACU(
                    '手动追平执行阶段检测到 legacy→V2 迁移改变锚点拓扑；已中止，请重新执行追平。',
                    MAX_WARN_ERROR_LENGTH_ACU,
                ),
                committedBucketCount: 0,
                committedDataBucketCount: 0,
                diagnosticCode: 'catch_up_migration_changed_topology',
            };
        }
        await reloadStorageProvider();
    }
    // stage_only 只写 run 级隔离 staging，不触碰聊天；普通提交路径才需要先让聊天追上 runtime。
    if (options.commitMode !== 'stage_only') {
        await flushRuntimeOnlyChangesBeforeFill_ACU('processGroupedRuntimeChunk');
    }

    // 下面一次性捕获本段全部分组的聊天身份与楼层：楼号得仍是本轮开始时那些楼层
    const chunkLastIndex = Math.max(-1, ...groups.flatMap(group => group.indices));
    if (!fillRunTargetsStillInPlace_ACU(chunkLastIndex)) {
        return {
            success: false,
            failedGroups: groups.map(group => group.key),
            error: FILL_RUN_CHAT_CHANGED_ERROR_ACU,
            committedBucketCount: 0,
            committedDataBucketCount: 0,
        };
    }
    const executionScope = await captureFillExecutionScope_ACU({
        runId: options.performanceRunId,
        parentSpanId: options.performanceParentSpanId,
    });
    const templateForLookup = executionScope.sqlApplyScope?.templateData || parseTableTemplateJson_ACU({ stripSeedRows: true });
    const failedGroups = new Set<string>();
    let firstError: string | undefined;
    // 模板只起指导作用：只有模板声明的表参与填表。
    // 范围未知时不过滤，避免把所有表判成不参与导致数据写不进去。
    const templateScope = executionScope.templateScope;
    let scopedGroups: GroupedRuntimeUpdateGroup_ACU[];
    try {
        scopedGroups = groups
            .map(group => {
                const reboundSheetKeys = templateForLookup
                    ? rebindSheetKeysThroughTableAliases_ACU(group.sheetKeys || [], schedulingIdentitySnapshot, templateForLookup)
                    : [...(group.sheetKeys || [])];
                const scopedSheetKeys = filterSheetKeysByTemplateScope_ACU(reboundSheetKeys, templateScope);
                if (scopedSheetKeys.length === reboundSheetKeys.length) return { ...group, sheetKeys: scopedSheetKeys };
                const dropped = reboundSheetKeys.filter(sheetKey => !scopedSheetKeys.includes(sheetKey));
                logDebug_ACU(`[TemplateScope] ${formatGroupReference_ACU(group)} 剔除模板未声明的表：${dropped.join('、')}。`);
                return { ...group, sheetKeys: scopedSheetKeys };
            })
            .filter(group => (group.sheetKeys || []).length > 0);
    } catch (error) {
        const message = error instanceof SheetTableAliasResolutionError_ACU ? error.message : String(error);
        return {
            success: false,
            failedGroups: groups.map(group => group.key),
            error: sanitizeRetryFeedback_ACU(message, MAX_WARN_ERROR_LENGTH_ACU),
            committedBucketCount: 0,
            committedDataBucketCount: 0,
        };
    }
    if (scopedGroups.length === 0) {
        logDebug_ACU('[TemplateScope] 所有分组的目标表都不在模板范围内，本次无需填表。');
        return { success: true, failedGroups: [], committedBucketCount: 0, committedDataBucketCount: 0 };
    }

    const transactionBuckets = new Map<string, {
        saveTargetIndex: number;
        batchNumber: number;
        updateMode: string;
        plannedJobs: PlannedGroupedRuntimeJob_ACU[];
    }>();

    for (const group of scopedGroups) {
        const batchSize = Math.max(1, Number(group.batchSize) || Number(settings_ACU.updateBatchSize) || 2);
        const groupBatches: number[][] = [];
        for (let i = 0; i < group.indices.length; i += batchSize) {
            groupBatches.push(group.indices.slice(i, i + batchSize));
        }

        for (let i = 0; i < groupBatches.length; i++) {
            const batchIndices = groupBatches[i];
            const batchNumber = i + 1;
            const firstMessageIndexOfBatch = batchIndices[0];
            const lastMessageIndexOfBatch = batchIndices[batchIndices.length - 1];
            const finalSaveTargetIndex = lastMessageIndexOfBatch;

            const updateMode = resolveUpdateMode_ACU(mode);
            const bucketKey = `${finalSaveTargetIndex}|${batchNumber}|${updateMode}|${options.isImportMode === true ? 1 : 0}`;
            const plannedJob: PlannedGroupedRuntimeJob_ACU = {
                group,
                batchNumber,
                firstMessageIndexOfBatch,
                lastMessageIndexOfBatch,
                messageIndices: [...batchIndices],
                saveTargetIndex: finalSaveTargetIndex,
                updateMode,
            };
            const existingBucket = transactionBuckets.get(bucketKey);
            if (existingBucket) {
                existingBucket.plannedJobs.push(plannedJob);
            } else {
                transactionBuckets.set(bucketKey, {
                    saveTargetIndex: finalSaveTargetIndex,
                    batchNumber,
                    updateMode,
                    plannedJobs: [plannedJob],
                });
            }
        }
    }

    const orderedBuckets = [...transactionBuckets.values()].sort((a, b) => a.saveTargetIndex - b.saveTargetIndex || a.batchNumber - b.batchNumber);
    const emitBucketProgress = (bucketIndex: number, event: CardUpdateProgressEvent): void => {
        options.onProgress?.({
            ...event,
            currentBatch: bucketIndex + 1,
            totalBatches: orderedBuckets.length,
        });
    };
    const isStopped = () => options.abortController?.signal.aborted === true || getTableFillStopSeq_ACU() !== stopSeqAtStart || (options.respectGlobalStop !== false && isTableFillStopRequested_ACU());
    let committedBucketCount = 0;
    // 与 committedBucketCount 分开计数：伪提交（帧只落进度/事件，modifiedKeys 为空）会推进前者
    // 但不产生任何表数据，UI 与编排器只有后者能证明「真的写了数据」。
    const postCommitWarnings: TableUpdatePostCommitWarning_ACU[] = [];
    let committedDataBucketCount = 0;
    let aborted = false;
    // 因目标楼层失效被中止时报这个原因，而不是笼统的「已终止」（那是用户点终止的说法）
    let staleTargetError: string | undefined;
    const noteStaleTarget = (response: GroupFillResponse_ACU): void => {
        if (response.aborted && response.error === STALE_FILL_TARGET_ERROR_ACU) staleTargetError = response.error;
    };
    for (let bucketIndex = 0; bucketIndex < orderedBuckets.length; bucketIndex++) {
        if (isStopped()) {
            aborted = true;
            break;
        }
        const bucket = orderedBuckets[bucketIndex];
        const maxBucketRetries = Math.max(1, Number(settings_ACU.tableMaxRetries) || 3);
        let retryUnifiedError: string | null = null;
        // 统一提交失败后重试：每组带上自己上一轮的回复与纠错历史。
        const previousResponses = new Map<string, GroupFillResponse_ACU>();
        let bucketSucceeded = false;
        // 阶段 G1：bucket 重试循环外持有 request-scoped replay evidence。
        // 同 bucket 的各次 attempt 共享同一 boundary（mergeBaseMaxMessageIndex），
        // 因此重试可复用首次冷 replay 结果；bucket 提交写入新 chat entry 后
        // headRevision digest 变化，evidence 自然失效（fail-open 回退冷 replay）。
        // 传空对象而非 null：replay 只在冷回放成功后原地写回 evidence，传 null 会被
        // loadV2ReplayMergeBase_ACU 的条件展开丢掉，重试将永远冷回放（接线失效）。
        // 不允许重试（maxBucketRetries === 1）时必须传 null：此时循环体最多执行一次，
        // evidence 绝无被读机会，而 replay 仍会为写回多付一次全表 deepClone —— 纯亏。
        const replayEvidence: import('./v2-replay-session').V2ReplayEvidence_ACU | null =
            maxBucketRetries > 1 ? ({} as import('./v2-replay-session').V2ReplayEvidence_ACU) : null;

        for (let bucketAttempt = 1; bucketAttempt <= maxBucketRetries; bucketAttempt++) {
            if (isStopped()) {
                aborted = true;
                break;
            }
            const chatHistory = executionScope.promptMessages;
            const bucketFirstMessageIndex = Math.min(...bucket.plannedJobs.map(job => job.firstMessageIndexOfBatch));
            const explicitMergeBaseBounds = [...new Set(
                bucket.plannedJobs
                    .map(job => job.group.mergeBaseMaxMessageIndex)
                    .filter((value): value is number => Number.isInteger(value)),
            )];
            if (explicitMergeBaseBounds.length > 1) {
                bucket.plannedJobs.forEach(job => failedGroups.add(job.group.key));
                firstError = firstError || '同一提交批次包含不一致的表格基底边界，已中止以避免重填数据污染。';
                break;
            }
            // 基底边界必须随 bucket 推进：显式边界只作为下界，保证本 bucket 之前刚提交的
            // 增量进入 prompt 基底，同时不把本 bucket 之后尚未处理的楼层带进来。
            // 目标楼层自身已存在的帧（外部 CRUD/init checkpoint）是本次增量的回放基底，
            // 必须纳入，否则 AI 会对已存在的行重复 INSERT。
            const mergeBaseLowerBound = Math.max(
                explicitMergeBaseBounds.length === 1 ? explicitMergeBaseBounds[0] : Number.NEGATIVE_INFINITY,
                bucketFirstMessageIndex - 1,
            );
            const mergeBaseMaxMessageIndex = resolveBucketMergeBaseMaxMessageIndex_ACU({
                lowerBound: mergeBaseLowerBound,
                saveTargetIndex: bucket.saveTargetIndex,
                chat: getChatArray_ACU(),
                isolationKey: executionScope.isolationKey,
                replaceExistingIncremental: options.replaceExistingIncremental === true,
                preserveLowerBound: options.commitMode === 'stage_only' || options.skipWriteTargetAdmission === true,
            });
            if (mergeBaseMaxMessageIndex !== mergeBaseLowerBound) {
                logDebug_ACU(`[Batch ${bucket.batchNumber}] 基底边界提升至目标楼层既有帧：${mergeBaseLowerBound} -> ${mergeBaseMaxMessageIndex}（saveTarget=${bucket.saveTargetIndex}）。`);
            }
            const baseResult: { data: Record<string, any> | null; error: string | null } =
                await buildBatchMergeBase_ACU(bucket.batchNumber, {
                    maxMessageIndex: mergeBaseMaxMessageIndex,
                    // stage_only 在 detached provider 上执行，基底必须来自聊天回放；
                    // 其余 bucket 的 SQL 直接写 live runtime，基底以 live runtime 为准。
                    liveRuntimeAuthoritative: options.commitMode !== 'stage_only',
                }, replayEvidence);
            if (!executionScope.isCurrent()) {
                bucket.plannedJobs.forEach(job => failedGroups.add(job.group.key));
                firstError = firstError || FILL_RUN_CHAT_CHANGED_ERROR_ACU;
                break;
            }
            if (!baseResult.data) {
                bucket.plannedJobs.forEach(job => failedGroups.add(job.group.key));
                firstError = firstError || baseResult.error || '无法构建合并基底，操作已终止。';
                break;
            }

            // staging 期间 bucket 基底 = 历史基底 + 目标表 overlay：后续 bucket 能看见
            // 前序 bucket 的目标表结果，同时不会把边界后的非目标数据提前带进来。
            const mergedBatchData = options.stagingSession
                ? assembleBucketWorkingView_ACU(baseResult.data, options.stagingSession.getTargetOverlay())
                : baseResult.data;
            try {
                bucket.plannedJobs = bucket.plannedJobs.map(plannedJob => ({
                    ...plannedJob,
                    group: {
                        ...plannedJob.group,
                        sheetKeys: rebindSheetKeysThroughTableAliases_ACU(
                            plannedJob.group.sheetKeys || [],
                            templateForLookup || schedulingIdentitySnapshot,
                            mergedBatchData,
                        ),
                    },
                }));
            } catch (error) {
                bucket.plannedJobs.forEach(job => failedGroups.add(job.group.key));
                firstError = firstError || (error instanceof Error ? error.message : String(error));
                break;
            }
            // staging bucket 不得发布共享 runtime：整库视图仍由持久化态权威持有，
            // 目标表的累计结果只存在于 run 级 overlay，边界汇合后才一次性发布。
            if (!options.stagingSession) {
                _set_currentJsonTableData_ACU(mergedBatchData);
            }
            const baseSnapshot = JSON.parse(JSON.stringify(mergedBatchData));
            const bucketSheetKeys = [...new Set(bucket.plannedJobs.flatMap(job => job.group.sheetKeys || []))].sort();
            const baseRevision = captureTableRuntimeRevisionForWriteSet_ACU(
                buildWriteSetForSheetKeys_ACU(bucketSheetKeys, baseSnapshot),
                { chatKey: executionScope.chatKey, isolationKey: executionScope.isolationKey },
            );

            const jobs: GroupFillJob_ACU[] = [];
            for (const plannedJob of bucket.plannedJobs) {
                const isAutoUpdateMode = mode && mode.startsWith('auto');
                const lastAiMessageInBatch = chatHistory[plannedJob.lastMessageIndexOfBatch];
                const lastAiMessageContent = lastAiMessageInBatch?.mes || lastAiMessageInBatch?.message || '';
                const lastAiMessageLength = lastAiMessageContent.length;
                const minReplyLength = settings_ACU.autoUpdateTokenThreshold || 0;
                if (isAutoUpdateMode && lastAiMessageLength < minReplyLength) {
                    logAutoFillSkip_ACU('reply_below_threshold', {
                        runId: options.performanceRunId, stage: 'batch', batchNumber: plannedJob.batchNumber,
                        replyLength: lastAiMessageLength, threshold: minReplyLength,
                    });
                    continue;
                }

                let sliceStartIndex = plannedJob.firstMessageIndexOfBatch;
                if (sliceStartIndex > 0 && chatHistory[sliceStartIndex - 1]?.is_user) {
                    sliceStartIndex--;
                }
                const messagesForContext = chatHistory.slice(sliceStartIndex, plannedJob.lastMessageIndexOfBatch + 1);
                let effectiveRequestOptions = plannedJob.group.requestOptions || null;
                if (effectiveRequestOptions?.tableApiPreset === undefined && Array.isArray(plannedJob.group.sheetKeys) && plannedJob.group.sheetKeys.length > 0) {
                    const firstTableName = templateForLookup?.[plannedJob.group.sheetKeys[0]]?.name || '';
                    const resolvedPreset = resolveTableApiPresetOverride_ACU(firstTableName);
                    if (resolvedPreset) {
                        effectiveRequestOptions = { ...(effectiveRequestOptions || {}), tableApiPreset: resolvedPreset };
                    }
                }
                // 自动模式默认开启诊断：runId/批次随任务透传，准备/响应/提交三段可用同一 runId 串联。
                if (isAutoUpdateMode) effectiveRequestOptions = {
                    ...(effectiveRequestOptions || {}), autoFillDiagnostics: true,
                    performanceRunId: options.performanceRunId, batchNumber: plannedJob.batchNumber,
                };

                jobs.push({
                    groupKey: plannedJob.group.key,
                    groupId: plannedJob.group.groupId,
                    batchNumber: plannedJob.batchNumber,
                    targetSheetKeys: plannedJob.group.sheetKeys,
                    messagesForContext,
                    saveTargetIndex: plannedJob.saveTargetIndex,
                    updateMode: plannedJob.updateMode,
                    requestOptions: effectiveRequestOptions,
                    baseSnapshot,
                    baseRevision,
                    isImportMode: options.isImportMode === true,
                    chatKey: executionScope.chatKey,
                    isolationKey: executionScope.isolationKey,
                    templateScope: executionScope.templateScope,
                    sqlApplyScope: executionScope.sqlApplyScope,
                    targetGuard: options.isImportMode === true ? undefined : executionScope.targetGuard,
                    performanceRunId: options.performanceRunId,
                    performanceParentSpanId: options.performanceParentSpanId,
                });
            }

            // 回放根准入：任何写目标早于最新 full checkpoint 的 bucket 必须在
            // AI 调用（collectGroupFillResponse_ACU → callCustomOpenAI_ACU）之前被阻止。
            // 否则 AI 先消耗 token，写入阶段才被 persist 层 fail-fast（persist.ts:1908）。
            // provisional bridge run（manual catch-up 追平）跳过此处：其写入安全由
            // orchestrateManualCatchUp_ACU 的 ensureManualCatchUpAnchorBeforeTarget_ACU 预检
            // 与 persist 层 bridge 写入授权（persist.ts:2293-2295）双层保证，且此处依赖的
            // readActiveProvisionalBridge_ACU 在编排层无法可靠读取（bridge 状态在 persist 事务内）。
            // 手动重填（clearBeforeUpdate）也跳过此处：重填先清旧增量，中间 bucket 目标
            // 早于清理后保留的旧 full checkpoint 是预期（末尾 commitManualRefillSheetSnapshotInRangeAtomic_ACU
            // 才原子写新 checkpoint）；清理前 refillAdmission 已对范围末尾做准入。
            // stage_only 边界前段同样跳过：staging 不写聊天 V2 frame，不参与 replay 根准入，
            // 准入检查只针对真正持久化到聊天的目标。
            if (!options.manualCatchUpRunId && !options.skipWriteTargetAdmission && options.commitMode !== 'stage_only') {
                for (const job of jobs) {
                    const writeTargetAdmission = assertWriteTargetNotBeforeReplayRoot_ACU({
                        chat: getChatArray_ACU() || [],
                        isolationKey: job.isolationKey,
                        targetMessageIndex: job.saveTargetIndex,
                    });
                    if (!writeTargetAdmission.allow) {
                        failedGroups.add(job.groupKey);
                        firstError = firstError || `写目标早于 V2 回放根，已阻止本次填表：${writeTargetAdmission.reason}`;
                        logDebug_ACU(`[V2 准入] 阻止填表：${writeTargetAdmission.reason}`);
                    }
                }
            }
            if (firstError) {
                break;
            }


            if (jobs.length === 0) {
                bucketSucceeded = true;
                break;
            }

            // 请求级世界书读取上下文：一个 bucket attempt 一个 context，
            // 同 bucket sibling jobs 与格式重试共享物理读取；bucket 完成后 dispose，
            // 下一 bucket 新建以便看到前一 bucket 提交后同步到世界书的新内容。
            const bucketReadContext = createLorebookReadContext_ACU({
                source: 'form_fill_bucket',
                isActive: () => !isStopped(),
                isAborted: () => isStopped(),
            });
            const disposeBucketReadContext = () => {
                try { bucketReadContext.dispose(); } catch { /* dispose 幂等 */ }
            };
            try {
            const settledResponses = await Promise.allSettled(jobs.map(job => collectGroupFillResponse_ACU(
                    job,
                    retryUnifiedError ? buildGroupRetryFeedback_ACU(retryUnifiedError, previousResponses.get(job.groupKey)) : undefined,
                    options.abortController,
                    {
                        onProgress: event => emitBucketProgress(bucketIndex, event),
                        respectGlobalStop: options.respectGlobalStop,
                        worldbookReadContext: bucketReadContext,
                    },
                )));
            let responses: GroupFillResponse_ACU[] = [];
            let collectFailed = false;
            let collectError: string | undefined;

            for (let i = 0; i < settledResponses.length; i++) {
                const settledResponse = settledResponses[i];
                if (settledResponse.status === 'rejected') {
                    collectFailed = true;
                    collectError = collectError || (settledResponse.reason instanceof Error ? settledResponse.reason.message : String(settledResponse.reason || 'AI响应收集失败'));
                    continue;
                }
                noteStaleTarget(settledResponse.value);
                if (!settledResponse.value.success || settledResponse.value.aborted || !settledResponse.value.aiResponse) {
                    collectFailed = true;
                    collectError = collectError || settledResponse.value.error || settledResponse.value.rawError || 'AI响应收集失败';
                    continue;
                }
                responses.push(settledResponse.value);
            }

            if (collectFailed) {
                jobs.forEach(job => failedGroups.add(job.groupKey));
                firstError = firstError || collectError || 'AI响应收集失败';
                break;
            }

            if (isSqliteMode()) {
                const responseByGroupKey = new Map<string, GroupFillResponse_ACU>();
                responses.forEach(response => responseByGroupKey.set(response.job.groupKey, response));
                let nonSqlResponses = getMixedSqliteNonSqlResponses_ACU(responses);
                let formatError = nonSqlResponses.length > 0 ? buildMixedSqliteFormatError_ACU(nonSqlResponses) : '';
                for (let formatAttempt = 1; nonSqlResponses.length > 0 && formatAttempt < maxBucketRetries; formatAttempt += 1) {
                    emitBucketProgress(bucketIndex, {
                        phase: 'retry',
                        attempt: formatAttempt,
                        maxRetries: maxBucketRetries,
                        message: formatError.substring(0, 50),
                    });
                    const retryJobs = nonSqlResponses.map(response => response.job);
                    const retrySettled = await Promise.allSettled(retryJobs.map(job => collectGroupFillResponse_ACU(
                        job,
                        buildGroupRetryFeedback_ACU(formatError, responseByGroupKey.get(job.groupKey)),
                        options.abortController,
                        {
                            onProgress: event => emitBucketProgress(bucketIndex, event),
                            respectGlobalStop: options.respectGlobalStop,
                            worldbookReadContext: bucketReadContext,
                        },
                    )));
                    for (let i = 0; i < retrySettled.length; i++) {
                        const settledResponse = retrySettled[i];
                        if (settledResponse.status === 'fulfilled') noteStaleTarget(settledResponse.value);
                        if (settledResponse.status === 'fulfilled' && settledResponse.value.success && !settledResponse.value.aborted && settledResponse.value.aiResponse) {
                            responseByGroupKey.set(settledResponse.value.job.groupKey, settledResponse.value);
                        }
                    }
                    if (staleTargetError) { aborted = true; break; }
                    responses = jobs
                        .map(job => responseByGroupKey.get(job.groupKey))
                        .filter((response): response is GroupFillResponse_ACU => Boolean(response));
                    nonSqlResponses = getMixedSqliteNonSqlResponses_ACU(responses);
                    formatError = nonSqlResponses.length > 0 ? buildMixedSqliteFormatError_ACU(nonSqlResponses) : '';
                }
                if (aborted) break;
                if (nonSqlResponses.length > 0) {
                    nonSqlResponses.forEach(response => failedGroups.add(response.job.groupKey));
                    firstError = firstError || formatError;
                    break;
                }
            }

            if (isStopped()) {
                aborted = true;
                break;
            }
            emitBucketProgress(bucketIndex, { phase: 'saving' });
            const replacementMessageIndices = [...new Set(bucket.plannedJobs.flatMap(job => job.messageIndices))].sort((left, right) => left - right);
            const replacementSheetKeys = [...new Set(bucket.plannedJobs.flatMap(job => job.group.sheetKeys || []))].sort();
            const applyResult = await applyUnifiedGroupFillResponses_ACU(responses, baseSnapshot, {
                saveTargetIndex: bucket.saveTargetIndex,
                updateMode: bucket.updateMode,
                isImportMode: options.isImportMode === true,
                ...(options.replaceExistingIncremental === true ? {
                    replaceExistingIncremental: {
                        targetMessageIndices: replacementMessageIndices,
                        targetSheetKeys: replacementSheetKeys,
                    },
                } : {}),
                ...(options.buildManualRefillProgress ? {
                    manualRefillProgress: options.buildManualRefillProgress({
                        saveTargetIndex: bucket.saveTargetIndex,
                        messageIndices: replacementMessageIndices,
                        sheetKeys: replacementSheetKeys,
                        committedBucketCount,
                    }),
                } : {}),
                manualRefillSession: options.buildManualRefillSession?.({
                    saveTargetIndex: bucket.saveTargetIndex,
                    sheetKeys: replacementSheetKeys,
                }),
                syncAfterCommit: options.syncAfterCommit,
                baseRevision,
                chatKey: executionScope.chatKey,
                isolationKey: executionScope.isolationKey,
                // 导入只生成候选、不写聊天楼层，不受目标楼层守卫约束
                targetGuard: options.isImportMode === true ? undefined : executionScope.targetGuard,
                isAborted: isStopped,
                templateScope: executionScope.templateScope,
                sqlApplyScope: executionScope.sqlApplyScope,
                manualCatchUpRunId: options.manualCatchUpRunId,
                commitMode: options.commitMode,
                stagingSession: options.stagingSession,
                performanceRunId: options.performanceRunId,
                performanceParentSpanId: options.performanceParentSpanId,
            });
            if (applyResult.success) {
                postCommitWarnings.push(...(applyResult.postCommitWarnings || []));
                const nextCommittedBucketCount = committedBucketCount + 1;
                if (Array.isArray(applyResult.modifiedKeys) && applyResult.modifiedKeys.length > 0) {
                    committedDataBucketCount += 1;
                }
                options.onBucketCommitted?.({
                    saveTargetIndex: bucket.saveTargetIndex,
                    messageIndices: replacementMessageIndices,
                    sheetKeys: replacementSheetKeys,
                    committedBucketCount: nextCommittedBucketCount,
                });
                emitBucketProgress(bucketIndex, { phase: 'complete' });
                bucketSucceeded = true;
                committedBucketCount = nextCommittedBucketCount;
                break;
            }

            const safeApplyError = sanitizeRetryFeedback_ACU(applyResult.error || '统一提交失败。', MAX_WARN_ERROR_LENGTH_ACU);
            if (applyResult.errorCategory !== 'model') {
                jobs.forEach(job => failedGroups.add(job.groupKey));
                firstError = firstError || safeApplyError;
                break;
            }
            retryUnifiedError = safeApplyError;
            responses.forEach(response => previousResponses.set(response.job.groupKey, response));
            if (bucketAttempt >= maxBucketRetries) {
                jobs.forEach(job => failedGroups.add(job.groupKey));
                firstError = firstError || `统一提交在 ${maxBucketRetries} 次尝试后仍失败: ${retryUnifiedError}`;
            } else {
                emitBucketProgress(bucketIndex, {
                    phase: 'retry',
                    attempt: bucketAttempt,
                    maxRetries: maxBucketRetries,
                    message: sanitizeRetryFeedback_ACU(retryUnifiedError, 50),
                });
            }
            } finally {
                disposeBucketReadContext();
            }
        }

        if (aborted || (!bucketSucceeded && isStopped())) {
            aborted = true;
            break;
        }
        if (!bucketSucceeded) {
            // 连续前沿模型不允许跨过失败 bucket 继续提交，否则会制造无法自动追平的内部空洞。
            break;
        }
    }

    if (aborted) {
        return { success: false, failedGroups: [...failedGroups], error: staleTargetError || '手动更新已终止。', aborted: true, committedBucketCount, committedDataBucketCount, ...(postCommitWarnings.length ? { postCommitWarnings } : {}) };
    }
    return failedGroups.size > 0
        ? { success: false, failedGroups: [...failedGroups], error: firstError || '统一提交失败。', committedBucketCount, committedDataBucketCount, ...(postCommitWarnings.length ? { postCommitWarnings } : {}) }
        : { success: true, failedGroups: [], committedBucketCount, committedDataBucketCount, ...(postCommitWarnings.length ? { postCommitWarnings } : {}) };
}

export function processGroupedRuntimeChunk_ACU(
    ...args: Parameters<typeof processGroupedRuntimeChunkCore_ACU>
): ReturnType<typeof processGroupedRuntimeChunkCore_ACU> {
    const groups = args[0];
    const options = args[2] || {};
    const performanceSpan = startRuntimePerformanceSpan_ACU('grouped-runtime-chunk', {
        runId: options.performanceRunId,
        parentSpanId: options.performanceParentSpanId,
        settings: settings_ACU,
        metrics: {
            groupCount: Array.isArray(groups) ? groups.length : 0,
            sheetCount: Array.isArray(groups) ? new Set(groups.flatMap(group => group.sheetKeys || [])).size : 0,
            sqlite: isSqliteMode(),
        },
    });
    return processGroupedRuntimeChunkCore_ACU(groups, args[1], {
        ...options,
        performanceParentSpanId: performanceSpan.id,
    }).then(result => {
        performanceSpan.end({ success: result.success, failedGroupCount: result.failedGroups.length, bucketCount: result.committedBucketCount });
        return result;
    }, error => {
        performanceSpan.end({ success: false });
        throw error;
    });
}
/**
 * 自动填表跨 full checkpoint staging 编排器（计划 5.6 执行层）。
 *
 * 由 presentation 层绑定为 AutoUpdateOperations.processStagingGroupedUpdates：
 *  - 无 full checkpoint 或组内无 pre-boundary 索引 → 直接普通分组执行（退化安全）；
 *  - 有 pre-boundary 段 → 先以 commitMode='stage_only' 执行 pre 段（run 级隔离 staging，
 *    不写聊天 V2 frame），到达原 full 边界时用 commitStagedSheetsAtFullBoundaryAtomic_ACU
 *    把累计目标表快照原子折叠为原根的 sheet_rebase，边界后段恢复普通持久化；
 *  - 失败/停止时只丢弃内存 staging（零持久化改写），符合自动填表失败语义矩阵。
 */
export async function executeAutoFillStagingGroups_ACU(
    groups: GroupedRuntimeUpdateGroup_ACU[],
    mode: string,
    options: {
        abortController?: AbortController;
        onProgress?: (event: CardUpdateProgressEvent) => void;
        respectGlobalStop?: boolean;
        stopSeqAtStart?: number;
        performanceRunId?: string;
        performanceParentSpanId?: string;
        /** 调度层预计算的边界元数据（AutoUpdatePlan.boundary 透传）。 */
        boundary?: {
            fullCheckpointIndices: number[];
            requiresBoundaryStaging: boolean;
        };
    } = {},
): Promise<{ success: boolean; failedGroups: string[]; error?: string; aborted?: boolean; committedBucketCount: number; postCommitWarnings?: TableUpdatePostCommitWarning_ACU[] }> {
    const stopSeqAtStart = options.stopSeqAtStart ?? getTableFillStopSeq_ACU();
    const isStopped = () => options.abortController?.signal.aborted || getTableFillStopSeq_ACU() !== stopSeqAtStart;
    const boundary = options.boundary;
    const originalFullIndex = boundary?.fullCheckpointIndices?.length === 1 ? boundary.fullCheckpointIndices[0] : null;
    const normalizedGroups = Array.isArray(groups) ? groups : [];

    // 无 full 根或未标记 staging：直接普通执行，不引入任何 staging 语义。
    if (originalFullIndex === null || normalizedGroups.length === 0) {
        return processGroupedRuntimeChunk_ACU(normalizedGroups, mode, {
            abortController: options.abortController,
            onProgress: options.onProgress,
            respectGlobalStop: options.respectGlobalStop,
            stopSeqAtStart,
            performanceRunId: options.performanceRunId,
            performanceParentSpanId: options.performanceParentSpanId,
        });
    }

    const failedGroups = new Set<string>();
    let firstError: string | undefined;
    let committedBucketCount = 0;
    // 返回类型声明了 postCommitWarnings，staging 各段的结果就必须真正收集进来
    // （与 processGroupedRuntimeChunkCore_ACU 同形）。当前 pre/post 段都传 syncAfterCommit:false，
    // 段级告警恒为空、行为无变化；接上之后未来打开提交后同步或新增告警来源时不再静默丢告警。
    const postCommitWarnings: TableUpdatePostCommitWarning_ACU[] = [];
    let boundaryCommitted = false;
    let stagingRun: TableFillStagingRunContext_ACU | null = null;
    let stagingSession: TableFillStagingSession_ACU | null = null;
    let boundaryPlan: TableFillBoundaryStagingPlan_ACU | null = null;

    // 冻结 run 级 staging scope（与手动追平同款：单 full 根复检、范围、目标表、模板指纹）。
    const isolationKey = getCurrentIsolationKey_ACU();
    const chatKey = currentChatFileIdentifier_ACU;
    const allPendingIndices = [...new Set(normalizedGroups.flatMap(group => group.indices || []))].sort((a, b) => a - b);
    const targetSheetKeys = [...new Set(normalizedGroups.flatMap(group => group.sheetKeys || []))].sort();
    const templateFingerprint = getTableDataFingerprint_ACU(parseTableTemplateJson_ACU({ stripSeedRows: true }) || {});
    try {
        boundaryPlan = planTableFillBoundaryStaging_ACU({
            runKind: 'auto_fill',
            runId: options.performanceRunId || `auto-fill-${Date.now()}`,  // 仅作作用域身份，不写任何持久化
            chatKey,
            isolationKey,
            targetSheetKeys,
            templateFingerprint,
            messageIndices: allPendingIndices,
            fullCheckpointIndices: boundary?.fullCheckpointIndices || [],
        });
    } catch (error: any) {
        return {
            success: false,
            failedGroups: normalizedGroups.map(group => group.key),
            error: `跨 full checkpoint 自动填表规划失败：${error?.message || String(error)}`,
            committedBucketCount: 0,
        };
    }
    if (!boundaryPlan.requiresStaging) {
        // 规划后发现实际无需 staging（如 full 索引被过滤）：普通执行。
        return processGroupedRuntimeChunk_ACU(normalizedGroups, mode, {
            abortController: options.abortController,
            onProgress: options.onProgress,
            respectGlobalStop: options.respectGlobalStop,
            stopSeqAtStart,
            performanceRunId: options.performanceRunId,
            performanceParentSpanId: options.performanceParentSpanId,
        });
    }
    stagingRun = createTableFillStagingRunContext_ACU({
        runId: boundaryPlan.scope.runId,
        chatKey: boundaryPlan.scope.chatKey,
        isolationKey: boundaryPlan.scope.isolationKey,
        targetSheetKeys: boundaryPlan.scope.targetSheetKeys,
        originalFullIndex: boundaryPlan.scope.originalFullIndex,
        originalFullFingerprint: readOriginalFullFrameFingerprint_ACU(
            getChatArray_ACU(),
            boundaryPlan.scope.isolationKey,
            originalFullIndex,
        ),
        templateFingerprint,
    });
    stagingSession = createTableFillStagingSession_ACU(stagingRun);

    try {
        const failFastAfterSegmentError = (error: string) => {
            return {
                success: false as const,
                failedGroups: [...new Set([...failedGroups, ...normalizedGroups.map(group => group.key)])],
                error,
                committedBucketCount,
                ...(postCommitWarnings.length ? { postCommitWarnings } : {}),
            };
        };

        const settleStagingBoundary = async (): Promise<{ ok: true } | { ok: false; error: string; diagnosticCode?: string }> => {
            if (!boundaryPlan || boundaryCommitted) return { ok: true };
            if (!stagingRun || stagingRun.overlay.stagedBucketCount === 0) {
                boundaryCommitted = true;
                return { ok: true };
            }
            const fullIndex = boundaryPlan.scope.originalFullIndex;
            if (fullIndex === null) {
                boundaryCommitted = true;
                return { ok: true };
            }
            const settleResult = await settleStagedBoundaryAndPublish_ACU(stagingRun, fullIndex, stagingSession, undefined, isStopped);
            if (!settleResult.ok) return settleResult;
            boundaryCommitted = true;
            stagingSession = null;
            return { ok: true };
        };

        // 冻结本次 auto_fill 的 schema timeline；组内索引同时按 full 根与
        // schema introduction/rebase/reveal/hide 边界拆段，避免跨结构切换的补写在
        // 单一批次内用错误旧结构生成增量。
        const schemaBoundaries = collectV2SchemaBoundaryIndices_ACU(getChatArray_ACU(), getCurrentIsolationKey_ACU());

        // 三阶段：先跑完所有组的边界前段（全部进 staging），再统一汇合一次，最后跑所有组的边界后段。
        // 逐组「pre → 汇合 → post」时，第一组汇合后 session 已清空，后续组的边界前结果会被静默丢弃。
        const abortedResult = () => ({ success: false, failedGroups: [...failedGroups, ...normalizedGroups.map(g => g.key)], error: '自动填表已终止。', aborted: true, committedBucketCount, ...(postCommitWarnings.length ? { postCommitWarnings } : {}) });
        const plannedGroups = normalizedGroups.map((group) => {
            const groupIndices = [...(group.indices || [])].sort((a, b) => a - b);
            const segments = splitMessageIndicesAtSchemaBoundaries_ACU(groupIndices, originalFullIndex, schemaBoundaries);
            return {
                group,
                preSegments: segments.filter(segment => segment.indices.length > 0 && segment.indices[0] < originalFullIndex),
                postSegments: segments.filter(segment => segment.indices.length > 0 && segment.indices[0] >= originalFullIndex),
            };
        });

        for (const { group, preSegments } of plannedGroups) {
            for (const preSegment of preSegments) {
                if (isStopped()) return abortedResult();
                const preGroups: GroupedRuntimeUpdateGroup_ACU[] = [{
                    ...group,
                    indices: [...preSegment.indices],
                    mergeBaseMaxMessageIndex: preSegment.mergeBaseMaxMessageIndex,
                }];
                const preResult = await processGroupedRuntimeChunk_ACU(preGroups, mode, {
                    abortController: options.abortController,
                    respectGlobalStop: options.respectGlobalStop,
                    stopSeqAtStart,
                    commitMode: 'stage_only',
                    stagingSession: stagingSession || undefined,
                    replaceExistingIncremental: true,
                    syncAfterCommit: false,
                    onProgress: options.onProgress,
                    performanceRunId: options.performanceRunId,
                    performanceParentSpanId: options.performanceParentSpanId,
                });
                committedBucketCount += preResult.committedBucketCount;
                postCommitWarnings.push(...(preResult.postCommitWarnings || []));
                if (!preResult.success) {
                    failedGroups.add(group.key);
                    firstError = firstError || preResult.error || '边界前 staging 提交失败。';
                    return failFastAfterSegmentError(firstError);
                }
            }
        }

        // 首个 post 段提交前收敛 staging：边界前累计快照原子折叠回原根；零 staging 则丢弃。
        const firstGroupWithPost = plannedGroups.find(planned => planned.postSegments.length > 0);
        if (firstGroupWithPost) {
            if (isStopped()) return abortedResult();
            const settleResult = await settleStagingBoundary();
            if (!settleResult.ok) {
                failedGroups.add(firstGroupWithPost.group.key);
                firstError = firstError || `跨根 staging 汇合失败：${(settleResult as { ok: false; error: string }).error}`;
                return failFastAfterSegmentError(firstError);
            }
        }

        for (const { group, postSegments } of plannedGroups) {
            for (const postSegment of postSegments) {
                if (isStopped()) return abortedResult();
                const postGroups: GroupedRuntimeUpdateGroup_ACU[] = [{
                    ...group,
                    indices: [...postSegment.indices],
                    mergeBaseMaxMessageIndex: postSegment.mergeBaseMaxMessageIndex,
                }];
                const postResult = await processGroupedRuntimeChunk_ACU(postGroups, mode, {
                    abortController: options.abortController,
                    respectGlobalStop: options.respectGlobalStop,
                    stopSeqAtStart,
                    replaceExistingIncremental: true,
                    syncAfterCommit: false,
                    onProgress: options.onProgress,
                    performanceRunId: options.performanceRunId,
                    performanceParentSpanId: options.performanceParentSpanId,
                });
                committedBucketCount += postResult.committedBucketCount;
                postCommitWarnings.push(...(postResult.postCommitWarnings || []));
                if (!postResult.success) {
                    failedGroups.add(group.key);
                    firstError = firstError || postResult.error || '边界后持久化提交失败。';
                    return failFastAfterSegmentError(firstError);
                }
            }
        }

        // 所有组都只有 pre-boundary 段（未触发循环内汇合）：正常收尾时仍须把 staging 汇合回原根。
        if (isStopped()) return abortedResult();
        if (!boundaryCommitted && stagingRun && stagingRun.overlay.stagedBucketCount > 0) {
            const settleResult = await settleStagingBoundary();
            if (!settleResult.ok) {
                normalizedGroups.forEach(g => failedGroups.add(g.key));
                firstError = firstError || `跨根 staging 收尾汇合失败：${(settleResult as { ok: false; error: string }).error}`;
            }
        }

        return failedGroups.size > 0
            ? { success: false, failedGroups: [...failedGroups], error: firstError || '跨根 staging 执行失败。', committedBucketCount, ...(postCommitWarnings.length ? { postCommitWarnings } : {}) }
            : { success: true, failedGroups: [], committedBucketCount, ...(postCommitWarnings.length ? { postCommitWarnings } : {}) };
    } finally {
        await stagingSession?.discard();
    }
}


/**
 * 执行单次卡片更新的核心逻辑（AI调用 + 重试 + 解析 + 保存）
 * 纯业务逻辑，不驱动 UI。通过可选的 onProgress 回调传递纯数据进度事件。
 * presentation 层根据返回值和进度事件自行决定 UI 操作。
 */
export async function executeCardUpdateCore_ACU(
    messagesToUse: any[],
    saveTargetIndex: number,
    isImportMode: boolean,
    updateMode: string,
    isSilentMode: boolean,
    targetSheetKeys: string[] | null,
    requestOptions: Record<string, any> | null,
    abortController: AbortController | null = new AbortController(),
    progressContext: BatchUpdateProgressContext | null = null,
    onProgress?: (event: CardUpdateProgressEvent) => void,
    admissionContext?: {
        /** 跳过写目标回放根准入（import/内部合法路径显式声明，不得由普通自动入口使用）。 */
        skipWriteTargetAdmission?: boolean;
    },
): Promise<CardUpdateResult> {
    // 向后兼容：历史调用可能把 onProgress 作为第9参传入
    if (typeof progressContext === 'function' && !onProgress) {
        onProgress = progressContext as unknown as (event: CardUpdateProgressEvent) => void;
        progressContext = null;
    }
    // 兜底保护：若误传了非对象 progressContext，避免读取属性报错
    if (progressContext && typeof progressContext !== 'object') {
        progressContext = null;
    }
    const effectiveAbortController = abortController || new AbortController();
    const stopSeqAtStart = progressContext?.stopSeqAtStart ?? getTableFillStopSeq_ACU();
    const isStopped = () => effectiveAbortController.signal.aborted || getTableFillStopSeq_ACU() !== stopSeqAtStart || isTableFillStopRequested_ACU();

    const emitProgress = (event: CardUpdateProgressEvent): void => {
        onProgress?.({
            ...event,
            ...(progressContext
                ? {
                    currentBatch: progressContext.currentBatch,
                    totalBatches: progressContext.totalBatches,
                }
                : {}),
        });
    };
    let success = false;
    const postCommitWarnings: TableUpdatePostCommitWarning_ACU[] = [];
    let modifiedKeys: string[] = [];
    const maxRetries = settings_ACU.tableMaxRetries || 3;
    const executionScope = await captureFillExecutionScope_ACU();
    const writeTargetAdmission = assertWriteTargetNotBeforeReplayRoot_ACU({
        chat: getChatArray_ACU() || [],
        isolationKey: executionScope.isolationKey,
        targetMessageIndex: saveTargetIndex,
    });

    try {
        // V2 replay-root 准入（spv8.9）：任何写目标早于最新 full checkpoint 的
        // 自动/legacy 填表必须在 AI 调用（collectGroupFillResponse_ACU →
        // prepareAIInput/callCustomOpenAI）之前被结构化阻断，否则 AI 先消耗 token，
        // 写入阶段才被 persist 层 fail-fast。import 模式只生成候选不写聊天 frame，
        // 不受写目标回放根约束；provisional bridge（manual catch-up）例外由
        // manualCatchUpRunId 匹配 active bridge 放行。
        if (writeTargetAdmission.allow === false) {
            // 仅普通自动/legacy 路径受写目标回放根约束；import 只生成候选不写聊天 frame，
            // skipWriteTargetAdmission 由内部合法路径显式声明（不得被普通自动入口使用）。
            if (!isImportMode && !admissionContext?.skipWriteTargetAdmission) {
            // allow===false 分支必然携带 reason/targetMessageIndex/latestFullCheckpointIndex；
            // 联合类型收窄因 reason?: never 失效，此处显式取窄成员。
            const admissionFailure = writeTargetAdmission as { allow: false; reason: string; targetMessageIndex: number; latestFullCheckpointIndex: number };
            const diagnostic: WriteTargetAdmissionDiagnostic_ACU = {
                executionPath: 'legacy_auto',
                targetMessageIndex: saveTargetIndex,
                latestReplayRootIndex: admissionFailure.latestFullCheckpointIndex,
            };
            return {
                success: false,
                modifiedKeys: [],
                error: admissionFailure.reason,
                diagnosticCode: 'write_target_before_replay_root',
                diagnostic,
            };
            }
        }
        // 纠错历史跨 attempt 累积；每次 collect 只跑一轮，提交失败的报错由这里补记。
        const retryHistory: TableFillRetryTurn_ACU[] = [];
        let lastAiResponse = '';

        for (let attempt = 1; attempt <= maxRetries; attempt++) {
            lastAiResponse = '';
            const attemptReadContext = createLorebookReadContext_ACU({ source: 'form_fill_legacy', isActive: () => !isStopped(), isAborted: isStopped });
            try {
                let rawBaseSnapshot: Record<string, any> = getRuntimeTableDataSnapshot_ACU(progressContext?.batchBaseSnapshot || null) || {};
                const baseRevision = captureTableRuntimeRevisionForWriteSet_ACU(
                    buildWriteSetForSheetKeys_ACU(targetSheetKeys, rawBaseSnapshot),
                    { chatKey: executionScope.chatKey, isolationKey: executionScope.isolationKey },
                );
                const currentJob: GroupFillJob_ACU = {
                    groupKey: `legacy_execute_${saveTargetIndex}`,
                    groupId: 0,
                    batchNumber: progressContext?.currentBatch || 1,
                    targetSheetKeys,
                    messagesForContext: messagesToUse,
                    saveTargetIndex,
                    updateMode,
                    requestOptions,
                    baseSnapshot: rawBaseSnapshot,
                    baseRevision,
                    isImportMode,
                    chatKey: executionScope.chatKey,
                    isolationKey: executionScope.isolationKey,
                    templateScope: executionScope.templateScope,
                    sqlApplyScope: executionScope.sqlApplyScope,
                    targetGuard: isImportMode ? undefined : executionScope.targetGuard,
                };
                const collectResult = await collectGroupFillResponse_ACU(
                    currentJob,
                    { retryHistory },
                    effectiveAbortController,
                    { onProgress: emitProgress, maxRetriesOverride: 1, worldbookReadContext: attemptReadContext },
                );
                lastAiResponse = collectResult.rawAiResponse || collectResult.aiResponse || '';

                if (collectResult.aborted || isStopped()) {
                    return { success: false, modifiedKeys: [], aborted: true, ...(collectResult.error ? { error: collectResult.error } : {}) };
                }
                if (collectResult.continuationExhausted) {
                    return { success: false, modifiedKeys: [], error: collectResult.error, errorCategory: 'model' };
                }
                if (!collectResult.success || !collectResult.aiResponse) {
                    throw new UpdateAttemptError_ACU(
                        collectResult.rawError || collectResult.error || 'AI响应收集失败',
                        collectResult.errorCategory || 'infrastructure',
                    );
                }

                emitProgress({ phase: 'parsing' });
                const aiResponse = collectResult.aiResponse;

                if (isSqliteMode()
                    && typeof collectResult.tableEditText === 'string'
                    && collectResult.tableEditText.trim()
                    && !isSqlContent(collectResult.tableEditText)) {
                    return {
                        success: false,
                        modifiedKeys: [],
                        error: 'SQLite 填表仅接受 SQL tableEdit；拒绝非 SQL 输出，未进入 JSON snapshot 分支。',
                        errorCategory: 'model',
                    };
                }

                const isSqlTableEdit = isSqliteMode() && typeof collectResult.tableEditText === 'string' && isSqlContent(collectResult.tableEditText);

                if (isSqlTableEdit) {
                    const writeSet = Array.isArray(targetSheetKeys) && targetSheetKeys.length > 0
                        ? targetSheetKeys.map(sheetKey => ({ kind: 'sheet' as const, sheetKey }))
                        : [{ kind: 'all' as const }];
                    const commitResult = await runTableUpdateCommit_ACU<CardUpdateResult>({
                        source: 'group_fill',
                        reason: 'executeCardUpdateCore',
                        chatKey: executionScope.chatKey,
                        isolationKey: executionScope.isolationKey,
                        targetGuard: isImportMode ? undefined : executionScope.targetGuard,
                        isAborted: isStopped,
                        writeSet,
                        baseRevision,
                        workingDataMode: 'none',
                        initialData: rawBaseSnapshot as any,
                        targetMessageIndex: saveTargetIndex,
                        targetSheetKeys: null,
                        updateGroupKeys: null,
                        trackingSheetKeys: null,
                        trackAsUpdate: true,
                        skipChatSave: isImportMode,
                    }, async () => {
                        const provider = await ensureStorageProviderReady_ACU();
                        if (typeof provider.applyEditsWithSystemRowIds !== 'function') {
                            return {
                                success: false,
                                error: 'SQLite provider 不支持原子 row_id 分配。',
                                errorCategory: 'infrastructure' as const,
                            };
                        }
                        let tableEditSqlText = collectResult.tableEditText || '';
                        if (Array.isArray(targetSheetKeys) && targetSheetKeys.length > 0) {
                            // live 引擎执行即生效，授权必须在执行前完成（与统一路径同一判定）。
                            const sqlApplyScope = executionScope.sqlApplyScope;
                            const lookupData = (sqlApplyScope?.runtimeData || rawBaseSnapshot) as any;
                            let reboundStatements: string[] | null = null;
                            try {
                                reboundStatements = rebindSqlMutationIdentifiers_ACU(
                                    normalizeSqlStatementsForRuntimeLog_ACU(tableEditSqlText),
                                    lookupData,
                                    sqlApplyScope?.templateData,
                                    {
                                        requireKnownTables: true,
                                        targetSheetKeys: sqlApplyScope?.activeSheetKeys ? new Set(sqlApplyScope.activeSheetKeys) : undefined,
                                        requireKnownInsertColumns: true,
                                    },
                                );
                            } catch {
                                // 重绑失败交给 provider 原样报错（它内部做同一重绑），此处不改变错误分类。
                            }
                            if (reboundStatements) {
                                const authorization = authorizeSqlStatementsForTargets_ACU(reboundStatements, targetSheetKeys, lookupData);
                                if (authorization.ok === false) {
                                    return {
                                        success: false,
                                        error: authorization.reason === 'unauthorized'
                                            ? `填表越权修改了非目标表：${authorization.unauthorizedKeys.join('、')}。允许写入表：${formatAllowedSheetKeys_ACU(targetSheetKeys)}。`
                                            : `填表 SQL 仅修改非目标表，已全部丢弃。允许写入表：${formatAllowedSheetKeys_ACU(targetSheetKeys)}。`,
                                        errorCategory: 'model' as const,
                                    };
                                }
                                if (authorization.discardedKeys.length > 0) {
                                    logWarn_ACU(`[TargetScope] 已丢弃仅影响非目标表的 SQL statement: ${authorization.discardedKeys.join(', ')}`);
                                }
                                tableEditSqlText = authorization.statements.join(';\n');
                            }
                        }
                        let parseResult: any;
                        try {
                            parseResult = provider.applyEditsWithSystemRowIds(
                                [tableEditSqlText],
                                updateMode,
                                executionScope.sqlApplyScope,
                            );
                        } catch (error: any) {
                            const isRuntimeSchemaError = error instanceof SqlRuntimeSnapshotError_ACU
                                || error instanceof SqlRuntimeSchemaInvalidError_ACU
                                || error instanceof SqlRuntimeSchemaStaleError_ACU;
                            const errorCategory = isRuntimeSchemaError ? 'infrastructure' as const : 'model' as const;
                            return { success: false, error: sanitizeRetryFeedback_ACU(error?.message || String(error)), errorCategory };
                        }
                        const parseSuccess = !!parseResult?.success;
                        const parsedKeys: string[] = Array.isArray(parseResult?.modifiedKeys) ? parseResult.modifiedKeys : [];
                        if (!parseSuccess) {
                            // 空指令零操作提交（防御分支）：仅当结果显式携带 failedEdits===0 且
                            // appliedEdits===0（同 tableEdit 解析器形状）才改判 precondition；
                            // SQL provider 结果无该形状（成功或 throw），保持 model 不变。
                            const zeroOpRejection = parseResult
                                && typeof parseResult.appliedEdits === 'number' && parseResult.appliedEdits === 0
                                && typeof parseResult.failedEdits === 'number' && parseResult.failedEdits === 0;
                            if (zeroOpRejection) {
                                return { success: false, error: sanitizeRetryFeedback_ACU(`零操作提交：${parseResult?.error || '全部指令均未应用且未失败'}`), errorCategory: 'precondition' as const };
                            }
                            return { success: false, error: sanitizeRetryFeedback_ACU(parseResult?.error || '解析或应用AI更新时出错'), errorCategory: 'model' as const };
                        }

                        const runtimeSqlText = parseResult.materializedSqlTexts[0] || '';
                        // provider 返回的是共享 canonical 视图：后续编号/首次初始化会改写它，先克隆。
                        const runtimeData = JSON.parse(JSON.stringify(parseResult.tableData)) as Record<string, any>;
                        const operationBuild = buildSqlSheetBatchOperationsFromText_ACU(runtimeSqlText, runtimeData, targetSheetKeys);
                        if (operationBuild.success === false) {
                            // SQL 已在 live 引擎提交：失败必须让提交方重载运行时，否则留下未落盘的孤儿行。
                            return { success: false, error: sanitizeRetryFeedback_ACU(operationBuild.error), errorCategory: 'model' as const, runtimeMutated: true };
                        }
                        const operations = stabilizeNondeterministicSqlOperations_ACU(operationBuild.operations, runtimeData);

                        if (isImportMode) {
                            // 导入不写聊天帧，后续仍会从 SQLite 读取本轮编号。
                            const renumberedKeys = applyAutoNumberingWithinScope_ACU(runtimeData, Object.keys(runtimeData));
                            const numberingFailure = syncAutoNumberedColumns_ACU(provider, parseResult.tableData, runtimeData, renumberedKeys);
                            if (numberingFailure) return numberingFailure;
                            emitProgress({ phase: 'chunk_done' });
                            logDebug_ACU('Import mode: skipping save to chat history for this chunk.');
                            return {
                                success: true,
                                value: { success: true, modifiedKeys: parsedKeys },
                                tableData: runtimeData as any,
                                mutationResult: { changes: parseResult.appliedEdits || 0, errors: [] },
                                persist: { revisionWriteSet: parsedKeys.map(sheetKey => ({ kind: 'sheet' as const, sheetKey })) },
                            };
                        }

                        emitProgress({ phase: 'saving' });
                        let keysToPersist = parsedKeys;
                        if (targetSheetKeys && Array.isArray(targetSheetKeys)) {
                            keysToPersist = keysToPersist.filter((k: string) => targetSheetKeys.includes(k));
                        }

                        const isFirstTimeInit = await checkIfFirstTimeInit_ACU();
                        const hasTargetSheetTracking = Array.isArray(targetSheetKeys) && targetSheetKeys.length > 0;
                        const allSheetKeys = getSortedSheetKeys_ACU(runtimeData);
                        const targetTrackingKeys = hasTargetSheetTracking
                            ? targetSheetKeys.filter((sheetKey: string) => Boolean(runtimeData?.[sheetKey]))
                            : [];
                        let keysToActuallySave = keysToPersist;
                        if (isFirstTimeInit) {
                            keysToActuallySave = allSheetKeys;
                            const fullTemplate = executionScope.sqlApplyScope?.templateDataWithRows || parseTableTemplateJson_ACU({ stripSeedRows: false });
                            if (fullTemplate) {
                                allSheetKeys.forEach(sheetKey => {
                                    // live 运行时已有该表（含 loadFromData 物化的种子行与运行时写入）时以运行时为准，
                                    // 仅缺表时才用模板补齐，避免运行时已有行进不了首个 full checkpoint。
                                    if (!keysToPersist.includes(sheetKey) && fullTemplate[sheetKey] && !Array.isArray(runtimeData[sheetKey]?.content)) {
                                        const templateSheet = JSON.parse(JSON.stringify(fullTemplate[sheetKey]));
                                        if (Array.isArray(templateSheet.content)) templateSheet.content = ensureStableRowIdsForSheetContent_ACU(templateSheet.content);
                                        runtimeData[sheetKey] = templateSheet;
                                        logDebug_ACU(`[Init] Table ${sheetKey} missing from runtime, using template data (may include seed rows).`);
                                    }
                                });
                            }
                            logDebug_ACU('[Init] First time initialization detected. Saving complete template structure with all tables.');
                        }
                        const keysToTrackAsUpdated = hasTargetSheetTracking
                            ? keysToPersist.filter((sheetKey: string) => targetTrackingKeys.includes(sheetKey))
                            : keysToPersist.filter((sheetKey: string) => keysToActuallySave.includes(sheetKey));
                        const fillAttemptKeys = hasTargetSheetTracking
                            ? targetTrackingKeys
                            : keysToPersist;
                        const updateGroupKeysToUse = Array.isArray(fillAttemptKeys)
                            ? fillAttemptKeys.filter(sheetKey => {
                                const table = runtimeData?.[sheetKey];
                                if (!table || !isSummaryOrOutlineTable_ACU(table.name)) return true;
                                return keysToTrackAsUpdated.includes(sheetKey);
                            })
                            : fillAttemptKeys;
                        // 自动编号（卡级 SQL 出口）：只作用于本次持久化范围内的表，并对编号
                        // 变化的表追加 sheet_replace，消除既有的 live/回放编号漂移。
                        const renumberedSheetKeys = applyAutoNumberingWithinScope_ACU(runtimeData, keysToActuallySave);
                        const numberingFailure = syncAutoNumberedColumns_ACU(provider, parseResult.tableData, runtimeData, renumberedSheetKeys);
                        if (numberingFailure) return numberingFailure;
                        operations.push(...buildSheetReplaceOperationsFromData_ACU(runtimeData, renumberedSheetKeys, 'system'));
                        const revisionWriteSet = parsedKeys.map(sheetKey => ({ kind: 'sheet' as const, sheetKey }));

                        return {
                            success: true,
                            value: { success: true, modifiedKeys: parsedKeys },
                            tableData: runtimeData as any,
                            mutationResult: { changes: parseResult.appliedEdits || 0, errors: [] },
                            persist: {
                                targetSheetKeys: keysToActuallySave,
                                updateGroupKeys: updateGroupKeysToUse,
                                trackingSheetKeys: keysToTrackAsUpdated,
                                trackAsUpdate: true,
                                operations,
                                revisionWriteSet,
                                beforePersist: buildFlightModeHiddenRowsBeforePersist_ACU(rawBaseSnapshot, isImportMode),
                            },
                        };
                    });

                    if (!commitResult.success || !commitResult.value) {
                        throw new UpdateAttemptError_ACU(
                            commitResult.error || '解析或应用AI更新时出错',
                            commitResult.errorCategory || 'infrastructure',
                        );
                    }
                    modifiedKeys = commitResult.value.modifiedKeys;
                    if (!isImportMode && commitResult.tableData) {
                        postCommitWarnings.push(...await refreshCommittedWorldbook_ACU(commitResult.tableData));
                    }
                    success = true;
                    break;
                }

                const writeSet = Array.isArray(targetSheetKeys) && targetSheetKeys.length > 0
                    ? targetSheetKeys.map(sheetKey => ({ kind: 'sheet' as const, sheetKey }))
                    : [{ kind: 'all' as const }];
                const updateOutcome = await runTableUpdateCommit_ACU<CardUpdateResult>({
                    source: 'group_fill',
                    reason: 'executeCardUpdateCore:snapshot',
                    chatKey: executionScope.chatKey,
                    isolationKey: executionScope.isolationKey,
                    targetGuard: isImportMode ? undefined : executionScope.targetGuard,
                    isAborted: isStopped,
                    writeSet,
                    baseRevision,
                    initialData: rawBaseSnapshot as any,
                    targetMessageIndex: saveTargetIndex,
                    targetSheetKeys: null,
                    updateGroupKeys: null,
                    trackingSheetKeys: null,
                    trackAsUpdate: true,
                    skipChatSave: isImportMode,
                }, async ({ workingData }) => {
                    let workingTableData = (workingData || {}) as Record<string, any>;
                    const parseResult: any = collectResult.tableEditText === ''
                        ? { success: true, modifiedKeys: [] }
                        : parseAndApplyTableEditsToData_ACU(aiResponse, workingTableData, updateMode);

                    let parseSuccess = false;
                    let parsedKeys: string[] = [];

                    if (typeof parseResult === 'object' && parseResult !== null) {
                        parseSuccess = parseResult.success;
                        parsedKeys = parseResult.modifiedKeys || [];
                    } else {
                        parseSuccess = !!parseResult;
                        parsedKeys = targetSheetKeys || [];
                    }

                    if (!parseSuccess) {
                        // 空指令零操作提交（v9.1.5 行为恢复）：全部指令被模式门静默过滤
                        // （appliedEdits===0 && failedEdits===0），按零操作 precondition 处理，
                        // 不进入 AI 重试；failedEdits>0 仍是模型问题。
                        const zeroOpRejection = typeof parseResult === 'object' && parseResult !== null
                            && parseResult.appliedEdits === 0
                            && typeof parseResult.failedEdits === 'number' && parseResult.failedEdits === 0;
                        if (zeroOpRejection) {
                            return { success: false, error: sanitizeRetryFeedback_ACU(`零操作提交：${parseResult?.error || '全部指令均未应用且未失败'}`), errorCategory: 'precondition' as const };
                        }
                        return { success: false, error: sanitizeRetryFeedback_ACU(parseResult?.error || '解析或应用AI更新时出错'), errorCategory: 'model' as const };
                    }

                    applySpecialIndexSequenceToSummaryTables_ACU(workingTableData);
                    if (Array.isArray(targetSheetKeys) && targetSheetKeys.length > 0) {
                        const allowedTargetKeys = new Set(targetSheetKeys);
                        const unauthorizedKeys = parsedKeys.filter(sheetKey => !allowedTargetKeys.has(sheetKey));
                        if (unauthorizedKeys.length > 0) {
                            return {
                                success: false,
                                error: `填表越权修改了非目标表：${unauthorizedKeys.join('、')}。`,
                                errorCategory: 'model' as const,
                            };
                        }
                    }
                    const revisionWriteSet = parsedKeys.map(sheetKey => ({ kind: 'sheet' as const, sheetKey }));
                    if (isImportMode) {
                        emitProgress({ phase: 'chunk_done' });
                        logDebug_ACU("Import mode: skipping save to chat history for this chunk.");
                        return {
                            success: true,
                            value: { success: true, modifiedKeys: parsedKeys },
                            tableData: workingTableData as any,
                            persist: { revisionWriteSet },
                        };
                    }

                    emitProgress({ phase: 'saving' });

                    let keysToPersist = parsedKeys;
                    if (targetSheetKeys && Array.isArray(targetSheetKeys)) {
                        keysToPersist = keysToPersist.filter((k: string) => targetSheetKeys.includes(k));
                    }

                    const isFirstTimeInit = await checkIfFirstTimeInit_ACU();
                    const hasTargetSheetTracking = Array.isArray(targetSheetKeys) && targetSheetKeys.length > 0;
                    const allSheetKeys = getSortedSheetKeys_ACU(workingTableData);
                    const targetTrackingKeys = hasTargetSheetTracking
                        ? targetSheetKeys.filter((sheetKey: string) => Boolean(workingTableData?.[sheetKey]))
                        : [];
                    let keysToActuallySave = keysToPersist;
                    if (isFirstTimeInit) {
                        keysToActuallySave = allSheetKeys;

                        const fullTemplate = executionScope.sqlApplyScope?.templateDataWithRows || parseTableTemplateJson_ACU({ stripSeedRows: false });
                        if (fullTemplate) {
                            allSheetKeys.forEach(sheetKey => {
                                if (!keysToPersist.includes(sheetKey) && fullTemplate[sheetKey]) {
                                    const templateSheet = JSON.parse(JSON.stringify(fullTemplate[sheetKey]));
                                    if (Array.isArray(templateSheet.content)) templateSheet.content = ensureStableRowIdsForSheetContent_ACU(templateSheet.content);
                                    workingTableData[sheetKey] = templateSheet;
                                    logDebug_ACU(`[Init] Table ${sheetKey} not modified by AI, using template data (may include seed rows).`);
                                }
                            });
                        }

                        logDebug_ACU('[Init] First time initialization detected. Saving complete template structure with all tables.');
                    }

                    if (keysToPersist.length === 0 && !isFirstTimeInit && !hasTargetSheetTracking) {
                        logDebug_ACU("No tables were modified by AI and no target sheets are known; committing runtime view without chat persistence.");
                        return {
                            success: true,
                            value: { success: true, modifiedKeys: parsedKeys },
                            tableData: workingTableData as any,
                            persist: { targetSheetKeys: [], updateGroupKeys: [], trackingSheetKeys: [], trackAsUpdate: false, operations: [], revisionWriteSet },
                        };
                    }

                    const keysToTrackAsUpdated = hasTargetSheetTracking
                        ? keysToPersist.filter((sheetKey: string) => targetTrackingKeys.includes(sheetKey))
                        : keysToPersist.filter((sheetKey: string) => keysToActuallySave.includes(sheetKey));
                    const fillAttemptKeys = hasTargetSheetTracking
                        ? targetTrackingKeys
                        : keysToPersist;
                    const updateGroupKeysToUse = Array.isArray(fillAttemptKeys)
                        ? fillAttemptKeys.filter(sheetKey => {
                            const table = workingTableData?.[sheetKey];
                            if (!table || !isSummaryOrOutlineTable_ACU(table.name)) return true;
                            return keysToTrackAsUpdated.includes(sheetKey);
                        })
                        : fillAttemptKeys;
                    const operations = buildSheetReplaceOperationsFromData_ACU(workingTableData, keysToActuallySave, 'system');

                    return {
                        success: true,
                        value: { success: true, modifiedKeys: parsedKeys },
                        tableData: workingTableData as any,
                        persist: {
                            targetSheetKeys: keysToActuallySave,
                            updateGroupKeys: updateGroupKeysToUse,
                            trackingSheetKeys: keysToTrackAsUpdated,
                            trackAsUpdate: true,
                            operations,
                            revisionWriteSet,
                            beforePersist: buildFlightModeHiddenRowsBeforePersist_ACU(rawBaseSnapshot, isImportMode),
                        },
                    };
                });

                if (!updateOutcome.success || !updateOutcome.value) {
                    return {
                        success: false,
                        modifiedKeys: [],
                        error: sanitizeRetryFeedback_ACU(updateOutcome.error || '无法将更新后的数据库保存到聊天记录。', MAX_WARN_ERROR_LENGTH_ACU),
                        errorCategory: updateOutcome.errorCategory || 'infrastructure',
                    };
                }
                modifiedKeys = updateOutcome.value.modifiedKeys;
                if (!isImportMode && updateOutcome.tableData) {
                    postCommitWarnings.push(...await refreshCommittedWorldbook_ACU(updateOutcome.tableData));
                }

                success = true;
                break;

            } catch (error: any) {
                const safeError = sanitizeRetryFeedback_ACU(error?.message || String(error), MAX_WARN_ERROR_LENGTH_ACU);
                logWarn_ACU(`第 ${attempt} 次尝试失败: ${safeError}`);

                if (error?.name === 'AbortError' || String(error?.message || '').toLowerCase().includes('aborted') || isStopped()) {
                    return { success: false, modifiedKeys: [], aborted: true };
                }

                const errorCategory: TableUpdateCommitErrorCategory_ACU = error instanceof UpdateAttemptError_ACU
                    ? error.category
                    : 'infrastructure';
                if (errorCategory !== 'model') {
                    return { success: false, modifiedKeys: [], error: safeError, errorCategory };
                }
                retryHistory.push({ response: lastAiResponse, error: sanitizeRetryFeedback_ACU(safeError) });

                if (attempt < maxRetries) {
                    const waitTime = 5000;
                    logDebug_ACU(`等待 ${waitTime}ms 后重试...`);
                    emitProgress({ phase: 'retry', attempt, maxRetries, message: sanitizeRetryFeedback_ACU(safeError, 50) });
                    // 等待可被终止打断：停止后立即收尾，不再发下一次请求
                    await abortableDelay(waitTime, effectiveAbortController.signal);
                    if (isStopped()) {
                        return { success: false, modifiedKeys: [], aborted: true };
                    }
                    continue;
                } else {
                    return { success: false, modifiedKeys: [], error: `填表在 ${maxRetries} 次尝试后仍失败: ${safeError}`, errorCategory };
                }
            }
            finally {
                try {
                    attemptReadContext.dispose();
                } catch {
                    // 清理失败不应影响主流程结果
                }
            }
        }

        if (success) {

            emitProgress({ phase: 'complete' });

            if (!isImportMode && !(progressContext?.planOwnsHistoryCleanup && settings_ACU.retainRecentLayers > 0)) {
                try {
                    await loadAllChatMessages_ACU();
                    const boundaryCheckpoint = await ensureV2BoundaryCheckpointForRetainedBuffer_ACU({ reason: 'auto_update', save: true });
                    if (!boundaryCheckpoint.success) {
                        logWarn_ACU(`[Auto Update] 自动更新完成，但 AI 楼层边界 checkpoint 建立失败: ${boundaryCheckpoint.error || '未知错误'}`);
                    }
                } catch (checkpointError: any) {
                    logWarn_ACU(
                        `[Auto Update] 自动更新完成，但 AI 楼层边界 checkpoint 建立异常: ${checkpointError?.message || checkpointError}`,
                        checkpointError,
                    );
                }
            }

            // 填表完成后异步收尾：当前环境无交火向量数据则立刻重建，
            // 已有镜像再入队防抖增量 flush。不阻塞 complete 提示。
            // 世界书刷新失败（postCommitWarnings 非空）时跳过向量收尾，
            // 与统一路径 applyUnifiedGroupFillResponsesCore_ACU 同口径——派生刷新半失败时
            // 不再继续做派生收尾；镜像陈旧由下次发送的 stale 检测自愈。
            if (!isImportMode && success && postCommitWarnings.length === 0) {
                void runSummaryVectorFollowupAfterTableFill_ACU({
                    tableData: currentJsonTableData_ACU as Record<string, any>,
                    modifiedKeys,
                    targetMessageIndex: saveTargetIndex,
                    reason: 'table_fill_complete',
                }).catch(err => {
                    logWarn_ACU('[交火模式纪要索引] 填表完成后向量收尾异常:', err);
                });
            }

        }
        return { success, modifiedKeys, ...(postCommitWarnings.length ? { postCommitWarnings } : {}) };

    } catch (error: any) {
        if (error.name === 'AbortError') {
            logDebug_ACU('Fetch request was aborted by the user.');
            return { success: false, modifiedKeys: [], aborted: true };
        } else {
            logError_ACU(`数据库增量更新流程失败: ${error.message}`);
            return { success: false, modifiedKeys: [], error: error.message };
        }
    }
}

/**
 * 批处理更新编排（纯业务逻辑）
 * 从 processUpdates_ACU 提取。不驱动 UI，只返回结果。
 */
export async function processUpdatesBatch_ACU(
    indicesToUpdate: number[],
    mode: string,
    options: any,
    executeUpdate: (
        messagesToUse: any[],
        saveTargetIndex: number,
        updateMode: string,
        isSilentMode: boolean,
        targetSheetKeys: string[] | null,
        requestOptions: Record<string, any> | null,
        progressContext: BatchUpdateProgressContext
    ) => Promise<CardUpdateResult>
): Promise<BatchUpdateResult> {
    if (!indicesToUpdate || indicesToUpdate.length === 0) {
        return { success: true };
    }

    const stopSeqAtStart = options.stopSeqAtStart ?? getTableFillStopSeq_ACU();
    const isStopped = () => getTableFillStopSeq_ACU() !== stopSeqAtStart || isTableFillStopRequested_ACU();
    const { targetSheetKeys, batchSize: specificBatchSize, requestOptions } = options;
    const schedulingIdentitySnapshot = cloneTableDataSnapshot_ACU(currentJsonTableData_ACU);
    const initialChatKey = currentChatFileIdentifier_ACU;
    const initialIsolationKey = getCurrentIsolationKey_ACU();
    const initialFirstMessage = getChatArray_ACU()?.[0];
    const isCurrent = () => currentChatFileIdentifier_ACU === initialChatKey
        && getCurrentIsolationKey_ACU() === initialIsolationKey && getChatArray_ACU()?.[0] === initialFirstMessage;

    const migration = await ensureLegacyStorageMigratedBeforeWrite_ACU('processUpdatesBatch');
    if (!isCurrent()) return { success: false, error: FILL_RUN_CHAT_CHANGED_ERROR_ACU };
    if (!migration.success) {
        return { success: false, error: migration.error || '旧存储迁移失败，已阻止本次填表。' };
    }
    if (migration.migrated) {
        await reloadStorageProvider();
    }
    await flushRuntimeOnlyChangesBeforeFill_ACU('processUpdatesBatch');

    // 外层（调度层并发分组、手动编排）已持有「正在填表」标志时由外层负责复位：
    // 本批只在自己置位时才复位标志与用户停止信号，否则先结束的组会让其余组失去保护。
    if (getTableFillStopSeq_ACU() !== stopSeqAtStart) return { success: false, error: '填表任务已由用户终止。' };
    const ownsAutoUpdatingFlag = !isAutoUpdatingCard_ACU;
    let fillRun: number | undefined;
    if (ownsAutoUpdatingFlag) {
        _set_wasStoppedByUser_ACU(false);
        fillRun = _set_isAutoUpdatingCard_ACU(true);
    }

    const postCommitWarnings: TableUpdatePostCommitWarning_ACU[] = [];
    // 宿主全量存盘合并窗口：本轮各批的普通存盘只记下改动，结束（最外层窗口）时补存一次，
    // 避免大聊天 N 批 = N 次全量存盘、用户发消息时排在后面等。所有退出路径由 finally 收口。
    const saveEpoch = beginChatSaveCoalescing_ACU();
    try {
        const isSummaryMode = (mode && (mode.includes('summary') || mode === 'manual_summary')) || false;
        const batchSize = specificBatchSize || (settings_ACU.updateBatchSize || 2);

        const batches: number[][] = [];
        for (let i = 0; i < indicesToUpdate.length; i += batchSize) {
            batches.push(indicesToUpdate.slice(i, i + batchSize));
        }

        logDebug_ACU(`[${mode}] Processing ${indicesToUpdate.length} updates in ${batches.length} batches of size ${batchSize} (${isSummaryMode ? '总结表模式' : '标准表模式'}). Target Sheets: ${targetSheetKeys ? targetSheetKeys.length : 'All'}`);

        const chatHistory = getChatArray_ACU();
        const isAutoUpdateMode = mode && mode.startsWith('auto');
        // 「静默提示框」只决定浮窗显不显示（由提示层按分类过滤，填表核心提示照常保留），
        // 不再关掉填表进度、卡片前端的「开始填表」与每组完成通知（对齐上游 1128b549）。
        const isSilentMode = false;
        // 此处刻意不接 replayEvidence：本循环每批 maxMessageIndex = 本批 saveTarget
        // 严格递增，evidence 复用要求 boundary 完全相同（v2-replay-session.ts），命中率恒为 0，
        // 而 replay 仍会为写回 evidence 多付一次全表深克隆 —— 纯亏。跨批复用属阶段 G2
        // run-scoped session 语义（需从已提交 snapshot 增量前进），不能用同 boundary evidence 冒充。

        for (let i = 0; i < batches.length; i++) {
            const batchIndices = batches[i];
            const batchNumber = i + 1;
            // 「终止」作用于本轮当前与后续全部批次：上一批请求已返回、无可中止时点的终止也要拦住下一批
            if (isStopped()) {
                return { success: false, failedBatch: batchNumber, error: '填表任务已由用户终止。' };
            }
            const firstMessageIndexOfBatch = batchIndices[0];
            const lastMessageIndexOfBatch = batchIndices[batchIndices.length - 1];
            const finalSaveTargetIndex = lastMessageIndexOfBatch;

            // 构建合并基底：本路径始终追加写入 finalSaveTargetIndex，基底须覆盖到该楼层既有帧
            // （例如前端开局脚本写入的 init checkpoint），与 persist 回放叠加顺序一致。
            const mergeBaseMaxMessageIndex = resolveBucketMergeBaseMaxMessageIndex_ACU({
                lowerBound: firstMessageIndexOfBatch - 1,
                saveTargetIndex: finalSaveTargetIndex,
                chat: chatHistory,
                isolationKey: getCurrentIsolationKey_ACU(),
            });
            const baseResult = await buildBatchMergeBase_ACU(batchNumber, {
                maxMessageIndex: mergeBaseMaxMessageIndex,
                liveRuntimeAuthoritative: true,
            });
            if (!baseResult.data) {
                return { success: false, failedBatch: batchNumber, error: baseResult.error || '无法构建合并基底，操作已终止。' };
            }
            // 本批下面按楼号取上下文、定写入目标（到捕获执行作用域为止都是同步）
            if (isStopped() || !isCurrent() || !fillRunTargetsStillInPlace_ACU(lastMessageIndexOfBatch)) {
                return { success: false, failedBatch: batchNumber, error: FILL_RUN_CHAT_CHANGED_ERROR_ACU };
            }
            const mergedBatchData = baseResult.data;
            let effectiveTargetSheetKeys = targetSheetKeys;
            if (Array.isArray(targetSheetKeys) && targetSheetKeys.length > 0) {
                try {
                    effectiveTargetSheetKeys = rebindSheetKeysThroughTableAliases_ACU(
                        targetSheetKeys,
                        schedulingIdentitySnapshot,
                        mergedBatchData,
                    );
                } catch (error) {
                    return { success: false, failedBatch: batchNumber, error: error instanceof Error ? error.message : String(error) };
                }
            }

            const batchSheetKeys = getSortedSheetKeys_ACU(mergedBatchData);
            const batchIsolationKey = getCurrentIsolationKey_ACU();

            // 加载历史数据
            const loadResult = loadBatchBaseData_ACU(chatHistory, firstMessageIndexOfBatch, batchIsolationKey, batchSheetKeys, mergedBatchData);
            _set_currentJsonTableData_ACU(mergedBatchData);
            logDebug_ACU(`[Batch ${batchNumber}] Loaded ${loadResult.foundCount}/${loadResult.totalCount} tables from history before index ${firstMessageIndexOfBatch}. Missing tables will use template structure (header-only).`);

            // 计算上下文范围
            let sliceStartIndex = firstMessageIndexOfBatch;
            if (sliceStartIndex > 0 && chatHistory[sliceStartIndex - 1]?.is_user) {
                sliceStartIndex--;
                logDebug_ACU(`[Batch ${batchNumber}] Adjusted slice start to ${sliceStartIndex} to include preceding user message.`);
            }
            const messagesForContext = chatHistory.slice(sliceStartIndex, lastMessageIndexOfBatch + 1);

            // 检查最新AI回复长度阈值
            const lastAiMessageInBatch = chatHistory[lastMessageIndexOfBatch];
            const lastAiMessageContent = lastAiMessageInBatch?.mes || lastAiMessageInBatch?.message || '';
            const lastAiMessageLength = lastAiMessageContent.length;
            const minReplyLength = settings_ACU.autoUpdateTokenThreshold || 0;

            if (isAutoUpdateMode && lastAiMessageLength < minReplyLength) {
                logDebug_ACU(`[Auto] Batch ${batchNumber}/${batches.length} skipped: Last AI reply length (${lastAiMessageLength}) is below threshold (${minReplyLength}).`);
                continue;
            }

            // 确定更新模式
            const updateMode = resolveUpdateMode_ACU(mode);

            // 决议 effective API preset：如果调用方未指定 tableApiPreset，
            // 则以 targetSheetKeys 中第一个表名为准查覆盖映射
            let effectiveRequestOptions = requestOptions;
            if (!effectiveRequestOptions?.tableApiPreset && effectiveTargetSheetKeys && effectiveTargetSheetKeys.length > 0) {
                const firstTableName = mergedBatchData?.[effectiveTargetSheetKeys[0]]?.name || '';
                const resolvedPreset = resolveTableApiPresetOverride_ACU(firstTableName);
                if (resolvedPreset) {
                    effectiveRequestOptions = { ...(effectiveRequestOptions || {}), tableApiPreset: resolvedPreset };
                }
            }

            const result = await executeUpdate(
                messagesForContext,
                finalSaveTargetIndex,
                updateMode,
                isSilentMode,
                effectiveTargetSheetKeys,
                effectiveRequestOptions,
                {
                    currentBatch: batchNumber,
                    totalBatches: batches.length,
                    stopSeqAtStart,
                    ...(options.planOwnsHistoryCleanup === true ? { planOwnsHistoryCleanup: true } : {}),
                    batchBaseSnapshot: JSON.parse(JSON.stringify(mergedBatchData)),
                }
            );

            postCommitWarnings.push(...(result.postCommitWarnings || []));
            if (!result.success) {
                return {
                    success: false,
                    failedBatch: batchNumber,
                    ...(postCommitWarnings.length ? { postCommitWarnings } : {}),
                    error: result.error || `批处理在第 ${batchNumber} 批时失败或被终止。`,
                    ...(result.diagnosticCode ? { diagnosticCode: result.diagnosticCode } : {}),
                    ...(result.diagnostic ? { diagnostic: result.diagnostic } : {}),
                };
            }
        }

        try {
            await confirmCoalescedChatSave_ACU(saveEpoch);
        } catch (error) {
            return { success: false, error: error instanceof Error ? error.message : String(error) };
        }
        return { success: true, ...(postCommitWarnings.length ? { postCommitWarnings } : {}) };
    } finally {
        await endChatSaveCoalescing_ACU();
        if (ownsAutoUpdatingFlag && isTableFillRunCurrent_ACU(fillRun)) {
            _set_isAutoUpdatingCard_ACU(false, fillRun);
            _set_wasStoppedByUser_ACU(false);
        }
    }
}

function collectEffectiveAiMessageIndices_ACU(chat: any[]): number[] {
    const allAiMessageIndices = chat
        .map((message: any, index: number) => isAiFloor_ACU(message) ? index : -1)
        .filter((index: number) => index >= 0);
    const skipped = Math.max(0, Math.trunc(Number(settings_ACU.skipUpdateFloors) || 0));
    return skipped > 0 ? allAiMessageIndices.slice(0, -skipped) : allAiMessageIndices;
}

/**
 * 确认后 TOCTOU 复检的核心判定：只比较 runtime 真实表键与确认前快照。
 * 绝不允许模板兜底——展示回退（parseTableTemplateJson_ACU）不能成为执行资格。
 * runtime 缺失或表集合与快照不一致时返回 false，调用方必须 fail-closed 阻断。
 */
function runtimeSheetKeysMatchSnapshot_ACU(snapshotKeys: string[]): boolean {
    if (!Array.isArray(snapshotKeys) || snapshotKeys.length === 0) return false;
    const liveRuntimeTable = currentJsonTableData_ACU && typeof currentJsonTableData_ACU === 'object'
        ? (currentJsonTableData_ACU as Record<string, any>)
        : null;
    if (!liveRuntimeTable) return false;
    const liveSheetKeys = Object.keys(liveRuntimeTable).filter(key => key.startsWith('sheet_')).sort();
    const normalizedSnapshotKeys = [...snapshotKeys].sort();
    if (liveSheetKeys.length !== normalizedSnapshotKeys.length) return false;
    const snapshotSet = new Set(normalizedSnapshotKeys);
    return liveSheetKeys.every(key => snapshotSet.has(key));
}

/**
 * chunk 成功提交后把快照重新对齐到 live runtime（task-owned change ≠ 外部修改）。
 *
 * 本任务自身的 merge-base / commit 会合法改写 currentJsonTableData_ACU 的 sheet 键集合
 * （历史 key 迁移、guide 结构注入），若后续 chunk 仍拿确认前快照复检，会把自己刚提交的
 * 结果当成外部修改而 fail-closed。这里在 chunk 提交完成的同步点重新冻结快照，使后续
 * 复检只覆盖 chunk 之间的异步窗口（loadAllChatMessages / boundary checkpoint）。
 * 目标表必须全部仍在 live runtime 中，否则说明任务已无法继续作用于既定目标，必须失败。
 */
function rebaselineManualUpdateSnapshotAfterTaskCommit_ACU(
    previousSnapshotKeys: readonly string[] | undefined,
    targetKeys: readonly string[],
    chunkIndex: number,
): { ok: true; sheetKeys: string[] } | { ok: false; error: string } {
    const liveRuntimeTable = currentJsonTableData_ACU && typeof currentJsonTableData_ACU === 'object'
        ? (currentJsonTableData_ACU as Record<string, any>)
        : null;
    if (!liveRuntimeTable) {
        return { ok: false, error: `第 ${chunkIndex} 批提交后表格运行时缺失，无法继续后续批次。` };
    }
    const liveSheetKeys = Object.keys(liveRuntimeTable).filter(key => key.startsWith('sheet_')).sort();
    const liveSet = new Set(liveSheetKeys);
    const missingTargets = targetKeys.filter(key => !liveSet.has(key));
    if (missingTargets.length > 0) {
        return { ok: false, error: `第 ${chunkIndex} 批提交后表格运行时缺少本次目标表：${missingTargets.join('、')}，已停止后续批次。` };
    }
    const previousSet = new Set(previousSnapshotKeys || []);
    const added = liveSheetKeys.filter(key => !previousSet.has(key));
    const removed = [...previousSet].filter(key => !liveSet.has(key));
    if (added.length > 0 || removed.length > 0) {
        logDebug_ACU(`[Manual Update] 第 ${chunkIndex} 批提交后 runtime 表集合由本任务自身变更，已重新对齐快照：新增 [${added.join('、')}]，移除 [${removed.join('、')}]。`);
    }
    return { ok: true, sheetKeys: liveSheetKeys };
}

function createManualCatchUpRunId_ACU(): string {
    return `manual-catch-up-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function countCatchUpChunkBuckets_ACU(groups: ManualCatchUpPlan_ACU['waves'][number]['groups'], messageIndices: number[]): number {
    const bucketKeys = new Set<string>();
    groups.forEach(group => {
        const batchSize = Math.max(1, Math.trunc(Number(group.batchSize) || 1));
        for (let offset = 0, batchNumber = 1; offset < messageIndices.length; offset += batchSize, batchNumber += 1) {
            const batchIndices = messageIndices.slice(offset, offset + batchSize);
            const saveTargetIndex = batchIndices[batchIndices.length - 1];
            bucketKeys.add(`${saveTargetIndex}|${batchNumber}|${group.updateMode}`);
        }
    });
    return bucketKeys.size;
}

/**
 * 从聊天中的已提交事实生成 catch-up 计划，不调用 AI、不写入数据。
 * 调用方可用于确认展示；真正执行时必须重新规划，以吸收确认期间的提交变化。
 */
export async function prepareManualCatchUpPlan_ACU(targetKeys: string[]): Promise<ManualCatchUpPlanningResult_ACU> {
    if (!Array.isArray(targetKeys) || targetKeys.length === 0) {
        return { success: false, error: '未选择需要追平的表格。' };
    }

    await loadAllChatMessages_ACU();
    const chat = getChatArray_ACU();
    if (!Array.isArray(chat) || chat.length === 0) {
        return { success: false, error: '聊天记录为空，无法执行追平。' };
    }

    // 追平资格只认 runtime 真实表，绝不允许用模板兜底：
    // runtime 若在此前被 purge 清空，目标集合必须为空，防止展示回退渗进执行资格判定。
    // 模板仅用于后续规划时解析表配置（name/updateConfig/preset），不能作为目标存在的依据。
    const templateData = parseTableTemplateJson_ACU({ stripSeedRows: true }) || {};
    const runtimeTableData = currentJsonTableData_ACU && typeof currentJsonTableData_ACU === 'object'
        ? (currentJsonTableData_ACU as Record<string, any>)
        : null;
    const selectedSheetKeys = [...new Set(targetKeys.filter(key =>
        typeof key === 'string'
        && key.startsWith('sheet_')
        && Boolean(runtimeTableData?.[key])
    ))].sort();
    if (selectedSheetKeys.length === 0) {
        return { success: false, error: '未找到可追平的已选表格。' };
    }

    const effectiveAiMessageIndices = collectEffectiveAiMessageIndices_ACU(chat);
    const isolationKey = getCurrentIsolationKey_ACU();
    const plan = planManualCatchUpWaves_ACU(effectiveAiMessageIndices, selectedSheetKeys.map(sheetKey => {
        const sheet = runtimeTableData?.[sheetKey] || templateData[sheetKey] || {};
        const history = resolveTableHistoryStateFromChat_ACU(chat, {
            sheetKey,
            isSummaryTable: isSummaryOrOutlineTable_ACU(String(sheet.name || '')),
            isolationKey,
            settings: settings_ACU,
        });
        const updateConfig = sheet.updateConfig || {};
        const groupId = Number.isFinite(updateConfig.groupId) ? Math.trunc(updateConfig.groupId) : -1;
        const preset = resolveTableApiPresetOverride_ACU(sheet.name);
        return {
            sheetKey,
            lastCompletedAiFloor: history.lastTrackedUpdateAiFloor,
            groupId,
            // 追平的分批粒度跟手动面板的「每 N 层合并为一次填表」走，不读自动填表的 updateBatchSize。
            batchSize: resolveManualUpdateBatchSize_ACU(),
            requestOptions: preset ? { tableApiPreset: preset } : null,
            updateMode: 'manual_independent',
            executionKind: isSqliteMode() ? 'sql' as const : 'standard' as const,
        };
    }));

    return { success: true, plan };
}

/**
 * 追平预检（回放宽容、写入严格）：首目标楼层的 bounded 回放与无界回放都必须严格可回放。
 *
 * bucket 提交写到首目标楼层帧、终态校验做无界回放，两条边界任一只能兼容读出，
 * 后续提交就必然被 persist 写前门闸拒绝——那时 AI 调用已经消耗。这里只检测不修复：
 * 兼容态历史在任何 AI 调用前阻断，并把用户指向数据管理的显式恢复。
 * chat 非 V2 或无帧时回放为 null，直接放行。
 */
async function ensureStrictlyReplayableHistoryForCatchUp_ACU(
    targetMessageIndex: number,
): Promise<{ ok: true } | { ok: false; error: string }> {
    const chat = getChatArray_ACU();
    if (!Array.isArray(chat) || chat.length === 0) return { ok: true };
    const isolationKey = getCurrentIsolationKey_ACU();
    const bounds: Array<{ label: string; maxMessageIndex?: number }> = [
        { label: `目标楼层 ${targetMessageIndex} 边界`, maxMessageIndex: targetMessageIndex },
        { label: '聊天末尾', maxMessageIndex: undefined },
    ];
    for (const bound of bounds) {
        let replay;
        try {
            replay = await loadTableStateFromFramesV2Detailed_ACU(chat, isolationKey, {
                updateRuntimeState: false,
                ...(Number.isInteger(bound.maxMessageIndex) ? { maxMessageIndex: bound.maxMessageIndex } : {}),
            });
        } catch (error) {
            return {
                ok: false,
                error: `追平前无法回放聊天历史（${bound.label}）：${error instanceof Error ? error.message : String(error)}`,
            };
        }
        if (replay?.baseKind === 'compat_tolerant_replay') {
            return {
                ok: false,
                error: `追平前检测到聊天历史（${bound.label}）仅可经兼容宽容回放读出（严格回放失败：${replay.legacyToleranceDiagnosis?.strictError || '未知错误'}），`
                    + `不能继续写入；${buildCompatReadonlyGuidance_ACU(replay.legacyToleranceDiagnosis)}`,
            };
        }
    }
    return { ok: true };
}

/**
 * 按聊天中已提交的 scheduleSummary/事件事实规划并执行所选表的后缀追平。
 * 不扫描或声称修复历史内部空洞；一期只处理每表连续前沿后的缺口。
 */
function executionSnapshotContextStillMatches_ACU(snapshot: { chatIdentity?: string; isolationKey?: string } | undefined): boolean {
    if (!snapshot || (snapshot.chatIdentity === undefined && snapshot.isolationKey === undefined)) return true;
    if (snapshot.chatIdentity !== undefined && String(currentChatFileIdentifier_ACU || '') !== snapshot.chatIdentity) return false;
    if (snapshot.isolationKey !== undefined && String(getCurrentIsolationKey_ACU() || '') !== snapshot.isolationKey) return false;
    return true;
}

export async function orchestrateManualCatchUp_ACU(
    targetKeys: string[],
    refreshData: () => Promise<{ degraded?: boolean } | void>,
    options: {
        abortController?: AbortController;
        onProgress?: (event: CardUpdateProgressEvent) => void;
        /**
         * UI 确认前的 runtime 表键快照（可选）。
         * 提供时，orchestrator 在内部规划完成、任何 AI 调用或持久化写入之前
         * 重新校验当前 runtime 与快照的一致性；若 runtime 在确认期间被 purge
         * 或表集合变化，直接 fail-closed 阻断，防止展示回退/陈旧目标继续执行。
         */
        executionSnapshot?: {
            sheetKeys: string[];
            chatIdentity?: string;
            isolationKey?: string;
        };
    } = {},
): Promise<ManualUpdateResult> {
    const stopSeqAtStart = getTableFillStopSeq_ACU();
    const isStopped = () => options.abortController?.signal.aborted || getTableFillStopSeq_ACU() !== stopSeqAtStart;
    let fillRun: number | undefined;
    if (isAutoUpdatingCard_ACU) {
        return { success: false, error: '数据库更新正在进行中，请稍候。' };
    }
    if (!coreApisAreReady_ACU) {
        return { success: false, error: 'API未就绪。' };
    }
    if (options.executionSnapshot !== undefined && !executionSnapshotContextStillMatches_ACU(options.executionSnapshot)) {
        return {
            success: false,
            outcome: 'blocked',
            error: '聊天已切换，已取消追平，请重新确认目标。',
            committedBucketCount: 0,
            dataCommitted: false,
            replayVerified: false,
            terminalProgressSaved: false,
            diagnosticCode: 'catch_up_chat_changed_after_confirmation',
        };
    }

    // 追平规划前必须先完成 legacy→V2 迁移：迁移会按 skipUpdateFloors 在后方楼层创建
    // migration full checkpoint。若等到 chunk 执行时才迁移，第一 bucket 的目标楼层早于
    // 新锚点，persist 会以 target < latestFullCheckpoint fail-fast 拒绝，用户已经白白
    // 支付了一次 AI 调用。迁移成功后必须重载存储运行时与聊天，再重新规划与重新预检。
    const migration = await ensureLegacyStorageMigratedBeforeWrite_ACU('orchestrateManualCatchUp:preplan');
    if (options.executionSnapshot !== undefined && !executionSnapshotContextStillMatches_ACU(options.executionSnapshot)) {
        return {
            success: false,
            outcome: 'blocked',
            error: '聊天已切换，已取消追平，请重新确认目标。',
            committedBucketCount: 0,
            dataCommitted: false,
            replayVerified: false,
            terminalProgressSaved: false,
            diagnosticCode: 'catch_up_chat_changed_after_confirmation',
        };
    }
    if (!migration.success) {
        return {
            success: false,
            error: migration.error || '旧存储迁移失败，已阻止手动追平。',
            committedBucketCount: 0,
            dataCommitted: false,
            replayVerified: false,
            terminalProgressSaved: false,
            diagnosticCode: 'catch_up_migration_failed',
        };
    }
    if (migration.migrated) {
        // 迁移改写聊天持久化拓扑：内存 runtime、模板与聊天数组都必须基于新状态重建，
        // 否则规划会建立在迁移前的陈旧快照上。
        const reloadResult = await reloadStorageProvider();
        if (options.executionSnapshot !== undefined && !executionSnapshotContextStillMatches_ACU(options.executionSnapshot)) {
            return {
                success: false,
                outcome: 'blocked',
                error: '聊天已切换，已取消追平，请重新确认目标。',
                committedBucketCount: 0,
                dataCommitted: false,
                replayVerified: false,
                terminalProgressSaved: false,
                diagnosticCode: 'catch_up_chat_changed_after_confirmation',
            };
        }
        if (!reloadResult?.ok) {
            return {
                success: false,
                error: reloadResult?.error || reloadResult?.failureCode || '迁移后存储运行时重载失败，已阻止手动追平。',
                committedBucketCount: 0,
                dataCommitted: false,
                replayVerified: false,
                terminalProgressSaved: false,
                diagnosticCode: 'catch_up_migration_reload_failed',
            };
        }
        logDebug_ACU('[手动追平] 已前置完成 legacy→V2 迁移并重载运行时，重新规划追平计划。');
    }

    const planningResult = await prepareManualCatchUpPlan_ACU(targetKeys);
    if (!planningResult.success || !planningResult.plan) {
        return { success: false, error: planningResult.error || '无法生成手动追平计划。' };
    }
    const plan = planningResult.plan;
    const selectedSheetKeys = [...new Set(plan.waves.flatMap(wave => wave.sheetKeys))].sort();

    // 确认后 TOCTOU 复检（service 层最终准入）：
    // UI 层在调用前已复检一次，但 orchestrator 内部跨越了 loadAllChatMessages/reloadStorage
    // 等多个异步边界，runtime 可能在此间被 purge 或表集合变化。这里在内部规划完成、
    // 任何锚点预检/写 bridge/AI 调用之前再次核对当前 runtime 与确认前快照。
    // 只比较 runtime 真实表键，绝不允许模板兜底：展示回退不能成为执行资格。
    // 契约：executionSnapshot 未提供（undefined）→ legacy 不启用保护；
    // 显式提供（即使 sheetKeys 为空/非法）→ 必须 fail-closed，禁止静默降级。
    const executionSnapshot = options.executionSnapshot?.sheetKeys;
    if (options.executionSnapshot !== undefined) {
        if (!executionSnapshotContextStillMatches_ACU(options.executionSnapshot)) {
            return {
                success: false,
                outcome: 'blocked',
                error: '聊天已切换，已取消追平，请重新确认目标。',
                catchUpPlan: plan,
                committedBucketCount: 0,
                dataCommitted: false,
                replayVerified: false,
                terminalProgressSaved: false,
                diagnosticCode: 'catch_up_chat_changed_after_confirmation',
            };
        }
        if (!runtimeSheetKeysMatchSnapshot_ACU(executionSnapshot)) {
            logWarn_ACU('[手动追平] runtime 表集合在确认期间变化，已阻止执行（快照未匹配）。');
            return {
                success: false,
                outcome: 'blocked',
                error: '表格运行时在确认期间发生变化，已取消追平，请重新确认目标。',
                catchUpPlan: plan,
                committedBucketCount: 0,
                dataCommitted: false,
                replayVerified: false,
                terminalProgressSaved: false,
                diagnosticCode: 'catch_up_runtime_changed_after_confirmation',
            };
        }
    }

    if (plan.waves.length === 0) {
        return {
            success: true,
            outcome: 'no_work',
            catchUpPlan: plan,
            committedBucketCount: 0,
            dataCommitted: false,
            replayVerified: true,
            terminalProgressSaved: false,
        };
    }

    // runId 必须在 preflight 之前创建：staging run 与 bucket 提交共用同一个 runId，
    // 保证 run-scoped 隔离（staging 只认本 run 授权的目标表）。
    const runId = createManualCatchUpRunId_ACU();
    // 追平所在的聊天：收尾的终态进度带着它提交，途中切了聊天由提交层拒绝，不把这一轮的进度写进新聊天。
    const catchUpChatKey = String(currentChatFileIdentifier_ACU || 'current-chat');
    const catchUpIsolationKey = getCurrentIsolationKey_ACU();
    const catchUpFirstMessage = getChatArray_ACU()?.[0];
    const isCatchUpScopeCurrent = () => String(currentChatFileIdentifier_ACU || 'current-chat') === catchUpChatKey
        && getCurrentIsolationKey_ACU() === catchUpIsolationKey && getChatArray_ACU()?.[0] === catchUpFirstMessage;
    // 跨 full checkpoint staging run 状态：冻结 scope 后在 bucket 循环内累积目标表
    // overlay，到达原 full 边界原子汇合。不能依赖全局状态——必须在 run 内显式跟踪。
    let boundaryPlan: TableFillBoundaryStagingPlan_ACU | null = null;
    let stagingRun: TableFillStagingRunContext_ACU | null = null;
    let stagingSession: TableFillStagingSession_ACU | null = null;
    let boundaryCommitted = false;

    // 旧版“删除全部数据”会将 header-only reset checkpoint 留在原先较晚楼层。
    // 在任何 AI 调用之前修复可证明安全的布局；无法证明安全则阻断，而不是让 bucket
    // 伪提交后由 terminal progress-only 写入兜底报错。
    const preflightTargetIndex = plan.waves[0]?.messageIndices[0] ?? plan.targetMessageIndex;
    if (preflightTargetIndex !== null && preflightTargetIndex !== undefined) {
        // 历史处于兼容只读态（严格回放失败、只能宽容回放）时，所有 bucket 提交都会被
        // persist 写前门闸拒绝——这时还去调用 AI 只是浪费，在任何 AI 调用前阻断。
        const strictHistory = await ensureStrictlyReplayableHistoryForCatchUp_ACU(preflightTargetIndex);
        if (strictHistory.ok === false) {
            return {
                success: false,
                outcome: 'blocked',
                error: strictHistory.error,
                catchUpPlan: plan,
                committedBucketCount: 0,
                dataCommitted: false,
                diagnosticCode: 'replay_requires_checkpoint_convergence',
            };
        }
        const anchorPreflight = await ensureManualCatchUpAnchorBeforeTarget_ACU(preflightTargetIndex, getCurrentIsolationKey_ACU());
        if (anchorPreflight.status === 'blocked') {
            return {
                success: false,
                outcome: 'blocked',
                error: anchorPreflight.error,
                catchUpPlan: plan,
                committedBucketCount: 0,
                dataCommitted: false,
                diagnosticCode: 'anchor_preflight_blocked',
            };
        }
        if (anchorPreflight.status === 'provisional_bridge_required') {
            // 追平目标早于含真实数据的正式 full checkpoint：不能移动原根，也不建立临时根。
            // 改为冻结跨根 staging scope：边界前 bucket 只进 run 级隔离 staging（不写聊天
            // V2 frame），到达原 full 边界原子汇合（sheet_rebase），边界后恢复普通持久化。
            const isolationKey = getCurrentIsolationKey_ACU();
            const liveChat = getChatArray_ACU();
            // 旧版本遗留的 active provisional bridge 仍需恢复（兼容窗口未结束）；
            // 新运行不再建立 bridge，因此这里只处理历史残留。
            if (hasActiveProvisionalBridgeAnywhere_ACU(liveChat)) {
                const recovery = await recoverProvisionalBridgeSession_ACU({ isolationKey });
                if (!recovery.ok) {
                    return {
                        success: false,
                        outcome: 'blocked',
                        error: `检测到 active provisional bridge 且自动恢复失败：${(recovery as { ok: false; error: string }).error}`,
                        catchUpPlan: plan,
                        committedBucketCount: 0,
                        dataCommitted: false,
                        diagnosticCode: 'provisional_recovery_required',
                    };
                }
            }
            // 冻结跨根 staging scope。checkpointMessageIndex 是唯一 full（多根已在
            // ensureManualCatchUpAnchorBeforeTarget_ACU 内 blocked），作为 originalFullIndex。
            const allPendingIndices = [...new Set(plan.waves.flatMap(wave => wave.messageIndices))].sort((left, right) => left - right);
            const templateFingerprint = getTableDataFingerprint_ACU(parseTableTemplateJson_ACU({ stripSeedRows: true }) || {});
            try {
                boundaryPlan = planTableFillBoundaryStaging_ACU({
                    runKind: 'manual_catch_up',
                    runId,
                    chatKey: currentChatFileIdentifier_ACU,
                    isolationKey,
                    targetSheetKeys: selectedSheetKeys,
                    templateFingerprint,
                    messageIndices: allPendingIndices,
                    fullCheckpointIndices: [anchorPreflight.checkpointMessageIndex],
                });
            } catch (error: any) {
                return {
                    success: false,
                    outcome: 'blocked',
                    error: `跨 full checkpoint 追平规划失败：${error?.message || String(error)}`,
                    catchUpPlan: plan,
                    committedBucketCount: 0,
                    dataCommitted: false,
                    diagnosticCode: 'staging_plan_failed',
                };
            }
            stagingRun = createTableFillStagingRunContext_ACU({
                runId,
                chatKey: boundaryPlan.scope.chatKey,
                isolationKey: boundaryPlan.scope.isolationKey,
                targetSheetKeys: boundaryPlan.scope.targetSheetKeys,
                originalFullIndex: boundaryPlan.scope.originalFullIndex,
                originalFullFingerprint: readOriginalFullFrameFingerprint_ACU(
                    liveChat,
                    isolationKey,
                    anchorPreflight.checkpointMessageIndex,
                ),
                templateFingerprint,
            });
            stagingSession = createTableFillStagingSession_ACU(stagingRun);
            logDebug_ACU(`[手动追平] 已冻结跨根 staging scope：runId=${runId}, originalFull=${anchorPreflight.checkpointMessageIndex}, preBoundary=${boundaryPlan.preBoundaryIndices.length}。`);
        }
    }

    // 最终准入（第二次复检）：锚点预检/staging scope 冻结都是异步边界，
    // 等待期间 runtime 可能被 purge 或表集合变化。紧邻 AI 调用与 bucket 写入再次核对。
    // staging 只是 run 级内存状态（未写任何聊天帧），二检阻断直接丢弃 staging 返回，
    // 不遗留任何持久化拓扑改写，无需 rollback。
    if (options.executionSnapshot !== undefined) {
        if (!executionSnapshotContextStillMatches_ACU(options.executionSnapshot)) {
            stagingRun = null;
            boundaryPlan = null;
            return {
                success: false,
                outcome: 'blocked',
                error: '聊天已切换，已取消追平，请重新确认目标。',
                catchUpPlan: plan,
                committedBucketCount: 0,
                dataCommitted: false,
                replayVerified: false,
                terminalProgressSaved: false,
                diagnosticCode: 'catch_up_chat_changed_before_ai',
            };
        }
        if (!runtimeSheetKeysMatchSnapshot_ACU(executionSnapshot)) {
            logWarn_ACU('[手动追平] runtime 在 AI 调用前一刻变化，已阻止执行（快照未匹配）。');
            stagingRun = null;
            boundaryPlan = null;
            logWarn_ACU('[手动追平] runtime 变化阻断：已丢弃 run 级 staging，未遗留任何持久化改写。');
            return {
                success: false,
                outcome: 'blocked',
                error: '表格运行时在确认期间发生变化，已取消本次追平，请重新确认目标。',
                catchUpPlan: plan,
                committedBucketCount: 0,
                dataCommitted: false,
                replayVerified: false,
                terminalProgressSaved: false,
                diagnosticCode: 'catch_up_runtime_changed_after_confirmation',
            };
        }
    }

    const maxConcurrentGroups = Math.max(1, Math.trunc(Number(settings_ACU.maxConcurrentGroups) || 1));
    const totalBuckets = plan.waves.reduce((count, wave) => {
        let waveBuckets = 0;
        for (let start = 0; start < wave.groups.length; start += maxConcurrentGroups) {
            waveBuckets += countCatchUpChunkBuckets_ACU(wave.groups.slice(start, start + maxConcurrentGroups), wave.messageIndices);
        }
        return count + waveBuckets;
    }, 0);
    let committedBucketCount = 0;
    // 与 committedBucketCount 成对返回给 UI：前者含「零 operation 伪提交」（只落进度/事件帧），
    // 后者只在 applyResult.modifiedKeys 非空时递增，是「真的写了表数据」的唯一依据。
    let committedDataBucketCount = 0;
    let activeWaveIndex = 0;
    let lastCommittedBucketTargetIndex: number | null = null;
    const completedSheetMessageIndexByKey: Record<string, number> = {};
    const allContextMessageIndices = [...new Set(plan.waves.flatMap(wave => wave.messageIndices))].sort((left, right) => left - right);
    const originalStartMessageIndex = plan.waves[0]?.messageIndices[0] ?? plan.targetMessageIndex ?? 0;
    const terminalTargetMessageIndex = plan.targetMessageIndex ?? allContextMessageIndices[allContextMessageIndices.length - 1] ?? 0;
    const catchUpBatchSize = Math.max(1, ...plan.waves.flatMap(wave => wave.groups.map(group => group.batchSize)));
    const buildCatchUpProgress = (
        status: ManualRefillProgressV2_ACU['status'],
        lastError?: string,
    ): ManualRefillProgressV2_ACU => {
        const completedMessageIndices = Object.values(completedSheetMessageIndexByKey);
        return {
            kind: 'manual_refill',
            version: 2,
            status,
            selectedSheetKeys,
            contextMessageIndices: allContextMessageIndices,
            originalStartMessageIndex,
            targetMessageIndex: terminalTargetMessageIndex,
            batchSize: catchUpBatchSize,
            completedUntilMessageIndex: completedMessageIndices.length > 0
                ? Math.max(...completedMessageIndices)
                : Math.max(0, originalStartMessageIndex - 1),
            completedSheetMessageIndexByKey: { ...completedSheetMessageIndexByKey },
            runId,
            mode: 'catch_up',
            targetAiFloor: plan.targetAiFloor,
            planSignature: plan.planSignature,
            waveIndex: Math.min(activeWaveIndex, Math.max(0, plan.waves.length - 1)),
            bucketIndex: Math.max(0, committedBucketCount - 1),
            totalWaves: plan.waves.length,
            totalBuckets,
            ...(lastError ? { lastError } : {}),
            updatedAt: Date.now(),
        };
    };
    const resolveSafeTerminalTargetMessageIndex = (): number | undefined => {
        if (!isCatchUpScopeCurrent()) return undefined;
        const liveChat = getChatArray_ACU() || [];
        const isolationKey = getCurrentIsolationKey_ACU();
        const targetCandidates = [terminalTargetMessageIndex, lastCommittedBucketTargetIndex]
            .filter((value): value is number => Number.isInteger(value) && value >= 0)
            .filter((value, index, values) => values.indexOf(value) === index);
        return targetCandidates.find(targetIndex =>
            hasAnyV2Checkpoint_ACU(liveChat, isolationKey, targetIndex),
        );
    };
    const verifyCommittedCatchUpReplay = async (): Promise<{ error?: string; diagnosticCode?: ManualUpdateResult['diagnosticCode'] }> => {
        // 不能用内存 runtime 作为验收依据：bucket 的唯一交付物是聊天中的 V2 frame。
        // 在终态前从 live chat 做 bounded replay，并用结果回写运行时视图，确保 UI 不会继续
        // 展示仅存在于内存的假数据。
        const safeTargetMessageIndex = resolveSafeTerminalTargetMessageIndex();
        if (safeTargetMessageIndex === undefined) {
            return {
                error: '手动追平提交后未找到可见 full checkpoint，无法验证 V2 replay。',
                diagnosticCode: 'replay_anchor_missing',
            };
        }
        try {
            const replay = await loadTableStateFromFramesV2Detailed_ACU(getChatArray_ACU(), getCurrentIsolationKey_ACU(), {
                maxMessageIndex: safeTargetMessageIndex,
                updateRuntimeState: false,
            });
            if (!isCatchUpScopeCurrent()) return { error: FILL_RUN_CHAT_CHANGED_ERROR_ACU, diagnosticCode: 'replay_failed' };
            // F2：宽容回放态说明提交后的历史仍未严格可读——终态验证必须报恢复需求，
            // 不得把兼容数据当作验证通过并回写运行时视图。
            if (replay?.baseKind === 'compat_tolerant_replay') {
                return {
                    error: `V2 replay 仅可经兼容宽容回放读出（严格回放失败：${replay.legacyToleranceDiagnosis?.strictError || '未知错误'}）。请先执行恢复收敛。`,
                    diagnosticCode: 'replay_requires_checkpoint_convergence',
                };
            }
            if (hasStructuralReplayCompatibilityRepairs_ACU(replay?.compatibilityRepairs)) {
                const affectedSheetKeys = [...new Set((replay.compatibilityRepairs || []).map(item => item.sheetKey))];
                return {
                    error: `V2 replay 存在结构性兼容修复：${affectedSheetKeys.join('、') || '未知 Sheet'}。请先执行恢复收敛。`,
                    diagnosticCode: 'replay_requires_checkpoint_convergence',
                };
            }
            const replayData = replay?.data as Record<string, any> | undefined;
            const missingSheetKeys = selectedSheetKeys.filter(sheetKey => !replayData?.[sheetKey]);
            if (!replayData || missingSheetKeys.length > 0) {
                return {
                    error: `V2 replay 未恢复所选表：${missingSheetKeys.join('、') || '无可用回放数据'}。`,
                    diagnosticCode: 'replay_missing_selected_sheet',
                };
            }
            // 存在 sheet 只证明锚点可见，不证明本轮 bucket 的 operations 真正进入可回放
            // 时间线。对运行时产生的数据内容逐表比对，防止“有表头但本轮数据被最后 checkpoint
            // 跳过”的伪成功。
            const replayMismatchSheetKeys = selectedSheetKeys.filter(sheetKey =>
                JSON.stringify(replayData[sheetKey]?.content)
                !== JSON.stringify((currentJsonTableData_ACU as Record<string, any> | null)?.[sheetKey]?.content),
            );
            if (replayMismatchSheetKeys.length > 0) {
                return {
                    error: `V2 replay 与本轮已提交数据不一致：${replayMismatchSheetKeys.join('、')}。`,
                    diagnosticCode: 'replay_data_mismatch',
                };
            }
            _set_currentJsonTableData_ACU(JSON.parse(JSON.stringify(replayData)));
            return {};
        } catch (error: any) {
            return {
                error: error?.message || String(error || 'V2 replay 验证失败。'),
                diagnosticCode: 'replay_failed',
            };
        }
    };
    const persistCatchUpTerminalProgress = async (
        status: 'complete' | 'stopped' | 'failed' | 'sync_pending',
        lastError?: string,

    ): Promise<string | undefined> => {
        if (!isTableFillRunCurrent_ACU(fillRun)) return '填表已失效，未写入旧任务进度。';
        try {
            // terminal progress 是纯 metadata，必须写在当前 live chat 中能看到 full
            // checkpoint 的楼层。优先计划终点；聊天在运行期间变化时才退回最后一个已严格
            // 提交的 bucket，绝不能向无锚点楼层发起一次注定失败的写入。
            const safeTargetMessageIndex = resolveSafeTerminalTargetMessageIndex();
            if (safeTargetMessageIndex === undefined) {
                return `手动追平终态 ${status} 未找到可见 full checkpoint。`;
            }
            const progress = buildCatchUpProgress(status, lastError);
            const commitResult = await runTableUpdateCommit_ACU({
                source: 'manual_fill',
                reason: `orchestrateManualCatchUp:terminal:${status}`,
                chatKey: catchUpChatKey,
                isolationKey: catchUpIsolationKey,
                writeSet: buildWriteSetForSheetKeys_ACU(selectedSheetKeys, currentJsonTableData_ACU),
                revisionWriteSet: [],
                workingDataMode: 'none',
                initialData: currentJsonTableData_ACU,
                targetMessageIndex: safeTargetMessageIndex,
                targetSheetKeys: [],
                updateGroupKeys: [],
                trackingSheetKeys: [],
                trackAsUpdate: false,
                operations: [],
                manualRefillProgress: progress,
                strictSave: true,
            }, () => ({
                success: true,
                tableData: currentJsonTableData_ACU,
            }));
            return commitResult.success ? undefined : (commitResult.error || `手动追平终态 ${status} 保存失败。`);
        } catch (error: any) {
            return error?.message || String(error || `手动追平终态 ${status} 保存异常。`);
        }
    };
    // 跨根 staging 收敛：有 staging 快照且有已提交 bucket 则 boundary commit 原子汇合
    // （sheet_rebase 到原 full 根）；零 staging 或零提交则丢弃 staging（不写任何聊天帧）。
    // 只用于正常收尾与 stopped/failed 路径（计划阶段 7：终态必须在收敛后写入）。
    const settleStagingBoundary = async (): Promise<{ ok: true } | { ok: false; error: string; diagnosticCode?: ManualUpdateResult['diagnosticCode'] }> => {
        if (!boundaryPlan || boundaryCommitted) return { ok: true };
        if (!isTableFillRunCurrent_ACU(fillRun)) return { ok: false, error: '填表任务已失效。' };
        if (!stagingRun || stagingRun.overlay.stagedBucketCount === 0) {
            // 零提交：staging 只是内存状态，直接丢弃，不产生任何持久化改写。
            boundaryCommitted = true;
            await stagingSession?.discard();
            return { ok: true };
        }
        const originalFullIndex = boundaryPlan.scope.originalFullIndex;
        if (originalFullIndex === null) {
            boundaryCommitted = true;
            await stagingSession?.discard();
            return { ok: true };
        }
        const settleResult = await settleStagedBoundaryAndPublish_ACU(stagingRun, originalFullIndex, stagingSession);
        if (!settleResult.ok) return settleResult;
        boundaryCommitted = true;
        stagingSession = null;
        return { ok: true };
    };
    const refreshCommittedDataBeforeExit = async (): Promise<void> => {
        if (committedBucketCount <= 0) return;
        try {
            await refreshData();
        } catch (error) {
            logWarn_ACU('[手动追平] 已提交 bucket 保留成功，但失败/终止后的最终刷新未完成。', error);
        }
    };
    fillRun = _set_isAutoUpdatingCard_ACU(true);

    // capture schema timeline boundaries once after runtime admission. These are
    // structural switch points (introduction/rebase/reveal/hide) that a catch-up wave
    // must not silently cross inside a single persisted batch.
    const schemaBoundaries = collectV2SchemaBoundaryIndices_ACU(getChatArray_ACU(), getCurrentIsolationKey_ACU());

    // 手动追平同样开存盘合并窗口、finally 收口补存。注意追平的 bucket 会替换旧增量，persist 对替换一律 strict 直存
    // （要确认宿主真落盘，失败才能原位回滚），所以 bucket 自身不进合并；窗口只合并本轮期间其他走普通存盘的写入。
    beginChatSaveCoalescing_ACU();
    try {
        for (let waveIndex = 0; waveIndex < plan.waves.length; waveIndex += 1) {
            activeWaveIndex = waveIndex;
            if (isStopped()) {
                // 终态不变量：stopped 只能在 staging 已汇合或丢弃后写入。
                // abort 时先收敛 staging（有 staging 则汇合、零 staging 则丢弃），
                // 收敛失败则不写终态，直接返回 integrity_failed。
                const settleResult = await settleStagingBoundary();
                if (!settleResult.ok) {
                    const settleError = (settleResult as { ok: false; error: string; diagnosticCode?: ManualUpdateResult['diagnosticCode'] });
                    return {
                        success: false, outcome: 'integrity_failed',
                        error: `跨根 staging 收敛失败：${settleError.error}`,
                        committedBucketCount, catchUpPlan: plan,
                        committedDataBucketCount,
                        dataCommitted: committedBucketCount > 0,
                        replayVerified: false,
                        terminalProgressSaved: false,
                        diagnosticCode: settleError.diagnosticCode ?? 'boundary_commit_failed',
                    };
                }
                const terminalError = await persistCatchUpTerminalProgress('stopped', '手动追平已终止。');
                await refreshCommittedDataBeforeExit();
                return {
                    success: false, outcome: 'stopped',
                    error: terminalError ? `手动追平已终止；终态进度保存失败：${terminalError}` : '手动追平已终止。',
                    committedBucketCount, catchUpPlan: plan,
                    committedDataBucketCount,
                    dataCommitted: committedBucketCount > 0,
                    replayVerified: false,
                    terminalProgressSaved: !terminalError,
                };
            }
            const wave = plan.waves[waveIndex];
            // 跨 full checkpoint 边界汇合：wave 的 messageIndices 是连续 AI 楼层切片，
            // 可能同时跨越原 full 边界两侧。用共享分段器拆成边界前/后两段：
            // 边界前段走 stage_only（run 级隔离 staging，不写聊天 V2 frame），
            // 在首个边界后段前 boundary commit 原子汇合（sheet_rebase 到原根），
            // 边界后段恢复普通 persist（target >= originalFull 放行）。
            const originalFullIndex = boundaryPlan?.scope.originalFullIndex ?? null;
            const isBoundaryActive = originalFullIndex !== null && !boundaryCommitted;
            const fullMessageIndexSet = new Set<number>(isBoundaryActive ? [originalFullIndex as number] : []);
            const waveSegments: BoundarySegment_ACU[] = splitMessageIndicesAtSchemaBoundaries_ACU(
                wave.messageIndices,
                originalFullIndex,
                schemaBoundaries,
                fullMessageIndexSet,
            );
            for (const segment of waveSegments) {
                if (isStopped()) {
                    // 终态不变量：stopped 只能在 staging 已汇合或丢弃后写入。
                    // pre-boundary 只丢 staging；post-boundary 保留已提交结果。
                    const settleResult = await settleStagingBoundary();
                    if (!settleResult.ok) {
                        const settleError = (settleResult as { ok: false; error: string; diagnosticCode?: ManualUpdateResult['diagnosticCode'] });
                        return {
                            success: false, outcome: 'integrity_failed',
                            error: `跨根 staging 收敛失败：${settleError.error}`,
                            committedBucketCount, catchUpPlan: plan,
                            committedDataBucketCount,
                            dataCommitted: committedBucketCount > 0,
                            replayVerified: false,
                            terminalProgressSaved: false,
                            diagnosticCode: settleError.diagnosticCode ?? 'boundary_commit_failed',
                        };
                    }
                    const terminalError = await persistCatchUpTerminalProgress('stopped', '手动追平已终止。');
                    await refreshCommittedDataBeforeExit();
                    return {
                        success: false, outcome: 'stopped',
                        error: terminalError ? `手动追平已终止；终态进度保存失败：${terminalError}` : '手动追平已终止。',
                        committedBucketCount, catchUpPlan: plan,
                        committedDataBucketCount,
                        dataCommitted: committedBucketCount > 0,
                        replayVerified: false,
                        terminalProgressSaved: !terminalError,
                    };
                }
                const groupChunk = wave.groups.slice(0, wave.groups.length);
                const groups: GroupedRuntimeUpdateGroup_ACU[] = groupChunk.map(group => ({
                    key: group.key,
                    groupId: group.groupId,
                    indices: [...segment.indices],
                    batchSize: group.batchSize,
                    sheetKeys: [...group.sheetKeys],
                    requestOptions: group.requestOptions,
                    mergeBaseMaxMessageIndex: segment.mergeBaseMaxMessageIndex,
                }));
                // 首个边界后段提交前收敛 staging：边界前段已完成（或本 wave 直接起于边界后，
                // 前序 wave 已完成），有 staging 快照则把累计结果原子折叠回原根
                // （sheet_rebase），零 staging 则丢弃（不写任何聊天帧）。随后边界后段在
                // 正式根上普通写入。不能内联假设 staging 非空：边界前段可能被模板过滤
                // 导致零提交，直接把空快照 rebase 进原根是数据丢失。
                if (isBoundaryActive && segment.indices[0] >= originalFullIndex!) {
                    const settleResult = await settleStagingBoundary();
                    if (!settleResult.ok) {
                        const settleError = (settleResult as { ok: false; error: string; diagnosticCode?: ManualUpdateResult['diagnosticCode'] });
                        const terminalError = await persistCatchUpTerminalProgress('failed', `跨根 staging 汇合失败：${settleError.error}`);
                        await refreshCommittedDataBeforeExit();
                        return {
                            success: false,
                            outcome: 'integrity_failed',
                            error: terminalError ? `跨根 staging 汇合失败：${settleError.error}；终态进度保存失败：${terminalError}` : `跨根 staging 汇合失败：${settleError.error}`,
                            committedBucketCount,
                            catchUpPlan: plan,
                            committedDataBucketCount,
                            dataCommitted: committedBucketCount > 0,
                            replayVerified: false,
                            terminalProgressSaved: !terminalError,
                            diagnosticCode: settleError.diagnosticCode ?? 'boundary_commit_failed',
                        };
                    }
                    logDebug_ACU(`[手动追平] 跨根 staging 已${boundaryCommitted ? '汇合回原根' : '丢弃'}：originalFull=${originalFullIndex}。`);
                }
                const isPreBoundarySegment = isBoundaryActive && segment.indices[0] < originalFullIndex!;
                const result = await processGroupedRuntimeChunk_ACU(groups, 'manual_independent', {
                    abortController: options.abortController,
                    respectGlobalStop: false,
                    stopSeqAtStart,
                    manualCatchUpRun: true,
                    ...(isPreBoundarySegment ? { commitMode: 'stage_only' as const, stagingSession: stagingSession || undefined } : {}),
                    replaceExistingIncremental: true,
                    syncAfterCommit: false,
                    onProgress: event => options.onProgress?.({
                        ...event,
                        currentBatch: committedBucketCount + (event.currentBatch || 1),
                        totalBatches: totalBuckets,
                    }),
                    buildManualRefillProgress: bucket => {
                        const nextCompletedSheetMessageIndexByKey = { ...completedSheetMessageIndexByKey };
                        bucket.sheetKeys.forEach(sheetKey => {
                            nextCompletedSheetMessageIndexByKey[sheetKey] = bucket.saveTargetIndex;
                        });
                        return {
                            kind: 'manual_refill',
                            version: 2,
                            status: 'committed',
                            selectedSheetKeys,
                            contextMessageIndices: [...wave.messageIndices],
                            originalStartMessageIndex: wave.messageIndices[0],
                            targetMessageIndex: plan.targetMessageIndex ?? bucket.saveTargetIndex,
                            batchSize: Math.max(...wave.groups.map(group => group.batchSize)),
                            completedUntilMessageIndex: bucket.saveTargetIndex,
                            completedSheetMessageIndexByKey: nextCompletedSheetMessageIndexByKey,
                            runId,
                            mode: 'catch_up',
                            targetAiFloor: plan.targetAiFloor,
                            planSignature: plan.planSignature,
                            waveIndex,
                            bucketIndex: committedBucketCount + bucket.committedBucketCount,
                            totalWaves: plan.waves.length,
                            totalBuckets,
                            updatedAt: Date.now(),
                        };
                    },
                    onBucketCommitted: bucket => {
                        bucket.sheetKeys.forEach(sheetKey => {
                            completedSheetMessageIndexByKey[sheetKey] = bucket.saveTargetIndex;
                        });
                        lastCommittedBucketTargetIndex = bucket.saveTargetIndex;
                    },
                });
                committedBucketCount += result.committedBucketCount;
                committedDataBucketCount += result.committedDataBucketCount;
                if (!result.success) {
                    const outcome = result.aborted ? 'stopped' : undefined;
                    const primaryError = result.error || (result.aborted ? '手动追平已终止。' : '手动追平失败。');
                    // 终态不变量：stopped/failed 只能在 staging 已汇合或丢弃后写入。
                    // 已有已提交 bucket 时先收敛 staging；收敛失败则返回 integrity_failed，不写误导性终态。
                    const settleResult = await settleStagingBoundary();
                    if (!settleResult.ok) {
                        const settleError = (settleResult as { ok: false; error: string; diagnosticCode?: ManualUpdateResult['diagnosticCode'] });
                        return {
                            success: false,
                            outcome: 'integrity_failed',
                            error: `${primaryError}；跨根 staging 收敛失败：${settleError.error}`,
                            committedBucketCount,
                            catchUpPlan: plan,
                            committedDataBucketCount,
                            dataCommitted: committedBucketCount > 0,
                            replayVerified: false,
                            terminalProgressSaved: false,
                            diagnosticCode: settleError.diagnosticCode ?? 'boundary_commit_failed',
                        };
                    }
                    const terminalError = await persistCatchUpTerminalProgress(result.aborted ? 'stopped' : 'failed', primaryError);
                    await refreshCommittedDataBeforeExit();
                    return {
                        success: false,
                        outcome,
                        error: terminalError ? `${primaryError}；终态进度保存失败：${terminalError}` : primaryError,
                        committedBucketCount,
                        catchUpPlan: plan,
                        committedDataBucketCount,
                        dataCommitted: committedBucketCount > 0,
                        replayVerified: false,
                        terminalProgressSaved: !terminalError,
                    };
                }
            }
            await loadAllChatMessages_ACU();
        }

        // 跨根 staging 收尾：wave 循环结束后 staging 仍活跃（所有目标都早于原 full
        // 边界，未触发循环内汇合）时，必须把已提交成果原子汇合回原根；零 staging 则
        // 丢弃。这是 run 的正常终态，staging 只是内存状态，不会遗留持久化改写。
        if (boundaryPlan && !boundaryCommitted) {
            const settleResult = await settleStagingBoundary();
            if (!settleResult.ok) {
                const settleError = (settleResult as { ok: false; error: string; diagnosticCode?: ManualUpdateResult['diagnosticCode'] });
                return {
                    success: false,
                    outcome: 'integrity_failed',
                    error: `跨根 staging 收敛失败：${settleError.error}`,
                    committedBucketCount,
                    catchUpPlan: plan,
                    committedDataBucketCount,
                    dataCommitted: committedBucketCount > 0,
                    replayVerified: false,
                    terminalProgressSaved: false,
                    diagnosticCode: settleError.diagnosticCode ?? 'boundary_commit_failed',
                };
            }
            logDebug_ACU(`[手动追平] 跨根 staging 收尾${boundaryCommitted ? '汇合' : '丢弃'}完成：originalFull=${boundaryPlan.scope.originalFullIndex}。`);
        }

        const replayVerification = await verifyCommittedCatchUpReplay();
        if (replayVerification.error) {
            // 任何 bucket 在内存中的成功都不足以证明已交付。回放失败后不能继续刷新世界书，
            // 更不能写 complete/failed progress 掩盖不可验证的持久化状态。
            let reloadError: string | undefined;
            try {
                const reloadResult = await reloadStorageProvider();
                if (!reloadResult.ok) {
                    reloadError = reloadResult.error || reloadResult.failureCode || '存储运行时重载未完成。';
                }
            } catch (error: any) {
                reloadError = error?.message || String(error || '存储运行时重载异常。');
            }
            return {
                success: false,
                outcome: 'integrity_failed',
                error: `手动追平持久化完整性校验失败：${replayVerification.error}${reloadError ? `；聊天状态回载失败：${reloadError}` : '；已从聊天持久化状态回载运行时。'}`,
                committedBucketCount,
                committedDataBucketCount,
                dataCommitted: committedBucketCount > 0,
                replayVerified: false,
                terminalProgressSaved: false,
                diagnosticCode: replayVerification.diagnosticCode,
                catchUpPlan: plan,
            };
        }

        const refreshResult = await refreshData();
        if (refreshResult && refreshResult.degraded === true) {
            const terminalError = await persistCatchUpTerminalProgress('sync_pending');
            if (terminalError) {
                return {
                    // 世界书同步已经明确处于待重试状态；terminal progress 同样只是恢复
                    // 辅助元数据，不能把已提交的表数据误报成失败。
                    success: true,
                    outcome: 'progress_metadata_failed',
                    error: `手动追平数据已提交且世界书同步待重试，但终态进度保存失败：${terminalError}`,
                    committedBucketCount,
                    committedDataBucketCount,
                    dataCommitted: committedBucketCount > 0,
                    replayVerified: true,
                    terminalProgressSaved: false,
                    catchUpPlan: plan,
                };
            }
            return {
                success: true,
                outcome: 'sync_pending',
                committedBucketCount,
                committedDataBucketCount,
                dataCommitted: committedBucketCount > 0,
                replayVerified: true,
                terminalProgressSaved: true,
                catchUpPlan: plan,
            };
        }
        const terminalError = await persistCatchUpTerminalProgress('complete');
        if (terminalError) {
            return {
                // bucket 已严格提交并完成最终刷新；终态进度是恢复辅助元数据，失败不能
                // 反向篡改“表数据已提交”的事实。
                success: true,
                outcome: 'progress_metadata_failed',
                error: `手动追平数据与世界书同步已完成，但终态进度保存失败：${terminalError}`,
                committedBucketCount,
                committedDataBucketCount,
                dataCommitted: committedBucketCount > 0,
                replayVerified: true,
                terminalProgressSaved: false,
                catchUpPlan: plan,
            };
        }
        return { success: true, outcome: 'complete', committedBucketCount, committedDataBucketCount, dataCommitted: committedBucketCount > 0, replayVerified: true, terminalProgressSaved: true, catchUpPlan: plan };
    } catch (error: any) {
        const primaryError = error?.message || String(error || '手动追平执行异常。');
        // 终态不变量：failed 只能在 staging 已汇合或丢弃后写入。
        // 异常路径同样先收敛 staging；收敛失败则返回 integrity_failed，不写误导性 failed 终态。
        const settleResult = await settleStagingBoundary();
        if (!settleResult.ok) {
            const settleError = (settleResult as { ok: false; error: string; diagnosticCode?: ManualUpdateResult['diagnosticCode'] });
            return {
                success: false,
                error: `${primaryError}；跨根 staging 收敛失败：${settleError.error}`,
                committedBucketCount,
                catchUpPlan: plan,
                committedDataBucketCount,
                dataCommitted: committedBucketCount > 0,
                replayVerified: false,
                terminalProgressSaved: false,
                diagnosticCode: settleError.diagnosticCode ?? 'boundary_commit_failed',
            };
        }
        const terminalError = await persistCatchUpTerminalProgress('failed', primaryError);
        await refreshCommittedDataBeforeExit();
        return {
            success: false,
            error: terminalError ? `${primaryError}；终态进度保存失败：${terminalError}` : primaryError,
            committedBucketCount,
            catchUpPlan: plan,
            committedDataBucketCount,
            dataCommitted: committedBucketCount > 0,
            replayVerified: false,
            terminalProgressSaved: !terminalError,
        };
    } finally {
        await endChatSaveCoalescing_ACU();
        _set_isAutoUpdatingCard_ACU(false, fillRun);
        await stagingSession?.discard();
    }
}

/**
 * 手动重填锚点健康检查 + 自动收敛（无 UI，仅后台日志）。
 *
 * 两类死锁形态同族处理：
 * - 多根：同一隔离键存在 >=2 个 full checkpoint，回放只认最后一个，之前增量全部失效；
 * - 零根有帧：存在 V2 storage frame 但没有任何 full/transition checkpoint 锚点，
 *   persist 层会 fail-closed 拒绝隐式 migration checkpoint（先烧完 AI 费用才撞墙）。
 *
 * 命中任一形态时调用 V2 恢复服务：requiresConfirmation=false 的恢复计划（冗余根收敛、
 * recoveryBackup 重建、full 修复候选）自动 prepare+commit，成功后重跑健康检查；
 * 计划缺失、需人工确认（无锚点 data_replace 提升无法证明不截断数据）或提交失败
 * 则维持阻断并返回原始违规描述。
 */
async function ensureManualRefillAnchorHealth_ACU(
    liveChat: any[],
    isolationKey: string,
    options: { checkZeroRoot: boolean },
): Promise<{ blockedError: string | null; healed: boolean }> {
    const healthViolation = (chat: any[]): string | null => {
        const multiRoot = assertSingleActiveFullCheckpointV2_ACU(chat, isolationKey, 'orchestrateManualUpdate:anchor_preflight');
        if (multiRoot) return multiRoot;
        // 零根检测只针对增量重填：clearBeforeUpdate 路径清理后会自行补写单表快照/模板
        // 临时根（零根是其合法中间态），增量路径则会在 persist 层撞隐式 migration 拒绝。
        if (!options.checkZeroRoot) return null;
        const hasFrames = chat.some(message => isDataBearingMessage_ACU(message) && isV2TagData_ACU(readIsolatedTagData_ACU(message, isolationKey)));
        if (hasFrames && !hasAnyV2Checkpoint_ACU(chat, isolationKey)) {
            return 'V2 orchestrateManualUpdate:anchor_preflight 检测到零根状态：该隔离键存在 V2 storage frame 但没有任何 full checkpoint 锚点，persist 层将拒绝隐式 migration checkpoint。';
        }
        return null;
    };
    const initialViolation = healthViolation(liveChat);
    if (!initialViolation) return { blockedError: null, healed: false };
    logWarn_ACU('[ManualUpdate] 锚点预检发现异常，尝试自动收敛：', initialViolation);
    try {
        const summary = await prepareV2Recovery_ACU({ chat: liveChat, isolationKey });
        if (!summary.planId || summary.requiresConfirmation) {
            logWarn_ACU('[ManualUpdate] 锚点自动收敛不可行（无恢复计划或需人工确认）：', summary.status, summary.message);
            return { blockedError: `手动重填被锚点预检阻断：${initialViolation}`, healed: false };
        }
        const commitResult = await commitPreparedV2Recovery_ACU(summary.planId);
        if (commitResult.status !== 'committed') {
            logWarn_ACU('[ManualUpdate] 锚点自动收敛提交失败：', commitResult.error || commitResult.status);
            return { blockedError: `手动重填被锚点预检阻断：${initialViolation}`, healed: false };
        }
        logWarn_ACU('[ManualUpdate] 锚点自动收敛完成：', summary.message);
    } catch (error) {
        logWarn_ACU('[ManualUpdate] 锚点自动收敛异常：', error);
        return { blockedError: `手动重填被锚点预检阻断：${initialViolation}`, healed: false };
    }
    const postViolation = healthViolation(getChatArray_ACU());
    if (postViolation) return { blockedError: `手动重填被锚点预检阻断（自动收敛后仍未通过）：${postViolation}`, healed: false };
    return { blockedError: null, healed: true };
}

let manualUpdateInFlight_ACU = false;

export async function orchestrateManualUpdate_ACU(
    targetKeys: string[],
    refreshData: () => Promise<void>,
    options: {
        clearBeforeUpdate?: boolean;
        resumeRunId?: string;
        onProgress?: (event: CardUpdateProgressEvent) => void;
        /**
         * UI 确认前的 runtime 键快照（可选）。
         * 提供时，orchestrator 在破坏性清理（clearManualRefillSheetDataInRange_ACU）
         * 之前重新校验当前 runtime 与快照的一致性；runtime 若在确认期间被 purge
         * 或表集合变化，直接 fail-closed 阻断，防止对已失效目标执行破坏性重填。
         */
        executionSnapshot?: {
            sheetKeys: string[];
            chatIdentity?: string;
            isolationKey?: string;
        };
    } = {},
): Promise<ManualUpdateResult> {
    if (manualUpdateInFlight_ACU) return { success: false, error: '手动填表正在进行中，请稍候。' };
    manualUpdateInFlight_ACU = true;
    // 清理阶段还没置位「正在填表」，同样要记住终止信号。
    const stopSeqAtStart = getTableFillStopSeq_ACU();
    const isStopped = () => getTableFillStopSeq_ACU() !== stopSeqAtStart || isTableFillStopRequested_ACU();
    let fillRun: number | undefined;
    let committedBucketCount = 0;
    let refillSession: ManualRefillSession_ACU | null = null;
    let nextRefillSession: ManualRefillSession_ACU | null = null;
    const durableRefillProgress = {
        buildManualRefillSession: (bucket: { saveTargetIndex: number; sheetKeys: string[] }) => {
            nextRefillSession = advanceManualRefillSession_ACU(refillSession!, bucket);
            return nextRefillSession;
        },
        onBucketCommitted: () => { refillSession = nextRefillSession; },
    };
    // 与 committedBucketCount 分开计数：伪提交（帧只落进度/事件，modifiedKeys 为空）推前者不推后者。
    const postCommitWarnings: TableUpdatePostCommitWarning_ACU[] = [];
    let committedDataBucketCount = 0;
    // 跨根 staging 由分组执行和最终存档共用。
    let boundaryPlan: TableFillBoundaryStagingPlan_ACU | null = null;
    let stagingRun: TableFillStagingRunContext_ACU | null = null;
    let stagingSession: TableFillStagingSession_ACU | null = null;
    let boundaryCommitted = false;
    let stagedRefillProgress: ManualRefillSession_ACU | null = null;
    let stagedBucketCount = 0;
    let stagedDataBucketCount = 0;
    // 破坏性清理是否已开始：清理一旦开始，后续任何失败都必须走 failManualRefillSession
    // 对齐运行时（或整段回滚），而不是裸抛。
    let refillCleanupStarted = false;
    // 清理前快照句柄（清理成功时由 chat-service 交回）与推迟删除的外置向量文件清单。
    // 两者都只服务「零提交失败要回滚」这一条路径：帧回滚后旧 manifest 必须仍可解析，
    // 所以外置文件删除不能与清理同拍，只能推迟到确定不回滚（已有 bucket 提交）之后。
    let refillRollbackHandle: ManualRefillRangeRollbackHandle_ACU | null = null;
    let deferredRefillVectorManifests: any[] = [];
    let deferredRefillVectorCleanupFlushed = false;
    let manualRefillSummarySourceTableKeys: string[] = [];
    /**
     * 执行被推迟的外置向量文件删除。与回滚互斥：零提交时永不删除（帧与外置文件必须一致），
     * 已有提交则本会话不再回滚，此时才真正删。
     */
    const flushDeferredRefillVectorCleanup = async (): Promise<void> => {
        if (deferredRefillVectorCleanupFlushed || committedBucketCount <= 0) return;
        deferredRefillVectorCleanupFlushed = true;
        if (deferredRefillVectorManifests.length === 0) return;
        const manifests = deferredRefillVectorManifests;
        deferredRefillVectorManifests = [];
        try {
            const warnings = await cleanupCheckpointVectorIndexManifestsAfterCommit_ACU(manifests);
            warnings.forEach(warning => logWarn_ACU(`[Manual Refill] 外置向量文件清理警告：${warning}`));
        } catch (error: any) {
            // 删除失败只是留下不可达文件，后续 GC 会回收，绝不影响已提交的数据结果。
            logWarn_ACU('[Manual Refill] 推迟的外置向量文件清理失败:', error);
        }
    };
    /**
     * 零提交时回滚破坏性清理（失败路径与「清理了但一条数据批次都没写」的收尾路径共用）。
     *
     * 只在「本次一个 bucket 都没提交」时执行：已提交过就绝不回滚——那会覆盖已落地的写入。
     * 句柄一次性消费；此刻外置向量文件尚未删除（推迟删除以本次有提交为条件），故无需补偿。
     * 回滚按消息身份指纹逐条校验：聊天在重填期间被改动时只恢复仍匹配的楼层，并如实回报未完成。
     */
    const rollbackRefillCleanupOnZeroCommit = async (): Promise<{ rolledBackCleanup: boolean; rollbackNote: string }> => {
        if (!refillCleanupStarted || !refillRollbackHandle || committedBucketCount > 0) {
            return { rolledBackCleanup: false, rollbackNote: '' };
        }
        const handle = refillRollbackHandle;
        // 一次性消费：同一次会话不允许回滚两次。
        refillRollbackHandle = null;
        try {
            const rollback = await rollbackManualRefillRangeSnapshotAtomic_ACU(handle);
            if (rollback.success === true) {
                logDebug_ACU(`[Manual Refill] 零提交后已回滚清理，恢复 ${rollback.restoredCount} 条消息的清理前状态。`);
                return { rolledBackCleanup: true, rollbackNote: '本次未写入任何数据，已回滚清理' };
            }
            logError_ACU('[Manual Refill] 零提交后的清理回滚未完成:', rollback.error, rollback.skippedIndexes);
            return {
                rolledBackCleanup: false,
                rollbackNote: `本次未写入任何数据，但回滚清理未完成（${rollback.error || '未知错误'}），请从聊天备份恢复`,
            };
        } catch (error: any) {
            logError_ACU('[Manual Refill] 零提交后的清理回滚异常:', error);
            if (error instanceof TableWriteChatSwitchedError_ACU) {
                return {
                    rolledBackCleanup: false,
                    rollbackNote: '本次未写入任何数据；重填途中切换了聊天，原聊天里这次清空的表没能恢复——回到原聊天重新执行一次重填即可补回，或从聊天备份恢复',
                };
            }
            return {
                rolledBackCleanup: false,
                rollbackNote: `本次未写入任何数据，但回滚清理异常（${error?.message || String(error)}），请从聊天备份恢复`,
            };
        }
    };
    // 手动重填失败语义：清理删掉的数据只在「零提交」时可恢复——此时用清理前快照整段回滚并落盘，
    // 否则 AI 首次调用失败（如 404）会留下「旧数据已删、新数据未写」的净损失（上游 issue #18 第四条）。
    // 已提交过 bucket 就绝不回滚：那会覆盖已落地的写入，与 provisional bridge 的零提交回滚语义一致。
    // 手动追平/自动填表路径的 staging 汇合失败会自行返回 integrity_failed，不在此回滚。
    const failManualRefillSession = async (failureError: string): Promise<ManualUpdateResult> => {
        const { rolledBackCleanup, rollbackNote } = await rollbackRefillCleanupOnZeroCommit();
        // 清理失败或 bucket 失败后：运行时快照可能停在中间态，必须按聊天记录里的
        // 已提交事实重新同步，否则界面会显示与持久化结果不一致的数据。
        try {
            await loadAllChatMessages_ACU();
            // 回滚改写了聊天持久化态：SQLite 运行时是按被清理后的聊天建立的，必须按恢复后的态重建。
            if (rolledBackCleanup) {
                const reloadResult = await reloadStorageProvider();
                if (!reloadResult?.ok) {
                    logWarn_ACU('[Manual Refill] 回滚清理后重载存储运行时未完成:', reloadResult?.error || reloadResult?.failureCode || '');
                }
            }
            await refreshData();
        } catch (refreshError) {
            logWarn_ACU('[Manual Refill] 失败后刷新运行时数据失败:', refreshError);
        }
        return {
            success: false,
            error: rollbackNote ? `${failureError}（${rollbackNote}）` : failureError,
            committedBucketCount,
            committedDataBucketCount,
            ...(rolledBackCleanup ? { rolledBackCleanup: true } : {}),
        };
    };
    // 跨根 staging 汇合：边界前 bucket 只进入 run 级目标表 overlay（不写聊天 V2 frame），
    // 到达原 full 边界时把累计结果原子折叠为原根的 sheet_rebase（正式根），并把验证过的
    // head 发布到 runtime；边界后段恢复普通逐 bucket 持久化。零 staging 则直接丢弃。
    const settleStagingBoundary = async (): Promise<{ ok: true } | { ok: false; error: string; diagnosticCode?: string }> => {
        if (!boundaryPlan || boundaryCommitted) return { ok: true };
        if (!isTableFillRunCurrent_ACU(fillRun)) return { ok: false, error: '填表任务已失效。' };
        if (!stagingRun || stagingRun.overlay.stagedBucketCount === 0) {
            boundaryCommitted = true;
            await stagingSession?.discard();
            return { ok: true };
        }
        const fullIndex = boundaryPlan.scope.originalFullIndex;
        if (fullIndex === null) {
            boundaryCommitted = true;
            await stagingSession?.discard();
            return { ok: true };
        }
        const progress = stagedRefillProgress ? { ...stagedRefillProgress, boundarySaved: true } : undefined;
        const settleResult = await settleStagedBoundaryAndPublish_ACU(stagingRun, fullIndex, stagingSession, progress);
        if (settleResult.ok === true || settleResult.committed) {
            committedBucketCount += stagedBucketCount;
            committedDataBucketCount += stagedDataBucketCount;
            if (progress) refillSession = progress;
            boundaryCommitted = true;
            stagingSession = null;
            await flushDeferredRefillVectorCleanup();
        }
        return settleResult;
    };

    // 手动填表 / 重填同样逐组逐批全量存盘：开存盘合并窗口，finally 收口补存（破坏性清理与回滚走 strict，照旧直存）。
    const saveEpoch = beginChatSaveCoalescing_ACU();
    try {
        if (options.executionSnapshot !== undefined && !executionSnapshotContextStillMatches_ACU(options.executionSnapshot)) {
            return { success: false, error: '聊天已切换，已取消本次手动填表，请重新确认目标。' };
        }
        if (isAutoUpdatingCard_ACU) {
            return { success: false, error: '数据库更新正在进行中，请稍候...' };
        }

        if (!coreApisAreReady_ACU) {
            return { success: false, error: 'API未就绪。' };
        }

        const apiIsConfigured = (settings_ACU.apiMode === 'custom' && (settings_ACU.apiConfig.useMainApi || (settings_ACU.apiConfig.url && settings_ACU.apiConfig.model))) || (settings_ACU.apiMode === 'tavern' && settings_ACU.tavernProfile);
        if (!apiIsConfigured) {
            return { success: false, error: 'API未配置，无法更新数据库。' };
        }

        await loadAllChatMessages_ACU();
        if (options.executionSnapshot !== undefined && !executionSnapshotContextStillMatches_ACU(options.executionSnapshot)) {
            return { success: false, error: '聊天已切换，已取消本次手动填表，请重新确认目标。' };
        }
        await refreshData();
        if (options.executionSnapshot !== undefined && !executionSnapshotContextStillMatches_ACU(options.executionSnapshot)) {
            return { success: false, error: '聊天已切换，已取消本次手动填表，请重新确认目标。' };
        }

        if (!currentJsonTableData_ACU) {
            return { success: false, error: '数据库未加载。' };
        }
        const liveChat = getChatArray_ACU();
        if (!liveChat || liveChat.length === 0) {
            return { success: false, error: '聊天记录为空，无法更新。' };
        }

        const manualRefillEnabled = options.clearBeforeUpdate === true;
        const refillChatKey = String(currentChatFileIdentifier_ACU || 'current-chat');
        const refillIsolationKey = getCurrentIsolationKey_ACU();
        const refillChatPositions = manualRefillEnabled ? captureChatPositions_ACU(liveChat) : null;
        const previousSession = manualRefillEnabled ? readManualRefillSession_ACU(liveChat, refillChatKey, refillIsolationKey) : null;
        const resumedSession = options.resumeRunId && previousSession?.runId === options.resumeRunId
            && !previousSession.complete ? previousSession : null;
        if (!options.resumeRunId && previousSession?.recovery?.length && !previousSession.complete) {
            return { success: false, error: '请先继续上次重填，或恢复重填前状态。' };
        }
        if (options.resumeRunId && !resumedSession) {
            return { success: false, error: '原重填进度已变化或已经完成，请重新打开手动填表面板。' };
        }
        if (resumedSession && !resumedSession.chatFingerprint.startsWith(MANUAL_REFILL_CHAT_FINGERPRINT_PREFIX_ACU)) {
            return { success: false, error: '这次重填的进度来自旧版本，无法核对聊天发言人，请重新执行手动填表。' };
        }
        const allAiMessageIndices = liveChat
            .map((msg: any, index: number) => isAiFloor_ACU(msg) ? index : -1)
            .filter((index: number) => index !== -1);

        if (allAiMessageIndices.length === 0) {
            return { success: false, error: '尚未检测到AI回复，无法执行手动更新。' };
        }

        if (!targetKeys.length) {
            return { success: false, error: '未选择需要更新的表格。' };
        }

        // 锚点预检（健康检查 + 自动收敛）：多根 / 零根有帧两类死锁形态在首次 AI 调用
        // （processBatch）前先尝试用 V2 恢复服务自动收敛（requiresConfirmation=false 才
        // 自动执行）；无法自愈才阻断，避免先付完 AI 费用才撞 persist 层 fail-fast。
        const preflightIsolationKey = getCurrentIsolationKey_ACU();
        const anchorHealth = await ensureManualRefillAnchorHealth_ACU(liveChat, preflightIsolationKey, {
            checkZeroRoot: options.clearBeforeUpdate !== true,
        });
        if (anchorHealth.blockedError) {
            return { success: false, error: anchorHealth.blockedError };
        }
        if (anchorHealth.healed) {
            // 自动收敛可能改变回放输出（如 recoveryBackup 重建根），重填基线必须基于收敛后状态。
            await refreshData();
            if (!currentJsonTableData_ACU) {
                return { success: false, error: '锚点自动收敛后数据库未能重新加载。' };
            }
        }

        // 手动更新读手动面板自己的层数与分批参数；自动填表的阈值/批大小不进入手动路径。
        const uiThreshold = resolveManualUpdateContextDepth_ACU();
        const uiBatchSize = resumedSession?.batchSize ?? resolveManualUpdateBatchSize_ACU();
        const uiSkip = settings_ACU.skipUpdateFloors || 0;

        const effectiveAiIndices = uiSkip > 0 ? allAiMessageIndices.slice(0, -uiSkip) : allAiMessageIndices.slice();
        const contextScopeIndices = resumedSession
            ? allAiMessageIndices.filter(index => index >= resumedSession.rangeStart && index <= resumedSession.rangeEnd)
            : (uiThreshold > 0 ? effectiveAiIndices.slice(-uiThreshold) : effectiveAiIndices);

        if (!contextScopeIndices.length) {
            return { success: false, error: '未找到可用的上下文进行手动更新，请检查阈值或跳过楼层设置。' };
        }

        const frozenManualRefillTemplateData = manualRefillEnabled
            ? resolveManualRefillTemplateData_ACU(liveChat, refillIsolationKey)
            : null;
        if (manualRefillEnabled) {
            const endIndex = contextScopeIndices[contextScopeIndices.length - 1];
            const chatFingerprint = getManualRefillChatFingerprint_ACU(liveChat, endIndex);
            const templateFingerprint = getTableDataFingerprint_ACU(frozenManualRefillTemplateData);
            if (resumedSession) {
                if (endIndex !== resumedSession.rangeEnd || contextScopeIndices[0] !== resumedSession.rangeStart
                    || chatFingerprint !== resumedSession.chatFingerprint
                    || templateFingerprint !== resumedSession.templateFingerprint
                    || targetKeys.length !== resumedSession.sheetKeys.length
                    || !targetKeys.every(key => resumedSession.sheetKeys.includes(key) && currentJsonTableData_ACU?.[key])) {
                    return { success: false, error: '聊天楼层、模板或目标表已变化，无法安全继续原重填。' };
                }
                if (resumedSession.dataFingerprint
                    && getManualRefillDataFingerprint_ACU(currentJsonTableData_ACU, resumedSession.sheetKeys) !== resumedSession.dataFingerprint) {
                    return { success: false, error: '目标表在暂停后已发生变化，无法安全继续原重填。' };
                }
                refillSession = resumedSession;
                _set_manualExtraHint_ACU(resumedSession.extraHint || '');
                manualRefillSummarySourceTableKeys = targetKeys.filter(key => isSummaryOrOutlineTable_ACU(currentJsonTableData_ACU?.[key]?.name));
            } else {
                const updatedAt = Math.max(Date.now(), (previousSession?.updatedAt ?? 0) + 1);
                refillSession = {
                    version: 1,
                    runId: `manual-refill-${updatedAt}-${Math.random().toString(36).slice(2)}`,
                    chatKey: refillChatKey, isolationKey: refillIsolationKey,
                    rangeStart: contextScopeIndices[0], rangeEnd: endIndex, sheetKeys: [...targetKeys],
                    batchSize: uiBatchSize, chatFingerprint, templateFingerprint,
                    completedThroughBySheet: {}, updatedAt,
                    ...(manualExtraHint_ACU ? { extraHint: manualExtraHint_ACU } : {}),
                };
            }
        }

        const templateData = parseTableTemplateJson_ACU({ stripSeedRows: true }) || {};
        const updateGroups: Record<string, ManualRuntimeUpdateGroup_ACU> = {};
        const presetGroupSlots = new Map<string, number>();
        targetKeys.forEach((sheetKey: string) => {
            const completedThrough = resumedSession?.completedThroughBySheet[sheetKey] ?? -1;
            const remainingIndices = contextScopeIndices.filter(index => index > completedThrough);
            if (remainingIndices.length === 0) return;
            const tableConfig = templateData?.[sheetKey]?.updateConfig || {};
            const tableName = templateData?.[sheetKey]?.name || currentJsonTableData_ACU?.[sheetKey]?.name || '';
            const resolvedPreset = resolveTableApiPresetOverride_ACU(tableName);
            const requestOptions = resolvedPreset ? { tableApiPreset: resolvedPreset } : null;
            const tableGroupId = Number.isFinite(tableConfig?.groupId)
                ? Math.trunc(tableConfig.groupId)
                : -1;
            const presetKey = String(resolvedPreset || '');
            if (!presetGroupSlots.has(presetKey)) {
                presetGroupSlots.set(presetKey, presetGroupSlots.size);
            }
            const presetGroupSlot = presetGroupSlots.get(presetKey)!;
            // updateFrequency/contextDepth/skipFloors 属于自动更新调度参数，不进入手动路径；
            // API preset 属于请求执行契约，不同 preset 必须拆组，禁止静默采用第一张表配置。
            const groupKey = `${tableGroupId}|${remainingIndices.join(',')}|${uiBatchSize}|presetSlot:${presetGroupSlot}`;
            if (!updateGroups[groupKey]) {
                updateGroups[groupKey] = {
                    indices: remainingIndices,
                    batchSize: uiBatchSize,
                    groupId: tableGroupId,
                    sheetKeys: [],
                    requestOptions,
                };
            }
            updateGroups[groupKey].sheetKeys.push(sheetKey);
        });
        const groupKeys = Object.keys(updateGroups);

        // 破坏性/普通手动更新前 TOCTOU 复检（service 层最终准入，与 clearBeforeUpdate 无关）：
        // UI 层在调用前已复检一次，但 orchestrator 内部已跨越 loadAllChatMessages/refreshData
        // 等异步边界；runtime 可能在此间被 purge 或表集合变化。显式提供 executionSnapshot
        // 即表示调用方要求保护——无论是否重填路径，都必须在任何 AI 调用/数据写入前再次
        // 核对当前 runtime 与确认前快照，防止对确认后已失效的目标执行更新。
        // 契约：executionSnapshot 未提供（undefined）→ legacy 路径不启用保护；
        // 显式提供（即使 sheetKeys 为空/非法）→ 必须 fail-closed，禁止静默降级。
        // 快照在每个 chunk 成功提交后由 rebaselineManualUpdateSnapshotAfterTaskCommit_ACU
        // 重新对齐（本任务自身的 commit 不是外部修改），其余时刻只读。
        let manualUpdateSnapshotKeys: string[] | undefined = options.executionSnapshot?.sheetKeys;
        if (options.executionSnapshot !== undefined) {
            if (!executionSnapshotContextStillMatches_ACU(options.executionSnapshot)) {
                return { success: false, error: '聊天已切换，已取消本次手动填表，请重新确认目标。' };
            }
            if (!runtimeSheetKeysMatchSnapshot_ACU(manualUpdateSnapshotKeys)) {
                logWarn_ACU('[Manual Update] runtime 在确认期间变化，已阻止手动更新（快照未匹配）。');
                return { success: false, error: '表格运行时在确认期间发生变化，已取消本次手动填表，请确认后重试。' };
            }
        }
        // 手动填表先无条件清空本次范围内选中表的 checkpoint 与增量，再完全沿用自动填表语义
        // （逐 bucket 取 bucketFirstMessageIndex - 1）解析基底。初始基线保持原位，不做前移。
        if (manualRefillEnabled) {

            const currentIsolationKey = getCurrentIsolationKey_ACU();
            const refillTargetIndex = contextScopeIndices[contextScopeIndices.length - 1];
            // Task 4 破坏性清理前准入：重填会先清空范围内旧数据，若最新 full checkpoint
            // 晚于重填范围末尾，清理后写入目标早于回放根，必然撞 persist 层 fail-fast。
            // 必须在删除任何数据前阻止，避免用户数据先被清空才报错。
            const refillAdmission = assertWriteTargetNotBeforeReplayRoot_ACU({
                chat: liveChat,
                isolationKey: currentIsolationKey,
                targetMessageIndex: refillTargetIndex,
            });
            if (!refillAdmission.allow) {
                logDebug_ACU(`[手动重填准入] 阻断：${refillAdmission.reason}（refillTarget=${refillTargetIndex}, isolationKey=[${currentIsolationKey || '无标签'}]）。`);
                // [指引] 准入本身是 fail-closed（写目标早于回放根会产生永不回放的历史），**判据不改**；
                // 这里只把「怎样才能继续」写进面向用户的报错，避免上游反馈里「照报错看不出下一步」的死路感
                // （上游 issue #18 第六条：报错只给坐标、用户只能反复试参数）。
                return {
                    success: false,
                    error: `手动重填被回放根准入阻断${refillAdmission.reason}`
                        + '处理办法：本次重填范围的末尾必须不早于上面那条回放根所在的消息。'
                        + '把「跳过最新回复数」（或表单设置里的「最新层不填表」开关）调小或设为 0——每减 1，范围末尾就往后挪一个 AI 楼层；'
                        + '范围末尾只由该跳过量决定，改上下文深度不会移动它。'
                        + '注意：报错里的两个数字都是聊天消息下标（从 0 起计），不是楼层号。',
                };
            }

            const originalFullIndex = getLatestV2FullCheckpointMessageIndex_ACU(liveChat, currentIsolationKey);

            // 重填会先删除持久化增量，不能在 SQLite runtime 尚未 ready 时进入破坏性阶段。
            // native 路径没有 SQLite 后置条件，保持既有行为。
            if (isSqliteMode()) {
                try {
                    await ensureStorageProviderReady_ACU();
                } catch (error: any) {
                    return { success: false, error: `SQLite 运行时未就绪，已阻止重填：${error?.message || String(error)}` };
                }
            }

            // 最终准入（第二次复检）：ensureStorageProviderReady_ACU 也是异步边界，
            // 等待期间 runtime 可能被 purge/表集合变化。必须紧邻破坏性清理再次核对，
            // 覆盖“第一次复检通过 → await provider ready → 清理开始”之间的窗口。
            if (options.executionSnapshot !== undefined) {
                if (!executionSnapshotContextStillMatches_ACU(options.executionSnapshot)) {
                    return { success: false, error: '聊天已切换，已取消本次手动填表，请重新确认目标。' };
                }
                if (!runtimeSheetKeysMatchSnapshot_ACU(manualUpdateSnapshotKeys)) {
                    logWarn_ACU('[Manual Refill] runtime 在清理前一刻变化，已阻止破坏性重填（快照未匹配）。');
                    return { success: false, error: '表格运行时在确认期间发生变化，已取消本次手动填表，请确认后重试。' };
                }
            }

            // A方案保护：检测范围内是否存在导入写入的权威数据（reason==='import' 的 checkpoint、
            // reason==='import' 的 perSheetCheckpoints、或 data_replace 带 reason:'import' /
            // 归属 entry.source==='import'），且与本次重填目标表重叠，若存在则阻断本次重填，
            // 避免“导入后手动填表覆盖导入”静默丢失。
            // 生产导入的真实形状是 logEntries 上的 operations[{kind:'data_replace',reason:'import'}]
            // （table-import-service.ts / table-checkpoint-transfer.ts）；checkpoint.reason==='import'
            // 分支保留给历史数据与 mixed-storage-commit 降级前的整库根。entry 级 source 复检覆盖
            // 降级链上 op 标记被规范化、但帧归属仍是 import 的情形。
            const importOverlap = (() => {
                const targetSet = new Set(targetKeys);
                const overlapsTarget = (data: any): boolean => {
                    if (!data || typeof data !== 'object' || Array.isArray(data)) return false;
                    for (const k of Object.keys(data)) {
                        if (k.startsWith('sheet_') && targetSet.has(k)) return true;
                    }
                    return false;
                };
                for (const idx of contextScopeIndices) {
                    const msg: any = (liveChat as any)[idx];
                    if (!msg || msg.is_user) continue;
                    const tagData: any = readIsolatedTagData_ACU(msg, currentIsolationKey);
                    if (!tagData?.storageFrame) continue;
                    const frame: any = tagData.storageFrame;
                    if (frame.checkpoint && frame.checkpoint.reason === 'import' && overlapsTarget(frame.checkpoint.data)) {
                        return true;
                    }
                    // 防御分支：TableSheetCheckpointV2_ACU.reason 类型允许 'import'（现生产写入点
                    // 仅产生 schema_change/integrity_repair/manual，但历史或外部构造的数据可能携带）。
                    // 单表 checkpoint 的数据挂在同名 sheetKey 下，键命中目标集即数据重叠。
                    const perSheet = frame.perSheetCheckpoints;
                    if (perSheet && typeof perSheet === 'object' && !Array.isArray(perSheet)) {
                        for (const sheetKey of Object.keys(perSheet)) {
                            if (sheetKey.startsWith('sheet_') && targetSet.has(sheetKey)
                                && perSheet[sheetKey] && (perSheet[sheetKey] as any).reason === 'import') {
                                return true;
                            }
                        }
                    }
                    if (Array.isArray(frame.logEntries)) {
                        for (const entry of frame.logEntries) {
                            if (!entry || typeof entry !== 'object') continue;
                            const entryIsImportSource = (entry as any).source === 'import';
                            const ops: any = (entry as any).operations;
                            if (Array.isArray(ops)) {
                                for (const op of ops) {
                                    if (op && op.kind === 'data_replace'
                                        && ((op as any).reason === 'import' || entryIsImportSource)
                                        && overlapsTarget(op.data)) {
                                        return true;
                                    }
                                }
                            }
                            // 历史兼容：极老聊天可能用 patches 承载 data_replace import（现 V2 不再产新），一并扫描闭环
                            const patches: any = (entry as any).patches;
                            if (Array.isArray(patches)) {
                                for (const patch of patches) {
                                    if (patch && patch.kind === 'data_replace'
                                        && ((patch as any).reason === 'import' || entryIsImportSource)
                                        && overlapsTarget(patch.data)) {
                                        return true;
                                    }
                                }
                            }
                        }
                    }
                }
                return false;
            })();
            if (importOverlap) {
                logWarn_ACU('[Manual Refill] 检测到重填范围内存在导入检查点（reason=import）且与目标表重叠，已阻断本次重填以避免覆盖导入。');
                return { success: false, error: '检测到本次重填范围内存在“导入检查点”（通过导入/恢复写入的权威快照），为避免覆盖导入，已阻止本次手动填表。如需重填该范围，请先确认是否需要保留导入数据，或选择不含导入楼层的范围/表。' };
            }

            let summaryVectorRemovalSnapshot: SummaryVectorMirrorRowRemovalSnapshot_ACU | null = null;
            if (!resumedSession) {
                try {
                    const summaryVectorCleanups = collectManualRefillSummaryVectorCleanup_ACU(contextScopeIndices, targetKeys);
                    manualRefillSummarySourceTableKeys = summaryVectorCleanups.map((cleanup) => cleanup.sourceTableKey);
                    // 必须在 clear 之前拍摄 head：范围内 purge 会删掉镜像，模板根会改 C 指纹。
                    summaryVectorRemovalSnapshot = await snapshotManualRefillSummaryVectors_ACU(summaryVectorCleanups);
                    // 清理成功时 chat-service 把「清理前消息字段快照」交回：零提交失败要用它整段回滚。
                    // 外置向量文件删除同样被推迟——帧回滚后旧 manifest 必须仍能解析到文件。
                    refillCleanupStarted = true;
                    await clearManualRefillSheetDataInRange_ACU(contextScopeIndices, targetKeys, {
                        chatKey: refillChatKey,
                        ...(refillSession ? { manualRefillSession: refillSession } : {}),
                        onRollbackSnapshot: (handle) => { refillRollbackHandle = handle; },
                        deferExternalVectorCleanup: (manifests) => { deferredRefillVectorManifests = manifests; },
                    });
                } catch (error: any) {
                    logError_ACU('[Manual Refill] 清理本次范围内选中表旧数据失败:', error);
                    const failureError = error?.message || '手动重填清理本次范围内选中表旧数据失败。';
                    // 清理自身失败时 chat-service 已原位恢复 live chat（快照句柄未交回、也不会落盘），
                    // 因此这里没有可回滚的对象；但仍必须走 failManualRefillSession 对齐运行时快照
                    // （:4192 契约），否则 SQLite runtime 停在清理中间态。
                    return await failManualRefillSession(failureError);
                }
            } else {
                refillCleanupStarted = true;
            }

            // 手动重填临时根前置：全范围 + 全选表清理会删除范围内唯一整库 full checkpoint，
            // 此后任何 bucket 写入都会命中 persist 层 usesImplicitMigrationCheckpoint 守卫
            // （storage-frame-v2-persist.ts:2208-2215），导致重填永久失败。
            // 在清理后、任何 bucket 写入前，用冻结模板建立 manual_refill_template_root
            // 临时根，让后续写入有合法锚点。末尾 commitManualRefillSheetSnapshotInRangeAtomic_ACU
            // 检测到已有唯一根后走 perSheetCheckpoints rebase 路径，不再重复建根。
            // 若清理后仍有 full checkpoint（部分选表/范围未覆盖），本函数内部判定为 no-op。
            let establishedFullIndex: number | undefined;
            if (frozenManualRefillTemplateData) {
                const rootEstablish = await establishManualRefillTemplateRoot_ACU({
                    chatKey: refillChatKey,
                    isOriginalChat: () => getChatArray_ACU() === liveChat && getCurrentIsolationKey_ACU() === refillIsolationKey
                        && refillChatPositions?.() !== false,
                    isolationKey: currentIsolationKey,
                    targetSheetKeys: targetKeys,
                    targetMessageIndices: contextScopeIndices,
                    templateData: frozenManualRefillTemplateData,
                    rollbackHandle: refillRollbackHandle,
                });
                if (!rootEstablish.success) {
                    logError_ACU('[Manual Refill] 清理后建立模板临时根失败:', rootEstablish.error);
                    return await failManualRefillSession(rootEstablish.error || '手动重填清理后建立模板临时根失败。');
                }
                if (rootEstablish.changed) {
                    establishedFullIndex = rootEstablish.targetMessageIndex;
                    logDebug_ACU(`[Manual Refill] 已在 AI 楼层 #${rootEstablish.targetMessageIndex} 建立模板临时根，后续 bucket 写入将有合法锚点。`);
                }
            }

            try {
                const reloadResult = await reloadStorageProvider();
                if (!reloadResult.ok) {
                    throw new Error(`SQLite runtime 重载未完成: ${reloadResult.failureCode || 'unknown'}${reloadResult.error ? ` (${reloadResult.error})` : ''}`);
                }
            } catch (error: any) {
                logError_ACU('[Manual Refill] 清理后刷新运行时快照失败:', error);
                const failureError = error?.message || '手动重填清理后刷新运行时快照失败。';
                // 清理已经开始（refillCleanupStarted=true）：此处失败同样必须走
                // failManualRefillSession 重对齐 runtime，裸 return 会把 runtime 留在清理中间态。
                return await failManualRefillSession(failureError);
            }

            // 按清表前拍下的 head 发布剩余行。禁止按 reload 后的空模板表重建，
            // 否则会写出 dimension=0 的非法 vector_full，后续 persist 在 #0 失败。
            try {
                await publishManualRefillSummaryVectors_ACU(summaryVectorRemovalSnapshot);
            } catch (error: any) {
                logError_ACU('[Manual Refill] 清理后发布交火索引失败:', error);
                return await failManualRefillSession(error?.message || '手动重填清理后发布交火索引失败。');
            }

            // 按清理后实际存在的完整存档点拆分批次。原本为空或仍承载进度的存档点可能保留。
            const liveChatAfterCleanup = getChatArray_ACU();
            const fullIndexAfterCleanup = getLatestV2FullCheckpointMessageIndex_ACU(liveChatAfterCleanup, currentIsolationKey);
            if (fullIndexAfterCleanup !== originalFullIndex && fullIndexAfterCleanup !== establishedFullIndex) {
                return await failManualRefillSession(`手动重填清理后原 full checkpoint 位置发生变化（清理前 #${originalFullIndex}，清理后 #${fullIndexAfterCleanup}），已在调用模型前停止。`);
            }
            if (fullIndexAfterCleanup > refillTargetIndex) {
                return await failManualRefillSession('手动重填当前存档点晚于范围末尾，已在调用模型前停止。');
            }
            if (contextScopeIndices[0] < fullIndexAfterCleanup) {
                boundaryPlan = planTableFillBoundaryStaging_ACU({
                    runKind: 'manual_refill',
                    runId: `manual-refill-${Date.now()}`,
                    chatKey: refillChatKey,
                    isolationKey: currentIsolationKey,
                    targetSheetKeys: targetKeys,
                    templateFingerprint: getTableDataFingerprint_ACU(templateData),
                    messageIndices: contextScopeIndices,
                    fullCheckpointIndices: [fullIndexAfterCleanup],
                });
                boundaryCommitted = !groupKeys.some(key => updateGroups[key].indices[0] < fullIndexAfterCleanup);
                if (!boundaryCommitted) {
                    const fingerprint = readOriginalFullFrameFingerprint_ACU(liveChatAfterCleanup, currentIsolationKey, fullIndexAfterCleanup);
                    if (!fingerprint) {
                        return await failManualRefillSession(`手动重填无法读取清理后的完整存档点（#${fullIndexAfterCleanup}），已在调用模型前停止。`);
                    }
                    stagingRun = createTableFillStagingRunContext_ACU({
                        ...boundaryPlan.scope,
                        originalFullFingerprint: fingerprint,
                    });
                    stagingSession = createTableFillStagingSession_ACU(stagingRun);
                }
            }

        }

        // 最终准入（复检）：重填分支内已跨过 ensureStorageProviderReady_ACU / reloadStorageProvider
        // 异步边界，普通路径也跨过 planning 与分组构建；紧邻 AI 调用与 bucket 写入再次核对，
        // 覆盖“首次复检通过 → 所有异步边界 → AI 调用”之间的窗口。显式提供快照即要求保护，
        // 无论是否重填路径，都必须在调用 AI 前 fail-closed。
        // 注意：重填路径执行到这里时，破坏性清理与 reload 已经发生。若 runtime 在此间变化，
        // 直接 return 会绕过 failManualRefillSession，导致「旧数据已清、新数据未写」的净损失。
        // 因此重填路径必须走 failManualRefillSession（零提交时回滚清理，已提交时按已提交事实对齐运行时）。
        if (options.executionSnapshot !== undefined) {
            if (!executionSnapshotContextStillMatches_ACU(options.executionSnapshot)) {
                if (manualRefillEnabled) {
                    return await failManualRefillSession('聊天已切换，已取消本次手动填表；若本次未写入任何数据，将自动回滚清理，请重新确认目标。');
                }
                return { success: false, error: '聊天已切换，已取消本次手动填表，请重新确认目标。' };
            }
            if (!runtimeSheetKeysMatchSnapshot_ACU(manualUpdateSnapshotKeys)) {
                logWarn_ACU('[Manual Update] runtime 在 AI 调用前一刻变化，已阻止手动更新（快照未匹配）。');
                if (manualRefillEnabled) {
                    return await failManualRefillSession('表格运行时在确认期间发生变化，已取消本次手动填表；若本次未写入任何数据，将自动回滚清理，请确认后重试。');
                }
                return { success: false, error: '表格运行时在确认期间发生变化，已取消本次手动填表，请确认后重试。' };
            }
        }

        fillRun = _set_isAutoUpdatingCard_ACU(true);
        latchTableFillStopRequestedSince_ACU(stopSeqAtStart);
        const maxConcurrentGroups = Math.max(1, Number(settings_ACU.maxConcurrentGroups) || 1);
        const totalChunks = Math.max(1, Math.ceil(groupKeys.length / maxConcurrentGroups));
        const failedGroups: Array<{ key: string; error?: string }> = [];

        if (boundaryPlan && stagingSession && !boundaryCommitted) {
            const { originalFullIndex, isolationKey } = boundaryPlan.scope;
            const schemaBoundaries = collectV2SchemaBoundaryIndices_ACU(getChatArray_ACU(), isolationKey);
            stagedRefillProgress = refillSession;
            for (const key of groupKeys) {
                const group = updateGroups[key];
                const segments = splitMessageIndicesAtSchemaBoundaries_ACU(group.indices, originalFullIndex, schemaBoundaries);
                for (const segment of segments) {
                    if (segment.indices[0] >= originalFullIndex!) continue;
                    if (isStopped()) return await failManualRefillSession('手动重填已终止。');
                    const result = await processGroupedRuntimeChunk_ACU([{
                        ...group, key, indices: [...segment.indices], mergeBaseMaxMessageIndex: segment.mergeBaseMaxMessageIndex,
                    }], 'manual_independent', {
                        stopSeqAtStart,
                        onProgress: options.onProgress,
                        skipWriteTargetAdmission: true,
                        commitMode: 'stage_only',
                        stagingSession,
                        syncAfterCommit: false,
                        onBucketCommitted: bucket => {
                            if (stagedRefillProgress) stagedRefillProgress = advanceManualRefillSession_ACU(stagedRefillProgress, bucket);
                        },
                    });
                    if (!result.success) return await failManualRefillSession(result.error || '跨存档点重填失败。');
                    stagedBucketCount += result.committedBucketCount;
                    stagedDataBucketCount += result.committedDataBucketCount;
                }
            }
            const settled = await settleStagingBoundary();
            if (settled.ok === false) return await failManualRefillSession(settled.error);
        }

        logDebug_ACU(`[Manual Update] 分组计划：选中 ${targetKeys.length} 张表，生成 ${groupKeys.length} 个组，最大并发组数 ${maxConcurrentGroups}。`);

        for (let start = 0; start < groupKeys.length; start += maxConcurrentGroups) {
            if (isStopped()) break;
            const chunkIndex = Math.floor(start / maxConcurrentGroups) + 1;
            const chunkKeys = groupKeys.slice(start, start + maxConcurrentGroups);
            const groupedChunk: GroupedRuntimeUpdateGroup_ACU[] = chunkKeys.map((gKey): GroupedRuntimeUpdateGroup_ACU => {
                const group = updateGroups[gKey];
                return {
                    key: gKey,
                    groupId: group.groupId,
                    indices: group.indices,
                    batchSize: group.batchSize,
                    sheetKeys: group.sheetKeys,
                    requestOptions: group.requestOptions,
                };
            });
            logDebug_ACU(`[Manual Update] 并发处理第 ${chunkIndex}/${totalChunks} 批，当前 ${groupedChunk.length} 组：${groupedChunk.map(formatGroupReference_ACU).join('; ')}`);
            options.onProgress?.({
                phase: 'preparing',
                message: `并发处理第 ${chunkIndex}/${totalChunks} 批，当前 ${groupedChunk.length} 组。`,
            });
            try {
                await loadAllChatMessages_ACU();
                if (!manualRefillEnabled && shouldRotateV2BoundaryCheckpointForRetainedBuffer_ACU()) {
                    const boundaryCheckpoint = await ensureV2BoundaryCheckpointForRetainedBuffer_ACU({ reason: 'manual_refill', save: true });
                    if (!boundaryCheckpoint.success) {
                        failedGroups.push({
                            key: chunkKeys[0] || 'manual_boundary_checkpoint',
                            error: boundaryCheckpoint.error || 'AI 楼层边界 checkpoint 建立失败，已停止手动更新以避免跳楼推进。',
                        });
                        break;
                    }
                }
            } catch (checkpointError: any) {
                logError_ACU('[Manual Update] 继续下一批前同步聊天并建立 AI 楼层边界 checkpoint 异常详情:', checkpointError);
                failedGroups.push({
                    key: chunkKeys[0] || 'manual_boundary_checkpoint',
                    error: checkpointError?.message || 'AI 楼层边界 checkpoint 建立异常，已停止手动更新以避免跳楼推进。',
                });
                break;
            }
            // Task 4 二次准入（boundary checkpoint 后，仅普通手动更新路径）：
            // loadAllChatMessages_ACU 与 ensureV2BoundaryCheckpointForRetainedBuffer_ACU({ save: true }) 可能已把
            // replay root 推进到 bucket 目标之后（现场 target=1/root=69 时序）。这里的
            // bucket 目标由 planning 时的 prompt index 派生，不能直接假定等于刷新后 live
            // chat 的物理索引。必须用「最新」聊天重新解析 root 并对 chunk 内全部目标索引
            // 再次准入；任一目标早于新 root 时，在 AI 调用前结构化阻断（零 token 消耗），
            // 返回 stale_bucket_after_boundary_checkpoint 要求重新 planning。
            // 例外：重填路径（clearBeforeUpdate）不做此处准入——其清理前目标由 refillAdmission
            // （清理前对范围末尾楼层）校验，清理后范围末尾成为新根、bucket 目标天然合法，
            // bucket 内逐 job 准入（processGroupedRuntimeChunkCore_ACU）已不再豁免。
            if (!manualRefillEnabled) {
                const liveChatAfterBoundary = getChatArray_ACU() || [];
                const chunkTargetIndices = [
                    ...new Set(groupedChunk.flatMap(group => group.indices || [])),
                ];
                let staleTarget: number | null = null;
                let staleReason = '';
                for (const targetIndex of chunkTargetIndices) {
                    const admission = assertWriteTargetNotBeforeReplayRoot_ACU({
                        chat: liveChatAfterBoundary,
                        isolationKey: getCurrentIsolationKey_ACU(),
                        targetMessageIndex: targetIndex,
                    });
                    if (!admission.allow) {
                        staleTarget = targetIndex;
                        staleReason = admission.reason;
                        break;
                    }
                }
                if (staleTarget !== null) {
                    logWarn_ACU(`[Manual Update] 边界 checkpoint 后写目标已陈旧，已阻止第 ${chunkIndex} 批 AI 调用：target=${staleTarget}, ${staleReason}`);
                    return {
                        success: false,
                        error: `手动更新在边界 checkpoint 后写目标陈旧，请重新发起更新：${staleReason}`,
                        diagnosticCode: 'stale_bucket_after_boundary_checkpoint',
                    };
                }
            }
            // 最终复检（每个 chunk 紧邻 AI 调用）：loadAllChatMessages_ACU 与
            // ensureV2BoundaryCheckpointForRetainedBuffer_ACU 都是异步边界，等待期间
            // runtime 可能被 purge/表集合变化。必须在 processGroupedRuntimeChunk_ACU
            // 之前最后一次核对确认前快照，否则会把 stale target 带入 AI/持久化链路。
            // 重填路径：破坏性清理已发生，失败必须走 failManualRefillSession
            // （零提交回滚清理，已提交则保留成果并刷新），不得裸返回。
            // 普通路径：结构化失败返回。
            if (options.executionSnapshot !== undefined) {
                if (!executionSnapshotContextStillMatches_ACU(options.executionSnapshot)) {
                    if (manualRefillEnabled) {
                        return await failManualRefillSession('聊天已切换，已取消本次手动填表；若本次未写入任何数据，将自动回滚清理，请重新确认目标。');
                    }
                    return { success: false, error: '聊天已切换，已取消本次手动填表，请重新确认目标。' };
                }
                if (!runtimeSheetKeysMatchSnapshot_ACU(manualUpdateSnapshotKeys)) {
                    logWarn_ACU(`[Manual Update] runtime 在第 ${chunkIndex} 批 AI 调用前一刻变化，已阻止该批执行（快照未匹配）。`);
                    if (manualRefillEnabled) {
                        return await failManualRefillSession('表格运行时在确认期间发生变化，已取消本次手动填表；若本次未写入任何数据，将自动回滚清理，请确认后重试。');
                    }
                    return { success: false, error: '表格运行时在确认期间发生变化，已取消本次手动填表，请确认后重试。' };
                }
            }
            try {
                const failedGroupCountBeforeChunk = failedGroups.length;
                // 非跨根或未启用 staging：普通逐组执行（与旧路径完全一致）。
                if (!boundaryPlan) {
                    const chunkResult = await processGroupedRuntimeChunk_ACU(groupedChunk, 'manual_independent', {
                        stopSeqAtStart,
                        onProgress: options.onProgress,
                        // 重填路径：中间 bucket 目标早于清理后保留的旧 full checkpoint 是预期，
                        // 由清理前 refillAdmission 与末尾原子完整 checkpoint 契约保证安全。
                        skipWriteTargetAdmission: manualRefillEnabled,
                        ...(refillSession ? durableRefillProgress : {}),
                        // 范围内旧增量已在预清理中删除，提交时无需再做增量替换。
                        replaceExistingIncremental: false,
                    });
                    committedBucketCount += chunkResult.committedBucketCount;
                    committedDataBucketCount += chunkResult.committedDataBucketCount;
                    postCommitWarnings.push(...(chunkResult.postCommitWarnings || []));
                    // 已有提交 ⇒ 本会话不再回滚清理，此时才执行被推迟的外置向量文件删除。
                    await flushDeferredRefillVectorCleanup();
                    if (!chunkResult.success) {
                        chunkResult.failedGroups.forEach(key => {
                            failedGroups.push({ key, error: chunkResult.error || '手动更新失败或被终止。' });
                        });
                        if (chunkResult.failedGroups.length === 0) {
                            failedGroups.push({ key: chunkKeys[0] || 'manual_refill', error: chunkResult.error || '手动更新已终止。' });
                        }
                    }
                } else {
                    const { originalFullIndex, isolationKey } = boundaryPlan.scope;
                    const schemaBoundaries = collectV2SchemaBoundaryIndices_ACU(getChatArray_ACU(), isolationKey);
                    for (const group of groupedChunk) {
                        const segments = splitMessageIndicesAtSchemaBoundaries_ACU(group.indices, originalFullIndex, schemaBoundaries);
                        for (const segment of segments) {
                            if (segment.indices[0] < originalFullIndex!) continue;
                            const result = await processGroupedRuntimeChunk_ACU([{
                                ...group, indices: [...segment.indices], mergeBaseMaxMessageIndex: segment.mergeBaseMaxMessageIndex,
                            }], 'manual_independent', {
                                stopSeqAtStart,
                                onProgress: options.onProgress,
                                skipWriteTargetAdmission: true,
                                ...(refillSession ? durableRefillProgress : {}),
                            });
                            committedBucketCount += result.committedBucketCount;
                            committedDataBucketCount += result.committedDataBucketCount;
                            postCommitWarnings.push(...(result.postCommitWarnings || []));
                            await flushDeferredRefillVectorCleanup();
                            if (!result.success) {
                                failedGroups.push({ key: group.key, error: result.error || '跨存档点后的重填批次失败。' });
                                break;
                            }
                        }
                        if (failedGroups.length > 0) break;
                    }
                }

                // 本 chunk 成功提交后，把确认前快照重新对齐到本任务自身写出的 runtime：
                // 下一 chunk 前的复检只应拦截 chunk 之间异步窗口内的外部修改，
                // 不能把本任务刚完成的合法 commit（历史 key 迁移 / guide 表注入）当成外部变化。
                if (options.executionSnapshot !== undefined && failedGroups.length === failedGroupCountBeforeChunk) {
                    const rebaselined = rebaselineManualUpdateSnapshotAfterTaskCommit_ACU(manualUpdateSnapshotKeys, targetKeys, chunkIndex);
                    if (rebaselined.ok === false) {
                        logWarn_ACU(`[Manual Update] ${rebaselined.error}`);
                        if (manualRefillEnabled) {
                            return await failManualRefillSession(`${rebaselined.error}已提交的批次已保留；若本次未写入任何数据，将自动回滚清理。`);
                        }
                        return { success: false, error: rebaselined.error };
                    }
                    manualUpdateSnapshotKeys = rebaselined.sheetKeys;
                }

                // 并发组内禁止每组单独刷新；填表保存后 currentJsonTableData_ACU 已由本轮 workingTableData 更新。
                // 这里只同步聊天数组，避免刚保存完又通过 refreshData 触发历史回放/重建。
                await loadAllChatMessages_ACU();
            } catch (error: any) {
                const failureError = error?.message || String(error || '手动重填分组执行异常。');
                logError_ACU('[Manual Refill] 分组执行或同步聊天失败:', error);
                return await failManualRefillSession(failureError);
            }

            if (failedGroups.length > 0) {
                break;
            }
        }

        // 跨根 staging 收尾：若所有目标都早于原 full 边界（未触发循环内汇合），
        // 正常完成时仍须把已提交 staging 成果原子汇合回原根；零 staging 则丢弃。
        // 这是 run 的正常终态，staging 只是内存状态，不会遗留持久化改写。
        if (manualRefillEnabled && boundaryPlan && stagingRun && !boundaryCommitted) {
            const settleResult = await settleStagingBoundary();
            if (!settleResult.ok) {
                logError_ACU(`[Manual Refill] 跨根 staging 收尾汇合失败: ${(settleResult as { ok: false; error: string }).error}`);
                failedGroups.push({ key: 'manual_refill_staging_settle', error: `跨根 staging 汇合失败：${(settleResult as { ok: false; error: string }).error}` });
            } else {
                logDebug_ACU(`[Manual Refill] 跨根 staging 收尾${boundaryCommitted ? '汇合' : '丢弃'}完成：originalFull=${boundaryPlan.scope.originalFullIndex}。`);
            }
        }

        if (fillRun !== undefined) _set_isAutoUpdatingCard_ACU(false, fillRun);

        if (failedGroups.length > 0) {
            const firstFailure = failedGroups[0];
            const failureError = firstFailure.error || '手动更新失败或被终止。';
            return await failManualRefillSession(failureError);
        }

        if (isStopped()) {
            return await failManualRefillSession('手动更新已终止。');
        }

        if (manualRefillEnabled) {
            const completedData = getRuntimeTableDataSnapshot_ACU();
            if (!completedData) {
                return await failManualRefillSession('手动重填已完成，但无法从运行时导出完整恢复快照；已拒绝写入不完整 checkpoint。');
            }
            try {
                const isolationKey = getCurrentIsolationKey_ACU();
                const snapshotResult = await commitManualRefillSheetSnapshotInRangeAtomic_ACU({
                    chatKey: refillChatKey,
                    isolationKey,
                    targetMessageIndices: contextScopeIndices,
                    targetSheetKeys: targetKeys,
                    snapshotData: completedData,
                    templateData: frozenManualRefillTemplateData || undefined,
                    ...(refillSession ? { manualRefillSession: {
                        ...refillSession, complete: true, extraHint: undefined, recovery: undefined,
                        updatedAt: Math.max(Date.now(), refillSession.updatedAt + 1),
                    } } : {}),
                });
                if (!snapshotResult.success) {
                    logError_ACU('[Manual Refill] 重填完成后提交完整单表 checkpoint 失败:', snapshotResult.error);
                    return await failManualRefillSession(snapshotResult.error || '手动重填完成后提交完整单表 checkpoint 失败。');
                }
                if (getCurrentWorldbookConfig_ACU().summaryVectorIndexModeEnabled === true) {
                    await runSummaryVectorFollowupAfterTableFill_ACU({
                        tableData: completedData as Record<string, any>,
                        modifiedKeys: manualRefillSummarySourceTableKeys,
                        sourceTableKeys: manualRefillSummarySourceTableKeys,
                        reason: 'manual_refill_complete',
                    });
                }
            } catch (error: any) {
                const failureError = error?.message || String(error || '手动重填完成后提交完整单表 checkpoint 异常。');
                logError_ACU('[Manual Refill] 重填完成后提交完整单表 checkpoint 异常:', error);
                return await failManualRefillSession(failureError);
            }
        }

        let checkpointWarning: string | undefined;
        try {
            await loadAllChatMessages_ACU();
            const boundaryCheckpoint = await ensureV2BoundaryCheckpointForRetainedBuffer_ACU({ reason: 'manual_refill', save: true });
            if (!boundaryCheckpoint.success) {
                checkpointWarning = boundaryCheckpoint.error || '边界 checkpoint 建立失败。';
                logWarn_ACU(`[Manual Update] 手动填表完成，但边界 checkpoint 建立失败: ${checkpointWarning}`);
            }
        } catch (error: any) {
            checkpointWarning = error?.message || String(error || '边界 checkpoint 建立异常。');
            logWarn_ACU(`[Manual Update] 手动填表完成，但边界 checkpoint 建立异常: ${checkpointWarning}`);
            logError_ACU('[Manual Update] 边界 checkpoint 建立异常详情:', error);
        }

        // 收尾：本次做过破坏性清理却一条数据批次都没写进去（例如范围内没有可填分组、分组全被模板范围挡掉）。
        // 与失败路径同源处理——回滚清理，避免「旧数据已删、什么都没写」还报成功的净损失。
        const zeroCommitRollback = await rollbackRefillCleanupOnZeroCommit();
        if (zeroCommitRollback.rollbackNote && !zeroCommitRollback.rolledBackCleanup) {
            // 清理需要回滚却没回滚成功：不能报成功，必须让用户按备份恢复。
            return { success: false, error: zeroCommitRollback.rollbackNote, committedBucketCount, committedDataBucketCount };
        }
        if (zeroCommitRollback.rolledBackCleanup) {
            // 回滚改写了聊天持久化态：运行时是按被清理后的聊天建立的，必须按恢复后的态重建。
            try {
                await loadAllChatMessages_ACU();
                const reloadResult = await reloadStorageProvider();
                if (!reloadResult?.ok) {
                    logWarn_ACU('[Manual Refill] 回滚清理后重载存储运行时未完成:', reloadResult?.error || reloadResult?.failureCode || '');
                }
                await refreshData();
            } catch (refreshError) {
                logWarn_ACU('[Manual Refill] 回滚清理后刷新运行时数据失败:', refreshError);
            }
        }
        await confirmCoalescedChatSave_ACU(saveEpoch);
        return {
            success: true, checkpointWarning, committedBucketCount, committedDataBucketCount,
            ...(zeroCommitRollback.rolledBackCleanup ? { rolledBackCleanup: true } : {}),
            ...(postCommitWarnings.length ? { postCommitWarnings } : {}),
        };
    } catch (error: any) {
        // 破坏性清理尚未开始：异常原样抛出（可能是普通路径的配置/准入错误，或
        // 发生在清理之前的规划错误），不吞掉，由上层按既有方式处理。
        if (!refillCleanupStarted) {
            throw error;
        }
        const failureError = error?.message || String(error || '手动更新执行异常。');
        logError_ACU('[Manual Update] 执行过程中发生未处理异常:', error);
        // 清理已开始：零提交时由 failManualRefillSession 回滚清理，已提交时按已提交事实对齐运行时。
        return await failManualRefillSession(failureError);
    } finally {
        try {
            await endChatSaveCoalescing_ACU();
        } finally {
            manualUpdateInFlight_ACU = false;
        }
        _set_manualExtraHint_ACU('');
        if (fillRun !== undefined) _set_isAutoUpdatingCard_ACU(false, fillRun);
        // 失败/异常路径 stagingSession 未走 settle 收尾：这里幂等释放（discard 内部
        // 释放 detached SQLite provider，重复调用为 no-op），防止 detached 引擎泄漏。
        await stagingSession?.discard();
    }
}
