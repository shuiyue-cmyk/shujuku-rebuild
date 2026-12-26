/**
 * domain/vector/embedding-rerank-client.ts — Float32/base64 vector codecs
 * (supporting both `f32b64` and legacy `number[]`) plus injectable OpenAI-compatible
 * HTTP client for batched `/embeddings` and `/rerank` calls.
 *
 * Zero global mutable state, zero Node-only globals, zero legacy imports.
 */

import { NOOP_LOGGER, type Logger } from '../../core/contracts';
import type { VectorMemoryConfig } from '../m5-contracts';

/** Baseline (`d681465c` `vector-embedding-gateway`) embedding request timeout. */
export const DEFAULT_VECTOR_HTTP_TIMEOUT_MS = 45_000;
/** Baseline (`d681465c` `vector-rerank-gateway`) rerank request timeout (separate from embedding). */
export const DEFAULT_RERANK_HTTP_TIMEOUT_MS = 30_000;
/** Baseline embedding gateway retry ceiling: 1 initial attempt + 1 fast retry. */
export const VECTOR_EMBEDDING_MAX_ATTEMPTS = 2;
/** Baseline cap on the wait before an embedding retry (honors `Retry-After`). */
export const VECTOR_EMBEDDING_RETRY_WAIT_MAX_MS = 5_000;
/** Default wait before an embedding retry when the provider sends no `Retry-After`. */
export const DEFAULT_VECTOR_EMBEDDING_RETRY_DELAY_MS = 1_000;
/** Baseline rerank per-document character cap (`VECTOR_RERANK_DOCUMENT_MAX_CHARS_ACU`). */
export const RERANK_DOCUMENT_MAX_CHARS = 2000;
/** Baseline rerank batch concurrency (`VECTOR_RERANK_BATCH_CONCURRENCY_ACU`). */
export const RERANK_BATCH_CONCURRENCY = 4;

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

export type VectorApiCallKind = 'embedding' | 'rerank';

/** Start event forwarded to the runtime API-call-log hook (baseline gateway parity). */
export interface VectorApiCallLogStartEvent {
  readonly logId: string;
  readonly channel: 'direct';
  readonly kind: VectorApiCallKind;
  readonly source: string;
  readonly presetName: string;
  readonly format: string;
  readonly stream: boolean;
  readonly method: 'POST';
  readonly url: string;
  readonly model: string;
  readonly requestHeaders: Readonly<Record<string, string>>;
  readonly requestMessages: readonly { readonly role: string; readonly content: string }[];
  readonly requestBody?: unknown;
}

/** Finish event forwarded to the runtime API-call-log hook (baseline gateway parity). */
export interface VectorApiCallLogFinishEvent {
  readonly logId: string;
  readonly status: 'success' | 'error' | 'aborted';
  readonly httpStatus?: number;
  readonly responseText?: string;
  readonly responseRawText?: string;
  readonly error?: string;
  readonly durationMs: number;
}

export interface VectorHttpClientOptions {
  readonly fetchFn?: typeof fetch;
  /** Embedding request timeout; defaults to {@link DEFAULT_VECTOR_HTTP_TIMEOUT_MS} (45s). */
  readonly timeoutMs?: number;
  /** Rerank request timeout; defaults to {@link DEFAULT_RERANK_HTTP_TIMEOUT_MS} (30s) unless `timeoutMs` is set explicitly. */
  readonly rerankTimeoutMs?: number;
  /** Wait before the single embedding retry when no `Retry-After` header is present. */
  readonly retryDelayMs?: number;
  readonly logger?: Logger;
  /** Forwards embedding/rerank HTTP calls to the runtime API Call Log (bootstrap-wired). */
  readonly onCallLogStart?: (event: VectorApiCallLogStartEvent) => void;
  readonly onCallLogFinish?: (event: VectorApiCallLogFinishEvent) => void;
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

/** Parses a `Retry-After` header (seconds or HTTP-date) into ms; `null` when absent/unparseable. */
function parseRetryAfterMs(headers: Headers | undefined): number | null {
  let raw: string | null = null;
  try {
    raw = typeof headers?.get === 'function' ? headers.get('Retry-After') : null;
  } catch {
    return null;
  }
  if (!raw) return null;
  const trimmed = raw.trim();
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number(trimmed);
    return Number.isFinite(seconds) && seconds >= 0 ? Math.ceil(seconds * 1000) : null;
  }
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? Math.max(0, parsed - Date.now()) : null;
}

/** Baseline retryable HTTP shapes for embedding calls: 408/429/5xx (never other 4xx). */
function isRetryableVectorHttpStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

function sleepMs(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>(resolve => {
    setTimeout(resolve, ms);
  });
}

interface VectorPostJsonOptions {
  readonly kind: VectorApiCallKind;
  readonly model: string;
  readonly source: string;
  readonly timeoutMs: number;
  readonly allowRetry: boolean;
  readonly summarize?: (payload: unknown) => string | undefined;
}

// ─── VectorHttpClient ───────────────────────────────────────────────────────

/**
 * Injectable OpenAI-compatible HTTP client supporting batched `/embeddings`
 * and `/rerank` calls with strict abort & timeout control.
 */
export class VectorHttpClient {
  private readonly fetchFn: typeof fetch | undefined;
  private readonly timeoutMs: number;
  private readonly rerankTimeoutMs: number;
  private readonly retryDelayMs: number;
  private readonly logger: Logger;
  private readonly onCallLogStart: ((event: VectorApiCallLogStartEvent) => void) | undefined;
  private readonly onCallLogFinish: ((event: VectorApiCallLogFinishEvent) => void) | undefined;
  private callLogSequence = 0;

  constructor(options: VectorHttpClientOptions = {}) {
    this.fetchFn = options.fetchFn;
    const explicitTimeout =
      typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
        ? Math.floor(options.timeoutMs)
        : undefined;
    this.timeoutMs = explicitTimeout ?? DEFAULT_VECTOR_HTTP_TIMEOUT_MS;
    this.rerankTimeoutMs =
      typeof options.rerankTimeoutMs === 'number' && Number.isFinite(options.rerankTimeoutMs) && options.rerankTimeoutMs > 0
        ? Math.floor(options.rerankTimeoutMs)
        : (explicitTimeout ?? DEFAULT_RERANK_HTTP_TIMEOUT_MS);
    this.retryDelayMs =
      typeof options.retryDelayMs === 'number' && Number.isFinite(options.retryDelayMs) && options.retryDelayMs >= 0
        ? Math.floor(options.retryDelayMs)
        : DEFAULT_VECTOR_EMBEDDING_RETRY_DELAY_MS;
    this.logger = options.logger ?? NOOP_LOGGER;
    this.onCallLogStart = options.onCallLogStart;
    this.onCallLogFinish = options.onCallLogFinish;
  }

  private emitCallLogStart(event: VectorApiCallLogStartEvent): void {
    if (!this.onCallLogStart) return;
    try {
      this.onCallLogStart(event);
    } catch {
      // Isolate external log observer failures (baseline gateway parity).
    }
  }

  private emitCallLogFinish(event: VectorApiCallLogFinishEvent): void {
    if (!this.onCallLogFinish) return;
    try {
      this.onCallLogFinish(event);
    } catch {
      // Isolate external log observer failures (baseline gateway parity).
    }
  }

  private nextCallLogId(kind: VectorApiCallKind): string {
    this.callLogSequence += 1;
    return `vector-${kind}-${Date.now()}-${this.callLogSequence}`;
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
      const payload = await this.postJson(url, headers, { model, input: batch.texts }, signal, {
        kind: 'embedding',
        model,
        source: '向量化',
        timeoutMs: this.timeoutMs,
        allowRetry: true,
        summarize: payload => summarizeEmbeddingPayload(payload),
      });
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
   *
   * Baseline (`d681465c` `vector-rerank-gateway`) semantics: each document is
   * trimmed and truncated to {@link RERANK_DOCUMENT_MAX_CHARS}, batches run in
   * waves of up to {@link RERANK_BATCH_CONCURRENCY} concurrent requests, and
   * any batch failure — including incomplete score coverage (e.g. a provider
   * truncating via `top_n`) — rejects the whole call so the caller falls back
   * to embedding order instead of mixing partial rerank scores with zeros.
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
    const rerankInstruction = config.rerankInstruction?.trim() ?? '';
    const truncatedDocuments = documents.map(doc => String(doc ?? '').trim().slice(0, RERANK_DOCUMENT_MAX_CHARS));

    interface RerankBatch {
      readonly offset: number;
      readonly documents: readonly string[];
    }
    const batches: RerankBatch[] = [];
    for (let offset = 0; offset < truncatedDocuments.length; offset += batchSize) {
      batches.push({ offset, documents: truncatedDocuments.slice(offset, offset + batchSize) });
    }

    const allScores: number[] = new Array<number>(truncatedDocuments.length).fill(0);
    for (let round = 0; round < batches.length; round += RERANK_BATCH_CONCURRENCY) {
      if (signal?.aborted) {
        throw createAbortError();
      }
      const wave = batches.slice(round, round + RERANK_BATCH_CONCURRENCY);
      const waveScores = await Promise.all(wave.map(async batch => {
        if (signal?.aborted) {
          throw createAbortError();
        }
        const requestBody: Record<string, unknown> = {
          model,
          query,
          documents: batch.documents,
          top_n: batch.documents.length,
          ...(rerankInstruction ? { instruction: rerankInstruction } : {}),
        };
        const payload = await this.postJson(url, headers, requestBody, signal, {
          kind: 'rerank',
          model,
          source: '向量重排',
          timeoutMs: this.rerankTimeoutMs,
          allowRetry: false,
          summarize: payload => summarizeRerankPayload(payload),
        });
        return parseRerankBatchResponse(payload, batch.documents.length);
      }));
      wave.forEach((batch, waveIndex) => {
        const batchScores = waveScores[waveIndex] ?? [];
        batchScores.forEach((score, index) => {
          allScores[batch.offset + index] = score;
        });
      });
    }

    return allScores;
  }

  /**
   * POSTs JSON with baseline gateway semantics: per-attempt API-call logging,
   * a watchdog covering fetch + body consumption, and (embedding only) one
   * bounded fast retry on 408/429/5xx/timeout/network failures honoring
   * `Retry-After` (capped at {@link VECTOR_EMBEDDING_RETRY_WAIT_MAX_MS}).
   * Credential/request/contract failures are never retried.
   */
  private async postJson(
    url: string,
    headers: Record<string, string>,
    body: unknown,
    signal: AbortSignal | undefined,
    options: VectorPostJsonOptions,
  ): Promise<unknown> {
    const fetchImpl = this.fetchFn ?? (typeof fetch === 'function' ? fetch : undefined);
    if (!fetchImpl) {
      throw new Error('No fetch implementation available for VectorHttpClient');
    }

    const maxAttempts = options.allowRetry ? VECTOR_EMBEDDING_MAX_ATTEMPTS : 1;
    let lastError: Error | undefined;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      if (signal?.aborted) {
        throw createAbortError();
      }
      const logId = this.nextCallLogId(options.kind);
      const startedAt = Date.now();
      this.emitCallLogStart({
        logId,
        channel: 'direct',
        kind: options.kind,
        source: options.source,
        presetName: '',
        format: '',
        stream: false,
        method: 'POST',
        url,
        model: options.model,
        requestHeaders: headers,
        requestMessages: [],
        requestBody: body,
      });

      const controller = new AbortController();
      let timedOut = false;
      let finishEmitted = false;
      const emitFinish = (event: Omit<VectorApiCallLogFinishEvent, 'logId' | 'durationMs'>): void => {
        if (finishEmitted) return;
        finishEmitted = true;
        this.emitCallLogFinish({ ...event, logId, durationMs: Date.now() - startedAt });
      };
      const waitBeforeRetry = async (retryAfterMs: number | null): Promise<void> => {
        const waitMs = retryAfterMs !== null
          ? Math.max(0, Math.min(retryAfterMs, VECTOR_EMBEDDING_RETRY_WAIT_MAX_MS))
          : this.retryDelayMs;
        await sleepMs(waitMs);
      };

      const onCallerAbort = (): void => {
        controller.abort();
      };
      if (signal) {
        signal.addEventListener('abort', onCallerAbort, { once: true });
      }
      const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, options.timeoutMs);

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
          const message = `Vector HTTP request failed (${response.status} ${response.statusText})${suffix}`;
          emitFinish({
            status: 'error',
            httpStatus: response.status,
            ...(detail ? { responseRawText: detail } : {}),
            error: message,
          });
          lastError = new Error(message);
          if (
            attempt < maxAttempts
            && !signal?.aborted
            && isRetryableVectorHttpStatus(response.status)
          ) {
            await waitBeforeRetry(parseRetryAfterMs(response.headers));
            continue;
          }
          throw lastError;
        }

        const payload: unknown = await response.json();
        const summary = options.summarize?.(payload);
        emitFinish({
          status: 'success',
          httpStatus: response.status,
          ...(summary ? { responseText: summary, responseRawText: summary } : {}),
        });
        return payload;
      } catch (error) {
        if (error === lastError && lastError !== undefined && finishEmitted) {
          // HTTP failure already logged above; retry decision was made there.
          throw error;
        }
        if (timedOut) {
          this.logger.warn('[VectorHttpClient] Request timed out:', url);
          const message = `Vector HTTP request timed out after ${options.timeoutMs}ms`;
          emitFinish({ status: 'error', error: message });
          lastError = new Error(message);
          if (attempt < maxAttempts && !signal?.aborted) {
            await waitBeforeRetry(null);
            continue;
          }
          throw lastError;
        }
        if (signal?.aborted) {
          emitFinish({ status: 'aborted', error: 'Operation aborted' });
          throw createAbortError();
        }
        if (error instanceof TypeError) {
          const message = isCrossOriginFetchRejection(error)
            ? `向量/重排接口请求失败：${url}。${VECTOR_CROSS_ORIGIN_FAILURE_HINT}（原始错误：${error.message}）`
            : `向量/重排接口网络请求失败（网络不可达或地址错误）：${url}（原始错误：${error.message}）`;
          emitFinish({ status: 'error', error: message });
          lastError = new Error(message);
          if (attempt < maxAttempts) {
            await waitBeforeRetry(null);
            continue;
          }
          throw lastError;
        }
        emitFinish({
          status: 'error',
          error: error instanceof Error ? error.message : String(error),
        });
        throw error;
      } finally {
        clearTimeout(timer);
        if (signal) {
          signal.removeEventListener('abort', onCallerAbort);
        }
      }
    }

    throw lastError ?? new Error('Vector HTTP request failed');
  }
}

// ─── Response Parsers ───────────────────────────────────────────────────────

/** Baseline (`{embeddings}`) summary line for API-call logging; never throws. */
function summarizeEmbeddingPayload(payload: unknown): string | undefined {
  if (!isRecord(payload)) return undefined;
  const data = Array.isArray(payload['data']) ? payload['data'] : Array.isArray(payload['embeddings']) ? payload['embeddings'] : null;
  if (!data) return undefined;
  let dimension = 0;
  const first: unknown = data[0];
  const rawVector = isRawVectorCandidate(first) ? first : isRecord(first) ? first['embedding'] : undefined;
  if (Array.isArray(rawVector)) dimension = rawVector.length;
  else if (rawVector instanceof Float32Array) dimension = rawVector.length;
  return dimension > 0 ? `返回 ${data.length} 条向量（维度 ${dimension}）` : `返回 ${data.length} 条向量`;
}

/** Baseline rerank summary line for API-call logging; never throws. */
function summarizeRerankPayload(payload: unknown): string | undefined {
  const results = extractRerankResultItems(payload);
  return results ? `返回 ${results.length} 条重排评分` : undefined;
}

function parseEmbeddingBatchResponse(payload: unknown, expectedCount: number): Float32Array[] {
  // Baseline compatibility: accept OpenAI `{data:[...]}` and `{embeddings:[...]}`
  // envelopes, plus bare-vector items (`item.embedding ?? item` in master).
  const data = isRecord(payload) && Array.isArray(payload['data'])
    ? payload['data']
    : isRecord(payload) && Array.isArray(payload['embeddings'])
      ? payload['embeddings']
      : null;
  if (!data) {
    throw new Error('Invalid embeddings response: missing data array');
  }

  const ordered: Array<Float32Array | undefined> = new Array<Float32Array | undefined>(expectedCount);

  for (let i = 0; i < data.length; i += 1) {
    const item: unknown = data[i];
    const rawEmbedding: unknown = isRawVectorCandidate(item) ? item : isRecord(item) ? item['embedding'] : undefined;
    if (!isRawVectorCandidate(rawEmbedding)) {
      throw new Error(`Invalid embedding vector at position ${i}`);
    }
    const rawIndex = isRecord(item) ? item['index'] : undefined;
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

/** Rerank result-list locations accepted by baseline providers (`results`, `data.results`, `data`). */
function extractRerankResultItems(payload: unknown): readonly unknown[] | null {
  if (!isRecord(payload)) return null;
  if (Array.isArray(payload['results'])) return payload['results'];
  const data: unknown = payload['data'];
  if (isRecord(data) && Array.isArray(data['results'])) return data['results'];
  if (Array.isArray(data)) return data;
  return null;
}

function parseRerankBatchResponse(payload: unknown, expectedCount: number): number[] {
  const results = extractRerankResultItems(payload);
  if (!results) {
    throw new Error('Invalid rerank response: missing results array');
  }

  const covered = new Map<number, number>();
  for (let i = 0; i < results.length; i += 1) {
    const item: unknown = results[i];
    if (!isRecord(item)) continue;
    // Baseline aliases: index ?? document_index ?? documentIndex (position fallback);
    // relevance_score ?? relevanceScore ?? score ?? rerank_score.
    const rawIndex = item['index'] ?? item['document_index'] ?? item['documentIndex'];
    const index = rawIndex !== undefined && rawIndex !== null && Number.isFinite(Number(rawIndex))
      ? Math.floor(Number(rawIndex))
      : i;
    if (!Number.isInteger(index) || index < 0 || index >= expectedCount) continue;
    const rawScore = item['relevance_score'] ?? item['relevanceScore'] ?? item['score'] ?? item['rerank_score'];
    if (rawScore === undefined || rawScore === null) continue;
    const score = Number(rawScore);
    if (Number.isFinite(score)) covered.set(index, score);
  }

  // Baseline `createRerankScores_ACU` coverage guard: providers may truncate via
  // `top_n`; partial coverage must reject the whole batch (caller falls back to
  // embedding order) instead of silently scoring missing documents as 0.
  if (covered.size !== expectedCount) {
    throw new Error(
      `Incomplete rerank response: expected ${expectedCount} scores, received ${covered.size} (可能被供应商 top_n 截断)，回退整批 embedding 排序。`,
    );
  }

  const scores = new Array<number>(expectedCount);
  for (let i = 0; i < expectedCount; i += 1) {
    const score = covered.get(i);
    if (score === undefined) {
      throw new Error(`Incomplete rerank response: expected ${expectedCount} scores, received ${covered.size} (可能被供应商 top_n 截断)，回退整批 embedding 排序。`);
    }
    scores[i] = score;
  }
  return scores;
}
