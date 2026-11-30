import { readIsolatedTagData_ACU } from '../../data/repositories/chat-message-data-repo';
import type { TableDataObject_ACU } from '../../shared/models/table-data';
import { isEmptyCanonicalRowId_ACU, restoreLegacyRowIdentity_ACU } from '../../shared/canonical-row-normalizer';
import { allocateStableRowId_ACU } from '../../shared/stable-row-id-allocator';
import { validateCanonicalCheckpointData_ACU } from '../../shared/canonical-checkpoint-validator';
import type { CompatTransitionCheckpointV1_ACU, Spv79TransitionCheckpointV1_ACU } from './storage-frame-v2-types';
import { isAiFloor_ACU } from '../../shared/ai-floor';

export interface Spv79TransitionCheckpointRef_ACU {
  messageIndex: number;
  aiFloor: number;
  checkpoint: Spv79TransitionCheckpointV1_ACU;
}

export interface CompatTransitionCheckpointRef_ACU {
  messageIndex: number;
  aiFloor: number;
  checkpoint: CompatTransitionCheckpointV1_ACU;
}

export type TransitionCheckpointSource_ACU = 'compat' | 'spv79';

export interface TransitionCheckpointRef_ACU {
  messageIndex: number;
  aiFloor: number;
  source: TransitionCheckpointSource_ACU;
  checkpoint: Spv79TransitionCheckpointV1_ACU | CompatTransitionCheckpointV1_ACU;
}

export interface TransitionCutoffSource_ACU {
  cutoff: {
    messageIndex: number;
    seq: number;
    operationIndex: number;
  };
}

function hasValidScheduleSummary_ACU(value: unknown): boolean {
  return value === undefined || (!!value && typeof value === 'object' && !Array.isArray(value)
    && Object.values(value as Record<string, unknown>).every(summary => !!summary
      && typeof summary === 'object' && !Array.isArray(summary)
      && ((summary as Record<string, unknown>).lastFilledAiFloor === undefined
        || (Number.isFinite((summary as Record<string, unknown>).lastFilledAiFloor)
          && Number((summary as Record<string, unknown>).lastFilledAiFloor) >= 0))
      && ((summary as Record<string, unknown>).lastChangedAiFloor === undefined
        || (Number.isFinite((summary as Record<string, unknown>).lastChangedAiFloor)
          && Number((summary as Record<string, unknown>).lastChangedAiFloor) >= 0))));
}

function hasValidCutoffAndCommonFields_ACU(checkpoint: Record<string, unknown>): boolean {
  const cutoff = checkpoint.cutoff as Record<string, unknown> | undefined;
  const canonicalData = validateCanonicalCheckpointData_ACU(checkpoint.data);
  return checkpoint.version === 1
    && Number.isFinite(checkpoint.createdAt) && Number(checkpoint.createdAt) >= 0
    && canonicalData.valid
    && !!cutoff
    && Number.isInteger(cutoff.messageIndex) && Number(cutoff.messageIndex) >= 0
    && Number.isInteger(cutoff.seq) && Number(cutoff.seq) >= 0
    && Number.isInteger(cutoff.operationIndex) && Number(cutoff.operationIndex) >= -1
    && hasValidScheduleSummary_ACU(checkpoint.scheduleSummary);
}

function isCheckpoint_ACU(value: unknown): value is Spv79TransitionCheckpointV1_ACU {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const checkpoint = value as Record<string, unknown>;
  return checkpoint.kind === 'spv79_duplicate_row_id_transition'
    && hasValidCutoffAndCommonFields_ACU(checkpoint);
}

function isCompatCheckpoint_ACU(value: unknown): value is CompatTransitionCheckpointV1_ACU {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const checkpoint = value as Record<string, unknown>;
  return checkpoint.kind === 'compat_replay_transition'
    && Array.isArray(checkpoint.tolerances)
    && (checkpoint.tolerances as unknown[]).every(item => typeof item === 'string')
    && hasValidCutoffAndCommonFields_ACU(checkpoint);
}

export function findLatestSpv79TransitionCheckpoint_ACU(
  chat: any[] | null | undefined,
  isolationKey: string,
  maxMessageIndex?: number,
): Spv79TransitionCheckpointRef_ACU | null {
  if (!Array.isArray(chat)) return null;
  const upperBound = maxMessageIndex === undefined
    ? chat.length - 1
    : Math.min(chat.length - 1, Math.max(-1, Math.floor(maxMessageIndex)));
  let aiFloor = 0;
  let latest: Spv79TransitionCheckpointRef_ACU | null = null;
  for (let messageIndex = 0; messageIndex <= upperBound; messageIndex += 1) {
    const message = chat[messageIndex];
    if (!message || message.is_user) continue;
    if (isAiFloor_ACU(message)) aiFloor += 1;
    const tagData = readIsolatedTagData_ACU(message, isolationKey) as any;
    const checkpoint = tagData?.spv79TransitionCheckpoint;
    if (isCheckpoint_ACU(checkpoint)) latest = { messageIndex, aiFloor, checkpoint };
  }
  return latest;
}

export function findLatestCompatTransitionCheckpoint_ACU(
  chat: any[] | null | undefined,
  isolationKey: string,
  maxMessageIndex?: number,
): CompatTransitionCheckpointRef_ACU | null {
  if (!Array.isArray(chat)) return null;
  const upperBound = maxMessageIndex === undefined
    ? chat.length - 1
    : Math.min(chat.length - 1, Math.max(-1, Math.floor(maxMessageIndex)));
  let aiFloor = 0;
  let latest: CompatTransitionCheckpointRef_ACU | null = null;
  for (let messageIndex = 0; messageIndex <= upperBound; messageIndex += 1) {
    const message = chat[messageIndex];
    if (!message || message.is_user) continue;
    if (isAiFloor_ACU(message)) aiFloor += 1;
    const tagData = readIsolatedTagData_ACU(message, isolationKey) as any;
    const checkpoint = tagData?.compatTransitionCheckpoint;
    if (isCompatCheckpoint_ACU(checkpoint)) latest = { messageIndex, aiFloor, checkpoint };
  }
  return latest;
}

export function compareTransitionCutoffs_ACU(
  left: TransitionCutoffSource_ACU['cutoff'],
  right: TransitionCutoffSource_ACU['cutoff'],
): number {
  if (left.messageIndex !== right.messageIndex) return left.messageIndex - right.messageIndex;
  if (left.seq !== right.seq) return left.seq - right.seq;
  return left.operationIndex - right.operationIndex;
}

export function findLatestTransitionCheckpoint_ACU(
  chat: any[] | null | undefined,
  isolationKey: string,
  maxMessageIndex?: number,
): TransitionCheckpointRef_ACU | null {
  const spv79 = findLatestSpv79TransitionCheckpoint_ACU(chat, isolationKey, maxMessageIndex);
  const compat = findLatestCompatTransitionCheckpoint_ACU(chat, isolationKey, maxMessageIndex);
  if (!spv79 && !compat) return null;
  if (!compat) return { ...spv79!, source: 'spv79' };
  if (!spv79) return { ...compat, source: 'compat' };
  const cutoffOrder = compareTransitionCutoffs_ACU(spv79.checkpoint.cutoff, compat.checkpoint.cutoff);
  if (cutoffOrder !== 0) {
    return cutoffOrder > 0 ? { ...spv79, source: 'spv79' } : { ...compat, source: 'compat' };
  }
  if (spv79.checkpoint.createdAt > compat.checkpoint.createdAt) return { ...spv79, source: 'spv79' };
  return { ...compat, source: 'compat' };
}

export function isFrameArtifactAfterSpv79TransitionCutoff_ACU(
  messageIndex: number,
  checkpoint: TransitionCutoffSource_ACU,
): boolean {
  return messageIndex > checkpoint.cutoff.messageIndex;
}

export function isEntryAfterSpv79TransitionCutoff_ACU(
  messageIndex: number,
  seq: number,
  checkpoint: TransitionCutoffSource_ACU,
): boolean {
  if (messageIndex !== checkpoint.cutoff.messageIndex) return messageIndex > checkpoint.cutoff.messageIndex;
  return seq > checkpoint.cutoff.seq;
}

export function isAfterSpv79TransitionCutoff_ACU(
  messageIndex: number,
  seq: number,
  operationIndex: number,
  checkpoint: TransitionCutoffSource_ACU,
): boolean {
  const cutoff = checkpoint.cutoff;
  if (messageIndex !== cutoff.messageIndex) return messageIndex > cutoff.messageIndex;
  if (seq !== cutoff.seq) return seq > cutoff.seq;
  return operationIndex > cutoff.operationIndex;
}

export function cloneSpv79TransitionData_ACU(checkpoint: { data: TableDataObject_ACU }): TableDataObject_ACU {
  return JSON.parse(JSON.stringify(checkpoint.data)) as TableDataObject_ACU;
}

export function reindexSpv79TransitionState_ACU(source: TableDataObject_ACU): TableDataObject_ACU {
  const data = JSON.parse(JSON.stringify(source)) as TableDataObject_ACU;
  restoreLegacyRowIdentity_ACU(data);
  Object.entries(data).forEach(([sheetKey, value]) => {
    if (!sheetKey.startsWith('sheet_') || !value || typeof value !== 'object') return;
    const sheet = value as any;
    if (!Array.isArray(sheet.content) || !Array.isArray(sheet.content[0])) return;
    sheet.content[0][0] = 'row_id';
    let nextId = 1;
    for (let index = 1; index < sheet.content.length; index += 1) {
      if (!Array.isArray(sheet.content[index])) continue;
      sheet.content[index][0] = String(nextId++);
    }
    if (Array.isArray(sheet.seedRows)) {
      sheet.seedRows.forEach((row: unknown) => {
        if (Array.isArray(row)) row[0] = String(nextId++);
      });
    }
  });
  return data;
}

export interface CompatTransitionRowIdentityRepair_ACU {
  sheetKey: string;
  rowIndex: number;
  previousRowId: string;
  nextRowId: string;
  reason: 'duplicate_row_id' | 'empty_row_id';
}

export interface CompatTransitionRowIdentityResult_ACU {
  data: TableDataObject_ACU;
  repairs: CompatTransitionRowIdentityRepair_ACU[];
}

export function dedupeCompatTransitionRowIdentities_ACU(source: TableDataObject_ACU): CompatTransitionRowIdentityResult_ACU {
  const data = JSON.parse(JSON.stringify(source)) as TableDataObject_ACU;
  restoreLegacyRowIdentity_ACU(data);
  const repairs: CompatTransitionRowIdentityRepair_ACU[] = [];
  Object.entries(data).forEach(([sheetKey, value]) => {
    if (!sheetKey.startsWith('sheet_') || !value || typeof value !== 'object') return;
    const sheet = value as any;
    if (!Array.isArray(sheet.content) || !Array.isArray(sheet.content[0])) return;
    sheet.content[0][0] = 'row_id';
    const contentRows: unknown[][] = [];
    for (let index = 1; index < sheet.content.length; index += 1) {
      if (Array.isArray(sheet.content[index])) contentRows.push(sheet.content[index]);
    }
    const seedRows: unknown[][] = Array.isArray(sheet.seedRows)
      ? (sheet.seedRows as unknown[]).filter((row): row is unknown[] => Array.isArray(row))
      : [];
    const reserved = new Set<string>();
    const seen = new Set<string>();
    for (const row of [...contentRows, ...seedRows]) {
      if (isEmptyCanonicalRowId_ACU(row[0])) continue;
      reserved.add(String(row[0]).trim());
    }
    const repairRow = (row: unknown[], rowIndex: number): void => {
      if (isEmptyCanonicalRowId_ACU(row[0])) {
        const nextRowId = allocateStableRowId_ACU(reserved);
        reserved.add(nextRowId);
        seen.add(nextRowId);
        repairs.push({ sheetKey, rowIndex, previousRowId: '', nextRowId, reason: 'empty_row_id' });
        row[0] = nextRowId;
        return;
      }
      const rowId = String(row[0]).trim();
      if (!seen.has(rowId)) {
        seen.add(rowId);
        row[0] = rowId;
        return;
      }
      const nextRowId = allocateStableRowId_ACU(reserved);
      reserved.add(nextRowId);
      seen.add(nextRowId);
      repairs.push({ sheetKey, rowIndex, previousRowId: rowId, nextRowId, reason: 'duplicate_row_id' });
      row[0] = nextRowId;
    };
    let contentRowIndex = 0;
    for (let index = 1; index < sheet.content.length; index += 1) {
      if (!Array.isArray(sheet.content[index])) continue;
      repairRow(contentRows[contentRowIndex], index);
      contentRowIndex += 1;
    }
    seedRows.forEach((row, index) => repairRow(row, -(index + 1)));
  });
  return { data, repairs };
}
