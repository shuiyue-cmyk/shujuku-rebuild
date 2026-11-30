
import { currentChatFileIdentifier_ACU } from '../runtime/state-manager';
import {
    findAutoTableFillProcessedEntry_ACU,
    recordAutoTableFillProcessed_ACU,
} from '../../data/storage/optimization-cache-storage';
import { logDebug_ACU } from '../../shared/utils';
import { sha256HexSync_ACU } from '../../shared/sha256-sync';
import { isAiFloor_ACU, isAiModelOutputFloor_ACU } from '../../shared/ai-floor';
import type { AiFloorSignature_ACU, AiFloorSignatureEx_ACU } from '../runtime/state-manager';

export interface AutoFillFloor_ACU {
    messageIndex: number;
    messageId: any;
}

export function resolveLatestAiFloor_ACU(chat: any): AutoFillFloor_ACU | null {
    const list = Array.isArray(chat) ? chat : [];
    for (let index = list.length - 1; index >= 0; index -= 1) {
        const message = list[index];
        if (!isAiFloor_ACU(message)) continue;
        return { messageIndex: index, messageId: message.message_id ?? null };
    }
    return null;
}

export function resolveAiFloorSignature_ACU(chat: any): AiFloorSignature_ACU {
    const list = Array.isArray(chat) ? chat : [];
    let aiFloorCount = 0;
    for (const message of list) {
        if (isAiFloor_ACU(message)) aiFloorCount += 1;
    }
    const latestMessageId = resolveLatestAiFloor_ACU(list)?.messageId;
    return { aiFloorCount, latestAiMessageId: latestMessageId ?? null };
}

export function resolveAiFloorSignatureEx_ACU(chat: any): AiFloorSignatureEx_ACU {
    return toAiFloorSignatureEx_ACU(scanAiFloorSignature_ACU(chat));
}

export interface AiFloorScan_ACU {
    signature: AiFloorSignature_ACU;
    latestMes: unknown;
    aiModelOutputCount: number;
}

export function scanAiFloorSignature_ACU(chat: any): AiFloorScan_ACU {
    const list = Array.isArray(chat) ? chat : [];
    let aiFloorCount = 0;
    let aiModelOutputCount = 0;
    let latestMessageId: number | null = null;
    let latestMes: unknown;
    for (let index = 0; index < list.length; index += 1) {
        const message = list[index];
        if (!isAiFloor_ACU(message)) continue;
        aiFloorCount += 1;
        if (isAiModelOutputFloor_ACU(message)) aiModelOutputCount += 1;
        latestMessageId = message.message_id ?? null;
        latestMes = message?.mes;
    }
    return {
        signature: { aiFloorCount, latestAiMessageId: latestMessageId ?? null },
        latestMes,
        aiModelOutputCount,
    };
}

export function toAiFloorSignatureEx_ACU(scan: AiFloorScan_ACU): AiFloorSignatureEx_ACU {
    return {
        aiFloorCount: scan.signature.aiFloorCount,
        latestAiMessageId: scan.signature.latestAiMessageId,
        latestContentHash: typeof scan.latestMes === 'string' ? sha256HexSync_ACU(scan.latestMes) : null,
    };
}

export function shouldSkipDuplicateAutoTableFill_ACU(floor: AutoFillFloor_ACU | null): boolean {
    const messageId = floor?.messageId;
    if (messageId === null || messageId === undefined) return false;

    try {
        const entry = findAutoTableFillProcessedEntry_ACU(
            messageId,
            String(currentChatFileIdentifier_ACU ?? ''),
        );
        return !!entry;
    } catch (error) {
        logDebug_ACU('[自动填表] 读取自动填表已处理集合失败，按放行处理:', error);
        return false;
    }
}

export function recordAutoTableFillProcessedForFloor_ACU(floor: AutoFillFloor_ACU | null, chatKey?: string) {
    const messageId = floor?.messageId;
    if (messageId === null || messageId === undefined) return null;

    try {
        return recordAutoTableFillProcessed_ACU({
            messageId,
            messageIndex: Number.isInteger(floor?.messageIndex) ? floor!.messageIndex : -1,
            chatKey: String(chatKey ?? currentChatFileIdentifier_ACU ?? ''),
            updatedAt: Date.now(),
        });
    } catch (error) {
        logDebug_ACU('[自动填表] 登记自动填表已处理记录失败:', error);
        return null;
    }
}
