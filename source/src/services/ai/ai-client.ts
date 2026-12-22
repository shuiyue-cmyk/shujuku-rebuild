/**
 * Unified AI client: resolves presets into requests, applies session/model
 * compatibility rules, dispatches through the AI gateway, logs every attempt
 * (sanitized), and handles retry/timeout/abort plus response extraction.
 */

import { parse as parseYaml } from 'yaml';
import { DEBUG_LAST_API_BODY_AT_GLOBAL, DEBUG_LAST_API_BODY_GLOBAL, CHAT_IDENTITY_FALLBACK } from '../../core/constants';
import type {
  AiCompletionRequest,
  AiCompletionResponse,
  AiToolCall,
  AiToolDefinition,
  ApiConfig,
  ApiConnectionTestResult,
  ApiProviderType,
  ApiSendChannel,
  ChatCompletionMessage,
  ChatMessageRole,
  ReasoningEffort,
} from '../../core/types/ai';
import {
  abortableDelay,
  combineAbortSignals,
  createAbortError,
  isAbortError,
  throwIfAborted,
} from '../../core/utils/abort';
import { extractJsonFromText } from '../../core/utils/json';
import { isDebugEnabled, logDebug, logWarn, maskSensitiveText } from '../../core/utils/logger';
import { sha256Hex } from '../../core/utils/sha256';
import { extractXmlTagContent } from '../../core/utils/text';
import { getCharacterAvatar, getCurrentCharacterName } from '../../data/gateways/character-gateway';
import { getHostContextSnapshot } from '../../data/gateways/host-state-gateway';
import {
  isAiGatewayError,
  resolveDirectEndpoint,
  sendDirectCompletion,
  sendTavernCompletion,
  type AiCompletionTransportResult,
  type DirectApiProtocol,
  type TavernCompletionOptions,
} from '../../data/gateways/ai-gateway';
import {
  normalizeApiConfig,
  normalizeApiSendChannel,
  normalizeCustomApiFormat,
  resolveEffectiveApiConfig,
  resolveUniqueSessionHeaderName,
  type ApiPresetSettingsSource,
  type ResolveApiConfigOptions,
  type ResolvedApiConfig,
} from './api-presets';
import {
  apiCallLogger,
  resolveApiCallSourceLabel,
  sanitizeApiCallBodyValue,
  sanitizeApiHeaderValue,
  type ApiCallLogger,
} from './call-logger';
import { withExtraPrompts } from './prompt-builder';

// ── Errors & retry classification ──────────────────────────────────────────

export function createTimeoutError(message = '请求超时，已中断。'): Error {
  const error = new Error(message);
  error.name = 'TimeoutError';
  return error;
}

export class RetryableAiResponseError extends Error {
  readonly code = 'empty_or_invalid_api_response';
  readonly rawResponse: string;
  readonly continuationExhausted: boolean;

  constructor(message = 'API响应格式不正确或内容为空。', rawResponse = '', continuationExhausted = false) {
    super(message);
    this.name = 'RetryableAiResponseError';
    this.rawResponse = rawResponse;
    this.continuationExhausted = continuationExhausted;
  }
}

const RETRYABLE_NETWORK_CODES = /^(?:ECONNREFUSED|ECONNRESET|ECONNABORTED|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|EPIPE|EHOSTUNREACH|ENETUNREACH|ENETDOWN|UND_ERR_[A-Z_]+)$/;
const RETRYABLE_NETWORK_TEXT = /failed to fetch|fetch failed|load failed|networkerror|network ?error|net::err_|\btimeout\b|timed out|connection reset|socket hang up|other side closed|\bterminated\b|econnrefused|econnreset|econnaborted|enotfound|eai_again|etimedout|epipe|ehostunreach|enetunreach|network connection was lost|internet connection appears to be offline|could not connect to the server|hostname could not be found|error sending request|connection closed before|connection refused|dns error|tcp connect error/i;

function readErrorCode(value: unknown): string {
  if (!value || typeof value !== 'object') return '';
  const code = (value as { code?: unknown }).code;
  return typeof code === 'string' ? code.toUpperCase() : '';
}

function readErrorStatus(error: unknown): number | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const record = error as { status?: unknown; httpStatus?: unknown };
  for (const value of [record.status, record.httpStatus]) {
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value;
  }
  return undefined;
}

/** Only transient transport/status failures are retryable; aborts and provider errors never are. */
export function isRetryableAiError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const candidate = error as { name?: unknown; message?: unknown; status?: unknown; httpStatus?: unknown; cause?: unknown };
  const name = String(candidate.name || '');
  if (name === 'AbortError') return false;
  if (name === 'ProviderResponseError_ACU' || name === 'ProviderResponseError') return false;
  if (isAiGatewayError(error)) {
    if (error.kind === 'provider' || error.kind === 'invalid_request' || error.kind === 'host_unavailable') return false;
    if (typeof error.httpStatus === 'number' && Number.isFinite(error.httpStatus)) {
      const status = error.httpStatus;
      return status === 408 || status === 429 || (status >= 500 && status <= 599);
    }
    if (error.kind === 'network') return true;
  }
  if (name === 'TimeoutError') return true;
  const status = readErrorStatus(error);
  if (status !== undefined) return status === 408 || status === 429 || (status >= 500 && status <= 599);
  if (RETRYABLE_NETWORK_CODES.test(readErrorCode(error)) || RETRYABLE_NETWORK_CODES.test(readErrorCode(candidate.cause))) {
    return true;
  }
  const cause = candidate.cause && typeof candidate.cause === 'object'
    ? String((candidate.cause as { message?: unknown }).message || '')
    : '';
  return RETRYABLE_NETWORK_TEXT.test(`${String(candidate.message || '')} ${cause}`);
}

// ── Endpoint / auth helpers ────────────────────────────────────────────────

function hostnameOf(url: unknown): string {
  try {
    return new URL(String(url)).hostname.toLowerCase();
  } catch {
    return '';
  }
}

export function usesGoogleGeminiApiKey(url: unknown, format: unknown): boolean {
  if (format !== 'gemini_interactions' && format !== 'gemini_generate_content') return false;
  return hostnameOf(url) === 'generativelanguage.googleapis.com';
}

export function usesAnthropicApiKey(url: unknown): boolean {
  return hostnameOf(url) === 'api.anthropic.com';
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// ── OpenCode Go session header ─────────────────────────────────────────────

const OPENCODE_SESSION_IDS = new Map<string, string>();

export function isOpencodeGoEndpoint(url: unknown): boolean {
  try {
    const parsed = new URL(String(url || ''));
    const host = parsed.hostname.toLowerCase();
    if (host !== 'opencode.ai' && !host.endsWith('.opencode.ai')) return false;
    return /\/(?:zen|inference)\/go(\/|$)/.test(parsed.pathname);
  } catch {
    return false;
  }
}

function newOpencodeSessionId(): string {
  try {
    const cryptoObj = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
    if (cryptoObj && typeof cryptoObj.randomUUID === 'function') return cryptoObj.randomUUID();
  } catch {
    // Fall through to random UUID assembly.
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (char) => {
    const value = Math.floor(Math.random() * 16);
    return (char === 'x' ? value : (value & 0x3) | 0x8).toString(16);
  });
}

export function normalizeOpencodeSessionNamespace(value: unknown): string {
  const raw = String(value || '').trim().toLowerCase();
  return /^[a-z0-9][a-z0-9_-]{0,63}$/.test(raw) ? raw : '';
}

export function normalizeOpencodeSessionModel(value: unknown): string {
  const raw = String(value || '').trim().toLowerCase().replace(/^models\//, '');
  return raw.length <= 128 ? raw : '';
}

export function withOpencodeSessionHeader(
  headersText: string,
  url: unknown,
  namespace?: unknown,
  model?: unknown,
): string {
  const base = String(headersText || '');
  if (!isOpencodeGoEndpoint(url)) return base;
  if (/^[ \t]*x-opencode-session\s*:/im.test(base)) return base;
  const namespacePart = normalizeOpencodeSessionNamespace(namespace);
  const modelPart = normalizeOpencodeSessionModel(model);
  const key = `${String(url).trim().replace(/\/+$/, '').toLowerCase()}\n${namespacePart}\n${modelPart}`;
  const sessionId = OPENCODE_SESSION_IDS.get(key) ?? newOpencodeSessionId();
  OPENCODE_SESSION_IDS.delete(key);
  OPENCODE_SESSION_IDS.set(key, sessionId);
  if (OPENCODE_SESSION_IDS.size > 64) {
    const oldest = OPENCODE_SESSION_IDS.keys().next().value;
    if (oldest !== undefined) OPENCODE_SESSION_IDS.delete(oldest);
  }
  const line = `x-opencode-session: ${sessionId}`;
  return base ? `${base}\n${line}` : line;
}

// ── Unique session header ──────────────────────────────────────────────────

export interface UniqueSessionIdOptions {
  characterCardKey?: string;
  chatId?: string;
  sessionNamespace?: unknown;
  sessionSubScope?: unknown;
  callSource?: unknown;
}

function formatDeterministicUuid(seed: string): string {
  const hex = sha256Hex(seed);
  const bytes = new Uint8Array(16);
  for (let index = 0; index < 16; index += 1) {
    bytes[index] = parseInt(hex.slice(index * 2, index * 2 + 2), 16);
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const out = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  return `${out.slice(0, 8)}-${out.slice(8, 12)}-${out.slice(12, 16)}-${out.slice(16, 20)}-${out.slice(20, 32)}`;
}

function resolveUniqueSessionFeatureKey(namespace?: unknown, callSource?: unknown): string {
  const raw = String(namespace ?? '').trim().toLowerCase();
  if (raw.startsWith('cont-')) return 'continuation';
  if (raw) return raw;
  if (String(callSource ?? '').trim() === '连接测试') return 'connection-test';
  return 'default';
}

function hostChatId(): string | undefined {
  try {
    const id = String(getHostContextSnapshot().chatId || '').trim();
    return id && id !== CHAT_IDENTITY_FALLBACK ? id : undefined;
  } catch {
    return undefined;
  }
}

function defaultHostSessionScope(): { characterCardKey?: string; chatId?: string } {
  const chatId = hostChatId();
  try {
    const avatar = getCharacterAvatar();
    if (avatar && avatar.trim()) return { characterCardKey: `char:${avatar.trim()}`, ...(chatId ? { chatId } : {}) };
    const name = getCurrentCharacterName();
    if (name && name.trim()) return { characterCardKey: `charname:${name.trim()}`, ...(chatId ? { chatId } : {}) };
  } catch {
    // Host unavailable: fall back to chat/global scope.
  }
  return chatId ? { chatId } : {};
}

export function buildUniqueSessionId(options: UniqueSessionIdOptions = {}): string {
  const explicitCard = String(options.characterCardKey ?? '').trim();
  const hostScope = explicitCard ? {} : defaultHostSessionScope();
  const hostCard = String(hostScope.characterCardKey ?? '').trim();
  const chatId = String(options.chatId ?? hostScope.chatId ?? '').trim();
  const cardScope = explicitCard || hostCard || (chatId ? `chat:${chatId}` : 'global');
  const featureKey = resolveUniqueSessionFeatureKey(options.sessionNamespace, options.callSource);
  const subScope = String(options.sessionSubScope ?? '').trim().toLowerCase();
  return formatDeterministicUuid(`unbirthdb-session:v1\0${cardScope}\0${featureKey}\0${subScope}`);
}

export function withUniqueSessionHeader(
  headersText: string,
  apiConfig: { uniqueSessionHeaderEnabled?: unknown; uniqueSessionHeaderName?: unknown } | null | undefined,
  options: UniqueSessionIdOptions = {},
): string {
  const base = String(headersText || '');
  if (apiConfig?.uniqueSessionHeaderEnabled !== true) return base;
  const headerName = resolveUniqueSessionHeaderName(apiConfig.uniqueSessionHeaderName);
  const existing = new RegExp(`^[ \\t]*${escapeRegExp(headerName)}\\s*:`, 'im');
  if (existing.test(base)) return base;
  const line = `${headerName}: ${buildUniqueSessionId(options)}`;
  return base ? `${base}\n${line}` : line;
}

// ── Header line parsing ────────────────────────────────────────────────────

export interface ParsedHeaderPair {
  name: string;
  value: string;
}

export function parseHeaderLines(raw: string, options: { strict?: boolean } = {}): ParsedHeaderPair[] {
  const pairs: ParsedHeaderPair[] = [];
  for (const rawLine of String(raw || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const colon = line.indexOf(':');
    if (colon < 1) {
      if (options.strict) throw new Error(`请求头格式无效（每行需为 Name: Value）: ${line}`);
      continue;
    }
    pairs.push({ name: line.slice(0, colon).trim(), value: line.slice(colon + 1).trim() });
  }
  return pairs;
}

function toHeaderRecord(pairs: readonly ParsedHeaderPair[]): Record<string, string> {
  // Case-insensitive dedupe, last value wins while preserving the latest key casing.
  const byKey = new Map<string, ParsedHeaderPair>();
  for (const pair of pairs) byKey.set(pair.name.toLowerCase(), pair);
  const record: Record<string, string> = {};
  for (const pair of byKey.values()) record[pair.name] = pair.value;
  return record;
}

// ── Gemini model quirks + reasoning control ────────────────────────────────

export interface GeminiModelInfo {
  version: [number, number];
  name: string;
}

export function parseGeminiModel(model: unknown): GeminiModelInfo | null {
  const text = String(model || '').trim().toLowerCase();
  const match = text.match(/gemini-(\d+)(?:\.(\d+))?-([^/\s]+)/);
  if (!match) return null;
  return { version: [Number(match[1]), Number(match[2] || 0)], name: match[3] };
}

function isGeminiFamily(gemini: GeminiModelInfo, family: string): boolean {
  return gemini.name === family || gemini.name.startsWith(`${family}-`);
}

/** Gemini 3.6+, 3.5 Flash-Lite and later reject requests ending with a model turn. */
function geminiRejectsTrailingModelTurn(gemini: GeminiModelInfo): boolean {
  const [major, minor] = gemini.version;
  return major > 3 || (major === 3 && minor >= 6) || (major === 3 && minor === 5 && isGeminiFamily(gemini, 'flash-lite'));
}

function adaptGeminiReasoningEffort(effort: string, gemini: GeminiModelInfo | null): string {
  if (gemini && gemini.version[0] === 4 && isGeminiFamily(gemini, 'argon')) {
    if (effort === 'minimal') return 'low';
    if (effort === 'xhigh' || effort === 'max' || effort === 'ultra') return 'high';
    return effort;
  }
  return effort === 'ultra' ? 'max' : effort;
}

export interface ReasoningControl {
  effort?: string | false;
  thinking?: Record<string, string>;
}

export function resolveReasoningControl(
  raw: string,
  format: ApiProviderType | string,
  model: unknown,
  url: unknown,
  gemini: GeminiModelInfo | null,
): ReasoningControl {
  if (raw === 'auto') return {};
  if (raw === 'false') {
    if (format === 'claude_messages') return { thinking: { type: 'disabled' } };
    if (format === 'openai_responses' || (format === 'openai_compat' && isOpencodeGoEndpoint(url))) {
      return { effort: 'none' };
    }
    return { effort: false };
  }
  const effort = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'].includes(raw) ? raw : 'medium';
  if (format === 'gemini_generate_content' || format === 'gemini_interactions') {
    return { effort: adaptGeminiReasoningEffort(effort, gemini) };
  }
  if (format === 'claude_messages') {
    const claudeEffort = effort === 'minimal' ? 'low' : effort === 'ultra' ? 'max' : effort;
    const needsThinking = isOpencodeGoEndpoint(url) && !/claude/i.test(String(model || ''));
    return { effort: claudeEffort, ...(needsThinking ? { thinking: { type: 'adaptive' } } : {}) };
  }
  return { effort };
}

// ── Body param composition ─────────────────────────────────────────────────

export const JSON_OBJECT_RESPONSE_FORMAT: Readonly<Record<string, unknown>> = Object.freeze({ type: 'json_object' });

export interface ComposeBodyParamsDiagnostic {
  reason: 'none' | 'parse_error' | 'unsupported_root' | 'stream_options_replaced';
  rootType: 'empty' | 'mapping' | 'sequence' | 'scalar' | 'invalid';
}

export interface ComposeBodyParamsResult {
  fields: Record<string, unknown>;
  diagnostic: ComposeBodyParamsDiagnostic;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function copyRecord(value: Record<string, unknown>): Record<string, unknown> {
  return Object.assign(Object.create(null) as Record<string, unknown>, value);
}

/**
 * Parses user `bodyParams` (YAML/JSON) and merges plugin fields: `stream_options`
 * deep-merges, `thinking` never overrides a user key, other plugin keys win.
 * Parse errors and scalar roots skip plugin fields entirely.
 */
export function composeCustomBodyParams(
  userBodyParams: string,
  pluginFields: Record<string, unknown>,
): ComposeBodyParamsResult {
  const pluginKeys = Object.keys(pluginFields);
  const trimmed = String(userBodyParams || '').trim();
  if (!trimmed) {
    return { fields: pluginKeys.length ? copyRecord(pluginFields) : {}, diagnostic: { reason: 'none', rootType: 'empty' } };
  }

  let parsed: unknown;
  try {
    parsed = parseYaml(trimmed);
  } catch {
    return { fields: {}, diagnostic: { reason: 'parse_error', rootType: 'invalid' } };
  }

  const merged: Record<string, unknown> = {};
  let rootType: ComposeBodyParamsDiagnostic['rootType'];
  if (Array.isArray(parsed)) {
    rootType = 'sequence';
    for (const item of parsed) {
      if (!isRecord(item)) continue;
      Object.assign(merged, item);
    }
  } else if (isRecord(parsed)) {
    rootType = 'mapping';
    Object.assign(merged, parsed);
  } else {
    return { fields: {}, diagnostic: { reason: 'unsupported_root', rootType: 'scalar' } };
  }

  let diagnostic: ComposeBodyParamsDiagnostic = { reason: 'none', rootType };
  for (const key of pluginKeys) {
    const value = pluginFields[key];
    if (key === 'stream_options' && isRecord(value)) {
      const current = merged[key];
      if (current !== undefined && !isRecord(current)) {
        diagnostic = { reason: 'stream_options_replaced', rootType };
      }
      merged[key] = {
        ...(isRecord(current) ? copyRecord(current) : {}),
        ...copyRecord(value),
      };
      continue;
    }
    if (key !== 'thinking' || !Object.prototype.hasOwnProperty.call(merged, key)) {
      merged[key] = value;
    }
  }
  return { fields: merged, diagnostic };
}

export function parseExcludeBodyKeys(raw: unknown): string[] {
  if (typeof raw !== 'string') return [];
  const trimmed = raw.trim();
  if (!trimmed) return [];
  const cleaned = trimmed.replace(/^\[|\]$/g, '');
  return cleaned
    .split(/[,\n]/)
    .map((part) => part.trim().replace(/^-\s*/, '').replace(/^['"]|['"]$/g, '').trim())
    .filter(Boolean);
}

// ── Debug snapshot redaction ───────────────────────────────────────────────

export function redactSensitiveHeadersForDebug(headersText: unknown): string {
  return String(headersText ?? '')
    .split(/\r?\n/)
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed) return '';
      const colon = trimmed.indexOf(':');
      if (colon < 1) return maskSensitiveText(trimmed);
      const name = trimmed.slice(0, colon).trim();
      const value = trimmed.slice(colon + 1).trim();
      return `${name}: ${sanitizeApiHeaderValue(name, value)}`;
    })
    .join('\n');
}

export function redactSensitiveIncludeBodyForDebug(includeBody: unknown): string {
  const raw = typeof includeBody === 'string' ? includeBody : String(includeBody ?? '');
  if (!raw) return raw;
  const sensitiveKey = /(api[_-]?key|apikey|authorization|token|secret|password|passwd|cookie|bearer|credential|private[_-]?key|access[_-]?key)/i;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') {
      const walk = (value: unknown, depth: number): unknown => {
        if (depth > 32) return value;
        if (typeof value === 'string') return maskSensitiveText(value);
        if (Array.isArray(value)) return value.map((item) => walk(item, depth + 1));
        if (value && typeof value === 'object') {
          const output: Record<string, unknown> = {};
          for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
            output[key] = sensitiveKey.test(key) ? '***' : walk(item, depth + 1);
          }
          return output;
        }
        return value;
      };
      return JSON.stringify(walk(parsed, 0));
    }
  } catch {
    // Non-JSON falls through to regex masking.
  }
  return maskSensitiveText(raw.replace(
    /("(?:[^"\\]|\\.)*"\s*:\s*)"(?:[^"\\]|\\.)*"/g,
    (match, keyPortion: string) => (sensitiveKey.test(keyPortion) ? `${keyPortion}"***"` : match),
  ));
}

// ── Response extraction ────────────────────────────────────────────────────

export function extractJsonResponse<T = unknown>(
  text: string | null | undefined,
  fallback: T | null = null,
): T | null {
  return extractJsonFromText<T | null>(text, fallback) as T | null;
}

/** Returns the trimmed inner content of the first `<tag>...</tag>` block, or null. */
export function extractXmlResponse(text: string | null | undefined, tag: string): string | null {
  return extractXmlTagContent(String(text ?? ''), tag);
}

export function extractXmlBlocks(text: string | null | undefined, tag: string): string[] {
  const name = String(tag ?? '').trim();
  if (!name) return [];
  const escaped = escapeRegExp(name);
  const pattern = new RegExp(`<${escaped}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${escaped}\\s*>`, 'gi');
  const blocks: string[] = [];
  for (const match of String(text ?? '').matchAll(pattern)) blocks.push(String(match[1]).trim());
  return blocks;
}

export function extractTableEditResponse(text: string | null | undefined): string | null {
  return extractXmlResponse(text, 'tableEdit');
}

// ── Request building ───────────────────────────────────────────────────────

export interface AiRequestCallOptions {
  maxRetries?: number;
  timeoutMs?: number;
  /** Strip a leading `models/` prefix from the model name (default true). */
  stripModelPrefix?: boolean;
  nonPrefillSupport?: boolean;
  /** Attach JSON response_format when the resolved preset enables jsonFormatOutput. */
  needsJsonFormat?: boolean;
  /** Per-table preset override lookup. */
  sheetName?: string;
  /** Per-plot-task preset override lookup. */
  taskId?: string;
}

export interface AiClientOptions {
  logger?: ApiCallLogger;
  settings?: ApiPresetSettingsSource;
  getSettings?: () => ApiPresetSettingsSource | undefined;
  /** Hard request timeout in ms; 0 disables it (default 0 — long generations are valid). */
  defaultTimeoutMs?: number;
  defaultMaxRetries?: number;
  retryDelayMs?: number;
  sleep?: (ms: number, signal?: AbortSignal | null) => Promise<void>;
  hostSession?: () => { characterCardKey?: string; chatId?: string };
  now?: () => number;
  connectionTestTimeoutMs?: number;
}

interface BuiltCompletionRequest {
  resolved: ResolvedApiConfig;
  config: ApiConfig;
  channel: ApiSendChannel;
  format: ApiProviderType;
  model: string;
  stream: boolean;
  messages: ChatCompletionMessage[];
  payload: Record<string, unknown>;
  headersText: string;
  headerRecord: Record<string, string>;
  directUrl?: string;
}

function readFiniteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function normalizeRetryCount(value: unknown): number {
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric > 0 ? Math.floor(numeric) : 0;
}

function normalizeTimeoutMs(value: unknown): number {
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric > 0 ? Math.floor(numeric) : 0;
}

function isValidToolDefinitions(tools: unknown): tools is readonly AiToolDefinition[] {
  if (!Array.isArray(tools) || tools.length === 0) return false;
  return tools.every((tool) => {
    const record = tool as { function?: { name?: unknown } } | null;
    return Boolean(record && typeof record === 'object' && record.function && typeof record.function.name === 'string' && record.function.name.length > 0);
  });
}

// ── Client ─────────────────────────────────────────────────────────────────

export class AiClient {
  private readonly logger: ApiCallLogger;
  private readonly options: AiClientOptions;
  private readonly defaultTimeoutMs: number;
  private readonly defaultMaxRetries: number;
  private readonly retryDelayMs: number;
  private readonly sleep: (ms: number, signal?: AbortSignal | null) => Promise<void>;
  private readonly now: () => number;

  constructor(options: AiClientOptions = {}) {
    this.options = options;
    this.logger = options.logger ?? apiCallLogger;
    this.defaultTimeoutMs = normalizeTimeoutMs(options.defaultTimeoutMs);
    this.defaultMaxRetries = normalizeRetryCount(options.defaultMaxRetries ?? 2);
    this.retryDelayMs = Math.max(0, Number(options.retryDelayMs ?? 300) || 0);
    this.sleep = options.sleep ?? abortableDelay;
    this.now = options.now ?? (() => Date.now());
  }

  private getSettings(): ApiPresetSettingsSource | undefined {
    return this.options.getSettings ? this.options.getSettings() : this.options.settings;
  }

  /** Resolves the effective preset config for a feature/sheet/task scope. */
  resolveConfig(options: ResolveApiConfigOptions = {}): ResolvedApiConfig {
    return resolveEffectiveApiConfig(this.getSettings() ?? {}, options);
  }

  async complete(
    request: AiCompletionRequest,
    options: AiRequestCallOptions = {},
  ): Promise<AiCompletionResponse> {
    const maxRetries = normalizeRetryCount(options.maxRetries ?? this.defaultMaxRetries);
    let attempt = 0;
    for (;;) {
      try {
        return await this.completeOnce(request, options);
      } catch (error) {
        if (attempt >= maxRetries || request.signal?.aborted || !isRetryableAiError(error)) throw error;
        attempt += 1;
        await this.sleep(this.retryDelayMs * attempt, request.signal);
        throwIfAborted(request.signal);
      }
    }
  }

  /** Returns trimmed reply text, or null when the reply text is empty. */
  async completeText(
    request: AiCompletionRequest,
    options: AiRequestCallOptions = {},
  ): Promise<string | null> {
    const response = await this.complete(request, options);
    const text = response.text.trim();
    return text ? text : null;
  }

  /** Sends a minimal prompt through the same pipeline; never throws. */
  async testConnection(
    apiConfig: ApiConfig | Partial<ApiConfig>,
    options: { nonPrefillSupport?: boolean; timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<ApiConnectionTestResult> {
    const startedAt = this.now();
    const elapsed = (): number => Math.max(0, this.now() - startedAt);
    const config = normalizeApiConfig(apiConfig);
    if (!String(config.url || '').trim()) return { ok: false, elapsedMs: 0, error: '请先填写端点（基础 URL）。' };
    if (!String(config.model || '').trim()) return { ok: false, elapsedMs: 0, error: '请先填写模型名。' };

    const timeoutMs = normalizeTimeoutMs(options.timeoutMs ?? this.options.connectionTestTimeoutMs ?? 60_000) || 60_000;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const externalSignal = options.signal;
    const cancel = (): void => controller.abort();
    if (externalSignal?.aborted) cancel();
    externalSignal?.addEventListener('abort', cancel, { once: true });
    try {
      if (controller.signal.aborted) return { ok: false, elapsedMs: elapsed(), error: '连接测试已取消。' };
      const presetMaxTokens = Number(config.max_tokens ?? config.maxTokens);
      const maxTokens = Number.isFinite(presetMaxTokens) && presetMaxTokens > 0
        ? Math.min(presetMaxTokens, 1024)
        : 1024;
      const response = await this.complete(
        {
          messages: [{ role: 'user', content: '这是一条连接测试，请只回复「连接成功」。' }],
          apiConfig: config,
          maxTokens,
          source: '连接测试',
          signal: controller.signal,
        },
        { maxRetries: 0, nonPrefillSupport: options.nonPrefillSupport === true },
      );
      const reply = response.text.trim();
      return reply
        ? { ok: true, elapsedMs: elapsed(), reply }
        : {
          ok: true,
          elapsedMs: elapsed(),
          reply: '',
          note: '已接通，但模型没有返回正文（思考可能占满了回复长度，或模型只返回了思考内容）。',
        };
    } catch (error) {
      if (externalSignal?.aborted) return { ok: false, elapsedMs: elapsed(), error: '连接测试已取消。' };
      if (controller.signal.aborted) {
        return {
          ok: false,
          elapsedMs: elapsed(),
          error: `测试请求超时：${Math.round(timeoutMs / 1000)} 秒内没有完成，请检查端点与网络。`,
        };
      }
      const status = readErrorStatus(error);
      const record = error as { message?: unknown } | null;
      return {
        ok: false,
        elapsedMs: elapsed(),
        ...(status !== undefined ? { status } : {}),
        error: String(record?.message || error || '未知错误'),
      };
    } finally {
      clearTimeout(timer);
      externalSignal?.removeEventListener('abort', cancel);
    }
  }

  // ── Internals ───────────────────────────────────────────────────────────

  private resolveRequestConfig(
    request: AiCompletionRequest,
    options: AiRequestCallOptions,
  ): ResolvedApiConfig {
    const settings = this.getSettings();
    if (request.apiConfig) {
      return {
        apiMode: 'custom',
        apiConfig: normalizeApiConfig(request.apiConfig),
        tavernProfile: typeof settings?.tavernProfile === 'string' ? settings.tavernProfile : '',
        resolved: false,
        presetName: String(request.presetName ?? '').trim(),
        resolvedPresetName: '',
        nonPrefillSupport: settings?.nonPrefillSupport === true,
        publicServiceMode: false,
        jsonFormatOutput: false,
      };
    }
    return resolveEffectiveApiConfig(settings ?? {}, {
      presetName: request.presetName,
      namespace: request.namespace,
      sheetName: options.sheetName,
      taskId: options.taskId,
    });
  }

  private buildCompletionRequest(
    request: AiCompletionRequest,
    options: AiRequestCallOptions,
  ): BuiltCompletionRequest {
    const settings = this.getSettings();
    const resolved = this.resolveRequestConfig(request, options);
    const config = resolved.apiConfig;
    const url = String(config.url || '').trim();
    const rawModel = String(config.model || '').trim();
    if (!url || !rawModel) throw new Error('自定义API的URL或模型未配置。');

    const model = options.stripModelPrefix !== false ? rawModel.replace(/^models\//, '') : rawModel;
    const channel = normalizeApiSendChannel(config.sendChannel);
    const format = normalizeCustomApiFormat(config.customApiFormat);
    const maxTokensOverride = typeof request.maxTokens === 'number' && Number.isFinite(request.maxTokens) && request.maxTokens > 0
      ? request.maxTokens
      : undefined;
    const maxTokens = maxTokensOverride ?? config.max_tokens ?? config.maxTokens ?? 20000;
    const temperature = typeof request.temperature === 'number' && Number.isFinite(request.temperature)
      ? request.temperature
      : (config.temperature ?? 1.0);
    const directClaude = channel === 'direct' && format === 'claude_messages';
    const configTopP = readFiniteNumber(config.top_p) ?? readFiniteNumber(config.topP);
    const topP = typeof request.topP === 'number' && Number.isFinite(request.topP)
      ? request.topP
      : configTopP ?? (directClaude ? undefined : 0.95);
    const stream = request.stream !== undefined
      ? request.stream === true
      : (config.streamingEnabled !== undefined
        ? config.streamingEnabled === true
        : settings?.streamingEnabled === true);
    const nonPrefill = options.nonPrefillSupport !== undefined
      ? options.nonPrefillSupport === true
      : resolved.nonPrefillSupport;

    let messages = request.messages.map((message) => ({ ...message })) as ChatCompletionMessage[];
    messages = withExtraPrompts(messages, config.extraPrompts, request.namespace);
    messages = messages.map((message) => {
      if (!message || typeof message !== 'object' || typeof message.role !== 'string') return message;
      let role = message.role.toLowerCase() as ChatMessageRole;
      let content = message.content;
      if (nonPrefill && role === 'assistant' && !message.tool_calls) {
        role = 'user';
        content = `助手：\n${typeof content === 'string' ? content : String(content ?? '')}`;
      }
      return { ...message, role, ...(content !== undefined ? { content } : {}) };
    });

    const gemini = format === 'gemini_generate_content' || format === 'gemini_interactions'
      ? parseGeminiModel(model)
      : null;
    if (gemini && geminiRejectsTrailingModelTurn(gemini) && messages.length > 0) {
      const lastIndex = messages.length - 1;
      const last = messages[lastIndex];
      if (last.role === 'assistant' && typeof last.content === 'string' && !last.tool_calls) {
        messages[lastIndex] = { ...last, role: 'user' };
      }
    }

    const pluginFields: Record<string, unknown> = {};
    if (request.promptCacheKey && /^[A-Za-z0-9_-]+$/.test(request.promptCacheKey)) {
      pluginFields.prompt_cache_key = request.promptCacheKey;
    }
    if (request.includeStreamUsage && stream) {
      pluginFields.stream_options = { include_usage: true };
    }
    const responseFormat = request.responseFormat && typeof request.responseFormat === 'object'
      ? request.responseFormat
      : (options.needsJsonFormat === true && resolved.jsonFormatOutput === true
        ? { ...JSON_OBJECT_RESPONSE_FORMAT }
        : undefined);
    if (responseFormat) pluginFields.response_format = responseFormat;

    const reasoningRaw = String(
      request.reasoningEffort || config.reasoningEffort || settings?.reasoningEffort || 'medium',
    ).trim().toLowerCase() as ReasoningEffort | string;
    const reasoningControl = resolveReasoningControl(reasoningRaw, format, model, url, gemini);
    if (reasoningControl.thinking) pluginFields.thinking = reasoningControl.thinking;

    const composed = composeCustomBodyParams(String(config.bodyParams || ''), pluginFields);
    if (composed.diagnostic.reason === 'parse_error' || composed.diagnostic.reason === 'unsupported_root') {
      logWarn('[AiClient] 跳过插件请求体字段', composed.diagnostic);
    } else if (composed.diagnostic.reason === 'stream_options_replaced') {
      logWarn('[AiClient] 用户 stream_options 不是对象，已由插件对象替换', composed.diagnostic);
    }

    const payload: Record<string, unknown> = {
      messages,
      model,
      max_tokens: maxTokens,
      temperature,
      ...(topP !== undefined ? { top_p: topP } : {}),
      stream,
      ...(reasoningControl.effort !== undefined ? { reasoning_effort: reasoningControl.effort } : {}),
    };
    if (isValidToolDefinitions(request.tools)) payload.tools = request.tools;
    if (
      request.toolChoice !== undefined
      && request.toolChoice !== null
      && (typeof request.toolChoice === 'string' || typeof request.toolChoice === 'object')
    ) {
      payload.tool_choice = request.toolChoice;
    }
    Object.assign(payload, composed.fields);
    for (const key of parseExcludeBodyKeys(config.excludeBodyParams)) delete payload[key];

    const apiKey = String(config.apiKey || '').replace(/[\r\n\0]+/g, '').trim();
    const needsBearer = channel !== 'direct'
      || (!usesGoogleGeminiApiKey(url, format) && !(directClaude && usesAnthropicApiKey(url)));
    const headerLines: string[] = [];
    if (apiKey && needsBearer) headerLines.push(`Authorization: Bearer ${apiKey}`);
    if (channel === 'direct') {
      if (format === 'claude_messages') {
        headerLines.push('anthropic-version: 2023-06-01', 'anthropic-dangerous-direct-browser-access: true');
        if (apiKey) headerLines.push(`x-api-key: ${apiKey}`);
      } else if ((format === 'gemini_interactions' || format === 'gemini_generate_content') && apiKey) {
        headerLines.push(`x-goog-api-key: ${apiKey}`);
      }
    }
    let headersText = headerLines.join('\n');
    const extraHeaders = String(config.requestHeaders || '').trim().replace(/[\r\n]+/g, '\n');
    if (extraHeaders) headersText = headersText ? `${headersText}\n${extraHeaders}` : extraHeaders;

    const hostScope = this.options.hostSession ? this.options.hostSession() : defaultHostSessionScope();
    headersText = withUniqueSessionHeader(headersText, config, {
      characterCardKey: hostScope.characterCardKey,
      chatId: hostScope.chatId,
      sessionNamespace: request.namespace,
      sessionSubScope: request.subScope,
      callSource: request.source,
    });
    headersText = withOpencodeSessionHeader(headersText, url, request.namespace, config.model);

    const headerPairs = parseHeaderLines(headersText, { strict: channel === 'direct' });
    const headerRecord = toHeaderRecord(headerPairs);
    const directUrl = channel === 'direct'
      ? resolveDirectEndpoint(url, format as DirectApiProtocol, payload)
      : undefined;

    this.writeDebugSnapshot(payload, headersText, composed.fields);
    logDebug(`[AiClient] 构建请求: channel=${channel}, format=${format}, model=${model}, stream=${stream}, max_tokens=${maxTokens}`);
    return { resolved, config, channel, format, model, stream, messages, payload, headersText, headerRecord, directUrl };
  }

  private writeDebugSnapshot(
    payload: Record<string, unknown>,
    headersText: string,
    bodyFields: Record<string, unknown>,
  ): void {
    const globals = globalThis as Record<string, unknown>;
    if (!isDebugEnabled()) {
      try {
        delete globals[DEBUG_LAST_API_BODY_GLOBAL];
        delete globals[DEBUG_LAST_API_BODY_AT_GLOBAL];
      } catch {
        // Ignore non-configurable globals.
      }
      return;
    }
    try {
      const parsed = JSON.parse(JSON.stringify(payload)) as unknown;
      const sanitized = sanitizeApiCallBodyValue(parsed);
      const snapshot = (sanitized && typeof sanitized === 'object' && !Array.isArray(sanitized)
        ? sanitized
        : {}) as Record<string, unknown>;
      snapshot.custom_include_headers = redactSensitiveHeadersForDebug(headersText);
      if (Object.keys(bodyFields).length > 0) {
        snapshot.custom_include_body = redactSensitiveIncludeBodyForDebug(JSON.stringify(bodyFields));
      }
      if (snapshot.proxy_password) snapshot.proxy_password = '***';
      globals[DEBUG_LAST_API_BODY_GLOBAL] = snapshot;
      globals[DEBUG_LAST_API_BODY_AT_GLOBAL] = this.now();
    } catch {
      // Debug snapshots must never break calls.
    }
  }

  private mapError(
    error: unknown,
    externalSignal: AbortSignal | null,
    timeoutController: AbortController | null,
    timeoutError: Error | null,
  ): unknown {
    if (timeoutController?.signal.aborted) {
      return timeoutError ?? createTimeoutError();
    }
    if (externalSignal?.aborted) {
      const rawReason = (externalSignal as { reason?: unknown }).reason;
      if (rawReason instanceof Error) return rawReason;
      if (rawReason && typeof rawReason === 'object') return rawReason;
      if (rawReason !== undefined) return createAbortError(String(rawReason));
      return createAbortError('请求已取消');
    }
    if (isAbortError(error)) return error;
    if (isAiGatewayError(error)) return error;
    if (error instanceof Error) return error;
    return new Error(String(error ?? '未知错误'));
  }

  private async completeOnce(
    request: AiCompletionRequest,
    options: AiRequestCallOptions,
  ): Promise<AiCompletionResponse> {
    throwIfAborted(request.signal);
    const startedAt = this.now();
    const built = this.buildCompletionRequest(request, options);
    const logId = this.logger.recordStart({
      channel: built.channel,
      kind: 'chat',
      source: resolveApiCallSourceLabel(request.namespace, request.source),
      ...(built.resolved.resolvedPresetName || built.resolved.presetName
        ? { presetName: built.resolved.resolvedPresetName || built.resolved.presetName }
        : {}),
      model: built.model,
      format: built.format,
      stream: built.stream,
      method: 'POST',
      url: built.directUrl ?? built.config.url,
      ...(built.channel === 'tavern' ? { proxyPath: '/api/backends/chat-completions/generate' } : {}),
      requestHeaders: built.headersText,
      requestMessages: built.messages,
      requestBody: built.payload,
    });

    const timeoutMs = normalizeTimeoutMs(options.timeoutMs ?? this.defaultTimeoutMs);
    let timeoutController: AbortController | null = null;
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
    let timeoutError: Error | null = null;
    let sendSignal: AbortSignal | null | undefined = request.signal ?? null;
    if (timeoutMs > 0) {
      timeoutController = new AbortController();
      const controller = timeoutController;
      timeoutTimer = setTimeout(() => {
        timeoutError = createTimeoutError(`请求超时（${Math.round(timeoutMs / 1000)}s 内未完成），已中断。`);
        controller.abort(timeoutError);
      }, timeoutMs);
      sendSignal = request.signal ? combineAbortSignals([request.signal, controller.signal]) : controller.signal;
    }

    try {
      let result: AiCompletionTransportResult;
      if (built.channel === 'direct') {
        result = await sendDirectCompletion(
          built.directUrl as string,
          built.payload,
          built.headerRecord,
          sendSignal,
        );
      } else {
        const tavernOptions: TavernCompletionOptions = {
          shouldStream: built.stream,
          model: built.model,
          max_tokens: built.payload.max_tokens,
          temperature: built.payload.temperature,
          ...(built.payload.top_p !== undefined ? { top_p: built.payload.top_p } : {}),
        };
        result = await sendTavernCompletion(built.messages, tavernOptions, sendSignal);
      }

      const durationMs = typeof result.durationMs === 'number'
        ? result.durationMs
        : Math.max(0, this.now() - startedAt);
      const toolCalls: AiToolCall[] = Array.isArray(result.toolCalls) ? result.toolCalls : [];
      const response: AiCompletionResponse = {
        text: result.text,
        ...(result.reasoningText ? { reasoningText: result.reasoningText } : {}),
        toolCalls,
        ...(result.finishReason !== undefined ? { finishReason: result.finishReason } : {}),
        truncated: result.truncated === true,
        ...(result.usage ? { usage: result.usage } : {}),
        rawText: result.rawText,
        ...(result.model ? { model: result.model } : {}),
        durationMs,
        ...(result.httpStatus !== undefined ? { httpStatus: result.httpStatus } : {}),
      };
      this.logger.recordSuccess(logId, {
        ...(result.httpStatus !== undefined ? { httpStatus: result.httpStatus } : {}),
        responseText: result.text,
        ...(result.reasoningText ? { reasoningText: result.reasoningText } : {}),
        ...(toolCalls.length ? { responseToolCalls: toolCalls } : {}),
        responseRawText: result.rawText,
        ...(result.usage ? { usage: result.usage } : {}),
      });
      return response;
    } catch (error) {
      const mapped = this.mapError(error, request.signal ?? null, timeoutController, timeoutError);
      const gatewayError = isAiGatewayError(error) ? error : null;
      const httpStatus = gatewayError && typeof gatewayError.httpStatus === 'number'
        ? gatewayError.httpStatus
        : readErrorStatus(mapped);
      const mappedName = (mapped as { name?: unknown } | null)?.name;
      const mappedMessage = (mapped as { message?: unknown } | null)?.message;
      this.logger.recordError(logId, {
        status: mappedName === 'AbortError' ? 'aborted' : 'error',
        ...(httpStatus !== undefined ? { httpStatus } : {}),
        error: String(mappedMessage || mappedName || '请求失败'),
        ...(gatewayError?.bodyText ? { responseRawText: gatewayError.bodyText } : {}),
      });
      throw mapped;
    } finally {
      if (timeoutTimer !== undefined) clearTimeout(timeoutTimer);
    }
  }
}

