/**
 * Optional rerank pass over retrieved candidates.
 *
 * Rerank is best-effort: when disabled, unconfigured, skipped, empty or
 * failing, the caller keeps the original vector/fusion order and scores.
 */

import type { VectorRerankConfig, VectorRerankStatus } from '../../core/types/vector';
import { isAbortError, throwIfAborted } from '../../core/utils/abort';
import { logError, logWarn } from '../../core/utils/logger';
import {
  fetchRerankScores as gatewayFetchRerankScores,
  type RerankGatewayConfig,
  type VectorRerankResult,
} from '../../data/gateways/vector-rerank-gateway';

// ─── Types ────────────────────────────────────────────────────────────────

export interface RerankDocument {
  rowKey: string;
  text: string;
  score: number;
  rerankScore?: number;
}

export interface RerankOutcome {
  documents: RerankDocument[];
  status: VectorRerankStatus;
  /** Documents sent to the rerank endpoint (row-deduped). */
  documentCount: number;
  error?: string;
}

export interface RerankGatewayPort {
  fetchRerankScores(
    config: RerankGatewayConfig,
    query: string,
    documents: readonly string[],
    signal?: AbortSignal | null,
  ): Promise<VectorRerankResult[]>;
}

const defaultRerankGateway: RerankGatewayPort = {
  fetchRerankScores: gatewayFetchRerankScores,
};

export interface RerankServiceOptions {
  config?: Partial<VectorRerankConfig>;
  gateway?: RerankGatewayPort;
}

export interface RerankCallOptions {
  topK?: number;
  signal?: AbortSignal | null;
}

// ─── Service ──────────────────────────────────────────────────────────────

export function isRerankConfigured(config: Partial<VectorRerankConfig> | null | undefined): boolean {
  if (!config) return false;
  return !!String(config.rerankEndpoint ?? '').trim() && !!String(config.rerankModel ?? '').trim();
}

export class RerankService {
  private readonly config: Partial<VectorRerankConfig>;
  private readonly gateway: RerankGatewayPort;

  constructor(options: RerankServiceOptions = {}) {
    this.config = { ...(options.config ?? {}) };
    this.gateway = options.gateway ?? defaultRerankGateway;
  }

  isConfigured(): boolean {
    return isRerankConfigured(this.config);
  }

  async rerank(
    query: string,
    documents: readonly RerankDocument[],
    options: RerankCallOptions = {},
  ): Promise<RerankOutcome> {
    throwIfAborted(options.signal);
    const input = Array.isArray(documents) ? [...documents] : [];
    if (!this.isConfigured()) {
      return { documents: input, status: 'not_configured', documentCount: 0 };
    }
    if (!input.length) {
      return { documents: input, status: 'no_candidates', documentCount: 0 };
    }
    const topK = Math.floor(Number(options.topK) || 0);
    // Reranking cannot change which rows make the topK cut when the pool fits inside it.
    if (topK > 0 && input.length <= topK) {
      return { documents: input, status: 'skipped_within_topk', documentCount: 0 };
    }
    const endpoint = String(this.config.rerankEndpoint ?? '').trim();
    const model = String(this.config.rerankModel ?? '').trim();
    try {
      const results = await this.gateway.fetchRerankScores(
        {
          endpoint,
          apiKey: String(this.config.rerankApiKey ?? '').trim() || undefined,
          model,
          instruction: String(this.config.rerankInstruction ?? '').trim() || undefined,
          batchSize: this.config.rerankBatchSize,
        },
        String(query ?? ''),
        input.map((document) => document.text),
        options.signal,
      );
      const byIndex = new Map<number, number>();
      for (const item of results) {
        if (!Number.isInteger(item.index) || item.index < 0 || item.index >= input.length) continue;
        if (!Number.isFinite(item.relevanceScore)) continue;
        byIndex.set(item.index, item.relevanceScore);
      }
      if (byIndex.size === 0) {
        logWarn(
          `[向量召回] Rerank 响应没有任何可用的评分（endpoint=${endpoint}, model=${model}），本轮回退到 Embedding 排序。`,
        );
        return {
          documents: input,
          status: 'empty_response',
          documentCount: input.length,
          error: 'rerank 响应中没有可用评分',
        };
      }
      const scored = input.map((document, index) => ({
        ...document,
        rerankScore: byIndex.get(index) ?? document.score,
      }));
      scored.sort((left, right) => (right.rerankScore ?? right.score) - (left.rerankScore ?? left.score));
      return { documents: scored, status: 'applied', documentCount: input.length };
    } catch (error) {
      if (isAbortError(error) || options.signal?.aborted) throw error;
      const message = error instanceof Error ? error.message : String(error);
      logError(
        `[向量召回] Rerank 调用失败（endpoint=${endpoint}, model=${model}），本轮回退到 Embedding 排序：${message}`,
      );
      return { documents: input, status: 'failed', documentCount: input.length, error: message };
    }
  }
}
