
import { logDebug_ACU, logError_ACU } from '../../../shared/utils';
import { callAIWithPreset_ACU, isRetryableAiRequestError_ACU } from '../../../service/ai/api-call';
import { abortableDelay } from '../../../shared/abortable-delay';
import { getChatArray_ACU } from '../../../service/chat/chat-service';
import { currentJsonTableData_ACU } from '../../../service/runtime/state-manager';
import { deleteAllGeneratedEntries_ACU, updateReadableLorebookEntry_ACU } from '../../../service/worldbook/pipeline';
import { updateOutlineTableEntry_ACU } from '../../../service/worldbook/injection-engine';
import { formatJsonToReadable_ACU } from '../../../service/runtime/helpers-remaining';
import { cancelContentOptimization_ACU } from '../../../service/optimization/content-optimization';
import { reoptimizeMessage_ACU } from '../../components/optimization-ui';
import { refreshMergedDataAndNotifyWithUI_ACU } from '../../components/pipeline-ui-helpers';
import { showToastr_ACU } from '../../theme/toast';
import {
    getWorldbookEntrySkillMeta_ACU,
    listWorldbookSkillMetas_ACU,
} from '../../../service/agent/agent-worldbook-skill-meta';
import type { ApiGroupContext } from './callback-api';
import { isAiFloor_ACU } from '../../../shared/ai-floor';

declare const SillyTavern: any;

const SINGLE_SHOT_AI_MAX_ATTEMPTS_ACU = 3;
const SINGLE_SHOT_AI_RETRY_BASE_DELAY_MS_ACU = 800;
const SINGLE_SHOT_AI_RETRY_MAX_DELAY_MS_ACU = 8000;

function singleShotAiRetryDelayMs_ACU(failedAttempt: number): number {
    const shift = Math.min(Math.max(1, Math.trunc(failedAttempt) || 1), 6);
    return Math.min(SINGLE_SHOT_AI_RETRY_BASE_DELAY_MS_ACU * 2 ** (shift - 1), SINGLE_SHOT_AI_RETRY_MAX_DELAY_MS_ACU);
}

function throwSingleShotAiAborted_ACU(): never {
    const cancelled = new Error('请求已取消');
    (cancelled as any).name = 'AbortError';
    throw cancelled;
}

async function retrySingleShotAiCall_ACU(
    call: () => Promise<string | null>,
    signal?: AbortSignal | null,
): Promise<string | null> {
    for (let attempt = 1; ; attempt += 1) {
        if (signal?.aborted) throwSingleShotAiAborted_ACU();
        try {
            return await call();
        } catch (error: any) {
            if (signal?.aborted) throwSingleShotAiAborted_ACU();
            if (error?.name === 'AbortError') throw error;
            if (!isRetryableAiRequestError_ACU(error) || attempt >= SINGLE_SHOT_AI_MAX_ATTEMPTS_ACU) throw error;
            await abortableDelay(singleShotAiRetryDelayMs_ACU(attempt), signal);
        }
    }
}

export function createWorldbookAiApi(_ctx: ApiGroupContext): Record<string, Function> {
    return {
        syncWorldbookEntries: async function({ createIfNeeded = true } = {}) {
            try {
                await updateReadableLorebookEntry_ACU(!!createIfNeeded, false);
                return true;
            } catch (e) {
                logError_ACU('syncWorldbookEntries failed:', e);
                return false;
            }
        },

        refreshDataAndWorldbook: async function() {
            try {
                await refreshMergedDataAndNotifyWithUI_ACU();
                logDebug_ACU('refreshDataAndWorldbook: Data refreshed and worldbook updated successfully.');
                return true;
            } catch (e) {
                logError_ACU('refreshDataAndWorldbook failed:', e);
                return false;
            }
        },

        reoptimizeMessage: async function(messageIndex: any) {
            try {
                return await reoptimizeMessage_ACU(messageIndex);
            } catch (e) {
                logError_ACU('reoptimizeMessage failed:', e);
                return false;
            }
        },

        cancelContentOptimization: function(reason: any) {
            try {
                const result = cancelContentOptimization_ACU(reason);
                if (result.cancelled) showToastr_ACU('warning', result.reason);
                return result.cancelled;
            } catch (e) {
                logError_ACU('cancelContentOptimization failed:', e);
                return false;
            }
        },

        deleteInjectedEntries: async function() {
            try {
                await deleteAllGeneratedEntries_ACU();
                return true;
            } catch (e) {
                logError_ACU('deleteInjectedEntries failed:', e);
                return false;
            }
        },

        setOutlineEntryEnabled: async function() {
            try {
                if (currentJsonTableData_ACU) {
                    const { outlineTable } = formatJsonToReadable_ACU(currentJsonTableData_ACU);
                    await updateOutlineTableEntry_ACU(outlineTable, false);
                }
                return true;
            } catch (e) {
                logError_ACU('setOutlineEntryEnabled failed:', e);
                return false;
            }
        },


        getWorldbookEntrySkillMeta: async function(bookName: any, uid: any) {
            try {
                const normalizedBookName = String(bookName || '').trim();
                if (!normalizedBookName || uid === null || uid === undefined || uid === '') return null;
                return await getWorldbookEntrySkillMeta_ACU(normalizedBookName, uid);
            } catch (e) {
                logError_ACU('getWorldbookEntrySkillMeta failed:', e);
                return null;
            }
        },

        listWorldbookSkillMetas: async function(bookNames: any = []) {
            try {
                const names = Array.isArray(bookNames)
                    ? bookNames
                    : String(bookNames || '')
                        .split(/[,，\n]/)
                        .map(name => name.trim())
                        .filter(Boolean);
                return await listWorldbookSkillMetas_ACU(names);
            } catch (e) {
                logError_ACU('listWorldbookSkillMetas failed:', e);
                return [];
            }
        },

        callAI: async function(messages: any[], options: any = {}) {
            try {
                if (!Array.isArray(messages) || messages.length === 0) {
                    logError_ACU('callAI: messages must be a non-empty array');
                    return null;
                }

                const presetName = typeof options.presetName === 'string' ? options.presetName.trim() : '';
                const maxTokensOverride = (options.max_tokens !== undefined || options.maxTokens !== undefined)
                    ? Number(options.max_tokens ?? options.maxTokens)
                    : undefined;

                const forbiddenKeys = ['apiConfig', 'apiKey', 'url', 'requestHeaders', 'bodyParams', 'excludeBodyParams', 'tavernProfile', 'model', 'temperature', 'stream'];
                const passedKeys = Object.keys(options).filter(k => k !== 'presetName' && k !== 'max_tokens' && k !== 'maxTokens');
                const hasForbidden = passedKeys.some(k => forbiddenKeys.includes(k));
                if (hasForbidden) {
                    logError_ACU('callAI: options 包含禁止的配置字段，已拒绝');
                    return null;
                }

                return await retrySingleShotAiCall_ACU(
                    () => callAIWithPreset_ACU(messages, presetName, maxTokensOverride, undefined, { sessionNamespace: 'worldbook-ai' }),
                );
            } catch (e) {
                logError_ACU('[callAI] 调用失败，已返回 null');
                return null;
            }
        },

        getStoryContext: function(maxTurns = 3) {
            try {
                const chat = getChatArray_ACU();
                if (!Array.isArray(chat) || chat.length === 0) {
                    return '';
                }

                const aiMessages = [];
                let turnCount = 0;

                for (let i = chat.length - 1; i >= 0 && turnCount < maxTurns; i--) {
                    const msg = chat[i];
                    if (isAiFloor_ACU(msg) && msg.mes) {
                        aiMessages.unshift(msg.mes);
                        turnCount++;
                    }
                }

                return aiMessages.join('\n\n');
            } catch (e) {
                logError_ACU('getStoryContext failed:', e);
                return '';
            }
        },
    };
}
