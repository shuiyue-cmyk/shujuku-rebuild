/**
 * domain/optimization/decision-gate.ts — Decision gate configuration, deadline runner,
 * direct Decision/SystemOne client integration (`openrouter` / `siliconflow` / `aihubmix`),
 * response parser, and fail-safe evaluator for content optimization.
 *
 * Pure functions and types only. Zero global mutable state, zero `any`, zero `replaceAll`.
 */

import { SYSTEM_CLOCK, type Clock } from '../../core/contracts';
import type { ApiPresetConfig, IAiGateway } from '../contracts';
import type {
  DecisionGateOutcome,
  DecisionGateProvider,
  DecisionGateSettings,
} from '../m5-contracts';
import {
  AIHUBMIX_DECISION_URL,
  buildDecisionGateRequestBody,
  DecisionApiClient,
  DEFAULT_AIHUBMIX_DECISION_MODEL,
  DEFAULT_OPENROUTER_DECISION_MODEL,
  DEFAULT_SILICONFLOW_DECISION_MODEL,
  interpretContentQualityDecisionResponse,
  OPENROUTER_DECISIONS_URL_EXPORT,
  SILICONFLOW_DECISION_URL,
  type ContentQualityDecisionResult,
} from './decision-gate-urls';

export {
  buildContentQualityDecisionRequestBody,
  buildDecisionGateRequestBody,
  DECISION_GATE_QUALITY_CRITERIA,
  DECISION_GATE_QUALITY_INSTRUCTIONS,
  DEFAULT_OPENROUTER_DECISION_MODEL,
  DEFAULT_SILICONFLOW_DECISION_MODEL,
  DEFAULT_AIHUBMIX_DECISION_MODEL,
} from './decision-gate-urls';

export type ExtendedDecisionGateProvider = DecisionGateProvider;

export interface ExtendedDecisionGateSettings extends DecisionGateSettings {
  readonly rawProvider?: ExtendedDecisionGateProvider;
  readonly threshold: number;
  readonly openrouterApiKey?: string;
  readonly openrouterModel?: string;
  readonly siliconflowApiKey?: string;
  readonly siliconflowModel?: string;
  readonly aihubmixApiKey?: string;
  readonly aihubmixModel?: string;
  readonly customUrl?: string;
  readonly customApiKey?: string;
  readonly customModel?: string;
}

export const DEFAULT_DECISION_GATE_THRESHOLD = 50;
export const DEFAULT_DECISION_GATE_TIMEOUT_MS = 20_000;
export const MIN_DECISION_GATE_TIMEOUT_MS = 100;
export const MAX_DECISION_GATE_TIMEOUT_MS = 120_000;

export const DEFAULT_DECISION_GATE_DIRECTIVE = [
  'Determine whether the following assistant message needs prose/style optimization.',
  'Respond with JSON: {"optimize": true | false, "reason": "brief explanation"}',
  'or a single line starting with YES or NO followed by an optional reason.',
].join('\n');

const VALID_PROVIDERS: ReadonlySet<DecisionGateProvider> = new Set<DecisionGateProvider>([
  'custom',
  'openrouter',
  'siliconflow',
  'aihubmix',
  'default_preset',
]);

const DIRECT_DECISION_PROVIDERS: ReadonlySet<DecisionGateProvider> = new Set<DecisionGateProvider>([
  'openrouter',
  'siliconflow',
  'aihubmix',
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
  return 'openrouter';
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

function normalizeThreshold(raw: unknown): number {
  if (raw === null || raw === undefined || String(raw).trim() === '') {
    return DEFAULT_DECISION_GATE_THRESHOLD;
  }
  const numeric = Number(raw);
  if (!Number.isFinite(numeric)) {
    return DEFAULT_DECISION_GATE_THRESHOLD;
  }
  return Math.min(100, Math.max(0, Math.round(numeric)));
}

/**
 * Creates a fresh default `DecisionGateSettings` object aligned with `d681465c`:
 * `provider: 'openrouter'`, `model: '~typesafe/jev-latest'`, `siliconflowModel: 'SemIf'`, `threshold: 50`.
 */
export function createDefaultDecisionGateSettings(): ExtendedDecisionGateSettings {
  return {
    enabled: false,
    provider: 'openrouter',
    endpoint: OPENROUTER_DECISIONS_URL_EXPORT,
    apiKey: '',
    model: DEFAULT_OPENROUTER_DECISION_MODEL,
    siliconflowModel: DEFAULT_SILICONFLOW_DECISION_MODEL,
    timeoutMs: DEFAULT_DECISION_GATE_TIMEOUT_MS,
    directive: DEFAULT_DECISION_GATE_DIRECTIVE,
    threshold: DEFAULT_DECISION_GATE_THRESHOLD,
  };
}

/**
 * Normalizes untrusted input into a valid `ExtendedDecisionGateSettings` object.
 */
export function normalizeDecisionGateSettings(raw: unknown): ExtendedDecisionGateSettings {
  const defaults = createDefaultDecisionGateSettings();
  if (!isRecord(raw)) {
    return defaults;
  }

  const provider = normalizeProvider(raw['provider']);

  const openrouterApiKey = readString(raw['openrouterApiKey'], '');
  const openrouterModel = readTrimmedString(raw['openrouterModel'], '');
  const siliconflowApiKey = readString(raw['siliconflowApiKey'], '');
  const siliconflowModel = readTrimmedString(raw['siliconflowModel'], DEFAULT_SILICONFLOW_DECISION_MODEL) || DEFAULT_SILICONFLOW_DECISION_MODEL;
  const aihubmixApiKey = readString(raw['aihubmixApiKey'], '');
  const aihubmixModel = readTrimmedString(raw['aihubmixModel'], '');
  const customUrl = readTrimmedString(raw['customUrl'], '');
  const customApiKey = readString(raw['customApiKey'], '');
  const customModel = readTrimmedString(raw['customModel'], '');

  let endpoint = readTrimmedString(raw['endpoint'], '');
  let apiKey = readString(raw['apiKey'], '');
  let model = readTrimmedString(raw['model'], '');

  if (provider === 'openrouter') {
    endpoint = endpoint || OPENROUTER_DECISIONS_URL_EXPORT;
    // `apiKey` is the legacy OpenRouter key field (same provider) — safe to fall back.
    apiKey = openrouterApiKey || apiKey;
    model = openrouterModel || model || DEFAULT_OPENROUTER_DECISION_MODEL;
  } else if (provider === 'siliconflow') {
    endpoint = endpoint || SILICONFLOW_DECISION_URL;
    // SECURITY (P0): NEVER fall back to the OpenRouter `apiKey` here. The
    // OpenRouter credential must never be sent to api.siliconflow.cn. When
    // the SiliconFlow key is empty, `apiKey` stays empty and evaluation
    // reports `missing_api_key` without making any request (d681465c parity).
    apiKey = siliconflowApiKey;
    model = siliconflowModel || model || DEFAULT_SILICONFLOW_DECISION_MODEL;
  } else if (provider === 'aihubmix') {
    endpoint = endpoint || AIHUBMIX_DECISION_URL;
    // SECURITY: same cross-provider isolation as SiliconFlow.
    apiKey = aihubmixApiKey;
    model = aihubmixModel || model || DEFAULT_AIHUBMIX_DECISION_MODEL;
  } else if (provider === 'custom') {
    endpoint = customUrl || endpoint;
    apiKey = customApiKey || apiKey;
    model = customModel || model;
  }

  const threshold = normalizeThreshold(raw['threshold']);
  const directiveRaw = readString(raw['directive'], '');

  return {
    enabled: typeof raw['enabled'] === 'boolean' ? raw['enabled'] : defaults.enabled,
    provider,
    rawProvider: provider,
    endpoint,
    apiKey,
    model,
    siliconflowModel,
    timeoutMs: normalizeTimeoutMs(raw['timeoutMs']),
    directive: directiveRaw.trim().length > 0 ? directiveRaw : defaults.directive,
    threshold,
    ...(openrouterApiKey ? { openrouterApiKey } : {}),
    ...(openrouterModel ? { openrouterModel } : {}),
    ...(siliconflowApiKey ? { siliconflowApiKey } : {}),
    ...(aihubmixApiKey ? { aihubmixApiKey } : {}),
    ...(aihubmixModel ? { aihubmixModel } : {}),
    ...(customUrl ? { customUrl } : {}),
    ...(customApiKey ? { customApiKey } : {}),
    ...(customModel ? { customModel } : {}),
  };
}

export interface ResolvedDecisionGateEndpoint {
  readonly provider: DecisionGateProvider;
  readonly url: string;
  readonly apiKey: string;
  readonly model: string;
}

/**
 * Resolves the effective endpoint/key/model for a decision-gate settings
 * object with STRICT per-provider key isolation:
 * - `siliconflow` uses ONLY `siliconflowApiKey` (never the OpenRouter `apiKey`).
 * - `aihubmix` uses ONLY `aihubmixApiKey`.
 * - `openrouter` uses `openrouterApiKey || apiKey` (legacy same-provider field).
 * - `custom` uses `customApiKey || apiKey`; `default_preset` uses `apiKey`.
 * An empty resolved key must be treated by callers as `missing_api_key`
 * and NO request may be sent.
 */
export function resolveDecisionGateEndpoint(
  settings: DecisionGateSettings & Partial<ExtendedDecisionGateSettings>,
): ResolvedDecisionGateEndpoint {
  const provider = settings.provider;
  const endpoint = settings.endpoint.trim();
  const model = settings.model.trim();
  if (provider === 'siliconflow') {
    return {
      provider,
      url: endpoint || SILICONFLOW_DECISION_URL,
      apiKey: (settings.siliconflowApiKey ?? '').trim(),
      model: (settings.siliconflowModel?.trim() || model || DEFAULT_SILICONFLOW_DECISION_MODEL),
    };
  }
  if (provider === 'aihubmix') {
    return {
      provider,
      url: endpoint || AIHUBMIX_DECISION_URL,
      apiKey: (settings.aihubmixApiKey ?? '').trim(),
      model: (settings.aihubmixModel?.trim() || model || DEFAULT_AIHUBMIX_DECISION_MODEL),
    };
  }
  if (provider === 'openrouter') {
    return {
      provider,
      url: endpoint || OPENROUTER_DECISIONS_URL_EXPORT,
      apiKey: (settings.openrouterApiKey?.trim() || settings.apiKey.trim()),
      model: (settings.openrouterModel?.trim() || model || DEFAULT_OPENROUTER_DECISION_MODEL),
    };
  }
  if (provider === 'custom') {
    return {
      provider,
      url: (settings.customUrl?.trim() || endpoint),
      apiKey: (settings.customApiKey?.trim() || settings.apiKey.trim()),
      model: (settings.customModel?.trim() || model),
    };
  }
  return { provider, url: endpoint, apiKey: settings.apiKey.trim(), model };
}

/** Returns the strictly resolved API key for `settings` (see {@link resolveDecisionGateEndpoint}). */
export function resolveDecisionGateApiKey(
  settings: DecisionGateSettings & Partial<ExtendedDecisionGateSettings>,
): string {
  return resolveDecisionGateEndpoint(settings).apiKey;
}

/** Whether `settings` carries a usable key for its selected provider. */
export function hasDecisionGateApiKey(
  settings: DecisionGateSettings & Partial<ExtendedDecisionGateSettings>,
): boolean {
  return resolveDecisionGateApiKey(settings).length > 0;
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

/**
 * TB-06: true when the gate FAILED (error / timeout / parse error) and the
 * run continues fail-safe (`shouldOptimize: true`). Callers surface a
 * warning toast while proceeding with replacement (d681465c parity).
 * `gate_disabled` / `missing_api_key` are silent no-op skips, not failures.
 */
export function isDecisionGateFailureOutcome(outcome: DecisionGateOutcome | undefined): boolean {
  if (!outcome || outcome.shouldOptimize !== true || outcome.skipped) return false;
  return outcome.reason.startsWith('error:')
    || outcome.reason.startsWith('timeout:')
    || outcome.reason.startsWith('parse_error:');
}

/** Human-readable failure detail with the `error:`/`timeout:`/`parse_error:` prefix stripped. */
export function decisionGateFailureDetail(outcome: DecisionGateOutcome | undefined): string {
  if (!outcome) return '';
  return outcome.reason.replace(/^(error|timeout|parse_error):\s*/, '');
}

/**
 * TB-06: true when the gate judged the content good and skipped replacement
 * (d681465c `skipped_by_gate` after a quality verdict). Local non-model
 * skips (`below_min_length`, duplicate-fingerprint) do not count.
 */
export function isDecisionGateQualitySkipOutcome(outcome: DecisionGateOutcome | undefined): boolean {
  if (!outcome || outcome.shouldOptimize !== false) return false;
  return outcome.reason !== 'below_min_length'
    && outcome.reason !== 'duplicate_auto_optimization';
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
 * Parses a decision gate chat-AI response from either JSON (`{ optimize: boolean, reason?: string }`)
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
  settings: DecisionGateSettings & Partial<ExtendedDecisionGateSettings>,
): ApiPresetConfig | undefined {
  const resolved = resolveDecisionGateEndpoint(settings);
  const endpoint = resolved.url;
  const model = resolved.model;
  if (!endpoint || !model) {
    return undefined;
  }
  return {
    id: `decision-gate:${settings.provider}`,
    name: `Decision Gate (${settings.provider})`,
    protocol: 'openai',
    endpoint,
    apiKey: resolved.apiKey,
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

/**
 * MVU variable-update blocks (`UpdateVariable` / `VariableUpdate` / `JSONPatch`,
 * case-insensitive). An unclosed block extends to the end of the text
 * (d681465c `MVU_UPDATE_BLOCK_PATTERN_ACU` semantics): MVU may append the
 * block after the narrative, and an unterminated block is still variable
 * data, never prose to score.
 */
const MVU_BLOCK_PATTERN = /<(updatevariable|variableupdate|jsonpatch)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi;

export interface MvuBlockRange {
  readonly start: number;
  readonly end: number;
}

function mergeMvuRanges(ranges: readonly MvuBlockRange[]): MvuBlockRange[] {
  const sorted = ranges.slice().sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: MvuBlockRange[] = [];
  for (const range of sorted) {
    const previous = merged[merged.length - 1];
    if (!previous || range.start > previous.end) {
      merged.push({ start: range.start, end: range.end });
    } else if (range.end > previous.end) {
      merged[merged.length - 1] = { start: previous.start, end: range.end };
    }
  }
  return merged;
}

/** Ranges of MVU variable-update blocks in `text` (merged, document order). */
export function collectMvuBlockRanges(text: string): MvuBlockRange[] {
  const source = typeof text === 'string' ? text : '';
  if (!/<(?:updatevariable|variableupdate|jsonpatch)\b/i.test(source)) return [];
  const ranges: MvuBlockRange[] = [];
  for (const match of source.matchAll(MVU_BLOCK_PATTERN)) {
    ranges.push({ start: match.index, end: match.index + match[0].length });
  }
  return mergeMvuRanges(ranges);
}

/** Alias matching the d681465c name (sans `_ACU` suffix). */
export const collectMvuUpdateBlockRanges = collectMvuBlockRanges;

/**
 * Removes MVU variable-update blocks before decision scoring. Blocks wedged
 * between prose are replaced with a newline so the surrounding sentences do
 * not glue together; the result is trimmed.
 */
export function stripMvuBlocksForGate(text: string): string {
  const source = typeof text === 'string' ? text : '';
  const ranges = collectMvuBlockRanges(source);
  if (ranges.length === 0) return source.trim();
  let result = source;
  for (let index = ranges.length - 1; index >= 0; index -= 1) {
    const range = ranges[index]!;
    result = `${result.slice(0, range.start)}\n${result.slice(range.end)}`;
  }
  return result.trim();
}


/** Alias for Wave 3+ decision-test callers. */
export const stripMvuBlocksForDecisionGate = stripMvuBlocksForGate;

export interface EvaluateDecisionGateOptions {
  readonly content: string;
  readonly recentContext?: string;
  readonly settings: DecisionGateSettings & Partial<ExtendedDecisionGateSettings>;
  readonly aiGateway?: IAiGateway;
  readonly decisionClient?: DecisionApiClient;
  readonly fetchFn?: typeof fetch;
  readonly clock?: Clock;
  readonly signal?: AbortSignal;
}

/**
 * Evaluates whether a message should undergo content optimization.
 * - For `openrouter` / `siliconflow` / `aihubmix`, calls `DecisionApiClient` directly
 *   (POST raw decision URL, never `/chat/completions`) and checks `probabilities['好'] >= threshold / 100`.
 * - For `custom` / `default_preset`, delegates to `IAiGateway`.
 * - Always fails safe (`shouldOptimize: true`) on non-abort timeouts, errors, or unparseable responses.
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

  const startedAt = clock.now();

  // Direct Decision/SystemOne providers
  if (DIRECT_DECISION_PROVIDERS.has(settings.provider)) {
    // STRICT per-provider key isolation: e.g. SiliconFlow never receives the
    // OpenRouter key. Empty resolved key => missing_api_key, no request sent.
    const resolved = resolveDecisionGateEndpoint(settings);
    const apiKey = resolved.apiKey;
    if (!apiKey) {
      return {
        shouldOptimize: true,
        skipped: true,
        reason: 'missing_api_key',
        durationMs: Math.max(0, clock.now() - startedAt),
      };
    }

    const client = options.decisionClient ?? new DecisionApiClient({
      ...(options.fetchFn ? { fetchFn: options.fetchFn } : {}),
      defaultTimeoutMs: settings.timeoutMs,
    });
    const threshold = normalizeThreshold(settings.threshold);
    const cleaned = stripMvuBlocksForGate(content);
    const requestConfig = {
      url: resolved.url,
      apiKey,
      model: resolved.model,
      timeoutMs: settings.timeoutMs,
      ...(signal ? { signal } : {}),
    };

    // Correct d681465c protocol ({ state, instructions, criteria }) via
    // postDecisionJson. `judgeContentQuality` in the recall client still
    // builds { input, choices } and is only a fallback for stub clients
    // that do not expose postDecisionJson.
    let verdict: ContentQualityDecisionResult;
    if (typeof client.postDecisionJson === 'function') {
      const body = buildDecisionGateRequestBody(resolved.model, cleaned);
      const res = await client.postDecisionJson(requestConfig, body);
      verdict = !res.ok
        ? {
          kind: 'error',
          fatal: res.fatal,
          aborted: res.aborted,
          message: res.error ?? '决策模型请求失败',
        }
        : interpretContentQualityDecisionResponse(res.payload, threshold);
    } else {
      verdict = await client.judgeContentQuality(requestConfig, cleaned, threshold);
    }

    if (verdict.kind === 'error') {
      if (verdict.aborted || signal?.aborted) {
        throw createAbortError(signal);
      }
      return {
        shouldOptimize: true,
        skipped: false,
        reason: `error: ${verdict.message}`,
        durationMs: Math.max(0, clock.now() - startedAt),
      };
    }

    const pct = (verdict.goodProbability * 100).toFixed(1);
    return {
      shouldOptimize: verdict.replace,
      skipped: false,
      reason: `${verdict.choice}（好=${pct}%，阈值=${threshold}%）`,
      durationMs: Math.max(0, clock.now() - startedAt),
    };
  }

  // Fallback: custom / default_preset via IAiGateway
  if (!aiGateway) {
    return {
      shouldOptimize: true,
      skipped: false,
      reason: 'error: AI gateway unavailable',
      durationMs: Math.max(0, clock.now() - startedAt),
    };
  }

  const userParts: string[] = [];
  if (recentContext && recentContext.trim().length > 0) {
    userParts.push(`Recent context:\n${recentContext.trim()}`);
  }
  // MVU variable blocks (incl. closed VariableUpdate/JSONPatch and unclosed
  // blocks) are stripped before scoring on the gateway path too, identical
  // to the direct Decision/SystemOne path above (d681465c parity).
  userParts.push(`Message to evaluate:\n${stripMvuBlocksForGate(content)}`);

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
