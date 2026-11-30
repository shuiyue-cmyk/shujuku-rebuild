
import { isSummaryOrOutlineTable_ACU, logDebug_ACU, logError_ACU, logWarn_ACU } from '../../shared/utils';
import { logAutoFillSkip_ACU, logAutoFillStage_ACU } from '../../shared/trigger-diagnostics';
import { startRuntimePerformanceSpan_ACU } from '../../shared/runtime-performance';
import { getSortedSheetKeys_ACU } from '../template/chat-scope';
import { getLatestV2FullCheckpointMessageIndex_ACU, resolveTableHistoryStatesFromChat_ACU } from './table-history';
import { isAiFloor_ACU, countAiFloors_ACU } from '../../shared/ai-floor';
import { resolveTableApiPresetOverride_ACU } from '../../shared/table-api-preset-override';
import type { TableUpdatePostCommitWarning_ACU } from '../../shared/post-commit-warnings';

export interface TableUpdateItem {
    sheetKey: string;
    sheetName: string;
    indices: number[];
    allIndices: number[];
    requiresBoundaryStaging: boolean;
    groupId: number;
    batchSize: number;
    scheduleSignature: string;
    apiPreset: string;
}

export interface UpdateGroup {
    indices: number[];
    batchSize: number;
    groupId: number;
    scheduleSignature: string;
    sheetKeys: string[];
    sheetNames: string[];
    requiresBoundaryStaging: boolean;
}

export interface AutoUpdatePlan {
    tablesToUpdate: TableUpdateItem[];
    updateGroups: Record<string, UpdateGroup>;
    boundary: {
        fullCheckpointIndices: number[];
        requiresBoundaryStaging: boolean;
    };
}

export function buildAutoUpdatePlan_ACU(
    liveChat: any[],
    tableData: Record<string, any>,
    settings: any,
    isolationKey: string,
    performanceContext?: { runId?: string; parentSpanId?: string },
): AutoUpdatePlan {
    const tablesToUpdate: TableUpdateItem[] = [];
    const sheetKeys = getSortedSheetKeys_ACU(tableData);
    const performanceSpan = startRuntimePerformanceSpan_ACU('auto-update-plan', {
        ...performanceContext,
        settings,
        metrics: { messageCount: liveChat.length, sheetCount: sheetKeys.length },
    });

    const historyBySheetKey = resolveTableHistoryStatesFromChat_ACU(
        liveChat,
        sheetKeys.map(sheetKey => ({
            sheetKey,
            isSummaryTable: isSummaryOrOutlineTable_ACU(tableData[sheetKey]?.name),
            isolationKey,
            settings,
        })),
    );

    const allAiMessageIndices = liveChat
        .map((msg: any, index: number) => isAiFloor_ACU(msg) ? index : -1)
        .filter((index: number) => index !== -1);

    const totalAiMessages = allAiMessageIndices.length;

    const globalFrequency = settings.autoUpdateFrequency || 1;
    const globalSkip = settings.skipUpdateFloors || 0;

    const originalFullIndex = getLatestV2FullCheckpointMessageIndex_ACU(liveChat, isolationKey);

    for (const sheetKey of sheetKeys) {
        const table = tableData[sheetKey];
        if (!table) continue;

        const tableConfig = table.updateConfig || {};

        const rawDepth = Number.isFinite(tableConfig.contextDepth) ? tableConfig.contextDepth : -1;
        const rawFreq = Number.isFinite(tableConfig.updateFrequency) ? tableConfig.updateFrequency : -1;
        const rawSkip = Number.isFinite(tableConfig.skipFloors) ? tableConfig.skipFloors : -1;
        const rawBatch = Number.isFinite(tableConfig.batchSize) ? tableConfig.batchSize : -1;
        const rawGroupId = Number.isFinite(tableConfig.groupId) ? Math.trunc(tableConfig.groupId) : -1;

        const threshold = (rawDepth === -1 || rawDepth === 0) ? (settings.autoUpdateThreshold || 3) : Math.max(0, rawDepth);
        const frequency = (rawFreq === -1) ? globalFrequency : rawFreq;
        const skipFloors = Math.max(0, (rawSkip === -1) ? globalSkip : rawSkip);
        const groupId = rawGroupId;

        const history = historyBySheetKey.get(sheetKey);
        const lastUpdatedAiFloor = history?.lastTrackedUpdateAiFloor ?? 0;

        const effectiveUnrecordedFloors = Math.max(0, (totalAiMessages - skipFloors) - lastUpdatedAiFloor);

        logDebug_ACU(`[Trigger Check] Table: ${table.name}, TotalAI: ${totalAiMessages}, Skip: ${skipFloors}, LastUpdated: ${lastUpdatedAiFloor}, Unrecorded: ${effectiveUnrecordedFloors}, Freq: ${frequency}`);

        if (frequency > 0 && effectiveUnrecordedFloors >= frequency && threshold > 0) {
            const effectiveAiIndices = skipFloors > 0
                ? allAiMessageIndices.slice(0, -skipFloors)
                : allAiMessageIndices;

            const startIndexInAiArray = lastUpdatedAiFloor;

            logDebug_ACU(`[Trigger Check] EffIndicesLen: ${effectiveAiIndices.length}, StartIndex: ${startIndexInAiArray}`);

            if (startIndexInAiArray < effectiveAiIndices.length) {
                const unupdatedAiIndices = effectiveAiIndices.slice(startIndexInAiArray);
                const contextScopeIndices = effectiveAiIndices.slice(-threshold);

                logDebug_ACU(`[Trigger Check] Unupdated: ${unupdatedAiIndices.length}, ContextScope: ${contextScopeIndices.length}`);

                const indicesToUpdate = unupdatedAiIndices;
                const requiresBoundaryStaging = originalFullIndex >= 0
                    && indicesToUpdate.length > 0
                    && indicesToUpdate[0] < originalFullIndex;

                if (indicesToUpdate.length > 0) {
                    tablesToUpdate.push({
                        sheetKey,
                        sheetName: table.name,
                        indices: indicesToUpdate,
                        allIndices: indicesToUpdate,
                        requiresBoundaryStaging,
                        groupId,
                        batchSize: (rawBatch === -1) ? (settings.updateBatchSize || 3) : ((rawBatch > 0) ? rawBatch : (settings.updateBatchSize || 3)),
                        scheduleSignature: [groupId, threshold, frequency, skipFloors, rawBatch].join('|'),
                        apiPreset: resolveTableApiPresetOverride_ACU(settings.tableApiPresetOverridesByName, table.name),
                    });
                }
            }
        }
    }

    const updateGroups: Record<string, UpdateGroup> = {};

    tablesToUpdate.forEach(item => {
        const key = item.scheduleSignature + '|' + item.indices.join(',') + '|' + item.batchSize + '|' + (item.requiresBoundaryStaging ? 'staging' : 'normal') + '|preset:' + item.apiPreset;
        if (!updateGroups[key]) {
            updateGroups[key] = {
                indices: item.indices,
                batchSize: item.batchSize,
                groupId: item.groupId,
                scheduleSignature: item.scheduleSignature,
                requiresBoundaryStaging: item.requiresBoundaryStaging,
                sheetKeys: [],
                sheetNames: []
            };
        }
        updateGroups[key].sheetKeys.push(item.sheetKey);
        updateGroups[key].sheetNames.push(item.sheetName);
    });

    performanceSpan.end({
        groupCount: Object.keys(updateGroups).length,
        changedSheetCount: tablesToUpdate.length,
    });
    return {
        tablesToUpdate,
        updateGroups,
        boundary: {
            fullCheckpointIndices: originalFullIndex >= 0 ? [originalFullIndex] : [],
            requiresBoundaryStaging: tablesToUpdate.some(item => item.requiresBoundaryStaging),
        },
    };
}


export function checkAutoUpdatePreConditions_ACU(
    settings: any,
    coreApisAreReady: boolean,
    isAutoUpdatingCard: boolean,
    currentJsonTableData: any,
    allChatMessagesLength: number
): {
    canProceed: boolean;

    reason?: string;
    code?:
        | 'auto_update_disabled'
        | 'core_apis_not_ready'
        | 'update_in_flight'
        | 'api_not_configured'
        | 'runtime_not_ready'
        | 'chat_too_short';
} {
    if (!settings.autoUpdateEnabled) {
        return { canProceed: false, reason: 'Auto update is disabled via settings.', code: 'auto_update_disabled' };
    }

    const apiIsConfigured = !!(settings.apiConfig.url && settings.apiConfig.model);

    if (!coreApisAreReady) {
        return { canProceed: false, reason: 'Pre-flight checks failed.', code: 'core_apis_not_ready' };
    }
    if (isAutoUpdatingCard) {
        return { canProceed: false, reason: 'Pre-flight checks failed.', code: 'update_in_flight' };
    }
    if (!apiIsConfigured) {
        return { canProceed: false, reason: 'Pre-flight checks failed.', code: 'api_not_configured' };
    }
    if (!currentJsonTableData) {
        return { canProceed: false, reason: 'Pre-flight checks failed.', code: 'runtime_not_ready' };
    }

    if (allChatMessagesLength < 2) {
        return { canProceed: false, reason: 'Chat history too short.', code: 'chat_too_short' };
    }

    return { canProceed: true };
}

export interface AutoUpdateResult {
    success: boolean;
    failedGroups: number;
    totalGroups: number;
    errors?: string[];
    postCommitWarnings?: TableUpdatePostCommitWarning_ACU[];
    diagnosticCode?: 'staging_runner_unavailable';
    diagnostic?: { stagingGroupKeys: string[]; requiresBoundaryStaging: boolean; aiStarted: false };
}

export interface AutoUpdateOperations {
    processUpdates: (indices: number[], mode: string, options: any) => Promise<any>;
    processGroupedUpdates?: (groups: Array<{ key: string; groupId: number; indices: number[]; batchSize: number; sheetKeys: string[]; requestOptions: Record<string, any> | null }>, mode: string, options: any) => Promise<{ success: boolean; failedGroups: string[]; error?: string; skippedGroups?: string[]; postCommitWarnings?: TableUpdatePostCommitWarning_ACU[] }>;
    processStagingGroupedUpdates?: (groups: Array<{ key: string; groupId: number; indices: number[]; batchSize: number; sheetKeys: string[]; requestOptions: Record<string, any> | null }>, mode: string, options: any) => Promise<{ success: boolean; failedGroups: string[]; error?: string; skippedGroups?: string[]; postCommitWarnings?: TableUpdatePostCommitWarning_ACU[] }>;
    refreshData: () => Promise<any>;
    loadAllChatMessages: () => Promise<void>;
    purgeOldLayerData: () => Promise<void>;
}

export async function executeAutoUpdatePlan_ACU(
    plan: AutoUpdatePlan,
    settings: any,
    setAutoUpdating: (v: boolean) => void,
    ops: AutoUpdateOperations,
    performanceContext?: { runId?: string; parentSpanId?: string },
): Promise<AutoUpdateResult> {
    const { tablesToUpdate, updateGroups } = plan;
    const groupKeys = Object.keys(updateGroups);
    if (groupKeys.length === 0) return { success: true, failedGroups: 0, totalGroups: 0 };
    const performanceSpan = startRuntimePerformanceSpan_ACU('auto-update-execute', {
        ...performanceContext,
        settings,
        metrics: { groupCount: groupKeys.length, sheetCount: tablesToUpdate.length },
    });

    const totalGroups = groupKeys.length;
    const maxConcurrentGroups = Math.max(1, settings.maxConcurrentGroups || 1);
    const failedGroupKeys: string[] = [];
    const failedGroupErrors: string[] = [];
    const postCommitWarnings: TableUpdatePostCommitWarning_ACU[] = [];
    let executionStage = 'execute';
    const pushGroupError_ACU = (groupKey: string, error: unknown): void => {
        const message = error instanceof Error ? error.message : String(error || '').trim();
        if (!message) return;
        failedGroupErrors.push(`group ${groupKey}: ${message}`);
    };
    const stagingGroupKeys = groupKeys.filter(key => updateGroups[key].requiresBoundaryStaging === true);
    const normalGroupKeys = groupKeys.filter(key => updateGroups[key].requiresBoundaryStaging !== true);
    const executeGroupChunk = async (
        chunkKeys: string[],
        runner: NonNullable<AutoUpdateOperations['processGroupedUpdates']>,
    ): Promise<void> => {
        const groupedChunk = chunkKeys.map(key => {
            const group = updateGroups[key];
            logDebug_ACU(`[Parallel] Processing ${group.requiresBoundaryStaging ? 'staging' : 'grouped'} update for groupId=${group.groupId}, sheets: ${group.sheetNames.join(', ')}`);
            return {
                key,
                groupId: group.groupId,
                indices: group.indices,
                batchSize: group.batchSize,
                sheetKeys: group.sheetKeys,
                requestOptions: null as Record<string, any> | null,
            };
        });
        const groupedOptions = performanceContext?.runId || performanceContext?.parentSpanId
            ? {
                ...(performanceContext.runId ? { performanceRunId: performanceContext.runId } : {}),
                performanceParentSpanId: performanceSpan.id,
            }
            : {};
        const groupedResult = await runner(groupedChunk, 'auto_independent', groupedOptions);
        postCommitWarnings.push(...(groupedResult.postCommitWarnings || []));
        if (!groupedResult.success) {
            failedGroupKeys.push(...groupedResult.failedGroups);
            const groupedError = groupedResult.error || '分组更新失败，未返回具体错误。';
            groupedResult.failedGroups.forEach(groupKey => pushGroupError_ACU(groupKey, groupedError));
            const skippedGroupKeys = groupedResult.skippedGroups || [];
            if (skippedGroupKeys.length > 0) {
                logWarn_ACU(`[Parallel] 前沿中断后另有 ${skippedGroupKeys.length} 组未尝试（被失败 bucket 阻断，非失败）：${skippedGroupKeys.join('、')}`);
            }
        }
    };

    try {
      setAutoUpdating(true);

    for (let start = 0; start < normalGroupKeys.length; start += maxConcurrentGroups) {
        const chunkKeys = normalGroupKeys.slice(start, start + maxConcurrentGroups);
        if (ops.processGroupedUpdates) {
            await executeGroupChunk(chunkKeys, ops.processGroupedUpdates);
        } else {
            const groupPromises = chunkKeys.map(key => (async () => {
                const group = updateGroups[key];
                logDebug_ACU(`[Parallel] Processing group update for groupId=${group.groupId}, sheets: ${group.sheetNames.join(', ')}`);

                const success = await ops.processUpdates(group.indices, 'auto_independent', {
                    targetSheetKeys: group.sheetKeys,
                    batchSize: group.batchSize,
                    planOwnsHistoryCleanup: true,
                    requestOptions: null
                });

                return { key, success, sheetNames: group.sheetNames };
            })());

            const results = await Promise.allSettled(groupPromises);
            results.forEach((result, idx) =>{
                if (result.status === 'rejected') {
                    failedGroupKeys.push(chunkKeys[idx]);
                    pushGroupError_ACU(chunkKeys[idx], result.reason || '分组更新异常退出。');
                    return;
                }
                const rawResult = result.value?.success;
                if (rawResult && typeof rawResult === 'object') {
                    postCommitWarnings.push(...((rawResult as { postCommitWarnings?: TableUpdatePostCommitWarning_ACU[] }).postCommitWarnings || []));
                }
                const groupSucceeded = typeof rawResult === 'object' && rawResult !== null && 'success' in rawResult
                    ? (rawResult as { success?: boolean }).success !== false
                    : !!rawResult;
                if (!groupSucceeded) {
                    failedGroupKeys.push(chunkKeys[idx]);
                    const error = rawResult && typeof rawResult === 'object' && 'error' in rawResult
                        ? (rawResult as { error?: unknown }).error
                        : '分组更新失败，未返回具体错误。';
                    pushGroupError_ACU(chunkKeys[idx], error);
                }
            });
        }
    }

    for (let start = 0; start < stagingGroupKeys.length; start += maxConcurrentGroups) {
        const chunkKeys = stagingGroupKeys.slice(start, start + maxConcurrentGroups);
        const stagingRunner = ops.processStagingGroupedUpdates || ops.processGroupedUpdates;
        if (stagingRunner) {
            await executeGroupChunk(chunkKeys, stagingRunner);
        } else {
            chunkKeys.forEach(key => {
                failedGroupKeys.push(key);
                pushGroupError_ACU(key, 'staging_runner_unavailable：跨 replay 根的分组缺少 staging runner，已阻止本次填表。');
            });
        }
    }

    if (failedGroupKeys.length > 0) {
        logError_ACU(`[自动填表] ${failedGroupKeys.length}/${totalGroups} 组失败：${failedGroupErrors.map(error => error.slice(0, 300)).join('；') || '未返回具体错误'}`);
        const runnerUnavailableGroupKeys = stagingGroupKeys.filter(key => failedGroupKeys.includes(key));
        logAutoFillSkip_ACU(runnerUnavailableGroupKeys.length ? 'staging_runner_unavailable' : 'execution_failed', {
            runId: performanceContext?.runId, stage: 'execute', groupCount: totalGroups,
            failedGroupCount: failedGroupKeys.length,
        });
    }

    logDebug_ACU(`All group updates completed. Forcing data refresh...`);
    executionStage = 'refresh';
    logAutoFillStage_ACU('refresh', { runId: performanceContext?.runId });
    await ops.loadAllChatMessages();
    setAutoUpdating(false);
    const refreshResult = await ops.refreshData();
    postCommitWarnings.push(...(refreshResult?.postCommitWarnings || []));

    try {
        await ops.purgeOldLayerData();
    } catch (e) {
        logWarn_ACU('清理旧层数据失败:', e);
    }

    const runnerUnavailableGroupKeys = stagingGroupKeys.filter(key => failedGroupKeys.includes(key));
    const result = {
        success: failedGroupKeys.length === 0,
        failedGroups: failedGroupKeys.length,
        totalGroups,
        errors: failedGroupErrors,
        ...(postCommitWarnings.length ? { postCommitWarnings } : {}),
        ...(runnerUnavailableGroupKeys.length > 0
            ? {
                diagnosticCode: 'staging_runner_unavailable' as const,
                diagnostic: {
                    stagingGroupKeys: runnerUnavailableGroupKeys,
                    requiresBoundaryStaging: true,
                    aiStarted: false as const,
                },
            }
            : {}),
    };
    performanceSpan.end({ success: result.success, failedGroupCount: result.failedGroups });
    return result;
    } catch (error) {
      logAutoFillSkip_ACU(executionStage === 'refresh' ? 'refresh_failed' : 'execution_failed', {
          runId: performanceContext?.runId, stage: executionStage,
      });
      performanceSpan.end({ success: false });
      setAutoUpdating(false);
      throw error;
    }
}


export async function handleFloorIncreaseDelay_ACU(
    totalAiMessages: number,
    lastTotalAiMessages: number,
    delayMs: number,
    getChatArray: () => any[],
    setLastTotalAiMessages: (v: number) => void
): Promise<{ liveChat: any[]; totalAiMessages: number } | null> {
    if (totalAiMessages > lastTotalAiMessages) {
        logDebug_ACU(`ACU: AI Message count increased (${lastTotalAiMessages} -> ${totalAiMessages}). Waiting ${delayMs}ms...`);
        await new Promise(resolve => setTimeout(resolve, delayMs));

        const liveChat = getChatArray();
        if (!liveChat || liveChat.length === 0) return null;
        const newTotal = countAiFloors_ACU(liveChat);
        setLastTotalAiMessages(newTotal);
        return { liveChat, totalAiMessages: newTotal };
    } else if (totalAiMessages < lastTotalAiMessages) {
        setLastTotalAiMessages(totalAiMessages);
    }
    return undefined as any;
}
