import { isDecisionRecallReplacingPlotTasks_ACU, normalizeDecisionRecallSettings_ACU } from './decision-recall-settings';
import {
  buildDecisionRecallTagBlock_ACU,
  logDecisionRecallResult_ACU,
  runDecisionRecall_ACU,
  type DecisionRecallRunDeps_ACU,
  type DecisionRecallRunResult_ACU,
} from './decision-recall-runtime';
import { settings_ACU } from '../runtime/state-manager';

export const DECISION_RECALL_PLOT_TASK_TAG_ACU = 'recall';

function splitTags_ACU(value: unknown): string[] {
  return String(value || '').split(',').map(tag => tag.trim()).filter(Boolean);
}

// 摘取之外还要产出其他写入标签的任务不能接管，否则会丢掉这些输出。
export function canPlotTaskUseDecisionRecall_ACU(task: Record<string, any> | null | undefined): boolean {
  if (!task || task.enabled === false) return false;
  const tags = splitTags_ACU(task.extractTags);
  return tags.length === 1 && tags[0].toLowerCase() === DECISION_RECALL_PLOT_TASK_TAG_ACU
    && splitTags_ACU(task.extractInjectTags).every(tag => tag.toLowerCase() === DECISION_RECALL_PLOT_TASK_TAG_ACU);
}

export function isDecisionRecallPlotTask_ACU(task: Record<string, any> | null | undefined): boolean {
  return canPlotTaskUseDecisionRecall_ACU(task)
    && isDecisionRecallReplacingPlotTasks_ACU(settings_ACU?.decisionRecallSettings);
}

export type DecisionRecallPlotTaskOutcome_ACU =
  | { kind: 'aborted' }
  | { kind: 'done'; rawResponse: string; result: DecisionRecallRunResult_ACU };

/** 跑一次决策召回并产出任务回复；纪要表为空或读不到时任务照常完成。 */
export async function runDecisionRecallForPlotTask_ACU(
  task: Record<string, any>,
  options: { userInput: string; signal?: AbortSignal | null },
  deps: DecisionRecallRunDeps_ACU = {},
): Promise<DecisionRecallPlotTaskOutcome_ACU> {
  const settings = normalizeDecisionRecallSettings_ACU(settings_ACU?.decisionRecallSettings);
  const result = await runDecisionRecall_ACU({ userInput: options.userInput, settings, signal: options.signal }, deps);
  logDecisionRecallResult_ACU(result);
  if (result.status === 'aborted') return { kind: 'aborted' };
  const codes = result.status === 'ok' ? result.selected.map(row => row.indexCode) : [];
  return { kind: 'done', rawResponse: buildDecisionRecallPlotTaskResponse_ACU(task, codes), result };
}

/** 沿用任务的标签名称和允许空标签设置。 */
export function buildDecisionRecallPlotTaskResponse_ACU(task: Record<string, any>, codes: readonly string[]): string {
  if (codes.length === 0 && task.allowEmptyTags !== true) return '';
  const tagName = splitTags_ACU(task.extractTags)[0] || DECISION_RECALL_PLOT_TASK_TAG_ACU;
  return buildDecisionRecallTagBlock_ACU(codes, tagName);
}
