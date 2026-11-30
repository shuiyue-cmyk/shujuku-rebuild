
export {
    getChatArray_ACU,
    getChatLength_ACU,
    getLastMessageIndex_ACU,
    saveChatToHost_ACU,
    saveChatToHostStrict_ACU,
    stopGeneration_ACU,
    deleteLastMessage_ACU,
    setChatMessages_ACU,
    emitMessageUpdated_ACU,
} from '../../data/gateways/chat-gateway';
export { purgeCurrentChatDatabaseState_ACU, type ChatDatabasePurgeResult_ACU } from './chat-database-purge';

import { captureChatPositions_ACU } from '../../shared/chat-positions';
import { getChatArray_ACU, saveChatToHost_ACU, saveChatToHostStrict_ACU, setChatMessages_ACU, emitMessageUpdated_ACU } from '../../data/gateways/chat-gateway';
import { logDebug_ACU, logError_ACU, logWarn_ACU, isSummaryOrOutlineTable_ACU } from '../../shared/utils';
import { collectMvuUpdateBlockRanges_ACU, stripMvuUpdateBlocks_ACU } from '../../shared/text-optimization';
import { getLastOptimizationBase_ACU, setLastOptimizationBase_ACU } from '../optimization/content-optimization';
import { settings_ACU, currentChatFileIdentifier_ACU, currentJsonTableData_ACU, getCurrentIsolationKey_ACU } from '../runtime/state-manager';
import { sanitizeSheetForStorage_ACU } from '../template/chat-scope';
import { collectSheetIdentityAliasesForPurge_ACU, ensureWritableIsolatedDataContainer_ACU, isEmptyV2StorageFrameShell_ACU, isLegacyMatchForIsolation_ACU, purgeSheetKeysFromMessageForIsolation_ACU, readIsolatedDataContainer_ACU, readIsolatedTagData_ACU, writeMessageIdentity_ACU } from '../../data/repositories/chat-message-data-repo';
import { MAX_CHECKPOINT_RISK_DETAILS_ACU } from '../../data/repositories/target-keys-diagnostics';
import { LEGACY_CHAT_TABLE_HEADER_GUIDE_FIELD_ACU } from '../../data/storage/chat-history';
import { peekChatScopedConfigContainer_ACU, peekChatSheetGuideContainer_ACU, setChatScopedConfigContainer_ACU, setChatSheetGuideContainer_ACU } from '../../data/storage/chat-history';
import { normalizeSummaryVectorIsolationKey_ACU } from '../../shared/summary-vector-index-scope';
import { runTableUpdateCommit_ACU } from '../table/table-update-commit';
import { findAppendedTailSinceCapture_ACU, isChatMessageWriteTargetCurrent_ACU, type ChatMessageWriteTarget_ACU } from './chat-message-write-target';
import { reloadStorageProvider } from '../table/table-storage-strategy';
import { isSqliteMode } from '../table/storage-mode';
import { cleanupUnreachableSummaryVectorIndexFiles_ACU, deleteSummaryVectorIndexExternal_ACU } from '../vector/summary-vector-index-storage-service';
import { assignSummaryVectorIndexStateToTagData_ACU, readSummaryVectorIndexStateFromTagData_ACU } from '../vector/summary-vector-index-state-service';
import type { IsolationConfig_ACU } from '../../data/models/chat-message-data';
import type { SummaryVectorIndexExternalFileRef_ACU, SummaryVectorIndexSafeGcScopeHint_ACU } from '../vector/summary-vector-index-types';
import { finalizeFoldedSummaryVectorMirrorFiles_ACU, foldSummaryVectorMirrorAtBoundary_ACU } from '../vector/summary-vector-mirror-fold';
import { runScopedRetentionGcAfterFlush_ACU } from '../vector/summary-vector-index-chat-deletion-gc';
import { isV2TagData_ACU, resolveTableStorageStrategy_ACU } from '../table/storage-strategy-resolver';
import { collectScheduleSummaryFromFramesV2_ACU, deriveSheetLifecycleFromFramesV2_ACU, loadTableStateFromFramesV2Detailed_ACU } from '../table/storage-frame-v2-replay';
import { assertSingleActiveFullCheckpointV2_ACU, frameHasSuffixReplayArtifact_ACU } from '../table/storage-frame-v2-persist';
import { runTableWriteTransaction_ACU } from '../table/table-write-transaction';
import { findLatestTransitionCheckpoint_ACU } from '../table/compat-transition-checkpoint';
import { hasActiveProvisionalBridgeAnywhere_ACU, recoverProvisionalBridgeSession_ACU } from '../table/manual-catch-up-provisional-bridge';
import { getManualRefillChatFingerprint_ACU, type ManualRefillSession_ACU } from '../table/manual-refill-session';
import type { TableMutationLogEntryV2_ACU, TableMutationOperationV2_ACU, TableSheetCheckpointV2_ACU, TableStorageFrameV2_ACU, TableV2RecoveryBackup_ACU } from '../table/storage-frame-v2-types';
import type { Sheet_ACU, TableDataObject_ACU } from '../../shared/models/table-data';
import { validateCanonicalCheckpoint_ACU } from '../../shared/canonical-checkpoint-validator';
import { buildCanonicalFullCheckpoint_ACU, buildCanonicalSheetCheckpoint_ACU } from '../table/canonical-checkpoint-builder';
import { getTableDataFingerprint_ACU } from '../table/table-data-upgrade-audit';
import { purgeCurrentChatDatabaseState_ACU, type ChatDatabasePurgeResult_ACU } from './chat-database-purge';
import { notifyMaterialCheckpointFloor_ACU, restoreMaterialCheckpointFields_ACU, snapshotMaterialCheckpointFields_ACU } from './material-checkpoint-sync';
import { isAiFloor_ACU, countAiFloors_ACU } from '../../shared/ai-floor';


export const RETAIN_RECENT_CHECKPOINT_BUFFER_LAYERS_ACU = 20;

interface RetainedCheckpointBoundary_ACU {
    shouldCompact: boolean;
    shouldRotateCheckpoint: boolean;
    aiMessageIndices: number[];
    dataMessageIndices: number[];
    effectiveRetainCount: number;
    bufferLayers: number;
    cutoffIndex: number;
    indicesToPurge: number[];
    retainedDataIndices: number[];
    retainedAiStartOrdinal?: number;
    retainedAiEndOrdinal?: number;
    bufferAiStartOrdinal?: number;
    bufferAiEndOrdinal?: number;
    checkpointBufferIndices: number[];
    retainedStartIndex?: number;
    retainedEndIndex?: number;
    checkpointBufferStartIndex?: number;
    checkpointBufferEndIndex?: number;
    anchorIndex?: number;
}

export interface BoundaryCheckpointEnsureResult_ACU {
    success: boolean;
    changed: boolean;
    failedIsolationKey?: string;
    skipped?: boolean;
    error?: string;
    anchorIndex?: number;
}

export interface BoundaryCheckpointEnsureOptions_ACU {
    reason?: 'purge' | 'manual_refill' | 'auto_update';
    save?: boolean;
}

export interface ManualRefillSheetBaselineReplaceOptions_ACU {
    isolationKey: string;
    targetMessageIndices: number[];
    targetSheetKeys: string[];
    targetMessageIndex?: number;
    baselineData: Record<string, any>;
}

export interface ManualRefillSheetSnapshotCommitOptions_ACU {
    isolationKey: string;
    chatKey?: string;
    targetMessageIndices: number[];
    targetSheetKeys: string[];
    snapshotData: Record<string, any>;
    manualRefillSession?: ManualRefillSession_ACU;
    /** 仅供已有正式根的调用方显式指定；缺根 fallback 不依赖它。 */
    targetMessageIndex?: number;
    templateData?: Record<string, any>;
}


export interface ManualRefillSheetBaselineReplaceResult_ACU {
    success: boolean;
    changed: boolean;
    clearedCount: number;
    checkpointCount: number;
    targetMessageIndex?: number;
    cleanupWarnings?: string[];
    error?: string;
}

export interface ManualRefillMessageFieldSnapshot_ACU {
    hadIsolatedData: boolean;
    originalIsolatedData: any;
    isolatedData: any;
    hadIdentity: boolean;
    originalIdentity: any;
    identity: any;
    originals: WeakMap<object, any>;
}

export interface ManualRefillRangeRollbackHandle_ACU {
    entries: Array<{ index: number; snapshot: ManualRefillMessageFieldSnapshot_ACU; fingerprint: string }>;
    sheetKeys: string[];
    chatKey: string;
}

function buildMessageIdentityFingerprint_ACU(msg: any): string {
    const stableId = String(msg?.send_date ?? msg?.extra?.gen_id ?? msg?.id ?? '').trim();
    const positionLikeId = !msg?.send_date && !msg?.extra?.gen_id && /^\d+$/.test(stableId);
    const hasSwipe = Number.isInteger(msg?.swipe_id);
    const contentFallback = stableId && hasSwipe && !positionLikeId ? '' : `|mes:${String(msg?.mes ?? '')}`;
    return `${stableId}|${hasSwipe ? String(msg.swipe_id) : ''}|${msg?.is_user ? 'user' : 'ai'}${contentFallback}`;
}

export interface ClearManualRefillSheetDataInRangeOptions_ACU {
    manualRefillSession?: ManualRefillSession_ACU;
    /** 发起重填时的聊天身份；不给则取进入清理时的当前聊天。 */
    chatKey?: string;
    onRollbackSnapshot?: (handle: ManualRefillRangeRollbackHandle_ACU) => void;
    deferExternalVectorCleanup?: (manifests: any[]) => void;
}

async function deleteVectorIndexManifestFromTagData_ACU(
    tagData: any,
    options: { deleteExternal?: boolean; onManifest?: (manifest: any) => void } = {},
): Promise<boolean> {
    if (!tagData || typeof tagData !== 'object') return false;
    const deleteExternal = options.deleteExternal !== false;
    const manifest = tagData.summaryVectorIndexManifest || tagData.summaryVectorIndexState?.manifest || null;
    if (manifest) {
        options.onManifest?.(manifest);
        if (deleteExternal) {
            await deleteSummaryVectorIndexExternal_ACU(manifest);
        }
    }
    const hadState = !!tagData.summaryVectorIndexState || !!tagData.summaryVectorIndexManifest;
    if (hadState) {
        assignSummaryVectorIndexStateToTagData_ACU(tagData, null);
    }
    return hadState || !!manifest;
}

async function cleanupVectorIndexManifestsAfterCommit_ACU(manifests: any[]): Promise<string[]> {
    const warnings: string[] = [];
    for (const manifest of manifests) {
        try {
            await deleteSummaryVectorIndexExternal_ACU(manifest);
        } catch (error: any) {
            const warning = `外置向量索引资源清理失败：${error?.message || String(error || '未知错误')}`;
            warnings.push(warning);
            logWarn_ACU(`[手动重填基底替换] ${warning}`, error);
        }
    }
    return warnings;
}

export async function clearAllAiTableDataForCheckpointRestore_ACU(
    isolationKey: string,
    isolationConfig: Readonly<IsolationConfig_ACU>,
): Promise<{
    clearedCount: number;
    vectorManifestsToDeleteAfterCommit: any[];
}> {
    const chat = getChatArray_ACU();
    if (!Array.isArray(chat) || chat.length === 0) {
        return { clearedCount: 0, vectorManifestsToDeleteAfterCommit: [] };
    }

    let clearedCount = 0;
    const vectorManifestsToDeleteAfterCommit: any[] = [];
    for (const msg of chat) {
        if (!msg || msg.is_user) continue;
        let changed = false;

        if (isLegacyMatchForIsolation_ACU(msg, isolationConfig)) {
            if (msg.TavernDB_ACU_Data) { delete msg.TavernDB_ACU_Data; changed = true; }
            if (msg.TavernDB_ACU_SummaryData) { delete msg.TavernDB_ACU_SummaryData; changed = true; }
            if (msg.TavernDB_ACU_IndependentData) { delete msg.TavernDB_ACU_IndependentData; changed = true; }
            if (msg.TavernDB_ACU_ModifiedKeys) { delete msg.TavernDB_ACU_ModifiedKeys; changed = true; }
            if (msg.TavernDB_ACU_UpdateGroupKeys) { delete msg.TavernDB_ACU_UpdateGroupKeys; changed = true; }
            if (msg.TavernDB_ACU_Identity !== undefined) { delete msg.TavernDB_ACU_Identity; changed = true; }
        }

        const isolatedData = msg.TavernDB_ACU_IsolatedData;
        if (isolatedData && typeof isolatedData === 'object' && !Array.isArray(isolatedData)
            && Object.prototype.hasOwnProperty.call(isolatedData, isolationKey)) {
            await deleteVectorIndexManifestFromTagData_ACU(isolatedData[isolationKey], {
                deleteExternal: false,
                onManifest: manifest => vectorManifestsToDeleteAfterCommit.push(manifest),
            });
            delete isolatedData[isolationKey];
            if (Object.keys(isolatedData).length === 0) delete msg.TavernDB_ACU_IsolatedData;
            changed = true;
        }

        if (changed) clearedCount += 1;
    }
    return { clearedCount, vectorManifestsToDeleteAfterCommit };
}

export async function cleanupCheckpointVectorIndexManifestsAfterCommit_ACU(manifests: any[]): Promise<string[]> {
    return cleanupVectorIndexManifestsAfterCommit_ACU(manifests);
}

function messageHasLocalLayerData_ACU(msg: any): boolean {
    if (!msg || typeof msg !== 'object') return false;
    return !!(
        msg.TavernDB_ACU_Data ||
        msg.TavernDB_ACU_SummaryData ||
        msg.TavernDB_ACU_IndependentData ||
        msg.TavernDB_ACU_ModifiedKeys ||
        msg.TavernDB_ACU_UpdateGroupKeys ||
        msg.TavernDB_ACU_IsolatedData ||
        msg.TavernDB_ACU_Identity ||
        msg.qrf_plot ||
        msg._qrf_plot_round_id ||
        msg.qrf_plot_preset ||
        msg.qrf_plot_tasks
    );
}

function collectVectorIndexGcScopesFromMessage_ACU(
    msg: any,
    scopeHints: Map<string, SummaryVectorIndexSafeGcScopeHint_ACU>,
): number {
    if (!msg || typeof msg !== 'object') return 0;
    const isolatedData = readIsolatedDataContainer_ACU(msg);
    if (!isolatedData) return 0;

    let manifestCount = 0;
    for (const [tagSlotIsolationKey, tagData] of Object.entries(isolatedData)) {
        const state = readSummaryVectorIndexStateFromTagData_ACU(tagData);
        const manifest = state?.manifest || null;
        if (!manifest) continue;
        const isolationKey = normalizeSummaryVectorIsolationKey_ACU(manifest.isolationKey || tagSlotIsolationKey);
        const sourceTableKey = String(manifest.sourceTableKey || state?.sourceTableKey || '').trim();
        if (!sourceTableKey) {
            logWarn_ACU(`[数据清理] 交火向量 manifest 缺少 sourceTableKey，已跳过自动物理清理：indexId=${manifest.indexId || ''}`);
            continue;
        }
        const hint = {
            chatKey: String(manifest.chatKey || currentChatFileIdentifier_ACU || '').trim(),
            isolationKey,
            sourceTableKey,
        };
        scopeHints.set(`${hint.chatKey}\n${hint.isolationKey}\n${hint.sourceTableKey}`, hint);
        manifestCount += 1;
    }
    return manifestCount;
}

function tableListContainsSummaryOrOutline_ACU(targetSheetKeys: string[]): boolean {
    if (!Array.isArray(targetSheetKeys) || targetSheetKeys.length === 0) return false;
    return targetSheetKeys.some((sheetKey) => {
        const table = currentJsonTableData_ACU?.[sheetKey];
        return !!table?.name && isSummaryOrOutlineTable_ACU(String(table.name || ''));
    });
}

function collectIsolationKeysWithV2Frames_ACU(chat: any[], options: { maxMessageIndex?: number } = {}): string[] {
    const keys = new Set<string>();
    const maxMessageIndex = Number.isInteger(options.maxMessageIndex) ? options.maxMessageIndex as number : Number.POSITIVE_INFINITY;
    for (let i = 0; i < chat.length && i <= maxMessageIndex; i++) {
        const msg = chat[i];
        if (!msg || msg.is_user) continue;
        const isolatedData = msg.TavernDB_ACU_IsolatedData;
        if (!isolatedData || typeof isolatedData !== 'object' || Array.isArray(isolatedData)) continue;
        for (const [isolationKey, tagData] of Object.entries(isolatedData)) {
            if (isV2TagData_ACU(tagData)) {
                keys.add(isolationKey);
            }
        }
    }
    return [...keys];
}

function isV2BoundaryCheckpointReason_ACU(reason: unknown): reason is 'compaction' | 'periodic' {
    return reason === 'compaction' || reason === 'periodic';
}

function hasV2CompactionCheckpointAtIndex_ACU(chat: any[], isolationKey: string, messageIndex: number): boolean {
    if (!Array.isArray(chat) || messageIndex < 0 || messageIndex >= chat.length) return false;
    const msg = chat[messageIndex];
    if (!msg || msg.is_user) return false;
    const tagData = readIsolatedTagData_ACU(msg, isolationKey);
    return isV2TagData_ACU(tagData)
        && tagData.storageFrame.checkpoint?.kind === 'full'
        && isV2BoundaryCheckpointReason_ACU(tagData.storageFrame.checkpoint.reason);
}

function resolveLatestCompactionTrigger_ACU(
    chat: any[],
    aiMessageIndices: number[],
    retainCount: number,
    maxAnchorIndex: number | undefined,
): { anchorIndex: number; triggeredAtAiCount: number; usedLegacyFallback: boolean } | null {
    let latest: { anchorIndex: number; checkpoint: any } | null = null;
    for (const messageIndex of aiMessageIndices) {
        if (maxAnchorIndex !== undefined && messageIndex > maxAnchorIndex) continue;
        const isolatedData = chat[messageIndex]?.TavernDB_ACU_IsolatedData;
        if (!isolatedData || typeof isolatedData !== 'object' || Array.isArray(isolatedData)) continue;
        for (const tagData of Object.values(isolatedData)) {
            if (!isV2TagData_ACU(tagData)) continue;
            const checkpoint = tagData.storageFrame.checkpoint;
            if (checkpoint?.kind !== 'full' || !isV2BoundaryCheckpointReason_ACU(checkpoint.reason)) continue;
            if (!latest || messageIndex > latest.anchorIndex) latest = { anchorIndex: messageIndex, checkpoint };
        }
    }
    if (!latest) return null;
    const provenanceCount = Number(latest.checkpoint.compactionProvenance?.triggeredAtAiCount);
    if (Number.isInteger(provenanceCount) && provenanceCount > 0) {
        return { anchorIndex: latest.anchorIndex, triggeredAtAiCount: provenanceCount, usedLegacyFallback: false };
    }
    const anchorAiOrdinal = aiMessageIndices.indexOf(latest.anchorIndex) + 1;
    return {
        anchorIndex: latest.anchorIndex,
        triggeredAtAiCount: anchorAiOrdinal + retainCount - 1,
        usedLegacyFallback: true,
    };
}

function resolveRetainedCheckpointBoundary_ACU(chat: any[], retainCount: number): RetainedCheckpointBoundary_ACU {
    const aiMessageIndices: number[] = [];
    const dataMessageIndices: number[] = [];
    for (let i = 0; i < chat.length; i++) {
        const msg = chat[i];
        if (isAiFloor_ACU(msg)) {
            aiMessageIndices.push(i);
        }
        if (messageHasLocalLayerData_ACU(msg)) {
            dataMessageIndices.push(i);
        }
    }

    const bufferLayers = RETAIN_RECENT_CHECKPOINT_BUFFER_LAYERS_ACU;
    const effectiveRetainCount = retainCount + bufferLayers;
    const meetsInitialThreshold = retainCount > 0 && aiMessageIndices.length >= effectiveRetainCount;
    const candidateRetainedAiStartOrdinal = meetsInitialThreshold
        ? Math.max(0, aiMessageIndices.length - retainCount)
        : undefined;
    const candidateAnchorIndex = candidateRetainedAiStartOrdinal !== undefined
        ? aiMessageIndices[candidateRetainedAiStartOrdinal]
        : undefined;
    const latestCompaction = resolveLatestCompactionTrigger_ACU(chat, aiMessageIndices, retainCount, candidateAnchorIndex);
    const elapsedSinceLastTrigger = latestCompaction
        ? aiMessageIndices.length - latestCompaction.triggeredAtAiCount
        : undefined;
    const hasAdvancedAnchor = candidateAnchorIndex !== undefined
        && (!latestCompaction || candidateAnchorIndex >= latestCompaction.anchorIndex);
    const mustRevisitLegacyCurrentBoundary = latestCompaction?.usedLegacyFallback === true
        && latestCompaction.anchorIndex === candidateAnchorIndex;
    const shouldRotateCheckpoint = meetsInitialThreshold
        && hasAdvancedAnchor
        && (!latestCompaction || mustRevisitLegacyCurrentBoundary || (elapsedSinceLastTrigger as number) >= bufferLayers);
    if (latestCompaction?.usedLegacyFallback) {
        logDebug_ACU(`[V2 Compaction] 旧 compaction checkpoint 缺少 provenance，已按 anchor 反推上次触发 AI 楼层=${latestCompaction.triggeredAtAiCount}。`);
    }
    const shouldCompact = shouldRotateCheckpoint;
    const retainedAiStartOrdinal = shouldRotateCheckpoint ? Math.max(0, aiMessageIndices.length - retainCount) : undefined;
    const retainedAiEndOrdinal = shouldRotateCheckpoint ? aiMessageIndices.length - 1 : undefined;
    const bufferAiStartOrdinal = shouldRotateCheckpoint ? Math.max(0, (retainedAiStartOrdinal as number) - bufferLayers) : undefined;
    const bufferAiEndOrdinal = shouldRotateCheckpoint ? (retainedAiStartOrdinal as number) - 1 : undefined;
    const retainedStartIndex = retainedAiStartOrdinal !== undefined ? aiMessageIndices[retainedAiStartOrdinal] : undefined;
    const retainedEndIndex = retainedAiEndOrdinal !== undefined ? aiMessageIndices[retainedAiEndOrdinal] : undefined;
    const anchorIndex = retainedStartIndex;
    const checkpointBufferIndices = shouldRotateCheckpoint && bufferAiStartOrdinal !== undefined && bufferAiEndOrdinal !== undefined
        ? aiMessageIndices.slice(bufferAiStartOrdinal, bufferAiEndOrdinal + 1)
        : [];
    const checkpointBufferStartIndex = checkpointBufferIndices[0];
    const checkpointBufferEndIndex = checkpointBufferIndices[checkpointBufferIndices.length - 1];
    const indicesToPurge = shouldCompact && anchorIndex !== undefined
        ? dataMessageIndices.filter(index => index < anchorIndex)
        : [];
    const cutoffIndex = indicesToPurge.length;
    const retainedDataIndices = shouldCompact && anchorIndex !== undefined
        ? dataMessageIndices.filter(index => index >= anchorIndex)
        : dataMessageIndices.slice();

    return {
        shouldCompact,
        shouldRotateCheckpoint,
        aiMessageIndices,
        dataMessageIndices,
        effectiveRetainCount,
        bufferLayers,
        cutoffIndex,
        indicesToPurge,
        retainedDataIndices,
        retainedAiStartOrdinal,
        retainedAiEndOrdinal,
        bufferAiStartOrdinal,
        bufferAiEndOrdinal,
        checkpointBufferIndices,
        retainedStartIndex,
        retainedEndIndex,
        checkpointBufferStartIndex,
        checkpointBufferEndIndex,
        anchorIndex,
    };
}

export const PERIODIC_V2_FULL_CHECKPOINT_ROLL_STEP_AI_LAYERS_ACU = 20;

function resolvePeriodicCheckpointBoundary_ACU(chat: any[], retainCount: number): RetainedCheckpointBoundary_ACU {
    const aiMessageIndices: number[] = [];
    const dataMessageIndices: number[] = [];
    for (let i = 0; i < chat.length; i++) {
        const msg = chat[i];
        if (isAiFloor_ACU(msg)) {
            aiMessageIndices.push(i);
        }
        if (messageHasLocalLayerData_ACU(msg)) {
            dataMessageIndices.push(i);
        }
    }

    const bufferLayers = Math.max(RETAIN_RECENT_CHECKPOINT_BUFFER_LAYERS_ACU, Math.max(0, retainCount));
    const stepLayers = PERIODIC_V2_FULL_CHECKPOINT_ROLL_STEP_AI_LAYERS_ACU;
    const noRotate: RetainedCheckpointBoundary_ACU = {
        shouldCompact: false,
        shouldRotateCheckpoint: false,
        aiMessageIndices,
        dataMessageIndices,
        effectiveRetainCount: bufferLayers + stepLayers,
        bufferLayers,
        cutoffIndex: 0,
        indicesToPurge: [],
        retainedDataIndices: dataMessageIndices.slice(),
        checkpointBufferIndices: [],
    };

    let stalestRootIndex: number | undefined;
    for (const isolationKey of collectIsolationKeysWithV2Frames_ACU(chat)) {
        const fullRefs = collectV2FullCheckpointRefsForIsolation_ACU(chat, isolationKey);
        let rootIndex: number | undefined = fullRefs.length > 0
            ? fullRefs[fullRefs.length - 1].messageIndex
            : undefined;
        if (rootIndex === undefined) {
            for (let i = 0; i < chat.length; i++) {
                const tagData = readIsolatedTagData_ACU(chat[i], isolationKey);
                if (isV2TagData_ACU(tagData)) {
                    rootIndex = i;
                    break;
                }
            }
        }
        if (rootIndex === undefined) continue;
        if (stalestRootIndex === undefined || rootIndex < stalestRootIndex) {
            stalestRootIndex = rootIndex;
        }
    }
    if (stalestRootIndex === undefined) return noRotate;

    const aiTotal = aiMessageIndices.length;
    const rootAiOrdinal = countAiFloorAtMessage_ACU(chat, stalestRootIndex);
    const distanceLayers = aiTotal - rootAiOrdinal;
    const anchorAiOrdinal = aiTotal - bufferLayers;
    if (distanceLayers < bufferLayers + stepLayers || anchorAiOrdinal < 1) return noRotate;

    const anchorIndex = aiMessageIndices[anchorAiOrdinal - 1];
    if (anchorIndex === undefined || anchorIndex <= stalestRootIndex) return noRotate;

    const indicesToPurge = dataMessageIndices.filter(index => index < anchorIndex);
    if (indicesToPurge.length === 0) return noRotate;

    return {
        ...noRotate,
        shouldRotateCheckpoint: true,
        indicesToPurge,
        retainedDataIndices: dataMessageIndices.filter(index => index >= anchorIndex),
        anchorIndex,
    };
}

function countAiFloorAtMessage_ACU(chat: any[], messageIndex: number): number {
    let count = 0;
    for (let i = 0; i <= messageIndex && i < chat.length; i += 1) {
        if (isAiFloor_ACU(chat[i])) count += 1;
    }
    return count;
}

function downgradeV2FullCheckpointAtIndex_ACU(chat: any[], isolationKey: string, messageIndex: number): boolean {
    const msg = chat?.[messageIndex];
    if (!msg || msg.is_user) return false;
    const tagData = readIsolatedTagData_ACU(msg, isolationKey);
    if (!isV2TagData_ACU(tagData)) return false;

    const frame = tagData.storageFrame;
    const checkpoint = frame.checkpoint;
    if (checkpoint?.kind !== 'full') return false;

    const existingEntries = Array.isArray(frame.logEntries) ? frame.logEntries : [];
    const finiteSeqs = existingEntries.map(entry => Number(entry.seq)).filter(Number.isFinite);
    const minSeq = finiteSeqs.length > 0 ? Math.min(...finiteSeqs) : 1;
    const seq = Math.min(0, minSeq - 1);
    const fallbackData = JSON.parse(JSON.stringify(checkpoint.data || {}));
    const sheetCheckpoints = frame.perSheetCheckpoints;
    if (sheetCheckpoints && typeof sheetCheckpoints === 'object' && !Array.isArray(sheetCheckpoints)) {
        for (const [sheetKey, sheetCheckpoint] of Object.entries(sheetCheckpoints)) {
            if (
                !sheetKey.startsWith('sheet_')
                || !sheetCheckpoint
                || sheetCheckpoint.kind !== 'sheet_full'
                || sheetCheckpoint.sheetKey !== sheetKey
                || !sheetCheckpoint.data
                || typeof sheetCheckpoint.data !== 'object'
                || Array.isArray(sheetCheckpoint.data)
            ) continue;
            fallbackData[sheetKey] = JSON.parse(JSON.stringify(sheetCheckpoint.data));
        }
    }
    const sheetKeys = Object.keys(fallbackData).filter(key => key.startsWith('sheet_'));
    const declaredRestoreFloor = Number((checkpoint as any).restoreUpToAiFloor);
    const downgradeEntry: TableMutationLogEntryV2_ACU = {
        seq,
        entryId: `downgraded-checkpoint-${messageIndex}-${checkpoint.createdAt || Date.now()}`,
        createdAt: checkpoint.createdAt || Date.now(),
        source: 'system',
        targetMessageIndex: messageIndex,
        aiFloor: countAiFloorAtMessage_ACU(chat, messageIndex),
        ...(Number.isInteger(declaredRestoreFloor) && declaredRestoreFloor > 0 ? { restoreUpToAiFloor: declaredRestoreFloor } : {}),
        filledSheetKeys: sheetKeys,
        changedSheetKeys: sheetKeys,
        groupKeys: [],
        operations: [{ kind: 'data_replace', data: fallbackData, reason: 'checkpoint_fallback' }],
        writeSet: [{ kind: 'all' }],
    };
    frame.logEntries = [downgradeEntry, ...existingEntries];
    delete frame.checkpoint;
    return true;
}


function downgradeCoveredV2FullCheckpointsAfterAnchor_ACU(chat: any[], anchorIndex: number): number {
    if (!Array.isArray(chat) || anchorIndex < 0 || anchorIndex >= chat.length) return 0;

    let downgradedCount = 0;
    const isolationKeys = collectIsolationKeysWithV2Frames_ACU(chat);
    for (const isolationKey of isolationKeys) {
        if (!hasV2CompactionCheckpointAtIndex_ACU(chat, isolationKey, anchorIndex)) continue;

        for (let i = anchorIndex + 1; i < chat.length; i += 1) {
            const msg = chat[i];
            if (!msg || msg.is_user) continue;
            const tagData = readIsolatedTagData_ACU(msg, isolationKey);
            if (!isV2TagData_ACU(tagData) || tagData.storageFrame.checkpoint?.kind !== 'full') continue;
            if (downgradeV2FullCheckpointAtIndex_ACU(chat, isolationKey, i)) downgradedCount += 1;
        }
    }

    return downgradedCount;
}

function downgradeObsoleteInitialV2FullCheckpointsBeforeCompaction_ACU(chat: any[], anchorIndex: number): number {
    if (!Array.isArray(chat) || anchorIndex < 0 || anchorIndex >= chat.length) return 0;

    let downgradedCount = 0;
    const isolationKeys = collectIsolationKeysWithV2Frames_ACU(chat);
    for (const isolationKey of isolationKeys) {
        if (!hasV2CompactionCheckpointAtIndex_ACU(chat, isolationKey, anchorIndex)) continue;
        for (let i = 0; i < anchorIndex; i += 1) {
            const tagData = readIsolatedTagData_ACU(chat[i], isolationKey);
            if (!isV2TagData_ACU(tagData)) continue;
            const checkpoint = tagData.storageFrame.checkpoint;
            if (checkpoint?.kind !== 'full') continue;
            if (downgradeV2FullCheckpointAtIndex_ACU(chat, isolationKey, i)) downgradedCount += 1;
        }
    }
    return downgradedCount;
}

function collectV2FullCheckpointRefsForIsolation_ACU(chat: any[], isolationKey: string): Array<{ messageIndex: number; checkpoint: any }> {
    const refs: Array<{ messageIndex: number; checkpoint: any }> = [];
    if (!Array.isArray(chat)) return refs;
    for (let i = 0; i < chat.length; i += 1) {
        const tagData = readIsolatedTagData_ACU(chat[i], isolationKey);
        if (!isV2TagData_ACU(tagData)) continue;
        const checkpoint = tagData.storageFrame.checkpoint;
        if (checkpoint?.kind === 'full') refs.push({ messageIndex: i, checkpoint });
    }
    return refs;
}

class ChatChangedDuringMaintenanceError_ACU extends Error {
    constructor() {
        super('等待期间聊天被改动（删楼或切换聊天），已放弃本轮，下一轮按新楼号重算。');
        this.name = 'ChatChangedDuringMaintenanceError_ACU';
    }
}

async function ensureV2BoundaryCheckpointForRetainedBufferCore_ACU(
    chat: any[],
    boundary: RetainedCheckpointBoundary_ACU,
    options: BoundaryCheckpointEnsureOptions_ACU = {},
    checkpointReason: 'compaction' | 'periodic' = 'compaction',
): Promise<BoundaryCheckpointEnsureResult_ACU> {
    if (!boundary.shouldRotateCheckpoint || boundary.indicesToPurge.length === 0) {
        return { success: true, changed: false, skipped: true };
    }

    const anchorIndex = boundary.anchorIndex;
    if (anchorIndex !== undefined && anchorIndex >= 0 && chat[anchorIndex]) {
        const chatUnchanged = captureChatPositions_ACU(chat);
        const assertChatUnchanged = () => {
            if (!chatUnchanged()) throw new ChatChangedDuringMaintenanceError_ACU();
        };
        const originalMessages = chat.slice();
        const snapshots = new Map<any, ReturnType<typeof messageFieldSnapshot_ACU>>();
        chat.forEach((message, messageIndex) => {
            const isolatedData = message?.TavernDB_ACU_IsolatedData;
            const hasV2Frame = isolatedData
                && typeof isolatedData === 'object'
                && !Array.isArray(isolatedData)
                && Object.values(isolatedData).some(tagData => isV2TagData_ACU(tagData));
            const hasTransitionCheckpoint = isolatedData
                && typeof isolatedData === 'object'
                && !Array.isArray(isolatedData)
                && Object.values(isolatedData).some(tagData => (
                    !!tagData && typeof tagData === 'object'
                    && ((tagData as any).spv79TransitionCheckpoint?.kind === 'spv79_duplicate_row_id_transition'
                        || (tagData as any).compatTransitionCheckpoint?.kind === 'compat_replay_transition')
                ));
            if (messageIndex === anchorIndex || hasV2Frame || hasTransitionCheckpoint) {
                snapshots.set(message, messageFieldSnapshot_ACU(message));
            }
        });
        let changed = false;
        let downgradedCount = 0;
        let obsoleteInitDowngradedCount = 0;
        let foldFiles: SummaryVectorIndexExternalFileRef_ACU[] = [];
        const materialSnapshots = snapshotMaterialCheckpointFields_ACU(chat);
        try {
            const boundaryWrite = await writeV2BoundaryCheckpointBeforePurge_ACU(chat, anchorIndex, checkpointReason, assertChatUnchanged);
            changed = boundaryWrite.changed;
            foldFiles = boundaryWrite.foldFiles;
            assertChatUnchanged();
            downgradedCount = downgradeCoveredV2FullCheckpointsAfterAnchor_ACU(chat, anchorIndex);
            obsoleteInitDowngradedCount = downgradeObsoleteInitialV2FullCheckpointsBeforeCompaction_ACU(chat, anchorIndex);
            for (const isolationKey of collectIsolationKeysWithV2Frames_ACU(chat)) {
                const invariantViolation = assertSingleActiveFullCheckpointV2_ACU(chat, isolationKey, `${checkpointReason}_boundary`);
                if (invariantViolation) {
                    throw new Error(invariantViolation);
                }
            }
            if ((changed || downgradedCount > 0 || obsoleteInitDowngradedCount > 0) && options.save !== false) {
                await saveChatToHostStrict_ACU();
            }
        } catch (error: any) {
            for (const [message, snapshot] of snapshots) {
                try {
                    restoreMessageFieldSnapshot_ACU(message, snapshot);
                } catch (restoreError: any) {
                    logWarn_ACU(`[ACU-V2] 边界回滚楼层 #${originalMessages.indexOf(message)} 异常（继续回滚其余楼层）:`, restoreError?.message || restoreError);
                }
            }
            restoreMaterialCheckpointFields_ACU(originalMessages, materialSnapshots);
            return {
                success: false,
                changed: false,
                error: error?.message || String(error || '边界 checkpoint 写入失败。'),
                ...(typeof error?.failedIsolationKey === 'string' ? { failedIsolationKey: error.failedIsolationKey } : {}),
                anchorIndex,
            };
        }
        if (foldFiles.length > 0) {
            try {
                await finalizeFoldedSummaryVectorMirrorFiles_ACU(foldFiles);
            } catch (error) {
                logWarn_ACU('[V2 Compaction] 聊天边界 checkpoint 已严格保存，但折叠镜像文件转 published 失败；保留 prepared 供后续 GC/重试:', error);
            }
            const foldScope = foldFiles[0]?.scope;
            void runScopedRetentionGcAfterFlush_ACU({
                chatKey: String(foldScope?.chatKey || currentChatFileIdentifier_ACU || ''),
                isolationKey: String(foldScope?.isolationKey || getCurrentIsolationKey_ACU()),
                sourceTableKey: String(foldScope?.sourceTableKey || ''),
            }).catch((): void => undefined);
        }
        return { success: true, changed: changed || downgradedCount > 0 || obsoleteInitDowngradedCount > 0, anchorIndex };
    }

    const purgeEndIndex = boundary.indicesToPurge[boundary.indicesToPurge.length - 1];
    if (collectIsolationKeysWithV2Frames_ACU(chat, { maxMessageIndex: purgeEndIndex }).length > 0) {
        return {
            success: false,
            changed: false,
            error: `最新保留 AI 楼层窗口的边界处找不到可写入 checkpoint 的 AI 楼层（保留 ${boundary.effectiveRetainCount - boundary.bufferLayers} 个 AI 楼层，缓冲 ${boundary.bufferLayers} 个 AI 楼层）。`,
        };
    }

    return { success: true, changed: false, skipped: true };
}

export function shouldRotateV2BoundaryCheckpointForRetainedBuffer_ACU(): boolean {
    const retainCount = settings_ACU.retainRecentLayers || 0;

    const chat = getChatArray_ACU();
    if (!chat || !Array.isArray(chat) || chat.length === 0) return false;

    if (retainCount > 0) {
        const boundary = resolveRetainedCheckpointBoundary_ACU(chat, retainCount);
        if (boundary.shouldRotateCheckpoint && boundary.indicesToPurge.length > 0 && boundary.anchorIndex !== undefined) {
            return true;
        }
    }

    const periodicBoundary = resolvePeriodicCheckpointBoundary_ACU(chat, retainCount);
    return periodicBoundary.shouldRotateCheckpoint && periodicBoundary.anchorIndex !== undefined;
}

export async function ensureV2BoundaryCheckpointForRetainedBuffer_ACU(
    options: BoundaryCheckpointEnsureOptions_ACU = {},
): Promise<BoundaryCheckpointEnsureResult_ACU> {
    const preflightChat = getChatArray_ACU();
    if (hasActiveProvisionalBridgeAnywhere_ACU(preflightChat)) {
        const recovery = await recoverProvisionalBridgeSession_ACU({ isolationKey: getCurrentIsolationKey_ACU() });
        if (!recovery.ok) {
            return { success: false, changed: false, error: `检测到 active provisional bridge 且自动恢复失败，已阻止边界 compaction：${(recovery as { ok: false; error: string }).error}` };
        }
    }
    return runTableWriteTransaction_ACU({
        source: 'system_cleanup',
        reason: options.reason === 'manual_refill'
            ? 'manual_refill_boundary_checkpoint'
            : (options.reason === 'auto_update' ? 'auto_update_boundary_checkpoint' : 'ensureRetainedBoundaryCheckpoint'),
        isolationKey: getCurrentIsolationKey_ACU(),
        writeSet: [{ kind: 'all' }],
        maintenanceMode: 'exclusive',
        guardChatSwitch: true,
    }, async () => {
        const retainCount = settings_ACU.retainRecentLayers || 0;

        const chat = getChatArray_ACU();
        if (!chat || !Array.isArray(chat) || chat.length === 0) {
            logDebug_ACU('[V2 Compaction] 聊天记录为空，跳过边界 checkpoint 建立。');
            return { success: true, changed: false, skipped: true };
        }

        if (retainCount > 0) {
            const boundary = resolveRetainedCheckpointBoundary_ACU(chat, retainCount);
            if (boundary.shouldRotateCheckpoint) {
                return ensureV2BoundaryCheckpointForRetainedBufferCore_ACU(chat, boundary, options, 'compaction');
            }
            logDebug_ACU(`[V2 Compaction] AI 楼层总数(${boundary.aiMessageIndices.length}) < 滚动触发层数(${boundary.effectiveRetainCount}=保留${retainCount}+缓冲${RETAIN_RECENT_CHECKPOINT_BUFFER_LAYERS_ACU})，检查 periodic 前滚。`);
        }

        const periodicBoundary = resolvePeriodicCheckpointBoundary_ACU(chat, retainCount);
        if (periodicBoundary.shouldRotateCheckpoint) {
            logDebug_ACU(`[V2 Compaction] periodic 前滚触发：锚点楼层 #${periodicBoundary.anchorIndex}，尾部缓冲 ${periodicBoundary.bufferLayers} 层。`);
            return ensureV2BoundaryCheckpointForRetainedBufferCore_ACU(chat, periodicBoundary, options, 'periodic');
        }

        return { success: true, changed: false, skipped: true };
    });
}


async function foldVectorMirrorAfterBoundaryWrite_ACU(
    chat: any[],
    isolationKey: string,
    boundaryAnchorIndex: number,
    foldFiles: SummaryVectorIndexExternalFileRef_ACU[],
): Promise<void> {
    const tagData = chat[boundaryAnchorIndex]?.TavernDB_ACU_IsolatedData?.[isolationKey];
    const frame = isV2TagData_ACU(tagData) ? tagData.storageFrame : null;
    if (!frame?.checkpoint || frame.checkpoint.kind !== 'full') return;
    const result = await foldSummaryVectorMirrorAtBoundary_ACU({
        chat,
        isolationKey,
        boundaryAnchorIndex,
        tableCheckpointFingerprint: getTableDataFingerprint_ACU(frame.checkpoint.data),
    });
    foldFiles.push(...result.files);
}

async function writeV2BoundaryCheckpointBeforePurge_ACU(
    chat: any[],
    boundaryAnchorIndex: number,
    checkpointReason: 'compaction' | 'periodic',
    assertChatUnchanged: () => void,
): Promise<{ changed: boolean; foldFiles: SummaryVectorIndexExternalFileRef_ACU[] }> {
    if (boundaryAnchorIndex < 0 || !chat[boundaryAnchorIndex] || chat[boundaryAnchorIndex].is_user) {
        throw new Error(`边界 checkpoint 写入失败：boundaryAnchorIndex=${boundaryAnchorIndex} 不是有效 AI 楼层。`);
    }

    let changed = false;
    const foldFiles: SummaryVectorIndexExternalFileRef_ACU[] = [];
    const isolationConfig = {
        enabled: settings_ACU.dataIsolationEnabled,
        code: settings_ACU.dataIsolationCode,
    };
    const aiCountAtTrigger = countAiFloors_ACU(chat);
    const retainCount = settings_ACU.retainRecentLayers || 0;
    const compactionProvenance = {
        version: 1 as const,
        triggeredAtAiCount: aiCountAtTrigger,
        retainCount,
        bufferLayers: RETAIN_RECENT_CHECKPOINT_BUFFER_LAYERS_ACU,
    };

    const isolationKeys = new Set(collectIsolationKeysWithV2Frames_ACU(chat, { maxMessageIndex: boundaryAnchorIndex }));
    for (const message of chat) {
        if (!message || message.is_user) continue;
        const isolatedData = message.TavernDB_ACU_IsolatedData;
        if (!isolatedData || typeof isolatedData !== 'object' || Array.isArray(isolatedData)) continue;
        for (const [isolationKey, tagData] of Object.entries(isolatedData)) {
            if (tagData && typeof tagData === 'object'
                && ((tagData as any).spv79TransitionCheckpoint?.kind === 'spv79_duplicate_row_id_transition'
                    || (tagData as any).compatTransitionCheckpoint?.kind === 'compat_replay_transition')) {
                isolationKeys.add(isolationKey);
            }
        }
    }
    for (const isolationKey of isolationKeys) {
        const strategy = resolveTableStorageStrategy_ACU(chat, isolationKey, isolationConfig);
        if (strategy.mode !== 'v2') continue;

        const transitionRef = findLatestTransitionCheckpoint_ACU(chat, isolationKey);
        if (transitionRef && boundaryAnchorIndex < transitionRef.messageIndex) {
            logDebug_ACU(`[V2 Compaction] isolationKey=[${isolationKey || '无标签'}] 的 SPv7.9 过渡根位于保留边界之后，跳过本轮边界 full。`);
            continue;
        }

        const hasExistingBoundaryCheckpoint = hasV2CompactionCheckpointAtIndex_ACU(chat, isolationKey, boundaryAnchorIndex);
        if (hasExistingBoundaryCheckpoint && !transitionRef) {
            logDebug_ACU(`[V2 Compaction] AI 保留边界楼层 #${boundaryAnchorIndex} 已存在 isolationKey=[${isolationKey || '无标签'}] 的 compaction full checkpoint，跳过 frame 重建。`);
            await foldVectorMirrorAfterBoundaryWrite_ACU(chat, isolationKey, boundaryAnchorIndex, foldFiles);
            continue;
        }

        if (hasExistingBoundaryCheckpoint && transitionRef) {
            const transitionReplay = await loadTableStateFromFramesV2Detailed_ACU(chat, isolationKey, {
                maxMessageIndex: boundaryAnchorIndex,
                updateRuntimeState: false,
            });
            if (!transitionReplay) {
                const error = new Error(`边界 checkpoint 收敛失败：无法读取 isolationKey=[${isolationKey || '无标签'}] 的过渡根状态。`) as Error & { failedIsolationKey?: string };
                error.failedIsolationKey = isolationKey;
                throw error;
            }
            const candidateChat = structuredClone(chat);
            const candidateTransitionTagData = candidateChat[transitionRef.messageIndex]
                ?.TavernDB_ACU_IsolatedData?.[isolationKey];
            if (candidateTransitionTagData && typeof candidateTransitionTagData === 'object') {
                delete candidateTransitionTagData.spv79TransitionCheckpoint;
                delete candidateTransitionTagData.compatTransitionCheckpoint;
            }
            const strictReplay = await loadTableStateFromFramesV2Detailed_ACU(candidateChat, isolationKey, {
                maxMessageIndex: boundaryAnchorIndex,
                updateRuntimeState: false,
                compatibilityMode: 'disabled',
            });
            if (!strictReplay
                || strictReplay.requiresCheckpointConvergence
                || strictReplay.compatibilityRepairs?.length
                || getTableDataFingerprint_ACU(strictReplay.data) !== getTableDataFingerprint_ACU(transitionReplay.data)) {
                const error = new Error(`边界 checkpoint 收敛失败：已有 compaction full 无法严格替代过渡根（isolationKey=[${isolationKey || '无标签'}]）。`) as Error & { failedIsolationKey?: string };
                error.failedIsolationKey = isolationKey;
                throw error;
            }
            assertChatUnchanged();
            const transitionMessage = chat[transitionRef.messageIndex];
            const transitionTagData = transitionMessage?.TavernDB_ACU_IsolatedData?.[isolationKey];
            if (transitionTagData && typeof transitionTagData === 'object') {
                delete transitionTagData.spv79TransitionCheckpoint;
                delete transitionTagData.compatTransitionCheckpoint;
            }
            changed = true;
            logDebug_ACU(`[V2 Compaction] 已验证既有边界 full 并移除 isolationKey=[${isolationKey || '无标签'}] 的过渡根。`);
            await foldVectorMirrorAfterBoundaryWrite_ACU(chat, isolationKey, boundaryAnchorIndex, foldFiles);
            continue;
        }

        let replay: Awaited<ReturnType<typeof loadTableStateFromFramesV2Detailed_ACU>>;
        try {
            replay = await loadTableStateFromFramesV2Detailed_ACU(chat, isolationKey, { maxMessageIndex: boundaryAnchorIndex });
        } catch (error: unknown) {
            const replayError = new Error(error instanceof Error ? error.message : String(error ?? '未知 replay 错误。')) as Error & { cause?: unknown; failedIsolationKey?: string };
            replayError.cause = error;
            replayError.failedIsolationKey = isolationKey;
            throw replayError;
        }
        if (!replay) {
            const error = new Error(`边界 checkpoint 写入失败：无法在 boundaryAnchorIndex=${boundaryAnchorIndex} 前恢复 isolationKey=[${isolationKey || '无标签'}] 的 V2 数据。`) as Error & { failedIsolationKey?: string };
            error.failedIsolationKey = isolationKey;
            throw error;
        }
        const data = replay.data;

        assertChatUnchanged();
        const anchorMsg = chat[boundaryAnchorIndex];
        const anchorContainer: Record<string, any> = ensureWritableIsolatedDataContainer_ACU(anchorMsg);

        const existingTagData = anchorContainer[isolationKey];
        const checkpoint = {
            kind: 'full' as const,
            createdAt: Date.now(),
            reason: checkpointReason,
            data,
            scheduleSummary: collectScheduleSummaryFromFramesV2_ACU(chat, isolationKey, { maxMessageIndex: boundaryAnchorIndex }),
            compactionProvenance,
        };
        const validation = validateCanonicalCheckpoint_ACU(checkpoint, {
            messageIndex: boundaryAnchorIndex,
            isolationKey,
            reason: checkpointReason,
        });
        if (!validation.valid) {
            const issueSummary = validation.issues
                .slice(0, MAX_CHECKPOINT_RISK_DETAILS_ACU)
                .map(issue => `${issue.sheetKey || 'root'}:${issue.rowIndex ?? '-'}:${issue.type}`)
                .join(', ');
            const error = new Error(`边界 checkpoint 写入失败：replay 结果未满足 canonical 契约（${issueSummary}）。`) as Error & { failedIsolationKey?: string };
            error.failedIsolationKey = isolationKey;
            throw error;
        }

        const lifecycle = deriveSheetLifecycleFromFramesV2_ACU(chat, isolationKey, {
            maxMessageIndex: boundaryAnchorIndex,
        });
        const migratedHiddenCheckpoints: Record<string, TableSheetCheckpointV2_ACU> = {};
        for (const hiddenSheetKey of lifecycle.hiddenSheetKeys) {
            const entry = lifecycle.statusBySheetKey[hiddenSheetKey];
            const restoreData = entry?.restoreSourceData;
            if (!restoreData) {
                const error = new Error(
                    `边界 checkpoint 写入失败：隐藏表 ${hiddenSheetKey} 缺少可迁移的 hide checkpoint 数据`
                    + `（isolationKey=[${isolationKey || '无标签'}]）。`,
                ) as Error & { failedIsolationKey?: string };
                error.failedIsolationKey = isolationKey;
                throw error;
            }
            const built = buildCanonicalSheetCheckpoint_ACU({
                createdAt: Date.now(),
                reason: checkpointReason,
                sheetKey: hiddenSheetKey,
                data: JSON.parse(JSON.stringify(restoreData)),
                context: { messageIndex: boundaryAnchorIndex, isolationKey, reason: checkpointReason },
            });
            if (!built.checkpoint) {
                const error = new Error(
                    `边界 checkpoint 写入失败：隐藏表 ${hiddenSheetKey} 的迁移 checkpoint 不合法：${built.error}`,
                ) as Error & { failedIsolationKey?: string };
                error.failedIsolationKey = isolationKey;
                throw error;
            }
            migratedHiddenCheckpoints[hiddenSheetKey] = {
                ...built.checkpoint,
                timeline: {
                    kind: 'sheet_hide',
                    activateAtMessageIndex: boundaryAnchorIndex,
                    afterSeq: 0,
                },
            };
        }

        const frame: TableStorageFrameV2_ACU = {
            version: 2,
            checkpoint,
            logEntries: [],
            ...(Object.keys(migratedHiddenCheckpoints).length > 0
                ? { perSheetCheckpoints: migratedHiddenCheckpoints }
                : {}),
        };

        if (transitionRef || replay.requiresCheckpointConvergence || replay.compatibilityRepairs?.length) {
            const candidateChat = structuredClone(chat);
            const candidateAnchor = candidateChat[boundaryAnchorIndex];
            const candidateContainer = ensureWritableIsolatedDataContainer_ACU(candidateAnchor);
            const candidateExistingTagData = candidateContainer[isolationKey];
            candidateAnchor.TavernDB_ACU_IsolatedData = {
                ...candidateContainer,
                [isolationKey]: {
                    ...(candidateExistingTagData || {}),
                    storageFrame: frame,
                    _acu_storage_version: 2,
                },
            };
            if (transitionRef) {
                const candidateTransitionTagData = candidateChat[transitionRef.messageIndex]
                    ?.TavernDB_ACU_IsolatedData?.[isolationKey];
                if (candidateTransitionTagData && typeof candidateTransitionTagData === 'object') {
                    delete candidateTransitionTagData.spv79TransitionCheckpoint;
                    delete candidateTransitionTagData.compatTransitionCheckpoint;
                }
            }
            const strictReplay = await loadTableStateFromFramesV2Detailed_ACU(candidateChat, isolationKey, {
                maxMessageIndex: boundaryAnchorIndex,
                updateRuntimeState: false,
                compatibilityMode: 'disabled',
            });
            if (!strictReplay
                || strictReplay.requiresCheckpointConvergence
                || strictReplay.compatibilityRepairs?.length
                || getTableDataFingerprint_ACU(strictReplay.data) !== getTableDataFingerprint_ACU(data)) {
                const error = new Error(`边界 checkpoint 写入失败：兼容回放结果无法收敛为严格可回放 checkpoint（isolationKey=[${isolationKey || '无标签'}]）。`) as Error & { failedIsolationKey?: string };
                error.failedIsolationKey = isolationKey;
                throw error;
            }
        }

        assertChatUnchanged();
        anchorContainer[isolationKey] = {
            ...(existingTagData || {}),
            storageFrame: frame,
            _acu_storage_version: 2,
        };
        if (transitionRef) {
            const transitionMessage = chat[transitionRef.messageIndex];
            const transitionTagData = transitionMessage?.TavernDB_ACU_IsolatedData?.[isolationKey];
            if (transitionTagData && typeof transitionTagData === 'object') {
                delete transitionTagData.spv79TransitionCheckpoint;
                delete transitionTagData.compatTransitionCheckpoint;
            }
        }
        changed = true;
        logDebug_ACU(`[V2 Compaction] 已在 AI 保留边界楼层 #${boundaryAnchorIndex} 写入 isolationKey=[${isolationKey || '无标签'}] 的 full checkpoint（reason=${checkpointReason}）。`);
        await foldVectorMirrorAfterBoundaryWrite_ACU(chat, isolationKey, boundaryAnchorIndex, foldFiles);
    }

    if (changed) notifyMaterialCheckpointFloor_ACU(chat, boundaryAnchorIndex);
    return { changed, foldFiles };
}

function reconcileMvuBlocksWithFloor_ACU(oldContent: unknown, newContent: unknown): string | null {
    const previous = typeof oldContent === 'string' ? oldContent : '';
    const next = String(newContent ?? '');
    const liveBlocks = collectMvuUpdateBlockRanges_ACU(previous).map(range => previous.slice(range.start, range.end));
    if (liveBlocks.length === 0) return null;
    const nextBlocks = collectMvuUpdateBlockRanges_ACU(next).map(range => next.slice(range.start, range.end));
    if (nextBlocks.length === liveBlocks.length && nextBlocks.every((block, index) => block === liveBlocks[index])) return null;
    return `${stripMvuUpdateBlocks_ACU(next).trimEnd()}\n\n${liveBlocks.map(block => block.trim()).join('\n\n')}`;
}

export async function replaceChatMessage_ACU(
    messageIndex: number,
    newContent: string,
    options: { originalContent?: string; expected?: ChatMessageWriteTarget_ACU | null } = {},
) {
    try {
        logDebug_ACU(`[正文优化] replaceChatMessage_ACU 开始执行, messageIndex=${messageIndex}, newContent长度=${newContent?.length || 0}`);

        const chat = getChatArray_ACU();
        if (!chat || !chat[messageIndex]) {
            logError_ACU('[正文优化] 消息不存在, chat存在=', !!chat, 'messageIndex=', messageIndex);
            throw new Error('消息不存在');
        }
        if (options.expected !== undefined && !isChatMessageWriteTargetCurrent_ACU(options.expected)) {
            const appendedTail = findAppendedTailSinceCapture_ACU(options.expected);
            if (appendedTail === null) {
                logWarn_ACU(`[正文优化] 第 ${messageIndex} 楼在优化期间已变化，拒绝写回。`);
                return false;
            }
            logDebug_ACU(`[正文优化] 第 ${messageIndex} 楼在优化期间被追加了 MVU 变量块，写回时原样保留`);
            newContent = String(newContent ?? '').trimEnd() + appendedTail;
        }

        const oldContent = chat[messageIndex].mes;
        const reconciledContent = reconcileMvuBlocksWithFloor_ACU(oldContent, newContent);
        if (reconciledContent !== null) {
            logDebug_ACU(`[正文优化] 第 ${messageIndex} 楼的新正文与本楼 MVU 变量块不一致，已换成本楼当前的变量块`);
            newContent = reconciledContent;
        }
        logDebug_ACU(`[正文优化] 原内容长度: ${oldContent?.length || 0}, 新内容长度: ${newContent?.length || 0}`);

        const extra = chat[messageIndex].extra || {};
        if (!extra._acu_original_content) {
            extra._acu_original_content = options.originalContent ?? oldContent;
            logDebug_ACU(`[正文优化] 保存原始内容到 extra._acu_original_content，长度: ${extra._acu_original_content?.length || 0}`);
        }
        extra._acu_last_optimized_at = Date.now();
        extra._acu_last_optimized_message_id = chat[messageIndex].message_id;
        setLastOptimizationBase_ACU({
            messageIndex,
            messageId: chat[messageIndex].message_id,
            baseContent: extra._acu_original_content || options.originalContent || oldContent || ''
        });

        const success = await setChatMessages_ACU(
            [{ message_id: chat[messageIndex].message_id, mes: newContent, extra: extra }],
            { refresh: 'affected' }
        );
        if (success) {
            logDebug_ACU('[正文优化] 消息已通过 setChatMessages API 更新');
        } else {
            logDebug_ACU('[正文优化] setChatMessages API 不可用，使用降级方案...');

            chat[messageIndex].mes = newContent;
            chat[messageIndex].extra = extra;

            const verifyContent = chat[messageIndex].mes;
            logDebug_ACU(`[正文优化] 修改后验证 - 内容长度: ${verifyContent?.length || 0}, 是否匹配: ${verifyContent === newContent}`);

            await saveChatToHost_ACU();
            logDebug_ACU('[正文优化] 聊天已保存');

            emitMessageUpdated_ACU(messageIndex);
        }

        logDebug_ACU(`[正文优化] 消息 ${messageIndex} 已更新完成`);
        return true;

    } catch (error) {
        logError_ACU('[正文优化] 替换消息失败:', error);
        return false;
    }
}

export function getOriginalContent_ACU(messageIndex: number) {
    const cachedBase = getLastOptimizationBase_ACU();
    if (cachedBase?.baseContent) {
        const chat = getChatArray_ACU();
        if (cachedBase.messageId != null) {
            const matchedIndex = chat.findIndex(msg => isAiFloor_ACU(msg) && msg.message_id === cachedBase.messageId);
            if (matchedIndex === messageIndex) {
                return cachedBase.baseContent;
            }
        }
    }

    const chat = getChatArray_ACU();
    if (!chat || !chat[messageIndex]) {
        return null;
    }
    const extra = chat[messageIndex].extra || {};
    return extra._acu_original_content || null;
}

async function purgeOldLayerDataCore_ACU() {
    const retainCount = settings_ACU.retainRecentLayers || 0;
    if (retainCount <= 0) {
        logDebug_ACU('[数据清理] retainRecentLayers 为 0 或未设置，跳过清理。');
        return;
    }

    const chat = getChatArray_ACU();
    if (!chat || !Array.isArray(chat) || chat.length === 0) {
        logDebug_ACU('[数据清理] 聊天记录为空，跳过清理。');
        return;
    }

    const boundary = resolveRetainedCheckpointBoundary_ACU(chat, retainCount);
    if (!boundary.shouldCompact) {
        logDebug_ACU(`[数据清理] AI 楼层总数(${boundary.aiMessageIndices.length}) < 滚动触发层数(${boundary.effectiveRetainCount}=保留${retainCount}+缓冲${RETAIN_RECENT_CHECKPOINT_BUFFER_LAYERS_ACU})，无需清理。`);
        return;
    }

    const { indicesToPurge, retainedDataIndices, anchorIndex } = boundary;

    if (indicesToPurge.length === 0) {
        logDebug_ACU('[数据清理] 无需清理的楼层。');
        return;
    }

    logDebug_ACU(`[数据清理] 将清理 ${indicesToPurge.length} 层旧消息的本地数据（保留最近 ${retainCount} 个 AI 楼层，缓冲 ${RETAIN_RECENT_CHECKPOINT_BUFFER_LAYERS_ACU} 个 AI 楼层后滚动 checkpoint）...`);

    const chatUnchanged = captureChatPositions_ACU(chat);
    const checkpointResult = await ensureV2BoundaryCheckpointForRetainedBufferCore_ACU(chat, boundary, { reason: 'purge', save: true });
    if (!checkpointResult.success) {
        logError_ACU('[V2 Compaction] 写入边界 checkpoint 失败，已中止本次清理以避免恢复链断裂:', checkpointResult.error);
        return;
    }
    if (!chatUnchanged()) {
        logWarn_ACU(`[数据清理] ${new ChatChangedDuringMaintenanceError_ACU().message}`);
        return;
    }

    const retainedSet = new Set<number>(retainedDataIndices);

    if (anchorIndex !== undefined && anchorIndex >= 0 && chat[anchorIndex]) {
        const dataIsolationEnabled = settings_ACU.dataIsolationEnabled || false;
        const dataIsolationCode = settings_ACU.dataIsolationCode || null;

        const orphanedData = new Map<string, Map<string, any>>();

        for (const idx of indicesToPurge) {
            const msg = chat[idx];
            if (!msg || msg.is_user) continue;

            const sheetDataMap = collectAllSheetDataFromMessage_ACU(msg, dataIsolationEnabled, dataIsolationCode);
            if (sheetDataMap.size === 0) continue;

            for (const [isoKey, sheetMap] of sheetDataMap) {
                for (const [sheetKey, sheetData] of sheetMap) {
                    if (isSheetRetainedInAnyFloor_ACU(sheetKey, isoKey, retainedSet, chat, dataIsolationEnabled, dataIsolationCode)) {
                        continue;
                    }

                    if (!orphanedData.has(isoKey)) {
                        orphanedData.set(isoKey, new Map<string, any>());
                    }
                    orphanedData.get(isoKey)!.set(sheetKey, sheetData);
                }
            }
        }

        if (orphanedData.size > 0) {
            for (const [isoKey, sheetMap] of orphanedData) {
                const strategy = resolveTableStorageStrategy_ACU(chat, isoKey, {
                    enabled: settings_ACU.dataIsolationEnabled,
                    code: settings_ACU.dataIsolationCode,
                });
                if (strategy.mode === 'legacy-v1') {
                    logWarn_ACU(`[数据清理] isolationKey=[${isoKey || '无标签'}] 存在 orphaned Legacy-V1 表数据（${sheetMap.size} 张表），`
                        + `不得复制到边界楼层；迁移完成前中止清理，保留原楼层数据。reason=${strategy.reason}`);
                    return;
                }
            }
            logDebug_ACU(`[数据清理] orphaned 表数据（${orphanedData.size} 个隔离标签）均为非 legacy-v1，已跳过 V1 兜底复制，继续清理。`);
        }
    } else {
        logWarn_ACU(`[数据清理] 边界保留楼层索引无效（anchorIndex=${anchorIndex}），跳过兜底快照。`);
    }

    let purgedCount = 0;
    const LEGACY_TOP_LEVEL_TABLE_KEYS_ACU = new Set([
        'TavernDB_ACU_Data',
        'TavernDB_ACU_SummaryData',
        'TavernDB_ACU_IndependentData',
        'TavernDB_ACU_ModifiedKeys',
        'TavernDB_ACU_UpdateGroupKeys',
        'TavernDB_ACU_Identity',
    ]);
    const keysToDelete = [
        'TavernDB_ACU_Data',
        'TavernDB_ACU_SummaryData',
        'TavernDB_ACU_IndependentData',
        'TavernDB_ACU_ModifiedKeys',
        'TavernDB_ACU_UpdateGroupKeys',
        'TavernDB_ACU_IsolatedData',
        'TavernDB_ACU_Identity',
        'qrf_plot',
        '_qrf_plot_round_id',
        'qrf_plot_preset',
        'qrf_plot_tasks'
    ];

    const purgeSnapshots = new Map<any, ReturnType<typeof messageFieldSnapshot_ACU>>();
    const purgedFieldDescriptors = new Map<any, Map<string, PropertyDescriptor | undefined>>();
    const vectorGcScopes = new Map<string, SummaryVectorIndexSafeGcScopeHint_ACU>();
    let purgedVectorManifestCount = 0;
    for (const idx of indicesToPurge) {
        const msg = chat[idx];
        if (!msg) continue;
        purgeSnapshots.set(msg, messageFieldSnapshot_ACU(msg));
        purgedFieldDescriptors.set(msg, new Map(keysToDelete.map((key) => [
            key,
            Object.getOwnPropertyDescriptor(msg, key),
        ])));
        purgedVectorManifestCount += collectVectorIndexGcScopesFromMessage_ACU(msg, vectorGcScopes);

        let modified = false;
        const ownsLegacy = isLegacyMatchForIsolation_ACU(msg, {
            enabled: !!settings_ACU.dataIsolationEnabled,
            code: settings_ACU.dataIsolationCode || '',
        });
        for (const key of keysToDelete) {
            if (!ownsLegacy && LEGACY_TOP_LEVEL_TABLE_KEYS_ACU.has(key)) continue;
            if (Object.prototype.hasOwnProperty.call(msg, key)) {
                delete msg[key];
                modified = true;
            }
        }

        if (modified) {
            purgedCount++;
        }
    }

    if (purgedCount > 0) {
        try {
            await saveChatToHostStrict_ACU();
            logDebug_ACU(`[数据清理] 已严格保存 ${purgedCount} 层消息的本地数据清理，已移除 ${purgedVectorManifestCount} 组交火向量索引引用。`);
        } catch (e) {
            purgeSnapshots.forEach((snapshot, message) => {
                restoreMessageFieldSnapshot_ACU(message, snapshot);
                purgedFieldDescriptors.get(message)?.forEach((descriptor, key) => {
                    if (descriptor) {
                        Object.defineProperty(message, key, descriptor);
                    } else {
                        delete message[key];
                    }
                });
            });
            logError_ACU('[数据清理] 清理后的严格保存失败，已回滚且不执行外置向量 GC:', e);
            return;
        }
        if (vectorGcScopes.size > 0) {
            try {
                const gcResult = await cleanupUnreachableSummaryVectorIndexFiles_ACU({
                    scopeHints: Array.from(vectorGcScopes.values()),
                });
                if (gcResult.failedDeletes.length > 0) {
                    logWarn_ACU(`[数据清理] 交火向量 GC 有 ${gcResult.failedDeletes.length} 个删除失败；聊天引用已提交，将在后续清理重试。`);
                }
                logDebug_ACU(`[数据清理] 交火向量 GC 完成：deleted=${gcResult.deletedPaths.length}, retained=${gcResult.retainedPaths.length}, manifests=${purgedVectorManifestCount}`);
            } catch (error) {
                logWarn_ACU('[数据清理] 交火向量 GC 执行异常；聊天引用已提交，将在后续清理重试:', error);
            }
        }
    } else {
        logDebug_ACU('[数据清理] 目标楼层中未发现需要清理的数据字段。');
    }
}

export async function purgeOldLayerData_ACU() {
    return runTableWriteTransaction_ACU({
        source: 'system_cleanup',
        reason: 'purgeOldLayerData',
        isolationKey: getCurrentIsolationKey_ACU(),
        writeSet: [{ kind: 'all' }],
        maintenanceMode: 'exclusive',
        guardChatSwitch: true,
    }, () => purgeOldLayerDataCore_ACU());
}

function isSheetRetainedInAnyFloor_ACU(
    sheetKey: string,
    isolationKey: string,
    retainedSet: Set<number>,
    chat: any[],
    dataIsolationEnabled: boolean,
    dataIsolationCode: string | null,
): boolean {
    for (const idx of retainedSet) {
        const msg = chat[idx];
        if (!msg || msg.is_user) continue;

        const tagData = readIsolatedTagData_ACU(msg, isolationKey);
        if (tagData?.independentData?.[sheetKey]) {
            return true;
        }

        if (!dataIsolationEnabled) {
            const legacyIdentity = msg?.TavernDB_ACU_Identity;
            if (!legacyIdentity && (msg?.TavernDB_ACU_IndependentData?.[sheetKey] || msg?.TavernDB_ACU_Data?.[sheetKey] || msg?.TavernDB_ACU_SummaryData?.[sheetKey])) {
                return true;
            }
        } else {
            if (msg?.TavernDB_ACU_Identity === dataIsolationCode) {
                if (msg?.TavernDB_ACU_IndependentData?.[sheetKey] || msg?.TavernDB_ACU_Data?.[sheetKey] || msg?.TavernDB_ACU_SummaryData?.[sheetKey]) {
                    return true;
                }
            }
        }
    }
    return false;
}

function collectAllSheetDataFromMessage_ACU(
    msg: any,
    dataIsolationEnabled: boolean,
    dataIsolationCode: string | null,
): Map<string, Map<string, any>> {
    const result = new Map<string, Map<string, any>>();

    const isolatedData = msg?.TavernDB_ACU_IsolatedData;
    if (isolatedData && typeof isolatedData === 'object' && !Array.isArray(isolatedData)) {
        for (const [isoKey, tagData] of Object.entries(isolatedData) as [string, any][]) {
            const independentData = tagData?.independentData;
            if (!independentData || typeof independentData !== 'object') continue;
            const sheetMap = new Map<string, any>();
            for (const [sheetKey, sheetData] of Object.entries(independentData)) {
                if (sheetKey.startsWith('sheet_') && sheetData && typeof sheetData === 'object') {
                    sheetMap.set(sheetKey, sheetData);
                }
            }
            if (sheetMap.size > 0) {
                result.set(isoKey, sheetMap);
            }
        }
    }

    const legacyIsoKey = dataIsolationEnabled ? (dataIsolationCode || '') : '';
    const msgLegacyIdentity = msg?.TavernDB_ACU_Identity;
    let legacyBelongsHere = false;
    if (!dataIsolationEnabled) {
        legacyBelongsHere = !msgLegacyIdentity;
    } else {
        legacyBelongsHere = msgLegacyIdentity === dataIsolationCode;
    }

    if (legacyBelongsHere) {
        const legacySheets = new Map<string, any>();

        const legacyIndependent = msg?.TavernDB_ACU_IndependentData;
        if (legacyIndependent && typeof legacyIndependent === 'object') {
            for (const [sheetKey, sheetData] of Object.entries(legacyIndependent)) {
                if (sheetKey.startsWith('sheet_') && sheetData && typeof sheetData === 'object') {
                    legacySheets.set(sheetKey, sheetData);
                }
            }
        }

        const legacyStandard = msg?.TavernDB_ACU_Data;
        if (legacyStandard && typeof legacyStandard === 'object') {
            for (const [sheetKey, sheetData] of Object.entries(legacyStandard)) {
                if (sheetKey.startsWith('sheet_') && sheetData && typeof sheetData === 'object' && !legacySheets.has(sheetKey)) {
                    legacySheets.set(sheetKey, sheetData);
                }
            }
        }

        const legacySummary = msg?.TavernDB_ACU_SummaryData;
        if (legacySummary && typeof legacySummary === 'object') {
            for (const [sheetKey, sheetData] of Object.entries(legacySummary)) {
                if (sheetKey.startsWith('sheet_') && sheetData && typeof sheetData === 'object' && !legacySheets.has(sheetKey)) {
                    legacySheets.set(sheetKey, sheetData);
                }
            }
        }

        if (legacySheets.size > 0) {
            const existing = result.get(legacyIsoKey);
            if (existing) {
                for (const [k, v] of legacySheets) {
                    existing.set(k, v);
                }
            } else {
                result.set(legacyIsoKey, legacySheets);
            }
        }
    }

    return result;
}

function clearLegacyTableHeaderGuide_ACU(chat: any[], mode: 'current' | 'all', isolationKey: string): boolean {
    const first = Array.isArray(chat) && chat.length > 0 ? chat[0] : null;
    if (!first) return false;
    const raw = first[LEGACY_CHAT_TABLE_HEADER_GUIDE_FIELD_ACU];
    if (raw === undefined || raw === null || raw === '') return false;

    if (mode === 'all') {
        delete first[LEGACY_CHAT_TABLE_HEADER_GUIDE_FIELD_ACU];
        logDebug_ACU('[数据删除] 已清理旧版表头清单（全部隔离标识）。');
        return true;
    }

    let legacyObj: any = null;
    if (typeof raw === 'string') {
        try { legacyObj = JSON.parse(raw); } catch { legacyObj = null; }
    } else {
        legacyObj = raw;
    }
    if (!legacyObj || typeof legacyObj !== 'object' || Array.isArray(legacyObj)) return false;
    const tags = legacyObj.tags;
    if (!tags || typeof tags !== 'object' || Array.isArray(tags)) return false;
    if (!Object.prototype.hasOwnProperty.call(tags, isolationKey)) return false;

    delete tags[isolationKey];
    if (Object.keys(tags).length === 0) {
        delete first[LEGACY_CHAT_TABLE_HEADER_GUIDE_FIELD_ACU];
    } else {
        legacyObj.tags = tags;
        first[LEGACY_CHAT_TABLE_HEADER_GUIDE_FIELD_ACU] = typeof raw === 'string'
            ? JSON.stringify(legacyObj)
            : legacyObj;
    }
    logDebug_ACU(`[数据删除] 已清理旧版表头清单（隔离标识: ${isolationKey || '无标签'}）。`);
    return true;
}


export type ManualCatchUpAnchorPreflightResult_ACU =
    | { status: 'ready'; checkpointMessageIndex: number | null }
    | { status: 'repaired'; checkpointMessageIndex: number }
    | { status: 'provisional_bridge_required'; checkpointMessageIndex: number }
    | { status: 'blocked'; error: string };

function isSafeHeaderOnlyResetCheckpoint_ACU(frame: any): boolean {
    const checkpoint = frame?.checkpoint;
    if (checkpoint?.kind !== 'full' || !['init', 'migration'].includes(checkpoint.reason)) return false;
    if (!validateCanonicalCheckpoint_ACU(checkpoint).valid) return false;
    const data = checkpoint.data;
    if (!data || typeof data !== 'object') return false;
    for (const [key, sheetValue] of Object.entries(data)) {
        if (key === 'mate') continue;
        if (!sheetValue || typeof sheetValue !== 'object') return false;
        const content = (sheetValue as any).content;
        if (!Array.isArray(content)) return false;
        if (content.length > 1) return false;
    }
    return true;
}

function hasV2ReplayArtifact_ACU(frame: any): boolean {
    if (!frame || typeof frame !== 'object') return false;
    return frameHasSuffixReplayArtifact_ACU(frame as TableStorageFrameV2_ACU);
}

export async function ensureManualCatchUpAnchorBeforeTarget_ACU(
    targetMessageIndex: number,
    isolationKey = getCurrentIsolationKey_ACU(),
): Promise<ManualCatchUpAnchorPreflightResult_ACU> {
    return runTableWriteTransaction_ACU({
        source: 'system_cleanup',
        reason: 'ensureManualCatchUpAnchorBeforeTarget',
        isolationKey,
        writeSet: [{ kind: 'all' }],
        maintenanceMode: 'exclusive',
        guardChatSwitch: true,
    }, async () => {
        const chat = getChatArray_ACU();
        if (!Array.isArray(chat) || chat.length === 0) {
            logDebug_ACU(`[追平锚点预检] blocked：聊天记录为空（target=${targetMessageIndex}, isolationKey=[${isolationKey || '无标签'}]）。`);
            return { status: 'blocked', error: '聊天记录为空，无法验证手动追平锚点。' };
        }
        const aiMessageIndices = chat.map((message, index) => isAiFloor_ACU(message) ? index : -1).filter(index => index >= 0);
        if (!Number.isInteger(targetMessageIndex) || targetMessageIndex < 0 || !chat[targetMessageIndex] || chat[targetMessageIndex].is_user) {
            logDebug_ACU(`[追平锚点预检] blocked：目标楼层无效（target=${targetMessageIndex}）。`);
            return { status: 'blocked', error: '手动追平目标楼层无效，无法验证 V2 锚点。' };
        }
        const checkpoints = aiMessageIndices.filter(index => {
            const tagData = readIsolatedTagData_ACU(chat[index], isolationKey) as any;
            return isV2TagData_ACU(tagData) && tagData.storageFrame.checkpoint?.kind === 'full';
        });
        if (checkpoints.length === 0) {
            logDebug_ACU(`[追平锚点预检] ready：无 full checkpoint（target=${targetMessageIndex}, aiMessageIndices=${aiMessageIndices.length}）。`);
            return { status: 'ready', checkpointMessageIndex: null };
        }
        const checkpointMessageIndex = checkpoints[checkpoints.length - 1];
        if (checkpointMessageIndex <= targetMessageIndex) {
            logDebug_ACU(`[追平锚点预检] ready：checkpoint 在目标之前（checkpoint=${checkpointMessageIndex}, target=${targetMessageIndex}）。`);
            return { status: 'ready', checkpointMessageIndex };
        }
        if (checkpoints.length !== 1) {
            logDebug_ACU(`[追平锚点预检] blocked：多 full checkpoint（${checkpoints.length} 个：${checkpoints.join('、')}, target=${targetMessageIndex}）。`);
            return { status: 'blocked', error: '手动追平目标早于多个 V2 full checkpoint；无法安全自动重排历史，请先执行 V2 恢复诊断。' };
        }

        const sourceMessage = chat[checkpointMessageIndex];
        const sourceTagData = readIsolatedTagData_ACU(sourceMessage, isolationKey) as any;
        if (!isV2TagData_ACU(sourceTagData)) {
            logDebug_ACU(`[追平锚点预检] blocked：checkpoint 帧不满足 canonical 契约（checkpoint=${checkpointMessageIndex}, target=${targetMessageIndex}）。`);
            return { status: 'blocked', error: '手动追平目标早于不满足 canonical 契约的 V2 checkpoint；已在调用 AI 前阻止写入，请先执行 V2 恢复诊断。' };
        }
        if (!isSafeHeaderOnlyResetCheckpoint_ACU(sourceTagData.storageFrame)) {
            logDebug_ACU(`[追平锚点预检] provisional_bridge_required：checkpoint 非 header-only reset（checkpoint=${checkpointMessageIndex}, target=${targetMessageIndex}）。`);
            return { status: 'provisional_bridge_required', checkpointMessageIndex };
        }
        if (hasV2ReplayArtifact_ACU(sourceTagData.storageFrame)) {
            logDebug_ACU(`[追平锚点预检] blocked：checkpoint 帧携带后缀 artifact（checkpoint=${checkpointMessageIndex}, target=${targetMessageIndex}）。`);
            return { status: 'blocked', error: '手动追平目标早于携带后缀 replay artifact 的 V2 checkpoint；请先执行 V2 恢复诊断。' };
        }

        const unsafeArtifactIndex = aiMessageIndices.find(index => {
            if (index <= checkpointMessageIndex) return false;
            const tagData = readIsolatedTagData_ACU(chat[index], isolationKey) as any;
            if (!isV2TagData_ACU(tagData)) return false;
            return hasV2ReplayArtifact_ACU(tagData.storageFrame);
        });
        if (unsafeArtifactIndex !== undefined) {
            logDebug_ACU(`[追平锚点预检] blocked：checkpoint 之后存在后缀 artifact（artifact=${unsafeArtifactIndex}, checkpoint=${checkpointMessageIndex}, target=${targetMessageIndex}）。`);
            return { status: 'blocked', error: `手动追平目标之后存在无法安全重排的 V2 增量 artifact（messageIndex=${unsafeArtifactIndex}）；请先执行 V2 恢复诊断。` };
        }

        let replayBefore;
        try {
            replayBefore = await loadTableStateFromFramesV2Detailed_ACU(chat, isolationKey, {
                updateRuntimeState: false,
                compatibilityMode: 'disabled',
            });
        } catch (error: any) {
            logDebug_ACU(`[追平锚点预检] blocked：移动前 replay 校验异常（checkpoint=${checkpointMessageIndex}, target=${targetMessageIndex}, error=${error?.message || String(error)}）。`);
            return { status: 'blocked', error: `手动追平锚点移动前 replay 校验失败：${error?.message || String(error)}` };
        }
        if (!replayBefore || replayBefore.requiresCheckpointConvergence || replayBefore.compatibilityRepairs?.length) {
            logDebug_ACU(`[追平锚点预检] blocked：移动前 replay 依赖兼容修复（checkpoint=${checkpointMessageIndex}, target=${targetMessageIndex}, convergence=${replayBefore?.requiresCheckpointConvergence}, repairs=${replayBefore?.compatibilityRepairs?.length || 0}）。`);
            return { status: 'blocked', error: '手动追平锚点移动前 V2 replay 仍依赖兼容修复；请先执行 V2 恢复诊断。' };
        }

        const anchorMessageIndex = aiMessageIndices[0];
        const anchorMessage = chat[anchorMessageIndex];
        const discardedPrefixFrames = aiMessageIndices
            .filter(index => index < checkpointMessageIndex)
            .flatMap(index => {
                const tagData = readIsolatedTagData_ACU(chat[index], isolationKey) as any;
                return isV2TagData_ACU(tagData) && hasV2ReplayArtifact_ACU(tagData.storageFrame)
                    ? [{ messageIndex: index, storageFrame: JSON.parse(JSON.stringify(tagData.storageFrame)) }]
                    : [];
            });
        const candidateChat = JSON.parse(JSON.stringify(chat));
        const candidateSource = candidateChat[checkpointMessageIndex];
        const candidateAnchor = candidateChat[anchorMessageIndex];
        const candidateSourceContainer = readIsolatedDataContainer_ACU(candidateSource) || {};
        delete candidateSourceContainer[isolationKey];
        if (Object.keys(candidateSourceContainer).length === 0) delete candidateSource.TavernDB_ACU_IsolatedData;
        else candidateSource.TavernDB_ACU_IsolatedData = candidateSourceContainer;
        for (const prefix of discardedPrefixFrames) {
            const candidateTagData = readIsolatedTagData_ACU(candidateChat[prefix.messageIndex], isolationKey) as any;
            if (isV2TagData_ACU(candidateTagData)) {
                candidateTagData.storageFrame = { version: 2, logEntries: [] };
            }
        }
        const candidateAnchorContainer = readIsolatedDataContainer_ACU(candidateAnchor) || {};
        const recoveryBackup: TableV2RecoveryBackup_ACU = {
            version: 1,
            createdAt: Date.now(),
            recoveryKind: 'relocated_checkpoint_discarded_prefix',
            sourceMessageIndex: checkpointMessageIndex,
            storageFrame: JSON.parse(JSON.stringify(sourceTagData.storageFrame)),
            ...(discardedPrefixFrames.length > 0 ? { discardedPrefixFrames } : {}),
        };
        candidateAnchorContainer[isolationKey] = {
            ...JSON.parse(JSON.stringify(sourceTagData)),
            recoveryBackup,
        };
        candidateAnchor.TavernDB_ACU_IsolatedData = candidateAnchorContainer;

        let replayAfter;
        try {
            replayAfter = await loadTableStateFromFramesV2Detailed_ACU(candidateChat, isolationKey, {
                updateRuntimeState: false,
                compatibilityMode: 'disabled',
            });
        } catch (error: any) {
            logDebug_ACU(`[追平锚点预检] blocked：移动后候选 replay 校验异常（checkpoint=${checkpointMessageIndex}, target=${targetMessageIndex}, error=${error?.message || String(error)}）。`);
            return { status: 'blocked', error: `手动追平锚点移动候选 replay 校验失败：${error?.message || String(error)}` };
        }
        if (!replayAfter || replayAfter.requiresCheckpointConvergence || replayAfter.compatibilityRepairs?.length
            || getTableDataFingerprint_ACU(replayBefore.data) !== getTableDataFingerprint_ACU(replayAfter.data)) {
            logDebug_ACU(`[追平锚点预检] blocked：锚点移动会改变可见表格状态（checkpoint=${checkpointMessageIndex}, target=${targetMessageIndex}, convergence=${replayAfter?.requiresCheckpointConvergence}, repairs=${replayAfter?.compatibilityRepairs?.length || 0}, fingerprintSame=${replayBefore && replayAfter ? getTableDataFingerprint_ACU(replayBefore.data) === getTableDataFingerprint_ACU(replayAfter.data) : 'n/a'}）。`);
            return { status: 'blocked', error: '手动追平锚点移动会改变当前可见表格状态，已拒绝写入；请先执行 V2 恢复诊断。' };
        }
        logDebug_ACU(`[追平锚点预检] repaired：锚点前移 checkpoint=${checkpointMessageIndex} → ${anchorMessageIndex}（target=${targetMessageIndex}, discardedPrefix=${discardedPrefixFrames.length}）。`);

        const affectedMessages = [...new Set([anchorMessageIndex, checkpointMessageIndex, ...discardedPrefixFrames.map(item => item.messageIndex)])].map(index => ({
            messageIndex: index,
            message: chat[index],
            hadIsolatedData: Object.prototype.hasOwnProperty.call(chat[index], 'TavernDB_ACU_IsolatedData'),
            isolatedData: chat[index].TavernDB_ACU_IsolatedData,
            hadIdentity: Object.prototype.hasOwnProperty.call(chat[index], 'TavernDB_ACU_Identity'),
            identity: chat[index].TavernDB_ACU_Identity,
        }));
        try {
            for (const { messageIndex } of affectedMessages) {
                chat[messageIndex].TavernDB_ACU_IsolatedData = candidateChat[messageIndex].TavernDB_ACU_IsolatedData;
            }
            writeMessageIdentity_ACU(anchorMessage, { enabled: settings_ACU.dataIsolationEnabled, code: settings_ACU.dataIsolationCode });
            await saveChatToHostStrict_ACU();
        } catch (error: any) {
            for (const state of affectedMessages) {
                if (state.hadIsolatedData) state.message.TavernDB_ACU_IsolatedData = state.isolatedData;
                else delete state.message.TavernDB_ACU_IsolatedData;
                if (state.hadIdentity) state.message.TavernDB_ACU_Identity = state.identity;
                else delete state.message.TavernDB_ACU_Identity;
            }
            return { status: 'blocked', error: `手动追平 reset checkpoint 前移保存失败：${error?.message || String(error)}` };
        }
        logDebug_ACU(`[手动追平] 已将 canonical ${sourceTagData.storageFrame.checkpoint.reason} checkpoint 从 #${checkpointMessageIndex} 前移到 #${anchorMessageIndex}，并备份了 ${discardedPrefixFrames.length} 个已忽略前缀 artifact。`);
        return { status: 'repaired', checkpointMessageIndex: anchorMessageIndex };
    });
}


export function isFullRangeDeletionRequest_ACU(
    startFloor: number | null,
    endFloor: number | null,
    aiMessageCount: number
): boolean {
    return (startFloor === null || startFloor <= 1)
        && (endFloor === null || endFloor >= aiMessageCount);
}

export function resolveAiMessageIndicesInFloorRange_ACU(
    chat: any[] | null | undefined,
    startFloor: number | null,
    endFloor: number | null,
): number[] {
    if (!Array.isArray(chat) || chat.length === 0) return [];
    const aiMessageIndices = chat
        .map((msg: any, index: number) => isAiFloor_ACU(msg) ? index : -1)
        .filter((index: number) => index !== -1);
    if (aiMessageIndices.length === 0) return [];
    const startAiIndex = startFloor ? Math.max(0, startFloor - 1) : 0;
    const endAiIndex = endFloor ? Math.min(aiMessageIndices.length - 1, endFloor - 1) : aiMessageIndices.length - 1;
    return aiMessageIndices.slice(startAiIndex, endAiIndex + 1);
}

async function deleteLocalDataInChatCoreInner_ACU(
    mode: 'current' | 'all' = 'current',
    startFloor: number | null = null,
    endFloor: number | null = null
): Promise<number> {
    const chat = getChatArray_ACU();
    if (!chat || chat.length === 0) {
        return 0;
    }

    let deletedCount = 0;
    const vectorManifestsToDeleteAfterCommit: any[] = [];
    const targetIdentity = settings_ACU.dataIsolationEnabled ? settings_ACU.dataIsolationCode : null;
    const currentIsolationKey = getCurrentIsolationKey_ACU();

    const aiMessageCount = countAiFloors_ACU(chat);
    if (aiMessageCount === 0) {
        return 0;
    }

    const targetIndices = resolveAiMessageIndicesInFloorRange_ACU(chat, startFloor, endFloor);
    const isFullRangeDeletion = isFullRangeDeletionRequest_ACU(startFloor, endFloor, aiMessageCount);

    for (const physicalIndex of targetIndices) {
        const msg = chat[physicalIndex];
        let shouldDelete = false;

        if (mode === 'all') {
            shouldDelete = true;
        } else {
            const isolatedData = msg.TavernDB_ACU_IsolatedData;
            if (isolatedData && typeof isolatedData === 'object' && !Array.isArray(isolatedData) && isolatedData[currentIsolationKey]) {
                shouldDelete = true;
            } else if (settings_ACU.dataIsolationEnabled) {
                if (msg.TavernDB_ACU_Identity === targetIdentity) {
                    shouldDelete = true;
                }
            } else {
                if (msg.TavernDB_ACU_Data || msg.TavernDB_ACU_SummaryData || msg.TavernDB_ACU_IndependentData || msg.TavernDB_ACU_IsolatedData) {
                    shouldDelete = true;
                }
            }
        }

        if (shouldDelete) {
            let modified = false;
            const ownsLegacy = mode === 'all' || isLegacyMatchForIsolation_ACU(msg, {
                enabled: !!settings_ACU.dataIsolationEnabled,
                code: settings_ACU.dataIsolationCode || '',
            });

            if (ownsLegacy && msg.TavernDB_ACU_Data) {
                delete msg.TavernDB_ACU_Data;
                modified = true;
            }
            if (ownsLegacy && msg.TavernDB_ACU_SummaryData) {
                delete msg.TavernDB_ACU_SummaryData;
                modified = true;
            }
            if (ownsLegacy && msg.TavernDB_ACU_IndependentData) {
                delete msg.TavernDB_ACU_IndependentData;
                modified = true;
            }
            if (ownsLegacy && msg.TavernDB_ACU_Identity !== undefined) {
                delete msg.TavernDB_ACU_Identity;
                modified = true;
            }
            if (msg.TavernDB_ACU_LocalMessageAnchor !== undefined) {
                delete msg.TavernDB_ACU_LocalMessageAnchor;
                modified = true;
            }
            if (msg._acu_local_template_base_state_seeded !== undefined) {
                delete msg._acu_local_template_base_state_seeded;
                modified = true;
            }
            if (msg.TavernDB_ACU_IsolatedData) {
                if (mode === 'all') {
                    const isolatedData = msg.TavernDB_ACU_IsolatedData;
                    for (const key of Object.keys(isolatedData)) {
                        await deleteVectorIndexManifestFromTagData_ACU(isolatedData[key], { deleteExternal: false, onManifest: manifest => vectorManifestsToDeleteAfterCommit.push(manifest) });
                    }
                    delete msg.TavernDB_ACU_IsolatedData;
                    modified = true;
                } else {
                    if (msg.TavernDB_ACU_IsolatedData[currentIsolationKey]) {
                        await deleteVectorIndexManifestFromTagData_ACU(msg.TavernDB_ACU_IsolatedData[currentIsolationKey], { deleteExternal: false, onManifest: manifest => vectorManifestsToDeleteAfterCommit.push(manifest) });
                        delete msg.TavernDB_ACU_IsolatedData[currentIsolationKey];
                        if (Object.keys(msg.TavernDB_ACU_IsolatedData).length === 0) {
                            delete msg.TavernDB_ACU_IsolatedData;
                        }
                        modified = true;
                    }
                }
            }
            if (ownsLegacy && msg.TavernDB_ACU_ModifiedKeys) {
                delete msg.TavernDB_ACU_ModifiedKeys;
            }
            if (ownsLegacy && msg.TavernDB_ACU_UpdateGroupKeys) {
                delete msg.TavernDB_ACU_UpdateGroupKeys;
            }

            if (modified) {
                deletedCount++;
            }
        }
    }

    if (isFullRangeDeletion && clearLegacyTableHeaderGuide_ACU(chat, mode, currentIsolationKey)) {
        deletedCount++;
    }

    if (isFullRangeDeletion) {
        const guideBefore = peekChatSheetGuideContainer_ACU(chat);
        const scopeBefore = peekChatScopedConfigContainer_ACU(chat);
        setChatSheetGuideContainer_ACU(chat, null);
        setChatScopedConfigContainer_ACU(chat, null);
        if (guideBefore !== null || scopeBefore !== null) {
            deletedCount++;
        }
    }

    if (deletedCount > 0) {
        if (vectorManifestsToDeleteAfterCommit.length > 0) await saveChatToHostStrict_ACU();
        else await saveChatToHost_ACU();
        await cleanupVectorIndexManifestsAfterCommit_ACU(vectorManifestsToDeleteAfterCommit);
    }

    return deletedCount;
}

export async function deleteLocalDataInChatCore_ACU(
    mode: 'current' | 'all' = 'current',
    startFloor: number | null = null,
    endFloor: number | null = null
): Promise<number> {
    return runTableWriteTransaction_ACU({
        source: 'system_cleanup',
        reason: 'deleteLocalDataInChat',
        isolationKey: getCurrentIsolationKey_ACU(),
        writeSet: [{ kind: 'all' }],
        maintenanceMode: 'exclusive',
        guardChatSwitch: true,
    }, () => deleteLocalDataInChatCoreInner_ACU(mode, startFloor, endFloor));
}

export type ScopedDeletionOutcome_ACU =
    | { path: 'purge'; result: ChatDatabasePurgeResult_ACU }
    | { path: 'range'; deletedCount: number; sheetKeys?: string[] }
    | { path: 'aborted'; reason: string };

export async function deleteLocalDataWithScope_ACU(
    mode: 'current' | 'all' = 'current',
    startFloor: number | null = null,
    endFloor: number | null = null,
    expectedPath?: 'purge' | 'range',
    sheetKeys: string[] | null = null,
): Promise<ScopedDeletionOutcome_ACU> {
    const chat = getChatArray_ACU();
    const normalizedSheetKeys = Array.isArray(sheetKeys)
        ? [...new Set(sheetKeys.filter(key => typeof key === 'string' && key.startsWith('sheet_')))]
        : [];
    if (normalizedSheetKeys.length > 0) {
        if (expectedPath === 'purge') {
            return {
                path: 'aborted',
                reason: '按表删除只会清除所选表的数据，不会执行完全清空；预判路径与实际不一致，已中止，请重新确认。',
            };
        }
        const targetMessageIndices = resolveAiMessageIndicesInFloorRange_ACU(chat, startFloor, endFloor);
        if (targetMessageIndices.length === 0) return { path: 'range', deletedCount: 0, sheetKeys: normalizedSheetKeys };
        const deletedCount = await clearManualRefillSheetDataInRange_ACU(targetMessageIndices, normalizedSheetKeys);
        if (deletedCount > 0) await dropRootlessEmptyFramesAfterSheetDeletion_ACU();
        return { path: 'range', deletedCount, sheetKeys: normalizedSheetKeys };
    }
    const aiMessageCount = countAiFloors_ACU(chat);
    const isFullRange = isFullRangeDeletionRequest_ACU(startFloor, endFloor, aiMessageCount);
    const path: 'purge' | 'range' = (mode === 'all' && isFullRange) ? 'purge' : 'range';

    if (expectedPath && expectedPath !== path) {
        return {
            path: 'aborted',
            reason: `删除范围在确认期间发生变化（预期${expectedPath === 'purge' ? '完全清空' : '按范围删除'}，`
                + `实际为${path === 'purge' ? '完全清空' : '按范围删除'}）。为避免误删已中止，请重新确认。`,
        };
    }

    if (path === 'purge') {
        return { path: 'purge', result: await purgeCurrentChatDatabaseState_ACU() };
    }
    return { path: 'range', deletedCount: await deleteLocalDataInChatCore_ACU(mode, startFloor, endFloor) };
}


function isEmptyStorageFrameV2_ACU(frame: any): boolean {
    if (!frame || typeof frame !== 'object' || frame.version !== 2) return false;
    if (frame.checkpoint) return false;
    if (Array.isArray(frame.logEntries) && frame.logEntries.length > 0) return false;
    if (frame.perSheetCheckpoints && typeof frame.perSheetCheckpoints === 'object' && Object.keys(frame.perSheetCheckpoints).length > 0) return false;
    return Object.keys(frame).every(key => ['version', 'logEntries', 'headRevision'].includes(key));
}

async function dropRootlessEmptyFramesAfterSheetDeletion_ACU(): Promise<void> {
    const isolationKey = getCurrentIsolationKey_ACU();
    await runTableWriteTransaction_ACU({
        source: 'system_cleanup',
        reason: 'dropRootlessEmptyFramesAfterSheetDeletion',
        isolationKey,
        writeSet: [{ kind: 'all' }],
        maintenanceMode: 'exclusive',
        guardChatSwitch: true,
    }, async () => {
        const chat = getChatArray_ACU();
        if (!Array.isArray(chat)) return;
        const frameIndices: number[] = [];
        for (let index = 0; index < chat.length; index++) {
            const tagData = readIsolatedTagData_ACU(chat[index], isolationKey);
            const frame = tagData?.storageFrame;
            if (!frame) continue;
            if (!isEmptyStorageFrameV2_ACU(frame)) return;
            frameIndices.push(index);
        }
        if (frameIndices.length === 0) return;
        const snapshots = new Map(frameIndices.map(index => [index, messageFieldSnapshot_ACU(chat[index])]));
        try {
            for (const index of frameIndices) {
                const msg = chat[index];
                const container = { ...readIsolatedDataContainer_ACU(msg) };
                const tagData = { ...container[isolationKey] };
                delete tagData.storageFrame;
                delete tagData._acu_storage_version;
                if (Object.keys(tagData).length === 0) delete container[isolationKey];
                else container[isolationKey] = tagData;
                if (Object.keys(container).length === 0) delete msg.TavernDB_ACU_IsolatedData;
                else msg.TavernDB_ACU_IsolatedData = container;
            }
            await saveChatToHostStrict_ACU();
            logDebug_ACU(`[按表删除] 已无整库根，移除 ${frameIndices.length} 个空 V2 信封，回到从未填表状态。`);
        } catch (error) {
            snapshots.forEach((snapshot, index) => restoreMessageFieldSnapshot_ACU(chat[index], snapshot));
            logWarn_ACU('[按表删除] 移除无根空信封保存失败，已原位恢复：', error);
        }
    });
}

export async function overrideLatestLayerWithTemplateCore_ACU(templateData: any): Promise<number> {
    const chat = getChatArray_ACU();
    if (!chat || chat.length === 0) {
        return 0;
    }

    const currentIsolationKey = getCurrentIsolationKey_ACU();

    let latestAiIndex = -1;
    for (let i = chat.length - 1; i >= 0; i--) {
        if (isAiFloor_ACU(chat[i])) {
            latestAiIndex = i;
            break;
        }
    }

    if (latestAiIndex === -1) {
        return 0;
    }

    const overrideSheets: Record<string, any> = {};

    Object.keys(templateData).forEach(sheetKey => {
        if (!sheetKey.startsWith('sheet_')) return;

        const templateTable = templateData[sheetKey];
        if (!templateTable || !templateTable.name) return;

        const overrideTable = JSON.parse(JSON.stringify(templateTable));
        if (overrideTable.content && overrideTable.content.length > 1) {
            overrideTable.content = [overrideTable.content[0]];
        }

        overrideSheets[sheetKey] = sanitizeSheetForStorage_ACU(overrideTable);
        logDebug_ACU(`Overrode table "${templateTable.name}" (${sheetKey}) in latest layer with template data.`);
    });

    const modifiedSheetKeys = Object.keys(overrideSheets);
    if (modifiedSheetKeys.length === 0) {
        return 0;
    }

    const nextTableData = JSON.parse(JSON.stringify(currentJsonTableData_ACU || {}));
    if (!nextTableData.mate && templateData?.mate) {
        nextTableData.mate = JSON.parse(JSON.stringify(templateData.mate));
    }
    for (const sheetKey of modifiedSheetKeys) {
        nextTableData[sheetKey] = overrideSheets[sheetKey];
    }

    const operations: TableMutationOperationV2_ACU[] = modifiedSheetKeys.map(sheetKey => ({
        kind: 'sheet_replace',
        sheetKey,
        sheet: overrideSheets[sheetKey],
        reason: 'system',
    }));
    const commitResult = await runTableUpdateCommit_ACU<number>({
        source: 'system',
        reason: 'overrideLatestLayerWithTemplate',
        isolationKey: currentIsolationKey,
        writeSet: modifiedSheetKeys.map(sheetKey => ({ kind: 'sheet' as const, sheetKey })),
        revisionWriteSet: modifiedSheetKeys.map(sheetKey => ({ kind: 'sheet' as const, sheetKey })),
        initialData: currentJsonTableData_ACU,
        targetMessageIndex: latestAiIndex,
        targetSheetKeys: modifiedSheetKeys,
        updateGroupKeys: modifiedSheetKeys,
        trackingSheetKeys: modifiedSheetKeys,
        trackAsUpdate: true,
        operations,
    }, () => ({
        success: true,
        value: modifiedSheetKeys.length,
        tableData: nextTableData as any,
    }));
    if (!commitResult.success) {
        logWarn_ACU(`[模板覆盖] 公共提交失败：${commitResult.error || 'unknown error'}`);
        return 0;
    }

    if (isSqliteMode()) {
        try {
            await reloadStorageProvider();
        } catch (error) {
            throw new Error(`模板覆盖已写入最新层，但 SQLite 运行时重建失败：${error instanceof Error ? error.message : String(error)}。请重新打开当前聊天后再继续操作。`);
        }
    }

    return commitResult.value || 0;
}


function cloneMessageFieldValue_ACU<T>(value: T, seen = new WeakMap<object, any>(), originals = new WeakMap<object, any>()): T {
    if (value === null || typeof value !== 'object') return value;
    const existing = seen.get(value);
    if (existing) return existing;
    if (value instanceof Date) {
        const clone = new Date(value.getTime());
        seen.set(value, clone);
        originals.set(clone, value);
        return clone as T;
    }
    if (value instanceof RegExp) {
        const clone = new RegExp(value.source, value.flags);
        seen.set(value, clone);
        originals.set(clone, value);
        return clone as T;
    }

    if (value instanceof Map) {
        const clone = new Map();
        seen.set(value, clone);
        originals.set(clone, value);
        value.forEach((mapValue, mapKey) => clone.set(cloneMessageFieldValue_ACU(mapKey, seen, originals), cloneMessageFieldValue_ACU(mapValue, seen, originals)));
        return clone as T;
    }
    if (value instanceof Set) {
        const clone = new Set();
        seen.set(value, clone);
        originals.set(clone, value);
        value.forEach(setValue => clone.add(cloneMessageFieldValue_ACU(setValue, seen, originals)));
        return clone as T;
    }
    const clone: any = Array.isArray(value) ? [] : Object.create(Object.getPrototypeOf(value));
    seen.set(value, clone);
    originals.set(clone, value);
    for (const key of Reflect.ownKeys(value)) {
        const descriptor = Object.getOwnPropertyDescriptor(value, key);
        if (!descriptor) continue;
        if ('value' in descriptor) descriptor.value = cloneMessageFieldValue_ACU(descriptor.value, seen, originals);
        Object.defineProperty(clone, key, descriptor);
    }
    return clone;
}

function getV2FrameForIsolation_ACU(msg: any, isolationKey: string): TableStorageFrameV2_ACU | null {
    const tagData = readIsolatedTagData_ACU(msg, isolationKey);
    return isV2TagData_ACU(tagData) ? tagData.storageFrame : null;
}

interface ManualRefillReplayAnchor_ACU {
    fullCheckpointIndices: number[];
    fallbackRootIndex: number;
}

function resolveManualRefillReplayAnchor_ACU(chat: any[], isolationKey: string, targetMessageIndices: number[]): ManualRefillReplayAnchor_ACU {
    const fullCheckpointIndices: number[] = [];
    let earliestV2FrameIndex = -1;
    for (let index = 0; index < chat.length; index += 1) {
        const message = chat[index];
        if (!message || message.is_user) continue;
        const frame = getV2FrameForIsolation_ACU(message, isolationKey);
        if (!frame) continue;
        if (earliestV2FrameIndex < 0 && !isEmptyV2StorageFrameShell_ACU(frame)) earliestV2FrameIndex = index;
        if (frame.checkpoint?.kind === 'full') fullCheckpointIndices.push(index);
    }

    const firstTargetAiIndex = [...new Set(targetMessageIndices)]
        .filter((index): index is number => Number.isInteger(index) && index >= 0 && index < chat.length && isAiFloor_ACU(chat[index]))
        .sort((left, right) => left - right)[0] ?? -1;
    return { fullCheckpointIndices, fallbackRootIndex: earliestV2FrameIndex >= 0 ? earliestV2FrameIndex : firstTargetAiIndex };
}

function getMaxFrameSequence_ACU(frame: TableStorageFrameV2_ACU): number {
    if (!Array.isArray(frame.logEntries)) return 0;
    return frame.logEntries.reduce((max, entry: any) => Number.isInteger(entry?.seq) && entry.seq >= 0 ? Math.max(max, entry.seq) : max, 0);
}

function cloneCandidateChat_ACU(chat: any[]): any[] {
    return JSON.parse(JSON.stringify(chat));
}

function applyCandidateMessageFields_ACU(liveMessage: any, candidateMessage: any): void {
    if (Object.prototype.hasOwnProperty.call(candidateMessage, 'TavernDB_ACU_IsolatedData')) {
        liveMessage.TavernDB_ACU_IsolatedData = candidateMessage.TavernDB_ACU_IsolatedData;
    } else {
        delete liveMessage.TavernDB_ACU_IsolatedData;
    }
    if (Object.prototype.hasOwnProperty.call(candidateMessage, 'TavernDB_ACU_Identity')) {
        liveMessage.TavernDB_ACU_Identity = candidateMessage.TavernDB_ACU_Identity;
    } else {
        delete liveMessage.TavernDB_ACU_Identity;
    }
}

function messageFieldSnapshot_ACU(msg: any): ManualRefillMessageFieldSnapshot_ACU {
    const originals = new WeakMap<object, any>();
    return {
        hadIsolatedData: Object.prototype.hasOwnProperty.call(msg, 'TavernDB_ACU_IsolatedData'),
        originalIsolatedData: msg?.TavernDB_ACU_IsolatedData,
        isolatedData: cloneMessageFieldValue_ACU(msg?.TavernDB_ACU_IsolatedData, new WeakMap<object, any>(), originals),
        hadIdentity: Object.prototype.hasOwnProperty.call(msg, 'TavernDB_ACU_Identity'),
        originalIdentity: msg?.TavernDB_ACU_Identity,
        identity: cloneMessageFieldValue_ACU(msg?.TavernDB_ACU_Identity, new WeakMap<object, any>(), originals),
        originals,
    };
}

function restoreMessageFieldValueInPlace_ACU(target: any, snapshot: any, originals: WeakMap<object, any>, seen = new WeakMap<object, any>()): any {
    if (target === null || snapshot === null || typeof target !== 'object' || typeof snapshot !== 'object') return snapshot;
    const restored = seen.get(snapshot);
    if (restored) return restored;
    const original = originals.get(snapshot);
    const restoreTarget = original && typeof original === 'object' ? original : target;
    seen.set(snapshot, restoreTarget);

    const snapshotKeys = Reflect.ownKeys(snapshot);
    const snapshotKeySet = new Set(snapshotKeys);
    for (const key of Reflect.ownKeys(restoreTarget)) {
        if (key !== 'length' && !snapshotKeySet.has(key)) delete restoreTarget[key];
    }

    const restoreKey = (key: PropertyKey): void => {
        const snapshotDescriptor = Object.getOwnPropertyDescriptor(snapshot, key);
        if (!snapshotDescriptor) return;
        const targetDescriptor = Object.getOwnPropertyDescriptor(restoreTarget, key);
        if (
            'value' in snapshotDescriptor
            && snapshotDescriptor.value !== null
            && typeof snapshotDescriptor.value === 'object'
        ) {
            const originalValue = originals.get(snapshotDescriptor.value);
            const currentValue = 'value' in (targetDescriptor || {}) ? targetDescriptor.value : undefined;
            if (originalValue && typeof originalValue === 'object') {
                snapshotDescriptor.value = restoreMessageFieldValueInPlace_ACU(originalValue, snapshotDescriptor.value, originals, seen);
            } else if (currentValue !== null && typeof currentValue === 'object') {
                snapshotDescriptor.value = restoreMessageFieldValueInPlace_ACU(currentValue, snapshotDescriptor.value, originals, seen);
            }
        }
        Object.defineProperty(restoreTarget, key, snapshotDescriptor);
    };

    snapshotKeys.filter(key => key !== 'length').forEach(restoreKey);
    if (Array.isArray(snapshot)) Object.defineProperty(restoreTarget, 'length', Object.getOwnPropertyDescriptor(snapshot, 'length')!);
    return restoreTarget;
}

function restoreMessageFieldSnapshot_ACU(msg: any, snapshot: ManualRefillMessageFieldSnapshot_ACU): void {
    if (!msg) return;
    if (snapshot.hadIsolatedData) {
        msg.TavernDB_ACU_IsolatedData = snapshot.originalIsolatedData;
        restoreMessageFieldValueInPlace_ACU(snapshot.originalIsolatedData, snapshot.isolatedData, snapshot.originals);
    } else {
        delete msg.TavernDB_ACU_IsolatedData;
    }
    if (snapshot.hadIdentity) {
        msg.TavernDB_ACU_Identity = snapshot.originalIdentity;
        restoreMessageFieldValueInPlace_ACU(snapshot.originalIdentity, snapshot.identity, snapshot.originals);
    } else {
        delete msg.TavernDB_ACU_Identity;
    }
}

export async function commitManualRefillSheetSnapshotInRangeAtomic_ACU(
    options: ManualRefillSheetSnapshotCommitOptions_ACU,
): Promise<ManualRefillSheetBaselineReplaceResult_ACU> {
    if (!Array.isArray(options.targetSheetKeys) || options.targetSheetKeys.length === 0) {
        return { success: false, changed: false, clearedCount: 0, checkpointCount: 0, error: '手动重填最终快照提交必须指定目标表。' };
    }
    if (!Array.isArray(options.targetMessageIndices) || options.targetMessageIndices.length === 0) {
        return { success: false, changed: false, clearedCount: 0, checkpointCount: 0, error: '手动重填最终快照提交必须指定目标消息范围。' };
    }
    const invalidSnapshotSheet = options.targetSheetKeys.find(sheetKey => {
        const sheet = options.snapshotData?.[sheetKey];
        return !sheet || typeof sheet !== 'object' || !Array.isArray(sheet.content);
    });
    if (invalidSnapshotSheet) {
        return { success: false, changed: false, clearedCount: 0, checkpointCount: 0, error: `手动重填最终快照提交失败：目标表 ${invalidSnapshotSheet} 不是可恢复的完整 Sheet。` };
    }

    const writeSet = options.targetSheetKeys.map(sheetKey => ({ kind: 'sheet' as const, sheetKey }));
    return runTableWriteTransaction_ACU({
        source: 'system_cleanup',
        reason: 'commitManualRefillSheetSnapshotInRange',
        chatKey: options.chatKey,
        isolationKey: options.isolationKey,
        writeSet,
        maintenanceMode: 'exclusive',
        guardChatSwitch: true,
    }, async () => {
        const chat = getChatArray_ACU();
        if (!Array.isArray(chat) || chat.length === 0) {
            return { success: false, changed: false, clearedCount: 0, checkpointCount: 0, error: '聊天记录为空，无法提交手动重填最终快照。' };
        }

        const normalizedIndices = [...new Set(options.targetMessageIndices.filter((idx): idx is number => Number.isInteger(idx) && idx >= 0 && idx < chat.length))].sort((a, b) => a - b);
        const completedMessageIndex = [...normalizedIndices].reverse().find(idx => isAiFloor_ACU(chat[idx]));
        if (completedMessageIndex === undefined) {
            return { success: false, changed: false, clearedCount: 0, checkpointCount: 0, error: '手动重填最终快照提交失败：目标消息范围不含 AI 回复楼层。' };
        }
        const completedAiFloor = countAiFloors_ACU(chat.slice(0, completedMessageIndex + 1));
        const anchor = resolveManualRefillReplayAnchor_ACU(chat, options.isolationKey, normalizedIndices);
        if (anchor.fullCheckpointIndices.length > 1) {
            return { success: false, changed: false, clearedCount: 0, checkpointCount: 0, error: `手动重填最终快照提交失败：isolationKey ${options.isolationKey} 存在多个整库 full checkpoint（${anchor.fullCheckpointIndices.join(', ')}），必须先完成完整性修复。` };
        }
        const fallbackRequired = anchor.fullCheckpointIndices.length === 0;
        const rootMessageIndex = fallbackRequired ? anchor.fallbackRootIndex : anchor.fullCheckpointIndices[0];
        if (rootMessageIndex < 0 || chat[rootMessageIndex]?.is_user) {
            return { success: false, changed: false, clearedCount: 0, checkpointCount: 0, error: '手动重填最终快照提交失败：找不到可承载回放根的 AI 楼层。' };
        }
        if (options.targetMessageIndex !== undefined && options.targetMessageIndex !== rootMessageIndex) {
            return { success: false, changed: false, clearedCount: 0, checkpointCount: 0, targetMessageIndex: rootMessageIndex, error: `手动重填最终快照提交失败：指定 anchor #${options.targetMessageIndex} 不等于唯一回放根 #${rootMessageIndex}。` };
        }
        if (fallbackRequired && (!options.templateData || typeof options.templateData !== 'object' || Array.isArray(options.templateData))) {
            return { success: false, changed: false, clearedCount: 0, checkpointCount: 0, targetMessageIndex: rootMessageIndex, error: '手动重填最终快照提交失败：全局缺少整库 full checkpoint，且未提供有效的冻结模板。' };
        }
        const templateFingerprint = options.templateData && typeof options.templateData === 'object' && !Array.isArray(options.templateData)
            ? getTableDataFingerprint_ACU(options.templateData)
            : null;
        const fallbackRunId = templateFingerprint
            ? `manual-refill:${options.isolationKey}:${normalizedIndices.join(',')}:${templateFingerprint}`
            : null;
        if (fallbackRequired) {
            const missingTemplateSheet = options.targetSheetKeys.find(sheetKey => !options.templateData?.[sheetKey] || typeof options.templateData[sheetKey] !== 'object');
            if (!options.templateData?.mate || typeof options.templateData.mate !== 'object' || missingTemplateSheet) {
                return { success: false, changed: false, clearedCount: 0, checkpointCount: 0, targetMessageIndex: rootMessageIndex, error: missingTemplateSheet
                    ? `手动重填最终快照提交失败：冻结模板缺少目标表 ${missingTemplateSheet}。`
                    : '手动重填最终快照提交失败：冻结模板缺少有效 mate 根元数据。' };
            }
        }

        const existingRootFrame = getV2FrameForIsolation_ACU(chat[rootMessageIndex], options.isolationKey);
        const existingFinalFrame = getV2FrameForIsolation_ACU(chat[completedMessageIndex], options.isolationKey);
        const existingFallbackRunId = existingRootFrame?.checkpoint?.fallbackProvenance?.runId;
        const hasEquivalentTerminalRebases = options.targetSheetKeys.every(sheetKey => {
            const checkpoint = existingFinalFrame?.perSheetCheckpoints?.[sheetKey];
            return checkpoint?.kind === 'sheet_full'
                && checkpoint?.timeline?.kind === 'sheet_rebase'
                && checkpoint.timeline.activateAtMessageIndex === completedMessageIndex
                && checkpoint.timeline.afterSeq === getMaxFrameSequence_ACU(existingFinalFrame!)
                && getTableDataFingerprint_ACU(checkpoint.data) === getTableDataFingerprint_ACU(options.snapshotData[sheetKey]);
        });
        if (fallbackRunId && existingFallbackRunId === fallbackRunId && hasEquivalentTerminalRebases) {
            return {
                success: true,
                changed: false,
                clearedCount: 0,
                checkpointCount: options.targetSheetKeys.length,
                targetMessageIndex: rootMessageIndex,
            };
        }

        const snapshotIndices = [...new Set([rootMessageIndex, completedMessageIndex])];
        const chatUnchanged = captureChatPositions_ACU(chat);
        const snapshots = new Map(snapshotIndices.map(idx => [chat[idx], messageFieldSnapshot_ACU(chat[idx])] as const));

        try {
            const candidateChat = cloneCandidateChat_ACU(chat);
            const createdAt = Date.now();
            const rootMessage = candidateChat[rootMessageIndex];
            const rootContainer: Record<string, any> = ensureWritableIsolatedDataContainer_ACU(rootMessage);
            const rootTagData = rootContainer[options.isolationKey];
            const rootFrame: TableStorageFrameV2_ACU = isV2TagData_ACU(rootTagData)
                ? rootTagData.storageFrame
                : { version: 2, logEntries: [] };
            if (!isV2TagData_ACU(rootTagData)) {
                rootContainer[options.isolationKey] = { ...(rootTagData && typeof rootTagData === 'object' ? rootTagData : {}), _acu_storage_version: 2, storageFrame: rootFrame };
            }
            if (fallbackRequired) {
                const checkpointBuild = buildCanonicalFullCheckpoint_ACU({
                    createdAt,
                    reason: 'manual',
                    data: options.templateData as TableDataObject_ACU,
                    fallbackProvenance: {
                        version: 1,
                        kind: 'manual_refill_template_root',
                        runId: fallbackRunId!,
                        isolationKey: options.isolationKey,
                        targetSheetKeys: [...new Set(options.targetSheetKeys)].sort(),
                        rangeStartMessageIndex: normalizedIndices[0],
                        rangeEndMessageIndex: normalizedIndices[normalizedIndices.length - 1],
                        templateFingerprint,
                        createdAt,
                    },
                    context: { messageIndex: rootMessageIndex, isolationKey: options.isolationKey, reason: 'manual' },
                });
                if (!checkpointBuild.checkpoint) throw new Error(`手动重填最终快照提交失败：${checkpointBuild.error}`);
                rootFrame.checkpoint = checkpointBuild.checkpoint;
            }

            const finalMessage = candidateChat[completedMessageIndex];
            const finalContainer: Record<string, any> = ensureWritableIsolatedDataContainer_ACU(finalMessage);
            const finalTagData = finalContainer[options.isolationKey];
            const finalFrame: TableStorageFrameV2_ACU = isV2TagData_ACU(finalTagData)
                ? finalTagData.storageFrame
                : { version: 2, logEntries: [] };
            if (!isV2TagData_ACU(finalTagData)) {
                finalContainer[options.isolationKey] = { ...(finalTagData && typeof finalTagData === 'object' ? finalTagData : {}), _acu_storage_version: 2, storageFrame: finalFrame };
            }
            const perSheetCheckpoints = { ...(finalFrame.perSheetCheckpoints || {}) };
            const afterSeq = getMaxFrameSequence_ACU(finalFrame);
            for (const sheetKey of options.targetSheetKeys) {
                const checkpointBuild = buildCanonicalSheetCheckpoint_ACU({
                    createdAt,
                    reason: 'manual',
                    sheetKey,
                    data: cloneMessageFieldValue_ACU(options.snapshotData[sheetKey]) as Sheet_ACU,
                    scheduleSummary: { lastFilledAiFloor: completedAiFloor },
                    context: { messageIndex: completedMessageIndex, aiFloor: completedAiFloor, isolationKey: options.isolationKey, reason: 'manual' },
                });
                if (!checkpointBuild.checkpoint) {
                    throw new Error(`手动重填最终快照提交失败：${checkpointBuild.error}`);
                }
                perSheetCheckpoints[sheetKey] = {
                    ...checkpointBuild.checkpoint,
                    timeline: { kind: 'sheet_rebase', activateAtMessageIndex: completedMessageIndex, afterSeq },
                };
            }
            finalFrame.perSheetCheckpoints = perSheetCheckpoints;
            if (options.manualRefillSession) {
                finalContainer[options.isolationKey].manualRefillSessionV1 = options.manualRefillSession;
            }
            writeMessageIdentity_ACU(rootMessage, { enabled: settings_ACU.dataIsolationEnabled, code: settings_ACU.dataIsolationCode });
            writeMessageIdentity_ACU(finalMessage, { enabled: settings_ACU.dataIsolationEnabled, code: settings_ACU.dataIsolationCode });

            const replayed = await loadTableStateFromFramesV2Detailed_ACU(candidateChat, options.isolationKey, {
                updateRuntimeState: false,
                compatibilityMode: 'disabled',
            });
            if (!replayed || replayed.baseKind !== 'full_checkpoint') throw new Error('手动重填最终快照提交失败：候选聊天未能建立持久化 full checkpoint 回放基底。');
            if (replayed.requiresCheckpointConvergence || replayed.compatibilityRepairs?.length) {
                throw new Error('手动重填最终快照提交失败：候选聊天仍依赖临时 Sheet 补锚，必须先完成恢复收敛。');
            }
            for (const sheetKey of options.targetSheetKeys) {
                if (getTableDataFingerprint_ACU(replayed.data[sheetKey]) !== getTableDataFingerprint_ACU(options.snapshotData[sheetKey])) {
                    throw new Error(`手动重填最终快照提交失败：候选回放后的目标表 ${sheetKey} 与最终快照不一致。`);
                }
            }
            if (!chatUnchanged() || (options.manualRefillSession && getManualRefillChatFingerprint_ACU(
                chat, options.manualRefillSession.rangeEnd,
            ) !== options.manualRefillSession.chatFingerprint)) {
                throw new Error('手动重填最终快照提交失败：提交期间聊天被改动，已放弃写入。');
            }
            snapshotIndices.forEach(index => applyCandidateMessageFields_ACU(chat[index], candidateChat[index]));
            await saveChatToHostStrict_ACU();
            logDebug_ACU(`[手动重填最终快照] 已在 AI 楼层 #${completedMessageIndex} 为 ${options.targetSheetKeys.join(', ')} 写入末端 rebase${fallbackRequired ? '，并建立模板临时根' : ''}。`);
            return { success: true, changed: true, clearedCount: 0, checkpointCount: options.targetSheetKeys.length, targetMessageIndex: rootMessageIndex };
        } catch (error: any) {
            snapshots.forEach((snapshot, message) => restoreMessageFieldSnapshot_ACU(message, snapshot));
            return { success: false, changed: false, clearedCount: 0, checkpointCount: 0, targetMessageIndex: rootMessageIndex, error: error?.message || String(error || '手动重填最终快照提交失败。') };
        }
    });
}

export async function establishManualRefillTemplateRoot_ACU(options: {
    isolationKey: string;
    targetSheetKeys: string[];
    targetMessageIndices: number[];
    templateData: Record<string, any> | null;
    rollbackHandle?: ManualRefillRangeRollbackHandle_ACU | null;
}): Promise<{ success: boolean; changed: boolean; targetMessageIndex: number; error?: string }> {
    const { isolationKey, targetSheetKeys, targetMessageIndices, templateData, rollbackHandle } = options;
    if (!Array.isArray(targetSheetKeys) || targetSheetKeys.length === 0) {
        return { success: false, changed: false, targetMessageIndex: -1, error: '手动重填临时根建立必须指定目标表。' };
    }
    if (!templateData || typeof templateData !== 'object' || Array.isArray(templateData)) {
        return { success: false, changed: false, targetMessageIndex: -1, error: '手动重填临时根建立失败：缺少有效的冻结模板。' };
    }
    if (!templateData.mate || typeof templateData.mate !== 'object') {
        return { success: false, changed: false, targetMessageIndex: -1, error: '手动重填临时根建立失败：冻结模板缺少有效 mate 根元数据。' };
    }
    const missingTemplateSheet = targetSheetKeys.find(sheetKey => !templateData[sheetKey] || typeof templateData[sheetKey] !== 'object');
    if (missingTemplateSheet) {
        return { success: false, changed: false, targetMessageIndex: -1, error: `手动重填临时根建立失败：冻结模板缺少目标表 ${missingTemplateSheet}。` };
    }

    const chat = getChatArray_ACU();
    if (!Array.isArray(chat) || chat.length === 0) {
        return { success: false, changed: false, targetMessageIndex: -1, error: '聊天记录为空，无法建立手动重填临时根。' };
    }

    const normalizedIndices = [...new Set(targetMessageIndices.filter((idx): idx is number => Number.isInteger(idx) && idx >= 0 && idx < chat.length))].sort((a, b) => a - b);
    if (normalizedIndices.length === 0) {
        return { success: false, changed: false, targetMessageIndex: -1, error: '手动重填临时根建立失败：目标消息范围不含有效楼层。' };
    }

    const anchor = resolveManualRefillReplayAnchor_ACU(chat, isolationKey, normalizedIndices);
    if (anchor.fullCheckpointIndices.length > 0) {
        return { success: true, changed: false, targetMessageIndex: -1 };
    }
    const rootMessageIndex = anchor.fallbackRootIndex;
    if (rootMessageIndex < 0 || chat[rootMessageIndex]?.is_user) {
        return { success: false, changed: false, targetMessageIndex: -1, error: `手动重填临时根建立失败：找不到可承载临时根的 AI 楼层（fallbackRootIndex=${rootMessageIndex}）。` };
    }

    const templateFingerprint = getTableDataFingerprint_ACU(templateData);
    const fallbackRunId = `manual-refill:${isolationKey}:${normalizedIndices.join(',')}:${templateFingerprint}`;
    const createdAt = Date.now();
    const checkpointBuild = buildCanonicalFullCheckpoint_ACU({
        createdAt,
        reason: 'manual',
        data: templateData as TableDataObject_ACU,
        fallbackProvenance: {
            version: 1,
            kind: 'manual_refill_template_root',
            runId: fallbackRunId,
            isolationKey,
            targetSheetKeys: [...new Set(targetSheetKeys)].sort(),
            rangeStartMessageIndex: normalizedIndices[0],
            rangeEndMessageIndex: normalizedIndices[normalizedIndices.length - 1],
            templateFingerprint,
            createdAt,
        },
        context: { messageIndex: rootMessageIndex, isolationKey, reason: 'manual' },
    });
    if (!checkpointBuild.checkpoint) {
        return { success: false, changed: false, targetMessageIndex: -1, error: `手动重填临时根建立失败：${checkpointBuild.error}` };
    }

    const rootMessageBefore = chat[rootMessageIndex];
    const rootSnapshot = messageFieldSnapshot_ACU(rootMessageBefore);
    try {
        const candidateChat = cloneCandidateChat_ACU(chat);
        const rootMessage = candidateChat[rootMessageIndex];
        const rootContainer: Record<string, any> = ensureWritableIsolatedDataContainer_ACU(rootMessage);
        const rootTagData = rootContainer[isolationKey];
        const rootFrame: TableStorageFrameV2_ACU = isV2TagData_ACU(rootTagData)
            ? rootTagData.storageFrame
            : { version: 2, logEntries: [] };
        if (!isV2TagData_ACU(rootTagData)) {
            rootContainer[isolationKey] = { ...(rootTagData && typeof rootTagData === 'object' ? rootTagData : {}), _acu_storage_version: 2, storageFrame: rootFrame };
        }
        rootFrame.checkpoint = checkpointBuild.checkpoint;
        writeMessageIdentity_ACU(rootMessage, { enabled: settings_ACU.dataIsolationEnabled, code: settings_ACU.dataIsolationCode });

        const rootFingerprint = buildMessageIdentityFingerprint_ACU(rootMessageBefore);
        applyCandidateMessageFields_ACU(chat[rootMessageIndex], candidateChat[rootMessageIndex]);
        await saveChatToHostStrict_ACU();
        if (rollbackHandle && Array.isArray(rollbackHandle.entries)
            && !rollbackHandle.entries.some(entry => entry.index === rootMessageIndex)) {
            rollbackHandle.entries.push({ index: rootMessageIndex, snapshot: rootSnapshot, fingerprint: rootFingerprint });
        }
        logDebug_ACU(`[手动重填临时根] 已在 AI 楼层 #${rootMessageIndex} 为 ${targetSheetKeys.join(', ')} 建立模板临时根（runId=${fallbackRunId}）。`);
        return { success: true, changed: true, targetMessageIndex: rootMessageIndex };
    } catch (error: any) {
        restoreMessageFieldSnapshot_ACU(rootMessageBefore, rootSnapshot);
        const failureError = error?.message || String(error || '手动重填临时根建立异常。');
        logError_ACU('[手动重填临时根] 建立 strict save 失败，已原位恢复聊天内存状态:', error);
        return { success: false, changed: false, targetMessageIndex: -1, error: `手动重填临时根建立失败：${failureError}` };
    }
}


async function clearManualRefillSheetDataInRangeCore_ACU(
    targetMessageIndices: number[],
    targetSheetKeys: string[] | null,
    chatKey: string,
    options: ClearManualRefillSheetDataInRangeOptions_ACU = {},
): Promise<number> {
    if (!targetMessageIndices || targetMessageIndices.length === 0) return 0;
    if (!Array.isArray(targetSheetKeys) || targetSheetKeys.length === 0) {
        throw new Error('手动重填范围清理必须指定目标表。');
    }

    const chat = getChatArray_ACU();
    if (!chat || chat.length === 0) return 0;

    const isolationKey = getCurrentIsolationKey_ACU();
    const targetAliases = resolveSheetIdentityAliasesForClear_ACU(chat, isolationKey, targetSheetKeys, '手动重填预清理');
    const clearsSummaryOrOutline = tableListContainsSummaryOrOutline_ACU(targetAliases.sheetKeys);
    let clearedCount = 0;

    const normalizedIndices = targetMessageIndices.filter((idx): idx is number => Number.isInteger(idx) && idx >= 0 && idx < chat.length);
    const originalMessages = new Map(normalizedIndices.map(idx => [idx, chat[idx]] as const));
    const snapshots = new Map<number, ManualRefillMessageFieldSnapshot_ACU>();
    const fingerprints = new Map<number, string>();
    normalizedIndices.forEach(idx => {
        snapshots.set(idx, messageFieldSnapshot_ACU(chat[idx]));
        fingerprints.set(idx, buildMessageIdentityFingerprint_ACU(chat[idx]));
    });
    const vectorManifestsToDeleteAfterCommit: any[] = [];

    try {
        const candidateChat = cloneCandidateChat_ACU(chat);
        for (const idx of normalizedIndices) {
            const msg = candidateChat[idx];
            if (!msg || msg.is_user) continue;

            const changed = purgeSheetKeysFromMessageForIsolation_ACU(msg, isolationKey, targetAliases.sheetKeys, targetAliases.sqlTableNames);
            if (clearsSummaryOrOutline) {
                const isolatedData = msg?.TavernDB_ACU_IsolatedData;
                const tagData = isolatedData && typeof isolatedData === 'object' && !Array.isArray(isolatedData)
                    ? isolatedData[isolationKey]
                    : null;
                if (tagData && await deleteVectorIndexManifestFromTagData_ACU(tagData, { deleteExternal: false, onManifest: manifest => vectorManifestsToDeleteAfterCommit.push(manifest) })) {
                    logDebug_ACU(`[手动重填预清理] 已标记消息索引 ${idx} 上的交火向量索引外置文件引用待删除。`);
                }
            }
            if (changed) {
                clearedCount++;
                logDebug_ACU(`[手动重填预清理] 已清理消息索引 ${idx} 上选中表的范围内旧数据 (标签: ${isolationKey || '无'})`);
            }
        }

        const session = options.manualRefillSession;
        if (session) {
            const end = session.rangeEnd;
            if (session.chatKey !== chatKey || session.isolationKey !== isolationKey || !normalizedIndices.includes(end)
                || getManualRefillChatFingerprint_ACU(chat, end) !== session.chatFingerprint) {
                throw new Error('聊天内容已变化，已取消本次重填。');
            }
            const container = ensureWritableIsolatedDataContainer_ACU(candidateChat[end]);
            container[isolationKey] = { ...container[isolationKey], manualRefillSessionV1: session };
        }
        if (clearedCount > 0 || session) {
            // 清理和续跑记录须同时落盘。宿主保存失败时恢复原消息字段。
            normalizedIndices.forEach(idx => applyCandidateMessageFields_ACU(chat[idx], candidateChat[idx]));
            await saveChatToHostStrict_ACU();
            if (options.deferExternalVectorCleanup) {
                options.deferExternalVectorCleanup(vectorManifestsToDeleteAfterCommit);
            } else {
                await cleanupVectorIndexManifestsAfterCommit_ACU(vectorManifestsToDeleteAfterCommit);
            }
            options.onRollbackSnapshot?.({
                entries: normalizedIndices.map(index => ({ index, snapshot: snapshots.get(index)!, fingerprint: fingerprints.get(index) || '' })),
                sheetKeys: [...targetAliases.sheetKeys],
                chatKey,
            });
            logDebug_ACU(`[手动重填预清理] 共清理 ${clearedCount} 条消息的选中表范围内旧数据，聊天已严格保存。`);
        }
        return clearedCount;
    } catch (error: any) {
        snapshots.forEach((snapshot, idx) => restoreMessageFieldSnapshot_ACU(originalMessages.get(idx), snapshot));
        logError_ACU('[手动重填预清理] 清理 strict save 失败，已原位恢复聊天内存状态:', error);
        throw error;
    }
}

export async function clearManualRefillSheetDataInRange_ACU(
    targetMessageIndices: number[],
    targetSheetKeys: string[] | null = null,
    options: ClearManualRefillSheetDataInRangeOptions_ACU = {},
): Promise<number> {
    if (!Array.isArray(targetSheetKeys) || targetSheetKeys.length === 0) {
        throw new Error('手动重填范围清理必须指定目标表。');
    }
    const writeSet = targetSheetKeys.map(sheetKey => ({ kind: 'sheet' as const, sheetKey }));
    const chatKey = options.chatKey ?? String(currentChatFileIdentifier_ACU || 'current-chat');
    return runTableWriteTransaction_ACU({
        source: 'system_cleanup',
        reason: 'clearManualRefillSheetDataInRange',
        chatKey,
        isolationKey: getCurrentIsolationKey_ACU(),
        writeSet,
        maintenanceMode: 'exclusive',
        guardChatSwitch: true,
    }, () => clearManualRefillSheetDataInRangeCore_ACU(targetMessageIndices, targetSheetKeys, chatKey, options));
}

export async function rollbackManualRefillRangeSnapshotAtomic_ACU(
    handle: ManualRefillRangeRollbackHandle_ACU,
): Promise<{ success: boolean; restoredCount: number; skippedIndexes: number[]; error?: string }> {
    const entries = Array.isArray(handle?.entries) ? handle.entries : [];
    if (entries.length === 0) return { success: true, restoredCount: 0, skippedIndexes: [] };
    const chat = getChatArray_ACU();
    if (!chat || chat.length === 0) {
        return { success: false, restoredCount: 0, skippedIndexes: entries.map(entry => entry.index), error: '聊天记录为空，无法回滚手动重填清理。' };
    }
    const writeSet = Array.isArray(handle.sheetKeys) && handle.sheetKeys.length > 0
        ? handle.sheetKeys.map(sheetKey => ({ kind: 'sheet' as const, sheetKey }))
        : [{ kind: 'all' as const }];
    return runTableWriteTransaction_ACU({
        source: 'system_cleanup',
        reason: 'rollbackManualRefillSheetDataInRange',
        chatKey: handle.chatKey,
        isolationKey: getCurrentIsolationKey_ACU(),
        writeSet,
        maintenanceMode: 'exclusive',
        guardChatSwitch: true,
    }, async () => {
        let restoredCount = 0;
        const skippedIndexes: number[] = [];
        for (const entry of entries) {
            const message = chat[entry.index];
            const fingerprintMatches = !!message
                && isAiFloor_ACU(message)
                && buildMessageIdentityFingerprint_ACU(message) === entry.fingerprint;
            if (!fingerprintMatches) {
                skippedIndexes.push(entry.index);
                continue;
            }
            restoreMessageFieldSnapshot_ACU(message, entry.snapshot);
            restoredCount += 1;
        }
        const allRestored = skippedIndexes.length === 0;
        try {
            await saveChatToHostStrict_ACU();
            logDebug_ACU(`[手动重填回滚] 已按清理前快照恢复 ${restoredCount} 条消息的选中表数据并严格保存。`);
            const rootProblem = assertSingleActiveFullCheckpointV2_ACU(chat, getCurrentIsolationKey_ACU(), 'rollbackManualRefillRangeSnapshotAtomic');
            if (rootProblem && allRestored) {
                return { success: false, restoredCount, skippedIndexes, error: `回滚后整库根状态异常：${rootProblem}` };
            }
            return allRestored
                ? { success: true, restoredCount, skippedIndexes }
                : {
                    success: false,
                    restoredCount,
                    skippedIndexes,
                    error: `聊天在重填期间被改动：已恢复 ${restoredCount} 条，跳过 ${skippedIndexes.length} 个楼层（${skippedIndexes.join('、')}）——这些楼层不是清理时的原消息，未恢复以免把快照写到错误楼层上。`,
                };
        } catch (error: any) {
            return { success: false, restoredCount, skippedIndexes, error: error?.message || String(error || '手动重填清理回滚保存失败。') };
        }
    });
}

function resolveSheetIdentityAliasesForClear_ACU(
    chat: any[],
    isolationKey: string,
    targetSheetKeys: string[],
    logScope: string,
): { sheetKeys: string[]; sqlTableNames: string[] } {
    const aliases = collectSheetIdentityAliasesForPurge_ACU(chat, isolationKey, targetSheetKeys, currentJsonTableData_ACU as Record<string, any> | null);
    const requested = new Set(targetSheetKeys);
    const expandedKeys = aliases.sheetKeys.filter(sheetKey => !requested.has(sheetKey));
    if (expandedKeys.length > 0) {
        logDebug_ACU(`[${logScope}] 目标表 ${targetSheetKeys.join(', ')} 在历史中存在同名的其它 key 代，一并清理：${expandedKeys.join(', ')}；SQL 表名候选：${aliases.sqlTableNames.join(', ')}`);
    }
    return aliases;
}
