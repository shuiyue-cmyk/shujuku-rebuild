/**
 * domain/optimization/optimization-domain.ts — Orchestration service implementing
 * `IOptimizationDomain` for content optimization and chronicle token savings.
 *
 * Instance-scoped, dependency-injected, zero global mutable state, zero legacy imports.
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
import {
  DEFAULT_OPTIMIZATION_CACHE_SIZE,
  OptimizationCache,
  normalizeContentOptimizationSettings,
  runContentOptimization,
} from './content-optimizer';
import { ChronicleCompressor, normalizeTokenSavingsSettings } from './token-savings';

export interface OptimizationDomainOptions {
  readonly aiGateway: IAiGateway;
  readonly settings?: ISettingsDomain;
  readonly clock?: Clock;
  readonly logger?: Logger;
  readonly maxCacheSize?: number;
}

export class OptimizationDomainService implements IOptimizationDomain {
  private readonly aiGateway: IAiGateway;
  private readonly settings: ISettingsDomain | undefined;
  private readonly clock: Clock;
  private readonly logger: Logger;
  private readonly cache: OptimizationCache;
  private readonly compressor: ChronicleCompressor;
  private disposed = false;

  constructor(options: OptimizationDomainOptions) {
    this.aiGateway = options.aiGateway;
    this.settings = options.settings;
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

    return runContentOptimization({
      messageId: request.messageId,
      content: request.content,
      recentContext: request.recentContext,
      settings: this.getOptimizationSettings(),
      aiGateway: this.aiGateway,
      cache: this.cache,
      bypassGate: request.bypassGate,
      clock: this.clock,
      signal: request.signal,
    });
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
    this.stopAutoCompression();
    this.cache.clear();
  }
}
