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

export function countEnabledPlotTasks_ACU(tasks: readonly any[] | null | undefined): number {
  return (Array.isArray(tasks) ? tasks : []).filter(task => task && task.enabled !== false).length;
}

export function canPlotTaskUseDecisionRecall_ACU(task: Record<string, any> | null | undefined, presetTaskCount: number): boolean {
  if (!task || presetTaskCount < 2) return false;
  const tags = splitTags_ACU(task.extractTags);
  return tags.length === 1
    && tags[0].toLowerCase() === DECISION_RECALL_PLOT_TASK_TAG_ACU
    && splitTags_ACU(task.extractInjectTags).length === 0;
}

export function isDecisionRecallPlotTask_ACU(task: Record<string, any> | null | undefined, presetTaskCount: number): boolean {
  return canPlotTaskUseDecisionRecall_ACU(task, presetTaskCount)
    && isDecisionRecallReplacingPlotTasks_ACU(settings_ACU?.decisionRecallSettings);
}

export type DecisionRecallPlotTaskOutcome_ACU =
  | { kind: 'aborted' }
  | { kind: 'done'; rawResponse: string; result: DecisionRecallRunResult_ACU };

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

export function buildDecisionRecallPlotTaskResponse_ACU(task: Record<string, any>, codes: readonly string[]): string {
  const tagName = splitTags_ACU(task.extractTags)[0] || DECISION_RECALL_PLOT_TASK_TAG_ACU;
  return buildDecisionRecallTagBlock_ACU(codes, tagName);
}
