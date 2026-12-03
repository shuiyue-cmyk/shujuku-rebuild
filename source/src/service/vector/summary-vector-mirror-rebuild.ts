/**
 * service/vector/summary-vector-mirror-rebuild.ts — 统一重建路径
 *
 * replay/checkpoint.data 取 C 时刻 rowId 集合；与当前纪要表对得上则只索引 C。
 * C 为空或对不上时把当前纪要表写入 vector_full（否则没有 table entry 可挂 delta）。
 * 写 checkpoint@C → 清 C..H 旧 delta → strict save → 立刻 flush 补仍未镜像的 C..H。
 * rebuild_repair 复用当前 head 中读回校验通过的 refs；initial / rebuild_user 全量 embedding。
 */

import { createEmbeddings_ACU, isVectorEmbeddingError_ACU } from '../../data/gateways/vector-embedding-gateway';
import {
    executeEmbeddingBatchPlan_ACU,
    planEmbeddingBatches_ACU,
} from './summary-vector-embedding-batches';
import { EmbeddingBatchExecutionError_ACU } from './summary-vector-embedding-batches';

import { saveChatToHostStrict_ACU } from '../../data/gateways/chat-gateway';
import { getChatArray_ACU } from '../../data/gateways/chat-gateway';
import { currentChatFileIdentifier_ACU, getCurrentIsolationKey_ACU } from '../runtime/state-manager';
import { isV2TagData_ACU } from '../table/storage-strategy-resolver';
import { captureTableRuntimeRevisionForWriteSet_ACU, runTableWriteTransaction_ACU } from '../table/table-write-transaction';
import { getTableDataFingerprint_ACU } from '../table/table-data-upgrade-audit';
import type {
    SummaryVectorChunkRef_ACU,
    SummaryVectorEmbeddingIdentity_ACU,
    SummaryVectorIndexMirrorCheckpointV2_ACU,
    SummaryVectorIndexMirrorFrameV2_ACU,
    SummaryVectorPackRef_ACU,
    TableStorageFrameV2_ACU,
} from '../table/storage-frame-v2-types';
import { mapWithBoundedConcurrency_ACU } from '../../shared/bounded-concurrency';
import { captureChatPositions_ACU } from '../../shared/chat-positions';
import { logDebug_ACU, logWarn_ACU } from '../../shared/utils';
import { normalizeSummaryVectorIndexScope_ACU } from '../../shared/summary-vector-index-scope';
import { buildPreparedRows_ACU, buildRowChunkTexts_ACU, findSummaryTable_ACU } from './summary-vector-index-archive-service';
import { getEffectiveSummaryVectorIndexConfig_ACU, validateSummaryVectorIndexConfig_ACU } from './vector-memory-config';
import {
    assertSummaryVectorMirrorFrameInvariantsV2_ACU,
    collectSummaryVectorMirrorFrameRefs_ACU,
    computeSummaryVectorMirrorCheckpointRevision_ACU,
    isSummaryVectorEmbeddingIdentity_ACU,
    locateSummaryVectorMirrorBase_ACU,
    resolveSummaryVectorMirrorHead_ACU,
} from './summary-vector-mirror-resolver';
import {
    discardSummaryVectorMirrorPreparedFiles_ACU,
    encodeSummaryVectorMirrorVector_ACU,
    finalizeSummaryVectorMirrorFiles_ACU,
    loadSummaryVectorMirrorManifest_ACU,
    loadSummaryVectorMirrorPack_ACU,
    persistSummaryVectorMirrorManifestPrepared_ACU,
    persistSummaryVectorMirrorPackPrepared_ACU,
} from './summary-vector-mirror-storage';
import {
    buildCurrentSummaryVectorEmbeddingIdentity_ACU,
    flushSummaryVectorMirrorNow_ACU,
} from './summary-vector-mirror-writer';
import { runScopedRetentionGcAfterFlush_ACU } from './summary-vector-index-chat-deletion-gc';
import type { SummaryVectorIndexContentPackChunk_ACU, SummaryVectorIndexExternalFileRef_ACU } from './summary-vector-index-types';
import { createSummaryVectorMirrorUndoLog_ACU, type SummaryVectorMirrorUndoLog_ACU } from './summary-vector-mirror-undo';

/**
 * 重建 / 修复一律直读盘上文件，不走镜像内存缓存：缓存会让外部删掉的文件在本次会话里看起来仍可读，
 * 修复据此「复用」一个已不存在的 pack，刷新后召回就会缺块。重建是低频操作，正确性优先。
 */
const FRESH_READ_ACU = { fresh: true } as const;

export type SummaryVectorMirrorRebuildReason_ACU = 'initial' | 'rebuild_user' | 'rebuild_repair';

export interface SummaryVectorMirrorRebuildResult_ACU {
    success: boolean;
    skipped: boolean;
    indexedRowCount: number;
    skippedRowCount: number;
    chunkCount: number;
    reason?: string;
    /** 失败可重试性（与归档路径同口径）：凭据/请求/协议契约类错误为 terminal，重试无意义。 */
    retryability?: 'retryable' | 'terminal';
    errors: string[];
}

function emptyResult_ACU(partial: Partial<SummaryVectorMirrorRebuildResult_ACU>): SummaryVectorMirrorRebuildResult_ACU {
    return {
        success: false,
        skipped: false,
        indexedRowCount: 0,
        skippedRowCount: 0,
        chunkCount: 0,
        errors: [],
        ...partial,
    };
}

function inspectCheckpointRowIds_ACU(sheet: any): { rowIds: string[]; duplicates: string[]; emptyCount: number } {
    const content = Array.isArray(sheet?.content) ? sheet.content : [];
    const header = Array.isArray(content[0]) ? content[0] : [];
    const indexColIdx = header.findIndex((cell: unknown) => String(cell ?? '').trim() === '编码索引');
    const seen = new Set<string>();
    const rowIds: string[] = [];
    const duplicates: string[] = [];
    let emptyCount = 0;
    for (let index = 1; index < content.length; index += 1) {
        const row = content[index];
        const physicalId = String(row?.[0] ?? '').trim();
        const indexCode = indexColIdx >= 0 ? String(row?.[indexColIdx] ?? '').trim() : '';
        const rowId = physicalId || indexCode;
        if (!rowId) {
            emptyCount += 1;
            continue;
        }
        if (seen.has(rowId)) {
            if (!duplicates.includes(rowId)) duplicates.push(rowId);
            continue;
        }
        seen.add(rowId);
        rowIds.push(rowId);
    }
    return { rowIds, duplicates, emptyCount };
}

/**
 * 重建纳入 vector_full 的 rowId 集合。
 * C 与当前表能对上时只吃 C（V2 不变量）；对不上或 C 为空时，用当前纪要表 seed，
 * 否则空 C + 看不到 table entry 的 H 行会永远变成 0 行索引。
 */
export function selectRebuildSourceRowIds_ACU(options: {
    checkpointRowIds: string[];
    preparedRowIds: string[];
}): { rowIds: string[]; seededFromLiveTable: boolean } {
    const prepared = options.preparedRowIds
        .map((rowId) => String(rowId || '').trim())
        .filter(Boolean);
    const preparedSet = new Set(prepared);
    const matched = options.checkpointRowIds
        .map((rowId) => String(rowId || '').trim())
        .filter((rowId) => rowId && preparedSet.has(rowId));
    if (matched.length > 0) {
        return { rowIds: matched, seededFromLiveTable: false };
    }
    if (prepared.length > 0) {
        return { rowIds: prepared, seededFromLiveTable: true };
    }
    return { rowIds: [], seededFromLiveTable: false };
}

export type SummaryVectorMirrorRowRemovalSnapshot_ACU =
    | { kind: 'none' }
    | {
        kind: 'ready';
        /** 拍快照时的聊天：发布按它定 scope、进事务核对，切了聊天就拒绝，不把这边的剩余行发到别的聊天。 */
        chatKey: string;
        sourceTableKey: string;
        embedding: SummaryVectorEmbeddingIdentity_ACU;
        rows: Array<{ rowId: string; chunks: SummaryVectorChunkRef_ACU[] }>;
        packRefs: SummaryVectorPackRef_ACU[];
        /** 快照拍摄时源表 full checkpoint 的指纹。derived_metadata 提交不 bump 修订号，发布事务只能用内容指纹检出快照后的并发行写。 */
        expectedBaseFingerprint: string;
    };

/** 从当前 head 去掉清理范围内的 rowId，保留仍有 chunk 的行。 */
export function selectRetainedVectorMirrorRows_ACU(
    head: Iterable<[string, SummaryVectorChunkRef_ACU[]]>,
    excludedRowIds: Iterable<string>,
): Array<{ rowId: string; chunks: SummaryVectorChunkRef_ACU[] }> {
    const excluded = new Set(
        [...excludedRowIds].map((rowId) => String(rowId || '').trim()).filter(Boolean),
    );
    return [...head]
        .map(([rowId, chunks]) => ({
            rowId: String(rowId || '').trim(),
            chunks: Array.isArray(chunks) ? chunks.map((chunk) => ({ ...chunk })) : [],
        }))
        .filter((row) => row.rowId && !excluded.has(row.rowId) && row.chunks.length > 0)
        .sort((left, right) => left.rowId.localeCompare(right.rowId));
}

/**
 * 清表前拍摄 V2 head。reload / 模板临时根之后旧 fingerprint 对不上，不能再 resolve。
 */
export async function snapshotSummaryVectorMirrorExcludingRows_ACU(options: {
    excludedRowIds: string[];
    sourceTableKey?: string;
}): Promise<SummaryVectorMirrorRowRemovalSnapshot_ACU> {
    const chat = getChatArray_ACU();
    const chatKey = String(currentChatFileIdentifier_ACU || 'current-chat');
    const sourceTableKey = String(options.sourceTableKey || findSummaryTable_ACU()?.summaryKey || '').trim();
    if (!Array.isArray(chat) || !sourceTableKey) return { kind: 'none' };

    const head = await resolveSummaryVectorMirrorHead_ACU({
        chat,
        isolationKey: getCurrentIsolationKey_ACU(),
        sourceTableKey,
        loadManifest: (ref) => loadSummaryVectorMirrorManifest_ACU(ref, FRESH_READ_ACU),
    });
    if (head.status !== 'ok' || !head.checkpoint || !isSummaryVectorEmbeddingIdentity_ACU(head.checkpoint.embedding)) {
        return { kind: 'none' };
    }

    const rows = selectRetainedVectorMirrorRows_ACU(head.head, options.excludedRowIds);
    const usedPackHashes = new Set(rows.flatMap((row) => row.chunks.map((chunk) => chunk.packHash)));
    const baseAtCapture = locateSummaryVectorMirrorBase_ACU(chat, getCurrentIsolationKey_ACU());
    return {
        kind: 'ready',
        chatKey,
        sourceTableKey,
        embedding: { ...head.checkpoint.embedding },
        rows,
        packRefs: head.packRefs.filter((ref) => usedPackHashes.has(ref.packHash)).map((ref) => ({ ...ref })),
        expectedBaseFingerprint: baseAtCapture?.frame.checkpoint?.kind === 'full'
            ? getTableDataFingerprint_ACU(baseAtCapture.frame.checkpoint.data)
            : '',
    };
}

async function stripSummaryVectorMirrorFrames_ACU(
    chat: any[],
    isolationKey: string,
    sourceTableKey: string,
    chatKey?: string,
): Promise<void> {
    await runTableWriteTransaction_ACU({
        source: 'vector_mirror',
        reason: 'summary_vector_mirror_strip',
        revisionImpact: 'derived_metadata',
        chatKey,
        guardChatSwitch: true,
        isolationKey,
        writeSet: [{ kind: 'sheet', sheetKey: sourceTableKey }],
        workingDataMode: 'none',
    }, async (ctx) => {
        ctx.assertFresh?.('vector_mirror_strip:before_write');
        await ctx.runCommit(async () => {
            for (const ref of collectSummaryVectorMirrorFrameRefs_ACU(chat, isolationKey)) {
                if (ref.frame.summaryVectorIndexFrame) {
                    delete ref.frame.summaryVectorIndexFrame;
                }
            }
            await saveChatToHostStrict_ACU();
        });
    });
}

/**
 * reload 之后把清表前拍下的剩余行发布到当前 C。
 * 剩余可以为空，但必须沿用旧 embedding（dimension>0），禁止写出非法空 checkpoint。
 */
export async function publishSummaryVectorMirrorRowRemovalSnapshot_ACU(
    snapshot: SummaryVectorMirrorRowRemovalSnapshot_ACU | null | undefined,
): Promise<SummaryVectorMirrorRebuildResult_ACU> {
    if (!snapshot || snapshot.kind === 'none') {
        return emptyResult_ACU({ success: true, skipped: true, reason: 'no_mirror' });
    }

    const chat = getChatArray_ACU();
    if (!Array.isArray(chat) || chat.length === 0) {
        return emptyResult_ACU({ success: true, skipped: true, reason: 'chat_empty' });
    }
    const isolationKey = getCurrentIsolationKey_ACU();
    const chatKey = String(currentChatFileIdentifier_ACU || 'current-chat');
    const chatPositions = captureChatPositions_ACU(chat);
    const isCurrent = () => getChatArray_ACU() === chat && chatPositions()
        && String(currentChatFileIdentifier_ACU || 'current-chat') === chatKey && getCurrentIsolationKey_ACU() === isolationKey;
    const base = locateSummaryVectorMirrorBase_ACU(chat, isolationKey);
    if (!base || base.frame.checkpoint?.kind !== 'full') {
        return emptyResult_ACU({ reason: 'unsupported_replay_base', errors: ['表格基底不是 full checkpoint。'] });
    }

    if (!isSummaryVectorEmbeddingIdentity_ACU(snapshot.embedding)) {
        try {
            await stripSummaryVectorMirrorFrames_ACU(chat, isolationKey, snapshot.sourceTableKey, snapshot.chatKey);
            return emptyResult_ACU({ success: true, skipped: false, reason: 'invalid_embedding_stripped' });
        } catch (error: any) {
            return emptyResult_ACU({
                reason: 'rebuild_commit_failed',
                errors: [error?.message || String(error || '非法 embedding 时清理镜像失败')],
            });
        }
    }

    const scope = normalizeSummaryVectorIndexScope_ACU({
        chatKey: snapshot.chatKey,
        isolationKey,
        sourceTableKey: snapshot.sourceTableKey,
    });
    const rows = snapshot.rows.filter((row) => row.rowId && row.chunks.length > 0);
    const requiredPackHashes = [...new Set(rows.flatMap((row) => row.chunks.map((chunk) => chunk.packHash)))];
    const packRefsByHash = new Map(
        snapshot.packRefs
            .filter((ref) => (
                ref.packHash
                && ref.path
                && Number.isInteger(ref.chunkCount)
                && ref.chunkCount >= 0
                && Number.isFinite(ref.byteLength)
                && ref.byteLength >= 0
            ))
            .map((ref) => [ref.packHash, { ...ref }]),
    );
    const missingPackRefs = requiredPackHashes.filter((packHash) => !packRefsByHash.has(packHash));
    if (missingPackRefs.length > 0) {
        return emptyResult_ACU({
            reason: 'rebuild_repair_pack_reference_missing',
            errors: [`剩余行镜像引用的 pack 缺少可达路径：${missingPackRefs.join(',')}`],
        });
    }
    const packRefs = requiredPackHashes.map((packHash) => ({ ...packRefsByHash.get(packHash)! }));
    let manifestPersist: Awaited<ReturnType<typeof persistSummaryVectorMirrorManifestPrepared_ACU>>;
    try {
        manifestPersist = await persistSummaryVectorMirrorManifestPrepared_ACU({
            chatKey: scope.chatKey,
            isolationKey: scope.isolationKey,
            sourceTableKey: scope.sourceTableKey,
            rows: {
                schema: 'summary_vector_mirror_manifest',
                version: 1,
                sourceTableKey: snapshot.sourceTableKey,
                rows: rows.map((row) => ({ rowId: row.rowId, chunks: row.chunks })),
            },
        });
    } catch (error: any) {
        return emptyResult_ACU({
            reason: 'rebuild_commit_failed',
            errors: [error?.message || String(error || '剩余行 manifest 上传失败')],
        });
    }

    const checkpoint: SummaryVectorIndexMirrorCheckpointV2_ACU = {
        kind: 'vector_full',
        createdAt: Date.now(),
        reason: 'rebuild_repair',
        sourceTableKey: snapshot.sourceTableKey,
        tableCheckpointFingerprint: getTableDataFingerprint_ACU(base.frame.checkpoint.data),
        embedding: snapshot.embedding,
        rowCount: rows.length,
        vectorRevision: computeSummaryVectorMirrorCheckpointRevision_ACU(rows),
        manifestRef: manifestPersist.ref,
        packRefs,
    };

    // 字段级撤销：只回滚本次写过的镜像字段，不覆盖整段聊天。
    const undo = createSummaryVectorMirrorUndoLog_ACU();

    try {
        await runTableWriteTransaction_ACU({
            source: 'vector_mirror',
            reason: 'summary_vector_mirror_row_removal',
            revisionImpact: 'derived_metadata',
            chatKey: snapshot.chatKey,
            guardChatSwitch: true,
            isolationKey,
            writeSet: [{ kind: 'sheet', sheetKey: snapshot.sourceTableKey }],
            workingDataMode: 'none',
        }, async (ctx) => {
            ctx.assertFresh?.('vector_mirror_row_removal:before_write');
            // 镜像 flush 走 derived_metadata 不 bump 修订号，assertFresh 看不见快照之后的行写：以快照指纹复核当前 head，失配即放弃发布（交回队列按新头重放）。
            if (snapshot.expectedBaseFingerprint) {
                const freshBase = locateSummaryVectorMirrorBase_ACU(chat, isolationKey);
                const freshFingerprint = freshBase?.frame.checkpoint?.kind === 'full'
                    ? getTableDataFingerprint_ACU(freshBase.frame.checkpoint.data)
                    : '';
                if (freshFingerprint !== snapshot.expectedBaseFingerprint) {
                    throw new Error('summary_vector_mirror_publish_stale_base：快照之后源表已有新写入，剩余行发布放弃，按新头重放。');
                }
            }
            await ctx.runCommit(async () => {
                for (const ref of collectSummaryVectorMirrorFrameRefs_ACU(chat, isolationKey)) {
                    undo.remove(ref.frame as any, 'summaryVectorIndexFrame');
                }
                const tagData = chat[base.messageIndex]?.TavernDB_ACU_IsolatedData?.[isolationKey];
                if (!isV2TagData_ACU(tagData)) throw new Error('发布剩余交火索引失败：C 层不是 V2 frame。');
                const frame = tagData.storageFrame as TableStorageFrameV2_ACU;
                const mirror: SummaryVectorIndexMirrorFrameV2_ACU = {
                    version: 3,
                    sourceTableKey: snapshot.sourceTableKey,
                    checkpoint,
                    logEntries: [],
                };
                undo.set(frame as any, 'summaryVectorIndexFrame', mirror);
                const violation = assertSummaryVectorMirrorFrameInvariantsV2_ACU(
                    chat,
                    isolationKey,
                    'publishSummaryVectorMirrorRowRemoval',
                );
                if (violation) throw new Error(violation);
                await saveChatToHostStrict_ACU();
            });
        });
    } catch (error: any) {
        undo.rollback();
        if (manifestPersist.createdNew !== false) await discardSummaryVectorMirrorPreparedFiles_ACU([manifestPersist.file], '剩余行镜像落盘失败');
        return emptyResult_ACU({
            reason: 'rebuild_commit_failed',
            errors: [error?.message || String(error || '剩余行镜像落盘失败')],
        });
    }

    try {
        await finalizeSummaryVectorMirrorFiles_ACU([manifestPersist.file]);
    } catch (error: any) {
        logWarn_ACU('[向量镜像] 剩余行镜像已写入聊天，registry published 失败:', error?.message || error);
    }

    logDebug_ACU(`[向量镜像] 清楼层后已按原 head 发布剩余 ${rows.length} 行，未按空表重建。`);
    return {
        success: true,
        skipped: false,
        indexedRowCount: rows.length,
        skippedRowCount: 0,
        chunkCount: rows.reduce((sum, row) => sum + row.chunks.length, 0),
        errors: [],
    };
}

function frameHasUsableVectorMirror_ACU(tagData: unknown): boolean {
    const checkpoint = (tagData as any)?.storageFrame?.summaryVectorIndexFrame?.checkpoint;
    return checkpoint?.kind === 'vector_full' && Number(checkpoint.rowCount) > 0;
}

function clearLegacyVectorFields_ACU(chat: any[], undo: SummaryVectorMirrorUndoLog_ACU): void {
    for (const message of chat) {
        const isolated = message?.TavernDB_ACU_IsolatedData;
        if (!isolated || typeof isolated !== 'object') continue;
        for (const tagData of Object.values(isolated)) {
            if (!tagData || typeof tagData !== 'object') continue;
            undo.remove(tagData as any, 'summaryVectorIndexState');
            undo.remove(tagData as any, 'summaryVectorIndexManifest');
            undo.remove(tagData as any, 'vectorMemoryState');
        }
    }
}

export async function rebuildSummaryVectorMirror_ACU(options: {
    reason: SummaryVectorMirrorRebuildReason_ACU;
}): Promise<SummaryVectorMirrorRebuildResult_ACU> {
    const chat = getChatArray_ACU();
    if (!Array.isArray(chat) || chat.length === 0) {
        return emptyResult_ACU({ success: true, skipped: true, reason: 'chat_empty' });
    }
    const selected = findSummaryTable_ACU();
    if (!selected?.summaryKey) {
        return emptyResult_ACU({ reason: 'summary_table_not_found', errors: ['纪要表不可用'] });
    }
    const isolationKey = getCurrentIsolationKey_ACU();
    const chatKey = String(currentChatFileIdentifier_ACU || 'current-chat');
    const chatPositions = captureChatPositions_ACU(chat);
    const isCurrent = () => getChatArray_ACU() === chat && chatPositions()
        && String(currentChatFileIdentifier_ACU || 'current-chat') === chatKey && getCurrentIsolationKey_ACU() === isolationKey;
    const base = locateSummaryVectorMirrorBase_ACU(chat, isolationKey);
    if (!base || base.frame.checkpoint?.kind !== 'full') {
        return emptyResult_ACU({ reason: 'unsupported_replay_base', errors: ['表格基底不是 full checkpoint。'] });
    }

    const sheet = base.frame.checkpoint.data?.[selected.summaryKey];
    const inspect = inspectCheckpointRowIds_ACU(sheet);
    if (inspect.duplicates.length > 0) {
        return emptyResult_ACU({
            reason: 'duplicate_row_id',
            errors: [`checkpoint 存在重复 rowId：${inspect.duplicates.join(',')}`],
        });
    }

    const config = getEffectiveSummaryVectorIndexConfig_ACU();
    const validation = validateSummaryVectorIndexConfig_ACU(config);
    if (!validation.valid) {
        return emptyResult_ACU({ reason: 'summary_vector_index_config_invalid', errors: validation.errors });
    }

    let embedding = buildCurrentSummaryVectorEmbeddingIdentity_ACU();
    const prepared = buildPreparedRows_ACU(selected.table, selected.summaryKey);
    if (prepared.error) {
        return emptyResult_ACU({ reason: 'prepared_rows_invalid', errors: [prepared.error] });
    }
    const baseRevision = captureTableRuntimeRevisionForWriteSet_ACU(
        [{ kind: 'sheet', sheetKey: selected.summaryKey }],
        { chatKey, isolationKey },
    );
    const source = selectRebuildSourceRowIds_ACU({
        checkpointRowIds: inspect.rowIds,
        preparedRowIds: prepared.rows.map((row) => row.rowId),
    });
    if (source.seededFromLiveTable) {
        logDebug_ACU(`[向量镜像] C 时刻纪要表无法对上当前表（C=${inspect.rowIds.length}，当前=${prepared.rows.length}），重建将当前纪要表 ${source.rowIds.length} 行写入 vector_full。`);
    }
    const preparedById = new Map(prepared.rows.map((row) => [row.rowId, row]));
    const reusable = new Map<string, SummaryVectorChunkRef_ACU[]>();
    const reusablePackRefsByHash = new Map<string, SummaryVectorPackRef_ACU>();
    let reusedVectorDimension = 0;

    if (options.reason === 'rebuild_repair') {
        const head = await resolveSummaryVectorMirrorHead_ACU({
            chat,
            isolationKey,
            sourceTableKey: selected.summaryKey,
            loadManifest: (ref) => loadSummaryVectorMirrorManifest_ACU(ref, FRESH_READ_ACU),
        });
        if (head.status === 'ok') {
            const headPackRefsByHash = new Map(head.packRefs.map((ref) => [ref.packHash, ref]));
            const checksByPack = new Map<string, Array<{ rowId: string; chunkIndex: number }>>();
            for (const rowId of source.rowIds) {
                for (const ref of head.head.get(rowId) || []) {
                    const checks = checksByPack.get(ref.packHash) ?? [];
                    checks.push({ rowId, chunkIndex: ref.chunkIndex });
                    checksByPack.set(ref.packHash, checks);
                }
            }
            const invalidRows = new Set<string>();
            const dimensionsByPack = new Map<string, number>();
            await mapWithBoundedConcurrency_ACU([...checksByPack], 4, async ([packHash, checks]) => {
                const packRef = headPackRefsByHash.get(packHash);
                const pack = packRef ? await loadSummaryVectorMirrorPack_ACU(packRef, FRESH_READ_ACU) : null;
                for (const { rowId, chunkIndex } of checks) {
                    const packed = pack?.chunks?.[chunkIndex];
                    const liveSourceHash = preparedById.get(rowId)?.vectorSourceHash;
                    if (!packed || (liveSourceHash && String(packed.textHash || '') !== liveSourceHash)) invalidRows.add(rowId);
                }
                if (pack && Number(pack.dimension) > 0) dimensionsByPack.set(packHash, Number(pack.dimension));
            });
            for (const rowId of source.rowIds) {
                const refs = head.head.get(rowId);
                if (!refs || refs.length === 0) continue;
                if (!invalidRows.has(rowId)) {
                    if (!reusedVectorDimension) reusedVectorDimension = refs.map(ref => dimensionsByPack.get(ref.packHash)).find(Boolean) || 0;
                    reusable.set(rowId, refs.map((ref) => ({ ...ref })));
                    for (const ref of refs) {
                        const packRef = headPackRefsByHash.get(ref.packHash);
                        if (packRef) reusablePackRefsByHash.set(ref.packHash, { ...packRef });
                    }
                }
            }
        }
    }

    if (!isCurrent()) return emptyResult_ACU({ reason: 'chat_switched', errors: ['聊天已切换，已取消交火索引重建。'] });
    const toEmbed = source.rowIds.filter((rowId) => !reusable.has(rowId) && preparedById.has(rowId));
    const chunkSources: Array<{ rowId: string; rowKey: string; text: string; vectorSourceHash: string }> = [];
    for (const rowId of toEmbed) {
        const row = preparedById.get(rowId)!;
        const texts = buildRowChunkTexts_ACU(row.vectorSourceText, {
            sentenceCount: config.summaryChunkSentenceCount,
            chunkBySentence: config.summaryIndexChunkChronicleBySentence === true,
        });
        texts.forEach((text) => chunkSources.push({ rowId, rowKey: rowId, text, vectorSourceHash: row.vectorSourceHash }));
    }

    let embeddings: number[][] = [];
    if (chunkSources.length > 0) {
        try {
            const plan = planEmbeddingBatches_ACU(chunkSources, {
                maxRowsPerRequest: config.summaryIndexArchiveMaxConcurrency,
                maxInputCharsPerRequest: Number(config.summaryIndexArchiveMaxInputChars) || 24000,
            });
            const executed = await executeEmbeddingBatchPlan_ACU(plan, {
                maxConcurrentRequests: config.summaryIndexArchiveEmbeddingConcurrency,
                requestEmbeddings: (input) => createEmbeddings_ACU({
                    endpoint: config.embeddingEndpoint,
                    apiKey: config.embeddingApiKey,
                    model: config.embeddingModel,
                    input,
                }),
            });
            embeddings = executed.embeddings;
            if (embeddings.some((vector) => vector.length === 0)) {
                return emptyResult_ACU({ reason: 'embedding_incomplete', errors: ['重建 embedding 结果不完整'] });
            }
            embedding.dimension = embeddings[0].length;
        } catch (error: any) {
            const embeddingError = error instanceof EmbeddingBatchExecutionError_ACU ? (error as any).cause : error;
            // 与归档路径同口径：凭据/请求/协议契约三类错误重试无意义，标 terminal 早停。
            const kind = isVectorEmbeddingError_ACU(embeddingError) ? String((embeddingError as any).kind || '') : '';
            const credential = kind === 'credential'
                || Number((embeddingError as any).httpStatus) === 401 || Number((embeddingError as any).httpStatus) === 403;
            const terminal = credential || kind === 'request' || kind === 'provider-contract';
            return emptyResult_ACU({
                reason: credential ? 'embedding_unauthorized' : 'embedding_failed',
                retryability: terminal ? 'terminal' : 'retryable',
                errors: [error?.message || String(error || 'embedding 失败')],
            });
        }
    } else if (reusable.size > 0 && reusedVectorDimension > 0) {
        // 全部复用、本轮没有新嵌：维度以复用向量的实际维度为准，不能沿用（可能写错的）配置值。
        embedding.dimension = reusedVectorDimension;
    }

    if (!isCurrent()) return emptyResult_ACU({ reason: 'chat_switched', errors: ['聊天已切换，已取消交火索引重建。'] });
    const scope = normalizeSummaryVectorIndexScope_ACU({
        chatKey,
        isolationKey,
        sourceTableKey: selected.summaryKey,
    });
    const files: SummaryVectorIndexExternalFileRef_ACU[] = [];
    const newRefsByRow = new Map<string, SummaryVectorChunkRef_ACU[]>();
    const packRefsByHash = new Map(reusablePackRefsByHash);
    reusable.forEach((refs, rowId) => newRefsByRow.set(rowId, refs));

    if (chunkSources.length > 0) {
        const packChunks: SummaryVectorIndexContentPackChunk_ACU[] = chunkSources.map((source, index) => ({
            chunkKey: `${source.rowId}:${index}`,
            chunkId: `${source.rowId}:${index}`,
            rowKey: source.rowId,
            text: source.text,
            vector: encodeSummaryVectorMirrorVector_ACU(embeddings[index]),
            vectorEncoding: 'f32b64',
            textHash: source.vectorSourceHash,
        }));
        const packPersist = await persistSummaryVectorMirrorPackPrepared_ACU({
            chatKey: scope.chatKey,
            isolationKey: scope.isolationKey,
            sourceTableKey: scope.sourceTableKey,
            embeddingModel: embedding.model,
            dimension: embedding.dimension,
            chunks: packChunks,
        });
        if (packPersist.createdNew !== false) files.push(packPersist.file);
        packRefsByHash.set(packPersist.ref.packHash, { ...packPersist.ref });
        chunkSources.forEach((source, index) => {
            const list = newRefsByRow.get(source.rowId) || [];
            list.push({ packHash: packPersist.ref.packHash, chunkIndex: index });
            newRefsByRow.set(source.rowId, list);
        });
    }

    // 复用行只在 textHash 与实时哈希一致时复用，新嵌行直接取实时哈希：两者都等于实时行的源文本哈希。
    const rows = source.rowIds.map((rowId) => ({
        rowId,
        chunks: newRefsByRow.get(rowId) || [],
        vectorSourceHash: String(preparedById.get(rowId)?.vectorSourceHash || ''),
    })).filter((row) => row.chunks.length > 0);

    const requiredPackHashes = [...new Set(rows.flatMap((row) => row.chunks.map((chunk) => chunk.packHash)))];
    const missingPackRefs = requiredPackHashes.filter((packHash) => !packRefsByHash.has(packHash));
    if (missingPackRefs.length > 0) {
        await discardSummaryVectorMirrorPreparedFiles_ACU(files, '重建引用缺 pack');
        return emptyResult_ACU({
            reason: 'rebuild_repair_pack_reference_missing',
            errors: [`重建引用的 pack 缺少可达路径：${missingPackRefs.join(',')}`],
        });
    }
    const packRefs = requiredPackHashes.map((packHash) => ({ ...packRefsByHash.get(packHash)! }));

    if (!isSummaryVectorEmbeddingIdentity_ACU(embedding)) {
        const existingHead = await resolveSummaryVectorMirrorHead_ACU({
            chat,
            isolationKey,
            sourceTableKey: selected.summaryKey,
            loadManifest: (ref) => loadSummaryVectorMirrorManifest_ACU(ref, FRESH_READ_ACU),
        });
        if (existingHead.status === 'ok' && existingHead.checkpoint && isSummaryVectorEmbeddingIdentity_ACU(existingHead.checkpoint.embedding)) {
            embedding = { ...existingHead.checkpoint.embedding };
        } else {
            await discardSummaryVectorMirrorPreparedFiles_ACU(files, '空重建放弃非法 embedding');
            try {
                if (!isCurrent()) throw new Error('聊天已切换，已取消交火索引清理。');
                await stripSummaryVectorMirrorFrames_ACU(chat, isolationKey, selected.summaryKey, chatKey);
                return emptyResult_ACU({
                    success: true,
                    skipped: false,
                    reason: 'empty_rebuild_stripped_illegal_embedding',
                });
            } catch (error: any) {
                return emptyResult_ACU({
                    reason: 'rebuild_commit_failed',
                    errors: [error?.message || String(error || '空重建清理非法 embedding 失败')],
                });
            }
        }
    }

    let manifestPersist: Awaited<ReturnType<typeof persistSummaryVectorMirrorManifestPrepared_ACU>>;
    try {
        manifestPersist = await persistSummaryVectorMirrorManifestPrepared_ACU({
            chatKey: scope.chatKey,
            isolationKey: scope.isolationKey,
            sourceTableKey: scope.sourceTableKey,
            rows: {
                schema: 'summary_vector_mirror_manifest',
                version: 1,
                sourceTableKey: selected.summaryKey,
                rows: rows.map((row) => ({
                    rowId: row.rowId,
                    chunks: row.chunks,
                    ...(row.vectorSourceHash ? { vectorSourceHash: row.vectorSourceHash } : {}),
                })),
            },
        });
    } catch (error: any) {
        await discardSummaryVectorMirrorPreparedFiles_ACU(files, '重建 manifest 上传失败');
        return emptyResult_ACU({
            reason: 'rebuild_commit_failed',
            errors: [error?.message || String(error || '重建 manifest 上传失败')],
        });
    }
    // 复用的既有 manifest 不进回收/发布列表：失败时不能删，成功时它本来就已发布。
    if (manifestPersist.createdNew !== false) files.push(manifestPersist.file);

    const checkpoint: SummaryVectorIndexMirrorCheckpointV2_ACU = {
        kind: 'vector_full',
        createdAt: Date.now(),
        reason: options.reason === 'rebuild_repair' ? 'rebuild_repair' : options.reason === 'rebuild_user' ? 'rebuild_user' : 'initial',
        sourceTableKey: selected.summaryKey,
        tableCheckpointFingerprint: getTableDataFingerprint_ACU(base.frame.checkpoint.data),
        embedding,
        rowCount: rows.length,
        vectorRevision: computeSummaryVectorMirrorCheckpointRevision_ACU(rows),
        manifestRef: manifestPersist.ref,
        packRefs,
    };

    // 字段级撤销：只回滚本次写过的镜像/legacy 向量字段，不覆盖整段聊天与其他隔离槽。
    const undo = createSummaryVectorMirrorUndoLog_ACU();

    try {
        await runTableWriteTransaction_ACU({
            source: 'vector_mirror',
            reason: `summary_vector_mirror_rebuild:${options.reason}`,
            chatKey,
            guardChatSwitch: true,
            revisionImpact: 'derived_metadata',
            isolationKey,
            writeSet: [{ kind: 'sheet', sheetKey: selected.summaryKey }],
            baseRevision,
            workingDataMode: 'none',
        }, async (ctx) => {
            await ctx.runCommit(async () => {
                if (!isCurrent()) throw new Error('聊天已切换，已取消交火索引重建。');
                ctx.assertFresh?.('vector_mirror_rebuild:before_write');
                for (const ref of collectSummaryVectorMirrorFrameRefs_ACU(chat, isolationKey)) {
                    undo.remove(ref.frame as any, 'summaryVectorIndexFrame');
                }
                const tagData = chat[base.messageIndex]?.TavernDB_ACU_IsolatedData?.[isolationKey];
                if (!isV2TagData_ACU(tagData)) throw new Error('重建失败：C 层不是 V2 frame。');
                const frame = tagData.storageFrame as TableStorageFrameV2_ACU;
                const mirror: SummaryVectorIndexMirrorFrameV2_ACU = {
                    version: 3,
                    sourceTableKey: selected.summaryKey,
                    checkpoint,
                    logEntries: [],
                };
                undo.set(frame as any, 'summaryVectorIndexFrame', mirror);
                clearLegacyVectorFields_ACU(chat, undo);
                const violation = assertSummaryVectorMirrorFrameInvariantsV2_ACU(
                    chat,
                    isolationKey,
                    'rebuildSummaryVectorMirror',
                );
                if (violation) throw new Error(violation);
                await saveChatToHostStrict_ACU();
            });
        });
    } catch (error: any) {
        undo.rollback();
        await discardSummaryVectorMirrorPreparedFiles_ACU(files, '重建落盘失败');
        return emptyResult_ACU({
            reason: 'rebuild_commit_failed',
            errors: [error?.message || String(error || '重建落盘失败')],
        });
    }

    try {
        await finalizeSummaryVectorMirrorFiles_ACU(files);
    } catch (error: any) {
        logWarn_ACU('[向量镜像] 重建已写入聊天，registry published 失败:', error?.message || error);
    }

    if (!isCurrent()) return emptyResult_ACU({ success: true, skipped: true, reason: 'chat_switched_after_commit' });
    const flushed = await flushSummaryVectorMirrorNow_ACU({
        isolationKey,
        sourceTableKey: selected.summaryKey,
    });
    if (!flushed.success) {
        logWarn_ACU(`[向量镜像] 重建后立刻 flush 失败：${flushed.errors.join('; ') || flushed.reason || 'unknown'}`);
    } else if (!flushed.skipped) {
        logDebug_ACU(`[向量镜像] 重建后立刻 flush 完成：rows=${flushed.indexedRowCount}, chunks=${flushed.chunkCount}`);
    }
    void runScopedRetentionGcAfterFlush_ACU({
        chatKey: scope.chatKey,
        isolationKey: scope.isolationKey,
        sourceTableKey: scope.sourceTableKey,
    }).catch((): void => undefined);

    const flushedRows = flushed.success ? (flushed.indexedRowCount || 0) : 0;
    const flushedChunks = flushed.success ? (flushed.chunkCount || 0) : 0;
    return {
        success: true,
        skipped: false,
        indexedRowCount: rows.length + flushedRows,
        skippedRowCount: inspect.emptyCount + prepared.skippedRowCount + (flushed.skippedRowCount || 0),
        chunkCount: chunkSources.length + flushedChunks,
        errors: flushed.success ? [] : [...flushed.errors],
        reason: flushed.success ? undefined : flushed.reason,
    };
}

export function chatHasSummaryVectorMirror_ACU(chat: any[] | null | undefined): boolean {
    if (!Array.isArray(chat)) return false;
    return chat.some((message) => {
        const isolated = message?.TavernDB_ACU_IsolatedData;
        if (!isolated || typeof isolated !== 'object') return false;
        return Object.values(isolated).some((tagData) => frameHasUsableVectorMirror_ACU(tagData));
    });
}

/** 当前 isolation 槽是否已有带行的 V2 向量 checkpoint。空 vector_full 不算已有数据。 */
export function currentEnvironmentHasSummaryVectorMirror_ACU(
    chat: any[] | null | undefined,
    isolationKey: string,
): boolean {
    if (!Array.isArray(chat)) return false;
    const key = String(isolationKey ?? '');
    return chat.some((message) => {
        const isolated = message?.TavernDB_ACU_IsolatedData;
        if (!isolated || typeof isolated !== 'object') return false;
        return frameHasUsableVectorMirror_ACU((isolated as Record<string, any>)[key]);
    });
}

export function chatHasLegacySummaryVectorFields_ACU(chat: any[] | null | undefined): boolean {
    if (!Array.isArray(chat)) return false;
    return chat.some((message) => {
        const isolated = message?.TavernDB_ACU_IsolatedData;
        if (!isolated || typeof isolated !== 'object') return false;
        return Object.values(isolated).some((tagData: any) => (
            tagData?.summaryVectorIndexState
            || tagData?.summaryVectorIndexManifest
            || tagData?.vectorMemoryState
        ));
    });
}
