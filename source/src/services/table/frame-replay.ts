/**
 * Deterministic table-state replay from chat messages up to a message floor.
 *
 * Supports legacy v1 snapshots (including isolated deltas and legacy flat
 * standard/summary containers) and V2 storage frames (full checkpoints,
 * per-sheet checkpoints with timelines, and append-only log entries).
 * Replay never mutates the input chat or frames.
 */
import {
  LEGACY_DATA_KEY,
  LEGACY_IDENTITY_KEY,
  LEGACY_INDEPENDENT_DATA_KEY,
  LEGACY_SUMMARY_DATA_KEY,
  ROW_ID_COLUMN,
  SUMMARY_TABLE_NAME_PRIORITY,
} from '../../core/constants';
import type { ChatMessage } from '../../core/types/host';
import type {
  CompatTransitionCheckpointV1,
  IsolationTagData,
  Spv79TransitionCheckpointV1,
} from '../../core/types/storage';
import type {
  TableCheckpointScheduleSummary,
  TableDatabase,
  TableIncrementalUpdate,
  TableMate,
  TableMutationLogEntryV2,
  TableMutationOperation,
  TableRow,
  TableSheet,
  TableSheetCheckpointV2,
  TableStorageFrameV2,
  TableWriteSet,
} from '../../core/types/table';
import { deepClone } from '../../core/utils/json';
import { isAiFloor } from '../../core/utils/text';
import {
  hasV2FrameEvidence,
  readIsolatedSlot,
  readIsolationContainer,
  readSlotStorageFrame,
} from '../../data/storage/frame-codec';
import { canonicalRowId, isEmptyRowId, normalizeCellValue } from './row-normalizer';

type MessageLike = ChatMessage | Record<string, unknown>;

export type ReplayBaseKind =
  | 'full_checkpoint'
  | 'spv79_transition_checkpoint'
  | 'compat_transition_checkpoint'
  | 'replacement_anchor'
  | 'temporary_template_baseline'
  | 'v1_snapshot'
  | 'empty';

export type ReplayRepairKind =
  | 'damaged_frame'
  | 'invalid_checkpoint'
  | 'skipped_operation'
  | 'tolerant_operation'
  | 'reordered_entries'
  | 'delta_missing_sheet'
  | 'legacy_flat_skipped';

export interface ReplayRepair {
  messageIndex: number;
  kind: ReplayRepairKind;
  detail: string;
  sheetKey?: string;
  seq?: number;
  operationIndex?: number;
}

export interface SqlReplayContext {
  messageIndex: number;
  aiFloor: number;
  seq: number;
  entry: TableMutationLogEntryV2;
}

/** Optional synchronous SQL execution seam for SQL-bearing V2 operations. */
export type SqlReplayApplier = (
  state: TableDatabase,
  operation: TableMutationOperation,
  context: SqlReplayContext,
) => TableDatabase | void;

export interface ReplayOptions {
  sqlApplier?: SqlReplayApplier;
}

export interface ReplayResult {
  data: TableDatabase | null;
  baseKind: ReplayBaseKind;
  targetMessageIndex: number;
  targetAiFloor: number;
  baseMessageIndex: number | null;
  framesProcessed: number;
  entriesProcessed: number;
  repairs: ReplayRepair[];
  scheduleSummary: Record<string, TableCheckpointScheduleSummary>;
}

interface TransitionRef {
  messageIndex: number;
  aiFloor: number;
  kind: 'spv79' | 'compat';
  checkpoint: Spv79TransitionCheckpointV1 | CompatTransitionCheckpointV1;
}

interface V2FrameRef {
  messageIndex: number;
  aiFloor: number;
  frame: TableStorageFrameV2 | null;
  damaged: boolean;
}

interface V1SnapshotRef {
  messageIndex: number;
  aiFloor: number;
  sheets: Record<string, TableSheet>;
  modifiedKeys: string[];
  updateGroupKeys: string[];
}

interface V1DeltaRef {
  messageIndex: number;
  aiFloor: number;
  incrementalData: Record<string, TableIncrementalUpdate>;
}

interface ReplacementAnchor {
  messageIndex: number;
  seq: number;
  operationIndex: number;
  data: TableDatabase;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasOwn(record: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

function readStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

export function createDefaultMate(): TableMate {
  return {
    type: 'chatSheets',
    version: 1,
    updateConfigUiSentinel: -1,
    globalInjectionConfig: {
      readableEntryPlacement: { position: '', depth: 0, order: 0 },
      wrapperPlacement: { position: '', depth: 0, order: 0 },
    },
  };
}

function cloneMate(mate: unknown): TableMate {
  return isRecord(mate) ? (deepClone(mate) as unknown as TableMate) : createDefaultMate();
}

export function isSummaryOrOutlineTableName(name: unknown): boolean {
  const trimmed = String(name ?? '').trim();
  return (SUMMARY_TABLE_NAME_PRIORITY as readonly string[]).includes(trimmed);
}

function sheetHasRealRows(sheet: unknown): boolean {
  return isRecord(sheet) && Array.isArray(sheet.content) && sheet.content.length > 1;
}

export function legacyIdentityMatches(msg: MessageLike | null | undefined, isolationKey: string): boolean {
  if (!isRecord(msg)) return false;
  const identity = msg[LEGACY_IDENTITY_KEY];
  if (isolationKey === '') return !identity;
  return identity === isolationKey;
}

export interface LegacyFlatSheetsResult {
  sheets: Record<string, TableSheet>;
  skipped: Array<{ sheetKey: string; reason: string }>;
}

/**
 * Merges legacy flat containers with field-category tolerance:
 * `TavernDB_ACU_Data` carries standard sheets, `TavernDB_ACU_SummaryData`
 * carries summary/outline sheets. Sheets with real rows are always kept.
 */
export function readLegacyFlatSheets(
  msg: MessageLike | null | undefined,
  isolationKey: string,
): LegacyFlatSheetsResult {
  const result: LegacyFlatSheetsResult = { sheets: {}, skipped: [] };
  if (!isRecord(msg) || !legacyIdentityMatches(msg, isolationKey)) return result;

  const collect = (container: unknown, accept: (sheet: unknown, sheetKey: string) => string | null): void => {
    if (!isRecord(container)) return;
    for (const [sheetKey, sheet] of Object.entries(container)) {
      if (!sheetKey.startsWith('sheet_') || !isRecord(sheet)) continue;
      if (hasOwn(result.sheets, sheetKey)) continue;
      const rejection = accept(sheet, sheetKey);
      if (rejection) {
        if (sheetHasRealRows(sheet)) {
          result.sheets[sheetKey] = deepClone(sheet) as unknown as TableSheet;
        } else {
          result.skipped.push({ sheetKey, reason: rejection });
        }
        continue;
      }
      result.sheets[sheetKey] = deepClone(sheet) as unknown as TableSheet;
    }
  };

  collect(msg[LEGACY_INDEPENDENT_DATA_KEY], () => null);
  collect(msg[LEGACY_DATA_KEY], (sheet) => (
    !isSummaryOrOutlineTableName((sheet as Record<string, unknown>).name) ? null : 'summary_sheet_in_standard_container'
  ));
  collect(msg[LEGACY_SUMMARY_DATA_KEY], (sheet) => (
    isSummaryOrOutlineTableName((sheet as Record<string, unknown>).name) ? null : 'standard_sheet_in_summary_container'
  ));
  return result;
}

function mergeLegacySheetsForMessage(
  msg: MessageLike,
  isolationKey: string,
  slot: IsolationTagData | null,
  repairs: ReplayRepair[],
  messageIndex: number,
): Record<string, TableSheet> {
  const sheets: Record<string, TableSheet> = {};
  if (slot?._acu_storage_mode === 'delta') return sheets;
  const container = readIsolationContainer(msg as ChatMessage);
  const hasContainerSlot = !!container && hasOwn(container, isolationKey) && isRecord(container[isolationKey]);
  if (slot && hasContainerSlot && isRecord(slot.independentData)) {
    for (const [sheetKey, sheet] of Object.entries(slot.independentData)) {
      if (!sheetKey.startsWith('sheet_') || !isRecord(sheet)) continue;
      sheets[sheetKey] = deepClone(sheet) as unknown as TableSheet;
    }
  }
  const flat = readLegacyFlatSheets(msg, isolationKey);
  for (const [sheetKey, sheet] of Object.entries(flat.sheets)) {
    if (hasOwn(sheets, sheetKey)) continue;
    sheets[sheetKey] = sheet;
  }
  for (const skipped of flat.skipped) {
    repairs.push({
      messageIndex,
      kind: 'legacy_flat_skipped',
      sheetKey: skipped.sheetKey,
      detail: skipped.reason,
    });
  }
  return sheets;
}

export interface MessageV1Snapshot {
  sheets: Record<string, TableSheet>;
  modifiedKeys: string[];
  updateGroupKeys: string[];
}

/** Reads one message's legacy v1 snapshot (isolated v1 data + legacy flat containers). */
export function readMessageV1Snapshot(
  msg: MessageLike | null | undefined,
  isolationKey: string,
): MessageV1Snapshot | null {
  if (!isRecord(msg)) return null;
  const slot = readIsolatedSlot(msg, isolationKey);
  if (slot?._acu_storage_mode === 'delta') return null;
  const sheets = mergeLegacySheetsForMessage(msg, isolationKey, slot, [], 0);
  if (Object.keys(sheets).length === 0) return null;
  const legacyMatch = legacyIdentityMatches(msg, isolationKey);
  const modifiedKeys = [
    ...new Set([
      ...readStringArray(slot?.modifiedKeys),
      ...(legacyMatch ? readStringArray((msg as Record<string, unknown>).TavernDB_ACU_ModifiedKeys) : []),
    ]),
  ];
  const updateGroupKeys = [
    ...new Set([
      ...readStringArray(slot?.updateGroupKeys),
      ...(legacyMatch ? readStringArray((msg as Record<string, unknown>).TavernDB_ACU_UpdateGroupKeys) : []),
    ]),
  ];
  return { sheets, modifiedKeys, updateGroupKeys };
}

function isValidTransitionCheckpoint(
  value: unknown,
  expectedKind: string,
): value is Spv79TransitionCheckpointV1 | CompatTransitionCheckpointV1 {
  if (!isRecord(value)) return false;
  if (value.version !== 1 || value.kind !== expectedKind) return false;
  if (!isRecord(value.data) || !isRecord(value.cutoff)) return false;
  const cutoff = value.cutoff;
  return Number.isInteger(cutoff.messageIndex) && Number(cutoff.messageIndex) >= 0
    && Number.isInteger(cutoff.seq) && Number(cutoff.seq) >= 0
    && Number.isInteger(cutoff.operationIndex) && Number(cutoff.operationIndex) >= 0;
}

function buildAiFloorByIndex(messages: readonly MessageLike[]): number[] {
  const result = new Array<number>(messages.length).fill(0);
  let count = 0;
  for (let index = 0; index < messages.length; index += 1) {
    if (isAiFloor(messages[index])) count += 1;
    result[index] = count;
  }
  return result;
}

function isAiMessage(msg: unknown): boolean {
  return isAiFloor(msg);
}

function collectMessageRefs(
  messages: readonly MessageLike[],
  isolationKey: string,
  limit: number,
  repairs: ReplayRepair[],
): {
  v2Frames: V2FrameRef[];
  v1Snapshots: V1SnapshotRef[];
  v1Deltas: V1DeltaRef[];
  transitions: TransitionRef[];
} {
  const aiFloorByIndex = buildAiFloorByIndex(messages);
  const v2Frames: V2FrameRef[] = [];
  const v1Snapshots: V1SnapshotRef[] = [];
  const v1Deltas: V1DeltaRef[] = [];
  const transitions: TransitionRef[] = [];

  for (let index = 0; index <= limit; index += 1) {
    const msg = messages[index];
    if (!isAiMessage(msg)) continue;
    const aiFloor = aiFloorByIndex[index];
    const slot = readIsolatedSlot(msg, isolationKey);
    const frame = readSlotStorageFrame(slot);

    if (slot) {
      const spv = slot.spv79TransitionCheckpoint;
      if (isValidTransitionCheckpoint(spv, 'spv79_duplicate_row_id_transition')) {
        transitions.push({ messageIndex: index, aiFloor, kind: 'spv79', checkpoint: spv });
      }
      const compat = slot.compatTransitionCheckpoint;
      if (isValidTransitionCheckpoint(compat, 'compat_replay_transition')) {
        transitions.push({ messageIndex: index, aiFloor, kind: 'compat', checkpoint: compat });
      }
    }

    let isV2Message = false;
    if (frame && hasV2FrameEvidence(frame)) {
      isV2Message = true;
      v2Frames.push({ messageIndex: index, aiFloor, frame, damaged: false });
      if (frame.checkpoint !== undefined) {
        const checkpoint = frame.checkpoint as unknown;
        if (!isRecord(checkpoint) || checkpoint.kind !== 'full' || !isRecord(checkpoint.data)) {
          repairs.push({ messageIndex: index, kind: 'invalid_checkpoint', detail: 'full checkpoint is malformed' });
        }
      }
    } else if (slot && (slot._acu_storage_version === 2 || slot.storageFrame !== undefined || slot.frameV2 !== undefined)) {
      isV2Message = true;
      v2Frames.push({ messageIndex: index, aiFloor, frame: null, damaged: true });
      repairs.push({ messageIndex: index, kind: 'invalid_checkpoint', detail: 'V2 storage frame missing or malformed' });
    }

    if (!isV2Message && slot && (slot._acu_storage_mode === 'delta' || (isRecord(slot.incrementalData) && Object.keys(slot.incrementalData).length > 0))) {
      if (isRecord(slot.incrementalData)) {
        v1Deltas.push({
          messageIndex: index,
          aiFloor,
          incrementalData: deepClone(slot.incrementalData) as Record<string, TableIncrementalUpdate>,
        });
      }
    }

    if (!isV2Message) {
      const sheets = mergeLegacySheetsForMessage(msg, isolationKey, slot, repairs, index);
      if (Object.keys(sheets).length > 0) {
        const modifiedKeys = [
          ...new Set([
            ...readStringArray(slot?.modifiedKeys),
            ...(legacyIdentityMatches(msg, isolationKey) ? readStringArray((msg as Record<string, unknown>).TavernDB_ACU_ModifiedKeys) : []),
          ]),
        ];
        const updateGroupKeys = [
          ...new Set([
            ...readStringArray(slot?.updateGroupKeys),
            ...(legacyIdentityMatches(msg, isolationKey) ? readStringArray((msg as Record<string, unknown>).TavernDB_ACU_UpdateGroupKeys) : []),
          ]),
        ];
        v1Snapshots.push({ messageIndex: index, aiFloor, sheets, modifiedKeys, updateGroupKeys });
      }
    }
  }
  return { v2Frames, v1Snapshots, v1Deltas, transitions };
}

function applyIncrementalUpdate(sheet: TableSheet, update: TableIncrementalUpdate): TableSheet {
  const next = deepClone(sheet) as TableSheet;
  const meta = update.metaChanged;
  if (meta) {
    if (meta.name !== undefined) next.name = meta.name;
    if (meta.orderNo !== undefined) next.orderNo = meta.orderNo;
    if (meta.updateConfig !== undefined) next.updateConfig = deepClone(meta.updateConfig);
    if (meta.exportConfig !== undefined) next.exportConfig = deepClone(meta.exportConfig);
    if (meta.sourceData !== undefined) next.sourceData = deepClone(meta.sourceData);
  }
  if (!Array.isArray(next.content)) next.content = [[ROW_ID_COLUMN]];
  let content = next.content;
  const rowDeltas = Array.isArray(update.rowDeltas) ? update.rowDeltas : [];
  for (const delta of rowDeltas) {
    if (!delta || typeof delta !== 'object') continue;
    const rowId = String(delta.row_id ?? '').trim();
    if (!rowId) continue;
    if (delta.op === 'delete') {
      content = content.filter((row, index) => index === 0 || !Array.isArray(row) || String(row[0] ?? '').trim() !== rowId);
      next.content = content;
      continue;
    }
    if (delta.op === 'upsert' && Array.isArray(delta.cells)) {
      const cells = deepClone(delta.cells) as TableRow;
      cells[0] = rowId;
      let replaced = false;
      for (let index = 1; index < content.length; index += 1) {
        const row = content[index];
        if (Array.isArray(row) && String(row[0] ?? '').trim() === rowId) {
          content[index] = cells;
          replaced = true;
          break;
        }
      }
      if (!replaced) content.push(cells);
    }
  }
  next.content = content;
  return next;
}

function reconstructV1State(
  snapshots: readonly V1SnapshotRef[],
  deltas: readonly V1DeltaRef[],
  repairs: ReplayRepair[],
): Record<string, TableSheet> {
  const sheets: Record<string, TableSheet> = {};
  const baseMessageIndex = new Map<string, number>();
  for (let index = snapshots.length - 1; index >= 0; index -= 1) {
    const snapshot = snapshots[index];
    for (const [sheetKey, sheet] of Object.entries(snapshot.sheets)) {
      if (hasOwn(sheets, sheetKey)) continue;
      sheets[sheetKey] = deepClone(sheet);
      baseMessageIndex.set(sheetKey, snapshot.messageIndex);
    }
  }
  const orderedDeltas = [...deltas].sort((left, right) => left.messageIndex - right.messageIndex);
  for (const deltaRef of orderedDeltas) {
    for (const [sheetKey, update] of Object.entries(deltaRef.incrementalData)) {
      if (!sheetKey.startsWith('sheet_') || !isRecord(update)) continue;
      if (!hasOwn(sheets, sheetKey)) {
        repairs.push({
          messageIndex: deltaRef.messageIndex,
          kind: 'delta_missing_sheet',
          sheetKey,
          detail: 'v1 incremental update references a sheet without a base snapshot',
        });
        continue;
      }
      const baseIndex = baseMessageIndex.get(sheetKey);
      if (baseIndex !== undefined && deltaRef.messageIndex < baseIndex) continue;
      try {
        sheets[sheetKey] = applyIncrementalUpdate(sheets[sheetKey], update);
      } catch (error) {
        repairs.push({
          messageIndex: deltaRef.messageIndex,
          kind: 'damaged_frame',
          sheetKey,
          detail: `v1 incremental update failed: ${error instanceof Error ? error.message : String(error)}`,
        });
      }
    }
  }
  return sheets;
}

function requireSheetWithContent(state: TableDatabase, sheetKey: string, kind: string): TableSheet {
  const sheet = (state as Record<string, unknown>)[sheetKey];
  if (!isRecord(sheet) || !Array.isArray(sheet.content)) {
    throw new Error(`[回放] ${kind} 目标表不存在或 content 非法：${sheetKey}`);
  }
  return sheet as unknown as TableSheet;
}

function findRowMatches(content: TableRow[], rowId: string): number[] {
  const matches: number[] = [];
  for (let index = 1; index < content.length; index += 1) {
    const row = content[index];
    if (Array.isArray(row) && String(row[0] ?? '').trim() === rowId) matches.push(index);
  }
  return matches;
}

function applyRowUpsertStrict(state: TableDatabase, operation: Extract<TableMutationOperation, { kind: 'row_upsert' }>): void {
  const sheet = requireSheetWithContent(state, operation.sheetKey, 'row_upsert');
  if (!Array.isArray(operation.cells)) throw new Error(`[回放] row_upsert cells 必须是数组：${operation.sheetKey}`);
  const content = sheet.content;
  const header = content[0];
  const rowId = String(operation.rowId ?? '').trim();
  const cells = operation.cells as TableRow;

  if (isEmptyRowId(cells[0])) {
    if (!rowId) throw new Error(`[回放] legacy row_upsert 删除缺少 row_id：${operation.sheetKey}`);
    if (!Array.isArray(header) || header[0] !== ROW_ID_COLUMN) {
      throw new Error(`[回放] legacy row_upsert 删除要求 row_id 表头：${operation.sheetKey}`);
    }
    const matches = findRowMatches(content, rowId);
    if (matches.length === 0) throw new Error(`[回放] legacy row_upsert 删除目标不存在：${operation.sheetKey}`);
    if (matches.length > 1) throw new Error(`[回放] legacy row_upsert 删除遇到重复 row_id：${operation.sheetKey}`);
    content.splice(matches[0], 1);
    return;
  }

  const cellsRowId = String(cells[0] ?? '').trim();
  if (!rowId || rowId !== cellsRowId) throw new Error(`[回放] row_upsert 身份不一致：${operation.sheetKey}`);
  if (!Array.isArray(header) || header[0] !== ROW_ID_COLUMN) {
    throw new Error(`[回放] row_upsert 要求 row_id 表头：${operation.sheetKey}`);
  }
  if (cells.length !== header.length) throw new Error(`[回放] row_upsert 行宽不匹配：${operation.sheetKey}`);
  const matches = findRowMatches(content, rowId);
  if (matches.length > 1) throw new Error(`[回放] row_upsert 遇到重复 row_id：${operation.sheetKey}`);
  const nextCells = deepClone(cells) as TableRow;
  nextCells[0] = rowId;
  if (matches.length === 1) content[matches[0]] = nextCells;
  else content.push(nextCells);
}

function applyRowUpsertTolerant(state: TableDatabase, operation: Extract<TableMutationOperation, { kind: 'row_upsert' }>): boolean {
  const sheet = requireSheetWithContent(state, operation.sheetKey, 'row_upsert');
  if (!Array.isArray(operation.cells)) throw new Error('cells must be an array');
  const content = sheet.content;
  const header = Array.isArray(content[0]) ? content[0] : [ROW_ID_COLUMN];
  if (header.length === 0) header.push(ROW_ID_COLUMN);
  const rowId = String(operation.rowId ?? '').trim() || String(operation.cells[0] ?? '').trim();
  if (!rowId) return false;
  if (isEmptyRowId(operation.cells[0])) {
    state[operation.sheetKey] = {
      ...sheet,
      content: content.filter((row, index) => index === 0 || !Array.isArray(row) || String(row[0] ?? '').trim() !== rowId),
    } as TableSheet;
    return true;
  }
  const width = Math.max(header.length, 1);
  const nextCells: TableRow = new Array(width).fill(null);
  for (let index = 0; index < width; index += 1) {
    nextCells[index] = index < operation.cells.length ? normalizeCellValue(operation.cells[index]) : null;
  }
  nextCells[0] = rowId;
  const matches = findRowMatches(content, rowId);
  if (matches.length > 0) {
    for (const matchIndex of matches.slice(1).reverse()) content.splice(matchIndex, 1);
    content[matches[0]] = nextCells;
  } else {
    content.push(nextCells);
  }
  return true;
}

function applyRowDelete(state: TableDatabase, operation: Extract<TableMutationOperation, { kind: 'row_delete' }>): void {
  const sheet = requireSheetWithContent(state, operation.sheetKey, 'row_delete');
  const target = String(operation.rowId ?? '').trim();
  sheet.content = sheet.content.filter((row, index) => {
    if (index === 0 || !Array.isArray(row)) return true;
    return String(row[0] ?? '').trim() !== target;
  });
}

function applyMetaUpdate(
  state: TableDatabase,
  operation: Extract<TableMutationOperation, { kind: 'meta_update' }>,
  tolerant: boolean,
): void {
  const sheet = requireSheetWithContent(state, operation.sheetKey, 'meta_update');
  const meta = deepClone(operation.meta ?? {}) as Record<string, unknown>;
  if (meta.name !== undefined) sheet.name = meta.name as string;
  if (meta.orderNo !== undefined) sheet.orderNo = meta.orderNo as number;
  if (meta.updateConfig !== undefined) sheet.updateConfig = meta.updateConfig as TableSheet['updateConfig'];
  if (meta.exportConfig !== undefined) sheet.exportConfig = meta.exportConfig as TableSheet['exportConfig'];
  if (meta.sourceData !== undefined) {
    if (!isRecord(meta.sourceData)) throw new Error(`[回放] meta_update sourceData 必须是对象：${operation.sheetKey}`);
    if (hasOwn(meta.sourceData, 'ddl') && !tolerant) {
      throw new Error(`[回放] meta_update 不允许修改 sourceData.ddl：${operation.sheetKey}`);
    }
    sheet.sourceData = {
      ...(isRecord(sheet.sourceData) ? sheet.sourceData : {}),
      ...(meta.sourceData as Record<string, unknown>),
    } as TableSheet['sourceData'];
  }
}

function applySheetSchemaMigrate(
  state: TableDatabase,
  operation: Extract<TableMutationOperation, { kind: 'sheet_schema_migrate' }>,
): void {
  const sheet = requireSheetWithContent(state, operation.sheetKey, 'sheet_schema_migrate');
  const content = sheet.content;
  const header = Array.isArray(content[0]) ? content[0] : null;
  if (!header) throw new Error(`[回放] schema migrate 缺少表头：${operation.sheetKey}`);

  if (Array.isArray(operation.columnChanges)) {
    for (const change of operation.columnChanges) {
      if (!change || typeof change !== 'object') throw new Error('[回放] schema change 非法');
      if (change.kind === 'rename_display') {
        const index = header.findIndex(cell => String(cell ?? '').trim() === String(change.fromHeader ?? '').trim());
        if (index < 0) throw new Error(`[回放] schema rename 列不存在：${change.fromHeader}`);
        header[index] = change.toHeader;
      } else if (change.kind === 'add') {
        const index = Math.max(0, Math.min(header.length, Math.trunc(change.index)));
        header.splice(index, 0, change.header);
        for (let rowIndex = 1; rowIndex < content.length; rowIndex += 1) {
          const row = content[rowIndex];
          if (Array.isArray(row)) row.splice(index, 0, null);
        }
      } else if (change.kind === 'drop') {
        const index = header.findIndex(cell => String(cell ?? '').trim() === String(change.header ?? '').trim());
        if (index <= 0) throw new Error(`[回放] schema drop 列不存在或不允许删除身份列：${change.header}`);
        header.splice(index, 1);
        for (let rowIndex = 1; rowIndex < content.length; rowIndex += 1) {
          const row = content[rowIndex];
          if (Array.isArray(row)) row.splice(index, 1);
        }
      }
    }
    return;
  }

  if (Array.isArray(operation.targetSchema?.headers) && operation.targetSchema.headers.length > 0) {
    const targetHeader = operation.targetSchema.headers.map(cell => (cell === null ? null : String(cell)));
    const oldHeader = [...header];
    const indexByName = new Map<string, number>();
    oldHeader.forEach((cell, index) => {
      const name = String(cell ?? '').trim();
      if (name && !indexByName.has(name)) indexByName.set(name, index);
    });
    for (let rowIndex = 1; rowIndex < content.length; rowIndex += 1) {
      const row = content[rowIndex];
      if (!Array.isArray(row)) continue;
      content[rowIndex] = targetHeader.map((cell, index) => {
        if (index === 0) return row[0] ?? null;
        const name = String(cell ?? '').trim();
        const sourceIndex = indexByName.get(name);
        return sourceIndex !== undefined && sourceIndex < row.length ? row[sourceIndex] ?? null : null;
      });
    }
    sheet.content = [targetHeader, ...content.slice(1)];
    return;
  }
  throw new Error('[回放] 不支持的 sheet_schema_migrate 描述');
}

function applySqlOperation(
  state: TableDatabase,
  operation: TableMutationOperation,
  context: SqlReplayContext,
  sqlApplier: SqlReplayApplier | undefined,
): void {
  if (!sqlApplier) throw new Error(`[回放] 需要 sqlApplier 才能执行 ${operation.kind}`);
  const next = sqlApplier(state, operation, context);
  if (next && typeof next === 'object') {
    const target = state as Record<string, unknown>;
    for (const key of Object.keys(target)) delete target[key];
    Object.assign(target, next);
  }
}

function applyOperationStrict(
  state: TableDatabase,
  operation: TableMutationOperation,
  context: SqlReplayContext,
  sqlApplier: SqlReplayApplier | undefined,
): TableDatabase {
  switch (operation?.kind) {
    case 'data_replace': {
      if (!isRecord(operation.data)) throw new Error('[回放] data_replace.data 非法');
      return deepClone(operation.data) as TableDatabase;
    }
    case 'sheet_replace': {
      if (typeof operation.sheetKey !== 'string' || !operation.sheetKey.startsWith('sheet_') || !isRecord(operation.sheet)) {
        throw new Error('[回放] sheet_replace 缺少有效的 sheetKey 或 sheet');
      }
      state[operation.sheetKey] = deepClone(operation.sheet) as TableSheet;
      return state;
    }
    case 'row_upsert':
      applyRowUpsertStrict(state, operation);
      return state;
    case 'row_delete':
      applyRowDelete(state, operation);
      return state;
    case 'meta_update':
      applyMetaUpdate(state, operation, false);
      return state;
    case 'sheet_schema_migrate':
      applySheetSchemaMigrate(state, operation);
      return state;
    case 'sql_batch':
    case 'sql_sheet_batch':
    case 'table_edit_dsl':
      applySqlOperation(state, operation, context, sqlApplier);
      return state;
    default:
      throw new Error(`[回放] 不支持的操作类型：${String((operation as { kind?: unknown })?.kind)}`);
  }
}

function applyOperationTolerant(
  state: TableDatabase,
  operation: TableMutationOperation,
  context: SqlReplayContext,
  sqlApplier: SqlReplayApplier | undefined,
): { state: TableDatabase; applied: boolean } {
  try {
    switch (operation?.kind) {
      case 'data_replace':
        if (!isRecord(operation.data)) throw new Error('data_replace.data invalid');
        return { state: deepClone(operation.data) as TableDatabase, applied: true };
      case 'sheet_replace':
        if (typeof operation.sheetKey !== 'string' || !operation.sheetKey.startsWith('sheet_') || !isRecord(operation.sheet)) {
          throw new Error('sheet_replace invalid');
        }
        state[operation.sheetKey] = deepClone(operation.sheet) as TableSheet;
        return { state, applied: true };
      case 'row_upsert':
        return { state, applied: applyRowUpsertTolerant(state, operation) };
      case 'row_delete':
        if (!isRecord(state[operation.sheetKey])) return { state, applied: false };
        applyRowDelete(state, operation);
        return { state, applied: true };
      case 'meta_update':
        if (!isRecord(state[operation.sheetKey])) return { state, applied: false };
        applyMetaUpdate(state, operation, true);
        return { state, applied: true };
      case 'sheet_schema_migrate':
        if (!isRecord(state[operation.sheetKey])) return { state, applied: false };
        applySheetSchemaMigrate(state, operation);
        return { state, applied: true };
      case 'sql_batch':
      case 'sql_sheet_batch':
      case 'table_edit_dsl':
        applySqlOperation(state, operation, context, sqlApplier);
        return { state, applied: true };
      default:
        return { state, applied: false };
    }
  } catch {
    return { state, applied: false };
  }
}

function replaceStateContents(target: TableDatabase, next: TableDatabase): void {
  const record = target as Record<string, unknown>;
  for (const key of Object.keys(record)) delete record[key];
  Object.assign(record, next);
}

function normalizeLogEntries(frame: TableStorageFrameV2): {
  entries: TableMutationLogEntryV2[];
  repaired: boolean;
  invalid: boolean;
} {
  const raw = frame.logEntries;
  if (raw === undefined || raw === null) return { entries: [], repaired: false, invalid: false };
  const list = Array.isArray(raw) ? raw : (isRecord(raw) ? [raw] : null);
  if (!list) return { entries: [], repaired: false, invalid: true };
  if (!list.every(isRecord)) return { entries: [], repaired: false, invalid: true };
  const entries = list as unknown as TableMutationLogEntryV2[];
  const canonicalOrder = entries.every((entry, index) => {
    const seq = Number(entry?.seq);
    return Number.isInteger(seq) && seq >= 0 && (index === 0 || seq > Number(entries[index - 1]?.seq));
  });
  if (canonicalOrder) return { entries, repaired: false, invalid: false };
  return {
    entries: entries.map((entry, index) => ({ ...entry, seq: index })),
    repaired: true,
    invalid: false,
  };
}

interface ValidatedSheetCheckpoint {
  sheetKey: string;
  checkpoint: TableSheetCheckpointV2;
  timeline?: TableSheetCheckpointV2['timeline'];
}

function readSheetCheckpoints(
  frame: TableStorageFrameV2,
  messageIndex: number,
  repairs: ReplayRepair[],
): ValidatedSheetCheckpoint[] {
  const raw = frame.perSheetCheckpoints;
  if (raw === undefined || raw === null) return [];
  if (!isRecord(raw)) {
    repairs.push({ messageIndex, kind: 'damaged_frame', detail: 'perSheetCheckpoints is not an object' });
    return [];
  }
  const result: ValidatedSheetCheckpoint[] = [];
  const seen = new Set<string>();
  for (const [recordKey, value] of Object.entries(raw)) {
    if (!isRecord(value) || value.kind !== 'sheet_full' || !isRecord(value.data)) {
      repairs.push({ messageIndex, kind: 'damaged_frame', detail: `invalid sheet checkpoint: ${recordKey}` });
      continue;
    }
    const declaredKey = typeof value.sheetKey === 'string' ? value.sheetKey : '';
    const sheetKey = recordKey.startsWith('sheet_') ? recordKey : (declaredKey.startsWith('sheet_') ? declaredKey : '');
    if (!sheetKey) {
      repairs.push({ messageIndex, kind: 'damaged_frame', detail: `sheet checkpoint has no valid key: ${recordKey}` });
      continue;
    }
    if (seen.has(sheetKey)) {
      repairs.push({ messageIndex, kind: 'damaged_frame', sheetKey, detail: `duplicate sheet checkpoint key: ${sheetKey}` });
      continue;
    }
    seen.add(sheetKey);
    const checkpoint = value as unknown as TableSheetCheckpointV2;
    let timeline = checkpoint.timeline;
    if (timeline !== undefined) {
      const kind = timeline?.kind;
      const validKind = kind === 'sheet_introduction' || kind === 'sheet_rebase'
        || kind === 'sheet_reveal' || kind === 'sheet_hide';
      if (!validKind || !Number.isInteger(timeline?.afterSeq) || Number(timeline?.afterSeq) < 0) {
        repairs.push({
          messageIndex,
          kind: 'damaged_frame',
          sheetKey,
          detail: 'invalid sheet checkpoint timeline; treated as untimed',
        });
        timeline = undefined;
      }
    }
    result.push({ sheetKey, checkpoint, timeline });
  }
  return result.sort((left, right) => left.sheetKey.localeCompare(right.sheetKey));
}

function applySheetCheckpointEntry(
  state: TableDatabase,
  entry: ValidatedSheetCheckpoint,
): void {
  if (entry.timeline?.kind === 'sheet_hide') {
    delete (state as Record<string, unknown>)[entry.sheetKey];
    return;
  }
  state[entry.sheetKey] = deepClone(entry.checkpoint.data) as TableSheet;
}

function recordSheetCheckpointSchedule(
  summary: Record<string, TableCheckpointScheduleSummary>,
  entry: ValidatedSheetCheckpoint,
  aiFloor: number,
): void {
  if (entry.timeline?.kind === 'sheet_hide') return;
  const checkpoint = entry.checkpoint;
  if (isRecord(checkpoint.scheduleSummary)) {
    const state = summary[entry.sheetKey] ?? (summary[entry.sheetKey] = {});
    const filled = checkpoint.scheduleSummary.lastFilledAiFloor;
    const changed = checkpoint.scheduleSummary.lastChangedAiFloor;
    if (Number.isFinite(filled)) {
      state.lastFilledAiFloor = Math.max(state.lastFilledAiFloor ?? 0, Number(filled));
    }
    if (Number.isFinite(changed)) {
      state.lastChangedAiFloor = Math.max(state.lastChangedAiFloor ?? 0, Number(changed));
    }
  }
  if (checkpoint.event) {
    recordScheduleEvent(
      summary,
      checkpoint.event as unknown as TableMutationLogEntryV2,
      aiFloor,
    );
  }
}

function readTransitionCutoff(transition: TransitionRef): { messageIndex: number; seq: number; operationIndex: number } {
  return transition.checkpoint.cutoff;
}

function isAfterTransitionCutoff(
  transition: TransitionRef,
  messageIndex: number,
  seq: number,
  operationIndex: number,
): boolean {
  const cutoff = readTransitionCutoff(transition);
  if (messageIndex > cutoff.messageIndex) return true;
  if (messageIndex < cutoff.messageIndex) return false;
  if (seq > cutoff.seq) return true;
  if (seq < cutoff.seq) return false;
  return operationIndex > cutoff.operationIndex;
}

function findReplacementAnchor(v2Frames: readonly V2FrameRef[]): ReplacementAnchor | null {
  let anchor: ReplacementAnchor | null = null;
  for (const ref of v2Frames) {
    if (!ref.frame) continue;
    const { entries } = normalizeLogEntries(ref.frame);
    entries.forEach((entry, entryIndex) => {
      const seq = Number.isInteger(Number(entry.seq)) ? Number(entry.seq) : entryIndex;
      const operations = Array.isArray(entry.operations) && entry.operations.length > 0
        ? entry.operations
        : Array.isArray(entry.patches) ? entry.patches : [];
      operations.forEach((operation, operationIndex) => {
        if (!isRecord(operation) || operation.kind !== 'data_replace') return;
        if (!isRecord(operation.data)) return;
        const hasSheet = Object.keys(operation.data).some(key => key.startsWith('sheet_'));
        if (!hasSheet) return;
        anchor = {
          messageIndex: ref.messageIndex,
          seq,
          operationIndex,
          data: deepClone(operation.data) as TableDatabase,
        };
      });
    });
  }
  return anchor;
}

function buildHeaderOnlyTemplateDatabase(templateDb: TableDatabase | null | undefined): TableDatabase | null {
  if (!templateDb || !isRecord(templateDb)) return null;
  const result: TableDatabase = { mate: cloneMate(templateDb.mate) };
  let sheetCount = 0;
  for (const [sheetKey, value] of Object.entries(templateDb)) {
    if (!sheetKey.startsWith('sheet_') || !isRecord(value)) continue;
    const clone = deepClone(value) as unknown as TableSheet;
    const header = Array.isArray(clone.content) && Array.isArray(clone.content[0]) && clone.content[0].length > 0
      ? clone.content[0]
      : [ROW_ID_COLUMN];
    clone.content = [deepClone(header) as TableRow];
    delete clone.seedRows;
    result[sheetKey] = clone;
    sheetCount += 1;
  }
  return sheetCount > 0 ? result : null;
}

function recordScheduleEvent(
  summary: Record<string, TableCheckpointScheduleSummary>,
  event: Pick<TableMutationLogEntryV2, 'filledSheetKeys' | 'changedSheetKeys' | 'groupKeys'> | undefined,
  aiFloor: number,
  restoreDeclaration?: unknown,
): void {
  if (!event || !isRecord(event)) return;
  const filledKeys = [...new Set([...readStringArray(event.filledSheetKeys), ...readStringArray(event.groupKeys)])];
  const declared = Number(restoreDeclaration);
  const effectiveFilledFloor = Number.isInteger(declared) && declared > 0 ? Math.min(declared, aiFloor) : aiFloor;
  for (const sheetKey of filledKeys) {
    if (!sheetKey.startsWith('sheet_')) continue;
    const state = summary[sheetKey] ?? (summary[sheetKey] = {});
    const previous = state.lastFilledAiFloor;
    state.lastFilledAiFloor = previous === undefined ? effectiveFilledFloor : Math.max(previous, effectiveFilledFloor);
  }
  for (const sheetKey of readStringArray(event.changedSheetKeys)) {
    if (!sheetKey.startsWith('sheet_')) continue;
    const state = summary[sheetKey] ?? (summary[sheetKey] = {});
    state.lastChangedAiFloor = aiFloor;
  }
}

function seedScheduleSummaryFromCheckpoint(
  summary: Record<string, TableCheckpointScheduleSummary>,
  checkpoint: {
    scheduleSummary?: Record<string, TableCheckpointScheduleSummary>;
    event?: { filledSheetKeys?: string[]; changedSheetKeys?: string[]; groupKeys?: string[] };
    restoreUpToAiFloor?: number;
  } | null | undefined,
  aiFloor: number,
): void {
  if (!checkpoint) return;
  if (isRecord(checkpoint.scheduleSummary)) {
    for (const [sheetKey, state] of Object.entries(checkpoint.scheduleSummary)) {
      if (!sheetKey.startsWith('sheet_') || !isRecord(state)) continue;
      summary[sheetKey] = {
        ...(summary[sheetKey] ?? {}),
        ...(Number.isFinite(state.lastFilledAiFloor) ? { lastFilledAiFloor: Number(state.lastFilledAiFloor) } : {}),
        ...(Number.isFinite(state.lastChangedAiFloor) ? { lastChangedAiFloor: Number(state.lastChangedAiFloor) } : {}),
      };
    }
  }
  recordScheduleEvent(summary, checkpoint.event as TableMutationLogEntryV2 | undefined, aiFloor, checkpoint.restoreUpToAiFloor);
}

function createEmptyResult(targetMessageIndex: number, targetAiFloor: number, repairs: ReplayRepair[]): ReplayResult {
  return {
    data: null,
    baseKind: 'empty',
    targetMessageIndex,
    targetAiFloor,
    baseMessageIndex: null,
    framesProcessed: 0,
    entriesProcessed: 0,
    repairs,
    scheduleSummary: {},
  };
}

function replayV2Frames(
  state: TableDatabase,
  v2Frames: readonly V2FrameRef[],
  startMessageIndex: number,
  options: {
    transition?: TransitionRef | null;
    replacementAnchor?: ReplacementAnchor | null;
    repairs: ReplayRepair[];
    scheduleSummary: Record<string, TableCheckpointScheduleSummary>;
    sqlApplier?: SqlReplayApplier;
  },
): { framesProcessed: number; entriesProcessed: number } {
  let framesProcessed = 0;
  let entriesProcessed = 0;
  const { transition, replacementAnchor, repairs, scheduleSummary } = options;

  for (const ref of v2Frames) {
    if (ref.messageIndex < startMessageIndex) continue;
    framesProcessed += 1;
    const frame = ref.frame;
    if (!frame) continue;
    const isAnchorFrame = replacementAnchor?.messageIndex === ref.messageIndex;
    const isTransitionFrame = !!transition && transition.checkpoint.cutoff.messageIndex === ref.messageIndex;
    const frameSnapshot = deepClone(state);
    try {
      const checkpoints = readSheetCheckpoints(frame, ref.messageIndex, repairs);
      const untimed = checkpoints.filter(item => item.timeline === undefined);
      const timed = checkpoints.filter(item => item.timeline !== undefined);
      const applySheetCheckpoint = (item: ValidatedSheetCheckpoint): void => {
        applySheetCheckpointEntry(state, item);
        recordSheetCheckpointSchedule(scheduleSummary, item, ref.aiFloor);
      };

      if (!isAnchorFrame && !isTransitionFrame) {
        for (const item of untimed) applySheetCheckpoint(item);
      } else if (isTransitionFrame && transition) {
        // Transition root already reflects the frame state at cutoff; untimed
        // checkpoints carry no ordering marker proving they happened after it.
      }

      const pendingTimed = timed.filter((item) => {
        if (isAnchorFrame && replacementAnchor) return item.timeline!.afterSeq > replacementAnchor.seq;
        if (isTransitionFrame && transition) return item.timeline!.afterSeq > readTransitionCutoff(transition).seq;
        return true;
      }).sort((left, right) => {
        const diff = left.timeline!.afterSeq - right.timeline!.afterSeq;
        return diff !== 0 ? diff : left.sheetKey.localeCompare(right.sheetKey);
      });
      const applyDueTimed = (nextSeq: number): void => {
        while (pendingTimed.length > 0 && pendingTimed[0].timeline!.afterSeq < nextSeq) {
          const item = pendingTimed.shift()!;
          applySheetCheckpoint(item);
        }
      };

      const { entries, repaired, invalid } = normalizeLogEntries(frame);
      if (invalid) {
        repairs.push({ messageIndex: ref.messageIndex, kind: 'damaged_frame', detail: 'logEntries is malformed' });
      }
      if (repaired) {
        repairs.push({ messageIndex: ref.messageIndex, kind: 'reordered_entries', detail: 'rebuilt ephemeral seq from physical order' });
      }

      for (const entry of entries) {
        const entrySeq = Number.isInteger(Number(entry?.seq)) ? Number(entry.seq) : 0;
        applyDueTimed(entrySeq);

        if (isAnchorFrame && replacementAnchor) {
          if (entrySeq < replacementAnchor.seq) continue;
        }
        if (isTransitionFrame && transition) {
          const cutoff = readTransitionCutoff(transition);
          if (entrySeq < cutoff.seq) continue;
        }

        const operations: TableMutationOperation[] = Array.isArray(entry?.operations) && entry.operations.length > 0
          ? entry.operations
          : (Array.isArray(entry?.patches) ? entry.patches : []);
        entriesProcessed += 1;

        operations.forEach((operation, operationIndex) => {
          if (isAnchorFrame && replacementAnchor
            && entrySeq === replacementAnchor.seq && operationIndex <= replacementAnchor.operationIndex) {
            return;
          }
          if (isTransitionFrame && transition
            && !isAfterTransitionCutoff(transition, ref.messageIndex, entrySeq, operationIndex)) {
            return;
          }
          const context: SqlReplayContext = {
            messageIndex: ref.messageIndex,
            aiFloor: ref.aiFloor,
            seq: entrySeq,
            entry,
          };
          try {
            const nextState = applyOperationStrict(state, operation, context, options.sqlApplier);
            if (nextState !== state) replaceStateContents(state, nextState);
          } catch (error) {
            const detail = error instanceof Error ? error.message : String(error);
            const operationRecord = (operation ?? {}) as unknown as Record<string, unknown>;
            const operationSheetKey = typeof operationRecord.sheetKey === 'string' ? operationRecord.sheetKey : undefined;
            repairs.push({
              messageIndex: ref.messageIndex,
              seq: entrySeq,
              operationIndex,
              sheetKey: operationSheetKey,
              kind: 'skipped_operation',
              detail,
            });
            try {
              const tolerant = applyOperationTolerant(state, operation, context, options.sqlApplier);
              if (tolerant.state !== state) replaceStateContents(state, tolerant.state);
              if (tolerant.applied) {
                repairs.push({
                  messageIndex: ref.messageIndex,
                  seq: entrySeq,
                  operationIndex,
                  sheetKey: operationSheetKey,
                  kind: 'tolerant_operation',
                  detail: `applied with tolerant semantics after: ${detail}`,
                });
              }
            } catch {
              // Operation could not be salvaged; keep the pre-operation state.
            }
          }
        });

        const entryFloorValue = Number(entry?.aiFloor);
        const entryAiFloor = Number.isFinite(entryFloorValue) && entryFloorValue > 0 ? entryFloorValue : ref.aiFloor;
        recordScheduleEvent(scheduleSummary, entry, entryAiFloor, entry?.restoreUpToAiFloor);
      }
      applyDueTimed(Number.POSITIVE_INFINITY);
    } catch (error) {
      // Damaged frame fallback: discard partial mutations from this frame.
      replaceStateContents(state, frameSnapshot);
      repairs.push({
        messageIndex: ref.messageIndex,
        kind: 'damaged_frame',
        detail: `frame discarded: ${error instanceof Error ? error.message : String(error)}`,
      });
    }
  }
  return { framesProcessed, entriesProcessed };
}

function findLatestCheckpointRef(v2Frames: readonly V2FrameRef[]): {
  ref: V2FrameRef;
  checkpoint: NonNullable<TableStorageFrameV2['checkpoint']>;
} | null {
  let found: { ref: V2FrameRef; checkpoint: NonNullable<TableStorageFrameV2['checkpoint']> } | null = null;
  for (const ref of v2Frames) {
    const checkpoint = ref.frame?.checkpoint;
    if (!checkpoint || checkpoint.kind !== 'full') continue;
    if (!isRecord(checkpoint.data)) continue;
    found = { ref, checkpoint };
  }
  return found;
}

function findLatestTransition(transitions: readonly TransitionRef[]): TransitionRef | null {
  let best: TransitionRef | null = null;
  for (const transition of transitions) {
    if (!best) {
      best = transition;
      continue;
    }
    const currentCutoff = transition.checkpoint.cutoff.messageIndex;
    const bestCutoff = best.checkpoint.cutoff.messageIndex;
    if (currentCutoff > bestCutoff || (currentCutoff === bestCutoff && transition.messageIndex >= best.messageIndex)) {
      best = transition;
    }
  }
  return best;
}

/** Deterministic replay of chat table frames up to an inclusive message index. */
export function replayFramesToFloorDetailed(
  messages: readonly MessageLike[] | null | undefined,
  isolationKey: string,
  targetFloorIndex: number,
  templateDb?: TableDatabase | null,
  options: ReplayOptions = {},
): ReplayResult {
  const chat = Array.isArray(messages) ? messages : [];
  const repairs: ReplayRepair[] = [];
  const limit = Number.isFinite(targetFloorIndex)
    ? Math.min(chat.length - 1, Math.floor(Number(targetFloorIndex)))
    : chat.length - 1;
  if (limit < 0) return createEmptyResult(limit, 0, repairs);
  const aiFloorByIndex = buildAiFloorByIndex(chat);
  const targetAiFloor = aiFloorByIndex[limit] ?? 0;

  const refs = collectMessageRefs(chat, isolationKey, limit, repairs);
  const checkpointRef = findLatestCheckpointRef(refs.v2Frames);
  const transition = findLatestTransition(refs.transitions);
  const useTransition = !!transition && (!checkpointRef || checkpointRef.ref.messageIndex <= transition.checkpoint.cutoff.messageIndex);
  const replacementAnchor = !checkpointRef && !useTransition ? findReplacementAnchor(refs.v2Frames) : null;

  if (useTransition && transition) {
    const state = deepClone(transition.checkpoint.data) as TableDatabase;
    if (!isRecord(state.mate)) state.mate = cloneMate(templateDb?.mate);
    const scheduleSummary: Record<string, TableCheckpointScheduleSummary> = {};
    seedScheduleSummaryFromCheckpoint(scheduleSummary, transition.checkpoint, transition.aiFloor);
    const counts = replayV2Frames(state, refs.v2Frames, transition.checkpoint.cutoff.messageIndex, {
      transition,
      repairs,
      scheduleSummary,
      sqlApplier: options.sqlApplier,
    });
    return {
      data: state,
      baseKind: transition.kind === 'compat' ? 'compat_transition_checkpoint' : 'spv79_transition_checkpoint',
      targetMessageIndex: limit,
      targetAiFloor,
      baseMessageIndex: transition.messageIndex,
      framesProcessed: counts.framesProcessed,
      entriesProcessed: counts.entriesProcessed,
      repairs,
      scheduleSummary,
    };
  }

  if (checkpointRef) {
    const state = deepClone(checkpointRef.checkpoint.data) as TableDatabase;
    if (!isRecord(state.mate)) state.mate = cloneMate(templateDb?.mate);
    const scheduleSummary: Record<string, TableCheckpointScheduleSummary> = {};
    seedScheduleSummaryFromCheckpoint(scheduleSummary, checkpointRef.checkpoint, checkpointRef.ref.aiFloor);
    const counts = replayV2Frames(state, refs.v2Frames, checkpointRef.ref.messageIndex, {
      repairs,
      scheduleSummary,
      sqlApplier: options.sqlApplier,
    });
    return {
      data: state,
      baseKind: 'full_checkpoint',
      targetMessageIndex: limit,
      targetAiFloor,
      baseMessageIndex: checkpointRef.ref.messageIndex,
      framesProcessed: counts.framesProcessed,
      entriesProcessed: counts.entriesProcessed,
      repairs,
      scheduleSummary,
    };
  }

  if (replacementAnchor) {
    const state = deepClone(replacementAnchor.data) as TableDatabase;
    if (!isRecord(state.mate)) state.mate = cloneMate(templateDb?.mate);
    const scheduleSummary: Record<string, TableCheckpointScheduleSummary> = {};
    const counts = replayV2Frames(state, refs.v2Frames, replacementAnchor.messageIndex, {
      replacementAnchor,
      repairs,
      scheduleSummary,
      sqlApplier: options.sqlApplier,
    });
    return {
      data: state,
      baseKind: 'replacement_anchor',
      targetMessageIndex: limit,
      targetAiFloor,
      baseMessageIndex: replacementAnchor.messageIndex,
      framesProcessed: counts.framesProcessed,
      entriesProcessed: counts.entriesProcessed,
      repairs,
      scheduleSummary,
    };
  }

  const v1Sheets = reconstructV1State(refs.v1Snapshots, refs.v1Deltas, repairs);
  const hasV1 = Object.keys(v1Sheets).length > 0;

  if (refs.v2Frames.length > 0) {
    let state: TableDatabase;
    let baseKind: ReplayBaseKind;
    let baseMessageIndex: number | null = null;
    if (hasV1) {
      state = { mate: cloneMate(templateDb?.mate), ...deepClone(v1Sheets) } as TableDatabase;
      baseKind = 'v1_snapshot';
    } else {
      const baseline = buildHeaderOnlyTemplateDatabase(templateDb);
      if (baseline) {
        state = baseline;
        baseKind = 'temporary_template_baseline';
      } else {
        state = { mate: cloneMate(templateDb?.mate) };
        baseKind = 'empty';
      }
    }
    const scheduleSummary: Record<string, TableCheckpointScheduleSummary> = {};
    const firstFrameIndex = refs.v2Frames[0].messageIndex;
    const counts = replayV2Frames(state, refs.v2Frames, firstFrameIndex, {
      repairs,
      scheduleSummary,
      sqlApplier: options.sqlApplier,
    });
    return {
      data: state,
      baseKind,
      targetMessageIndex: limit,
      targetAiFloor,
      baseMessageIndex,
      framesProcessed: counts.framesProcessed,
      entriesProcessed: counts.entriesProcessed,
      repairs,
      scheduleSummary,
    };
  }

  if (!hasV1) return createEmptyResult(limit, targetAiFloor, repairs);

  const state = { mate: cloneMate(templateDb?.mate), ...deepClone(v1Sheets) } as TableDatabase;
  const scheduleSummary: Record<string, TableCheckpointScheduleSummary> = {};
  for (const snapshot of refs.v1Snapshots) {
    for (const sheetKey of new Set([...snapshot.updateGroupKeys, ...snapshot.modifiedKeys])) {
      if (!sheetKey.startsWith('sheet_')) continue;
      const entry = scheduleSummary[sheetKey] ?? (scheduleSummary[sheetKey] = {});
      entry.lastChangedAiFloor = Math.max(entry.lastChangedAiFloor ?? 0, snapshot.aiFloor);
      if (snapshot.updateGroupKeys.length === 0 || snapshot.updateGroupKeys.includes(sheetKey)) {
        entry.lastFilledAiFloor = Math.max(entry.lastFilledAiFloor ?? 0, snapshot.aiFloor);
      }
    }
  }
  return {
    data: state,
    baseKind: 'v1_snapshot',
    targetMessageIndex: limit,
    targetAiFloor,
    baseMessageIndex: refs.v1Snapshots[refs.v1Snapshots.length - 1]?.messageIndex ?? null,
    framesProcessed: 0,
    entriesProcessed: 0,
    repairs,
    scheduleSummary,
  };
}

/** Replays table state up to an inclusive message index; returns null when no data exists. */
export function replayFramesToFloor(
  messages: readonly MessageLike[] | null | undefined,
  isolationKey: string,
  targetFloorIndex: number,
  templateDb?: TableDatabase | null,
  options: ReplayOptions = {},
): TableDatabase | null {
  const result = replayFramesToFloorDetailed(messages, isolationKey, targetFloorIndex, templateDb, options);
  if (!result.data) return null;
  const hasSheet = Object.keys(result.data).some(key => key.startsWith('sheet_'));
  return hasSheet ? result.data : null;
}

export function operationTouchesSheet(operation: unknown, sheetKey: string): boolean {
  if (!isRecord(operation)) return false;
  if (operation.kind === 'sheet_replace' || operation.kind === 'sheet_schema_migrate'
    || operation.kind === 'row_upsert' || operation.kind === 'row_delete' || operation.kind === 'meta_update') {
    return operation.sheetKey === sheetKey;
  }
  if (operation.kind === 'data_replace') {
    return isRecord(operation.data) && hasOwn(operation.data, sheetKey);
  }
  if (operation.kind === 'sql_sheet_batch') return operation.sheetKey === sheetKey;
  return operation.kind === 'sql_batch' || operation.kind === 'table_edit_dsl';
}

export function writeSetTouchesSheet(writeSet: TableWriteSet | undefined, sheetKey: string): boolean {
  if (!Array.isArray(writeSet)) return false;
  return writeSet.some((unit) => {
    if (!isRecord(unit)) return false;
    if (unit.kind === 'all') return true;
    return unit.sheetKey === sheetKey;
  });
}

export function entryTouchesSheet(entry: TableMutationLogEntryV2 | null | undefined, sheetKey: string): boolean {
  if (!entry || !isRecord(entry)) return false;
  if (readStringArray(entry.changedSheetKeys).includes(sheetKey)
    || readStringArray(entry.filledSheetKeys).includes(sheetKey)
    || readStringArray(entry.groupKeys).includes(sheetKey)
    || writeSetTouchesSheet(entry.writeSet, sheetKey)) {
    return true;
  }
  const operations = Array.isArray(entry.operations) && entry.operations.length > 0
    ? entry.operations
    : (Array.isArray(entry.patches) ? entry.patches : []);
  return operations.some(operation => operationTouchesSheet(operation, sheetKey));
}
