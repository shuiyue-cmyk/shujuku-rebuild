import { DECISION_API_URL_ACU, SILICONFLOW_DECISION_API_URL_ACU } from '../optimization/decision-gate';
import { DEFAULT_DECISION_MODEL_ACU, DEFAULT_SILICONFLOW_DECISION_MODEL_ACU } from '../../shared/decision-gate-defaults';
import {
  AIHUBMIX_DECISION_API_URL_ACU,
  DECISION_RECALL_BATCH_SIZE_ACU,
  DECISION_RECALL_CONTEXT_AI_FLOORS_ACU,
  DECISION_RECALL_MAX_CONTEXT_AI_FLOORS_ACU,
  DECISION_RECALL_CONCURRENCY_ACU,
  DECISION_RECALL_MAX_BATCH_SIZE_ACU,
  DECISION_RECALL_MAX_CONCURRENCY_ACU,
  DECISION_RECALL_MAX_JUDGE_RUNS_ACU,
  DEFAULT_DECISION_RECALL_JUDGE_RUNS_ACU,
  DECISION_RECALL_MAX_COUNT_ACU,
  DECISION_RECALL_PROVIDER_LABELS_ACU,
  DECISION_RECALL_MAX_RETRIES_LIMIT_ACU,
  DEFAULT_AIHUBMIX_DECISION_MODEL_ACU,
  DEFAULT_DECISION_RECALL_COUNT_ACU,
  DEFAULT_DECISION_RECALL_DIRECTIVE_ACU,
  DEFAULT_DECISION_RECALL_MAX_RETRIES_ACU,
  type DecisionRecallMode_ACU,
  type DecisionRecallProvider_ACU,
  type DecisionRecallScoringContent_ACU,
} from '../../shared/decision-recall-defaults';

export interface DecisionRecallSettings_ACU {
  enabled: boolean;
  mode: DecisionRecallMode_ACU;
  replacePlotRecallTasks: boolean;
  provider: DecisionRecallProvider_ACU;
  customUrl: string;
  customApiKey: string;
  customModel: string;
  openrouterApiKey: string;
  openrouterModel: string;
  siliconflowApiKey: string;
  siliconflowModel: string;
  aihubmixApiKey: string;
  aihubmixModel: string;
  recallCount: number;
  contextAiFloors: number;
  batchSize: number;
  judgeRuns: number;
  concurrency: number;
  scoringContent: DecisionRecallScoringContent_ACU;
  maxRetries: number;
  directive: string;
}

export { DECISION_RECALL_PROVIDER_LABELS_ACU };

const PROVIDERS_ACU = Object.keys(DECISION_RECALL_PROVIDER_LABELS_ACU) as DecisionRecallProvider_ACU[];

function readInteger_ACU(value: unknown, fallback: number, min: number, max: number): number {
  if (value === null || value === undefined || String(value).trim() === '') return fallback;
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, Math.round(number)));
}

export function normalizeDecisionRecallSettings_ACU(raw: unknown): DecisionRecallSettings_ACU {
  const source: Record<string, any> = raw && typeof raw === 'object' ? raw as Record<string, any> : {};
  const text = (value: unknown) => (typeof value === 'string' ? value.trim() : '');
  const directive = typeof source.directive === 'string' && source.directive.trim() ? source.directive : DEFAULT_DECISION_RECALL_DIRECTIVE_ACU;
  return {
    enabled: source.enabled === true,
    mode: source.mode === 'plot_task' ? 'plot_task' : 'standalone',
    replacePlotRecallTasks: source.replacePlotRecallTasks === true,
    provider: PROVIDERS_ACU.includes(source.provider) ? source.provider : 'custom',
    customUrl: text(source.customUrl),
    customApiKey: text(source.customApiKey),
    customModel: text(source.customModel),
    openrouterApiKey: text(source.openrouterApiKey),
    openrouterModel: text(source.openrouterModel) || DEFAULT_DECISION_MODEL_ACU,
    siliconflowApiKey: text(source.siliconflowApiKey),
    siliconflowModel: text(source.siliconflowModel) || DEFAULT_SILICONFLOW_DECISION_MODEL_ACU,
    aihubmixApiKey: text(source.aihubmixApiKey),
    aihubmixModel: text(source.aihubmixModel) || DEFAULT_AIHUBMIX_DECISION_MODEL_ACU,
    recallCount: readInteger_ACU(source.recallCount, DEFAULT_DECISION_RECALL_COUNT_ACU, 1, DECISION_RECALL_MAX_COUNT_ACU),
    contextAiFloors: readInteger_ACU(source.contextAiFloors, DECISION_RECALL_CONTEXT_AI_FLOORS_ACU, 0, DECISION_RECALL_MAX_CONTEXT_AI_FLOORS_ACU),
    batchSize: readInteger_ACU(source.batchSize, DECISION_RECALL_BATCH_SIZE_ACU, 1, DECISION_RECALL_MAX_BATCH_SIZE_ACU),
    judgeRuns: readInteger_ACU(source.judgeRuns, DEFAULT_DECISION_RECALL_JUDGE_RUNS_ACU, 1, DECISION_RECALL_MAX_JUDGE_RUNS_ACU),
    concurrency: readInteger_ACU(source.concurrency, DECISION_RECALL_CONCURRENCY_ACU, 1, DECISION_RECALL_MAX_CONCURRENCY_ACU),
    scoringContent: source.scoringContent === 'summary' ? 'summary' : 'full',
    maxRetries: readInteger_ACU(source.maxRetries, DEFAULT_DECISION_RECALL_MAX_RETRIES_ACU, 0, DECISION_RECALL_MAX_RETRIES_LIMIT_ACU),
    directive,
  };
}

export interface DecisionRecallEndpoint_ACU {
  label: string;
  url: string;
  apiKey: string;
  model: string;
  missing: string;
}

export function resolveDecisionRecallEndpoint_ACU(settings: DecisionRecallSettings_ACU): DecisionRecallEndpoint_ACU {
  const label = DECISION_RECALL_PROVIDER_LABELS_ACU[settings.provider];
  const preset = (url: string, apiKey: string, model: string) => ({ label, url, apiKey, model, missing: apiKey ? '' : 'Key' });
  if (settings.provider === 'custom') {
    const missing = !/^https?:\/\//i.test(settings.customUrl) ? '接口地址' : (!settings.customModel ? '模型名' : '');
    return { label, url: settings.customUrl, apiKey: settings.customApiKey, model: settings.customModel, missing };
  }
  if (settings.provider === 'openrouter') return preset(DECISION_API_URL_ACU, settings.openrouterApiKey, settings.openrouterModel);
  if (settings.provider === 'aihubmix') return preset(AIHUBMIX_DECISION_API_URL_ACU, settings.aihubmixApiKey, settings.aihubmixModel);
  return preset(SILICONFLOW_DECISION_API_URL_ACU, settings.siliconflowApiKey, settings.siliconflowModel);
}

export function isDecisionRecallStandaloneActive_ACU(raw: unknown): boolean {
  const settings = normalizeDecisionRecallSettings_ACU(raw);
  return settings.enabled && settings.mode === 'standalone';
}

export function isDecisionRecallTaskModeActive_ACU(raw: unknown): boolean {
  const settings = normalizeDecisionRecallSettings_ACU(raw);
  return settings.enabled && settings.mode === 'plot_task';
}

export function isDecisionRecallReplacingPlotTasks_ACU(raw: unknown): boolean {
  const settings = normalizeDecisionRecallSettings_ACU(raw);
  return settings.enabled && settings.mode === 'plot_task' && settings.replacePlotRecallTasks;
}
