/**
 * ui-bridge/api-call-log-store.ts — Per-binding rich API call log store with
 * credential redaction and configurable persistence limit (1 / 3 / 5 / 10 / 20).
 *
 * Zero global mutable singletons, zero legacy imports, zero `any`.
 */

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

const PERSIST_LIMIT_STORAGE_KEY = 'acu_api_call_log_persist_limit';
const PERSIST_ENTRIES_STORAGE_KEY = 'acu_api_call_log_entries';

const SENSITIVE_HEADER_RE = /^(?:authorization|proxy-authorization|x-api-key|x-goog-api-key|api-key|cookie|set-cookie)$/i;
const SENSITIVE_KEY_RE = /^(?:api[_-]?key|proxy[_-]?password|password|secret|authorization|access[_-]?token|refresh[_-]?token)$/i;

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
  readonly requestHeaders?: ReadonlyArray<readonly [string, string]> | readonly ApiCallHeaderEntry[] | Readonly<Record<string, string>>;
  readonly requestMessages?: readonly ApiCallMessageEntry[];
  readonly requestBody?: unknown;
  readonly requestBodyText?: string;
}

export interface FinishApiCallLogPatch {
  readonly status: ApiCallStatus;
  readonly httpStatus?: number;
  readonly responseText?: string;
  readonly reasoningText?: string;
  readonly responseToolCalls?: readonly ApiCallToolCall[];
  readonly responseRawText?: string;
  readonly error?: string;
  readonly usage?: ApiCallUsage;
}

function maskSecretValue(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return '';
  if (/^bearer\s+/i.test(trimmed)) {
    const token = trimmed.replace(/^bearer\s+/i, '');
    return `Bearer ${token.length > 8 ? `${token.slice(0, 3)}***` : '***'}`;
  }
  return trimmed.length > 8 ? `${trimmed.slice(0, 3)}***` : '***';
}

function normalizeAndMaskHeaders(
  input: StartApiCallLogInput['requestHeaders'],
): ApiCallHeaderEntry[] {
  if (!input) return [];
  const entries: ApiCallHeaderEntry[] = [];
  if (Array.isArray(input)) {
    for (const item of input) {
      if (Array.isArray(item) && item.length >= 2) {
        const name = String(item[0] ?? '');
        const raw = String(item[1] ?? '');
        entries.push({ name, value: SENSITIVE_HEADER_RE.test(name) ? maskSecretValue(raw) : raw });
      } else if (item && typeof item === 'object' && 'name' in item && 'value' in item) {
        const rec = item as ApiCallHeaderEntry;
        const name = String(rec.name ?? '');
        const raw = String(rec.value ?? '');
        entries.push({ name, value: SENSITIVE_HEADER_RE.test(name) ? maskSecretValue(raw) : raw });
      }
    }
    return entries;
  }
  for (const [name, raw] of Object.entries(input)) {
    const value = String(raw ?? '');
    entries.push({ name, value: SENSITIVE_HEADER_RE.test(name) ? maskSecretValue(value) : value });
  }
  return entries;
}

function redactObject(value: unknown, seen = new WeakSet<object>()): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value !== 'object') return value;
  const obj = value as object;
  if (seen.has(obj)) return '[Circular]';
  seen.add(obj);
  if (Array.isArray(value)) {
    return value.map(item => redactObject(item, seen));
  }
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    if (SENSITIVE_KEY_RE.test(key) && typeof val === 'string') {
      out[key] = maskSecretValue(val);
    } else {
      out[key] = redactObject(val, seen);
    }
  }
  return out;
}

function serializeRequestBody(body: unknown, bodyText?: string): string | undefined {
  if (bodyText !== undefined) {
    try {
      const parsed: unknown = JSON.parse(bodyText);
      return JSON.stringify(redactObject(parsed), null, 2);
    } catch {
      return bodyText;
    }
  }
  if (body === undefined) return undefined;
  try {
    return JSON.stringify(redactObject(body), null, 2);
  } catch {
    return String(body);
  }
}

function normalizePersistLimit(limit: unknown): ApiCallLogPersistLimit {
  const num = Number(limit);
  if ((API_CALL_LOG_PERSIST_LIMIT_OPTIONS as readonly number[]).includes(num)) {
    return num as ApiCallLogPersistLimit;
  }
  return DEFAULT_API_CALL_LOG_PERSIST_LIMIT;
}

export class UiApiCallLogStore {
  private readonly capacity: number;
  private entries: ApiCallLogEntry[] = [];
  private nextId = 1;
  private persistLimit: ApiCallLogPersistLimit = DEFAULT_API_CALL_LOG_PERSIST_LIMIT;
  private readonly listeners = new Set<() => void>();

  constructor(capacity = DEFAULT_API_CALL_LOG_CAPACITY) {
    this.capacity = Math.max(1, Math.trunc(capacity));
    this.restoreFromStorage();
  }

  private restoreFromStorage(): void {
    try {
      if (typeof localStorage === 'undefined') return;
      const savedLimit = localStorage.getItem(PERSIST_LIMIT_STORAGE_KEY);
      if (savedLimit !== null) {
        this.persistLimit = normalizePersistLimit(savedLimit);
      }
      const savedEntries = localStorage.getItem(PERSIST_ENTRIES_STORAGE_KEY);
      if (savedEntries) {
        const parsed: unknown = JSON.parse(savedEntries);
        if (Array.isArray(parsed)) {
          this.entries = parsed.slice(-this.capacity) as ApiCallLogEntry[];
          const maxId = this.entries.reduce((acc, item) => Math.max(acc, item.id || 0), 0);
          this.nextId = maxId + 1;
        }
      }
    } catch {
      // Ignore storage access errors in restricted hosts.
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
      url: input.url ?? '',
      ...(input.proxyPath ? { proxyPath: input.proxyPath } : {}),
      requestHeaders: normalizeAndMaskHeaders(input.requestHeaders),
      ...(input.requestMessages ? { requestMessages: input.requestMessages.map(m => ({ ...m })) } : {}),
      ...(input.requestBody !== undefined || input.requestBodyText !== undefined
        ? { requestBodyText: serializeRequestBody(input.requestBody, input.requestBodyText) }
        : {}),
    };
    this.entries.push(entry);
    if (this.entries.length > this.capacity) {
      this.entries.splice(0, this.entries.length - this.capacity);
    }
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
    if (patch.responseText !== undefined) target.responseText = patch.responseText;
    if (patch.reasoningText !== undefined) target.reasoningText = patch.reasoningText;
    if (patch.responseToolCalls !== undefined) target.responseToolCalls = patch.responseToolCalls.map(tc => ({ ...tc }));
    if (patch.responseRawText !== undefined) target.responseRawText = patch.responseRawText;
    if (patch.error !== undefined) target.error = patch.error;
    if (patch.usage !== undefined) target.usage = { ...patch.usage };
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
    this.flushPersistence();
    this.emit();
    return this.persistLimit;
  }

  clear(): void {
    this.entries = [];
    this.flushPersistence();
    this.emit();
  }

  flushPersistence(): void {
    try {
      if (typeof localStorage === 'undefined') return;
      localStorage.setItem(PERSIST_LIMIT_STORAGE_KEY, String(this.persistLimit));
      localStorage.setItem(
        PERSIST_ENTRIES_STORAGE_KEY,
        JSON.stringify(this.entries.slice(-this.persistLimit)),
      );
    } catch {
      // Ignore storage quota / access errors.
    }
  }
}
