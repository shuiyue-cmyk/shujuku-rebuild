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
  cloneLosslessValue,
  normalizePlotTask,
  normalizePlotPreset,
  importPlotPresetJson,
  exportPlotPresetJson,
  type PlotPromptSegmentLike,
  type PlotTaskConfigLike,
  type PlotPresetConfigLike,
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
  parseContextBoundaryRules,
  normalizeContextBoundaryRules,
  mergeBoundaryRanges,
  collectMatchedBoundaryRanges,
  removeBoundaryRangesFromText,
  applyExcludeRulesToText,
  applyExtractRulesToText,
  extractLastMatchedBoundary,
  applyContextTagFilters as applyPlotContextTagFilters,
  isPlotAiChatMessage,
  collectRecentAiMessages,
  buildPlotHistoryTextFromTaskResults,
  buildPlotSaveContentFromTaskResults,
  type PlotContextBoundaryRule,
  type PlotBoundaryRange,
  type PlotContextTagFilterOptions,
  type PlotChatMessageLike,
  type CollectRecentAiMessagesOptions,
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
  filterRecentMessagesForContext,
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
  PLOT_HISTORY_SETTINGS_SECTION,
  PLOT_PRESET_BINDINGS_SECTION,
  PLOT_PRESET_BINDINGS_LEGACY_SECTION,
  resolvePlotWorldbookReadConfig,
  resolvePlotWorldbookReadConfigs,
  PlotDomainService,
  type PlotDomainOptions,
  type StoredPlotHistoryEntry,
} from './plot-domain';
