/**
 * ui-bridge/log-buffer.ts — Bounded, secret-redacting in-memory ring buffer
 * implementing the vnext `Logger` contract for UI log viewers and diagnostics.
 *
 * Instance-scoped class with zero global mutable state and zero legacy imports.
 */

import { SYSTEM_CLOCK, type Clock, type Logger } from '../core/contracts';

export type UiLogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface UiLogEntry {
  readonly id: number;
  readonly timestamp: number;
  readonly level: UiLogLevel;
  readonly message: string;
  readonly detail?: string;
}

export type UiLogSubscriber = (entry: UiLogEntry) => void;

export interface UiLogClearRecord {
  readonly at: number;
  readonly reason: string;
}

const MAX_CLEAR_HISTORY = 20;

export const DEFAULT_UI_LOG_BUFFER_CAPACITY = 50000;

export interface UiLogBufferOptions {
  readonly capacity?: number;
  readonly debugEnabled?: boolean;
  readonly warnCaptureEnabled?: boolean;
  readonly clock?: Clock;
}

const SENSITIVE_HEADER_NAME_RE =
  /^(?:(?:proxy-)?authorization|(?:x-(?:goog-)?)?api[-_]?key|x-csrf-token|csrf-token|x-opencode-session|x-auth-token|x-access-token|cookie|set-cookie)$|(?:api[-_]?key|apikey|token|authorization|password|passwd|secret|bearer|cookie)/i;

const SENSITIVE_KEY_EXACT =
  /^(?:api[_-]?key|apikey|token|authorization|auth|password|passwd|proxy[_-]?password|proxyPassword|secret|bearer|access[_-]?token|accessToken|refresh[_-]?token|refreshToken|private[_-]?key|cookie|set-cookie|x-api-key|x-goog-api-key|x-csrf-token|csrf-token|x-opencode-session|x-auth-token|x-access-token)$/i;

const SENSITIVE_KEY_SUFFIX = /(?:api[_-]?key|apikey|token|authorization|password|passwd|secret|bearer|cookie|private[_-]?key)$/i;

const SPECIAL_HEADER_TEXT_KEYS = new Set([
  'custom_include_headers',
  'requestheaders',
  'requestheadersraw',
]);

const SENSITIVE_HEADER_LINE_RE =
  /^([^\S\r\n]*(?:proxy-authorization|authorization|x-api-key|x-goog-api-key|api-key|x-csrf-token|csrf-token|x-opencode-session|x-auth-token|x-access-token|cookie|set-cookie|[\w-]*(?:api[-_]?key|apikey|token|secret|password|passwd|authorization|cookie))[^\S\r\n]*:[^\S\r\n]*)(.+)$/gim;

const SENSITIVE_HEADER_INLINE_RE =
  /(^|[\r\n,;{\s"'(\[]|\\[nr])((?:proxy-authorization|authorization|x-api-key|x-goog-api-key|api-key|x-csrf-token|csrf-token|x-opencode-session|x-auth-token|x-access-token|cookie|set-cookie|[\w-]*(?:api[-_]?key|apikey|token|secret|password|passwd|authorization|cookie))[^\S\r\n]*:[^\S\r\n]*)((?:bearer|basic)[^\S\r\n]+[^\s"',;}\r\n\\]+|[^\s"',;}\r\n\\]+)/gi;

const SENSITIVE_JSON_STRING_KV_RE =
  /("(?:[A-Za-z0-9_-]*(?:api[_-]?key|apikey|authorization|token|password|passwd|secret|auth|bearer|access[_-]?token|refresh[_-]?token|private[_-]?key|cookie|set-cookie)|x-opencode-session)"[^\S\r\n]*:[^\S\r\n]*")((?:\\[^\r\n]|[^"\\\r\n])*)("?)/gi;

const SENSITIVE_PLAIN_KV_RE =
  /\b([A-Za-z0-9_-]*(?:api[_-]?key|apikey|authorization|token|password|passwd|secret|auth|bearer|access[_-]?token|refresh[_-]?token|private[_-]?key|proxy[_-]?password|cookie|set-cookie)|x-opencode-session)\b([^\S\r\n]*[:=][^\S\r\n]*)("(?:\\[^\r\n]|[^"\\\r\n])*"?|'(?:\\[^\r\n]|[^'\\\r\n])*'?|(?!bearer\b|basic\b)[^\s"',;}\r\n\\]+)/gi;

const SENSITIVE_QUERY_PARAM_RE =
  /([?&](?:api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|authorization|auth|token|secret|password|passwd|proxy[_-]?password|cookie|key)[^\S\r\n]*=[^\S\r\n]*)([^&#\s"',;}<>\\]+)/gi;

/**
 * Returns whether an HTTP header name may carry credentials or session secrets.
 */
export function isSensitiveHeaderName(name: string): boolean {
  const trimmed = name.trim();
  if (!trimmed) return false;
  return SENSITIVE_HEADER_NAME_RE.test(trimmed);
}

/**
 * Returns whether an object/KV/JSON key name may carry credentials or session secrets.
 */
export function isSensitiveSecretKey(key: string): boolean {
  const trimmed = key.trim();
  if (!trimmed) return false;
  return SENSITIVE_KEY_EXACT.test(trimmed) || SENSITIVE_KEY_SUFFIX.test(trimmed);
}

function maskSchemeOrValue(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return '';
  const schemeMatch = /^(bearer|basic)[^\S\r\n]+\S/i.exec(trimmed);
  if (schemeMatch && schemeMatch[1]) {
    const scheme = schemeMatch[1].toLowerCase() === 'basic' ? 'Basic' : 'Bearer';
    return `${scheme} ***`;
  }
  return '***';
}

const BARE_SCHEME_BENIGN_WORDS = new Set([
  'setting', 'settings', 'authentication', 'auth', 'authorization', 'information', 'info',
  'mode', 'token', 'tokens', 'usage', 'configuration', 'config', 'setup', 'support',
  'option', 'options', 'header', 'headers', 'protocol', 'functionality', 'feature', 'features',
]);

function shouldMaskBareSchemeToken(scheme: string, token: string): boolean {
  const word = token.replace(/[^A-Za-z0-9_-]+$/g, '').toLowerCase();
  if (word && BARE_SCHEME_BENIGN_WORDS.has(word)) return false;
  if (/^[A-Za-z0-9._~+/:=-]{16,}$/.test(token)) return true;
  if (scheme !== scheme.toLowerCase()) return true;
  if (token.length >= 12 && /[a-z]/.test(token) && /[A-Z]/.test(token)) return true;
  if (/\d/.test(token) && token.length >= 6) return true;
  if (/[+/=]/.test(token)) return true;
  if (/[-_]/.test(token) && token.length >= 8) return true;
  return false;
}

function redactStringSecrets(text: string): string {
  return text
    // 1. URL embedded credentials (user:pass@host and bare user@host)
    .replace(
      /\b([a-z][a-z0-9+.-]*:\/\/)([^:@/\s"'<>\\]+)(:[^@/\s"'<>\\]+)?@/gi,
      (_match, scheme: string, _user: string, pass?: string) => (pass ? `${scheme}***:***@` : `${scheme}***@`),
    )
    // 2. Authorization / Proxy-Authorization with Bearer / Basic scheme (any non-empty token length)
    .replace(
      /(^|[\r\n,;\s"'{])((?:proxy-)?authorization[^\S\r\n]*:[^\S\r\n]*)(bearer|basic)[^\S\r\n]+([^\s"',;}\r\n\\]+)/gi,
      (_match, lead: string, prefix: string, scheme: string) => {
        const normalized = scheme.toLowerCase() === 'basic' ? 'Basic' : 'Bearer';
        return `${lead}${prefix}${normalized} ***`;
      },
    )
    // 3. Multi-line HTTP headers (full line value redacted, preserving Bearer/Basic scheme)
    .replace(SENSITIVE_HEADER_LINE_RE, (_match, prefix: string, val: string) => {
      return `${prefix}${maskSchemeOrValue(val)}`;
    })
    // 4. Inline HTTP header format (including JSON-escaped \n boundaries)
    .replace(SENSITIVE_HEADER_INLINE_RE, (_match, lead: string, prefix: string, val: string) => {
      return `${lead}${prefix}${maskSchemeOrValue(val)}`;
    })
    // 5. Bare Bearer / Basic tokens: credential-shaped tokens only, so benign
    //    prose like "basic settings" survives (master used a 16-char threshold).
    .replace(/\b(bearer|basic)([^\S\r\n]+)([^\s"',;}\r\n\\]+)/gi, (match: string, scheme: string, _sep: string, token: string) => {
      return shouldMaskBareSchemeToken(scheme, token) ? `${scheme} ***` : match;
    })
    // 6. JSON quoted key-value pairs
    .replace(SENSITIVE_JSON_STRING_KV_RE, (_match, prefix: string, val: string, quote: string) => {
      if (!val.trim()) return `${prefix}${val}${quote}`;
      return `${prefix}${maskSchemeOrValue(val)}${quote}`;
    })
    // 7. Plain KV pairs (key=value / key: value)
    .replace(SENSITIVE_PLAIN_KV_RE, (match, key: string, sep: string, val: string) => {
      if (val === '""' || val === "''") return match;
      return `${key}${sep}***`;
    })
    // 8. URL query parameters (?key=..., &api_key=..., &proxy_password=..., etc.)
    .replace(SENSITIVE_QUERY_PARAM_RE, '$1***')
    // 9. Common vendor API key bare prefixes (never retain characters past prefix)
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
}

/**
 * Redacts a single HTTP header value based on its name.
 * Sensitive headers keep only `Bearer ***` / `Basic ***` / `***` (never any prefix chars).
 * Non-sensitive header values are still scanned by `redactStringSecrets`.
 */
export function sanitizeHeaderValue(name: string, value: string): string {
  if (isSensitiveHeaderName(name)) {
    return maskSchemeOrValue(value);
  }
  return redactStringSecrets(value);
}

/**
 * Redacts newline-separated `Name: Value` header text (such as `custom_include_headers`
 * or `requestHeadersRaw`), preserving header names and line structure.
 */
export function sanitizeHeaderLinesText(raw: string): string {
  if (!raw) return raw;
  return raw
    .split(/\r?\n/)
    .map(line => {
      if (!line.trim()) return line;
      const colon = line.indexOf(':');
      if (colon > 0) {
        const leading = line.slice(0, colon);
        const name = leading.trim();
        const rest = line.slice(colon + 1);
        const sepMatch = /^([^\S\r\n]*)/.exec(rest);
        const sep = sepMatch && sepMatch[1] ? sepMatch[1] : '';
        const val = rest.slice(sep.length);
        return `${leading}:${sep}${sanitizeHeaderValue(name, val)}`;
      }
      return redactStringSecrets(line);
    })
    .join('\n');
}

function redactValue(value: unknown, depth: number, seen: WeakSet<object>): unknown {
  if (typeof value === 'string') {
    return redactStringSecrets(value);
  }
  if (value === null || value === undefined || typeof value !== 'object') {
    return value;
  }
  if (depth > 6) {
    return '[Truncated]';
  }
  if (seen.has(value)) {
    return '[Circular]';
  }
  seen.add(value);

  if (Array.isArray(value)) {
    if (value.length > 100) {
      return `[Array(${value.length}) truncated]`;
    }
    return value.map(item => redactValue(item, depth + 1, seen));
  }

  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    const lower = k.toLowerCase();
    if (typeof v === 'string' && SPECIAL_HEADER_TEXT_KEYS.has(lower)) {
      out[k] = sanitizeHeaderLinesText(v);
    } else if (typeof v === 'string' && lower === 'custom_include_body') {
      try {
        const parsed: unknown = JSON.parse(v);
        out[k] = JSON.stringify(redactValue(parsed, depth + 1, seen));
      } catch {
        out[k] = redactStringSecrets(v);
      }
    } else {
      out[k] = isSensitiveSecretKey(k) ? '***' : redactValue(v, depth + 1, seen);
    }
  }
  return out;
}

/**
 * Formats and redacts arbitrary log input (strings, errors, objects, primitives)
 * into a safe string suitable for UI display or diagnostics export.
 */
export function maskSensitiveLogText(value: unknown): string {
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  if (typeof value === 'string') return redactStringSecrets(value);
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    return String(value);
  }
  if (typeof value === 'symbol') return String(value);
  if (typeof value === 'function') return `[Function ${value.name || 'anonymous'}]`;

  if (value instanceof Error) {
    const header = redactStringSecrets(`${value.name || 'Error'}${value.message ? `: ${value.message}` : ''}`);
    return value.stack ? `${header} | ${redactStringSecrets(value.stack)}` : header;
  }

  try {
    const sanitized = redactValue(value, 0, new WeakSet<object>());
    const json = JSON.stringify(sanitized);
    if (typeof json === 'string') {
      return json;
    }
  } catch {
    // Fall through to string conversion.
  }

  return redactStringSecrets(String(value));
}

function formatDetail(args: readonly unknown[]): string | undefined {
  if (args.length === 0) return undefined;
  return args.map(arg => maskSensitiveLogText(arg)).join(' ');
}

/**
 * Bounded ring buffer implementing `Logger`.
 * - `debug` entries are only captured when `debugEnabled` is `true`.
 * - `warn` entries are captured when `warnCaptureEnabled` is `true` or `debugEnabled` is `true`.
 * - `info` and `error` entries are always captured.
 */
export class UiLogBuffer implements Logger {
  private readonly capacity: number;
  private readonly clock: Clock;
  private entries: Array<UiLogEntry | undefined>;
  private writeIndex = 0;
  private count = 0;
  private nextId = 1;
  private debugEnabled: boolean;
  private warnCaptureEnabled: boolean;
  private readonly subscribers = new Set<UiLogSubscriber>();
  private readonly clearSubscribers = new Set<() => void>();
  private readonly clearHistory: UiLogClearRecord[] = [];

  constructor(options: UiLogBufferOptions = {}) {
    const rawCap = Math.floor(options.capacity ?? DEFAULT_UI_LOG_BUFFER_CAPACITY);
    this.capacity = Number.isFinite(rawCap) && rawCap > 0 ? rawCap : DEFAULT_UI_LOG_BUFFER_CAPACITY;
    this.clock = options.clock ?? SYSTEM_CLOCK;
    this.debugEnabled = options.debugEnabled === true;
    // Warn capture defaults OFF; the dev-options store enables it explicitly from settings.
    this.warnCaptureEnabled = options.warnCaptureEnabled === true;
    this.entries = new Array<UiLogEntry | undefined>(this.capacity);
  }

  isDebugEnabled(): boolean {
    return this.debugEnabled;
  }

  setDebugEnabled(enabled: boolean): void {
    this.debugEnabled = enabled === true;
  }

  isWarnCaptureEnabled(): boolean {
    return this.warnCaptureEnabled;
  }

  setWarnCaptureEnabled(enabled: boolean): void {
    this.warnCaptureEnabled = enabled === true;
  }

  debug(message: string, ...args: unknown[]): void {
    if (!this.debugEnabled) return;
    this.record('debug', message, args);
  }

  info(message: string, ...args: unknown[]): void {
    this.record('info', message, args);
  }

  warn(message: string, ...args: unknown[]): void {
    if (!this.warnCaptureEnabled && !this.debugEnabled) return;
    this.record('warn', message, args);
  }

  error(message: string, ...args: unknown[]): void {
    this.record('error', message, args);
  }

  getEntries(): UiLogEntry[] {
    if (this.count === 0) return [];
    const start = this.count < this.capacity ? 0 : this.writeIndex;
    const result: UiLogEntry[] = [];
    for (let i = 0; i < this.count; i += 1) {
      const entry = this.entries[(start + i) % this.capacity];
      if (entry) {
        result.push(entry);
      }
    }
    return result;
  }

  getCount(): number {
    return this.count;
  }

  clear(reason?: string): void {
    this.clearHistory.push({ at: this.clock.now(), reason: reason?.trim() ? reason.trim() : 'logBuffer.clear' });
    if (this.clearHistory.length > MAX_CLEAR_HISTORY) {
      this.clearHistory.splice(0, this.clearHistory.length - MAX_CLEAR_HISTORY);
    }
    this.entries = new Array<UiLogEntry | undefined>(this.capacity);
    this.writeIndex = 0;
    this.count = 0;
    for (const listener of this.clearSubscribers) {
      try {
        listener();
      } catch {
        // Subscriber failures must not break buffer clearing.
      }
    }
  }

  /** Recent buffer-clear audit trail (newest last, capped at 20). */
  getClearHistory(): readonly UiLogClearRecord[] {
    return this.clearHistory.slice();
  }

  subscribe(listener: UiLogSubscriber): () => void {
    this.subscribers.add(listener);
    return () => {
      this.subscribers.delete(listener);
    };
  }

  subscribeToClear(listener: () => void): () => void {
    this.clearSubscribers.add(listener);
    return () => {
      this.clearSubscribers.delete(listener);
    };
  }

  private record(level: UiLogLevel, message: string, args: readonly unknown[]): void {
    const safeMessage = maskSensitiveLogText(message);
    const detail = formatDetail(args);
    const entry: UiLogEntry = {
      id: this.nextId,
      timestamp: this.clock.now(),
      level,
      message: safeMessage,
      ...(detail !== undefined ? { detail } : {}),
    };
    this.nextId += 1;

    this.entries[this.writeIndex] = entry;
    this.writeIndex = (this.writeIndex + 1) % this.capacity;
    if (this.count < this.capacity) {
      this.count += 1;
    }

    for (const subscriber of this.subscribers) {
      try {
        subscriber(entry);
      } catch {
        // Subscriber failures must not break logging.
      }
    }
  }
}

/**
 * Returns a `Logger` facade delegating strictly to the provided `UiLogBuffer`.
 */
export function createUiLogger(buffer: UiLogBuffer): Logger {
  return {
    debug(message: string, ...args: unknown[]): void {
      buffer.debug(message, ...args);
    },
    info(message: string, ...args: unknown[]): void {
      buffer.info(message, ...args);
    },
    warn(message: string, ...args: unknown[]): void {
      buffer.warn(message, ...args);
    },
    error(message: string, ...args: unknown[]): void {
      buffer.error(message, ...args);
    },
  };
}
