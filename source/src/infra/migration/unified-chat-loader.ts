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
    const v3Meta = this.metaStore.readChatMeta(chat);
    if (v3Meta !== null) {
      return { meta: v3Meta, source: 'udb_v3' };
    }

    const legacyMeta = this.legacyImporter.extractLegacyChatMeta(chat, chatMetadata, activeChatId);
    if (legacyMeta !== null) {
      return { meta: legacyMeta, source: 'legacy_migrated' };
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
    let v3Warnings: readonly string[] = [];

    if (this.journalStore.hasV3Frames(chat, key)) {
      const v3Result = this.journalStore.replayUpTo(chat, key, upToMessageIndex);
      if (v3Result.found) {
        return v3Result;
      }
      v3Warnings = v3Result.warnings;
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
    const result = this.journalStore.commitCatalogAtFloor(chat, messageIndex, key, nextCatalog, options);

    if (result.written) {
      const existingMeta = this.metaStore.readChatMeta(chat);
      if (existingMeta === null && this.legacyImporter.hasLegacyChatData(chat)) {
        const now = this.clock.now();
        const extracted = this.legacyImporter.extractLegacyChatMeta(chat);
        const tagSet = new Set<string>(this.listAllIsolationKeys(chat));
        if (extracted) {
          for (const tag of extracted.isolationTags) {
            tagSet.add(tag);
          }
        }
        if (key) {
          tagSet.add(key);
        }
        const meta: UdbV3ChatMeta = {
          v: UDB_V3_FORMAT_VERSION,
          updatedAt: now,
          isolationTags: Array.from(tagSet).sort((a, b) => a.localeCompare(b)),
          scopedConfigs: extracted ? extracted.scopedConfigs : {},
          sheetGuides: extracted ? extracted.sheetGuides : {},
          migratedFromLegacyAt: extracted?.migratedFromLegacyAt ?? now,
        };
        this.metaStore.writeChatMeta(chat, meta);
      } else if (key) {
        this.metaStore.registerIsolationTag(chat, key);
      }
    }

    return result;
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
