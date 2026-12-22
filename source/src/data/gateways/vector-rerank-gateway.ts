/**
 * Vector rerank HTTP gateway.
 *
 * Accepts Cohere / Jina / SiliconFlow style `/rerank` responses (`results`,
 * `data.results`, or a bare `data` array) and batches large document lists.
 * Any batch failure or incomplete score coverage rejects so callers can fall
 * back to embedding order as a whole.
 */

import type { VectorRerankConfig } from '../../core/types/vector';
import { getAbortReason, isAbortError, throwIfAborted } from '../../core/utils/abort';
import { runWithConcurrency } from '../../core/utils/concurrency';
import { maskSensitiveText } from '../../core/utils/logger';

// ── Errors ────────────────────────────────────────────────────────────────

export type VectorRerankErrorKind = 'request' | 'http' | 'network' | 'timeout' | 'provider-contract';

export interface VectorRerankErrorOptions {
  kind: VectorRerankErrorKind;
  message: string;
  httpStatus?: number | null;
  endpoint?: string;
  model?: string;
}

export class VectorRerankError extends Error {
  readonly kind: VectorRerankErrorKind;
  readonly httpStatus: number | null;
  readonly endpoint: string;
  readonly model: string;

  constructor(options: VectorRerankErrorOptions) {
    super(maskSensitiveText(options.message));
    this.name = 'VectorRerankError';
    this.kind = options.kind;
    this.httpStatus = options.httpStatus ?? null;
    this.endpoint = options.endpoint ?? '';
    this.model = options.model ?? '';
  }
}

export function isVectorRerankError(value: unknown): value is VectorRerankError {
  return value instanceof VectorRerankError;
}

// ── Public types & constants ──────────────────────────────────────────────

export type PersistedRerankConfigFields = Partial<
  Pick<VectorRerankConfig, 'rerankEndpoint' | 'rerankApiKey' | 'rerankModel' | 'rerankInstruction' | 'rerankBatchSize'>
>;

export interface RerankGatewayConfig extends PersistedRerankConfigFields {
  endpoint?: string;
  apiKey?: string;
  model?: string;
  instruction?: string;
  /** Documents per request; clamped to [10, 500]. */
  batchSize?: number;
  headers?: Record<string, string>;
  extraBody?: Record<string, unknown>;
  /** Request timeout in ms; defaults to 30000, `0` disables the timer. */
  timeoutMs?: number;
}

export interface VectorRerankResult {
  index: number;
  relevanceScore: number;
}

export const DEFAULT_RERANK_BATCH_SIZE = 300;
export const MIN_RERANK_BATCH_SIZE = 10;
export const MAX_RERANK_BATCH_SIZE = 500;
export const DEFAULT_RERANK_TIMEOUT_MS = 30_000;
export const MAX_RERANK_DOCUMENT_CHARS = 2000;
const RERANK_BATCH_CONCURRENCY = 4;

export function normalizeRerankBatchSize(
  value: unknown,
  fallback = DEFAULT_RERANK_BATCH_SIZE,
): number {
  const numeric = Math.floor(Number(value));
  if (!Number.isFinite(numeric) || numeric <= 0) return fallback;
  return Math.min(MAX_RERANK_BATCH_SIZE, Math.max(MIN_RERANK_BATCH_SIZE, numeric));
}

export function splitRerankDocumentsIntoBatches(
  documents: readonly string[],
  batchSize: number,
): Array<{ offset: number; documents: string[] }> {
  const size = normalizeRerankBatchSize(batchSize);
  const batches: Array<{ offset: number; documents: string[] }> = [];
  for (let offset = 0; offset < documents.length; offset += size) {
    batches.push({ offset, documents: documents.slice(offset, offset + size) });
  }
  return batches;
}

// ── Helpers ───────────────────────────────────────────────────────────────

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function pathnameOf(url: string): string {
  try {
    return new URL(url, 'http://localhost').pathname;
  } catch {
    return url.split(/[?#]/)[0] ?? url;
  }
}

function resolveTimeoutMs(value: unknown, fallback: number): number {
  if (value === undefined || value === null) return fallback;
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) return 0;
  return numeric;
}

function mergeHeaders(base: Record<string, string>, extra?: Record<string, string>): Record<string, string> {
  const merged = new Map<string, [string, string]>();
  for (const [name, value] of Object.entries(base)) merged.set(name.toLowerCase(), [name, value]);
  if (extra) {
    for (const [name, value] of Object.entries(extra)) {
      if (value === undefined || value === null) continue;
      merged.set(name.toLowerCase(), [name, String(value)]);
    }
  }
  return Object.fromEntries([...merged.values()]);
}

function resolveRerankEndpoint(rawEndpoint: string): string {
  const url = rawEndpoint.trim().replace(/\/+$/, '');
  const path = pathnameOf(url).toLowerCase();
  if (/\/rerank$/.test(path)) return url;
  if (/\/v\d+(?:beta)?$/.test(path)) return `${url}/rerank`;
  if (path === '' || path === '/') return `${url}/v1/rerank`;
  return `${url}/rerank`;
}

function normalizeRerankItem(item: unknown, fallbackIndex: number): VectorRerankResult | null {
  const record = asRecord(item);
  if (!record) return null;
  const rawIndex = record.index ?? record.document_index ?? record.documentIndex;
  const rawScore = record.relevance_score ?? record.relevanceScore ?? record.score ?? record.rerank_score;
  const index = rawIndex != null && Number.isFinite(Number(rawIndex)) ? Math.floor(Number(rawIndex)) : fallbackIndex;
  const relevanceScore = Number(rawScore);
  if (rawScore == null || !Number.isFinite(index) || index < 0 || !Number.isFinite(relevanceScore)) return null;
  return { index, relevanceScore };
}

function extractRerankResults(payload: unknown): VectorRerankResult[] {
  const record = asRecord(payload);
  const dataRecord = asRecord(record?.data);
  const outputRecord = asRecord(record?.output);
  const rawResults = Array.isArray(record?.results)
    ? record.results
    : Array.isArray(dataRecord?.results)
      ? dataRecord.results
      : Array.isArray(outputRecord?.results)
        ? outputRecord.results
        : Array.isArray(record?.data)
          ? record.data
          : Array.isArray(record?.outputs) ? record.outputs : [];
  return rawResults
    .map((item, index) => normalizeRerankItem(item, index))
    .filter((item): item is VectorRerankResult => item !== null);
}

function createTimeoutError(endpoint: string, model: string, timeoutMs: number, batchLabel: string): VectorRerankError {
  return new VectorRerankError({
    kind: 'timeout',
    message: `Rerank 请求超时（${timeoutMs}ms，${batchLabel}），已中断。`,
    endpoint,
    model,
  });
}

async function readBodyText(response: Response, controllerSignal: AbortSignal): Promise<string> {
  if (controllerSignal.aborted) throw getAbortReason(controllerSignal);
  const body = response.body;
  if (!body || typeof body.getReader !== 'function') return await response.text();
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  try {
    for (;;) {
      if (controllerSignal.aborted) throw getAbortReason(controllerSignal);
      const { done, value } = await reader.read();
      if (done) break;
      text += typeof value === 'string' ? value : value ? decoder.decode(value, { stream: true }) : '';
    }
    return text + decoder.decode();
  } catch (error) {
    try {
      await reader.cancel();
    } catch {
      // Ignore cancel failures; the read error wins.
    }
    throw error;
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Ignore lock release failures.
    }
  }
}

interface RerankBatchRequest {
  endpoint: string;
  model: string;
  query: string;
  documents: string[];
  instruction: string;
  headers: Record<string, string>;
  extraBody: Record<string, unknown>;
  timeoutMs: number;
  batchLabel: string;
}

async function requestRerankBatch(
  request: RerankBatchRequest,
  externalSignal: AbortSignal | null | undefined,
): Promise<VectorRerankResult[]> {
  throwIfAborted(externalSignal);
  const body: Record<string, unknown> = {
    ...request.extraBody,
    model: request.model,
    query: request.query,
    documents: request.documents,
  };
  if (request.instruction) body.instruction = request.instruction;

  const controller = new AbortController();
  let didTimeout = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  if (request.timeoutMs > 0) {
    timer = setTimeout(() => {
      didTimeout = true;
      controller.abort();
    }, request.timeoutMs);
  }
  const onExternalAbort = (): void => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) {
      if (timer !== undefined) clearTimeout(timer);
      throw getAbortReason(externalSignal);
    }
    externalSignal.addEventListener('abort', onExternalAbort, { once: true });
  }
  const cleanup = (): void => {
    if (timer !== undefined) clearTimeout(timer);
    if (externalSignal) {
      try {
        externalSignal.removeEventListener('abort', onExternalAbort);
      } catch {
        // Incomplete signal shims may not support removal.
      }
    }
  };

  try {
    let response: Response;
    try {
      response = await fetch(request.endpoint, {
        method: 'POST',
        redirect: 'error',
        credentials: 'omit',
        headers: request.headers,
        body: JSON.stringify(body),
        signal: controller.signal,
      });
    } catch (error) {
      if (externalSignal?.aborted) throw getAbortReason(externalSignal);
      if (didTimeout) throw createTimeoutError(request.endpoint, request.model, request.timeoutMs, request.batchLabel);
      if (isAbortError(error)) throw error;
      const reason = error instanceof Error ? error.message : String(error ?? '未知错误');
      throw new VectorRerankError({
        kind: 'network',
        message: `Rerank 请求网络失败（${request.batchLabel}）：${reason}`,
        endpoint: request.endpoint,
        model: request.model,
      });
    }

    if (!response.ok) {
      let detail: string;
      try {
        detail = await readBodyText(response, controller.signal);
      } catch (error) {
        if (externalSignal?.aborted) throw getAbortReason(externalSignal);
        if (didTimeout) throw createTimeoutError(request.endpoint, request.model, request.timeoutMs, request.batchLabel);
        if (isAbortError(error)) throw error;
        detail = response.statusText;
      }
      const message = `Rerank 请求失败（${request.batchLabel}）: ${response.status} ${detail || response.statusText}`;
      throw new VectorRerankError({
        kind: 'http',
        httpStatus: response.status,
        message,
        endpoint: request.endpoint,
        model: request.model,
      });
    }

    let rawBody: string;
    try {
      rawBody = await readBodyText(response, controller.signal);
    } catch (error) {
      if (externalSignal?.aborted) throw getAbortReason(externalSignal);
      if (didTimeout) throw createTimeoutError(request.endpoint, request.model, request.timeoutMs, request.batchLabel);
      if (isAbortError(error)) throw error;
      const reason = error instanceof Error ? error.message : String(error ?? '未知错误');
      throw new VectorRerankError({
        kind: 'network',
        message: `Rerank 响应读取失败（${request.batchLabel}）：${reason}`,
        endpoint: request.endpoint,
        model: request.model,
      });
    }
    if (externalSignal?.aborted) throw getAbortReason(externalSignal);

    let payload: unknown;
    try {
      payload = JSON.parse(rawBody);
    } catch {
      throw new VectorRerankError({
        kind: 'provider-contract',
        message: `Rerank 响应不是合法 JSON（${request.batchLabel}，前 200 字符：${rawBody.slice(0, 200)}）。`,
        httpStatus: response.status,
        endpoint: request.endpoint,
        model: request.model,
      });
    }
    const payloadRecord = asRecord(payload);
    if (payloadRecord?.error) {
      const errorRecord = asRecord(payloadRecord.error);
      const detail = typeof errorRecord?.message === 'string'
        ? errorRecord.message
        : typeof payloadRecord.error === 'string'
          ? payloadRecord.error
          : JSON.stringify(payloadRecord.error);
      throw new VectorRerankError({
        kind: 'provider-contract',
        message: `Rerank 请求失败（${request.batchLabel}）: ${detail}`,
        httpStatus: response.status,
        endpoint: request.endpoint,
        model: request.model,
      });
    }
    return extractRerankResults(payload);
  } finally {
    cleanup();
  }
}

// ── Public entry ──────────────────────────────────────────────────────────

export async function fetchRerankScores(
  config: RerankGatewayConfig,
  query: string,
  documents: readonly string[],
  signal?: AbortSignal | null,
): Promise<VectorRerankResult[]> {
  throwIfAborted(signal);
  const rawEndpoint = String(config.endpoint ?? config.rerankEndpoint ?? '').trim();
  const model = String(config.model ?? config.rerankModel ?? '').trim();
  if (!rawEndpoint) {
    throw new VectorRerankError({
      kind: 'request',
      message: '缺少 rerankEndpoint，无法执行向量重排。',
      endpoint: rawEndpoint,
      model,
    });
  }
  if (!model) {
    throw new VectorRerankError({
      kind: 'request',
      message: '缺少 rerankModel，无法执行向量重排。',
      endpoint: rawEndpoint,
      model,
    });
  }
  const queryText = String(query ?? '').trim();
  if (!queryText) return [];
  const normalizedDocuments = (Array.isArray(documents) ? documents : [])
    .map((item) => String(item ?? '').trim().slice(0, MAX_RERANK_DOCUMENT_CHARS));
  if (!normalizedDocuments.length || normalizedDocuments.every((item) => !item)) return [];

  const endpoint = resolveRerankEndpoint(rawEndpoint);
  const instruction = String(config.instruction ?? config.rerankInstruction ?? '').trim();
  const apiKey = String(config.apiKey ?? config.rerankApiKey ?? '').trim();
  const defaultHeaders: Record<string, string> = { 'Content-Type': 'application/json' };
  if (apiKey) defaultHeaders.Authorization = `Bearer ${apiKey}`;
  const headers = mergeHeaders(defaultHeaders, config.headers);
  const batchSize = normalizeRerankBatchSize(config.batchSize ?? config.rerankBatchSize);
  const timeoutMs = resolveTimeoutMs(config.timeoutMs, DEFAULT_RERANK_TIMEOUT_MS);
  const extraBody = config.extraBody ?? {};
  const batches = splitRerankDocumentsIntoBatches(normalizedDocuments, batchSize);

  const batchResults = await runWithConcurrency(
    batches,
    RERANK_BATCH_CONCURRENCY,
    async (batch, batchIndex) => {
      const batchLabel = `第 ${batchIndex + 1}/${batches.length} 批，${batch.documents.length} 条`;
      const results = await requestRerankBatch(
        {
          endpoint,
          model,
          query: queryText,
          documents: batch.documents,
          instruction,
          headers,
          extraBody,
          timeoutMs,
          batchLabel,
        },
        signal,
      );
      return { offset: batch.offset, count: batch.documents.length, results };
    },
    signal ?? undefined,
  );

  const merged: VectorRerankResult[] = [];
  for (const batch of batchResults) {
    for (const item of batch.results) {
      if (item.index < 0 || item.index >= batch.count) {
        throw new VectorRerankError({
          kind: 'provider-contract',
          message: `Rerank 返回越界索引：index=${item.index}，本批共 ${batch.count} 条文档。`,
          endpoint,
          model,
        });
      }
      merged.push({ index: batch.offset + item.index, relevanceScore: item.relevanceScore });
    }
  }
  const covered = new Set(merged.map((item) => item.index));
  if (merged.length !== normalizedDocuments.length || covered.size !== normalizedDocuments.length) {
    throw new VectorRerankError({
      kind: 'provider-contract',
      message: `Rerank 返回条数不完整：期望 ${normalizedDocuments.length} 条，实际 ${merged.length} 条（可能被供应商 top_n 截断），回退整批 embedding 排序。`,
      endpoint,
      model,
    });
  }
  return merged;
}
