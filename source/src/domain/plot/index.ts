/**
 * domain/plot/index.ts — Public barrel exports for the vnext Plot Progression Domain.
 */

export {
  BUILTIN_TIME_RECALL_PRESET_ID,
  DEFAULT_PLOT_MAX_RETRIES,
  DEFAULT_PLOT_CONTEXT_TURNS,
  DEFAULT_PLOT_RECALL_COUNT,
  DEFAULT_TIME_RECALL_FINAL_SYSTEM_DIRECTIVE,
  DEFAULT_TIME_RECALL_CONTEXT_EXCLUDE_RULES,
  DEFAULT_TIME_RECALL_PROMPT_GROUP,
  sanitizePlotId,
  createBuiltinTimeRecallPreset,
  createBuiltinPlotPresets,
  normalizePlotTask,
  normalizePlotPreset,
  importPlotPresetJson,
  exportPlotPresetJson,
} from './plot-presets';

export {
  PLOT_MARKER_START,
  PLOT_MARKER_END,
  parseTagList,
  extractLastTagContent,
  extractLastTagsFromText,
  extractTagsFromText,
  hasClosedTagBlock,
  unwrapUserInput,
  mergeExtractedTags,
  formatMergedPlotInjection,
  wrapPlotInjectionMarker,
  stripPlotInjectionMarkers,
} from './plot-tag-utils';

export {
  PlotRateGuard,
  type PlotRateGuardOptions,
  type PlotRateLimitDecision,
} from './plot-rate-guard';

export {
  DEFAULT_PLOT_CONCURRENCY,
  resolvePlotTaskPresetId,
  formatSummaryIndexFromCatalog,
  groupTasksByStage,
  interpolatePlotPrompt,
  executePlotStages,
  type PlotStageGroup,
  type PlotRatesContext,
  type PlotPromptContext,
  type PlotApiPresetResolutionInputs,
  type ExecutePlotStagesOptions,
  type ExecutePlotStagesResult,
} from './plot-task-scheduler';

export {
  PLOT_PRESETS_SETTINGS_SECTION,
  PLOT_SETTINGS_SECTION,
  PlotDomainService,
  type PlotDomainOptions,
} from './plot-domain';
