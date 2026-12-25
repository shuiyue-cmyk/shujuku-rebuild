/**
 * domain/optimization/decision-gate.ts — Decision gate configuration, deadline runner,
 * response parser, and fail-safe evaluator for content optimization.
 *
 * Pure functions and types only. Zero global mutable state, zero legacy imports.
 */

import { SYSTEM_CLOCK, type Clock } from '../../core/contracts';
import type { ApiPresetConfig, IAiGateway } from '../contracts';
import type {
  DecisionGateOutcome,
  DecisionGateProvider,
  DecisionGateSettings,
} from '../m5-contracts';

export type ExtendedDecisionGateProvider = DecisionGateProvider | 'openrouter';

export interface ExtendedDecisionGateSettings extends DecisionGateSettings {
  readonly rawProvider?: ExtendedDecisionGateProvider;
  readonly threshold?: number;
  readonly openrouterApiKey?: string;
  readonly openrouterModel?: string;
  readonly siliconflowApiKey?: string;
  readonly siliconflowModel?: string;
  readonly customUrl?: string;
  readonly customApiKey?: string;
  readonly customModel?: string;
}

const OPENROUTER_DECISIONS_URL = 'https://openrouter.ai/api/alpha/decisions';
const SILICONFLOW_DECISIONS_URL = 'https://api.siliconflow.cn/v1/systemone';
const AIHUBMIX_DECISIONS_URL = 'https://aihubmix.com/v1/systemone';

export const DEFAULT_DECISION_GATE_TIMEOUT_MS = 10_000;
export const MIN_DECISION_GATE_TIMEOUT_MS = 100;
export const MAX_DECISION_GATE_TIMEOUT_MS = 120_000;

export const DEFAULT_DECISION_GATE_DIRECTIVE = [
  'Determine whether the following assistant message needs prose/style optimization.',
  'Respond with JSON: {"optimize": true | false, "reason": "brief explanation"}',
  'or a single line starting with YES or NO followed by an optional reason.',
].join('\n');

const VALID_PROVIDERS: ReadonlySet<DecisionGateProvider> = new Set<DecisionGateProvider>([
  'custom',
  'siliconflow',
  'aihubmix',
  'default_preset',
]);

const DEADLINE_TIMEOUT_ERROR_NAME = 'DeadlineTimeoutError';

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function readString(value: unknown, fallback: string): string {
  return typeof value === 'string' ? value : fallback;
}

function readTrimmedString(value: unknown, fallback: string): string {
  return typeof value === 'string' ? value.trim() : fallback;
}

function normalizeProvider(raw: unknown): DecisionGateProvider {
  if (typeof raw === 'string' && VALID_PROVIDERS.has(raw as DecisionGateProvider)) {
    return raw as DecisionGateProvider;
  }
  return 'default_preset';
}

function normalizeTimeoutMs(raw: unknown): number {
  if (typeof raw !== 'number' && typeof raw !== 'string') {
    return DEFAULT_DECISION_GATE_TIMEOUT_MS;
  }
  if (typeof raw === 'string' && raw.trim().length === 0) {
    return DEFAULT_DECISION_GATE_TIMEOUT_MS;
  }
  const numeric = Number(raw);
  if (!Number.isFinite(numeric)) {
    return DEFAULT_DECISION_GATE_TIMEOUT_MS;
  }
  return Math.min(
    MAX_DECISION_GATE_TIMEOUT_MS,
    Math.max(MIN_DECISION_GATE_TIMEOUT_MS, Math.round(numeric)),
  );
}

/**
 * Creates a fresh default `DecisionGateSettings` object.
 */
export function createDefaultDecisionGateSettings(): DecisionGateSettings {
  return {
    enabled: false,
    provider: 'default_preset',
    endpoint: '',
    apiKey: '',
    model: '',
    timeoutMs: DEFAULT_DECISION_GATE_TIMEOUT_MS,
    directive: DEFAULT_DECISION_GATE_DIRECTIVE,
  };
}

/**
 * Normalizes untrusted input into a valid `DecisionGateSettings` object.
 * Maps UI fields (`openrouter`, `threshold`, `openrouterApiKey/Model`,
 * `siliconflowApiKey/Model`, `customUrl/ApiKey/Model`) cleanly.
 */
export function normalizeDecisionGateSettings(raw: unknown): ExtendedDecisionGateSettings {
  const defaults = createDefaultDecisionGateSettings();
  if (!isRecord(raw)) {
    return defaults;
  }

  const rawProviderStr = typeof raw['provider'] === 'string' ? raw['provider'].trim() : '';
  const isOpenRouter = rawProviderStr === 'openrouter';
  const provider = normalizeProvider(isOpenRouter ? 'default_preset' : rawProviderStr);
  const rawProvider: ExtendedDecisionGateProvider | undefined = isOpenRouter ? 'openrouter' : undefined;

  const openrouterApiKey = readString(raw['openrouterApiKey'], '');
  const openrouterModel = readTrimmedString(raw['openrouterModel'], '');
  const siliconflowApiKey = readString(raw['siliconflowApiKey'], '');
  const siliconflowModel = readTrimmedString(raw['siliconflowModel'], '');
  const customUrl = readTrimmedString(raw['customUrl'], '');
  const customApiKey = readString(raw['customApiKey'], '');
  const customModel = readTrimmedString(raw['customModel'], '');

  let endpoint = readTrimmedString(raw['endpoint'], defaults.endpoint);
  let apiKey = readString(raw['apiKey'], defaults.apiKey);
  let model = readTrimmedString(raw['model'], defaults.model);

  if (isOpenRouter) {
    endpoint = endpoint || OPENROUTER_DECISIONS_URL;
    apiKey = openrouterApiKey || apiKey;
    model = openrouterModel || model;
  } else if (provider === 'siliconflow') {
    endpoint = endpoint || SILICONFLOW_DECISIONS_URL;
    apiKey = siliconflowApiKey || apiKey;
    model = siliconflowModel || model;
  } else if (provider === 'aihubmix') {
    endpoint = endpoint || AIHUBMIX_DECISIONS_URL;
  } else if (provider === 'custom') {
    endpoint = customUrl || endpoint;
    apiKey = customApiKey || apiKey;
    model = customModel || model;
  }

  const thresholdRaw = Number(raw['threshold']);
  const threshold = Number.isFinite(thresholdRaw)
    ? Math.min(100, Math.max(0, Math.round(thresholdRaw)))
    : undefined;

  const directiveRaw = readString(raw['directive'], '');
  return {
    enabled: typeof raw['enabled'] === 'boolean' ? raw['enabled'] : defaults.enabled,
    provider,
    endpoint,
    apiKey,
    model,
    timeoutMs: normalizeTimeoutMs(raw['timeoutMs']),
    directive: directiveRaw.trim().length > 0 ? directiveRaw : defaults.directive,
    ...(rawProvider !== undefined ? { rawProvider } : {}),
    ...(threshold !== undefined ? { threshold } : {}),
    ...(openrouterApiKey ? { openrouterApiKey } : {}),
    ...(openrouterModel ? { openrouterModel } : {}),
    ...(siliconflowApiKey ? { siliconflowApiKey } : {}),
    ...(siliconflowModel ? { siliconflowModel } : {}),
    ...(customUrl ? { customUrl } : {}),
    ...(customApiKey ? { customApiKey } : {}),
    ...(customModel ? { customModel } : {}),
  };
}

function createAbortError(signal?: AbortSignal): Error {
  if (signal && signal.reason instanceof Error) {
    return signal.reason;
  }
  const message =
    signal && typeof signal.reason === 'string' && signal.reason.length > 0
      ? signal.reason
      : 'Operation aborted';
  const error = new Error(message);
  error.name = 'AbortError';
  return error;
}

function createDeadlineTimeoutError(timeoutMs: number): Error {
  const error = new Error(`Operation timed out after ${timeoutMs}ms`);
  error.name = DEADLINE_TIMEOUT_ERROR_NAME;
  return error;
}

export function isDeadlineTimeoutError(error: unknown): boolean {
  return error instanceof Error && error.name === DEADLINE_TIMEOUT_ERROR_NAME;
}

export function isAbortError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return error.name === 'AbortError';
}

export interface LinkedAbortController {
  readonly controller: AbortController;
  readonly dispose: () => void;
}

/**
 * Creates an `AbortController` linked to an optional external `AbortSignal`.
 * Call `dispose()` in a `finally` block to avoid leaking event listeners.
 */
export function createLinkedAbortController(externalSignal?: AbortSignal): LinkedAbortController {
  const controller = new AbortController();
  if (!externalSignal) {
    return { controller, dispose: () => {} };
  }

  if (externalSignal.aborted) {
    controller.abort(createAbortError(externalSignal));
    return { controller, dispose: () => {} };
  }

  const onExternalAbort = (): void => {
    if (!controller.signal.aborted) {
      controller.abort(createAbortError(externalSignal));
    }
  };

  externalSignal.addEventListener('abort', onExternalAbort, { once: true });
  return {
    controller,
    dispose: () => {
      externalSignal.removeEventListener('abort', onExternalAbort);
    },
  };
}

/**
 * Executes an async operation with a hard deadline timer and an optional linked external abort signal.
 * Always cleans up timers and listeners in `finally`.
 */
export async function runWithDeadline<T>(
  fn: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  externalSignal?: AbortSignal,
): Promise<T> {
  if (externalSignal?.aborted) {
    throw createAbortError(externalSignal);
  }

  const linked = createLinkedAbortController(externalSignal);
  const effectiveTimeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 0;

  let timerHandle: ReturnType<typeof setTimeout> | null = null;
  let rejectAbort: ((reason: Error) => void) | null = null;

  const abortPromise = new Promise<never>((_, reject) => {
    rejectAbort = reject;
  });

  const onAbort = (): void => {
    rejectAbort?.(createAbortError(linked.controller.signal));
  };

  linked.controller.signal.addEventListener('abort', onAbort, { once: true });

  if (effectiveTimeoutMs > 0) {
    timerHandle = setTimeout(() => {
      if (!linked.controller.signal.aborted) {
        linked.controller.abort(createDeadlineTimeoutError(effectiveTimeoutMs));
      }
    }, effectiveTimeoutMs);
  }

  try {
    return await Promise.race([fn(linked.controller.signal), abortPromise]);
  } finally {
    if (timerHandle !== null) {
      clearTimeout(timerHandle);
      timerHandle = null;
    }
    linked.controller.signal.removeEventListener('abort', onAbort);
    linked.dispose();
  }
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
 * Parses a decision gate AI response from either JSON (`{ optimize: boolean, reason?: string }`)
 * or a leading `YES` / `NO` line with optional reason. Returns `null` when unparseable.
 */
export function parseDecisionGateResponse(
  rawText: string,
): { shouldOptimize: boolean; reason: string } | null {
  const trimmed = rawText.trim();
  if (trimmed.length === 0) {
    return null;
  }

  const jsonCandidate = extractJsonCandidate(trimmed);
  if (jsonCandidate.startsWith('{') && jsonCandidate.endsWith('}')) {
    try {
      const parsed: unknown = JSON.parse(jsonCandidate);
      if (isRecord(parsed)) {
        const decisionValue =
          typeof parsed['optimize'] === 'boolean'
            ? parsed['optimize']
            : typeof parsed['shouldOptimize'] === 'boolean'
              ? parsed['shouldOptimize']
              : undefined;
        if (typeof decisionValue === 'boolean') {
          const reasonRaw = readTrimmedString(parsed['reason'], '');
          return {
            shouldOptimize: decisionValue,
            reason: reasonRaw.length > 0 ? reasonRaw : decisionValue ? 'approved' : 'skipped',
          };
        }
      }
    } catch {
      // Fall through to YES/NO parser
    }
  }

  const tokenMatch = /^(YES|NO)(?:[\s:：,\-—]+([\s\S]*))?$/i.exec(trimmed);
  if (tokenMatch && typeof tokenMatch[1] === 'string') {
    const decision = tokenMatch[1].toUpperCase() === 'YES';
    const trailing = typeof tokenMatch[2] === 'string' ? tokenMatch[2].trim() : '';
    return {
      shouldOptimize: decision,
      reason: trailing.length > 0 ? trailing : decision ? 'approved' : 'skipped',
    };
  }

  return null;
}

function buildDecisionGatePresetOverride(
  settings: ExtendedDecisionGateSettings,
): ApiPresetConfig | undefined {
  const endpoint = settings.endpoint.trim();
  const model = settings.model.trim();
  if (!endpoint || !model) {
    return undefined;
  }
  const providerLabel = settings.rawProvider ?? settings.provider;
  return {
    id: `decision-gate:${providerLabel}`,
    name: `Decision Gate (${providerLabel})`,
    protocol: 'openai',
    endpoint,
    apiKey: settings.apiKey,
    model,
    stream: false,
    reasoningEffort: 'false',
    temperature: 0,
    maxTokens: 256,
    contextLimitTokens: 0,
    maxConcurrency: 1,
    rateLimitRpm: 0,
    customHeaders: {},
    extraPrompts: { scopeGuardTargets: [], safetyReviewTargets: [] },
    sendChannel: 'direct',
  };
}

export interface EvaluateDecisionGateOptions {
  readonly content: string;
  readonly recentContext?: string;
  readonly settings: ExtendedDecisionGateSettings;
  readonly aiGateway: IAiGateway;
  readonly clock?: Clock;
  readonly signal?: AbortSignal;
}

/**
 * Evaluates whether a message should undergo content optimization.
 * Fails safe (`shouldOptimize: true`) on non-abort timeouts, errors, or unparseable responses.
 */
export async function evaluateDecisionGate(
  options: EvaluateDecisionGateOptions,
): Promise<DecisionGateOutcome> {
  const { content, recentContext, settings, aiGateway, signal } = options;
  const clock = options.clock ?? SYSTEM_CLOCK;

  if (!settings.enabled) {
    return {
      shouldOptimize: true,
      skipped: true,
      reason: 'gate_disabled',
      durationMs: 0,
    };
  }

  if (signal?.aborted) {
    throw createAbortError(signal);
  }

  const userParts: string[] = [];
  if (recentContext && recentContext.trim().length > 0) {
    userParts.push(`Recent context:\n${recentContext.trim()}`);
  }
  userParts.push(`Message to evaluate:\n${content}`);

  const startedAt = clock.now();
  const presetOverride = buildDecisionGatePresetOverride(settings);
  try {
    const result = await runWithDeadline(
      (gateSignal) =>
        aiGateway.complete({
          namespace: 'content-replace',
          role: 'optimization',
          ...(presetOverride ? { presetOverride } : {}),
          messages: [
            { role: 'system', content: settings.directive },
            { role: 'user', content: userParts.join('\n\n') },
          ],
          temperature: 0,
          signal: gateSignal,
        }),
      settings.timeoutMs,
      signal,
    );

    const durationMs = Math.max(0, clock.now() - startedAt);
    const parsed = parseDecisionGateResponse(result.content);
    if (!parsed) {
      return {
        shouldOptimize: true,
        skipped: false,
        reason: 'parse_error: unable to parse gate response',
        durationMs,
      };
    }

    return {
      shouldOptimize: parsed.shouldOptimize,
      skipped: false,
      reason: parsed.reason,
      durationMs,
    };
  } catch (error) {
    if (signal?.aborted) {
      throw createAbortError(signal);
    }

    const durationMs = Math.max(0, clock.now() - startedAt);
    if (isDeadlineTimeoutError(error)) {
      return {
        shouldOptimize: true,
        skipped: false,
        reason: `timeout: exceeded ${settings.timeoutMs}ms`,
        durationMs,
      };
    }

    if (isAbortError(error)) {
      throw error;
    }

    const message = error instanceof Error ? error.message : String(error);
    return {
      shouldOptimize: true,
      skipped: false,
      reason: `error: ${message}`,
      durationMs,
    };
  }
}
