import { DEFAULT_DECISION_MODEL_ACU, DEFAULT_SILICONFLOW_DECISION_MODEL_ACU } from './decision-gate-defaults';

export const DECISION_RECALL_FIXED_RECENT_COUNT_ACU = 5;
export const DECISION_RECALL_BATCH_SIZE_ACU = 20;
export const DECISION_RECALL_MAX_TOTAL_ACU = 50;
export const DECISION_RECALL_MAX_COUNT_ACU = DECISION_RECALL_MAX_TOTAL_ACU - DECISION_RECALL_FIXED_RECENT_COUNT_ACU;
export const DEFAULT_DECISION_RECALL_COUNT_ACU = 20;
export const DECISION_RECALL_CONTEXT_AI_FLOORS_ACU = 2;
export const DECISION_RECALL_MAX_CONTEXT_AI_FLOORS_ACU = 10;
export const DECISION_RECALL_CONCURRENCY_ACU = 3;
export const DECISION_RECALL_MAX_CONCURRENCY_ACU = 100;
export const DECISION_RECALL_MAX_BATCH_SIZE_ACU = 50;
export const DEFAULT_DECISION_RECALL_JUDGE_RUNS_ACU = 1;
export const DECISION_RECALL_MAX_JUDGE_RUNS_ACU = 10;
export const DEFAULT_DECISION_RECALL_MAX_RETRIES_ACU = 2;
export const DECISION_RECALL_MAX_RETRIES_LIMIT_ACU = 5;
export const DECISION_RECALL_TIMEOUT_MS_ACU = 60000;
export const DECISION_RECALL_TOTAL_TIMEOUT_MS_ACU = 90000;

export const AIHUBMIX_DECISION_API_URL_ACU = 'https://aihubmix.com/v1/systemone';
export const DEFAULT_AIHUBMIX_DECISION_MODEL_ACU = 'jev-latest';
export const AIHUBMIX_DECISION_MODELS_ACU: readonly { id: string; name: string; free: boolean }[] = [
  { id: 'jev-latest', name: 'Jev（最新版）', free: false },
  { id: 'jev-1.14', name: 'Jev 1.14', free: false },
  { id: 'jev-1.13', name: 'Jev 1.13', free: false },
  { id: 'mammoth-1-free', name: 'Mammoth 1（27B）', free: true },
  { id: 'elephant-1-free', name: 'Elephant 1（9B）', free: true },
  { id: 'decision-model-preview', name: 'Decision Model Preview（Qwen）', free: true },
];

export type DecisionRecallProvider_ACU = 'custom' | 'siliconflow' | 'openrouter' | 'aihubmix';

export type DecisionRecallMode_ACU = 'standalone' | 'plot_task';

export const DECISION_RECALL_PROVIDER_LABELS_ACU: Record<DecisionRecallProvider_ACU, string> = {
  custom: '自定义',
  siliconflow: '硅基流动（中国）',
  openrouter: 'OpenRouter',
  aihubmix: 'AIHubMix',
};

export type DecisionRecallScoringContent_ACU = 'summary' | 'full';

export const DECISION_RECALL_INPUT_PLACEHOLDER_ACU = '$8';
export const DECISION_RECALL_CODES_PLACEHOLDER_ACU = '{{recall}}';

export const DEFAULT_DECISION_RECALL_DIRECTIVE_ACU = [
  '以下是用户的本轮输入：',
  '<本轮用户输入>',
  DECISION_RECALL_INPUT_PLACEHOLDER_ACU,
  '</本轮用户输入>',
  '',
  '以下编码是与本轮剧情相关的既定事实记忆的索引编码，按时间先后排列。请参考这些过去的记忆保持剧情连续性，不要在正文里直接引用编码：',
  DECISION_RECALL_CODES_PLACEHOLDER_ACU,
].join('\n');

export function buildDefaultDecisionRecallSettings_ACU() {
  return {
    enabled: false,
    mode: 'standalone' as DecisionRecallMode_ACU,
    replacePlotRecallTasks: false,
    provider: 'custom' as DecisionRecallProvider_ACU,
    customUrl: '',
    customApiKey: '',
    customModel: '',
    openrouterApiKey: '',
    openrouterModel: DEFAULT_DECISION_MODEL_ACU,
    siliconflowApiKey: '',
    siliconflowModel: DEFAULT_SILICONFLOW_DECISION_MODEL_ACU,
    aihubmixApiKey: '',
    aihubmixModel: DEFAULT_AIHUBMIX_DECISION_MODEL_ACU,
    recallCount: DEFAULT_DECISION_RECALL_COUNT_ACU,
    contextAiFloors: DECISION_RECALL_CONTEXT_AI_FLOORS_ACU,
    batchSize: DECISION_RECALL_BATCH_SIZE_ACU,
    judgeRuns: DEFAULT_DECISION_RECALL_JUDGE_RUNS_ACU,
    concurrency: DECISION_RECALL_CONCURRENCY_ACU,
    scoringContent: 'full' as DecisionRecallScoringContent_ACU,
    maxRetries: DEFAULT_DECISION_RECALL_MAX_RETRIES_ACU,
    directive: DEFAULT_DECISION_RECALL_DIRECTIVE_ACU,
  };
}
