/**
 * domain/recall/recall-settings.ts — Chronicle recall configuration defaults,
 * normalization (supporting both vnext and legacy field names), and pure predicates.
 *
 * Pure functions and constants only. Zero global mutable state, zero legacy imports.
 */

import type { ApiPresetConfig } from '../contracts';
import type {
  ChronicleRecallSettings,
  RecallEngineType,
  RecallMode,
  RecallProvider,
} from '../m4-contracts';
import {
  AIHUBMIX_DECISION_URL,
  DEFAULT_AIHUBMIX_DECISION_MODEL,
  DEFAULT_OPENROUTER_DECISION_MODEL,
  DEFAULT_SILICONFLOW_DECISION_MODEL,
  OPENROUTER_DECISION_URL,
  SILICONFLOW_DECISION_URL,
  type DecisionApiProvider,
} from './decision-api-client';

export type ExtendedRecallProvider = RecallProvider;
export type RecallScoringContent = 'summary' | 'full';

export interface RecallWorldbookConfigRaw {
  readonly source?: 'chat' | 'character' | 'manual';
  readonly manualSelection?: readonly string[];
  readonly enabledEntries?: Readonly<Record<string, readonly (number | string)[]>>;
}

export interface RecallSettingsExtras {
  readonly providerRaw?: ExtendedRecallProvider;
  readonly endpoint?: string;
  readonly apiKey?: string;
  readonly model?: string;
  readonly scoringContent?: RecallScoringContent;
  readonly customUrl?: string;
  readonly customApiUrl?: string;
  readonly customApiKey?: string;
  readonly customModel?: string;
  readonly siliconflowApiKey?: string;
  readonly siliconflowModel?: string;
  readonly openrouterApiKey?: string;
  readonly openrouterModel?: string;
  readonly aihubmixApiKey?: string;
  readonly aihubmixModel?: string;
  readonly decisionRecallWorldbookConfig?: RecallWorldbookConfigRaw;
}

export type ExtendedChronicleRecallSettings = ChronicleRecallSettings & RecallSettingsExtras;

export const DEFAULT_LOCAL_FIXED_COUNT = 5;
export const DEFAULT_MODEL_FIXED_COUNT = 5;
export const DEFAULT_MAX_RECALL_COUNT = 20;
export const DEFAULT_CONTEXT_AI_FLOORS = 2;
export const DEFAULT_RECALL_BATCH_SIZE = 20;
export const DEFAULT_RECALL_CONCURRENCY = 3;
export const DEFAULT_RECALL_JUDGE_RUNS = 1;
export const DEFAULT_RECALL_MAX_RETRIES = 2;
export const DEFAULT_RECALL_SCORING_CONTENT: RecallScoringContent = 'full';

export const MIN_LOCAL_FIXED_COUNT = 0;
export const MAX_LOCAL_FIXED_COUNT = 5;
export const MIN_MAX_RECALL_COUNT = 1;
export const MAX_MAX_RECALL_COUNT = 100;
export const MIN_CONTEXT_AI_FLOORS = 0;
export const MAX_CONTEXT_AI_FLOORS = 20;
export const MIN_RECALL_BATCH_SIZE = 1;
export const MAX_RECALL_BATCH_SIZE = 100;
export const MIN_RECALL_CONCURRENCY = 1;
export const MAX_RECALL_CONCURRENCY = 100;
export const MIN_RECALL_JUDGE_RUNS = 1;
export const MAX_RECALL_JUDGE_RUNS = 10;
export const MIN_RECALL_MAX_RETRIES = 0;
export const MAX_RECALL_MAX_RETRIES = 5;

export const DEFAULT_RECALL_DIRECTIVE = [
  '以下是用户的本轮输入：',
  '<本轮用户输入>',
  '$8',
  '</本轮用户输入>',
  '',
  '以下输入的代码为既定事实记忆的对应索引编码。请参考这些过去记忆保持剧情连续性，不要在正文里直接引用编码：',
  '{{recall}}',
].join('\n');

const VALID_PROVIDERS: ReadonlySet<RecallProvider> = new Set<RecallProvider>([
  'custom',
  'openrouter',
  'siliconflow',
  'aihubmix',
  'default_preset',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isProvided(value: unknown): boolean {
  if (value === null || value === undefined) return false;
  if (typeof value === 'string') return value.trim().length > 0;
  return true;
}

function readBoundedInt(value: unknown, fallback: number, min: number, max: number): number {
  if (!isProvided(value)) return fallback;
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return fallback;
  return Math.min(max, Math.max(min, Math.round(numeric)));
}

function normalizeEngine(raw: unknown): RecallEngineType {
  return raw === 'local' ? 'local' : 'model';
}

function normalizeMode(raw: unknown): RecallMode {
  if (raw === 'plot_replace' || raw === 'plot_task') {
    return 'plot_replace';
  }
  return 'standalone';
}

function normalizeProvider(raw: unknown): RecallProvider {
  if (typeof raw === 'string' && VALID_PROVIDERS.has(raw as RecallProvider)) {
    return raw as RecallProvider;
  }
  return 'custom';
}

function readNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function normalizeWorldbookConfig(raw: unknown): RecallWorldbookConfigRaw | undefined {
  if (!isRecord(raw)) return undefined;
  const sourceRaw = readNonEmptyString(raw['source']);
  const source: 'chat' | 'character' | 'manual' =
    sourceRaw === 'manual' ? 'manual' : sourceRaw === 'chat' ? 'chat' : 'character';
  const manualSelection = Array.isArray(raw['manualSelection'])
    ? raw['manualSelection'].filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    : undefined;
  const enabledEntriesRaw = raw['enabledEntries'];
  let enabledEntries: Record<string, readonly (number | string)[]> | undefined;
  if (isRecord(enabledEntriesRaw)) {
    const out: Record<string, readonly (number | string)[]> = {};
    for (const [bookName, uids] of Object.entries(enabledEntriesRaw)) {
      if (Array.isArray(uids)) {
        out[bookName] = uids.filter(
          (u): u is number | string => typeof u === 'number' || typeof u === 'string',
        );
      }
    }
    enabledEntries = out;
  }
  return {
    source,
    ...(manualSelection !== undefined ? { manualSelection } : {}),
    ...(enabledEntries !== undefined ? { enabledEntries } : {}),
  };
}

/**
 * Creates a fresh default `ChronicleRecallSettings` object.
 */
export function createDefaultRecallSettings(): ChronicleRecallSettings {
  return {
    enabled: false,
    engine: 'model',
    mode: 'standalone',
    replacePlotRecallTasks: false,
    localFixedCount: DEFAULT_LOCAL_FIXED_COUNT,
    maxRecallCount: DEFAULT_MAX_RECALL_COUNT,
    contextAiFloors: DEFAULT_CONTEXT_AI_FLOORS,
    provider: 'custom',
    batchSize: DEFAULT_RECALL_BATCH_SIZE,
    concurrency: DEFAULT_RECALL_CONCURRENCY,
    judgeRuns: DEFAULT_RECALL_JUDGE_RUNS,
    maxRetries: DEFAULT_RECALL_MAX_RETRIES,
    customDirective: DEFAULT_RECALL_DIRECTIVE,
    scoringContent: DEFAULT_RECALL_SCORING_CONTENT,
  };
}

/**
 * Normalizes untrusted recall settings from either vnext or legacy
 * `decisionRecallSettings` payloads, clamping all numeric fields safely.
 */
export function normalizeRecallSettings(raw: unknown): ExtendedChronicleRecallSettings {
  const source: Record<string, unknown> = isRecord(raw) ? raw : {};

  const maxRecallRaw = isProvided(source['maxRecallCount'])
    ? source['maxRecallCount']
    : source['recallCount'];

  const customDirective =
    readNonEmptyString(source['customDirective'])
    ?? readNonEmptyString(source['directive'])
    ?? DEFAULT_RECALL_DIRECTIVE;

  const presetId = readNonEmptyString(source['presetId']);
  const provider = normalizeProvider(source['provider']);

  const customUrl = readNonEmptyString(source['customUrl']) ?? readNonEmptyString(source['customApiUrl']);
  const customApiKey = readNonEmptyString(source['customApiKey']);
  const customModel = readNonEmptyString(source['customModel']);
  const siliconflowApiKey = readNonEmptyString(source['siliconflowApiKey']);
  const siliconflowModel = readNonEmptyString(source['siliconflowModel']);
  const openrouterApiKey = readNonEmptyString(source['openrouterApiKey']);
  const openrouterModel = readNonEmptyString(source['openrouterModel']);
  const aihubmixApiKey = readNonEmptyString(source['aihubmixApiKey']);
  const aihubmixModel = readNonEmptyString(source['aihubmixModel']);
  const endpoint = readNonEmptyString(source['endpoint']);
  const apiKey = readNonEmptyString(source['apiKey']);
  const model = readNonEmptyString(source['model']);
  const scoringContent: RecallScoringContent =
    source['scoringContent'] === 'summary' ? 'summary' : DEFAULT_RECALL_SCORING_CONTENT;
  const decisionRecallWorldbookConfig = normalizeWorldbookConfig(
    source['decisionRecallWorldbookConfig'] ?? source['worldbookConfig'],
  );

  const normalized: ExtendedChronicleRecallSettings = {
    enabled: source['enabled'] === true,
    engine: normalizeEngine(source['engine']),
    mode: normalizeMode(source['mode']),
    replacePlotRecallTasks: source['replacePlotRecallTasks'] === true,
    localFixedCount: readBoundedInt(
      source['localFixedCount'],
      DEFAULT_LOCAL_FIXED_COUNT,
      MIN_LOCAL_FIXED_COUNT,
      MAX_LOCAL_FIXED_COUNT,
    ),
    maxRecallCount: readBoundedInt(
      maxRecallRaw,
      DEFAULT_MAX_RECALL_COUNT,
      MIN_MAX_RECALL_COUNT,
      MAX_MAX_RECALL_COUNT,
    ),
    contextAiFloors: readBoundedInt(
      source['contextAiFloors'],
      DEFAULT_CONTEXT_AI_FLOORS,
      MIN_CONTEXT_AI_FLOORS,
      MAX_CONTEXT_AI_FLOORS,
    ),
    provider,
    batchSize: readBoundedInt(
      source['batchSize'],
      DEFAULT_RECALL_BATCH_SIZE,
      MIN_RECALL_BATCH_SIZE,
      MAX_RECALL_BATCH_SIZE,
    ),
    concurrency: readBoundedInt(
      source['concurrency'],
      DEFAULT_RECALL_CONCURRENCY,
      MIN_RECALL_CONCURRENCY,
      MAX_RECALL_CONCURRENCY,
    ),
    judgeRuns: readBoundedInt(
      source['judgeRuns'],
      DEFAULT_RECALL_JUDGE_RUNS,
      MIN_RECALL_JUDGE_RUNS,
      MAX_RECALL_JUDGE_RUNS,
    ),
    maxRetries: readBoundedInt(
      source['maxRetries'],
      DEFAULT_RECALL_MAX_RETRIES,
      MIN_RECALL_MAX_RETRIES,
      MAX_RECALL_MAX_RETRIES,
    ),
    customDirective,
    scoringContent,
    ...(presetId !== undefined ? { presetId } : {}),
    ...(provider === 'openrouter' ? { providerRaw: 'openrouter' } : {}),
    ...(endpoint !== undefined ? { endpoint } : {}),
    ...(apiKey !== undefined ? { apiKey } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(customUrl !== undefined ? { customUrl, customApiUrl: customUrl } : {}),
    ...(customApiKey !== undefined ? { customApiKey } : {}),
    ...(customModel !== undefined ? { customModel } : {}),
    ...(siliconflowApiKey !== undefined ? { siliconflowApiKey } : {}),
    ...(siliconflowModel !== undefined ? { siliconflowModel } : {}),
    ...(openrouterApiKey !== undefined ? { openrouterApiKey } : {}),
    ...(openrouterModel !== undefined ? { openrouterModel } : {}),
    ...(aihubmixApiKey !== undefined ? { aihubmixApiKey } : {}),
    ...(aihubmixModel !== undefined ? { aihubmixModel } : {}),
    ...(decisionRecallWorldbookConfig !== undefined ? { decisionRecallWorldbookConfig } : {}),
  };

  return normalized;
}

export interface ResolvedRecallDecisionEndpoint {
  readonly provider: DecisionApiProvider;
  readonly url: string;
  readonly apiKey: string;
  readonly model: string;
}

/**
 * Resolves the direct Decision/SystemOne endpoint config for model recall.
 * Returns `null` when provider is `default_preset` (chat-gateway mode).
 */
export function resolveRecallDecisionEndpoint(
  settings: ExtendedChronicleRecallSettings,
): ResolvedRecallDecisionEndpoint | null {
  const effectiveProvider = settings.providerRaw ?? settings.provider;
  if (effectiveProvider === 'default_preset') {
    return null;
  }

  let url = settings.endpoint?.trim() ?? '';
  let apiKey = settings.apiKey?.trim() ?? '';
  let model = settings.model?.trim() ?? '';

  if (effectiveProvider === 'siliconflow') {
    url = url || SILICONFLOW_DECISION_URL;
    apiKey = settings.siliconflowApiKey?.trim() || apiKey;
    model = settings.siliconflowModel?.trim() || model || DEFAULT_SILICONFLOW_DECISION_MODEL;
    return { provider: 'siliconflow', url, apiKey, model };
  }
  if (effectiveProvider === 'openrouter') {
    url = url || OPENROUTER_DECISION_URL;
    apiKey = settings.openrouterApiKey?.trim() || apiKey;
    model = settings.openrouterModel?.trim() || model || DEFAULT_OPENROUTER_DECISION_MODEL;
    return { provider: 'openrouter', url, apiKey, model };
  }
  if (effectiveProvider === 'aihubmix') {
    url = url || AIHUBMIX_DECISION_URL;
    apiKey = settings.aihubmixApiKey?.trim() || apiKey;
    model = settings.aihubmixModel?.trim() || model || DEFAULT_AIHUBMIX_DECISION_MODEL;
    return { provider: 'aihubmix', url, apiKey, model };
  }

  url = settings.customUrl?.trim() || settings.customApiUrl?.trim() || url;
  apiKey = settings.customApiKey?.trim() || apiKey;
  model = settings.customModel?.trim() || model;
  return { provider: 'custom', url, apiKey, model };
}

/**
 * Resolves an explicit `ApiPresetConfig` override for model recall when
 * custom/provider endpoint credentials are configured. Returns `undefined`
 * to fall back to the active recall API preset.
 */
export function buildRecallPresetOverride(
  settings: ExtendedChronicleRecallSettings,
): ApiPresetConfig | undefined {
  const resolved = resolveRecallDecisionEndpoint(settings);
  if (!resolved || !resolved.url || !resolved.model) {
    return undefined;
  }

  return {
    id: `recall:${resolved.provider}`,
    name: `Chronicle Recall (${resolved.provider})`,
    protocol: 'openai',
    endpoint: resolved.url,
    apiKey: resolved.apiKey,
    model: resolved.model,
    stream: false,
    reasoningEffort: 'false',
    temperature: 0,
    maxTokens: 512,
    contextLimitTokens: 0,
    maxConcurrency: Math.max(1, Math.floor(settings.concurrency || 1)),
    rateLimitRpm: 0,
    customHeaders: {},
    extraPrompts: { scopeGuardTargets: [], safetyReviewTargets: [] },
    sendChannel: 'direct',
  };
}

/** True when the master recall switch is enabled. */
export function isRecallEnabled(settings: ChronicleRecallSettings): boolean {
  return settings.enabled === true;
}

/**
 * True when the local algorithm recall engine is actively participating
 * (enabled, using `'local'`, and either standalone or replacing plot recall tasks).
 */
export function isLocalRecallActive(settings: ChronicleRecallSettings): boolean {
  return (
    settings.enabled === true
    && settings.engine === 'local'
    && (settings.mode !== 'plot_replace' || settings.replacePlotRecallTasks === true)
  );
}

/**
 * True when standalone recall mode is active (`enabled && mode === 'standalone'`),
 * occupying the pre-send planning slot and pausing plot progression.
 */
export function isStandaloneRecallActive(settings: ChronicleRecallSettings): boolean {
  return settings.enabled === true && settings.mode === 'standalone';
}

/**
 * True when recall is configured to replace eligible plot recall tasks
 * (`enabled && mode === 'plot_replace' && replacePlotRecallTasks`).
 */
export function isRecallReplacingPlotTasks(settings: ChronicleRecallSettings): boolean {
  return (
    settings.enabled === true
    && settings.mode === 'plot_replace'
    && settings.replacePlotRecallTasks === true
  );
}

/**
 * True when vector/crossfire auto-retrieval should be paused while local algorithm
 * recall is active (`enabled && engine === 'local'`). Model recall + crossfire vector
 * retrieval can run together without mutating user vector config.
 */
export function shouldPauseVectorAutoRecall(settings: ChronicleRecallSettings): boolean {
  return settings.enabled === true && settings.engine === 'local';
}
