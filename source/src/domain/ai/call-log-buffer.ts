/**
 * domain/ai/call-log-buffer.ts — Instance-scoped bounded ring buffer for AI call logs.
 *
 * Redacts endpoints to host/origin without query parameters or embedded credentials.
 * Zero global mutable state.
 */

import { SYSTEM_CLOCK, type Clock } from '../../core/contracts';
import type {
  AiCallLogEntry,
  AiUsageMetadata,
  ApiProtocolFormat,
} from '../contracts';

const DEFAULT_MAX_ENTRIES = 200;

/**
 * Redacts an endpoint URL to its origin/host without credentials, path query, or hash.
 */
export function redactEndpointToHost(endpointUrl: string): string {
  const raw = endpointUrl.trim();
  if (!raw) return '';

  try {
    const parsed = new URL(raw);
    if (parsed.origin && parsed.origin !== 'null') {
      return parsed.origin;
    }
    if (parsed.host) {
      return parsed.host;
    }
  } catch {
    // Fallback for malformed or relative URLs: strip credentials, query, and hash.
  }

  const withoutQuery = raw.split('?')[0]?.split('#')[0] ?? '';
  return withoutQuery.replace(/(\/\/)[^/]+@/g, '$1');
}

export interface StartCallLogInput {
  readonly namespace?: string;
  readonly presetId: string;
  readonly presetName: string;
  readonly protocol: ApiProtocolFormat;
  readonly endpoint: string;
  readonly model: string;
  readonly requestMessageCount: number;
}

export interface FinishCallLogUpdate {
  readonly status: 'success' | 'error' | 'aborted';
  readonly durationMs?: number;
  readonly usage?: AiUsageMetadata;
  readonly errorMessage?: string;
  readonly responseChars?: number;
  readonly responseText?: string;
  readonly responseToolCalls?: unknown[];
  readonly rawResponse?: string;
  readonly channel?: 'direct' | 'tavern';
}

export interface ApiCallLogBufferOptions {
  readonly maxEntries?: number;
  readonly clock?: Clock;
}

/**
 * Bounded in-memory ring buffer capturing AI call telemetry.
 */
export class ApiCallLogBuffer {
  private readonly maxEntries: number;
  private readonly clock: Clock;
  private readonly entries: AiCallLogEntry[] = [];
  private sequence = 1;

  constructor(options: ApiCallLogBufferOptions = {}) {
    this.maxEntries =
      typeof options.maxEntries === 'number' && Number.isFinite(options.maxEntries) && options.maxEntries >= 1
        ? Math.floor(options.maxEntries)
        : DEFAULT_MAX_ENTRIES;
    this.clock = options.clock ?? SYSTEM_CLOCK;
  }

  startEntry(input: StartCallLogInput): string {
    const timestamp = this.clock.now();
    const id = `ai-call-${this.sequence}-${timestamp}`;
    this.sequence += 1;

    const entry: AiCallLogEntry = {
      id,
      timestamp,
      namespace: input.namespace ?? 'default',
      presetId: input.presetId,
      presetName: input.presetName,
      protocol: input.protocol,
      endpointHost: redactEndpointToHost(input.endpoint),
      model: input.model,
      status: 'pending',
      requestMessageCount: input.requestMessageCount,
    };

    this.entries.push(entry);
    if (this.entries.length > this.maxEntries) {
      this.entries.splice(0, this.entries.length - this.maxEntries);
    }

    return id;
  }

  finishEntry(id: string, update: FinishCallLogUpdate): void {
    const index = this.entries.findIndex(item => item.id === id);
    if (index < 0) return;

    const existing = this.entries[index];
    if (!existing) return;

    const durationMs =
      update.durationMs !== undefined
        ? Math.max(0, update.durationMs)
        : Math.max(0, this.clock.now() - existing.timestamp);

    this.entries[index] = {
      ...existing,
      status: update.status,
      durationMs,
      ...(update.usage !== undefined ? { usage: update.usage } : {}),
      ...(update.errorMessage !== undefined ? { errorMessage: update.errorMessage } : {}),
      ...(update.responseChars !== undefined ? { responseChars: update.responseChars } : {}),
      ...(update.responseText !== undefined ? { responseText: update.responseText } : {}),
      ...(update.responseToolCalls !== undefined ? { responseToolCalls: update.responseToolCalls } : {}),
      ...(update.rawResponse !== undefined ? { rawResponse: update.rawResponse } : {}),
      ...(update.channel !== undefined ? { channel: update.channel } : {}),
    };
  }

  getEntries(): readonly AiCallLogEntry[] {
    return this.entries.slice();
  }

  clear(): void {
    this.entries.length = 0;
  }
}
