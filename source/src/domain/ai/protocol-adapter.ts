/**
 * domain/ai/protocol-adapter.ts — Unified multi-protocol request builder,
 * JSON/SSE response parser, OpenCode Go session header helper, and sanitized
 * provider error type for OpenAI, Anthropic, and Gemini APIs.
 *
 * Pure functions and classes only. Zero global mutable state, zero legacy imports.
 */

import { parse as parseYaml } from 'yaml';
import type {
  AiChatMessage,
  AiUsageMetadata,
  ApiPresetConfig,
  ApiProtocolFormat,
  ReasoningEffort,
} from '../contracts';
import { isOpencodeGoEndpoint } from './opencode-go-usage';

const TAVERN_GENERATE_URL = '/api/backends/chat-completions/generate';
const ANTHROPIC_VERSION = '2023-06-01';
const GEMINI_API_VERSION = 'v1beta';
const MAX_ERROR_TEXT_LENGTH = 2048;

const CUSTOM_API_FORMAT_WHITELIST: ReadonlySet<string> = new Set([
  'openai_compat',
  'openai_responses',
  'claude_messages',
  'gemini_interactions',
  'gemini_generate_content',
]);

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
  const maskScheme = (val: string): string => {
    const schemeMatch = /^(bearer|basic)[^\S\r\n]+\S/i.exec(val.trim());
    if (schemeMatch && schemeMatch[1]) {
      return `${schemeMatch[1].toLowerCase() === 'basic' ? 'Basic' : 'Bearer'} ***`;
    }
    return '***';
  };
  let text = String(raw ?? '')
    .replace(
      /\b([a-z][a-z0-9+.-]*:\/\/)([^:@/\s"'<>\\]+)(:[^@/\s"'<>\\]+)?@/gi,
      (_m, scheme: string, _user: string, pass?: string) => (pass ? `${scheme}***:***@` : `${scheme}***@`),
    )
    .replace(
      /(^|[\r\n,;\s"'{])((?:proxy-)?authorization[^\S\r\n]*:[^\S\r\n]*)(bearer|basic)[^\S\r\n]+([^\s"',;}\r\n\\]+)/gi,
      (_m, lead: string, prefix: string, scheme: string) =>
        `${lead}${prefix}${scheme.toLowerCase() === 'basic' ? 'Basic' : 'Bearer'} ***`,
    )
    .replace(
      /^([^\S\r\n]*(?:proxy-authorization|authorization|x-api-key|x-goog-api-key|api-key|x-csrf-token|csrf-token|x-opencode-session|x-auth-token|x-access-token|cookie|set-cookie|[\w-]*(?:api[-_]?key|apikey|token|secret|password|passwd|authorization|cookie))[^\S\r\n]*:[^\S\r\n]*)(.+)$/gim,
      (_m, prefix: string, val: string) => `${prefix}${maskScheme(val)}`,
    )
    .replace(
      /(^|[\r\n,;{\s"']|\\[nr])((?:proxy-authorization|authorization|x-api-key|x-goog-api-key|api-key|x-csrf-token|csrf-token|x-opencode-session|x-auth-token|x-access-token|cookie|set-cookie|[\w-]*(?:api[-_]?key|apikey|token|secret|password|passwd|authorization|cookie))[^\S\r\n]*:[^\S\r\n]*)((?:bearer|basic)[^\S\r\n]+[^\s"',;}\r\n\\]+|[^\s"',;}\r\n\\]+)/gi,
      (_m, lead: string, prefix: string, val: string) => `${lead}${prefix}${maskScheme(val)}`,
    )
    .replace(/\b(bearer)[^\S\r\n]+([^\s"',;}\r\n\\]+)/gi, '$1 ***')
    .replace(/\b(basic)[^\S\r\n]+[a-z0-9._~+/=-]{12,}/gi, '$1 ***')
    .replace(
      /("(?:[A-Za-z0-9_-]*(?:api[_-]?key|apikey|authorization|token|password|passwd|secret|bearer|access[_-]?token|refresh[_-]?token|cookie|set-cookie)|key|auth|x-api-key|x-goog-api-key|x-csrf-token|csrf-token|x-opencode-session|x-auth-token|x-access-token)"[^\S\r\n]*:[^\S\r\n]*")((?:\\[^\r\n]|[^"\\\r\n])*)("?)/gi,
      (_m, prefix: string, val: string, quote: string) =>
        val.trim() ? `${prefix}${maskScheme(val)}${quote}` : `${prefix}${val}${quote}`,
    )
    .replace(
      /((?:"|')?(?:proxy-authorization|authorization|(?:x-(?:goog-)?)?api[-_]?key|x-csrf-token|csrf-token|x-opencode-session|x-auth-token|x-access-token|set-cookie|cookie)(?:"|')?[^\S\r\n]*[:=][^\S\r\n]*)(?!bearer\b|basic\b)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,}\\]+)/gi,
      '$1***',
    )
    .replace(
      /\b([A-Za-z0-9_-]*(?:api[_-]?key|apikey|authorization|token|password|passwd|secret|bearer|access[_-]?token|refresh[_-]?token|cookie)|key|auth)\b([^\S\r\n]*[:=][^\S\r\n]*)("(?:\\[^\r\n]|[^"\\\r\n])*"?|'(?:\\[^\r\n]|[^'\\\r\n])*'?|(?!bearer\b|basic\b)[^\s"',;}\r\n\\]+)/gi,
      (match, key: string, sep: string, val: string) =>
        val === '""' || val === "''" ? match : `${key}${sep}***`,
    )
    .replace(
      /([?&](?:api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|authorization|auth|token|secret|password|passwd|proxy[_-]?password|cookie|key)[^\S\r\n]*=[^\S\r\n]*)([^&#\s"',;}<>\\]+)/gi,
      '$1***',
    )
    .replace(/\bsk-ant-[A-Za-z0-9_-]{8,}/g, 'sk-ant-***')
    .replace(/\bsk-or-[A-Za-z0-9_-]{8,}/g, 'sk-or-***')
    .replace(/\bsk-proj-[A-Za-z0-9_-]{8,}/g, 'sk-proj-***')
    .replace(/\bsk-[A-Za-z0-9_-]{8,}/g, 'sk-***')
    .replace(/\bAIza[A-Za-z0-9_-]{8,}/g, 'AIza***')
    .replace(/\bgsk_[A-Za-z0-9_-]{8,}/g, 'gsk_***')
    .replace(/\bnvapi-[A-Za-z0-9_-]{8,}/g, 'nvapi-***')
    .replace(/\bghp_[A-Za-z0-9_-]{8,}/g, 'ghp_***')
    .replace(/\bxai-[A-Za-z0-9_-]{8,}/g, 'xai-***')
    .replace(/\bcsk-[A-Za-z0-9_-]{8,}/g, 'csk-***');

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

export function detectEmbeddedProviderError(payload: unknown, defaultStatus = 502): ProviderResponseError | null {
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

// ─── Managed Client Spoofing Headers (mirrored from client-header-presets.ts) ─

/**
 * Header names (lowercase) managed by client spoofing presets and stripped
 * when `publicServiceMode === true`.
 */
const MANAGED_CLIENT_HEADER_KEYS: ReadonlySet<string> = new Set([
  'user-agent',
  'x-app',
  'http-referer',
  'x-title',
  'x-openrouter-title',
  'originator',
  'app-code',
  'anthropic-beta',
  'session_id',
  'version',
]);

const MANAGED_CLIENT_HEADER_PREFIXES: readonly string[] = [
  'x-stainless-',
  'x-client-',
];

function isManagedClientHeader(headerName: string): boolean {
  const lower = headerName.trim().toLowerCase();
  if (!lower) return false;
  if (MANAGED_CLIENT_HEADER_KEYS.has(lower)) return true;
  return MANAGED_CLIENT_HEADER_PREFIXES.some(prefix => lower.startsWith(prefix));
}

/**
 * Returns a copy of `headers` with all managed client-spoofing headers removed
 * (case-insensitive). Used when `preset.publicServiceMode === true`.
 */
export function stripManagedClientHeaders(
  headers: Readonly<Record<string, string>>,
): Record<string, string> {
  const cleaned: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (isManagedClientHeader(key)) continue;
    cleaned[key] = value;
  }
  return cleaned;
}

// ─── Unique Session Header ──────────────────────────────────────────────────

export const DEFAULT_UNIQUE_SESSION_HEADER_NAME = 'x-unbirthdb-session';

const RESERVED_UNIQUE_SESSION_HEADER_NAMES: ReadonlySet<string> = new Set([
  'authorization',
  'proxy-authorization',
  'host',
  'content-type',
  'content-length',
  'cookie',
  'set-cookie',
  'x-api-key',
  'x-goog-api-key',
  'x-csrf-token',
  'csrf-token',
  'anthropic-version',
  'anthropic-dangerous-direct-browser-access',
]);

function resolveUniqueSessionHeaderName(value: unknown): string {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  if (!trimmed) return DEFAULT_UNIQUE_SESSION_HEADER_NAME;
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(trimmed)) return DEFAULT_UNIQUE_SESSION_HEADER_NAME;
  if (RESERVED_UNIQUE_SESSION_HEADER_NAMES.has(trimmed.toLowerCase())) {
    return DEFAULT_UNIQUE_SESSION_HEADER_NAME;
  }
  return trimmed;
}

function resolveUniqueSessionFeatureKey(namespace: string | undefined): string {
  const raw = (namespace ?? '').trim().toLowerCase();
  if (raw.startsWith('cont-')) return 'continuation';
  return normalizeNamespace(raw) || 'default';
}

/**
 * Returns a copy of `existingHeaders` with a deterministic session UUID header
 * attached when `preset.uniqueSessionHeaderEnabled === true` and the caller
 * did not already supply the same header (case-insensitive).
 */
export function buildUniqueSessionHeader(
  preset: Pick<ApiPresetConfig, 'endpoint' | 'model' | 'uniqueSessionHeaderEnabled' | 'uniqueSessionHeaderName'>,
  namespace: string | undefined,
  model: string,
  existingHeaders: Readonly<Record<string, string>>,
  sessionScope?: string,
): Record<string, string> {
  const result: Record<string, string> = { ...existingHeaders };
  if (preset.uniqueSessionHeaderEnabled !== true) {
    return result;
  }

  const headerName = resolveUniqueSessionHeaderName(preset.uniqueSessionHeaderName);
  const targetLower = headerName.toLowerCase();
  for (const key of Object.keys(result)) {
    if (key.toLowerCase() === targetLower) {
      return result;
    }
  }

  const scope =
    (sessionScope ?? '').trim() ||
    stripTrailingSlashes(preset.endpoint).toLowerCase() ||
    'global';
  const featureKey = resolveUniqueSessionFeatureKey(namespace);
  const normalizedModel = normalizeModelForSession(model);
  result[headerName] = formatDeterministicUuid(
    `unbirthdb-session:v1\0${scope}\0${featureKey}\0${normalizedModel}`,
  );
  return result;
}

/**
 * Rewrites `assistant` messages to `user` messages prefixed with `助手：\n`
 * when `enabled === true` (for backends that do not support assistant prefill).
 */
export function applyNonPrefillSupport(
  messages: readonly AiChatMessage[],
  enabled?: boolean,
): AiChatMessage[] {
  if (enabled !== true) {
    return messages.map(m => ({ role: m.role, content: m.content }));
  }
  return messages.map(m => {
    if (m.role.toLowerCase() === 'assistant') {
      return {
        role: 'user',
        content: `助手：\n${m.content}`,
      };
    }
    return { role: m.role, content: m.content };
  });
}

// ─── Request Building ───────────────────────────────────────────────────────

export interface ProtocolRequestOptions {
  readonly stream?: boolean;
  readonly temperature?: number;
  readonly maxTokens?: number;
  readonly topP?: number;
  readonly namespace?: string;
  readonly expectJson?: boolean;
  readonly sessionScope?: string;
}

export interface TavernProxyRequestOptions extends ProtocolRequestOptions {
  readonly hostRequestHeaders?: Readonly<Record<string, string>>;
}

export interface ProtocolRequest {
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly body: Record<string, unknown>;
}

/**
 * Maps canonical `ApiProtocolFormat` to TauriTavern's `custom_api_format` identifier.
 */
export function formatFromProtocol(protocol: ApiProtocolFormat): string {
  if (protocol === 'anthropic') return 'claude_messages';
  if (protocol === 'gemini') return 'gemini_generate_content';
  return 'openai_compat';
}

/**
 * Resolves the effective TauriTavern `custom_api_format` string for a preset.
 */
export function resolveCustomApiFormat(preset: Pick<ApiPresetConfig, 'protocol' | 'customApiFormat'>): string {
  const candidate = typeof preset.customApiFormat === 'string' ? preset.customApiFormat.trim() : '';
  if (candidate && CUSTOM_API_FORMAT_WHITELIST.has(candidate)) {
    return candidate;
  }
  return formatFromProtocol(preset.protocol);
}

/**
 * Parses newline-separated `Key: Value` header lines safely.
 */
export function parseHeaderLines(raw: string | undefined): Array<[string, string]> {
  if (typeof raw !== 'string' || !raw.trim()) {
    return [];
  }
  const headers: Array<[string, string]> = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const colon = trimmed.indexOf(':');
    if (colon < 1) continue;
    const key = trimmed.slice(0, colon).trim();
    const value = sanitizeHeaderValue(trimmed.slice(colon + 1));
    if (!key) continue;
    headers.push([key, value]);
  }
  return headers;
}

/**
 * Builds deduplicated `Key: Value` lines for TauriTavern `custom_include_headers`.
 * Preserves user formatting/extra headers while ensuring `Authorization: Bearer`
 * and OpenCode Go `x-opencode-session` are present when needed.
 */
export function buildCustomIncludeHeaderLines(options: {
  readonly endpoint: string;
  readonly apiKey: string;
  readonly model?: string;
  readonly namespace?: string;
  readonly requestHeadersRaw?: string;
  readonly customHeaders?: Readonly<Record<string, string>>;
  readonly includeBearerAuth?: boolean;
  readonly publicServiceMode?: boolean;
  readonly uniqueSessionHeaderEnabled?: boolean;
  readonly uniqueSessionHeaderName?: string;
  readonly sessionScope?: string;
}): string {
  const entries = new Map<string, [string, string]>();
  const sanitizedKey = sanitizeHeaderValue(options.apiKey);

  if (options.includeBearerAuth !== false && sanitizedKey) {
    entries.set('authorization', ['Authorization', `Bearer ${sanitizedKey}`]);
  }

  const userLines: Array<[string, string]> = [];
  if (typeof options.requestHeadersRaw === 'string' && options.requestHeadersRaw.trim().length > 0) {
    const trimmed = options.requestHeadersRaw.trim();
    let parsedJson: unknown = null;
    try {
      const candidate = JSON.parse(trimmed) as unknown;
      if (isRecord(candidate)) {
        parsedJson = candidate;
      }
    } catch {
      parsedJson = null;
    }
    if (isRecord(parsedJson)) {
      for (const [key, value] of Object.entries(parsedJson)) {
        const cleanKey = key.trim();
        if (!cleanKey || value === null || value === undefined) continue;
        userLines.push([cleanKey, sanitizeHeaderValue(String(value))]);
      }
    } else {
      userLines.push(...parseHeaderLines(options.requestHeadersRaw));
    }
  } else if (options.customHeaders) {
    for (const [key, value] of Object.entries(options.customHeaders)) {
      const cleanKey = key.trim();
      if (!cleanKey) continue;
      userLines.push([cleanKey, sanitizeHeaderValue(value)]);
    }
  }

  for (const [key, value] of userLines) {
    const lower = key.toLowerCase();
    entries.delete(lower);
    entries.set(lower, [key, value]);
  }

  let existingRecord: Record<string, string> = {};
  for (const [key, value] of entries.values()) {
    existingRecord[key] = value;
  }
  const withOpencode = buildOpencodeSessionHeader(
    options.endpoint,
    options.namespace,
    options.model ?? '',
    existingRecord,
  );
  if (withOpencode['x-opencode-session'] && !entries.has('x-opencode-session')) {
    entries.set('x-opencode-session', ['x-opencode-session', withOpencode['x-opencode-session']]);
    existingRecord['x-opencode-session'] = withOpencode['x-opencode-session'];
  }

  if (options.uniqueSessionHeaderEnabled === true) {
    const withUnique = buildUniqueSessionHeader(
      {
        endpoint: options.endpoint,
        model: options.model ?? '',
        uniqueSessionHeaderEnabled: true,
        uniqueSessionHeaderName: options.uniqueSessionHeaderName,
      },
      options.namespace,
      options.model ?? '',
      existingRecord,
      options.sessionScope,
    );
    for (const [key, value] of Object.entries(withUnique)) {
      const lower = key.toLowerCase();
      if (!entries.has(lower)) {
        entries.set(lower, [key, value]);
      }
    }
  }

  if (options.publicServiceMode === true) {
    for (const key of Array.from(entries.keys())) {
      if (isManagedClientHeader(key)) {
        entries.delete(key);
      }
    }
  }

  return Array.from(entries.values(), ([k, v]) => `${k}: ${v}`).join('\n');
}

function finalizeDirectHeaders(
  defaults: Readonly<Record<string, string>>,
  preset: ApiPresetConfig,
  options: ProtocolRequestOptions,
): Record<string, string> {
  const merged = mergeHeaders(defaults, preset.customHeaders);
  const withOpencode = buildOpencodeSessionHeader(
    preset.endpoint,
    options.namespace,
    preset.model,
    merged,
  );
  const withUnique = buildUniqueSessionHeader(
    preset,
    options.namespace,
    preset.model,
    withOpencode,
    options.sessionScope,
  );
  return preset.publicServiceMode === true
    ? stripManagedClientHeaders(withUnique)
    : withUnique;
}

function composeTavernIncludeBody(
  rawBodyParams: string | undefined,
  preset: ApiPresetConfig,
  customApiFormat: string,
  expectJson: boolean | undefined,
  extraPluginFields?: Readonly<Record<string, unknown>>,
): string {
  const raw = rawBodyParams ?? '';
  const pluginFields: Record<string, unknown> = { ...(extraPluginFields ?? {}) };
  if (
    preset.jsonFormatOutput === true &&
    expectJson === true &&
    (customApiFormat === 'openai_compat' || customApiFormat === 'openai_responses')
  ) {
    pluginFields.response_format = { type: 'json_object' };
  }
  const pluginKeys = Object.keys(pluginFields);
  if (pluginKeys.length === 0) {
    return raw;
  }

  const trimmed = raw.trim();
  if (!trimmed) {
    return JSON.stringify(pluginFields);
  }

  let parsed: unknown;
  let parsedOk = false;
  if (trimmed.startsWith('{')) {
    try {
      parsed = JSON.parse(trimmed) as unknown;
      parsedOk = true;
    } catch {
      parsedOk = false;
    }
  }
  if (!parsedOk) {
    try {
      parsed = parseYaml(trimmed) as unknown;
      parsedOk = true;
    } catch {
      return raw;
    }
  }

  if (!isRecord(parsed)) {
    return raw;
  }
  let added = false;
  const merged: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(pluginFields)) {
    if (!Object.prototype.hasOwnProperty.call(parsed, key)) {
      merged[key] = value;
      added = true;
    }
  }
  if (!added) {
    return raw;
  }
  return JSON.stringify({
    ...merged,
    ...parsed,
  });
}

function parseIncludeBodyObject(raw: string | undefined): Record<string, unknown> {
  if (typeof raw !== 'string' || !raw.trim()) return {};
  const trimmed = raw.trim();
  if (trimmed.startsWith('{')) {
    try {
      const parsedJson = JSON.parse(trimmed) as unknown;
      if (isRecord(parsedJson)) return parsedJson;
    } catch {
      // Fall through to YAML parser.
    }
  }
  try {
    const parsed = parseYaml(trimmed) as unknown;
    if (isRecord(parsed)) return parsed;
    if (Array.isArray(parsed)) {
      const merged: Record<string, unknown> = {};
      for (const item of parsed) {
        if (isRecord(item)) {
          Object.assign(merged, item);
        }
      }
      return merged;
    }
  } catch {
    return {};
  }
  return {};
}

function parseExcludeBodyKeys(raw: string | undefined): string[] {
  if (typeof raw !== 'string' || !raw.trim()) return [];
  const trimmed = raw.trim();
  try {
    const parsed = parseYaml(trimmed) as unknown;
    if (Array.isArray(parsed)) {
      return parsed.map(item => String(item).trim()).filter(Boolean);
    }
    if (isRecord(parsed)) {
      return Object.keys(parsed);
    }
  } catch {
    // Fallback to comma/newline splitting.
  }
  return trimmed
    .split(/[,\n]/)
    .map(key => key.replace(/^-\s*/, '').trim())
    .filter(Boolean);
}

function normalizeExcludeBodyForTavern(raw: string | undefined): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('- ') || trimmed.startsWith('[') || trimmed.startsWith('{')) {
    return trimmed;
  }
  const keys = trimmed
    .split(/[,\n]/)
    .map(s => s.trim())
    .filter(Boolean);
  return keys.map(key => `- ${key}`).join('\n');
}

function applyDirectBodyOverrides(
  body: Record<string, unknown>,
  preset: ApiPresetConfig,
): Record<string, unknown> {
  const result: Record<string, unknown> = { ...body };
  const include = parseIncludeBodyObject(preset.bodyParams);
  for (const [key, value] of Object.entries(include)) {
    result[key] = value;
  }
  for (const key of parseExcludeBodyKeys(preset.excludeBodyParams)) {
    delete result[key];
  }
  for (const key of Object.keys(result)) {
    if (result[key] === undefined) {
      delete result[key];
    }
  }
  return result;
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

export function usesGoogleGeminiApiKey(url: string, format?: string): boolean {
  if (format !== undefined && format !== 'gemini_interactions' && format !== 'gemini_generate_content') {
    return false;
  }
  try {
    return new URL(url).hostname === 'generativelanguage.googleapis.com';
  } catch {
    return false;
  }
}

export function usesAnthropicApiKey(url: string): boolean {
  try {
    return new URL(url).hostname === 'api.anthropic.com';
  } catch {
    return false;
  }
}

function appendGoogleApiPath(base: string, suffix: string): string {
  const root = stripTrailingSlashes(base);
  const path = suffix.replace(/^\/+/, '');
  return /\/v1(?:beta)?$/i.test(root) ? `${root}/${path}` : `${root}/${GEMINI_API_VERSION}/${path}`;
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
  try {
    const parsed = new URL(base);
    const path = parsed.pathname.replace(/\/+$/, '');
    if (parsed.hostname === 'api.anthropic.com' && path === '') {
      return `${base}/v1/messages`;
    }
  } catch {
    // Fall through to direct append.
  }
  return `${base}/messages`;
}

function resolveGeminiUrl(endpoint: string, model: string, stream: boolean): string {
  const rawModel = model.trim();
  const modelPath = rawModel.startsWith('models/') ? rawModel : `models/${rawModel}`;
  const action = stream ? 'streamGenerateContent?alt=sse' : 'generateContent';
  return appendGoogleApiPath(endpoint, `${modelPath}:${action}`);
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

function resolveTavernReasoningControl(
  raw: string,
  format: string,
  model: string,
  url: string,
): { effort?: string | false; thinking?: Record<string, string> } {
  const normalized = raw.trim().toLowerCase();
  if (!normalized || normalized === 'auto') return {};
  if (normalized === 'false') {
    if (format === 'claude_messages') return { thinking: { type: 'disabled' } };
    if (format === 'openai_responses' || (format === 'openai_compat' && isOpencodeGoEndpoint(url))) {
      return { effort: 'none' };
    }
    return { effort: false };
  }
  const effort = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'].includes(normalized)
    ? normalized
    : 'medium';
  if (format === 'gemini_generate_content' || format === 'gemini_interactions') {
    return { effort: resolveGeminiThinkingLevel(effort, model) };
  }
  if (format === 'claude_messages') {
    const claudeEffort = effort === 'minimal' ? 'low' : effort === 'ultra' ? 'max' : effort;
    const needsThinking = isOpencodeGoEndpoint(url) && !/claude/i.test(model);
    return { effort: claudeEffort, ...(needsThinking ? { thinking: { type: 'adaptive' } } : {}) };
  }
  return { effort };
}

function resolveOpenAiResponsesUrl(endpoint: string): string {
  const base = stripTrailingSlashes(endpoint);
  if (/\/responses$/i.test(base)) {
    return base;
  }
  if (/\/chat\/completions$/i.test(base)) {
    return `${base.slice(0, -'/chat/completions'.length)}/responses`;
  }
  return `${base}/responses`;
}

function resolveGeminiInteractionsUrl(endpoint: string): string {
  const base = stripTrailingSlashes(endpoint);
  if (/\/interactions$/i.test(base)) {
    return base;
  }
  return appendGoogleApiPath(base, 'interactions');
}

function buildOpenAiResponsesRequest(
  preset: ApiPresetConfig,
  messages: readonly AiChatMessage[],
  options: ProtocolRequestOptions,
): ProtocolRequest {
  const stream = options.stream ?? preset.stream;
  const temperature = options.temperature ?? preset.temperature;
  const maxTokens = options.maxTokens ?? preset.maxTokens;
  const model = preset.model.replace(/^models\//, '');
  const apiKey = sanitizeHeaderValue(preset.apiKey);

  const input: Array<Record<string, unknown>> = [];
  for (const msg of messages) {
    if (msg.role === 'assistant') {
      if (msg.content.trim().length > 0) {
        input.push({
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: msg.content }],
        });
      }
      continue;
    }
    input.push({
      role: msg.role === 'system' ? 'developer' : 'user',
      content: msg.content,
    });
  }

  const body: Record<string, unknown> = {
    model,
    input,
    store: false,
    stream,
    temperature,
    max_output_tokens: maxTokens,
  };
  if (options.topP !== undefined) {
    body.top_p = options.topP;
  }
  const effort = resolveReasoningEffort(preset.reasoningEffort);
  if (effort === 'false') {
    body.reasoning = { effort: isOpencodeGoEndpoint(preset.endpoint) ? 'none' : 'minimal' };
  } else if (effort !== 'auto') {
    body.reasoning = { effort };
  }

  if (preset.jsonFormatOutput === true && options.expectJson === true) {
    body.response_format = { type: 'json_object' };
  }

  const defaultHeaders: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (apiKey) {
    defaultHeaders.Authorization = `Bearer ${apiKey}`;
  }

  const headers = finalizeDirectHeaders(defaultHeaders, preset, options);

  return {
    url: resolveOpenAiResponsesUrl(preset.endpoint),
    headers,
    body: applyDirectBodyOverrides(body, preset),
  };
}

function buildGeminiInteractionsRequest(
  preset: ApiPresetConfig,
  messages: readonly AiChatMessage[],
  options: ProtocolRequestOptions,
): ProtocolRequest {
  const stream = options.stream ?? preset.stream;
  const maxTokens = options.maxTokens ?? preset.maxTokens;
  const apiKey = sanitizeHeaderValue(preset.apiKey);

  const systemParts: string[] = [];
  const input: Array<Record<string, unknown>> = [];
  for (const msg of messages) {
    if (msg.role === 'system') {
      if (msg.content.trim().length > 0) systemParts.push(msg.content.trim());
    } else if (msg.role === 'assistant') {
      if (msg.content.trim().length > 0) {
        input.push({ type: 'model_output', content: [{ type: 'text', text: msg.content }] });
      }
    } else {
      input.push({ type: 'user_input', content: [{ type: 'text', text: msg.content }] });
    }
  }

  const generationConfig: Record<string, unknown> = {};
  if (maxTokens > 0) {
    generationConfig.max_output_tokens = maxTokens;
  }
  const effort = resolveReasoningEffort(preset.reasoningEffort);
  if (effort !== 'auto' && effort !== 'false') {
    generationConfig.thinking_level = resolveGeminiThinkingLevel(effort, preset.model);
  }

  const body: Record<string, unknown> = {
    model: preset.model.replace(/^models\//, ''),
    input,
    stream,
    ...(systemParts.length > 0 ? { system_instruction: systemParts.join('\n\n') } : {}),
    ...(Object.keys(generationConfig).length > 0 ? { generation_config: generationConfig } : {}),
  };

  const defaultHeaders: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (apiKey) {
    defaultHeaders['x-goog-api-key'] = apiKey;
    if (!usesGoogleGeminiApiKey(preset.endpoint)) {
      defaultHeaders.Authorization = `Bearer ${apiKey}`;
    }
  }

  const headers = finalizeDirectHeaders(defaultHeaders, preset, options);

  return {
    url: resolveGeminiInteractionsUrl(preset.endpoint),
    headers,
    body: applyDirectBodyOverrides(body, preset),
  };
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

  if (preset.jsonFormatOutput === true && options.expectJson === true) {
    body.response_format = { type: 'json_object' };
  }

  const defaultHeaders: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (apiKey) {
    defaultHeaders.Authorization = `Bearer ${apiKey}`;
  }

  const headers = finalizeDirectHeaders(defaultHeaders, preset, options);

  return {
    url: resolveOpenAiUrl(preset.endpoint),
    headers,
    body: applyDirectBodyOverrides(body, preset),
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
  } else if (effort !== 'auto' && maxTokens > 1024) {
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
    'anthropic-dangerous-direct-browser-access': 'true',
  };
  if (apiKey) {
    defaultHeaders['x-api-key'] = apiKey;
    if (!usesAnthropicApiKey(preset.endpoint)) {
      defaultHeaders.Authorization = `Bearer ${apiKey}`;
    }
  }

  const headers = finalizeDirectHeaders(defaultHeaders, preset, options);

  return {
    url: resolveAnthropicUrl(preset.endpoint),
    headers,
    body: applyDirectBodyOverrides(body, preset),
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
    if (major === null || major >= 3) {
      generationConfig.thinkingConfig = {
        thinkingLevel: resolveGeminiThinkingLevel(effort, preset.model),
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
    if (!usesGoogleGeminiApiKey(preset.endpoint)) {
      defaultHeaders.Authorization = `Bearer ${apiKey}`;
    }
  }

  const headers = finalizeDirectHeaders(defaultHeaders, preset, options);

  return {
    url: resolveGeminiUrl(preset.endpoint, preset.model, stream),
    headers,
    body: applyDirectBodyOverrides(body, preset),
  };
}

/**
 * Builds a TauriTavern backend proxy request targeting
 * `/api/backends/chat-completions/generate` using the exact custom-connection contract.
 */
export function buildTavernProxyRequest(
  preset: ApiPresetConfig,
  messages: readonly AiChatMessage[],
  options: TavernProxyRequestOptions = {},
): ProtocolRequest {
  const stream = options.stream ?? preset.stream;
  const temperature = options.temperature ?? preset.temperature;
  const maxTokens = options.maxTokens ?? preset.maxTokens;
  const customApiFormat = resolveCustomApiFormat(preset);
  const sanitizedKey = sanitizeHeaderValue(preset.apiKey);

  const preparedMessages = applyNonPrefillSupport(messages, preset.nonPrefillSupport);

  const includeHeaders = buildCustomIncludeHeaderLines({
    endpoint: preset.endpoint,
    apiKey: sanitizedKey,
    model: preset.model,
    namespace: options.namespace,
    requestHeadersRaw: preset.requestHeadersRaw,
    customHeaders: preset.customHeaders,
    includeBearerAuth: true,
    publicServiceMode: preset.publicServiceMode,
    uniqueSessionHeaderEnabled: preset.uniqueSessionHeaderEnabled,
    uniqueSessionHeaderName: preset.uniqueSessionHeaderName,
    sessionScope: options.sessionScope,
  });

  const promptPostProcessing =
    preset.promptPostProcessing === undefined
      ? 'strict'
      : preset.promptPostProcessing.trim();

  const reasoningControl = resolveTavernReasoningControl(
    resolveReasoningEffort(preset.reasoningEffort),
    customApiFormat,
    preset.model,
    preset.endpoint,
  );
  const extraPluginFields: Record<string, unknown> = {};
  if (reasoningControl.thinking) {
    extraPluginFields.thinking = reasoningControl.thinking;
  }

  const includeBody = composeTavernIncludeBody(
    preset.bodyParams,
    preset,
    customApiFormat,
    options.expectJson,
    extraPluginFields,
  );

  const body: Record<string, unknown> = {
    messages: preparedMessages.map(m => ({ role: m.role, content: m.content })),
    model: preset.model,
    max_tokens: maxTokens,
    temperature,
    ...(options.topP !== undefined ? { top_p: options.topP } : {}),
    stream,
    chat_completion_source: 'custom',
    type: 'quiet',
    custom_api_format: customApiFormat,
    group_names: [],
    include_reasoning: false,
    ...(reasoningControl.effort !== undefined ? { reasoning_effort: reasoningControl.effort } : {}),
    enable_web_search: false,
    request_images: false,
    ...(promptPostProcessing ? { custom_prompt_post_processing: promptPostProcessing } : {}),
    preserve_multiple_system: preset.preserveMultipleSystem !== false,
    ...(customApiFormat === 'claude_messages' || customApiFormat === 'gemini_generate_content'
      ? { use_sysprompt: true }
      : {}),
    reverse_proxy: preset.endpoint,
    proxy_password: sanitizedKey,
    custom_url: sanitizedKey ? '' : preset.endpoint,
    custom_include_headers: includeHeaders,
    custom_include_body: includeBody,
    custom_exclude_body: normalizeExcludeBodyForTavern(preset.excludeBodyParams),
  };

  const headers = mergeHeaders(options.hostRequestHeaders ?? {}, {
    'Content-Type': 'application/json',
  });

  return {
    url: TAVERN_GENERATE_URL,
    headers,
    body,
  };
}

/**
 * Builds the direct GET `/models` request URL and headers aligned with `d681465c:direct-send.ts`.
 * - Gemini uses `appendGoogleApiPath(apiUrl, 'models')` (appends `/v1beta/models` unless `/v1` or `/v1beta` is present).
 * - Non-Gemini uses `${stripTrailingSlashes(apiUrl)}/models` (never injects `/v1`).
 * - Third-party proxies receive `Authorization: Bearer` alongside protocol-specific auth headers.
 */
export function buildDirectModelListRequest(
  apiUrl: string,
  apiKey: string,
  format: string,
  extraHeadersRaw?: string,
): { url: string; headers: Array<[string, string]> } {
  const kind = CUSTOM_API_FORMAT_WHITELIST.has(format) ? format : 'openai_compat';
  const sanitizedKey = sanitizeHeaderValue(apiKey);
  const isGemini = kind === 'gemini_interactions' || kind === 'gemini_generate_content';
  const base = stripTrailingSlashes(apiUrl);
  const url = isGemini
    ? (/\/models$/i.test(base) ? base : appendGoogleApiPath(base, 'models'))
    : (/\/models$/i.test(base) ? base : `${base}/models`);

  const entries = new Map<string, [string, string]>();
  const setHeader = (name: string, value: string): void => {
    const lower = name.toLowerCase();
    entries.delete(lower);
    entries.set(lower, [name, value]);
  };

  setHeader('Accept', 'application/json');
  if (kind === 'claude_messages') {
    setHeader('anthropic-version', ANTHROPIC_VERSION);
    setHeader('anthropic-dangerous-direct-browser-access', 'true');
    if (sanitizedKey) {
      setHeader('x-api-key', sanitizedKey);
      if (!usesAnthropicApiKey(apiUrl)) {
        setHeader('Authorization', `Bearer ${sanitizedKey}`);
      }
    }
  } else if (isGemini) {
    if (sanitizedKey) {
      setHeader('x-goog-api-key', sanitizedKey);
      if (!usesGoogleGeminiApiKey(apiUrl)) {
        setHeader('Authorization', `Bearer ${sanitizedKey}`);
      }
    }
  } else if (sanitizedKey) {
    setHeader('Authorization', `Bearer ${sanitizedKey}`);
  }

  for (const [key, value] of parseHeaderLines(extraHeadersRaw)) {
    setHeader(key, value);
  }

  const existingRecord: Record<string, string> = {};
  for (const [key, value] of entries.values()) {
    existingRecord[key] = value;
  }
  const withOpencode = buildOpencodeSessionHeader(apiUrl, undefined, '', existingRecord);
  if (withOpencode['x-opencode-session'] && !entries.has('x-opencode-session')) {
    setHeader('x-opencode-session', withOpencode['x-opencode-session']);
  }

  return { url, headers: Array.from(entries.values()) };
}

/**
 * Builds the exact HTTP URL, headers, and JSON body for OpenAI/custom,
 * OpenAI Responses, Anthropic, Gemini generateContent, or Gemini Interactions endpoints.
 */
export function buildProtocolRequest(
  preset: ApiPresetConfig,
  messages: readonly AiChatMessage[],
  options: ProtocolRequestOptions = {},
): ProtocolRequest {
  const preparedMessages = applyNonPrefillSupport(messages, preset.nonPrefillSupport);
  if (preset.customApiFormat === 'openai_responses') {
    return buildOpenAiResponsesRequest(preset, preparedMessages, options);
  }
  if (preset.customApiFormat === 'gemini_interactions') {
    return buildGeminiInteractionsRequest(preset, preparedMessages, options);
  }
  switch (preset.protocol) {
    case 'anthropic':
      return buildAnthropicRequest(preset, preparedMessages, options);
    case 'gemini':
      return buildGeminiRequest(preset, preparedMessages, options);
    case 'openai':
    case 'custom':
      return buildOpenAiRequest(preset, preparedMessages, options);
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
    const steps = Array.isArray(json.steps)
      ? json.steps
      : Array.isArray(json.outputs)
        ? json.outputs
        : null;
    if (steps && !Array.isArray(json.candidates)) {
      for (const step of steps) {
        if (!isRecord(step)) continue;
        if (step.type === 'model_output') {
          content += textFromContent(step.content);
        } else if (step.type === 'text' && typeof step.text === 'string') {
          content += step.text;
        }
      }
      const usage = extractUsageMetadata(json.usage);
      const finishReason =
        json.status === 'incomplete' || json.status === 'requires_continuation'
          ? 'length'
          : typeof json.status === 'string'
            ? json.status
            : undefined;
      return {
        content,
        ...(usage ? { usage } : {}),
        ...(finishReason ? { finishReason } : {}),
      };
    }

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

  // OpenAI / custom (supports both chat completions and Responses API payloads)
  if (!Array.isArray(json.choices) && (Array.isArray(json.output) || typeof json.output_text === 'string')) {
    let content = '';
    let reasoningContent = '';
    if (Array.isArray(json.output)) {
      for (const item of json.output) {
        if (!isRecord(item)) continue;
        if (item.type === 'reasoning' && Array.isArray(item.summary)) {
          for (const part of item.summary) {
            if (isRecord(part) && typeof part.text === 'string') {
              reasoningContent += part.text;
            }
          }
        } else if (item.type === 'message' && Array.isArray(item.content)) {
          for (const part of item.content) {
            if (isRecord(part) && (part.type === 'output_text' || part.type === 'text') && typeof part.text === 'string') {
              content += part.text;
            }
          }
        }
      }
    }
    if (!content && typeof json.output_text === 'string') {
      content = json.output_text;
    }
    const usage = extractUsageMetadata(json.usage);
    const finishReason = json.status === 'incomplete' ? 'length' : 'stop';
    return {
      content,
      ...(reasoningContent ? { reasoningContent } : {}),
      ...(usage ? { usage } : {}),
      finishReason,
    };
  }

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
 * Parses an SSE streaming `Response` across OpenAI/custom, OpenAI Responses,
 * Anthropic, Gemini generateContent, and Gemini Interactions.
 * Calls `onToken` for each decoded text delta chunk as it arrives.
 */
export async function parseProtocolSseStream(
  protocol: ApiProtocolFormat,
  response: Response,
  onToken?: (chunk: string) => void,
  customApiFormat?: string,
): Promise<ParsedProtocolResponse> {
  if (!response.body) {
    return { content: '' };
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8');

  let buffer = '';
  let currentEvent = '';
  let content = '';
  let reasoningContent = '';
  let usage: AiUsageMetadata | undefined;
  let finishReason: string | undefined;
  let stopped = false;

  const extractResponsesOutputText = (responsePayload: Record<string, unknown>): string => {
    let text = '';
    if (Array.isArray(responsePayload.output)) {
      for (const item of responsePayload.output) {
        if (!isRecord(item)) continue;
        if (item.type === 'message' && Array.isArray(item.content)) {
          for (const part of item.content) {
            if (
              isRecord(part) &&
              (part.type === 'output_text' || part.type === 'text') &&
              typeof part.text === 'string'
            ) {
              text += part.text;
            }
          }
        }
      }
    }
    if (!text && typeof responsePayload.output_text === 'string') {
      text = responsePayload.output_text;
    }
    return text;
  };

  const extractInteractionsOutputText = (container: Record<string, unknown>): string => {
    const steps = Array.isArray(container.outputs)
      ? container.outputs
      : Array.isArray(container.steps)
        ? container.steps
        : null;
    if (!steps) return '';
    let text = '';
    for (const step of steps) {
      if (!isRecord(step)) continue;
      if (step.type === 'model_output') {
        text += textFromContent(step.content);
      } else if (step.type === 'text' && typeof step.text === 'string') {
        text += step.text;
      }
    }
    return text;
  };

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

    const eventType =
      typeof parsed.type === 'string' && parsed.type.length > 0
        ? parsed.type
        : typeof parsed.event_type === 'string' && parsed.event_type.length > 0
          ? parsed.event_type
          : currentEvent;

    // OpenAI Responses SSE format
    if (customApiFormat === 'openai_responses' || eventType.startsWith('response.')) {
      if (eventType === 'response.output_text.delta') {
        if (typeof parsed.delta === 'string' && parsed.delta.length > 0) {
          content += parsed.delta;
          onToken?.(parsed.delta);
        }
        return;
      }
      if (
        eventType === 'response.reasoning_summary_text.delta' ||
        eventType === 'response.reasoning_text.delta'
      ) {
        if (typeof parsed.delta === 'string' && parsed.delta.length > 0) {
          reasoningContent += parsed.delta;
        }
        return;
      }
      if (eventType === 'response.completed' || eventType === 'response.incomplete') {
        const respObj = isRecord(parsed.response) ? parsed.response : undefined;
        usage = mergeUsage(usage, extractUsageMetadata(respObj?.usage ?? parsed.usage));
        const rawStatus = respObj?.status ?? parsed.status;
        if (eventType === 'response.incomplete' || rawStatus === 'incomplete') {
          finishReason = 'length';
        } else if (rawStatus === 'completed') {
          finishReason = 'stop';
        } else if (typeof rawStatus === 'string' && rawStatus.length > 0) {
          finishReason = rawStatus;
        }
        if (content.length === 0 && respObj) {
          const fallbackText = extractResponsesOutputText(respObj);
          if (fallbackText.length > 0) {
            content += fallbackText;
            onToken?.(fallbackText);
          }
        }
        stopped = true;
        return;
      }
      if (customApiFormat === 'openai_responses') {
        return;
      }
    }

    // Gemini Interactions SSE format
    if (
      customApiFormat === 'gemini_interactions' ||
      eventType === 'content.delta' ||
      eventType === 'interaction.complete' ||
      eventType === 'interaction.completed' ||
      eventType === 'step.start' ||
      eventType === 'step.delta'
    ) {
      if (eventType === 'content.delta') {
        const delta = isRecord(parsed.delta) ? parsed.delta : undefined;
        if (delta?.type === 'text' && typeof delta.text === 'string' && delta.text.length > 0) {
          content += delta.text;
          onToken?.(delta.text);
        } else if (delta?.type === 'thought' || delta?.type === 'thought_summary') {
          const thoughtText =
            typeof delta.text === 'string'
              ? delta.text
              : typeof delta.thought === 'string'
                ? delta.thought
                : textFromContent(delta.summary);
          if (thoughtText.length > 0) {
            reasoningContent += thoughtText;
          }
        }
        return;
      }
      if (eventType === 'step.start') {
        const step = isRecord(parsed.step) ? parsed.step : undefined;
        if (step?.type === 'model_output' && Array.isArray(step.content)) {
          for (const block of step.content) {
            if (isRecord(block) && block.type === 'text' && typeof block.text === 'string' && block.text.length > 0) {
              content += block.text;
              onToken?.(block.text);
            }
          }
        }
        return;
      }
      if (eventType === 'step.delta') {
        const delta = isRecord(parsed.delta) ? parsed.delta : undefined;
        if (delta?.type === 'text' && typeof delta.text === 'string' && delta.text.length > 0) {
          content += delta.text;
          onToken?.(delta.text);
        } else if (delta?.type === 'thought' && typeof delta.text === 'string' && delta.text.length > 0) {
          reasoningContent += delta.text;
        }
        return;
      }
      if (eventType === 'interaction.complete' || eventType === 'interaction.completed') {
        const interaction = isRecord(parsed.interaction) ? parsed.interaction : undefined;
        usage = mergeUsage(usage, extractUsageMetadata(interaction?.usage ?? parsed.usage));
        const rawStatus = interaction?.status ?? parsed.status;
        if (rawStatus === 'incomplete' || rawStatus === 'requires_continuation') {
          finishReason = 'length';
        } else if (typeof rawStatus === 'string' && rawStatus.length > 0) {
          finishReason = rawStatus;
        }
        if (content.length === 0) {
          const fallbackText =
            (interaction ? extractInteractionsOutputText(interaction) : '') ||
            extractInteractionsOutputText(parsed);
          if (fallbackText.length > 0) {
            content += fallbackText;
            onToken?.(fallbackText);
          }
        }
        stopped = true;
        return;
      }
      if (customApiFormat === 'gemini_interactions') {
        return;
      }
    }

    if (protocol === 'anthropic') {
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
      if (line.trim().length === 0) {
        currentEvent = '';
        continue;
      }
      if (line.startsWith('event:')) {
        currentEvent = line.slice(6).trim();
        continue;
      }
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
