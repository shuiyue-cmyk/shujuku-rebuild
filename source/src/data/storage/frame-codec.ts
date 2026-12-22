/**
 * Lossless codec for per-message `TavernDB_ACU_IsolatedData` slots and V2 frame deltas.
 *
 * Compatibility contracts:
 * - `TavernDB_ACU_IsolatedData` may be stored as an object or a legacy JSON string.
 * - Legacy flat message fields stay readable only while their `TavernDB_ACU_Identity` matches.
 * - V2 deltas prefer compact `row_upsert` / `row_delete` operations and fall back to
 *   `sheet_replace` / `data_replace` / full checkpoints when structure or metadata changes.
 */

import {
  ISOLATED_DATA_KEY,
  LEGACY_DATA_KEY,
  LEGACY_IDENTITY_KEY,
  LEGACY_INDEPENDENT_DATA_KEY,
  LEGACY_MODIFIED_KEYS_KEY,
  LEGACY_SUMMARY_DATA_KEY,
  LEGACY_UPDATE_GROUP_KEYS_KEY,
} from '../../core/constants';
import type { ChatMessage } from '../../core/types/host';
import type { IsolationContainer, IsolationTagData } from '../../core/types/storage';
import type {
  TableCheckpointReason,
  TableDataReplaceOperation,
  TableDatabase,
  TableHistoryFrameV2Delta,
  TableMetaPatch,
  TableMutationLogEntryV2,
  TableMutationOperation,
  TableMutationSource,
  TableRow,
  TableSheet,
  TableSheetReplaceOperation,
  TableStorageFrameV2,
} from '../../core/types/table';
import { deepClone, safeJsonParse } from '../../core/utils/json';

type MessageRecord = Record<string, unknown>;

const CORRUPT_CONTAINER_ERROR = '存档容器无法解析，已保留原始数据，本次写入已放弃。';
const DEFAULT_MAX_ROW_PATCHES_PER_SHEET = 8;

const containerParseCache = new WeakMap<object, { raw: unknown; parsed: IsolationContainer | null }>();

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasOwn(record: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

function asMessageRecord(msg: unknown): MessageRecord | null {
  return isRecord(msg) ? msg : null;
}

function hasAnySheetKey(value: unknown): boolean {
  return isRecord(value) && Object.keys(value).some((key) => key.startsWith('sheet_'));
}

function hasSheetKeyInArray(value: unknown): boolean {
  return Array.isArray(value) && value.some((item) => typeof item === 'string' && item.startsWith('sheet_'));
}

function readStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

/** Parses the raw container field. Corrupt strings return null without modifying the message. */
export function readIsolationContainer(
  msg: ChatMessage | MessageRecord | null | undefined,
): IsolationContainer | null {
  const record = asMessageRecord(msg);
  if (!record) return null;
  const raw = record[ISOLATED_DATA_KEY];
  if (raw === undefined || raw === null) return null;
  if (typeof raw === 'string') {
    const cached = containerParseCache.get(record);
    if (cached && cached.raw === raw) return cached.parsed;
    const parsed = safeJsonParse<unknown>(raw, null);
    const result = isRecord(parsed) ? (parsed as IsolationContainer) : null;
    containerParseCache.set(record, { raw, parsed: result });
    return result;
  }
  return isRecord(raw) ? (raw as IsolationContainer) : null;
}

function legacyMessageMatchesIsolation(record: MessageRecord, isolationKey: string): boolean {
  const identity = record[LEGACY_IDENTITY_KEY];
  if (isolationKey === '') return !identity;
  return identity === isolationKey;
}

function hasLegacyFlatTableEvidence(record: MessageRecord): boolean {
  return hasAnySheetKey(record[LEGACY_INDEPENDENT_DATA_KEY])
    || hasAnySheetKey(record[LEGACY_DATA_KEY])
    || hasAnySheetKey(record[LEGACY_SUMMARY_DATA_KEY])
    || hasSheetKeyInArray(record[LEGACY_MODIFIED_KEYS_KEY])
    || hasSheetKeyInArray(record[LEGACY_UPDATE_GROUP_KEYS_KEY]);
}

function collectLegacySheets(record: MessageRecord): Record<string, TableSheet> {
  const sheets: Record<string, TableSheet> = {};
  const collect = (value: unknown): void => {
    if (!isRecord(value)) return;
    for (const [key, sheet] of Object.entries(value)) {
      if (!key.startsWith('sheet_') || hasOwn(sheets, key)) continue;
      sheets[key] = deepClone(sheet) as TableSheet;
    }
  };
  collect(record[LEGACY_INDEPENDENT_DATA_KEY]);
  collect(record[LEGACY_DATA_KEY]);
  collect(record[LEGACY_SUMMARY_DATA_KEY]);
  return sheets;
}

function buildLegacyFlatSlot(record: MessageRecord): IsolationTagData {
  return {
    independentData: collectLegacySheets(record),
    modifiedKeys: readStringArray(record[LEGACY_MODIFIED_KEYS_KEY]),
    updateGroupKeys: readStringArray(record[LEGACY_UPDATE_GROUP_KEYS_KEY]),
    _acu_storage_mode: 'legacy',
  };
}

/**
 * Reads one isolation slot, falling back to matching legacy flat fields on the message.
 * Returns the live slot object for object containers; callers must clone before mutating.
 */
export function readIsolatedSlot(
  msg: ChatMessage | MessageRecord | null | undefined,
  isolationKey: string,
): IsolationTagData | null {
  const record = asMessageRecord(msg);
  if (!record || typeof isolationKey !== 'string') return null;

  const container = readIsolationContainer(record);
  if (container && hasOwn(container, isolationKey) && isRecord(container[isolationKey])) {
    return container[isolationKey];
  }

  if (!legacyMessageMatchesIsolation(record, isolationKey) || !hasLegacyFlatTableEvidence(record)) return null;
  return buildLegacyFlatSlot(record);
}

/**
 * Writes or removes one isolation slot while preserving all other slots.
 * String containers are parsed, copied, and replaced with an object; an unparsable non-empty
 * string aborts the write and keeps the original field untouched.
 * @returns whether the message field changed.
 */
export function writeIsolatedSlot(
  msg: ChatMessage | MessageRecord | null | undefined,
  isolationKey: string,
  slotData: IsolationTagData | null | undefined,
): boolean {
  const record = asMessageRecord(msg);
  if (!record || typeof isolationKey !== 'string') return false;

  const raw = record[ISOLATED_DATA_KEY];
  let container: IsolationContainer;
  let wasString = false;
  if (typeof raw === 'string') {
    wasString = true;
    if (raw.trim()) {
      const parsed = safeJsonParse<unknown>(raw, null);
      if (!isRecord(parsed)) throw new Error(CORRUPT_CONTAINER_ERROR);
      container = parsed as IsolationContainer;
    } else {
      container = {};
    }
  } else if (raw === undefined || raw === null) {
    container = {};
  } else if (isRecord(raw)) {
    container = raw as IsolationContainer;
  } else {
    // Legacy write contract: non-object payloads (arrays/numbers) are replaced by a fresh container.
    container = {};
  }

  const hadKey = hasOwn(container, isolationKey);
  if (slotData === null || slotData === undefined) {
    if (!hadKey) return false;
    const next: IsolationContainer = { ...container };
    delete next[isolationKey];
    if (Object.keys(next).length === 0) delete record[ISOLATED_DATA_KEY];
    else record[ISOLATED_DATA_KEY] = next;
    return true;
  }

  if (!wasString && hadKey && container[isolationKey] === slotData) return false;
  record[ISOLATED_DATA_KEY] = { ...container, [isolationKey]: slotData } as IsolationContainer;
  return true;
}

/** Lists isolation keys present on a message, including the matching legacy flat-key slot. */
export function listIsolationKeysOnMessage(
  msg: ChatMessage | MessageRecord | null | undefined,
): string[] {
  const record = asMessageRecord(msg);
  if (!record) return [];

  const keys: string[] = [];
  const seen = new Set<string>();
  const add = (key: string): void => {
    if (seen.has(key)) return;
    seen.add(key);
    keys.push(key);
  };

  const container = readIsolationContainer(record);
  if (container) {
    for (const [key, slot] of Object.entries(container)) {
      if (isRecord(slot)) add(key);
    }
  };

  const identity = record[LEGACY_IDENTITY_KEY];
  const identityIsValid = identity === undefined || identity === null || typeof identity === 'string';
  if (identityIsValid && hasLegacyFlatTableEvidence(record)) {
    const legacyKey = typeof identity === 'string' ? identity : '';
    if (legacyMessageMatchesIsolation(record, legacyKey)) add(legacyKey);
  }
  return keys;
}

/** Resolves the persisted V2 frame, honoring the read-side `frameV2` alias. */
export function readSlotStorageFrame(
  slot: IsolationTagData | null | undefined,
): TableStorageFrameV2 | null {
  if (!isRecord(slot)) return null;
  if (isRecord(slot.storageFrame)) return slot.storageFrame as unknown as TableStorageFrameV2;
  if (isRecord(slot.frameV2)) return slot.frameV2 as unknown as TableStorageFrameV2;
  return null;
}

/** Mirrors legacy V2 history-evidence detection, including damaged partial frames. */
export function hasV2FrameEvidence(frame: unknown): boolean {
  if (!isRecord(frame)) return false;
  if (frame.version === 2) return true;
  if (frame.checkpoint !== undefined) return true;
  if (frame.perSheetCheckpoints !== undefined) return true;
  if (Array.isArray(frame.logEntries)) return true;
  if (frame.manualRefillProgress !== undefined) return true;
  const headRevision = frame.headRevision;
  return headRevision !== undefined
    && headRevision !== null
    && (typeof headRevision !== 'string' || headRevision.length > 0);
}

function slotHasTableData(slot: IsolationTagData): boolean {
  if (hasAnySheetKey(slot.independentData)) return true;
  if (hasAnySheetKey(slot.incrementalData)) return true;
  if (hasV2FrameEvidence(readSlotStorageFrame(slot))) return true;
  if (slot._acu_storage_version === 2) return true;
  if (hasSheetKeyInArray(slot.modifiedKeys) || hasSheetKeyInArray(slot.updateGroupKeys)) return true;
  return false;
}

/**
 * Checks whether a message carries table data.
 * Passing `isolationKey` (including `''` for the default slot) restricts the check to that slot;
 * omitting it checks every slot on the message. Vector metadata alone is not table data.
 */
export function hasAnyTableData(
  msg: ChatMessage | MessageRecord | null | undefined,
  isolationKey?: string | null,
): boolean {
  const record = asMessageRecord(msg);
  if (!record) return false;
  if (isolationKey !== undefined && isolationKey !== null) {
    const slot = readIsolatedSlot(record, String(isolationKey));
    return !!slot && slotHasTableData(slot);
  }
  for (const key of listIsolationKeysOnMessage(record)) {
    const slot = readIsolatedSlot(record, key);
    if (slot && slotHasTableData(slot)) return true;
  }
  return false;
}

// ─── V2 delta frame codec ─────────────────────────────────────────────────

export interface FrameV2DeltaOptions {
  createdAt?: number;
  seq?: number;
  entryId?: string;
  source?: TableMutationSource;
  targetMessageIndex?: number;
  aiFloor?: number;
  filledSheetKeys?: string[];
  changedSheetKeys?: string[];
  groupKeys?: string[];
  requestId?: string;
  batchId?: string;
  baseRevision?: string | null;
  parentRevision?: string | null;
  /** Reason used when a full checkpoint is emitted instead of a delta (default `init`/`manual`). */
  checkpointReason?: TableCheckpointReason;
  /** Row-operation budget per sheet before falling back to `sheet_replace` (default 8). */
  maxRowPatchesPerSheet?: number;
  /** Forces a full checkpoint frame even when `prevDb` is provided. */
  forceCheckpoint?: boolean;
}

type FrameV2DeltaInput = TableStorageFrameV2 | TableHistoryFrameV2Delta | TableMutationLogEntryV2;

function valuesEqual(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (typeof left === 'number' && typeof right === 'number' && Number.isNaN(left) && Number.isNaN(right)) {
    return true;
  }
  if (left === null || right === null || typeof left !== 'object' || typeof right !== 'object') return false;
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
    for (let index = 0; index < left.length; index += 1) {
      if (!valuesEqual(left[index], right[index])) return false;
    }
    return true;
  }
  const leftRecord = left as Record<string, unknown>;
  const rightRecord = right as Record<string, unknown>;
  const leftKeys = Object.keys(leftRecord).filter((key) => leftRecord[key] !== undefined);
  const rightKeys = Object.keys(rightRecord).filter((key) => rightRecord[key] !== undefined);
  if (leftKeys.length !== rightKeys.length) return false;
  for (const key of leftKeys) {
    if (!hasOwn(rightRecord, key) || !valuesEqual(leftRecord[key], rightRecord[key])) return false;
  }
  return true;
}

interface CanonicalRowIndex {
  header: TableRow;
  rowsById: Map<string, TableRow>;
}

function indexCanonicalRows(sheet: TableSheet): CanonicalRowIndex | null {
  if (!isRecord(sheet)) return null;
  const content = (sheet as { content?: unknown }).content;
  if (!Array.isArray(content) || content.length === 0) return null;
  const header = content[0];
  if (!Array.isArray(header) || header[0] !== 'row_id') return null;

  const rowsById = new Map<string, TableRow>();
  for (let index = 1; index < content.length; index += 1) {
    const row = content[index];
    if (!Array.isArray(row) || row.length !== header.length) return null;
    const rowId = row[0];
    if (typeof rowId !== 'string' || !rowId || rowId.trim() !== rowId) return null;
    if (rowsById.has(rowId)) return null;
    rowsById.set(rowId, row as TableRow);
  }
  return { header: header as TableRow, rowsById };
}

const META_UPDATE_FIELDS = ['name', 'orderNo', 'updateConfig', 'exportConfig'] as const;

/** Returns null when metadata cannot be expressed through `meta_update` (falls back to `sheet_replace`). */
function buildMetaUpdatePatch(
  prevSheet: TableSheet,
  nextSheet: TableSheet,
): TableMetaPatch['meta'] | null {
  const prevRecord = prevSheet as unknown as Record<string, unknown>;
  const nextRecord = nextSheet as unknown as Record<string, unknown>;
  const patch: Record<string, unknown> = {};

  for (const field of META_UPDATE_FIELDS) {
    if (valuesEqual(prevRecord[field], nextRecord[field])) continue;
    if (nextRecord[field] === undefined) return null;
    patch[field] = deepClone(nextRecord[field]);
  }

  const prevSource = prevRecord.sourceData;
  const nextSource = nextRecord.sourceData;
  if (!valuesEqual(prevSource, nextSource)) {
    if (!isRecord(prevSource) || !isRecord(nextSource)) return null;
    if (!valuesEqual(prevSource.ddl, nextSource.ddl)) return null;
    const sourcePatch: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(nextSource)) {
      if (key === 'ddl' || hasOwn(prevSource, key) === false || !valuesEqual(prevSource[key], value)) {
        if (key !== 'ddl') sourcePatch[key] = deepClone(value);
      }
    }
    if (Object.keys(sourcePatch).length > 0) {
      patch.sourceData = sourcePatch;
    }
  }
  return patch as TableMetaPatch['meta'];
}

function isEmptyRowId(value: unknown): boolean {
  return value === null || value === undefined || String(value).trim() === '';
}

function requireSheetWithContent(state: Record<string, unknown>, sheetKey: string, kind: string): TableSheet {
  const sheet = state[sheetKey];
  if (!isRecord(sheet) || !Array.isArray((sheet as { content?: unknown }).content)) {
    throw new Error(`[帧编解码] ${kind} 目标表不存在或 content 非法：${sheetKey}`);
  }
  return sheet as unknown as TableSheet;
}

function applyRowUpsert(state: Record<string, unknown>, patch: TableMutationOperation & { kind: 'row_upsert' }): void {
  const sheet = requireSheetWithContent(state, patch.sheetKey, 'row_upsert');
  if (!Array.isArray(patch.cells)) {
    throw new Error(`[帧编解码] row_upsert cells 必须是数组：${patch.sheetKey}`);
  }
  const content = sheet.content as TableRow[];
  const header = content[0];
  const rowId = String(patch.rowId ?? '').trim();

  if (isEmptyRowId(patch.cells[0])) {
    // Legacy derived patch form: an empty row_id cell turns row_upsert into a delete of `rowId`.
    if (!rowId) throw new Error(`[帧编解码] legacy row_upsert 删除缺少 row_id：${patch.sheetKey}`);
    if (!Array.isArray(header) || header[0] !== 'row_id') {
      throw new Error(`[帧编解码] legacy row_upsert 删除要求 row_id 表头：${patch.sheetKey}`);
    }
    const matches: number[] = [];
    for (let index = 1; index < content.length; index += 1) {
      const row = content[index];
      if (Array.isArray(row) && String(row[0] ?? '').trim() === rowId) matches.push(index);
    }
    if (matches.length === 0) throw new Error(`[帧编解码] legacy row_upsert 删除目标不存在：${patch.sheetKey}`);
    if (matches.length > 1) throw new Error(`[帧编解码] legacy row_upsert 删除遇到重复 row_id：${patch.sheetKey}`);
    content.splice(matches[0], 1);
    return;
  }

  const cellsRowId = String(patch.cells[0] ?? '').trim();
  if (!rowId || rowId !== cellsRowId) {
    throw new Error(`[帧编解码] row_upsert 身份不一致：${patch.sheetKey}`);
  }
  if (!Array.isArray(header) || header[0] !== 'row_id') {
    throw new Error(`[帧编解码] row_upsert 要求 row_id 表头：${patch.sheetKey}`);
  }
  if (patch.cells.length !== header.length) {
    throw new Error(`[帧编解码] row_upsert 行宽不匹配：${patch.sheetKey}`);
  }
  const matches: number[] = [];
  for (let index = 1; index < content.length; index += 1) {
    const row = content[index];
    if (Array.isArray(row) && String(row[0] ?? '').trim() === rowId) matches.push(index);
  }
  if (matches.length > 1) throw new Error(`[帧编解码] row_upsert 遇到重复 row_id：${patch.sheetKey}`);
  const nextCells = deepClone(patch.cells) as TableRow;
  nextCells[0] = rowId;
  if (matches.length === 1) content[matches[0]] = nextCells;
  else content.push(nextCells);
}

function applyRowDelete(state: Record<string, unknown>, patch: TableMutationOperation & { kind: 'row_delete' }): void {
  const sheet = requireSheetWithContent(state, patch.sheetKey, 'row_delete');
  const targetRowId = String(patch.rowId ?? '').trim();
  sheet.content = (sheet.content as TableRow[]).filter((row, index) => {
    if (index === 0 || !Array.isArray(row)) return true;
    return String(row[0] ?? '').trim() !== targetRowId;
  });
}

function applyMetaUpdate(state: Record<string, unknown>, patch: TableMutationOperation & { kind: 'meta_update' }): void {
  const sheet = requireSheetWithContent(state, patch.sheetKey, 'meta_update');
  const meta = deepClone(patch.meta ?? {}) as TableMetaPatch['meta'] & { sourceData?: unknown };
  if (meta.name !== undefined) sheet.name = meta.name;
  if (meta.orderNo !== undefined) sheet.orderNo = meta.orderNo;
  if (meta.updateConfig !== undefined) sheet.updateConfig = meta.updateConfig;
  if (meta.exportConfig !== undefined) sheet.exportConfig = meta.exportConfig;
  if (meta.sourceData !== undefined) {
    if (!isRecord(meta.sourceData)) {
      throw new Error(`[帧编解码] meta_update sourceData 必须是对象：${patch.sheetKey}`);
    }
    if (hasOwn(meta.sourceData, 'ddl')) {
      throw new Error(`[帧编解码] meta_update 不允许修改 sourceData.ddl：${patch.sheetKey}`);
    }
    sheet.sourceData = {
      ...(isRecord(sheet.sourceData) ? sheet.sourceData : {}),
      ...(meta.sourceData as Record<string, unknown>),
    } as TableSheet['sourceData'];
  }
}

function applyOperationToState(
  state: Record<string, unknown>,
  operation: TableMutationOperation,
): Record<string, unknown> {
  switch (operation?.kind) {
    case 'data_replace': {
      const next = deepClone((operation as TableDataReplaceOperation).data);
      return isRecord(next) ? next : {};
    }
    case 'sheet_replace': {
      const replace = operation as TableSheetReplaceOperation;
      if (typeof replace.sheetKey !== 'string' || !isRecord(replace.sheet)) {
        throw new Error('[帧编解码] sheet_replace 缺少有效的 sheetKey 或 sheet。');
      }
      state[replace.sheetKey] = deepClone(replace.sheet);
      return state;
    }
    case 'row_upsert':
      applyRowUpsert(state, operation as TableMutationOperation & { kind: 'row_upsert' });
      return state;
    case 'row_delete':
      applyRowDelete(state, operation as TableMutationOperation & { kind: 'row_delete' });
      return state;
    case 'meta_update':
      applyMetaUpdate(state, operation as TableMutationOperation & { kind: 'meta_update' });
      return state;
    default:
      throw new Error(`[帧编解码] 不支持的操作类型：${String((operation as { kind?: unknown })?.kind)}`);
  }
}

function buildCompactSheetOperations(
  sheetKey: string,
  prevSheet: TableSheet,
  nextSheet: TableSheet,
  maxRowPatches: number,
): TableMutationOperation[] | null {
  if (prevSheet.uid !== nextSheet.uid) return null;
  const prevIndex = indexCanonicalRows(prevSheet);
  const nextIndex = indexCanonicalRows(nextSheet);
  if (!prevIndex || !nextIndex) return null;
  if (!valuesEqual(prevIndex.header, nextIndex.header)) return null;

  const rowOperations: TableMutationOperation[] = [];
  for (const row of nextSheet.content.slice(1)) {
    const rowId = row[0] as string;
    const prevRow = prevIndex.rowsById.get(rowId);
    if (!prevRow || !valuesEqual(prevRow, row)) {
      rowOperations.push({ kind: 'row_upsert', sheetKey, rowId, cells: deepClone(row) });
    }
  }
  for (const rowId of prevIndex.rowsById.keys()) {
    if (!nextIndex.rowsById.has(rowId)) rowOperations.push({ kind: 'row_delete', sheetKey, rowId });
  }
  if (rowOperations.length > maxRowPatches) return null;

  const meta = buildMetaUpdatePatch(prevSheet, nextSheet);
  if (meta === null) return null;

  const operations: TableMutationOperation[] = [];
  if (Object.keys(meta).length > 0) operations.push({ kind: 'meta_update', sheetKey, meta });
  operations.push(...rowOperations);
  if (operations.length === 0) return null;

  // Verify exact replay equivalence before accepting compact operations.
  const simulated = applyFrameV2Delta({ [sheetKey]: deepClone(prevSheet) } as unknown as TableDatabase, {
    version: 2,
    logEntries: [{
      seq: 0,
      entryId: 'simulation',
      createdAt: 0,
      source: 'system',
      targetMessageIndex: 0,
      aiFloor: 0,
      filledSheetKeys: [],
      changedSheetKeys: [],
      operations,
    }],
  });
  if (!valuesEqual(simulated[sheetKey], nextSheet)) return null;

  const replaceOperation: TableSheetReplaceOperation = {
    kind: 'sheet_replace',
    sheetKey,
    sheet: deepClone(nextSheet),
    reason: 'system',
  };
  if (JSON.stringify(operations).length >= JSON.stringify([replaceOperation]).length) return null;
  return operations;
}

function collectChangedSheetKeys(
  prevDb: Record<string, unknown>,
  nextDb: Record<string, unknown>,
): string[] {
  const changed: string[] = [];
  for (const key of Object.keys(nextDb)) {
    if (!key.startsWith('sheet_')) continue;
    if (!valuesEqual(prevDb[key], nextDb[key])) changed.push(key);
  }
  for (const key of Object.keys(prevDb)) {
    if (key.startsWith('sheet_') && !hasOwn(nextDb, key)) changed.push(key);
  }
  return changed;
}

function buildDeltaLogEntry(
  createdAt: number,
  operations: TableMutationOperation[],
  changedSheetKeys: string[],
  options: FrameV2DeltaOptions,
): TableMutationLogEntryV2 {
  const seq = options.seq ?? 1;
  return {
    seq,
    entryId: options.entryId ?? `frame-v2-delta-${seq}-${createdAt}`,
    createdAt,
    source: options.source ?? 'system',
    targetMessageIndex: options.targetMessageIndex ?? 0,
    aiFloor: options.aiFloor ?? 0,
    filledSheetKeys: options.filledSheetKeys ? [...options.filledSheetKeys] : [],
    changedSheetKeys: options.changedSheetKeys ? [...options.changedSheetKeys] : changedSheetKeys,
    operations,
    ...(options.groupKeys ? { groupKeys: [...options.groupKeys] } : {}),
    ...(options.requestId !== undefined ? { requestId: options.requestId } : {}),
    ...(options.batchId !== undefined ? { batchId: options.batchId } : {}),
    ...(options.baseRevision !== undefined ? { baseRevision: options.baseRevision } : {}),
    ...(options.parentRevision !== undefined ? { parentRevision: options.parentRevision } : {}),
  };
}

function buildFullCheckpointFrame(
  nextDb: TableDatabase,
  createdAt: number,
  reason: TableCheckpointReason,
): TableStorageFrameV2 {
  return {
    version: 2,
    checkpoint: {
      kind: 'full',
      createdAt,
      reason,
      data: deepClone(nextDb),
    },
    logEntries: [],
  };
}

/**
 * Encodes the transition `prevDb → nextDb` as a V2 frame.
 *
 * - Missing `prevDb` (or `forceCheckpoint`) emits a full checkpoint frame.
 * - Otherwise a single log entry carries minimal operations: unchanged sheets are omitted,
 *   canonical row edits use `row_upsert` / `row_delete`, and structural or metadata changes
 *   fall back to `sheet_replace`; removed sheets, `mate` changes, or non-sheet entries fall
 *   back to a single `data_replace`.
 */
export function encodeFrameV2Delta(
  prevDb: TableDatabase | null | undefined,
  nextDb: TableDatabase,
  options: FrameV2DeltaOptions = {},
): TableStorageFrameV2 {
  if (!isRecord(nextDb)) throw new Error('[帧编解码] nextDb 必须是对象。');
  const createdAt = options.createdAt ?? Date.now();
  const prev = isRecord(prevDb) ? (prevDb as Record<string, unknown>) : null;

  if (!prev || options.forceCheckpoint === true) {
    const reason = options.checkpointReason ?? (prev ? 'manual' : 'init');
    return buildFullCheckpointFrame(nextDb, createdAt, reason);
  }

  const next = nextDb as unknown as Record<string, unknown>;
  const changedSheetKeys = collectChangedSheetKeys(prev, next);
  if (changedSheetKeys.length === 0 && valuesEqual(prev, next)) {
    return { version: 2, logEntries: [] };
  }

  const useDataReplace = (() => {
    if (!valuesEqual(prev.mate, next.mate)) return true;
    for (const key of Object.keys(prev)) {
      if (key.startsWith('sheet_')) {
        if (!hasOwn(next, key)) return true;
        continue;
      }
      if (!hasOwn(next, key) || !valuesEqual(prev[key], next[key])) return true;
    }
    for (const key of Object.keys(next)) {
      if (!key.startsWith('sheet_') && !hasOwn(prev, key)) return true;
      if (key.startsWith('sheet_') && !hasOwn(prev, key) && !isRecord(next[key])) return true;
    }
    return false;
  })();

  if (useDataReplace) {
    const operation: TableDataReplaceOperation = {
      kind: 'data_replace',
      data: deepClone(nextDb),
      reason: 'checkpoint_fallback',
    };
    return {
      version: 2,
      logEntries: [buildDeltaLogEntry(createdAt, [operation], changedSheetKeys, options)],
    };
  }

  const maxRowPatches = Number.isInteger(options.maxRowPatchesPerSheet) && Number(options.maxRowPatchesPerSheet) >= 0
    ? Number(options.maxRowPatchesPerSheet)
    : DEFAULT_MAX_ROW_PATCHES_PER_SHEET;
  const operations: TableMutationOperation[] = [];

  for (const key of Object.keys(next)) {
    if (!key.startsWith('sheet_') || valuesEqual(prev[key], next[key])) continue;
    const prevSheet = prev[key];
    const nextSheet = next[key];
    if (!isRecord(nextSheet)) {
      const operation: TableDataReplaceOperation = {
        kind: 'data_replace',
        data: deepClone(nextDb),
        reason: 'checkpoint_fallback',
      };
      return {
        version: 2,
        logEntries: [buildDeltaLogEntry(createdAt, [operation], changedSheetKeys, options)],
      };
    }
    const compact = isRecord(prevSheet) && isTableSheetLike(prevSheet) && isTableSheetLike(nextSheet)
      ? buildCompactSheetOperations(key, prevSheet as unknown as TableSheet, nextSheet as unknown as TableSheet, maxRowPatches)
      : null;
    if (compact) {
      operations.push(...compact);
    } else {
      const replace: TableSheetReplaceOperation = {
        kind: 'sheet_replace',
        sheetKey: key,
        sheet: deepClone(nextSheet) as unknown as TableSheet,
        reason: 'system',
      };
      operations.push(replace);
    }
  }

  if (operations.length === 0) return { version: 2, logEntries: [] };
  return {
    version: 2,
    logEntries: [buildDeltaLogEntry(createdAt, operations, changedSheetKeys, options)],
  };
}

function isTableSheetLike(value: unknown): boolean {
  if (!isRecord(value)) return false;
  return typeof value.uid === 'string'
    && typeof value.name === 'string'
    && Array.isArray(value.content)
    && isRecord(value.sourceData)
    && isRecord(value.updateConfig)
    && isRecord(value.exportConfig)
    && typeof value.orderNo === 'number';
}

function resolveFrameFromInput(delta: FrameV2DeltaInput): {
  frame: Record<string, unknown> | null;
  entries: TableMutationLogEntryV2[];
} {
  if (!isRecord(delta)) throw new Error('[帧编解码] 增量帧为空或类型无效。');
  const input = delta as unknown as Record<string, unknown>;
  if (input.kind === 'delta_frame' && isRecord(input.frame)) {
    return { frame: input.frame, entries: [] };
  }
  if (Array.isArray(input.operations)) {
    return { frame: null, entries: [delta as TableMutationLogEntryV2] };
  }
  if (input.version === 2 || Array.isArray(input.logEntries) || isRecord(input.checkpoint) || isRecord(input.perSheetCheckpoints)) {
    // Frame logEntries are applied once from `frame.logEntries`; never duplicate them as direct entries.
    return { frame: input, entries: [] };
  }
  throw new Error('[帧编解码] 无法识别的增量帧结构。');
}

/**
 * Applies a V2 delta/checkpoint frame onto a base database without mutating `baseDb`.
 * A frame carrying `checkpoint` is authoritative and replaces `baseDb`; `perSheetCheckpoints`
 * are applied next, then log entries (or legacy patches) in ascending `seq` order.
 */
export function applyFrameV2Delta(
  baseDb: TableDatabase | null | undefined,
  delta: FrameV2DeltaInput | null | undefined,
): TableDatabase {
  const { frame, entries: directEntries } = resolveFrameFromInput(delta as FrameV2DeltaInput);

  let state: Record<string, unknown>;
  const checkpoint = frame && isRecord(frame.checkpoint) ? frame.checkpoint : null;
  if (checkpoint) {
    if (checkpoint.kind !== 'full') {
      throw new Error(`[帧编解码] 不支持的 checkpoint 类型：${String(checkpoint.kind)}`);
    }
    if (!isRecord(checkpoint.data)) throw new Error('[帧编解码] checkpoint.data 非法。');
    state = deepClone(checkpoint.data);
  } else if (isRecord(baseDb)) {
    state = deepClone(baseDb) as unknown as Record<string, unknown>;
  } else {
    throw new Error('[帧编解码] 缺少基底数据库与 full checkpoint，无法应用增量帧。');
  }

  if (frame && isRecord(frame.perSheetCheckpoints)) {
    for (const [sheetKey, sheetCheckpoint] of Object.entries(frame.perSheetCheckpoints)) {
      if (!sheetKey.startsWith('sheet_')) continue;
      if (!isRecord(sheetCheckpoint)) throw new Error(`[帧编解码] perSheetCheckpoints 条目非法：${sheetKey}`);
      if (!isRecord(sheetCheckpoint.data)) throw new Error(`[帧编解码] perSheetCheckpoints.data 非法：${sheetKey}`);
      state[sheetKey] = deepClone(sheetCheckpoint.data);
    }
  }

  const frameEntries = frame && Array.isArray(frame.logEntries)
    ? (frame.logEntries as TableMutationLogEntryV2[])
    : [];
  const ordered = [...directEntries, ...frameEntries]
    .map((entry, index) => ({ entry, index }))
    .sort((left, right) => {
      const leftSeq = Number(left.entry?.seq);
      const rightSeq = Number(right.entry?.seq);
      const safeLeft = Number.isFinite(leftSeq) ? leftSeq : left.index;
      const safeRight = Number.isFinite(rightSeq) ? rightSeq : right.index;
      return safeLeft - safeRight || left.index - right.index;
    })
    .map((item) => item.entry);

  for (const entry of ordered) {
    if (!isRecord(entry)) continue;
    const operations = Array.isArray(entry.operations) ? entry.operations : [];
    const patches = Array.isArray(entry.patches) ? entry.patches : [];
    const list = (operations.length > 0 ? operations : patches) as TableMutationOperation[];
    for (const operation of list) {
      state = applyOperationToState(state, operation);
    }
  }
  return state as unknown as TableDatabase;
}
