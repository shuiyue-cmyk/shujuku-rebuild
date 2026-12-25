/**
 * domain/recall/recall-plot-bridge.ts — Pure bridge helpers deciding whether a
 * plot progression task can be delegated to chronicle recall and formatting the
 * recalled index codes into the task's expected XML tag block or final directive.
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
 * Formats index codes as newline-separated:
 * ```
 * <recall>
 * CODE1
 * CODE2
 * </recall>
 * ```
 * (or empty string when no valid codes are provided).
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
  return `<${resolvedTag}>\n${cleaned.join('\n')}\n</${resolvedTag}>`;
}

/**
 * Renders the final injection message for standalone decision recall mode by
 * replacing `$8` / `{{input}}` / `{{userInput}}` with `userInput` and
 * `{{recall}}` with the formatted `<recall>\n...\n</recall>` block.
 */
export function buildDecisionRecallFinalMessage(
  directive: string,
  userInput: string,
  codes: readonly string[],
  tagName: string = RECALL_PLOT_TASK_TAG,
): string {
  const recallBlock = buildRecallTagBlock(codes, tagName);
  const template = String(directive ?? '');
  if (!template.trim()) {
    return recallBlock;
  }

  const safeInput = String(userInput ?? '');
  const hasRecallToken = /\{\{\s*recall\s*\}\}/i.test(template);
  let rendered = template
    .replace(/\$8(?![0-9A-Za-z_])/g, () => safeInput)
    .replace(/\{\{\s*(?:input|userInput)\s*\}\}/gi, () => safeInput)
    .replace(/\{\{\s*recall\s*\}\}/gi, () => recallBlock);

  if (!hasRecallToken && recallBlock) {
    rendered = `${rendered.trimEnd()}\n${recallBlock}`;
  }

  return rendered.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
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
