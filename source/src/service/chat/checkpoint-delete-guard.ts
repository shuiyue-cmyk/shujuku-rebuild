import {
    getChatArray_ACU,
    registerPostChatSaveListener_ACU,
    saveChatToHostStrict_ACU,
} from '../../data/gateways/chat-gateway';
import { ensureWritableIsolatedDataContainer_ACU, readIsolatedDataContainer_ACU, readIsolatedTagData_ACU } from '../../data/repositories/chat-message-data-repo';
import { normalizeCanonicalTableRows_ACU } from '../../shared/canonical-row-normalizer';
import { dedupeCompatTransitionRowIdentities_ACU } from '../table/compat-transition-checkpoint';
import type { CompatTransitionCheckpointRef_ACU, Spv79TransitionCheckpointRef_ACU } from '../table/compat-transition-checkpoint';
import { collectScheduleSummaryFromFramesV2_ACU, loadTableStateFromFramesV2Detailed_ACU, replayWithLegacyTolerances_ACU } from '../table/storage-frame-v2-replay';
import { getTableDataFingerprint_ACU } from '../table/table-data-upgrade-audit';
import { isV2TagData_ACU } from '../table/storage-strategy-resolver';
import { countAiFloors_ACU, isAiFloor_ACU } from '../../shared/ai-floor';
import { assertSingleActiveFullCheckpointV2_ACU } from '../table/storage-frame-v2-persist';
import {
  assertMaterialContinuationCheckpoint_ACU,
  captureMaterialCheckpointRecovery_ACU,
  graftMaterialContinuationCheckpoint_ACU,
  restoreMaterialCheckpointFields_ACU,
  snapshotMaterialCheckpointFields_ACU,
} from './material-checkpoint-sync';
import { runTableWriteTransaction_ACU } from '../table/table-write-transaction';
import { currentChatFileIdentifier_ACU, getCurrentIsolationKey_ACU } from '../runtime/state-manager';
import { deepClone_ACU, logError_ACU, logWarn_ACU } from '../../shared/utils';
import type {
    SummaryVectorIndexMirrorCheckpointV2_ACU,
    TableCheckpointScheduleSummaryV2_ACU,
    TableCheckpointV2_ACU,
    TableSheetCheckpointV2_ACU,
    TableStorageFrameV2_ACU,
} from '../table/storage-frame-v2-types';

interface CheckpointVaultFrameEntryArtifactSet_ACU {
    fullCheckpoint: TableCheckpointV2_ACU | null;
    perSheetCheckpoints: Record<string, TableSheetCheckpointV2_ACU> | null;
    summaryVectorCheckpoint: {
        sourceTableKey: string;
        checkpoint: SummaryVectorIndexMirrorCheckpointV2_ACU;
    } | null;
    spv79TransitionCheckpoint: any | null;
    compatTransitionCheckpoint: any | null;
}

interface CheckpointVaultFrameEntry_ACU extends CheckpointVaultFrameEntryArtifactSet_ACU {
    messageRef: any;
}

interface MaterialCheckpointVaultEntry_ACU {
    messageRef: any;
    continuation: { swipeId: string; snapshot: unknown } | null;
}

interface CheckpointVaultState_ACU {
    chatKey: string;
    entriesByIsolationKey: Map<string, CheckpointVaultFrameEntry_ACU[]>;
    materialEntries: MaterialCheckpointVaultEntry_ACU[];
    knownMessages: WeakSet<object>;
    originalMessagePositions: WeakMap<object, number>;
}

export interface CheckpointDeleteRecoveryResult_ACU {
    recovered: boolean;
    graftedCount: number;
    error?: string;
}

let vault_ACU: CheckpointVaultState_ACU | null = null;
let installed_ACU = false;

function hasEntries_ACU(record: Record<string, unknown> | null | undefined): boolean {
    return !!record && typeof record === 'object' && !Array.isArray(record) && Object.keys(record).length > 0;
}

function entryHasArtifacts_ACU(entry: CheckpointVaultFrameEntry_ACU): boolean {
    return !!entry.fullCheckpoint
        || hasEntries_ACU(entry.perSheetCheckpoints)
        || !!entry.summaryVectorCheckpoint
        || !!entry.spv79TransitionCheckpoint
        || !!entry.compatTransitionCheckpoint;
}

interface VaultArtifactHead_ACU {
    full: unknown;
    perSheetContainer: unknown;
    perSheetRefs: ReadonlyMap<string, unknown>;
    vectorFrame: unknown;
    vectorCheckpoint: unknown;
    vectorSourceTableKey: string;
    spv79: unknown;
    compat: unknown;
}

const EMPTY_REFS_ACU: ReadonlyMap<string, unknown> = new Map<string, unknown>();

function isSameArtifactHead_ACU(left: VaultArtifactHead_ACU, right: VaultArtifactHead_ACU): boolean {
    if (left.full !== right.full
        || left.perSheetContainer !== right.perSheetContainer
        || left.vectorFrame !== right.vectorFrame
        || left.vectorCheckpoint !== right.vectorCheckpoint
        || left.vectorSourceTableKey !== right.vectorSourceTableKey
        || left.spv79 !== right.spv79
        || left.compat !== right.compat) return false;
    if (left.perSheetRefs.size !== right.perSheetRefs.size) return false;
    for (const [sheetKey, ref] of left.perSheetRefs) {
        if (right.perSheetRefs.get(sheetKey) !== ref) return false;
    }
    return true;
}

function readPerSheetRefs_ACU(container: unknown): ReadonlyMap<string, unknown> {
    if (!hasEntries_ACU(container as Record<string, unknown> | null | undefined)) return EMPTY_REFS_ACU;
    const refs = new Map<string, unknown>();
    for (const [sheetKey, checkpoint] of Object.entries(container as Record<string, unknown>)) refs.set(sheetKey, checkpoint);
    return refs;
}

let vaultArtifactMemo_ACU = new WeakMap<object, { head: VaultArtifactHead_ACU; clones: CheckpointVaultFrameEntryArtifactSet_ACU }>();

function resolveVaultArtifacts_ACU(
    root: object,
    frame: TableStorageFrameV2_ACU | null,
    spv79: Spv79TransitionCheckpointRef_ACU | null,
    compat: CompatTransitionCheckpointRef_ACU | null,
): CheckpointVaultFrameEntryArtifactSet_ACU {
    const vectorFrame = frame?.summaryVectorIndexFrame && typeof frame.summaryVectorIndexFrame === 'object'
        ? frame.summaryVectorIndexFrame
        : null;
    const perSheetContainer = frame && hasEntries_ACU(frame.perSheetCheckpoints) ? frame.perSheetCheckpoints : null;
    const head: VaultArtifactHead_ACU = {
        full: frame?.checkpoint?.kind === 'full' ? frame.checkpoint : null,
        perSheetContainer,
        perSheetRefs: readPerSheetRefs_ACU(perSheetContainer),
        vectorFrame,
        vectorCheckpoint: vectorFrame?.checkpoint?.kind === 'vector_full' ? vectorFrame.checkpoint : null,
        vectorSourceTableKey: vectorFrame ? String(vectorFrame.sourceTableKey || '') : '',
        spv79: spv79 ?? null,
        compat: compat ?? null,
    };
    const memo = vaultArtifactMemo_ACU.get(root);
    if (memo && isSameArtifactHead_ACU(memo.head, head)) return memo.clones;

    const clones: CheckpointVaultFrameEntryArtifactSet_ACU = {
        fullCheckpoint: head.full ? deepClone_ACU(head.full as TableCheckpointV2_ACU) : null,
        perSheetCheckpoints: perSheetContainer
            ? deepClone_ACU(perSheetContainer as Record<string, TableSheetCheckpointV2_ACU>)
            : null,
        summaryVectorCheckpoint: head.vectorCheckpoint
            ? {
                sourceTableKey: head.vectorSourceTableKey,
                checkpoint: deepClone_ACU(head.vectorCheckpoint as SummaryVectorIndexMirrorCheckpointV2_ACU),
            }
            : null,
        spv79TransitionCheckpoint: head.spv79 ? deepClone_ACU(head.spv79) : null,
        compatTransitionCheckpoint: head.compat ? deepClone_ACU(head.compat) : null,
    };
    vaultArtifactMemo_ACU.set(root, { head, clones });
    return clones;
}

function resetVaultArtifactMemo_ACU(): void {
    vaultArtifactMemo_ACU = new WeakMap();
}

export function captureCheckpointVaultForCurrentChat_ACU(chatArg?: any[]): void {
    const chat = Array.isArray(chatArg) ? chatArg : getChatArray_ACU();
    const chatKey = String(currentChatFileIdentifier_ACU || '');
    const entriesByIsolationKey = new Map<string, CheckpointVaultFrameEntry_ACU[]>();
    const materialEntries: MaterialCheckpointVaultEntry_ACU[] = [];
    const knownMessages = new WeakSet<object>();
    const originalMessagePositions = new WeakMap<object, number>();

    for (const [index, message] of chat.entries()) {
        if (message && typeof message === 'object') {
            knownMessages.add(message);
            originalMessagePositions.set(message, index);
        }
        if (!message || message.is_user) continue;
        const continuation = captureMaterialCheckpointRecovery_ACU(message)?.continuation ?? null;
        if (continuation) materialEntries.push({ messageRef: message, continuation });

        const container = readIsolatedDataContainer_ACU(message);
        if (!container) continue;
        for (const [isolationKey, tagData] of Object.entries(container)) {
            if (!tagData || typeof tagData !== 'object') continue;
            const frame = isV2TagData_ACU(tagData) ? tagData.storageFrame : null;
            const spv79 = (tagData as any).spv79TransitionCheckpoint?.kind === 'spv79_duplicate_row_id_transition'
                ? (tagData as any).spv79TransitionCheckpoint : null;
            const compat = (tagData as any).compatTransitionCheckpoint?.kind === 'compat_replay_transition'
                ? (tagData as any).compatTransitionCheckpoint : null;
            if (!frame && !spv79 && !compat) continue;

            const entries = entriesByIsolationKey.get(isolationKey) || [];
            entries.push({ messageRef: message, ...resolveVaultArtifacts_ACU(tagData, frame, spv79, compat) });
            entriesByIsolationKey.set(isolationKey, entries);
        }
    }

    vault_ACU = { chatKey, entriesByIsolationKey, materialEntries, knownMessages, originalMessagePositions };
}

// 记录删楼当刻仍在的消息。之后可能已有新回复，重挂检查点时须排除这些后来追加的楼层。
export function noteMessagesPresentAtDeletion_ACU(): void {
    if (!vault_ACU || vault_ACU.chatKey !== String(currentChatFileIdentifier_ACU || '')) return;
    const chat = getChatArray_ACU();
    if (!Array.isArray(chat)) return;
    for (const message of chat) {
        if (message && typeof message === 'object') vault_ACU.knownMessages.add(message);
    }
}

export function resetCheckpointVault_ACU(): void {
    vault_ACU = null;
}

export function installCheckpointDeleteGuard_ACU(): void {
    if (installed_ACU) return;
    installed_ACU = true;
    registerPostChatSaveListener_ACU(() => {
        try {
            captureCheckpointVaultForCurrentChat_ACU();
        } catch (error: any) {
            logWarn_ACU('[删楼守卫] post-save 保管库同步失败:', error?.message || error);
        }
    });
}

function ensureTargetFrame_ACU(message: any, isolationKey: string): TableStorageFrameV2_ACU {
    const container: Record<string, any> = ensureWritableIsolatedDataContainer_ACU(message);
    if (!container[isolationKey] || typeof container[isolationKey] !== 'object') {
        container[isolationKey] = {};
    }
    const tagData = container[isolationKey];
    if (!isV2TagData_ACU(tagData)) {
        tagData.storageFrame = { version: 2, logEntries: [] } satisfies TableStorageFrameV2_ACU;
        tagData._acu_storage_version = 2;
    }
    return tagData.storageFrame;
}

interface GraftPlanItem_ACU {
    entry: CheckpointVaultFrameEntry_ACU;
    isolationKey: string;
    vaultIndex: number;
}

function findGraftTargetMessage_ACU(
    chat: any[],
    presentMessages: Set<any>,
    entries: CheckpointVaultFrameEntry_ACU[],
    lostIndex: number,
    isolationKey: string,
    knownMessages: WeakSet<object>,
): { message: any; absorbedEarlierFrame: boolean } | null {
    for (let i = lostIndex + 1; i < entries.length; i += 1) {
        const candidate = entries[i];
        if (!presentMessages.has(candidate.messageRef)) continue;
        const tagData = readIsolatedTagData_ACU(candidate.messageRef, isolationKey);
        if (isV2TagData_ACU(tagData)) {
            return { message: candidate.messageRef, absorbedEarlierFrame: false };
        }
    }
    for (let i = chat.length - 1; i >= 0; i -= 1) {
        const message = chat[i];
        if (!message || message.is_user || !knownMessages.has(message)) continue;
        const tagData = readIsolatedTagData_ACU(message, isolationKey);
        const hasEarlierFrame = isV2TagData_ACU(tagData) && tagData.storageFrame.logEntries.length > 0;
        return { message, absorbedEarlierFrame: hasEarlierFrame };
    }
    return null;
}

function capRecoveredSchedule_ACU(summary: TableCheckpointScheduleSummaryV2_ACU, maxAiFloor: number): void {
    for (const field of ['lastFilledAiFloor', 'lastChangedAiFloor'] as const) {
        const value = summary[field];
        if (value === undefined || value <= maxAiFloor) continue;
        if (maxAiFloor > 0) summary[field] = maxAiFloor;
        else delete summary[field];
    }
}

interface RebuiltTransition_ACU {
    targetMessage: any;
    checkpoint: Record<string, any>;
}

async function rebuildDeletedTransition_ACU(
    survivingChat: any[],
    isolationKey: string,
    targetMessage: any,
): Promise<RebuiltTransition_ACU> {
    const tolerant = await replayWithLegacyTolerances_ACU(survivingChat, isolationKey);
    if (tolerant.toleranceReport.identityRemaps.length > 0) {
        throw new Error(`[删楼守卫] isolationKey=[${isolationKey || '无标签'}] 的幸存历史含身份归并，无法安全重建过渡根。`);
    }

    const data = dedupeCompatTransitionRowIdentities_ACU(tolerant.data).data;
    const normalization = normalizeCanonicalTableRows_ACU(data);
    if (normalization.errors.length > 0 || normalization.removedRows.length > 0) {
        throw new Error(`[删楼守卫] isolationKey=[${isolationKey || '无标签'}] 的幸存历史无法通过 canonical 行校验，拒绝重建过渡根。`);
    }

    let scheduleSummary: Record<string, any> | undefined;
    try {
        scheduleSummary = collectScheduleSummaryFromFramesV2_ACU(survivingChat, isolationKey);
    } catch (_) {
        scheduleSummary = undefined;
    }

    return {
        targetMessage,
        checkpoint: {
            version: 1,
            kind: 'compat_replay_transition',
            createdAt: Date.now(),
            data: deepClone_ACU(data),
            cutoff: tolerant.cutoff,
            ...(scheduleSummary === undefined ? {} : { scheduleSummary }),
            tolerances: ['delete_recovery_rebuild'],
        },
    };
}

export async function recoverLostCheckpointsAfterMessageDeletion_ACU(): Promise<CheckpointDeleteRecoveryResult_ACU> {
    const chat = getChatArray_ACU();
    const chatKey = String(currentChatFileIdentifier_ACU || '');
    if (!vault_ACU || vault_ACU.chatKey !== chatKey || !Array.isArray(chat) || chat.length === 0) {
        return { recovered: false, graftedCount: 0 };
    }

    const presentMessages = new Set<any>(chat);
    const lostItems: GraftPlanItem_ACU[] = [];
    for (const [isolationKey, entries] of vault_ACU.entriesByIsolationKey) {
        entries.forEach((entry, vaultIndex) => {
            if (presentMessages.has(entry.messageRef)) return;
            if (!entryHasArtifacts_ACU(entry)) return;
            lostItems.push({ entry, isolationKey, vaultIndex });
        });
    }
    const presentMessagesForVault = presentMessages;
    const hasLostMaterial = (vault_ACU.materialEntries || []).some(entry => !presentMessagesForVault.has(entry.messageRef) && !!entry.continuation);
    if (lostItems.length === 0 && !hasLostMaterial) return { recovered: false, graftedCount: 0 };

    return runTableWriteTransaction_ACU({
        source: 'system_cleanup',
        reason: 'message_delete_checkpoint_recovery',
        isolationKey: getCurrentIsolationKey_ACU(),
        writeSet: [{ kind: 'all' }],
        maintenanceMode: 'exclusive',
        guardChatSwitch: true,
    }, async (): Promise<CheckpointDeleteRecoveryResult_ACU> => {
        if (getChatArray_ACU() !== chat || String(currentChatFileIdentifier_ACU || '') !== chatKey) {
            return { recovered: false, graftedCount: 0 };
        }
        const snapshots = new Map<any, string | undefined>();
        const snapshotTarget = (message: any): void => {
            if (snapshots.has(message)) return;
            const field = message.TavernDB_ACU_IsolatedData;
            snapshots.set(message, field === undefined ? undefined : JSON.stringify(field));
        };
        const restoreSnapshots = (): void => {
            for (const [message, serialized] of snapshots) {
                if (serialized === undefined) delete message.TavernDB_ACU_IsolatedData;
                else message.TavernDB_ACU_IsolatedData = JSON.parse(serialized);
            }
        };

        let graftedCount = 0;
        const affectedIsolationKeys = new Set<string>();
        const survivingChat = deepClone_ACU(chat);
        const transitionTargets = new Map<string, any>();
        const materialSnapshots = snapshotMaterialCheckpointFields_ACU(chat);
        const graftTargetByLostMessage = new Map<any, any>();
        try {
            for (const item of [...lostItems].reverse()) {
                const { entry, isolationKey, vaultIndex } = item;
                const entries = vault_ACU!.entriesByIsolationKey.get(isolationKey)!;
                const target = findGraftTargetMessage_ACU(chat, presentMessages, entries, vaultIndex, isolationKey, vault_ACU!.knownMessages);
                if (!target) {
                    if (entry.spv79TransitionCheckpoint || entry.compatTransitionCheckpoint) {
                        throw new Error(`[删楼守卫] isolationKey=[${isolationKey || '无标签'}] 的丢失过渡根无处重建，拒绝保存。`);
                    }
                    logError_ACU(`[删楼守卫] isolationKey=[${isolationKey || '无标签'}] 的丢失 checkpoint 无处嫁接（聊天里没有删楼前就在的非用户楼层），保留保管库等待下次机会。`);
                    continue;
                }
                graftTargetByLostMessage.set(entry.messageRef, target.message);
                const positions = vault_ACU!.originalMessagePositions;
                const isBackwardGraft = (positions.get(target.message) ?? Infinity) < (positions.get(entry.messageRef) ?? Infinity);
                const existingTag = readIsolatedTagData_ACU(target.message, isolationKey);
                const existingFrame = isV2TagData_ACU(existingTag) ? existingTag.storageFrame : null;
                const fullToGraft = existingFrame?.checkpoint?.kind !== 'full'
                    && !(isBackwardGraft && (entry.fullCheckpoint?.reason === 'init' || entry.fullCheckpoint?.reason === 'manual'))
                    ? entry.fullCheckpoint : null;
                const sheetsToGraft = Object.entries(entry.perSheetCheckpoints ?? {}).filter(([sheetKey, checkpoint]) =>
                    !existingFrame?.perSheetCheckpoints?.[sheetKey]
                    && !(isBackwardGraft && (checkpoint.reason === 'manual' || checkpoint.timeline?.kind === 'sheet_rebase')));
                const vectorToGraft = existingFrame?.summaryVectorIndexFrame?.checkpoint ? null : entry.summaryVectorCheckpoint;
                if (!fullToGraft && sheetsToGraft.length === 0 && !vectorToGraft
                    && !entry.spv79TransitionCheckpoint && !entry.compatTransitionCheckpoint) continue;

                snapshotTarget(target.message);
                const frame = ensureTargetFrame_ACU(target.message, isolationKey);
                const targetIndex = chat.indexOf(target.message);
                const survivingAiFloor = isBackwardGraft ? countAiFloors_ACU(chat.slice(0, targetIndex + 1)) : 0;

                if (target.absorbedEarlierFrame && fullToGraft && frame.logEntries.length > 0) {
                    logWarn_ACU(`[删楼守卫] 嫁接楼层 #${targetIndex} 携带更早的增量帧；其 logs 已被恢复的 full checkpoint 吸收，清空以保持回放顺序正确。`);
                    frame.logEntries = [];
                }

                if (fullToGraft) {
                    const cloned = deepClone_ACU(fullToGraft);
                    if (isBackwardGraft) {
                        for (const summary of Object.values(cloned.scheduleSummary ?? {})) {
                            capRecoveredSchedule_ACU(summary, survivingAiFloor);
                        }
                    }
                    frame.checkpoint = cloned;
                    graftedCount += 1;
                    logWarn_ACU(`[删楼守卫] 被删楼层携带的回放根（reason=${fullToGraft.reason}）已嫁接到楼层 #${targetIndex}（isolationKey=[${isolationKey || '无标签'}]）。`);
                }

                if (vectorToGraft?.checkpoint) {
                    if (!frame.summaryVectorIndexFrame || typeof frame.summaryVectorIndexFrame !== 'object') {
                        frame.summaryVectorIndexFrame = {
                            version: 3,
                            sourceTableKey: vectorToGraft.sourceTableKey,
                            logEntries: [],
                        };
                    }
                    frame.summaryVectorIndexFrame = {
                        ...frame.summaryVectorIndexFrame,
                        sourceTableKey: vectorToGraft.sourceTableKey || frame.summaryVectorIndexFrame.sourceTableKey,
                        checkpoint: deepClone_ACU(vectorToGraft.checkpoint),
                    };
                    graftedCount += 1;
                    logWarn_ACU(`[删楼守卫] 被删楼层携带的向量 checkpoint 已嫁接到楼层 #${targetIndex}。`);
                }

                for (const [sheetKey, checkpoint] of sheetsToGraft) {
                    const cloned = deepClone_ACU(checkpoint);
                    if (cloned.timeline) {
                        cloned.timeline = { ...cloned.timeline, activateAtMessageIndex: targetIndex, afterSeq: 0 };
                    }
                    if (isBackwardGraft && cloned.scheduleSummary) {
                        capRecoveredSchedule_ACU(cloned.scheduleSummary, survivingAiFloor);
                    }
                    frame.perSheetCheckpoints = { ...(frame.perSheetCheckpoints || {}), [sheetKey]: cloned };
                    graftedCount += 1;
                    logWarn_ACU(`[删楼守卫] 被删楼层携带的 ${sheetKey} per-sheet checkpoint（timeline=${checkpoint.timeline?.kind || 'legacy'}）已嫁接到楼层 #${targetIndex}。`);
                }

                if (entry.spv79TransitionCheckpoint || entry.compatTransitionCheckpoint) {
                    transitionTargets.set(isolationKey, target.message);
                }
                affectedIsolationKeys.add(isolationKey);
            }

            const rebuiltTransitions = new Map<string, RebuiltTransition_ACU>();
            for (const [isolationKey, targetMessage] of transitionTargets) {
                const rebuilt = await rebuildDeletedTransition_ACU(survivingChat, isolationKey, targetMessage);
                rebuiltTransitions.set(isolationKey, rebuilt);
                const isolatedData = targetMessage.TavernDB_ACU_IsolatedData;
                const tagData = isolatedData[isolationKey];
                delete tagData.spv79TransitionCheckpoint;
                delete tagData.compatTransitionCheckpoint;
                tagData.compatTransitionCheckpoint = rebuilt.checkpoint;
                graftedCount += 1;
                logWarn_ACU(`[删楼守卫] isolationKey=[${isolationKey || '无标签'}] 的过渡根已按幸存历史重建并校验 cutoff。`);
            }

            for (const [isolationKey, rebuilt] of rebuiltTransitions) {
                const tagData = rebuilt.targetMessage.TavernDB_ACU_IsolatedData[isolationKey];
                const replay = await loadTableStateFromFramesV2Detailed_ACU(chat, isolationKey, {
                    updateRuntimeState: false,
                    compatibilityMode: 'disabled',
                });
                if (!replay || getTableDataFingerprint_ACU(replay.data) !== getTableDataFingerprint_ACU(tagData.compatTransitionCheckpoint.data)) {
                    throw new Error(`[删楼守卫] isolationKey=[${isolationKey || '无标签'}] 的重建过渡根严格回放校验失败，拒绝保存。`);
                }
            }

            const presentMessagesForMaterial = new Set<any>(chat);
            let skippedNoTargetCount = 0;
            for (let lostIndex = vault_ACU!.materialEntries.length - 1; lostIndex >= 0; lostIndex -= 1) {
                const material = vault_ACU!.materialEntries[lostIndex];
                if (presentMessagesForMaterial.has(material.messageRef)) continue;
                if (!material.continuation) continue;
                const preferred = graftTargetByLostMessage.get(material.messageRef);
                let targetMessage = preferred && isAiFloor_ACU(preferred) ? preferred : undefined;
                if (!targetMessage) {
                    for (let index = lostIndex + 1; index < vault_ACU!.materialEntries.length; index += 1) {
                        const candidate = vault_ACU!.materialEntries[index];
                        if (presentMessagesForMaterial.has(candidate.messageRef) && isAiFloor_ACU(candidate.messageRef)) {
                            targetMessage = candidate.messageRef;
                            break;
                        }
                    }
                }
                if (!targetMessage) {
                    for (let index = chat.length - 1; index >= 0; index -= 1) {
                        if (isAiFloor_ACU(chat[index]) && vault_ACU!.knownMessages.has(chat[index])) {
                            targetMessage = chat[index];
                            break;
                        }
                    }
                }
                if (!targetMessage) {
                    skippedNoTargetCount += 1;
                    continue;
                }
                if (graftMaterialContinuationCheckpoint_ACU(targetMessage, material.continuation)) graftedCount += 1;
            }

            if (graftedCount === 0) {
                if (skippedNoTargetCount > 0) {
                    logWarn_ACU(`[删楼守卫] ${skippedNoTargetCount} 份续写基线无处嫁接（聊天里没有可承载基线的 AI 楼层），本次已丢弃；若随后发生任何一次聊天保存，保管库会按现存楼层重建，该基线不再可恢复。`);
                }
                return { recovered: false, graftedCount: 0 };
            }

            for (const isolationKey of affectedIsolationKeys) {
                const violation = assertSingleActiveFullCheckpointV2_ACU(chat, isolationKey, 'delete_recovery');
                if (violation) throw new Error(violation);
            }
            const continuationViolation = assertMaterialContinuationCheckpoint_ACU(chat);
            if (continuationViolation) throw new Error(continuationViolation);

            await saveChatToHostStrict_ACU();
            captureCheckpointVaultForCurrentChat_ACU(chat);
            logWarn_ACU(`[删楼守卫] 删楼 checkpoint 前移恢复完成：共嫁接 ${graftedCount} 个产物${skippedNoTargetCount > 0 ? `；另有 ${skippedNoTargetCount} 份续写基线因聊天里没有可承载的 AI 楼层而被丢弃` : ''}。`);
            return { recovered: true, graftedCount };
        } catch (error: any) {
            restoreSnapshots();
            restoreMaterialCheckpointFields_ACU(chat, materialSnapshots);
            const message = error?.message || String(error || '删楼 checkpoint 恢复失败。');
            logError_ACU(`[删楼守卫] 删楼 checkpoint 前移恢复失败，已回滚改动（保管库保留，下次删楼事件重试）：${message}`);
            return { recovered: false, graftedCount: 0, error: message };
        }
    });
}

export function __getCheckpointVaultForTests_ACU(): { chatKey: string; isolationKeys: string[]; entryCounts: Record<string, number> } | null {
    if (!vault_ACU) return null;
    const entryCounts: Record<string, number> = {};
    for (const [key, entries] of vault_ACU.entriesByIsolationKey) entryCounts[key] = entries.length;
    return { chatKey: vault_ACU.chatKey, isolationKeys: [...vault_ACU.entriesByIsolationKey.keys()], entryCounts };
}

export function __resetCheckpointDeleteGuardForTests_ACU(): void {
    vault_ACU = null;
    installed_ACU = false;
    resetVaultArtifactMemo_ACU();
}
