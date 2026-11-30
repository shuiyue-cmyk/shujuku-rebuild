
import { getLorebookEntries_ACU, deleteLorebookEntries_ACU, isWorldbookApiAvailable_ACU } from './worldbook-service';
import { getInjectionTargetLorebook_ACU, getIsolationPrefix_ACU } from './injection-engine';
import { logDebug_ACU, logError_ACU } from '../../shared/utils';
import { getImportStablePrefix_ACU } from '../../shared/constants';

function isImportProtectedComment_ACU(comment: unknown, isolationPrefix: string): boolean {
    const importPrefix = getImportStablePrefix_ACU();
    const rawComment = String(comment || '');
    const normalized = isolationPrefix && rawComment.startsWith(isolationPrefix)
        ? rawComment.slice(isolationPrefix.length)
        : rawComment;
    return normalized.startsWith(importPrefix);
}

export async function cleanupWorldbookEntriesAfterDataDeletion_ACU(): Promise<number> {
    let totalDeleted = 0;

    try {
        const primaryLorebookName = await getInjectionTargetLorebook_ACU();
        if (primaryLorebookName && isWorldbookApiAvailable_ACU()) {
            const isoPrefix = getIsolationPrefix_ACU();
            const WRAPPER_START_COMMENT = isoPrefix + 'TavernDB-ACU-WrapperStart';
            const WRAPPER_END_COMMENT = isoPrefix + 'TavernDB-ACU-WrapperEnd';

            const allEntries = await getLorebookEntries_ACU(primaryLorebookName);
            const wrapperUidsToDelete = allEntries
                .filter(e =>
                    !isImportProtectedComment_ACU(e.comment, isoPrefix) &&
                    (e.comment === WRAPPER_START_COMMENT || e.comment === WRAPPER_END_COMMENT),
                )
                .map(e => e.uid);

            if (wrapperUidsToDelete.length > 0) {
                await deleteLorebookEntries_ACU(primaryLorebookName, wrapperUidsToDelete);
                totalDeleted += wrapperUidsToDelete.length;
                logDebug_ACU('Deleted Wrapper entries: ' + wrapperUidsToDelete.length);
            }
        }
    } catch (wrapperError) {
        logError_ACU('Failed to delete Wrapper entries:', wrapperError);
    }

    try {
        const primaryLorebookName2 = await getInjectionTargetLorebook_ACU();
        if (primaryLorebookName2 && isWorldbookApiAvailable_ACU()) {
            const isoPrefix2 = getIsolationPrefix_ACU();
            const PERSONS_HEADER_COMMENT = isoPrefix2 + 'TavernDB-ACU-PersonsHeader';
            const MEMORY_START_COMMENT = isoPrefix2 + 'TavernDB-ACU-MemoryStart';
            const MEMORY_END_COMMENT = isoPrefix2 + 'TavernDB-ACU-MemoryEnd';

            const allEntries2 = await getLorebookEntries_ACU(primaryLorebookName2);
            const headerUidsToDelete = allEntries2
                .filter(e =>
                    !isImportProtectedComment_ACU(e.comment, isoPrefix2) &&
                    (e.comment === PERSONS_HEADER_COMMENT ||
                    e.comment === MEMORY_START_COMMENT ||
                    e.comment === MEMORY_END_COMMENT),
                )
                .map(e => e.uid);

            if (headerUidsToDelete.length > 0) {
                await deleteLorebookEntries_ACU(primaryLorebookName2, headerUidsToDelete);
                totalDeleted += headerUidsToDelete.length;
                logDebug_ACU('Deleted PersonsHeader and Memory wrapper entries: ' + headerUidsToDelete.length);
            }
        }
    } catch (headerError) {
        logError_ACU('Failed to delete PersonsHeader and Memory wrapper entries:', headerError);
    }

    return totalDeleted;
}
