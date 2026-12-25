/**
 * domain/plot/index.ts — Public barrel exports for the vnext Plot Progression Domain.
 */

export {
  BUILTIN_TIME_RECALL_PRESET_ID,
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
  extractTagsFromText,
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
  groupTasksByStage,
  interpolatePlotPrompt,
  executePlotStages,
  type PlotStageGroup,
  type PlotPromptContext,
  type ExecutePlotStagesOptions,
  type ExecutePlotStagesResult,
} from './plot-task-scheduler';

export {
  PLOT_PRESETS_SETTINGS_SECTION,
  PlotDomainService,
  type PlotDomainOptions,
} from './plot-domain';
