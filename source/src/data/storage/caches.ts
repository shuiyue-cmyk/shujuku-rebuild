/**
 * Disposable browser-side caches and vector index file persistence.
 *
 * - `OptimizationCacheStore`: window + localStorage caches for content optimization chains.
 * - `VectorHotCache`, `VectorTempCache`: bounded LRU in-memory caches (never authoritative).
 * - `VectorStFilesStorage`: vector index JSON persistence over host `/api/files/*`
 *   endpoints, falling back to bounded storage only when no fetch implementation exists.
 */

import {
  AUTO_OPTIMIZATION_PROCESSED_LIMIT,
  AUTO_TABLE_FILL_PROCESSED_LIMIT,
  AUTO_TABLE_FILL_PROCESSED_STORAGE_KEY,
  AUTO_TABLE_FILL_PROCESSED_WINDOW_KEY,
  CONTENT_OPTIMIZATION_PROCESSED_STORAGE_KEY,
  CONTENT_OPTIMIZATION_PROCESSED_WINDOW_KEY,
  OPTIMIZATION_BASE_STORAGE_KEY,
  OPTIMIZATION_BASE_WINDOW_KEY,
  VECTOR_CONTENT_PACK_PATH_V2_PREFIX,
  VECTOR_FETCH_TIMEOUT_MS,
  VECTOR_HOT_CACHE_MAX_BYTES,
  VECTOR_MIRROR_MANIFEST_PATH_V2_PREFIX,
  VECTOR_OBJECT_PATH_MAX_LENGTH,
  VECTOR_REGISTRY_PATH,
  VECTOR_SNAPSHOT_PATH_V2_PREFIX,
  VECTOR_TEMP_CACHE_MAX_BYTES,
} from '../../core/constants';
import type {
  AutoChainKind,
  AutoChainProcessedRecord,
  OptimizationCacheRecord,
  VectorIndexRecord,
  VectorIndexScope,
} from '../../core/types/vector';
import { createSerialQueue } from '../../core/utils/concurrency';
import { logDebug, logWarn } from '../../core/utils/logger';
import { sha256Hex } from '../../core/utils/sha256';

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

type WindowCacheHost = Record<string, unknown>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isIntegerNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value);
}

function normalizeErrorMessage(error: unknown): string {
  const record = error as { message?: unknown } | null;
  return String(record?.message || error || '未知错误');
}

function resolveDefaultWindow(): WindowCacheHost {
  const globalObject = globalThis as typeof globalThis & { window?: WindowCacheHost };
  return globalObject.window ?? (globalObject as unknown as WindowCacheHost);
}

function resolveDefaultStorage(): StorageLike | null {
  try {
    const candidate = (globalThis as typeof globalThis & { localStorage?: StorageLike }).localStorage;
    if (candidate
      && typeof candidate.getItem === 'function'
      && typeof candidate.setItem === 'function'
      && typeof candidate.removeItem === 'function') {
      return candidate;
    }
  } catch {
    // Sandboxed environments may throw on localStorage access.
  }
  return null;
}

function getHostContext(): { getRequestHeaders?: () => Record<string, string> } | undefined {
  const global = globalThis as typeof globalThis & {
    SillyTavern?: { getContext?: () => unknown };
  };
  try {
    const context = global.SillyTavern?.getContext?.();
    return context && typeof context === 'object' ? (context as { getRequestHeaders?: () => Record<string, string> }) : undefined;
  } catch {
    return undefined;
  }
}

// ─── Content optimization / auto-chain cache ──────────────────────────────

export interface OptimizationCacheStoreOptions {
  window?: WindowCacheHost | null;
  storage?: StorageLike | null;
  now?: () => number;
  limits?: Partial<Record<AutoChainKind, number>>;
}

interface ProcessedChainConfig {
  chain: AutoChainKind;
  windowKey: string;
  storageKey: string;
  label: string;
  requireContentHash: boolean;
  limit: number;
}

export type AutoChainProcessedInput = Partial<Omit<AutoChainProcessedRecord, 'messageId'>> & {
  messageId: string | number | null | undefined;
};

export class OptimizationCacheStore {
  private readonly windowHost: WindowCacheHost | null;
  private readonly storage: StorageLike | null;
  private readonly nowFn: () => number;
  private readonly chains: Record<AutoChainKind, ProcessedChainConfig>;

  constructor(options: OptimizationCacheStoreOptions = {}) {
    this.windowHost = options.window === undefined ? resolveDefaultWindow() : options.window;
    this.storage = options.storage === undefined ? resolveDefaultStorage() : options.storage;
    this.nowFn = options.now ?? Date.now;
    this.chains = {
      content_replacement: {
        chain: 'content_replacement',
        windowKey: CONTENT_OPTIMIZATION_PROCESSED_WINDOW_KEY,
        storageKey: CONTENT_OPTIMIZATION_PROCESSED_STORAGE_KEY,
        label: '正文自动替换',
        requireContentHash: true,
        limit: options.limits?.content_replacement ?? AUTO_OPTIMIZATION_PROCESSED_LIMIT,
      },
      auto_table_fill: {
        chain: 'auto_table_fill',
        windowKey: AUTO_TABLE_FILL_PROCESSED_WINDOW_KEY,
        storageKey: AUTO_TABLE_FILL_PROCESSED_STORAGE_KEY,
        label: '自动填表',
        requireContentHash: false,
        limit: options.limits?.auto_table_fill ?? AUTO_TABLE_FILL_PROCESSED_LIMIT,
      },
    };
  }

  private resolveChain(chain: unknown): ProcessedChainConfig {
    return chain === 'auto_table_fill' ? this.chains.auto_table_fill : this.chains.content_replacement;
  }

  private readStorage(key: string): string | null {
    if (!this.storage) return null;
    try {
      return this.storage.getItem(key);
    } catch (error) {
      logDebug('[优化缓存] 读取 localStorage 失败:', error);
      return null;
    }
  }

  private writeStorage(key: string, value: string): void {
    if (!this.storage) return;
    try {
      this.storage.setItem(key, value);
    } catch (error) {
      logDebug('[优化缓存] 写入 localStorage 失败:', error);
    }
  }

  private removeStorage(key: string): void {
    if (!this.storage) return;
    try {
      this.storage.removeItem(key);
    } catch (error) {
      logDebug('[优化缓存] 删除 localStorage 缓存失败:', error);
    }
  }

  saveBase(record: OptimizationCacheRecord): void {
    if (this.windowHost) {
      try {
        this.windowHost[OPTIMIZATION_BASE_WINDOW_KEY] = record;
      } catch (error) {
        logDebug('[正文优化] 写入浏览器侧正文优化基础缓存失败（window）:', error);
      }
    }
    try {
      this.writeStorage(OPTIMIZATION_BASE_STORAGE_KEY, JSON.stringify(record));
    } catch (error) {
      logDebug('[正文优化] 写入浏览器侧正文优化基础缓存失败（localStorage）:', error);
    }
  }

  loadBase(): OptimizationCacheRecord | null {
    if (this.windowHost) {
      try {
        const cached = this.windowHost[OPTIMIZATION_BASE_WINDOW_KEY];
        if (isRecord(cached) && cached.baseContent) return cached as unknown as OptimizationCacheRecord;
      } catch (error) {
        logDebug('[正文优化] 读取浏览器侧正文优化基础缓存失败（window）:', error);
      }
    }
    try {
      const raw = this.readStorage(OPTIMIZATION_BASE_STORAGE_KEY);
      if (raw) {
        const parsed: unknown = JSON.parse(raw);
        if (isRecord(parsed) && parsed.baseContent) return parsed as unknown as OptimizationCacheRecord;
      }
    } catch (error) {
      logDebug('[正文优化] 读取浏览器侧正文优化基础缓存失败（localStorage）:', error);
    }
    return null;
  }

  clearBase(): void {
    if (this.windowHost) {
      try {
        delete this.windowHost[OPTIMIZATION_BASE_WINDOW_KEY];
      } catch (error) {
        logDebug('[正文优化] 清理浏览器侧正文优化基础缓存失败（window）:', error);
      }
    }
    this.removeStorage(OPTIMIZATION_BASE_STORAGE_KEY);
  }

  private normalizeProcessedEntry(config: ProcessedChainConfig, raw: unknown): AutoChainProcessedRecord | null {
    if (!isRecord(raw)) return null;
    const messageIdRaw = raw.messageId;
    if (messageIdRaw === null || messageIdRaw === undefined || messageIdRaw === '') return null;
    const contentHash = typeof raw.contentHash === 'string' ? raw.contentHash : '';
    if (config.requireContentHash && !contentHash) return null;
    return {
      chain: config.chain,
      messageIndex: isIntegerNumber(raw.messageIndex) ? raw.messageIndex : -1,
      messageId: String(messageIdRaw),
      contentHash,
      chatKey: typeof raw.chatKey === 'string' ? raw.chatKey : '',
      updatedAt: typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) ? raw.updatedAt : 0,
    };
  }

  trimProcessed(chain: AutoChainKind, entries: unknown, limit?: number): AutoChainProcessedRecord[] {
    const config = this.resolveChain(chain);
    const list = Array.isArray(entries) ? entries : [];
    const byMessageId = new Map<string, AutoChainProcessedRecord>();
    for (const raw of list) {
      const entry = this.normalizeProcessedEntry(config, raw);
      if (!entry) continue;
      const existing = byMessageId.get(entry.messageId);
      if (!existing || entry.updatedAt >= existing.updatedAt) byMessageId.set(entry.messageId, entry);
    }
    const configuredLimit = isIntegerNumber(limit) && limit > 0 ? limit : config.limit;
    return Array.from(byMessageId.values())
      .sort((left, right) => right.updatedAt - left.updatedAt)
      .slice(0, configuredLimit);
  }

  saveProcessed(chain: AutoChainKind, entries: unknown): AutoChainProcessedRecord[] {
    const config = this.resolveChain(chain);
    const normalized = this.trimProcessed(config.chain, entries);
    const payload = { entries: normalized, updatedAt: this.nowFn() };
    if (this.windowHost) {
      try {
        this.windowHost[config.windowKey] = payload;
      } catch (error) {
        logDebug(`[${config.label}] 写入浏览器侧自动链已处理集合失败（window）:`, error);
      }
    }
    try {
      this.writeStorage(config.storageKey, JSON.stringify(payload));
    } catch (error) {
      logDebug(`[${config.label}] 写入浏览器侧自动链已处理集合失败（localStorage）:`, error);
    }
    return normalized;
  }

  loadProcessed(chain: AutoChainKind): AutoChainProcessedRecord[] {
    const config = this.resolveChain(chain);
    if (this.windowHost) {
      try {
        const cached = this.windowHost[config.windowKey];
        if (isRecord(cached) && Array.isArray(cached.entries) && cached.entries.length > 0) {
          return this.trimProcessed(config.chain, cached.entries);
        }
      } catch (error) {
        logDebug(`[${config.label}] 读取浏览器侧自动链已处理集合失败（window）:`, error);
      }
    }
    try {
      const raw = this.readStorage(config.storageKey);
      if (raw) {
        const parsed: unknown = JSON.parse(raw);
        if (isRecord(parsed) && Array.isArray(parsed.entries) && parsed.entries.length > 0) {
          return this.trimProcessed(config.chain, parsed.entries);
        }
      }
    } catch (error) {
      logDebug(`[${config.label}] 读取浏览器侧自动链已处理集合失败（localStorage）:`, error);
    }
    return [];
  }

  findProcessed(
    chain: AutoChainKind,
    messageId: string | number | null | undefined,
    chatKey = '',
  ): AutoChainProcessedRecord | null {
    if (messageId === null || messageId === undefined || messageId === '') return null;
    const config = this.resolveChain(chain);
    const target = String(messageId);
    const currentChatKey = typeof chatKey === 'string' ? chatKey : '';
    for (const entry of this.loadProcessed(config.chain)) {
      if (entry.messageId !== target) continue;
      if (currentChatKey && entry.chatKey && currentChatKey !== entry.chatKey) continue;
      return entry;
    }
    return null;
  }

  recordProcessed(chain: AutoChainKind, payload: AutoChainProcessedInput): AutoChainProcessedRecord | null {
    const config = this.resolveChain(chain);
    const entry = this.normalizeProcessedEntry(config, {
      ...payload,
      updatedAt: payload.updatedAt ?? this.nowFn(),
    });
    if (!entry) return null;
    const next = this.trimProcessed(config.chain, [entry, ...this.loadProcessed(config.chain)]);
    this.saveProcessed(config.chain, next);
    return entry;
  }

  removeProcessedByMessageId(
    chain: AutoChainKind,
    messageId: string | number | null | undefined,
    chatKey = '',
  ): number {
    if (messageId === null || messageId === undefined || messageId === '') return 0;
    const config = this.resolveChain(chain);
    const target = String(messageId);
    const currentChatKey = typeof chatKey === 'string' ? chatKey : '';
    const entries = this.loadProcessed(config.chain);
    const kept = entries.filter((entry) => {
      if (entry.messageId !== target) return true;
      if (currentChatKey && entry.chatKey && currentChatKey !== entry.chatKey) return true;
      return false;
    });
    const removed = entries.length - kept.length;
    if (removed > 0) this.saveProcessed(config.chain, kept);
    return removed;
  }

  removeProcessedForMessage(
    messageId: string | number | null | undefined,
    chatKey = '',
  ): Record<AutoChainKind, number> {
    return {
      content_replacement: this.removeProcessedByMessageId('content_replacement', messageId, chatKey),
      auto_table_fill: this.removeProcessedByMessageId('auto_table_fill', messageId, chatKey),
    };
  }

  clearProcessed(chain: AutoChainKind): void {
    const config = this.resolveChain(chain);
    if (this.windowHost) {
      try {
        delete this.windowHost[config.windowKey];
      } catch (error) {
        logDebug(`[${config.label}] 清空浏览器侧自动链已处理集合失败（window）:`, error);
      }
    }
    this.removeStorage(config.storageKey);
  }
}

// ─── Shared byte-budgeted LRU ─────────────────────────────────────────────

function utf8Encode(text: string): Uint8Array {
  if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(text);
  const bytes: number[] = [];
  for (let index = 0; index < text.length; index += 1) {
    let code = text.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const low = text.charCodeAt(index + 1);
      if (low >= 0xdc00 && low <= 0xdfff) {
        code = 0x10000 + ((code - 0xd800) << 10) + (low - 0xdc00);
        index += 1;
      } else {
        code = 0xfffd;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      code = 0xfffd;
    }
    if (code < 0x80) bytes.push(code);
    else if (code < 0x800) bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    else if (code < 0x10000) bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    else bytes.push(0xf0 | (code >> 18), 0x80 | ((code >> 12) & 0x3f), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
  }
  return Uint8Array.from(bytes);
}

function utf8ByteLength(text: string): number {
  return utf8Encode(text).length;
}

function estimateJsonByteSize(value: unknown): number {
  let json: string;
  try {
    json = JSON.stringify(value) ?? '';
  } catch {
    json = String(value);
  }
  return utf8ByteLength(json);
}

interface ByteLruEntry<T> {
  key: string;
  value: T;
  bytes: number;
  meta: Record<string, string>;
  createdAt: number;
  lastAccessAt: number;
  expiresAt: number | null;
}

interface ByteLruCacheOptions<T> {
  maxBytes: number;
  now: () => number;
  sizeOf: (value: T, key: string) => number;
}

class ByteLruCache<T> {
  private readonly entries = new Map<string, ByteLruEntry<T>>();
  private totalBytes = 0;
  private readonly maxBytes: number;
  private readonly now: () => number;
  private readonly sizeOf: (value: T, key: string) => number;

  constructor(options: ByteLruCacheOptions<T>) {
    this.maxBytes = Math.max(0, Number(options.maxBytes) || 0);
    this.now = options.now;
    this.sizeOf = options.sizeOf;
  }

  private isExpired(entry: ByteLruEntry<T>, now: number): boolean {
    return entry.expiresAt !== null && now >= entry.expiresAt;
  }

  private removeEntry(key: string): ByteLruEntry<T> | null {
    const entry = this.entries.get(key);
    if (!entry) return null;
    this.entries.delete(key);
    this.totalBytes -= entry.bytes;
    return entry;
  }

  peek(key: string): ByteLruEntry<T> | null {
    const entry = this.entries.get(key);
    if (!entry) return null;
    // Expired entries stay until pruneExpired/eviction so explicit reaping counts them.
    if (this.isExpired(entry, this.now())) return null;
    return entry;
  }

  touch(key: string): void {
    const entry = this.entries.get(key);
    if (!entry) return;
    entry.lastAccessAt = this.now();
    this.entries.delete(key);
    this.entries.set(key, entry);
  }

  getEntry(key: string): ByteLruEntry<T> | null {
    const entry = this.peek(key);
    if (!entry) return null;
    this.touch(key);
    return entry;
  }

  set(key: string, value: T, meta: Record<string, string>, expiresAt: number | null): void {
    this.removeEntry(key);
    const now = this.now();
    const bytes = Math.max(0, Number(this.sizeOf(value, key)) || 0);
    const entry: ByteLruEntry<T> = {
      key,
      value,
      bytes,
      meta,
      createdAt: now,
      lastAccessAt: now,
      expiresAt,
    };
    this.entries.set(key, entry);
    this.totalBytes += bytes;
    this.trimToBudget();
  }

  remove(key: string): boolean {
    return this.removeEntry(key) !== null;
  }

  has(key: string): boolean {
    return this.peek(key) !== null;
  }

  deleteWhere(predicate: (entry: ByteLruEntry<T>) => boolean): number {
    const keys = Array.from(this.entries.keys());
    let removed = 0;
    for (const key of keys) {
      const entry = this.entries.get(key);
      if (!entry || !predicate(entry)) continue;
      this.removeEntry(key);
      removed += 1;
    }
    return removed;
  }

  hasMatching(predicate: (entry: ByteLruEntry<T>) => boolean): boolean {
    for (const entry of this.entries.values()) {
      if (this.isExpired(entry, this.now())) continue;
      if (predicate(entry)) return true;
    }
    return false;
  }

  pruneExpired(): number {
    const now = this.now();
    const expiredKeys = Array.from(this.entries.values())
      .filter((entry) => this.isExpired(entry, now))
      .map((entry) => entry.key);
    for (const key of expiredKeys) this.removeEntry(key);
    return expiredKeys.length;
  }

  trimToBudget(maxBytes: number = this.maxBytes): void {
    const budget = Number.isFinite(maxBytes) && maxBytes >= 0 ? maxBytes : this.maxBytes;
    this.pruneExpired();
    while (this.totalBytes > budget) {
      const oldest = this.entries.keys().next();
      if (oldest.done) break;
      this.removeEntry(oldest.value);
    }
  }

  clear(): void {
    this.entries.clear();
    this.totalBytes = 0;
  }

  get size(): number {
    return this.entries.size;
  }

  get bytes(): number {
    return this.totalBytes;
  }
}

// ─── Vector hot cache (in-memory LRU) ─────────────────────────────────────

export interface VectorHotCacheOptions {
  maxBytes?: number;
  now?: () => number;
  sizeOf?: (record: VectorIndexRecord, key: string) => number;
  /** Returning false skips cache writes/reads (e.g. immutable external V2 snapshots). */
  isCacheable?: (record: VectorIndexRecord) => boolean;
}

export interface VectorCacheEstimate {
  bytes: number;
  count: number;
}

function normalizeCacheKeyPart(value: unknown): string {
  return String(value ?? '').trim();
}

function matchesScopeMeta(meta: Record<string, string>, scope: Partial<VectorIndexScope>): boolean {
  const chatKey = normalizeCacheKeyPart(scope.chatKey);
  const isolationKey = normalizeCacheKeyPart(scope.isolationKey);
  const sourceTableKey = normalizeCacheKeyPart(scope.sourceTableKey);
  if (chatKey && meta.chatKey !== chatKey) return false;
  if (isolationKey && meta.isolationKey !== isolationKey) return false;
  if (sourceTableKey && meta.sourceTableKey !== sourceTableKey) return false;
  return true;
}

export class VectorHotCache {
  private readonly lru: ByteLruCache<VectorIndexRecord>;
  private readonly isCacheable: (record: VectorIndexRecord) => boolean;

  constructor(options: VectorHotCacheOptions = {}) {
    this.lru = new ByteLruCache<VectorIndexRecord>({
      maxBytes: options.maxBytes ?? VECTOR_HOT_CACHE_MAX_BYTES,
      now: options.now ?? Date.now,
      sizeOf: options.sizeOf ?? ((record) => estimateJsonByteSize(record)),
    });
    this.isCacheable = options.isCacheable ?? (() => true);
  }

  put(record: VectorIndexRecord): boolean {
    if (!isRecord(record) || typeof record.indexId !== 'string') return false;
    const key = record.indexId.trim();
    if (!key || !this.isCacheable(record)) return false;
    const scope = (isRecord(record.scope) ? record.scope : {}) as Record<string, unknown>;
    this.lru.set(key, record, {
      chatKey: normalizeCacheKeyPart(scope.chatKey),
      isolationKey: normalizeCacheKeyPart(scope.isolationKey),
      sourceTableKey: normalizeCacheKeyPart(scope.sourceTableKey),
    }, null);
    return true;
  }

  get(indexId: string, scope?: Partial<VectorIndexScope>): VectorIndexRecord | null {
    const key = normalizeCacheKeyPart(indexId);
    if (!key) return null;
    const entry = this.lru.getEntry(key);
    if (!entry) return null;
    if (!this.isCacheable(entry.value)) return null;
    if (scope && !matchesScopeMeta(entry.meta, scope)) return null;
    return entry.value;
  }

  has(indexId: string, scope?: Partial<VectorIndexScope>): boolean {
    const key = normalizeCacheKeyPart(indexId);
    if (!key) return false;
    const entry = this.lru.peek(key);
    if (!entry || !this.isCacheable(entry.value)) return false;
    return !scope || matchesScopeMeta(entry.meta, scope);
  }

  delete(indexId: string): boolean {
    const key = normalizeCacheKeyPart(indexId);
    if (!key) return false;
    return this.lru.remove(key);
  }

  /** Deletes entries matching every non-empty scope field; all-empty scope deletes nothing. */
  deleteByScope(scope: Partial<VectorIndexScope> | null | undefined): number {
    if (!scope) return 0;
    const chatKey = normalizeCacheKeyPart(scope.chatKey);
    const isolationKey = normalizeCacheKeyPart(scope.isolationKey);
    const sourceTableKey = normalizeCacheKeyPart(scope.sourceTableKey);
    if (!chatKey && !isolationKey && !sourceTableKey) return 0;
    return this.lru.deleteWhere((entry) => matchesScopeMeta(entry.meta, { chatKey, isolationKey, sourceTableKey }));
  }

  clear(): void {
    this.lru.clear();
  }

  trimToBudget(maxBytes?: number): void {
    this.lru.trimToBudget(maxBytes);
  }

  estimate(): VectorCacheEstimate {
    return { bytes: this.lru.bytes, count: this.lru.size };
  }

  get size(): number {
    return this.lru.size;
  }

  get totalBytes(): number {
    return this.lru.bytes;
  }
}

// ─── Vector temporary cache (session LRU with optional TTL) ───────────────

export interface VectorTempCacheOptions {
  maxBytes?: number;
  now?: () => number;
  sizeOf?: (value: unknown, key: string) => number;
  /** Default TTL in ms applied on set when neither `ttlMs` nor `expiresAt` is passed. */
  ttlMs?: number | null;
}

export interface VectorTempCacheSetOptions {
  indexId?: string;
  chatKey?: string;
  checksum?: string;
  ttlMs?: number | null;
  expiresAt?: number | null;
}

export interface VectorTempCacheGetShardOptions {
  chatKey?: string;
  expectedChecksum?: string;
}

export function buildVectorTempCacheShardKey(indexId: string, shardId: string): string {
  return `${normalizeCacheKeyPart(indexId)}::${normalizeCacheKeyPart(shardId)}`;
}

function normalizeTtlMs(value: number | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  return Number.isFinite(value) && value > 0 ? Math.trunc(value) : null;
}

function resolveExpiresAt(
  options: VectorTempCacheSetOptions,
  defaultTtlMs: number | null,
  now: number,
): number | null {
  if (options.expiresAt !== undefined) {
    return typeof options.expiresAt === 'number' && Number.isFinite(options.expiresAt) ? options.expiresAt : null;
  }
  const ttlMs = options.ttlMs !== undefined ? normalizeTtlMs(options.ttlMs) : defaultTtlMs;
  return ttlMs === null ? null : now + ttlMs;
}

export class VectorTempCache<T = unknown> {
  private readonly lru: ByteLruCache<T>;
  private readonly defaultTtlMs: number | null;
  private readonly nowFn: () => number;

  constructor(options: VectorTempCacheOptions = {}) {
    this.nowFn = options.now ?? Date.now;
    this.defaultTtlMs = normalizeTtlMs(options.ttlMs);
    this.lru = new ByteLruCache<T>({
      maxBytes: options.maxBytes ?? VECTOR_TEMP_CACHE_MAX_BYTES,
      now: this.nowFn,
      sizeOf: (value, key) => (options.sizeOf ? options.sizeOf(value, key) : estimateJsonByteSize(value)),
    });
  }

  set(key: string, value: T, options: VectorTempCacheSetOptions = {}): void {
    const normalizedKey = normalizeCacheKeyPart(key);
    if (!normalizedKey) return;
    const meta: Record<string, string> = {};
    if (options.indexId) meta.indexId = normalizeCacheKeyPart(options.indexId);
    if (options.chatKey) meta.chatKey = normalizeCacheKeyPart(options.chatKey);
    if (options.checksum) meta.checksum = String(options.checksum);
    const expiresAt = resolveExpiresAt(options, this.defaultTtlMs, this.nowFn());
    this.lru.set(normalizedKey, value, meta, expiresAt);
  }

  get(key: string): T | null {
    const normalizedKey = normalizeCacheKeyPart(key);
    if (!normalizedKey) return null;
    const entry = this.lru.getEntry(normalizedKey);
    return entry ? entry.value : null;
  }

  peek(key: string): T | null {
    const normalizedKey = normalizeCacheKeyPart(key);
    if (!normalizedKey) return null;
    const entry = this.lru.peek(normalizedKey);
    return entry ? entry.value : null;
  }

  setShard(
    indexId: string,
    shardId: string,
    value: T,
    options: Omit<VectorTempCacheSetOptions, 'indexId'> = {},
  ): void {
    const key = buildVectorTempCacheShardKey(indexId, shardId);
    if (key === '::') return;
    this.set(key, value, { ...options, indexId });
  }

  getShard(
    indexId: string,
    shardId: string,
    options: VectorTempCacheGetShardOptions = {},
  ): T | null {
    const key = buildVectorTempCacheShardKey(indexId, shardId);
    if (key === '::') return null;
    const entry = this.lru.peek(key);
    if (!entry) return null;
    const chatKey = normalizeCacheKeyPart(options.chatKey);
    const storedChatKey = entry.meta.chatKey ?? '';
    if (chatKey && storedChatKey && storedChatKey !== chatKey) return null;
    const expectedChecksum = normalizeCacheKeyPart(options.expectedChecksum);
    if (expectedChecksum && (entry.meta.checksum ?? '') !== expectedChecksum) return null;
    if (chatKey && !storedChatKey) entry.meta.chatKey = chatKey;
    this.lru.touch(key);
    return entry.value;
  }

  delete(key: string): boolean {
    const normalizedKey = normalizeCacheKeyPart(key);
    if (!normalizedKey) return false;
    return this.lru.remove(normalizedKey);
  }

  deleteByIndexId(indexId: string): number {
    const target = normalizeCacheKeyPart(indexId);
    if (!target) return 0;
    return this.lru.deleteWhere((entry) => entry.meta.indexId === target);
  }

  deleteByChat(chatKey: string): number {
    const target = normalizeCacheKeyPart(chatKey);
    if (!target) return 0;
    return this.lru.deleteWhere((entry) => entry.meta.chatKey === target);
  }

  hasChat(chatKey: string): boolean {
    const target = normalizeCacheKeyPart(chatKey);
    if (!target) return false;
    return this.lru.hasMatching((entry) => entry.meta.chatKey === target);
  }

  pruneExpired(): number {
    return this.lru.pruneExpired();
  }

  trimToBudget(maxBytes?: number): void {
    this.lru.trimToBudget(maxBytes);
  }

  estimate(): VectorCacheEstimate {
    return { bytes: this.lru.bytes, count: this.lru.size };
  }

  clear(): void {
    this.lru.clear();
  }

  get size(): number {
    return this.lru.size;
  }

  get totalBytes(): number {
    return this.lru.bytes;
  }
}

// ─── Vector index external file persistence ───────────────────────────────

export type VectorFileRole =
  | 'registry'
  | 'manifest'
  | 'snapshot'
  | 'base_shard'
  | 'delta_shard'
  | 'vector_pack'
  | string;

export interface VectorStoredFileRef {
  role: VectorFileRole;
  path: string;
  scope?: VectorIndexScope;
  shardId?: string;
  byteSize: number;
  checksum: string;
  chunkCount?: number;
  rowCount?: number;
  createdAt: string;
  updatedAt: string;
  status?: string;
  [key: string]: unknown;
}

export interface VectorIndexRegistryFile {
  version: 1;
  updatedAt: string;
  files: VectorStoredFileRef[];
}

export interface VectorFileWriteOptions {
  role?: VectorFileRole;
  scope?: VectorIndexScope;
  shardId?: string;
  chunkCount?: number;
  rowCount?: number;
  status?: string;
  createdAt?: string;
}

export interface VectorFileWriteResult {
  ok: boolean;
  ref?: VectorStoredFileRef;
  error?: string;
}

export interface VectorFileReadResult<T = unknown> {
  ok: boolean;
  data?: T;
  error?: string;
  status?: number;
  corrupted?: boolean;
  fromFallback?: boolean;
}

export interface VectorFileDeleteResult {
  ok: boolean;
  path: string;
  error?: string;
}

export interface VectorStFilesStorageOptions {
  baseUrl?: string;
  /** Pass `null` to force fallback storage even when global fetch exists. */
  fetchImpl?: typeof fetch | null;
  getRequestHeaders?: () => Record<string, string>;
  timeoutMs?: number;
  fallbackStorage?: StorageLike | null;
  fallbackMap?: Map<string, string>;
  now?: () => number;
}

export const VECTOR_FALLBACK_FILE_KEY_PREFIX = 'TavernDB_ACU_vector_file::';

export function getVectorFallbackFileKey(path: string): string {
  return `${VECTOR_FALLBACK_FILE_KEY_PREFIX}${path}`;
}

function normalizeScopePart(value: unknown, fallback: string): string {
  const normalized = String(value ?? '').trim();
  return normalized || fallback;
}

export function normalizeVectorScope(scope: Partial<VectorIndexScope> | null | undefined): VectorIndexScope {
  return {
    chatKey: normalizeScopePart(scope?.chatKey, 'current-chat'),
    isolationKey: normalizeScopePart(scope?.isolationKey, 'default'),
    sourceTableKey: normalizeScopePart(scope?.sourceTableKey, 'summary'),
  };
}

export function serializeVectorScope(scope: Partial<VectorIndexScope> | null | undefined): string {
  const normalized = normalizeVectorScope(scope);
  return JSON.stringify([normalized.chatKey, normalized.isolationKey, normalized.sourceTableKey]);
}

const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function bytesToBase64(bytes: Uint8Array): string {
  let result = '';
  for (let index = 0; index < bytes.length; index += 3) {
    const first = bytes[index];
    const second = index + 1 < bytes.length ? bytes[index + 1] : 0;
    const third = index + 2 < bytes.length ? bytes[index + 2] : 0;
    const triplet = (first << 16) | (second << 8) | third;
    result += BASE64_ALPHABET[(triplet >> 18) & 63];
    result += BASE64_ALPHABET[(triplet >> 12) & 63];
    result += index + 1 < bytes.length ? BASE64_ALPHABET[(triplet >> 6) & 63] : '=';
    result += index + 2 < bytes.length ? BASE64_ALPHABET[triplet & 63] : '=';
  }
  return result;
}

function bytesToBase64Url(bytes: Uint8Array): string {
  return bytesToBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function hexToBytes(hex: string): Uint8Array {
  const bytes = new Uint8Array(Math.floor(hex.length / 2));
  for (let index = 0; index < bytes.length; index += 1) {
    bytes[index] = parseInt(hex.slice(index * 2, index * 2 + 2), 16);
  }
  return bytes;
}

/** V2 scope token: base64url SHA-256 (no padding) of the canonical scope JSON, fixed 43 chars. */
export function buildVectorScopeToken(scope: Partial<VectorIndexScope> | null | undefined): string {
  return bytesToBase64Url(hexToBytes(sha256Hex(serializeVectorScope(scope))));
}

function normalizeFileNamePart(value: string): string {
  return String(value || 'default')
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 96) || 'default';
}

function normalizePathSegment(value: string): string {
  return normalizeFileNamePart(value);
}

function normalizeChatNameSegment(value: string): string {
  return String(value || '')
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 64) || '';
}

export interface VectorScopeParts {
  chatKey: string;
  isolationKey: string;
  sourceTableKey: string;
}

export function buildVectorIndexFileName(parts: VectorScopeParts & {
  indexId: string;
  role: VectorFileRole;
  shardId?: string;
}): string {
  const scope = normalizeVectorScope(parts);
  const chatKey = normalizeFileNamePart(scope.chatKey);
  const isolationKey = normalizeFileNamePart(scope.isolationKey);
  const indexId = normalizeFileNamePart(parts.indexId);
  const role = normalizeFileNamePart(parts.role);
  const shardId = parts.shardId ? `_${normalizeFileNamePart(parts.shardId)}` : '';
  return `TavernDB_ACU_vector_${chatKey}_${isolationKey}_${indexId}_${role}${shardId}`;
}

export function buildVectorIndexStableDirectory(parts: VectorScopeParts): string {
  const scope = normalizeVectorScope(parts);
  return [
    'TavernDB_ACU_vector',
    normalizePathSegment(scope.chatKey),
    normalizePathSegment(scope.isolationKey),
    normalizePathSegment(scope.sourceTableKey),
  ].join('_');
}

function shardSegment(role: VectorFileRole, shardId?: string): string | null {
  if (role !== 'base_shard' && role !== 'delta_shard' && role !== 'vector_pack') return null;
  return normalizePathSegment(shardId || (role === 'vector_pack' ? 'pack_0001' : 'shard_0001'));
}

export function buildVectorIndexStableFilePath(parts: VectorScopeParts & {
  role: VectorFileRole;
  shardId?: string;
}): string {
  const scope = buildVectorIndexStableDirectory(parts);
  const role = normalizePathSegment(parts.role || 'manifest');
  const shard = shardSegment(parts.role, parts.shardId);
  return shard ? `${scope}_${role}_${shard}` : `${scope}_${role}`;
}

export function buildVectorIndexSnapshotFilePath(parts: VectorScopeParts & {
  indexId: string;
  role: VectorFileRole;
  shardId?: string;
}): string {
  const scope = buildVectorIndexStableDirectory(parts);
  const indexId = normalizePathSegment(parts.indexId || 'snapshot');
  const role = normalizePathSegment(parts.role || 'manifest');
  const shard = shardSegment(parts.role, parts.shardId);
  return shard ? `${scope}_${indexId}_${role}_${shard}` : `${scope}_${indexId}_${role}`;
}

function assertVectorObjectPath(path: string): string {
  if (path.length > VECTOR_OBJECT_PATH_MAX_LENGTH) {
    throw new Error(
      `[向量文件存储] V2 对象路径超长: length=${path.length}, max=${VECTOR_OBJECT_PATH_MAX_LENGTH}；禁止截断路径段后继续写入。`,
    );
  }
  return path;
}

/** V2 object path segments are never truncated; overlong paths must fail instead of colliding. */
function normalizeV2PathSegment(value: string, fallback: string): string {
  return String(value || fallback)
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '') || fallback;
}

export function buildVectorIndexSingleSnapshotV2FilePath(parts: VectorScopeParts & {
  indexId: string;
  writeGeneration: string;
}): string {
  const scopeToken = buildVectorScopeToken(parts);
  const indexId = normalizeV2PathSegment(parts.indexId, 'snapshot');
  const writeGeneration = normalizeV2PathSegment(parts.writeGeneration, 'write');
  return assertVectorObjectPath(`${VECTOR_SNAPSHOT_PATH_V2_PREFIX}${scopeToken}_${indexId}_${writeGeneration}_snapshot`);
}

export function buildVectorIndexContentPackPathV2(parts: VectorScopeParts & {
  packKey: string;
}): string {
  const scopeToken = buildVectorScopeToken(parts);
  const packKey = normalizeV2PathSegment(parts.packKey, 'pack_unknown');
  return assertVectorObjectPath(`${VECTOR_CONTENT_PACK_PATH_V2_PREFIX}${scopeToken}_${packKey}`);
}

export function buildVectorIndexMirrorManifestPathV2(parts: VectorScopeParts & {
  manifestHash: string;
}): string {
  const scopeToken = buildVectorScopeToken(parts);
  const manifestHash = normalizeV2PathSegment(parts.manifestHash, 'manifest_unknown');
  return assertVectorObjectPath(`${VECTOR_MIRROR_MANIFEST_PATH_V2_PREFIX}${scopeToken}_${manifestHash}`);
}

export function isVectorIndexContentPackPathV2(path: string): boolean {
  return String(path || '').startsWith(VECTOR_CONTENT_PACK_PATH_V2_PREFIX);
}

export function isVectorIndexMirrorManifestPathV2(path: string): boolean {
  return String(path || '').startsWith(VECTOR_MIRROR_MANIFEST_PATH_V2_PREFIX);
}

function encodeUserFilePath(path: string): string {
  const raw = String(path || '').trim();
  if (raw.includes('..') || raw.includes('\\') || raw.includes('\0')) {
    throw new Error('文件路径不能包含 .. 或反斜杠');
  }
  return raw
    .split('/')
    .filter((segment) => segment.length > 0)
    .map((segment) => {
      if (segment === '..' || segment.includes('\\')) throw new Error('文件路径不能包含 .. 或反斜杠');
      return encodeURIComponent(segment);
    })
    .join('/');
}

function normalizeDeletePathInput(path: string): string {
  return String(path || '')
    .trim()
    .replace(/^\/+/, '')
    .replace(/^user\/files\//, '')
    .replace(/^files\//, '');
}

interface DeleteCandidate {
  label: string;
  body: Record<string, string>;
}

export class VectorStFilesStorage {
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch | null;
  private readonly requestHeadersProvider?: () => Record<string, string>;
  private readonly timeoutMs: number;
  private readonly fallbackStorage: StorageLike | null;
  private readonly fallbackMap: Map<string, string>;
  private readonly nowFn: () => number;
  private readonly registryQueue = createSerialQueue();
  private preferredDeleteLabel: string | null = null;

  constructor(options: VectorStFilesStorageOptions = {}) {
    this.baseUrl = String(options.baseUrl ?? '').replace(/\/+$/, '');
    if (options.fetchImpl !== undefined) {
      this.fetchImpl = options.fetchImpl;
    } else {
      const globalFetch = (globalThis as typeof globalThis & { fetch?: typeof fetch }).fetch;
      this.fetchImpl = typeof globalFetch === 'function' ? globalFetch.bind(globalThis) : null;
    }
    this.requestHeadersProvider = options.getRequestHeaders;
    const configuredTimeout = Number(options.timeoutMs ?? VECTOR_FETCH_TIMEOUT_MS);
    this.timeoutMs = Number.isFinite(configuredTimeout) && configuredTimeout > 0
      ? configuredTimeout
      : VECTOR_FETCH_TIMEOUT_MS;
    this.fallbackStorage = options.fallbackStorage === undefined ? resolveDefaultStorage() : options.fallbackStorage;
    this.fallbackMap = options.fallbackMap ?? new Map<string, string>();
    this.nowFn = options.now ?? Date.now;
  }

  private nowIso(): string {
    return new Date(this.nowFn()).toISOString();
  }

  private buildHeaders(): Record<string, string> {
    let base: Record<string, string> = {};
    try {
      if (this.requestHeadersProvider) {
        const provided = this.requestHeadersProvider();
        if (provided && typeof provided === 'object') base = { ...provided };
      } else {
        const contextHeaders = getHostContext()?.getRequestHeaders?.();
        if (contextHeaders && typeof contextHeaders === 'object') base = { ...contextHeaders };
      }
    } catch {
      base = {};
    }
    if (!base['Content-Type'] && !base['content-type']) base['Content-Type'] = 'application/json';
    return base;
  }

  private async request(url: string, init: RequestInit, label: string): Promise<Response> {
    if (!this.fetchImpl) throw new Error('宿主文件 API 不可用');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      return await this.fetchImpl(url, { ...init, signal: controller.signal });
    } catch (error) {
      if ((error as { name?: string } | null)?.name === 'AbortError') {
        throw new Error(`${label}超时（${this.timeoutMs}ms），已中断`);
      }
      throw new Error(`${label}网络失败：${normalizeErrorMessage(error)}`);
    } finally {
      clearTimeout(timer);
    }
  }

  private buildUserFileUrl(path: string): string {
    return `${this.baseUrl}/user/files/${encodeUserFilePath(path)}?t=${this.nowFn()}`;
  }

  private readFallbackJson<T>(path: string): VectorFileReadResult<T> {
    const key = getVectorFallbackFileKey(path);
    let raw: string | null = null;
    try {
      raw = this.fallbackStorage ? this.fallbackStorage.getItem(key) : (this.fallbackMap.get(key) ?? null);
    } catch (error) {
      return { ok: false, corrupted: true, error: `回退存储读取失败：${normalizeErrorMessage(error)}`, fromFallback: true };
    }
    if (raw === null) {
      return { ok: false, status: 404, corrupted: false, error: '文件不存在', fromFallback: true };
    }
    try {
      return { ok: true, data: JSON.parse(raw) as T, fromFallback: true };
    } catch (error) {
      return { ok: false, corrupted: true, error: `JSON 解析失败：${normalizeErrorMessage(error)}`, fromFallback: true };
    }
  }

  private writeFallbackJson(path: string, json: string): { ok: boolean; error?: string } {
    const key = getVectorFallbackFileKey(path);
    try {
      if (this.fallbackStorage) this.fallbackStorage.setItem(key, json);
      else this.fallbackMap.set(key, json);
      return { ok: true };
    } catch (error) {
      return { ok: false, error: normalizeErrorMessage(error) };
    }
  }

  private removeFallbackJson(path: string): void {
    const key = getVectorFallbackFileKey(path);
    try {
      if (this.fallbackStorage) this.fallbackStorage.removeItem(key);
      else this.fallbackMap.delete(key);
    } catch {
      // Fallback cleanup is best effort.
    }
  }

  async readJson<T = unknown>(path: string): Promise<VectorFileReadResult<T>> {
    const normalizedPath = String(path ?? '').trim();
    if (!normalizedPath) return { ok: false, corrupted: true, error: '文件路径为空' };
    if (!this.fetchImpl) return this.readFallbackJson<T>(normalizedPath);
    try {
      const response = await this.request(this.buildUserFileUrl(normalizedPath), { method: 'GET' }, '读取向量文件');
      if (!response.ok) {
        // Only 404 proves absence; other statuses mean the file may still exist (corrupted read).
        return {
          ok: false,
          status: response.status,
          corrupted: response.status !== 404,
          error: `读取失败 ${response.status}: ${response.statusText}`,
        };
      }
      try {
        return { ok: true, data: await response.json() as T };
      } catch (error) {
        return { ok: false, corrupted: true, error: `JSON 解析失败：${normalizeErrorMessage(error)}` };
      }
    } catch (error) {
      return { ok: false, corrupted: true, error: normalizeErrorMessage(error) };
    }
  }

  async writeJson(path: string, data: unknown, options: VectorFileWriteOptions = {}): Promise<VectorFileWriteResult> {
    const normalizedPath = String(path ?? '').trim();
    if (!normalizedPath) return { ok: false, error: '文件路径为空' };
    let json: string;
    try {
      const serialized = JSON.stringify(data);
      if (serialized === undefined) return { ok: false, error: 'JSON 序列化失败：结果为空' };
      json = serialized;
    } catch (error) {
      return { ok: false, error: `JSON 序列化失败：${normalizeErrorMessage(error)}` };
    }

    const checksum = sha256Hex(json);
    const byteSize = utf8ByteLength(json);
    const nowIso = this.nowIso();
    const ref: VectorStoredFileRef = {
      role: options.role ?? 'snapshot',
      path: normalizedPath,
      ...(options.scope ? { scope: normalizeVectorScope(options.scope) } : {}),
      ...(options.shardId !== undefined ? { shardId: options.shardId } : {}),
      byteSize,
      checksum,
      ...(options.chunkCount !== undefined ? { chunkCount: options.chunkCount } : {}),
      ...(options.rowCount !== undefined ? { rowCount: options.rowCount } : {}),
      createdAt: options.createdAt ?? nowIso,
      updatedAt: nowIso,
      status: options.status ?? 'ready',
    };

    if (!this.fetchImpl) {
      const written = this.writeFallbackJson(normalizedPath, json);
      if (!written.ok) return { ok: false, error: `回退存储写入失败：${written.error || '未知错误'}` };
      return { ok: true, ref };
    }

    try {
      const base64Data = bytesToBase64(utf8Encode(json));
      const response = await this.request(`${this.baseUrl}/api/files/upload`, {
        method: 'POST',
        headers: this.buildHeaders(),
        body: JSON.stringify({ name: normalizedPath, data: base64Data }),
      }, '上传向量文件');
      if (!response.ok) {
        const detail = await response.text().catch(() => response.statusText);
        return { ok: false, error: `上传失败 ${response.status}: ${detail}` };
      }
      return { ok: true, ref };
    } catch (error) {
      return { ok: false, error: normalizeErrorMessage(error) };
    }
  }

  private buildDeleteCandidates(normalizedPath: string): DeleteCandidate[] {
    const fileName = normalizeDeletePathInput(normalizedPath);
    const candidates: DeleteCandidate[] = [];
    const seen = new Set<string>();
    const add = (label: string, body: Record<string, string>): void => {
      const key = JSON.stringify(body);
      if ((body.path || body.name) && !seen.has(key)) {
        seen.add(key);
        candidates.push({ label, body });
      }
    };
    // Different host builds accept different relative roots for /api/files/delete.
    add('path:user-files-prefix', { path: `user/files/${fileName}` });
    add('path:absolute-user-files-prefix', { path: `/user/files/${fileName}` });
    add('path:files-prefix', { path: `files/${fileName}` });
    add('path:filename', { path: fileName });
    if (!this.preferredDeleteLabel) return candidates;
    const preferred = candidates.find((candidate) => candidate.label === this.preferredDeleteLabel);
    if (!preferred) return candidates;
    return [preferred, ...candidates.filter((candidate) => candidate.label !== this.preferredDeleteLabel)];
  }

  private async probeFile(path: string): Promise<'missing' | 'present' | 'unknown'> {
    try {
      let response = await this.request(this.buildUserFileUrl(path), { method: 'HEAD' }, '探测向量文件存在性');
      if (response.status === 405 || response.status === 501) {
        response = await this.request(this.buildUserFileUrl(path), { method: 'GET' }, '探测向量文件存在性');
        try {
          await response.body?.cancel?.();
        } catch {
          // Body cancellation is best effort.
        }
      }
      if (response.status === 404) return 'missing';
      if (response.ok) return 'present';
      return 'unknown';
    } catch {
      return 'unknown';
    }
  }

  async deleteJson(path: string): Promise<VectorFileDeleteResult> {
    const normalizedPath = normalizeDeletePathInput(path);
    if (!normalizedPath) return { ok: false, path, error: '删除失败：文件路径为空' };
    if (!this.fetchImpl) {
      this.removeFallbackJson(normalizedPath);
      return { ok: true, path: normalizedPath };
    }

    const attempts: string[] = [];
    let notFoundSeen = false;
    for (const candidate of this.buildDeleteCandidates(normalizedPath)) {
      try {
        const response = await this.request(`${this.baseUrl}/api/files/delete`, {
          method: 'POST',
          headers: this.buildHeaders(),
          body: JSON.stringify(candidate.body),
        }, '删除向量文件');
        if (response.ok) {
          this.preferredDeleteLabel = candidate.label;
          return { ok: true, path: normalizedPath };
        }
        const detail = await response.text().catch(() => response.statusText);
        if (response.status === 404) notFoundSeen = true;
        attempts.push(`${candidate.label} -> ${response.status}: ${detail || response.statusText}`);
      } catch (error) {
        attempts.push(`${candidate.label} -> ${normalizeErrorMessage(error)}`);
      }
    }

    // A 404 delete response proves deletion only when a follow-up probe also sees 404.
    let probeNote = '';
    if (notFoundSeen) {
      const probe = await this.probeFile(normalizedPath);
      if (probe === 'missing') return { ok: true, path: normalizedPath };
      probeNote = probe === 'present'
        ? '；探测确认文件仍存在（删除未生效）'
        : '；探测证据不足（网络错误或非 404），不能证明文件已删除';
    }
    return {
      ok: false,
      path: normalizedPath,
      error: `删除失败，已尝试 ${attempts.length} 种 path 请求体: ${attempts.join('；')}${probeNote}`,
    };
  }

  async loadRegistry(): Promise<VectorIndexRegistryFile> {
    const loaded = await this.readJson<VectorIndexRegistryFile>(VECTOR_REGISTRY_PATH);
    if (!loaded.ok) {
      if (loaded.status === 404 && !loaded.corrupted) {
        return { version: 1, updatedAt: this.nowIso(), files: [] };
      }
      throw new Error(`[向量文件存储] registry 读取失败且无法证明文件不存在，中断合并写入: ${loaded.error || '未知错误'}`);
    }
    const data = loaded.data as unknown;
    if (!isRecord(data) || !Array.isArray(data.files)) {
      throw new Error('[向量文件存储] registry 内容不符合 schema（缺 files 数组），中断合并写入防止缩库');
    }
    return {
      version: 1,
      updatedAt: String(data.updatedAt || this.nowIso()),
      files: data.files as VectorStoredFileRef[],
    };
  }

  async saveRegistry(registry: VectorIndexRegistryFile): Promise<void> {
    const next: VectorIndexRegistryFile = {
      version: 1,
      updatedAt: this.nowIso(),
      files: Array.isArray(registry.files) ? registry.files : [],
    };
    const saved = await this.writeJson(VECTOR_REGISTRY_PATH, next, { role: 'registry', status: 'ready' });
    if (!saved.ok) {
      const detail = saved.error || '未知上传失败';
      logWarn('[向量文件存储] registry 保存失败:', detail);
      throw new Error(`[向量文件存储] registry 保存失败: path=${VECTOR_REGISTRY_PATH}; error=${detail}`);
    }
  }

  async registerFiles(files: VectorStoredFileRef[]): Promise<void> {
    if (!Array.isArray(files) || files.length === 0) return;
    await this.registryQueue.run(async () => {
      const registry = await this.loadRegistry();
      const byPath = new Map(registry.files.map((file) => [file.path, file]));
      for (const file of files) {
        // Registry scope is the GC identity source; status-only updates must not erase it.
        const existing = byPath.get(file.path);
        const scope = file.scope ?? existing?.scope;
        byPath.set(file.path, scope ? { ...file, scope } : file);
      }
      registry.files = Array.from(byPath.values());
      await this.saveRegistry(registry);
    });
  }

  async unregisterFiles(paths: string[]): Promise<void> {
    if (!Array.isArray(paths) || paths.length === 0) return;
    await this.registryQueue.run(async () => {
      const pathSet = new Set(paths.map(normalizeDeletePathInput).filter(Boolean));
      const registry = await this.loadRegistry();
      registry.files = registry.files.filter((file) => !pathSet.has(normalizeDeletePathInput(file.path)));
      await this.saveRegistry(registry);
    });
  }

  async deleteRegisteredFilesWhere(predicate: (file: VectorStoredFileRef) => boolean): Promise<string[]> {
    const registry = await this.loadRegistry();
    const removablePaths = Array.from(new Set(
      registry.files
        .filter((file) => file?.path && predicate(file))
        .map((file) => file.path)
        .filter(Boolean),
    ));
    if (removablePaths.length === 0) return [];

    const deletedPaths: string[] = [];
    for (const path of removablePaths) {
      const result = await this.deleteJson(path);
      if (result.ok) deletedPaths.push(result.path);
      else logWarn('[向量文件存储] registry 作用域清理外置文件失败:', path, result.error);
    }
    await this.unregisterFiles(deletedPaths);
    return deletedPaths;
  }
}
