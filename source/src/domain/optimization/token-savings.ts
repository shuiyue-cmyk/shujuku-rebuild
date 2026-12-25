/**
 * domain/optimization/token-savings.ts — Token savings settings and cancellable
 * concurrent chronicle entry compressor with optional factual-fidelity audit pass.
 *
 * Pure functions and instance-scoped classes only. Zero global mutable state, zero legacy imports.
 */

import { mapWithBoundedConcurrency } from '../../core/concurrency';
import { NOOP_LOGGER, type Logger } from '../../core/contracts';
import type { IAiGateway } from '../contracts';
import type { ChronicleCompressionBatchResult, TokenSavingsSettings } from '../m5-contracts';
import { createLinkedAbortController, isAbortError } from './decision-gate';

export const DEFAULT_TOKEN_SAVINGS_CONCURRENCY = 2;
export const MAX_TOKEN_SAVINGS_CONCURRENCY = 16;

export const DEFAULT_COMPRESSION_SYSTEM_PROMPT =
  'Compress the chronicle entry concisely while preserving every key fact, name, number, and causal relationship.';

export const DEFAULT_AUDIT_SYSTEM_PROMPT = [
  'Compare the compressed chronicle entry against the original.',
  'Verify that no essential facts, names, dates, or causal links were lost or distorted.',
  'Respond with JSON: {"passed": true | false, "reason": "brief explanation"} or PASS / FAIL.',
].join('\n');

export interface ChronicleEntryInput {
  readonly rowId: string;
  readonly text: string;
}

export interface ChronicleCompressionOutput {
  readonly rowId: string;
  readonly compressedText: string;
  readonly auditPassed: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function readConcurrency(value: unknown): number {
  if (typeof value !== 'number' && typeof value !== 'string') {
    return DEFAULT_TOKEN_SAVINGS_CONCURRENCY;
  }
  if (typeof value === 'string' && value.trim().length === 0) {
    return DEFAULT_TOKEN_SAVINGS_CONCURRENCY;
  }
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) {
    return DEFAULT_TOKEN_SAVINGS_CONCURRENCY;
  }
  return Math.max(1, Math.min(MAX_TOKEN_SAVINGS_CONCURRENCY, Math.round(numeric)));
}

/**
 * Creates a fresh default `TokenSavingsSettings` object.
 */
export function createDefaultTokenSavingsSettings(): TokenSavingsSettings {
  return {
    enabled: false,
    autoChronicle: false,
    concurrency: DEFAULT_TOKEN_SAVINGS_CONCURRENCY,
    compressionPreset: '',
    auditPreset: '',
  };
}

/**
 * Normalizes untrusted input into a valid `TokenSavingsSettings` object.
 * Always clamps `concurrency >= 1`.
 */
export function normalizeTokenSavingsSettings(raw: unknown): TokenSavingsSettings {
  const defaults = createDefaultTokenSavingsSettings();
  if (!isRecord(raw)) {
    return defaults;
  }

  return {
    enabled: typeof raw['enabled'] === 'boolean' ? raw['enabled'] : defaults.enabled,
    autoChronicle:
      typeof raw['autoChronicle'] === 'boolean' ? raw['autoChronicle'] : defaults.autoChronicle,
    concurrency: readConcurrency(raw['concurrency']),
    compressionPreset:
      typeof raw['compressionPreset'] === 'string'
        ? raw['compressionPreset'].trim()
        : defaults.compressionPreset,
    auditPreset:
      typeof raw['auditPreset'] === 'string' ? raw['auditPreset'].trim() : defaults.auditPreset,
  };
}

function extractJsonCandidate(rawText: string): string {
  const trimmed = rawText.trim();
  const fenceMatch = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  if (fenceMatch && typeof fenceMatch[1] === 'string') {
    return fenceMatch[1].trim();
  }
  const firstBrace = trimmed.indexOf('{');
  const lastBrace = trimmed.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    return trimmed.slice(firstBrace, lastBrace + 1);
  }
  return trimmed;
}

/**
 * Parses an audit response into a boolean pass/fail verdict.
 * Defaults to `false` on unparseable output to protect factual fidelity.
 */
export function parseAuditVerdict(rawText: string): boolean {
  const trimmed = rawText.trim();
  if (trimmed.length === 0) {
    return false;
  }

  const jsonCandidate = extractJsonCandidate(trimmed);
  if (jsonCandidate.startsWith('{') && jsonCandidate.endsWith('}')) {
    try {
      const parsed: unknown = JSON.parse(jsonCandidate);
      if (isRecord(parsed)) {
        if (typeof parsed['passed'] === 'boolean') return parsed['passed'];
        if (typeof parsed['pass'] === 'boolean') return parsed['pass'];
        if (typeof parsed['ok'] === 'boolean') return parsed['ok'];
      }
    } catch {
      // Fall through to token parsing
    }
  }

  if (/^(PASS|PASSED|YES|OK)(?:[\s:：,\-—]|$)/i.test(trimmed)) {
    return true;
  }
  if (/^(FAIL|FAILED|NO)(?:[\s:：,\-—]|$)/i.test(trimmed)) {
    return false;
  }
  return false;
}

export interface ChronicleCompressorOptions {
  readonly aiGateway: IAiGateway;
  readonly logger?: Logger;
}

/**
 * Instance-scoped chronicle compressor with per-run `AbortController` tracking
 * so `stopAutoCompression()` cleanly aborts all in-flight runs.
 */
export class ChronicleCompressor {
  private readonly aiGateway: IAiGateway;
  private readonly logger: Logger;
  private readonly activeControllers = new Set<AbortController>();

  constructor(options: ChronicleCompressorOptions) {
    this.aiGateway = options.aiGateway;
    this.logger = options.logger ?? NOOP_LOGGER;
  }

  get isRunning(): boolean {
    return this.activeControllers.size > 0;
  }

  stopAutoCompression(): void {
    for (const controller of this.activeControllers) {
      if (!controller.signal.aborted) {
        const error = new Error('Chronicle compression stopped');
        error.name = 'AbortError';
        controller.abort(error);
      }
    }
    this.activeControllers.clear();
  }

  async compressEntries(
    entries: readonly ChronicleEntryInput[],
    settings: TokenSavingsSettings,
    signal?: AbortSignal,
  ): Promise<ChronicleCompressionBatchResult> {
    if (!settings.enabled) {
      return {
        status: 'disabled',
        compressedCount: 0,
        auditedCount: 0,
        savedChars: 0,
        outputs: [],
      };
    }

    if (entries.length === 0) {
      return {
        status: 'ok',
        compressedCount: 0,
        auditedCount: 0,
        savedChars: 0,
        outputs: [],
      };
    }

    if (signal?.aborted) {
      return {
        status: 'aborted',
        compressedCount: 0,
        auditedCount: 0,
        savedChars: 0,
        outputs: [],
      };
    }

    const linked = createLinkedAbortController(signal);
    this.activeControllers.add(linked.controller);

    const concurrency = Math.max(1, Math.floor(settings.concurrency) || 1);
    const compressionPreset = settings.compressionPreset.trim();
    const auditPreset = settings.auditPreset.trim();
    const shouldAudit = auditPreset.length > 0;

    try {
      const results = await mapWithBoundedConcurrency(
        entries,
        concurrency,
        async (entry, _index, runSignal) => {
          const compressionResult = await this.aiGateway.complete({
            namespace: 'token-savings',
            role: 'optimization',
            ...(compressionPreset.length > 0 ? { presetId: compressionPreset } : {}),
            messages: [
              { role: 'system', content: DEFAULT_COMPRESSION_SYSTEM_PROMPT },
              { role: 'user', content: entry.text },
            ],
            signal: runSignal,
          });

          const compressedText = compressionResult.content.trim() || entry.text;
          let auditPassed = true;
          let audited = false;

          if (shouldAudit) {
            const auditResult = await this.aiGateway.complete({
              namespace: 'token-savings',
              role: 'optimization',
              presetId: auditPreset,
              messages: [
                { role: 'system', content: DEFAULT_AUDIT_SYSTEM_PROMPT },
                {
                  role: 'user',
                  content: `Original:\n${entry.text}\n\nCompressed:\n${compressedText}`,
                },
              ],
              temperature: 0,
              signal: runSignal,
            });
            auditPassed = parseAuditVerdict(auditResult.content);
            audited = true;
          }

          return {
            output: {
              rowId: entry.rowId,
              compressedText,
              auditPassed,
            } satisfies ChronicleCompressionOutput,
            audited,
            savedChars: entry.text.length - compressedText.length,
          };
        },
        linked.controller.signal,
      );

      let auditedCount = 0;
      let savedChars = 0;
      const outputs: ChronicleCompressionOutput[] = [];
      for (const item of results) {
        outputs.push(item.output);
        if (item.audited) auditedCount += 1;
        savedChars += item.savedChars;
      }

      return {
        status: 'ok',
        compressedCount: outputs.length,
        auditedCount,
        savedChars,
        outputs,
      };
    } catch (error) {
      if (linked.controller.signal.aborted || signal?.aborted || isAbortError(error)) {
        return {
          status: 'aborted',
          compressedCount: 0,
          auditedCount: 0,
          savedChars: 0,
          outputs: [],
        };
      }
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn('[ChronicleCompressor] Compression batch failed:', message);
      return {
        status: 'error',
        compressedCount: 0,
        auditedCount: 0,
        savedChars: 0,
        outputs: [],
        error: message,
      };
    } finally {
      this.activeControllers.delete(linked.controller);
      linked.dispose();
    }
  }
}
