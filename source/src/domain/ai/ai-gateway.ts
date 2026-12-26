/**
 * domain/ai/ai-gateway.ts — Unified AI Gateway service implementing `IAiGateway`.
 *
 * Orchestrates preset resolution, extra prompt injection, context trimming,
 * per-preset rate & concurrency limiting, retry with exponential backoff,
 * streaming/non-streaming protocol parsing, and bounded call logging.
 *
 * Zero global mutable state. All dependencies are explicitly injected.
 */

import {
  NOOP_LOGGER,
  SYSTEM_CLOCK,
  type Clock,
  type Logger,
} from '../../core/contracts';
import type {
  AiCallLogEntry,
  AiCompletionRequest,
  AiCompletionResult,
  ApiPresetConfig,
  IAiGateway,
  ISettingsDomain,
  OpencodeGoUsage,
} from '../contracts';
import { ApiCallLogBuffer } from './call-log-buffer';
import {
  PresetConcurrencyLimiter,
  PresetRateLimiter,
  createAbortError,
  defaultSleep,
  type SleepFn,
} from './limiters';
import { fetchOpencodeGoUsage as fetchOpencodeGoUsageFn } from './opencode-go-usage';
import {
  createMissingApiPresetError,
  readLegacyGlobalNonPrefillSupport,
  resolveLegacyApiConfigPreset,
} from '../settings/api-preset-manager';
import {
  ProviderResponseError,
  assertSafeHttpEndpoint,
  buildProtocolRequest,
  buildTavernProxyRequest,
  directUnreachableHint,
  extractCustomIncludeHeadersForLog,
  parseProtocolJsonResponse,
  parseProtocolSseStream,
  resolveCustomApiFormat,
  sanitizeProviderErrorText,
} from './protocol-adapter';
import { applyExtraPrompts } from './scope-guard';
import { estimateTextTokens, trimMessagesToContextLimit } from './token-trimmer';

// Legacy `d681465c` semantics: the gateway itself never retries by default;
// retry ownership belongs to callers (avoids 3x3=9 request stacking).
const DEFAULT_MAX_RETRIES = 0;
const DEFAULT_RETRY_BASE_DELAY_MS = 250;
const DEFAULT_RETRY_MAX_DELAY_MS = 4_000;
const CONNECTION_TEST_TIMEOUT_MS = 60_000;
const CONNECTION_TEST_MAX_TOKENS = 1024;
const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 120_000;
const NON_STREAM_MIN_TIMEOUT_MS = 120_000;
const NON_STREAM_TOKENS_PER_SECOND = 20;

function resolveNonStreamTimeoutMs(maxTokens: number): number {
  const budget =
    Number.isFinite(maxTokens) && maxTokens > 0
      ? Math.ceil(maxTokens / NON_STREAM_TOKENS_PER_SECOND) * 1000
      : 0;
  return Math.max(NON_STREAM_MIN_TIMEOUT_MS, budget);
}

function resolveTimeoutOverride(...values: Array<number | undefined>): number | undefined {
  for (const value of values) {
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
      return Math.floor(value);
    }
  }
  return undefined;
}

function createTimeoutError(timeoutMs: number): Error {
  const error = new Error(`内部 AI 请求超时（${Math.round(timeoutMs / 1000)}s 无响应），已中断。`);
  error.name = 'TimeoutError';
  return error;
}

const RETRYABLE_NETWORK_CODES =
  /^(?:ECONNREFUSED|ECONNRESET|ECONNABORTED|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|EPIPE|EHOSTUNREACH|ENETUNREACH|ENETDOWN|UND_ERR_[A-Z_]+)$/;

const RETRYABLE_NETWORK_TEXT =
  /failed to fetch|fetch failed|load failed|networkerror|network ?error|net::err_|\btimeout\b|timed out|connection reset|socket hang up|other side closed|\bterminated\b|econnrefused|econnreset|econnaborted|enotfound|eai_again|etimedout|epipe|ehostunreach|enetunreach|connection closed before|connection refused|dns error|tcp connect error/i;

function isAbortError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (error instanceof Error && error.name === 'AbortError') return true;
  if (error !== null && typeof error === 'object') {
    const name = (error as { name?: unknown }).name;
    if (name === 'AbortError') return true;
  }
  return false;
}

function readErrorCode(value: unknown): string {
  if (!value || typeof value !== 'object') return '';
  const code = (value as { code?: unknown }).code;
  return typeof code === 'string' ? code.toUpperCase() : '';
}

/**
 * AI-10: true for browser/network fetch failures on the direct channel
 * (TypeError `Failed to fetch`, DNS/connect codes, reset/timeout text).
 * Provider HTTP errors and our own timeout/abort errors are excluded — they
 * already surface as actionable ProviderResponseError/TimeoutError.
 */
function isDirectNetworkFailure(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  if (error instanceof ProviderResponseError) return false;
  if (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')) return false;
  if (error instanceof TypeError) return true;
  const candidate = error as { name?: unknown; message?: unknown; cause?: unknown; code?: unknown };
  if (candidate.name === 'TimeoutError') return false;
  if (typeof candidate.code === 'string' && RETRYABLE_NETWORK_CODES.test(candidate.code.toUpperCase())) {
    return true;
  }
  const causeMsg =
    candidate.cause && typeof candidate.cause === 'object'
      ? String((candidate.cause as { message?: unknown }).message ?? '')
      : '';
  return RETRYABLE_NETWORK_TEXT.test(`${String(candidate.message ?? '')} ${causeMsg}`);
}

function isRetryableError(error: unknown, signal?: AbortSignal): boolean {
  if (isAbortError(error, signal)) return false;
  if (error instanceof ProviderResponseError) {
    return error.retryable;
  }
  if (!error || typeof error !== 'object') return false;
  const candidate = error as { name?: unknown; message?: unknown; cause?: unknown };
  if (candidate.name === 'TimeoutError') return true;
  if (RETRYABLE_NETWORK_CODES.test(readErrorCode(error))) return true;
  if (RETRYABLE_NETWORK_CODES.test(readErrorCode(candidate.cause))) return true;
  const causeMsg =
    candidate.cause && typeof candidate.cause === 'object'
      ? String((candidate.cause as { message?: unknown }).message ?? '')
      : '';
  return RETRYABLE_NETWORK_TEXT.test(`${String(candidate.message ?? '')} ${causeMsg}`);
}

export interface AiCallLogStartEvent {
  readonly logId: string;
  readonly channel: 'direct' | 'tavern';
  readonly kind: 'chat';
  readonly source: string;
  readonly presetName: string;
  readonly format: string;
  readonly stream: boolean;
  readonly method: 'POST';
  readonly url: string;
  readonly model: string;
  readonly requestHeaders: Readonly<Record<string, string>>;
  readonly requestMessages: readonly {
    readonly role: string;
    readonly content: string;
    readonly toolCalls?: unknown;
    readonly toolCallId?: string;
  }[];
  readonly requestBody?: unknown;
}

export interface AiCallLogFinishEvent {
  readonly logId: string;
  readonly status: 'success' | 'error' | 'aborted';
  readonly httpStatus?: number;
  /** Extracted assistant text. */
  readonly responseText?: string;
  /** Extracted native tool calls, when any. */
  readonly responseToolCalls?: unknown[];
  /** Raw provider payload (JSON/SSE), secret-redacted. Alias of `rawResponse`. */
  readonly responseRawText?: string;
  readonly rawResponse?: string;
  readonly reasoningText?: string;
  readonly usage?: {
    readonly promptTokens?: number;
    readonly completionTokens?: number;
    readonly cachedTokens?: number;
    readonly cacheWriteTokens?: number;
  };
  readonly error?: string;
  readonly durationMs: number;
}

export interface AiGatewayOptions {
  readonly settings?: ISettingsDomain;
  readonly fetchFn?: typeof fetch;
  readonly getHostRequestHeaders?: () => Record<string, string>;
  readonly clock?: Clock;
  readonly sleep?: SleepFn;
  readonly logger?: Logger;
  readonly maxLogEntries?: number;
  readonly rateLimitWindowMs?: number;
  readonly retryBaseDelayMs?: number;
  readonly retryMaxDelayMs?: number;
  readonly defaultMaxRetries?: number;
  /** Overall timeout for non-streaming attempts in ms; 0 disables. Default derives from maxTokens (min 120s). */
  readonly timeoutMs?: number;
  /** Alias for `timeoutMs`. */
  readonly requestTimeoutMs?: number;
  /** Idle timeout between streaming chunks in ms; 0 disables. Default 120s. */
  readonly streamIdleTimeoutMs?: number;
  readonly onCallLogStart?: (event: AiCallLogStartEvent) => void;
  readonly onCallLogFinish?: (event: AiCallLogFinishEvent) => void;
  /**
   * Optional host scope provider for the unique session header (AI-07):
   * returns the current character/chat scope when the host can supply one.
   * Per-request `sessionScope`/`characterCardKey`/`chatScope` win over it.
   */
  readonly getSessionScope?: () => string | undefined;
}

export class AiGatewayService implements IAiGateway {
  private readonly settings: ISettingsDomain | undefined;
  private readonly fetchFn: typeof fetch;
  private readonly getHostRequestHeaders: (() => Record<string, string>) | undefined;
  private readonly clock: Clock;
  private readonly sleep: SleepFn;
  private readonly logger: Logger;
  private readonly retryBaseDelayMs: number;
  private readonly retryMaxDelayMs: number;
  private readonly defaultMaxRetries: number;
  private readonly timeoutMsOverride: number | undefined;
  private readonly streamIdleTimeoutMs: number;
  private readonly rateLimiter: PresetRateLimiter;
  private readonly concurrencyLimiter: PresetConcurrencyLimiter;
  private readonly callLogBuffer: ApiCallLogBuffer;
  private readonly onCallLogStart: ((event: AiCallLogStartEvent) => void) | undefined;
  private readonly onCallLogFinish: ((event: AiCallLogFinishEvent) => void) | undefined;
  private readonly getSessionScope: (() => string | undefined) | undefined;
  private disposed = false;

  constructor(options: AiGatewayOptions = {}) {
    this.settings = options.settings;
    this.fetchFn = options.fetchFn ?? ((input: RequestInfo | URL, init?: RequestInit) => globalThis.fetch(input, init));
    this.getHostRequestHeaders = options.getHostRequestHeaders;
    this.clock = options.clock ?? SYSTEM_CLOCK;
    this.sleep = options.sleep ?? defaultSleep;
    this.logger = options.logger ?? NOOP_LOGGER;
    this.onCallLogStart = options.onCallLogStart;
    this.onCallLogFinish = options.onCallLogFinish;
    this.getSessionScope = options.getSessionScope;
    this.retryBaseDelayMs =
      typeof options.retryBaseDelayMs === 'number' && Number.isFinite(options.retryBaseDelayMs) && options.retryBaseDelayMs >= 0
        ? options.retryBaseDelayMs
        : DEFAULT_RETRY_BASE_DELAY_MS;
    this.retryMaxDelayMs =
      typeof options.retryMaxDelayMs === 'number' && Number.isFinite(options.retryMaxDelayMs) && options.retryMaxDelayMs >= 0
        ? options.retryMaxDelayMs
        : DEFAULT_RETRY_MAX_DELAY_MS;
    this.defaultMaxRetries =
      typeof options.defaultMaxRetries === 'number' && Number.isFinite(options.defaultMaxRetries) && options.defaultMaxRetries >= 0
        ? Math.floor(options.defaultMaxRetries)
        : DEFAULT_MAX_RETRIES;
    this.timeoutMsOverride = resolveTimeoutOverride(options.timeoutMs, options.requestTimeoutMs);
    this.streamIdleTimeoutMs =
      resolveTimeoutOverride(options.streamIdleTimeoutMs) ?? DEFAULT_STREAM_IDLE_TIMEOUT_MS;

    this.rateLimiter = new PresetRateLimiter({
      clock: this.clock,
      sleep: this.sleep,
      windowMs: options.rateLimitWindowMs,
    });
    this.concurrencyLimiter = new PresetConcurrencyLimiter();
    this.callLogBuffer = new ApiCallLogBuffer({
      maxEntries: options.maxLogEntries,
      clock: this.clock,
    });
  }

  async complete(request: AiCompletionRequest): Promise<AiCompletionResult> {
    if (this.disposed) {
      throw new Error('AiGatewayService has been disposed.');
    }
    if (request.signal?.aborted) {
      throw createAbortError(request.signal);
    }

    const preset = this.resolvePreset(request);
    if (!preset) {
      throw new Error('没有可用的 API 预设，请先配置 API 预设。');
    }
    if (!preset.endpoint.trim()) {
      throw new Error(`API 预设「${preset.name}」缺少端点地址，请先填写端点地址。`);
    }
    // SSRF guard on every AI call (including connection tests and the tavern
    // proxy channel, where `preset.endpoint` is the upstream reverse-proxy URL).
    assertSafeHttpEndpoint(preset.endpoint);

    const bypassLimits = request.isConnectionTest === true || request.bypassRateAndConcurrency === true;

    const withPrompts = applyExtraPrompts(
      request.messages,
      preset.extraPrompts,
      request.namespace,
      request.isConnectionTest,
    );

    const maxTokens = request.maxTokens ?? preset.maxTokens;
    const temperature = request.temperature ?? preset.temperature;
    const stream = request.stream ?? preset.stream;

    const toolsTokens =
      request.tools && request.tools.length > 0
        ? estimateTextTokens(JSON.stringify(request.tools), request.countTokens)
        : 0;
    const preparedMessages =
      preset.contextLimitTokens > 0
        ? trimMessagesToContextLimit(withPrompts, preset.contextLimitTokens, maxTokens, {
            toolsTokens,
            // AI-15: host tokenizer + structured worldbook tiers, when the
            // caller attached them, drive trimming instead of the heuristic.
            ...(request.countTokens ? { countTokens: request.countTokens } : {}),
            ...(request.worldbookTiers ? { worldbookTiers: request.worldbookTiers } : {}),
          })
        : withPrompts;

    const nonStreamTimeoutMs =
      resolveTimeoutOverride(request.timeoutMs) ?? this.timeoutMsOverride ?? resolveNonStreamTimeoutMs(maxTokens);
    const streamIdleTimeoutMs =
      resolveTimeoutOverride(request.streamIdleTimeoutMs) ?? this.streamIdleTimeoutMs;

    const logId = this.callLogBuffer.startEntry({
      namespace: request.isConnectionTest ? 'connection-test' : request.namespace,
      presetId: preset.id,
      presetName: preset.name,
      protocol: preset.protocol,
      endpoint: preset.endpoint,
      model: preset.model,
      requestMessageCount: preparedMessages.length,
    });

    const startTime = this.clock.now();
    const presetKey = preset.id || preset.name || preset.endpoint;
    const maxRetries =
      request.maxRetries !== undefined && Number.isFinite(request.maxRetries) && request.maxRetries >= 0
        ? Math.floor(request.maxRetries)
        : this.defaultMaxRetries;
    let lastHttpStatus: number | undefined;
    let lastChannel: 'direct' | 'tavern' | undefined;
    let lastRawErrorText: string | undefined;
    let emittedStart = false;

    const emitStart = (
      channel: 'direct' | 'tavern',
      url: string,
      requestHeaders: Record<string, string>,
      requestBody: unknown,
    ): void => {
      if (emittedStart || !this.onCallLogStart) return;
      emittedStart = true;
      try {
        this.onCallLogStart({
          logId,
          channel,
          kind: 'chat',
          source: request.isConnectionTest ? 'connection-test' : (request.namespace ?? 'default'),
          presetName: preset.name,
          format: resolveCustomApiFormat(preset),
          stream,
          method: 'POST',
          url,
          model: preset.model,
          requestHeaders,
          requestMessages: preparedMessages.map(m => ({
            role: m.role,
            content: m.content,
            ...(m.toolCalls !== undefined ? { toolCalls: m.toolCalls } : {}),
            ...(m.toolCallId !== undefined ? { toolCallId: m.toolCallId } : {}),
          })),
          requestBody,
        });
      } catch {
        // Isolate external log observer failures.
      }
    };

    const emitFinish = (event: AiCallLogFinishEvent): void => {
      if (!this.onCallLogFinish) return;
      try {
        this.onCallLogFinish(event);
      } catch {
        // Isolate external log observer failures.
      }
    };

    try {
      const executeAttempts = async (): Promise<AiCompletionResult> => {
          let lastError: unknown;
          for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
            if (request.signal?.aborted) {
              throw createAbortError(request.signal);
            }

            if (!bypassLimits) {
              const effectiveRpm = preset.publicServiceMode
                ? (preset.rateLimitRpm > 0 ? Math.min(preset.rateLimitRpm, 3) : 3)
                : preset.rateLimitRpm;
              await this.rateLimiter.acquire(presetKey, effectiveRpm, request.signal);
            }

            const useTavernProxy =
              this.getHostRequestHeaders !== undefined && preset.sendChannel !== 'direct';

            lastChannel = useTavernProxy ? 'tavern' : 'direct';

            // AI-07: unique-session scope by character/chat when available
            // (explicit request scope > character key > chat scope > host
            // provider > endpoint legacy fallback inside the adapter).
            const hostSessionScope = (() => {
              try {
                return (this.getSessionScope?.() ?? '').trim();
              } catch {
                return '';
              }
            })();
            const resolvedSessionScope =
              (request.sessionScope ?? '').trim() ||
              (request.characterCardKey ?? '').trim() ||
              (request.chatScope ?? '').trim() ||
              hostSessionScope ||
              undefined;

            const sharedOptions = {
              stream,
              temperature,
              maxTokens,
              namespace: request.namespace,
              expectJson: request.expectJson,
              topP: request.topP,
              tools: request.tools,
              toolChoice: request.toolChoice,
              // AI-11: stream_options.include_usage only when explicitly
              // requested — never unconditionally break incompatible proxies.
              includeStreamUsage: request.includeStreamUsage ?? false,
              promptCacheKey: request.promptCacheKey,
              sessionScope: resolvedSessionScope,
              sessionSubScope: request.sessionSubScope,
              characterCardKey: request.characterCardKey,
              chatScope: request.chatScope,
              callSource: request.callSource,
              isConnectionTest: request.isConnectionTest === true,
              nonPrefillSupport: preset.nonPrefillSupport,
            };
            const protocolRequest = useTavernProxy
              ? buildTavernProxyRequest(preset, preparedMessages, {
                  ...sharedOptions,
                  hostRequestHeaders: this.getHostRequestHeaders?.() ?? {},
                })
              : buildProtocolRequest(preset, preparedMessages, sharedOptions);

            // AI-13: for tavern-proxy calls the REAL upstream headers ride
            // in the body's `custom_include_headers`, while the fetch
            // headers only carry host/CSRF headers. Log the merged view
            // (host headers + custom_include_headers) for debugging; the
            // log store redacts secrets as usual. The actual fetch still
            // uses `protocolRequest.headers` untouched.
            const loggedHeaders = useTavernProxy
              ? { ...protocolRequest.headers, ...extractCustomIncludeHeadersForLog(protocolRequest.body) }
              : protocolRequest.headers;
            emitStart(
              useTavernProxy ? 'tavern' : 'direct',
              protocolRequest.url,
              loggedHeaders,
              protocolRequest.body,
            );

            // Per-attempt timeout guard: external abort always wins; a fired
            // timer surfaces as a retryable TimeoutError, never a bare abort.
            const attemptController = new AbortController();
            let timedOut = false;
            let activeTimeoutMs = stream ? streamIdleTimeoutMs : nonStreamTimeoutMs;
            let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
            const armTimeout = (ms: number): void => {
              if (timeoutTimer !== undefined) {
                globalThis.clearTimeout(timeoutTimer);
                timeoutTimer = undefined;
              }
              activeTimeoutMs = ms;
              if (ms > 0) {
                timeoutTimer = globalThis.setTimeout(() => {
                  timedOut = true;
                  attemptController.abort();
                }, ms);
              }
            };
            armTimeout(activeTimeoutMs);
            const onExternalAbort = (): void => {
              attemptController.abort(request.signal?.reason);
            };
            if (request.signal?.aborted) {
              onExternalAbort();
            } else if (request.signal) {
              request.signal.addEventListener('abort', onExternalAbort, { once: true });
            }

            try {
              const response = await this.fetchFn(
                protocolRequest.url,
                useTavernProxy
                  ? {
                      method: 'POST',
                      redirect: 'error',
                      headers: protocolRequest.headers,
                      body: JSON.stringify(protocolRequest.body),
                      signal: attemptController.signal,
                    }
                  : {
                      method: 'POST',
                      redirect: 'error',
                      credentials: 'omit',
                      headers: protocolRequest.headers,
                      body: JSON.stringify(protocolRequest.body),
                      signal: attemptController.signal,
                    },
              );

              lastHttpStatus = response.status;

              if (!response.ok) {
                const rawErrorBody = await response.text().catch((): string => '');
                const sanitized = sanitizeProviderErrorText(rawErrorBody);
                lastRawErrorText = sanitized;
                throw new ProviderResponseError(
                  `API请求失败: ${response.status} ${sanitized}`,
                  {
                    status: response.status,
                    providerMessage: sanitized,
                  },
                );
              }

              const customFormat = resolveCustomApiFormat(preset);
              const responseProtocol = useTavernProxy
                ? (stream && customFormat === 'claude_messages' ? 'anthropic' : 'openai')
                : preset.protocol;
              const streamFormat = useTavernProxy
                ? (customFormat === 'claude_messages' ? 'claude_messages' : 'openai_compat')
                : customFormat;

              if (stream) {
                armTimeout(streamIdleTimeoutMs);
              }
              const parsed = stream
                ? await parseProtocolSseStream(responseProtocol, response, request.onToken, {
                    customApiFormat: streamFormat,
                    allowEmpty: request.isConnectionTest === true,
                    includeRawText: true,
                    ...(streamIdleTimeoutMs > 0
                      ? { onProgress: () => armTimeout(streamIdleTimeoutMs) }
                      : {}),
                  })
                : await this.parseJsonResponse(responseProtocol, response, {
                    allowEmpty: request.isConnectionTest === true,
                  });

              const durationMs = Math.max(0, this.clock.now() - startTime);
              const sanitizedRaw = sanitizeProviderErrorText(parsed.rawText ?? '');
              const responseToolCalls =
                parsed.toolCalls && parsed.toolCalls.length > 0 ? [...parsed.toolCalls] : undefined;
              this.callLogBuffer.finishEntry(logId, {
                status: 'success',
                durationMs,
                usage: parsed.usage,
                responseChars: parsed.content.length,
                responseText: parsed.content,
                ...(responseToolCalls ? { responseToolCalls } : {}),
                ...(sanitizedRaw ? { rawResponse: sanitizedRaw } : {}),
                ...(lastChannel ? { channel: lastChannel } : {}),
              });
              emitFinish({
                logId,
                status: 'success',
                httpStatus: lastHttpStatus,
                responseText: parsed.content,
                ...(responseToolCalls ? { responseToolCalls } : {}),
                ...(sanitizedRaw ? { responseRawText: sanitizedRaw, rawResponse: sanitizedRaw } : {}),
                ...(parsed.reasoningContent !== undefined ? { reasoningText: parsed.reasoningContent } : {}),
                ...(parsed.usage !== undefined
                  ? {
                      usage: {
                        ...(parsed.usage.promptTokens !== undefined ? { promptTokens: parsed.usage.promptTokens } : {}),
                        ...(parsed.usage.completionTokens !== undefined ? { completionTokens: parsed.usage.completionTokens } : {}),
                        ...(parsed.usage.cachedPromptTokens !== undefined ? { cachedTokens: parsed.usage.cachedPromptTokens } : {}),
                        ...(parsed.usage.cacheWriteTokens !== undefined ? { cacheWriteTokens: parsed.usage.cacheWriteTokens } : {}),
                      },
                    }
                  : {}),
                durationMs,
              });

              return {
                content: parsed.content,
                ...(parsed.reasoningContent !== undefined ? { reasoningContent: parsed.reasoningContent } : {}),
                ...(parsed.toolCalls && parsed.toolCalls.length > 0 ? { toolCalls: parsed.toolCalls } : {}),
                model: preset.model,
                protocol: preset.protocol,
                ...(parsed.usage !== undefined ? { usage: parsed.usage } : {}),
                ...(parsed.finishReason !== undefined ? { finishReason: parsed.finishReason } : {}),
                durationMs,
                logId,
              };
            } catch (err: unknown) {
              let mappedError: unknown = err;
              if (request.signal?.aborted) {
                mappedError = createAbortError(request.signal);
              } else if (timedOut) {
                mappedError = createTimeoutError(activeTimeoutMs);
              } else if (!useTavernProxy && isDirectNetworkFailure(err)) {
                // AI-10: direct-send network/CORS failures get actionable
                // Chinese guidance instead of a raw `Failed to fetch`.
                const reason = err instanceof Error ? err.message : String(err ?? '');
                mappedError = new Error(directUnreachableHint(protocolRequest.url, reason));
              }
              lastError = mappedError;
              if (attempt >= maxRetries || !isRetryableError(mappedError, request.signal)) {
                throw mappedError;
              }
              const delayMs = this.computeBackoffMs(attempt);
              this.logger.warn(
                `AI request failed (attempt ${attempt + 1}/${maxRetries + 1}), retrying in ${delayMs}ms`,
              );
              await this.sleep(delayMs, request.signal);
            } finally {
              if (timeoutTimer !== undefined) {
                globalThis.clearTimeout(timeoutTimer);
              }
              request.signal?.removeEventListener('abort', onExternalAbort);
            }
          }
          throw lastError ?? new Error('AI request failed after retries.');
      };

      const result = bypassLimits
        ? await executeAttempts()
        : await this.concurrencyLimiter.run(presetKey, preset.maxConcurrency, executeAttempts, request.signal);

      return result;
    } catch (err: unknown) {
      const durationMs = Math.max(0, this.clock.now() - startTime);
      const aborted = isAbortError(err, request.signal);
      const rawMessage = err instanceof Error ? err.message : String(err);
      const sanitizedError = sanitizeProviderErrorText(rawMessage);
      this.callLogBuffer.finishEntry(logId, {
        status: aborted ? 'aborted' : 'error',
        durationMs,
        errorMessage: sanitizedError,
        ...(lastRawErrorText ? { rawResponse: lastRawErrorText } : {}),
        ...(lastChannel ? { channel: lastChannel } : {}),
      });
      emitFinish({
        logId,
        status: aborted ? 'aborted' : 'error',
        ...(lastHttpStatus !== undefined ? { httpStatus: lastHttpStatus } : {}),
        ...(lastRawErrorText ? { responseRawText: lastRawErrorText, rawResponse: lastRawErrorText } : {}),
        error: sanitizedError,
        durationMs,
      });
      throw err;
    }
  }

  async testConnection(
    preset: ApiPresetConfig,
    signal?: AbortSignal,
  ): Promise<{ ok: boolean; latencyMs: number; model: string; reply?: string; note?: string; error?: string }> {
    const startTime = this.clock.now();
    const controller = new AbortController();
    const timer = globalThis.setTimeout(() => controller.abort(), CONNECTION_TEST_TIMEOUT_MS);
    const onExternalAbort = (): void => controller.abort();
    if (signal?.aborted) {
      controller.abort();
    } else if (signal) {
      signal.addEventListener('abort', onExternalAbort, { once: true });
    }
    try {
      if (controller.signal.aborted) {
        return {
          ok: false,
          latencyMs: Math.max(0, this.clock.now() - startTime),
          model: preset.model,
          error: '连接测试已取消。',
        };
      }
      const maxTokens =
        Number.isFinite(preset.maxTokens) && preset.maxTokens > 0
          ? Math.min(preset.maxTokens, CONNECTION_TEST_MAX_TOKENS)
          : CONNECTION_TEST_MAX_TOKENS;
      const result = await this.complete({
        messages: [{ role: 'user', content: '这是一条连接测试，请只回复「连接成功」。' }],
        presetOverride: preset,
        maxTokens,
        stream: preset.stream,
        maxRetries: 0,
        isConnectionTest: true,
        signal: controller.signal,
      });
      const reply = result.content.trim();
      return {
        ok: true,
        latencyMs: Math.max(0, this.clock.now() - startTime),
        model: result.model,
        reply,
        ...(reply
          ? {}
          : { note: '已接通，但模型没有返回正文（思考可能占满了回复长度，或模型只返回了思考内容）。' }),
      };
    } catch (err: unknown) {
      const latencyMs = Math.max(0, this.clock.now() - startTime);
      if (signal?.aborted) {
        return {
          ok: false,
          latencyMs,
          model: preset.model,
          error: '连接测试已取消。',
        };
      }
      if (controller.signal.aborted) {
        return {
          ok: false,
          latencyMs,
          model: preset.model,
          error: `测试请求超时：${Math.round(CONNECTION_TEST_TIMEOUT_MS / 1000)} 秒内没有完成，请检查端点与网络。`,
        };
      }
      const rawMessage = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        latencyMs,
        model: preset.model,
        error: sanitizeProviderErrorText(rawMessage),
      };
    } finally {
      globalThis.clearTimeout(timer);
      signal?.removeEventListener('abort', onExternalAbort);
    }
  }

  fetchOpencodeGoUsage(
    endpointUrl: string,
    apiKey: string,
    signal?: AbortSignal,
  ): Promise<OpencodeGoUsage | null> {
    return fetchOpencodeGoUsageFn(endpointUrl, apiKey, {
      fetchFn: this.fetchFn,
      signal,
    });
  }

  getCallLogs(): readonly AiCallLogEntry[] {
    return this.callLogBuffer.getEntries();
  }

  clearCallLogs(): void {
    this.callLogBuffer.clear();
  }

  dispose(): void {
    this.disposed = true;
    this.rateLimiter.clear();
    this.concurrencyLimiter.clear();
  }

  private resolvePreset(request: AiCompletionRequest): ApiPresetConfig | null {
    if (request.presetOverride) {
      return request.presetOverride;
    }

    const explicitRef = (request.presetId ?? '').trim();

    // AI-03: the settings resolver throws the Chinese missing-preset error
    // for dangling explicit/feature references; propagate it untouched.
    const resolved = this.settings?.resolveApiPreset(request.role, request.presetId) ?? null;

    if (explicitRef) {
      // Defensive AI-03 guard for resolvers that silently fall back: an
      // explicitly requested preset that resolved to a DIFFERENT preset (or
      // none) must fail loudly instead of spending the wrong preset's key.
      if (!resolved || (resolved.id !== explicitRef && resolved.name !== explicitRef)) {
        throw createMissingApiPresetError(explicitRef);
      }
      return this.withLegacyNonPrefillSupport(resolved);
    }

    if (resolved) {
      return this.withLegacyNonPrefillSupport(resolved);
    }

    // AI-06: no saved preset resolved — fall back to the legacy current
    // `sections.apiConfig` mirror when it is valid (endpoint present).
    const profile = this.readActiveProfile();
    if (profile) {
      const legacy = resolveLegacyApiConfigPreset(profile);
      if (legacy) {
        return this.withLegacyNonPrefillSupport(legacy);
      }
    }
    return null;
  }

  private readActiveProfile(): ReturnType<ISettingsDomain['getActiveProfile']> | null {
    try {
      const settings = this.settings;
      if (!settings) return null;
      if (typeof settings.getActiveProfile === 'function') {
        return settings.getActiveProfile();
      }
      if (typeof settings.getSnapshot === 'function') {
        return settings.getSnapshot().profile;
      }
      return null;
    } catch {
      return null;
    }
  }

  /**
   * AI-06: when a preset does not set `nonPrefillSupport` explicitly, fall
   * back to the legacy global `sections.nonPrefillSupport` from the active
   * profile (defensive gateway-side mirror of the manager rule, for
   * settings implementations that do not apply it themselves).
   */
  private withLegacyNonPrefillSupport(preset: ApiPresetConfig): ApiPresetConfig {
    if (preset.nonPrefillSupport !== undefined) {
      return preset;
    }
    const profile = this.readActiveProfile();
    if (!profile) {
      return preset;
    }
    const globalValue = readLegacyGlobalNonPrefillSupport(profile);
    return globalValue === undefined ? preset : { ...preset, nonPrefillSupport: globalValue };
  }

  private computeBackoffMs(attempt: number): number {
    const raw = this.retryBaseDelayMs * Math.pow(2, attempt);
    return Math.min(this.retryMaxDelayMs, Math.max(0, raw));
  }

  private async parseJsonResponse(
    protocol: ApiPresetConfig['protocol'],
    response: Response,
    options?: { allowEmpty?: boolean },
  ) {
    const rawText = await response.text();
    let json: unknown;
    try {
      json = JSON.parse(rawText);
    } catch {
      throw new ProviderResponseError('API response was not valid JSON.', {
        status: response.status,
        retryable: false,
        providerMessage: sanitizeProviderErrorText(rawText),
      });
    }
    return parseProtocolJsonResponse(protocol, json, { allowEmpty: options?.allowEmpty, rawText });
  }
}
