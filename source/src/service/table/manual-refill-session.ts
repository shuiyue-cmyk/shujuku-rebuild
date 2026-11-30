import { readIsolatedTagData_ACU } from '../../data/repositories/chat-message-data-repo';
import { getTableDataFingerprint_ACU } from './table-data-upgrade-audit';

export interface ManualRefillSession_ACU {
    version: 1;
    runId: string;
    chatKey: string;
    isolationKey: string;
    rangeStart: number;
    rangeEnd: number;
    sheetKeys: string[];
    batchSize: number;
    chatFingerprint: string;
    extraHint?: string;
    templateFingerprint: string;
    dataFingerprint?: string;
    completedThroughBySheet: Record<string, number>;
    boundarySaved?: boolean;
    complete?: boolean;
    updatedAt: number;
}

function isManualRefillSession_ACU(value: any): value is ManualRefillSession_ACU {
    return value?.version === 1 && typeof value.runId === 'string'
        && typeof value.chatKey === 'string' && typeof value.isolationKey === 'string'
        && typeof value.chatFingerprint === 'string' && typeof value.templateFingerprint === 'string'
        && Number.isFinite(value.updatedAt) && Number.isInteger(value.batchSize) && value.batchSize > 0
        && Number.isInteger(value.rangeStart) && value.rangeStart >= 0
        && Number.isInteger(value.rangeEnd) && value.rangeEnd >= value.rangeStart
        && Array.isArray(value.sheetKeys) && value.sheetKeys.length > 0
        && value.sheetKeys.every((key: unknown) => typeof key === 'string' && key.startsWith('sheet_'))
        && value.completedThroughBySheet && typeof value.completedThroughBySheet === 'object'
        && !Array.isArray(value.completedThroughBySheet)
        && Object.entries(value.completedThroughBySheet).every(([key, index]) => value.sheetKeys.includes(key)
            && typeof index === 'number' && Number.isInteger(index) && index >= value.rangeStart && index <= value.rangeEnd)
        && (value.dataFingerprint === undefined || typeof value.dataFingerprint === 'string')
        && (value.extraHint === undefined || typeof value.extraHint === 'string');
}

export function readManualRefillSession_ACU(chat: readonly any[], chatKey: string, isolationKey: string): ManualRefillSession_ACU | null {
    let latest: ManualRefillSession_ACU | null = null;
    for (const message of chat) {
        const session = readIsolatedTagData_ACU(message, isolationKey)?.manualRefillSessionV1;
        if (isManualRefillSession_ACU(session) && session.chatKey === chatKey && session.isolationKey === isolationKey
            && (!latest || session.updatedAt >= latest.updatedAt)) latest = session;
    }
    return latest;
}

export function getManualRefillChatFingerprint_ACU(chat: readonly any[], endIndex: number): string {
    return getTableDataFingerprint_ACU(chat.slice(0, endIndex + 1).map(message => [
        message?.is_user === true, message?.is_system === true, message?.swipe_id ?? 0,
        message?.send_date ?? null, message?.mes ?? '',
    ]));
}

export function getManualRefillDataFingerprint_ACU(data: Record<string, any>, sheetKeys: readonly string[]): string {
    return getTableDataFingerprint_ACU(sheetKeys.map(key => [key, data[key]?.content ?? null]));
}

export function advanceManualRefillSession_ACU(
    session: ManualRefillSession_ACU,
    bucket: { saveTargetIndex: number; sheetKeys: string[] },
): ManualRefillSession_ACU {
    const completedThroughBySheet = { ...session.completedThroughBySheet };
    for (const key of bucket.sheetKeys) {
        completedThroughBySheet[key] = Math.max(completedThroughBySheet[key] ?? -1, bucket.saveTargetIndex);
    }
    return { ...session, completedThroughBySheet, updatedAt: Math.max(Date.now(), session.updatedAt + 1) };
}
