/**
 * domain/optimization/content-optimizer.ts — Content optimization settings,
 * bounded LRU original-message cache, and concurrent candidate generator.
 *
 * Pure functions and instance-scoped classes only. Zero global mutable state, zero legacy imports.
 */

import { mapWithBoundedConcurrency } from '../../core/concurrency';
import { SYSTEM_CLOCK, type Clock } from '../../core/contracts';
import type { IAiGateway } from '../contracts';
import type {
  ContentOptimizationCandidate,
  ContentOptimizationResult,
  ContentOptimizationSettings,
  DecisionGateOutcome,
} from '../m5-contracts';
import {
  createDefaultDecisionGateSettings,
  evaluateDecisionGate,
  isAbortError,
  normalizeDecisionGateSettings,
} from './decision-gate';

export const DEFAULT_OPTIMIZATION_PARALLEL_COUNT = 1;
export const MAX_OPTIMIZATION_PARALLEL_COUNT = 10;
export const DEFAULT_MIN_CONTENT_LENGTH = 20;
export const DEFAULT_OPTIMIZATION_CACHE_SIZE = 100;

export const DEFAULT_OPTIMIZATION_SYSTEM_PROMPT =
  'Rewrite and polish the provided message to improve clarity, flow, and prose quality while preserving all facts, intent, and tone.';

export const DEFAULT_OPTIMIZATION_USER_PROMPT_TEMPLATE = [
  '{{recentContext}}',
  'Original message:',
  '{{content}}',
  '',
  'Return only the optimized message text.',
].join('\n');

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function readBoundedInt(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' && typeof value !== 'string') {
    return fallback;
  }
  if (typeof value === 'string' && value.trim().length === 0) {
    return fallback;
  }
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) {
    return fallback;
  }
  return Math.min(max, Math.max(min, Math.round(numeric)));
}

/**
 * Creates a fresh default `ContentOptimizationSettings` object.
 */
export function createDefaultContentOptimizationSettings(): ContentOptimizationSettings {
  return {
    enabled: false,
    autoApply: false,
    parallelCount: DEFAULT_OPTIMIZATION_PARALLEL_COUNT,
    minContentLength: DEFAULT_MIN_CONTENT_LENGTH,
    systemPrompt: DEFAULT_OPTIMIZATION_SYSTEM_PROMPT,
    userPromptTemplate: DEFAULT_OPTIMIZATION_USER_PROMPT_TEMPLATE,
    decisionGate: createDefaultDecisionGateSettings(),
  };
}

function extractPromptsFromPromptGroup(promptGroup: unknown): {
  systemPrompt?: string;
  userPromptTemplate?: string;
} {
  if (!Array.isArray(promptGroup)) return {};
  const systemParts: string[] = [];
  const userParts: string[] = [];

  for (const item of promptGroup) {
    if (!isRecord(item)) continue;
    const content = typeof item['content'] === 'string' ? item['content'].trim() : '';
    if (!content) continue;
    const role = typeof item['role'] === 'string' ? item['role'].trim().toLowerCase() : 'user';
    if (role === 'system') {
      systemParts.push(content);
    } else if (role === 'user') {
      userParts.push(content.replace(/\$CONTENT\b/g, '{{content}}'));
    }
  }

  return {
    ...(systemParts.length > 0 ? { systemPrompt: systemParts.join('\n\n') } : {}),
    ...(userParts.length > 0 ? { userPromptTemplate: userParts.join('\n\n') } : {}),
  };
}

/**
 * Normalizes untrusted input into a valid `ContentOptimizationSettings` object.
 * Maps both vnext keys and UI `contentOptimizationSettings` aliases
 * (`apiPreset`, `minLength`, `promptGroup`, `parallelMode`).
 */
export function normalizeContentOptimizationSettings(raw: unknown): ContentOptimizationSettings {
  const defaults = createDefaultContentOptimizationSettings();
  if (!isRecord(raw)) {
    return defaults;
  }

  const presetIdRaw =
    typeof raw['presetId'] === 'string' && raw['presetId'].trim().length > 0
      ? raw['presetId'].trim()
      : (typeof raw['apiPreset'] === 'string' ? raw['apiPreset'].trim() : '');

  const groupPrompts = extractPromptsFromPromptGroup(raw['promptGroup']);
  const systemPromptRaw = typeof raw['systemPrompt'] === 'string' ? raw['systemPrompt'] : '';
  const userTemplateRaw =
    typeof raw['userPromptTemplate'] === 'string' ? raw['userPromptTemplate'] : '';

  const minLenSource =
    raw['minContentLength'] !== undefined ? raw['minContentLength'] : raw['minLength'];
  const parallelCountSource =
    raw['parallelCount'] !== undefined
      ? raw['parallelCount']
      : (raw['parallelMode'] === true ? 2 : defaults.parallelCount);

  return {
    enabled: typeof raw['enabled'] === 'boolean' ? raw['enabled'] : defaults.enabled,
    autoApply: typeof raw['autoApply'] === 'boolean' ? raw['autoApply'] : defaults.autoApply,
    parallelCount: readBoundedInt(
      parallelCountSource,
      defaults.parallelCount,
      1,
      MAX_OPTIMIZATION_PARALLEL_COUNT,
    ),
    minContentLength: readBoundedInt(
      minLenSource,
      defaults.minContentLength,
      0,
      Number.MAX_SAFE_INTEGER,
    ),
    ...(presetIdRaw.length > 0 ? { presetId: presetIdRaw } : {}),
    systemPrompt:
      systemPromptRaw.trim().length > 0
        ? systemPromptRaw
        : (groupPrompts.systemPrompt ?? defaults.systemPrompt),
    userPromptTemplate:
      userTemplateRaw.trim().length > 0
        ? userTemplateRaw
        : (groupPrompts.userPromptTemplate ?? defaults.userPromptTemplate),
    decisionGate: normalizeDecisionGateSettings(raw['decisionGate']),
  };
}

/**
 * Instance-scoped bounded LRU cache mapping `messageId` to original pre-optimization content.
 */
export class OptimizationCache {
  private readonly maxSize: number;
  private readonly entries = new Map<string, string>();

  constructor(maxSize: number = DEFAULT_OPTIMIZATION_CACHE_SIZE) {
    if (Number.isFinite(maxSize) && maxSize >= 0) {
      this.maxSize = Math.floor(maxSize);
    } else {
      this.maxSize = DEFAULT_OPTIMIZATION_CACHE_SIZE;
    }
  }

  get size(): number {
    return this.entries.size;
  }

  set(messageId: string, originalContent: string): void {
    if (this.maxSize === 0) {
      return;
    }
    if (this.entries.has(messageId)) {
      this.entries.delete(messageId);
    }
    this.entries.set(messageId, originalContent);
    while (this.entries.size > this.maxSize) {
      const oldestKey = this.entries.keys().next();
      if (oldestKey.done) break;
      this.entries.delete(oldestKey.value);
    }
  }

  get(messageId: string): string | null {
    const value = this.entries.get(messageId);
    if (value === undefined) {
      return null;
    }
    // Refresh recency for LRU ordering
    this.entries.delete(messageId);
    this.entries.set(messageId, value);
    return value;
  }

  pop(messageId: string): string | null {
    const value = this.entries.get(messageId);
    if (value === undefined) {
      return null;
    }
    this.entries.delete(messageId);
    return value;
  }

  has(messageId: string): boolean {
    return this.entries.has(messageId);
  }

  clear(): void {
    this.entries.clear();
  }
}

function buildOptimizationUserPrompt(
  template: string,
  content: string,
  recentContext?: string,
): string {
  const contextBlock =
    recentContext && recentContext.trim().length > 0
      ? `Recent context:\n${recentContext.trim()}\n`
      : '';

  const hasContentToken = template.includes('{{content}}');
  let prompt = template.replace(/\{\{recentContext\}\}/g, contextBlock);
  if (hasContentToken) {
    prompt = prompt.replace(/\{\{content\}\}/g, content);
  } else {
    prompt = `${prompt.trim()}\n\n${content}`;
  }
  return prompt.trim();
}

export interface RunContentOptimizationOptions {
  readonly messageId: string;
  readonly content: string;
  readonly recentContext?: string;
  readonly settings: ContentOptimizationSettings;
  readonly aiGateway: IAiGateway;
  readonly cache: OptimizationCache;
  readonly bypassGate?: boolean;
  readonly clock?: Clock;
  readonly signal?: AbortSignal;
}

/**
 * Runs optional decision gating and concurrent candidate generation for a single message.
 * Caches the original content in `cache` before returning successful candidates.
 */
export async function runContentOptimization(
  options: RunContentOptimizationOptions,
): Promise<ContentOptimizationResult> {
  const {
    messageId,
    content,
    recentContext,
    settings,
    aiGateway,
    cache,
    bypassGate = false,
    signal,
  } = options;
  const clock = options.clock ?? SYSTEM_CLOCK;

  if (signal?.aborted) {
    return {
      status: 'aborted',
      originalContent: content,
      candidates: [],
      selectedContent: null,
    };
  }

  if (!settings.enabled) {
    return {
      status: 'disabled',
      originalContent: content,
      candidates: [],
      selectedContent: null,
    };
  }

  if (content.length < settings.minContentLength) {
    return {
      status: 'skipped_by_gate',
      originalContent: content,
      candidates: [],
      selectedContent: null,
      gateOutcome: {
        shouldOptimize: false,
        reason: 'below_min_length',
        skipped: true,
        durationMs: 0,
      },
    };
  }

  let gateOutcome: DecisionGateOutcome | undefined;
  if (!bypassGate) {
    try {
      gateOutcome = await evaluateDecisionGate({
        content,
        recentContext,
        settings: settings.decisionGate,
        aiGateway,
        clock,
        signal,
      });
    } catch (error) {
      if (signal?.aborted || isAbortError(error)) {
        return {
          status: 'aborted',
          originalContent: content,
          candidates: [],
          selectedContent: null,
        };
      }
      const message = error instanceof Error ? error.message : String(error);
      return {
        status: 'error',
        originalContent: content,
        candidates: [],
        selectedContent: null,
        error: message,
      };
    }

    if (!gateOutcome.shouldOptimize) {
      return {
        status: 'skipped_by_gate',
        originalContent: content,
        candidates: [],
        selectedContent: null,
        gateOutcome,
      };
    }
  }

  const parallelCount = Math.max(
    1,
    Math.min(MAX_OPTIMIZATION_PARALLEL_COUNT, Math.floor(settings.parallelCount) || 1),
  );
  const candidateIndices = Array.from({ length: parallelCount }, (_, i) => i);
  const userPrompt = buildOptimizationUserPrompt(
    settings.userPromptTemplate,
    content,
    recentContext,
  );

  try {
    const candidates: ContentOptimizationCandidate[] = await mapWithBoundedConcurrency(
      candidateIndices,
      parallelCount,
      async (candidateIndex, _idx, runSignal) => {
        const startedAt = clock.now();
        const result = await aiGateway.complete({
          namespace: 'content-replace',
          role: 'optimization',
          ...(settings.presetId ? { presetId: settings.presetId } : {}),
          messages: [
            { role: 'system', content: settings.systemPrompt },
            { role: 'user', content: userPrompt },
          ],
          signal: runSignal,
        });
        const durationMs = Math.max(0, clock.now() - startedAt);
        return {
          index: candidateIndex,
          content: result.content,
          model: result.model,
          durationMs,
        };
      },
      signal,
    );

    cache.set(messageId, content);

    return {
      status: 'ok',
      originalContent: content,
      candidates,
      selectedContent: candidates[0]?.content ?? null,
      ...(gateOutcome ? { gateOutcome } : {}),
    };
  } catch (error) {
    if (signal?.aborted || isAbortError(error)) {
      return {
        status: 'aborted',
        originalContent: content,
        candidates: [],
        selectedContent: null,
        ...(gateOutcome ? { gateOutcome } : {}),
      };
    }
    const message = error instanceof Error ? error.message : String(error);
    return {
      status: 'error',
      originalContent: content,
      candidates: [],
      selectedContent: null,
      ...(gateOutcome ? { gateOutcome } : {}),
      error: message,
    };
  }
}
