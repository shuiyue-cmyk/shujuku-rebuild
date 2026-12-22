/**
 * API call log: in-memory ring buffer + debounced persistence.
 *
 * Entries are sanitized on write (headers, URL, body, messages, responses) so
 * API keys and tokens never reach memory, localStorage, or IndexedDB.
 */

import {
  API_CALL_LOG_FALLBACK_MAX_JSON_CHARS,
  API_CALL_LOG_FALLBACK_STORAGE_KEY,
  API_CALL_LOG_IDB_KEY,
  API_CALL_LOG_IDB_NAME,
  API_CALL_LOG_IDB_VERSION,
  API_CALL_LOG_MAX_ENTRIES,
  API_CALL_LOG_MAX_FIELD_CHARS,
  API_CALL_LOG_MAX_TOTAL_CHARS,
  API_CALL_LOG_PERSIST_LIMIT_OPTIONS,
  API_CALL_LOG_PERSIST_LIMIT_STORAGE_KEY,
  DEFAULT_API_CALL_LOG_PERSIST_LIMIT,
  IDB_STORE_NAME,
  type ApiCallLogPersistLimit,
} from '../../core/constants';
import { getHostWindow } from '../../core/host/bridge';
import type {
  AiTokenUsage,
  AiToolCall,
  ApiCallChannel,
  ApiCallHeaderEntry,
  ApiCallKind,
  ApiCallLogEntry,
  ApiCallLogPatch,
  ApiCallMessageEntry,
  ApiCallStatus,
} from '../../core/types/ai';
import { maskSensitiveText } from '../../core/utils/logger';
import {
  idbRequestToPromise,
  idbTransactionDone,
  isIndexedDbAvailable,
  openIdbDatabase,
  type IdbDatabaseLike,
} from '../../data/storage/idb-temp';

// ── Constants ──────────────────────────────────────────────────────────────

const PERSIST_DEBOUNCE_MS = 300;
const MAX_ERROR_CHARS = 8000;
const FALLBACK_SLIM_FIELD_CHARS = 16_000;
const PENDING_HYDRATE_ERROR = '页面刷新或关闭时请求尚未完成';

const SENSITIVE_HEADER_NAME = /^(?:(?:proxy-)?authorization|(?:x-(?:goog-)?)?api[-_]?key|cookie|set-cookie|x-csrf-token|csrf-token|x-opencode-session)$|(?:api[_-]?key|apikey|token|authorization|password|secret|bearer|cookie)/i;
const SENSITIVE_BODY_KEY = /^(?:api[_-]?key|apikey|key|token|authorization|auth|password|proxy[_-]?password|secret|bearer|accessToken|access_token)$/i;
const SENSITIVE_BODY_KEY_SUFFIX = /(?:api[_-]?key|apikey|token|authorization|password|secret|bearer)$/i;

const NAMESPACE_SOURCE_LABELS: Record<string, string> = {
  'table-fill': '填表',
  plot: '剧情推进',
  'agent-decision': 'Agent 决策',
  'agent-skillify': 'Agent 技能化',
  'content-replace': '正文替换',
  'template-assistant': '改表助手',
  summary: '交火模式',
  'worldbook-ai': '外部脚本',
  'token-savings': '节省用量',
  'connection-test': '连接测试',
};

export function resolveApiCallSourceLabel(namespace?: unknown, explicitSource?: string): string {
  const explicit = String(explicitSource || '').trim();
  if (explicit) return explicit;
  const normalized = String(namespace || '').trim().toLowerCase();
  if (!normalized) return 'AI 调用';
  if (normalized.startsWith('cont-')) return '智能续写';
  return NAMESPACE_SOURCE_LABELS[normalized] || normalized;
}

// ── Public types ───────────────────────────────────────────────────────────

export interface StartApiCallLogInput {
  channel: ApiCallChannel;
  kind?: ApiCallKind;
  source?: string;
  presetName?: string;
  model?: string;
  format?: string;
  stream?: boolean;
  method?: string;
  url: string;
  proxyPath?: string;
  requestHeaders?: Array<[string, string]> | Record<string, string> | string;
  requestMessages?: unknown;
  requestBody?: unknown;
}

export type ApiCallLogErrorPatch = Omit<ApiCallLogPatch, 'status'> & {
  status?: 'error' | 'aborted';
};

export type ApiCallLogSubscriber = () => void;

export interface ApiCallLogStorage {
  load(): Promise<ApiCallLogEntry[]>;
  save(entries: ApiCallLogEntry[]): Promise<void>;
  clear(): Promise<void>;
  readPersistLimit(): ApiCallLogPersistLimit;
  writePersistLimit(limit: ApiCallLogPersistLimit): void;
}

export interface ApiCallLoggerOptions {
  capacity?: number;
  maxFieldChars?: number;
  maxTotalChars?: number;
  persistLimit?: ApiCallLogPersistLimit;
  persistDebounceMs?: number;
  /** `undefined` uses IndexedDB/localStorage; `null` disables persistence. */
  storage?: ApiCallLogStorage | null;
  now?: () => number;
}

interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

// ── Sanitization ───────────────────────────────────────────────────────────

export function isSensitiveApiHeaderName(name: string): boolean {
  return SENSITIVE_HEADER_NAME.test(String(name ?? '').trim());
}

export function sanitizeApiHeaderValue(name: string, value: string): string {
  const raw = String(value ?? '');
  if (isSensitiveApiHeaderName(name)) {
    const scheme = raw.match(/^\s*(Bearer|Basic)\s+/i);
    return scheme ? `${scheme[1]} ***` : '***';
  }
  return maskSensitiveText(raw);
}

export function sanitizeApiCallBodyValue(value: unknown): unknown {
  return sanitizeBodyValue(value, 0);
}

function sanitizeHeaderLinesText(raw: string): string {
  if (!raw) return '';
  return raw
    .split(/\r?\n/)
    .map((line) => {
      const colon = line.indexOf(':');
      if (colon < 1) return maskSensitiveText(line);
      const name = line.slice(0, colon).trim();
      const value = line.slice(colon + 1).trim();
      return `${name}: ${sanitizeApiHeaderValue(name, value)}`;
    })
    .join('\n');
}

export function sanitizeApiCallHeaders(
  input?: Array<[string, string]> | Record<string, string> | string,
): ApiCallHeaderEntry[] {
  if (!input) return [];
  const pairs: Array<[string, string]> = [];
  if (typeof input === 'string') {
    for (const line of input.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const colon = line.indexOf(':');
      if (colon < 1) continue;
      pairs.push([line.slice(0, colon).trim(), line.slice(colon + 1).trim()]);
    }
  } else if (Array.isArray(input)) {
    for (const item of input) {
      if (!Array.isArray(item) || item.length < 2) continue;
      const name = String(item[0] ?? '').trim();
      if (!name) continue;
      pairs.push([name, String(item[1] ?? '')]);
    }
  } else if (typeof input === 'object') {
    for (const [key, value] of Object.entries(input)) {
      const name = String(key || '').trim();
      if (!name) continue;
      pairs.push([name, String(value ?? '')]);
    }
  }
  return pairs.map(([name, value]) => ({ name, value: sanitizeApiHeaderValue(name, value) }));
}

function isSensitiveBodyKey(key: string): boolean {
  return SENSITIVE_BODY_KEY.test(key) || SENSITIVE_BODY_KEY_SUFFIX.test(key);
}

function sanitizeIncludeBodyString(raw: string): string {
  if (!raw) return raw;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed !== null && typeof parsed === 'object') {
      return JSON.stringify(sanitizeBodyValue(parsed, 0));
    }
  } catch {
    // Non-JSON falls through to text masking.
  }
  return maskSensitiveText(raw);
}

function sanitizeBodyValue(value: unknown, depth = 0, seen = new WeakSet<object>()): unknown {
  if (typeof value === 'string') return maskSensitiveText(value);
  if (value === null || value === undefined || typeof value !== 'object') return value;
  if (depth > 12) return '[Truncated]';
  if (seen.has(value)) return '[Circular]';
  seen.add(value);
  if (Array.isArray(value)) return value.map((item) => sanitizeBodyValue(item, depth + 1, seen));
  const output: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (key === 'custom_include_headers' && typeof item === 'string') {
      output[key] = sanitizeHeaderLinesText(item);
    } else if (key === 'custom_include_body' && typeof item === 'string') {
      output[key] = sanitizeIncludeBodyString(item);
    } else if (isSensitiveBodyKey(key)) {
      output[key] = item ? '***' : item;
    } else {
      output[key] = sanitizeBodyValue(item, depth + 1, seen);
    }
  }
  return output;
}

function truncateText(text: string, maxChars: number = API_CALL_LOG_MAX_FIELD_CHARS): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n…（内容过长，已截断，原文共 ${text.length} 字符）`;
}

function serializeRequestBody(body: unknown): string | undefined {
  if (body === undefined) return undefined;
  if (typeof body === 'string') return truncateText(maskSensitiveText(body));
  try {
    return truncateText(JSON.stringify(sanitizeBodyValue(body, 0), null, 2));
  } catch {
    return '[Unserializable request body]';
  }
}

function extractMessageContentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part && typeof part === 'object') {
          const record = part as Record<string, unknown>;
          if (typeof record.text === 'string') return record.text;
          try {
            return JSON.stringify(sanitizeBodyValue(part, 0));
          } catch {
            return '';
          }
        }
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }
  if (content === null || content === undefined) return '';
  if (typeof content === 'object') {
    try {
      return JSON.stringify(sanitizeBodyValue(content, 0), null, 2);
    } catch {
      return String(content);
    }
  }
  return String(content);
}

function normalizeRequestMessages(messages: unknown): ApiCallMessageEntry[] | undefined {
  if (!Array.isArray(messages) || messages.length === 0) return undefined;
  const output: ApiCallMessageEntry[] = [];
  for (const item of messages) {
    if (!item || typeof item !== 'object') continue;
    const message = item as Record<string, unknown>;
    const role = typeof message.role === 'string' && message.role.trim()
      ? message.role.trim().toLowerCase()
      : 'unknown';
    const content = truncateText(maskSensitiveText(extractMessageContentText(message.content)));
    const rawToolCalls = Array.isArray(message.tool_calls)
      ? message.tool_calls
      : (Array.isArray(message.toolCalls) ? message.toolCalls : []);
    const toolCalls: AiToolCall[] = [];
    for (const rawCall of rawToolCalls) {
      if (!rawCall || typeof rawCall !== 'object') continue;
      const record = rawCall as {
        id?: unknown;
        name?: unknown;
        arguments?: unknown;
        function?: { name?: unknown; arguments?: unknown };
      };
      let name = '';
      let rawArgs: unknown;
      if (record.function && typeof record.function.name === 'string') {
        name = record.function.name;
        rawArgs = record.function.arguments;
      } else if (typeof record.name === 'string' && record.name) {
        name = record.name;
        rawArgs = record.arguments;
      }
      if (!name) continue;
      let args: string;
      try {
        args = typeof rawArgs === 'string' ? rawArgs : JSON.stringify(rawArgs ?? {});
      } catch {
        args = '[无法序列化工具参数]';
      }
      toolCalls.push({
        ...(typeof record?.id === 'string' ? { id: record.id } : {}),
        name,
        arguments: truncateText(maskSensitiveText(args)),
      });
    }
    const rawToolCallId = typeof message.tool_call_id === 'string'
      ? message.tool_call_id
      : (typeof message.toolCallId === 'string' ? message.toolCallId : '');
    output.push({
      role,
      content,
      ...(toolCalls.length ? { toolCalls } : {}),
      ...(rawToolCallId ? { toolCallId: rawToolCallId } : {}),
    });
  }
  return output.length ? output : undefined;
}

function normalizeToolCalls(calls?: readonly AiToolCall[]): AiToolCall[] | undefined {
  if (!Array.isArray(calls) || calls.length === 0) return undefined;
  return calls.map((call) => ({
    ...(call.id ? { id: call.id } : {}),
    name: String(call.name || ''),
    arguments: truncateText(maskSensitiveText(String(call.arguments ?? ''))),
  }));
}

function sumToolCallChars(calls?: readonly AiToolCall[]): number {
  if (!calls) return 0;
  let total = 0;
  for (const call of calls) total += call.arguments.length;
  return total;
}

function estimateEntryChars(entry: ApiCallLogEntry): number {
  let total = (entry.requestBodyText?.length ?? 0)
    + (entry.responseText?.length ?? 0)
    + (entry.reasoningText?.length ?? 0)
    + (entry.responseRawText?.length ?? 0)
    + (entry.error?.length ?? 0)
    + sumToolCallChars(entry.responseToolCalls);
  for (const header of entry.requestHeaders) total += header.value.length;
  for (const message of entry.requestMessages ?? []) {
    total += message.content.length + sumToolCallChars(message.toolCalls);
  }
  return total;
}

function normalizePersistLimit(value: unknown): ApiCallLogPersistLimit {
  const numeric = Number(value);
  return (API_CALL_LOG_PERSIST_LIMIT_OPTIONS as readonly number[]).includes(numeric)
    ? (numeric as ApiCallLogPersistLimit)
    : DEFAULT_API_CALL_LOG_PERSIST_LIMIT;
}

function getLocalStorageSafe(): StorageLike | null {
  try {
    if (typeof localStorage !== 'undefined' && localStorage && typeof localStorage.getItem === 'function') {
      return localStorage;
    }
  } catch {
    // Access may throw in sandboxed windows.
  }
  try {
    const win = getHostWindow() as unknown as { localStorage?: StorageLike };
    if (win?.localStorage && typeof win.localStorage.getItem === 'function') return win.localStorage;
  } catch {
    // Ignore unavailable storage.
  }
  return null;
}

function sanitizeLoadedBodyText(raw: string): string {
  const trimmed = raw.trim();
  if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (parsed !== null && typeof parsed === 'object') {
        return JSON.stringify(sanitizeBodyValue(parsed, 0), null, 2);
      }
    } catch {
      // Non-JSON falls through to text masking.
    }
  }
  return maskSensitiveText(raw);
}

function sanitizeLoadedToolCalls(raw: unknown): AiToolCall[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const calls: AiToolCall[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const record = item as { id?: unknown; name?: unknown; arguments?: unknown };
    if (typeof record.name !== 'string' || !record.name) continue;
    calls.push({
      ...(typeof record.id === 'string' && record.id ? { id: record.id } : {}),
      name: record.name,
      arguments: truncateText(maskSensitiveText(String(record.arguments ?? ''))),
    });
  }
  return calls.length > 0 ? calls : undefined;
}

function sanitizeLoadedEntries(raw: unknown): ApiCallLogEntry[] {
  if (!Array.isArray(raw)) return [];
  const valid: ApiCallLogEntry[] = [];
  const kinds: readonly ApiCallKind[] = ['chat', 'models', 'embedding', 'rerank'];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const id = Number(obj.id);
    const startedAt = Number(obj.startedAt);
    if (!Number.isFinite(id) || !Number.isFinite(startedAt)) continue;
    const channel: ApiCallChannel = obj.channel === 'direct' ? 'direct' : 'tavern';
    const kind: ApiCallKind = kinds.includes(obj.kind as ApiCallKind) ? (obj.kind as ApiCallKind) : 'chat';
    const rawStatus = obj.status;
    // Pending entries from a previous session can never complete; finalize as aborted.
    const status: ApiCallStatus = rawStatus === 'success' || rawStatus === 'error' || rawStatus === 'aborted'
      ? rawStatus
      : 'aborted';
    const headers: ApiCallHeaderEntry[] = Array.isArray(obj.requestHeaders)
      ? obj.requestHeaders
        .filter((header): header is Record<string, unknown> => Boolean(header) && typeof header === 'object')
        .filter((header) => typeof header.name === 'string')
        .map((header) => {
          const name = String(header.name);
          return { name, value: sanitizeApiHeaderValue(name, String(header.value ?? '')) };
        })
      : [];
    const requestMessages = normalizeRequestMessages(obj.requestMessages);
    const responseToolCalls = sanitizeLoadedToolCalls(obj.responseToolCalls);
    const requestBodyText = typeof obj.requestBodyText === 'string'
      ? sanitizeLoadedBodyText(obj.requestBodyText)
      : undefined;
    const entry: ApiCallLogEntry = {
      id,
      startedAt,
      ...(typeof obj.finishedAt === 'number' && Number.isFinite(obj.finishedAt) ? { finishedAt: obj.finishedAt } : {}),
      ...(typeof obj.durationMs === 'number' && Number.isFinite(obj.durationMs) ? { durationMs: obj.durationMs } : {}),
      status,
      channel,
      kind,
      source: typeof obj.source === 'string' && obj.source ? obj.source : 'AI 调用',
      ...(typeof obj.presetName === 'string' && obj.presetName ? { presetName: obj.presetName } : {}),
      model: typeof obj.model === 'string' ? obj.model : '',
      ...(typeof obj.format === 'string' && obj.format ? { format: obj.format } : {}),
      stream: obj.stream === true,
      method: typeof obj.method === 'string' && obj.method ? obj.method : 'POST',
      url: maskSensitiveText(typeof obj.url === 'string' ? obj.url : ''),
      ...(typeof obj.proxyPath === 'string' && obj.proxyPath ? { proxyPath: obj.proxyPath } : {}),
      ...(typeof obj.httpStatus === 'number' && Number.isFinite(obj.httpStatus) ? { httpStatus: obj.httpStatus } : {}),
      requestHeaders: headers,
      ...(requestMessages ? { requestMessages } : {}),
      ...(requestBodyText !== undefined ? { requestBodyText } : {}),
      ...(typeof obj.responseText === 'string' ? { responseText: maskSensitiveText(obj.responseText) } : {}),
      ...(typeof obj.reasoningText === 'string' ? { reasoningText: maskSensitiveText(obj.reasoningText) } : {}),
      ...(responseToolCalls ? { responseToolCalls } : {}),
      ...(typeof obj.responseRawText === 'string' ? { responseRawText: maskSensitiveText(obj.responseRawText) } : {}),
      ...(typeof obj.error === 'string' && obj.error
        ? { error: maskSensitiveText(obj.error) }
        : (rawStatus === 'pending' ? { error: PENDING_HYDRATE_ERROR } : {})),
      ...(obj.usage && typeof obj.usage === 'object' ? { usage: obj.usage as AiTokenUsage } : {}),
    };
    valid.push(entry);
  }
  return valid;
}

// ── Default storage adapter (IndexedDB first, localStorage fallback) ───────

function saveFallbackEntries(entries: ApiCallLogEntry[]): void {
  const storage = getLocalStorageSafe();
  if (!storage) return;
  if (entries.length === 0) {
    try {
      storage.removeItem(API_CALL_LOG_FALLBACK_STORAGE_KEY);
    } catch {
      // Ignore quota/access errors.
    }
    return;
  }
  let slice = entries.slice();
  while (slice.length > 0) {
    try {
      const json = JSON.stringify(slice);
      if (json.length <= API_CALL_LOG_FALLBACK_MAX_JSON_CHARS) {
        storage.setItem(API_CALL_LOG_FALLBACK_STORAGE_KEY, json);
        return;
      }
    } catch {
      // Fall through to trimming.
    }
    if (slice.length === 1) {
      const single = slice[0];
      const slim: ApiCallLogEntry = {
        ...single,
        ...(single.requestBodyText
          ? { requestBodyText: `${single.requestBodyText.slice(0, FALLBACK_SLIM_FIELD_CHARS)}\n…（本地回退存储已精简）` }
          : {}),
        ...(single.responseRawText
          ? { responseRawText: `${single.responseRawText.slice(0, FALLBACK_SLIM_FIELD_CHARS)}\n…（本地回退存储已精简）` }
          : {}),
      };
      try {
        storage.setItem(API_CALL_LOG_FALLBACK_STORAGE_KEY, JSON.stringify([slim]));
      } catch {
        // Quota exhausted: silently fall back to memory-only.
      }
      return;
    }
    slice = slice.slice(1);
  }
}

function loadFallbackEntries(): ApiCallLogEntry[] {
  try {
    const storage = getLocalStorageSafe();
    const raw = storage?.getItem(API_CALL_LOG_FALLBACK_STORAGE_KEY);
    if (!raw) return [];
    return sanitizeLoadedEntries(JSON.parse(raw));
  } catch {
    return [];
  }
}

export function createDefaultCallLogStorage(): ApiCallLogStorage {
  let dbPromise: Promise<IdbDatabaseLike | null> | null = null;

  const openDb = (): Promise<IdbDatabaseLike | null> => {
    if (!isIndexedDbAvailable()) return Promise.resolve(null);
    if (dbPromise) return dbPromise;
    const promise = openIdbDatabase(API_CALL_LOG_IDB_NAME, API_CALL_LOG_IDB_VERSION, IDB_STORE_NAME)
      .catch((): IdbDatabaseLike | null => null);
    dbPromise = promise;
    void promise.then((db) => {
      if (!db && dbPromise === promise) dbPromise = null;
    });
    return promise;
  };

  return {
    async load(): Promise<ApiCallLogEntry[]> {
      try {
        const db = await openDb();
        if (db) {
          const tx = db.transaction(IDB_STORE_NAME, 'readonly');
          const data = await idbRequestToPromise(tx.objectStore(IDB_STORE_NAME).get(API_CALL_LOG_IDB_KEY));
          if (Array.isArray(data)) return sanitizeLoadedEntries(data);
        }
      } catch {
        // Fall through to localStorage.
      }
      return loadFallbackEntries();
    },

    async save(entries: ApiCallLogEntry[]): Promise<void> {
      try {
        const db = await openDb();
        if (db) {
          const tx = db.transaction(IDB_STORE_NAME, 'readwrite');
          const done = idbTransactionDone(tx);
          done.catch((): void => undefined);
          const store = tx.objectStore(IDB_STORE_NAME);
          if (entries.length === 0) await idbRequestToPromise(store.delete(API_CALL_LOG_IDB_KEY));
          else await idbRequestToPromise(store.put(entries, API_CALL_LOG_IDB_KEY));
          await done;
          try {
            getLocalStorageSafe()?.removeItem(API_CALL_LOG_FALLBACK_STORAGE_KEY);
          } catch {
            // Best-effort cleanup.
          }
          return;
        }
      } catch {
        // Fall through to localStorage.
      }
      saveFallbackEntries(entries);
    },

    async clear(): Promise<void> {
      try {
        const db = await openDb();
        if (db) {
          const tx = db.transaction(IDB_STORE_NAME, 'readwrite');
          const done = idbTransactionDone(tx);
          done.catch((): void => undefined);
          await idbRequestToPromise(tx.objectStore(IDB_STORE_NAME).delete(API_CALL_LOG_IDB_KEY));
          await done;
        }
      } catch {
        // Ignore IDB failures; still clear fallback.
      }
      try {
        getLocalStorageSafe()?.removeItem(API_CALL_LOG_FALLBACK_STORAGE_KEY);
      } catch {
        // Ignore.
      }
    },

    readPersistLimit(): ApiCallLogPersistLimit {
      try {
        const raw = getLocalStorageSafe()?.getItem(API_CALL_LOG_PERSIST_LIMIT_STORAGE_KEY);
        if (raw === null || raw === undefined || raw === '') return DEFAULT_API_CALL_LOG_PERSIST_LIMIT;
        return normalizePersistLimit(Number(raw));
      } catch {
        return DEFAULT_API_CALL_LOG_PERSIST_LIMIT;
      }
    },

    writePersistLimit(limit: ApiCallLogPersistLimit): void {
      try {
        getLocalStorageSafe()?.setItem(API_CALL_LOG_PERSIST_LIMIT_STORAGE_KEY, String(limit));
      } catch {
        // Memory preference survives even when storage is unavailable.
      }
    },
  };
}

export function createMemoryCallLogStorage(options: {
  entries?: ApiCallLogEntry[];
  persistLimit?: ApiCallLogPersistLimit;
} = {}): ApiCallLogStorage {
  let stored = options.entries ? options.entries.map((entry) => ({ ...entry })) : [];
  let limit: ApiCallLogPersistLimit = normalizePersistLimit(
    options.persistLimit ?? DEFAULT_API_CALL_LOG_PERSIST_LIMIT,
  );
  return {
    async load() {
      return stored.map((entry) => ({ ...entry }));
    },
    async save(entries) {
      stored = entries.map((entry) => ({ ...entry }));
    },
    async clear() {
      stored = [];
    },
    readPersistLimit() {
      return limit;
    },
    writePersistLimit(next) {
      limit = normalizePersistLimit(next);
    },
  };
}

// ── Logger ─────────────────────────────────────────────────────────────────

export class ApiCallLogger {
  private readonly capacityLimit: number;
  private readonly maxFieldChars: number;
  private readonly maxTotalChars: number;
  private readonly debounceMs: number;
  private readonly storage: ApiCallLogStorage | null;
  private readonly now: () => number;

  private entries: ApiCallLogEntry[] = [];
  private nextId = 1;
  private readonly subscribers = new Set<ApiCallLogSubscriber>();
  private persistLimit: ApiCallLogPersistLimit;

  private hydrated = false;
  private hydratePromise: Promise<void> | null = null;
  private clearedBeforeHydration = false;
  private persistGeneration = 0;
  private persistQueue: Promise<void> = Promise.resolve();
  private pendingPersistAction: 'save' | 'clear' | null = null;
  private persistTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(options: ApiCallLoggerOptions = {}) {
    this.capacityLimit = Math.max(1, Math.floor(Number(options.capacity) || API_CALL_LOG_MAX_ENTRIES));
    this.maxFieldChars = Math.max(1, Math.floor(Number(options.maxFieldChars) || API_CALL_LOG_MAX_FIELD_CHARS));
    this.maxTotalChars = Math.max(1, Math.floor(Number(options.maxTotalChars) || API_CALL_LOG_MAX_TOTAL_CHARS));
    this.debounceMs = Math.max(0, Number(options.persistDebounceMs ?? PERSIST_DEBOUNCE_MS) || 0);
    this.storage = options.storage === undefined ? createDefaultCallLogStorage() : options.storage;
    this.now = options.now ?? (() => Date.now());
    let initialLimit: unknown = options.persistLimit;
    if (initialLimit === undefined) {
      try {
        initialLimit = this.storage?.readPersistLimit();
      } catch {
        initialLimit = undefined;
      }
    }
    this.persistLimit = normalizePersistLimit(initialLimit);
  }

  get size(): number {
    return this.entries.length;
  }

  get capacity(): number {
    return this.capacityLimit;
  }

  // ── Mutation API ──────────────────────────────────────────────────────

  recordStart(input: StartApiCallLogInput): number {
    const id = this.nextId++;
    const entry: ApiCallLogEntry = {
      id,
      startedAt: this.now(),
      status: 'pending',
      channel: input.channel === 'direct' ? 'direct' : 'tavern',
      kind: input.kind ?? 'chat',
      source: String(input.source || 'AI 调用'),
      ...(input.presetName ? { presetName: String(input.presetName) } : {}),
      model: String(input.model || ''),
      ...(input.format ? { format: String(input.format) } : {}),
      stream: input.stream === true,
      method: String(input.method || 'POST').toUpperCase(),
      url: maskSensitiveText(String(input.url || '')),
      ...(input.proxyPath ? { proxyPath: String(input.proxyPath) } : {}),
      requestHeaders: sanitizeApiCallHeaders(input.requestHeaders),
      ...(input.requestMessages !== undefined
        ? { requestMessages: normalizeRequestMessages(input.requestMessages) }
        : {}),
      ...(input.requestBody !== undefined
        ? { requestBodyText: serializeRequestBody(input.requestBody) }
        : {}),
    };
    this.entries.push(entry);
    if (this.entries.length > this.capacityLimit) {
      this.entries.splice(0, this.entries.length - this.capacityLimit);
    }
    this.enforceTotalCharBudget();
    this.notify();
    this.schedulePersist('save');
    return id;
  }

  updateEntry(id: number | undefined, patch: ApiCallLogPatch): void {
    if (id === undefined) return;
    const entry = this.findEntry(id);
    if (!entry) return;

    if (typeof patch.httpStatus === 'number' && Number.isFinite(patch.httpStatus)) {
      entry.httpStatus = patch.httpStatus;
    }
    if (patch.responseText !== undefined) {
      entry.responseText = this.truncate(maskSensitiveText(patch.responseText));
    }
    if (patch.reasoningText !== undefined && patch.reasoningText !== '') {
      entry.reasoningText = this.truncate(maskSensitiveText(patch.reasoningText));
    }
    if (patch.responseToolCalls !== undefined) {
      const normalized = normalizeToolCalls(patch.responseToolCalls);
      if (normalized) entry.responseToolCalls = normalized;
    }
    if (patch.responseRawText !== undefined) {
      if (patch.overwriteRawText === true || !entry.responseRawText) {
        entry.responseRawText = this.truncate(maskSensitiveText(patch.responseRawText));
      }
    }
    if (patch.error !== undefined && patch.error !== '') {
      entry.error = this.truncate(maskSensitiveText(patch.error), MAX_ERROR_CHARS);
    }
    if (patch.usage) {
      entry.usage = { ...(entry.usage || {}), ...patch.usage };
    }
    if (patch.status && patch.status !== 'pending') {
      const canTransition = patch.forceStatus === true
        || entry.status === 'pending'
        || (entry.status === 'success' && (patch.status === 'error' || patch.status === 'aborted'));
      if (canTransition) {
        entry.status = patch.status;
        if (entry.finishedAt === undefined) {
          entry.finishedAt = this.now();
          entry.durationMs = Math.max(0, entry.finishedAt - entry.startedAt);
        }
      }
    }

    this.enforceTotalCharBudget();
    this.notify();
    this.schedulePersist('save');
  }

  recordSuccess(id: number | undefined, patch: Omit<ApiCallLogPatch, 'status'> = {}): void {
    this.updateEntry(id, { ...patch, status: 'success' });
  }

  recordError(id: number | undefined, patch: ApiCallLogErrorPatch = {}): void {
    this.updateEntry(id, { ...patch, status: patch.status === 'aborted' ? 'aborted' : 'error' });
  }

  clearEntries(): void {
    if (!this.hydrated) this.clearedBeforeHydration = true;
    this.entries = [];
    this.notify();
    this.schedulePersist('clear');
  }

  // ── Query API ─────────────────────────────────────────────────────────

  listEntries(): ApiCallLogEntry[] {
    return this.entries.map((entry) => ({
      ...entry,
      requestHeaders: entry.requestHeaders.map((header) => ({ ...header })),
      ...(entry.requestMessages
        ? {
          requestMessages: entry.requestMessages.map((message) => ({
            ...message,
            ...(message.toolCalls ? { toolCalls: message.toolCalls.map((call) => ({ ...call })) } : {}),
          })),
        }
        : {}),
      ...(entry.responseToolCalls
        ? { responseToolCalls: entry.responseToolCalls.map((call) => ({ ...call })) }
        : {}),
      ...(entry.usage ? { usage: { ...entry.usage } } : {}),
    }));
  }

  getEntry(id: number): ApiCallLogEntry | null {
    const entry = this.findEntry(id);
    return entry ? { ...entry, requestHeaders: entry.requestHeaders.map((header) => ({ ...header })) } : null;
  }

  subscribe(callback: ApiCallLogSubscriber): () => void {
    this.subscribers.add(callback);
    return () => {
      this.subscribers.delete(callback);
    };
  }

  getPersistLimit(): ApiCallLogPersistLimit {
    return this.persistLimit;
  }

  setPersistLimit(limit: unknown): ApiCallLogPersistLimit {
    const next = normalizePersistLimit(limit);
    this.persistLimit = next;
    try {
      this.storage?.writePersistLimit(next);
    } catch {
      // Keep memory preference.
    }
    this.notify();
    this.schedulePersist('save');
    return next;
  }

  // ── Persistence ───────────────────────────────────────────────────────

  hydrate(): Promise<void> {
    if (this.hydrated) return Promise.resolve();
    if (this.hydratePromise) return this.hydratePromise;
    const storage = this.storage;
    if (!storage) {
      this.hydrated = true;
      return Promise.resolve();
    }
    const generation = this.persistGeneration;
    this.hydratePromise = storage.load()
      .then((loaded) => {
        if (generation !== this.persistGeneration) return;
        this.hydrated = true;
        this.hydratePromise = null;
        const stored = sanitizeLoadedEntries(loaded);
        if (this.clearedBeforeHydration || stored.length === 0) return;
        const keptStored = stored.slice(-this.persistLimit);
        const runtimeIds = new Set(this.entries.map((item) => item.id));
        let maxId = this.entries.reduce((acc, item) => Math.max(acc, item.id), this.nextId - 1);
        for (const item of keptStored) {
          if (item.id > maxId) maxId = item.id;
        }
        const mergedStored = keptStored.map((item) => {
          if (!runtimeIds.has(item.id)) return item;
          maxId += 1;
          return { ...item, id: maxId };
        });
        this.nextId = Math.max(this.nextId, maxId + 1);
        this.entries = [...mergedStored, ...this.entries];
        if (this.entries.length > this.capacityLimit) {
          this.entries.splice(0, this.entries.length - this.capacityLimit);
        }
        this.enforceTotalCharBudget();
        this.notify();
      })
      .catch(() => {
        if (generation !== this.persistGeneration) return;
        this.hydrated = true;
        this.hydratePromise = null;
      });
    return this.hydratePromise;
  }

  async flushPersistence(): Promise<void> {
    this.runPersist();
    if (this.hydratePromise) await this.hydratePromise;
    await this.persistQueue;
  }

  resetForTests(options: { keepStorage?: boolean } = {}): void {
    this.persistGeneration += 1;
    this.entries = [];
    this.nextId = 1;
    this.subscribers.clear();
    this.hydrated = false;
    this.hydratePromise = null;
    this.clearedBeforeHydration = false;
    this.pendingPersistAction = null;
    this.cancelPersistTimer();
    this.persistQueue = Promise.resolve();
    if (options.keepStorage !== true && this.storage) {
      void this.storage.clear().catch((): void => undefined);
    }
    let storedLimit: unknown;
    try {
      storedLimit = this.storage?.readPersistLimit();
    } catch {
      storedLimit = undefined;
    }
    this.persistLimit = normalizePersistLimit(storedLimit);
  }

  // ── Internals ─────────────────────────────────────────────────────────

  private truncate(text: string, maxChars: number = this.maxFieldChars): string {
    return truncateText(text, maxChars);
  }

  private findEntry(id: number): ApiCallLogEntry | undefined {
    for (let index = this.entries.length - 1; index >= 0; index -= 1) {
      if (this.entries[index].id === id) return this.entries[index];
    }
    return undefined;
  }

  /** Evicts only the oldest entries; the newest one is always kept. */
  private enforceTotalCharBudget(): void {
    if (this.entries.length <= 1) return;
    let total = 0;
    for (const entry of this.entries) total += estimateEntryChars(entry);
    let evictCount = 0;
    while (total > this.maxTotalChars && evictCount < this.entries.length - 1) {
      total -= estimateEntryChars(this.entries[evictCount]);
      evictCount += 1;
    }
    if (evictCount > 0) this.entries.splice(0, evictCount);
  }

  private notify(): void {
    for (const subscriber of this.subscribers) {
      try {
        subscriber();
      } catch {
        // Subscriber failures must not break the request path.
      }
    }
  }

  private cancelPersistTimer(): void {
    if (this.persistTimer === null) return;
    clearTimeout(this.persistTimer);
    this.persistTimer = null;
  }

  /** Clear persists immediately; saves collapse into a debounced window. */
  private schedulePersist(action: 'save' | 'clear'): void {
    if (!this.storage) return;
    this.pendingPersistAction = action;
    if (action === 'clear') {
      this.runPersist();
      return;
    }
    if (this.persistTimer !== null) return;
    this.persistTimer = setTimeout(() => this.runPersist(), this.debounceMs);
  }

  private runPersist(): void {
    this.cancelPersistTimer();
    if (this.pendingPersistAction === null) return;
    const generation = this.persistGeneration;
    this.persistQueue = this.persistQueue
      .then(async () => {
        if (generation !== this.persistGeneration) return;
        const action = this.pendingPersistAction;
        this.pendingPersistAction = null;
        const storage = this.storage;
        if (!action || !storage) return;
        if (action === 'clear') {
          await storage.clear();
          return;
        }
        // Restore older persisted entries first so a fresh session never overwrites them.
        await this.hydrate();
        if (generation !== this.persistGeneration) return;
        await storage.save(this.entries.slice(-this.persistLimit));
      })
      .catch(() => {
        // Persistence failures must not affect in-memory logs or requests.
      });
  }
}

export const apiCallLogger = new ApiCallLogger();
