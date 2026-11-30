import { readIsolatedTagData_ACU } from '../../data/repositories/chat-message-data-repo';
import { countAiFloors_ACU } from '../../shared/ai-floor';
import { isV2TagData_ACU } from './storage-strategy-resolver';
import type { TableDataObject_ACU } from '../../shared/models/table-data';

function clone_ACU<T>(value: T): T { return JSON.parse(JSON.stringify(value)); }
function aiFloor_ACU(chat: any[], index: number): number { return countAiFloors_ACU(chat.slice(0, index + 1)); }

export function downgradeOtherFullCheckpoints_ACU(chat: any[], isolationKey: string, keepIndex: number): number {
  let downgraded = 0;
  for (let index = 0; index < chat.length; index += 1) {
    if (index === keepIndex) continue;
    const message = chat[index];
    if (!message || message.is_user) continue;
    const tagData = readIsolatedTagData_ACU(message, isolationKey) as any;
    if (!isV2TagData_ACU(tagData)) continue;
    const frame = tagData.storageFrame;
    const checkpoint = frame.checkpoint;
    if (checkpoint?.kind !== 'full') continue;
    const existingEntries = Array.isArray(frame.logEntries) ? frame.logEntries : [];
    const finiteSeqs = existingEntries.map((entry: any) => Number(entry?.seq)).filter(Number.isFinite);
    const seq = Math.min(0, (finiteSeqs.length > 0 ? Math.min(...finiteSeqs) : 1) - 1);
    const fallbackData = clone_ACU(checkpoint.data || {}) as Record<string, any>;
    const sheetCheckpoints = frame.perSheetCheckpoints;
    if (sheetCheckpoints && typeof sheetCheckpoints === 'object' && !Array.isArray(sheetCheckpoints)) {
      for (const [sheetKey, sheetCheckpoint] of Object.entries<any>(sheetCheckpoints)) {
        if (
          !sheetKey.startsWith('sheet_')
          || !sheetCheckpoint
          || sheetCheckpoint.kind !== 'sheet_full'
          || sheetCheckpoint.sheetKey !== sheetKey
          || !sheetCheckpoint.data
          || typeof sheetCheckpoint.data !== 'object'
          || Array.isArray(sheetCheckpoint.data)
        ) continue;
        fallbackData[sheetKey] = clone_ACU(sheetCheckpoint.data);
      }
    }
    const sheetKeys = Object.keys(fallbackData).filter(key => key.startsWith('sheet_'));
    const isImportCheckpoint = checkpoint.reason === 'import';
    const declaredRestoreFloor = Number((checkpoint as any).restoreUpToAiFloor);
    frame.logEntries = [{
      seq,
      entryId: `downgraded-checkpoint-${index}-${checkpoint.createdAt || Date.now()}`,
      createdAt: checkpoint.createdAt || Date.now(),
      source: isImportCheckpoint ? 'import' : 'system',
      targetMessageIndex: index,
      aiFloor: aiFloor_ACU(chat, index),
      ...(Number.isInteger(declaredRestoreFloor) && declaredRestoreFloor > 0 ? { restoreUpToAiFloor: declaredRestoreFloor } : {}),
      filledSheetKeys: sheetKeys,
      changedSheetKeys: sheetKeys,
      groupKeys: [],
      operations: [{ kind: 'data_replace', data: fallbackData as TableDataObject_ACU, reason: isImportCheckpoint ? 'import' : 'checkpoint_fallback' }],
      writeSet: [{ kind: 'all' }],
    }, ...existingEntries];
    delete frame.checkpoint;
    downgraded += 1;
  }
  return downgraded;
}
