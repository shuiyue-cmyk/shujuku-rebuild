import { readIsolatedTagData_ACU } from '../../data/repositories/chat-message-data-repo';
import { hasLegacyTopLevelTableData_ACU, isLegacyV1TagData_ACU, isV2TagData_ACU } from './storage-strategy-resolver';
import { deriveSheetLifecycleFromFramesV2_ACU } from './storage-frame-v2-replay';
import type { TableSheetLifecycleProjectionV2_ACU, TableStorageFrameV2_ACU } from './storage-frame-v2-types';
import { settings_ACU } from '../runtime/state-manager';

export type TemplateSwitchMode_ACU =
  | { mode: 'pristine' }
  | { mode: 'inherit' }
  | { mode: 'blocked'; reason: string };

function chatHasLegacyTableEvidence_ACU(chat: any[], isolationKey: string): boolean {
  const isolationConfig = {
    enabled: Boolean(settings_ACU?.dataIsolationEnabled),
    code: typeof settings_ACU?.dataIsolationCode === 'string' ? settings_ACU.dataIsolationCode : '',
  };
  for (const message of chat) {
    if (!message || message.is_user) continue;
    const tagData = readIsolatedTagData_ACU(message, isolationKey);
    if (tagData && isLegacyV1TagData_ACU(tagData)) return true;
    if (hasLegacyTopLevelTableData_ACU(message, isolationConfig)) return true;
  }
  return false;
}

function isObjectRecord_ACU(value: unknown): value is Record<string, any> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function checkpointDataHasDataRows_ACU(data: unknown): boolean {
  if (!isObjectRecord_ACU(data)) return false;
  for (const [key, value] of Object.entries(data)) {
    if (!key.startsWith('sheet_')) continue;
    if (!isObjectRecord_ACU(value)) return false;
    const content = (value as { content?: unknown }).content;
    if (!Array.isArray(content) || content.length === 0) return false;
    if (content.length > 1) return true;
  }
  return false;
}

function sheetHasDataRows_ACU(sheet: unknown): boolean {
  if (!isObjectRecord_ACU(sheet)) return false;
  const content = (sheet as { content?: unknown }).content;
  if (!Array.isArray(content) || content.length === 0) return false;
  return content.length > 1;
}

function sheetIsMalformed_ACU(sheet: unknown): boolean {
  if (!isObjectRecord_ACU(sheet)) return true;
  const content = (sheet as { content?: unknown }).content;
  return !Array.isArray(content) || content.length === 0;
}

function scanFramesForSubstantialContent_ACU(
  chat: any[],
  isolationKey: string,
): { substantial: boolean; corrupt: boolean } {
  let substantial = false;
  for (const message of chat) {
    if (!message || message.is_user) continue;
    const tagData = readIsolatedTagData_ACU(message, isolationKey);
    if (!tagData || typeof tagData !== 'object' || Array.isArray(tagData)) continue;
    if (!isV2TagData_ACU(tagData)) {
      const hasV2Trace = (tagData as any)._acu_storage_version === 2
        || (tagData as any).storageFrame !== undefined;
      if (hasV2Trace) return { substantial: false, corrupt: true };
      continue;
    }
    const frame = tagData.storageFrame as TableStorageFrameV2_ACU;
    if (!Array.isArray(frame.logEntries)) return { substantial: false, corrupt: true };
    if (frame.logEntries.length > 0) {
      substantial = true;
      continue;
    }
    if (frame.checkpoint !== undefined && frame.checkpoint !== null) {
      if (!isObjectRecord_ACU(frame.checkpoint)) return { substantial: false, corrupt: true };
      const data = frame.checkpoint.data;
      if (data !== undefined && data !== null) {
        const hasRows = checkpointDataHasDataRows_ACU(data);
        if (hasRows === false) {
          if (isObjectRecord_ACU(data)) {
            for (const [key, value] of Object.entries(data)) {
              if (!key.startsWith('sheet_')) continue;
              if (!isObjectRecord_ACU(value) || !Array.isArray((value as { content?: unknown }).content) || ((value as { content?: unknown }).content as unknown[]).length === 0) {
                return { substantial: false, corrupt: true };
              }
            }
          } else {
            return { substantial: false, corrupt: true };
          }
        } else if (hasRows === true) {
          substantial = true;
        }
      }
    }
    if (frame.perSheetCheckpoints !== undefined && frame.perSheetCheckpoints !== null) {
      if (!isObjectRecord_ACU(frame.perSheetCheckpoints)) return { substantial: false, corrupt: true };
      for (const checkpoint of Object.values(frame.perSheetCheckpoints)) {
        if (!isObjectRecord_ACU(checkpoint)) return { substantial: false, corrupt: true };
        const data = (checkpoint as { data?: unknown }).data;
        if (data === undefined || data === null) continue;
        if (sheetIsMalformed_ACU(data)) {
          return { substantial: false, corrupt: true };
        }
        if (sheetHasDataRows_ACU(data)) substantial = true;
      }
    }
  }
  return { substantial, corrupt: false };
}

// 隐藏表仍含可恢复数据，旧格式也可能没有新版帧。只有确认没有实质存档时才能重建初始表身份。
export function resolveTemplateSwitchMode_ACU(
  chat: any[] | null | undefined,
  isolationKey: string,
  precomputedLifecycle?: TableSheetLifecycleProjectionV2_ACU,
): TemplateSwitchMode_ACU {
  const chatArray = Array.isArray(chat) ? chat : [];

  if (chatHasLegacyTableEvidence_ACU(chatArray, isolationKey)) {
    return { mode: 'inherit' };
  }

  const lifecycle = precomputedLifecycle ?? deriveSheetLifecycleFromFramesV2_ACU(chatArray, isolationKey);
  if (lifecycle.indeterminateSheetKeys.length > 0) {
    return {
      mode: 'blocked',
      reason: `表格历史状态不完整或顺序异常（indeterminate: ${lifecycle.indeterminateSheetKeys.join(', ')}），已拒绝切换模板。`,
    };
  }
  if (lifecycle.hiddenSheetKeys.length > 0) {
    return { mode: 'inherit' };
  }

  const scan = scanFramesForSubstantialContent_ACU(chatArray, isolationKey);
  if (scan.corrupt) {
    return { mode: 'blocked', reason: '表格历史帧结构损坏，无法判定会话状态，已拒绝切换模板。' };
  }
  if (scan.substantial) return { mode: 'inherit' };

  return { mode: 'pristine' };
}
