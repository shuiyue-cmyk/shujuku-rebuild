/**
 * Chat table history queries and state reconstruction.
 *
 * History reads walk chat messages through `readIsolatedSlot` so both legacy
 * v1 snapshots and V2 storage-frame deltas are addressed uniformly.
 */
import {
  LEGACY_DATA_KEY,
  LEGACY_INDEPENDENT_DATA_KEY,
  LEGACY_MODIFIED_KEYS_KEY,
  LEGACY_SUMMARY_DATA_KEY,
  LEGACY_UPDATE_GROUP_KEYS_KEY,
} from '../../core/constants';
import type { ChatMessage } from '../../core/types/host';
import type {
  TableCheckpointScheduleSummary,
  TableDatabase,
  TableHistoryFrame,
  TableStorageFrameV2,
} from '../../core/types/table';
import { deepClone } from '../../core/utils/json';
import { isAiFloor } from '../../core/utils/text';
import {
  hasV2FrameEvidence,
  readIsolatedSlot,
  readSlotStorageFrame,
} from '../../data/storage/frame-codec';
import {
  createDefaultMate,
  entryTouchesSheet,
  legacyIdentityMatches,
  readMessageV1Snapshot,
  replayFramesToFloor,
  replayFramesToFloorDetailed,
  type ReplayBaseKind,
  type ReplayOptions,
  type ReplayResult,
} from './frame-replay';

type MessageLike = ChatMessage | Record<string, unknown>;

export interface TableHistoryState {
  latestAiMessageIndex: number;
  latestDataMessageIndex: number;
  lastTrackedUpdateMessageIndex: number;
  latestDataAiFloor: number;
  lastTrackedUpdateAiFloor: number;
  hasAnyData: boolean;
  hasTrackedUpdate: boolean;
}

export interface TableCheckpointFloor {
  messageIndex: number;
  aiFloor: number;
  reason?: string;
  createdAt?: number;
}

export interface ResolveTableHistoryOptions {
  sheetKey: string;
  isSummaryTable?: boolean;
  isolationKey?: string;
  /** Legacy settings shape; used only when `isolationKey` is omitted. */
  settings?: { dataIsolationEnabled?: boolean; dataIsolationCode?: string };
}

export interface TableBaselineInfo {
  kind: ReplayBaseKind | 'none';
  messageIndex: number | null;
  aiFloor: number;
  data: TableDatabase | null;
  repairs: ReplayResult['repairs'];
  scheduleSummary: Record<string, TableCheckpointScheduleSummary>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function readStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

function resolveIsolationKey(options: ResolveTableHistoryOptions): string {
  if (typeof options.isolationKey === 'string') return options.isolationKey;
  const settings = options.settings;
  if (!settings?.dataIsolationEnabled) return '';
  return String(settings.dataIsolationCode ?? '');
}

function buildAiFloorByIndex(chat: readonly MessageLike[]): number[] {
  const result = new Array<number>(chat.length).fill(0);
  let count = 0;
  for (let index = 0; index < chat.length; index += 1) {
    if (isAiFloor(chat[index])) count += 1;
    result[index] = count;
  }
  return result;
}

export function getLatestAiMessageIndex(chat: readonly unknown[] | null | undefined): number {
  if (!Array.isArray(chat)) return -1;
  for (let index = chat.length - 1; index >= 0; index -= 1) {
    if (isAiFloor(chat[index])) return index;
  }
  return -1;
}

export function countAiFloorsUpToIndex(chat: readonly unknown[] | null | undefined, messageIndex: number): number {
  if (!Array.isArray(chat) || messageIndex < 0) return 0;
  let count = 0;
  for (let index = 0; index <= messageIndex && index < chat.length; index += 1) {
    if (isAiFloor(chat[index])) count += 1;
  }
  return count;
}

function positiveFloor(value: unknown): number {
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric > 0 ? numeric : 0;
}

function eventTracksFill(event: unknown, sheetKey: string): boolean {
  if (!isRecord(event)) return false;
  return readStringArray(event.filledSheetKeys).includes(sheetKey)
    || readStringArray(event.groupKeys).includes(sheetKey);
}

function v2FrameHasSheetData(frame: TableStorageFrameV2 | null | undefined, sheetKey: string): boolean {
  if (!frame) return false;
  const checkpoint = frame.checkpoint;
  if (checkpoint?.kind === 'full' && isRecord(checkpoint.data) && isRecord(checkpoint.data[sheetKey])) return true;
  if (frame.perSheetCheckpoints?.[sheetKey]?.kind === 'sheet_full') return true;
  const entries = Array.isArray(frame.logEntries) ? frame.logEntries : [];
  return entries.some(entry => entryTouchesSheet(entry, sheetKey));
}

function v2FrameTrackedUpdateFloor(
  frame: TableStorageFrameV2 | null | undefined,
  sheetKey: string,
  messageAiFloor: number,
): number {
  if (!frame) return 0;
  let latestFloor = 0;
  const fullSummaryFloor = positiveFloor(frame.checkpoint?.scheduleSummary?.[sheetKey]?.lastFilledAiFloor);
  const sheetSummaryFloor = positiveFloor(frame.perSheetCheckpoints?.[sheetKey]?.scheduleSummary?.lastFilledAiFloor);
  latestFloor = Math.max(latestFloor, fullSummaryFloor, sheetSummaryFloor);

  if (frame.checkpoint && eventTracksFill(frame.checkpoint.event, sheetKey)) {
    const declared = Number(frame.checkpoint.restoreUpToAiFloor);
    const restore = Number.isInteger(declared) && declared > 0
      ? (messageAiFloor > 0 ? Math.min(declared, messageAiFloor) : declared)
      : 0;
    latestFloor = Math.max(latestFloor, restore > 0 ? restore : messageAiFloor);
  }
  const sheetCheckpoint = frame.perSheetCheckpoints?.[sheetKey];
  if (sheetCheckpoint && eventTracksFill(sheetCheckpoint.event, sheetKey)) {
    latestFloor = Math.max(latestFloor, messageAiFloor);
  }
  const entries = Array.isArray(frame.logEntries) ? frame.logEntries : [];
  for (const entry of entries) {
    if (!eventTracksFill(entry, sheetKey)) continue;
    const entryFloor = positiveFloor(entry?.aiFloor) || messageAiFloor;
    const declared = Number(entry?.restoreUpToAiFloor);
    const effectiveFloor = Number.isInteger(declared) && declared > 0
      ? Math.min(declared, entryFloor)
      : entryFloor;
    latestFloor = Math.max(latestFloor, effectiveFloor);
  }
  return latestFloor;
}

function hasTableDataInMessage(msg: MessageLike, options: ResolveTableHistoryOptions, isolationKey: string): boolean {
  const { sheetKey, isSummaryTable } = options;
  const slot = readIsolatedSlot(msg, isolationKey);
  if (slot) {
    const frame = readSlotStorageFrame(slot);
    if (v2FrameHasSheetData(frame, sheetKey)) return true;
    if (isRecord(slot.independentData) && isRecord(slot.independentData[sheetKey])) return true;
  }
  if (!legacyIdentityMatches(msg, isolationKey)) return false;
  const legacyIndependent = msg[LEGACY_INDEPENDENT_DATA_KEY];
  if (isRecord(legacyIndependent) && isRecord(legacyIndependent[sheetKey])) return true;
  const legacyContainer = isSummaryTable ? msg[LEGACY_SUMMARY_DATA_KEY] : msg[LEGACY_DATA_KEY];
  return isRecord(legacyContainer) && isRecord(legacyContainer[sheetKey]);
}

function getTrackedUpdateFloorInMessage(
  msg: MessageLike,
  options: ResolveTableHistoryOptions,
  isolationKey: string,
  messageAiFloor: number,
): number {
  const { sheetKey } = options;
  const slot = readIsolatedSlot(msg, isolationKey);
  const frame = readSlotStorageFrame(slot);
  const v2Floor = v2FrameTrackedUpdateFloor(frame, sheetKey, messageAiFloor);
  if (v2Floor > 0) return v2Floor;

  const isolatedModified = readStringArray(slot?.modifiedKeys);
  const isolatedUpdateGroups = readStringArray(slot?.updateGroupKeys);
  if (isolatedUpdateGroups.includes(sheetKey) || isolatedModified.includes(sheetKey)) return messageAiFloor;

  if (!legacyIdentityMatches(msg, isolationKey)) return 0;
  const legacyModified = readStringArray(msg[LEGACY_MODIFIED_KEYS_KEY]);
  const legacyUpdateGroups = readStringArray(msg[LEGACY_UPDATE_GROUP_KEYS_KEY]);
  return legacyUpdateGroups.includes(sheetKey) || legacyModified.includes(sheetKey) ? messageAiFloor : 0;
}

/** Resolves per-sheet history state for many sheets in one reverse chat scan. */
export function resolveTableHistoryStates(
  chat: readonly MessageLike[] | null | undefined,
  optionsList: readonly ResolveTableHistoryOptions[],
): Map<string, TableHistoryState> {
  const safeChat = Array.isArray(chat) ? chat : [];
  const uniqueOptions = new Map<string, ResolveTableHistoryOptions>();
  for (const options of optionsList || []) {
    if (!options?.sheetKey || uniqueOptions.has(options.sheetKey)) continue;
    uniqueOptions.set(options.sheetKey, options);
  }

  const aiFloorByIndex = buildAiFloorByIndex(safeChat);
  const latestAiMessageIndex = getLatestAiMessageIndex(safeChat);
  const mutable = new Map<string, { latestDataMessageIndex: number; lastTrackedUpdateMessageIndex: number; lastTrackedUpdateAiFloor: number }>();
  for (const sheetKey of uniqueOptions.keys()) {
    mutable.set(sheetKey, { latestDataMessageIndex: -1, lastTrackedUpdateMessageIndex: -1, lastTrackedUpdateAiFloor: 0 });
  }

  let unresolvedCount = mutable.size;
  for (let index = safeChat.length - 1; index >= 0 && unresolvedCount > 0; index -= 1) {
    const message = safeChat[index];
    if (!isAiFloor(message)) continue;
    const messageAiFloor = aiFloorByIndex[index] ?? 0;
    for (const [sheetKey, options] of uniqueOptions) {
      const state = mutable.get(sheetKey)!;
      if (state.latestDataMessageIndex !== -1 && state.lastTrackedUpdateMessageIndex !== -1) continue;
      const isolationKey = resolveIsolationKey(options);
      if (state.latestDataMessageIndex === -1 && hasTableDataInMessage(message, options, isolationKey)) {
        state.latestDataMessageIndex = index;
      }
      if (state.lastTrackedUpdateMessageIndex === -1) {
        const trackedFloor = getTrackedUpdateFloorInMessage(message, options, isolationKey, messageAiFloor);
        if (trackedFloor > 0) {
          state.lastTrackedUpdateMessageIndex = index;
          state.lastTrackedUpdateAiFloor = trackedFloor;
        }
      }
      if (state.latestDataMessageIndex !== -1 && state.lastTrackedUpdateMessageIndex !== -1) {
        unresolvedCount -= 1;
      }
    }
  }

  const result = new Map<string, TableHistoryState>();
  for (const [sheetKey, state] of mutable) {
    result.set(sheetKey, {
      latestAiMessageIndex,
      latestDataMessageIndex: state.latestDataMessageIndex,
      lastTrackedUpdateMessageIndex: state.lastTrackedUpdateMessageIndex,
      latestDataAiFloor: state.latestDataMessageIndex >= 0 ? aiFloorByIndex[state.latestDataMessageIndex] ?? 0 : 0,
      lastTrackedUpdateAiFloor: state.lastTrackedUpdateAiFloor,
      hasAnyData: state.latestDataMessageIndex !== -1,
      hasTrackedUpdate: state.lastTrackedUpdateAiFloor > 0,
    });
  }
  return result;
}

export function resolveTableHistoryState(
  chat: readonly MessageLike[] | null | undefined,
  options: ResolveTableHistoryOptions,
): TableHistoryState {
  const resolved = resolveTableHistoryStates(chat, [options]).get(options.sheetKey);
  if (resolved) return resolved;
  return {
    latestAiMessageIndex: getLatestAiMessageIndex(chat),
    latestDataMessageIndex: -1,
    lastTrackedUpdateMessageIndex: -1,
    latestDataAiFloor: 0,
    lastTrackedUpdateAiFloor: 0,
    hasAnyData: false,
    hasTrackedUpdate: false,
  };
}

/** Lists V1 snapshots and V2 delta frames up to an inclusive message index. */
export function listTableHistoryFrames(
  chat: readonly MessageLike[] | null | undefined,
  isolationKey: string,
  options: { maxMessageIndex?: number } = {},
): TableHistoryFrame[] {
  if (!Array.isArray(chat)) return [];
  const limit = Number.isFinite(options.maxMessageIndex)
    ? Math.min(chat.length - 1, Math.floor(Number(options.maxMessageIndex)))
    : chat.length - 1;
  const aiFloorByIndex = buildAiFloorByIndex(chat);
  const frames: TableHistoryFrame[] = [];
  for (let index = 0; index <= limit; index += 1) {
    const message = chat[index];
    if (!isAiFloor(message)) continue;
    const aiFloor = aiFloorByIndex[index] ?? 0;
    const slot = readIsolatedSlot(message, isolationKey);
    const frame = readSlotStorageFrame(slot);
    if (frame && hasV2FrameEvidence(frame)) {
      frames.push({
        version: 2,
        kind: 'delta_frame',
        messageIndex: index,
        aiFloor,
        frame: deepClone(frame),
      });
      continue;
    }
    const snapshot = readMessageV1Snapshot(message, isolationKey);
    if (!snapshot) continue;
    frames.push({
      version: 1,
      kind: 'snapshot',
      messageIndex: index,
      aiFloor,
      data: { mate: createDefaultMate(), ...deepClone(snapshot.sheets) } as TableDatabase,
      modifiedKeys: snapshot.modifiedKeys,
      updateGroupKeys: snapshot.updateGroupKeys,
    });
  }
  return frames;
}

export function collectCheckpointFloors(
  chat: readonly MessageLike[] | null | undefined,
  isolationKey: string,
): TableCheckpointFloor[] {
  if (!Array.isArray(chat)) return [];
  const checkpoints: TableCheckpointFloor[] = [];
  let aiFloor = 0;
  for (let index = 0; index < chat.length; index += 1) {
    const message = chat[index];
    if (!isAiFloor(message)) continue;
    aiFloor += 1;
    const slot = readIsolatedSlot(message, isolationKey);
    const frame = readSlotStorageFrame(slot);
    const checkpoint = frame?.checkpoint;
    if (checkpoint?.kind !== 'full') continue;
    checkpoints.push({
      messageIndex: index,
      aiFloor,
      reason: checkpoint.reason,
      createdAt: checkpoint.createdAt,
    });
  }
  return checkpoints;
}

export function getLatestFullCheckpointMessageIndex(
  chat: readonly MessageLike[] | null | undefined,
  isolationKey: string,
): number {
  if (!Array.isArray(chat)) return -1;
  for (let index = chat.length - 1; index >= 0; index -= 1) {
    if (!isAiFloor(chat[index])) continue;
    const slot = readIsolatedSlot(chat[index], isolationKey);
    const frame = readSlotStorageFrame(slot);
    if (frame?.checkpoint?.kind === 'full') return index;
  }
  return -1;
}

/** Latest message index carrying an explicit per-sheet replay artifact for `sheetKey`. */
export function getLatestSheetReplayMessageIndex(
  chat: readonly MessageLike[] | null | undefined,
  isolationKey: string,
  sheetKey: string,
): number {
  if (!Array.isArray(chat)) return -1;
  const checkpointIndex = getLatestFullCheckpointMessageIndex(chat, isolationKey);
  if (checkpointIndex < 0 || !sheetKey.startsWith('sheet_')) return -1;
  for (let index = chat.length - 1; index >= checkpointIndex; index -= 1) {
    if (!isAiFloor(chat[index])) continue;
    const slot = readIsolatedSlot(chat[index], isolationKey);
    const frame = readSlotStorageFrame(slot);
    if (!frame) continue;
    if (frame.perSheetCheckpoints?.[sheetKey]?.kind === 'sheet_full') return index;
    const entries = Array.isArray(frame.logEntries) ? frame.logEntries : [];
    if (entries.some(entry => entryTouchesSheet(entry, sheetKey))) return index;
  }
  return -1;
}

function slotHasTableData(slot: ReturnType<typeof readIsolatedSlot>): boolean {
  if (!slot) return false;
  const frame = readSlotStorageFrame(slot);
  if (hasV2FrameEvidence(frame)) return true;
  if (slot._acu_storage_version === 2) return true;
  if (isRecord(slot.independentData) && Object.keys(slot.independentData).some(key => key.startsWith('sheet_'))) return true;
  if (isRecord(slot.incrementalData) && Object.keys(slot.incrementalData).some(key => key.startsWith('sheet_'))) return true;
  if (readStringArray(slot.modifiedKeys).some(key => key.startsWith('sheet_'))) return true;
  if (readStringArray(slot.updateGroupKeys).some(key => key.startsWith('sheet_'))) return true;
  return false;
}

/** Latest non-user message carrying table data for the isolation slot, else latest AI floor. */
export function getLatestTableAppendMessageIndex(
  chat: readonly MessageLike[] | null | undefined,
  isolationKey: string,
): number {
  if (!Array.isArray(chat)) return -1;
  const latestAiMessageIndex = getLatestAiMessageIndex(chat);
  for (let index = chat.length - 1; index >= 0; index -= 1) {
    const message = chat[index];
    if (!isAiFloor(message)) continue;
    const slot = readIsolatedSlot(message, isolationKey);
    if (slotHasTableData(slot)) return index;
  }
  return latestAiMessageIndex;
}

export function reconstructTableStateAtFloor(
  chat: readonly MessageLike[] | null | undefined,
  isolationKey: string,
  floorIndex: number,
  templateDb?: TableDatabase | null,
  options: ReplayOptions = {},
): TableDatabase | null {
  return replayFramesToFloor(chat, isolationKey, floorIndex, templateDb, options);
}

export function reconstructTableStateAtFloorDetailed(
  chat: readonly MessageLike[] | null | undefined,
  isolationKey: string,
  floorIndex: number,
  templateDb?: TableDatabase | null,
  options: ReplayOptions = {},
): ReplayResult {
  return replayFramesToFloorDetailed(chat, isolationKey, floorIndex, templateDb, options);
}

export function findLatestBaseline(
  chat: readonly MessageLike[] | null | undefined,
  isolationKey: string,
  options: { maxMessageIndex?: number; templateDb?: TableDatabase | null } = {},
): TableBaselineInfo {
  const safeChat = Array.isArray(chat) ? chat : [];
  const limit = Number.isFinite(options.maxMessageIndex)
    ? Math.min(safeChat.length - 1, Math.floor(Number(options.maxMessageIndex)))
    : safeChat.length - 1;
  const result = replayFramesToFloorDetailed(safeChat, isolationKey, limit, options.templateDb ?? null);
  const aiFloorByIndex = buildAiFloorByIndex(safeChat);
  return {
    kind: result.baseKind === 'empty' ? 'none' : result.baseKind,
    messageIndex: result.baseMessageIndex,
    aiFloor: result.baseMessageIndex !== null ? aiFloorByIndex[result.baseMessageIndex] ?? 0 : 0,
    data: result.data,
    repairs: result.repairs,
    scheduleSummary: result.scheduleSummary,
  };
}

export function collectScheduleSummaryFromFrames(
  chat: readonly MessageLike[] | null | undefined,
  isolationKey: string,
  maxMessageIndex?: number,
): Record<string, TableCheckpointScheduleSummary> {
  const safeChat = Array.isArray(chat) ? chat : [];
  const limit = Number.isFinite(maxMessageIndex)
    ? Math.min(safeChat.length - 1, Math.floor(Number(maxMessageIndex)))
    : safeChat.length - 1;
  return replayFramesToFloorDetailed(safeChat, isolationKey, limit, null).scheduleSummary;
}
