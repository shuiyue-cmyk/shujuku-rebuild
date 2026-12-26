/**
 * infra/persistence/chat-meta-store.ts — Chat-level `udb_v3_meta` anchor store
 * attached to `chat[0].udb_v3_meta`.
 *
 * Pure class with injected clock/logger dependencies. Zero mutable globals.
 */

import { NOOP_LOGGER, SYSTEM_CLOCK } from '../../core/contracts';
import type { ChatMessageRecord, Clock, Logger } from '../../core/contracts';
import { deepCloneValue, isPlainObject } from './codec';
import {
  UDB_V3_CHAT_META_FIELD,
  UDB_V3_FORMAT_VERSION,
  UDB_V3_LEGACY_TOMBSTONE_FIELD,
} from './types';
import type { UdbV3ChatMeta, UdbV3ChatSheetGuide, UdbV3SheetGuideEntry } from './types';

export interface UdbChatMetaStoreOptions {
  readonly clock?: Clock;
  readonly logger?: Logger;
}

function isValidSheetGuideEntry(value: unknown): value is UdbV3SheetGuideEntry {
  if (!isPlainObject(value)) return false;
  return (
    typeof value.sheetKey === 'string' &&
    typeof value.uid === 'string' &&
    typeof value.name === 'string' &&
    Array.isArray(value.headers)
  );
}

function isValidChatSheetGuide(value: unknown): value is UdbV3ChatSheetGuide {
  if (!isPlainObject(value)) return false;
  if (typeof value.version !== 'number' || !Number.isFinite(value.version)) return false;
  if (typeof value.updatedAt !== 'number' || !Number.isFinite(value.updatedAt)) return false;
  if (!Array.isArray(value.sheets)) return false;
  return value.sheets.every(entry => isValidSheetGuideEntry(entry));
}

const DANGEROUS_META_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

function isDangerousMetaKey(key: string): boolean {
  return DANGEROUS_META_KEYS.has(key);
}

function filterDangerousKeyRecord<T>(record: Readonly<Record<string, T>>): Record<string, T> {
  const out: Record<string, T> = {};
  for (const key of Object.keys(record)) {
    if (isDangerousMetaKey(key)) continue;
    out[key] = record[key] as T;
  }
  return out;
}

function normalizeTagList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
}

/** Like {@link normalizeTagList} but keeps the default slot `''`. */
function normalizeSlotList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
}

export class UdbChatMetaStore {
  private readonly clock: Clock;
  private readonly logger: Logger;

  constructor(options: UdbChatMetaStoreOptions = {}) {
    this.clock = options.clock ?? SYSTEM_CLOCK;
    this.logger = options.logger ?? NOOP_LOGGER;
  }

  normalizeIsolationKey(code?: string | null): string {
    if (code === undefined || code === null) {
      return '';
    }
    return String(code).trim();
  }

  readChatMeta(chat: readonly ChatMessageRecord[]): UdbV3ChatMeta | null {
    if (!Array.isArray(chat) || chat.length === 0) {
      return null;
    }
    const anchor = chat[0];
    if (!anchor || typeof anchor !== 'object') {
      return null;
    }
    const raw = anchor[UDB_V3_CHAT_META_FIELD];
    if (raw === undefined || raw === null) {
      return null;
    }
    if (!isPlainObject(raw)) {
      this.logger.warn('[UdbChatMetaStore] Invalid udb_v3_meta: expected plain object.');
      return null;
    }
    if (raw.v !== UDB_V3_FORMAT_VERSION) {
      this.logger.warn(
        `[UdbChatMetaStore] Unsupported udb_v3_meta version: ${String(raw.v)}.`,
      );
      return null;
    }
    if (typeof raw.updatedAt !== 'number' || !Number.isFinite(raw.updatedAt)) {
      this.logger.warn('[UdbChatMetaStore] Invalid udb_v3_meta.updatedAt timestamp.');
      return null;
    }

    const scopedConfigs: Record<string, Record<string, unknown>> = {};
    if (isPlainObject(raw.scopedConfigs)) {
      for (const key of Object.keys(raw.scopedConfigs)) {
        if (isDangerousMetaKey(key)) continue;
        const entry = raw.scopedConfigs[key];
        if (isPlainObject(entry)) {
          scopedConfigs[key] = deepCloneValue(entry);
        }
      }
    }

    const sheetGuides: Record<string, UdbV3ChatSheetGuide> = {};
    if (isPlainObject(raw.sheetGuides)) {
      for (const key of Object.keys(raw.sheetGuides)) {
        if (isDangerousMetaKey(key)) continue;
        const entry = raw.sheetGuides[key];
        if (isValidChatSheetGuide(entry)) {
          sheetGuides[key] = deepCloneValue(entry);
        }
      }
    }

    const meta: {
      v: typeof UDB_V3_FORMAT_VERSION;
      updatedAt: number;
      isolationTags: string[];
      scopedConfigs: Record<string, Record<string, unknown>>;
      sheetGuides: Record<string, UdbV3ChatSheetGuide>;
      migratedFromLegacyAt?: number;
      legacySuppressedSlots?: string[];
    } = {
      v: UDB_V3_FORMAT_VERSION,
      updatedAt: raw.updatedAt,
      isolationTags: normalizeTagList(raw.isolationTags),
      scopedConfigs,
      sheetGuides,
    };

    if (
      typeof raw.migratedFromLegacyAt === 'number' &&
      Number.isFinite(raw.migratedFromLegacyAt)
    ) {
      meta.migratedFromLegacyAt = raw.migratedFromLegacyAt;
    }

    // Tombstones live in the meta field and, for purge-survival, also in the
    // dedicated `chat[0]` field; accept either (plus legacy aliases on read).
    const suppressed = new Set<string>([
      ...normalizeSlotList(raw.legacySuppressedSlots),
      ...normalizeSlotList(raw.clearedSlots),
      ...normalizeSlotList(raw.legacySuppressedIsolationKeys),
      ...this.readSeparateTombstoneList(chat),
    ]);
    if (suppressed.size > 0) {
      meta.legacySuppressedSlots = Array.from(suppressed).sort();
    }

    return meta;
  }

  writeChatMeta(chat: ChatMessageRecord[], meta: UdbV3ChatMeta): boolean {
    if (!Array.isArray(chat) || chat.length === 0) {
      return false;
    }
    const anchor = chat[0];
    if (!anchor || typeof anchor !== 'object') {
      return false;
    }

    const cloned: {
      v: typeof UDB_V3_FORMAT_VERSION;
      updatedAt: number;
      isolationTags: string[];
      scopedConfigs: Record<string, Record<string, unknown>>;
      sheetGuides: Record<string, UdbV3ChatSheetGuide>;
      migratedFromLegacyAt?: number;
      legacySuppressedSlots?: string[];
    } = {
      v: UDB_V3_FORMAT_VERSION,
      updatedAt: meta.updatedAt,
      isolationTags: normalizeTagList(meta.isolationTags),
      scopedConfigs: deepCloneValue(filterDangerousKeyRecord(meta.scopedConfigs)),
      sheetGuides: deepCloneValue(filterDangerousKeyRecord(meta.sheetGuides)),
    };

    if (
      typeof meta.migratedFromLegacyAt === 'number' &&
      Number.isFinite(meta.migratedFromLegacyAt)
    ) {
      cloned.migratedFromLegacyAt = meta.migratedFromLegacyAt;
    }

    // Preserve existing tombstones unless the caller explicitly supplied a
    // replacement list, so generic meta rewrites never resurrect legacy data.
    const nextSuppressed = meta.legacySuppressedSlots !== undefined
      ? normalizeSlotList(meta.legacySuppressedSlots)
      : normalizeSlotList(this.readChatMeta(chat)?.legacySuppressedSlots ?? this.readSeparateTombstoneList(chat));
    if (nextSuppressed.length > 0) {
      cloned.legacySuppressedSlots = nextSuppressed;
    }

    anchor[UDB_V3_CHAT_META_FIELD] = cloned;
    return true;
  }

  private readOrCreateMeta(chat: readonly ChatMessageRecord[]): UdbV3ChatMeta {
    const existing = this.readChatMeta(chat);
    if (existing) {
      return existing;
    }
    return {
      v: UDB_V3_FORMAT_VERSION,
      updatedAt: this.clock.now(),
      isolationTags: [],
      scopedConfigs: {},
      sheetGuides: {},
    };
  }

  getScopedConfig(
    chat: readonly ChatMessageRecord[],
    isolationKey?: string | null,
  ): Record<string, unknown> | null {
    const meta = this.readChatMeta(chat);
    if (!meta) return null;
    const key = this.normalizeIsolationKey(isolationKey);
    const config = meta.scopedConfigs[key];
    return config ? deepCloneValue(config) : null;
  }

  setScopedConfig(
    chat: ChatMessageRecord[],
    isolationKey: string | null | undefined,
    config: Readonly<Record<string, unknown>>,
  ): boolean {
    if (!Array.isArray(chat) || chat.length === 0 || !chat[0]) {
      return false;
    }
    const key = this.normalizeIsolationKey(isolationKey);
    const current = this.readOrCreateMeta(chat);
    const next: UdbV3ChatMeta = {
      ...current,
      updatedAt: this.clock.now(),
      scopedConfigs: {
        ...current.scopedConfigs,
        [key]: deepCloneValue(config),
      },
    };
    return this.writeChatMeta(chat, next);
  }

  getSheetGuide(
    chat: readonly ChatMessageRecord[],
    isolationKey?: string | null,
  ): UdbV3ChatSheetGuide | null {
    const meta = this.readChatMeta(chat);
    if (!meta) return null;
    const key = this.normalizeIsolationKey(isolationKey);
    const guide = meta.sheetGuides[key];
    return guide ? deepCloneValue(guide) : null;
  }

  setSheetGuide(
    chat: ChatMessageRecord[],
    isolationKey: string | null | undefined,
    guide: UdbV3ChatSheetGuide,
  ): boolean {
    if (!Array.isArray(chat) || chat.length === 0 || !chat[0]) {
      return false;
    }
    const key = this.normalizeIsolationKey(isolationKey);
    const current = this.readOrCreateMeta(chat);
    const next: UdbV3ChatMeta = {
      ...current,
      updatedAt: this.clock.now(),
      sheetGuides: {
        ...current.sheetGuides,
        [key]: deepCloneValue(guide),
      },
    };
    return this.writeChatMeta(chat, next);
  }

  registerIsolationTag(chat: ChatMessageRecord[], isolationKey: string | null | undefined): boolean {
    if (!Array.isArray(chat) || chat.length === 0 || !chat[0]) {
      return false;
    }
    const key = this.normalizeIsolationKey(isolationKey);
    if (!key) {
      return false;
    }
    const current = this.readOrCreateMeta(chat);
    if (current.isolationTags.includes(key)) {
      return true;
    }
    const next: UdbV3ChatMeta = {
      ...current,
      updatedAt: this.clock.now(),
      isolationTags: [...current.isolationTags, key],
    };
    return this.writeChatMeta(chat, next);
  }

  listIsolationTags(chat: readonly ChatMessageRecord[]): string[] {
    const meta = this.readChatMeta(chat);
    if (!meta) return [];
    return meta.isolationTags.slice();
  }

  private readSeparateTombstoneList(chat: readonly ChatMessageRecord[]): string[] {
    if (!Array.isArray(chat) || chat.length === 0) return [];
    const anchor = chat[0];
    if (!anchor || typeof anchor !== 'object') return [];
    return normalizeSlotList(anchor[UDB_V3_LEGACY_TOMBSTONE_FIELD]);
  }

  private writeSeparateTombstoneList(chat: ChatMessageRecord[], slots: readonly string[]): void {
    if (!Array.isArray(chat) || chat.length === 0) return;
    const anchor = chat[0];
    if (!anchor || typeof anchor !== 'object') return;
    const normalized = normalizeSlotList(slots);
    if (normalized.length === 0) {
      delete anchor[UDB_V3_LEGACY_TOMBSTONE_FIELD];
    } else {
      anchor[UDB_V3_LEGACY_TOMBSTONE_FIELD] = normalized;
    }
  }

  /** Union of tombstoned isolation slots from both storage locations. */
  readLegacyTombstones(chat: readonly ChatMessageRecord[]): string[] {
    const fromMeta = normalizeSlotList(this.readChatMeta(chat)?.legacySuppressedSlots);
    const merged = new Set<string>([...fromMeta, ...this.readSeparateTombstoneList(chat)]);
    return Array.from(merged).sort();
  }

  isLegacySuppressed(chat: readonly ChatMessageRecord[], isolationKey?: string | null): boolean {
    const key = this.normalizeIsolationKey(isolationKey);
    return this.readLegacyTombstones(chat).includes(key);
  }

  /**
   * PR-15: returns a copy of `meta` with every tombstoned slot's scoped
   * config, sheet guide, and isolation tag removed. Used by loaders so a
   * hard purge cannot resurrect stale legacy template/guide/flight-mode
   * blobs when they are merged back into v3 meta. The tombstone list itself
   * is preserved (union of the meta's own list and `suppressed`).
   */
  stripSuppressedSlotsFromMeta(
    meta: UdbV3ChatMeta,
    suppressed: readonly string[],
  ): UdbV3ChatMeta {
    const suppressedSet = new Set(normalizeSlotList(suppressed));
    if (suppressedSet.size === 0) {
      return meta;
    }
    const scopedConfigs: Record<string, Record<string, unknown>> = {};
    for (const [slot, config] of Object.entries(meta.scopedConfigs)) {
      if (!suppressedSet.has(slot)) {
        scopedConfigs[slot] = config;
      }
    }
    const sheetGuides: Record<string, UdbV3ChatSheetGuide> = {};
    for (const [slot, guide] of Object.entries(meta.sheetGuides)) {
      if (!suppressedSet.has(slot)) {
        sheetGuides[slot] = guide;
      }
    }
    const mergedSuppressed = new Set<string>([
      ...normalizeSlotList(meta.legacySuppressedSlots),
      ...suppressedSet,
    ]);
    return {
      ...meta,
      isolationTags: meta.isolationTags.filter(tag => !suppressedSet.has(tag)),
      scopedConfigs,
      sheetGuides,
      legacySuppressedSlots: Array.from(mergedSuppressed).sort(),
    };
  }

  /** Strips every actively tombstoned slot from `meta` (see {@link stripSuppressedSlotsFromMeta}). */
  filterChatMetaForTombstones(
    chat: readonly ChatMessageRecord[],
    meta: UdbV3ChatMeta,
  ): UdbV3ChatMeta {
    return this.stripSuppressedSlotsFromMeta(meta, this.readLegacyTombstones(chat));
  }

  /**
   * Records a cleared-slot tombstone in both `udb_v3_meta` and the dedicated
   * `chat[0]` field (survives meta deletion). Loaders must not fall back to
   * legacy data for suppressed slots until a new v3 frame is written.
   */
  suppressLegacySlot(chat: ChatMessageRecord[], isolationKey: string | null | undefined): boolean {
    if (!Array.isArray(chat) || chat.length === 0 || !chat[0]) {
      return false;
    }
    const key = this.normalizeIsolationKey(isolationKey);
    const current = this.readOrCreateMeta(chat);
    const merged = new Set<string>([
      ...normalizeSlotList(current.legacySuppressedSlots),
      ...this.readSeparateTombstoneList(chat),
      key,
    ]);
    // PR-15: purging a slot also drops its v3 scoped config / sheet guide so
    // the cleared template/guide state cannot resurrect through the meta
    // merge on the next load; the tombstone blocks legacy re-extraction.
    const scopedConfigs: Record<string, Record<string, unknown>> = {};
    for (const [slot, config] of Object.entries(current.scopedConfigs)) {
      if (slot !== key) {
        scopedConfigs[slot] = config;
      }
    }
    const sheetGuides: Record<string, UdbV3ChatSheetGuide> = {};
    for (const [slot, guide] of Object.entries(current.sheetGuides)) {
      if (slot !== key) {
        sheetGuides[slot] = guide;
      }
    }
    const next: UdbV3ChatMeta = {
      ...current,
      updatedAt: this.clock.now(),
      isolationTags: current.isolationTags.filter(tag => tag !== key),
      scopedConfigs,
      sheetGuides,
      legacySuppressedSlots: Array.from(merged).sort(),
    };
    const wroteMeta = this.writeChatMeta(chat, next);
    this.writeSeparateTombstoneList(chat, Array.from(merged).sort());
    return wroteMeta;
  }

  /** Removes a slot tombstone (a fresh v3 write supersedes the suppression). */
  unsuppressLegacySlot(chat: ChatMessageRecord[], isolationKey: string | null | undefined): boolean {
    if (!Array.isArray(chat) || chat.length === 0 || !chat[0]) {
      return false;
    }
    const key = this.normalizeIsolationKey(isolationKey);
    const remaining = this.readLegacyTombstones(chat).filter(slot => slot !== key);
    this.writeSeparateTombstoneList(chat, remaining);
    const current = this.readChatMeta(chat);
    if (current) {
      const next: UdbV3ChatMeta = {
        ...current,
        updatedAt: this.clock.now(),
        legacySuppressedSlots: remaining,
      };
      return this.writeChatMeta(chat, next);
    }
    return true;
  }

  markMigratedFromLegacy(chat: ChatMessageRecord[], timestamp?: number): boolean {
    if (!Array.isArray(chat) || chat.length === 0 || !chat[0]) {
      return false;
    }
    const current = this.readOrCreateMeta(chat);
    const migratedAt = timestamp ?? this.clock.now();
    const next: UdbV3ChatMeta = {
      ...current,
      updatedAt: this.clock.now(),
      migratedFromLegacyAt: migratedAt,
    };
    return this.writeChatMeta(chat, next);
  }
}
