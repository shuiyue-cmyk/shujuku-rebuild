/**
 * Defaults and normalization for content-replacement decision gating,
 * decision recall, and flight mode.
 *
 * Model names, provider labels, limits, and the recall directive are persisted
 * or user-facing contracts and keep their legacy values verbatim.
 */

import {
  CHRONICLE_TABLE_NAME,
  DECISION_RECALL_CODES_PLACEHOLDER,
  DECISION_RECALL_DEFAULT_BATCH_SIZE,
  DECISION_RECALL_DEFAULT_CONCURRENCY,
  DECISION_RECALL_DEFAULT_CONTEXT_AI_FLOORS,
  DECISION_RECALL_DEFAULT_COUNT,
  DECISION_RECALL_DEFAULT_JUDGE_RUNS,
  DECISION_RECALL_DEFAULT_MAX_RETRIES,
  DECISION_RECALL_FIXED_RECENT_COUNT,
  DECISION_RECALL_INPUT_PLACEHOLDER,
  DECISION_RECALL_MAX_BATCH_SIZE,
  DECISION_RECALL_MAX_CONCURRENCY,
  DECISION_RECALL_MAX_CONTEXT_AI_FLOORS,
  DECISION_RECALL_MAX_COUNT,
  DECISION_RECALL_MAX_JUDGE_RUNS,
  DECISION_RECALL_MAX_RETRIES_LIMIT,
  DECISION_RECALL_MAX_TOTAL,
  DECISION_RECALL_TIMEOUT_MS,
  DECISION_RECALL_TOTAL_TIMEOUT_MS,
  DEFAULT_DECISION_GATE_THRESHOLD,
  FLIGHT_MODE_BIG_SUMMARY_SHEET_KEY,
  FLIGHT_MODE_BIG_SUMMARY_SHEET_NAME,
  FLIGHT_MODE_MAX_VISIBLE_CHRONICLE_ROWS,
} from '../constants';
import type { FlightModeConfig, FlightModePlacement } from '../types/plot';
import { DECISION_RECALL_PROVIDERS } from '../types/plot';
import type {
  DecisionGateSettings,
  DecisionRecallEngine,
  DecisionRecallMode,
  DecisionRecallProvider,
  DecisionRecallScoringContent,
  DecisionRecallSettings,
} from '../types/settings';

// ── Decision gate (pre-replacement quality judge) ───────────────────────────

/** OpenRouter alias: always follows Jev latest so users only need a key. */
export const DEFAULT_DECISION_MODEL = '~typesafe/jev-latest';
/** SiliconFlow default: fast responses with graded probabilities. */
export const DEFAULT_SILICONFLOW_DECISION_MODEL = 'SemIf';
export const DEFAULT_DECISION_THRESHOLD = DEFAULT_DECISION_GATE_THRESHOLD;

export const OPENROUTER_DECISION_API_URL = 'https://openrouter.ai/api/alpha/decisions';
export const OPENROUTER_DECISION_MODELS_URL = 'https://openrouter.ai/api/v1/models?output_modalities=decisions';
export const SILICONFLOW_DECISION_API_URL = 'https://api.siliconflow.cn/v1/systemone';
export const AIHUBMIX_DECISION_API_URL = 'https://aihubmix.com/v1/systemone';
export const DEFAULT_AIHUBMIX_DECISION_MODEL = 'jev-latest';

export interface DecisionModelOption {
  id: string;
  name: string;
  free: boolean;
}

export const SILICONFLOW_DECISION_MODELS: readonly DecisionModelOption[] = [
  { id: 'SemIf', name: 'SemIf', free: false },
  { id: 'diffusiongemma', name: 'diffusiongemma', free: false },
  { id: 'Kev-4B', name: 'Kev-4B（较慢）', free: false },
];

export const AIHUBMIX_DECISION_MODELS: readonly DecisionModelOption[] = [
  { id: 'jev-latest', name: 'Jev（最新版）', free: false },
  { id: 'jev-1.14', name: 'Jev 1.14', free: false },
  { id: 'jev-1.13', name: 'Jev 1.13', free: false },
  { id: 'mammoth-1-free', name: 'Mammoth 1（27B）', free: true },
  { id: 'elephant-1-free', name: 'Elephant 1（9B）', free: true },
  { id: 'decision-model-preview', name: 'Decision Model Preview（Qwen）', free: true },
];

export const DECISION_PROVIDER_LABELS: Record<DecisionGateSettings['provider'], string> = {
  openrouter: 'OpenRouter',
  siliconflow: '硅基流动（中国）',
};

/** `apiKey` / `model` are OpenRouter's legacy field names; SiliconFlow keeps its own pair. */
export const DEFAULT_DECISION_GATE_CONFIG: Readonly<DecisionGateSettings> = {
  enabled: false,
  provider: 'openrouter',
  apiKey: '',
  model: DEFAULT_DECISION_MODEL,
  siliconflowApiKey: '',
  siliconflowModel: DEFAULT_SILICONFLOW_DECISION_MODEL,
  threshold: DEFAULT_DECISION_THRESHOLD,
};

export function createDefaultDecisionGateSettings(): DecisionGateSettings {
  return { ...DEFAULT_DECISION_GATE_CONFIG };
}

// ── Decision recall ─────────────────────────────────────────────────────────

export const DECISION_RECALL_PROVIDER_LABELS: Record<DecisionRecallProvider, string> = {
  custom: '自定义',
  siliconflow: '硅基流动（中国）',
  openrouter: 'OpenRouter',
  aihubmix: 'AIHubMix',
};

export const DEFAULT_DECISION_RECALL_DIRECTIVE = [
  '以下是用户的本轮输入：',
  '<本轮用户输入>',
  DECISION_RECALL_INPUT_PLACEHOLDER,
  '</本轮用户输入>',
  '',
  '以下编码是与本轮剧情相关的既定事实记忆的索引编码，按时间先后排列。请参考这些过去的记忆保持剧情连续性，不要在正文里直接引用编码：',
  DECISION_RECALL_CODES_PLACEHOLDER,
].join('\n');

export const DEFAULT_DECISION_RECALL_CONFIG: Readonly<DecisionRecallSettings> = {
  enabled: false,
  engine: 'model',
  localFixedCount: DECISION_RECALL_FIXED_RECENT_COUNT,
  mode: 'standalone',
  replacePlotRecallTasks: false,
  provider: 'custom',
  customUrl: '',
  customApiKey: '',
  customModel: '',
  openrouterApiKey: '',
  openrouterModel: DEFAULT_DECISION_MODEL,
  siliconflowApiKey: '',
  siliconflowModel: DEFAULT_SILICONFLOW_DECISION_MODEL,
  aihubmixApiKey: '',
  aihubmixModel: DEFAULT_AIHUBMIX_DECISION_MODEL,
  recallCount: DECISION_RECALL_DEFAULT_COUNT,
  contextAiFloors: DECISION_RECALL_DEFAULT_CONTEXT_AI_FLOORS,
  batchSize: DECISION_RECALL_DEFAULT_BATCH_SIZE,
  judgeRuns: DECISION_RECALL_DEFAULT_JUDGE_RUNS,
  concurrency: DECISION_RECALL_DEFAULT_CONCURRENCY,
  scoringContent: 'full',
  maxRetries: DECISION_RECALL_DEFAULT_MAX_RETRIES,
  directive: DEFAULT_DECISION_RECALL_DIRECTIVE,
};

export function createDefaultDecisionRecallSettings(): DecisionRecallSettings {
  return { ...DEFAULT_DECISION_RECALL_CONFIG };
}

// ── Flight mode ─────────────────────────────────────────────────────────────

export const DEFAULT_FLIGHT_MODE_PLACEMENT: Readonly<FlightModePlacement> = {
  position: 'at_depth_as_system',
  depth: 1000,
  order: 10010,
};

export const DEFAULT_FLIGHT_MODE_INJECTION_TEMPLATE = '<大总结>\n$1\n</大总结>';

export const DEFAULT_FLIGHT_MODE_CONFIG: Readonly<FlightModeConfig> = {
  chronicleSheetName: CHRONICLE_TABLE_NAME,
  bigSummarySheetName: FLIGHT_MODE_BIG_SUMMARY_SHEET_NAME,
  bigSummarySheetPlaceholderKey: FLIGHT_MODE_BIG_SUMMARY_SHEET_KEY,
  maxVisibleChronicleRows: FLIGHT_MODE_MAX_VISIBLE_CHRONICLE_ROWS,
  injectionTemplate: DEFAULT_FLIGHT_MODE_INJECTION_TEMPLATE,
  placement: { ...DEFAULT_FLIGHT_MODE_PLACEMENT },
};

export function createDefaultFlightModeConfig(): FlightModeConfig {
  return {
    ...DEFAULT_FLIGHT_MODE_CONFIG,
    placement: { ...DEFAULT_FLIGHT_MODE_CONFIG.placement },
  };
}

// ── Normalization helpers ───────────────────────────────────────────────────

function readInteger(value: unknown, fallback: number, min: number, max: number): number {
  if (value === null || value === undefined || String(value).trim() === '') return fallback;
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, Math.round(number)));
}

function readNumber(value: unknown): number {
  if (value === null || value === undefined || String(value).trim() === '') return NaN;
  return Number(value);
}

function readText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

export function normalizeDecisionGateSettings(raw: unknown): DecisionGateSettings {
  const source: Record<string, unknown> = raw && typeof raw === 'object' && !Array.isArray(raw)
    ? raw as Record<string, unknown>
    : {};
  // Cleared threshold inputs arrive as '' / null; Number would coerce them to 0% and disable gating.
  const threshold = readNumber(source.threshold);
  return {
    enabled: source.enabled === true,
    provider: source.provider === 'siliconflow' ? 'siliconflow' : 'openrouter',
    apiKey: readText(source.apiKey),
    model: readText(source.model) || DEFAULT_DECISION_MODEL,
    siliconflowApiKey: readText(source.siliconflowApiKey),
    siliconflowModel: readText(source.siliconflowModel) || DEFAULT_SILICONFLOW_DECISION_MODEL,
    threshold: Number.isFinite(threshold)
      ? Math.min(100, Math.max(0, Math.round(threshold)))
      : DEFAULT_DECISION_THRESHOLD,
  };
}

export function normalizeDecisionRecallSettings(raw: unknown): DecisionRecallSettings {
  const source: Record<string, unknown> = raw && typeof raw === 'object' && !Array.isArray(raw)
    ? raw as Record<string, unknown>
    : {};
  const rawProvider = typeof source.provider === 'string' ? source.provider : '';
  const provider = (DECISION_RECALL_PROVIDERS as readonly string[]).includes(rawProvider)
    ? rawProvider as DecisionRecallProvider
    : 'custom';
  const directive = typeof source.directive === 'string' && source.directive.trim()
    ? source.directive
    : DEFAULT_DECISION_RECALL_DIRECTIVE;
  const engine: DecisionRecallEngine = source.engine === 'local' ? 'local' : 'model';
  const mode: DecisionRecallMode = source.mode === 'plot_task' ? 'plot_task' : 'standalone';
  const scoringContent: DecisionRecallScoringContent = source.scoringContent === 'summary' ? 'summary' : 'full';
  return {
    enabled: source.enabled === true,
    engine,
    localFixedCount: readInteger(source.localFixedCount, DECISION_RECALL_FIXED_RECENT_COUNT, 0, DECISION_RECALL_FIXED_RECENT_COUNT),
    mode,
    replacePlotRecallTasks: source.replacePlotRecallTasks === true,
    provider,
    customUrl: readText(source.customUrl),
    customApiKey: readText(source.customApiKey),
    customModel: readText(source.customModel),
    openrouterApiKey: readText(source.openrouterApiKey),
    openrouterModel: readText(source.openrouterModel) || DEFAULT_DECISION_MODEL,
    siliconflowApiKey: readText(source.siliconflowApiKey),
    siliconflowModel: readText(source.siliconflowModel) || DEFAULT_SILICONFLOW_DECISION_MODEL,
    aihubmixApiKey: readText(source.aihubmixApiKey),
    aihubmixModel: readText(source.aihubmixModel) || DEFAULT_AIHUBMIX_DECISION_MODEL,
    recallCount: readInteger(source.recallCount, DECISION_RECALL_DEFAULT_COUNT, 1, DECISION_RECALL_MAX_COUNT),
    contextAiFloors: readInteger(source.contextAiFloors, DECISION_RECALL_DEFAULT_CONTEXT_AI_FLOORS, 0, DECISION_RECALL_MAX_CONTEXT_AI_FLOORS),
    batchSize: readInteger(source.batchSize, DECISION_RECALL_DEFAULT_BATCH_SIZE, 1, DECISION_RECALL_MAX_BATCH_SIZE),
    judgeRuns: readInteger(source.judgeRuns, DECISION_RECALL_DEFAULT_JUDGE_RUNS, 1, DECISION_RECALL_MAX_JUDGE_RUNS),
    concurrency: readInteger(source.concurrency, DECISION_RECALL_DEFAULT_CONCURRENCY, 1, DECISION_RECALL_MAX_CONCURRENCY),
    scoringContent,
    maxRetries: readInteger(source.maxRetries, DECISION_RECALL_DEFAULT_MAX_RETRIES, 0, DECISION_RECALL_MAX_RETRIES_LIMIT),
    directive,
  };
}

export interface LocalRecallState {
  enabled?: boolean;
  engine?: string;
  mode?: string;
  replacePlotRecallTasks?: boolean;
}

export function isLocalRecallActive(settings?: LocalRecallState | null): boolean {
  return settings?.enabled === true && settings.engine === 'local'
    && (settings.mode !== 'plot_task' || settings.replacePlotRecallTasks === true);
}

/** Standalone recall owns the pre-send planning slot; plot advancement pauses. */
export function isDecisionRecallStandaloneActive(raw: unknown): boolean {
  const settings = normalizeDecisionRecallSettings(raw);
  return settings.enabled && settings.mode === 'standalone';
}

/** Task-replacement mode active; whether it actually replaces also depends on `replacePlotRecallTasks`. */
export function isDecisionRecallTaskModeActive(raw: unknown): boolean {
  const settings = normalizeDecisionRecallSettings(raw);
  return settings.enabled && settings.mode === 'plot_task';
}

export function isDecisionRecallReplacingPlotTasks(raw: unknown): boolean {
  const settings = normalizeDecisionRecallSettings(raw);
  return settings.enabled && settings.mode === 'plot_task' && settings.replacePlotRecallTasks;
}

export function normalizeFlightModeConfig(raw: unknown): FlightModeConfig {
  const source: Record<string, unknown> = raw && typeof raw === 'object' && !Array.isArray(raw)
    ? raw as Record<string, unknown>
    : {};
  const placement: Record<string, unknown> = source.placement && typeof source.placement === 'object' && !Array.isArray(source.placement)
    ? source.placement as Record<string, unknown>
    : {};
  const readName = (value: unknown, fallback: string): string => readText(value) || fallback;
  const readTemplate = (value: unknown, fallback: string): string => (
    typeof value === 'string' && value.trim() ? value : fallback
  );
  const maxRows = readNumber(source.maxVisibleChronicleRows);
  const depth = readNumber(placement.depth);
  const order = readNumber(placement.order);
  return {
    chronicleSheetName: readName(source.chronicleSheetName, DEFAULT_FLIGHT_MODE_CONFIG.chronicleSheetName),
    bigSummarySheetName: readName(source.bigSummarySheetName, DEFAULT_FLIGHT_MODE_CONFIG.bigSummarySheetName),
    bigSummarySheetPlaceholderKey: readName(source.bigSummarySheetPlaceholderKey, DEFAULT_FLIGHT_MODE_CONFIG.bigSummarySheetPlaceholderKey),
    maxVisibleChronicleRows: Number.isFinite(maxRows) && maxRows >= 1
      ? Math.floor(maxRows)
      : DEFAULT_FLIGHT_MODE_CONFIG.maxVisibleChronicleRows,
    injectionTemplate: readTemplate(source.injectionTemplate, DEFAULT_FLIGHT_MODE_CONFIG.injectionTemplate),
    placement: {
      position: readName(placement.position, DEFAULT_FLIGHT_MODE_CONFIG.placement.position),
      depth: Number.isFinite(depth)
        ? Math.max(0, Math.trunc(depth))
        : DEFAULT_FLIGHT_MODE_CONFIG.placement.depth,
      order: Number.isFinite(order)
        ? Math.trunc(order)
        : DEFAULT_FLIGHT_MODE_CONFIG.placement.order,
    },
  };
}

export {
  DECISION_RECALL_FIXED_RECENT_COUNT,
  DECISION_RECALL_DEFAULT_COUNT,
  DECISION_RECALL_MAX_TOTAL,
  DECISION_RECALL_MAX_COUNT,
  DECISION_RECALL_DEFAULT_BATCH_SIZE,
  DECISION_RECALL_MAX_BATCH_SIZE,
  DECISION_RECALL_DEFAULT_CONTEXT_AI_FLOORS,
  DECISION_RECALL_MAX_CONTEXT_AI_FLOORS,
  DECISION_RECALL_DEFAULT_CONCURRENCY,
  DECISION_RECALL_MAX_CONCURRENCY,
  DECISION_RECALL_DEFAULT_JUDGE_RUNS,
  DECISION_RECALL_MAX_JUDGE_RUNS,
  DECISION_RECALL_DEFAULT_MAX_RETRIES,
  DECISION_RECALL_MAX_RETRIES_LIMIT,
  DECISION_RECALL_TIMEOUT_MS,
  DECISION_RECALL_TOTAL_TIMEOUT_MS,
  DECISION_RECALL_INPUT_PLACEHOLDER,
  DECISION_RECALL_CODES_PLACEHOLDER,
};
