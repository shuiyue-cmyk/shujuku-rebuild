/**
 * service/decision-recall/decision-recall-settings.ts — 决策召回设置的规整与预设解析。
 *
 * 连接信息统一引用隔离档案内的决策模型 API 预设（decisionPresetId）；
 * 本地算法模式不解析决策连接。
 */
import {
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
  DEFAULT_DECISION_RECALL_COUNT_ACU,
  DEFAULT_DECISION_RECALL_DIRECTIVE_ACU,
  DEFAULT_DECISION_RECALL_MAX_RETRIES_ACU,
  type DecisionRecallMode_ACU,
  type DecisionRecallScoringContent_ACU,
} from '../../shared/decision-recall-defaults';
import {
  resolveDecisionPresetForFeature_ACU,
  type DecisionPresetResolutionStatus_ACU,
  type DecisionPresetProvider_ACU,
} from '../settings/decision-api-preset-service';

export interface DecisionRecallSettings_ACU {
  /** 总开关（仪表盘进阶开关）；关着时两种用法都不生效。 */
  enabled: boolean;
  engine: 'model' | 'local';
  localFixedCount: number;
  mode: DecisionRecallMode_ACU;
  /** 剧情推进页的「由决策召回执行 recall 任务」开关；关着时剧情推进照常调模型召回。 */
  replacePlotRecallTasks: boolean;
  /** 引用的决策模型 API 预设稳定标识（决策模型模式使用）。 */
  decisionPresetId: string;
  /** 打分选出几条（另固定带最新 5 条）。 */
  recallCount: number;
  /** 打分时参考最近几楼 AI 回复（0–10，0 表示只看用户输入）。 */
  contextAiFloors: number;
  /** 每次请求放几条纪要（1–50）。 */
  batchSize: number;
  /** 同一组判定几次取平均（1–10）。 */
  judgeRuns: number;
  /** 同时在途的请求数（1–100），与其它模块无关。 */
  concurrency: number;
  scoringContent: DecisionRecallScoringContent_ACU;
  /** 一组打分失败后再试几次，用完仍失败就跳过这一组。 */
  maxRetries: number;
  /** 单独召回时写进本轮输入的注入指令。 */
  directive: string;
}

export { DECISION_RECALL_PROVIDER_LABELS_ACU };

/** 空串 / null 视为没填，回到默认值；Number 会把它们当成 0。 */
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
    engine: source.engine === 'local' ? 'local' : 'model',
    localFixedCount: readInteger_ACU(source.localFixedCount, 5, 0, 5),
    mode: source.mode === 'plot_task' ? 'plot_task' : 'standalone',
    replacePlotRecallTasks: source.replacePlotRecallTasks === true,
    decisionPresetId: text(source.decisionPresetId),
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
  status: DecisionPresetResolutionStatus_ACU;
  presetId: string;
  presetName: string;
  provider: DecisionPresetProvider_ACU;
  label: string;
  url: string;
  apiKey: string;
  model: string;
  version: number;
  /** 还没填好的一项（「决策模型预设」「接口地址」「模型名」「Key」）；填好了是空串。 */
  missing: string;
  endpointError?: string;
  message: string;
  isLegacyFallback?: boolean;
}

/** 从统一决策预设库解析当前召回连接。 */
export function resolveDecisionRecallEndpoint_ACU(settings: DecisionRecallSettings_ACU): DecisionRecallEndpoint_ACU {
  const resolved = resolveDecisionPresetForFeature_ACU('decisionRecall', settings.decisionPresetId);
  return {
    status: resolved.status,
    presetId: resolved.presetId,
    presetName: resolved.presetName,
    provider: resolved.provider,
    label: resolved.label,
    url: resolved.url,
    apiKey: resolved.apiKey,
    model: resolved.model,
    version: resolved.version,
    missing: resolved.missing,
    ...(resolved.endpointError ? { endpointError: resolved.endpointError } : {}),
    message: resolved.message,
    ...(resolved.isLegacyFallback ? { isLegacyFallback: true } : {}),
  };
}

/** 单独召回生效中：发送前由决策召回占用剧情推进的规划位，剧情推进暂停。 */
export function isDecisionRecallStandaloneActive_ACU(raw: unknown): boolean {
  const settings = normalizeDecisionRecallSettings_ACU(raw);
  return settings.enabled && settings.mode === 'standalone';
}

/** 替换剧情推进任务的用法生效中：剧情推进照常运行（是否真的替换还看剧情推进页的开关）。 */
export function isDecisionRecallTaskModeActive_ACU(raw: unknown): boolean {
  const settings = normalizeDecisionRecallSettings_ACU(raw);
  return settings.enabled && settings.mode === 'plot_task';
}

/** 本轮剧情推进要把标签只有 recall 的任务交给决策召回：用法是替换剧情推进的任务，且剧情推进页的开关开着。 */
export function isDecisionRecallReplacingPlotTasks_ACU(raw: unknown): boolean {
  const settings = normalizeDecisionRecallSettings_ACU(raw);
  return settings.enabled && settings.mode === 'plot_task' && settings.replacePlotRecallTasks;
}
