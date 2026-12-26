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
  AiToolCall,
  AiToolChoice,
  AiToolDefinition,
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
    .replace(/\b(basic)[^\S\r\n]+[^\s"',;}\r\n\\]+/gi, '$1 ***')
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

  return new ProviderResponseError(`API请求失败: ${detail}`, {
    status: defaultStatus,
    retryable: false,
    providerMessage: detail,
  });
}

// ─── Safe HTTP Endpoint (SSRF guard, mirrored from the ui-bridge facade) ────

/**
 * True only for IPv4 ranges that must never be AI endpoints even on a LAN:
 * cloud metadata link-local `169.254.0.0/16` (AWS/GCP IMDS), `0.0.0.0/8`
 * ("this network"), and multicast/reserved `224.0.0.0/4`+ (incl. broadcast).
 * Private LAN ranges (`10/8`, `172.16/12`, `192.168/16`, loopback) are
 * deliberately ALLOWED: TauriTavern users self-host relays on their own
 * desktop/LAN (e.g. `http://192.168.1.10:3000/v1`).
 */
function isBlockedIpv4Address(host: string): boolean {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!match) return false;
  const a = Number(match[1]);
  const b = Number(match[2]);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return false;
  if (a === 0) return true;
  if (a === 169 && b === 254) return true;
  if (a >= 224) return true;
  return false;
}

/**
 * Expands an IPv6 literal (with optional `::` compression and zone id) into
 * its eight 16-bit groups, or returns `null` when not a valid literal.
 */
function expandIpv6Groups(host: string): number[] | null {
  const bare = host.split('%')[0] ?? host;
  if (!bare.includes(':')) return null;
  const halves = bare.split('::');
  if (halves.length > 2) return null;
  const parseHalf = (part: string): number[] | null => {
    if (part === '') return [];
    const groups = part.split(':').map(group => Number.parseInt(group, 16));
    if (groups.some(group => !Number.isFinite(group) || group < 0 || group > 0xffff)) return null;
    return groups;
  };
  if (halves.length === 1) {
    const groups = parseHalf(halves[0] ?? '');
    return groups && groups.length === 8 ? groups : null;
  }
  const head = parseHalf(halves[0] ?? '');
  const tail = parseHalf(halves[1] ?? '');
  if (!head || !tail) return null;
  const missing = 8 - head.length - tail.length;
  if (missing < 1) return null;
  return [...head, ...new Array<number>(missing).fill(0), ...tail];
}

/**
 * True for IPv6 addresses that must never be AI endpoints: unspecified `::`,
 * multicast `ff00::/8`, documentation `2001:db8::/32`, and NAT64
 * `64:ff9b::/96` embeddings of a blocked IPv4 host. Unique-local
 * `fc00::/7`, link-local `fe80::/10`, and loopback `::1` stay ALLOWED for
 * LAN/self-hosted relays.
 */
function isBlockedIpv6Address(host: string): boolean {
  const groups = expandIpv6Groups(host);
  if (!groups) return true;
  const [first = 0, second = 0] = groups;
  if (groups.every(group => group === 0)) return true;
  if ((first & 0xff00) === 0xff00) return true;
  if (first === 0x2001 && second === 0x0db8) return true;
  if (
    first === 0x0064 && second === 0xff9b
    && groups[2] === 0 && groups[3] === 0 && groups[4] === 0 && groups[5] === 0
  ) {
    const hi = groups[6] ?? 0;
    const lo = groups[7] ?? 0;
    const embedded = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
    return isBlockedIpv4Address(embedded);
  }
  return false;
}

const BLOCKED_METADATA_HOSTS: ReadonlySet<string> = new Set(['metadata.google.internal']);

function normalizeMappedIpv6Host(host: string): string {
  const lower = host.toLowerCase();
  if (!lower.startsWith('::ffff:')) return lower;
  const suffix = lower.slice('::ffff:'.length);
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(suffix)) {
    return suffix;
  }
  if (/^[0-9a-f:]+$/i.test(suffix) && suffix.includes(':')) {
    const groups = suffix.split(':').filter(Boolean);
    if (groups.length === 2 && groups[0] && groups[1]) {
      const hi = Number.parseInt(groups[0], 16);
      const lo = Number.parseInt(groups[1], 16);
      if (Number.isFinite(hi) && Number.isFinite(lo)) {
        return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
      }
    }
  }
  return suffix;
}

/**
 * Throws when `endpoint` is empty, uses a non-HTTP(S) scheme, contains
 * backslashes, uses protocol-relative syntax, embeds URL credentials, or
 * targets a cloud metadata / reserved address.
 *
 * TauriTavern relaxation: `http:` and `https:` are both allowed for every
 * host class the user can legitimately self-host — loopback
 * (`localhost`, `127.0.0.1`, `::1`), LAN private IPv4 (`192.168/16`,
 * `10/8`, `172.16/12`), IPv6 unique-local/link-local (`fc00::/7`,
 * `fe80::/10`), mDNS/LAN names (`.local`, `.lan`), public hostnames over
 * plain `http://`, and same-origin relative paths. Still blocked:
 * dangerous schemes (`javascript:`, `file:`, `data:`, `vbscript:`, `ftp:`
 * ...), cloud metadata endpoints (`169.254.169.254`,
 * `metadata.google.internal`), and reserved ranges (`0.0.0.0/8`,
 * multicast/reserved IPv4, unspecified/multicast/documentation IPv6) —
 * including IPv4-mapped and NAT64-embedded spellings of them. Embedded URL
 * credentials (`user:pass@host`) are blocked here too (PR-37): put the key in
 * the API-key field instead. All validation messages are Chinese (PR-37)
 * while the TauriTavern LAN relaxation above is preserved.
 */
export function assertSafeHttpEndpoint(endpoint: string): void {
  const raw = String(endpoint ?? '').trim();
  if (!raw) {
    throw new Error('端点地址为空。');
  }
  if (raw.includes('\\')) {
    throw new Error('端点地址不能包含反斜杠，请使用正斜杠。');
  }
  if (raw.startsWith('//') || raw.startsWith('/\\')) {
    throw new Error('端点不能使用协议相对 URL（//host），请使用完整 http(s):// 地址。');
  }
  if (!/^https?:/i.test(raw)) {
    const schemeMatch = /^([a-z][a-z0-9+.-]*):/i.exec(raw);
    if (schemeMatch) {
      throw new Error(`端点仅支持 http:// 或 https://，检测到不支持的协议「${schemeMatch[1]}」。`);
    }
    return;
  }

  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('端点地址无法解析，请填写完整 http(s):// 地址。');
  }
  if (!url.hostname) {
    throw new Error('端点地址缺少主机名。');
  }
  if (url.username || url.password) {
    throw new Error('端点地址不能内嵌用户名/密码（凭据），请把密钥填入 API Key 栏。');
  }
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase().replace(/\.$/, '');
  if (BLOCKED_METADATA_HOSTS.has(host)) {
    throw new Error(`端点指向云元数据地址「${host}」，已拒绝（存在 SSRF 风险）。`);
  }

  const numericHost = normalizeMappedIpv6Host(host);
  if (isBlockedIpv4Address(numericHost)) {
    throw new Error(`端点指向被拒绝的元数据/保留地址「${host}」，已拒绝（存在 SSRF 风险）。`);
  }
  if (numericHost.includes(':') && isBlockedIpv6Address(numericHost)) {
    throw new Error(`端点指向被拒绝的元数据/保留地址「${host}」，已拒绝（存在 SSRF 风险）。`);
  }
}

function assertSafePresetEndpoint(preset: Pick<ApiPresetConfig, 'endpoint'>): void {
  const raw = typeof preset.endpoint === 'string' ? preset.endpoint.trim() : '';
  if (raw) {
    assertSafeHttpEndpoint(raw);
  }
}

// ─── Finish-Reason Normalization & Incomplete Detection ─────────────────────

const INCOMPLETE_FINISH_REASONS: ReadonlySet<string> = new Set([
  'length',
  'content_filter',
]);

/**
 * Normalizes provider finish/stop reasons to `length | content_filter |
 * tool_calls | stop` (unknown values are lowercased and passed through).
 */
export function normalizeFinishReason(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  const value = raw.trim();
  const lower = value.toLowerCase();
  if (
    lower === 'length' ||
    lower === 'max_tokens' ||
    lower === 'model_context_window_exceeded' ||
    value === 'MAX_TOKENS' ||
    lower === 'response.incomplete' ||
    lower === 'interaction.incomplete' ||
    lower === 'incomplete'
  ) {
    return 'length';
  }
  if (
    lower === 'content_filter' ||
    lower === 'refusal' ||
    lower === 'safety' ||
    lower === 'recitation' ||
    lower === 'blocklist' ||
    lower === 'prohibited_content' ||
    lower === 'spii' ||
    lower === 'image_safety' ||
    lower === 'image_prohibited_content' ||
    lower === 'image_recitation' ||
    lower === 'blocked' ||
    lower === 'prompt_feedback_blocked'
  ) {
    return 'content_filter';
  }
  if (lower === 'tool_calls' || lower === 'tool_use' || lower === 'function_call') {
    return 'tool_calls';
  }
  if (
    lower === 'stop' ||
    lower === 'end_turn' ||
    lower === 'completed' ||
    lower === 'complete' ||
    lower === 'finished' ||
    lower === 'success'
  ) {
    return 'stop';
  }
  return lower;
}

/** True for finishes that mean the model output was cut off or filtered. */
export function isIncompleteFinishReason(raw: unknown): boolean {
  const normalized = normalizeFinishReason(raw);
  return normalized !== undefined && INCOMPLETE_FINISH_REASONS.has(normalized);
}

// ─── Gemini Model Parsing (legacy `d681465c` semantics) ──────────────────────

export interface ParsedGeminiModel {
  readonly version: readonly [number, number];
  readonly name: string;
}

/**
 * Parses a Gemini model name (`relay/gemini-4-argon`, `gemini-3.6-flash-lite`)
 * into `[major, minor]` plus the family name after the version segment.
 */
export function parseGeminiModel(model: unknown): ParsedGeminiModel | null {
  const text = String(model ?? '').trim().toLowerCase();
  const match = /gemini-(\d+)(?:\.(\d+))?-([^/\s]+)/.exec(text);
  if (!match || !match[1] || !match[3]) return null;
  return { version: [Number(match[1]), Number(match[2] ?? 0)], name: match[3] };
}

function isGeminiFamily(gemini: ParsedGeminiModel, family: string): boolean {
  return gemini.name === family || gemini.name.startsWith(`${family}-`);
}

/**
 * Gemini 3.6+, 3.5 Flash-Lite and later reject requests ending with a model
 * turn (Gemini 4 Argon returns 400 "Requests ending with a model turn are not
 * supported"); the TT custom channel does not rewrite these, so senders must.
 */
export function geminiRejectsTrailingModelTurn(model: unknown): boolean {
  const gemini = parseGeminiModel(model);
  if (!gemini) return false;
  const [major, minor] = gemini.version;
  return major > 3 || (major === 3 && minor >= 6) || (major === 3 && minor === 5 && isGeminiFamily(gemini, 'flash-lite'));
}

/**
 * Tavern-proxy Gemini reasoning adaptation: Argon only accepts
 * low/medium/high; ultra is not a Gemini tier and maps to max elsewhere.
 */
export function adaptGeminiReasoningEffort(effort: string, model: unknown): string {
  const gemini = parseGeminiModel(model);
  if (gemini && gemini.version[0] === 4 && isGeminiFamily(gemini, 'argon')) {
    if (effort === 'minimal') return 'low';
    if (effort === 'xhigh' || effort === 'max' || effort === 'ultra') return 'high';
    return effort;
  }
  return effort === 'ultra' ? 'max' : effort;
}

/**
 * Rewrites a trailing plain-text `assistant` prefill message to `user` when the
 * model rejects trailing model turns. Applied after non-prefill support so the
 * rewrite is never swallowed by it.
 */
export function rewriteTrailingAssistantForGemini(
  messages: readonly AiChatMessage[],
  model: unknown,
): AiChatMessage[] {
  if (!geminiRejectsTrailingModelTurn(model) || messages.length === 0) {
    return messages.map(m => ({ ...m }));
  }
  const lastIndex = messages.length - 1;
  const last = messages[lastIndex];
  if (!last || last.role !== 'assistant' || last.toolCalls) {
    return messages.map(m => ({ ...m }));
  }
  return messages.map((m, index) => (index === lastIndex ? { ...m, role: 'user' as const } : { ...m }));
}

// ─── Native Tools: canonicalization & per-protocol conversion ───────────────

interface CanonicalTool {
  readonly name: string;
  readonly description?: string;
  readonly parameters?: unknown;
  readonly strict?: boolean;
}

function canonicalTools(tools: readonly AiToolDefinition[] | undefined): CanonicalTool[] {
  if (!Array.isArray(tools)) return [];
  const result: CanonicalTool[] = [];
  for (const tool of tools) {
    if (!isRecord(tool)) continue;
    const fn = isRecord(tool.function) ? tool.function : undefined;
    const name = typeof fn?.name === 'string' && fn.name.trim()
      ? fn.name.trim()
      : typeof tool.name === 'string' && tool.name.trim()
        ? tool.name.trim()
        : '';
    if (!name) continue;
    const description = typeof fn?.description === 'string'
      ? fn.description
      : typeof tool.description === 'string'
        ? tool.description
        : undefined;
    const parameters = fn && 'parameters' in fn ? fn.parameters : tool.parameters;
    const strict = typeof fn?.strict === 'boolean'
      ? fn.strict
      : typeof tool.strict === 'boolean'
        ? tool.strict
        : undefined;
    result.push({
      name,
      ...(description !== undefined ? { description } : {}),
      ...(parameters !== undefined ? { parameters } : {}),
      ...(strict !== undefined ? { strict } : {}),
    });
  }
  return result;
}

function toolChoiceName(choice: AiToolChoice | undefined): string | null {
  if (!isRecord(choice)) return null;
  if (isRecord(choice.function) && typeof choice.function.name === 'string' && choice.function.name.trim()) {
    return choice.function.name.trim();
  }
  if (typeof choice.name === 'string' && choice.name.trim()) {
    return choice.name.trim();
  }
  return null;
}

function makeToolCall(id: unknown, name: unknown, args: unknown): AiToolCall | null {
  if (typeof name !== 'string' || !name.trim()) return null;
  const argumentsText = typeof args === 'string' ? args : JSON.stringify(args ?? {});
  const callId = typeof id === 'string' && id.length > 0 ? id : undefined;
  return {
    ...(callId ? { id: callId } : {}),
    type: 'function',
    name: name.trim(),
    arguments: argumentsText,
    function: { name: name.trim(), arguments: argumentsText },
  };
}

function openAiToolDefinitions(tools: readonly CanonicalTool[]): Array<Record<string, unknown>> {
  return tools.map(tool => ({
    type: 'function',
    function: {
      name: tool.name,
      ...(tool.description !== undefined ? { description: tool.description } : {}),
      ...(tool.parameters !== undefined ? { parameters: tool.parameters } : {}),
      ...(tool.strict !== undefined ? { strict: tool.strict } : {}),
    },
  }));
}

function responsesToolDefinitions(tools: readonly CanonicalTool[]): Array<Record<string, unknown>> {
  return tools.map(tool => ({
    type: 'function',
    name: tool.name,
    ...(tool.description !== undefined ? { description: tool.description } : {}),
    parameters: tool.parameters ?? { type: 'object' },
    ...(tool.strict !== undefined ? { strict: tool.strict } : {}),
  }));
}

function claudeToolDefinitions(tools: readonly CanonicalTool[]): Array<Record<string, unknown>> {
  return tools.map(tool => ({
    name: tool.name,
    ...(tool.description !== undefined ? { description: tool.description } : {}),
    input_schema: tool.parameters ?? { type: 'object' },
  }));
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

function newRandomSessionUuid(): string {
  const cryptoObject: Crypto | undefined = globalThis.crypto;
  if (cryptoObject && typeof cryptoObject.randomUUID === 'function') {
    return cryptoObject.randomUUID();
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = Math.floor(Math.random() * 16);
    return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
  });
}

/**
 * Per-runtime OpenCode Go session ids (AI-08, master `OPENCODE_SESSION_IDS`):
 * one RANDOM UUID per (endpoint, namespace, model) for the lifetime of this
 * process/runtime — stable within a run for prompt-cache affinity, but never
 * a permanent deterministic UUID surviving restarts. Capped LRU-style at 64.
 */
const OPENCODE_SESSION_IDS = new Map<string, string>();

function resolveOpencodeSessionId(endpoint: string, namespace: string | undefined, model: string): string {
  const normalizedEndpoint = stripTrailingSlashes(endpoint).toLowerCase();
  const normalizedNamespace = normalizeNamespace(namespace);
  const normalizedModel = normalizeModelForSession(model);
  const key = `${normalizedEndpoint}\n${normalizedNamespace}\n${normalizedModel}`;
  const existing = OPENCODE_SESSION_IDS.get(key);
  if (existing !== undefined) {
    OPENCODE_SESSION_IDS.delete(key);
    OPENCODE_SESSION_IDS.set(key, existing);
    return existing;
  }
  const sessionId = newRandomSessionUuid();
  OPENCODE_SESSION_IDS.set(key, sessionId);
  if (OPENCODE_SESSION_IDS.size > 64) {
    const oldest = OPENCODE_SESSION_IDS.keys().next().value;
    if (oldest !== undefined) {
      OPENCODE_SESSION_IDS.delete(oldest);
    }
  }
  return sessionId;
}

/**
 * Returns a copy of `existingHeaders` with a per-runtime random
 * `x-opencode-session` UUID attached ONLY when `endpoint` is an OpenCode Go
 * endpoint and the caller did not already supply one (case-insensitive check).
 * AI-08: matching master, the id is random per runtime (memoized per
 * endpoint+namespace+model within the process), not deterministic across
 * restarts.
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

  result['x-opencode-session'] = resolveOpencodeSessionId(endpoint, namespace, model);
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

/** Extra scope inputs for the unique session header (AI-07). */
export interface UniqueSessionHeaderOptions {
  readonly characterCardKey?: string;
  readonly chatScope?: string;
  readonly callSource?: string;
  readonly isConnectionTest?: boolean;
}

function resolveUniqueSessionFeatureKey(
  namespace: string | undefined,
  options?: UniqueSessionHeaderOptions,
): string {
  const raw = (namespace ?? '').trim().toLowerCase();
  if (raw.startsWith('cont-')) return 'continuation';
  if (raw) return normalizeNamespace(raw) || raw;
  // AI-07: connection tests get their own feature key (master
  // `resolveUniqueSessionFeatureKey_ACU` returned 'connection-test').
  const callSource = (options?.callSource ?? '').trim().toLowerCase();
  if (options?.isConnectionTest === true || callSource === '连接测试' || callSource === 'connection-test') {
    return 'connection-test';
  }
  return 'default';
}

/**
 * AI-07 scope resolution (master `buildUniqueSessionId_ACU`): an explicit
 * session scope wins, then the current character-card key, then the chat
 * scope; the endpoint URL is only the last-resort legacy fallback when the
 * host supplied no character/chat scope at all.
 */
function resolveUniqueSessionScope(
  preset: Pick<ApiPresetConfig, 'endpoint'>,
  sessionScope?: string,
  options?: UniqueSessionHeaderOptions,
): string {
  const explicit = (sessionScope ?? '').trim();
  if (explicit) return explicit;
  const characterCardKey = (options?.characterCardKey ?? '').trim();
  if (characterCardKey) return characterCardKey;
  const chatScope = (options?.chatScope ?? '').trim();
  if (chatScope) return chatScope;
  return stripTrailingSlashes(preset.endpoint).toLowerCase() || 'global';
}

/**
 * Returns a copy of `existingHeaders` with a deterministic session UUID header
 * attached when `preset.uniqueSessionHeaderEnabled === true` and the caller
 * did not already supply the same header (case-insensitive). The UUID seed is
 * scoped by character/chat + feature + sub-scope (AI-07), so different
 * characters/chats on the same endpoint never share one session.
 */
export function buildUniqueSessionHeader(
  preset: Pick<ApiPresetConfig, 'endpoint' | 'model' | 'uniqueSessionHeaderEnabled' | 'uniqueSessionHeaderName'>,
  namespace: string | undefined,
  model: string,
  existingHeaders: Readonly<Record<string, string>>,
  sessionScope?: string,
  sessionSubScope?: string,
  options?: UniqueSessionHeaderOptions,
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

  const scope = resolveUniqueSessionScope(preset, sessionScope, options);
  const featureKey = resolveUniqueSessionFeatureKey(namespace, options);
  const subScope = (sessionSubScope ?? '').trim().toLowerCase();
  void model;
  result[headerName] = formatDeterministicUuid(
    `unbirthdb-session:v1\0${scope}\0${featureKey}\0${subScope}`,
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
    return messages.map(m => ({ ...m }));
  }
  return messages.map(m => {
    if (m.role.toLowerCase() === 'assistant' && !m.toolCalls && !m.toolCallId) {
      return {
        ...m,
        role: 'user' as const,
        content: `助手：\n${m.content}`,
      };
    }
    return { ...m };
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
  readonly sessionSubScope?: string;
  /** Character-card scope for the unique session header (AI-07). */
  readonly characterCardKey?: string;
  /** Chat scope for the unique session header (AI-07). */
  readonly chatScope?: string;
  /** Human-readable call source for unique-session feature keys (AI-07). */
  readonly callSource?: string;
  /** Marks connection-test calls; scopes the unique session header (AI-07). */
  readonly isConnectionTest?: boolean;
  /**
   * Explicit non-prefill override (AI-06): when set it wins over the preset
   * value; when unset the preset value is used (which the gateway may itself
   * have resolved from the legacy global flag).
   */
  readonly nonPrefillSupport?: boolean;
  /** Native tool definitions in (OpenAI nested) or flat shape; converted per protocol. */
  readonly tools?: readonly AiToolDefinition[];
  readonly toolChoice?: AiToolChoice;
  /** Injects `stream_options.include_usage` where the protocol supports it. */
  readonly includeStreamUsage?: boolean;
  /** OpenAI-compatible prompt cache key (`[A-Za-z0-9_-]` only). */
  readonly promptCacheKey?: string;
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
  readonly sessionSubScope?: string;
  readonly characterCardKey?: string;
  readonly chatScope?: string;
  readonly callSource?: string;
  readonly isConnectionTest?: boolean;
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
      options.sessionSubScope,
      {
        characterCardKey: options.characterCardKey,
        chatScope: options.chatScope,
        callSource: options.callSource,
        isConnectionTest: options.isConnectionTest,
      },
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

/** Strict `Key: Value` parser for the direct-send path: malformed lines throw instead of being silently dropped. */
export function parseHeaderLinesStrict(raw: string | undefined): Array<[string, string]> {
  if (typeof raw !== 'string' || !raw.trim()) {
    return [];
  }
  const headers: Array<[string, string]> = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const colon = trimmed.indexOf(':');
    if (colon < 1) {
      throw new Error(`附加请求标头格式无效（应为 Header: Value）：${trimmed.slice(0, 40)}`);
    }
    const key = trimmed.slice(0, colon).trim();
    if (!key) {
      throw new Error(`附加请求标头格式无效（应为 Header: Value）：${trimmed.slice(0, 40)}`);
    }
    headers.push([key, sanitizeHeaderValue(trimmed.slice(colon + 1))]);
  }
  return headers;
}

function finalizeDirectHeaders(
  defaults: Readonly<Record<string, string>>,
  preset: ApiPresetConfig,
  options: ProtocolRequestOptions,
): Record<string, string> {
  const fromRaw = Object.fromEntries(parseHeaderLinesStrict(preset.requestHeadersRaw));
  const merged = mergeHeaders(mergeHeaders(defaults, fromRaw), preset.customHeaders);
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
    options.sessionSubScope,
    {
      characterCardKey: options.characterCardKey,
      chatScope: options.chatScope,
      callSource: options.callSource,
      isConnectionTest: options.isConnectionTest,
    },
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

  // AI-17 (master composeCustomIncludeBody): a YAML sequence root merges
  // its record items instead of dropping every plugin field; a mapping
  // root merges directly. Non-record roots keep the raw user text.
  const userFields: Record<string, unknown> = {};
  if (Array.isArray(parsed)) {
    for (const item of parsed) {
      if (!isRecord(item)) continue;
      for (const [key, value] of Object.entries(item)) {
        userFields[key] = value;
      }
    }
  } else if (isRecord(parsed)) {
    for (const [key, value] of Object.entries(parsed)) {
      userFields[key] = value;
    }
  } else {
    return raw;
  }

  let changed = false;
  const merged: Record<string, unknown> = { ...userFields };
  for (const [key, value] of Object.entries(pluginFields)) {
    if (key === 'stream_options' && isRecord(value)) {
      // AI-17: plugin stream_options merge INTO the user's stream_options
      // (plugin wins per-field, e.g. include_usage) instead of being
      // dropped whenever the user already declared the key.
      const current = merged[key];
      const combined: Record<string, unknown> = {
        ...(isRecord(current) ? current : {}),
        ...value,
      };
      if (JSON.stringify(combined) !== JSON.stringify(current)) {
        merged[key] = combined;
        changed = true;
      }
      continue;
    }
    if (key === 'thinking' && Object.prototype.hasOwnProperty.call(merged, key)) {
      continue;
    }
    if (!Object.prototype.hasOwnProperty.call(merged, key)) {
      merged[key] = value;
      changed = true;
    }
  }
  if (!changed) {
    return raw;
  }
  return JSON.stringify(merged);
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
  let parsed: unknown;
  try {
    parsed = parseYaml(trimmed) as unknown;
  } catch {
    throw new Error('附加主体参数不是合法的 YAML，数据库直接发送未发出请求。');
  }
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
  throw new Error('附加主体参数必须是 YAML 对象，数据库直接发送未发出请求。');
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

const VALID_REASONING_EFFORT_VALUES: ReadonlySet<string> = new Set([
  'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'false', 'auto',
]);

/**
 * AI-01 (master api-call.ts): a missing/invalid reasoning effort falls back
 * to `'medium'`; an explicitly stored `'auto'` is honored (callers omit the
 * parameter for it). Presets normally arrive normalized, but direct callers
 * may hand-build one with an unset field.
 */
function resolveReasoningEffort(effort: ReasoningEffort): ReasoningEffort {
  const raw = typeof effort === 'string' ? effort.trim().toLowerCase() : '';
  if (!raw) {
    return 'medium';
  }
  return VALID_REASONING_EFFORT_VALUES.has(raw) ? (raw as ReasoningEffort) : 'medium';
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
    return { effort: adaptGeminiReasoningEffort(effort, model) };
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
    if (msg.toolCallId) {
      input.push({ type: 'function_call_output', call_id: msg.toolCallId, output: msg.content });
      continue;
    }
    if (msg.role === 'assistant') {
      if (msg.content.trim().length > 0) {
        input.push({
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: msg.content }],
        });
      }
      if (msg.toolCalls) {
        for (const call of msg.toolCalls) {
          input.push({
            type: 'function_call',
            ...(call.id ? { call_id: call.id, id: call.id } : {}),
            name: call.function.name,
            arguments: call.function.arguments,
          });
        }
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
  body.top_p = options.topP ?? preset.topP ?? 0.95;
  const effort = resolveReasoningEffort(preset.reasoningEffort);
  if (effort === 'false') {
    body.reasoning = { effort: 'none' };
  } else if (effort !== 'auto') {
    body.reasoning = { effort };
  }

  const tools = canonicalTools(options.tools);
  if (tools.length > 0) {
    body.tools = responsesToolDefinitions(tools);
    if (options.toolChoice !== undefined) {
      const name = toolChoiceName(options.toolChoice);
      body.tool_choice = name ? { type: 'function', name } : options.toolChoice;
    }
  }
  if (options.promptCacheKey && /^[A-Za-z0-9_-]+$/.test(options.promptCacheKey)) {
    body.prompt_cache_key = options.promptCacheKey;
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
    if (msg.toolCallId) {
      input.push({ type: 'function_result', tool_call_id: msg.toolCallId, content: [{ type: 'text', text: msg.content }] });
      continue;
    }
    if (msg.role === 'system') {
      if (msg.content.trim().length > 0) systemParts.push(msg.content.trim());
    } else if (msg.role === 'assistant') {
      if (msg.content.trim().length > 0) {
        input.push({ type: 'model_output', content: [{ type: 'text', text: msg.content }] });
      }
      if (msg.toolCalls) {
        for (const call of msg.toolCalls) {
          input.push({
            type: 'function_call',
            ...(call.id ? { id: call.id, call_id: call.id } : {}),
            name: call.function.name,
            arguments: call.function.arguments,
          });
        }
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
  const tools = canonicalTools(options.tools);
  if (tools.length > 0) {
    const forcedName = toolChoiceName(options.toolChoice);
    if (forcedName) {
      generationConfig.tool_choice = { type: 'function', name: forcedName };
    } else if (options.toolChoice === 'none' || options.toolChoice === 'auto') {
      generationConfig.tool_choice = options.toolChoice;
    } else if (options.toolChoice === 'required') {
      generationConfig.tool_choice = 'any';
    }
  }

  const body: Record<string, unknown> = {
    model: preset.model.replace(/^models\//, ''),
    input,
    // AI-09 (master direct-send.ts): Gemini Interactions requests never
    // store the interaction server-side.
    store: false,
    stream,
    ...(tools.length > 0 ? { tools: responsesToolDefinitions(tools) } : {}),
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
    messages: messages.map(m => {
      if (m.toolCallId) {
        return { role: 'tool', tool_call_id: m.toolCallId, content: m.content };
      }
      const base: Record<string, unknown> = { role: m.role, content: m.content };
      if (m.toolCalls && m.toolCalls.length > 0) {
        base.tool_calls = m.toolCalls.map(call => ({
          ...(call.id ? { id: call.id } : {}),
          type: 'function',
          function: { name: call.function.name, arguments: call.function.arguments },
        }));
      }
      return base;
    }),
    max_tokens: maxTokens,
    temperature,
    stream,
  };
  body.top_p = options.topP ?? preset.topP ?? 0.95;
  if (stream && options.includeStreamUsage === true) {
    body.stream_options = { include_usage: true };
  }

  const tools = canonicalTools(options.tools);
  if (tools.length > 0) {
    body.tools = openAiToolDefinitions(tools);
    if (options.toolChoice !== undefined) {
      body.tool_choice = options.toolChoice;
    }
  }
  if (options.promptCacheKey && /^[A-Za-z0-9_-]+$/.test(options.promptCacheKey)) {
    body.prompt_cache_key = options.promptCacheKey;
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
  type AnthropicBlock =
    | { type: 'text'; text: string }
    | { type: 'tool_use'; id: string; name: string; input: unknown }
    | { type: 'tool_result'; tool_use_id: string; content: string };
  const mergedMessages: Array<{ role: 'user' | 'assistant'; content: AnthropicBlock[] }> = [];
  const pushBlock = (role: 'user' | 'assistant', block: AnthropicBlock): void => {
    const last = mergedMessages[mergedMessages.length - 1];
    if (last && last.role === role) {
      last.content.push(block);
    } else {
      mergedMessages.push({ role, content: [block] });
    }
  };
  for (const message of rest) {
    if (message.toolCallId) {
      pushBlock('user', { type: 'tool_result', tool_use_id: message.toolCallId, content: message.content });
      continue;
    }
    if (message.content.length === 0 && !(message.toolCalls && message.toolCalls.length > 0)) continue;
    const role: 'user' | 'assistant' = message.role === 'assistant' ? 'assistant' : 'user';
    if (message.content.length > 0) {
      pushBlock(role, { type: 'text', text: message.content });
    }
    if (message.toolCalls) {
      for (const call of message.toolCalls) {
        let input: unknown = {};
        try {
          input = JSON.parse(call.function.arguments || '{}') as unknown;
        } catch {
          input = {};
        }
        pushBlock('assistant', {
          type: 'tool_use',
          id: call.id ?? '',
          name: call.function.name,
          input,
        });
      }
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

  // Modern Claude control (legacy `d681465c`): output_config.effort carries the
  // tier; OpenCode Go non-Claude models additionally need thinking: adaptive.
  const effort = resolveReasoningEffort(preset.reasoningEffort);
  if (effort === 'false') {
    body.thinking = { type: 'disabled' };
  } else if (effort !== 'auto') {
    const claudeEffort = effort === 'minimal' ? 'low' : effort === 'ultra' ? 'max' : effort;
    body.output_config = { effort: claudeEffort };
    if (isOpencodeGoEndpoint(preset.endpoint) && !/claude/i.test(model)) {
      body.thinking = { type: 'adaptive' };
    }
  }

  const tools = canonicalTools(options.tools);
  if (tools.length > 0) {
    body.tools = claudeToolDefinitions(tools);
    if (options.toolChoice !== undefined) {
      const name = toolChoiceName(options.toolChoice);
      if (name) {
        body.tool_choice = { type: 'tool', name };
      } else if (options.toolChoice === 'none') {
        body.tool_choice = { type: 'none' };
      } else if (options.toolChoice === 'required') {
        body.tool_choice = { type: 'any' };
      } else {
        body.tool_choice = { type: 'auto' };
      }
    }
  }

  // Legacy direct Claude: temperature only when != 1, else top_p when != 1
  // (new Claude models reject temperature + top_p together).
  if (Number.isFinite(temperature) && temperature !== 1) {
    body.temperature = temperature;
  } else {
    const topP = options.topP ?? preset.topP;
    if (topP !== undefined && Number.isFinite(topP) && topP !== 1) {
      body.top_p = topP;
    }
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
  type GeminiPart =
    | { text: string }
    | { functionCall: { name: string; args: unknown; id?: string } }
    | { functionResponse: { name?: string; response: { result: string }; id: string } };
  const contents: Array<{ role: 'user' | 'model'; parts: GeminiPart[] }> = [];
  const pushPart = (role: 'user' | 'model', part: GeminiPart): void => {
    const last = contents[contents.length - 1];
    if (last && last.role === role) {
      last.parts.push(part);
    } else {
      contents.push({ role, parts: [part] });
    }
  };
  for (const message of rest) {
    if (message.toolCallId) {
      pushPart('user', {
        functionResponse: { response: { result: message.content }, id: message.toolCallId },
      });
      continue;
    }
    const role: 'user' | 'model' = message.role === 'assistant' ? 'model' : 'user';
    if (message.content.length > 0) {
      pushPart(role, { text: message.content });
    }
    if (message.toolCalls) {
      for (const call of message.toolCalls) {
        let args: unknown = {};
        try {
          args = JSON.parse(call.function.arguments || '{}') as unknown;
        } catch {
          args = {};
        }
        pushPart('model', {
          functionCall: {
            name: call.function.name,
            args,
            ...(call.id ? { id: call.id } : {}),
          },
        });
      }
    }
  }

  const generationConfig: Record<string, unknown> = {
    maxOutputTokens: maxTokens,
    temperature,
  };
  generationConfig.topP = options.topP ?? preset.topP ?? 0.95;

  const effort = resolveReasoningEffort(preset.reasoningEffort);
  if (effort === 'false') {
    // Legacy: boolean false omits thinkingConfig entirely (Gemini 2.5 Pro
    // rejects thinkingBudget: 0; Gemini 3 uses thinkingLevel instead).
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

  const tools = canonicalTools(options.tools);
  if (tools.length > 0) {
    body.tools = [
      {
        function_declarations: tools.map(tool => ({
          name: tool.name,
          ...(tool.description !== undefined ? { description: tool.description } : {}),
          parameters: tool.parameters ?? { type: 'object' },
        })),
      },
    ];
    const mode =
      options.toolChoice === 'none'
        ? 'NONE'
        : options.toolChoice === 'required' || toolChoiceName(options.toolChoice)
          ? 'ANY'
          : options.toolChoice === 'auto'
            ? 'AUTO'
            : null;
    if (mode) {
      const name = toolChoiceName(options.toolChoice);
      body.toolConfig = {
        functionCallingConfig: { mode, ...(name ? { allowedFunctionNames: [name] } : {}) },
      };
    }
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

  assertSafePresetEndpoint(preset);

  let preparedMessages = applyNonPrefillSupport(
    messages,
    options.nonPrefillSupport ?? preset.nonPrefillSupport,
  );
  if (customApiFormat === 'gemini_generate_content' || customApiFormat === 'gemini_interactions') {
    preparedMessages = rewriteTrailingAssistantForGemini(preparedMessages, preset.model);
  }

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
    sessionSubScope: options.sessionSubScope,
    characterCardKey: options.characterCardKey,
    chatScope: options.chatScope,
    callSource: options.callSource,
    isConnectionTest: options.isConnectionTest,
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
  if (options.promptCacheKey && /^[A-Za-z0-9_-]+$/.test(options.promptCacheKey)) {
    extraPluginFields.prompt_cache_key = options.promptCacheKey;
  }
  if (stream && options.includeStreamUsage === true) {
    extraPluginFields.stream_options = { include_usage: true };
  }

  const includeBody = composeTavernIncludeBody(
    preset.bodyParams,
    preset,
    customApiFormat,
    options.expectJson,
    extraPluginFields,
  );

  const tavernTools = canonicalTools(options.tools);
  const body: Record<string, unknown> = {
    messages: preparedMessages.map(m => {
      if (m.toolCallId) {
        return { role: 'tool', tool_call_id: m.toolCallId, content: m.content };
      }
      const entry: Record<string, unknown> = { role: m.role, content: m.content };
      if (m.toolCalls && m.toolCalls.length > 0) {
        entry.tool_calls = m.toolCalls.map(call => ({
          ...(call.id ? { id: call.id } : {}),
          type: 'function',
          function: { name: call.function.name, arguments: call.function.arguments },
        }));
      }
      return entry;
    }),
    model: preset.model.replace(/^models\//, ''),
    max_tokens: maxTokens,
    temperature,
    top_p: options.topP ?? preset.topP ?? 0.95,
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
    ...(tavernTools.length > 0 ? { tools: openAiToolDefinitions(tavernTools) } : {}),
    ...(options.toolChoice !== undefined &&
    options.toolChoice !== null &&
    (typeof options.toolChoice === 'string' || typeof options.toolChoice === 'object')
      ? { tool_choice: options.toolChoice }
      : {}),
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
 * AI-10 actionable Chinese guidance for direct-send network/CORS failures
 * (master `directUnreachableHint_ACU`): tells the user the endpoint most
 * likely rejects browser-direct calls (CORS) and how to fall back to the
 * tavern relay instead of surfacing a raw `Failed to fetch`.
 */
export function directUnreachableHint(url: string, reason?: string): string {
  let host = url;
  try {
    host = new URL(url).host;
  } catch {
    host = url;
  }
  const detail = (reason ?? '').trim();
  const suffix = detail ? `（${detail}）` : '';
  return `数据库直接发送连不上 ${host}，该接口多半不允许网页直连（跨域），可改回「经酒馆转接发送」。${suffix}`;
}

/**
 * AI-13: extracts the tavern `custom_include_headers` lines from a built
 * tavern-proxy body into a plain header record for API-call LOGGING only
 * (the actual fetch to the tavern endpoint never sends these upstream
 * headers directly). Values stay raw here; the log store redacts secrets.
 */
export function extractCustomIncludeHeadersForLog(body: unknown): Record<string, string> {
  if (!isRecord(body)) {
    return {};
  }
  const raw = body['custom_include_headers'];
  const result: Record<string, string> = {};
  if (typeof raw === 'string') {
    for (const [key, value] of parseHeaderLines(raw)) {
      result[key] = value;
    }
    return result;
  }
  if (isRecord(raw)) {
    for (const [key, value] of Object.entries(raw)) {
      if (value !== null && value !== undefined) {
        result[key] = String(value);
      }
    }
  }
  return result;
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

  for (const [key, value] of parseHeaderLinesStrict(extraHeadersRaw)) {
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
  assertSafePresetEndpoint(preset);
  // Single routing source of truth: `protocol: 'custom'` presets carrying an
  // explicit `customApiFormat` dispatch exactly like native presets.
  const customFormat = resolveCustomApiFormat(preset);
  let preparedMessages = applyNonPrefillSupport(
    messages,
    options.nonPrefillSupport ?? preset.nonPrefillSupport,
  );
  if (
    customFormat === 'gemini_interactions' ||
    customFormat === 'gemini_generate_content' ||
    preset.protocol === 'gemini'
  ) {
    preparedMessages = rewriteTrailingAssistantForGemini(preparedMessages, preset.model);
  }
  if (customFormat === 'openai_responses') {
    return buildOpenAiResponsesRequest(preset, preparedMessages, options);
  }
  if (customFormat === 'gemini_interactions') {
    return buildGeminiInteractionsRequest(preset, preparedMessages, options);
  }
  if (customFormat === 'claude_messages') {
    return buildAnthropicRequest(preset, preparedMessages, options);
  }
  if (customFormat === 'gemini_generate_content') {
    return buildGeminiRequest(preset, preparedMessages, options);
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
  readonly toolCalls?: readonly AiToolCall[];
  readonly usage?: AiUsageMetadata;
  /** Normalized to `length | content_filter | tool_calls | stop` when derivable. */
  readonly finishReason?: string;
  /** Raw provider payload text (JSON or accumulated SSE), when the caller supplies it. */
  readonly rawText?: string;
}

export interface ParseProtocolResponseOptions {
  /** Connection tests may legitimately receive thinking-only/empty replies. */
  readonly allowEmpty?: boolean;
  readonly rawText?: string;
}

function finalizeParsedResponse(
  result: {
    content: string;
    reasoningContent?: string;
    toolCalls?: AiToolCall[];
    usage?: AiUsageMetadata;
    finishReason?: string;
  },
  options?: ParseProtocolResponseOptions,
): ParsedProtocolResponse {
  const toolCalls = result.toolCalls && result.toolCalls.length > 0 ? result.toolCalls : undefined;
  const normalizedFinish = normalizeFinishReason(result.finishReason);
  if (normalizedFinish && INCOMPLETE_FINISH_REASONS.has(normalizedFinish)) {
    throw new ProviderResponseError('模型输出不完整（因长度限制或安全过滤被截断）', {
      status: 502,
      retryable: true,
      providerMessage: `finish_reason=${result.finishReason ?? normalizedFinish}`,
    });
  }
  if (!result.content && !toolCalls && options?.allowEmpty !== true) {
    throw new ProviderResponseError('响应内容为空（模型未返回正文或工具调用）', {
      status: 502,
      retryable: true,
      providerMessage: 'empty assistant response',
    });
  }
  const finishReason = toolCalls && (!normalizedFinish || normalizedFinish === 'stop')
    ? 'tool_calls'
    : normalizedFinish ?? result.finishReason;
  return {
    content: result.content,
    ...(result.reasoningContent ? { reasoningContent: result.reasoningContent } : {}),
    ...(toolCalls ? { toolCalls } : {}),
    ...(result.usage ? { usage: result.usage } : {}),
    ...(finishReason ? { finishReason } : {}),
    ...(options?.rawText !== undefined ? { rawText: options.rawText } : {}),
  };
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
  // AI-14 (master direct-send/prompt-builder): cache-WRITE tokens from
  // Anthropic `cache_creation_input_tokens` and compatible spellings.
  const cacheWriteTokens = firstInt(
    raw.cache_creation_input_tokens,
    raw.cache_write_input_tokens,
    raw.cache_write_tokens,
    promptDetails?.cache_creation_tokens,
    promptDetails?.cache_write_tokens,
    inputDetails?.cache_creation_tokens,
    inputDetails?.cache_write_tokens,
  );

  if (
    promptTokens === undefined &&
    completionTokens === undefined &&
    totalTokens === undefined &&
    reasoningTokens === undefined &&
    cachedPromptTokens === undefined &&
    cacheWriteTokens === undefined
  ) {
    return undefined;
  }

  return {
    ...(promptTokens !== undefined ? { promptTokens } : {}),
    ...(completionTokens !== undefined ? { completionTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
    ...(cachedPromptTokens !== undefined ? { cachedPromptTokens } : {}),
    ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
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
  const cacheWriteTokens = next.cacheWriteTokens ?? base.cacheWriteTokens;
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
    ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
  };
}

/**
 * Parses a non-streaming JSON response from OpenAI/custom, Anthropic, or Gemini.
 * Throws `ProviderResponseError` if the payload encodes an upstream error.
 */
export function parseProtocolJsonResponse(
  protocol: ApiProtocolFormat,
  json: unknown,
  options?: ParseProtocolResponseOptions,
): ParsedProtocolResponse {
  const embeddedError = detectEmbeddedProviderError(json);
  if (embeddedError) {
    throw embeddedError;
  }
  if (!isRecord(json)) {
    return finalizeParsedResponse({ content: '' }, options);
  }

  if (protocol === 'anthropic') {
    let content = '';
    let reasoningContent = '';
    const toolCalls: AiToolCall[] = [];
    if (Array.isArray(json.content)) {
      for (const block of json.content) {
        if (!isRecord(block)) continue;
        if (block.type === 'text' && typeof block.text === 'string') {
          content += block.text;
        } else if (block.type === 'thinking' && typeof block.thinking === 'string') {
          reasoningContent += block.thinking;
        } else if (block.type === 'tool_use') {
          const call = makeToolCall(block.id, block.name, block.input);
          if (call) toolCalls.push(call);
        }
      }
    }
    const usage = extractUsageMetadata(json.usage);
    const finishReason = typeof json.stop_reason === 'string' ? json.stop_reason : undefined;
    return finalizeParsedResponse(
      {
        content,
        ...(reasoningContent ? { reasoningContent } : {}),
        ...(toolCalls.length ? { toolCalls } : {}),
        ...(usage ? { usage } : {}),
        ...(finishReason ? { finishReason } : {}),
      },
      options,
    );
  }

  if (protocol === 'gemini') {
    let content = '';
    let reasoningContent = '';
    const steps = Array.isArray(json.steps)
      ? json.steps
      : Array.isArray(json.outputs)
        ? json.outputs
        : null;
    const stepToolCalls: AiToolCall[] = [];
    if (steps && !Array.isArray(json.candidates)) {
      for (const step of steps) {
        if (!isRecord(step)) continue;
        if (step.type === 'model_output') {
          content += textFromContent(step.content);
        } else if (step.type === 'text' && typeof step.text === 'string') {
          content += step.text;
        } else if (step.type === 'function_call') {
          const call = makeToolCall(
            step.id ?? step.call_id,
            step.name,
            step.arguments ?? step.args ?? step.input,
          );
          if (call) stepToolCalls.push(call);
        }
      }
      const usage = extractUsageMetadata(json.usage);
      const finishReason =
        json.status === 'incomplete' || json.status === 'requires_continuation'
          ? 'length'
          : typeof json.status === 'string'
            ? json.status
            : undefined;
      return finalizeParsedResponse(
        {
          content,
          ...(stepToolCalls.length ? { toolCalls: stepToolCalls } : {}),
          ...(usage ? { usage } : {}),
          ...(finishReason ? { finishReason } : {}),
        },
        options,
      );
    }

    const candidates = Array.isArray(json.candidates) ? json.candidates : [];
    const firstCandidate = isRecord(candidates[0]) ? candidates[0] : undefined;
    const candidateContent = isRecord(firstCandidate?.content) ? firstCandidate.content : undefined;
    const parts = Array.isArray(candidateContent?.parts) ? candidateContent.parts : [];
    const toolCalls: AiToolCall[] = [];
    for (const part of parts) {
      if (!isRecord(part)) continue;
      const fnCall = isRecord(part.functionCall) ? part.functionCall : isRecord(part.function_call) ? part.function_call : undefined;
      if (fnCall) {
        const call = makeToolCall(fnCall.id, fnCall.name, fnCall.args ?? fnCall.arguments);
        if (call) toolCalls.push(call);
        continue;
      }
      if (typeof part.text !== 'string') continue;
      if (part.thought === true) {
        reasoningContent += part.text;
      } else {
        content += part.text;
      }
    }
    const usage = extractUsageMetadata(json.usageMetadata);
    const promptFeedback = isRecord(json.promptFeedback) ? json.promptFeedback : undefined;
    const blockReason =
      typeof promptFeedback?.blockReason === 'string' && promptFeedback.blockReason !== 'BLOCK_REASON_UNSPECIFIED'
        ? promptFeedback.blockReason
        : undefined;
    const finishReason = blockReason
      ? 'content_filter'
      : typeof firstCandidate?.finishReason === 'string'
        ? firstCandidate.finishReason
        : undefined;
    return finalizeParsedResponse(
      {
        content,
        ...(reasoningContent ? { reasoningContent } : {}),
        ...(toolCalls.length ? { toolCalls } : {}),
        ...(usage ? { usage } : {}),
        ...(finishReason ? { finishReason } : {}),
      },
      options,
    );
  }

  // OpenAI / custom (supports both chat completions and Responses API payloads)
  if (!Array.isArray(json.choices) && (Array.isArray(json.output) || typeof json.output_text === 'string')) {
    let content = '';
    let reasoningContent = '';
    let refused = false;
    const toolCalls: AiToolCall[] = [];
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
            if (!isRecord(part)) continue;
            if ((part.type === 'output_text' || part.type === 'text') && typeof part.text === 'string') {
              content += part.text;
            } else if (part.type === 'refusal') {
              refused = true;
            }
          }
        } else if (item.type === 'function_call') {
          const call = makeToolCall(item.call_id ?? item.id, item.name, item.arguments);
          if (call) toolCalls.push(call);
        }
      }
    }
    if (!content && typeof json.output_text === 'string') {
      content = json.output_text;
    }
    const usage = extractUsageMetadata(json.usage);
    const incompleteDetails = isRecord(json.incomplete_details) ? json.incomplete_details : undefined;
    const finishReason = refused || incompleteDetails?.reason === 'content_filter'
      ? 'content_filter'
      : json.status === 'incomplete'
        ? 'length'
        : 'stop';
    return finalizeParsedResponse(
      {
        content,
        ...(reasoningContent ? { reasoningContent } : {}),
        ...(toolCalls.length ? { toolCalls } : {}),
        ...(usage ? { usage } : {}),
        finishReason,
      },
      options,
    );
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
  const toolCalls: AiToolCall[] = [];
  if (message && Array.isArray(message.tool_calls)) {
    for (const rawCall of message.tool_calls) {
      if (!isRecord(rawCall)) continue;
      const fn = isRecord(rawCall.function) ? rawCall.function : undefined;
      const call = makeToolCall(rawCall.id, fn?.name ?? rawCall.name, fn?.arguments ?? rawCall.arguments);
      if (call) toolCalls.push(call);
    }
  }
  const usage = extractUsageMetadata(json.usage);
  const finishReason =
    typeof firstChoice?.finish_reason === 'string' ? firstChoice.finish_reason : undefined;

  return finalizeParsedResponse(
    {
      content,
      ...(reasoningContent ? { reasoningContent } : {}),
      ...(toolCalls.length ? { toolCalls } : {}),
      ...(usage ? { usage } : {}),
      ...(finishReason ? { finishReason } : {}),
    },
    options,
  );
}

/**
 * Parses an SSE streaming `Response` across OpenAI/custom, OpenAI Responses,
 * Anthropic, Gemini generateContent, and Gemini Interactions.
 * Calls `onToken` for each decoded text delta chunk as it arrives.
 */
export interface ParseSseStreamOptions {
  readonly customApiFormat?: string;
  readonly allowEmpty?: boolean;
  /** Include the accumulated raw SSE text on the result (gateway call logging). */
  readonly includeRawText?: boolean;
  /** Called for every raw chunk read; stream callers re-arm idle timeouts from it. */
  readonly onProgress?: () => void;
}

interface AssemblingToolCall {
  id?: string;
  name: string;
  arguments: string;
}

export async function parseProtocolSseStream(
  protocol: ApiProtocolFormat,
  response: Response,
  onToken?: (chunk: string) => void,
  customApiFormatOrOptions?: string | ParseSseStreamOptions,
): Promise<ParsedProtocolResponse> {
  const streamOptions: ParseSseStreamOptions =
    typeof customApiFormatOrOptions === 'string'
      ? { customApiFormat: customApiFormatOrOptions }
      : customApiFormatOrOptions ?? {};
  const customApiFormat = streamOptions.customApiFormat;
  const allowEmpty = streamOptions.allowEmpty === true;

  if (!response.body) {
    return finalizeParsedResponse({ content: '' }, { allowEmpty });
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8');

  let buffer = '';
  let rawText = '';
  let currentEvent = '';
  let content = '';
  let reasoningContent = '';
  let usage: AiUsageMetadata | undefined;
  let finishReason: string | undefined;
  let stopped = false;
  let sawTerminal = false;
  const openAiToolParts = new Map<number, AssemblingToolCall>();
  const anthropicToolBlocks = new Map<number, AssemblingToolCall>();
  const responsesToolCallsByKey = new Map<string, AssemblingToolCall>();
  const directToolCalls: AiToolCall[] = [];

  const registerResponsesToolCall = (
    key: string | undefined,
    id: unknown,
    name: unknown,
    args: unknown,
  ): AssemblingToolCall | undefined => {
    const resolvedKey = key && key.length > 0 ? key : typeof id === 'string' && id.length > 0 ? id : '';
    if (!resolvedKey) return undefined;
    let entry = responsesToolCallsByKey.get(resolvedKey);
    if (!entry && typeof id === 'string' && id.length > 0) {
      entry = responsesToolCallsByKey.get(id);
    }
    if (!entry) {
      entry = {
        ...(typeof id === 'string' && id.length > 0 ? { id } : {}),
        name: typeof name === 'string' ? name : '',
        arguments: typeof args === 'string' ? args : args !== undefined ? JSON.stringify(args ?? {}) : '',
      };
      responsesToolCallsByKey.set(resolvedKey, entry);
      if (typeof id === 'string' && id.length > 0) {
        responsesToolCallsByKey.set(id, entry);
      }
      return entry;
    }
    responsesToolCallsByKey.set(resolvedKey, entry);
    if (typeof id === 'string' && id.length > 0) {
      if (!entry.id) entry.id = id;
      responsesToolCallsByKey.set(id, entry);
    }
    if (typeof name === 'string' && name.length > 0 && !entry.name) entry.name = name;
    if (typeof args === 'string' && args.length > 0 && entry.arguments.length === 0) entry.arguments = args;
    return entry;
  };

  const collectToolCalls = (): AiToolCall[] => {
    const calls: AiToolCall[] = [...directToolCalls];
    const pushAssembled = (entry: AssemblingToolCall): void => {
      const call = makeToolCall(entry.id, entry.name, entry.arguments);
      if (call) calls.push(call);
    };
    for (const entry of openAiToolParts.values()) pushAssembled(entry);
    for (const entry of anthropicToolBlocks.values()) pushAssembled(entry);
    const seen = new Set<AssemblingToolCall>();
    for (const entry of responsesToolCallsByKey.values()) {
      if (seen.has(entry)) continue;
      seen.add(entry);
      pushAssembled(entry);
    }
    return calls;
  };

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
        sawTerminal = true;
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
      if (
        eventType === 'response.output_item.added' ||
        eventType === 'response.output_item.done'
      ) {
        const item = isRecord(parsed.item) ? parsed.item : undefined;
        if (item?.type === 'function_call') {
          const key =
            typeof parsed.output_index === 'number'
              ? `idx:${parsed.output_index}`
              : typeof item.call_id === 'string'
                ? item.call_id
                : typeof item.id === 'string'
                  ? item.id
                  : undefined;
          registerResponsesToolCall(key, item.call_id ?? item.id, item.name, item.arguments);
        }
        return;
      }
      if (eventType === 'response.function_call_arguments.delta') {
        const key =
          typeof parsed.item_id === 'string'
            ? parsed.item_id
            : typeof parsed.output_index === 'number'
              ? `idx:${parsed.output_index}`
              : undefined;
        const existing = key ? responsesToolCallsByKey.get(key) : undefined;
        if (existing && typeof parsed.delta === 'string') {
          existing.arguments += parsed.delta;
        } else if (typeof parsed.delta === 'string') {
          const entry = registerResponsesToolCall(key, parsed.item_id, undefined, parsed.delta);
          if (entry && entry.arguments !== parsed.delta) entry.arguments += parsed.delta;
        }
        return;
      }
      if (eventType === 'response.function_call_arguments.done') {
        const key =
          typeof parsed.item_id === 'string'
            ? parsed.item_id
            : typeof parsed.output_index === 'number'
              ? `idx:${parsed.output_index}`
              : undefined;
        const entry = registerResponsesToolCall(key, parsed.item_id, parsed.name, parsed.arguments);
        if (entry && typeof parsed.arguments === 'string') entry.arguments = parsed.arguments;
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
        if (respObj && Array.isArray(respObj.output) && responsesToolCallsByKey.size === 0) {
          for (const item of respObj.output) {
            if (!isRecord(item) || item.type !== 'function_call') continue;
            const call = makeToolCall(item.call_id ?? item.id, item.name, item.arguments);
            if (call) directToolCalls.push(call);
          }
        }
        const details = isRecord(respObj?.incomplete_details) ? respObj.incomplete_details : undefined;
        if (details?.reason === 'content_filter') {
          finishReason = 'content_filter';
        }
        sawTerminal = true;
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
      eventType === 'interaction.incomplete' ||
      eventType === 'step.start' ||
      eventType === 'step.delta'
    ) {
      if (eventType === 'content.delta') {
        const delta = isRecord(parsed.delta) ? parsed.delta : undefined;
        if (delta?.type === 'function_call') {
          const call = makeToolCall(
            delta.id ?? delta.call_id,
            delta.name,
            delta.arguments ?? delta.args,
          );
          if (call) {
            directToolCalls.push(call);
          } else if (typeof delta.arguments === 'string' && delta.arguments.length > 0) {
            const entry = registerResponsesToolCall(
              typeof delta.id === 'string' ? delta.id : 'interactions-tool',
              delta.id ?? delta.call_id,
              delta.name,
              delta.arguments,
            );
            void entry;
          }
        } else if (delta?.type === 'text' && typeof delta.text === 'string' && delta.text.length > 0) {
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
        } else if (step?.type === 'function_call') {
          registerResponsesToolCall(
            typeof step.id === 'string' ? step.id : typeof step.call_id === 'string' ? step.call_id : 'interactions-tool',
            step.id ?? step.call_id,
            step.name,
            step.arguments ?? step.args,
          );
        }
        return;
      }
      if (eventType === 'step.delta') {
        const delta = isRecord(parsed.delta) ? parsed.delta : undefined;
        if (delta?.type === 'function_call') {
          const key =
            typeof delta.id === 'string'
              ? delta.id
              : typeof delta.call_id === 'string'
                ? delta.call_id
                : 'interactions-tool';
          const existing = responsesToolCallsByKey.get(key);
          const fragment =
            typeof delta.arguments === 'string'
              ? delta.arguments
              : typeof delta.text === 'string'
                ? delta.text
                : undefined;
          if (existing) {
            if (fragment) existing.arguments += fragment;
            if (typeof delta.name === 'string' && !existing.name) existing.name = delta.name;
          } else {
            registerResponsesToolCall(key, delta.id ?? delta.call_id, delta.name, fragment ?? delta.args);
          }
        } else if (delta?.type === 'text' && typeof delta.text === 'string' && delta.text.length > 0) {
          content += delta.text;
          onToken?.(delta.text);
        } else if (delta?.type === 'thought' && typeof delta.text === 'string' && delta.text.length > 0) {
          reasoningContent += delta.text;
        }
        return;
      }
      if (eventType === 'interaction.incomplete') {
        finishReason = 'length';
        sawTerminal = true;
        stopped = true;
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
        // Mirror OpenAI Responses `response.completed`: when no delta ever
        // assembled a tool call, harvest `function_call` items carried on
        // the terminal payload (`outputs`/`steps` of the interaction or of
        // the event itself).
        if (directToolCalls.length === 0 && responsesToolCallsByKey.size === 0) {
          const containers: Array<Record<string, unknown>> = [];
          if (interaction) containers.push(interaction);
          containers.push(parsed);
          const seenCalls = new Set<string>();
          const harvest = (item: unknown): void => {
            if (!isRecord(item) || item.type !== 'function_call') return;
            const call = makeToolCall(
              item.id ?? item.call_id,
              item.name,
              item.arguments ?? item.args,
            );
            if (!call) return;
            const dedupeKey = JSON.stringify([call.id ?? '', call.name, call.arguments]);
            if (seenCalls.has(dedupeKey)) return;
            seenCalls.add(dedupeKey);
            directToolCalls.push(call);
          };
          for (const container of containers) {
            for (const field of ['outputs', 'steps'] as const) {
              const items = container[field];
              if (!Array.isArray(items)) continue;
              for (const item of items) {
                harvest(item);
                if (isRecord(item) && Array.isArray(item.content)) {
                  for (const block of item.content) harvest(block);
                }
              }
            }
          }
        }
        sawTerminal = true;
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
      } else if (eventType === 'content_block_start') {
        const block = isRecord(parsed.content_block) ? parsed.content_block : undefined;
        const blockIndex = typeof parsed.index === 'number' ? parsed.index : anthropicToolBlocks.size;
        if (block?.type === 'tool_use') {
          anthropicToolBlocks.set(blockIndex, {
            ...(typeof block.id === 'string' && block.id.length > 0 ? { id: block.id } : {}),
            name: typeof block.name === 'string' ? block.name : '',
            arguments:
              block.input !== undefined && !(isRecord(block.input) && Object.keys(block.input).length === 0)
                ? JSON.stringify(block.input)
                : '',
          });
        }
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
        } else if (
          delta?.type === 'input_json_delta' &&
          typeof delta.partial_json === 'string' &&
          delta.partial_json.length > 0
        ) {
          const blockIndex = typeof parsed.index === 'number' ? parsed.index : 0;
          let entry = anthropicToolBlocks.get(blockIndex);
          if (!entry) {
            entry = { name: '', arguments: '' };
            anthropicToolBlocks.set(blockIndex, entry);
          }
          entry.arguments += delta.partial_json;
        }
      } else if (eventType === 'message_delta') {
        const delta = isRecord(parsed.delta) ? parsed.delta : undefined;
        if (typeof delta?.stop_reason === 'string') {
          finishReason = delta.stop_reason;
          sawTerminal = true;
        }
        usage = mergeUsage(usage, extractUsageMetadata(parsed.usage));
      } else if (eventType === 'message_stop') {
        sawTerminal = true;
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
        if (!isRecord(part)) continue;
        const fnCall = isRecord(part.functionCall) ? part.functionCall : isRecord(part.function_call) ? part.function_call : undefined;
        if (fnCall) {
          const call = makeToolCall(fnCall.id, fnCall.name, fnCall.args ?? fnCall.arguments);
          if (call) directToolCalls.push(call);
          continue;
        }
        if (typeof part.text !== 'string' || part.text.length === 0) continue;
        if (part.thought === true) {
          reasoningContent += part.text;
        } else {
          content += part.text;
          onToken?.(part.text);
        }
      }
      if (typeof firstCandidate?.finishReason === 'string') {
        finishReason = firstCandidate.finishReason;
        sawTerminal = true;
      }
      const promptFeedback = isRecord(parsed.promptFeedback) ? parsed.promptFeedback : undefined;
      if (
        typeof promptFeedback?.blockReason === 'string' &&
        promptFeedback.blockReason !== 'BLOCK_REASON_UNSPECIFIED'
      ) {
        finishReason = 'content_filter';
        sawTerminal = true;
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
    if (delta && Array.isArray(delta.tool_calls)) {
      delta.tool_calls.forEach((rawCall: unknown, position: number) => {
        if (!isRecord(rawCall)) return;
        const fn = isRecord(rawCall.function) ? rawCall.function : undefined;
        const index =
          typeof rawCall.index === 'number' && Number.isFinite(rawCall.index) ? rawCall.index : position;
        let entry = openAiToolParts.get(index);
        if (!entry) {
          entry = { name: '', arguments: '' };
          openAiToolParts.set(index, entry);
        }
        if (typeof rawCall.id === 'string' && rawCall.id.length > 0 && !entry.id) entry.id = rawCall.id;
        if (typeof fn?.name === 'string' && fn.name.length > 0 && !entry.name) entry.name = fn.name;
        if (typeof fn?.arguments === 'string') entry.arguments += fn.arguments;
        else if (fn && 'arguments' in fn && fn.arguments !== undefined) {
          entry.arguments += JSON.stringify(fn.arguments ?? {});
        }
      });
    }
    if (typeof firstChoice?.finish_reason === 'string') {
      finishReason = firstChoice.finish_reason;
      sawTerminal = true;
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
        const tail = decoder.decode();
        rawText += tail;
        buffer += tail;
        processBuffer(true);
        break;
      }
      try {
        streamOptions.onProgress?.();
      } catch {
        // Progress observers must not break stream parsing.
      }
      const decoded = decoder.decode(value, { stream: true });
      rawText += decoded;
      buffer += decoded;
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

  if (!sawTerminal) {
    throw new ProviderResponseError('流式响应未收到结束标记（可能被网络中断或截断）', {
      status: 502,
      retryable: true,
      providerMessage: 'stream ended without terminal marker',
    });
  }

  const toolCalls = collectToolCalls();
  return finalizeParsedResponse(
    {
      content,
      ...(reasoningContent ? { reasoningContent } : {}),
      ...(toolCalls.length ? { toolCalls } : {}),
      ...(usage ? { usage } : {}),
      ...(finishReason ? { finishReason } : {}),
    },
    {
      allowEmpty,
      rawText: streamOptions.includeRawText === true && rawText.length > 0 ? rawText : undefined,
    },
  );
}
