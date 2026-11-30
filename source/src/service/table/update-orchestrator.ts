
import { currentChatFileIdentifier_ACU, manualExtraHint_ACU, fillRunTargetsStillInPlace_ACU, getTableFillStopSeq_ACU, isAutoUpdatingCard_ACU, isTableFillStopRequested_ACU, latchTableFillStopRequestedSince_ACU, pendingFinalGenerationGreenlights_ACU, _set_isAutoUpdatingCard_ACU, _set_manualExtraHint_ACU, _set_wasStoppedByUser_ACU } from '../runtime/state-manager';
import { readIsolatedTagData_ACU } from '../../data/repositories/chat-message-data-repo';
import { callCustomOpenAI_ACU, RetryableAiResponseError_ACU } from '../ai/prompt-builder';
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
    readManualRefillSession_ACU, type ManualRefillSession_ACU,
} from './manual-refill-session';

import { isSummaryOrOutlineTable_ACU, logDebug_ACU, logError_ACU, logWarn_ACU, parseTableTemplateJson_ACU } from '../../shared/utils';
import { startRuntimePerformanceSpan_ACU } from '../../shared/runtime-performance';
import { showUiSurfaceToast_ACU } from '../../shared/ui-surface-registry';
import { createLorebookReadContext_ACU, type LorebookReadContext_ACU } from '../worldbook/read-context';

import { applyTableDelta_ACU, isDeltaTagData_ACU } from './table-delta';
import { resolveTableApiPresetOverride_ACU as resolveTableApiPresetOverrideFrom_ACU } from '../../shared/table-api-preset-override';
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
import { ensureStorageProviderReady_ACU, getStorageProvider, reloadStorageProvider } from './table-storage-strategy';
import { applySpecialIndexSequenceToSummaryTables_ACU } from '../runtime/helpers-remaining';
import { isSameSheetHeader_ACU } from '../template/guide-metadata-overlay';
import { captureTableRuntimeRevisionForWriteSet_ACU, TableWriteChatSwitchedError_ACU } from './table-write-transaction';
import { runTableUpdateCommit_ACU, type TableUpdateCommitErrorCategory_ACU } from './table-update-commit';
import { notifyTableFillCommitted_ACU } from './table-fill-committed';
import { beginChatSaveCoalescing_ACU, endChatSaveCoalescing_ACU } from '../../data/gateways/chat-gateway';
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
    const rebuildWholeIndexTableKeys = new Set<string>();
    const markWholeIndexRebuild = (sheetKey: string): void => {
        if (sourceTableKeySet.has(sheetKey)) {
            rebuildWholeIndexTableKeys.add(sheetKey);
            logWarn_ACU(`[交火模式纪要索引] 手动重填清理无法精确识别纪要表 ${sheetKey} 的受影响 row_id，改为整表重建索引。`);
            return;
        }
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
    const aggregatedIndexRowIds_ACU = (sourceTableKey: string): string[] => {
        const state = aggregatedIndex?.summaryVectorIndexState as any;
        if (state?.sourceTableKey !== sourceTableKey || !Array.isArray(state.rows)) return [];
        return state.rows
            .filter((row: any) => row?.status !== 'removed' && String(row?.rowId || '').trim())
            .map((row: any) => String(row.rowId));
    };
    const mirrorRebuildTableKey = findSummaryTable_ACU()?.summaryKey || '';
    const wholeIndexRebuildAllowed = summarySourceTableKeys.length === 1 && summarySourceTableKeys[0] === mirrorRebuildTableKey;
    return summarySourceTableKeys.map((sourceTableKey) => {
        const enumerated = Array.from(removedRowIdsBySourceTable.get(sourceTableKey) || []);
        const layerRowIds = Array.from(indexRowIdsBySourceTable.get(sourceTableKey) || []);
        const indexRowIds = layerRowIds.length > 0 ? layerRowIds : aggregatedIndexRowIds_ACU(sourceTableKey);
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


export type CardUpdatePhase =
    | 'preparing'
    | 'calling_ai'
    | 'parsing'
    | 'saving'
    | 'chunk_done'
    | 'complete'
    | 'retry'
    | 'error';

export interface CardUpdateProgressEvent {
    phase: CardUpdatePhase;
    attempt?: number;
    maxRetries?: number;
    message?: string;
    currentBatch?: number;
    totalBatches?: number;
}

export interface BatchUpdateProgressContext {
    currentBatch: number;
    totalBatches: number;
    batchBaseSnapshot?: Record<string, any>;
    planOwnsHistoryCleanup?: boolean;
}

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

export interface CardUpdateResult {
    success: boolean;
    modifiedKeys: string[];
    postCommitWarnings?: TableUpdatePostCommitWarning_ACU[];
    tableData?: Record<string, any>;
    error?: string;
    errorCategory?: TableUpdateCommitErrorCategory_ACU;
    aborted?: boolean;
    diagnosticCode?: WriteTargetAdmissionDiagnosticCode_ACU;
    diagnostic?: WriteTargetAdmissionDiagnostic_ACU;
}

export interface BatchUpdateResult {
    success: boolean;
    postCommitWarnings?: TableUpdatePostCommitWarning_ACU[];
    failedBatch?: number;
    error?: string;
    diagnosticCode?: WriteTargetAdmissionDiagnosticCode_ACU;
    diagnostic?: WriteTargetAdmissionDiagnostic_ACU;
}

export type WriteTargetAdmissionDiagnosticCode_ACU =
    | 'write_target_before_replay_root'
    | 'staging_runner_unavailable';

export interface WriteTargetAdmissionDiagnostic_ACU {
    executionPath: 'legacy_auto' | 'grouped_auto' | 'manual' | 'import';
    targetMessageIndex: number;
    latestReplayRootIndex: number;
    groupId?: number;
    requiresBoundaryStaging?: boolean;
}

export interface ManualUpdateResult {
    success: boolean;
    error?: string;
    postCommitWarnings?: TableUpdatePostCommitWarning_ACU[];
    checkpointWarning?: string;
    outcome?: 'complete' | 'no_work' | 'stopped' | 'sync_pending' | 'blocked' | 'integrity_failed' | 'progress_metadata_failed';
    committedBucketCount?: number;
    committedDataBucketCount?: number;
    dataCommitted?: boolean;
    replayVerified?: boolean;
    terminalProgressSaved?: boolean;
    rolledBackCleanup?: boolean;
    diagnosticCode?: 'anchor_preflight_blocked' | 'replay_anchor_missing' | 'replay_missing_selected_sheet' | 'replay_requires_checkpoint_convergence' | 'replay_data_mismatch' | 'replay_failed' | 'catch_up_migration_failed' | 'catch_up_migration_reload_failed' | 'catch_up_migration_changed_topology' | 'catch_up_runtime_changed_after_confirmation' | 'catch_up_chat_changed_after_confirmation' | 'catch_up_chat_changed_before_ai' | 'provisional_bridge_required' | 'provisional_baseline_unreconstructable' | 'provisional_bridge_conflict' | 'bridge_finalize_failed' | 'bridge_replay_mismatch' | 'provisional_recovery_required' | 'stale_bucket_after_boundary_checkpoint' | 'staging_plan_failed' | 'boundary_commit_failed' | TableFillBoundaryDiagnosticCode_ACU;
    catchUpPlan?: ManualCatchUpPlan_ACU;
}

export interface ManualCatchUpPlanningResult_ACU {
    success: boolean;
    error?: string;
    plan?: ManualCatchUpPlan_ACU;
}

async function settleStagedBoundaryAndPublish_ACU(
    stagingRun: TableFillStagingRunContext_ACU,
    originalFullIndex: number,
    session: TableFillStagingSession_ACU | null,
    manualRefillSession?: ManualRefillSession_ACU,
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
    chatKey?: string;
    isolationKey?: string;
    templateScope?: TemplateScope_ACU;
    sqlApplyScope?: SqlTableApplyScope_ACU;
    targetGuard?: Pick<TableFillTargetGuard_ACU, 'isCurrent'>;
    performanceRunId?: string;
    performanceParentSpanId?: string;
}

export interface GroupFillResponse_ACU {
    success: boolean;
    attempt: number;
    job: GroupFillJob_ACU;
    aiResponse?: string;
    rawAiResponse?: string;
    retryHistory?: TableFillRetryTurn_ACU[];
    tableEditText?: string;
    error?: string;
    rawError?: string;
    errorCategory?: TableUpdateCommitErrorCategory_ACU;
    aborted?: boolean;
}

export interface UnifiedApplyAttempt_ACU {
    saveTargetIndex: number;
    responseCount: number;
    attempt: number;
    error?: string;
}

interface FillExecutionScope_ACU {
    chatKey: string;
    isolationKey: string;
    promptMessages: any[];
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
    // 提示词和写回目标须在同一次读取中冻结。等待期间滑动回复后，重新取目标会把旧输入的结果写到新楼。
    const promptMessages = capturePromptMessageSnapshot_ACU(liveChat);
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
    const result = { chatKey, isolationKey, promptMessages, targetGuard, templateScope, sqlApplyScope };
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


function restoreGuideStructure(mergedSheet: any, guideSheet: any): void {
    if (!guideSheet || typeof guideSheet !== 'object') return;
    if (!mergedSheet || typeof mergedSheet !== 'object') return;

    const guideHeader = Array.isArray(guideSheet.content) ? guideSheet.content[0] : null;
    if (guideHeader && (!Array.isArray(guideHeader) || String(guideHeader[0] ?? '') !== 'row_id')) {
        throw new Error(`Sheet Guide 表头缺少 row_id 首列：${String(guideSheet.uid || guideSheet.name || 'unknown')}`);
    }

    const mergedHeader = Array.isArray(mergedSheet.content) ? mergedSheet.content[0] : null;
    const headerMatches = !!guideHeader && !!mergedHeader && isSameSheetHeader_ACU(guideHeader, mergedHeader);

    if (guideHeader && mergedHeader && !headerMatches) {
        logWarn_ACU(
            `[MergeBase] 表「${String(mergedSheet.name || guideSheet.name || mergedSheet.uid)}」的基底表头`
            + `与权威数据不一致，已保留权威结构：guide=${guideHeader.length} 列, data=${mergedHeader.length} 列。`,
        );
    }
    if (!mergedHeader && Array.isArray(guideHeader) && Array.isArray(mergedSheet.content)) {
        mergedSheet.content[0] = JSON.parse(JSON.stringify(guideHeader));
    }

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

    const pendingDeltas: { msgIndex: number; incrementalData: Record<string, any> }[] = [];

    const guideSnapshots: Record<string, any> = {};
    batchSheetKeys.forEach(k => {
        if (mergedBatchData[k] && typeof mergedBatchData[k] === 'object') {
            guideSnapshots[k] = mergedBatchData[k];
        }
    });

    for (let j = firstMessageIndexOfBatch - 1; j >= 0; j--) {
        const msg = chatHistory[j];
        if (msg.is_user) continue;

        if (msg.TavernDB_ACU_IsolatedData && msg.TavernDB_ACU_IsolatedData[batchIsolationKey]) {
            const tagData = msg.TavernDB_ACU_IsolatedData[batchIsolationKey];

            if (isDeltaTagData_ACU(tagData)) {
                if (tagData.incrementalData) {
                    pendingDeltas.push({ msgIndex: j, incrementalData: tagData.incrementalData });
                }
                continue;
            }

            const independentData = tagData.independentData || {};
            Object.keys(independentData).forEach(storedSheetKey => {
                if (batchFoundSheets[storedSheetKey] === false && mergedBatchData[storedSheetKey]) {
                    mergedBatchData[storedSheetKey] = JSON.parse(JSON.stringify(independentData[storedSheetKey]));
                    restoreGuideStructure(mergedBatchData[storedSheetKey], guideSnapshots[storedSheetKey]);
                    batchFoundSheets[storedSheetKey] = true;
                }
            });
        }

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

    if (pendingDeltas.length > 0) {
        pendingDeltas.reverse();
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

function stabilizeNondeterministicSqlOperations_ACU(
    operations: TableMutationOperationV2_ACU[],
    afterData: Record<string, any>,
): TableMutationOperationV2_ACU[] {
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



function mergeGuideStructureIntoBaseData_ACU(data: Record<string, any>): Record<string, any> {
    const base = cloneTableDataSnapshot_ACU(data) || {};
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
        _set_currentJsonTableData_ACU(JSON.parse(JSON.stringify(mergedData)));
        const scope = Number.isInteger(options.maxMessageIndex) ? `<=${options.maxMessageIndex}` : 'latest';
        const baseKind = replayResult?.baseKind === 'temporary_template_baseline' ? 'temporary-template' : 'checkpoint';
        logDebug_ACU(`[Batch ${batchNumber}] Using V2 replay state as merge base (${scope}, base=${baseKind}).`);
        return { data: mergedData, attempted: true };
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        logError_ACU(`[Batch ${batchNumber}] V2 replay merge base failed; 已中止本批填表以避免写出冲突增量。`, error);
        return { data: null, attempted: true, failed: message };
    }
}


const EMPTY_BASE_FALLBACK_TOAST_THROTTLE_MS_ACU = 30_000;
let lastEmptyBaseFallbackToastAt_ACU = 0;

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

async function readLiveSqliteRuntimeMergeBase_ACU(batchNumber: number): Promise<Record<string, any> | null> {
    if (!isSqliteMode()) return null;
    try {
        const provider = await ensureStorageProviderReady_ACU();
        if (provider.mode !== 'sqlite') return null;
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
        liveRuntimeAuthoritative?: boolean;
    } = {},
    replayEvidence?: import('./v2-replay-session').V2ReplayEvidence_ACU | null,
): Promise<{ data: Record<string, any> | null; error: string | null }> {
    try {
        const hasBoundedScope = Number.isInteger(options.maxMessageIndex);
        const replayOptions = hasBoundedScope ? { maxMessageIndex: options.maxMessageIndex } : {};
        if (options.liveRuntimeAuthoritative) {
            const liveRuntimeBase = await readLiveSqliteRuntimeMergeBase_ACU(batchNumber);
            if (liveRuntimeBase) return { data: liveRuntimeBase, error: null };
        }
        if (hasBoundedScope) {
            const v2ReplayResult = await loadV2ReplayMergeBase_ACU(batchNumber, replayOptions, replayEvidence);
            if (v2ReplayResult.data) return { data: v2ReplayResult.data, error: null };
            if (v2ReplayResult.failed) {
                return {
                    data: null,
                    error: `历史表格数据回放失败（已自动尝试全部兼容读取层仍失败），已中止填表以避免写出冲突增量。请在数据管理中导出原始数据后执行 V2 恢复：${v2ReplayResult.failed}`,
                };
            }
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
    lastAiResponse?: string;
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
    const isStopped = () => effectiveAbortController.signal.aborted || (options.respectGlobalStop !== false && isTableFillStopRequested_ACU());
    const maxRetries = options.maxRetriesOverride || settings_ACU.tableMaxRetries || 3;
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
    const retryHistory: TableFillRetryTurn_ACU[] = [...(feedback?.retryHistory || [])];
    const previousError = feedback?.lastUnifiedError || (isSqliteMode() ? feedback?.lastSqlError : null);
    if (previousError) {
        retryHistory.push({ response: feedback?.lastAiResponse || '', error: sanitizeRetryFeedback_ACU(previousError) });
    }
    let lastAiResponse = '';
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
            try {
                aiResponse = await callCustomOpenAI_ACU(dynamicContent, effectiveAbortController, {
                    ...(job.requestOptions || {}),
                    tableData: job.baseSnapshot,
                    targetSheetKeys: job.targetSheetKeys,
                    tableFillRetryHistory: [...retryHistory],
                    onTableFillResponse: (response: string) => { lastAiResponse = response; },
                });
                if (!lastAiResponse) lastAiResponse = aiResponse || '';
                aiWaitSpan.end({ success: true });
            } catch (error) {
                aiWaitSpan.end({ success: false });
                throw error;
            }
            if (isStopped()) {
                diagnoseResponse('user_aborted', attempt);
                return { job, success: false, attempt, aborted: true };
            }

            const minReplyLength = settings_ACU.tableFillMinResponseLength || 0;
            if (aiResponse && minReplyLength > 0 && aiResponse.length < minReplyLength) {
                diagnoseResponse('response_below_threshold', attempt);
                throw new ModelOutputRetryError_ACU(`AI回复过短 (${aiResponse.length} 字符)，低于阈值 (${minReplyLength} 字符)`);
            }
            const tableEditText = extractCompleteTableEditBlock_ACU(aiResponse || '', settings_ACU.tableEditLastPairOnly !== false);
            if (tableEditText === null) {
                diagnoseResponse('table_edit_block_missing', attempt);
                throw new ModelOutputRetryError_ACU('AI响应中未找到完整有效的 <tableEdit> 标签');
            }
            if (isSqliteMode() && tableEditText && isSqlContent(tableEditText)) {
                try {
                    assertNoHiddenPhysicalColumnMutations_ACU(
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
    return responses.filter(response => !isGroupFillSqlResponse_ACU(response));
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

    const allResponsesAreRuntimeSql = isSqliteMode()
        && sortedResponses.length > 0
        && sortedResponses.every(isGroupFillSqlResponse_ACU);

    if (hasSqlResponse && !allResponsesAreRuntimeSql) {
        return {
            success: false,
            modifiedKeys: [],
            error: 'SQLite 严格模式下 SQL 填表禁止退化为快照写入；请使用 live SQLite runtime 提交或重试本组。',
            errorCategory: 'model',
        };
    }

    if (allResponsesAreRuntimeSql) {
        const operations: TableMutationOperationV2_ACU[] = [];
        const sqlTexts: string[] = [];
        const sqlResponses: typeof sortedResponses = [];
        const sqlScope = capturedTemplateScope;
        const sqlScopedKeys = (keys: readonly string[]) => filterSheetKeysByTemplateScope_ACU(keys, sqlScope);

        for (const response of sortedResponses) {
            const scopedTargets = sqlScopedKeys(response.job.targetSheetKeys || []);
            if ((response.job.targetSheetKeys || []).length > 0 && scopedTargets.length === 0) {
                logDebug_ACU(`[TemplateScope] ${formatResponseGroupReference_ACU(response)} 的目标表不在模板范围内，已屏蔽其 SQL。`);
                continue;
            }
            let reboundStatements: string[];
            try {
                const activeSheetKeySet = capturedSqlApplyScope?.activeSheetKeys
                    ? new Set(capturedSqlApplyScope.activeSheetKeys)
                    : undefined;
                const rebindTargetData = (capturedSqlApplyScope?.runtimeData
                    ? capturedSqlApplyScope.runtimeData
                    : baseSnapshot) as any;
                reboundStatements = rebindSqlMutationIdentifiers_ACU(
                    normalizeSqlStatementsForRuntimeLog_ACU(response.tableEditText || ''),
                    rebindTargetData,
                    capturedSqlApplyScope?.templateData,
                    { requireKnownTables: true, targetSheetKeys: activeSheetKeySet, requireKnownInsertColumns: true },
                );
                assertNoHiddenPhysicalColumnMutations_ACU(reboundStatements, capturedSqlApplyScope?.runtimeData ? capturedSqlApplyScope.runtimeData as any : baseSnapshot);
            } catch (error: any) {
                const isAliasAmbiguous = error?.code === 'SQL_ALIAS_AMBIGUOUS_ACU';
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
            logDebug_ACU('[TemplateScope] 本次 SQL 填表的目标表全部在模板范围外，已跳过提交。');
            return { success: true, modifiedKeys: [], tableData: baseSnapshot as any };
        }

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
            const provider = await ensureStorageProviderReady_ACU();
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
                const rawErrorMessage = error?.message || String(error);
                const isInfrastructureError = error instanceof SqlRuntimeSnapshotError_ACU
                    || error instanceof SqlRuntimeSchemaInvalidError_ACU
                    || error instanceof SqlRuntimeSchemaStaleError_ACU;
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

            const runtimeData = { ...parseResult.tableData } as Record<string, any>;
            operations.length = 0;
            const parsedModifiedKeys: string[] = Array.isArray(parseResult.modifiedKeys)
                ? parseResult.modifiedKeys.filter((key: unknown): key is string => typeof key === 'string')
                : [];
            const modifiedKeys: string[] = Array.from(new Set<string>(parsedModifiedKeys)).sort();
            const isFirstTimeInit = await checkIfFirstTimeInit_ACU();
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
            const renumberedSheetKeys = applyAutoNumberingWithinScope_ACU(runtimeData, keysToSave);
            const numberingFailure = syncAutoNumberedColumns_ACU(provider, parseResult.tableData, runtimeData, renumberedSheetKeys);
            if (numberingFailure) return numberingFailure;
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
                for (let index = 0; index < sqlResponses.length; index += 1) {
                    const response = sqlResponses[index];
                    const operationBuild = buildSqlSheetBatchOperationsFromText_ACU(sqlTexts[index] || '', runtimeData, scopedKeys(response.job.targetSheetKeys || []));
                    if (operationBuild.success === false) {
                        return {
                            success: false,
                            error: `统一提交失败：${formatResponseGroupReference_ACU(response)} ${sanitizeRetryFeedback_ACU(operationBuild.error)}`,
                            errorCategory: 'model' as const,
                            runtimeMutated: true,
                        };
                    }
                    operations.push(...operationBuild.operations);
                }
                operations.splice(0, operations.length, ...stabilizeNondeterministicSqlOperations_ACU(operations, runtimeData));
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
            _set_currentJsonTableData_ACU(JSON.parse(JSON.stringify(baseSnapshot || {})) as any);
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
            const scopedOperations = operations.filter(operation => {
                const sheetKey = (operation as any)?.sheetKey;
                if (typeof sheetKey !== 'string' || !sheetKey.startsWith('sheet_')) return true;
                return scopedKeys([sheetKey]).length > 0;
            });
            effectiveOperations = [...scopedOperations, ...buildSheetReplaceOperationsFromData_ACU(workingTableData, keysToSave, 'system')];
        } else {
            logDebug_ACU(
                `[V2 Fill] 目标楼层 #${options.saveTargetIndex} 前无承载目标表的 full checkpoint，`
                + `本次以初始 checkpoint 形式提交快照（tracked=${keysToTrack.join(',') || '无'}）。`,
            );
        }
        const revisionWriteSet = modifiedKeys.map(sheetKey => ({ kind: 'sheet' as const, sheetKey }));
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
        manualCatchUpRun?: boolean;
        manualCatchUpRunId?: string;
        skipWriteTargetAdmission?: boolean;
        commitMode?: 'persist_v2' | 'stage_only';
        stagingSession?: TableFillStagingSession_ACU;
        performanceRunId?: string;
        performanceParentSpanId?: string;
    } = {}
): Promise<{ success: boolean; failedGroups: string[]; error?: string; aborted?: boolean; committedBucketCount: number; committedDataBucketCount: number; diagnosticCode?: ManualUpdateResult['diagnosticCode']; postCommitWarnings?: TableUpdatePostCommitWarning_ACU[] }> {
    if (!Array.isArray(groups) || groups.length === 0) {
        return { success: true, failedGroups: [], committedBucketCount: 0, committedDataBucketCount: 0 };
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
    if (options.commitMode !== 'stage_only') {
        await flushRuntimeOnlyChangesBeforeFill_ACU('processGroupedRuntimeChunk');
    }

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
    const isStopped = () => options.abortController?.signal.aborted === true || (options.respectGlobalStop !== false && isTableFillStopRequested_ACU());
    let committedBucketCount = 0;
    const postCommitWarnings: TableUpdatePostCommitWarning_ACU[] = [];
    let committedDataBucketCount = 0;
    let aborted = false;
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
        const previousResponses = new Map<string, GroupFillResponse_ACU>();
        let bucketSucceeded = false;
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
                    liveRuntimeAuthoritative: options.commitMode !== 'stage_only',
                }, replayEvidence);
            if (!baseResult.data) {
                bucket.plannedJobs.forEach(job => failedGroups.add(job.group.key));
                firstError = firstError || baseResult.error || '无法构建合并基底，操作已终止。';
                break;
            }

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

            const bucketReadContext = createLorebookReadContext_ACU({
                source: 'form_fill_bucket',
                isActive: () => !isStopped(),
                isAborted: () => isStopped(),
            });
            const disposeBucketReadContext = () => {
                try { bucketReadContext.dispose(); } catch {  }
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
                    responses = jobs
                        .map(job => responseByGroupKey.get(job.groupKey))
                        .filter((response): response is GroupFillResponse_ACU => Boolean(response));
                    nonSqlResponses = getMixedSqliteNonSqlResponses_ACU(responses);
                    formatError = nonSqlResponses.length > 0 ? buildMixedSqliteFormatError_ACU(nonSqlResponses) : '';
                }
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
                targetGuard: options.isImportMode === true ? undefined : executionScope.targetGuard,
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
export async function executeAutoFillStagingGroups_ACU(
    groups: GroupedRuntimeUpdateGroup_ACU[],
    mode: string,
    options: {
        abortController?: AbortController;
        onProgress?: (event: CardUpdateProgressEvent) => void;
        respectGlobalStop?: boolean;
        performanceRunId?: string;
        performanceParentSpanId?: string;
        boundary?: {
            fullCheckpointIndices: number[];
            requiresBoundaryStaging: boolean;
        };
    } = {},
): Promise<{ success: boolean; failedGroups: string[]; error?: string; aborted?: boolean; committedBucketCount: number; postCommitWarnings?: TableUpdatePostCommitWarning_ACU[] }> {
    const boundary = options.boundary;
    const originalFullIndex = boundary?.fullCheckpointIndices?.length === 1 ? boundary.fullCheckpointIndices[0] : null;
    const normalizedGroups = Array.isArray(groups) ? groups : [];

    if (originalFullIndex === null || normalizedGroups.length === 0) {
        return processGroupedRuntimeChunk_ACU(normalizedGroups, mode, {
            abortController: options.abortController,
            onProgress: options.onProgress,
            respectGlobalStop: options.respectGlobalStop,
            performanceRunId: options.performanceRunId,
            performanceParentSpanId: options.performanceParentSpanId,
        });
    }

    const failedGroups = new Set<string>();
    let firstError: string | undefined;
    let committedBucketCount = 0;
    const postCommitWarnings: TableUpdatePostCommitWarning_ACU[] = [];
    let boundaryCommitted = false;
    let stagingRun: TableFillStagingRunContext_ACU | null = null;
    let stagingSession: TableFillStagingSession_ACU | null = null;
    let boundaryPlan: TableFillBoundaryStagingPlan_ACU | null = null;

    const isolationKey = getCurrentIsolationKey_ACU();
    const chatKey = currentChatFileIdentifier_ACU;
    const allPendingIndices = [...new Set(normalizedGroups.flatMap(group => group.indices || []))].sort((a, b) => a - b);
    const targetSheetKeys = [...new Set(normalizedGroups.flatMap(group => group.sheetKeys || []))].sort();
    const templateFingerprint = getTableDataFingerprint_ACU(parseTableTemplateJson_ACU({ stripSeedRows: true }) || {});
    try {
        boundaryPlan = planTableFillBoundaryStaging_ACU({
            runKind: 'auto_fill',
            runId: options.performanceRunId || `auto-fill-${Date.now()}`,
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
        return processGroupedRuntimeChunk_ACU(normalizedGroups, mode, {
            abortController: options.abortController,
            onProgress: options.onProgress,
            respectGlobalStop: options.respectGlobalStop,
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

    const failFastAfterSegmentError = async (error: string) => {
        await stagingSession?.discard();
        stagingSession = null;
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
            await stagingSession?.discard();
            return { ok: true };
        }
        const fullIndex = boundaryPlan.scope.originalFullIndex;
        if (fullIndex === null) {
            boundaryCommitted = true;
            await stagingSession?.discard();
            return { ok: true };
        }
        const settleResult = await settleStagedBoundaryAndPublish_ACU(stagingRun, fullIndex, stagingSession);
        if (!settleResult.ok) return settleResult;
        boundaryCommitted = true;
        stagingSession = null;
        return { ok: true };
    };

    const schemaBoundaries = collectV2SchemaBoundaryIndices_ACU(getChatArray_ACU(), getCurrentIsolationKey_ACU());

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
            if (options.abortController?.signal.aborted) return abortedResult();
            const preGroups: GroupedRuntimeUpdateGroup_ACU[] = [{
                ...group,
                indices: [...preSegment.indices],
                mergeBaseMaxMessageIndex: preSegment.mergeBaseMaxMessageIndex,
            }];
            const preResult = await processGroupedRuntimeChunk_ACU(preGroups, mode, {
                abortController: options.abortController,
                respectGlobalStop: options.respectGlobalStop,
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

    const firstGroupWithPost = plannedGroups.find(planned => planned.postSegments.length > 0);
    if (firstGroupWithPost) {
        if (options.abortController?.signal.aborted) return abortedResult();
        const settleResult = await settleStagingBoundary();
        if (!settleResult.ok) {
            failedGroups.add(firstGroupWithPost.group.key);
            firstError = firstError || `跨根 staging 汇合失败：${(settleResult as { ok: false; error: string }).error}`;
            return failFastAfterSegmentError(firstError);
        }
    }

    for (const { group, postSegments } of plannedGroups) {
        for (const postSegment of postSegments) {
            if (options.abortController?.signal.aborted) return abortedResult();
            const postGroups: GroupedRuntimeUpdateGroup_ACU[] = [{
                ...group,
                indices: [...postSegment.indices],
                mergeBaseMaxMessageIndex: postSegment.mergeBaseMaxMessageIndex,
            }];
            const postResult = await processGroupedRuntimeChunk_ACU(postGroups, mode, {
                abortController: options.abortController,
                respectGlobalStop: options.respectGlobalStop,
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

    if (!boundaryCommitted && stagingRun && stagingRun.overlay.stagedBucketCount > 0) {
        const settleResult = await settleStagingBoundary();
        if (!settleResult.ok) {
            normalizedGroups.forEach(g => failedGroups.add(g.key));
            firstError = firstError || `跨根 staging 收尾汇合失败：${(settleResult as { ok: false; error: string }).error}`;
        }
    }
    await stagingSession?.discard();

    return failedGroups.size > 0
        ? { success: false, failedGroups: [...failedGroups], error: firstError || '跨根 staging 执行失败。', committedBucketCount, ...(postCommitWarnings.length ? { postCommitWarnings } : {}) }
        : { success: true, failedGroups: [], committedBucketCount, ...(postCommitWarnings.length ? { postCommitWarnings } : {}) };
}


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
        skipWriteTargetAdmission?: boolean;
    },
): Promise<CardUpdateResult> {
    if (typeof progressContext === 'function' && !onProgress) {
        onProgress = progressContext as unknown as (event: CardUpdateProgressEvent) => void;
        progressContext = null;
    }
    if (progressContext && typeof progressContext !== 'object') {
        progressContext = null;
    }
    const effectiveAbortController = abortController || new AbortController();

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
        if (writeTargetAdmission.allow === false) {
            if (!isImportMode && !admissionContext?.skipWriteTargetAdmission) {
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
        const retryHistory: TableFillRetryTurn_ACU[] = [];
        let lastAiResponse = '';

        for (let attempt = 1; attempt <= maxRetries; attempt++) {
            lastAiResponse = '';
            const attemptReadContext = createLorebookReadContext_ACU({ source: 'form_fill_legacy', isActive: () => !effectiveAbortController?.signal.aborted, isAborted: () => effectiveAbortController?.signal.aborted === true });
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

                if (collectResult.aborted) {
                    return { success: false, modifiedKeys: [], aborted: true, ...(collectResult.error ? { error: collectResult.error } : {}) };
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
                            const zeroOpRejection = parseResult
                                && typeof parseResult.appliedEdits === 'number' && parseResult.appliedEdits === 0
                                && typeof parseResult.failedEdits === 'number' && parseResult.failedEdits === 0;
                            if (zeroOpRejection) {
                                return { success: false, error: sanitizeRetryFeedback_ACU(`零操作提交：${parseResult?.error || '全部指令均未应用且未失败'}`), errorCategory: 'precondition' as const };
                            }
                            return { success: false, error: sanitizeRetryFeedback_ACU(parseResult?.error || '解析或应用AI更新时出错'), errorCategory: 'model' as const };
                        }

                        const runtimeSqlText = parseResult.materializedSqlTexts[0] || '';
                        const runtimeData = JSON.parse(JSON.stringify(parseResult.tableData)) as Record<string, any>;
                        const operationBuild = buildSqlSheetBatchOperationsFromText_ACU(runtimeSqlText, runtimeData, targetSheetKeys);
                        if (operationBuild.success === false) {
                            return { success: false, error: sanitizeRetryFeedback_ACU(operationBuild.error), errorCategory: 'model' as const, runtimeMutated: true };
                        }
                        const operations = stabilizeNondeterministicSqlOperations_ACU(operationBuild.operations, runtimeData);

                        if (isImportMode) {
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
                    const parseResult: any = parseAndApplyTableEditsToData_ACU(aiResponse, workingTableData, updateMode);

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

                if (error?.name === 'AbortError' || String(error?.message || '').toLowerCase().includes('aborted') || isTableFillStopRequested_ACU()) {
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
                    await abortableDelay(waitTime, effectiveAbortController.signal);
                    if (effectiveAbortController.signal.aborted || isTableFillStopRequested_ACU()) {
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

    const { targetSheetKeys, batchSize: specificBatchSize, requestOptions } = options;
    const schedulingIdentitySnapshot = cloneTableDataSnapshot_ACU(currentJsonTableData_ACU);

    const migration = await ensureLegacyStorageMigratedBeforeWrite_ACU('processUpdatesBatch');
    if (!migration.success) {
        return { success: false, error: migration.error || '旧存储迁移失败，已阻止本次填表。' };
    }
    if (migration.migrated) {
        await reloadStorageProvider();
    }
    await flushRuntimeOnlyChangesBeforeFill_ACU('processUpdatesBatch');

    const ownsAutoUpdatingFlag = !isAutoUpdatingCard_ACU;
    if (ownsAutoUpdatingFlag) {
        _set_wasStoppedByUser_ACU(false);
        _set_isAutoUpdatingCard_ACU(true);
    }

    const postCommitWarnings: TableUpdatePostCommitWarning_ACU[] = [];
    beginChatSaveCoalescing_ACU();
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
        const isSilentMode = false;

        for (let i = 0; i < batches.length; i++) {
            const batchIndices = batches[i];
            const batchNumber = i + 1;
            if (isTableFillStopRequested_ACU()) {
                return { success: false, failedBatch: batchNumber, error: '填表任务已由用户终止。' };
            }
            const firstMessageIndexOfBatch = batchIndices[0];
            const lastMessageIndexOfBatch = batchIndices[batchIndices.length - 1];
            const finalSaveTargetIndex = lastMessageIndexOfBatch;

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
            if (!fillRunTargetsStillInPlace_ACU(lastMessageIndexOfBatch)) {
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

            const loadResult = loadBatchBaseData_ACU(chatHistory, firstMessageIndexOfBatch, batchIsolationKey, batchSheetKeys, mergedBatchData);
            _set_currentJsonTableData_ACU(mergedBatchData);
            logDebug_ACU(`[Batch ${batchNumber}] Loaded ${loadResult.foundCount}/${loadResult.totalCount} tables from history before index ${firstMessageIndexOfBatch}. Missing tables will use template structure (header-only).`);

            let sliceStartIndex = firstMessageIndexOfBatch;
            if (sliceStartIndex > 0 && chatHistory[sliceStartIndex - 1]?.is_user) {
                sliceStartIndex--;
                logDebug_ACU(`[Batch ${batchNumber}] Adjusted slice start to ${sliceStartIndex} to include preceding user message.`);
            }
            const messagesForContext = chatHistory.slice(sliceStartIndex, lastMessageIndexOfBatch + 1);

            const lastAiMessageInBatch = chatHistory[lastMessageIndexOfBatch];
            const lastAiMessageContent = lastAiMessageInBatch?.mes || lastAiMessageInBatch?.message || '';
            const lastAiMessageLength = lastAiMessageContent.length;
            const minReplyLength = settings_ACU.autoUpdateTokenThreshold || 0;

            if (isAutoUpdateMode && lastAiMessageLength < minReplyLength) {
                logDebug_ACU(`[Auto] Batch ${batchNumber}/${batches.length} skipped: Last AI reply length (${lastAiMessageLength}) is below threshold (${minReplyLength}).`);
                continue;
            }

            const updateMode = resolveUpdateMode_ACU(mode);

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

        return { success: true, ...(postCommitWarnings.length ? { postCommitWarnings } : {}) };
    } finally {
        await endChatSaveCoalescing_ACU();
        if (ownsAutoUpdatingFlag) {
            _set_isAutoUpdatingCard_ACU(false);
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

export async function prepareManualCatchUpPlan_ACU(targetKeys: string[]): Promise<ManualCatchUpPlanningResult_ACU> {
    if (!Array.isArray(targetKeys) || targetKeys.length === 0) {
        return { success: false, error: '未选择需要追平的表格。' };
    }

    await loadAllChatMessages_ACU();
    const chat = getChatArray_ACU();
    if (!Array.isArray(chat) || chat.length === 0) {
        return { success: false, error: '聊天记录为空，无法执行追平。' };
    }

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
            batchSize: resolveManualUpdateBatchSize_ACU(),
            requestOptions: preset ? { tableApiPreset: preset } : null,
            updateMode: 'manual_independent',
            executionKind: isSqliteMode() ? 'sql' as const : 'standard' as const,
        };
    }));

    return { success: true, plan };
}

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
        executionSnapshot?: {
            sheetKeys: string[];
            chatIdentity?: string;
            isolationKey?: string;
        };
    } = {},
): Promise<ManualUpdateResult> {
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

    const runId = createManualCatchUpRunId_ACU();
    const catchUpChatKey = String(currentChatFileIdentifier_ACU || 'current-chat');
    const catchUpIsolationKey = getCurrentIsolationKey_ACU();
    let boundaryPlan: TableFillBoundaryStagingPlan_ACU | null = null;
    let stagingRun: TableFillStagingRunContext_ACU | null = null;
    let stagingSession: TableFillStagingSession_ACU | null = null;
    let boundaryCommitted = false;

    const preflightTargetIndex = plan.waves[0]?.messageIndices[0] ?? plan.targetMessageIndex;
    if (preflightTargetIndex !== null && preflightTargetIndex !== undefined) {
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
            const isolationKey = getCurrentIsolationKey_ACU();
            const liveChat = getChatArray_ACU();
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
        try {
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
    const settleStagingBoundary = async (): Promise<{ ok: true } | { ok: false; error: string; diagnosticCode?: ManualUpdateResult['diagnosticCode'] }> => {
        if (!boundaryPlan || boundaryCommitted) return { ok: true };
        if (!stagingRun || stagingRun.overlay.stagedBucketCount === 0) {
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
    _set_isAutoUpdatingCard_ACU(true);

    const schemaBoundaries = collectV2SchemaBoundaryIndices_ACU(getChatArray_ACU(), getCurrentIsolationKey_ACU());

    beginChatSaveCoalescing_ACU();
    try {
        for (let waveIndex = 0; waveIndex < plan.waves.length; waveIndex += 1) {
            activeWaveIndex = waveIndex;
            if (options.abortController?.signal.aborted) {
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
                if (options.abortController?.signal.aborted) {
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
        _set_isAutoUpdatingCard_ACU(false);
    }
}

async function ensureManualRefillAnchorHealth_ACU(
    liveChat: any[],
    isolationKey: string,
    options: { checkZeroRoot: boolean },
): Promise<{ blockedError: string | null; healed: boolean }> {
    const healthViolation = (chat: any[]): string | null => {
        const multiRoot = assertSingleActiveFullCheckpointV2_ACU(chat, isolationKey, 'orchestrateManualUpdate:anchor_preflight');
        if (multiRoot) return multiRoot;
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
    let refillRollbackHandle: ManualRefillRangeRollbackHandle_ACU | null = null;
    let deferredRefillVectorManifests: any[] = [];
    let deferredRefillVectorCleanupFlushed = false;
    let manualRefillSummarySourceTableKeys: string[] = [];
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
            logWarn_ACU('[Manual Refill] 推迟的外置向量文件清理失败:', error);
        }
    };
    const rollbackRefillCleanupOnZeroCommit = async (): Promise<{ rolledBackCleanup: boolean; rollbackNote: string }> => {
        if (!refillCleanupStarted || !refillRollbackHandle || committedBucketCount > 0) {
            return { rolledBackCleanup: false, rollbackNote: '' };
        }
        const handle = refillRollbackHandle;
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
    const failManualRefillSession = async (failureError: string): Promise<ManualUpdateResult> => {
        const { rolledBackCleanup, rollbackNote } = await rollbackRefillCleanupOnZeroCommit();
        try {
            await loadAllChatMessages_ACU();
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
    const settleStagingBoundary = async (): Promise<{ ok: true } | { ok: false; error: string; diagnosticCode?: string }> => {
        if (!boundaryPlan || boundaryCommitted) return { ok: true };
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

    beginChatSaveCoalescing_ACU();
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
        const previousSession = manualRefillEnabled ? readManualRefillSession_ACU(liveChat, refillChatKey, refillIsolationKey) : null;
        const resumedSession = options.resumeRunId && previousSession?.runId === options.resumeRunId
            && !previousSession.complete ? previousSession : null;
        if (options.resumeRunId && !resumedSession) {
            return { success: false, error: '原重填进度已变化或已经完成，请重新打开手动填表面板。' };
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

        const preflightIsolationKey = getCurrentIsolationKey_ACU();
        const anchorHealth = await ensureManualRefillAnchorHealth_ACU(liveChat, preflightIsolationKey, {
            checkZeroRoot: options.clearBeforeUpdate !== true,
        });
        if (anchorHealth.blockedError) {
            return { success: false, error: anchorHealth.blockedError };
        }
        if (anchorHealth.healed) {
            await refreshData();
            if (!currentJsonTableData_ACU) {
                return { success: false, error: '锚点自动收敛后数据库未能重新加载。' };
            }
        }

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
            const refillAdmission = assertWriteTargetNotBeforeReplayRoot_ACU({
                chat: liveChat,
                isolationKey: currentIsolationKey,
                targetMessageIndex: refillTargetIndex,
            });
            if (!refillAdmission.allow) {
                logDebug_ACU(`[手动重填准入] 阻断：${refillAdmission.reason}（refillTarget=${refillTargetIndex}, isolationKey=[${currentIsolationKey || '无标签'}]）。`);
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
            let requiresBoundaryStaging = originalFullIndex >= 0 && contextScopeIndices.length > 0 && contextScopeIndices[0] < originalFullIndex;
            if (!resumedSession && requiresBoundaryStaging && contextScopeIndices.includes(originalFullIndex)) {
                // 原 checkpoint 在重填范围内：检查清理是否会删除它（checkpoint.data 的
                // sheet 键集合是否被 targetKeys 全量覆盖）。空 data 的 full 同样会被
                // purgeSheetKeysFromStorageFrameV2_ACU 整体删除，必须一并视为「将被清理」。
                const originalTag = readIsolatedTagData_ACU(liveChat[originalFullIndex], currentIsolationKey) as any;
                const originalCheckpointData = originalTag?.storageFrame?.checkpoint?.data;
                if (originalCheckpointData && typeof originalCheckpointData === 'object' && !Array.isArray(originalCheckpointData)) {
                    const checkpointSheetKeys = Object.keys(originalCheckpointData).filter(key => key.startsWith('sheet_'));
                    const targetKeySet = new Set(targetKeys);
                    const fullyCoversCheckpoint = checkpointSheetKeys.every(key => targetKeySet.has(key));
                    if (fullyCoversCheckpoint) {
                        logDebug_ACU(`[Manual Refill] 原 full checkpoint 位于重填范围内（#${originalFullIndex}）且目标表覆盖其全部数据表，清理将删除该 checkpoint；已禁用跨根 staging，改用清理后临时根前置。`);
                        requiresBoundaryStaging = false;
                    }
                }
            }
            if (requiresBoundaryStaging) {
                const templateFingerprint = getTableDataFingerprint_ACU(parseTableTemplateJson_ACU({ stripSeedRows: true }) || {});
                boundaryPlan = planTableFillBoundaryStaging_ACU({
                    runKind: 'manual_refill',
                    runId: `manual-refill-${Date.now()}`,
                    chatKey: currentChatFileIdentifier_ACU,
                    isolationKey: currentIsolationKey,
                    targetSheetKeys: targetKeys,
                    templateFingerprint,
                    messageIndices: contextScopeIndices,
                    fullCheckpointIndices: [originalFullIndex],
                });
                logDebug_ACU(`[Manual Refill] 跨根 staging 已规划：originalFull=${originalFullIndex}, 范围 [${contextScopeIndices[0]}..${contextScopeIndices[contextScopeIndices.length - 1]}]，边界前 bucket 仅写入 staging；原 full 根指纹将在清理后冻结。`);
            }

            if (isSqliteMode()) {
                try {
                    await ensureStorageProviderReady_ACU();
                } catch (error: any) {
                    return { success: false, error: `SQLite 运行时未就绪，已阻止重填：${error?.message || String(error)}` };
                }
            }

            if (options.executionSnapshot !== undefined) {
                if (!executionSnapshotContextStillMatches_ACU(options.executionSnapshot)) {
                    return { success: false, error: '聊天已切换，已取消本次手动填表，请重新确认目标。' };
                }
                if (!runtimeSheetKeysMatchSnapshot_ACU(manualUpdateSnapshotKeys)) {
                    logWarn_ACU('[Manual Refill] runtime 在清理前一刻变化，已阻止破坏性重填（快照未匹配）。');
                    return { success: false, error: '表格运行时在确认期间发生变化，已取消本次手动填表，请确认后重试。' };
                }
            }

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

            if (manualRefillEnabled && frozenManualRefillTemplateData) {
                const rootEstablish = await establishManualRefillTemplateRoot_ACU({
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
                return await failManualRefillSession(failureError);
            }

            try {
                await publishManualRefillSummaryVectors_ACU(summaryVectorRemovalSnapshot);
            } catch (error: any) {
                logError_ACU('[Manual Refill] 清理后发布交火索引失败:', error);
                return await failManualRefillSession(error?.message || '手动重填清理后发布交火索引失败。');
            }

            // 跨根 staging 的 run 上下文在本任务全部前置改写（清理、模板临时根、reload）
            // 之后建立：此时冻结的原 full 根指纹才等于边界汇合时 live frame 应有的指纹，
            // 后续任何不匹配都只能来自外部改写。清理后原 full 根若已消失或位移，
            // 边界汇合必然失败，必须在任何 AI 调用前 fail-closed（清理已发生，按已提交事实对齐运行时）。
            if (resumedSession?.boundarySaved) boundaryCommitted = true;
            if (boundaryPlan && !boundaryCommitted) {
                const liveChatAfterCleanup = getChatArray_ACU();
                const fullIndexAfterCleanup = getLatestV2FullCheckpointMessageIndex_ACU(liveChatAfterCleanup, currentIsolationKey);
                if (fullIndexAfterCleanup !== originalFullIndex) {
                    logError_ACU(`[Manual Refill] 清理后原 full checkpoint 位置变化：清理前 #${originalFullIndex}，清理后 #${fullIndexAfterCleanup}；跨根 staging 失去汇合目标。`);
                    return await failManualRefillSession(`手动重填清理后原 full checkpoint 位置发生变化（清理前 #${originalFullIndex}，清理后 #${fullIndexAfterCleanup}），无法建立跨根 staging 汇合目标；已在 AI 调用前停止。本次未写入任何数据时会自动回滚清理，请检查该聊天的 checkpoint 布局后重试。`);
                }
                const fingerprintAfterCleanup = readOriginalFullFrameFingerprint_ACU(liveChatAfterCleanup, currentIsolationKey, originalFullIndex);
                if (!fingerprintAfterCleanup) {
                    logError_ACU(`[Manual Refill] 清理后原 full checkpoint #${originalFullIndex} 不再是正式 full 根，无法读取指纹。`);
                    return await failManualRefillSession(`手动重填清理后原 full checkpoint（#${originalFullIndex}）已不存在或不再是正式 full 根，无法建立跨根 staging；已在 AI 调用前停止。本次未写入任何数据时会自动回滚清理，请检查该聊天的 checkpoint 布局后重试。`);
                }
                stagingRun = createTableFillStagingRunContext_ACU({
                    runId: boundaryPlan.scope.runId,
                    chatKey: boundaryPlan.scope.chatKey,
                    isolationKey: boundaryPlan.scope.isolationKey,
                    targetSheetKeys: boundaryPlan.scope.targetSheetKeys,
                    originalFullIndex: boundaryPlan.scope.originalFullIndex,
                    originalFullFingerprint: fingerprintAfterCleanup,
                    templateFingerprint: boundaryPlan.scope.templateFingerprint,
                });
                stagingSession = createTableFillStagingSession_ACU(stagingRun);
                logDebug_ACU(`[Manual Refill] 跨根 staging 已启用：originalFull=${originalFullIndex}，原 full 根指纹已在清理后冻结（${fingerprintAfterCleanup}）。`);
            }

        }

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

        _set_isAutoUpdatingCard_ACU(true);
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
                    if (isTableFillStopRequested_ACU()) return await failManualRefillSession('手动重填已终止。');
                    const result = await processGroupedRuntimeChunk_ACU([{
                        ...group, key, indices: [...segment.indices], mergeBaseMaxMessageIndex: segment.mergeBaseMaxMessageIndex,
                    }], 'manual_independent', {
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
            if (isTableFillStopRequested_ACU()) break;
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
                        onProgress: options.onProgress,
                        skipWriteTargetAdmission: manualRefillEnabled,
                        ...(refillSession ? durableRefillProgress : {}),
                        // 范围内旧增量已在预清理中删除，提交时无需再做增量替换。
                        replaceExistingIncremental: false,
                    });
                    committedBucketCount += chunkResult.committedBucketCount;
                    committedDataBucketCount += chunkResult.committedDataBucketCount;
                    postCommitWarnings.push(...(chunkResult.postCommitWarnings || []));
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

        if (manualRefillEnabled && boundaryPlan && stagingRun && !boundaryCommitted) {
            const settleResult = await settleStagingBoundary();
            if (!settleResult.ok) {
                logError_ACU(`[Manual Refill] 跨根 staging 收尾汇合失败: ${(settleResult as { ok: false; error: string }).error}`);
                failedGroups.push({ key: 'manual_refill_staging_settle', error: `跨根 staging 汇合失败：${(settleResult as { ok: false; error: string }).error}` });
            } else {
                logDebug_ACU(`[Manual Refill] 跨根 staging 收尾${boundaryCommitted ? '汇合' : '丢弃'}完成：originalFull=${boundaryPlan.scope.originalFullIndex}。`);
            }
        }

        _set_isAutoUpdatingCard_ACU(false);

        if (failedGroups.length > 0) {
            const firstFailure = failedGroups[0];
            const failureError = firstFailure.error || '手动更新失败或被终止。';
            return await failManualRefillSession(failureError);
        }

        if (isTableFillStopRequested_ACU()) {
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
                        ...refillSession, complete: true, extraHint: undefined,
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

        const zeroCommitRollback = await rollbackRefillCleanupOnZeroCommit();
        if (zeroCommitRollback.rollbackNote && !zeroCommitRollback.rolledBackCleanup) {
            return { success: false, error: zeroCommitRollback.rollbackNote, committedBucketCount, committedDataBucketCount };
        }
        if (zeroCommitRollback.rolledBackCleanup) {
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
        return {
            success: true, checkpointWarning, committedBucketCount, committedDataBucketCount,
            ...(zeroCommitRollback.rolledBackCleanup ? { rolledBackCleanup: true } : {}),
            ...(postCommitWarnings.length ? { postCommitWarnings } : {}),
        };
    } catch (error: any) {
        if (!refillCleanupStarted) {
            throw error;
        }
        const failureError = error?.message || String(error || '手动更新执行异常。');
        logError_ACU('[Manual Update] 执行过程中发生未处理异常:', error);
        return await failManualRefillSession(failureError);
    } finally {
        try {
            await endChatSaveCoalescing_ACU();
        } finally {
            manualUpdateInFlight_ACU = false;
        }
        _set_manualExtraHint_ACU('');
        _set_isAutoUpdatingCard_ACU(false);
        await stagingSession?.discard();
    }
}
