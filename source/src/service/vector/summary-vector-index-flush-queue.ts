import { currentChatFileIdentifier_ACU, getCurrentIsolationKey_ACU } from '../runtime/state-manager';
import { logDebug_ACU, logWarn_ACU } from '../../shared/utils';
import {
    deleteSummaryVectorFlushTask_ACU,
    deleteSummaryVectorFlushTaskStrict_ACU,
    getSummaryVectorFlushTask_ACU,
    getSummaryVectorFlushTaskStrict_ACU,
    invalidateSummaryVectorFlushTaskStrict_ACU,
    listSummaryVectorFlushTasks_ACU,
    reconcileLegacySummaryVectorFlushTaskStrict_ACU,
    markSummaryVectorFlushTaskReadyIfGenerationMatchesStrict_ACU,
    SummaryVectorFlushGenerationInvalidatedError_ACU,
    upsertSummaryVectorFlushTask_ACU,
    type SummaryVectorIndexFlushTaskMode_ACU,
    type SummaryVectorIndexFlushTaskRecord_ACU,
} from '../../data/storage/vector-index-hot-cache';
import {
    buildSummaryVectorIndexArchiveScopeKey_ACU,
    findSummaryTable_ACU,
    runSummaryVectorIndexArchiveScopeMutationExclusive_ACU,
    type SummaryVectorIndexArchiveResult_ACU,
} from './summary-vector-index-archive-service';
import {
    findTouchedSummarySheetKey_ACU,
    flushSummaryVectorMirrorNow_ACU,
    type SummaryVectorMirrorFlushResult_ACU,
} from './summary-vector-mirror-writer';
import {
    rebuildSummaryVectorMirror_ACU,
    type SummaryVectorMirrorRebuildReason_ACU,
} from './summary-vector-mirror-rebuild';
import { getCurrentWorldbookConfig_ACU } from '../settings/settings-readers';
import type { TableMutationWriteSetV2_ACU } from '../table/storage-frame-v2-types';
import { hasActiveProvisionalBridgeAnywhere_ACU } from '../table/manual-catch-up-provisional-bridge';
import { getChatArray_ACU } from '../../data/gateways/chat-gateway';
import { clearSummaryVectorIndexDirtyForRealign_ACU } from './summary-vector-index-realign-state';
import { runScopedRetentionGcAfterFlush_ACU } from './summary-vector-index-chat-deletion-gc';
import { logSummaryVectorIndexIdentityEvent_ACU } from './summary-vector-index-storage-service';
import { normalizeSummaryVectorIndexScope_ACU } from '../../shared/summary-vector-index-scope';
import { getEffectiveSummaryVectorIndexConfig_ACU } from './vector-memory-config';
import { hashUserInput_ACU } from '../../shared/utils';

const SUMMARY_VECTOR_INDEX_FLUSH_DEBOUNCE_MS_ACU = 2500;
const SUMMARY_VECTOR_INDEX_FLUSHING_STALE_MS_ACU = 60_000;
const SUMMARY_VECTOR_INDEX_FLUSH_MAX_ATTEMPTS_ACU = 5;
const SUMMARY_VECTOR_INDEX_FLUSH_RETRY_BACKOFF_MAX_MS_ACU = 5 * 60_000;

function computeFlushRetryBackoffMs_ACU(attemptCount: number): number {
    const attempts = Math.max(1, Math.floor(Number(attemptCount) || 1));
    const backoff = SUMMARY_VECTOR_INDEX_FLUSH_DEBOUNCE_MS_ACU * Math.pow(2, attempts - 1);
    return Math.min(backoff, SUMMARY_VECTOR_INDEX_FLUSH_RETRY_BACKOFF_MAX_MS_ACU);
}
const SUMMARY_VECTOR_INDEX_CREDENTIAL_COOLDOWN_MS_ACU = 30 * 60_000;
const summaryVectorFlushTimers_ACU = new Map<string, ReturnType<typeof setTimeout>>();
const summaryVectorFlushRunning_ACU = new Set<string>();
const summaryVectorCredentialCooldowns_ACU = new Map<string, { until: number; reason: string }>();

export interface SummaryVectorIndexFlushQueueOptions_ACU {
    targetMessageIndex?: number;
    mode?: SummaryVectorIndexFlushTaskMode_ACU;
    debounceMs?: number;
    reason?: string;
    isolationKey?: string;
    sourceTableKey?: string;
}

export interface SummaryVectorIndexFlushQueueResult_ACU {
    queued: boolean;
    skipped?: boolean;
    reason?: string;
    scopeKey?: string;
    debounceUntil?: number;
}

export interface SummaryVectorIndexFlushNowResult_ACU {
    success: boolean;
    skipped?: boolean;
    reason?: string;
    result?: SummaryVectorIndexArchiveResult_ACU | SummaryVectorMirrorFlushResult_ACU;
    error?: string;
}

export function scheduleSummaryVectorMirrorFlushAfterPersist_ACU(options: {
    changedSheetKeys?: string[];
    writeSet?: TableMutationWriteSetV2_ACU;
    reason: string;
}): void {
    try {
        const worldbook = getCurrentWorldbookConfig_ACU();
        if (worldbook.summaryVectorIndexModeEnabled !== true || worldbook.summaryVectorMirrorEnabled === false) return;
        const sourceTableKey = findTouchedSummarySheetKey_ACU({
            changedSheetKeys: options.changedSheetKeys,
            writeSet: options.writeSet,
        });
        if (!sourceTableKey) return;
        void enqueueSummaryVectorIndexFlush_ACU({
            sourceTableKey,
            reason: options.reason,
        }).catch((error: any) => {
            logWarn_ACU('[向量镜像] persist 后入队失败（不影响表格保存）:', error?.message || error);
        });
    } catch (error: any) {
        logWarn_ACU('[向量镜像] persist 后入队检查失败（不影响表格保存）:', error?.message || error);
    }
}

export function buildSummaryVectorIndexFlushScopeKey_ACU(
    chatKey: string,
    isolationKey: string,
    sourceTableKey: string,
): string {
    return buildSummaryVectorIndexArchiveScopeKey_ACU(
        normalizeSummaryVectorIndexScope_ACU({ chatKey, isolationKey, sourceTableKey }),
    );
}

function normalizeErrorMessage_ACU(error: unknown): string {
    if (error instanceof Error) return error.message || error.name || '未知错误';
    if (typeof error === 'string') return error;
    try {
        const text = JSON.stringify(error);
        return text && text !== '{}' ? text : String(error || '未知错误');
    } catch {
        return String(error || '未知错误');
    }
}

function isLegacyDefaultFlushTask_ACU(
    task: SummaryVectorIndexFlushTaskRecord_ACU,
    scope: { chatKey: string; isolationKey: string; sourceTableKey: string },
    canonicalScopeKey: string,
): boolean {
    return !String(task.isolationKey || '').trim()
        && task.chatKey === scope.chatKey
        && task.sourceTableKey === scope.sourceTableKey
        && scope.isolationKey === 'default';
}

async function reconcileLegacyDefaultFlushTask_ACU(
    task: SummaryVectorIndexFlushTaskRecord_ACU,
    scope: { chatKey: string; isolationKey: string; sourceTableKey: string },
    canonicalScopeKey: string,
): Promise<SummaryVectorIndexFlushTaskRecord_ACU | null> {
    clearFlushTimer_ACU(task.scopeKey);
    const reconciliation = await reconcileLegacySummaryVectorFlushTaskStrict_ACU({
        legacyScopeKey: task.scopeKey,
        canonicalScopeKey,
        ...scope,
    });
    logSummaryVectorIndexIdentityEvent_ACU(
        reconciliation.outcome === 'quarantined' ? 'warn' : 'debug',
        'flush',
        reconciliation.outcome === 'quarantined' ? 'legacy_scope_conflict_quarantined' : 'legacy_scope_migrated',
        {
            scopeFingerprint: canonicalScopeKey,
            error: `legacy=${task.scopeKey}; outcome=${reconciliation.outcome}`,
        },
    );
    return reconciliation.task;
}

function shouldClearSummaryVectorIndexDirtyAfterFlush_ACU(
    result: SummaryVectorIndexArchiveResult_ACU | SummaryVectorMirrorFlushResult_ACU,
): boolean {
    if (!result.success) return false;
    if (result.skipped && result.reason === 'summary_table_not_found') {
        return false;
    }
    return true;
}

function resolveAutomaticMirrorRebuildReason_ACU(
    writerReason: string | undefined,
): SummaryVectorMirrorRebuildReason_ACU | null {
    if (writerReason === 'no_mirror') return 'initial';
    if (
        writerReason === 'chain_conflict'
        || writerReason === 'checkpoint_mismatch'
        || writerReason === 'manifest_unavailable'
    ) {
        return 'rebuild_repair';
    }
    return null;
}

function isAutomaticRebuildTerminalFailure_ACU(reason: string | undefined): boolean {
    return reason === 'summary_vector_index_config_invalid'
        || reason === 'unsupported_replay_base'
        || reason === 'duplicate_row_id'
        || reason === 'target_message_invalid'
        || reason === 'target_message_not_found';
}

function clearFlushTimer_ACU(scopeKey: string): void {
    const timer = summaryVectorFlushTimers_ACU.get(scopeKey);
    if (timer) clearTimeout(timer);
    summaryVectorFlushTimers_ACU.delete(scopeKey);
}

async function markFlushTaskFailure_ACU(
    task: SummaryVectorIndexFlushTaskRecord_ACU,
    error: string,
    terminal = false,
    options: { scheduleRetry?: boolean } = {},
): Promise<void> {
    const attemptCount = Math.max(0, Number(task.attemptCount) || 0);
    const attemptsExhausted = !terminal
        && options.scheduleRetry === true
        && attemptCount >= SUMMARY_VECTOR_INDEX_FLUSH_MAX_ATTEMPTS_ACU;
    const finalTerminal = terminal || attemptsExhausted;
    const finalError = attemptsExhausted
        ? `${error}（已连续失败 ${attemptCount} 次，达到自动重试上限，可通过“立即重建”手动恢复）`
        : error;
    const retryDelayMs = finalTerminal
        ? SUMMARY_VECTOR_INDEX_FLUSH_DEBOUNCE_MS_ACU
        : computeFlushRetryBackoffMs_ACU(attemptCount);
    const updated = await upsertSummaryVectorFlushTask_ACU({
        scopeKey: task.scopeKey,
        chatKey: task.chatKey,
        isolationKey: task.isolationKey,
        sourceTableKey: task.sourceTableKey,
        targetMessageIndex: task.targetMessageIndex,
        generation: task.generation,
        mode: task.mode,
        status: finalTerminal ? 'failed_terminal' : 'failed_retryable',
        requestedAt: task.requestedAt,
        debounceUntil: Date.now() + retryDelayMs,
        lastError: finalError,
    });
    logSummaryVectorIndexIdentityEvent_ACU(finalTerminal ? 'warn' : 'debug', 'flush', finalTerminal ? 'failed_terminal' : 'failed_retryable', {
        scopeFingerprint: task.scopeKey,
        error: finalError,
    });
    if (!finalTerminal
        && options.scheduleRetry === true
        && updated
        && updated.generation === task.generation
        && updated.status === 'failed_retryable') {
        scheduleFlushTaskTimer_ACU(updated);
        logDebug_ACU(`[交火向量索引] flush 失败已自动重排：scope=${task.scopeKey}, attempt=${attemptCount}, delayMs=${retryDelayMs}`);
    }
}


function scheduleFlushTaskTimer_ACU(task: SummaryVectorIndexFlushTaskRecord_ACU): void {
    clearFlushTimer_ACU(task.scopeKey);

    const delay = Math.max(0, Math.min(Math.max(0, task.debounceUntil - Date.now()), 2_147_483_647));
    logDebug_ACU(`[交火向量索引] 防抖定时器已设置：scope=${task.scopeKey}, delay=${delay}ms, mode=${task.mode}`);
    const timer = setTimeout(() => {
        logDebug_ACU(`[交火向量索引] 防抖定时器触发：scope=${task.scopeKey}, 开始执行 flush`);
        summaryVectorFlushTimers_ACU.delete(task.scopeKey);
        const liveChatKey = String(currentChatFileIdentifier_ACU || '').trim();
        if (!liveChatKey || liveChatKey !== String(task.chatKey || '').trim()) {
            logDebug_ACU(`[交火向量索引] 防抖定时器跳票：scope=${task.scopeKey}, task=${String(task.chatKey || '')}, live=${liveChatKey || '(空)'}`);
            return;
        }
        void flushSummaryVectorIndexTaskNow_ACU(task.scopeKey);
    }, delay);
    summaryVectorFlushTimers_ACU.set(task.scopeKey, timer);
}

function getActiveCredentialCooldown_ACU(credentialFingerprint: string): { until: number; reason: string } | null {
    if (!credentialFingerprint) return null;
    const entry = summaryVectorCredentialCooldowns_ACU.get(credentialFingerprint);
    if (!entry) return null;
    if (Date.now() >= entry.until) {
        summaryVectorCredentialCooldowns_ACU.delete(credentialFingerprint);
        return null;
    }
    return entry;
}

function recordCredentialCooldown_ACU(credentialFingerprint: string, reason: string): void {
    if (!credentialFingerprint) return;
    summaryVectorCredentialCooldowns_ACU.set(credentialFingerprint, {
        until: Date.now() + SUMMARY_VECTOR_INDEX_CREDENTIAL_COOLDOWN_MS_ACU,
        reason,
    });
    logSummaryVectorIndexIdentityEvent_ACU('warn', 'flush', 'credential_cooldown_armed', {
        scopeFingerprint: 'credential-fingerprint',
        error: reason,
    });
}

export function clearSummaryVectorIndexCredentialCooldowns_ACU(): void {
    summaryVectorCredentialCooldowns_ACU.clear();
    logSummaryVectorIndexIdentityEvent_ACU('debug', 'flush', 'credential_cooldown_cleared', {
        scopeFingerprint: 'credential-fingerprint',
        error: 'manual rebuild or credential change cleared cooldowns',
    });
}


async function resumeQueuedFlushTaskAfterRunner_ACU(scopeKey: string, completedGeneration: number): Promise<void> {
    const current = await getSummaryVectorFlushTaskStrict_ACU(scopeKey);
    if (!current
        || current.generation === completedGeneration
        || current.status === 'invalidated'
        || current.status === 'ready'
        || current.status === 'failed_terminal'
        || current.status === 'blocked_needs_rebuild') {
        return;
    }
    if (current.status === 'queued' || current.status === 'dirty' || current.status === 'failed_retryable') {
        scheduleFlushTaskTimer_ACU(current);
        logDebug_ACU(`[交火向量索引] 旧 flush 完成后已接力调度新 generation：scope=${scopeKey}, generation=${current.generation}`);
    }
}

export async function enqueueSummaryVectorIndexFlush_ACU(options: SummaryVectorIndexFlushQueueOptions_ACU = {}): Promise<SummaryVectorIndexFlushQueueResult_ACU> {
    if (getCurrentWorldbookConfig_ACU().summaryVectorMirrorEnabled === false) {
        return { queued: false, skipped: true, reason: 'summary_vector_mirror_disabled' };
    }
    const selectedSummary = findSummaryTable_ACU();
    const rawChatKey = String(currentChatFileIdentifier_ACU || '').trim();
    if (!rawChatKey) {
        return { queued: false, skipped: true, reason: 'flush_scope_unresolved' };
    }
    const activeScope = normalizeSummaryVectorIndexScope_ACU({
        chatKey: rawChatKey,
        isolationKey: getCurrentIsolationKey_ACU(),
        sourceTableKey: selectedSummary?.summaryKey,
    });
    const scope = normalizeSummaryVectorIndexScope_ACU({
        chatKey: rawChatKey,
        isolationKey: options.isolationKey ?? getCurrentIsolationKey_ACU(),
        sourceTableKey: options.sourceTableKey ?? selectedSummary?.summaryKey,
    });
    if (!selectedSummary?.summaryKey || scope.sourceTableKey !== activeScope.sourceTableKey) {
        return { queued: false, skipped: true, reason: 'summary_table_not_found' };
    }
    const { chatKey, isolationKey, sourceTableKey } = scope;

    const now = Date.now();
    const rawDebounceMs = options.debounceMs == null
        ? SUMMARY_VECTOR_INDEX_FLUSH_DEBOUNCE_MS_ACU
        : Number(options.debounceMs);
    const debounceMs = Number.isFinite(rawDebounceMs)
        ? Math.max(0, rawDebounceMs)
        : SUMMARY_VECTOR_INDEX_FLUSH_DEBOUNCE_MS_ACU;
    const scopeKey = buildSummaryVectorIndexFlushScopeKey_ACU(chatKey, isolationKey, sourceTableKey);
    return runSummaryVectorIndexArchiveScopeMutationExclusive_ACU(scopeKey, async () => {
        const existingTask = await getSummaryVectorFlushTaskStrict_ACU(scopeKey);
        const generation = existingTask?.status === 'invalidated' || existingTask?.status === 'flushing'
            ? existingTask.generation + 1
            : existingTask?.generation;
        const task = await upsertSummaryVectorFlushTask_ACU({
            scopeKey,
            chatKey,
            isolationKey,
            sourceTableKey,
            generation,
            mode: 'sync',
            status: 'queued',
            requestedAt: now,
            debounceUntil: now + debounceMs,
        });
        if (!task) {
            return { queued: false, skipped: true, reason: 'flush_task_persist_failed', scopeKey };
        }
        scheduleFlushTaskTimer_ACU(task);
        logDebug_ACU(`[交火向量索引] 已加入防抖 flush 队列：scope=${scopeKey}, mode=${task.mode}, debounceMs=${debounceMs}, reason=${options.reason || ''}`);
        return { queued: true, scopeKey, debounceUntil: task.debounceUntil };
    });
}

export async function flushSummaryVectorIndexTaskNow_ACU(scopeKey: string): Promise<SummaryVectorIndexFlushNowResult_ACU> {
    let task = await getSummaryVectorFlushTask_ACU(scopeKey);
    if (!task) return { success: true, skipped: true, reason: 'flush_task_not_found' };
    if (task.status === 'invalidated') return { success: true, skipped: true, reason: 'flush_scope_invalidated' };
    let expectedGeneration = Math.max(0, Number(task.generation) || 0);
    if (summaryVectorFlushRunning_ACU.has(task.scopeKey)) {
        return { success: true, skipped: true, reason: 'flush_already_running' };
    }

    const activeScope = normalizeSummaryVectorIndexScope_ACU({
        chatKey: currentChatFileIdentifier_ACU,
        isolationKey: getCurrentIsolationKey_ACU(),
        sourceTableKey: findSummaryTable_ACU()?.summaryKey,
    });
    const activeChatKey = activeScope.chatKey;
    if (task.chatKey !== activeChatKey) {
        const message = `flush scope 与当前聊天上下文不一致：task=${task.chatKey}, active=${activeChatKey}`;
        await markFlushTaskFailure_ACU(task, message, false);
        logWarn_ACU('[交火向量索引] 跳过防抖 flush，当前上下文不匹配:', message);
        return { success: false, reason: 'flush_scope_mismatch', error: message };
    }
    const taskScope = normalizeSummaryVectorIndexScope_ACU(task);
    const expectedScopeKey = buildSummaryVectorIndexFlushScopeKey_ACU(taskScope.chatKey, taskScope.isolationKey, taskScope.sourceTableKey);
    const canonicalActiveScopeKey = buildSummaryVectorIndexFlushScopeKey_ACU(
        activeScope.chatKey,
        activeScope.isolationKey,
        activeScope.sourceTableKey,
    );
    if (isLegacyDefaultFlushTask_ACU(task, activeScope, canonicalActiveScopeKey)) {
        const reconciled = await reconcileLegacyDefaultFlushTask_ACU(task, activeScope, canonicalActiveScopeKey);
        if (!reconciled || reconciled.status === 'failed_terminal') {
            return { success: true, skipped: true, reason: 'flush_legacy_scope_quarantined' };
        }
        return flushSummaryVectorIndexTaskNow_ACU(canonicalActiveScopeKey);
    }
    if (task.chatKey !== taskScope.chatKey
        || task.isolationKey !== taskScope.isolationKey
        || task.sourceTableKey !== taskScope.sourceTableKey
        || task.scopeKey !== expectedScopeKey) {
        const message = `旧版 flush task 缺少可验证三元 scope，已从队列中清理：task=${task.scopeKey}`;
        clearFlushTimer_ACU(task.scopeKey);
        await deleteSummaryVectorFlushTask_ACU(task.scopeKey);
        logSummaryVectorIndexIdentityEvent_ACU('debug', 'flush', 'legacy_scope_purged', {
            scopeFingerprint: task.scopeKey,
            error: message,
        });
        logDebug_ACU('[交火向量索引] 已清理身份不完整的旧版 flush task:', message);
        return { success: true, skipped: true, reason: 'flush_legacy_scope_purged' };
    }
    const activeIsolationKey = activeScope.isolationKey;
    if (task.isolationKey !== activeIsolationKey) {
        const message = `flush isolation 与当前上下文不一致：task=${task.isolationKey}, active=${activeIsolationKey}`;
        await markFlushTaskFailure_ACU(task, message, false);
        return { success: false, reason: 'flush_scope_mismatch', error: message };
    }

    const selectedSummary = findSummaryTable_ACU();
    if (!selectedSummary?.summaryKey || normalizeSummaryVectorIndexScope_ACU({ sourceTableKey: selectedSummary.summaryKey }).sourceTableKey !== task.sourceTableKey) {
        const message = `flush scope 对应纪要表不可用：sourceTableKey=${task.sourceTableKey}`;
        await markFlushTaskFailure_ACU(task, message, false);
        logWarn_ACU('[交火向量索引] 跳过防抖 flush，纪要表不可用:', message);
        return { success: false, reason: 'summary_table_not_found_for_flush', error: message };
    }

    const claimedTask = await runSummaryVectorIndexArchiveScopeMutationExclusive_ACU(task.scopeKey, async () => {
        const current = await getSummaryVectorFlushTaskStrict_ACU(task.scopeKey);
        const currentGeneration = Math.max(0, Number(current?.generation) || 0);
        if (!current
            || currentGeneration !== expectedGeneration
            || (current.status !== 'queued' && current.status !== 'dirty' && current.status !== 'failed_retryable')) {
            return null;
        }
        return upsertSummaryVectorFlushTask_ACU({
            scopeKey: current.scopeKey,
            chatKey: current.chatKey,
            isolationKey: current.isolationKey,
            sourceTableKey: current.sourceTableKey,
            targetMessageIndex: current.targetMessageIndex,
            mode: current.mode,
            status: 'flushing',
            generation: currentGeneration,
            requestedAt: current.requestedAt,
            debounceUntil: current.debounceUntil,
        });
    });
    if (!claimedTask) return { success: true, skipped: true, reason: 'flush_claim_superseded' };
    task = claimedTask;
    expectedGeneration = task.generation;
    summaryVectorFlushRunning_ACU.add(task.scopeKey);
    clearFlushTimer_ACU(task.scopeKey);
    try {
        try {
            const cooldownConfig = getEffectiveSummaryVectorIndexConfig_ACU();
            const cooldownFingerprint = hashUserInput_ACU([
                String(cooldownConfig.embeddingEndpoint || '').trim(),
                String(cooldownConfig.embeddingModel || '').trim(),
                String(cooldownConfig.embeddingApiKey || '').trim(),
            ].join('|'));
            const activeCooldown = getActiveCredentialCooldown_ACU(cooldownFingerprint);
            if (activeCooldown) {
                const cooldownError = `凭据冷却中（${activeCooldown.reason}），停止重复扣费重试。`;
                logWarn_ACU(`[交火向量索引] 防抖 flush 因 credential cooldown 跳过：scope=${task.scopeKey}`);
                await markFlushTaskFailure_ACU(task, cooldownError, true);
                return { success: false, reason: 'credential_cooldown', result: undefined, error: cooldownError };
            }
        } catch (_cooldownConfigError) {
        }
        if (hasActiveProvisionalBridgeAnywhere_ACU(getChatArray_ACU())) {
            await upsertSummaryVectorFlushTask_ACU({
                scopeKey: task.scopeKey,
                chatKey: task.chatKey,
                isolationKey: task.isolationKey,
                sourceTableKey: task.sourceTableKey,
                generation: expectedGeneration,
                mode: 'sync',
                status: 'queued',
                requestedAt: task.requestedAt,
                debounceUntil: Date.now() + SUMMARY_VECTOR_INDEX_FLUSH_DEBOUNCE_MS_ACU,
            });
            return { success: true, skipped: true, reason: 'bridge_active' };
        }
        const result = await flushSummaryVectorMirrorNow_ACU({
            isolationKey: task.isolationKey,
            sourceTableKey: task.sourceTableKey,
            expectedFlushScopeKey: task.scopeKey,
            expectedFlushGeneration: expectedGeneration,
        });
        if (result.reason === 'bridge_active') {
            await upsertSummaryVectorFlushTask_ACU({
                scopeKey: task.scopeKey,
                chatKey: task.chatKey,
                isolationKey: task.isolationKey,
                sourceTableKey: task.sourceTableKey,
                generation: expectedGeneration,
                mode: 'sync',
                status: 'queued',
                requestedAt: task.requestedAt,
                debounceUntil: Date.now() + SUMMARY_VECTOR_INDEX_FLUSH_DEBOUNCE_MS_ACU,
            });
            return { success: true, skipped: true, reason: 'bridge_active', result };
        }
        if (result.needsRebuild) {
            const automaticReason = resolveAutomaticMirrorRebuildReason_ACU(result.reason);
            if (automaticReason) {
                const rebuilt = await rebuildSummaryVectorMirror_ACU({ reason: automaticReason });
                if (rebuilt.success) {
                    const completed = await markSummaryVectorFlushTaskReadyIfGenerationMatchesStrict_ACU(task.scopeKey, expectedGeneration);
                    if (completed) {
                        clearSummaryVectorIndexDirtyForRealign_ACU(task.scopeKey);
                    }
                    void runScopedRetentionGcAfterFlush_ACU({
                        chatKey: task.chatKey,
                        isolationKey: task.isolationKey,
                        sourceTableKey: task.sourceTableKey,
                    }).catch((error: any) => {
                        logWarn_ACU('[交火向量索引] retention GC 执行失败（不影响归档结果）:', error?.message || error);
                    });
                    logDebug_ACU(`[交火向量索引] flush 因 ${result.reason} 已自动重建：scope=${task.scopeKey}, rebuildReason=${automaticReason}`);
                    return {
                        success: true,
                        skipped: rebuilt.skipped,
                        reason: rebuilt.reason || automaticReason,
                        result,
                    };
                }
                const rebuildError = rebuilt.errors.join('; ') || rebuilt.reason || 'automatic_rebuild_failed';
                const isTerminalFailure = isAutomaticRebuildTerminalFailure_ACU(rebuilt.reason);
                await markFlushTaskFailure_ACU(task, rebuildError, isTerminalFailure, { scheduleRetry: true });
                logWarn_ACU(`[交火向量索引] flush 自动重建失败：scope=${task.scopeKey}, reason=${rebuilt.reason || ''}`, rebuildError);
                return { success: false, reason: rebuilt.reason, result, error: rebuildError };
            }
            const rebuildError = result.errors.join('; ') || result.reason || 'blocked_needs_rebuild';
            await upsertSummaryVectorFlushTask_ACU({
                scopeKey: task.scopeKey,
                chatKey: task.chatKey,
                isolationKey: task.isolationKey,
                sourceTableKey: task.sourceTableKey,
                generation: expectedGeneration,
                mode: 'sync',
                status: 'blocked_needs_rebuild',
                requestedAt: task.requestedAt,
                debounceUntil: task.debounceUntil,
                lastError: rebuildError,
            });
            return { success: false, reason: result.reason, result, error: rebuildError };
        }
        if (result.skipped && result.reason === 'flush_scope_invalidated') {
            return { success: true, skipped: true, reason: 'flush_scope_invalidated', result };
        }
        if (result.success) {
            const completed = await markSummaryVectorFlushTaskReadyIfGenerationMatchesStrict_ACU(task.scopeKey, expectedGeneration);
            if (completed && shouldClearSummaryVectorIndexDirtyAfterFlush_ACU(result)) {
                clearSummaryVectorIndexDirtyForRealign_ACU(task.scopeKey);
            }
            void runScopedRetentionGcAfterFlush_ACU({
                chatKey: task.chatKey,
                isolationKey: task.isolationKey,
                sourceTableKey: task.sourceTableKey,
            }).catch((error: any) => {
                logWarn_ACU('[交火向量索引] retention GC 执行失败（不影响归档结果）:', error?.message || error);
            });
            logDebug_ACU(`[交火向量索引] 防抖 flush 完成：scope=${task.scopeKey}, skipped=${result.skipped}, reason=${result.reason || ''}`);
            return { success: true, skipped: result.skipped, reason: result.reason, result };
        }
        const error = result.errors?.join('; ') || result.reason || 'summary_vector_index_flush_failed';
        if (result.credentialFingerprint) {
            recordCredentialCooldown_ACU(result.credentialFingerprint, error);
        }
        const isTerminalFailure = result.retryability === 'terminal'
            || result.reason === 'summary_vector_index_config_invalid'
            || result.reason === 'target_message_invalid'
            || result.reason === 'target_message_not_found';
        await markFlushTaskFailure_ACU(task, error, isTerminalFailure, { scheduleRetry: true });
        logWarn_ACU('[交火向量索引] 防抖 flush 失败:', error);
        return { success: false, reason: result.reason, result, error };
    } catch (error) {
        const message = normalizeErrorMessage_ACU(error);
        if (error instanceof SummaryVectorFlushGenerationInvalidatedError_ACU) return { success: true, skipped: true, reason: 'flush_scope_invalidated' };
        await markFlushTaskFailure_ACU(task, message, false, { scheduleRetry: true });
        logWarn_ACU('[交火向量索引] 防抖 flush 异常:', message);
        return { success: false, reason: 'flush_exception', error: message };
    } finally {
        summaryVectorFlushRunning_ACU.delete(task.scopeKey);
        await resumeQueuedFlushTaskAfterRunner_ACU(task.scopeKey, expectedGeneration);
    }
}

export async function clearSummaryVectorIndexFlushQueueForCurrentScope_ACU(params: {
    isolationKey: string;
    sourceTableKey: string;
}): Promise<number> {
    const scope = resolveCurrentSummaryVectorFlushScope_ACU(params);
    return runSummaryVectorIndexArchiveScopeMutationExclusive_ACU(
        scope.scopeKey,
        () => clearSummaryVectorIndexFlushQueueForCurrentScopeUnlocked_ACU(scope),
    );
}

export async function clearSummaryVectorIndexFlushQueueForCurrentScopeUnlocked_ACU(scope: {
    scopeKey: string;
    chatKey: string;
    isolationKey: string;
    sourceTableKey: string;
}): Promise<number> {
    clearFlushTimer_ACU(scope.scopeKey);
    const tombstone = await invalidateSummaryVectorFlushTaskStrict_ACU(scope);
    logDebug_ACU(`[交火向量索引] 已持久化 flush 失效墓碑：scope=${scope.scopeKey}, generation=${tombstone.generation}`);
    return 1;
}

export function resolveCurrentSummaryVectorFlushScope_ACU(params: {
    isolationKey: string;
    sourceTableKey: string;
}): {
    scopeKey: string;
    chatKey: string;
    isolationKey: string;
    sourceTableKey: string;
} {
    const rawChatKey = String(currentChatFileIdentifier_ACU || '').trim();
    const rawSourceTableKey = String(params.sourceTableKey || '').trim();
    if (!rawChatKey) throw new Error('清理交火向量 flush 队列失败：当前聊天标识为空');
    if (!rawSourceTableKey) throw new Error('清理交火向量 flush 队列失败：纪要表标识为空');
    const { chatKey, isolationKey, sourceTableKey } = normalizeSummaryVectorIndexScope_ACU({
        chatKey: rawChatKey,
        isolationKey: params.isolationKey,
        sourceTableKey: rawSourceTableKey,
    });

    const scopeKey = buildSummaryVectorIndexFlushScopeKey_ACU(chatKey, isolationKey, sourceTableKey);
    return { scopeKey, chatKey, isolationKey, sourceTableKey };
}

export async function restoreSummaryVectorIndexFlushQueueForCurrentChat_ACU(): Promise<number> {
    const rawChatKey = String(currentChatFileIdentifier_ACU || '').trim();
    if (!rawChatKey) return 0;
    const selectedSummary = findSummaryTable_ACU();
    const rawSourceTableKey = String(selectedSummary?.summaryKey || '').trim();
    if (!rawSourceTableKey) return 0;
    const { chatKey, isolationKey, sourceTableKey } = normalizeSummaryVectorIndexScope_ACU({
        chatKey: rawChatKey,
        isolationKey: getCurrentIsolationKey_ACU(),
        sourceTableKey: rawSourceTableKey,
    });
    const tasks = await listSummaryVectorFlushTasks_ACU({
        chatKey,
        isolationKey,
        sourceTableKey,
    });
    const activeScopeKey = buildSummaryVectorIndexFlushScopeKey_ACU(chatKey, isolationKey, sourceTableKey);
    let restored = 0;
    let purgedLegacy = 0;
    const scheduledScopeKeys = new Set<string>();
    const now = Date.now();
    for (const task of tasks) {
        if (task.status === 'invalidated') continue;
        if (isLegacyDefaultFlushTask_ACU(task, { chatKey, isolationKey, sourceTableKey }, activeScopeKey)) {
            const reconciled = await reconcileLegacyDefaultFlushTask_ACU(task, { chatKey, isolationKey, sourceTableKey }, activeScopeKey);
            if (!reconciled || reconciled.status === 'failed_terminal' || reconciled.status === 'invalidated') continue;
            if (scheduledScopeKeys.has(reconciled.scopeKey)) continue;
            if (reconciled.status === 'ready') {
                scheduledScopeKeys.add(reconciled.scopeKey);
                continue;
            }
            scheduleFlushTaskTimer_ACU(reconciled);
            scheduledScopeKeys.add(reconciled.scopeKey);
            restored += 1;
            continue;
        }
        if (typeof task.isolationKey !== 'string' || task.scopeKey !== activeScopeKey) {
            clearFlushTimer_ACU(task.scopeKey);
            await deleteSummaryVectorFlushTask_ACU(task.scopeKey);
            logSummaryVectorIndexIdentityEvent_ACU('debug', 'flush', 'legacy_scope_purged', {
                scopeFingerprint: task.scopeKey,
                error: `restore 时发现身份不完整的旧版 flush task：task=${task.scopeKey}`,
            });
            purgedLegacy += 1;
            continue;
        }
        if (task.status === 'ready' || task.status === 'failed_terminal') continue;
        if (task.status === 'flushing' && !summaryVectorFlushRunning_ACU.has(task.scopeKey) && now - task.updatedAt > SUMMARY_VECTOR_INDEX_FLUSHING_STALE_MS_ACU) {
            await markFlushTaskFailure_ACU(task, '上次 flush 在执行中断后超时，已重新排队。', false);
            const refreshed = await getSummaryVectorFlushTask_ACU(task.scopeKey);
            if (refreshed) {
                scheduleFlushTaskTimer_ACU(refreshed);
                restored += 1;
            }
            continue;
        }
        if (scheduledScopeKeys.has(task.scopeKey)) continue;
        scheduleFlushTaskTimer_ACU(task);
        scheduledScopeKeys.add(task.scopeKey);
        restored += 1;
    }
    if (restored > 0) {
        logDebug_ACU(`[交火向量索引] 已恢复当前 scope 防抖 flush 队列：scope=${activeScopeKey}, count=${restored}`);
    }
    if (purgedLegacy > 0) {
        logDebug_ACU(`[交火向量索引] 启动期清理身份不完整的旧版 flush task：count=${purgedLegacy}`);
    }
    return restored;
}
