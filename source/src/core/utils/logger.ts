/**
 * Structured in-memory ring-buffer logger.
 *
 * Error is always captured. Debug is captured only after setDebugEnabled(true).
 * Warn has two independent capture sources (dev option vs debug capture); either
 * one enables capture and neither toggling source may clear the other.
 * The default prefix is a literal so core/ never has to import constants.
 */

export const LOG_PREFIX = '[UB·数据库]';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface LogEntry {
  id: number;
  timestamp: number;
  level: LogLevel;
  /** Module tag extracted from a leading `[tag]` argument, or `未分类`. */
  tag: string;
  message: string;
}

export type LogSubscriber = (entry: LogEntry) => void;

export interface LogClearRecord {
  at: string;
  caller: string;
}

const MAX_BUFFER_SIZE = 50000;
const UNCATEGORIZED_TAG = '未分类';
const MAX_CLEAR_HISTORY = 20;
const MAX_MASK_DEPTH = 6;

let buffer: Array<LogEntry | undefined> = new Array(MAX_BUFFER_SIZE);
let writeIndex = 0;
let entryCount = 0;
let nextId = 1;
const countsByLevel: Partial<Record<LogLevel, number>> = {};
const subscribers = new Set<LogSubscriber>();
const clearSubscribers = new Set<() => void>();
const knownTags = new Set<string>();
const clearHistory: Array<{ at: number; caller: string }> = [];

let debugEnabled = false;
let warnByDevOption = false;
let warnByDebugCapture = false;

// ── Sensitive value masking ───────────────────────────────────────

const SENSITIVE_KEY = /^(api[_-]?key|apikey|key|token|authorization|auth|password|proxy[_-]?password|secret|bearer|accessToken|access_token|cookie)$/i;
const SENSITIVE_KEY_SUFFIX = /(api[_-]?key|apikey|token|authorization|password|secret|bearer|cookie)$/i;

function isSensitiveKey(key: string): boolean {
  return SENSITIVE_KEY.test(key) || SENSITIVE_KEY_SUFFIX.test(key);
}

function maskSensitivePatterns(text: string): string {
  return text
    .replace(/(Authorization\s*:\s*(?:Bearer|Basic)\s+)([^\s"',}\n]+)/gi, '$1***')
    .replace(/(Bearer\s+)(sk-[A-Za-z0-9-_]+)/g, '$1***')
    .replace(/\b(bearer|basic)\s+[a-z0-9._~+/=-]{16,}/gi, '$1 ***')
    .replace(/("[A-Za-z0-9_-]*(?:api[_-]?key|apikey|authorization|token|password|passwd|secret|auth|bearer|accessToken|access_token|cookie)"[^\S\r\n]*:[^\S\r\n]*")((?:\\[^\r\n]|[^"\\\r\n])*)("?)/gi, '$1***$3')
    .replace(/\b([A-Za-z0-9_]*(?:api[_-]?key|apikey|authorization|token|password|passwd|secret|auth|bearer|accessToken|access_token|cookie))\b([^\S\r\n]*[:=][^\S\r\n]*)("(?:\\[^\r\n]|[^"\\\r\n])*"?|'(?:\\[^\r\n]|[^'\\\r\n])*'?|(?!bearer\b|basic\b)[^\s"',;}\r\n]+)/gi, '$1$2***')
    .replace(/([?&](?:api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|authorization|auth|token|secret|password|passwd|proxy[_-]?password|cookie|key)\s*=\s*)([^&#\s"',;}<>\\]+)/gi, '$1***')
    .replace(/\bsk-[A-Za-z0-9_-]{16,}/g, 'sk-***')
    .replace(/\bAIza[A-Za-z0-9_-]{16,}/g, 'AIza***');
}

function maskValue(value: unknown, depth = 0, seen = new WeakSet<object>()): unknown {
  if (typeof value === 'string') return maskSensitivePatterns(value);
  if (depth > MAX_MASK_DEPTH || value === null || value === undefined) return depth > MAX_MASK_DEPTH ? '[Truncated]' : value;
  if (typeof value !== 'object') return value;
  if (seen.has(value)) return '[Circular]';
  seen.add(value);
  if (Array.isArray(value)) {
    if (value.length > 200) return `[Array(${value.length}) truncated]`;
    return value.map((item) => maskValue(item, depth + 1, seen));
  }
  const masked: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    masked[key] = isSensitiveKey(key) ? '***' : maskValue(item, depth + 1, seen);
  }
  return masked;
}

function normalizeArg(arg: unknown, depth = 0, seen = new WeakSet<object>()): string {
  if (arg === null) return 'null';
  if (arg === undefined) return 'undefined';
  if (typeof arg === 'string') return maskSensitivePatterns(arg);
  if (typeof arg === 'number' || typeof arg === 'boolean' || typeof arg === 'bigint' || typeof arg === 'symbol') return String(arg);
  if (typeof arg === 'function') return `[Function ${arg.name || 'anonymous'}]`;
  if (depth > MAX_MASK_DEPTH) return '[Truncated]';
  if (typeof arg === 'object') {
    if (seen.has(arg)) return '[Circular]';
  }

  const record = arg as { name?: unknown; message?: unknown; stack?: unknown; cause?: unknown; constructor?: { name?: string } };
  const errorName = typeof record.name === 'string' ? record.name : '';
  const errorMessage = typeof record.message === 'string' ? record.message : '';
  const errorStack = typeof record.stack === 'string' ? record.stack : '';
  if (arg instanceof Error || errorMessage || errorStack) {
    seen.add(arg as object);
    const parts: string[] = [];
    const header = String(maskValue(`${errorName || 'Error'}${errorMessage ? `: ${errorMessage}` : ''}`));
    parts.push(header);
    if (errorStack && errorStack !== header) parts.push(String(maskValue(errorStack)));
    if (record.cause !== undefined) parts.push(`cause=${normalizeArg(record.cause, depth + 1, seen)}`);
    return parts.join(' | ');
  }

  seen.add(arg as object);
  try {
    const json = JSON.stringify(maskValue(arg));
    if (json && json !== '{}') return json;
  } catch {
    // Fall through to structural formatting.
  }
  try {
    const carrier = arg as Record<string, unknown>;
    const constructorName = record.constructor?.name && record.constructor.name !== 'Object' ? record.constructor.name : 'Object';
    const own = Object.getOwnPropertyNames(carrier)
      .map((key) => `${key}=${isSensitiveKey(key) ? '***' : normalizeArg(carrier[key], depth + 1, seen)}`)
      .join(', ');
    if (own) return `${constructorName}{${own}}`;
    const text = String(arg);
    return text === '[object Object]' ? `${constructorName}{}` : text;
  } catch {
    return '[Unserializable log argument]';
  }
}

export function formatLogArgs(args: readonly unknown[]): string {
  return args.map((arg) => normalizeArg(arg)).join(' ');
}

/** Shared masking rule for user-visible text (toasts, error displays). */
export function maskSensitiveText(value: unknown): string {
  return normalizeArg(value);
}

// ── Capture state ─────────────────────────────────────────────────

export function setDebugEnabled(enabled: boolean): void {
  debugEnabled = enabled === true;
}

export function isDebugEnabled(): boolean {
  return debugEnabled;
}

/** Persistent dev-option source for warn capture. */
export function setWarnLogEnabled(enabled: boolean): void {
  warnByDevOption = enabled === true;
}

export function getWarnLogEnabled(): boolean {
  return warnByDevOption || warnByDebugCapture;
}

export function setWarnLogEnabledByDebugCapture(enabled: boolean): void {
  warnByDebugCapture = enabled === true;
}

export function startDebugCapture(): void {
  debugEnabled = true;
  warnByDebugCapture = true;
}

export function stopDebugCapture(): void {
  debugEnabled = false;
  warnByDebugCapture = false;
}

// ── Core buffer ───────────────────────────────────────────────────

function extractTag(args: readonly unknown[]): string {
  for (let index = 1; index < args.length; index += 1) {
    const arg = args[index];
    if (typeof arg !== 'string') continue;
    const match = arg.match(/^\[([^\]]+)\]/);
    if (match) return match[1];
  }
  const first = args[0];
  if (typeof first === 'string' && first !== LOG_PREFIX) {
    const match = first.match(/^\[([^\]]+)\]/);
    if (match) return match[1];
  }
  return UNCATEGORIZED_TAG;
}

function withPrefix(args: readonly unknown[]): unknown[] {
  const first = args[0];
  if (typeof first === 'string' && first.startsWith(LOG_PREFIX)) return [...args];
  return [LOG_PREFIX, ...args];
}

function pushEntry(level: LogLevel, args: readonly unknown[]): void {
  const prefixed = withPrefix(args);
  const tag = extractTag(prefixed);
  knownTags.add(tag);
  const entry: LogEntry = {
    id: nextId++,
    timestamp: Date.now(),
    level,
    tag,
    message: formatLogArgs(prefixed),
  };

  const overwritten = buffer[writeIndex];
  if (overwritten) {
    countsByLevel[overwritten.level] = Math.max(0, (countsByLevel[overwritten.level] ?? 0) - 1);
  }
  countsByLevel[level] = (countsByLevel[level] ?? 0) + 1;
  buffer[writeIndex] = entry;
  writeIndex = (writeIndex + 1) % MAX_BUFFER_SIZE;
  if (entryCount < MAX_BUFFER_SIZE) entryCount += 1;

  for (const subscriber of subscribers) {
    try {
      subscriber(entry);
    } catch {
      // A failing subscriber must not break logging.
    }
  }
}

function writeConsole(level: LogLevel, args: readonly unknown[]): void {
  const masked = args.map((arg) => maskSensitiveText(arg));
  if (level === 'debug') console.debug(LOG_PREFIX, ...masked);
  else if (level === 'info') console.info(LOG_PREFIX, ...masked);
  else if (level === 'warn') console.warn(LOG_PREFIX, ...masked);
  else console.error(LOG_PREFIX, ...masked);
}

export function logDebug(...args: unknown[]): void {
  if (!debugEnabled) return;
  writeConsole('debug', args);
  pushEntry('debug', args);
}

export function logInfo(...args: unknown[]): void {
  writeConsole('info', args);
  pushEntry('info', args);
}

export function logWarn(...args: unknown[]): void {
  if (!getWarnLogEnabled()) return;
  writeConsole('warn', args);
  pushEntry('warn', args);
}

export function logError(...args: unknown[]): void {
  writeConsole('error', args);
  pushEntry('error', args);
}

// ── Query / subscriptions / export ────────────────────────────────

export function getLogEntries(): LogEntry[] {
  if (entryCount === 0) return [];
  const start = entryCount < MAX_BUFFER_SIZE ? 0 : writeIndex;
  const result: LogEntry[] = [];
  for (let offset = 0; offset < entryCount; offset += 1) {
    const entry = buffer[(start + offset) % MAX_BUFFER_SIZE];
    if (entry) result.push(entry);
  }
  return result;
}

export function getRecentLogs(limit: number): LogEntry[] {
  const take = Math.max(0, Math.min(Math.floor(Number(limit) || 0), entryCount));
  const result: LogEntry[] = [];
  for (let offset = take; offset >= 1; offset -= 1) {
    const entry = buffer[(writeIndex - offset + MAX_BUFFER_SIZE * 2) % MAX_BUFFER_SIZE];
    if (entry) result.push(entry);
  }
  return result;
}

export function getLogCount(): number {
  return entryCount;
}

export function getLogCountsByLevel(): Partial<Record<LogLevel, number>> {
  return { ...countsByLevel };
}

export function getKnownTags(): string[] {
  return [...knownTags].sort();
}

export function subscribeLogs(callback: LogSubscriber): () => void {
  subscribers.add(callback);
  return () => {
    subscribers.delete(callback);
  };
}

export function subscribeLogClear(callback: () => void): () => void {
  clearSubscribers.add(callback);
  return () => {
    clearSubscribers.delete(callback);
  };
}

export function clearLogEntries(caller = 'unknown'): void {
  buffer = new Array(MAX_BUFFER_SIZE);
  writeIndex = 0;
  entryCount = 0;
  for (const key of Object.keys(countsByLevel) as LogLevel[]) delete countsByLevel[key];
  knownTags.clear();
  clearHistory.push({ at: Date.now(), caller: String(caller || 'unknown').slice(0, 80) });
  if (clearHistory.length > MAX_CLEAR_HISTORY) clearHistory.splice(0, clearHistory.length - MAX_CLEAR_HISTORY);
  for (const notify of clearSubscribers) {
    try {
      notify();
    } catch {
      // Subscriber errors must not interrupt clearing.
    }
  }
}

/** Blueprint-compatible alias. */
export const clearLogs = clearLogEntries;

export function getClearHistory(): LogClearRecord[] {
  return clearHistory.map((item) => ({ at: new Date(item.at).toISOString(), caller: item.caller }));
}

export function exportLogsText(entries: readonly LogEntry[] = getLogEntries()): string {
  return entries
    .map((entry) => `[${new Date(entry.timestamp).toISOString()}] [${entry.level.toUpperCase()}] [${entry.tag}] ${entry.message}`)
    .join('\n');
}

/** Blueprint-compatible alias. */
export const exportDebugLog = exportLogsText;

/** Test-only reset of all logger state. */
export function resetLoggerForTests(): void {
  buffer = new Array(MAX_BUFFER_SIZE);
  writeIndex = 0;
  entryCount = 0;
  nextId = 1;
  subscribers.clear();
  clearSubscribers.clear();
  knownTags.clear();
  clearHistory.length = 0;
  for (const key of Object.keys(countsByLevel) as LogLevel[]) delete countsByLevel[key];
  debugEnabled = false;
  warnByDevOption = false;
  warnByDebugCapture = false;
}
