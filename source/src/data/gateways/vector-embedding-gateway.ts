/**
 * Vector embedding HTTP gateway.
 *
 * Supports OpenAI-compatible `/embeddings`, legacy Ollama `/api/embeddings`
 * (one prompt per request) and newer Ollama `/api/embed` (batched), plus
 * request batching and typed error classification.
 */

import type { VectorEmbeddingConfig } from '../../core/types/vector';
import { getAbortReason, isAbortError, throwIfAborted } from '../../core/utils/abort';
import { runWithConcurrency } from '../../core/utils/concurrency';
import { maskSensitiveText } from '../../core/utils/logger';

// ── Errors ────────────────────────────────────────────────────────────────

export type VectorEmbeddingErrorKind =
  | 'credential'
  | 'request'
  | 'provider-contract'
  | 'retryable'
  | 'limited-retryable';

export interface VectorEmbeddingErrorOptions {
  kind: VectorEmbeddingErrorKind;
  message: string;
  httpStatus?: number | null;
  providerCode?: string | null;
  providerMessage?: string | null;
  retryAfterMs?: number | null;
  endpoint: string;
  model: string;
}

export class VectorEmbeddingError extends Error {
  readonly kind: VectorEmbeddingErrorKind;
  readonly httpStatus: number | null;
  readonly providerCode: string | null;
  readonly providerMessage: string | null;
  readonly retryAfterMs: number | null;
  readonly endpoint: string;
  readonly model: string;

  constructor(options: VectorEmbeddingErrorOptions) {
    super(maskSensitiveText(options.message));
    this.name = 'VectorEmbeddingError';
    this.kind = options.kind;
    this.httpStatus = options.httpStatus ?? null;
    this.providerCode = options.providerCode ?? null;
    this.providerMessage = options.providerMessage != null ? maskSensitiveText(options.providerMessage) : null;
    this.retryAfterMs = options.retryAfterMs ?? null;
    this.endpoint = options.endpoint;
    this.model = options.model;
  }
}

export function isVectorEmbeddingError(value: unknown): value is VectorEmbeddingError {
  return value instanceof VectorEmbeddingError;
}

// ── Public types ──────────────────────────────────────────────────────────

export type EmbeddingEndpointFormat = 'auto' | 'openai' | 'ollama';

export type PersistedEmbeddingConfigFields = Partial<
  Pick<
    VectorEmbeddingConfig,
    | 'embeddingEndpoint'
    | 'embeddingApiKey'
    | 'embeddingModel'
    | 'summaryIndexArchiveMaxConcurrency'
    | 'summaryIndexArchiveEmbeddingConcurrency'
  >
>;

export interface EmbeddingGatewayConfig extends PersistedEmbeddingConfigFields {
  endpoint?: string;
  apiKey?: string;
  model?: string;
  /** Texts per request (default 30; persisted alias `summaryIndexArchiveMaxConcurrency`). */
  batchSize?: number;
  /** Concurrent batch requests (default 1; persisted alias `summaryIndexArchiveEmbeddingConcurrency`). */
  concurrency?: number;
  format?: EmbeddingEndpointFormat;
  /** Extra request headers; same-named entries override defaults case-insensitively. */
  headers?: Record<string, string>;
  /** Extra JSON body fields merged into each request. */
  extraBody?: Record<string, unknown>;
  /** Request timeout in ms; defaults to 45000, `0` disables the timer. */
  timeoutMs?: number;
}

export interface EmbeddingVectorResult {
  index: number;
  embedding: number[];
}

export const DEFAULT_EMBEDDING_BATCH_SIZE = 30;
export const DEFAULT_EMBEDDING_TIMEOUT_MS = 45_000;

// ── Helpers ───────────────────────────────────────────────────────────────

type EmbeddingRequestMode = 'openai' | 'ollama_legacy' | 'ollama_batch';

interface ResolvedEmbeddingEndpoint {
  url: string;
  mode: EmbeddingRequestMode;
}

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

function positiveIntOr(value: unknown, fallback: number): number {
  const numeric = Math.floor(Number(value));
  return Number.isFinite(numeric) && numeric > 0 ? numeric : fallback;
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

function parseRetryAfterMs(value: string | null | undefined): number | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number(trimmed);
    return Number.isFinite(seconds) && seconds >= 0 ? Math.ceil(seconds * 1000) : null;
  }
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? Math.max(0, parsed - Date.now()) : null;
}

function parseErrorBody(raw: string): { providerCode: string | null; providerMessage: string | null } {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return { providerCode: null, providerMessage: null };
  try {
    const payload = asRecord(JSON.parse(trimmed));
    const error = asRecord(payload?.error);
    const code = error?.code ?? error?.type ?? payload?.code ?? null;
    const message = error?.message ?? payload?.message ?? null;
    return {
      providerCode: code != null ? String(code) : null,
      providerMessage: message != null ? String(message) : null,
    };
  } catch {
    return { providerCode: null, providerMessage: trimmed.slice(0, 500) };
  }
}

function classifyHttpError(status: number): VectorEmbeddingErrorKind {
  switch (status) {
    case 401:
    case 403:
      return 'credential';
    case 400:
    case 404:
    case 422:
      return 'request';
    case 413:
      return 'limited-retryable';
    case 408:
    case 429:
      return 'retryable';
    default:
      return status >= 500 ? 'retryable' : 'request';
  }
}

function normalizeVector(value: unknown): number[] {
  if (!Array.isArray(value)) return [];
  const vector = value.map((item) => Number(item));
  return vector.length === value.length && vector.every((item) => Number.isFinite(item)) ? vector : [];
}

function resolveEmbeddingEndpoint(
  rawEndpoint: string,
  configuredFormat: EmbeddingEndpointFormat = 'auto',
): ResolvedEmbeddingEndpoint {
  const url = rawEndpoint.trim().replace(/\/+$/, '');
  const path = pathnameOf(url).toLowerCase();
  if (/\/api\/embed$/.test(path)) return { url, mode: 'ollama_batch' };
  if (/\/api\/embeddings$/.test(path)) return { url, mode: 'ollama_legacy' };
  if (/\/embeddings$/.test(path)) return { url, mode: 'openai' };
  if (configuredFormat === 'ollama' || path === '/api') {
    if (/\/api$/.test(path)) return { url: `${url}/embeddings`, mode: 'ollama_legacy' };
    return { url: `${url}/api/embeddings`, mode: 'ollama_legacy' };
  }
  if (path === '' || path === '/') {
    return { url: `${url}/v1/embeddings`, mode: 'openai' };
  }
  return { url: `${url}/embeddings`, mode: 'openai' };
}

export function l2NormalizeEmbedding(vector: readonly number[]): number[] {
  const values = Array.from(vector, (value) => {
    const numeric = Number(value);
    return Number.isFinite(numeric) ? numeric : 0;
  });
  let sumSquares = 0;
  for (const value of values) sumSquares += value * value;
  if (!Number.isFinite(sumSquares) || sumSquares <= 0) return values;
  const inverseNorm = 1 / Math.sqrt(sumSquares);
  return values.map((value) => value * inverseNorm);
}

// ── Request execution ─────────────────────────────────────────────────────

function timeoutError(endpoint: string, model: string, timeoutMs: number): VectorEmbeddingError {
  return new VectorEmbeddingError({
    kind: 'retryable',
    message: `Embedding 请求超时（${timeoutMs}ms，已中断）：目标服务响应过慢或网络不通。请稍后重试；持续超时请检查本机网络/代理，或换用响应更快的 embedding 服务。`,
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

interface BatchRequestContext {
  endpoint: string;
  model: string;
  headers: Record<string, string>;
  extraBody: Record<string, unknown>;
  mode: EmbeddingRequestMode;
  timeoutMs: number;
}

async function throwHttpErrorForEmbedding(
  response: Response,
  context: BatchRequestContext,
  controllerSignal: AbortSignal,
  timedOut: () => boolean,
  externalSignal: AbortSignal | null | undefined,
): Promise<never> {
  let raw: string;
  try {
    raw = await readBodyText(response, controllerSignal);
  } catch (error) {
    if (externalSignal?.aborted) throw getAbortReason(externalSignal);
    if (timedOut()) throw timeoutError(context.endpoint, context.model, context.timeoutMs);
    if (isAbortError(error)) throw error;
    raw = response.statusText;
  }
  const { providerCode, providerMessage } = parseErrorBody(raw);
  const status = response.status;
  const detail = providerMessage || raw || response.statusText || '未知错误';
  throw new VectorEmbeddingError({
    kind: classifyHttpError(status),
    message: `Embedding 请求失败 ${status}: ${detail}`,
    httpStatus: status,
    providerCode,
    providerMessage: providerMessage || detail,
    retryAfterMs: parseRetryAfterMs(response.headers?.get?.('Retry-After') ?? null),
    endpoint: context.endpoint,
    model: context.model,
  });
}

async function requestEmbeddingBatch(
  context: BatchRequestContext,
  texts: string[],
  externalSignal: AbortSignal | null | undefined,
): Promise<EmbeddingVectorResult[]> {
  throwIfAborted(externalSignal);
  const body: Record<string, unknown> = context.mode === 'ollama_legacy'
    ? { model: context.model, prompt: texts[0] ?? '', ...context.extraBody }
    : { model: context.model, input: texts, ...context.extraBody };

  const controller = new AbortController();
  let didTimeout = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  if (context.timeoutMs > 0) {
    timer = setTimeout(() => {
      didTimeout = true;
      controller.abort();
    }, context.timeoutMs);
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
      response = await fetch(context.endpoint, {
        method: 'POST',
        redirect: 'error',
        credentials: 'omit',
        headers: context.headers,
        body: JSON.stringify(body),
        signal: controller.signal,
      });
    } catch (error) {
      if (externalSignal?.aborted) throw getAbortReason(externalSignal);
      if (didTimeout) throw timeoutError(context.endpoint, context.model, context.timeoutMs);
      if (isAbortError(error)) throw error;
      const reason = error instanceof Error ? error.message : String(error ?? '未知错误');
      throw new VectorEmbeddingError({
        kind: 'retryable',
        message: `Embedding 请求网络失败：${reason}`,
        endpoint: context.endpoint,
        model: context.model,
      });
    }

    if (!response.ok) {
      await throwHttpErrorForEmbedding(response, context, controller.signal, () => didTimeout, externalSignal);
    }

    let rawBody: string;
    try {
      rawBody = await readBodyText(response, controller.signal);
    } catch (error) {
      if (externalSignal?.aborted) throw getAbortReason(externalSignal);
      if (didTimeout) throw timeoutError(context.endpoint, context.model, context.timeoutMs);
      if (isAbortError(error)) throw error;
      const reason = error instanceof Error ? error.message : String(error ?? '未知错误');
      throw new VectorEmbeddingError({
        kind: 'retryable',
        message: `Embedding 响应读取失败：${reason}`,
        endpoint: context.endpoint,
        model: context.model,
      });
    }
    if (externalSignal?.aborted) throw getAbortReason(externalSignal);

    let payload: unknown;
    try {
      payload = JSON.parse(rawBody);
    } catch {
      throw new VectorEmbeddingError({
        kind: 'provider-contract',
        message: `Embedding 响应不是合法 JSON（前 200 字符：${rawBody.slice(0, 200)}）。`,
        httpStatus: response.status,
        endpoint: context.endpoint,
        model: context.model,
      });
    }
    const providerError = asRecord(payload)?.error;
    if (providerError) {
      const parsed = parseErrorBody(rawBody);
      throw new VectorEmbeddingError({
        kind: 'provider-contract',
        message: `Embedding 响应错误：${parsed.providerMessage || JSON.stringify(providerError)}`,
        httpStatus: response.status,
        providerCode: parsed.providerCode,
        providerMessage: parsed.providerMessage,
        endpoint: context.endpoint,
        model: context.model,
      });
    }

    const results = parseEmbeddingResults(payload, context.mode);
    if (!results.length) {
      throw new VectorEmbeddingError({
        kind: 'provider-contract',
        message: 'Embedding 响应中没有可用向量。',
        httpStatus: response.status,
        endpoint: context.endpoint,
        model: context.model,
      });
    }
    return results;
  } finally {
    cleanup();
  }
}

function parseEmbeddingResults(payload: unknown, mode: EmbeddingRequestMode): EmbeddingVectorResult[] {
  if (mode === 'ollama_legacy') {
    const vector = normalizeVector(asRecord(payload)?.embedding);
    return vector.length ? [{ index: 0, embedding: vector }] : [];
  }
  const record = asRecord(payload);
  const data = Array.isArray(record?.data)
    ? record.data
    : Array.isArray(record?.embeddings) ? record.embeddings : [];
  const results: EmbeddingVectorResult[] = [];
  data.forEach((item, fallbackIndex) => {
    const itemRecord = asRecord(item);
    const hasEmbeddingField = itemRecord !== null && 'embedding' in itemRecord;
    const rawVector = hasEmbeddingField ? itemRecord.embedding : item;
    const index = itemRecord && Number.isInteger(itemRecord.index) ? Number(itemRecord.index) : fallbackIndex;
    const embedding = normalizeVector(rawVector);
    if (embedding.length) results.push({ index, embedding });
  });
  return results;
}

// ── Public entry ──────────────────────────────────────────────────────────

export async function fetchEmbeddings(
  config: EmbeddingGatewayConfig,
  texts: readonly string[],
  signal?: AbortSignal | null,
): Promise<EmbeddingVectorResult[]> {
  throwIfAborted(signal);
  const rawEndpoint = String(config.endpoint ?? config.embeddingEndpoint ?? '').trim();
  const model = String(config.model ?? config.embeddingModel ?? '').trim();
  if (!rawEndpoint) {
    throw new VectorEmbeddingError({
      kind: 'request',
      message: '缺少 embeddingEndpoint，无法生成纪要向量索引。',
      endpoint: rawEndpoint,
      model,
    });
  }
  if (!model) {
    throw new VectorEmbeddingError({
      kind: 'request',
      message: '缺少 embeddingModel，无法生成纪要向量索引。',
      endpoint: rawEndpoint,
      model,
    });
  }
  const input = (Array.isArray(texts) ? texts : []).map((item) => String(item ?? ''));
  if (!input.length) return [];

  const resolved = resolveEmbeddingEndpoint(rawEndpoint, config.format ?? 'auto');
  const batchSize = positiveIntOr(
    config.batchSize ?? config.summaryIndexArchiveMaxConcurrency,
    DEFAULT_EMBEDDING_BATCH_SIZE,
  );
  const effectiveBatchSize = resolved.mode === 'ollama_legacy' ? 1 : batchSize;
  const concurrency = positiveIntOr(
    config.concurrency ?? config.summaryIndexArchiveEmbeddingConcurrency,
    1,
  );
  const timeoutMs = resolveTimeoutMs(config.timeoutMs, DEFAULT_EMBEDDING_TIMEOUT_MS);
  const apiKey = String(config.apiKey ?? config.embeddingApiKey ?? '').trim();
  const defaultHeaders: Record<string, string> = { 'Content-Type': 'application/json' };
  if (apiKey) defaultHeaders.Authorization = `Bearer ${apiKey}`;
  const context: BatchRequestContext = {
    endpoint: resolved.url,
    model,
    headers: mergeHeaders(defaultHeaders, config.headers),
    extraBody: config.extraBody ?? {},
    mode: resolved.mode,
    timeoutMs,
  };

  const batches: Array<{ offset: number; texts: string[] }> = [];
  for (let offset = 0; offset < input.length; offset += effectiveBatchSize) {
    batches.push({ offset, texts: input.slice(offset, offset + effectiveBatchSize) });
  }

  const slots: Array<EmbeddingVectorResult | null> = new Array(input.length).fill(null);
  await runWithConcurrency(
    batches,
    concurrency,
    async (batch) => {
      const results = await requestEmbeddingBatch(context, batch.texts, signal);
      const seen = new Set<number>();
      for (const item of results) {
        if (!Number.isInteger(item.index) || item.index < 0 || item.index >= batch.texts.length) {
          throw new VectorEmbeddingError({
            kind: 'provider-contract',
            message: `Embedding 响应索引越界：index=${item.index}，本批共 ${batch.texts.length} 条输入。`,
            endpoint: context.endpoint,
            model,
          });
        }
        if (seen.has(item.index)) {
          throw new VectorEmbeddingError({
            kind: 'provider-contract',
            message: `Embedding 响应索引重复：index=${item.index}。`,
            endpoint: context.endpoint,
            model,
          });
        }
        seen.add(item.index);
        const globalIndex = batch.offset + item.index;
        if (slots[globalIndex]) {
          throw new VectorEmbeddingError({
            kind: 'provider-contract',
            message: `Embedding 响应索引冲突：index=${globalIndex}。`,
            endpoint: context.endpoint,
            model,
          });
        }
        slots[globalIndex] = { index: globalIndex, embedding: item.embedding };
      }
      if (seen.size !== batch.texts.length) {
        throw new VectorEmbeddingError({
          kind: 'provider-contract',
          message: `Embedding 响应条数不完整：期望 ${batch.texts.length} 条，实际 ${seen.size} 条。`,
          endpoint: context.endpoint,
          model,
        });
      }
    },
    signal ?? undefined,
  );

  const missingIndex = slots.findIndex((item) => item === null);
  if (missingIndex >= 0) {
    throw new VectorEmbeddingError({
      kind: 'provider-contract',
      message: `Embedding 响应缺失向量（缺少第 ${missingIndex + 1}/${input.length} 条输入）。`,
      endpoint: context.endpoint,
      model,
    });
  }
  const results = slots as EmbeddingVectorResult[];
  const dimensions = new Set(results.map((item) => item.embedding.length));
  if (dimensions.size > 1) {
    const firstDim = results[0].embedding.length;
    throw new VectorEmbeddingError({
      kind: 'provider-contract',
      message: `Embedding 维度不一致：期望全部为 ${firstDim}，实际为 ${[...dimensions].join('、')}。`,
      endpoint: context.endpoint,
      model,
    });
  }
  return results;
}
