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
  ChronicleCompressionBatchResult,
  ContentOptimizationResult,
  ContentOptimizationSettings,
  IOptimizationDomain,
  TokenSavingsSettings,
} from '../m5-contracts';
import type { DecisionApiClient } from '../recall/decision-api-client';
import {
  DEFAULT_OPTIMIZATION_CACHE_SIZE,
  OptimizationCache,
  normalizeContentOptimizationSettings,
  runContentOptimization,
  type OptimizationPlaceholderContext,
} from './content-optimizer';
import { createLinkedAbortController } from './decision-gate';
import { ChronicleCompressor, normalizeTokenSavingsSettings } from './token-savings';

export interface OptimizationDomainOptions {
  readonly aiGateway: IAiGateway;
  readonly settings?: ISettingsDomain;
  readonly decisionClient?: DecisionApiClient;
  readonly fetchFn?: typeof fetch;
  readonly placeholderContextProvider?: () => OptimizationPlaceholderContext | undefined;
  readonly clock?: Clock;
  readonly logger?: Logger;
  readonly maxCacheSize?: number;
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
  private disposed = false;

  constructor(options: OptimizationDomainOptions) {
    this.aiGateway = options.aiGateway;
    this.settings = options.settings;
    this.decisionClient = options.decisionClient;
    this.fetchFn = options.fetchFn;
    this.placeholderContextProvider = options.placeholderContextProvider;
    this.clock = options.clock ?? SYSTEM_CLOCK;
    this.logger = options.logger ?? NOOP_LOGGER;
    this.cache = new OptimizationCache(options.maxCacheSize ?? DEFAULT_OPTIMIZATION_CACHE_SIZE);
    this.compressor = new ChronicleCompressor({
      aiGateway: this.aiGateway,
      logger: this.logger,
    });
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
    recentContext?: string;
    bypassGate?: boolean;
    signal?: AbortSignal;
  }): Promise<ContentOptimizationResult> {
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

    try {
      const placeholderContext = this.placeholderContextProvider?.();
      return await runContentOptimization({
        messageId: request.messageId,
        content: request.content,
        recentContext: request.recentContext,
        ...(placeholderContext ? { placeholderContext } : {}),
        settings: this.getOptimizationSettings(),
        aiGateway: this.aiGateway,
        ...(this.decisionClient ? { decisionClient: this.decisionClient } : {}),
        ...(this.fetchFn ? { fetchFn: this.fetchFn } : {}),
        cache: this.cache,
        bypassGate: request.bypassGate,
        clock: this.clock,
        signal: linked.controller.signal,
      });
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

  getCachedOriginal(messageId: string): string | null {
    return this.cache.get(messageId);
  }

  restoreCachedOriginal(messageId: string): string | null {
    return this.cache.pop(messageId);
  }

  async compressChronicleEntries(request: {
    entries: readonly { readonly rowId: string; readonly text: string }[];
    signal?: AbortSignal;
  }): Promise<ChronicleCompressionBatchResult> {
    if (this.disposed) {
      return {
        status: 'aborted',
        compressedCount: 0,
        auditedCount: 0,
        savedChars: 0,
        outputs: [],
      };
    }

    return this.compressor.compressEntries(
      request.entries,
      this.getTokenSavingsSettings(),
      request.signal,
    );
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
