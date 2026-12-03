import type { IsolationTagData_ACU } from '../../data/models/chat-message-data';
import { readIsolatedTagData_ACU } from '../../data/repositories/chat-message-data-repo';
import { getUserName_ACU } from '../../data/gateways/host-state-gateway';
import { getTableDataFingerprint_ACU } from './table-data-upgrade-audit';

export const MANUAL_REFILL_CHAT_FINGERPRINT_PREFIX_ACU = 'v2:';

export interface ManualRefillRecoveryEntry_ACU {
    index: number;
    fingerprint: string;
    before: Omit<IsolationTagData_ACU, 'manualRefillSessionV1'> | null;
    afterFingerprint: string;
}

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
    recovery?: ManualRefillRecoveryEntry_ACU[];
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
    const userName = getUserName_ACU();
    const messages = chat.slice(0, endIndex + 1).map(message => {
        const isUser = message?.is_user === true;
        const speaker = isUser ? userName : (typeof message?.name === 'string' && message.name) || '角色';
        const primaryText = typeof message?.mes === 'string' ? message.mes : '';
        const fallbackText = typeof message?.message === 'string' ? message.message : '';
        return [
            isUser, message?.is_system === true, message?.role === 'tool', message?.swipe_id ?? 0,
            message?.send_date ?? null, speaker, primaryText || fallbackText,
        ];
    });
    return MANUAL_REFILL_CHAT_FINGERPRINT_PREFIX_ACU + getTableDataFingerprint_ACU(messages);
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
    const { recovery: _recovery, ...progress } = session;
    return { ...progress, completedThroughBySheet, updatedAt: Math.max(Date.now(), session.updatedAt + 1) };
}
