/** 纪要召回共用发送与剧情任务入口，旧设置沿用决策模型。 */
import { DEFAULT_DECISION_MODEL_ACU, DEFAULT_SILICONFLOW_DECISION_MODEL_ACU } from './decision-gate-defaults';

/** 最新几条纪要固定带上，不参与打分。 */
export const DECISION_RECALL_FIXED_RECENT_COUNT_ACU = 5;
/** 每次请求带几条纪要（每条一个问题，前文只发一次）。 */
export const DECISION_RECALL_BATCH_SIZE_ACU = 20;
/** 固定 + 打分选出的合计上限。 */
export const DECISION_RECALL_MAX_TOTAL_ACU = 50;
/** 用户可填的召回条数上限（合计上限减去固定条数）。 */
export const DECISION_RECALL_MAX_COUNT_ACU = DECISION_RECALL_MAX_TOTAL_ACU - DECISION_RECALL_FIXED_RECENT_COUNT_ACU;
/** 默认召回 20 条，加固定 5 条合计 25 条，与时间召回的默认条数一致。 */
export const DEFAULT_DECISION_RECALL_COUNT_ACU = 20;
/** 打分时默认参考最近几楼 AI 回复（另带最新的用户输入）；用户可调到 0–10，0 表示只看用户输入。 */
export const DECISION_RECALL_CONTEXT_AI_FLOORS_ACU = 2;
export const DECISION_RECALL_MAX_CONTEXT_AI_FLOORS_ACU = 10;
/** 默认同时在途的打分请求数：硅基流动按每分钟 token 数限流，一次全发容易撞 429；用户可调到 1–100。 */
export const DECISION_RECALL_CONCURRENCY_ACU = 3;
export const DECISION_RECALL_MAX_CONCURRENCY_ACU = 100;
/** 每次请求放几条纪要：默认 20，用户可调到 1–50。 */
export const DECISION_RECALL_MAX_BATCH_SIZE_ACU = 50;
/** 同一组判定几次取平均：决策模型便宜且不收输出费，多跑几次更稳；默认 1，最多 10。 */
export const DEFAULT_DECISION_RECALL_JUDGE_RUNS_ACU = 1;
export const DECISION_RECALL_MAX_JUDGE_RUNS_ACU = 10;
export const DEFAULT_DECISION_RECALL_MAX_RETRIES_ACU = 2;
export const DECISION_RECALL_MAX_RETRIES_LIMIT_ACU = 5;
/** 一组 20 个问题比替换前判定的单个问题慢得多，超时放宽到 60 秒。 */
export const DECISION_RECALL_TIMEOUT_MS_ACU = 60000;
/** 整次召回（全部分组加重试等待）的总时限，按判定次数放宽（× 判定次数）：到时还没打完分的按失败处理，不让发送一直卡着。 */
export const DECISION_RECALL_TOTAL_TIMEOUT_MS_ACU = 90000;

/** AIHubMix 的决策接口（与硅基流动同格式，允许网页直连）。 */
export const AIHUBMIX_DECISION_API_URL_ACU = 'https://aihubmix.com/v1/systemone';
export const DEFAULT_AIHUBMIX_DECISION_MODEL_ACU = 'jev-latest';
/** AIHubMix 的模型列表接口不区分决策模型，按模型页内置。 */
/**
 * AIHubMix 决策模型（2026-10-28 核对其模型列表）。Mammoth 1 / Elephant 1 免费但上下文只有约 16K token；
 * Span 01 Lite 按「行为描述」打分、不是选择题格式，用不了，不列。
 */
export const AIHUBMIX_DECISION_MODELS_ACU: readonly { id: string; name: string; free: boolean }[] = [
  { id: 'jev-latest', name: 'Jev（最新版）', free: false },
  { id: 'jev-1.14', name: 'Jev 1.14', free: false },
  { id: 'jev-1.13', name: 'Jev 1.13', free: false },
  { id: 'mammoth-1-free', name: 'Mammoth 1（27B）', free: true },
  { id: 'elephant-1-free', name: 'Elephant 1（9B）', free: true },
  { id: 'decision-model-preview', name: 'Decision Model Preview（Qwen）', free: true },
];

/** custom：像交火那样自己填接口地址、Key 与模型；其余三家是预设。 */
export type DecisionRecallProvider_ACU = 'custom' | 'siliconflow' | 'openrouter' | 'aihubmix';

/** 用法：单独召回（剧情推进暂停）/ 替换剧情推进的任务（剧情推进照常运行）。 */
export type DecisionRecallMode_ACU = 'standalone' | 'plot_task';

/** 服务商名称。放在叶子模块里：设置模块在加载时就要用它，不能依赖可能处在循环引用中的判定模块。 */
export const DECISION_RECALL_PROVIDER_LABELS_ACU: Record<DecisionRecallProvider_ACU, string> = {
  custom: '自定义',
  siliconflow: '硅基流动（中国）',
  openrouter: 'OpenRouter',
  aihubmix: 'AIHubMix',
};

/** 打分时每条纪要给模型看的内容：只看概要，或概要加纪要正文。 */
export type DecisionRecallScoringContent_ACU = 'summary' | 'full';

/** 单独召回时注入指令里用户本轮输入的占位符（与剧情推进最终注入指令一致）。替换剧情推进任务时用预设自己的最终注入指令。 */
export const DECISION_RECALL_INPUT_PLACEHOLDER_ACU = '$8';
/** 注入指令里召回编码块的占位符；指令里没有它时编码块追加在末尾。 */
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
    engine: 'model' as 'model' | 'local',
    localFixedCount: DECISION_RECALL_FIXED_RECENT_COUNT_ACU,
    mode: 'standalone' as DecisionRecallMode_ACU,
    // 剧情推进页的开关：「替换剧情推进的任务」用法下，打开后才接管只摘取 recall 的任务
    replacePlotRecallTasks: false,
    // 默认自己填接口地址、Key 与模型（同交火的填法）；三家预设仍可选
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

export function isLocalRecallActive_ACU(settings?: { enabled?: boolean; engine?: string; mode?: string; replacePlotRecallTasks?: boolean }): boolean {
  return settings?.enabled === true && settings.engine === 'local'
    && (settings.mode !== 'plot_task' || settings.replacePlotRecallTasks === true);
}
