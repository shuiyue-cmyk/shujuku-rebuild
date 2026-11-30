import { readIsolatedDataContainer_ACU, readIsolatedTagData_ACU } from '../../data/repositories/chat-message-data-repo';
import { commitVectorMetadataPatch_ACU, commitVectorMetadataPatchesBatch_ACU } from './summary-vector-index-chat-commit';
import { collectSummaryVectorMirrorFrameRefs_ACU } from './summary-vector-mirror-resolver';
import type { ChatSummaryVectorIndexState_ACU } from './summary-vector-index-types';
import {
    clearSummaryVectorFlushTasksByScope_ACU,
    deleteSummaryVectorHotCacheByScope_ACU,
} from '../../data/storage/vector-index-hot-cache';
import {
    buildLegacyVectorIndexSingleSnapshotFilePath_ACU,
    buildVectorIndexSingleSnapshotFilePath_ACU,
    buildVectorIndexSingleSnapshotV2ScopeToken_ACU,
    loadVectorIndexRegistry_ACU,
    readVectorIndexJsonFile_ACU,
} from '../../data/storage/vector-index-st-files-storage';
import { getCurrentCharacterCardName_ACU } from '../../shared/template-preset-utils';
import { normalizeSummaryVectorIsolationKey_ACU } from '../../shared/summary-vector-index-scope';
import { isSummaryOrOutlineTable_ACU, logWarn_ACU } from '../../shared/utils';
import { getChatArray_ACU } from '../../data/gateways/chat-gateway';
import { currentChatFileIdentifier_ACU, currentJsonTableData_ACU, getCurrentIsolationKey_ACU } from '../runtime/state-manager';
import {
    getAggregatedSummaryVectorIndexSnapshot_ACU,
} from './summary-vector-index-state-service';
import {
    cleanupUnreachableSummaryVectorIndexFiles_ACU,
    validateSingleFileSnapshotIdentity_ACU,
    type VectorIndexSingleSnapshotBlob_ACU,
} from './summary-vector-index-storage-service';
import { resolveCurrentSummaryVectorScopeParts_ACU } from './summary-vector-index-scope-resolver';
import { clearSummaryVectorIndexFlushQueueForCurrentScope_ACU } from './summary-vector-index-flush-queue';
import { isAiFloor_ACU } from '../../shared/ai-floor';

function getCurrentSummaryVectorIndexSourceTableKey_ACU(): string {
    const tables = currentJsonTableData_ACU && typeof currentJsonTableData_ACU === 'object'
        ? currentJsonTableData_ACU
        : null;
    if (!tables) return 'summary';
    return Object.keys(tables).find((key) => {
        const table = tables[key];
        return !!table?.name && isSummaryOrOutlineTable_ACU(String(table.name || ''));
    }) || 'summary';
}

function getUniqueSummaryVectorIndexSourceTableKeyForRecovery_ACU(): string {
    const tables = currentJsonTableData_ACU && typeof currentJsonTableData_ACU === 'object'
        ? currentJsonTableData_ACU
        : null;
    if (!tables) return '';

    const candidates = Object.keys(tables).filter((key) => {
        const table = tables[key];
        return !!table?.name && isSummaryOrOutlineTable_ACU(String(table.name || ''));
    });
    return candidates.length === 1 ? candidates[0] : '';
}

export async function tryRecoverSummaryVectorIndexFromExternalSnapshot_ACU(): Promise<boolean> {
    const chatKey = String(currentChatFileIdentifier_ACU || '').trim();
    const isolationKey = String(getCurrentIsolationKey_ACU() ?? '');
    const canonicalIsolationKey = normalizeSummaryVectorIsolationKey_ACU(isolationKey);
    const sourceTableKey = getUniqueSummaryVectorIndexSourceTableKeyForRecovery_ACU();
    if (!chatKey || !sourceTableKey) return false;

    const chatName = getCurrentCharacterCardName_ACU();
    const registeredFiles = await loadVectorIndexRegistry_ACU()
        .then((registry) => Array.isArray(registry.files) ? registry.files : [])
        .catch((error) => {
            logWarn_ACU('[交火模式纪要索引] 自动恢复读取 V2 registry 失败，将继续尝试 legacy 路径:', error);
            return [] as any[];
        });

    const restoreCandidate = async (
        blob: VectorIndexSingleSnapshotBlob_ACU,
        manifest: any,
    ): Promise<boolean> => {
        const chat = getChatArray_ACU();
        if (!Array.isArray(chat) || chat.length === 0) return false;
        const targetIndex = chat.map((message: any, index: number) => isAiFloor_ACU(message) ? index : -1)
            .filter((index: number) => index >= 0)
            .pop() ?? -1;
        if (targetIndex < 0) return false;

        const message = chat[targetIndex];
        if (readIsolatedTagData_ACU(message, isolationKey)?.summaryVectorIndexState?.manifest?.indexId) return false;
        const rows = Array.isArray(blob.rows) ? blob.rows : [];
        const chunks = Array.isArray(blob.chunks) ? blob.chunks : [];
        const nextState: ChatSummaryVectorIndexState_ACU = {
            version: 1,
            backend: 'st-files',
            status: 'ready',
            indexId: String(manifest.indexId),
            snapshotMessageId: String(manifest.snapshotMessageId || message.mesId || ''),
            sourceTableKey: String(manifest.sourceTableKey || sourceTableKey),
            sourceTableName: String(manifest.sourceTableName || sourceTableKey),
            indexedAt: String(manifest.indexedAt || new Date().toISOString()),
            rowCount: rows.filter((row: any) => row.status !== 'removed').length,
            chunkCount: chunks.length,
            skippedRowCount: 0,
            rows,
            chunks: chunks.map((chunk: any) => ({
                ...chunk,
                vector: Array.isArray(chunk.vector) ? chunk.vector.map((item: any) => Number(item)).filter((item: number) => Number.isFinite(item)) : [],
            })),
            manifest: JSON.parse(JSON.stringify(manifest)),
        };
        try {
            return await commitVectorMetadataPatch_ACU(message, isolationKey, {
                summaryVectorIndexState: nextState,
                summaryVectorIndexManifest: JSON.parse(JSON.stringify(manifest)),
            }, {
                expectedIndexId: '',
            });
        } catch (error) {
            logWarn_ACU('[交火模式纪要索引] 自动恢复持久化失败，已回滚写前 state:', error);
            return false;
        }
    };

    const v2PathPrefix = `TavernDB_ACU_vector_v2_${buildVectorIndexSingleSnapshotV2ScopeToken_ACU({ chatKey, isolationKey, sourceTableKey })}_`;
    const v2Candidates: Array<{ path: string; blob: VectorIndexSingleSnapshotBlob_ACU; manifest: any; revision: number }> = [];
    for (const file of registeredFiles) {
        const path = String(file?.path || '').trim();
        if (!path.startsWith(v2PathPrefix) || file?.publicationState !== 'published') continue;
        try {
            const loaded = await readVectorIndexJsonFile_ACU<VectorIndexSingleSnapshotBlob_ACU>(path);
            const blob = loaded.data;
            const manifest = blob?.manifest;
            if (!loaded.ok || !blob || blob.schema !== 'single_file_snapshot' || !manifest?.indexId || manifest.status !== 'ready') continue;
            if (String(manifest.chatKey || '') !== chatKey || normalizeSummaryVectorIsolationKey_ACU(manifest.isolationKey) !== canonicalIsolationKey || String(manifest.sourceTableKey || '') !== sourceTableKey) continue;
            validateSingleFileSnapshotIdentity_ACU(manifest, blob, path);
            const revision = Number(manifest.storageIdentity?.revision ?? manifest.snapshot?.revision);
            if (Number.isInteger(revision) && revision >= 1) v2Candidates.push({ path, blob, manifest, revision });
        } catch {  }
    }
    if (v2Candidates.length > 0) {
        const newestRevision = Math.max(...v2Candidates.map((candidate) => candidate.revision));
        const newestCandidates = v2Candidates.filter((candidate) => candidate.revision === newestRevision);
        if (newestCandidates.length !== 1) {
            logWarn_ACU('[交火模式纪要索引] 自动恢复拒绝同 scope 同 revision 的多个 published V2 候选:', {
                scope: v2PathPrefix, revision: newestRevision, paths: newestCandidates.map((candidate) => candidate.path),
            });
            return false;
        }
        return restoreCandidate(newestCandidates[0].blob, newestCandidates[0].manifest);
    }

    const legacyPaths = new Set([
        buildVectorIndexSingleSnapshotFilePath_ACU({ chatKey, isolationKey, sourceTableKey, chatName }),
        buildVectorIndexSingleSnapshotFilePath_ACU({ chatKey, isolationKey, sourceTableKey }),
        buildLegacyVectorIndexSingleSnapshotFilePath_ACU({ chatKey, isolationKey, sourceTableKey }),
    ]);
    const legacyCandidates: Array<{ path: string; blob: VectorIndexSingleSnapshotBlob_ACU; manifest: any }> = [];
    for (const path of legacyPaths) {
        try {
            const loaded = await readVectorIndexJsonFile_ACU<VectorIndexSingleSnapshotBlob_ACU>(path);
            const blob = loaded.data;
            const manifest = blob?.manifest;
            if (!loaded.ok || !blob || blob.schema !== 'single_file_snapshot' || !manifest?.indexId || manifest.status !== 'ready') continue;
            if (String(manifest.chatKey || '') !== chatKey || normalizeSummaryVectorIsolationKey_ACU(manifest.isolationKey) !== canonicalIsolationKey || String(manifest.sourceTableKey || '') !== sourceTableKey) continue;
            validateSingleFileSnapshotIdentity_ACU(manifest, blob, path);
            legacyCandidates.push({ path, blob, manifest });
        } catch {  }
    }
    if (legacyCandidates.length !== 1) {
        if (legacyCandidates.length > 1) {
            logWarn_ACU('[交火模式纪要索引] 自动恢复拒绝多个可信 legacy 快照候选:', {
                paths: legacyCandidates.map((candidate) => candidate.path),
            });
        }
        return false;
    }
    return restoreCandidate(legacyCandidates[0].blob, legacyCandidates[0].manifest);
}

export async function clearSummaryVectorIndexLayerFromChat_ACU(params: {
    messageIndex: number;
    isolationKey: string;
    indexId: string;
}): Promise<boolean> {
    const chat = getChatArray_ACU();
    const message = Array.isArray(chat) ? chat[params.messageIndex] : null;
    if (!message || message.is_user) return false;

    const tagData = readIsolatedTagData_ACU(message, params.isolationKey);
    if (!tagData || typeof tagData !== 'object') return false;
    const manifest = tagData.summaryVectorIndexManifest || tagData.summaryVectorIndexState?.manifest || null;
    if (!manifest || String(manifest.indexId || '') !== String(params.indexId || '')) return false;

    try {
        return await commitVectorMetadataPatch_ACU(message, params.isolationKey, {
            summaryVectorIndexState: null,
            summaryVectorIndexManifest: null,
        }, {
            expectedIndexId: params.indexId,
        });
    } catch (error) {
        throw error;
    }
}

export async function deleteCurrentSummaryVectorIndexFromChat_ACU(): Promise<boolean> {
    const snapshot = getAggregatedSummaryVectorIndexSnapshot_ACU();
    const chat = getChatArray_ACU();
    const isolationKey = getCurrentIsolationKey_ACU();
    const scopeHints = new Map<string, { chatKey?: string; isolationKey: string; sourceTableKey: string }>();
    const entries: Array<{
        message: any;
        isolationKey: string;
        patch: { summaryVectorIndexState: null; summaryVectorIndexManifest: null };
        expectedIndexId?: string;
    }> = [];
    const seenMessages = new Set<any>();
    const pushEntry_ACU = (message: any, slotKey: string, expectedIndexId?: string): void => {
        if (!message || seenMessages.has(message)) return;
        seenMessages.add(message);
        entries.push({
            message,
            isolationKey: slotKey,
            patch: { summaryVectorIndexState: null, summaryVectorIndexManifest: null },
            expectedIndexId,
        });
    };

    if (snapshot?.layers?.length) {
        for (const layer of snapshot.layers) {
            const message = chat[layer.messageIndex];
            if (!message || message.is_user) continue;
            const tagData = readIsolatedTagData_ACU(message, layer.isolationKey);
            if (!tagData) continue;
            const manifest = tagData.summaryVectorIndexManifest || tagData.summaryVectorIndexState?.manifest || null;
            if (manifest) {
                const hint = {
                    chatKey: manifest.chatKey || currentChatFileIdentifier_ACU,
                    isolationKey: manifest.isolationKey || layer.isolationKey,
                    sourceTableKey: manifest.sourceTableKey || getCurrentSummaryVectorIndexSourceTableKey_ACU(),
                };
                scopeHints.set(`${hint.chatKey || ''}\n${hint.isolationKey}\n${hint.sourceTableKey}`, hint);
            }
            pushEntry_ACU(message, layer.isolationKey, manifest?.indexId);
        }
    }

    for (const ref of collectSummaryVectorMirrorFrameRefs_ACU(chat, isolationKey)) {
        const frame = ref.frame.summaryVectorIndexFrame;
        if (!frame) continue;
        const message = chat[ref.messageIndex];
        if (!message || message.is_user) continue;
        const sourceTableKey = String(
            frame.sourceTableKey || frame.checkpoint?.sourceTableKey || getCurrentSummaryVectorIndexSourceTableKey_ACU(),
        ).trim() || getCurrentSummaryVectorIndexSourceTableKey_ACU();
        const hint = {
            chatKey: currentChatFileIdentifier_ACU,
            isolationKey,
            sourceTableKey,
        };
        scopeHints.set(`${hint.chatKey || ''}\n${hint.isolationKey}\n${hint.sourceTableKey}`, hint);
        pushEntry_ACU(message, isolationKey);
    }

    const changed = await commitVectorMetadataPatchesBatch_ACU(entries, {
        additionalMutate: (message) => {
            const container = readIsolatedDataContainer_ACU(message);
            const tagData = container?.[isolationKey];
            if (!tagData?.storageFrame?.summaryVectorIndexFrame) return false;
            const { summaryVectorIndexFrame: _removed, ...restFrame } = tagData.storageFrame;
            const nextContainer = { ...container, [isolationKey]: { ...tagData, storageFrame: restFrame } };
            message.TavernDB_ACU_IsolatedData = typeof message.TavernDB_ACU_IsolatedData === 'string'
                ? JSON.stringify(nextContainer)
                : nextContainer;
            return true;
        },
    });

    const scopeHintList = Array.from(scopeHints.values());
    for (const hint of scopeHintList) {
        const hintLabel = `${hint.isolationKey}/${hint.sourceTableKey}`;
        if ((await deleteSummaryVectorHotCacheByScope_ACU(hint)) !== true) {
            logWarn_ACU(`[交火向量索引] 热缓存清理失败（${hintLabel}），残留将在后续读取时自愈。`);
        }
        if ((await clearSummaryVectorFlushTasksByScope_ACU(hint)) !== true) {
            logWarn_ACU(`[交火向量索引] flush 任务清理失败（${hintLabel}），残留将在后续读取时自愈。`);
        }
    }
    if (!scopeHintList.length) {
        const currentScope = resolveCurrentSummaryVectorScopeParts_ACU();
        if (currentScope) {
            try {
                await clearSummaryVectorIndexFlushQueueForCurrentScope_ACU({
                    isolationKey: currentScope.isolationKey,
                    sourceTableKey: currentScope.sourceTableKey,
                });
            } catch (error) {
                logWarn_ACU('[交火向量索引] 当前 scope 的 flush 队列墓碑写入失败，残留将在后续读取时自愈。', error);
            }
        }
    }
    const gcResult = await cleanupUnreachableSummaryVectorIndexFiles_ACU({ scopeHints: scopeHintList });
    return changed || gcResult.deletedPaths.length > 0 || gcResult.failedDeletes.length > 0;
}
