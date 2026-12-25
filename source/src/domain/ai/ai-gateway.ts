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
  ProviderResponseError,
  buildProtocolRequest,
  buildTavernProxyRequest,
  parseProtocolJsonResponse,
  parseProtocolSseStream,
  resolveCustomApiFormat,
  sanitizeProviderErrorText,
} from './protocol-adapter';
import { applyExtraPrompts } from './scope-guard';
import { trimMessagesToContextLimit } from './token-trimmer';

const DEFAULT_MAX_RETRIES = 2;
const DEFAULT_RETRY_BASE_DELAY_MS = 250;
const DEFAULT_RETRY_MAX_DELAY_MS = 4_000;
const CONNECTION_TEST_TIMEOUT_MS = 60_000;
const CONNECTION_TEST_MAX_TOKENS = 1024;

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
  readonly requestMessages: readonly { readonly role: string; readonly content: string }[];
  readonly requestBody?: unknown;
}

export interface AiCallLogFinishEvent {
  readonly logId: string;
  readonly status: 'success' | 'error' | 'aborted';
  readonly httpStatus?: number;
  readonly responseRawText?: string;
  readonly reasoningText?: string;
  readonly usage?: {
    readonly promptTokens?: number;
    readonly completionTokens?: number;
    readonly cachedTokens?: number;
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
  readonly onCallLogStart?: (event: AiCallLogStartEvent) => void;
  readonly onCallLogFinish?: (event: AiCallLogFinishEvent) => void;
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
  private readonly rateLimiter: PresetRateLimiter;
  private readonly concurrencyLimiter: PresetConcurrencyLimiter;
  private readonly callLogBuffer: ApiCallLogBuffer;
  private readonly onCallLogStart: ((event: AiCallLogStartEvent) => void) | undefined;
  private readonly onCallLogFinish: ((event: AiCallLogFinishEvent) => void) | undefined;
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
      throw new Error('No API preset available for AI completion request.');
    }
    if (!preset.endpoint.trim()) {
      throw new Error(`API preset "${preset.name}" is missing an endpoint URL.`);
    }

    const withPrompts = applyExtraPrompts(
      request.messages,
      preset.extraPrompts,
      request.namespace,
      request.isConnectionTest,
    );

    const maxTokens = request.maxTokens ?? preset.maxTokens;
    const temperature = request.temperature ?? preset.temperature;
    const stream = request.stream ?? preset.stream;

    const preparedMessages =
      preset.contextLimitTokens > 0
        ? trimMessagesToContextLimit(withPrompts, preset.contextLimitTokens, maxTokens)
        : withPrompts;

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
          requestMessages: preparedMessages.map(m => ({ role: m.role, content: m.content })),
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
      const result = await this.concurrencyLimiter.run(
        presetKey,
        preset.maxConcurrency,
        async () => {
          let lastError: unknown;
          for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
            if (request.signal?.aborted) {
              throw createAbortError(request.signal);
            }

            const effectiveRpm = preset.publicServiceMode
              ? (preset.rateLimitRpm > 0 ? Math.min(preset.rateLimitRpm, 3) : 3)
              : preset.rateLimitRpm;

            await this.rateLimiter.acquire(presetKey, effectiveRpm, request.signal);

            const useTavernProxy =
              this.getHostRequestHeaders !== undefined && preset.sendChannel !== 'direct';

            const protocolRequest = useTavernProxy
              ? buildTavernProxyRequest(preset, preparedMessages, {
                  stream,
                  temperature,
                  maxTokens,
                  namespace: request.namespace,
                  expectJson: request.expectJson,
                  hostRequestHeaders: this.getHostRequestHeaders?.() ?? {},
                })
              : buildProtocolRequest(preset, preparedMessages, {
                  stream,
                  temperature,
                  maxTokens,
                  namespace: request.namespace,
                  expectJson: request.expectJson,
                });

            emitStart(
              useTavernProxy ? 'tavern' : 'direct',
              protocolRequest.url,
              protocolRequest.headers,
              protocolRequest.body,
            );

            try {
              const response = await this.fetchFn(
                protocolRequest.url,
                useTavernProxy
                  ? {
                      method: 'POST',
                      redirect: 'error',
                      headers: protocolRequest.headers,
                      body: JSON.stringify(protocolRequest.body),
                      signal: request.signal,
                    }
                  : {
                      method: 'POST',
                      redirect: 'error',
                      credentials: 'omit',
                      headers: protocolRequest.headers,
                      body: JSON.stringify(protocolRequest.body),
                      signal: request.signal,
                    },
              );

              lastHttpStatus = response.status;

              if (!response.ok) {
                const rawErrorBody = await response.text().catch((): string => '');
                const sanitized = sanitizeProviderErrorText(rawErrorBody);
                throw new ProviderResponseError(
                  `API request failed (${response.status}): ${sanitized}`,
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

              const parsed = stream
                ? await parseProtocolSseStream(responseProtocol, response, request.onToken, streamFormat)
                : await this.parseJsonResponse(responseProtocol, response);

              const durationMs = Math.max(0, this.clock.now() - startTime);
              this.callLogBuffer.finishEntry(logId, {
                status: 'success',
                durationMs,
                usage: parsed.usage,
                responseChars: parsed.content.length,
              });
              emitFinish({
                logId,
                status: 'success',
                httpStatus: lastHttpStatus,
                responseRawText: parsed.content,
                ...(parsed.reasoningContent !== undefined ? { reasoningText: parsed.reasoningContent } : {}),
                ...(parsed.usage !== undefined
                  ? {
                      usage: {
                        ...(parsed.usage.promptTokens !== undefined ? { promptTokens: parsed.usage.promptTokens } : {}),
                        ...(parsed.usage.completionTokens !== undefined ? { completionTokens: parsed.usage.completionTokens } : {}),
                        ...(parsed.usage.cachedPromptTokens !== undefined ? { cachedTokens: parsed.usage.cachedPromptTokens } : {}),
                      },
                    }
                  : {}),
                durationMs,
              });

              return {
                content: parsed.content,
                ...(parsed.reasoningContent !== undefined ? { reasoningContent: parsed.reasoningContent } : {}),
                model: preset.model,
                protocol: preset.protocol,
                ...(parsed.usage !== undefined ? { usage: parsed.usage } : {}),
                ...(parsed.finishReason !== undefined ? { finishReason: parsed.finishReason } : {}),
                durationMs,
                logId,
              };
            } catch (err: unknown) {
              lastError = err;
              if (attempt >= maxRetries || !isRetryableError(err, request.signal)) {
                throw err;
              }
              const delayMs = this.computeBackoffMs(attempt);
              this.logger.warn(
                `AI request failed (attempt ${attempt + 1}/${maxRetries + 1}), retrying in ${delayMs}ms`,
              );
              await this.sleep(delayMs, request.signal);
            }
          }
          throw lastError ?? new Error('AI request failed after retries.');
        },
        request.signal,
      );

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
      });
      emitFinish({
        logId,
        status: aborted ? 'aborted' : 'error',
        ...(lastHttpStatus !== undefined ? { httpStatus: lastHttpStatus } : {}),
        error: sanitizedError,
        durationMs,
      });
      throw err;
    }
  }

  async testConnection(
    preset: ApiPresetConfig,
    signal?: AbortSignal,
  ): Promise<{ ok: boolean; latencyMs: number; model: string; reply?: string; error?: string }> {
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
      return {
        ok: true,
        latencyMs: Math.max(0, this.clock.now() - startTime),
        model: result.model,
        reply: result.content.trim(),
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
    return this.settings?.resolveApiPreset(request.role, request.presetId) ?? null;
  }

  private computeBackoffMs(attempt: number): number {
    const raw = this.retryBaseDelayMs * Math.pow(2, attempt);
    return Math.min(this.retryMaxDelayMs, Math.max(0, raw));
  }

  private async parseJsonResponse(
    protocol: ApiPresetConfig['protocol'],
    response: Response,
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
    return parseProtocolJsonResponse(protocol, json);
  }
}
