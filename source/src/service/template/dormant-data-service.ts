
import { getChatArray_ACU } from '../../data/gateways/chat-gateway';
import { getCurrentIsolationKey_ACU } from '../runtime/state-manager';
import { deriveSheetLifecycleFromFramesV2_ACU } from '../table/storage-frame-v2-replay';
import type { Sheet_ACU } from '../../shared/models/table-data';
import { getSheetColumnProjection_ACU } from '../../shared/ddl-utils';
import { buildStableSheetKeyCandidate_ACU, canonicalizeDisplayName_ACU } from '../../shared/sheet-identity';
import { deepClone_ACU, logWarn_ACU } from '../../shared/utils';
import {
  applyChatTemplateSnapshotWithReconciliation_ACU,
  getRuntimeTemplateSnapshot_ACU,
  resolveActiveTemplatePresetName_ACU,
} from './template-preset-service';

export interface DormantTableEntry_ACU {
  sheetKey: string;
  name: string;
  rowCount: number;
  columnCount: number;
  hiddenAtMessageIndex?: number;
  hiddenAtTime?: number;
  sourcePresetName?: string;
  canWake: boolean;
  wakeBlockedReason?: string;
}

export interface DormantColumnEntry_ACU {
  sheetKey: string;
  sheetName: string;
  header: string;
  hiddenName: string;
}

export interface DormantListResult_ACU<T> {
  ok: boolean;
  entries: T[];
  error?: string;
}

export interface DormantWakeResult_ACU {
  saved: boolean;
  error?: string;
}

export interface DormantIntegrityIssue_ACU {
  sheetKey: string;
  name: string;
  kind: 'missing_restore_data' | 'corrupt_restore_data' | 'indeterminate_lifecycle';
  message: string;
}

export interface DormantIntegrityAuditResult_ACU {
  ok: boolean;
  issues: DormantIntegrityIssue_ACU[];
  hiddenCount: number;
  error?: string;
}

function countRestoreShape_ACU(restore: Sheet_ACU | undefined): { rowCount: number; columnCount: number } {
  const content = Array.isArray(restore?.content) ? restore.content : [];
  const headers = Array.isArray(content[0]) ? content[0] : [];
  return {
    rowCount: Math.max(0, content.length - 1),
    columnCount: Math.max(0, headers.length - 1),
  };
}

function findSheetKeyByCanonicalName_ACU(templateObj: Record<string, any>, displayName: string): string | null {
  const canonical = canonicalizeDisplayName_ACU(displayName);
  if (!canonical) return null;
  for (const [key, sheet] of Object.entries(templateObj)) {
    if (!key.startsWith('sheet_')) continue;
    if (canonicalizeDisplayName_ACU((sheet as Sheet_ACU)?.name) === canonical) return key;
  }
  return null;
}

function evaluateWakeGuards_ACU(
  sheetKey: string,
  restore: Sheet_ACU | undefined,
  runtimeTemplateObj: Record<string, any> | null,
): { canWake: boolean; reason?: string } {
  if (!restore || !Array.isArray(restore.content) || !Array.isArray(restore.content[0])) {
    return { canWake: false, reason: '休眠数据快照缺失或损坏，无法唤醒。' };
  }
  const derivedKey = buildStableSheetKeyCandidate_ACU(restore.name);
  if (!derivedKey || derivedKey !== sheetKey) {
    return {
      canWake: false,
      reason: '该表的历史标识与当前名称派生结果不一致（可能休眠前后经历过改名），暂不支持自动唤醒。',
    };
  }
  if (!runtimeTemplateObj) {
    return { canWake: false, reason: '当前运行时模板不可用，无法构造唤醒模板。' };
  }
  const conflictKey = findSheetKeyByCanonicalName_ACU(runtimeTemplateObj, String(restore.name ?? ''));
  if (conflictKey) {
    return {
      canWake: false,
      reason: `当前模板已存在同名表「${String(restore.name ?? '')}」，唤醒会导致数据合并歧义；请先重命名现役表。`,
    };
  }
  return { canWake: true };
}

export function listDormantTables_ACU(): DormantListResult_ACU<DormantTableEntry_ACU> {
  let lifecycle;
  const chat = getChatArray_ACU();
  const isolationKey = getCurrentIsolationKey_ACU();
  try {
    lifecycle = deriveSheetLifecycleFromFramesV2_ACU(chat, isolationKey);
  } catch (e) {
    logWarn_ACU('[DormantData] 生命周期派生失败，休眠表清单不可用:', e);
    return { ok: false, entries: [], error: `无法读取表格历史（生命周期派生失败）：${e instanceof Error ? e.message : String(e)}` };
  }
  const runtimeSnapshot = getRuntimeTemplateSnapshot_ACU();
  const runtimeTemplateObj = runtimeSnapshot?.templateObj ?? null;
  const entries = lifecycle.hiddenSheetKeys.map((sheetKey): DormantTableEntry_ACU => {
    const entry = lifecycle.statusBySheetKey[sheetKey];
    const restore = entry?.restoreSourceData;
    const { rowCount, columnCount } = countRestoreShape_ACU(restore);
    const guards = evaluateWakeGuards_ACU(sheetKey, restore, runtimeTemplateObj);
    return {
      sheetKey,
      name: String(restore?.name ?? '') || sheetKey,
      rowCount,
      columnCount,
      hiddenAtMessageIndex: entry?.lastTimelineMessageIndex,
      hiddenAtTime: entry?.lastTimelineCreatedAt,
      sourcePresetName: entry?.hideSourcePresetName,
      canWake: guards.canWake,
      ...(guards.reason ? { wakeBlockedReason: guards.reason } : {}),
    };
  });
  return { ok: true, entries };
}

export function listDormantColumns_ACU(): DormantListResult_ACU<DormantColumnEntry_ACU> {
  const snapshot = getRuntimeTemplateSnapshot_ACU();
  if (!snapshot?.templateObj) {
    return { ok: false, entries: [], error: '当前运行时模板不可用，无法读取休眠列。' };
  }
  const entries: DormantColumnEntry_ACU[] = [];
  for (const [sheetKey, sheet] of Object.entries(snapshot.templateObj)) {
    if (!sheetKey.startsWith('sheet_')) continue;
    let projection;
    try {
      projection = getSheetColumnProjection_ACU(sheet as Sheet_ACU);
    } catch (e) {
      logWarn_ACU(`[DormantData] 表 ${sheetKey} 列投影失败，休眠列清单跳过该表:`, e);
      continue;
    }
    if (projection.hiddenPhysicalColumns.length === 0) continue;
    const sheetName = String((sheet as Sheet_ACU)?.name ?? '') || sheetKey;
    for (const hiddenName of projection.hiddenPhysicalColumns) {
      const canonical = hiddenName.toLowerCase();
      const column = projection.columns.find(item => item.hidden && (
        item.physicalName.toLowerCase() === canonical || item.header.toLowerCase() === canonical
      ));
      entries.push({
        sheetKey,
        sheetName,
        header: column?.header || hiddenName,
        hiddenName,
      });
    }
  }
  return { ok: true, entries };
}

export function auditDormantDataIntegrity_ACU(): DormantIntegrityAuditResult_ACU {
  const chat = getChatArray_ACU();
  const isolationKey = getCurrentIsolationKey_ACU();
  let lifecycle;
  try {
    lifecycle = deriveSheetLifecycleFromFramesV2_ACU(chat, isolationKey);
  } catch (e) {
    return {
      ok: false,
      issues: [],
      hiddenCount: 0,
      error: `无法读取表格历史（生命周期派生失败）：${e instanceof Error ? e.message : String(e)}`,
    };
  }

  const issues: DormantIntegrityIssue_ACU[] = [];
  for (const sheetKey of lifecycle.hiddenSheetKeys) {
    const entry = lifecycle.statusBySheetKey[sheetKey];
    const restore = entry?.restoreSourceData;
    if (!restore) {
      issues.push({
        sheetKey,
        name: sheetKey,
        kind: 'missing_restore_data',
        message: `休眠表 ${sheetKey} 的恢复数据缺失：找不到对应的休眠 checkpoint，该表无法唤醒，且在旧楼层被清理后数据将永久丢失。`,
      });
      continue;
    }
    if (!Array.isArray(restore.content) || !Array.isArray(restore.content[0])) {
      const name = String(restore.name ?? '') || sheetKey;
      issues.push({
        sheetKey,
        name,
        kind: 'corrupt_restore_data',
        message: `休眠表「${name}」的恢复数据已损坏（缺少有效表头），该表无法唤醒；请在旧楼层被清理前导出备份。`,
      });
    }
  }
  for (const sheetKey of lifecycle.indeterminateSheetKeys) {
    issues.push({
      sheetKey,
      name: sheetKey,
      kind: 'indeterminate_lifecycle',
      message: `表 ${sheetKey} 的生命周期无法判定（历史 checkpoint 链不完整），其休眠数据的恢复来源不可达。`,
    });
  }
  return { ok: true, issues, hiddenCount: lifecycle.hiddenSheetKeys.length };
}

export async function wakeDormantTable_ACU(
  sheetKey: string,
  options: { signal?: AbortSignal } = {},
): Promise<DormantWakeResult_ACU> {
  const chat = getChatArray_ACU();
  const isolationKey = getCurrentIsolationKey_ACU();
  let lifecycle;
  try {
    lifecycle = deriveSheetLifecycleFromFramesV2_ACU(chat, isolationKey);
  } catch (e) {
    return { saved: false, error: `无法读取表格历史（生命周期派生失败）：${e instanceof Error ? e.message : String(e)}` };
  }
  const entry = lifecycle.statusBySheetKey[sheetKey];
  if (!entry || entry.status !== 'hidden') {
    return { saved: false, error: `表 ${sheetKey} 当前不处于休眠状态，无法唤醒。` };
  }
  const snapshot = getRuntimeTemplateSnapshot_ACU();
  const guards = evaluateWakeGuards_ACU(sheetKey, entry.restoreSourceData, snapshot?.templateObj ?? null);
  if (!guards.canWake) {
    return { saved: false, error: guards.reason || '该休眠表当前不可唤醒。' };
  }
  const shell = deepClone_ACU(entry.restoreSourceData) as Sheet_ACU;
  shell.content = [shell.content[0]];
  const templateObj = deepClone_ACU(snapshot!.templateObj) as Record<string, any>;
  templateObj[sheetKey] = shell;
  return await applyChatTemplateSnapshotWithReconciliation_ACU(templateObj, {
    source: 'dormant_wake_table',
    presetName: resolveActiveTemplatePresetName_ACU({ fallbackToGlobal: true, isolationKey }),
    signal: options.signal,
  });
}

export async function wakeDormantColumn_ACU(
  sheetKey: string,
  hiddenName: string,
  options: { signal?: AbortSignal } = {},
): Promise<DormantWakeResult_ACU> {
  const requested = String(hiddenName ?? '').trim();
  if (!requested) return { saved: false, error: '未指定要唤醒的休眠列。' };
  const snapshot = getRuntimeTemplateSnapshot_ACU();
  if (!snapshot?.templateObj) {
    return { saved: false, error: '当前运行时模板不可用，无法唤醒休眠列。' };
  }
  const templateObj = deepClone_ACU(snapshot.templateObj) as Record<string, any>;
  const sheet = templateObj[sheetKey] as Sheet_ACU | undefined;
  if (!sheet || typeof sheet !== 'object') {
    return { saved: false, error: `当前模板中不存在表 ${sheetKey}，无法唤醒其休眠列。` };
  }
  const rawHidden = sheet.sourceData?.hiddenPhysicalColumns;
  const hidden = Array.isArray(rawHidden) ? rawHidden.map(value => String(value ?? '')) : [];
  const requestedCanonical = requested.toLowerCase();
  const remaining = hidden.filter(value => value.trim().toLowerCase() !== requestedCanonical);
  if (remaining.length === hidden.length) {
    return { saved: false, error: `列「${requested}」不在表「${String(sheet.name ?? sheetKey)}」的休眠集中，无法唤醒。` };
  }
  if (!sheet.sourceData || typeof sheet.sourceData !== 'object') {
    return { saved: false, error: `表 ${sheetKey} 缺少 sourceData，休眠集状态异常。` };
  }
  if (remaining.length > 0) {
    sheet.sourceData.hiddenPhysicalColumns = remaining;
  } else {
    delete sheet.sourceData.hiddenPhysicalColumns;
  }
  return await applyChatTemplateSnapshotWithReconciliation_ACU(templateObj, {
    source: 'dormant_wake_column',
    presetName: resolveActiveTemplatePresetName_ACU({ fallbackToGlobal: true }),
    signal: options.signal,
  });
}
