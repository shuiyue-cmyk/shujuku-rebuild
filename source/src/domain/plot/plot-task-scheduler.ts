/**
 * domain/plot/plot-task-scheduler.ts — Multi-stage plot task scheduler with bounded
 * intra-stage concurrency, stage-to-stage tag interpolation, recall delegation hook,
 * AbortSignal cancellation, and EpochGuard stale-run protection.
 *
 * Zero global mutable state, zero side effects, zero legacy imports.
 */

import { mapWithBoundedConcurrency, StaleEpochError, type EpochGuard } from '../../core/concurrency';
import {
  NOOP_LOGGER,
  SYSTEM_CLOCK,
  type Clock,
  type EpochToken,
  type Logger,
} from '../../core/contracts';
import type { TableCatalog } from '../../core/table-model';
import type { AiChatMessage, IAiGateway } from '../contracts';
import type { IRecallDomain, PlotTaskConfig, PlotTaskLike, PlotTaskRunResult } from '../m4-contracts';
import {
  extractTagsFromText,
  formatMergedPlotInjection,
  mergeExtractedTags,
  parseTagList,
} from './plot-tag-utils';

export const DEFAULT_PLOT_CONCURRENCY = 3;

export interface PlotStageGroup {
  readonly stage: number;
  readonly tasks: PlotTaskConfig[];
}

export interface PlotPromptContext {
  readonly userInput: string;
  readonly worldbookText?: string;
  readonly recentMessages?: readonly string[];
  readonly mergedTags: Readonly<Record<string, string>>;
  readonly knownTagNames?: readonly string[];
}

export interface ExecutePlotStagesOptions {
  readonly tasks: readonly PlotTaskConfig[];
  readonly aiGateway: IAiGateway;
  readonly recallDomain?: IRecallDomain;
  readonly userInput: string;
  readonly recentMessages?: readonly string[];
  readonly worldbookText?: string;
  readonly catalog?: TableCatalog | null;
  readonly concurrency?: number;
  readonly signal?: AbortSignal;
  readonly epochGuard?: EpochGuard;
  readonly expectedEpoch?: EpochToken;
  readonly clock?: Clock;
  readonly logger?: Logger;
}

export interface ExecutePlotStagesResult {
  readonly aborted: boolean;
  readonly staleEpoch: boolean;
  readonly taskResults: readonly PlotTaskRunResult[];
  readonly mergedTags: Readonly<Record<string, string>>;
}

function isAbortError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (error instanceof Error && error.name === 'AbortError') return true;
  return false;
}

function isEpochStale(epochGuard?: EpochGuard, expectedEpoch?: EpochToken): boolean {
  if (!epochGuard || expectedEpoch === undefined) return false;
  return !epochGuard.isCurrent(expectedEpoch);
}

/**
 * Filters enabled plot tasks, groups them by stage number, and sorts stages
 * ascending with tasks inside each stage sorted ascending by `order`.
 */
export function groupTasksByStage(tasks: readonly PlotTaskConfig[]): PlotStageGroup[] {
  const stageMap = new Map<number, Array<{ task: PlotTaskConfig; index: number }>>();

  for (let i = 0; i < tasks.length; i += 1) {
    const task = tasks[i];
    if (!task || task.enabled === false) continue;
    const stage = Number.isFinite(task.stage) && task.stage >= 1 ? Math.floor(task.stage) : 1;
    let list = stageMap.get(stage);
    if (!list) {
      list = [];
      stageMap.set(stage, list);
    }
    list.push({ task, index: i });
  }

  return [...stageMap.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([stage, entries]) => ({
      stage,
      tasks: entries
        .sort((a, b) => {
          const orderA = Number.isFinite(a.task.order) ? a.task.order : a.index;
          const orderB = Number.isFinite(b.task.order) ? b.task.order : b.index;
          return orderA !== orderB ? orderA - orderB : a.index - b.index;
        })
        .map(entry => entry.task),
    }));
}

/**
 * Interpolates plot task prompt placeholders:
 * `{{userInput}}`, `{{worldbook}}`, `{{recentMessages}}`, `{{previousTags}}`,
 * and any extracted tag placeholder such as `{{recall}}`.
 */
export function interpolatePlotPrompt(
  template: string,
  context: PlotPromptContext,
): string {
  if (!template) return '';

  const previousTagsFormatted = formatMergedPlotInjection(context.mergedTags);
  const recentText = context.recentMessages?.filter(Boolean).join('\n\n') ?? '';

  const lowerTagValues = new Map<string, string>();
  for (const [key, value] of Object.entries(context.mergedTags)) {
    lowerTagValues.set(key.toLowerCase(), value);
  }

  const knownTagSet = new Set<string>();
  if (context.knownTagNames) {
    for (const tag of context.knownTagNames) {
      knownTagSet.add(tag.toLowerCase());
    }
  }
  for (const key of lowerTagValues.keys()) {
    knownTagSet.add(key);
  }

  return template.replace(/\{\{\s*([^{}]+?)\s*\}\}/g, (match, rawKey: string) => {
    const key = rawKey.trim();
    const lower = key.toLowerCase();

    if (lower === 'userinput') return context.userInput;
    if (lower === 'worldbook') return context.worldbookText ?? '';
    if (lower === 'recentmessages') return recentText;
    if (lower === 'previoustags') return previousTagsFormatted;

    if (lowerTagValues.has(lower)) {
      return lowerTagValues.get(lower) ?? '';
    }
    if (knownTagSet.has(lower)) {
      return '';
    }
    return match;
  });
}

function collectTaskTagNames(task: PlotTaskConfig): string[] {
  const combined = [task.extractTags, task.extractInjectTags ?? ''].filter(Boolean).join(',');
  return parseTagList(combined);
}

function buildAbortedTaskResult(task: PlotTaskConfig, durationMs: number): PlotTaskRunResult {
  return {
    taskId: task.id,
    taskName: task.name,
    stage: task.stage,
    status: 'aborted',
    rawResponse: '',
    extractedTags: {},
    durationMs,
  };
}

/**
 * Executes plot progression stages sequentially (`stage 1 -> stage 2 -> ...`).
 * Within each stage, tasks execute with bounded concurrency.
 * Tasks matched by `recallDomain.isReplacingPlotTasks() && recallDomain.canReplacePlotTask(task)`
 * are delegated to `recallDomain.runForPlotTask(...)` while sibling tasks still call `aiGateway`.
 */
export async function executePlotStages(
  options: ExecutePlotStagesOptions,
): Promise<ExecutePlotStagesResult> {
  const {
    tasks,
    aiGateway,
    recallDomain,
    userInput,
    recentMessages,
    worldbookText,
    catalog,
    signal,
    epochGuard,
    expectedEpoch,
  } = options;
  const clock = options.clock ?? SYSTEM_CLOCK;
  const logger = options.logger ?? NOOP_LOGGER;
  const concurrency = Math.max(1, Math.floor(options.concurrency ?? DEFAULT_PLOT_CONCURRENCY) || DEFAULT_PLOT_CONCURRENCY);

  const stageGroups = groupTasksByStage(tasks);
  const allTaskResults: PlotTaskRunResult[] = [];
  let mergedTags: Record<string, string> = {};
  const priorTagNames = new Set<string>();

  if (signal?.aborted) {
    return { aborted: true, staleEpoch: false, taskResults: allTaskResults, mergedTags };
  }
  if (isEpochStale(epochGuard, expectedEpoch)) {
    return { aborted: true, staleEpoch: true, taskResults: allTaskResults, mergedTags };
  }

  for (const group of stageGroups) {
    if (signal?.aborted) {
      return { aborted: true, staleEpoch: false, taskResults: allTaskResults, mergedTags };
    }
    if (isEpochStale(epochGuard, expectedEpoch)) {
      return { aborted: true, staleEpoch: true, taskResults: allTaskResults, mergedTags };
    }

    const stagePreviousTagsSnapshot: Readonly<Record<string, string>> = { ...mergedTags };
    const knownTagNamesSnapshot = [...priorTagNames];

    let stageResults: PlotTaskRunResult[];
    try {
      stageResults = await mapWithBoundedConcurrency(
        group.tasks,
        concurrency,
        async (task, _index, activeSignal): Promise<PlotTaskRunResult> => {
          const taskStartedAt = clock.now();
          const elapsed = (): number => Math.max(0, clock.now() - taskStartedAt);

          if (activeSignal?.aborted || isEpochStale(epochGuard, expectedEpoch)) {
            return buildAbortedTaskResult(task, elapsed());
          }

          // Recall delegation hook: only matching tasks are redirected to IRecallDomain
          const taskLike: PlotTaskLike = { ...task };
          if (
            recallDomain &&
            recallDomain.isReplacingPlotTasks() &&
            recallDomain.canReplacePlotTask(taskLike)
          ) {
            try {
              const outcome = await recallDomain.runForPlotTask(taskLike, {
                userInput,
                ...(recentMessages !== undefined ? { recentMessages } : {}),
                ...(catalog !== undefined ? { catalog } : {}),
                ...(activeSignal ? { signal: activeSignal } : {}),
              });

              if (activeSignal?.aborted || isEpochStale(epochGuard, expectedEpoch) || outcome.kind === 'aborted') {
                return buildAbortedTaskResult(task, elapsed());
              }

              const extractTagNames = collectTaskTagNames(task);
              let extracted = extractTagNames.length > 0
                ? extractTagsFromText(outcome.rawResponse, extractTagNames)
                : {};

              if (Object.keys(extracted).length === 0 && outcome.result.formattedBlock.trim()) {
                const recallKey = extractTagNames.find(t => t.toLowerCase() === 'recall') ?? extractTagNames[0] ?? 'recall';
                extracted = { [recallKey]: outcome.result.formattedBlock.trim() };
              }

              return {
                taskId: task.id,
                taskName: task.name,
                stage: task.stage,
                status: 'delegated_recall',
                rawResponse: outcome.rawResponse,
                extractedTags: extracted,
                durationMs: elapsed(),
                ...(outcome.result.status === 'error' && outcome.result.error
                  ? { error: outcome.result.error }
                  : {}),
              };
            } catch (error) {
              if (isAbortError(error, activeSignal) || error instanceof StaleEpochError || isEpochStale(epochGuard, expectedEpoch)) {
                return buildAbortedTaskResult(task, elapsed());
              }
              const message = error instanceof Error ? error.message : String(error);
              logger.warn(`[plot] Delegated recall task "${task.name}" failed:`, message);
              return {
                taskId: task.id,
                taskName: task.name,
                stage: task.stage,
                status: 'error',
                rawResponse: '',
                extractedTags: {},
                durationMs: elapsed(),
                error: message,
              };
            }
          }

          // Standard AI Gateway execution
          const promptCtx: PlotPromptContext = {
            userInput,
            ...(worldbookText !== undefined ? { worldbookText } : {}),
            ...(recentMessages !== undefined ? { recentMessages } : {}),
            mergedTags: stagePreviousTagsSnapshot,
            knownTagNames: knownTagNamesSnapshot,
          };

          const messages: AiChatMessage[] = [];
          if (task.systemPrompt && task.systemPrompt.trim()) {
            messages.push({
              role: 'system',
              content: interpolatePlotPrompt(task.systemPrompt, promptCtx),
            });
          }
          messages.push({
            role: 'user',
            content: interpolatePlotPrompt(task.prompt, promptCtx),
          });

          try {
            const completion = await aiGateway.complete({
              messages,
              namespace: 'plot',
              role: 'plot',
              ...(task.presetId ? { presetId: task.presetId } : {}),
              ...(activeSignal ? { signal: activeSignal } : {}),
            });

            if (activeSignal?.aborted || isEpochStale(epochGuard, expectedEpoch)) {
              return buildAbortedTaskResult(task, elapsed());
            }

            const rawResponse = completion.content;
            if (
              task.minResponseLength !== undefined &&
              task.minResponseLength > 0 &&
              rawResponse.trim().length < task.minResponseLength
            ) {
              return {
                taskId: task.id,
                taskName: task.name,
                stage: task.stage,
                status: 'error',
                rawResponse,
                extractedTags: {},
                durationMs: elapsed(),
                error: `Response length ${rawResponse.trim().length} is below minimum ${task.minResponseLength}`,
              };
            }

            const extractTagNames = collectTaskTagNames(task);
            const extractedTags = extractTagNames.length > 0
              ? extractTagsFromText(rawResponse, extractTagNames)
              : {};

            if (
              extractTagNames.length > 0 &&
              Object.keys(extractedTags).length === 0 &&
              !task.allowEmptyTags
            ) {
              return {
                taskId: task.id,
                taskName: task.name,
                stage: task.stage,
                status: 'error',
                rawResponse,
                extractedTags: {},
                durationMs: elapsed(),
                error: `Expected tag(s) [${extractTagNames.join(', ')}] not found in response`,
              };
            }

            return {
              taskId: task.id,
              taskName: task.name,
              stage: task.stage,
              status: 'ok',
              rawResponse,
              extractedTags,
              durationMs: elapsed(),
            };
          } catch (error) {
            if (isAbortError(error, activeSignal) || error instanceof StaleEpochError || isEpochStale(epochGuard, expectedEpoch)) {
              return buildAbortedTaskResult(task, elapsed());
            }
            const message = error instanceof Error ? error.message : String(error);
            logger.warn(`[plot] Plot task "${task.name}" failed:`, message);
            return {
              taskId: task.id,
              taskName: task.name,
              stage: task.stage,
              status: 'error',
              rawResponse: '',
              extractedTags: {},
              durationMs: elapsed(),
              error: message,
            };
          }
        },
        signal,
      );
    } catch (error) {
      if (isEpochStale(epochGuard, expectedEpoch)) {
        return { aborted: true, staleEpoch: true, taskResults: allTaskResults, mergedTags };
      }
      if (isAbortError(error, signal)) {
        return { aborted: true, staleEpoch: false, taskResults: allTaskResults, mergedTags };
      }
      throw error;
    }

    allTaskResults.push(...stageResults);

    if (isEpochStale(epochGuard, expectedEpoch)) {
      return { aborted: true, staleEpoch: true, taskResults: allTaskResults, mergedTags };
    }
    if (signal?.aborted || stageResults.some(result => result.status === 'aborted')) {
      return { aborted: true, staleEpoch: false, taskResults: allTaskResults, mergedTags };
    }

    for (const task of group.tasks) {
      for (const tagName of collectTaskTagNames(task)) {
        priorTagNames.add(tagName);
      }
    }
    for (const result of stageResults) {
      mergedTags = mergeExtractedTags(mergedTags, result.extractedTags);
    }
  }

  if (isEpochStale(epochGuard, expectedEpoch)) {
    return { aborted: true, staleEpoch: true, taskResults: allTaskResults, mergedTags };
  }
  if (signal?.aborted) {
    return { aborted: true, staleEpoch: false, taskResults: allTaskResults, mergedTags };
  }

  return {
    aborted: false,
    staleEpoch: false,
    taskResults: allTaskResults,
    mergedTags,
  };
}
