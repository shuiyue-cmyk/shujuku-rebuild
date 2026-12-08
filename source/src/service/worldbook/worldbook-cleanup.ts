/**
 * service/worldbook/worldbook-cleanup.ts — 世界书条目清理（service 层：纯业务逻辑）
 * 从 presentation/triggers/data-admin-ui.ts 提取。
 */

import { getLorebookEntries_ACU, deleteLorebookEntries_ACU, isWorldbookApiAvailable_ACU } from './worldbook-service';
import { getInjectionTargetLorebook_ACU, getIsolationPrefix_ACU } from './injection-engine';
import { runLorebookBookExclusive_ACU } from './lorebook-entry-batch';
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

/**
 * 删除聊天数据后清理世界书中的 Wrapper、PersonsHeader、Memory 条目
 * 纯业务逻辑，不涉及任何 UI 操作
 * @returns 删除的条目总数
 */
export async function cleanupWorldbookEntriesAfterDataDeletion_ACU(): Promise<number> {
    try {
        const primaryLorebookName = await getInjectionTargetLorebook_ACU();
        if (!primaryLorebookName || !isWorldbookApiAvailable_ACU()) return 0;

        return await runLorebookBookExclusive_ACU(primaryLorebookName, async () => {
            const isoPrefix = getIsolationPrefix_ACU();
            const targetComments = new Set([
                isoPrefix + 'TavernDB-ACU-WrapperStart',
                isoPrefix + 'TavernDB-ACU-WrapperEnd',
                isoPrefix + 'TavernDB-ACU-PersonsHeader',
                isoPrefix + 'TavernDB-ACU-MemoryStart',
                isoPrefix + 'TavernDB-ACU-MemoryEnd',
            ]);

            const allEntries = await getLorebookEntries_ACU(primaryLorebookName);
            const uidsToDelete = allEntries
                .filter(e => !isImportProtectedComment_ACU(e.comment, isoPrefix) && targetComments.has(e.comment))
                .map(e => e.uid);

            if (uidsToDelete.length > 0) {
                await deleteLorebookEntries_ACU(primaryLorebookName, uidsToDelete);
                logDebug_ACU('Deleted Wrapper, PersonsHeader and Memory entries: ' + uidsToDelete.length);
            }
            return uidsToDelete.length;
        });
    } catch (error) {
        logError_ACU('Failed to delete Wrapper/PersonsHeader/Memory entries:', error);
        return 0;
    }
}
