/**
 * domain/vector/embedding-rerank-client.ts — Float32/base64 vector codecs
 * (supporting both `f32b64` and legacy `number[]`) plus injectable OpenAI-compatible
 * HTTP client for batched `/embeddings` and `/rerank` calls.
 *
 * Zero global mutable state, zero Node-only globals, zero legacy imports.
 */

import { NOOP_LOGGER, type Logger } from '../../core/contracts';
import type { VectorMemoryConfig } from '../m5-contracts';

export const DEFAULT_VECTOR_HTTP_TIMEOUT_MS = 30_000;

/**
 * Baseline (`d681465c` `vector-cross-origin-error.ts`) query retry ceiling:
 * embedding models with small contexts reject long inputs, so a failed
 * query longer than this is retried once truncated to this length.
 */
export const EMBEDDING_QUERY_RETRY_MAX_CHARS = 300;

/**
 * Actionable CORS hint restored from baseline. Vector endpoints are called
 * directly from the TT WebView (never through a cookie-bearing proxy), so a
 * provider without `Access-Control-Allow-Origin` is the common, user-fixable
 * cause of an opaque fetch failure. A same-origin relative endpoint
 * (e.g. `/api/...`) bypasses CORS entirely.
 */
export const VECTOR_CROSS_ORIGIN_FAILURE_HINT =
  'API 提供商未允许跨源访问（CORS）：请求被浏览器拦下，未拿到任何响应。'
  + '请为该 embedding/rerank 服务配置允许跨源访问（Access-Control-Allow-Origin），'
  + '改用支持 CORS 的中转地址，或填写同源相对路径端点（例如以 / 开头）走同源代理。';

const CROSS_ORIGIN_FETCH_REJECTION_PATTERN =
  /failed to fetch|load failed|networkerror when attempting to fetch|network request failed|err_network|err_failed|err_connection/i;

/**
 * True when a fetch rejection has the opaque cross-origin shape (baseline
 * pattern over Chromium/WebView2, WebKit, Gecko messages). `AbortError`
 * is never cross-origin. Same-shaped real network outages cannot be
 * distinguished from CORS by the browser; this only rewrites the
 * user-facing message.
 */
export function isCrossOriginFetchRejection(error: unknown): boolean {
  if (error instanceof Error && error.name === 'AbortError') return false;
  const message = error instanceof Error ? error.message : String(error ?? '');
  return CROSS_ORIGIN_FETCH_REJECTION_PATTERN.test(message);
}

const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function buildBase64Lookup(): Int16Array {
  const table = new Int16Array(128);
  table.fill(-1);
  for (let i = 0; i < BASE64_ALPHABET.length; i += 1) {
    table[BASE64_ALPHABET.charCodeAt(i)] = i;
  }
  return table;
}

const BASE64_LOOKUP = buildBase64Lookup();

function bytesToBase64(bytes: Uint8Array): string {
  let out = '';
  const len = bytes.length;
  for (let i = 0; i < len; i += 3) {
    const b0 = bytes[i] ?? 0;
    const has1 = i + 1 < len;
    const has2 = i + 2 < len;
    const b1 = has1 ? (bytes[i + 1] ?? 0) : 0;
    const b2 = has2 ? (bytes[i + 2] ?? 0) : 0;

    out += BASE64_ALPHABET[b0 >> 2] ?? '';
    out += BASE64_ALPHABET[((b0 & 0x03) << 4) | (b1 >> 4)] ?? '';
    out += has1 ? (BASE64_ALPHABET[((b1 & 0x0f) << 2) | (b2 >> 6)] ?? '') : '=';
    out += has2 ? (BASE64_ALPHABET[b2 & 0x3f] ?? '') : '=';
  }
  return out;
}

function base64ToBytes(b64: string): Uint8Array {
  const cleaned = b64.replace(/\s+/g, '');
  if (cleaned.length === 0) {
    return new Uint8Array(0);
  }
  if (cleaned.length % 4 !== 0) {
    throw new Error('Invalid base64 string: length must be a multiple of 4');
  }

  let padding = 0;
  if (cleaned.endsWith('==')) {
    padding = 2;
  } else if (cleaned.endsWith('=')) {
    padding = 1;
  }

  const outLen = (cleaned.length / 4) * 3 - padding;
  const out = new Uint8Array(outLen);
  let outIdx = 0;

  for (let i = 0; i < cleaned.length; i += 4) {
    const c0 = cleaned.charCodeAt(i);
    const c1 = cleaned.charCodeAt(i + 1);
    const c2 = cleaned.charCodeAt(i + 2);
    const c3 = cleaned.charCodeAt(i + 3);

    const isLast = i + 4 === cleaned.length;
    const v0 = c0 < 128 ? (BASE64_LOOKUP[c0] ?? -1) : -1;
    const v1 = c1 < 128 ? (BASE64_LOOKUP[c1] ?? -1) : -1;
    const v2 = isLast && c2 === 61 && padding === 2 ? 0 : (c2 < 128 ? (BASE64_LOOKUP[c2] ?? -1) : -1);
    const v3 = isLast && c3 === 61 && padding >= 1 ? 0 : (c3 < 128 ? (BASE64_LOOKUP[c3] ?? -1) : -1);

    if (v0 < 0 || v1 < 0 || v2 < 0 || v3 < 0) {
      throw new Error('Invalid base64 string: unexpected character');
    }

    const triple = (v0 << 18) | (v1 << 12) | (v2 << 6) | v3;
    if (outIdx < outLen) {
      out[outIdx] = (triple >> 16) & 0xff;
      outIdx += 1;
    }
    if (outIdx < outLen) {
      out[outIdx] = (triple >> 8) & 0xff;
      outIdx += 1;
    }
    if (outIdx < outLen) {
      out[outIdx] = triple & 0xff;
      outIdx += 1;
    }
  }

  return out;
}

// ─── Public Vector Codecs ───────────────────────────────────────────────────

/**
 * Encodes a `Float32Array` as a canonical little-endian IEEE-754 base64 string (`f32b64`).
 */
export function encodeFloat32Base64(vec: Float32Array): string {
  if (vec.length === 0) return '';
  const buffer = new ArrayBuffer(vec.length * 4);
  const view = new DataView(buffer);
  for (let i = 0; i < vec.length; i += 1) {
    view.setFloat32(i * 4, vec[i] ?? 0, true);
  }
  return bytesToBase64(new Uint8Array(buffer));
}

/**
 * Decodes a canonical little-endian IEEE-754 base64 string (`f32b64`) into a `Float32Array`.
 */
export function decodeFloat32Base64(b64: string): Float32Array {
  const bytes = base64ToBytes(b64);
  if (bytes.byteLength === 0) {
    return new Float32Array(0);
  }
  if (bytes.byteLength % 4 !== 0) {
    throw new Error(`Invalid f32b64 payload: byte length ${bytes.byteLength} is not a multiple of 4`);
  }
  const count = bytes.byteLength / 4;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out = new Float32Array(count);
  for (let i = 0; i < count; i += 1) {
    out[i] = view.getFloat32(i * 4, true);
  }
  return out;
}

/**
 * Coerces a `Float32Array`, legacy `number[]`, or `f32b64` base64 string into a fresh `Float32Array`.
 */
export function coerceVectorArray(raw: Float32Array | readonly number[] | string): Float32Array {
  if (raw instanceof Float32Array) {
    return new Float32Array(raw);
  }
  if (typeof raw === 'string') {
    return decodeFloat32Base64(raw);
  }
  if (Array.isArray(raw)) {
    const out = new Float32Array(raw.length);
    for (let i = 0; i < raw.length; i += 1) {
      const value = raw[i];
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        throw new Error(`Invalid vector component at index ${i}: expected finite number`);
      }
      out[i] = value;
    }
    return out;
  }
  throw new Error('Invalid vector payload: expected Float32Array, number[], or f32b64 string');
}

// ─── HTTP Client Helpers ────────────────────────────────────────────────────

export interface VectorHttpClientOptions {
  readonly fetchFn?: typeof fetch;
  readonly timeoutMs?: number;
  readonly logger?: Logger;
}

/** Archive batching budgets for `embedTexts` (see `summaryIndexArchive*` config fields). */
export interface EmbedTextsOptions {
  readonly maxRowsPerRequest?: number;
  readonly maxInputCharsPerRequest?: number;
  readonly maxConcurrentRequests?: number;
}

function createAbortError(message = 'Operation aborted'): Error {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

function buildEndpointUrl(endpoint: string, suffix: '/embeddings' | '/rerank'): string {
  const trimmed = endpoint.trim().replace(/\/+$/, '');
  if (!trimmed) {
    throw new Error(`Missing API endpoint for ${suffix}`);
  }
  const lower = trimmed.toLowerCase();
  if (suffix === '/embeddings' && lower.endsWith('/embeddings')) {
    return trimmed;
  }
  if (suffix === '/rerank' && (lower.endsWith('/rerank') || lower.endsWith('/reranks'))) {
    return trimmed;
  }
  return `${trimmed}${suffix}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isRawVectorCandidate(value: unknown): value is Float32Array | readonly number[] | string {
  return value instanceof Float32Array || Array.isArray(value) || typeof value === 'string';
}

function buildAuthHeaders(apiKey: string): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  const trimmedKey = apiKey.trim();
  if (trimmedKey.length > 0) {
    headers['Authorization'] = `Bearer ${trimmedKey}`;
  }
  return headers;
}

// ─── VectorHttpClient ───────────────────────────────────────────────────────

/**
 * Injectable OpenAI-compatible HTTP client supporting batched `/embeddings`
 * and `/rerank` calls with strict abort & timeout control.
 */
export class VectorHttpClient {
  private readonly fetchFn: typeof fetch | undefined;
  private readonly timeoutMs: number;
  private readonly logger: Logger;

  constructor(options: VectorHttpClientOptions = {}) {
    this.fetchFn = options.fetchFn;
    this.timeoutMs =
      typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
        ? Math.floor(options.timeoutMs)
        : DEFAULT_VECTOR_HTTP_TIMEOUT_MS;
    this.logger = options.logger ?? NOOP_LOGGER;
  }

  /**
   * Requests embeddings for `texts`, batching by `config.batchSize` and preserving
   * input order using response `index` fields when present.
   *
   * Optional archive options (Wave 2 wiring of the five archive controls)
   * replace the row/char budget and bound concurrent batch requests:
   * `maxRowsPerRequest` defaults to `config.batchSize`,
   * `maxInputCharsPerRequest` to unlimited, `maxConcurrentRequests` to 1.
   * A single text longer than the char budget is sent alone (baseline
   * `planEmbeddingBatches_ACU` semantics); results stay in input order.
   */
  async embedTexts(
    texts: readonly string[],
    config: VectorMemoryConfig,
    signal?: AbortSignal,
    options?: EmbedTextsOptions,
  ): Promise<Float32Array[]> {
    if (texts.length === 0) {
      return [];
    }
    if (signal?.aborted) {
      throw createAbortError();
    }

    const url = buildEndpointUrl(config.embeddingEndpoint, '/embeddings');
    const model = config.embeddingModel.trim();
    if (!model) {
      throw new Error('Missing embedding model name');
    }

    const maxRows = Math.max(
      1,
      Math.floor(options?.maxRowsPerRequest ?? config.batchSize ?? 1) || 1,
    );
    const maxChars = options?.maxInputCharsPerRequest !== undefined
      && Number.isFinite(options.maxInputCharsPerRequest)
      ? Math.max(1, Math.floor(options.maxInputCharsPerRequest))
      : Number.POSITIVE_INFINITY;
    const maxConcurrent = Math.max(
      1,
      Math.floor(options?.maxConcurrentRequests ?? 1) || 1,
    );
    const headers = buildAuthHeaders(config.embeddingApiKey);

    // Plan batches by row count + character budget (order-preserving).
    interface PlannedBatch {
      readonly start: number;
      readonly texts: readonly string[];
    }
    const batches: PlannedBatch[] = [];
    let currentStart = 0;
    let currentChars = 0;
    for (let i = 0; i < texts.length; i += 1) {
      const textLength = (texts[i] ?? '').length;
      const currentCount = i - currentStart;
      if (currentCount > 0 && (currentCount >= maxRows || currentChars + textLength > maxChars)) {
        batches.push({ start: currentStart, texts: texts.slice(currentStart, i) });
        currentStart = i;
        currentChars = 0;
      }
      currentChars += textLength;
    }
    if (currentStart < texts.length) {
      batches.push({ start: currentStart, texts: texts.slice(currentStart) });
    }

    const results: Float32Array[] = new Array<Float32Array>(texts.length);
    let nextBatch = 0;
    let firstFailure: unknown;

    const runBatch = async (batch: PlannedBatch): Promise<void> => {
      if (signal?.aborted) {
        throw createAbortError();
      }
      const payload = await this.postJson(url, headers, { model, input: batch.texts }, signal);
      const batchVectors = parseEmbeddingBatchResponse(payload, batch.texts.length);
      for (let i = 0; i < batchVectors.length; i += 1) {
        const vector = batchVectors[i];
        if (vector) results[batch.start + i] = vector;
      }
    };

    const workers = Array.from(
      { length: Math.max(1, Math.min(maxConcurrent, batches.length)) },
      async (): Promise<void> => {
        while (firstFailure === undefined && nextBatch < batches.length) {
          if (signal?.aborted) {
            firstFailure = createAbortError();
            return;
          }
          const batch = batches[nextBatch];
          nextBatch += 1;
          if (!batch) return;
          try {
            await runBatch(batch);
          } catch (error) {
            if (firstFailure === undefined) firstFailure = error;
            return;
          }
        }
      },
    );
    await Promise.all(workers);
    if (firstFailure !== undefined) {
      throw firstFailure;
    }
    if (signal?.aborted) {
      throw createAbortError();
    }
    return results;
  }

  /**
   * Requests rerank relevance scores for `documents` against `query`, batching
   * by `config.rerankBatchSize` and mapping results back to original document order.
   */
  async rerankDocuments(
    query: string,
    documents: readonly string[],
    config: VectorMemoryConfig,
    signal?: AbortSignal,
  ): Promise<number[]> {
    if (documents.length === 0) {
      return [];
    }
    if (signal?.aborted) {
      throw createAbortError();
    }

    const url = buildEndpointUrl(config.rerankEndpoint, '/rerank');
    const model = config.rerankModel.trim();
    if (!model) {
      throw new Error('Missing rerank model name');
    }

    const batchSize = Math.max(1, Math.floor(config.rerankBatchSize || 1));
    const headers = buildAuthHeaders(config.rerankApiKey);
    const allScores: number[] = [];

    for (let start = 0; start < documents.length; start += batchSize) {
      if (signal?.aborted) {
        throw createAbortError();
      }
      const batch = documents.slice(start, start + batchSize);
      const rerankInstruction = config.rerankInstruction?.trim() ?? '';
      const requestBody: Record<string, unknown> = {
        model,
        query,
        documents: batch,
        top_n: batch.length,
        ...(rerankInstruction ? { instruction: rerankInstruction } : {}),
      };
      const payload = await this.postJson(
        url,
        headers,
        requestBody,
        signal,
      );
      const batchScores = parseRerankBatchResponse(payload, batch.length);
      for (const score of batchScores) {
        allScores.push(score);
      }
    }

    return allScores;
  }

  private async postJson(
    url: string,
    headers: Record<string, string>,
    body: unknown,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const fetchImpl = this.fetchFn ?? (typeof fetch === 'function' ? fetch : undefined);
    if (!fetchImpl) {
      throw new Error('No fetch implementation available for VectorHttpClient');
    }

    const controller = new AbortController();
    let timedOut = false;

    const onCallerAbort = (): void => {
      controller.abort();
    };
    if (signal) {
      if (signal.aborted) {
        throw createAbortError();
      }
      signal.addEventListener('abort', onCallerAbort, { once: true });
    }

    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.timeoutMs);

    try {
      const response = await fetchImpl(url, {
        method: 'POST',
        credentials: 'omit',
        redirect: 'error',
        headers,
        body: JSON.stringify(body),
        signal: controller.signal,
      });

      if (!response.ok) {
        let detail = '';
        try {
          detail = (await response.text()).slice(0, 300);
        } catch {
          detail = '';
        }
        const suffix = detail ? `: ${detail}` : '';
        throw new Error(`Vector HTTP request failed (${response.status} ${response.statusText})${suffix}`);
      }

      return await response.json();
    } catch (error) {
      if (timedOut) {
        this.logger.warn('[VectorHttpClient] Request timed out:', url);
        throw new Error(`Vector HTTP request timed out after ${this.timeoutMs}ms`);
      }
      if (signal?.aborted) {
        throw createAbortError();
      }
      if (error instanceof TypeError) {
        if (isCrossOriginFetchRejection(error)) {
          throw new Error(
            `向量/重排接口请求失败：${url}。${VECTOR_CROSS_ORIGIN_FAILURE_HINT}（原始错误：${error.message}）`,
          );
        }
        throw new Error(
          `向量/重排接口网络请求失败（网络不可达或地址错误）：${url}（原始错误：${error.message}）`,
        );
      }
      throw error;
    } finally {
      clearTimeout(timer);
      if (signal) {
        signal.removeEventListener('abort', onCallerAbort);
      }
    }
  }
}

// ─── Response Parsers ───────────────────────────────────────────────────────

function parseEmbeddingBatchResponse(payload: unknown, expectedCount: number): Float32Array[] {
  if (!isRecord(payload) || !Array.isArray(payload['data'])) {
    throw new Error('Invalid embeddings response: missing data array');
  }

  const data = payload['data'];
  const ordered: Array<Float32Array | undefined> = new Array<Float32Array | undefined>(expectedCount);

  for (let i = 0; i < data.length; i += 1) {
    const item = data[i];
    if (!isRecord(item)) {
      throw new Error(`Invalid embeddings response item at position ${i}`);
    }
    const rawEmbedding = item['embedding'];
    if (!isRawVectorCandidate(rawEmbedding)) {
      throw new Error(`Invalid embedding vector at position ${i}`);
    }
    const rawIndex = item['index'];
    const targetIndex =
      typeof rawIndex === 'number' && Number.isInteger(rawIndex) && rawIndex >= 0 && rawIndex < expectedCount
        ? rawIndex
        : i;
    if (targetIndex < 0 || targetIndex >= expectedCount) {
      throw new Error(`Embedding response index ${targetIndex} out of range [0, ${expectedCount})`);
    }
    ordered[targetIndex] = coerceVectorArray(rawEmbedding);
  }

  const finalVectors: Float32Array[] = [];
  for (let i = 0; i < expectedCount; i += 1) {
    const vec = ordered[i];
    if (!vec) {
      throw new Error(`Incomplete embeddings response: missing vector for index ${i}`);
    }
    finalVectors.push(vec);
  }
  return finalVectors;
}

function parseRerankBatchResponse(payload: unknown, expectedCount: number): number[] {
  if (!isRecord(payload) || !Array.isArray(payload['results'])) {
    throw new Error('Invalid rerank response: missing results array');
  }

  const scores = new Array<number>(expectedCount).fill(0);
  const results = payload['results'];

  for (let i = 0; i < results.length; i += 1) {
    const item = results[i];
    if (!isRecord(item)) continue;
    const rawIndex = item['index'];
    if (typeof rawIndex !== 'number' || !Number.isInteger(rawIndex) || rawIndex < 0 || rawIndex >= expectedCount) {
      continue;
    }
    const rawScore = item['relevance_score'] !== undefined ? item['relevance_score'] : item['score'];
    if (typeof rawScore === 'number' && Number.isFinite(rawScore)) {
      scores[rawIndex] = rawScore;
    }
  }

  return scores;
}
