/**
 * infra/persistence/journal-store.ts — Canonical `udb_v3` sparse-snapshot +
 * minimal-delta journal attached directly to host chat messages.
 *
 * Guarantees floor-exact rollback on deletion, swipe/overwrite, and branch forks
 * while never mutating any legacy `TavernDB_ACU_*` fields.
 */

import { NOOP_LOGGER, SYSTEM_CLOCK } from '../../core/contracts';
import type { ChatMessageRecord, Clock, ISqliteEngine, Logger } from '../../core/contracts';
import { isSheetKey } from '../../core/table-model';
import type { TableCatalog } from '../../core/table-model';
import { hydrateCatalogToSqlite } from '../sqlite/schema-hydrator';
import {
  applyDeltaToCatalog,
  canonicalEqual,
  computeCatalogDelta,
  decodeCatalogCompact,
  deepCloneValue,
  encodeCatalogCompact,
  isPlainObject,
} from './codec';
import {
  DEFAULT_UDB_V3_SNAPSHOT_INTERVAL,
  UDB_V3_CHAT_META_FIELD,
  UDB_V3_FORMAT_VERSION,
  UDB_V3_LEGACY_TOMBSTONE_FIELD,
  UDB_V3_MESSAGE_FIELD,
} from './types';
import type {
  CommitFrameResult,
  ReplayChatResult,
  UdbV3CompactCatalog,
  UdbV3CompactSheet,
  UdbV3DeltaFrame,
  UdbV3DeltaPayload,
  UdbV3MessageEnvelope,
  UdbV3MutationSource,
  UdbV3SlotFrame,
  UdbV3SnapshotFrame,
  UdbV3VectorMirrorRef,
} from './types';

export interface UdbV3JournalStoreOptions {
  readonly snapshotInterval?: number;
  readonly clock?: Clock;
  readonly logger?: Logger;
}

export interface CommitFrameOptions {
  readonly source: UdbV3MutationSource;
  readonly forceSnapshot?: boolean;
  /**
   * Caller-supplied in-memory prior state. Only used when no replayable
   * prior state exists before the target floor; when prior replay exists it
   * is authoritative for delta computation (same-floor multi-group commits
   * must diff against pre-floor replay, never against the caller's latest
   * in-memory catalog, or earlier groups on the same floor would vanish).
   */
  readonly previousCatalog?: TableCatalog | null;
  readonly vectorMirror?: UdbV3VectorMirrorRef;
  readonly skipIfUnchanged?: boolean;
  /** Authoritative host `chatMetadata` forwarded to legacy meta extraction on first write. */
  readonly chatMetadata?: Record<string, unknown> | null;
  /** Active chat id for `chatMetadata` owner (`__chatId`) validation on first write. */
  readonly activeChatId?: string | null;
}

/**
 * Dedicated `chat[0]` field holding the latest snapshot-frame backup per
 * isolation slot. Mirrors the baseline (`d681465c`) delete-guard vault:
 * when the floor carrying the sole `snap` frame is deleted/swiped away, the
 * surviving orphan `delta` frames replay from this backup instead of
 * failing with an empty catalog. An in-memory copy (keyed by chat array
 * identity) covers the case where the deleted floor was `chat[0]` itself.
 */
export const UDB_V3_CHECKPOINT_BACKUP_FIELD = 'udb_v3_checkpoint_backup' as const;

export interface CheckpointBackupEntry {
  readonly seq: number;
  readonly createdAt: number;
  readonly catalog: UdbV3CompactCatalog;
  readonly vectorMirror?: UdbV3VectorMirrorRef;
}

export interface EnsureSurvivingCheckpointOptions {
  /** Floors about to be (or already) lost; their frames are ignored when looking for a surviving snapshot. */
  readonly lostMessageIndices?: readonly number[];
  /**
   * Caller-materialized latest catalog used as the recovery base when neither
   * a surviving snapshot nor a stored backup exists. When supplied, surviving
   * deltas are NOT re-applied (the catalog is assumed to already include them).
   */
  readonly fallbackCatalog?: TableCatalog | null;
  readonly vectorMirror?: UdbV3VectorMirrorRef | null;
  readonly source?: UdbV3MutationSource;
}

export interface EnsureSurvivingCheckpointResult {
  readonly ensured: boolean;
  readonly recovered: boolean;
  readonly messageIndex: number | null;
  readonly seq: number;
  readonly warnings: readonly string[];
}

function normalizeIsolationKey(code?: string | null): string {
  if (code === undefined || code === null) {
    return '';
  }
  return String(code).trim();
}

function utf8ByteLength(text: string): number {
  if (typeof TextEncoder === 'function') {
    return new TextEncoder().encode(text).byteLength;
  }
  let bytes = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      bytes += 4;
      i += 1;
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

function isValidCompactSheet(value: unknown): value is UdbV3CompactSheet {
  if (!isPlainObject(value)) return false;
  return (
    typeof value.sheetKey === 'string' &&
    isSheetKey(value.sheetKey) &&
    typeof value.uid === 'string' &&
    typeof value.name === 'string' &&
    Array.isArray(value.headers) &&
    Array.isArray(value.rows)
  );
}

function isValidCompactCatalog(value: unknown): value is UdbV3CompactCatalog {
  if (!isPlainObject(value)) return false;
  if (!isPlainObject(value.mate)) return false;
  if (!Array.isArray(value.sheets)) return false;
  return value.sheets.every(sheet => isValidCompactSheet(sheet));
}

function isValidDeltaPayload(value: unknown): value is UdbV3DeltaPayload {
  if (!isPlainObject(value)) return false;
  if (value.sheets !== undefined) {
    if (!Array.isArray(value.sheets)) return false;
    for (const item of value.sheets) {
      if (!isPlainObject(item) || typeof item.sheetKey !== 'string' || !isSheetKey(item.sheetKey)) {
        return false;
      }
      if (item.upsertRows !== undefined && !Array.isArray(item.upsertRows)) return false;
      if (item.deleteRowIds !== undefined && !Array.isArray(item.deleteRowIds)) return false;
      if (item.rowOrder !== undefined && !Array.isArray(item.rowOrder)) return false;
      if (item.metaPatch !== undefined && !isPlainObject(item.metaPatch)) return false;
    }
  }
  if (value.addedSheets !== undefined) {
    if (!Array.isArray(value.addedSheets)) return false;
    if (!value.addedSheets.every(sheet => isValidCompactSheet(sheet))) return false;
  }
  if (value.droppedSheetKeys !== undefined) {
    if (!Array.isArray(value.droppedSheetKeys)) return false;
    if (!value.droppedSheetKeys.every(key => typeof key === 'string' && isSheetKey(key))) return false;
  }
  if (value.matePatch !== undefined && !isPlainObject(value.matePatch)) {
    return false;
  }
  return true;
}

function getEnvelope(message: ChatMessageRecord | undefined): Record<string, unknown> | null {
  if (!message || typeof message !== 'object') {
    return null;
  }
  const raw = message[UDB_V3_MESSAGE_FIELD];
  return isPlainObject(raw) ? raw : null;
}

function hasOwnSlot(envelope: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(envelope, key);
}

function getMessageSwipeId(message: ChatMessageRecord | undefined): number | undefined {
  if (!message || typeof message !== 'object') {
    return undefined;
  }
  const raw = message.swipe_id;
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : undefined;
}

/**
 * Baseline (`d681465c`) swipe semantics: every swipe of a floor shares that
 * floor's single table frame. `swipeId` is recorded on write for diagnostics
 * only and must never filter replay — filtering caused cross-branch loss
 * (swipe away ⇒ floor data vanishes; swipe back ⇒ overwritten frame gone).
 */
function readTombstoneSlots(chat: readonly ChatMessageRecord[]): string[] {
  if (!Array.isArray(chat) || chat.length === 0) return [];
  const anchor = chat[0];
  if (!anchor || typeof anchor !== 'object') return [];
  const slots = new Set<string>();
  const separate = anchor[UDB_V3_LEGACY_TOMBSTONE_FIELD];
  if (Array.isArray(separate)) {
    for (const item of separate) {
      if (typeof item === 'string') slots.add(item.trim());
    }
  }
  const meta = anchor[UDB_V3_CHAT_META_FIELD];
  if (isPlainObject(meta)) {
    for (const field of ['legacySuppressedSlots', 'clearedSlots', 'legacySuppressedIsolationKeys']) {
      const list = meta[field];
      if (Array.isArray(list)) {
        for (const item of list) {
          if (typeof item === 'string') slots.add(item.trim());
        }
      }
    }
  }
  return Array.from(slots);
}

function writeTombstoneSlots(chat: ChatMessageRecord[], slots: readonly string[]): void {
  if (!Array.isArray(chat) || chat.length === 0) return;
  const anchor = chat[0];
  if (!anchor || typeof anchor !== 'object') return;
  const deduped = Array.from(new Set(slots.map(slot => slot.trim()))).sort();
  if (deduped.length === 0) {
    delete anchor[UDB_V3_LEGACY_TOMBSTONE_FIELD];
  } else {
    anchor[UDB_V3_LEGACY_TOMBSTONE_FIELD] = deduped;
  }
  const meta = anchor[UDB_V3_CHAT_META_FIELD];
  if (isPlainObject(meta)) {
    if (deduped.length === 0) {
      delete meta['legacySuppressedSlots'];
    } else {
      meta['legacySuppressedSlots'] = deduped.slice();
    }
  }
}

function isValidCheckpointBackupEntry(value: unknown): value is CheckpointBackupEntry {
  if (!isPlainObject(value)) return false;
  if (typeof value.seq !== 'number' || !Number.isFinite(value.seq) || value.seq <= 0) return false;
  if (typeof value.createdAt !== 'number' || !Number.isFinite(value.createdAt)) return false;
  if (!isValidCompactCatalog(value.catalog)) return false;
  if (value.vectorMirror !== undefined && !isPlainObject(value.vectorMirror)) return false;
  return true;
}

function cloneBackupEntry(entry: CheckpointBackupEntry): CheckpointBackupEntry {
  return {
    seq: entry.seq,
    createdAt: entry.createdAt,
    catalog: deepCloneValue(entry.catalog),
    ...(entry.vectorMirror !== undefined
      ? { vectorMirror: deepCloneValue(entry.vectorMirror) }
      : {}),
  };
}

export class UdbV3JournalStore {
  private readonly snapshotInterval: number;
  private readonly clock: Clock;
  private readonly logger: Logger;
  /** In-memory checkpoint vault keyed by chat array identity (baseline delete-guard analogue). */
  private readonly memoryBackups = new WeakMap<object, Map<string, CheckpointBackupEntry>>();

  constructor(options: UdbV3JournalStoreOptions = {}) {
    const rawInterval = options.snapshotInterval ?? DEFAULT_UDB_V3_SNAPSHOT_INTERVAL;
    this.snapshotInterval = Number.isFinite(rawInterval)
      ? Math.max(1, Math.floor(rawInterval))
      : DEFAULT_UDB_V3_SNAPSHOT_INTERVAL;
    this.clock = options.clock ?? SYSTEM_CLOCK;
    this.logger = options.logger ?? NOOP_LOGGER;
  }

  hasV3Frames(
    chat: readonly ChatMessageRecord[],
    isolationKey?: string,
    upToMessageIndex?: number,
  ): boolean {
    if (!Array.isArray(chat) || chat.length === 0) {
      return false;
    }
    const maxIndex = upToMessageIndex === undefined
      ? chat.length - 1
      : Math.min(chat.length - 1, Math.floor(upToMessageIndex));
    if (maxIndex < 0) {
      return false;
    }
    if (isolationKey !== undefined) {
      const key = normalizeIsolationKey(isolationKey);
      for (let i = 0; i <= maxIndex; i += 1) {
        if (this.readSlotFrame(chat[i], key) !== null) {
          return true;
        }
      }
      return false;
    }
    for (let i = 0; i <= maxIndex; i += 1) {
      const message = chat[i];
      const envelope = getEnvelope(message);
      if (!envelope) continue;
      for (const key of Object.keys(envelope)) {
        if (this.readSlotFrame(message, key) !== null) {
          return true;
        }
      }
    }
    return false;
  }

  /** Isolation slots tombstoned against legacy resurrection (cleared chats). */
  readLegacyTombstones(chat: readonly ChatMessageRecord[]): string[] {
    return readTombstoneSlots(chat);
  }

  isLegacySuppressed(chat: readonly ChatMessageRecord[], isolationKey?: string | null): boolean {
    return readTombstoneSlots(chat).includes(normalizeIsolationKey(isolationKey));
  }

  // ── Checkpoint backup (P0-13 snapshot-floor-loss recovery) ──────────────────

  private readPersistentCheckpointBackup(
    chat: readonly ChatMessageRecord[],
    key: string,
  ): CheckpointBackupEntry | null {
    if (!Array.isArray(chat) || chat.length === 0) return null;
    const anchor = chat[0];
    if (!anchor || typeof anchor !== 'object') return null;
    const rawMap = anchor[UDB_V3_CHECKPOINT_BACKUP_FIELD];
    if (!isPlainObject(rawMap)) return null;
    if (!Object.prototype.hasOwnProperty.call(rawMap, key)) return null;
    const raw = rawMap[key];
    if (!isValidCheckpointBackupEntry(raw)) {
      this.logger.warn(`[UdbV3JournalStore] Corrupt checkpoint backup for slot "${key}".`);
      return null;
    }
    return cloneBackupEntry(raw);
  }

  private writePersistentCheckpointBackup(
    chat: ChatMessageRecord[],
    key: string,
    entry: CheckpointBackupEntry,
  ): void {
    if (!Array.isArray(chat) || chat.length === 0) return;
    const anchor = chat[0];
    if (!anchor || typeof anchor !== 'object') return;
    const existing = anchor[UDB_V3_CHECKPOINT_BACKUP_FIELD];
    const map: Record<string, unknown> = isPlainObject(existing) ? { ...existing } : {};
    Object.defineProperty(map, key, {
      value: cloneBackupEntry(entry),
      enumerable: true,
      writable: true,
      configurable: true,
    });
    anchor[UDB_V3_CHECKPOINT_BACKUP_FIELD] = map;
  }

  private deletePersistentCheckpointBackup(chat: ChatMessageRecord[], key: string): void {
    if (!Array.isArray(chat) || chat.length === 0) return;
    const anchor = chat[0];
    if (!anchor || typeof anchor !== 'object') return;
    const existing = anchor[UDB_V3_CHECKPOINT_BACKUP_FIELD];
    if (!isPlainObject(existing) || !Object.prototype.hasOwnProperty.call(existing, key)) return;
    const map: Record<string, unknown> = { ...existing };
    delete map[key];
    if (Object.keys(map).length === 0) {
      delete anchor[UDB_V3_CHECKPOINT_BACKUP_FIELD];
    } else {
      anchor[UDB_V3_CHECKPOINT_BACKUP_FIELD] = map;
    }
  }

  private readMemoryCheckpointBackup(
    chat: readonly ChatMessageRecord[],
    key: string,
  ): CheckpointBackupEntry | null {
    if (!Array.isArray(chat)) return null;
    const entry = this.memoryBackups.get(chat)?.get(key);
    return entry ? cloneBackupEntry(entry) : null;
  }

  private writeMemoryCheckpointBackup(
    chat: ChatMessageRecord[],
    key: string,
    entry: CheckpointBackupEntry,
  ): void {
    if (!Array.isArray(chat)) return;
    let bySlot = this.memoryBackups.get(chat);
    if (!bySlot) {
      bySlot = new Map<string, CheckpointBackupEntry>();
      this.memoryBackups.set(chat, bySlot);
    }
    bySlot.set(key, cloneBackupEntry(entry));
  }

  private recordCheckpointBackup(
    chat: ChatMessageRecord[],
    key: string,
    frame: UdbV3SnapshotFrame,
  ): void {
    const entry: CheckpointBackupEntry = {
      seq: frame.seq,
      createdAt: frame.createdAt,
      catalog: deepCloneValue(frame.catalog),
      ...(frame.vectorMirror !== undefined
        ? { vectorMirror: deepCloneValue(frame.vectorMirror) }
        : {}),
    };
    const persistent = this.readPersistentCheckpointBackup(chat, key);
    if (!persistent || frame.seq >= persistent.seq) {
      this.writePersistentCheckpointBackup(chat, key, entry);
    }
    const memory = this.readMemoryCheckpointBackup(chat, key);
    if (!memory || frame.seq >= memory.seq) {
      this.writeMemoryCheckpointBackup(chat, key, entry);
    }
  }

  /**
   * Best backup whose snapshot precedes the first orphan delta (`seq` strictly
   * below it): such a backup is the true pre-delta base, so re-applying the
   * surviving absolute row patches reproduces the lost timeline exactly.
   */
  private pickOrphanBaseBackup(
    chat: readonly ChatMessageRecord[],
    key: string,
    firstOrphanSeq: number,
  ): CheckpointBackupEntry | null {
    const candidates = [
      this.readPersistentCheckpointBackup(chat, key),
      this.readMemoryCheckpointBackup(chat, key),
    ].filter((entry): entry is CheckpointBackupEntry => entry !== null && entry.seq < firstOrphanSeq);
    if (candidates.length === 0) return null;
    candidates.sort((a, b) => b.seq - a.seq);
    return candidates[0] ?? null;
  }

  /** Latest stored checkpoint backup for a slot (persistent or in-memory), cloned. */
  readCheckpointBackup(
    chat: readonly ChatMessageRecord[],
    isolationKey: string,
  ): CheckpointBackupEntry | null {
    const key = normalizeIsolationKey(isolationKey);
    const persistent = this.readPersistentCheckpointBackup(chat, key);
    const memory = this.readMemoryCheckpointBackup(chat, key);
    if (!persistent) return memory;
    if (!memory) return persistent;
    return memory.seq > persistent.seq ? memory : persistent;
  }

  listIsolationKeys(chat: readonly ChatMessageRecord[]): string[] {
    if (!Array.isArray(chat) || chat.length === 0) {
      return [];
    }
    const keys = new Set<string>();
    for (const message of chat) {
      const envelope = getEnvelope(message);
      if (!envelope) continue;
      for (const key of Object.keys(envelope)) {
        if (this.readSlotFrame(message, key) !== null) {
          keys.add(key);
        }
      }
    }
    return Array.from(keys).sort();
  }

  readSlotFrame(
    message: ChatMessageRecord | undefined,
    isolationKey: string,
  ): UdbV3SlotFrame | null {
    const envelope = getEnvelope(message);
    if (!envelope) {
      return null;
    }
    const key = normalizeIsolationKey(isolationKey);
    if (!hasOwnSlot(envelope, key)) {
      return null;
    }
    const raw = envelope[key];
    if (!isPlainObject(raw)) {
      this.logger.warn(`[UdbV3JournalStore] Corrupt slot frame for "${key}": expected object.`);
      return null;
    }
    if (raw.v !== UDB_V3_FORMAT_VERSION) {
      this.logger.warn(
        `[UdbV3JournalStore] Unsupported frame version ${String(raw.v)} for slot "${key}".`,
      );
      return null;
    }
    if (typeof raw.seq !== 'number' || !Number.isFinite(raw.seq)) {
      this.logger.warn(`[UdbV3JournalStore] Invalid frame seq for slot "${key}".`);
      return null;
    }
    if (typeof raw.createdAt !== 'number' || !Number.isFinite(raw.createdAt)) {
      this.logger.warn(`[UdbV3JournalStore] Invalid frame createdAt for slot "${key}".`);
      return null;
    }
    if (typeof raw.source !== 'string' || raw.source.length === 0) {
      this.logger.warn(`[UdbV3JournalStore] Invalid frame source for slot "${key}".`);
      return null;
    }

    if (raw.kind === 'snap') {
      if (!isValidCompactCatalog(raw.catalog)) {
        this.logger.warn(`[UdbV3JournalStore] Invalid snapshot catalog for slot "${key}".`);
        return null;
      }
      return deepCloneValue(raw) as unknown as UdbV3SnapshotFrame;
    }

    if (raw.kind === 'delta') {
      if (!isValidDeltaPayload(raw.delta)) {
        this.logger.warn(`[UdbV3JournalStore] Invalid delta payload for slot "${key}".`);
        return null;
      }
      return deepCloneValue(raw) as unknown as UdbV3DeltaFrame;
    }

    this.logger.warn(
      `[UdbV3JournalStore] Unknown frame kind "${String(raw.kind)}" for slot "${key}".`,
    );
    return null;
  }

  private replayFromCheckpointBackup(
    chat: readonly ChatMessageRecord[],
    key: string,
    maxIndex: number,
    warnings: string[],
  ): ReplayChatResult | null {
    const orphanDeltas: Array<{ index: number; frame: UdbV3DeltaFrame }> = [];
    for (let i = 0; i <= maxIndex; i += 1) {
      const frame = this.readSlotFrame(chat[i], key);
      if (frame?.kind === 'delta') {
        orphanDeltas.push({ index: i, frame });
      }
    }
    if (orphanDeltas.length === 0) return null;
    const firstOrphan = orphanDeltas[0];
    if (!firstOrphan) return null;
    const backup = this.pickOrphanBaseBackup(chat, key, firstOrphan.frame.seq);
    if (!backup) return null;

    let catalog: TableCatalog;
    try {
      catalog = decodeCatalogCompact(backup.catalog);
    } catch (err: unknown) {
      const messageText = err instanceof Error ? err.message : String(err);
      warnings.push(
        `Failed to decode udb_v3 checkpoint backup for slot "${key}": ${messageText}`,
      );
      return null;
    }

    let lastFrameMessageIndex: number | null = null;
    let lastSeq = backup.seq;
    let applied = 0;
    let vectorMirror: UdbV3VectorMirrorRef | null = backup.vectorMirror
      ? deepCloneValue(backup.vectorMirror)
      : null;

    for (const { index, frame } of orphanDeltas) {
      try {
        catalog = applyDeltaToCatalog(catalog, frame.delta);
        lastFrameMessageIndex = index;
        if (frame.seq > lastSeq) {
          lastSeq = frame.seq;
        }
        applied += 1;
        if (frame.vectorMirror) {
          vectorMirror = deepCloneValue(frame.vectorMirror);
        }
      } catch (err: unknown) {
        const messageText = err instanceof Error ? err.message : String(err);
        warnings.push(
          `Failed to apply udb_v3 delta at floor ${index} for slot "${key}" during checkpoint-backup recovery: ${messageText}`,
        );
      }
    }

    warnings.push(
      `Recovered udb_v3 replay for slot "${key}" from checkpoint backup seq ${backup.seq} after snapshot floor loss; applied ${applied} orphan delta(s).`,
    );
    return {
      found: true,
      source: 'udb_v3',
      catalog,
      lastFrameMessageIndex,
      lastSnapshotMessageIndex: null,
      lastSeq,
      deltasSinceSnapshot: applied,
      framesReplayed: applied + 1,
      vectorMirror,
      warnings: warnings.slice(),
    };
  }

  replayUpTo(
    chat: readonly ChatMessageRecord[],
    isolationKey: string,
    upToMessageIndex?: number,
  ): ReplayChatResult {
    const key = normalizeIsolationKey(isolationKey);
    const warnings: string[] = [];

    if (!Array.isArray(chat) || chat.length === 0) {
      return {
        found: false,
        source: 'empty',
        catalog: null,
        lastFrameMessageIndex: null,
        lastSnapshotMessageIndex: null,
        lastSeq: 0,
        deltasSinceSnapshot: 0,
        framesReplayed: 0,
        vectorMirror: null,
        warnings,
      };
    }

    const maxIndex = Math.min(upToMessageIndex ?? chat.length - 1, chat.length - 1);
    if (maxIndex < 0) {
      return {
        found: false,
        source: 'empty',
        catalog: null,
        lastFrameMessageIndex: null,
        lastSnapshotMessageIndex: null,
        lastSeq: 0,
        deltasSinceSnapshot: 0,
        framesReplayed: 0,
        vectorMirror: null,
        warnings,
      };
    }

    let snapIndex = -1;
    let snapFrame: UdbV3SnapshotFrame | null = null;
    let snapCatalog: TableCatalog | null = null;
    let orphanDeltaCount = 0;

    for (let i = maxIndex; i >= 0; i -= 1) {
      const message = chat[i];
      const envelope = getEnvelope(message);
      if (!envelope || !hasOwnSlot(envelope, key)) {
        continue;
      }
      const frame = this.readSlotFrame(message, key);
      if (!frame) {
        warnings.push(`Ignored corrupt udb_v3 frame at floor ${i} for slot "${key}".`);
        continue;
      }
      if (frame.kind === 'delta') {
        orphanDeltaCount += 1;
        continue;
      }
      try {
        snapCatalog = decodeCatalogCompact(frame.catalog);
        snapFrame = frame;
        snapIndex = i;
        break;
      } catch (err: unknown) {
        const messageText = err instanceof Error ? err.message : String(err);
        warnings.push(
          `Failed to decode udb_v3 snapshot at floor ${i} for slot "${key}": ${messageText}`,
        );
      }
    }

    if (snapIndex === -1 || !snapFrame || !snapCatalog) {
      // P0-13: the floor carrying the sole snapshot may have been deleted or
      // swiped away, orphaning the surviving deltas. Replay them from the
      // stored checkpoint backup (persistent and/or in-memory vault) instead
      // of failing with an empty catalog.
      const recovered = this.replayFromCheckpointBackup(chat, key, maxIndex, warnings);
      if (recovered !== null) {
        return recovered;
      }
      if (orphanDeltaCount > 0) {
        warnings.push(
          `Found ${orphanDeltaCount} orphan udb_v3 delta frame(s) without a preceding snapshot for slot "${key}".`,
        );
      }
      return {
        found: false,
        source: 'empty',
        catalog: null,
        lastFrameMessageIndex: null,
        lastSnapshotMessageIndex: null,
        lastSeq: 0,
        deltasSinceSnapshot: 0,
        framesReplayed: 0,
        vectorMirror: null,
        warnings,
      };
    }

    let currentCatalog = snapCatalog;
    let lastFrameMessageIndex = snapIndex;
    let lastSeq = snapFrame.seq;
    let deltasSinceSnapshot = 0;
    let framesReplayed = 1;
    let vectorMirror: UdbV3VectorMirrorRef | null = snapFrame.vectorMirror
      ? deepCloneValue(snapFrame.vectorMirror)
      : null;

    for (let i = snapIndex + 1; i <= maxIndex; i += 1) {
      const message = chat[i];
      const envelope = getEnvelope(message);
      if (!envelope || !hasOwnSlot(envelope, key)) {
        continue;
      }
      const frame = this.readSlotFrame(message, key);
      if (!frame) {
        // Already warned during backward scan if seen; record cleanly for forward pass.
        if (!warnings.some(w => w.includes(`floor ${i} `))) {
          warnings.push(`Ignored corrupt udb_v3 frame at floor ${i} for slot "${key}".`);
        }
        continue;
      }
      if (frame.kind === 'delta') {
        try {
          currentCatalog = applyDeltaToCatalog(currentCatalog, frame.delta);
          lastFrameMessageIndex = i;
          if (frame.seq > lastSeq) {
            lastSeq = frame.seq;
          }
          deltasSinceSnapshot += 1;
          framesReplayed += 1;
          if (frame.vectorMirror) {
            vectorMirror = deepCloneValue(frame.vectorMirror);
          }
        } catch (err: unknown) {
          const messageText = err instanceof Error ? err.message : String(err);
          warnings.push(
            `Failed to apply udb_v3 delta at floor ${i} for slot "${key}": ${messageText}`,
          );
        }
      }
    }

    return {
      found: true,
      source: 'udb_v3',
      catalog: currentCatalog,
      lastFrameMessageIndex,
      lastSnapshotMessageIndex: snapIndex,
      lastSeq,
      deltasSinceSnapshot,
      framesReplayed,
      vectorMirror,
      warnings,
    };
  }

  hydrateReplayToSqlite(
    engine: ISqliteEngine,
    chat: readonly ChatMessageRecord[],
    isolationKey: string,
    upToMessageIndex?: number,
  ): ReplayChatResult {
    const result = this.replayUpTo(chat, isolationKey, upToMessageIndex);
    if (result.found && result.catalog !== null) {
      hydrateCatalogToSqlite(engine, result.catalog, { logger: this.logger });
    }
    return result;
  }

  /**
   * P0-13 (baseline `checkpoint-delete-guard` analogue): guarantee a
   * surviving snapshot base for a slot whose snapshot-carrying floor is about
   * to be (or already was) deleted/swiped away.
   *
   * - Surviving snapshot present: refresh the checkpoint backup from it
   *   (pre-loss vault capture) and report ensured without recovery writes.
   * - No surviving snapshot: materialize the latest state from the stored
   *   backup plus surviving orphan deltas (or `fallbackCatalog`) and promote
   *   it as a fresh snapshot onto the latest surviving non-user floor, so
   *   subsequent replay and writes never start from an empty catalog. The
   *   pre-promotion backup (true pre-delta base) is restored afterwards so
   *   historical floor replay stays exact.
   */
  ensureSurvivingCheckpointBeforeFloorLoss(
    chat: ChatMessageRecord[],
    isolationKey: string,
    options: EnsureSurvivingCheckpointOptions = {},
  ): EnsureSurvivingCheckpointResult {
    const warnings: string[] = [];
    const key = normalizeIsolationKey(isolationKey);
    if (!Array.isArray(chat) || chat.length === 0) {
      return {
        ensured: false,
        recovered: false,
        messageIndex: null,
        seq: 0,
        warnings: [`No chat floors available to ensure a surviving checkpoint for slot "${key}".`],
      };
    }

    const lost = new Set<number>();
    for (const idx of options.lostMessageIndices ?? []) {
      if (Number.isInteger(idx) && idx >= 0 && idx < chat.length) {
        lost.add(idx);
      }
    }

    const surviving: Array<{ index: number; frame: UdbV3SlotFrame }> = [];
    for (let i = 0; i < chat.length; i += 1) {
      if (lost.has(i)) continue;
      const frame = this.readSlotFrame(chat[i], key);
      if (frame) {
        surviving.push({ index: i, frame });
      }
    }

    const survivingSnaps = surviving.filter(entry => entry.frame.kind === 'snap');
    const latestSnap = survivingSnaps[survivingSnaps.length - 1];
    if (latestSnap && latestSnap.frame.kind === 'snap') {
      this.recordCheckpointBackup(chat, key, latestSnap.frame);
      return {
        ensured: true,
        recovered: false,
        messageIndex: latestSnap.index,
        seq: latestSnap.frame.seq,
        warnings,
      };
    }

    const survivingDeltas = surviving.filter(entry => entry.frame.kind === 'delta');
    const fallbackCatalog = options.fallbackCatalog ?? null;
    const priorBackup = this.readCheckpointBackup(chat, key);
    let materialized: TableCatalog | null = null;
    let vectorMirror: UdbV3VectorMirrorRef | null = options.vectorMirror
      ? deepCloneValue(options.vectorMirror)
      : null;

    if (fallbackCatalog !== null) {
      materialized = deepCloneValue(fallbackCatalog);
    } else {
      const firstDelta = survivingDeltas[0];
      const firstDeltaSeq = firstDelta && firstDelta.frame.kind === 'delta' ? firstDelta.frame.seq : null;
      const base = firstDeltaSeq !== null
        ? this.pickOrphanBaseBackup(chat, key, firstDeltaSeq)
        : priorBackup;
      if (base !== null) {
        try {
          materialized = decodeCatalogCompact(base.catalog);
          if (vectorMirror === null && base.vectorMirror) {
            vectorMirror = deepCloneValue(base.vectorMirror);
          }
          for (const { index, frame } of survivingDeltas) {
            if (frame.kind !== 'delta') continue;
            try {
              materialized = applyDeltaToCatalog(materialized, frame.delta);
              if (frame.vectorMirror) {
                vectorMirror = deepCloneValue(frame.vectorMirror);
              }
            } catch (err: unknown) {
              const messageText = err instanceof Error ? err.message : String(err);
              warnings.push(
                `Failed to apply udb_v3 delta at floor ${index} for slot "${key}" during checkpoint promotion: ${messageText}`,
              );
            }
          }
        } catch (err: unknown) {
          const messageText = err instanceof Error ? err.message : String(err);
          warnings.push(
            `Failed to decode udb_v3 checkpoint backup for slot "${key}" during checkpoint promotion: ${messageText}`,
          );
          materialized = null;
        }
      }
    }

    if (materialized === null) {
      warnings.push(
        `No surviving udb_v3 snapshot or checkpoint backup for slot "${key}"; cannot ensure a surviving checkpoint.`,
      );
      return { ensured: false, recovered: false, messageIndex: null, seq: 0, warnings };
    }

    // Latest surviving non-user (AI) floor hosts the promoted snapshot,
    // mirroring the baseline graft target selection.
    let targetIndex: number | null = null;
    for (let i = chat.length - 1; i >= 0; i -= 1) {
      if (lost.has(i)) continue;
      const message = chat[i];
      if (message && message.is_user !== true) {
        targetIndex = i;
        break;
      }
    }
    if (targetIndex === null) {
      for (let i = chat.length - 1; i >= 0; i -= 1) {
        if (!lost.has(i)) {
          targetIndex = i;
          break;
        }
      }
    }
    if (targetIndex === null) {
      warnings.push(
        `No surviving floor can host the recovered udb_v3 snapshot for slot "${key}"; backup-based replay remains available.`,
      );
      return { ensured: false, recovered: false, messageIndex: null, seq: 0, warnings };
    }

    try {
      const commitOptions: CommitFrameOptions = {
        source: options.source ?? 'system',
        forceSnapshot: true,
        previousCatalog: materialized,
        ...(vectorMirror !== null ? { vectorMirror } : {}),
      };
      const result = this.commitCatalogAtFloor(chat, targetIndex, key, materialized, commitOptions);
      if (fallbackCatalog === null && priorBackup !== null) {
        // The promotion commit recorded the materialized catalog as the new
        // backup; restore the true pre-delta base so historical replay
        // (backup + orphan deltas up to any floor) stays exact.
        this.writePersistentCheckpointBackup(chat, key, priorBackup);
        this.writeMemoryCheckpointBackup(chat, key, priorBackup);
      }
      const note = `Promoted recovered udb_v3 checkpoint for slot "${key}" onto floor ${targetIndex} after snapshot floor loss.`;
      warnings.push(note);
      this.logger.warn(`[UdbV3JournalStore] ${note}`);
      return {
        ensured: true,
        recovered: true,
        messageIndex: targetIndex,
        seq: result.seq,
        warnings,
      };
    } catch (err: unknown) {
      const messageText = err instanceof Error ? err.message : String(err);
      warnings.push(
        `Failed to promote recovered udb_v3 checkpoint for slot "${key}" onto floor ${targetIndex}: ${messageText}`,
      );
      return { ensured: false, recovered: false, messageIndex: null, seq: 0, warnings };
    }
  }

  /** Alias for {@link ensureSurvivingCheckpointBeforeFloorLoss} (post-loss promotion entry point). */
  promoteOrRecoverCheckpoint(
    chat: ChatMessageRecord[],
    isolationKey: string,
    options: EnsureSurvivingCheckpointOptions = {},
  ): EnsureSurvivingCheckpointResult {
    return this.ensureSurvivingCheckpointBeforeFloorLoss(chat, isolationKey, options);
  }

  commitCatalogAtFloor(
    chat: ChatMessageRecord[],
    messageIndex: number,
    isolationKey: string,
    nextCatalog: TableCatalog,
    options: CommitFrameOptions,
  ): CommitFrameResult {
    if (
      !Array.isArray(chat) ||
      !Number.isInteger(messageIndex) ||
      messageIndex < 0 ||
      messageIndex >= chat.length
    ) {
      throw new RangeError(`Invalid messageIndex ${String(messageIndex)} for chat length ${chat?.length ?? 0}.`);
    }
    const targetMessage = chat[messageIndex];
    if (!targetMessage || typeof targetMessage !== 'object') {
      throw new RangeError(`Chat message at floor ${messageIndex} is missing or invalid.`);
    }

    const key = normalizeIsolationKey(isolationKey);
    const priorReplay = this.replayUpTo(chat, key, messageIndex - 1);
    const existingAtTarget = this.readSlotFrame(targetMessage, key);
    const nextSeq = Math.max(priorReplay.lastSeq, existingAtTarget?.seq ?? 0) + 1;

    const forceSnapshot = options.forceSnapshot === true;
    const skipIfUnchanged = options.skipIfUnchanged !== false;
    // Delta baseline is ALWAYS the pre-target-floor replay audited above.
    // Trusting caller `previousCatalog` breaks same-floor multi-group commits:
    // group 2 diffs against group 1's in-memory state but overwrites group 1's
    // frame, so replay (pre-floor base + group2-only delta) loses group 1.
    const baselineCatalog = priorReplay.catalog !== null
      ? priorReplay.catalog
      : (options.previousCatalog ?? null);

    let frameKind: 'snap' | 'delta' | 'noop' = 'snap';
    let reason: string | undefined;
    let changedSheetKeys: readonly string[] | undefined;
    let deltaPayload: UdbV3DeltaPayload | undefined;

    if (forceSnapshot) {
      frameKind = 'snap';
      reason = 'forced';
    } else if (!priorReplay.found) {
      frameKind = 'snap';
      reason = 'no_prior_snapshot';
    } else if (baselineCatalog === null) {
      frameKind = 'snap';
      reason = 'no_baseline';
    } else if (priorReplay.deltasSinceSnapshot >= this.snapshotInterval) {
      frameKind = 'snap';
      reason = 'snapshot_interval';
    } else {
      const diff = computeCatalogDelta(baselineCatalog, nextCatalog);
      if (diff.status === 'noop') {
        const vectorMirrorChanged =
          options.vectorMirror !== undefined &&
          !canonicalEqual(options.vectorMirror, priorReplay.vectorMirror);
        if (skipIfUnchanged && !vectorMirrorChanged && existingAtTarget === null) {
          return {
            written: false,
            kind: 'noop',
            seq: priorReplay.lastSeq,
            messageIndex,
            serializedBytes: 0,
            reason: 'unchanged',
          };
        }
        if (existingAtTarget !== null && !vectorMirrorChanged) {
          // An existing frame at this floor would otherwise keep replaying
          // stale state; replace it with an empty delta over the pre-floor
          // base so replay yields exactly `nextCatalog`.
          frameKind = 'delta';
          deltaPayload = {};
          reason = 'supersede_existing_frame_at_floor';
        } else {
          frameKind = vectorMirrorChanged ? 'delta' : 'snap';
          deltaPayload = vectorMirrorChanged ? {} : undefined;
          reason = vectorMirrorChanged ? 'vector_mirror_updated' : 'skip_if_unchanged_false';
        }
      } else if (diff.status === 'requires_snapshot') {
        frameKind = 'snap';
        reason = diff.reason;
        changedSheetKeys = diff.changedSheetKeys;
      } else {
        frameKind = 'delta';
        deltaPayload = diff.delta;
        changedSheetKeys = diff.changedSheetKeys;
      }
    }

    const baseFields: {
      v: typeof UDB_V3_FORMAT_VERSION;
      seq: number;
      createdAt: number;
      source: UdbV3MutationSource;
      swipeId: number;
      changedSheetKeys?: readonly string[];
      vectorMirror?: UdbV3VectorMirrorRef;
    } = {
      v: UDB_V3_FORMAT_VERSION,
      seq: nextSeq,
      createdAt: this.clock.now(),
      source: options.source,
      swipeId: getMessageSwipeId(targetMessage) ?? 0,
    };

    if (changedSheetKeys && changedSheetKeys.length > 0) {
      baseFields.changedSheetKeys = changedSheetKeys.slice();
    }
    if (options.vectorMirror !== undefined) {
      baseFields.vectorMirror = deepCloneValue(options.vectorMirror);
    }

    const frame: UdbV3SlotFrame =
      frameKind === 'delta'
        ? {
            ...baseFields,
            kind: 'delta',
            delta: deltaPayload ?? {},
          }
        : {
            ...baseFields,
            kind: 'snap',
            catalog: encodeCatalogCompact(nextCatalog),
          };

    const existingEnvelope = targetMessage[UDB_V3_MESSAGE_FIELD];
    const envelope: UdbV3MessageEnvelope = isPlainObject(existingEnvelope)
      ? (existingEnvelope as UdbV3MessageEnvelope)
      : {};
    // defineProperty so a `__proto__` isolation key cannot hit the setter.
    Object.defineProperty(envelope, key, {
      value: frame,
      enumerable: true,
      writable: true,
      configurable: true,
    });
    targetMessage[UDB_V3_MESSAGE_FIELD] = envelope;

    // P0-13: every snapshot write refreshes the checkpoint backup; a delta
    // write backfills it from the replayed base snapshot when missing, so a
    // later deletion of the snapshot floor can still replay orphan deltas.
    if (frame.kind === 'snap') {
      this.recordCheckpointBackup(chat, key, frame);
    } else if (
      priorReplay.lastSnapshotMessageIndex !== null &&
      this.readCheckpointBackup(chat, key) === null
    ) {
      const baseFrame = this.readSlotFrame(chat[priorReplay.lastSnapshotMessageIndex], key);
      if (baseFrame?.kind === 'snap') {
        this.recordCheckpointBackup(chat, key, baseFrame);
      }
    }

    // A fresh v3 write supersedes any cleared-slot tombstone for this slot.
    const tombstones = readTombstoneSlots(chat);
    if (tombstones.includes(key)) {
      writeTombstoneSlots(chat, tombstones.filter(slot => slot !== key));
    }

    const serializedBytes = utf8ByteLength(JSON.stringify(frame));
    const result: {
      written: boolean;
      kind: 'snap' | 'delta' | 'noop';
      seq: number;
      messageIndex: number;
      serializedBytes: number;
      reason?: string;
    } = {
      written: true,
      kind: frameKind,
      seq: nextSeq,
      messageIndex,
      serializedBytes,
    };
    if (reason !== undefined) {
      result.reason = reason;
    }
    return result;
  }

  clearIsolationSlot(chat: ChatMessageRecord[], isolationKey: string): number {
    if (!Array.isArray(chat) || chat.length === 0) {
      return 0;
    }
    const key = normalizeIsolationKey(isolationKey);
    let modified = 0;

    for (const message of chat) {
      const envelope = getEnvelope(message);
      if (!envelope || !hasOwnSlot(envelope, key)) {
        continue;
      }
      delete envelope[key];
      if (Object.keys(envelope).length === 0) {
        delete message[UDB_V3_MESSAGE_FIELD];
      }
      modified += 1;
    }

    // A cleared slot must not resurrect its catalog from the checkpoint
    // backup either: drop the backup alongside the frames.
    this.deletePersistentCheckpointBackup(chat, key);
    this.memoryBackups.get(chat)?.delete(key);

    // Clearing a slot is an explicit user intent: tombstone it so legacy
    // `TavernDB_ACU_*` data cannot resurrect on the next load. A later v3
    // commit for this slot removes the tombstone again.
    const tombstones = readTombstoneSlots(chat);
    if (!tombstones.includes(key)) {
      writeTombstoneSlots(chat, [...tombstones, key]);
    }

    return modified;
  }

  measureStorageBytes(chat: readonly ChatMessageRecord[], isolationKey?: string): number {
    if (!Array.isArray(chat) || chat.length === 0) {
      return 0;
    }
    let total = 0;

    if (isolationKey !== undefined) {
      const key = normalizeIsolationKey(isolationKey);
      for (const message of chat) {
        const envelope = getEnvelope(message);
        if (!envelope || !hasOwnSlot(envelope, key)) {
          continue;
        }
        total += utf8ByteLength(JSON.stringify(envelope[key]));
      }
      return total;
    }

    for (const message of chat) {
      const envelope = getEnvelope(message);
      if (!envelope) continue;
      total += utf8ByteLength(JSON.stringify(envelope));
    }
    return total;
  }
}
