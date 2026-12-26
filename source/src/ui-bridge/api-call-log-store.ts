/**
 * ui-bridge/api-call-log-store.ts — Per-binding rich API call log store with
 * credential redaction and configurable persistence limit (1 / 3 / 5 / 10 / 20).
 *
 * Persistence: IndexedDB (`shujuku_v120_apiCallLog_v1`, the pre-rewrite baseline
 * database name, so legacy entries load in place) is the primary store. When
 * IndexedDB is unavailable the store falls back to a bounded localStorage copy
 * (512K JSON cap, oldest-first eviction) and finally to pure in-memory state.
 * Writes are debounced (300ms) and async; `clear()` cancels pending writes and
 * removes fallback keys synchronously so it is deterministic in jsdom tests.
 *
 * Zero global mutable singletons, zero legacy imports, zero `any`.
 */

import {
  isSensitiveSecretKey,
  maskSensitiveLogText,
  sanitizeHeaderLinesText,
  sanitizeHeaderValue,
} from './log-buffer';
import type {
  ApiCallChannel,
  ApiCallHeaderEntry,
  ApiCallKind,
  ApiCallLogEntry,
  ApiCallMessageEntry,
  ApiCallStatus,
  ApiCallToolCall,
  ApiCallUsage,
} from './v3-extra-facades';

export const API_CALL_LOG_PERSIST_LIMIT_OPTIONS = [1, 3, 5, 10, 20] as const;
export type ApiCallLogPersistLimit = (typeof API_CALL_LOG_PERSIST_LIMIT_OPTIONS)[number];
export const DEFAULT_API_CALL_LOG_PERSIST_LIMIT: ApiCallLogPersistLimit = 5;
export const DEFAULT_API_CALL_LOG_CAPACITY = 200;

/** Per-field character cap applied to every large text field of a log entry. */
export const API_CALL_LOG_MAX_FIELD_CHARS = 500_000;
/** Total character budget for the persisted slice (oldest entries evicted first). */
export const API_CALL_LOG_MAX_TOTAL_CHARS = 20_000_000;
/** localStorage fallback JSON cap (keeps the 5MB TT WebView quota safe). */
export const API_CALL_LOG_FALLBACK_MAX_JSON_CHARS = 512_000;

const PERSIST_DEBOUNCE_MS = 300;
const PERSIST_LIMIT_STORAGE_KEY = 'acu_api_call_log_persist_limit';
const LEGACY_PERSIST_LIMIT_STORAGE_KEY_V1 = 'acu_api_call_log_persist_limit_v1';
const FALLBACK_ENTRIES_STORAGE_KEY = 'acu_api_call_log_entries';
const LEGACY_ENTRIES_STORAGE_KEY_V1 = 'acu_api_call_log_entries_v1';
const IDB_NAME = 'shujuku_v120_apiCallLog_v1';
const IDB_STORE = 'kv';
const IDB_KEY = 'entries';
const IDB_OPEN_TIMEOUT_MS = 5000;
const TRUNCATION_SUFFIX = '\n…（已截断）';

const HEADER_TEXT_KEYS = new Set([
  'custom_include_headers',
  'requestheaders',
  'requestheadersraw',
]);

export interface UiApiCallLogStoreOptions {
  /** Defaults to `globalThis.indexedDB`; pass `null` to force the fallback path. */
  readonly indexedDB?: IDBFactory | null;
  /** Defaults to the global `localStorage`; pass `null` for pure in-memory mode. */
  readonly storage?: Storage | null;
  readonly persistDebounceMs?: number;
  /** Persistence-failure reporter; defaults to a once-per-episode `console.warn`. */
  readonly logger?: { warn: (...args: unknown[]) => void } | null;
}

export interface StartApiCallLogInput {
  readonly channel: ApiCallChannel;
  readonly kind?: ApiCallKind;
  readonly source?: string;
  readonly presetName?: string;
  readonly model?: string;
  readonly format?: string;
  readonly stream?: boolean;
  readonly method?: string;
  readonly url?: string;
  readonly proxyPath?: string;
  readonly requestHeaders?:
    | string
    | ReadonlyArray<readonly [string, string]>
    | readonly ApiCallHeaderEntry[]
    | Readonly<Record<string, string>>;
  readonly requestMessages?: readonly ApiCallMessageEntry[];
  readonly requestBody?: unknown;
  readonly requestBodyText?: string;
}

export interface FinishApiCallLogPatch {
  readonly status: ApiCallStatus;
  readonly httpStatus?: number;
  readonly responseText?: string;
  readonly reasoningText?: string;
  /** Accepts normalized tool calls and raw provider shapes (normalized on store). */
  readonly responseToolCalls?: readonly unknown[];
  readonly responseRawText?: string;
  readonly error?: string;
  readonly usage?: ApiCallUsage;
}

export function truncateApiCallLogField(
  value: string | undefined,
  maxChars: number = API_CALL_LOG_MAX_FIELD_CHARS,
): string | undefined {
  if (value === undefined) return undefined;
  if (value.length <= maxChars) return value;
  const suffix = TRUNCATION_SUFFIX;
  if (maxChars <= suffix.length) return value.slice(0, maxChars);
  return `${value.slice(0, maxChars - suffix.length)}${suffix}`;
}

function maskSecretValue(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return '';
  const schemeMatch = /^(bearer|basic)[^\S\r\n]+\S/i.exec(trimmed);
  if (schemeMatch && schemeMatch[1]) {
    const scheme = schemeMatch[1].toLowerCase() === 'basic' ? 'Basic' : 'Bearer';
    return `${scheme} ***`;
  }
  return '***';
}

function normalizeAndMaskHeaders(
  input: StartApiCallLogInput['requestHeaders'],
): ApiCallHeaderEntry[] {
  if (!input) return [];
  const entries: ApiCallHeaderEntry[] = [];
  if (typeof input === 'string') {
    const trimmedInput = input.trim();
    if (!trimmedInput) return [];
    if (trimmedInput.startsWith('{')) {
      try {
        const parsed: unknown = JSON.parse(trimmedInput);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          for (const [name, raw] of Object.entries(parsed as Record<string, unknown>)) {
            const value = String(raw ?? '');
            entries.push({ name, value: sanitizeHeaderValue(name, value) });
          }
          return entries;
        }
      } catch {
        // Fall through to newline-separated header parsing.
      }
    }
    for (const line of input.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const colon = trimmed.indexOf(':');
      if (colon > 0) {
        const name = trimmed.slice(0, colon).trim();
        const raw = trimmed.slice(colon + 1).trim();
        entries.push({ name, value: sanitizeHeaderValue(name, raw) });
      } else {
        entries.push({ name: 'Header', value: maskSensitiveLogText(trimmed) });
      }
    }
    return entries;
  }
  if (Array.isArray(input)) {
    for (const item of input) {
      if (Array.isArray(item) && item.length >= 2) {
        const name = String(item[0] ?? '');
        const raw = String(item[1] ?? '');
        entries.push({ name, value: sanitizeHeaderValue(name, raw) });
      } else if (item && typeof item === 'object' && 'name' in item && 'value' in item) {
        const rec = item as ApiCallHeaderEntry;
        const name = String(rec.name ?? '');
        const raw = String(rec.value ?? '');
        entries.push({ name, value: sanitizeHeaderValue(name, raw) });
      }
    }
    return entries;
  }
  for (const [name, raw] of Object.entries(input)) {
    const value = String(raw ?? '');
    entries.push({ name, value: sanitizeHeaderValue(name, value) });
  }
  return entries;
}

function redactObject(value: unknown, seen = new WeakSet<object>()): unknown {
  if (typeof value === 'string') return maskSensitiveLogText(value);
  if (value === null || value === undefined || typeof value !== 'object') return value;
  const obj = value as object;
  if (seen.has(obj)) return '[Circular]';
  seen.add(obj);
  if (Array.isArray(value)) {
    return value.map(item => redactObject(item, seen));
  }
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    const lowerKey = key.toLowerCase();
    if (typeof val === 'string') {
      if (HEADER_TEXT_KEYS.has(lowerKey)) {
        out[key] = sanitizeHeaderLinesText(val);
      } else if (lowerKey === 'custom_include_body') {
        try {
          const parsed: unknown = JSON.parse(val);
          out[key] = JSON.stringify(redactObject(parsed, seen));
        } catch {
          out[key] = maskSensitiveLogText(val);
        }
      } else if (isSensitiveSecretKey(key)) {
        out[key] = maskSecretValue(val);
      } else {
        out[key] = maskSensitiveLogText(val);
      }
    } else if (lowerKey === 'requestheaders' && val !== null && typeof val === 'object') {
      out[key] = normalizeAndMaskHeaders(
        val as StartApiCallLogInput['requestHeaders'],
      );
    } else if (isSensitiveSecretKey(key) && val !== null && val !== undefined) {
      out[key] = typeof val === 'object' ? redactObject(val, seen) : '***';
    } else {
      out[key] = redactObject(val, seen);
    }
  }
  return out;
}

function serializeRequestBody(body: unknown, bodyText?: string): string | undefined {
  let serialized: string | undefined;
  if (bodyText !== undefined) {
    try {
      const parsed: unknown = JSON.parse(bodyText);
      serialized = JSON.stringify(redactObject(parsed), null, 2);
    } catch {
      serialized = maskSensitiveLogText(bodyText);
    }
  } else if (body !== undefined) {
    try {
      serialized = JSON.stringify(redactObject(body), null, 2);
    } catch {
      serialized = maskSensitiveLogText(String(body));
    }
  }
  return truncateApiCallLogField(serialized);
}

function stringifyToolArguments(raw: unknown): string {
  if (raw === undefined || raw === null) return '';
  if (typeof raw === 'string') return raw;
  try {
    return JSON.stringify(raw) ?? String(raw);
  } catch {
    return String(raw);
  }
}

/**
 * Normalizes normalized (`{id?,name,arguments}`) and raw provider tool-call
 * shapes (`tool_calls[]`, Anthropic `tool_use`, Gemini `functionCall`, …)
 * into the stored shape, redacting secrets in arguments.
 */
function sanitizeToolCalls(toolCalls: readonly unknown[]): ApiCallToolCall[] {
  const out: ApiCallToolCall[] = [];
  for (const item of toolCalls) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const fnRec =
      rec['function'] && typeof rec['function'] === 'object' && !Array.isArray(rec['function'])
        ? (rec['function'] as Record<string, unknown>)
        : null;
    const rawId = rec['id'] ?? rec['toolCallId'] ?? rec['callId'] ?? rec['call_id'];
    const rawName = rec['name'] ?? fnRec?.['name'] ?? rec['tool'] ?? rec['functionCall'];
    const name = typeof rawName === 'string' && rawName.trim() ? rawName : 'tool';
    const rawArgs =
      rec['arguments'] ?? rec['args'] ?? rec['input'] ?? fnRec?.['arguments'] ?? fnRec?.['input'];
    out.push({
      ...(typeof rawId === 'string' && rawId ? { id: rawId } : {}),
      name,
      arguments: truncateApiCallLogField(maskSensitiveLogText(stringifyToolArguments(rawArgs))) ?? '',
    });
  }
  return out;
}

function sanitizeMessages(messages: readonly ApiCallMessageEntry[]): ApiCallMessageEntry[] {
  return messages.map(m => ({
    role: String(m.role ?? ''),
    content: truncateApiCallLogField(maskSensitiveLogText(String(m.content ?? ''))) ?? '',
    ...(m.toolCallId !== undefined ? { toolCallId: m.toolCallId } : {}),
    ...(m.toolCalls !== undefined ? { toolCalls: sanitizeToolCalls(m.toolCalls) } : {}),
  }));
}

function headersEqual(raw: unknown, sanitized: readonly ApiCallHeaderEntry[]): boolean {
  if (!Array.isArray(raw)) return sanitized.length === 0 && (raw === undefined || raw === null);
  if (raw.length !== sanitized.length) return false;
  for (let i = 0; i < raw.length; i += 1) {
    const a: unknown = raw[i];
    const b = sanitized[i];
    if (!a || typeof a !== 'object' || !b) return false;
    const rec = a as Record<string, unknown>;
    if (rec.name !== b.name || rec.value !== b.value) return false;
  }
  return true;
}

function jsonTextsSemanticallyEqual(a: string, b: string): boolean {
  try {
    return JSON.stringify(JSON.parse(a) as unknown) === JSON.stringify(JSON.parse(b) as unknown);
  } catch {
    return false;
  }
}

/**
 * Re-sanitizes a complete API call log entry across every displayable and exportable field.
 */
export function sanitizeApiCallLogEntry(entry: ApiCallLogEntry): ApiCallLogEntry {
  return sanitizeStoredEntryWithFlag(entry).entry ?? entry;
}

const VALID_STATUSES = new Set(['pending', 'success', 'error', 'aborted']);

function sanitizeStoredEntryWithFlag(
  raw: unknown,
  options?: { forRestore?: boolean },
): { entry: ApiCallLogEntry | null; changed: boolean } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { entry: null, changed: true };
  }
  const src = raw as Record<string, unknown>;
  let changed = false;

  const rawUrl = typeof src.url === 'string' ? src.url : '';
  const url = maskSensitiveLogText(rawUrl);
  if (url !== src.url) changed = true;

  let proxyPath: string | undefined;
  if (typeof src.proxyPath === 'string') {
    proxyPath = maskSensitiveLogText(src.proxyPath);
    if (proxyPath !== src.proxyPath) changed = true;
  } else if (src.proxyPath !== undefined) {
    changed = true;
  }

  const rawHeaders = src.requestHeaders as StartApiCallLogInput['requestHeaders'];
  const requestHeaders = normalizeAndMaskHeaders(rawHeaders);
  if (!headersEqual(src.requestHeaders, requestHeaders)) changed = true;

  let requestMessages: ApiCallMessageEntry[] | undefined;
  if (Array.isArray(src.requestMessages)) {
    const safeMessages = sanitizeMessages(src.requestMessages as readonly ApiCallMessageEntry[]);
    if (JSON.stringify(safeMessages) !== JSON.stringify(src.requestMessages)) {
      changed = true;
    }
    requestMessages = safeMessages;
  }

  let requestBodyText: string | undefined;
  if (typeof src.requestBodyText === 'string') {
    const sanitizedBody = serializeRequestBody(undefined, src.requestBodyText);
    // Avoid flagging (and rewriting) entries whose only difference is JSON formatting.
    if (sanitizedBody !== undefined && jsonTextsSemanticallyEqual(src.requestBodyText, sanitizedBody)) {
      requestBodyText = src.requestBodyText;
    } else {
      requestBodyText = sanitizedBody;
      if (requestBodyText !== src.requestBodyText) changed = true;
    }
  }

  let responseText: string | undefined;
  if (typeof src.responseText === 'string') {
    responseText = truncateApiCallLogField(maskSensitiveLogText(src.responseText));
    if (responseText !== src.responseText) changed = true;
  }

  let reasoningText: string | undefined;
  if (typeof src.reasoningText === 'string') {
    reasoningText = truncateApiCallLogField(maskSensitiveLogText(src.reasoningText));
    if (reasoningText !== src.reasoningText) changed = true;
  }

  let responseToolCalls: ApiCallToolCall[] | undefined;
  if (Array.isArray(src.responseToolCalls)) {
    const safeToolCalls = sanitizeToolCalls(src.responseToolCalls);
    if (JSON.stringify(safeToolCalls) !== JSON.stringify(src.responseToolCalls)) {
      changed = true;
    }
    responseToolCalls = safeToolCalls;
  }

  let responseRawText: string | undefined;
  if (typeof src.responseRawText === 'string') {
    responseRawText = truncateApiCallLogField(maskSensitiveLogText(src.responseRawText));
    if (responseRawText !== src.responseRawText) changed = true;
  }

  let status: ApiCallStatus = (src.status as ApiCallStatus) ?? 'pending';
  let error: string | undefined;
  if (typeof src.error === 'string') {
    error = truncateApiCallLogField(maskSensitiveLogText(src.error));
    if (error !== src.error) changed = true;
  }
  if (options?.forRestore === true) {
    // Entries left `pending` by a previous page session can never finish now.
    if (status === 'pending' || !VALID_STATUSES.has(status)) {
      status = 'aborted';
      changed = true;
      if (error === undefined) error = '页面刷新或关闭时请求尚未完成';
    }
  }

  const base = raw as ApiCallLogEntry;
  const sanitized: ApiCallLogEntry = {
    ...base,
    url,
    status,
    ...(proxyPath !== undefined ? { proxyPath } : {}),
    requestHeaders,
    ...(requestMessages !== undefined ? { requestMessages } : {}),
    ...(requestBodyText !== undefined ? { requestBodyText } : {}),
    ...(responseText !== undefined ? { responseText } : {}),
    ...(reasoningText !== undefined ? { reasoningText } : {}),
    ...(responseToolCalls !== undefined ? { responseToolCalls } : {}),
    ...(responseRawText !== undefined ? { responseRawText } : {}),
    ...(error !== undefined ? { error } : {}),
  };
  return { entry: sanitized, changed };
}

function normalizePersistLimit(limit: unknown): ApiCallLogPersistLimit {
  const num = Number(limit);
  if ((API_CALL_LOG_PERSIST_LIMIT_OPTIONS as readonly number[]).includes(num)) {
    return num as ApiCallLogPersistLimit;
  }
  return DEFAULT_API_CALL_LOG_PERSIST_LIMIT;
}

function idbRequestToPromise<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed'));
  });
}

function idbTransactionDone(transaction: IDBTransaction): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => reject(transaction.error ?? new Error('IndexedDB transaction aborted'));
    transaction.onerror = () => reject(transaction.error ?? new Error('IndexedDB transaction failed'));
  });
}

const idbDbCache = new WeakMap<object, Promise<IDBDatabase | null>>();

function openApiCallLogDb(factory: IDBFactory): Promise<IDBDatabase | null> {
  const cached = idbDbCache.get(factory);
  if (cached) return cached;
  const pending = new Promise<IDBDatabase | null>((resolve) => {
    let settled = false;
    const timer = globalThis.setTimeout(() => {
      if (settled) return;
      settled = true;
      idbDbCache.delete(factory);
      resolve(null);
    }, IDB_OPEN_TIMEOUT_MS);
    const finish = (db: IDBDatabase | null): void => {
      if (settled) return;
      settled = true;
      globalThis.clearTimeout(timer);
      if (db === null) idbDbCache.delete(factory);
      resolve(db);
    };
    try {
      const request = factory.open(IDB_NAME, 1);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(IDB_STORE)) {
          db.createObjectStore(IDB_STORE);
        }
      };
      request.onsuccess = () => finish(request.result);
      request.onerror = () => finish(null);
      request.onblocked = () => finish(null);
    } catch {
      finish(null);
    }
  });
  idbDbCache.set(factory, pending);
  return pending;
}

export class UiApiCallLogStore {
  private readonly capacity: number;
  private readonly storage: Storage | null;
  private readonly idbFactory: IDBFactory | null;
  private readonly persistDebounceMs: number;
  private readonly logger: { warn: (...args: unknown[]) => void } | null;
  private entries: ApiCallLogEntry[] = [];
  private nextId = 1;
  private persistLimit: ApiCallLogPersistLimit = DEFAULT_API_CALL_LOG_PERSIST_LIMIT;
  private readonly listeners = new Set<() => void>();
  private persistTimer: ReturnType<typeof setTimeout> | null = null;
  private writeChain: Promise<void> = Promise.resolve();
  private persistEpoch = 0;
  private persistWarned = false;
  private restoredEntryIds: ReadonlySet<number> = new Set<number>();

  constructor(capacity = DEFAULT_API_CALL_LOG_CAPACITY, options: UiApiCallLogStoreOptions = {}) {
    this.capacity = Math.max(1, Math.trunc(capacity));
    this.storage = options.storage !== undefined ? options.storage : UiApiCallLogStore.defaultStorage();
    this.idbFactory = options.indexedDB !== undefined ? options.indexedDB : UiApiCallLogStore.defaultIndexedDB();
    this.persistDebounceMs =
      typeof options.persistDebounceMs === 'number' && Number.isFinite(options.persistDebounceMs) && options.persistDebounceMs >= 0
        ? Math.floor(options.persistDebounceMs)
        : PERSIST_DEBOUNCE_MS;
    this.logger = options.logger !== undefined ? options.logger : null;
    const restored = this.restoreFromLocalStorage();
    void this.loadAndMergeIdbEntries(restored.dirty);
  }

  private static defaultStorage(): Storage | null {
    try {
      return typeof localStorage !== 'undefined' ? localStorage : null;
    } catch {
      return null;
    }
  }

  private static defaultIndexedDB(): IDBFactory | null {
    try {
      const factory = (globalThis as { indexedDB?: unknown }).indexedDB;
      return factory && typeof factory === 'object' ? (factory as IDBFactory) : null;
    } catch {
      return null;
    }
  }

  private restoreFromLocalStorage(): { dirty: boolean } {
    let dirty = false;
    try {
      const storage = this.storage;
      if (!storage) return { dirty: false };
      const savedLimit = storage.getItem(PERSIST_LIMIT_STORAGE_KEY) ?? storage.getItem(LEGACY_PERSIST_LIMIT_STORAGE_KEY_V1);
      if (savedLimit !== null) {
        this.persistLimit = normalizePersistLimit(savedLimit);
        if (storage.getItem(PERSIST_LIMIT_STORAGE_KEY) === null && savedLimit !== null) dirty = true;
      }
      const byId = new Map<number, ApiCallLogEntry>();
      // Legacy `_v1` first so the current key wins on duplicate ids.
      for (const key of [LEGACY_ENTRIES_STORAGE_KEY_V1, FALLBACK_ENTRIES_STORAGE_KEY]) {
        const savedEntries = storage.getItem(key);
        if (!savedEntries) continue;
        if (key === LEGACY_ENTRIES_STORAGE_KEY_V1) dirty = true;
        const parsed: unknown = JSON.parse(savedEntries);
        if (!Array.isArray(parsed)) continue;
        for (const rawItem of parsed.slice(-this.capacity)) {
          const { entry, changed } = sanitizeStoredEntryWithFlag(rawItem, { forRestore: true });
          if (changed) dirty = true;
          if (entry && typeof entry.id === 'number' && Number.isFinite(entry.id)) {
            byId.set(entry.id, entry);
          }
        }
      }
      this.entries = [...byId.values()].sort((a, b) => a.startedAt - b.startedAt || a.id - b.id);
      this.restoredEntryIds = new Set(this.entries.map(item => item.id));
      const maxId = this.entries.reduce((acc, item) => Math.max(acc, item.id || 0), 0);
      this.nextId = maxId + 1;
    } catch {
      // Ignore storage access errors in restricted hosts.
    }
    return { dirty };
  }

  private async loadAndMergeIdbEntries(localDirty: boolean): Promise<void> {
    const loadEpoch = this.persistEpoch;
    const idbEntries = await this.loadIdbEntries();
    if (idbEntries === null) {
      // IndexedDB unavailable/failed: keep the restored local entries and
      // persist them through the bounded fallback on the next flush.
      if (localDirty || this.entries.length > 0) this.schedulePersist();
      return;
    }
    if (loadEpoch !== this.persistEpoch) {
      // clear() ran while loading: never resurrect pre-clear persisted entries.
      return;
    }
    // Entries already present in IDB make the legacy localStorage copy
    // redundant: drop the legacy `acu_api_call_log_entries` key immediately
    // instead of waiting for the next debounced persist (which may never
    // be scheduled when nothing else changed).
    if (this.entries.length > 0) {
      const idbIds = new Set(idbEntries.map(entry => entry.id));
      const restoredPresent = this.entries.filter(entry => this.restoredEntryIds.has(entry.id));
      const allRestoredInIdb = restoredPresent.length > 0
        ? restoredPresent.every(entry => idbIds.has(entry.id))
        : this.entries.every(entry => idbIds.has(entry.id));
      if (allRestoredInIdb) {
        try {
          this.storage?.removeItem(FALLBACK_ENTRIES_STORAGE_KEY);
        } catch {
          // Ignore storage access errors in restricted hosts.
        }
      }
    }
    const hasLocalOnlyEntries = idbEntries.length === 0 && this.entries.length > 0;
    // Hydration race (master `hydrateApiCallLogs_ACU`): entries started while
    // IDB was still loading may reuse ids 1..k that historical IDB entries
    // already own. Never let one side overwrite the other: restored local
    // copies dedupe against their IDB twins, while IDB entries colliding
    // with live entries are re-indexed above every known id (live ids stay
    // stable, so callers holding the id from `start()` can still `finish()`).
    const runtimeEntries = this.entries;
    const restoredPresentIds = new Set(
      runtimeEntries.filter(entry => this.restoredEntryIds.has(entry.id)).map(entry => entry.id),
    );
    const liveIds = new Set(
      runtimeEntries.filter(entry => !this.restoredEntryIds.has(entry.id)).map(entry => entry.id),
    );
    let maxKnownId = this.nextId - 1;
    for (const entry of runtimeEntries) maxKnownId = Math.max(maxKnownId, entry.id);
    for (const entry of idbEntries) maxKnownId = Math.max(maxKnownId, entry.id);
    const usedIds = new Set<number>();
    const mergedList: ApiCallLogEntry[] = [];
    for (const entry of idbEntries) {
      if (restoredPresentIds.has(entry.id)) continue;
      if (liveIds.has(entry.id) || usedIds.has(entry.id)) {
        maxKnownId += 1;
        mergedList.push({ ...entry, id: maxKnownId });
        usedIds.add(maxKnownId);
      } else {
        mergedList.push(entry);
        usedIds.add(entry.id);
      }
    }
    for (const entry of runtimeEntries) {
      if (usedIds.has(entry.id)) continue;
      mergedList.push(entry);
      usedIds.add(entry.id);
    }
    const merged = mergedList
      .sort((a, b) => a.startedAt - b.startedAt || a.id - b.id)
      .slice(-this.capacity);
    const changed =
      merged.length !== this.entries.length || merged.some((entry, i) => entry !== this.entries[i]);
    if (changed) {
      this.entries = merged;
      const maxId = merged.reduce((acc, item) => Math.max(acc, item.id || 0), 0);
      this.nextId = Math.max(this.nextId, maxId + 1, maxKnownId + 1);
    }
    if (changed || localDirty || hasLocalOnlyEntries) {
      this.schedulePersist();
    }
    if (changed) this.emit();
  }

  private async loadIdbEntries(): Promise<ApiCallLogEntry[] | null> {
    if (!this.idbFactory) return null;
    try {
      const db = await openApiCallLogDb(this.idbFactory);
      if (!db) return null;
      const transaction = db.transaction(IDB_STORE, 'readonly');
      const store = transaction.objectStore(IDB_STORE);
      const data: unknown = await idbRequestToPromise(store.get(IDB_KEY));
      if (!Array.isArray(data)) return [];
      const valid: ApiCallLogEntry[] = [];
      for (const rawItem of data.slice(-this.capacity)) {
        const { entry } = sanitizeStoredEntryWithFlag(rawItem, { forRestore: true });
        if (entry && typeof entry.id === 'number' && Number.isFinite(entry.id)) valid.push(entry);
      }
      return valid;
    } catch {
      return null;
    }
  }

  private emit(): void {
    for (const listener of [...this.listeners]) {
      try {
        listener();
      } catch {
        // Isolate listener errors.
      }
    }
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  start(input: StartApiCallLogInput): number {
    const id = this.nextId++;
    const safeUrl = maskSensitiveLogText(input.url ?? '');
    const safeProxyPath = input.proxyPath ? maskSensitiveLogText(input.proxyPath) : undefined;
    const entry: ApiCallLogEntry = {
      id,
      startedAt: Date.now(),
      status: 'pending',
      channel: input.channel,
      kind: input.kind ?? 'chat',
      source: input.source ?? 'default',
      ...(input.presetName ? { presetName: input.presetName } : {}),
      model: input.model ?? '',
      ...(input.format ? { format: input.format } : {}),
      stream: input.stream === true,
      method: input.method ?? 'POST',
      url: safeUrl,
      ...(safeProxyPath ? { proxyPath: safeProxyPath } : {}),
      requestHeaders: normalizeAndMaskHeaders(input.requestHeaders),
      ...(input.requestMessages ? { requestMessages: sanitizeMessages(input.requestMessages) } : {}),
      ...(input.requestBody !== undefined || input.requestBodyText !== undefined
        ? { requestBodyText: serializeRequestBody(input.requestBody, input.requestBodyText) }
        : {}),
    };
    this.entries.push(entry);
    if (this.entries.length > this.capacity) {
      this.entries.splice(0, this.entries.length - this.capacity);
    }
    this.schedulePersist();
    this.emit();
    return id;
  }

  finish(id: number, patch: FinishApiCallLogPatch): void {
    const target = this.entries.find(item => item.id === id);
    if (!target) return;
    const finishedAt = Date.now();
    target.finishedAt = finishedAt;
    target.durationMs = Math.max(0, finishedAt - target.startedAt);
    target.status = patch.status;
    if (patch.httpStatus !== undefined) target.httpStatus = patch.httpStatus;
    if (patch.responseText !== undefined) {
      target.responseText = truncateApiCallLogField(maskSensitiveLogText(patch.responseText));
    }
    if (patch.reasoningText !== undefined) {
      target.reasoningText = truncateApiCallLogField(maskSensitiveLogText(patch.reasoningText));
    }
    if (patch.responseToolCalls !== undefined) {
      target.responseToolCalls = sanitizeToolCalls(patch.responseToolCalls);
    }
    if (patch.responseRawText !== undefined) {
      target.responseRawText = truncateApiCallLogField(maskSensitiveLogText(patch.responseRawText));
    }
    if (patch.error !== undefined) {
      target.error = truncateApiCallLogField(maskSensitiveLogText(patch.error));
    }
    if (patch.usage !== undefined) target.usage = { ...patch.usage };
    this.schedulePersist();
    this.emit();
  }

  getEntries(): readonly ApiCallLogEntry[] {
    return this.entries.slice();
  }

  getCapacity(): number {
    return this.capacity;
  }

  getPersistLimit(): ApiCallLogPersistLimit {
    return this.persistLimit;
  }

  setPersistLimit(limit: number): ApiCallLogPersistLimit {
    this.persistLimit = normalizePersistLimit(limit);
    this.schedulePersist();
    this.emit();
    return this.persistLimit;
  }

  clear(): void {
    this.entries = [];
    this.persistEpoch += 1;
    if (this.persistTimer !== null) {
      globalThis.clearTimeout(this.persistTimer);
      this.persistTimer = null;
    }
    // Synchronous fallback cleanup keeps clear() deterministic without IndexedDB.
    try {
      this.storage?.removeItem(FALLBACK_ENTRIES_STORAGE_KEY);
      this.storage?.removeItem(LEGACY_ENTRIES_STORAGE_KEY_V1);
    } catch {
      // Ignore storage access errors.
    }
    void this.flushPersistence();
    this.emit();
  }

  private schedulePersist(): void {
    if (this.persistTimer !== null) globalThis.clearTimeout(this.persistTimer);
    this.persistTimer = globalThis.setTimeout(() => {
      this.persistTimer = null;
      void this.flushPersistence();
    }, this.persistDebounceMs);
  }

  /**
   * Flushes pending persistence immediately. Returns a promise that resolves
   * (never rejects) once the write has settled; failures are reported once
   * per episode via the configured logger / `console.warn`.
   */
  flushPersistence(): Promise<void> {
    if (this.persistTimer !== null) {
      globalThis.clearTimeout(this.persistTimer);
      this.persistTimer = null;
    }
    const run = (): Promise<void> => this.performPersist();
    this.writeChain = this.writeChain.then(run, run);
    return this.writeChain;
  }

  private persistedEntries(): ApiCallLogEntry[] {
    let slice = this.entries.slice(-this.persistLimit);
    while (slice.length > 1) {
      let total = 0;
      try {
        total = JSON.stringify(slice).length;
      } catch {
        break;
      }
      if (total <= API_CALL_LOG_MAX_TOTAL_CHARS) break;
      slice = slice.slice(1);
    }
    return slice;
  }

  private warnPersistFailure(error: unknown): void {
    if (this.persistWarned) return;
    this.persistWarned = true;
    const message = error instanceof Error ? error.message : String(error ?? 'unknown error');
    const text = `[UiApiCallLogStore] API 调用日志持久化失败（内存日志已保留）: ${maskSensitiveLogText(message)}`;
    try {
      if (this.logger) this.logger.warn(text);
      else console.warn(text);
    } catch {
      // Reporting must never break the caller.
    }
  }

  private cleanupLegacyLocalKeys(): void {
    try {
      this.storage?.removeItem(FALLBACK_ENTRIES_STORAGE_KEY);
      this.storage?.removeItem(LEGACY_ENTRIES_STORAGE_KEY_V1);
      this.storage?.removeItem(LEGACY_PERSIST_LIMIT_STORAGE_KEY_V1);
    } catch {
      // Ignore storage access errors.
    }
  }

  private writeFallbackEntries(entries: readonly ApiCallLogEntry[]): void {
    const storage = this.storage;
    if (!storage) return;
    if (entries.length === 0) {
      storage.removeItem(FALLBACK_ENTRIES_STORAGE_KEY);
      storage.removeItem(LEGACY_ENTRIES_STORAGE_KEY_V1);
      return;
    }
    let slice = entries.slice();
    while (slice.length > 0) {
      try {
        const json = JSON.stringify(slice);
        if (json.length <= API_CALL_LOG_FALLBACK_MAX_JSON_CHARS) {
          storage.setItem(FALLBACK_ENTRIES_STORAGE_KEY, json);
          try {
            storage.removeItem(LEGACY_ENTRIES_STORAGE_KEY_V1);
          } catch {
            // Ignore cleanup failures.
          }
          return;
        }
      } catch {
        // Quota/serialization failure: keep evicting oldest entries.
      }
      if (slice.length === 1) {
        const only = slice[0]!;
        const slim: ApiCallLogEntry = {
          ...only,
          ...(only.requestBodyText
            ? { requestBodyText: `${only.requestBodyText.slice(0, 16_000)}\n…（本地回退存储已精简）` }
            : {}),
          ...(only.responseRawText
            ? { responseRawText: `${only.responseRawText.slice(0, 16_000)}\n…（本地回退存储已精简）` }
            : {}),
          ...(only.requestMessages
            ? {
                requestMessages: only.requestMessages.map(m => ({
                  ...m,
                  content: m.content.slice(0, 16_000),
                })),
              }
            : {}),
          ...(only.responseText ? { responseText: only.responseText.slice(0, 16_000) } : {}),
        };
        storage.setItem(FALLBACK_ENTRIES_STORAGE_KEY, JSON.stringify([slim]));
        return;
      }
      slice = slice.slice(1);
    }
  }

  private async performPersist(): Promise<void> {
    try {
      let snapshot = this.persistedEntries();
      let epoch = this.persistEpoch;
      try {
        this.storage?.setItem(PERSIST_LIMIT_STORAGE_KEY, String(this.persistLimit));
      } catch {
        // Tiny limit key: quota failure here must not block entry persistence.
      }

      if (this.idbFactory) {
        const db = await openApiCallLogDb(this.idbFactory);
        if (epoch !== this.persistEpoch) {
          snapshot = this.persistedEntries();
          epoch = this.persistEpoch;
        }
        if (db) {
          const transaction = db.transaction(IDB_STORE, 'readwrite');
          const done = idbTransactionDone(transaction);
          done.catch((): undefined => undefined);
          const store = transaction.objectStore(IDB_STORE);
          if (snapshot.length === 0) {
            await idbRequestToPromise(store.delete(IDB_KEY));
          } else {
            await idbRequestToPromise(store.put(snapshot, IDB_KEY));
          }
          await done;
          if (epoch === this.persistEpoch) {
            this.cleanupLegacyLocalKeys();
          }
          this.persistWarned = false;
          return;
        }
      }
      if (epoch !== this.persistEpoch) {
        snapshot = this.persistedEntries();
      }
      this.writeFallbackEntries(snapshot);
      this.persistWarned = false;
    } catch (error) {
      this.warnPersistFailure(error);
    }
  }
}
