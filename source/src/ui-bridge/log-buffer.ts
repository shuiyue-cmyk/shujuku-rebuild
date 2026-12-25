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

export const DEFAULT_UI_LOG_BUFFER_CAPACITY = 500;

export interface UiLogBufferOptions {
  readonly capacity?: number;
  readonly debugEnabled?: boolean;
  readonly warnCaptureEnabled?: boolean;
  readonly clock?: Clock;
}

const SENSITIVE_KEY_EXACT = /^(api[_-]?key|apikey|key|token|authorization|auth|password|proxy[_-]?password|secret|bearer|accessToken|access_token|cookie)$/i;
const SENSITIVE_KEY_SUFFIX = /(api[_-]?key|apikey|token|authorization|password|secret|bearer|cookie)$/i;

function isSensitiveKey(key: string): boolean {
  return SENSITIVE_KEY_EXACT.test(key) || SENSITIVE_KEY_SUFFIX.test(key);
}

function redactStringSecrets(text: string): string {
  return text
    .replace(/(Authorization\s*:\s*(?:Bearer|Basic)\s+)([^\s"',}\r\n]+)/gi, '$1***')
    .replace(/(Bearer\s+)(sk-[A-Za-z0-9-_]+)/g, '$1***')
    .replace(/\b(bearer|basic)\s+[a-z0-9._~+/=-]{16,}/gi, '$1 ***')
    .replace(
      /("[A-Za-z0-9_-]*(?:api[_-]?key|apikey|authorization|token|password|passwd|secret|auth|bearer|accessToken|access_token|cookie)"[^\S\r\n]*:[^\S\r\n]*")((?:\\[^\r\n]|[^"\\\r\n])*)("?)/gi,
      '$1***$3',
    )
    .replace(
      /\b([A-Za-z0-9_]*(?:api[_-]?key|apikey|authorization|token|password|passwd|secret|auth|bearer|accessToken|access_token|cookie))\b([^\S\r\n]*[:=][^\S\r\n]*)("(?:\\[^\r\n]|[^"\\\r\n])*"?|'(?:\\[^\r\n]|[^'\\\r\n])*'?|(?!bearer\b|basic\b)[^\s"',;}\r\n]+)/gi,
      '$1$2***',
    )
    .replace(
      /([?&](?:api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|authorization|auth|token|secret|password|passwd|proxy[_-]?password|cookie|key)\s*=\s*)([^&#\s"',;}<>\\]+)/gi,
      '$1***',
    )
    .replace(/\bsk-[A-Za-z0-9_-]{16,}/g, 'sk-***')
    .replace(/\bAIza[A-Za-z0-9_-]{16,}/g, 'AIza***');
}

function redactValue(value: unknown, depth: number, seen: WeakSet<object>): unknown {
  if (typeof value === 'string') {
    return redactStringSecrets(value);
  }
  if (value === null || value === undefined || typeof value !== 'object') {
    return value;
  }
  if (depth > 5) {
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
    out[k] = isSensitiveKey(k) ? '***' : redactValue(v, depth + 1, seen);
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

  constructor(options: UiLogBufferOptions = {}) {
    const rawCap = Math.floor(options.capacity ?? DEFAULT_UI_LOG_BUFFER_CAPACITY);
    this.capacity = Number.isFinite(rawCap) && rawCap > 0 ? rawCap : DEFAULT_UI_LOG_BUFFER_CAPACITY;
    this.clock = options.clock ?? SYSTEM_CLOCK;
    this.debugEnabled = options.debugEnabled === true;
    this.warnCaptureEnabled = options.warnCaptureEnabled !== false;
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

  clear(): void {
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
