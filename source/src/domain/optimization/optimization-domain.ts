/**
 * domain/optimization/optimization-domain.ts — Orchestration service implementing
 * `IOptimizationDomain` for content optimization and chronicle token savings.
 *
 * Tracks content-optimization AbortControllers independently from chronicle compression
 * so `cancelContentOptimization(reason?)` never accidentally aborts token-savings runs.
 *
 * Instance-scoped, dependency-injected, zero global mutable state, zero `any`.
 */

import { NOOP_LOGGER, SYSTEM_CLOCK, type Clock, type ISqliteEngine, type Logger } from '../../core/contracts';
import type { NameMapper, TemplateEvalContext } from '../../core/template-vars';
import type { TableCatalog } from '../../core/table-model';
import type { IAiGateway, ISettingsDomain } from '../contracts';
import type {
  ContentOptimizationSettings,
  IOptimizationDomain,
  TokenSavingsSettings,
} from '../m5-contracts';
import type { DecisionApiClient } from '../recall/decision-api-client';
import { computeFingerprintHex } from '../vector/vector-config';
import {
  buildOptimizationCacheKey,
  DEFAULT_OPTIMIZATION_CACHE_SIZE,
  OptimizationCache,
  normalizeContentOptimizationSettings,
  resolvePresetIdByIdOrName,
  runContentOptimization,
  stripMvuUpdateBlocks,
  type ExtendedContentOptimizationResult,
  type OptimizationPlaceholderContext,
  type OptimizationTemplateEvalOptions,
} from './content-optimizer';
import {
  createLinkedAbortController,
  decisionGateFailureDetail,
  isDecisionGateFailureOutcome,
  isDecisionGateQualitySkipOutcome,
} from './decision-gate';
import {
  ChronicleCompressor,
  collectChronicleLockedRowIds,
  findChronicleCompressionColumnIndex,
  normalizeTokenSavingsSettings,
  resolveChronicleCompressionLocks,
  selectChangedChronicleEntries,
  selectChronicleCompressionSheetFromCatalog,
  selectVerifiedCompressionOutputsAsync,
  type ChronicleCompressionOutput,
  type ChronicleEntryInput,
  type ExtendedChronicleCompressionBatchResult,
  type TokenCountFn,
  type TokenCounterHostLike,
  type TokenSavingsSource,
} from './token-savings';

// ─── Persistent original-text cache (IndexedDB) + auto-dedup hash ───────────

export const OPTIMIZATION_IDB_DB_NAME = 'udb-optimization-cache';
export const OPTIMIZATION_ORIGINALS_STORE_NAME = 'originals';
export const OPTIMIZATION_AUTO_PROCESSED_STORE_NAME = 'autoProcessed';
/** In-memory bound for tracked auto-processed hashes (legacy processed-set limit was 20). */
export const MAX_TRACKED_AUTO_PROCESSED_HASHES = 100;

/** Minimal structural IndexedDB surface (no DOM-lib assumption; mirrors vector store). */
export interface OptimizationIdbRequestLike<T> {
  result: T;
  error: unknown;
  onsuccess: (() => void) | null;
  onerror: (() => void) | null;
  onupgradeneeded?: (() => void) | null;
}

export interface OptimizationIdbObjectStoreLike {
  put(value: unknown): OptimizationIdbRequestLike<unknown>;
  get(key: string): OptimizationIdbRequestLike<unknown>;
  delete(key: string): OptimizationIdbRequestLike<unknown>;
  getAllKeys(): OptimizationIdbRequestLike<readonly string[]>;
}

export interface OptimizationIdbTransactionLike {
  objectStore(name: string): OptimizationIdbObjectStoreLike;
}

export interface OptimizationIdbDatabaseLike {
  transaction(storeName: string, mode?: string): OptimizationIdbTransactionLike;
  createObjectStore(name: string, options?: { readonly keyPath?: string }): unknown;
}

export interface OptimizationIndexedDbFactoryLike {
  open(name: string, version?: number): OptimizationIdbRequestLike<OptimizationIdbDatabaseLike>;
}

interface PersistedOptimizationOriginal {
  readonly key: string;
  readonly chatId: string;
  readonly messageId: string;
  readonly content: string;
  readonly updatedAt: number;
}

interface PersistedAutoProcessedEntry {
  readonly key: string;
  readonly chatId: string;
  readonly messageId: string;
  readonly contentHash: string;
  readonly updatedAt: number;
}

function isOptimizationRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function detectOptimizationIndexedDb(
  explicit: OptimizationIndexedDbFactoryLike | null | undefined,
): OptimizationIndexedDbFactoryLike | undefined {
  if (explicit === null) return undefined;
  if (explicit && typeof explicit.open === 'function') return explicit;
  try {
    if (typeof globalThis !== 'undefined' && 'indexedDB' in globalThis) {
      const candidate = (globalThis as unknown as { indexedDB?: unknown }).indexedDB;
      if (candidate && typeof candidate === 'object' && typeof (candidate as { open?: unknown }).open === 'function') {
        return candidate as OptimizationIndexedDbFactoryLike;
      }
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function optimizationIdbRequestToPromise<T>(request: OptimizationIdbRequestLike<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = (): void => resolve(request.result);
    request.onerror = (): void =>
      reject(request.error instanceof Error ? request.error : new Error(String(request.error ?? 'IndexedDB request failed')));
  });
}

/**
 * Post-MVU-strip SHA-256 fingerprint of message content (d681465c
 * `computeAutoOptimizationContentHash_ACU`): MVU variable blocks appended
 * after generation do not change the fingerprint, so an unchanged floor is
 * recognized even when a variable block was appended in the meantime.
 */
export function computeAutoOptimizationContentHash(content: string): string {
  return computeFingerprintHex(stripMvuUpdateBlocks(typeof content === 'string' ? content : ''));
}

export const computeAutoOptimizationHash = computeAutoOptimizationContentHash;

// ─── TB-08: persisted original on chat message `extra` ──────────────────────
// d681465c `replaceChatMessage_ACU`: first write-back saves
// `extra._acu_original_content` (+ `_acu_last_optimized_at` /
// `_acu_last_optimized_message_id`); re-optimization must NEVER overwrite
// the original, so「重新优化（从原文重算）」survives reload/restart/chat-switch.

export const ACU_ORIGINAL_CONTENT_EXTRA_KEY = '_acu_original_content';
export const ACU_LAST_OPTIMIZED_AT_EXTRA_KEY = '_acu_last_optimized_at';
export const ACU_LAST_OPTIMIZED_MESSAGE_ID_EXTRA_KEY = '_acu_last_optimized_message_id';

/** Reads the persisted pre-optimization original from a message `extra`, if any. */
export function readPersistedOriginalContent(
  extra: Record<string, unknown> | undefined | null,
): string | null {
  const value = extra?.[ACU_ORIGINAL_CONTENT_EXTRA_KEY];
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/**
 * Builds the `extra` to persist on optimized write-back: keeps any existing
 * `_acu_original_content` (never overwrites the first original), otherwise
 * records `originalContent`; always refreshes last-optimized timestamps.
 */
export function buildPersistedOptimizationExtra(
  existingExtra: Record<string, unknown> | undefined | null,
  originalContent: string,
  optimizedAt: number = Date.now(),
  messageId?: unknown,
): Record<string, unknown> {
  const extra: Record<string, unknown> = { ...(existingExtra ?? {}) };
  if (readPersistedOriginalContent(extra) === null && typeof originalContent === 'string') {
    extra[ACU_ORIGINAL_CONTENT_EXTRA_KEY] = originalContent;
  }
  extra[ACU_LAST_OPTIMIZED_AT_EXTRA_KEY] = optimizedAt;
  if (typeof messageId === 'string' && messageId.trim().length > 0) {
    extra[ACU_LAST_OPTIMIZED_MESSAGE_ID_EXTRA_KEY] = messageId;
  } else if (typeof messageId === 'number' && Number.isFinite(messageId)) {
    extra[ACU_LAST_OPTIMIZED_MESSAGE_ID_EXTRA_KEY] = messageId;
  }
  return extra;
}

export const buildPersistedOptimizationExtra_ACU = buildPersistedOptimizationExtra;
export const readPersistedOriginalContent_ACU = readPersistedOriginalContent;

/**
 * Index of the last message in `chat` carrying a persisted original, or -1.
 * Lets the content-replace store re-discover its「重新优化」target after a
 * reload even though its in-memory index reset to -1.
 */
export function findLastOptimizedMessageIndexInChat(
  chat: readonly { readonly extra?: Record<string, unknown> | undefined }[],
): number {
  for (let index = chat.length - 1; index >= 0; index -= 1) {
    if (readPersistedOriginalContent(chat[index]?.extra) !== null) return index;
  }
  return -1;
}

export const findLastOptimizedMessageIndexInChat_ACU = findLastOptimizedMessageIndexInChat;

/** Payload handed to the post-compression hook (e.g. vector/worldbook index sync). */
export interface ChronicleCompressedHookInfo {
  readonly entries: readonly ChronicleEntryInput[];
  readonly outputs: readonly ChronicleCompressionOutput[];
  readonly savedChars: number;
  readonly source: TokenSavingsSource;
}

export type ChronicleCompressedHook = (
  info: ChronicleCompressedHookInfo,
) => void | Promise<void>;

export interface OptimizationDomainOptions {
  readonly aiGateway: IAiGateway;
  readonly settings?: ISettingsDomain;
  /** Real host token counter for token-based saving validation (manual + auto). */
  readonly host?: TokenCounterHostLike;
  readonly countTokens?: TokenCountFn;
  readonly getTokenCountAsync?: TokenCountFn;
  readonly decisionClient?: DecisionApiClient;
  readonly fetchFn?: typeof fetch;
  readonly placeholderContextProvider?: () => OptimizationPlaceholderContext | undefined;
  readonly clock?: Clock;
  readonly logger?: Logger;
  readonly maxCacheSize?: number;
  /** Initial chat scope for the original-text cache. */
  readonly chatId?: string;
  /**
   * Invoked after each successful compression batch with the VERIFIED
   * outputs (audit-passed, changed, originals unchanged). Wave 3/4 routers
   * use this to re-sync the chronicle vector index / worldbook right after
   * write-back instead of leaving stale pre-compression text indexed.
   */
  readonly onChronicleCompressed?: ChronicleCompressedHook;
  /**
   * IndexedDB factory for persistent original-text baselines + auto-processed
   * hashes. Defaults to `globalThis.indexedDB` when present; pass `null` to
   * force the clean in-memory LRU fallback (tests / non-IDB hosts). Zero
   * `localStorage` usage either way.
   */
  readonly indexedDB?: OptimizationIndexedDbFactoryLike | null;
  readonly optimizationDbName?: string;
  /** Dynamic template evaluation defaults (`<if>`/`{[db...]}`/numeric tags); per-request fields override. */
  readonly templateEval?: OptimizationTemplateEvalOptions;
  readonly sqliteEngine?: ISqliteEngine;
  readonly catalog?: TableCatalog;
  readonly evalContext?: TemplateEvalContext;
  readonly nameMapper?: NameMapper;
  readonly rng?: () => number;
  readonly seedContent?: string;
  readonly plotContent?: string;
}

export class OptimizationDomainService implements IOptimizationDomain {
  private readonly aiGateway: IAiGateway;
  private readonly settings: ISettingsDomain | undefined;
  private readonly decisionClient: DecisionApiClient | undefined;
  private readonly fetchFn: typeof fetch | undefined;
  private readonly placeholderContextProvider: OptimizationDomainOptions['placeholderContextProvider'];
  private readonly clock: Clock;
  private readonly logger: Logger;
  private readonly cache: OptimizationCache;
  private readonly compressor: ChronicleCompressor;
  private readonly activeOptimizationControllers = new Set<AbortController>();
  private readonly onChronicleCompressed: ChronicleCompressedHook | undefined;
  private currentChatId: string | undefined;
  private lastOptimizedChatId: string | undefined;
  private lastOptimizedMessageId: string | undefined;
  private disposed = false;
  private readonly maxCacheSize: number;
  private readonly idbFactory: OptimizationIndexedDbFactoryLike | undefined;
  private readonly idbDbName: string;
  private readonly constructorTemplateEval: OptimizationTemplateEvalOptions;
  private readonly processedHashes = new Map<string, string>();
  private readonly pendingPersistence = new Set<Promise<void>>();
  private idbDbPromise: Promise<OptimizationIdbDatabaseLike> | undefined;

  constructor(options: OptimizationDomainOptions) {
    this.aiGateway = options.aiGateway;
    this.settings = options.settings;
    this.decisionClient = options.decisionClient;
    this.fetchFn = options.fetchFn;
    this.placeholderContextProvider = options.placeholderContextProvider;
    this.clock = options.clock ?? SYSTEM_CLOCK;
    this.logger = options.logger ?? NOOP_LOGGER;
    this.onChronicleCompressed = options.onChronicleCompressed;
    this.currentChatId = options.chatId?.trim() ? options.chatId.trim() : undefined;
    this.maxCacheSize = options.maxCacheSize ?? DEFAULT_OPTIMIZATION_CACHE_SIZE;
    this.cache = new OptimizationCache(this.maxCacheSize);
    this.idbFactory = detectOptimizationIndexedDb(options.indexedDB);
    this.idbDbName = options.optimizationDbName?.trim() || OPTIMIZATION_IDB_DB_NAME;
    this.constructorTemplateEval = {
      ...(options.templateEval ?? {}),
      ...(options.sqliteEngine ? { sqliteEngine: options.sqliteEngine } : {}),
      ...(options.catalog ? { catalog: options.catalog } : {}),
      ...(options.evalContext ? { evalContext: options.evalContext } : {}),
      ...(options.nameMapper ? { nameMapper: options.nameMapper } : {}),
      ...(options.rng ? { rng: options.rng } : {}),
      ...(options.seedContent !== undefined ? { seedContent: options.seedContent } : {}),
      ...(options.plotContent !== undefined ? { plotContent: options.plotContent } : {}),
    };
    this.compressor = new ChronicleCompressor({
      aiGateway: this.aiGateway,
      logger: this.logger,
      resolvePresetId: ref => this.canonicalPresetRef(ref),
      ...(options.countTokens ? { countTokens: options.countTokens } : {}),
      ...(options.getTokenCountAsync ? { getTokenCountAsync: options.getTokenCountAsync } : {}),
      ...(options.host ? { host: options.host } : {}),
    });
  }

  /**
   * Canonicalizes a preset ref (UI stores preset NAMEs) to a preset id by
   * id-or-name lookup in the settings domain. Unknown refs pass through
   * unchanged so gateway role/active fallback still applies.
   */
  private canonicalPresetRef(ref: string): string {
    const presets = this.settings?.listApiPresets() ?? [];
    return resolvePresetIdByIdOrName(presets, ref) ?? ref;
  }

  /**
   * Chat-switch hook: sets the chat scope used for bare `messageId` cache
   * lookups, so a floor number in the new chat can never resolve to the old
   * chat's original. Callers may additionally pass `chatId` explicitly per
   * request; entries stay isolated per chat regardless.
   */
  handleChatChanged(chatId: string | null | undefined): void {
    this.currentChatId = chatId?.trim() ? chatId.trim() : undefined;
    if (this.currentChatId) {
      // Best-effort hydration of persisted baselines for the new chat; memory
      // hits stay synchronous, IndexedDB loads never block the switch.
      this.trackPersistence(this.loadPersistedOriginalsForChat(this.currentChatId));
    }
  }

  /** Alias for {@link handleChatChanged}. */
  setCurrentChatId(chatId: string | null | undefined): void {
    this.handleChatChanged(chatId);
  }

  getCurrentChatId(): string | undefined {
    return this.currentChatId;
  }

  getLastOptimizedChatId(): string | undefined {
    return this.lastOptimizedChatId;
  }

  getLastOptimizedMessageId(): string | undefined {
    return this.lastOptimizedMessageId;
  }

  clearCachedOriginalsForChat(chatId: string): void {
    this.cache.clearChat(chatId);
    this.trackPersistence(this.deletePersistedOriginalsForChat(chatId));
  }

  /** Alias for {@link clearCachedOriginalsForChat}. */
  clearCacheForChat(chatId: string): void {
    this.clearCachedOriginalsForChat(chatId);
  }

  clearCachedOriginals(): void {
    this.cache.clear();
    this.trackPersistence(this.deleteAllPersistedOriginals());
  }

  private resolveCacheChatId(explicitChatId?: string): string | undefined {
    const explicit = explicitChatId?.trim();
    if (explicit) return explicit;
    return this.currentChatId;
  }

  // ─── IndexedDB persistence (best-effort; in-memory LRU is the fallback) ───

  private trackPersistence(operation: Promise<unknown>): void {
    const tracked: Promise<void> = operation.then(
      (): void => undefined,
      (): void => undefined,
    );
    this.pendingPersistence.add(tracked);
    void tracked.then((): void => {
      this.pendingPersistence.delete(tracked);
    });
  }

  /** Resolves once all tracked fire-and-forget persistence work has settled. */
  async whenPersistenceIdle(): Promise<void> {
    while (this.pendingPersistence.size > 0) {
      await Promise.allSettled(Array.from(this.pendingPersistence));
    }
  }

  waitForPersistence(): Promise<void> {
    return this.whenPersistenceIdle();
  }

  private openOptimizationDb(): Promise<OptimizationIdbDatabaseLike> {
    if (!this.idbFactory) {
      return Promise.reject(new Error('IndexedDB unavailable'));
    }
    if (!this.idbDbPromise) {
      const factory = this.idbFactory;
      const dbName = this.idbDbName;
      this.idbDbPromise = new Promise<OptimizationIdbDatabaseLike>((resolve, reject) => {
        let request: OptimizationIdbRequestLike<OptimizationIdbDatabaseLike>;
        try {
          request = factory.open(dbName, 1);
        } catch (error) {
          reject(error instanceof Error ? error : new Error(String(error)));
          return;
        }
        request.onupgradeneeded = (): void => {
          try {
            request.result.createObjectStore(OPTIMIZATION_ORIGINALS_STORE_NAME, { keyPath: 'key' });
          } catch (error) {
            this.logger.warn('[OptimizationDomain] IndexedDB createObjectStore(originals) failed:', error instanceof Error ? error.message : String(error));
          }
          try {
            request.result.createObjectStore(OPTIMIZATION_AUTO_PROCESSED_STORE_NAME, { keyPath: 'key' });
          } catch (error) {
            this.logger.warn('[OptimizationDomain] IndexedDB createObjectStore(autoProcessed) failed:', error instanceof Error ? error.message : String(error));
          }
        };
        request.onsuccess = (): void => resolve(request.result);
        request.onerror = (): void =>
          reject(request.error instanceof Error ? request.error : new Error(String(request.error ?? 'IndexedDB open failed')));
      });
      this.idbDbPromise.catch((): void => {
        this.idbDbPromise = undefined;
      });
    }
    return this.idbDbPromise;
  }

  private async idbRun<T>(
    storeName: string,
    mode: string,
    action: (store: OptimizationIdbObjectStoreLike) => OptimizationIdbRequestLike<T>,
  ): Promise<T> {
    const db = await this.openOptimizationDb();
    const transaction = db.transaction(storeName, mode);
    return optimizationIdbRequestToPromise(action(transaction.objectStore(storeName)));
  }

  private async idbGetOriginal(key: string): Promise<PersistedOptimizationOriginal | null> {
    if (!this.idbFactory) return null;
    try {
      const record = await this.idbRun<unknown>(OPTIMIZATION_ORIGINALS_STORE_NAME, 'readonly', store => store.get(key));
      if (!isOptimizationRecord(record)) return null;
      const content = record['content'];
      const messageId = record['messageId'];
      if (typeof content !== 'string' || typeof messageId !== 'string') return null;
      return {
        key: typeof record['key'] === 'string' ? record['key'] : key,
        chatId: typeof record['chatId'] === 'string' ? record['chatId'] : '',
        messageId,
        content,
        updatedAt: typeof record['updatedAt'] === 'number' ? record['updatedAt'] : 0,
      };
    } catch {
      return null;
    }
  }

  private async idbListOriginalKeys(): Promise<string[]> {
    if (!this.idbFactory) return [];
    try {
      const keys = await this.idbRun<readonly string[]>(OPTIMIZATION_ORIGINALS_STORE_NAME, 'readonly', store => store.getAllKeys());
      return Array.from(keys ?? []);
    } catch {
      return [];
    }
  }

  private async persistOriginalBaseline(
    chatId: string | undefined,
    messageId: string,
    content: string,
  ): Promise<boolean> {
    if (!this.idbFactory || !messageId) return false;
    const key = buildOptimizationCacheKey(chatId, messageId);
    const record: PersistedOptimizationOriginal = {
      key,
      chatId: chatId ?? '',
      messageId,
      content,
      updatedAt: Date.now(),
    };
    try {
      await this.idbRun(OPTIMIZATION_ORIGINALS_STORE_NAME, 'readwrite', store => store.put(record));
      await this.prunePersistedOriginals();
      return true;
    } catch (error) {
      this.logger.warn('[OptimizationDomain] Persisting optimization original to IndexedDB failed:', error instanceof Error ? error.message : String(error));
      return false;
    }
  }

  private async prunePersistedOriginals(): Promise<void> {
    if (this.maxCacheSize <= 0) return;
    const keys = await this.idbListOriginalKeys();
    if (keys.length <= this.maxCacheSize) return;
    const records: PersistedOptimizationOriginal[] = [];
    for (const key of keys) {
      const record = await this.idbGetOriginal(key);
      if (record) records.push(record);
    }
    records.sort((a, b) => a.updatedAt - b.updatedAt || (a.key < b.key ? -1 : 1));
    const excess = records.slice(0, records.length - this.maxCacheSize);
    for (const record of excess) {
      try {
        await this.idbRun(OPTIMIZATION_ORIGINALS_STORE_NAME, 'readwrite', store => store.delete(record.key));
      } catch {
        // Pruning is best-effort; a failed delete only leaves a stale baseline.
      }
    }
  }

  private async deletePersistedOriginalsForChat(chatId: string): Promise<number> {
    if (!this.idbFactory) return 0;
    const prefix = `${chatId.trim()}::`;
    if (!prefix || prefix === '::') return 0;
    const keys = await this.idbListOriginalKeys();
    let deleted = 0;
    for (const key of keys) {
      if (!key.startsWith(prefix)) continue;
      try {
        await this.idbRun(OPTIMIZATION_ORIGINALS_STORE_NAME, 'readwrite', store => store.delete(key));
        deleted += 1;
      } catch {
        // Best-effort cleanup.
      }
    }
    return deleted;
  }

  private async deleteAllPersistedOriginals(): Promise<number> {
    if (!this.idbFactory) return 0;
    const keys = await this.idbListOriginalKeys();
    let deleted = 0;
    for (const key of keys) {
      try {
        await this.idbRun(OPTIMIZATION_ORIGINALS_STORE_NAME, 'readwrite', store => store.delete(key));
        deleted += 1;
      } catch {
        // Best-effort cleanup.
      }
    }
    return deleted;
  }

  /**
   * Loads persisted baselines from IndexedDB into the in-memory LRU.
   * With `chatId`, only that chat's entries load; without it, all load.
   * Returns the number of entries loaded (0 without IndexedDB).
   */
  async loadPersistedOriginalsForChat(chatId?: string): Promise<number> {
    if (!this.idbFactory) return 0;
    const chat = chatId?.trim();
    const keys = await this.idbListOriginalKeys();
    let loaded = 0;
    for (const key of keys) {
      if (chat && !key.startsWith(`${chat}::`)) continue;
      const record = await this.idbGetOriginal(key);
      if (!record) continue;
      this.cache.setForChat(record.chatId ? record.chatId : undefined, record.messageId, record.content);
      loaded += 1;
    }
    return loaded;
  }

  /** Async cache read: memory first, then IndexedDB (hydrating the LRU). */
  async getCachedOriginalAsync(messageId: string, chatId?: string): Promise<string | null> {
    const resolvedChatId = this.resolveCacheChatId(chatId);
    const memory = this.cache.get(messageId, resolvedChatId);
    if (memory !== null) return memory;
    if (!this.idbFactory) return null;
    const key = buildOptimizationCacheKey(resolvedChatId, messageId);
    const record = await this.idbGetOriginal(key);
    if (!record) return null;
    this.cache.setForChat(record.chatId ? record.chatId : resolvedChatId, record.messageId, record.content);
    return record.content;
  }

  /** Async restore: pops memory (and the persisted entry), falling back to IndexedDB. */
  async restoreCachedOriginalAsync(messageId: string, chatId?: string): Promise<string | null> {
    const resolvedChatId = this.resolveCacheChatId(chatId);
    const memory = this.cache.pop(messageId, resolvedChatId);
    if (memory !== null) {
      this.trackPersistence(this.idbRun(OPTIMIZATION_ORIGINALS_STORE_NAME, 'readwrite', store =>
        store.delete(buildOptimizationCacheKey(resolvedChatId, messageId)),
      ).catch((): unknown => undefined));
      return memory;
    }
    const persisted = await this.getCachedOriginalAsync(messageId, resolvedChatId);
    if (persisted === null) return null;
    this.cache.pop(messageId, resolvedChatId);
    this.trackPersistence(this.idbRun(OPTIMIZATION_ORIGINALS_STORE_NAME, 'readwrite', store =>
      store.delete(buildOptimizationCacheKey(resolvedChatId, messageId)),
    ).catch((): unknown => undefined));
    return persisted;
  }

  // ─── Auto-optimization SHA-256 dedup ──────────────────────────────────────

  private rememberProcessedHash(key: string, hash: string): void {
    this.processedHashes.delete(key);
    this.processedHashes.set(key, hash);
    while (this.processedHashes.size > MAX_TRACKED_AUTO_PROCESSED_HASHES) {
      const oldestKey = this.processedHashes.keys().next();
      if (oldestKey.done) break;
      this.processedHashes.delete(oldestKey.value);
    }
  }

  private recallProcessedHash(key: string): string | undefined {
    const hash = this.processedHashes.get(key);
    if (hash === undefined) return undefined;
    this.processedHashes.delete(key);
    this.processedHashes.set(key, hash);
    return hash;
  }

  private async idbGetProcessedHash(key: string): Promise<string | null> {
    if (!this.idbFactory) return null;
    try {
      const record = await this.idbRun<unknown>(OPTIMIZATION_AUTO_PROCESSED_STORE_NAME, 'readonly', store => store.get(key));
      if (!isOptimizationRecord(record)) return null;
      const hash = record['contentHash'];
      return typeof hash === 'string' && hash.length > 0 ? hash : null;
    } catch {
      return null;
    }
  }

  computeAutoOptimizationContentHash(content: string): string {
    return computeAutoOptimizationContentHash(content);
  }

  /**
   * True when this `(chatId, messageId)` was already successfully optimized
   * and its current MVU-stripped content fingerprint is unchanged.
   */
  async shouldSkipDuplicateAutoOptimization(
    messageId: string,
    content: string,
    chatId?: string,
  ): Promise<boolean> {
    if (!messageId || !content) return false;
    const key = buildOptimizationCacheKey(this.resolveCacheChatId(chatId), messageId);
    let recorded = this.recallProcessedHash(key);
    if (recorded === undefined) {
      recorded = (await this.idbGetProcessedHash(key)) ?? undefined;
      if (recorded !== undefined) this.rememberProcessedHash(key, recorded);
    }
    return recorded !== undefined && recorded === computeAutoOptimizationContentHash(content);
  }

  /**
   * Records the post-write-back fingerprint for `(chatId, messageId)`
   * (memory LRU + IndexedDB). Returns the recorded hash, or `null` when
   * either input is missing (fail-open: never blocks a future run).
   */
  async recordAutoOptimizationProcessed(
    messageId: string,
    content: string,
    chatId?: string,
  ): Promise<string | null> {
    if (!messageId || !content) return null;
    const resolvedChatId = this.resolveCacheChatId(chatId);
    const hash = computeAutoOptimizationContentHash(content);
    const key = buildOptimizationCacheKey(resolvedChatId, messageId);
    this.rememberProcessedHash(key, hash);
    if (this.idbFactory) {
      const record: PersistedAutoProcessedEntry = {
        key,
        chatId: resolvedChatId ?? '',
        messageId,
        contentHash: hash,
        updatedAt: Date.now(),
      };
      try {
        await this.idbRun(OPTIMIZATION_AUTO_PROCESSED_STORE_NAME, 'readwrite', store => store.put(record));
      } catch (error) {
        this.logger.warn('[OptimizationDomain] Persisting auto-processed hash to IndexedDB failed:', error instanceof Error ? error.message : String(error));
      }
    }
    return hash;
  }

  private isAutoDedupEnabled(request: {
    readonly automatic?: boolean;
    readonly manual?: boolean;
    readonly bypassDedup?: boolean;
    readonly bypassGate?: boolean;
    readonly testMode?: boolean;
  }): boolean {
    if (request.testMode || request.manual || request.bypassDedup) return false;
    if (request.automatic === true) return true;
    // Automatic generation-ended runs do not bypass the gate; manual/test
    // entry points pass bypassGate/testMode and always run.
    return request.bypassGate !== true;
  }

  private resolveTemplateEval(request: {
    readonly templateEval?: OptimizationTemplateEvalOptions;
    readonly sqliteEngine?: ISqliteEngine;
    readonly catalog?: TableCatalog;
    readonly evalContext?: TemplateEvalContext;
    readonly nameMapper?: NameMapper;
    readonly rng?: () => number;
    readonly seedContent?: string;
    readonly plotContent?: string;
  }): OptimizationTemplateEvalOptions {
    return {
      ...this.constructorTemplateEval,
      ...(request.templateEval ?? {}),
      ...(request.sqliteEngine ? { sqliteEngine: request.sqliteEngine } : {}),
      ...(request.catalog ? { catalog: request.catalog } : {}),
      ...(request.evalContext ? { evalContext: request.evalContext } : {}),
      ...(request.nameMapper ? { nameMapper: request.nameMapper } : {}),
      ...(request.rng ? { rng: request.rng } : {}),
      ...(request.seedContent !== undefined ? { seedContent: request.seedContent } : {}),
      ...(request.plotContent !== undefined ? { plotContent: request.plotContent } : {}),
    };
  }

  getOptimizationSettings(): ContentOptimizationSettings {
    const sections = this.settings?.getActiveProfile().sections;
    const rawSection = sections?.['contentOptimizationSettings'] ?? sections?.['contentOptimization'];
    return normalizeContentOptimizationSettings(rawSection);
  }

  getTokenSavingsSettings(): TokenSavingsSettings {
    const rawSection = this.settings?.getActiveProfile().sections['tokenSavings'];
    return normalizeTokenSavingsSettings(rawSection);
  }

  async optimizeContent(request: {
    messageId: string;
    content: string;
    /** Chat scope for the original cache (`(chatId, messageId)`); defaults to the current chat. */
    chatId?: string;
    recentContext?: string;
    /** Current-turn user input for the `$8` placeholder. */
    userMessage?: string;
    placeholderContext?: OptimizationPlaceholderContext;
    bypassGate?: boolean;
    /** Test-button path: runs even when the feature toggle is off. */
    bypassEnabled?: boolean;
    /** Full test mode (bypasses enabled/min-length/gate, tag-filters input, skips caching). */
    testMode?: boolean;
    signal?: AbortSignal;
    /**
     * Automatic generation-ended path: enables post-MVU-strip SHA-256 dedup
     * (identical unchanged content is skipped without a model call). When
     * omitted, dedup is active for non-bypass (gate-evaluated) runs and
     * manual-style runs (`bypassGate`/`testMode`) always execute.
     */
    automatic?: boolean;
    /** Manual re-optimize: always runs, never dedup-skipped. */
    manual?: boolean;
    /** Explicitly disables SHA-256 dedup for this call. */
    bypassDedup?: boolean;
    /**
     * TB-07: per-call loop-pass override. Manual confirm mode passes `1`
     * per user-confirmed loop; unset uses `settings.loopCount`.
     */
    loopCount?: number;
    readonly templateEval?: OptimizationTemplateEvalOptions;
    readonly sqliteEngine?: ISqliteEngine;
    readonly catalog?: TableCatalog;
    readonly evalContext?: TemplateEvalContext;
    readonly nameMapper?: NameMapper;
    readonly rng?: () => number;
    readonly seedContent?: string;
    readonly plotContent?: string;
  }): Promise<ExtendedContentOptimizationResult> {
    if (this.disposed) {
      return {
        status: 'aborted',
        originalContent: request.content,
        candidates: [],
        selectedContent: null,
      };
    }

    const linked = createLinkedAbortController(request.signal);
    this.activeOptimizationControllers.add(linked.controller);
    const effectiveChatId = this.resolveCacheChatId(request.chatId);

    // Automatic-mode dedup: identical (post-MVU-strip) content that was
    // already successfully optimized for this floor is not re-optimized.
    // Manual re-optimize / test-mode calls always run (see isAutoDedupEnabled).
    if (this.isAutoDedupEnabled(request) && await this.shouldSkipDuplicateAutoOptimization(
      request.messageId,
      request.content,
      effectiveChatId,
    )) {
      this.activeOptimizationControllers.delete(linked.controller);
      linked.dispose();
      return {
        status: 'skipped_by_gate',
        originalContent: request.content,
        candidates: [],
        selectedContent: null,
        gateOutcome: {
          shouldOptimize: false,
          reason: 'duplicate_auto_optimization',
          skipped: true,
          durationMs: 0,
        },
      };
    }

    // Hydrate a persisted baseline (survives TT refresh) into the in-memory
    // LRU before the run so set-if-absent never overwrites the true original.
    if (!request.testMode) {
      await this.getCachedOriginalAsync(request.messageId, effectiveChatId);
    }

    try {
      const providerContext = this.placeholderContextProvider?.();
      const placeholderContext = {
        ...(providerContext ?? {}),
        ...(request.placeholderContext ?? {}),
        ...(request.userMessage !== undefined ? { userMessage: request.userMessage } : {}),
      };
      const result = await runContentOptimization({
        messageId: request.messageId,
        content: request.content,
        ...(effectiveChatId ? { chatId: effectiveChatId } : {}),
        recentContext: request.recentContext,
        ...(request.userMessage !== undefined ? { userMessage: request.userMessage } : {}),
        ...(Object.keys(placeholderContext).length > 0 ? { placeholderContext } : {}),
        settings: this.getOptimizationSettings(),
        aiGateway: this.aiGateway,
        ...(this.decisionClient ? { decisionClient: this.decisionClient } : {}),
        ...(this.fetchFn ? { fetchFn: this.fetchFn } : {}),
        cache: this.cache,
        ...(request.loopCount !== undefined ? { loopCount: request.loopCount } : {}),
        bypassGate: request.bypassGate,
        bypassEnabled: request.bypassEnabled,
        testMode: request.testMode,
        resolvePresetId: ref => this.canonicalPresetRef(ref),
        clock: this.clock,
        signal: linked.controller.signal,
        templateEval: this.resolveTemplateEval(request),
      });
      // TB-06: gate failure proceeds fail-safe — log the same wording the
      // router toasts (`决策判定失败（...），本楼照常替换`).
      if (isDecisionGateFailureOutcome(result.gateOutcome)) {
        this.logger.warn(`[OptimizationDomain] 决策判定失败（${decisionGateFailureDetail(result.gateOutcome)}），本楼照常替换`);
      }
      // TB-06: a quality `skipped_by_gate` verdict records the floor's
      // fingerprint so a duplicate GENERATION_ENDED is dedup-skipped
      // locally instead of re-running (and re-paying for) the decision model.
      if (result.status === 'skipped_by_gate' && isDecisionGateQualitySkipOutcome(result.gateOutcome)) {
        await this.recordAutoOptimizationProcessed(
          request.messageId,
          request.content,
          effectiveChatId,
        );
      }
      if (result.status === 'ok') {
        this.lastOptimizedChatId = effectiveChatId;
        this.lastOptimizedMessageId = request.messageId;
        if (!request.testMode) {
          const baseline = this.cache.get(request.messageId, effectiveChatId);
          if (baseline !== null) {
            await this.persistOriginalBaseline(effectiveChatId, request.messageId, baseline);
          }
          const selectedForHash = result.selectedContent ?? request.content;
          if (selectedForHash) {
            await this.recordAutoOptimizationProcessed(
              request.messageId,
              selectedForHash,
              effectiveChatId,
            );
          }
        }
      }
      return result;
    } finally {
      this.activeOptimizationControllers.delete(linked.controller);
      linked.dispose();
    }
  }

  cancelContentOptimization(reason?: string): void {
    const message = reason?.trim() || 'Content optimization cancelled';
    for (const controller of this.activeOptimizationControllers) {
      if (!controller.signal.aborted) {
        const error = new Error(message);
        error.name = 'AbortError';
        controller.abort(error);
      }
    }
    this.activeOptimizationControllers.clear();
  }

  /**
   * Returns the cached original for `(chatId?, messageId)`. The chat id
   * defaults to the current chat (see {@link handleChatChanged}); passing it
   * explicitly is safest. A bare floor id from another chat never resolves.
   */
  getCachedOriginal(messageId: string, chatId?: string): string | null {
    return this.cache.get(messageId, this.resolveCacheChatId(chatId));
  }

  restoreCachedOriginal(messageId: string, chatId?: string): string | null {
    const resolvedChatId = this.resolveCacheChatId(chatId);
    const popped = this.cache.pop(messageId, resolvedChatId);
    if (popped !== null && this.idbFactory) {
      this.trackPersistence(this.idbRun(OPTIMIZATION_ORIGINALS_STORE_NAME, 'readwrite', store =>
        store.delete(buildOptimizationCacheKey(resolvedChatId, messageId)),
      ).catch((): unknown => undefined));
    }
    return popped;
  }

  async compressChronicleEntries(request: {
    entries: readonly ChronicleEntryInput[];
    signal?: AbortSignal;
    source?: TokenSavingsSource;
    /**
     * Pre-fill snapshot of the same rows. When given, ONLY new/changed rows
     * are compressed — never the whole history on first run.
     */
    changedFrom?: readonly ChronicleEntryInput[];
    /**
     * Current text by rowId at write-back time. When given, outputs whose
     * original was concurrently edited are dropped (lost-update guard).
     */
    currentTextByRowId?: Readonly<Record<string, string>>;
    /** Per-call post-compression hook (e.g. vector index re-sync). */
    onCompressed?: ChronicleCompressedHook;
    /** Chat scope used to resolve persisted table locks from settings. */
    chatId?: string;
    sheetKey?: string;
    columnName?: string;
    column?: string;
    lockedRowIds?: ReadonlySet<string> | readonly string[];
    blockedRowIds?: ReadonlySet<string> | readonly string[];
    lockBucket?: unknown;
    tableLockBucket?: unknown;
    locks?: unknown;
    locksBySheetKey?: Readonly<Record<string, unknown>>;
    sheet?: unknown;
    chronicleColumnLocked?: boolean;
    /** Per-call real token counter (wins over the constructor counter). */
    countTokens?: TokenCountFn;
    getTokenCountAsync?: TokenCountFn;
    host?: TokenCounterHostLike;
  }): Promise<ExtendedChronicleCompressionBatchResult> {
    if (this.disposed) {
      return {
        status: 'aborted',
        compressedCount: 0,
        auditedCount: 0,
        savedChars: 0,
        outputs: [],
        processedCount: 0,
        compressedChangedCount: 0,
        auditPassedCount: 0,
      };
    }

    const effectiveEntries = request.changedFrom
      ? selectChangedChronicleEntries(request.changedFrom, request.entries)
      : request.entries;
    const source = request.source ?? 'chronicle';
    const rawSettings = this.getTokenSavingsSettings();
    const settings = {
      ...rawSettings,
      compressionPreset: rawSettings.compressionPreset
        ? this.canonicalPresetRef(rawSettings.compressionPreset)
        : rawSettings.compressionPreset,
      auditPreset: rawSettings.auditPreset
        ? this.canonicalPresetRef(rawSettings.auditPreset)
        : rawSettings.auditPreset,
    };

    // P0-12: resolve persisted table locks for the chronicle sheet from the
    // active settings profile (scope = chatId::isolationKey, exactly like
    // table-domain's getLockScopeKey). Explicit request lock inputs merge on
    // top. Locked rows are refused by the compressor and again at verified
    // write-back below — never written, even when the caller (router) does
    // not itself know about locks.
    const catalogForLocks = request.sheet ?? this.constructorTemplateEval.catalog ?? this.constructorTemplateEval.tableData;
    const selectedSheet = request.sheetKey
      ? { sheetKey: request.sheetKey, sheetName: '' }
      : (catalogForLocks ? selectChronicleCompressionSheetFromCatalog(catalogForLocks as Readonly<Record<string, { readonly name?: unknown }>>) : null);
    const resolvedSheetKey = selectedSheet?.sheetKey;
    const resolvedSheet = resolvedSheetKey && catalogForLocks
      ? (catalogForLocks as Record<string, unknown>)[resolvedSheetKey]
      : request.sheet;
    const resolvedSheetContent = Array.isArray(resolvedSheet)
      ? resolvedSheet
      : (resolvedSheet && typeof resolvedSheet === 'object' && Array.isArray((resolvedSheet as { content?: unknown }).content)
        ? (resolvedSheet as { content: unknown }).content
        : undefined);
    const headersForColumn: readonly unknown[] = Array.isArray(resolvedSheetContent) && Array.isArray(resolvedSheetContent[0])
      ? (resolvedSheetContent[0] as readonly unknown[])
      : [];
    const columnIndexForLocks = headersForColumn.length > 0
      ? findChronicleCompressionColumnIndex(headersForColumn, resolvedSheet && typeof resolvedSheet === 'object' && 'name' in resolvedSheet ? String((resolvedSheet as { name?: unknown }).name ?? '') : undefined)
      : -1;
    const resolvedColumn = request.columnName ?? request.column
      ?? (columnIndexForLocks > 0 ? String(headersForColumn[columnIndexForLocks] ?? '') : '');

    const settingsBuckets: unknown[] = [];
    try {
      const profile = this.settings?.getActiveProfile();
      if (profile) {
        const chatForLocks = request.chatId?.trim() || this.currentChatId || 'default';
        const isolationForLocks = this.settings?.getActiveIsolationCode() ?? '';
        const scopeKey = `${chatForLocks}::${isolationForLocks}`;
        const scoped = profile.tableUpdateLocks?.[scopeKey];
        if (scoped) {
          if (resolvedSheetKey && resolvedSheetKey in scoped) {
            settingsBuckets.push(scoped[resolvedSheetKey]);
          } else if (!resolvedSheetKey) {
            settingsBuckets.push(...Object.values(scoped));
          }
        }
        const sectionLocks = profile.sections['tableUpdateLocks'];
        if (sectionLocks && typeof sectionLocks === 'object' && !Array.isArray(sectionLocks)) {
          const scopedSection = (sectionLocks as Record<string, unknown>)[scopeKey];
          if (scopedSection && typeof scopedSection === 'object' && !Array.isArray(scopedSection)) {
            const sectionRecord = scopedSection as Record<string, unknown>;
            if (resolvedSheetKey && resolvedSheetKey in sectionRecord) {
              settingsBuckets.push(sectionRecord[resolvedSheetKey]);
            } else if (!resolvedSheetKey) {
              settingsBuckets.push(...Object.values(sectionRecord));
            }
          }
        }
      }
    } catch {
      // Lock resolution is best-effort here; explicit request locks still apply.
    }
    const settingsLockedRowIds = collectChronicleLockedRowIds({
      locksBySheetKey: resolvedSheetKey
        ? Object.fromEntries(settingsBuckets.map((bucket, i) => [`__settings_${i}`, bucket]))
        : undefined,
      lockBucket: settingsBuckets.length === 1 ? settingsBuckets[0] : undefined,
      locks: settingsBuckets.length > 1 ? settingsBuckets : undefined,
      sheet: resolvedSheet,
      columnName: resolvedColumn,
      sheetKey: resolvedSheetKey,
    });
    const settingsColumnLocked = settingsBuckets.some(bucket =>
      resolveChronicleCompressionLocks(bucket, resolvedColumn, resolvedSheet).columnLocked);
    const lockedRowIds = new Set<string>([
      ...settingsLockedRowIds,
      ...collectChronicleLockedRowIds(request),
    ]);
    const chronicleColumnLocked: boolean = request.chronicleColumnLocked === true || settingsColumnLocked;

    const rawResult = await this.compressor.compressEntries(
      effectiveEntries,
      settings,
      request.signal,
      source,
      {
        lockedRowIds,
        ...(request.lockBucket !== undefined ? { lockBucket: request.lockBucket } : {}),
        ...(request.tableLockBucket !== undefined ? { tableLockBucket: request.tableLockBucket } : {}),
        ...(request.locks !== undefined ? { locks: request.locks } : {}),
        ...(request.locksBySheetKey ? { locksBySheetKey: request.locksBySheetKey } : {}),
        ...(resolvedSheetKey ? { sheetKey: resolvedSheetKey } : {}),
        ...(resolvedSheet !== undefined ? { sheet: resolvedSheet } : {}),
        ...(resolvedColumn ? { columnName: resolvedColumn } : {}),
        ...(chronicleColumnLocked ? { chronicleColumnLocked: true } : {}),
        ...(request.countTokens ? { countTokens: request.countTokens } : {}),
        ...(request.getTokenCountAsync ? { getTokenCountAsync: request.getTokenCountAsync } : {}),
        ...(request.host ? { host: request.host } : {}),
      },
    );

    let result = rawResult;
    if (rawResult.status === 'ok' && request.currentTextByRowId) {
      const verified = await selectVerifiedCompressionOutputsAsync({
        entries: effectiveEntries,
        outputs: rawResult.outputs,
        currentTextByRowId: request.currentTextByRowId,
        lockedRowIds,
        ...(chronicleColumnLocked ? { chronicleColumnLocked: true } : {}),
        ...(request.countTokens ? { countTokens: request.countTokens } : {}),
        ...(request.getTokenCountAsync ? { getTokenCountAsync: request.getTokenCountAsync } : {}),
        ...(request.host ? { host: request.host } : {}),
      });
      const originalByRowId = new Map(effectiveEntries.map(entry => [entry.rowId, entry.text]));
      const savedChars = verified.reduce(
        (sum, output) => sum + Math.max(0, (originalByRowId.get(output.rowId)?.length ?? 0) - output.compressedText.length),
        0,
      );
      result = {
        ...rawResult,
        outputs: verified,
        compressedCount: verified.length,
        compressedChangedCount: verified.length,
        auditPassedCount: verified.length,
        savedChars,
      };
    }

    if (result.status === 'ok' && result.outputs.length > 0) {
      const hook = request.onCompressed ?? this.onChronicleCompressed;
      if (hook) {
        try {
          await hook({
            entries: effectiveEntries,
            outputs: result.outputs,
            savedChars: result.savedChars,
            source,
          });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          this.logger.warn(`[OptimizationDomain] onChronicleCompressed hook failed: ${message}`);
        }
      }
    }

    return result;
  }

  stopAutoCompression(): void {
    this.compressor.stopAutoCompression();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.cancelContentOptimization('Optimization domain disposed');
    this.stopAutoCompression();
    this.cache.clear();
  }
}
