/**
 * ui-bridge/api-call-log-store.ts — Per-binding rich API call log store with
 * credential redaction and configurable persistence limit (1 / 3 / 5 / 10 / 20).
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

const PERSIST_LIMIT_STORAGE_KEY = 'acu_api_call_log_persist_limit';
const PERSIST_ENTRIES_STORAGE_KEY = 'acu_api_call_log_entries';

const HEADER_TEXT_KEYS = new Set([
  'custom_include_headers',
  'requestheaders',
  'requestheadersraw',
]);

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
  readonly responseToolCalls?: readonly ApiCallToolCall[];
  readonly responseRawText?: string;
  readonly error?: string;
  readonly usage?: ApiCallUsage;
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
  if (bodyText !== undefined) {
    try {
      const parsed: unknown = JSON.parse(bodyText);
      return JSON.stringify(redactObject(parsed), null, 2);
    } catch {
      return maskSensitiveLogText(bodyText);
    }
  }
  if (body === undefined) return undefined;
  try {
    return JSON.stringify(redactObject(body), null, 2);
  } catch {
    return maskSensitiveLogText(String(body));
  }
}

function sanitizeToolCalls(toolCalls: readonly ApiCallToolCall[]): ApiCallToolCall[] {
  return toolCalls.map(tc => ({
    ...(tc.id !== undefined ? { id: tc.id } : {}),
    name: tc.name,
    arguments: maskSensitiveLogText(tc.arguments),
  }));
}

function sanitizeMessages(messages: readonly ApiCallMessageEntry[]): ApiCallMessageEntry[] {
  return messages.map(m => ({
    role: m.role,
    content: maskSensitiveLogText(m.content),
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

/**
 * Re-sanitizes a complete API call log entry across every displayable and exportable field.
 */
export function sanitizeApiCallLogEntry(entry: ApiCallLogEntry): ApiCallLogEntry {
  return sanitizeStoredEntryWithFlag(entry).entry ?? entry;
}

function sanitizeStoredEntryWithFlag(
  raw: unknown,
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
    requestBodyText = serializeRequestBody(undefined, src.requestBodyText);
    if (requestBodyText !== src.requestBodyText) changed = true;
  }

  let responseText: string | undefined;
  if (typeof src.responseText === 'string') {
    responseText = maskSensitiveLogText(src.responseText);
    if (responseText !== src.responseText) changed = true;
  }

  let reasoningText: string | undefined;
  if (typeof src.reasoningText === 'string') {
    reasoningText = maskSensitiveLogText(src.reasoningText);
    if (reasoningText !== src.reasoningText) changed = true;
  }

  let responseToolCalls: ApiCallToolCall[] | undefined;
  if (Array.isArray(src.responseToolCalls)) {
    const safeToolCalls = sanitizeToolCalls(src.responseToolCalls as readonly ApiCallToolCall[]);
    if (JSON.stringify(safeToolCalls) !== JSON.stringify(src.responseToolCalls)) {
      changed = true;
    }
    responseToolCalls = safeToolCalls;
  }

  let responseRawText: string | undefined;
  if (typeof src.responseRawText === 'string') {
    responseRawText = maskSensitiveLogText(src.responseRawText);
    if (responseRawText !== src.responseRawText) changed = true;
  }

  let error: string | undefined;
  if (typeof src.error === 'string') {
    error = maskSensitiveLogText(src.error);
    if (error !== src.error) changed = true;
  }

  const base = raw as ApiCallLogEntry;
  const sanitized: ApiCallLogEntry = {
    ...base,
    url,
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
          let dirty = false;
          const sanitizedEntries: ApiCallLogEntry[] = [];
          for (const rawItem of parsed.slice(-this.capacity)) {
            const { entry, changed } = sanitizeStoredEntryWithFlag(rawItem);
            if (changed) dirty = true;
            if (entry) sanitizedEntries.push(entry);
          }
          this.entries = sanitizedEntries;
          const maxId = this.entries.reduce((acc, item) => Math.max(acc, item.id || 0), 0);
          this.nextId = maxId + 1;
          if (dirty) {
            this.flushPersistence();
          }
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
    this.flushPersistence();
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
    if (patch.responseText !== undefined) target.responseText = maskSensitiveLogText(patch.responseText);
    if (patch.reasoningText !== undefined) target.reasoningText = maskSensitiveLogText(patch.reasoningText);
    if (patch.responseToolCalls !== undefined) target.responseToolCalls = sanitizeToolCalls(patch.responseToolCalls);
    if (patch.responseRawText !== undefined) target.responseRawText = maskSensitiveLogText(patch.responseRawText);
    if (patch.error !== undefined) target.error = maskSensitiveLogText(patch.error);
    if (patch.usage !== undefined) target.usage = { ...patch.usage };
    this.flushPersistence();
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
