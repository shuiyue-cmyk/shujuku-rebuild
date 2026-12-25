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
  parseProtocolJsonResponse,
  parseProtocolSseStream,
  sanitizeProviderErrorText,
} from './protocol-adapter';
import { applyExtraPrompts } from './scope-guard';
import { trimMessagesToContextLimit } from './token-trimmer';

const DEFAULT_MAX_RETRIES = 2;
const DEFAULT_RETRY_BASE_DELAY_MS = 250;
const DEFAULT_RETRY_MAX_DELAY_MS = 4_000;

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

export interface AiGatewayOptions {
  readonly settings?: ISettingsDomain;
  readonly fetchFn?: typeof fetch;
  readonly clock?: Clock;
  readonly sleep?: SleepFn;
  readonly logger?: Logger;
  readonly maxLogEntries?: number;
  readonly rateLimitWindowMs?: number;
  readonly retryBaseDelayMs?: number;
  readonly retryMaxDelayMs?: number;
  readonly defaultMaxRetries?: number;
}

export class AiGatewayService implements IAiGateway {
  private readonly settings: ISettingsDomain | undefined;
  private readonly fetchFn: typeof fetch;
  private readonly clock: Clock;
  private readonly sleep: SleepFn;
  private readonly logger: Logger;
  private readonly retryBaseDelayMs: number;
  private readonly retryMaxDelayMs: number;
  private readonly defaultMaxRetries: number;
  private readonly rateLimiter: PresetRateLimiter;
  private readonly concurrencyLimiter: PresetConcurrencyLimiter;
  private readonly callLogBuffer: ApiCallLogBuffer;
  private disposed = false;

  constructor(options: AiGatewayOptions = {}) {
    this.settings = options.settings;
    this.fetchFn = options.fetchFn ?? ((input: RequestInfo | URL, init?: RequestInit) => globalThis.fetch(input, init));
    this.clock = options.clock ?? SYSTEM_CLOCK;
    this.sleep = options.sleep ?? defaultSleep;
    this.logger = options.logger ?? NOOP_LOGGER;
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

            await this.rateLimiter.acquire(presetKey, preset.rateLimitRpm, request.signal);

            const protocolRequest = buildProtocolRequest(preset, preparedMessages, {
              stream,
              temperature,
              maxTokens,
              namespace: request.namespace,
            });

            try {
              const response = await this.fetchFn(protocolRequest.url, {
                method: 'POST',
                redirect: 'error',
                credentials: 'omit',
                headers: protocolRequest.headers,
                body: JSON.stringify(protocolRequest.body),
                signal: request.signal,
              });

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

              const parsed = stream
                ? await parseProtocolSseStream(preset.protocol, response, request.onToken)
                : await this.parseJsonResponse(preset.protocol, response);

              const durationMs = Math.max(0, this.clock.now() - startTime);
              this.callLogBuffer.finishEntry(logId, {
                status: 'success',
                durationMs,
                usage: parsed.usage,
                responseChars: parsed.content.length,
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
      this.callLogBuffer.finishEntry(logId, {
        status: aborted ? 'aborted' : 'error',
        durationMs,
        errorMessage: sanitizeProviderErrorText(rawMessage),
      });
      throw err;
    }
  }

  async testConnection(
    preset: ApiPresetConfig,
    signal?: AbortSignal,
  ): Promise<{ ok: boolean; latencyMs: number; model: string; error?: string }> {
    const startTime = this.clock.now();
    try {
      const result = await this.complete({
        messages: [{ role: 'user', content: 'Hi' }],
        presetOverride: preset,
        maxTokens: 16,
        stream: false,
        maxRetries: 0,
        isConnectionTest: true,
        signal,
      });
      return {
        ok: true,
        latencyMs: Math.max(0, this.clock.now() - startTime),
        model: result.model,
      };
    } catch (err: unknown) {
      const rawMessage = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        latencyMs: Math.max(0, this.clock.now() - startTime),
        model: preset.model,
        error: sanitizeProviderErrorText(rawMessage),
      };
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
