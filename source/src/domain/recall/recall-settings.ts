/**
 * domain/recall/recall-settings.ts — Chronicle recall configuration defaults,
 * normalization (supporting both vnext and legacy field names), and pure predicates.
 *
 * Pure functions and constants only. Zero global mutable state, zero legacy imports.
 */

import type {
  ChronicleRecallSettings,
  RecallEngineType,
  RecallMode,
  RecallProvider,
} from '../m4-contracts';

export const DEFAULT_LOCAL_FIXED_COUNT = 5;
export const DEFAULT_MAX_RECALL_COUNT = 20;
export const DEFAULT_CONTEXT_AI_FLOORS = 6;
export const DEFAULT_RECALL_BATCH_SIZE = 30;
export const DEFAULT_RECALL_CONCURRENCY = 3;
export const DEFAULT_RECALL_JUDGE_RUNS = 1;
export const DEFAULT_RECALL_MAX_RETRIES = 2;

export const MIN_LOCAL_FIXED_COUNT = 0;
export const MAX_LOCAL_FIXED_COUNT = 20;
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
  '以下编码是与本轮剧情相关的既定事实记忆的索引编码，按时间先后排列。请参考这些过去的记忆保持剧情连续性，不要在正文里直接引用编码：',
  '{{recall}}',
].join('\n');

const VALID_PROVIDERS: ReadonlySet<RecallProvider> = new Set<RecallProvider>([
  'custom',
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
  if (typeof raw === 'string') {
    if (VALID_PROVIDERS.has(raw as RecallProvider)) {
      return raw as RecallProvider;
    }
    if (raw === 'openrouter') {
      return 'default_preset';
    }
  }
  return 'custom';
}

function readNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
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
  };
}

/**
 * Normalizes untrusted recall settings from either vnext or legacy
 * `decisionRecallSettings` payloads, clamping all numeric fields safely.
 */
export function normalizeRecallSettings(raw: unknown): ChronicleRecallSettings {
  const source: Record<string, unknown> = isRecord(raw) ? raw : {};

  const maxRecallRaw = isProvided(source['maxRecallCount'])
    ? source['maxRecallCount']
    : source['recallCount'];

  const customDirective =
    readNonEmptyString(source['customDirective'])
    ?? readNonEmptyString(source['directive'])
    ?? DEFAULT_RECALL_DIRECTIVE;

  const presetId = readNonEmptyString(source['presetId']);

  const normalized: ChronicleRecallSettings = {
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
    provider: normalizeProvider(source['provider']),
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
    ...(presetId !== undefined ? { presetId } : {}),
  };

  return normalized;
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
 * (`enabled && replacePlotRecallTasks`).
 */
export function isRecallReplacingPlotTasks(settings: ChronicleRecallSettings): boolean {
  return settings.enabled === true && settings.replacePlotRecallTasks === true;
}

/**
 * True when vector/crossfire auto-retrieval should be paused while recall is
 * active, WITHOUT mutating the user's persisted vector memory configuration.
 */
export function shouldPauseVectorAutoRecall(settings: ChronicleRecallSettings): boolean {
  return (
    settings.enabled === true
    && (settings.engine === 'local' || settings.mode === 'standalone')
  );
}
