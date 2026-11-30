import { getChatArray_ACU } from '../../../data/gateways/chat-gateway';
import { SillyTavern_API_ACU } from '../../../shared/host-api';
import type { TableDataObject_ACU } from '../../../shared/models/table-data';
import { getCurrentIsolationKey_ACU } from '../../../service/runtime/state-manager';
import { loadTableStatesAtBoundariesFromFramesV2Detailed_ACU } from '../../../service/table/storage-frame-v2-replay';
import { computeReplayHeadRevisionDigest_ACU } from '../../../service/table/v2-replay-session';

const PUBLIC_HISTORY_REPLAY_YIELD_BUDGET_MS_ACU = 8;

export type PublicTableHistoryResult_ACU =
    | { success: true; snapshots: Array<{ messageIndex: number; data: TableDataObject_ACU }> }
    | { success: false; code: 'invalid_message_indices' | 'host_unavailable' | 'context_changed' | 'replay_failed'; error: string };

export function createTableHistoryApi(): Record<string, Function> {
    return {
        exportTableSnapshotsAtMessages: async function(messageIndices: unknown): Promise<PublicTableHistoryResult_ACU> {
            if (!Array.isArray(messageIndices) || Array.from(messageIndices).some(index => !Number.isSafeInteger(index) || index < 0)) {
                return { success: false, code: 'invalid_message_indices', error: 'messageIndices 必须是非负整数消息索引数组。' };
            }
            const indices = [...new Set<number>(messageIndices)];
            if (indices.length === 0) return { success: true, snapshots: [] };

            const host = SillyTavern_API_ACU as any;
            const chat = getChatArray_ACU();
            if (!host || !Array.isArray(host.chat) || host.chatId == null || host.chatId === '') {
                return { success: false, code: 'host_unavailable', error: '当前聊天尚未就绪。' };
            }
            if (indices.some(index => index >= chat.length)) {
                return { success: false, code: 'invalid_message_indices', error: '消息索引超出当前聊天范围。' };
            }

            const { chatId, characterId, groupId } = host;
            const isolationKey = getCurrentIsolationKey_ACU();
            const owners = chat.map(message => ({
                message, swipeId: message?.swipe_id,
                storage: message?.TavernDB_ACU_IsolatedData,
                frame: message?.TavernDB_ACU_IsolatedData?.[isolationKey]?.storageFrame,
            }));
            const revision = computeReplayHeadRevisionDigest_ACU(chat, isolationKey);
            const isCurrent = () => SillyTavern_API_ACU === host && getChatArray_ACU() === chat
                && host.chatId === chatId && host.characterId === characterId && host.groupId === groupId
                && getCurrentIsolationKey_ACU() === isolationKey && chat.length === owners.length
                && owners.every((owner, index) => chat[index] === owner.message
                    && chat[index]?.swipe_id === owner.swipeId
                    && chat[index]?.TavernDB_ACU_IsolatedData === owner.storage
                    && chat[index]?.TavernDB_ACU_IsolatedData?.[isolationKey]?.storageFrame === owner.frame)
                && computeReplayHeadRevisionDigest_ACU(chat, isolationKey) === revision;
            const stale = (): PublicTableHistoryResult_ACU => ({
                success: false, code: 'context_changed', error: '历史读取期间聊天或存储修订已变化，请重新读取。',
            });
            try {
                const lastIndex = indices.reduce((maximum, index) => Math.max(maximum, index), 0);
                const states = await loadTableStatesAtBoundariesFromFramesV2Detailed_ACU(chat.slice(0, lastIndex + 1), isolationKey, indices, {
                    updateRuntimeState: false,
                    compatibilityMode: 'disabled',
                    allowTemporaryTemplateBaseline: false,
                    backgroundFixation: 'skip',
                    yieldBudgetMs: PUBLIC_HISTORY_REPLAY_YIELD_BUDGET_MS_ACU,
                }, { inheritFramelessBoundaries: true });
                if (!isCurrent()) return stale();
                const snapshots = indices.map(messageIndex => {
                    const state = states.get(messageIndex);
                    if (!state) throw new Error(`未取得消息 ${messageIndex} 的历史快照。`);
                    return { messageIndex, data: structuredClone(state.data) };
                });
                return { success: true, snapshots };
            } catch (error: unknown) {
                if (!isCurrent()) return stale();
                return { success: false, code: 'replay_failed', error: error instanceof Error ? error.message : String(error) };
            }
        },
    };
}
