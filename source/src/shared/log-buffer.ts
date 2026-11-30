
import { readWarnLogEnabled } from './v2-ui-state';


export type LogLevel = 'debug' | 'warn' | 'error';

export interface LogEntry {
  id: number;
  timestamp: number;
  level: LogLevel;
  tag: string;
  message: string;
}

export type LogSubscriber = (entry: LogEntry) => void;


const MAX_BUFFER_SIZE = 50000;

const UNCATEGORIZED_TAG = '未分类';


let _buffer: (LogEntry | undefined)[] = new Array(MAX_BUFFER_SIZE);
let _writeIndex = 0;
let _count = 0;

const _countsByLevel: Record<string, number> = {};

let _nextId = 1;

const _subscribers: Set<LogSubscriber> = new Set();

const _knownTags: Set<string> = new Set();

const _clearHistory: Array<{ at: number; caller: string }> = [];

const _clearSubscribers: Set<() => void> = new Set();

let _debugLogEnabled = false;

let _warnByDevOption = readWarnLogEnabled();
let _warnByDebugCapture = false;


export function extractTag(args: any[]): string {
  for (let i = 1; i < args.length; i++) {
    const arg = args[i];
    if (typeof arg === 'string') {
      const match = arg.match(/^\[([^\]]+)\]/);
      if (match) {
        return match[1];
      }
    }
  }
  if (args.length > 0 && typeof args[0] === 'string') {
    const match = args[0].match(/^\[([^\]]+)\]/);
    if (match && match[1] !== 'ACU') {
      return match[1];
    }
  }
  return UNCATEGORIZED_TAG;
}

const LOG_SENSITIVE_KEYS = /^(api[_-]?key|apikey|key|token|authorization|auth|password|proxy[_-]?password|secret|bearer|accessToken|access_token)$/i;
const LOG_SENSITIVE_SUFFIX = /(api[_-]?key|apikey|token|authorization|password|secret|bearer)$/i;

function isSensitiveLogKey(key: string): boolean {
  return LOG_SENSITIVE_KEYS.test(key) || LOG_SENSITIVE_SUFFIX.test(key);
}

function maskSensitiveStringPatterns_ACU(text: string): string {
  return text
    .replace(/(Authorization\s*:\s*(?:Bearer|Basic)\s+)([^\s"',}\n]+)/gi, '$1***')
    .replace(/(Bearer\s+)(sk-[A-Za-z0-9-_]+)/g, '$1***')
    .replace(/\b(bearer|basic)\s+[a-z0-9._~+/=-]{16,}/gi, '$1 ***')
    .replace(/("[A-Za-z0-9_-]*(?:api[_-]?key|apikey|authorization|token|password|passwd|secret|auth|bearer|accessToken|access_token|cookie)"\s*:\s*")([^"]+)(")/gi, '$1***$3')
    .replace(/\b([A-Za-z0-9_]*(?:api[_-]?key|apikey|authorization|token|password|passwd|secret|auth|bearer|accessToken|access_token|cookie))\b(\s*[:=]\s*)("[^"]*"|'[^']*|(?!bearer\b|basic\b)[^\s"',;}\n]+)/gi, '$1$2***')
    .replace(/([?&](?:api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|authorization|auth|token|secret|password|passwd|proxy[_-]?password|cookie|key)\s*=\s*)([^&#\s"',;}<>\\]+)/gi, '$1***')
    .replace(/\bsk-[A-Za-z0-9_-]{16,}/g, 'sk-***')
    .replace(/\bAIza[A-Za-z0-9_-]{16,}/g, 'AIza***');
}

function maskSensitiveInLogValue(value: any, depth = 0, seen = new WeakSet()): any {
  if (typeof value === 'string') {
    return maskSensitiveStringPatterns_ACU(value);
  }
  if (depth > 6 || value === null || value === undefined) return depth > 6 ? '[Truncated]' : value;
  if (typeof value === 'object') {
    if (seen.has(value)) return '[Circular]';
    seen.add(value);
  }
  if (Array.isArray(value)) {
    if (value.length > 200) return `[Array(${value.length}) truncated]`;
    return value.map((v) => maskSensitiveInLogValue(v, depth + 1, seen));
  }
  if (typeof value === 'object') {
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(value)) {
      if (isSensitiveLogKey(k)) out[k] = '***';
      else out[k] = maskSensitiveInLogValue(v, depth + 1, seen);
    }
    return out;
  }
  return value;
}

function normalizeLogArg_ACU(arg: any): string {
  if (arg === null) return 'null';
  if (arg === undefined) return 'undefined';
  if (typeof arg === 'string') {
    return maskSensitiveStringPatterns_ACU(arg);
  }
  if (typeof arg === 'number' || typeof arg === 'boolean' || typeof arg === 'bigint') return String(arg);
  if (typeof arg === 'symbol') return String(arg);
  if (typeof arg === 'function') return `[Function ${arg.name || 'anonymous'}]`;

  const maybeErrorName = typeof arg?.name === 'string' ? arg.name : '';
  const maybeErrorMessage = typeof arg?.message === 'string' ? arg.message : '';
  const maybeErrorStack = typeof arg?.stack === 'string' ? arg.stack : '';
  if (arg instanceof Error || maybeErrorMessage || maybeErrorStack) {
    const parts: string[] = [];
    const header = maskSensitiveInLogValue(`${maybeErrorName || 'Error'}${maybeErrorMessage ? `: ${maybeErrorMessage}` : ''}`);
    parts.push(header);
    if (maybeErrorStack && maybeErrorStack !== header) parts.push(maskSensitiveInLogValue(maybeErrorStack));
    if (arg?.cause !== undefined) parts.push(`cause=${normalizeLogArg_ACU(arg.cause)}`);
    return parts.join(' | ');
  }

  try {
    const masked = maskSensitiveInLogValue(arg);
    const json = JSON.stringify(masked, null, 0);
    if (json && json !== '{}') return json;
  } catch {
  }

  try {
    const constructorName = arg?.constructor?.name && arg.constructor.name !== 'Object'
      ? arg.constructor.name
      : 'Object';
    const ownProperties = Object.getOwnPropertyNames(arg || {})
      .map((key) => `${key}=${isSensitiveLogKey(key) ? '***' : normalizeLogArg_ACU(arg[key])}`)
      .join(', ');
    if (ownProperties) return `${constructorName}{${ownProperties}}`;
    const stringValue = String(arg);
    return stringValue === '[object Object]' ? `${constructorName}{}` : stringValue;
  } catch {
    return '[Unserializable log argument]';
  }
}

export function formatArgs(args: any[]): string {
  return args.map(normalizeLogArg_ACU).join(' ');
}

export function maskSensitiveText_ACU(value: unknown): string {
  return normalizeLogArg_ACU(value);
}

export function setDebugLogEnabled(enabled: boolean): void {
  _debugLogEnabled = enabled;
}

export function isDebugLogEnabled(): boolean {
  return _debugLogEnabled;
}

export function setWarnLogEnabledByDevOption_ACU(enabled: boolean): void {
  _warnByDevOption = enabled === true;
}

export function setWarnLogEnabledByDebugCapture_ACU(enabled: boolean): void {
  _warnByDebugCapture = enabled === true;
}

export function isWarnLogEnabled(): boolean {
  return _warnByDevOption || _warnByDebugCapture;
}

export function pushLog(level: LogLevel, args: any[]): void {
  if (level === 'debug' && !_debugLogEnabled) return;
  if (level === 'warn' && !isWarnLogEnabled()) return;

  const tag = extractTag(args);
  _knownTags.add(tag);

  const entry: LogEntry = {
    id: _nextId++,
    timestamp: Date.now(),
    level,
    tag,
    message: formatArgs(args),
  };

  const overwritten = _buffer[_writeIndex];
  if (overwritten) _countsByLevel[overwritten.level] = Math.max(0, (_countsByLevel[overwritten.level] || 0) - 1);
  _countsByLevel[level] = (_countsByLevel[level] || 0) + 1;
  _buffer[_writeIndex] = entry;
  _writeIndex = (_writeIndex + 1) % MAX_BUFFER_SIZE;
  if (_count < MAX_BUFFER_SIZE) _count++;

  for (const subscriber of _subscribers) {
    try {
      subscriber(entry);
    } catch {
    }
  }
}

export function getAllLogs(): LogEntry[] {
  if (_count === 0) return [];
  const start = _count < MAX_BUFFER_SIZE ? 0 : _writeIndex;
  const result: LogEntry[] = [];
  for (let i = 0; i < _count; i++) {
    const entry = _buffer[(start + i) % MAX_BUFFER_SIZE];
    if (entry) result.push(entry);
  }
  return result;
}

export function getLogCount(): number {
  return _count;
}

export function getLogCountsByLevel_ACU(): Record<string, number> {
  return { ..._countsByLevel };
}

export function getRecentLogs_ACU(limit: number): LogEntry[] {
  const take = Math.max(0, Math.min(Math.floor(Number(limit) || 0), _count));
  if (take === 0) return [];
  const result: LogEntry[] = [];
  for (let offset = take; offset >= 1; offset -= 1) {
    const index = (_writeIndex - offset + MAX_BUFFER_SIZE * 2) % MAX_BUFFER_SIZE;
    const entry = _buffer[index];
    if (entry) result.push(entry);
  }
  return result;
}

export function clearLogs(caller = 'unknown'): void {
  _buffer = new Array(MAX_BUFFER_SIZE);
  _writeIndex = 0;
  _count = 0;
  for (const key of Object.keys(_countsByLevel)) delete _countsByLevel[key];
  _knownTags.clear();
  _clearHistory.push({ at: Date.now(), caller: String(caller || 'unknown').slice(0, 80) });
  if (_clearHistory.length > 20) _clearHistory.splice(0, _clearHistory.length - 20);
  for (const notify of _clearSubscribers) {
    try {
      notify();
    } catch {
    }
  }
}

export function getClearHistory_ACU(): Array<{ at: string; caller: string }> {
  return _clearHistory.map(item => ({ at: new Date(item.at).toISOString(), caller: item.caller }));
}

export function getKnownTags(): string[] {
  return [..._knownTags].sort();
}

export function subscribe(callback: LogSubscriber): () => void {
  _subscribers.add(callback);
  return () => {
    _subscribers.delete(callback);
  };
}

export function subscribeToClear(callback: () => void): () => void {
  _clearSubscribers.add(callback);
  return () => {
    _clearSubscribers.delete(callback);
  };
}

export function unsubscribe(callback: LogSubscriber): void {
  _subscribers.delete(callback);
}

export function getSubscriberCount(): number {
  return _subscribers.size;
}

export function _resetForTesting(): void {
  _buffer = new Array(MAX_BUFFER_SIZE);
  _writeIndex = 0;
  _count = 0;
  _nextId = 1;
  _subscribers.clear();
  _knownTags.clear();
  for (const key of Object.keys(_countsByLevel)) delete _countsByLevel[key];
  _clearHistory.length = 0;
  _clearSubscribers.clear();
  _debugLogEnabled = false;
  _warnByDevOption = false;
  _warnByDebugCapture = false;
}
