import { currentChatFileIdentifier_ACU, currentJsonTableData_ACU, getCurrentIsolationKey_ACU } from '../runtime/state-manager';
import { pickSummarySheetKeyByPriority_ACU } from '../../shared/utils';
import { normalizeSummaryVectorIndexScope_ACU, type SummaryVectorIndexCanonicalScope_ACU } from '../../shared/summary-vector-index-scope';

export interface SummaryTableSelection_ACU {
    summaryKey: string;
    table: any;
}

function normalizeText_ACU(value: any): string {
    return String(value ?? '').trim();
}

export function findSummaryTableSelection_ACU(sourceTableKey?: string, data = currentJsonTableData_ACU): SummaryTableSelection_ACU | null {
    if (!data || typeof data !== 'object') {
        return null;
    }

    const requestedKey = normalizeText_ACU(sourceTableKey);
    const candidateKeys = requestedKey ? [requestedKey] : Object.keys(data);
    const summaryKey = pickSummarySheetKeyByPriority_ACU(candidateKeys, (key) => data[key]?.name);

    if (!summaryKey) return null;
    const table = data[summaryKey];
    if (!table || !Array.isArray(table.content)) return null;

    return {
        summaryKey,
        table,
    };
}

export function resolveCurrentSummaryVectorScopeParts_ACU(): SummaryVectorIndexCanonicalScope_ACU | null {
    const chatKey = normalizeText_ACU(currentChatFileIdentifier_ACU);
    const sourceTableKey = normalizeText_ACU(findSummaryTableSelection_ACU()?.summaryKey);
    if (!chatKey || !sourceTableKey) return null;
    return normalizeSummaryVectorIndexScope_ACU({
        chatKey,
        isolationKey: getCurrentIsolationKey_ACU(),
        sourceTableKey,
    });
}
