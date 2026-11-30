
import { patchIsolatedTagMetadata_ACU } from '../../data/repositories/chat-message-data-repo';
import { saveChatToHostStrict_ACU } from '../../data/gateways/chat-gateway';
import type { IsolationTagData_ACU } from '../../data/models/chat-message-data';

export function captureVectorCommitMessageState_ACU(
    message: any,
    fields: readonly string[],
): Map<string, { exists: boolean; value: unknown }> {
    return new Map(fields.map((field) => [
        field,
        { exists: Object.prototype.hasOwnProperty.call(message, field), value: message[field] },
    ]));
}

export function restoreVectorCommitMessageState_ACU(
    message: any,
    snapshot: Map<string, { exists: boolean; value: unknown }>,
): void {
    snapshot.forEach(({ exists, value }, field) => {
        if (exists) message[field] = value;
        else delete message[field];
    });
}

export async function commitVectorMetadataPatch_ACU(
    message: any,
    isolationKey: string,
    patch: Partial<Pick<IsolationTagData_ACU, 'summaryVectorIndexState' | 'summaryVectorIndexManifest'>>,
    options?: {
        expectedIndexId?: string;
        additionalMutate?: (message: any) => void;
    },
): Promise<boolean> {
    if (!message) return false;

    const snapshot = captureVectorCommitMessageState_ACU(message, [
        'TavernDB_ACU_IsolatedData',
        'TavernDB_ACU_Identity',
        'TavernDB_ACU_IndependentData',
        'TavernDB_ACU_ModifiedKeys',
        'TavernDB_ACU_UpdateGroupKeys',
        '_acu_remote_memory_snapshot_anchor',
    ]);

    try {
        const result = patchIsolatedTagMetadata_ACU(message, isolationKey, patch, {
            expectedIndexId: options?.expectedIndexId,
        });
        if (!result.changed) return false;

        options?.additionalMutate?.(message);
        await saveChatToHostStrict_ACU();
        return true;
    } catch (error) {
        restoreVectorCommitMessageState_ACU(message, snapshot);
        throw error;
    }
}

export async function commitVectorMetadataPatchesBatch_ACU(
    entries: Array<{
        message: any;
        isolationKey: string;
        patch: Partial<Pick<IsolationTagData_ACU, 'summaryVectorIndexState' | 'summaryVectorIndexManifest'>>;
        expectedIndexId?: string;
    }>,
    options?: {
        additionalMutate?: (message: any) => void | boolean;
    },
): Promise<boolean> {
    if (!Array.isArray(entries) || entries.length === 0) return false;

    const snapshots = new Map<any, Map<string, { exists: boolean; value: unknown }>>();
    for (const entry of entries) {
        if (!entry.message) continue;
        snapshots.set(entry.message, captureVectorCommitMessageState_ACU(entry.message, [
            'TavernDB_ACU_IsolatedData',
            'TavernDB_ACU_Identity',
            'TavernDB_ACU_IndependentData',
            'TavernDB_ACU_ModifiedKeys',
            'TavernDB_ACU_UpdateGroupKeys',
            '_acu_remote_memory_snapshot_anchor',
        ]));
    }

    const rollbackAll = (): void => {
        snapshots.forEach((snapshot, message) => restoreVectorCommitMessageState_ACU(message, snapshot));
    };

    try {
        let changed = false;
        for (const entry of entries) {
            if (!entry.message) continue;
            const result = patchIsolatedTagMetadata_ACU(entry.message, entry.isolationKey, entry.patch, {
                expectedIndexId: entry.expectedIndexId,
            });
            if (result.changed) changed = true;
            if (options?.additionalMutate?.(entry.message) === true) changed = true;
        }
        if (!changed) return false;
        await saveChatToHostStrict_ACU();
        return true;
    } catch (error) {
        rollbackAll();
        throw error;
    }
}
