
import { getChatArray_ACU, saveChatToHostStrict_ACU } from '../../data/gateways/chat-gateway';
import {
    clearAllTableFields_ACU,
    scanResidualTableFields_ACU,
    scanResidualFirstMessageScopeFields_ACU,
    MESSAGE_TABLE_FIELDS_ACU,
    FIRST_MESSAGE_SCOPE_GUIDE_FIELDS_ACU,
} from '../../data/repositories/chat-message-data-repo';
import {
    setChatScopedConfigContainer_ACU,
    setChatSheetGuideContainer_ACU,
    peekChatScopedConfigContainer_ACU,
    peekChatSheetGuideContainer_ACU,
    snapshotChatMetadataFields_ACU,
    restoreChatMetadataFields_ACU,
    CHAT_SCOPED_CONFIG_FIELD_ACU,
    CHAT_SHEET_GUIDE_FIELD_ACU,
    getActiveChatStorageIdentity_ACU,
} from '../../data/storage/chat-history';
import { logDebug_ACU, logWarn_ACU } from '../../shared/utils';
import { runTableWriteTransaction_ACU } from '../table/table-write-transaction';
import {
    cleanupUnreachableSummaryVectorIndexFiles_ACU,
    deleteSummaryVectorIndexExternal_ACU,
} from '../vector/summary-vector-index-storage-service';
import {
    clearSummaryVectorFlushTasksByScope_ACU,
    deleteSummaryVectorHotCacheByScope_ACU,
} from '../../data/storage/vector-index-hot-cache';
import { clearTableRuntimeWithoutReload_ACU, reloadStorageProvider } from '../table/table-storage-strategy';
import { loadOrCreateJsonTableFromChatHistory_ACU } from '../table/table-service';
import { isSqliteMode } from '../table/storage-mode';
import { notifyTemplateRuntimeCommitted_ACU } from '../../shared/template-runtime-change';
import type { ChatSummaryVectorIndexManifest_ACU, SummaryVectorIndexSafeGcScopeHint_ACU } from '../vector/summary-vector-index-types';
import { getImportStablePrefix_ACU } from '../../shared/constants';
import {
    getLorebookEntries_ACU,
    deleteLorebookEntries_ACU,
    isWorldbookApiAvailable_ACU,
} from '../worldbook/worldbook-service';
import { getInjectionTargetLorebook_ACU } from '../worldbook/injection-engine';
import { normalizeSummaryVectorIsolationKey_ACU } from '../../shared/summary-vector-index-scope';


export type ChatDatabasePurgeResult_ACU = {
    saved: boolean;
    clearedMessageCount: number;
    removedMetadata: string[];
    cleanupWarnings?: string[];
    error?: string;
};


function cloneValue_ACU<T>(value: T): T {
    if (value === undefined) return value as T;
    try {
        return JSON.parse(JSON.stringify(value));
    } catch {
        return value;
    }
}

type MessageFieldSnapshot_ACU = {
    msg: any;
    fields: Array<{ field: string; existed: boolean; value: unknown }>;
};

function snapshotMessages_ACU(chat: any[]): MessageFieldSnapshot_ACU[] {
    return chat
        .filter((msg): msg is Record<string, unknown> => !!msg && typeof msg === 'object')
        .map(msg => ({
            msg,
            fields: MESSAGE_TABLE_FIELDS_ACU.map(field => ({
                field,
                existed: Object.prototype.hasOwnProperty.call(msg, field),
                value: cloneValue_ACU((msg as Record<string, unknown>)[field]),
            })),
        }));
}

function restoreMessages_ACU(snapshots: MessageFieldSnapshot_ACU[]): void {
    for (const snapshot of snapshots) {
        for (const entry of snapshot.fields) {
            if (entry.existed) {
                snapshot.msg[entry.field] = entry.value;
            } else {
                delete snapshot.msg[entry.field];
            }
        }
    }
}

type FirstMessageScopeSnapshot_ACU = {
    first: Record<string, unknown> | null;
    fields: Array<{ field: string; existed: boolean; value: unknown }>;
};

function snapshotFirstMessageScope_ACU(chat: any[]): FirstMessageScopeSnapshot_ACU {
    const first = Array.isArray(chat) && chat.length > 0 && chat[0] && typeof chat[0] === 'object'
        ? chat[0] as Record<string, unknown>
        : null;
    return {
        first,
        fields: FIRST_MESSAGE_SCOPE_GUIDE_FIELDS_ACU.map(field => ({
            field,
            existed: first ? Object.prototype.hasOwnProperty.call(first, field) : false,
            value: first ? cloneValue_ACU(first[field]) : undefined,
        })),
    };
}

function restoreFirstMessageScope_ACU(snapshot: FirstMessageScopeSnapshot_ACU): void {
    if (!snapshot.first) return;
    for (const entry of snapshot.fields) {
        if (entry.existed) {
            snapshot.first[entry.field] = entry.value;
        } else {
            delete snapshot.first[entry.field];
        }
    }
}

function captureChatIdentity_ACU(): string {
    return getActiveChatStorageIdentity_ACU(getChatArray_ACU());
}

function describeChatIdentityChange_ACU(before: string, after: string): string {
    return `当前聊天标识在硬清空期间发生变化（before=${before || '<空>'}，after=${after || '<空>'}），已中止并回滚。`;
}

async function restoreAndPersistRollback_ACU(
    messageSnapshots: MessageFieldSnapshot_ACU[],
    scopeSnapshot: FirstMessageScopeSnapshot_ACU,
    metadataSnapshot: Parameters<typeof restoreChatMetadataFields_ACU>[0],
): Promise<string | null> {
    restoreMessages_ACU(messageSnapshots);
    restoreFirstMessageScope_ACU(scopeSnapshot);
    restoreChatMetadataFields_ACU(metadataSnapshot);
    try {
        await saveChatToHostStrict_ACU();
        return null;
    } catch (error: any) {
        return error?.message || String(error || '未知错误');
    }
}


async function cleanupVectorManifestsFromSnapshots_ACU(
    snapshots: MessageFieldSnapshot_ACU[],
): Promise<string[]> {
    const warnings: string[] = [];
    const seen = new Set<string>();
    const manifests: ChatSummaryVectorIndexManifest_ACU[] = [];
    const scopeHints = new Map<string, SummaryVectorIndexSafeGcScopeHint_ACU>();

    for (const snapshot of snapshots) {
        for (const entry of snapshot.fields) {
            if (entry.field !== 'TavernDB_ACU_IsolatedData' || !entry.existed) continue;
            let isolated = entry.value as Record<string, any> | null;
            if (typeof isolated === 'string') {
                try {
                    const parsed = JSON.parse(isolated);
                    isolated = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
                } catch {
                    isolated = null;
                }
            }
            if (!isolated || typeof isolated !== 'object' || Array.isArray(isolated)) continue;
            for (const [tagKey, tagData] of Object.entries(isolated)) {
                if (!tagData || typeof tagData !== 'object') continue;
                const manifest = tagData.summaryVectorIndexManifest || tagData.summaryVectorIndexState?.manifest || null;
                if (manifest && typeof manifest === 'object') {
                    const key = String(manifest.indexId ?? JSON.stringify(manifest));
                    if (!seen.has(key)) {
                        seen.add(key);
                        manifests.push(manifest);
                        const isolationKey = String(manifest.isolationKey ?? '').trim();
                        const sourceTableKey = String(manifest.sourceTableKey ?? '').trim();
                        const chatKey = String(manifest.chatKey ?? '').trim();
                        if (isolationKey && sourceTableKey) {
                            const hint = { chatKey, isolationKey, sourceTableKey };
                            scopeHints.set(`${chatKey}\n${isolationKey}\n${sourceTableKey}`, hint);
                        }
                    }
                }
                const mirror = tagData.storageFrame?.summaryVectorIndexFrame;
                const mirrorSourceTableKey = typeof mirror?.sourceTableKey === 'string' ? mirror.sourceTableKey.trim() : '';
                if (mirrorSourceTableKey) {
                    const chatKey = String(getActiveChatStorageIdentity_ACU(getChatArray_ACU()) || '').trim();
                    const isolationKey = normalizeSummaryVectorIsolationKey_ACU(tagKey);
                    const hintKey = `${chatKey}\n${isolationKey}\n${mirrorSourceTableKey}`;
                    if (!scopeHints.has(hintKey)) {
                        scopeHints.set(hintKey, { chatKey, isolationKey, sourceTableKey: mirrorSourceTableKey });
                    }
                }
            }
        }
    }

    for (const manifest of manifests) {
        try {
            await deleteSummaryVectorIndexExternal_ACU(manifest);
        } catch (error: any) {
            const warning = `外置向量索引资源清理失败：${error?.message || String(error || '未知错误')}`;
            warnings.push(warning);
            logWarn_ACU(`[硬清空] ${warning}`, error);
        }
    }

    for (const hint of scopeHints.values()) {
        try {
            const hotCacheCleared = await deleteSummaryVectorHotCacheByScope_ACU(hint);
            const flushTasksCleared = await clearSummaryVectorFlushTasksByScope_ACU(hint);
            if (hotCacheCleared !== true || flushTasksCleared !== true) {
                const warning = `向量热缓存或 flush 任务清理失败（${hint.isolationKey}/${hint.sourceTableKey}）`;
                warnings.push(warning);
                logWarn_ACU(`[硬清空] ${warning}`);
            }
        } catch (error: any) {
            const warning = `向量热缓存或 flush 任务清理失败（${hint.isolationKey}/${hint.sourceTableKey}）：${error?.message || String(error || '未知错误')}`;
            warnings.push(warning);
            logWarn_ACU(`[硬清空] ${warning}`, error);
        }
    }

    if (scopeHints.size > 0) {
        try {
            const gc = await cleanupUnreachableSummaryVectorIndexFiles_ACU({ scopeHints: [...scopeHints.values()] });
            gc.failedDeletes.forEach(item => warnings.push(`向量安全 GC 删除失败（${item.path}）：${item.error}`));
        } catch (error: any) {
            const warning = `向量安全 GC 执行失败：${error?.message || String(error || '未知错误')}`;
            warnings.push(warning);
            logWarn_ACU(`[硬清空] ${warning}`, error);
        }
    }
    return warnings;
}

async function cleanupDatabaseGeneratedWorldbookEntries_ACU(): Promise<string[]> {
    const warnings: string[] = [];
    const importPrefix = getImportStablePrefix_ACU();
    const commentTargets = [
        'TavernDB-ACU-WrapperStart',
        'TavernDB-ACU-WrapperEnd',
        'TavernDB-ACU-PersonsHeader',
        'TavernDB-ACU-MemoryStart',
        'TavernDB-ACU-MemoryEnd',
    ];

    if (!isWorldbookApiAvailable_ACU()) return warnings;

    const lorebookNames = new Set<string>();
    try {
        const target = await getInjectionTargetLorebook_ACU();
        if (target) lorebookNames.add(target);
    } catch (error: any) {
        warnings.push(`无法获取注入目标世界书：${error?.message || String(error || '未知错误')}`);
        logWarn_ACU('[硬清空] 无法获取注入目标世界书，跳过数据库派生条目清理。', error);
        return warnings;
    }

    for (const lorebookName of lorebookNames) {
        try {
            const entries = await getLorebookEntries_ACU(lorebookName);
            const uids = entries
                .filter(entry => {
                    if (isImportProtectedComment_ACU(entry.comment, importPrefix)) return false;
                    const comment = String(entry.comment || '');
                    return commentTargets.some(target =>
                        comment === target || new RegExp(`^ACU-\\[[^\\]]+\\]-${target}$`).test(comment),
                    );
                })
                .map(entry => entry.uid);
            if (uids.length > 0) {
                await deleteLorebookEntries_ACU(lorebookName, uids);
                logDebug_ACU(`[硬清空] 已清理数据库生成的世界书条目：${uids.length}`);
            }
        } catch (error: any) {
            const warning = `数据库派生世界书条目清理失败（${lorebookName}）：${error?.message || String(error || '未知错误')}`;
            warnings.push(warning);
            logWarn_ACU(`[硬清空] ${warning}`, error);
        }
    }
    return warnings;
}

function isImportProtectedComment_ACU(comment: unknown, importPrefix: string): boolean {
    const rawComment = String(comment || '');
    return rawComment.startsWith(importPrefix) || rawComment.includes(importPrefix);
}



async function rebuildEmptyRuntimeFromGlobalTemplateAfterPurge_ACU(): Promise<string[]> {
    try {
        const loadResult = await loadOrCreateJsonTableFromChatHistory_ACU();
        if (isSqliteMode()) {
            await reloadStorageProvider();
        }
        if (!loadResult.loaded) {
            return [`硬清空已完成，但回落全局模板空结构失败：${loadResult.error || '模板初始化未完成'}。`];
        }
        logDebug_ACU('[硬清空] 运行时已回落为当前全局模板的 header-only 空结构（pristine）。');
        notifyTemplateRuntimeCommitted_ACU();
        return [];
    } catch (error: any) {
        const message = error?.message || String(error || '未知错误');
        logWarn_ACU(`[硬清空] 回落全局模板空结构失败：${message}`, error);
        return [`硬清空已完成，但回落全局模板空结构失败：${message}。`];
    }
}

export async function purgeCurrentChatDatabaseState_ACU(): Promise<ChatDatabasePurgeResult_ACU> {
    const result = await purgeCurrentChatDatabaseStateCore_ACU();
    if (!result.saved) return result;
    const rebuildWarnings = await rebuildEmptyRuntimeFromGlobalTemplateAfterPurge_ACU();
    if (rebuildWarnings.length === 0) return result;
    return {
        ...result,
        cleanupWarnings: [...(result.cleanupWarnings || []), ...rebuildWarnings],
    };
}

async function purgeCurrentChatDatabaseStateCore_ACU(): Promise<ChatDatabasePurgeResult_ACU> {
    const emptyResult: ChatDatabasePurgeResult_ACU = { saved: false, clearedMessageCount: 0, removedMetadata: [], error: '当前聊天记录为空。' };
    const chat = getChatArray_ACU();
    if (!Array.isArray(chat) || chat.length === 0) {
        return emptyResult;
    }

    const identityBefore = captureChatIdentity_ACU();

    return runTableWriteTransaction_ACU({
        source: 'system_cleanup',
        reason: 'purgeCurrentChatDatabaseState',
        isolationKey: '',
        writeSet: [{ kind: 'all' }],
        maintenanceMode: 'exclusive',
    }, async (): Promise<ChatDatabasePurgeResult_ACU> => {
        const liveChat = getChatArray_ACU();
        if (!Array.isArray(liveChat) || liveChat.length === 0) {
            return { ...emptyResult, error: '硬清空期间聊天记录变为空，已中止。' };
        }

        const messageSnapshots = snapshotMessages_ACU(liveChat);
        const scopeSnapshot = snapshotFirstMessageScope_ACU(liveChat);
        const metadataSnapshot = snapshotChatMetadataFields_ACU([
            CHAT_SCOPED_CONFIG_FIELD_ACU,
            CHAT_SHEET_GUIDE_FIELD_ACU,
        ]);
        const removedMetadata: string[] = [];

        let clearedMessageCount = 0;
        for (const msg of liveChat) {
            if (!msg || typeof msg !== 'object') continue;
            const hadField = scanResidualTableFields_ACU(msg).length > 0;
            clearAllTableFields_ACU(msg);
            if (hadField) clearedMessageCount += 1;
        }

        const hadScope = peekChatScopedConfigContainer_ACU(liveChat) !== null
            || scanResidualFirstMessageScopeFields_ACU(liveChat).includes('TavernDB_ACU_ScopedConfig');
        const hadGuide = peekChatSheetGuideContainer_ACU(liveChat) !== null
            || scanResidualFirstMessageScopeFields_ACU(liveChat).includes('TavernDB_ACU_InternalSheetGuide');
        const hadLegacyGuide = scanResidualFirstMessageScopeFields_ACU(liveChat).includes('TavernDB_ACU_TableHeaderGuide');

        setChatScopedConfigContainer_ACU(liveChat, null);
        setChatSheetGuideContainer_ACU(liveChat, null);
        const first = Array.isArray(liveChat) && liveChat.length > 0 ? liveChat[0] : null;
        if (first && typeof first === 'object') {
            delete (first as Record<string, unknown>)['TavernDB_ACU_TableHeaderGuide'];
        }

        if (hadScope) removedMetadata.push('TavernDB_ACU_ScopedConfig');
        if (hadGuide) removedMetadata.push('TavernDB_ACU_InternalSheetGuide');
        if (hadLegacyGuide) removedMetadata.push('TavernDB_ACU_TableHeaderGuide');

        const identityAfter = captureChatIdentity_ACU();
        if (identityBefore !== identityAfter) {
            restoreMessages_ACU(messageSnapshots);
            restoreFirstMessageScope_ACU(scopeSnapshot);
            restoreChatMetadataFields_ACU(metadataSnapshot);
            return { ...emptyResult, error: describeChatIdentityChange_ACU(identityBefore, identityAfter) };
        }

        const residualMessages: Array<{ index: number; fields: string[] }> = [];
        for (let index = 0; index < liveChat.length; index += 1) {
            const residual = scanResidualTableFields_ACU(liveChat[index]);
            if (residual.length > 0) residualMessages.push({ index, fields: residual });
        }
        const residualScopeFields = scanResidualFirstMessageScopeFields_ACU(liveChat);
        if (residualMessages.length > 0 || residualScopeFields.length > 0) {
            restoreMessages_ACU(messageSnapshots);
            restoreFirstMessageScope_ACU(scopeSnapshot);
            restoreChatMetadataFields_ACU(metadataSnapshot);
            return {
                ...emptyResult,
                error: `硬清空残留扫描未通过（消息残留=${residualMessages.map(item => `#${item.index}:${item.fields.join(',')}`).join('；') || '无'}；首条镜像残留=${residualScopeFields.join(',') || '无'}），已回滚。`,
            };
        }

        try {
            await saveChatToHostStrict_ACU();
        } catch (error: any) {
            const rollbackError = await restoreAndPersistRollback_ACU(messageSnapshots, scopeSnapshot, metadataSnapshot);
            const saveError = error?.message || String(error || '未知错误');
            return {
                ...emptyResult,
                error: rollbackError
                    ? `硬清空严格保存失败（${saveError}）；内存已回滚，但回滚严格保存也失败（${rollbackError}）。`
                    : `硬清空严格保存失败，已回滚并严格保存恢复状态：${saveError}`,
            };
        }

        const postResidualMessages: Array<{ index: number; fields: string[] }> = [];
        for (let index = 0; index < liveChat.length; index += 1) {
            const residual = scanResidualTableFields_ACU(liveChat[index]);
            if (residual.length > 0) postResidualMessages.push({ index, fields: residual });
        }
        const postResidualScopeFields = scanResidualFirstMessageScopeFields_ACU(liveChat);
        const postScopedConfig = peekChatScopedConfigContainer_ACU(liveChat);
        const postSheetGuide = peekChatSheetGuideContainer_ACU(liveChat);
        if (postResidualMessages.length > 0 || postResidualScopeFields.length > 0 || postScopedConfig !== null || postSheetGuide !== null) {
            return {
                saved: true,
                clearedMessageCount,
                removedMetadata,
                cleanupWarnings: [`硬清空已保存，但保存后残留扫描发现未清空状态（消息残留=${postResidualMessages.map(item => `#${item.index}:${item.fields.join(',')}`).join('；') || '无'}；首条镜像残留=${postResidualScopeFields.join(',') || '无'}；ScopedConfig=${postScopedConfig === null ? '无' : '存在'}；SheetGuide=${postSheetGuide === null ? '无' : '存在'}），请人工检查。`],
            };
        }

        clearTableRuntimeWithoutReload_ACU();

        const cleanupWarnings: string[] = [];
        cleanupWarnings.push(...await cleanupVectorManifestsFromSnapshots_ACU(messageSnapshots));
        cleanupWarnings.push(...await cleanupDatabaseGeneratedWorldbookEntries_ACU());

        logDebug_ACU(`[硬清空] 已完成当前聊天数据库状态硬清空：清空 ${clearedMessageCount} 条消息，移除 ${removedMetadata.join(', ') || '无'}。`);
        return {
            saved: true,
            clearedMessageCount,
            removedMetadata,
            ...(cleanupWarnings.length > 0 ? { cleanupWarnings } : {}),
        };
    });
}
