/**
 * domain/plot/plot-task-scheduler.ts — Multi-stage plot task scheduler with full
 * legacy placeholder compatibility (`$1`, `$5`, `$6`, `$7`, `$8`, `$9`, `$U`, `$C`,
 * `sulv1..4`, `zhaohui`, `{{表名}}`, `{{tag}}`), `promptGroup` multi-segment messages
 * (including `assistant` prefills), per-task retry loop (`maxRetries`), fail-fast
 * stage stopping, per-task worldbook collection, recall delegation, and EpochGuard safety.
 *
 * Zero global mutable state, zero `any`, zero `replaceAll`.
 */

import { mapWithBoundedConcurrency, StaleEpochError, type EpochGuard } from '../../core/concurrency';
import {
  NOOP_LOGGER,
  SYSTEM_CLOCK,
  type Clock,
  type EpochToken,
  type Logger,
} from '../../core/contracts';
import { getSortedSheets, type TableCatalog } from '../../core/table-model';
import type { AiChatMessage, IAiGateway } from '../contracts';
import type { IRecallDomain, PlotTaskConfig, PlotTaskLike, PlotTaskRunResult } from '../m4-contracts';
import { DEFAULT_PLOT_MAX_RETRIES, DEFAULT_PLOT_RECALL_COUNT } from './plot-presets';
import {
  applyContextTagFilters,
  extractLastTagsFromText,
  formatMergedPlotInjection,
  hasClosedTagBlock,
  mergeExtractedTags,
  parseContextBoundaryRules,
  parseTagList,
  unwrapUserInput,
} from './plot-tag-utils';

export const DEFAULT_PLOT_CONCURRENCY = 3;

const SUMMARY_SHEET_NAME_PATTERN = /纪要|大纲|总结|编年史|summary|chronicle|outline/i;

export interface PlotStageGroup {
  readonly stage: number;
  readonly tasks: PlotTaskConfig[];
}

export interface PlotRatesContext {
  readonly rateMain?: number;
  readonly ratePersonal?: number;
  readonly rateErotic?: number;
  readonly rateCuckold?: number;
}

export interface PlotPromptContext {
  readonly userInput: string;
  readonly worldbookText?: string;
  readonly worldbookTextNoDb?: string;
  readonly summaryIndexText?: string;
  readonly previousPlotHistory?: string;
  readonly userPersona?: string;
  readonly characterDescription?: string;
  readonly recentMessages?: readonly string[];
  readonly catalog?: TableCatalog | null;
  readonly rates?: PlotRatesContext;
  readonly recallCount?: number;
  readonly mergedTags: Readonly<Record<string, string>>;
  readonly knownTagNames?: readonly string[];
}

export interface PlotApiPresetResolutionInputs {
  readonly overridesByTaskId?: Readonly<Record<string, string>>;
  readonly plotApiPreset?: string;
  readonly featurePresetId?: string;
  readonly activePresetId?: string;
}

export interface ExecutePlotStagesOptions {
  readonly tasks: readonly PlotTaskConfig[];
  readonly aiGateway: IAiGateway;
  readonly recallDomain?: IRecallDomain;
  readonly userInput: string;
  readonly recentMessages?: readonly string[];
  readonly worldbookText?: string;
  readonly worldbookTextNoDb?: string;
  readonly summaryIndexText?: string;
  readonly previousPlotHistory?: string;
  readonly userPersona?: string;
  readonly characterDescription?: string;
  readonly catalog?: TableCatalog | null;
  readonly rates?: PlotRatesContext;
  readonly recallCount?: number;
  readonly aiFloorCount?: number;
  /**
   * Preset context window for `$7`: keep only the last `contextTurns`
   * messages (after filtering). `0` empties `$7`. Undefined = keep all given.
   */
  readonly contextTurns?: number;
  /** Raw preset `contextExtractRules` (JSON string / array / legacy tags). */
  readonly contextExtractRules?: unknown;
  /** Raw preset `contextExcludeRules` (JSON string / array / legacy tags). */
  readonly contextExcludeRules?: unknown;
  /** Legacy preset `contextExtractTags` string, consulted when no explicit extract rules. */
  readonly contextExtractTags?: string;
  /** Legacy preset `contextExcludeTags` string, consulted when no explicit exclude rules. */
  readonly contextExcludeTags?: string;
  readonly apiPresetResolution?: PlotApiPresetResolutionInputs;
  readonly collectWorldbookForTask?: (
    task: PlotTaskConfig,
    matchText: string,
  ) => Promise<{ readonly worldbookText: string; readonly worldbookTextNoDb?: string }>;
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
  readonly injectOnlyTags: ReadonlySet<string>;
  readonly failedStage?: number;
  readonly apiRetriesExhausted?: boolean;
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
 * Resolves the API preset ID for a plot task in exact precedence order:
 * `plotTaskApiPresetOverridesById[task.id]` > `task.presetId` > `sections.plotApiPreset`
 * > `featurePresetIds.plot` > active preset.
 */
export function resolvePlotTaskPresetId(
  task: PlotTaskConfig,
  inputs?: PlotApiPresetResolutionInputs,
): string | undefined {
  const fromOverride = inputs?.overridesByTaskId?.[task.id]?.trim();
  if (fromOverride) return fromOverride;
  const fromTask = task.presetId?.trim();
  if (fromTask) return fromTask;
  // UI-persisted per-task API preset preserved losslessly on the task object.
  const fromTaskApiPreset = (task as unknown as Record<string, unknown>)['taskApiPreset'];
  if (typeof fromTaskApiPreset === 'string' && fromTaskApiPreset.trim()) {
    return fromTaskApiPreset.trim();
  }
  const fromSection = inputs?.plotApiPreset?.trim();
  if (fromSection) return fromSection;
  const fromFeature = inputs?.featurePresetId?.trim();
  if (fromFeature) return fromFeature;
  const fromActive = inputs?.activePresetId?.trim();
  if (fromActive) return fromActive;
  return undefined;
}

/** Formats a single table sheet into compact readable markdown lines. */
function formatSheetAsText(content: readonly (readonly (string | number | Uint8Array | null)[])[]): string {
  if (!Array.isArray(content) || content.length === 0) return '';
  const lines: string[] = [];
  for (const row of content) {
    if (!Array.isArray(row)) continue;
    const cells = row.map(cell => (cell === null || cell === undefined ? '' : String(cell).trim()));
    if (cells.some(Boolean)) {
      lines.push(`| ${cells.join(' | ')} |`);
    }
  }
  return lines.join('\n');
}

/** Extracts `$5` summary/chronicle index table text from a `TableCatalog`. */
export function formatSummaryIndexFromCatalog(catalog: TableCatalog | null | undefined): string {
  if (!catalog) return '';
  const sheets = getSortedSheets(catalog);
  const summarySheet = sheets.find(entry => SUMMARY_SHEET_NAME_PATTERN.test(entry.sheet.name));
  if (!summarySheet) return '';
  return formatSheetAsText(summarySheet.sheet.content);
}

function lookupTableByName(catalog: TableCatalog | null | undefined, name: string): string | undefined {
  if (!catalog) return undefined;
  const target = name.trim().toLowerCase();
  if (!target) return undefined;
  const sheets = getSortedSheets(catalog);
  const matched = sheets.find(
    entry => entry.sheet.name.trim().toLowerCase() === target || entry.sheetKey.trim().toLowerCase() === target,
  );
  if (!matched) return undefined;
  return formatSheetAsText(matched.sheet.content);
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
 * - Legacy dollar placeholders: `$1` (worldbook), `$5` (summary index), `$6` (prev plot history),
 *   `$7` (filtered previous AI replies), `$8` (unwrapped user input), `$9` (worldbook excluding DB),
 *   `$U` (user persona), `$C` (character description)
 * - Rate & recall placeholders: `sulv1..4`, `zhaohui`, `{zhaohui}`
 * - Brace placeholders: `{{userInput}}`, `{{worldbook}}`, `{{recentMessages}}`, `{{previousTags}}`,
 *   `{{表名}}` (sheet lookup in `catalog`), and extracted `{{tag}}` values.
 */
export function interpolatePlotPrompt(
  template: string,
  context: PlotPromptContext,
): string {
  if (!template) return '';

  const previousTagsFormatted = formatMergedPlotInjection(context.mergedTags);
  const recentText = context.recentMessages?.filter(Boolean).join('\n\n') ?? '';
  const safeUserInput = unwrapUserInput(context.userInput);
  const worldbook = context.worldbookText ?? '';
  const worldbookNoDb = context.worldbookTextNoDb ?? worldbook;
  const summaryIndex = context.summaryIndexText ?? formatSummaryIndexFromCatalog(context.catalog);
  const prevHistory = context.previousPlotHistory ?? '';
  const userPersona = context.userPersona ?? '';
  const charDesc = context.characterDescription ?? '';
  const sulv1 = String(context.rates?.rateMain ?? 1);
  const sulv2 = String(context.rates?.ratePersonal ?? 1);
  const sulv3 = String(context.rates?.rateErotic ?? 1);
  const sulv4 = String(context.rates?.rateCuckold ?? 1);
  const zhaohui = String(context.recallCount ?? DEFAULT_PLOT_RECALL_COUNT);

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

  let result = template;

  // Replace single-brace {zhaohui} / {sulv1..4} tokens first
  result = result
    .replace(/\{zhaohui\}/gi, () => zhaohui)
    .replace(/\{sulv1\}/gi, () => sulv1)
    .replace(/\{sulv2\}/gi, () => sulv2)
    .replace(/\{sulv3\}/gi, () => sulv3)
    .replace(/\{sulv4\}/gi, () => sulv4);

  // Replace double-brace {{...}} tokens
  result = result.replace(/\{\{\s*([^{}]+?)\s*\}\}/g, (match, rawKey: string) => {
    const key = rawKey.trim();
    const lower = key.toLowerCase();

    if (lower === 'userinput' || lower === 'input') return safeUserInput;
    if (lower === 'worldbook') return worldbook;
    if (lower === 'recentmessages') return recentText;
    if (lower === 'previoustags') return previousTagsFormatted;
    if (lower === 'zhaohui') return zhaohui;
    if (lower === 'sulv1') return sulv1;
    if (lower === 'sulv2') return sulv2;
    if (lower === 'sulv3') return sulv3;
    if (lower === 'sulv4') return sulv4;

    if (lowerTagValues.has(lower)) {
      return lowerTagValues.get(lower) ?? '';
    }

    const tableText = lookupTableByName(context.catalog, key);
    if (tableText !== undefined) {
      return tableText;
    }

    if (knownTagSet.has(lower)) {
      return '';
    }
    return match;
  });

  // Replace legacy $ placeholders (using replacer functions so `$` inside content is never re-interpreted)
  result = result
    .replace(/\$1(?![0-9A-Za-z_])/g, () => worldbook)
    .replace(/\$5(?![0-9A-Za-z_])/g, () => summaryIndex)
    .replace(/\$6(?![0-9A-Za-z_])/g, () => prevHistory)
    .replace(/\$7(?![0-9A-Za-z_])/g, () => recentText)
    .replace(/\$8(?![0-9A-Za-z_])/g, () => safeUserInput)
    .replace(/\$9(?![0-9A-Za-z_])/g, () => worldbookNoDb)
    .replace(/\$U(?![0-9A-Za-z_])/g, () => userPersona)
    .replace(/\$C(?![0-9A-Za-z_])/g, () => charDesc);

  // Bare sulv1..4 / zhaohui tokens (when not part of another word)
  result = result
    .replace(/\bsulv1\b/g, () => sulv1)
    .replace(/\bsulv2\b/g, () => sulv2)
    .replace(/\bsulv3\b/g, () => sulv3)
    .replace(/\bsulv4\b/g, () => sulv4)
    .replace(/\bzhaohui\b/g, () => zhaohui);

  return result;
}

function collectTaskExtractTags(task: PlotTaskConfig): string[] {
  return parseTagList(task.extractTags);
}

function collectTaskInjectTags(task: PlotTaskConfig): string[] {
  return parseTagList(task.extractInjectTags);
}

function collectAllTaskTagNames(task: PlotTaskConfig): string[] {
  const combined = [task.extractTags, task.extractInjectTags ?? ''].filter(Boolean).join(',');
  return parseTagList(combined);
}

function collectReferencedTagTexts(
  task: PlotTaskConfig,
  mergedTags: Readonly<Record<string, string>>,
): string[] {
  const texts: string[] = [];
  const rawPromptText = [
    task.systemPrompt ?? '',
    task.prompt,
    ...(task.promptGroup?.map(seg => seg.content) ?? []),
  ].join('\n');

  const lowerLookup = new Map<string, string>();
  for (const [k, v] of Object.entries(mergedTags)) {
    lowerLookup.set(k.toLowerCase(), v);
  }

  const pattern = /\{\{\s*([^{}]+?)\s*\}\}/g;
  let match: RegExpExecArray | null = pattern.exec(rawPromptText);
  while (match !== null) {
    const key = (match[1] ?? '').trim().toLowerCase();
    const val = lowerLookup.get(key);
    if (val) texts.push(val);
    match = pattern.exec(rawPromptText);
  }
  return texts;
}

function buildTaskMessages(task: PlotTaskConfig, promptCtx: PlotPromptContext): AiChatMessage[] {
  if (task.promptGroup && task.promptGroup.length > 0) {
    const messages = task.promptGroup
      .filter(segment => segment.content.trim().length > 0)
      .map(segment => ({
        role: segment.role,
        content: interpolatePlotPrompt(segment.content, promptCtx),
      }));
    if (messages.length > 0) {
      return messages;
    }
    // All segments empty (e.g. locked placeholders): fall through to prompt fields.
  }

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
  return messages;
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
 * Applies preset context filtering to the caller-provided recent messages:
 * extract/exclude boundary rules per message, then keeps the last
 * `contextTurns` entries. With no rules and no `contextTurns`, the input is
 * returned unchanged (backward compatible). Filtering is idempotent, so a
 * domain that already filtered AI floors may safely pass rules again.
 */
export function filterRecentMessagesForContext(
  recentMessages: readonly string[] | undefined,
  options: {
    readonly contextTurns?: number;
    readonly contextExtractRules?: unknown;
    readonly contextExcludeRules?: unknown;
    readonly contextExtractTags?: string;
    readonly contextExcludeTags?: string;
  },
): readonly string[] | undefined {
  if (recentMessages === undefined) return undefined;
  const hasExtract = parseContextBoundaryRules(options.contextExtractRules, options.contextExtractTags).length > 0;
  const hasExclude = parseContextBoundaryRules(options.contextExcludeRules, options.contextExcludeTags).length > 0;
  let result: readonly string[] = recentMessages;
  if (hasExtract || hasExclude) {
    result = result.map(message => applyContextTagFilters(message, {
      extractRules: options.contextExtractRules,
      excludeRules: options.contextExcludeRules,
      extractTags: options.contextExtractTags,
      excludeTags: options.contextExcludeTags,
    }));
  }
  if (options.contextTurns !== undefined) {
    const turns = Math.max(0, Math.floor(options.contextTurns) || 0);
    result = turns === 0 ? [] : result.slice(-turns);
  }
  return result;
}

/** True when a task's preserved `mergeStrategy` demands replace (not append) merging. */
function taskUsesReplaceMerge(task: PlotTaskConfig): boolean {
  const strategy = (task as unknown as Record<string, unknown>)['mergeStrategy'];
  if (typeof strategy !== 'string') return false;
  const normalized = strategy.trim().toLowerCase();
  return normalized === 'replace' || normalized === 'overwrite' || normalized === 'override';
}

/**
 * Executes plot progression stages sequentially (`stage 1 -> stage 2 -> ...`).
 * Within each stage, tasks execute with bounded concurrency.
 * - Retries each task up to `task.maxRetries` (default 3) on API errors, short responses, or missing tags.
 * - Allows empty `<recall>` blocks when `aiFloorCount <= 1`.
 * - Fails fast when any task in a stage fails after exhausting retries (`failedStage`, `apiRetriesExhausted`).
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
    worldbookTextNoDb,
    summaryIndexText,
    previousPlotHistory,
    userPersona,
    characterDescription,
    catalog,
    rates,
    recallCount,
    aiFloorCount,
    apiPresetResolution,
    collectWorldbookForTask,
    signal,
    epochGuard,
    expectedEpoch,
  } = options;
  // `$7` source: preset extract/exclude rules + contextTurns window.
  const effectiveRecentMessages = filterRecentMessagesForContext(recentMessages, {
    contextTurns: options.contextTurns,
    contextExtractRules: options.contextExtractRules,
    contextExcludeRules: options.contextExcludeRules,
    contextExtractTags: options.contextExtractTags,
    contextExcludeTags: options.contextExcludeTags,
  });
  const clock = options.clock ?? SYSTEM_CLOCK;
  const logger = options.logger ?? NOOP_LOGGER;
  const concurrency = Math.max(1, Math.floor(options.concurrency ?? DEFAULT_PLOT_CONCURRENCY) || DEFAULT_PLOT_CONCURRENCY);

  const stageGroups = groupTasksByStage(tasks);
  const allTaskResults: PlotTaskRunResult[] = [];
  let mergedTags: Record<string, string> = {};
  const priorTagNames = new Set<string>();
  const injectOnlyTags = new Set<string>();
  const allExtractTagsLower = new Set<string>();

  for (const task of tasks) {
    if (!task || task.enabled === false) continue;
    for (const tag of collectTaskExtractTags(task)) {
      allExtractTagsLower.add(tag.toLowerCase());
    }
  }
  for (const task of tasks) {
    if (!task || task.enabled === false) continue;
    for (const tag of collectTaskInjectTags(task)) {
      const lower = tag.toLowerCase();
      if (!allExtractTagsLower.has(lower)) {
        injectOnlyTags.add(lower);
      }
    }
  }

  if (signal?.aborted) {
    return { aborted: true, staleEpoch: false, taskResults: allTaskResults, mergedTags, injectOnlyTags };
  }
  if (isEpochStale(epochGuard, expectedEpoch)) {
    return { aborted: true, staleEpoch: true, taskResults: allTaskResults, mergedTags, injectOnlyTags };
  }

  for (const group of stageGroups) {
    if (signal?.aborted) {
      return { aborted: true, staleEpoch: false, taskResults: allTaskResults, mergedTags, injectOnlyTags };
    }
    if (isEpochStale(epochGuard, expectedEpoch)) {
      return { aborted: true, staleEpoch: true, taskResults: allTaskResults, mergedTags, injectOnlyTags };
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
                ...(effectiveRecentMessages !== undefined ? { recentMessages: effectiveRecentMessages } : {}),
                ...(catalog !== undefined ? { catalog } : {}),
                ...(activeSignal ? { signal: activeSignal } : {}),
              });

              if (activeSignal?.aborted || isEpochStale(epochGuard, expectedEpoch) || outcome.kind === 'aborted') {
                return buildAbortedTaskResult(task, elapsed());
              }

              const extractTagNames = collectAllTaskTagNames(task);
              let extracted = extractTagNames.length > 0
                ? extractLastTagsFromText(outcome.rawResponse, extractTagNames)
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

          // Task-level worldbook collection with referenced {{tag}} text expansion.
          // Runs when either variant is missing: a globally forced `worldbookText`
          // ($1) no longer suppresses the per-task database-excluded ($9) collection.
          // Explicitly provided variants always win over collected ones per-field.
          let taskWorldbookText = worldbookText;
          let taskWorldbookNoDb = worldbookTextNoDb;
          if (collectWorldbookForTask && (taskWorldbookText === undefined || taskWorldbookNoDb === undefined)) {
            const extraTagTexts = collectReferencedTagTexts(task, stagePreviousTagsSnapshot);
            const matchText = [userInput, ...(effectiveRecentMessages ?? []), ...extraTagTexts].filter(Boolean).join('\n');
            const collected = await collectWorldbookForTask(task, matchText);
            if (taskWorldbookText === undefined) {
              taskWorldbookText = collected.worldbookText;
            }
            if (taskWorldbookNoDb === undefined) {
              taskWorldbookNoDb = collected.worldbookTextNoDb ?? collected.worldbookText;
            }
          }

          const promptCtx: PlotPromptContext = {
            userInput,
            ...(taskWorldbookText !== undefined ? { worldbookText: taskWorldbookText } : {}),
            ...(taskWorldbookNoDb !== undefined ? { worldbookTextNoDb: taskWorldbookNoDb } : {}),
            ...(summaryIndexText !== undefined ? { summaryIndexText } : {}),
            ...(previousPlotHistory !== undefined ? { previousPlotHistory } : {}),
            ...(userPersona !== undefined ? { userPersona } : {}),
            ...(characterDescription !== undefined ? { characterDescription } : {}),
            ...(effectiveRecentMessages !== undefined ? { recentMessages: effectiveRecentMessages } : {}),
            catalog,
            ...(rates !== undefined ? { rates } : {}),
            ...(recallCount !== undefined ? { recallCount } : {}),
            mergedTags: stagePreviousTagsSnapshot,
            knownTagNames: knownTagNamesSnapshot,
          };

          const messages = buildTaskMessages(task, promptCtx);
          const resolvedPresetId = resolvePlotTaskPresetId(task, apiPresetResolution);
          const extractTagNames = collectAllTaskTagNames(task);
          const isSingleRecallTask =
            extractTagNames.length === 1 && extractTagNames[0]!.toLowerCase() === 'recall';
          const allowEmptyRecallEarly = isSingleRecallTask && (aiFloorCount ?? 99) <= 1;

          const maxRetries = Math.max(0, Math.floor(task.maxRetries ?? DEFAULT_PLOT_MAX_RETRIES));
          let lastError = 'Plot task failed';
          let lastRawResponse = '';

          for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
            if (activeSignal?.aborted || isEpochStale(epochGuard, expectedEpoch)) {
              return buildAbortedTaskResult(task, elapsed());
            }

            try {
              const completion = await aiGateway.complete({
                messages,
                namespace: 'plot',
                role: 'plot',
                ...(resolvedPresetId ? { presetId: resolvedPresetId } : {}),
                ...(activeSignal ? { signal: activeSignal } : {}),
                maxRetries: 0,
              });

              if (activeSignal?.aborted || isEpochStale(epochGuard, expectedEpoch)) {
                return buildAbortedTaskResult(task, elapsed());
              }

              const rawResponse = completion.content;
              lastRawResponse = rawResponse;

              if (
                task.minResponseLength !== undefined &&
                task.minResponseLength > 0 &&
                rawResponse.trim().length < task.minResponseLength
              ) {
                lastError = `Response length ${rawResponse.trim().length} is below minimum ${task.minResponseLength}`;
                continue;
              }

              const extractedTags = extractTagNames.length > 0
                ? extractLastTagsFromText(rawResponse, extractTagNames)
                : {};

              if (
                extractTagNames.length > 0 &&
                Object.keys(extractedTags).length === 0 &&
                !task.allowEmptyTags
              ) {
                if (allowEmptyRecallEarly && hasClosedTagBlock(rawResponse, 'recall')) {
                  return {
                    taskId: task.id,
                    taskName: task.name,
                    stage: task.stage,
                    status: 'ok',
                    rawResponse,
                    extractedTags: {},
                    durationMs: elapsed(),
                  };
                }
                lastError = `Expected tag(s) [${extractTagNames.join(', ')}] not found in response`;
                continue;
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
              lastError = error instanceof Error ? error.message : String(error);
              logger.warn(`[plot] Plot task "${task.name}" attempt ${attempt + 1}/${maxRetries + 1} failed:`, lastError);
            }
          }

          return {
            taskId: task.id,
            taskName: task.name,
            stage: task.stage,
            status: 'error',
            rawResponse: lastRawResponse,
            extractedTags: {},
            durationMs: elapsed(),
            error: lastError,
          };
        },
        signal,
      );
    } catch (error) {
      if (isEpochStale(epochGuard, expectedEpoch)) {
        return { aborted: true, staleEpoch: true, taskResults: allTaskResults, mergedTags, injectOnlyTags };
      }
      if (isAbortError(error, signal)) {
        return { aborted: true, staleEpoch: false, taskResults: allTaskResults, mergedTags, injectOnlyTags };
      }
      throw error;
    }

    allTaskResults.push(...stageResults);

    if (isEpochStale(epochGuard, expectedEpoch)) {
      return { aborted: true, staleEpoch: true, taskResults: allTaskResults, mergedTags, injectOnlyTags };
    }
    if (signal?.aborted || stageResults.some(result => result.status === 'aborted')) {
      return { aborted: true, staleEpoch: false, taskResults: allTaskResults, mergedTags, injectOnlyTags };
    }

    // Fail-fast: if ANY task in the current stage failed after exhausting retries, abort subsequent stages
    if (stageResults.some(result => result.status === 'error')) {
      return {
        aborted: false,
        staleEpoch: false,
        taskResults: allTaskResults,
        mergedTags,
        injectOnlyTags,
        failedStage: group.stage,
        apiRetriesExhausted: true,
      };
    }

    for (const task of group.tasks) {
      for (const tagName of collectAllTaskTagNames(task)) {
        priorTagNames.add(tagName);
      }
    }
    for (const result of stageResults) {
      const sourceTask = group.tasks.find(task => task.id === result.taskId);
      if (sourceTask && taskUsesReplaceMerge(sourceTask)) {
        // `mergeStrategy: replace|overwrite|override`: drop prior values for
        // this task's tags (case-insensitive) before appending its new ones.
        const replacedLower = new Set(
          Object.keys(result.extractedTags).map(tag => tag.trim().toLowerCase()),
        );
        const retained: Record<string, string> = {};
        for (const [tag, value] of Object.entries(mergedTags)) {
          if (!replacedLower.has(tag.trim().toLowerCase())) {
            retained[tag] = value;
          }
        }
        mergedTags = mergeExtractedTags(retained, result.extractedTags);
      } else {
        mergedTags = mergeExtractedTags(mergedTags, result.extractedTags);
      }
    }
  }

  if (isEpochStale(epochGuard, expectedEpoch)) {
    return { aborted: true, staleEpoch: true, taskResults: allTaskResults, mergedTags, injectOnlyTags };
  }
  if (signal?.aborted) {
    return { aborted: true, staleEpoch: false, taskResults: allTaskResults, mergedTags, injectOnlyTags };
  }

  return {
    aborted: false,
    staleEpoch: false,
    taskResults: allTaskResults,
    mergedTags,
    injectOnlyTags,
  };
}
