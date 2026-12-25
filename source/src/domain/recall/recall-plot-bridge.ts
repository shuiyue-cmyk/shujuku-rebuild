/**
 * domain/recall/recall-plot-bridge.ts — Pure bridge helpers deciding whether a
 * plot progression task can be delegated to chronicle recall and formatting the
 * recalled index codes into the task's expected XML tag block.
 *
 * Zero global mutable state, zero legacy imports.
 */

import type { PlotTaskLike } from '../m4-contracts';

export const RECALL_PLOT_TASK_TAG = 'recall';

const INVALID_CODE_PATTERN = /[<>\r\n]/;

/**
 * Splits a comma-separated tag list (ASCII or fullwidth commas), trims each
 * entry, and discards blanks.
 */
export function splitCsvTags(value: unknown): string[] {
  if (typeof value !== 'string' && typeof value !== 'number') {
    return [];
  }
  return String(value)
    .split(/[,，]/)
    .map(tag => tag.trim())
    .filter(Boolean);
}

/**
 * Returns `true` iff `task` is enabled, extracts strictly a single `recall`
 * tag (case-insensitive), and injects NO tag other than `recall`.
 *
 * Independent of task name, stage number, or total task count.
 */
export function canPlotTaskUseRecall(task: PlotTaskLike | null | undefined): boolean {
  if (!task || task.enabled === false) {
    return false;
  }
  const extractTags = splitCsvTags(task.extractTags);
  if (extractTags.length !== 1) {
    return false;
  }
  const onlyTag = extractTags[0];
  if (!onlyTag || onlyTag.toLowerCase() !== RECALL_PLOT_TASK_TAG) {
    return false;
  }
  const injectTags = splitCsvTags(task.extractInjectTags);
  return injectTags.every(tag => tag.toLowerCase() === RECALL_PLOT_TASK_TAG);
}

function cleanCodes(codes: readonly string[]): string[] {
  const seen = new Set<string>();
  const cleaned: string[] = [];
  for (const raw of codes) {
    const code = String(raw ?? '').trim();
    if (!code || INVALID_CODE_PATTERN.test(code)) continue;
    if (seen.has(code)) continue;
    seen.add(code);
    cleaned.push(code);
  }
  return cleaned;
}

/**
 * Formats index codes as `<recall>AM0001, AM0005</recall>` (or empty string
 * when no valid codes are provided).
 */
export function buildRecallTagBlock(
  codes: readonly string[],
  tagName: string = RECALL_PLOT_TASK_TAG,
): string {
  const cleaned = cleanCodes(codes);
  if (cleaned.length === 0) {
    return '';
  }
  const resolvedTag = tagName.trim() || RECALL_PLOT_TASK_TAG;
  return `<${resolvedTag}>${cleaned.join(', ')}</${resolvedTag}>`;
}

/**
 * Builds the synthetic raw response for a delegated plot recall task,
 * honoring `task.allowEmptyTags` and preserving the task's exact `extractTags`
 * casing.
 */
export function buildRecallPlotTaskResponse(
  task: PlotTaskLike,
  codes: readonly string[],
): string {
  const cleaned = cleanCodes(codes);
  const tagName = splitCsvTags(task.extractTags)[0] ?? RECALL_PLOT_TASK_TAG;

  if (cleaned.length === 0) {
    return task.allowEmptyTags === true ? `<${tagName}></${tagName}>` : '';
  }

  return buildRecallTagBlock(cleaned, tagName);
}
