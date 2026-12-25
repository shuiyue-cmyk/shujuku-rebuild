/**
 * infra/persistence/chat-meta-store.ts — Chat-level `udb_v3_meta` anchor store
 * attached to `chat[0].udb_v3_meta`.
 *
 * Pure class with injected clock/logger dependencies. Zero mutable globals.
 */

import { NOOP_LOGGER, SYSTEM_CLOCK } from '../../core/contracts';
import type { ChatMessageRecord, Clock, Logger } from '../../core/contracts';
import { deepCloneValue, isPlainObject } from './codec';
import { UDB_V3_CHAT_META_FIELD, UDB_V3_FORMAT_VERSION } from './types';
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
        const entry = raw.scopedConfigs[key];
        if (isPlainObject(entry)) {
          scopedConfigs[key] = deepCloneValue(entry);
        }
      }
    }

    const sheetGuides: Record<string, UdbV3ChatSheetGuide> = {};
    if (isPlainObject(raw.sheetGuides)) {
      for (const key of Object.keys(raw.sheetGuides)) {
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
    } = {
      v: UDB_V3_FORMAT_VERSION,
      updatedAt: meta.updatedAt,
      isolationTags: normalizeTagList(meta.isolationTags),
      scopedConfigs: deepCloneValue(meta.scopedConfigs),
      sheetGuides: deepCloneValue(meta.sheetGuides),
    };

    if (
      typeof meta.migratedFromLegacyAt === 'number' &&
      Number.isFinite(meta.migratedFromLegacyAt)
    ) {
      cloned.migratedFromLegacyAt = meta.migratedFromLegacyAt;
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
