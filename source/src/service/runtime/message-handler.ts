

import type {
  AutoFillSkipReason_ACU
} from '../../shared/trigger-diagnostics';
import {
  getCurrentCharacterFallback_ACU
} from '../host/host-state-service';
import type { AiFloorSignatureEx_ACU } from './state-manager';
import { countAiModelOutputFloors_ACU, isAiFloor_ACU, isAiModelOutputFloor_ACU } from '../../shared/ai-floor';

export type MessageAction = 'skip' | 'update_only' | 'optimize_parallel' | 'optimize_then_update' | 'optimize_manual';

export interface AutoFillIntent_ACU {
    eventMessageId: number;
    chatKey: string;
    isolationKey: string;
    capturedAt: number;
    capturedChatLength: number;
    capturedAiFloorCount: number;
    generationSeq?: number;
    preSignature?: AiFloorSignatureEx_ACU | null;
}

export type ResolveGeneratedAiResult_ACU =
    | { kind: 'resolved'; messageIndex: number }
    | { kind: 'pending_materialization'; candidates: number[] }
    | { kind: 'ambiguous'; candidates: number[] }
    | { kind: 'invalid_intent'; reason: string };

export interface MessageActionResult {
    action: MessageAction;
    reason: string;
    lastMessageIndex?: number;
    skipReason?: AutoFillSkipReason_ACU;
}


export interface ResolveGeneratedAiOptions_ACU {
    liveChat: any[];
    intent: AutoFillIntent_ACU;
}

export function resolveGeneratedAiMessageIndex_ACU(options: ResolveGeneratedAiOptions_ACU): ResolveGeneratedAiResult_ACU {
    const { liveChat, intent } = options;
    if (!Array.isArray(liveChat) || !intent) {
        return { kind: 'invalid_intent', reason: 'missing_chat_or_intent' };
    }

    const isAi = (index: number): boolean => {
        if (index < 0 || index >= liveChat.length) return false;
        return isAiModelOutputFloor_ACU(liveChat[index]);
    };

    const capturedLength = Number.isInteger(intent.capturedChatLength) ? (intent.capturedChatLength as number) : -1;
    const capturedAiCount = Number.isInteger(intent.capturedAiFloorCount) ? (intent.capturedAiFloorCount as number) : -1;
    const liveAiCount = countAiModelOutputFloors_ACU(liveChat);

    if (Number.isInteger(intent.eventMessageId)) {
        const messageIdMatches: number[] = [];
        for (let index = 0; index < liveChat.length; index += 1) {
            if (liveChat[index]?.message_id === intent.eventMessageId && isAi(index)) {
                messageIdMatches.push(index);
            }
        }
        if (messageIdMatches.length === 1) {
            return { kind: 'resolved', messageIndex: messageIdMatches[0] };
        }
        if (messageIdMatches.length > 1) {
            return { kind: 'ambiguous', candidates: messageIdMatches };
        }
    }

    if (Number.isInteger(intent.eventMessageId)) {
        const exact = intent.eventMessageId as number;
        if (exact >= 0 && exact < liveChat.length && isAi(exact)) {
            return { kind: 'resolved', messageIndex: exact };
        }
    }

    if (
        Number.isInteger(intent.eventMessageId)
        && intent.eventMessageId === liveChat.length
        && capturedLength === liveChat.length
        && capturedAiCount === liveAiCount
        && isAi(liveChat.length - 1)
    ) {
        return { kind: 'resolved', messageIndex: liveChat.length - 1 };
    }

    const candidates: number[] = [];
    const consider = (index: number) => {
        if (isAi(index) && !candidates.includes(index)) candidates.push(index);
    };

    if (capturedLength >= 0 && capturedLength <= liveChat.length) {
        for (let index = capturedLength; index < liveChat.length; index += 1) {
            consider(index);
        }
    }

    if (candidates.length === 0 && Number.isInteger(intent.eventMessageId) && capturedAiCount >= 0) {
        const anchor = intent.eventMessageId as number;
        if (liveAiCount > capturedAiCount) {
            for (let index = anchor + 1; index < liveChat.length; index += 1) {
                consider(index);
            }
        }
    }

    if (candidates.length === 1) {
        return { kind: 'resolved', messageIndex: candidates[0] };
    }
    if (candidates.length > 1) {
        return { kind: 'ambiguous', candidates };
    }
    return { kind: 'pending_materialization', candidates: [] };
}

export function evaluateNewMessageAction_ACU(
    liveChat: any[],
    isAutoUpdating: boolean,
    coreApisReady: boolean,
    wasStoppedByUser: boolean,
    contentOptimizationSettings: any,
    resolvedMessageIndex?: number,
): MessageActionResult {
    if (wasStoppedByUser) {
        return { action: 'skip', reason: 'Skipping update check after user abort', skipReason: 'user_aborted' };
    }

    if (!coreApisReady) {
        return { action: 'skip', reason: 'Core APIs not ready', skipReason: 'core_apis_not_ready' };
    }

    if (!liveChat || liveChat.length === 0) {
        return { action: 'skip', reason: 'No chat data available', skipReason: 'empty_chat' };
    }

    const lastMessageIndex = resolvedMessageIndex !== undefined ? resolvedMessageIndex : liveChat.length - 1;
    const lastMessage = liveChat[lastMessageIndex];

    if (resolvedMessageIndex !== undefined && (!lastMessage || lastMessage.is_user || !isAiModelOutputFloor_ACU(lastMessage))) {
        return { action: 'skip', reason: 'Resolved message is not an AI reply', skipReason: 'resolved_message_not_ai' };
    }

    if (resolvedMessageIndex === undefined && (!lastMessage || !isAiFloor_ACU(lastMessage))) {
        return { action: 'skip', reason: 'Last message is not an AI reply', skipReason: 'last_message_not_ai' };
    }

    const activeChar = getCurrentCharacterFallback_ACU();
    const activeCharName = activeChar?.name;
    if (activeCharName && lastMessage.name && lastMessage.name !== activeCharName) {
        return { action: 'skip', reason: `AI reply from different character (${lastMessage.name} != ${activeCharName})`, skipReason: 'different_character' };
    }

    const config = contentOptimizationSettings || {};
    if (config.enabled) {
        if (config.parallelMode) {
            return { action: 'optimize_parallel', reason: 'Parallel mode enabled', lastMessageIndex };
        } else if (!config.autoApply && !config.seamlessMode) {
            return { action: 'optimize_manual', reason: 'Manual confirmation mode', lastMessageIndex };
        } else {
            return { action: 'optimize_then_update', reason: 'Sequential mode', lastMessageIndex };
        }
    }

    return { action: 'update_only', reason: 'No content optimization configured', lastMessageIndex };
}
