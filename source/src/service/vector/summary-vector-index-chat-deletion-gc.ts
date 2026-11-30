
import { listAllHostChatNames_ACU } from '../../data/gateways/chat-gateway';
import {
    clearSummaryVectorFlushTasksByScope_ACU,
    deleteSummaryVectorHotCacheByScope_ACU,
} from '../../data/storage/vector-index-hot-cache';
import {
    loadVectorIndexRegistry_ACU,
    resolveVectorIndexRegistryFileScope_ACU,
} from '../../data/storage/vector-index-st-files-storage';
import { currentChatFileIdentifier_ACU } from '../runtime/state-manager';
import { cleanChatName_ACU, logDebug_ACU, logWarn_ACU } from '../../shared/utils';
import {
    normalizeSummaryVectorIndexScope_ACU,
    serializeSummaryVectorIndexScope_ACU,
    type SummaryVectorIndexCanonicalScope_ACU,
} from '../../shared/summary-vector-index-scope';
import { cleanupUnreachableSummaryVectorIndexFiles_ACU } from './summary-vector-index-storage-service';

const SUMMARY_VECTOR_ORPHAN_SWEEP_THROTTLE_KEY_ACU = 'TavernDB_ACU_vector_orphan_sweep_last_run';
const SUMMARY_VECTOR_ORPHAN_SWEEP_INTERVAL_MS_ACU = 24 * 60 * 60_000;
const SUMMARY_VECTOR_RETENTION_GC_INTERVAL_MS_ACU = 30 * 60_000;

const retentionGcLastRunByScope_ACU = new Map<string, number>();

export interface SummaryVectorChatDeletionCleanupResult_ACU {
    performed: boolean;
    reason?: string;
    scopeCount: number;
    deletedFileCount: number;
}

function getCurrentChatKey_ACU(): string {
    return String(currentChatFileIdentifier_ACU || '').trim();
}

async function collectRegistryScopesByChatKeys_ACU(
    matchChatKey: (chatKey: string) => boolean,
): Promise<SummaryVectorIndexCanonicalScope_ACU[]> {
    const registry = await loadVectorIndexRegistry_ACU();
    const byToken = new Map<string, SummaryVectorIndexCanonicalScope_ACU>();
    for (const file of registry.files) {
        if (!String(file?.path || '').trim()) continue;
        const resolved = resolveVectorIndexRegistryFileScope_ACU(file);
        if (!resolved || !matchChatKey(resolved.chatKey)) continue;
        const scope = normalizeSummaryVectorIndexScope_ACU(resolved);
        byToken.set(serializeSummaryVectorIndexScope_ACU(scope), scope);
    }
    return Array.from(byToken.values());
}

async function cleanupScopesEverywhere_ACU(
    scopes: SummaryVectorIndexCanonicalScope_ACU[],
    chatKeys: string[],
): Promise<number> {
    for (const chatKey of chatKeys) {
        const scope = { chatKey, isolationKey: '', sourceTableKey: '' };
        if ((await deleteSummaryVectorHotCacheByScope_ACU(scope)) !== true) {
            logWarn_ACU(`[交火向量索引] 删除聊天后热缓存清理失败：chatKey=${chatKey}，残留将在后续读取时自愈。`);
        }
        if ((await clearSummaryVectorFlushTasksByScope_ACU(scope)) !== true) {
            logWarn_ACU(`[交火向量索引] 删除聊天后 flush 任务清理失败：chatKey=${chatKey}，残留将在后续读取时自愈。`);
        }
    }
    if (scopes.length === 0) return 0;
    const gcResult = await cleanupUnreachableSummaryVectorIndexFiles_ACU({ scopeHints: scopes });
    return Array.isArray(gcResult?.deletedPaths) ? gcResult.deletedPaths.length : 0;
}

export async function cleanupSummaryVectorIndexForDeletedChat_ACU(
    deletedChatName: string,
): Promise<SummaryVectorChatDeletionCleanupResult_ACU> {
    const chatKey = cleanChatName_ACU(String(deletedChatName || ''));
    if (!chatKey) {
        return { performed: false, reason: 'empty_chat_name', scopeCount: 0, deletedFileCount: 0 };
    }
    if (chatKey === getCurrentChatKey_ACU()) {
        logWarn_ACU(`[交火向量索引] 聊天删除清理跳过：目标即当前聊天 ${chatKey}`);
        return { performed: false, reason: 'target_is_current_chat', scopeCount: 0, deletedFileCount: 0 };
    }
    const aliveChatNames = await listAllHostChatNames_ACU();
    if (aliveChatNames === null) {
        logWarn_ACU('[交火向量索引] 聊天删除清理跳过：无法完整枚举存活聊天（fail-safe）');
        return { performed: false, reason: 'chat_enumeration_unavailable', scopeCount: 0, deletedFileCount: 0 };
    }
    if (aliveChatNames.has(chatKey)) {
        logDebug_ACU(`[交火向量索引] 聊天删除清理跳过：仍存在同名存活聊天 ${chatKey}`);
        return { performed: false, reason: 'same_name_chat_alive', scopeCount: 0, deletedFileCount: 0 };
    }
    const scopes = await collectRegistryScopesByChatKeys_ACU((candidate) => candidate === chatKey);
    const deletedFileCount = await cleanupScopesEverywhere_ACU(scopes, [chatKey]);
    logDebug_ACU(`[交火向量索引] 聊天删除清理完成：chatKey=${chatKey}, scopes=${scopes.length}, deletedFiles=${deletedFileCount}`);
    return { performed: true, scopeCount: scopes.length, deletedFileCount };
}

export async function sweepOrphanSummaryVectorIndexFiles_ACU(): Promise<SummaryVectorChatDeletionCleanupResult_ACU> {
    try {
        const lastRun = Number(globalThis.localStorage?.getItem(SUMMARY_VECTOR_ORPHAN_SWEEP_THROTTLE_KEY_ACU) || 0);
        if (Number.isFinite(lastRun) && Date.now() - lastRun < SUMMARY_VECTOR_ORPHAN_SWEEP_INTERVAL_MS_ACU) {
            return { performed: false, reason: 'throttled', scopeCount: 0, deletedFileCount: 0 };
        }
    } catch (_error) {
    }
    const aliveChatNames = await listAllHostChatNames_ACU();
    if (aliveChatNames === null) {
        logWarn_ACU('[交火向量索引] 孤儿清扫跳过：无法完整枚举存活聊天（fail-safe）');
        return { performed: false, reason: 'chat_enumeration_unavailable', scopeCount: 0, deletedFileCount: 0 };
    }
    const currentChatKey = getCurrentChatKey_ACU();
    const scopes = await collectRegistryScopesByChatKeys_ACU((candidate) => (
        !!candidate && candidate !== currentChatKey && !aliveChatNames.has(candidate)
    ));
    const orphanChatKeys = Array.from(new Set(scopes.map((scope) => scope.chatKey)));
    const deletedFileCount = await cleanupScopesEverywhere_ACU(scopes, orphanChatKeys);
    try {
        globalThis.localStorage?.setItem(SUMMARY_VECTOR_ORPHAN_SWEEP_THROTTLE_KEY_ACU, String(Date.now()));
    } catch (_error) {
    }
    if (scopes.length > 0) {
        logDebug_ACU(`[交火向量索引] 孤儿清扫完成：orphanChats=${orphanChatKeys.length}, scopes=${scopes.length}, deletedFiles=${deletedFileCount}`);
    }
    return { performed: true, scopeCount: scopes.length, deletedFileCount };
}

export async function runScopedRetentionGcAfterFlush_ACU(scope: {
    chatKey: string;
    isolationKey: string;
    sourceTableKey: string;
}): Promise<void> {
    const canonical = normalizeSummaryVectorIndexScope_ACU(scope);
    const scopeKey = serializeSummaryVectorIndexScope_ACU(canonical);
    const lastRun = retentionGcLastRunByScope_ACU.get(scopeKey) || 0;
    if (Date.now() - lastRun < SUMMARY_VECTOR_RETENTION_GC_INTERVAL_MS_ACU) return;
    retentionGcLastRunByScope_ACU.set(scopeKey, Date.now());
    const gcResult = await cleanupUnreachableSummaryVectorIndexFiles_ACU({ scopeHints: [canonical] });
    const deletedCount = Array.isArray(gcResult?.deletedPaths) ? gcResult.deletedPaths.length : 0;
    if (deletedCount > 0) {
        logDebug_ACU(`[交火向量索引] retention GC 回收旧代快照：scope=${scopeKey}, deletedFiles=${deletedCount}`);
    }
}
