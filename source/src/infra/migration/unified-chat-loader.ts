/**
 * infra/migration/unified-chat-loader.ts — Dual-read, v3-only-write facade
 * uniting `UdbV3JournalStore`, `UdbChatMetaStore`, and read-only `LegacyChatImporter`.
 *
 * Guarantees:
 * - Fast path reads `udb_v3` frames when present up to `upToMessageIndex`.
 * - Seamless read-only fallback to legacy Era 1/2/3 data when no `udb_v3` snapshot exists.
 * - All writes go exclusively to `udb_v3` / `udb_v3_meta`; legacy `TavernDB_ACU_*` fields
 *   are NEVER modified or deleted.
 */

import type { ChatMessageRecord, Clock, ISqliteEngine, Logger } from '../../core/contracts';
import { NOOP_LOGGER, SYSTEM_CLOCK } from '../../core/contracts';
import type { TableCatalog } from '../../core/table-model';
import { hydrateCatalogToSqlite } from '../sqlite/schema-hydrator';
import {
  UDB_V3_FORMAT_VERSION,
  UdbChatMetaStore,
  UdbV3JournalStore,
  type ChatStateOrigin,
  type CommitFrameOptions,
  type CommitFrameResult,
  type ReplayChatResult,
  type UdbV3ChatMeta,
  type UdbV3VectorMirrorRef,
  type UdbV3VectorPackRef,
} from '../persistence';
import type {
  EnsureSurvivingCheckpointOptions,
  EnsureSurvivingCheckpointResult,
} from '../persistence/journal-store';
import { LegacyChatImporter } from './chat-migrator';
import { normalizeLegacyIsolationCode, type LegacyVectorMirrorInfo } from './legacy-types';

export interface UnifiedChatPersistenceOptions {
  readonly journalStore?: UdbV3JournalStore;
  readonly metaStore?: UdbChatMetaStore;
  readonly legacyImporter?: LegacyChatImporter;
  readonly clock?: Clock;
  readonly logger?: Logger;
}

export interface LoadedChatMetaResult {
  readonly meta: UdbV3ChatMeta | null;
  readonly source: ChatStateOrigin;
}

function mapLegacyVectorMirror(info: LegacyVectorMirrorInfo | null): UdbV3VectorMirrorRef | null {
  if (!info) return null;
  const ref: {
    sourceTableKey: string;
    manifestHash?: string;
    manifestPath?: string;
    vectorRevision?: string;
    packRefs?: readonly UdbV3VectorPackRef[];
  } = {
    sourceTableKey: info.sourceTableKey,
  };
  if (info.manifestHash !== undefined) ref.manifestHash = info.manifestHash;
  if (info.manifestPath !== undefined) ref.manifestPath = info.manifestPath;
  if (info.vectorRevision !== undefined) ref.vectorRevision = info.vectorRevision;
  if (info.packRefs.length > 0) {
    ref.packRefs = info.packRefs.map(pack => ({
      packHash: pack.packHash,
      path: pack.path,
      chunkCount: pack.chunkCount,
      byteLength: pack.byteLength,
    }));
  }
  return ref;
}

/**
 * Instance-scoped persistence facade supporting zero-mutation legacy dual-read
 * and canonical `udb_v3` writes.
 */
export class UnifiedChatPersistence {
  private readonly journalStore: UdbV3JournalStore;
  private readonly metaStore: UdbChatMetaStore;
  private readonly legacyImporter: LegacyChatImporter;
  private readonly clock: Clock;
  private readonly logger: Logger;

  constructor(options: UnifiedChatPersistenceOptions = {}) {
    this.clock = options.clock ?? SYSTEM_CLOCK;
    this.logger = options.logger ?? NOOP_LOGGER;
    this.journalStore = options.journalStore ?? new UdbV3JournalStore({ clock: this.clock, logger: this.logger });
    this.metaStore = options.metaStore ?? new UdbChatMetaStore({ clock: this.clock, logger: this.logger });
    this.legacyImporter = options.legacyImporter ?? new LegacyChatImporter({ clock: this.clock, logger: this.logger });
  }

  /**
   * Loads chat-level metadata from `chat[0].udb_v3_meta`, falling back read-only
   * to legacy `chatMetadata` (authoritative, validated against `*_chatId`) and
   * `chat[0]` scoped config / sheet guides when absent.
   */
  loadChatMeta(
    chat: readonly ChatMessageRecord[],
    chatMetadata?: Record<string, unknown> | null,
    activeChatId?: string | null,
  ): LoadedChatMetaResult {
    // PR-15: an active purge tombstone (per-slot or full-chat via the
    // dedicated `chat[0]` field, which survives `udb_v3_meta` deletion)
    // blocks legacy `chatMetadata` / `TavernDB_ACU_*` resurrection: stale
    // template/guide/flight-mode blobs for suppressed slots are stripped
    // from every meta source before merging.
    const suppressed = this.metaStore.readLegacyTombstones(chat);
    const suppressedSet = new Set<string>(suppressed);
    const v3MetaRaw = this.metaStore.readChatMeta(chat);
    if (v3MetaRaw !== null) {
      const v3Meta = this.metaStore.stripSuppressedSlotsFromMeta(v3MetaRaw, suppressed);
      // A previously written (possibly empty) `udb_v3_meta` must not shadow
      // legacy scoped config / sheet guides that only exist in the
      // authoritative `chatMetadata` or `chat[0]` legacy fields. Merge
      // legacy values into slots/sections the v3 meta is missing; slots the
      // user explicitly cleared (tombstones) stay suppressed.
      const legacyMeta = this.legacyImporter.extractLegacyChatMeta(chat, chatMetadata, activeChatId);
      if (legacyMeta === null) {
        return { meta: v3Meta, source: 'udb_v3' };
      }
      const scopedConfigs: Record<string, Record<string, unknown>> = { ...v3Meta.scopedConfigs };
      for (const [tag, config] of Object.entries(legacyMeta.scopedConfigs)) {
        if (suppressedSet.has(tag)) continue;
        const existing = scopedConfigs[tag];
        scopedConfigs[tag] = existing ? { ...config, ...existing } : { ...config };
      }
      const sheetGuides = { ...v3Meta.sheetGuides };
      for (const [tag, guide] of Object.entries(legacyMeta.sheetGuides)) {
        if (suppressedSet.has(tag)) continue;
        if (!sheetGuides[tag]) {
          sheetGuides[tag] = guide;
        }
      }
      return {
        meta: {
          ...v3Meta,
          scopedConfigs,
          sheetGuides,
          isolationTags: Array.from(new Set([
            ...v3Meta.isolationTags,
            ...legacyMeta.isolationTags.filter(tag => !suppressedSet.has(tag)),
          ])).sort((a, b) => a.localeCompare(b)),
        },
        source: 'udb_v3',
      };
    }

    const legacyMeta = this.legacyImporter.extractLegacyChatMeta(chat, chatMetadata, activeChatId);
    if (legacyMeta !== null) {
      const stripped = this.metaStore.stripSuppressedSlotsFromMeta(legacyMeta, suppressed);
      const hasContent =
        Object.keys(stripped.scopedConfigs).length > 0 ||
        Object.keys(stripped.sheetGuides).length > 0 ||
        stripped.isolationTags.length > 0;
      if (!hasContent) {
        return { meta: null, source: 'empty' };
      }
      return { meta: stripped, source: 'legacy_migrated' };
    }

    return { meta: null, source: 'empty' };
  }

  /**
   * Loads a single isolation slot up to `upToMessageIndex`:
   * - Fast path: `udb_v3` journal replay when valid frames exist.
   * - Fallback: strictly read-only legacy Era 1/2/3 import.
   */
  async loadSlot(
    chat: readonly ChatMessageRecord[],
    isolationKey: string,
    upToMessageIndex?: number,
  ): Promise<ReplayChatResult> {
    const key = normalizeLegacyIsolationCode(isolationKey);

    // Cleared slots stay cleared: a tombstone suppresses legacy fallback
    // even when no `udb_v3` frames remain (purge deleted them + meta).
    if (this.isLegacySuppressed(chat, key)) {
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
        warnings: [],
      };
    }

    let v3Warnings: readonly string[] = [];

    if (this.journalStore.hasV3Frames(chat, key, upToMessageIndex)) {
      const v3Result = this.journalStore.replayUpTo(chat, key, upToMessageIndex);
      if (v3Result.found) {
        return v3Result;
      }
      // P0-13: v3 frames exist in range but none replay — typically the sole
      // snapshot floor was deleted/swiped, orphaning the surviving deltas
      // (replayUpTo already tried the checkpoint backup). Fall back to the
      // legacy frames instead of returning an empty catalog, which the next
      // write would otherwise cement as data loss.
      v3Warnings = v3Result.warnings;
      const legacySlot = await this.legacyImporter.importChatSlot(chat, key, upToMessageIndex);
      if (legacySlot.catalog !== null) {
        const lastSourceIndex = legacySlot.sourceMessageIndices.length > 0
          ? legacySlot.sourceMessageIndices[legacySlot.sourceMessageIndices.length - 1] ?? null
          : null;
        return {
          found: true,
          source: 'legacy_migrated',
          catalog: legacySlot.catalog,
          lastFrameMessageIndex: lastSourceIndex,
          lastSnapshotMessageIndex: lastSourceIndex,
          lastSeq: 0,
          deltasSinceSnapshot: 0,
          framesReplayed: legacySlot.sourceMessageIndices.length,
          vectorMirror: mapLegacyVectorMirror(legacySlot.vectorMirror),
          warnings: [
            ...v3Warnings,
            ...legacySlot.warnings,
            `[UnifiedChatPersistence] udb_v3 frames exist for slot "${key}" but no snapshot could be replayed (snapshot floor lost / orphan deltas); recovered catalog from legacy frames instead of returning empty.`,
          ],
        };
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
        vectorMirror: v3Result.vectorMirror,
        warnings: [
          ...v3Warnings,
          `[UnifiedChatPersistence] udb_v3 frames exist for slot "${key}" but no active snapshot, checkpoint backup, or legacy catalog could be recovered.`,
        ],
      };
    }

    const legacySlot = await this.legacyImporter.importChatSlot(chat, key, upToMessageIndex);
    const combinedWarnings = v3Warnings.length > 0
      ? [...v3Warnings, ...legacySlot.warnings]
      : legacySlot.warnings;
    const vectorMirror = mapLegacyVectorMirror(legacySlot.vectorMirror);

    if (legacySlot.catalog !== null) {
      const lastSourceIndex = legacySlot.sourceMessageIndices.length > 0
        ? legacySlot.sourceMessageIndices[legacySlot.sourceMessageIndices.length - 1] ?? null
        : null;
      return {
        found: true,
        source: 'legacy_migrated',
        catalog: legacySlot.catalog,
        lastFrameMessageIndex: lastSourceIndex,
        lastSnapshotMessageIndex: lastSourceIndex,
        lastSeq: 0,
        deltasSinceSnapshot: 0,
        framesReplayed: legacySlot.sourceMessageIndices.length,
        vectorMirror,
        warnings: combinedWarnings,
      };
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
      vectorMirror,
      warnings: combinedWarnings,
    };
  }

  /**
   * Loads a slot (v3 fast path or legacy read-only fallback) and hydrates it
   * into `engine` when state is found.
   */
  async hydrateSlotToSqlite(
    engine: ISqliteEngine,
    chat: readonly ChatMessageRecord[],
    isolationKey: string,
    upToMessageIndex?: number,
  ): Promise<ReplayChatResult> {
    const result = await this.loadSlot(chat, isolationKey, upToMessageIndex);
    if (result.found && result.catalog !== null) {
      hydrateCatalogToSqlite(engine, result.catalog, { logger: this.logger });
    }
    return result;
  }

  /**
   * Commits `nextCatalog` exclusively to `udb_v3` at `messageIndex`.
   * On first write to a legacy chat lacking `udb_v3_meta`, initializes `udb_v3_meta`
   * with extracted legacy metadata and `migratedFromLegacyAt` without touching any
   * `TavernDB_ACU_*` field.
   */
  commitSlot(
    chat: ChatMessageRecord[],
    messageIndex: number,
    isolationKey: string,
    nextCatalog: TableCatalog,
    options: CommitFrameOptions,
  ): CommitFrameResult {
    const key = normalizeLegacyIsolationCode(isolationKey);
    const chatMetadata = options.chatMetadata ?? null;
    const activeChatId = options.activeChatId ?? null;
    const result = this.journalStore.commitCatalogAtFloor(chat, messageIndex, key, nextCatalog, options);

    if (result.written) {
      const existingMeta = this.metaStore.readChatMeta(chat);
      const hasLegacy = this.legacyImporter.hasLegacyChatData(chat, chatMetadata, activeChatId);
      if (existingMeta === null && hasLegacy) {
        const now = this.clock.now();
        const extractedRaw = this.legacyImporter.extractLegacyChatMeta(chat, chatMetadata, activeChatId);
        // PR-15: never re-merge legacy blobs for tombstoned slots into the
        // freshly initialized v3 meta on first write.
        const extracted = extractedRaw !== null
          ? this.metaStore.stripSuppressedSlotsFromMeta(
              extractedRaw,
              this.metaStore.readLegacyTombstones(chat).filter(slot => slot !== key),
            )
          : null;
        if (extracted === null) {
          // No scoped config / guide exists in either source we could see
          // (authoritative chatMetadata was consulted when provided). Pin a
          // migration marker meta; `loadChatMeta` still merges any legacy
          // fill-missing values, so this cannot permanently shadow config.
          const tagSet = new Set<string>(this.listAllIsolationKeys(chat));
          for (const slot of this.metaStore.readLegacyTombstones(chat)) {
            if (slot !== key) tagSet.delete(slot);
          }
          if (key) {
            tagSet.add(key);
          }
          const meta: UdbV3ChatMeta = {
            v: UDB_V3_FORMAT_VERSION,
            updatedAt: now,
            isolationTags: Array.from(tagSet).sort((a, b) => a.localeCompare(b)),
            scopedConfigs: {},
            sheetGuides: {},
            migratedFromLegacyAt: now,
            legacySuppressedSlots: this.metaStore.readLegacyTombstones(chat).filter(slot => slot !== key),
          };
          this.metaStore.writeChatMeta(chat, meta);
        } else {
          const tagSet = new Set<string>(this.listAllIsolationKeys(chat));
          for (const slot of this.metaStore.readLegacyTombstones(chat)) {
            if (slot !== key) tagSet.delete(slot);
          }
          for (const tag of extracted.isolationTags) {
            tagSet.add(tag);
          }
          if (key) {
            tagSet.add(key);
          }
          const meta: UdbV3ChatMeta = {
            v: UDB_V3_FORMAT_VERSION,
            updatedAt: now,
            isolationTags: Array.from(tagSet).sort((a, b) => a.localeCompare(b)),
            scopedConfigs: extracted.scopedConfigs,
            sheetGuides: extracted.sheetGuides,
            migratedFromLegacyAt: extracted.migratedFromLegacyAt ?? now,
            legacySuppressedSlots: this.metaStore.readLegacyTombstones(chat).filter(slot => slot !== key),
          };
          this.metaStore.writeChatMeta(chat, meta);
        }
      } else if (existingMeta === null && !hasLegacy && key) {
        // Genuinely new chat: registering the tag (meta may stay minimal).
        this.metaStore.registerIsolationTag(chat, key);
      } else if (existingMeta !== null && key) {
        this.metaStore.registerIsolationTag(chat, key);
      }
    }

    return result;
  }

  /** True when the slot was explicitly cleared and legacy fallback is suppressed. */
  isLegacySuppressed(chat: readonly ChatMessageRecord[], isolationKey: string): boolean {
    const key = normalizeLegacyIsolationCode(isolationKey);
    return this.metaStore.isLegacySuppressed(chat, key) || this.journalStore.isLegacySuppressed(chat, key);
  }

  /**
   * Tombstones a slot against legacy resurrection without touching frames.
   * Purge flows should call this (or {@link clearSlot}) before deleting
   * `udb_v3` frames/meta so the cleared state survives reload.
   */
  suppressLegacySlot(chat: ChatMessageRecord[], isolationKey: string): boolean {
    const key = normalizeLegacyIsolationCode(isolationKey);
    return this.metaStore.suppressLegacySlot(chat, key);
  }

  /** Alias for {@link suppressLegacySlot}. */
  markSlotCleared(chat: ChatMessageRecord[], isolationKey: string): boolean {
    return this.suppressLegacySlot(chat, isolationKey);
  }

  /** Removes a slot tombstone (next v3 write would also clear it). */
  unsuppressLegacySlot(chat: ChatMessageRecord[], isolationKey: string): boolean {
    const key = normalizeLegacyIsolationCode(isolationKey);
    return this.metaStore.unsuppressLegacySlot(chat, key);
  }

  /**
   * Clears all `udb_v3` frames for a slot and tombstones it against legacy
   * resurrection. Returns the number of floor envelopes modified.
   */
  clearSlot(chat: ChatMessageRecord[], isolationKey: string): number {
    const key = normalizeLegacyIsolationCode(isolationKey);
    const modified = this.journalStore.clearIsolationSlot(chat, key);
    this.metaStore.suppressLegacySlot(chat, key);
    return modified;
  }

  /** Alias for {@link clearSlot}. */
  purgeIsolationSlot(chat: ChatMessageRecord[], isolationKey: string): number {
    return this.clearSlot(chat, isolationKey);
  }

  /**
   * P0-13: ensures a surviving snapshot base for a slot whose
   * snapshot-carrying floor was deleted/swiped (or is about to be). Deletion
   * and swipe handlers should call this after the host mutation (or with
   * `lostMessageIndices` before it); `loadSlot` itself stays read-only and
   * recovers via checkpoint-backup replay / legacy fallback.
   */
  recoverSlotCheckpoint(
    chat: ChatMessageRecord[],
    isolationKey: string,
    options: EnsureSurvivingCheckpointOptions = {},
  ): EnsureSurvivingCheckpointResult {
    const key = normalizeLegacyIsolationCode(isolationKey);
    return this.journalStore.promoteOrRecoverCheckpoint(chat, key, options);
  }

  /**
   * Lists the sorted union of all isolation keys present in `udb_v3` frames,
   * `udb_v3_meta.isolationTags`, and legacy `TavernDB_ACU_*` chat data.
   */
  listAllIsolationKeys(chat: readonly ChatMessageRecord[]): string[] {
    const keys = new Set<string>();
    for (const key of this.journalStore.listIsolationKeys(chat)) {
      keys.add(key);
    }
    for (const key of this.metaStore.listIsolationTags(chat)) {
      keys.add(key);
    }
    for (const key of this.legacyImporter.listLegacyIsolationKeys(chat)) {
      keys.add(key);
    }
    return Array.from(keys).sort((a, b) => a.localeCompare(b));
  }
}
