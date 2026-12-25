/**
 * domain/ai/protocol-adapter.ts — Unified multi-protocol request builder,
 * JSON/SSE response parser, OpenCode Go session header helper, and sanitized
 * provider error type for OpenAI, Anthropic, and Gemini APIs.
 *
 * Pure functions and classes only. Zero global mutable state, zero legacy imports.
 */

import type {
  AiChatMessage,
  AiUsageMetadata,
  ApiPresetConfig,
  ApiProtocolFormat,
  ReasoningEffort,
} from '../contracts';
import { isOpencodeGoEndpoint } from './opencode-go-usage';

const ANTHROPIC_VERSION = '2023-06-01';
const GEMINI_API_VERSION = 'v1beta';
const MAX_ERROR_TEXT_LENGTH = 2048;

const GEMINI_SAFETY_CATEGORIES = [
  'HARM_CATEGORY_HARASSMENT',
  'HARM_CATEGORY_HATE_SPEECH',
  'HARM_CATEGORY_SEXUALLY_EXPLICIT',
  'HARM_CATEGORY_DANGEROUS_CONTENT',
  'HARM_CATEGORY_CIVIC_INTEGRITY',
] as const;

const THINKING_BUDGET_BY_EFFORT: Readonly<Record<string, number>> = {
  minimal: 1024,
  low: 2048,
  medium: 4096,
  high: 8192,
  xhigh: 16384,
  max: 24576,
  ultra: 32768,
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function stripTrailingSlashes(url: string): string {
  return url.trim().replace(/\/+$/, '');
}

function sanitizeHeaderValue(value: string): string {
  return value.replace(/[\r\n\0]+/g, '').trim();
}

function toNonNegativeInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && Number.isInteger(value) && value >= 0
    ? value
    : undefined;
}

function firstInt(...values: unknown[]): number | undefined {
  for (const val of values) {
    const parsed = toNonNegativeInt(val);
    if (parsed !== undefined) return parsed;
  }
  return undefined;
}

function textFromContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map(part => {
        if (typeof part === 'string') return part;
        if (isRecord(part) && typeof part.text === 'string') return part.text;
        return '';
      })
      .join('');
  }
  return content === undefined || content === null ? '' : String(content);
}

// ─── Error Sanitization & ProviderResponseError ─────────────────────────────

/**
 * Redacts credentials, tokens, cookies, API keys, and query-param secrets from
 * upstream error bodies before storing or displaying them.
 */
export function sanitizeProviderErrorText(
  raw: unknown,
  maxLength: number = MAX_ERROR_TEXT_LENGTH,
): string {
  let text = String(raw ?? '')
    .replace(/(Authorization\s*:\s*(?:Bearer|Basic)\s+)([^\s"',}\r\n]+)/gi, '$1***')
    .replace(/((?:proxy-)?authorization\s*:\s*)basic\s+[^\s"',}\r\n]+/gi, '$1***')
    .replace(/(Bearer\s+)(sk-[A-Za-z0-9-_]+)/g, '$1***')
    .replace(/\b(bearer|basic)\s+[a-z0-9._~+/=-]+/gi, '$1 ***')
    .replace(
      /("[A-Za-z0-9_-]*(?:api[_-]?key|apikey|authorization|token|password|passwd|secret|auth|bearer|accessToken|access_token|cookie)"[^\S\r\n]*:[^\S\r\n]*")((?:\\[^\r\n]|[^"\\\r\n])*)("?)/gi,
      '$1***$3',
    )
    .replace(
      /((?:"|')?(?:proxy-authorization|authorization|(?:x[-_])?api[-_]?key|set-cookie|cookie)(?:"|')?\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,}\]]+)/gi,
      '$1***',
    )
    .replace(
      /\b([A-Za-z0-9_]*(?:api[_-]?key|apikey|authorization|token|password|passwd|secret|auth|bearer|accessToken|access_token|cookie))\b([^\S\r\n]*[:=][^\S\r\n]*)("(?:\\[^\r\n]|[^"\\\r\n])*"?|'(?:\\[^\r\n]|[^'\\\r\n])*'?|(?!bearer\b|basic\b)[^\s"',;}\r\n]+)/gi,
      '$1$2***',
    )
    .replace(
      /([?&](?:api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|authorization|auth|token|secret|password|passwd|proxy[_-]?password|cookie|key)\s*=\s*)([^&#\s"',;}<>\\]+)/gi,
      '$1***',
    )
    .replace(/^(\s*(?:set-cookie|cookie)\s*:\s*).+$/gim, '$1***')
    .replace(/\bsk-[A-Za-z0-9_-]{16,}/g, 'sk-***')
    .replace(/\bAIza[A-Za-z0-9_-]{16,}/g, 'AIza***');

  if (maxLength > 0 && text.length > maxLength) {
    text = `${text.slice(0, Math.max(0, maxLength - 1))}…`;
  }
  return text;
}

export function isRetryableHttpStatus(status: number): boolean {
  return status === 408 || status === 429 || (status >= 500 && status <= 599);
}

export interface ProviderResponseErrorOptions {
  readonly status: number;
  readonly retryable?: boolean;
  readonly providerMessage?: string;
}

/**
 * Error representing an upstream AI provider HTTP or payload failure.
 * All messages are sanitized to guarantee API keys never leak.
 */
export class ProviderResponseError extends Error {
  readonly status: number;
  readonly retryable: boolean;
  readonly providerMessage: string;

  constructor(message: string, options: ProviderResponseErrorOptions) {
    const sanitizedMessage = sanitizeProviderErrorText(message);
    const sanitizedDetail = sanitizeProviderErrorText(
      options.providerMessage !== undefined ? options.providerMessage : message,
    );
    super(sanitizedMessage);
    this.name = 'ProviderResponseError';
    this.status = options.status;
    this.retryable = options.retryable ?? isRetryableHttpStatus(options.status);
    this.providerMessage = sanitizedDetail;
  }
}

function detectEmbeddedProviderError(payload: unknown, defaultStatus = 502): ProviderResponseError | null {
  if (!isRecord(payload)) return null;
  const nestedResponse = isRecord(payload.response) ? payload.response : undefined;
  const rawError = payload.error ?? nestedResponse?.error;
  const type = typeof payload.type === 'string' ? payload.type : '';
  const eventType = typeof payload.event_type === 'string' ? payload.event_type : '';
  const statusStr = typeof payload.status === 'string' ? payload.status : '';
  const failed =
    type === 'error' ||
    type === 'response.failed' ||
    eventType === 'error' ||
    statusStr === 'failed';

  if (!rawError && !failed) {
    return null;
  }

  let detail = 'Provider returned an error payload.';
  if (typeof rawError === 'string' && rawError.trim().length > 0) {
    detail = rawError.trim();
  } else if (isRecord(rawError)) {
    if (typeof rawError.message === 'string' && rawError.message.trim().length > 0) {
      detail = rawError.message.trim();
    } else {
      try {
        detail = JSON.stringify(rawError);
      } catch {
        detail = 'Provider returned an error object.';
      }
    }
  } else if (typeof payload.message === 'string' && payload.message.trim().length > 0) {
    detail = payload.message.trim();
  }

  return new ProviderResponseError(`API request failed: ${detail}`, {
    status: defaultStatus,
    retryable: false,
    providerMessage: detail,
  });
}

// ─── Pure Sync SHA-256 for Deterministic Session UUIDs ──────────────────────

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function rotr(value: number, bits: number): number {
  return (value >>> bits) | (value << (32 - bits));
}

function sha256BytesSync(input: Uint8Array): Uint8Array {
  const bitLength = input.length * 8;
  const paddedLength = (((input.length + 9) + 63) >> 6) << 6;
  const padded = new Uint8Array(paddedLength);
  padded.set(input);
  padded[input.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLength - 8, Math.floor(bitLength / 0x100000000), false);
  view.setUint32(paddedLength - 4, bitLength >>> 0, false);

  const state = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
    0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  const w = new Uint32Array(64);

  for (let offset = 0; offset < paddedLength; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i += 1) {
      const w15 = w[i - 15] ?? 0;
      const w2 = w[i - 2] ?? 0;
      const w16 = w[i - 16] ?? 0;
      const w7 = w[i - 7] ?? 0;
      const s0 = rotr(w15, 7) ^ rotr(w15, 18) ^ (w15 >>> 3);
      const s1 = rotr(w2, 17) ^ rotr(w2, 19) ^ (w2 >>> 10);
      w[i] = (w16 + s0 + w7 + s1) >>> 0;
    }

    let a = state[0] ?? 0;
    let b = state[1] ?? 0;
    let c = state[2] ?? 0;
    let d = state[3] ?? 0;
    let e = state[4] ?? 0;
    let f = state[5] ?? 0;
    let g = state[6] ?? 0;
    let h = state[7] ?? 0;

    for (let i = 0; i < 64; i += 1) {
      const bigSigma1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const choose = (e & f) ^ (~e & g);
      const temp1 = (h + bigSigma1 + choose + (SHA256_K[i] ?? 0) + (w[i] ?? 0)) >>> 0;
      const bigSigma0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const majority = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (bigSigma0 + majority) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    state[0] = ((state[0] ?? 0) + a) >>> 0;
    state[1] = ((state[1] ?? 0) + b) >>> 0;
    state[2] = ((state[2] ?? 0) + c) >>> 0;
    state[3] = ((state[3] ?? 0) + d) >>> 0;
    state[4] = ((state[4] ?? 0) + e) >>> 0;
    state[5] = ((state[5] ?? 0) + f) >>> 0;
    state[6] = ((state[6] ?? 0) + g) >>> 0;
    state[7] = ((state[7] ?? 0) + h) >>> 0;
  }

  const digest = new Uint8Array(32);
  const digestView = new DataView(digest.buffer);
  for (let i = 0; i < 8; i += 1) {
    digestView.setUint32(i * 4, state[i] ?? 0, false);
  }
  return digest;
}

function formatDeterministicUuid(seed: string): string {
  const digest = sha256BytesSync(new TextEncoder().encode(seed));
  const bytes = new Uint8Array(16);
  bytes.set(digest.subarray(0, 16));
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x50;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

// ─── OpenCode Go Session Header ─────────────────────────────────────────────

function normalizeNamespace(namespace: string | undefined): string {
  const raw = (namespace ?? '').trim().toLowerCase();
  return /^[a-z0-9][a-z0-9_-]{0,63}$/.test(raw) ? raw : '';
}

function normalizeModelForSession(model: string): string {
  const raw = model.trim().toLowerCase().replace(/^models\//, '');
  return raw.length <= 128 ? raw : '';
}

/**
 * Returns a copy of `existingHeaders` with a deterministic `x-opencode-session`
 * UUID attached ONLY when `endpoint` is an OpenCode Go endpoint and the caller
 * did not already supply one (case-insensitive check).
 */
export function buildOpencodeSessionHeader(
  endpoint: string,
  namespace: string | undefined,
  model: string,
  existingHeaders: Readonly<Record<string, string>>,
): Record<string, string> {
  const result: Record<string, string> = { ...existingHeaders };
  if (!isOpencodeGoEndpoint(endpoint)) {
    return result;
  }

  for (const key of Object.keys(result)) {
    if (key.toLowerCase() === 'x-opencode-session') {
      return result;
    }
  }

  const normalizedEndpoint = stripTrailingSlashes(endpoint).toLowerCase();
  const normalizedNamespace = normalizeNamespace(namespace);
  const normalizedModel = normalizeModelForSession(model);
  const sessionId = formatDeterministicUuid(
    `unbirthdb-opencode-session:v1\n${normalizedEndpoint}\n${normalizedNamespace}\n${normalizedModel}`,
  );
  result['x-opencode-session'] = sessionId;
  return result;
}

// ─── Request Building ───────────────────────────────────────────────────────

export interface ProtocolRequestOptions {
  readonly stream?: boolean;
  readonly temperature?: number;
  readonly maxTokens?: number;
  readonly topP?: number;
  readonly namespace?: string;
}

export interface ProtocolRequest {
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly body: Record<string, unknown>;
}

function splitLeadingSystemMessages(messages: readonly AiChatMessage[]): {
  system: string[];
  rest: AiChatMessage[];
} {
  const system: string[] = [];
  let index = 0;
  while (index < messages.length) {
    const msg = messages[index];
    if (!msg || msg.role !== 'system') break;
    if (msg.content.trim().length > 0) {
      system.push(msg.content);
    }
    index += 1;
  }
  return { system, rest: messages.slice(index) };
}

function mergeHeaders(
  defaults: Readonly<Record<string, string>>,
  custom: Readonly<Record<string, string>>,
): Record<string, string> {
  const byLower = new Map<string, [string, string]>();
  for (const [k, v] of Object.entries(defaults)) {
    const key = k.trim();
    if (!key) continue;
    byLower.set(key.toLowerCase(), [key, sanitizeHeaderValue(v)]);
  }
  for (const [k, v] of Object.entries(custom)) {
    const key = k.trim();
    if (!key) continue;
    byLower.delete(key.toLowerCase());
    byLower.set(key.toLowerCase(), [key, sanitizeHeaderValue(v)]);
  }
  const merged: Record<string, string> = {};
  for (const [key, value] of byLower.values()) {
    merged[key] = value;
  }
  return merged;
}

function resolveOpenAiUrl(endpoint: string): string {
  const base = stripTrailingSlashes(endpoint);
  if (/\/chat\/completions$/i.test(base)) {
    return base;
  }
  return `${base}/chat/completions`;
}

function resolveAnthropicUrl(endpoint: string): string {
  const base = stripTrailingSlashes(endpoint);
  if (/\/messages$/i.test(base)) {
    return base;
  }
  if (/\/v1(?:beta)?$/i.test(base)) {
    return `${base}/messages`;
  }
  return `${base}/v1/messages`;
}

function resolveGeminiUrl(endpoint: string, model: string, stream: boolean): string {
  const base = stripTrailingSlashes(endpoint);
  const rawModel = model.trim();
  const modelPath = rawModel.startsWith('models/') ? rawModel : `models/${rawModel}`;
  const action = stream ? 'streamGenerateContent?alt=sse' : 'generateContent';
  const suffix = `${modelPath}:${action}`;
  return /\/v1(?:beta)?$/i.test(base)
    ? `${base}/${suffix}`
    : `${base}/${GEMINI_API_VERSION}/${suffix}`;
}

function resolveReasoningEffort(effort: ReasoningEffort): ReasoningEffort {
  return effort;
}

function resolveThinkingBudget(effort: string, maxTokens: number): number {
  const raw = THINKING_BUDGET_BY_EFFORT[effort] ?? 4096;
  if (maxTokens > 1024 && raw >= maxTokens) {
    return Math.max(1024, maxTokens - 1);
  }
  return raw;
}

function parseGeminiMajorVersion(model: string): number | null {
  const match = model.toLowerCase().match(/gemini-(\d+)/);
  if (!match || !match[1]) return null;
  const parsed = Number(match[1]);
  return Number.isFinite(parsed) ? parsed : null;
}

function resolveGeminiThinkingLevel(effort: string, model: string): string {
  const name = model.toLowerCase();
  if (effort === 'xhigh' || effort === 'max' || effort === 'ultra') {
    return /gemini-4-(?:neon|hydrogen)(?:-|$)/.test(name) ? 'xhigh' : 'high';
  }
  if (/gemini-3-pro(?:-|$)/.test(name) && effort !== 'low') {
    return effort === 'minimal' ? 'low' : 'high';
  }
  if (effort === 'minimal' && /gemini-(?:4-|3\.8-)/.test(name)) {
    return 'low';
  }
  return effort;
}

function buildOpenAiRequest(
  preset: ApiPresetConfig,
  messages: readonly AiChatMessage[],
  options: ProtocolRequestOptions,
): ProtocolRequest {
  const stream = options.stream ?? preset.stream;
  const temperature = options.temperature ?? preset.temperature;
  const maxTokens = options.maxTokens ?? preset.maxTokens;
  const model = preset.model.replace(/^models\//, '');
  const apiKey = sanitizeHeaderValue(preset.apiKey);

  const body: Record<string, unknown> = {
    model,
    messages: messages.map(m => ({ role: m.role, content: m.content })),
    max_tokens: maxTokens,
    temperature,
    stream,
  };
  if (options.topP !== undefined) {
    body.top_p = options.topP;
  }
  if (stream) {
    body.stream_options = { include_usage: true };
  }

  const effort = resolveReasoningEffort(preset.reasoningEffort);
  if (effort === 'false') {
    body.reasoning_effort = isOpencodeGoEndpoint(preset.endpoint) ? 'none' : false;
  } else if (effort !== 'auto') {
    body.reasoning_effort = effort;
  }

  const defaultHeaders: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (apiKey) {
    defaultHeaders.Authorization = `Bearer ${apiKey}`;
  }

  const mergedHeaders = mergeHeaders(defaultHeaders, preset.customHeaders);
  const headers = buildOpencodeSessionHeader(
    preset.endpoint,
    options.namespace,
    preset.model,
    mergedHeaders,
  );

  return {
    url: resolveOpenAiUrl(preset.endpoint),
    headers,
    body,
  };
}

function buildAnthropicRequest(
  preset: ApiPresetConfig,
  messages: readonly AiChatMessage[],
  options: ProtocolRequestOptions,
): ProtocolRequest {
  const stream = options.stream ?? preset.stream;
  const temperature = options.temperature ?? preset.temperature;
  const maxTokens = options.maxTokens ?? preset.maxTokens;
  const model = preset.model.replace(/^models\//, '');
  const apiKey = sanitizeHeaderValue(preset.apiKey);

  const { system, rest } = splitLeadingSystemMessages(messages);
  const mergedMessages: Array<{ role: 'user' | 'assistant'; content: Array<{ type: 'text'; text: string }> }> = [];
  for (const message of rest) {
    if (message.content.length === 0) continue;
    const role: 'user' | 'assistant' = message.role === 'assistant' ? 'assistant' : 'user';
    const last = mergedMessages[mergedMessages.length - 1];
    if (last && last.role === role) {
      last.content.push({ type: 'text', text: message.content });
    } else {
      mergedMessages.push({
        role,
        content: [{ type: 'text', text: message.content }],
      });
    }
  }

  const body: Record<string, unknown> = {
    model,
    max_tokens: maxTokens,
    stream,
    messages: mergedMessages,
  };
  if (system.length > 0) {
    body.system = system.map(text => ({ type: 'text', text }));
  }

  const effort = resolveReasoningEffort(preset.reasoningEffort);
  let thinkingEnabled = false;
  if (effort === 'false') {
    body.thinking = { type: 'disabled' };
  } else if (effort !== 'auto') {
    thinkingEnabled = true;
    body.thinking = {
      type: 'enabled',
      budget_tokens: resolveThinkingBudget(effort, maxTokens),
    };
  }

  if (!thinkingEnabled && Number.isFinite(temperature) && temperature !== 1) {
    body.temperature = temperature;
  }

  const defaultHeaders: Record<string, string> = {
    'Content-Type': 'application/json',
    'anthropic-version': ANTHROPIC_VERSION,
  };
  if (apiKey) {
    defaultHeaders['x-api-key'] = apiKey;
  }

  const mergedHeaders = mergeHeaders(defaultHeaders, preset.customHeaders);
  const headers = buildOpencodeSessionHeader(
    preset.endpoint,
    options.namespace,
    preset.model,
    mergedHeaders,
  );

  return {
    url: resolveAnthropicUrl(preset.endpoint),
    headers,
    body,
  };
}

function buildGeminiRequest(
  preset: ApiPresetConfig,
  messages: readonly AiChatMessage[],
  options: ProtocolRequestOptions,
): ProtocolRequest {
  const stream = options.stream ?? preset.stream;
  const temperature = options.temperature ?? preset.temperature;
  const maxTokens = options.maxTokens ?? preset.maxTokens;
  const apiKey = sanitizeHeaderValue(preset.apiKey);

  const { system, rest } = splitLeadingSystemMessages(messages);
  const contents: Array<{ role: 'user' | 'model'; parts: Array<{ text: string }> }> = [];
  for (const message of rest) {
    const role: 'user' | 'model' = message.role === 'assistant' ? 'model' : 'user';
    const last = contents[contents.length - 1];
    if (last && last.role === role) {
      last.parts.push({ text: message.content });
    } else {
      contents.push({
        role,
        parts: [{ text: message.content }],
      });
    }
  }

  const generationConfig: Record<string, unknown> = {
    maxOutputTokens: maxTokens,
    temperature,
  };
  if (options.topP !== undefined) {
    generationConfig.topP = options.topP;
  }

  const effort = resolveReasoningEffort(preset.reasoningEffort);
  if (effort === 'false') {
    generationConfig.thinkingConfig = { thinkingBudget: 0 };
  } else if (effort !== 'auto') {
    const major = parseGeminiMajorVersion(preset.model);
    if (major !== null && major >= 3) {
      generationConfig.thinkingConfig = {
        thinkingLevel: resolveGeminiThinkingLevel(effort, preset.model),
      };
    } else {
      generationConfig.thinkingConfig = {
        thinkingBudget: resolveThinkingBudget(effort, maxTokens),
      };
    }
  }

  const body: Record<string, unknown> = {
    contents: contents.length > 0 ? contents : [{ role: 'user', parts: [{ text: '' }] }],
    generationConfig,
    safetySettings: GEMINI_SAFETY_CATEGORIES.map(category => ({
      category,
      threshold: 'OFF',
    })),
  };
  if (system.length > 0) {
    body.systemInstruction = { parts: [{ text: system.join('\n\n') }] };
  }

  const defaultHeaders: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (apiKey) {
    defaultHeaders['x-goog-api-key'] = apiKey;
  }

  const mergedHeaders = mergeHeaders(defaultHeaders, preset.customHeaders);
  const headers = buildOpencodeSessionHeader(
    preset.endpoint,
    options.namespace,
    preset.model,
    mergedHeaders,
  );

  return {
    url: resolveGeminiUrl(preset.endpoint, preset.model, stream),
    headers,
    body,
  };
}

/**
 * Builds the exact HTTP URL, headers, and JSON body for OpenAI/custom,
 * Anthropic, or Gemini endpoints.
 */
export function buildProtocolRequest(
  preset: ApiPresetConfig,
  messages: readonly AiChatMessage[],
  options: ProtocolRequestOptions = {},
): ProtocolRequest {
  switch (preset.protocol) {
    case 'anthropic':
      return buildAnthropicRequest(preset, messages, options);
    case 'gemini':
      return buildGeminiRequest(preset, messages, options);
    case 'openai':
    case 'custom':
      return buildOpenAiRequest(preset, messages, options);
  }
}

// ─── Usage & Response Parsing ───────────────────────────────────────────────

export interface ParsedProtocolResponse {
  readonly content: string;
  readonly reasoningContent?: string;
  readonly usage?: AiUsageMetadata;
  readonly finishReason?: string;
}

/**
 * Extracts normalized token usage metadata across OpenAI, Anthropic, and Gemini payloads.
 */
export function extractUsageMetadata(raw: unknown): AiUsageMetadata | undefined {
  if (!isRecord(raw)) return undefined;

  const promptDetails = isRecord(raw.prompt_tokens_details) ? raw.prompt_tokens_details : undefined;
  const inputDetails = isRecord(raw.input_tokens_details) ? raw.input_tokens_details : undefined;
  const completionDetails = isRecord(raw.completion_tokens_details) ? raw.completion_tokens_details : undefined;
  const outputDetails = isRecord(raw.output_tokens_details) ? raw.output_tokens_details : undefined;

  const promptTokens = firstInt(
    raw.prompt_tokens,
    raw.input_tokens,
    raw.promptTokenCount,
    raw.total_input_tokens,
  );
  const completionTokens = firstInt(
    raw.completion_tokens,
    raw.output_tokens,
    raw.candidatesTokenCount,
    raw.total_output_tokens,
  );
  const explicitTotal = firstInt(raw.total_tokens, raw.totalTokenCount);
  const totalTokens =
    explicitTotal !== undefined
      ? explicitTotal
      : promptTokens !== undefined && completionTokens !== undefined
        ? promptTokens + completionTokens
        : undefined;
  const reasoningTokens = firstInt(
    completionDetails?.reasoning_tokens,
    outputDetails?.reasoning_tokens,
    raw.thoughtsTokenCount,
  );
  const cachedPromptTokens = firstInt(
    promptDetails?.cached_tokens,
    inputDetails?.cached_tokens,
    raw.cache_read_input_tokens,
    raw.prompt_cache_hit_tokens,
    raw.cachedContentTokenCount,
  );

  if (
    promptTokens === undefined &&
    completionTokens === undefined &&
    totalTokens === undefined &&
    reasoningTokens === undefined &&
    cachedPromptTokens === undefined
  ) {
    return undefined;
  }

  return {
    ...(promptTokens !== undefined ? { promptTokens } : {}),
    ...(completionTokens !== undefined ? { completionTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
    ...(cachedPromptTokens !== undefined ? { cachedPromptTokens } : {}),
  };
}

function mergeUsage(
  base: AiUsageMetadata | undefined,
  next: AiUsageMetadata | undefined,
): AiUsageMetadata | undefined {
  if (!base) return next;
  if (!next) return base;
  const promptTokens = next.promptTokens ?? base.promptTokens;
  const completionTokens = next.completionTokens ?? base.completionTokens;
  const reasoningTokens = next.reasoningTokens ?? base.reasoningTokens;
  const cachedPromptTokens = next.cachedPromptTokens ?? base.cachedPromptTokens;
  const countsChanged =
    promptTokens !== base.promptTokens || completionTokens !== base.completionTokens;
  const totalTokens =
    next.totalTokens !== undefined
      ? next.totalTokens
      : countsChanged && promptTokens !== undefined && completionTokens !== undefined
        ? promptTokens + completionTokens
        : base.totalTokens ??
          (promptTokens !== undefined && completionTokens !== undefined
            ? promptTokens + completionTokens
            : undefined);

  return {
    ...(promptTokens !== undefined ? { promptTokens } : {}),
    ...(completionTokens !== undefined ? { completionTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
    ...(cachedPromptTokens !== undefined ? { cachedPromptTokens } : {}),
  };
}

/**
 * Parses a non-streaming JSON response from OpenAI/custom, Anthropic, or Gemini.
 * Throws `ProviderResponseError` if the payload encodes an upstream error.
 */
export function parseProtocolJsonResponse(
  protocol: ApiProtocolFormat,
  json: unknown,
): ParsedProtocolResponse {
  const embeddedError = detectEmbeddedProviderError(json);
  if (embeddedError) {
    throw embeddedError;
  }
  if (!isRecord(json)) {
    return { content: '' };
  }

  if (protocol === 'anthropic') {
    let content = '';
    let reasoningContent = '';
    if (Array.isArray(json.content)) {
      for (const block of json.content) {
        if (!isRecord(block)) continue;
        if (block.type === 'text' && typeof block.text === 'string') {
          content += block.text;
        } else if (block.type === 'thinking' && typeof block.thinking === 'string') {
          reasoningContent += block.thinking;
        }
      }
    }
    const usage = extractUsageMetadata(json.usage);
    const finishReason = typeof json.stop_reason === 'string' ? json.stop_reason : undefined;
    return {
      content,
      ...(reasoningContent ? { reasoningContent } : {}),
      ...(usage ? { usage } : {}),
      ...(finishReason ? { finishReason } : {}),
    };
  }

  if (protocol === 'gemini') {
    let content = '';
    let reasoningContent = '';
    const candidates = Array.isArray(json.candidates) ? json.candidates : [];
    const firstCandidate = isRecord(candidates[0]) ? candidates[0] : undefined;
    const candidateContent = isRecord(firstCandidate?.content) ? firstCandidate.content : undefined;
    const parts = Array.isArray(candidateContent?.parts) ? candidateContent.parts : [];
    for (const part of parts) {
      if (!isRecord(part) || typeof part.text !== 'string') continue;
      if (part.thought === true) {
        reasoningContent += part.text;
      } else {
        content += part.text;
      }
    }
    const usage = extractUsageMetadata(json.usageMetadata);
    const finishReason =
      typeof firstCandidate?.finishReason === 'string' ? firstCandidate.finishReason : undefined;
    return {
      content,
      ...(reasoningContent ? { reasoningContent } : {}),
      ...(usage ? { usage } : {}),
      ...(finishReason ? { finishReason } : {}),
    };
  }

  // OpenAI / custom
  const choices = Array.isArray(json.choices) ? json.choices : [];
  const firstChoice = isRecord(choices[0]) ? choices[0] : undefined;
  const message = isRecord(firstChoice?.message) ? firstChoice.message : undefined;
  const content = message ? textFromContent(message.content) : '';
  const reasoningContent =
    typeof message?.reasoning_content === 'string'
      ? message.reasoning_content
      : typeof message?.reasoning === 'string'
        ? message.reasoning
        : '';
  const usage = extractUsageMetadata(json.usage);
  const finishReason =
    typeof firstChoice?.finish_reason === 'string' ? firstChoice.finish_reason : undefined;

  return {
    content,
    ...(reasoningContent ? { reasoningContent } : {}),
    ...(usage ? { usage } : {}),
    ...(finishReason ? { finishReason } : {}),
  };
}

/**
 * Parses an SSE streaming `Response` across OpenAI/custom, Anthropic, and Gemini.
 * Calls `onToken` for each decoded text delta chunk as it arrives.
 */
export async function parseProtocolSseStream(
  protocol: ApiProtocolFormat,
  response: Response,
  onToken?: (chunk: string) => void,
): Promise<ParsedProtocolResponse> {
  if (!response.body) {
    return { content: '' };
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8');

  let buffer = '';
  let content = '';
  let reasoningContent = '';
  let usage: AiUsageMetadata | undefined;
  let finishReason: string | undefined;
  let stopped = false;

  const processEventData = (dataPayload: string): void => {
    const trimmed = dataPayload.trim();
    if (!trimmed || trimmed === '[DONE]') {
      if (trimmed === '[DONE]') {
        stopped = true;
      }
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return;
    }

    const embeddedError = detectEmbeddedProviderError(parsed);
    if (embeddedError) {
      throw embeddedError;
    }
    if (!isRecord(parsed)) {
      return;
    }

    if (protocol === 'anthropic') {
      const eventType = typeof parsed.type === 'string' ? parsed.type : '';
      if (eventType === 'message_start') {
        const message = isRecord(parsed.message) ? parsed.message : undefined;
        usage = mergeUsage(usage, extractUsageMetadata(message?.usage));
      } else if (eventType === 'content_block_delta') {
        const delta = isRecord(parsed.delta) ? parsed.delta : undefined;
        if (delta?.type === 'text_delta' && typeof delta.text === 'string' && delta.text.length > 0) {
          content += delta.text;
          onToken?.(delta.text);
        } else if (
          delta?.type === 'thinking_delta' &&
          typeof delta.thinking === 'string' &&
          delta.thinking.length > 0
        ) {
          reasoningContent += delta.thinking;
        }
      } else if (eventType === 'message_delta') {
        const delta = isRecord(parsed.delta) ? parsed.delta : undefined;
        if (typeof delta?.stop_reason === 'string') {
          finishReason = delta.stop_reason;
        }
        usage = mergeUsage(usage, extractUsageMetadata(parsed.usage));
      } else if (eventType === 'message_stop') {
        stopped = true;
      }
      return;
    }

    if (protocol === 'gemini') {
      const candidates = Array.isArray(parsed.candidates) ? parsed.candidates : [];
      const firstCandidate = isRecord(candidates[0]) ? candidates[0] : undefined;
      const candidateContent = isRecord(firstCandidate?.content) ? firstCandidate.content : undefined;
      const parts = Array.isArray(candidateContent?.parts) ? candidateContent.parts : [];
      for (const part of parts) {
        if (!isRecord(part) || typeof part.text !== 'string' || part.text.length === 0) continue;
        if (part.thought === true) {
          reasoningContent += part.text;
        } else {
          content += part.text;
          onToken?.(part.text);
        }
      }
      if (typeof firstCandidate?.finishReason === 'string') {
        finishReason = firstCandidate.finishReason;
      }
      usage = mergeUsage(usage, extractUsageMetadata(parsed.usageMetadata));
      return;
    }

    // OpenAI / custom
    const choices = Array.isArray(parsed.choices) ? parsed.choices : [];
    const firstChoice = isRecord(choices[0]) ? choices[0] : undefined;
    const delta = isRecord(firstChoice?.delta) ? firstChoice.delta : undefined;
    if (typeof delta?.content === 'string' && delta.content.length > 0) {
      content += delta.content;
      onToken?.(delta.content);
    }
    if (typeof delta?.reasoning_content === 'string' && delta.reasoning_content.length > 0) {
      reasoningContent += delta.reasoning_content;
    } else if (typeof delta?.reasoning === 'string' && delta.reasoning.length > 0) {
      reasoningContent += delta.reasoning;
    }
    if (typeof firstChoice?.finish_reason === 'string') {
      finishReason = firstChoice.finish_reason;
    }
    usage = mergeUsage(usage, extractUsageMetadata(parsed.usage));
  };

  const processBuffer = (flush: boolean): void => {
    const lines = buffer.split(/\r?\n/);
    if (!flush) {
      buffer = lines.pop() ?? '';
    } else {
      buffer = '';
    }
    for (const line of lines) {
      if (stopped) break;
      if (!line.startsWith('data:')) continue;
      processEventData(line.slice(5));
    }
  };

  try {
    while (!stopped) {
      const { value, done } = await reader.read();
      if (done) {
        buffer += decoder.decode();
        processBuffer(true);
        break;
      }
      buffer += decoder.decode(value, { stream: true });
      processBuffer(false);
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      // Stream already closed or aborted.
    }
    try {
      reader.releaseLock();
    } catch {
      // Lock already released.
    }
  }

  return {
    content,
    ...(reasoningContent ? { reasoningContent } : {}),
    ...(usage ? { usage } : {}),
    ...(finishReason ? { finishReason } : {}),
  };
}
