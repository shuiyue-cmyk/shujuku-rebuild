/**
 * domain/optimization/optimization-domain.ts — Orchestration service implementing
 * `IOptimizationDomain` for content optimization and chronicle token savings.
 *
 * Tracks content-optimization AbortControllers independently from chronicle compression
 * so `cancelContentOptimization(reason?)` never accidentally aborts token-savings runs.
 *
 * Instance-scoped, dependency-injected, zero global mutable state, zero `any`.
 */

import { NOOP_LOGGER, SYSTEM_CLOCK, type Clock, type Logger } from '../../core/contracts';
import type { IAiGateway, ISettingsDomain } from '../contracts';
import type {
  ContentOptimizationSettings,
  IOptimizationDomain,
  TokenSavingsSettings,
} from '../m5-contracts';
import type { DecisionApiClient } from '../recall/decision-api-client';
import {
  DEFAULT_OPTIMIZATION_CACHE_SIZE,
  OptimizationCache,
  normalizeContentOptimizationSettings,
  resolvePresetIdByIdOrName,
  runContentOptimization,
  type ExtendedContentOptimizationResult,
  type OptimizationPlaceholderContext,
} from './content-optimizer';
import { createLinkedAbortController } from './decision-gate';
import {
  ChronicleCompressor,
  normalizeTokenSavingsSettings,
  selectChangedChronicleEntries,
  selectVerifiedCompressionOutputs,
  type ChronicleCompressionOutput,
  type ChronicleEntryInput,
  type ExtendedChronicleCompressionBatchResult,
  type TokenSavingsSource,
} from './token-savings';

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
    this.cache = new OptimizationCache(options.maxCacheSize ?? DEFAULT_OPTIMIZATION_CACHE_SIZE);
    this.compressor = new ChronicleCompressor({
      aiGateway: this.aiGateway,
      logger: this.logger,
      resolvePresetId: ref => this.canonicalPresetRef(ref),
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
  }

  /** Alias for {@link clearCachedOriginalsForChat}. */
  clearCacheForChat(chatId: string): void {
    this.cache.clearChat(chatId);
  }

  clearCachedOriginals(): void {
    this.cache.clear();
  }

  private resolveCacheChatId(explicitChatId?: string): string | undefined {
    const explicit = explicitChatId?.trim();
    if (explicit) return explicit;
    return this.currentChatId;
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
        bypassGate: request.bypassGate,
        bypassEnabled: request.bypassEnabled,
        testMode: request.testMode,
        resolvePresetId: ref => this.canonicalPresetRef(ref),
        clock: this.clock,
        signal: linked.controller.signal,
      });
      if (result.status === 'ok') {
        this.lastOptimizedChatId = effectiveChatId;
        this.lastOptimizedMessageId = request.messageId;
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
    return this.cache.pop(messageId, this.resolveCacheChatId(chatId));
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

    const rawResult = await this.compressor.compressEntries(
      effectiveEntries,
      settings,
      request.signal,
      source,
    );

    let result = rawResult;
    if (rawResult.status === 'ok' && request.currentTextByRowId) {
      const verified = selectVerifiedCompressionOutputs({
        entries: effectiveEntries,
        outputs: rawResult.outputs,
        currentTextByRowId: request.currentTextByRowId,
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
