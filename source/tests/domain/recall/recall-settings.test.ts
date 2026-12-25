import { describe, expect, it } from 'vitest';
import {
  DEFAULT_CONTEXT_AI_FLOORS,
  DEFAULT_LOCAL_FIXED_COUNT,
  DEFAULT_MAX_RECALL_COUNT,
  DEFAULT_RECALL_BATCH_SIZE,
  DEFAULT_RECALL_CONCURRENCY,
  DEFAULT_RECALL_DIRECTIVE,
  DEFAULT_RECALL_JUDGE_RUNS,
  DEFAULT_RECALL_MAX_RETRIES,
  MAX_CONTEXT_AI_FLOORS,
  MAX_LOCAL_FIXED_COUNT,
  MAX_MAX_RECALL_COUNT,
  MAX_RECALL_BATCH_SIZE,
  MAX_RECALL_CONCURRENCY,
  MAX_RECALL_JUDGE_RUNS,
  MAX_RECALL_MAX_RETRIES,
  MIN_CONTEXT_AI_FLOORS,
  MIN_LOCAL_FIXED_COUNT,
  MIN_MAX_RECALL_COUNT,
  MIN_RECALL_BATCH_SIZE,
  MIN_RECALL_CONCURRENCY,
  MIN_RECALL_JUDGE_RUNS,
  MIN_RECALL_MAX_RETRIES,
  createDefaultRecallSettings,
  isLocalRecallActive,
  isRecallEnabled,
  isRecallReplacingPlotTasks,
  isStandaloneRecallActive,
  normalizeRecallSettings,
  shouldPauseVectorAutoRecall,
} from '@domain/recall';

describe('recall-settings', () => {
  it('exposes expected default constants and factory output', () => {
    expect(DEFAULT_LOCAL_FIXED_COUNT).toBe(5);
    expect(DEFAULT_MAX_RECALL_COUNT).toBe(20);
    expect(DEFAULT_CONTEXT_AI_FLOORS).toBe(6);
    expect(DEFAULT_RECALL_BATCH_SIZE).toBe(30);
    expect(DEFAULT_RECALL_CONCURRENCY).toBe(3);
    expect(DEFAULT_RECALL_JUDGE_RUNS).toBe(1);
    expect(DEFAULT_RECALL_MAX_RETRIES).toBe(2);

    const defaults = createDefaultRecallSettings();
    expect(defaults).toEqual({
      enabled: false,
      engine: 'model',
      mode: 'standalone',
      replacePlotRecallTasks: false,
      localFixedCount: 5,
      maxRecallCount: 20,
      contextAiFloors: 6,
      provider: 'custom',
      batchSize: 30,
      concurrency: 3,
      judgeRuns: 1,
      maxRetries: 2,
      customDirective: DEFAULT_RECALL_DIRECTIVE,
    });
  });

  it('normalizes invalid or missing inputs back to safe defaults', () => {
    expect(normalizeRecallSettings(null)).toEqual(createDefaultRecallSettings());
    expect(normalizeRecallSettings(undefined)).toEqual(createDefaultRecallSettings());
    expect(normalizeRecallSettings('invalid')).toEqual(createDefaultRecallSettings());
    expect(normalizeRecallSettings([])).toEqual(createDefaultRecallSettings());

    const emptyStrings = normalizeRecallSettings({
      localFixedCount: '',
      maxRecallCount: '   ',
      contextAiFloors: null,
      batchSize: NaN,
      concurrency: 'abc',
      judgeRuns: undefined,
      maxRetries: Infinity,
      customDirective: '   ',
      presetId: '   ',
    });

    expect(emptyStrings.localFixedCount).toBe(DEFAULT_LOCAL_FIXED_COUNT);
    expect(emptyStrings.maxRecallCount).toBe(DEFAULT_MAX_RECALL_COUNT);
    expect(emptyStrings.contextAiFloors).toBe(DEFAULT_CONTEXT_AI_FLOORS);
    expect(emptyStrings.batchSize).toBe(DEFAULT_RECALL_BATCH_SIZE);
    expect(emptyStrings.concurrency).toBe(DEFAULT_RECALL_CONCURRENCY);
    expect(emptyStrings.judgeRuns).toBe(DEFAULT_RECALL_JUDGE_RUNS);
    expect(emptyStrings.maxRetries).toBe(DEFAULT_RECALL_MAX_RETRIES);
    expect(emptyStrings.customDirective).toBe(DEFAULT_RECALL_DIRECTIVE);
    expect(emptyStrings.presetId).toBeUndefined();
  });

  it('supports legacy decisionRecallSettings field aliases', () => {
    const legacy = normalizeRecallSettings({
      enabled: true,
      engine: 'local',
      mode: 'plot_task',
      replacePlotRecallTasks: true,
      recallCount: 15,
      directive: '自定义召回指令 {{recall}}',
      provider: 'openrouter',
      presetId: '  preset-1  ',
    });

    expect(legacy.enabled).toBe(true);
    expect(legacy.engine).toBe('local');
    expect(legacy.mode).toBe('plot_replace');
    expect(legacy.replacePlotRecallTasks).toBe(true);
    expect(legacy.maxRecallCount).toBe(15);
    expect(legacy.customDirective).toBe('自定义召回指令 {{recall}}');
    expect(legacy.provider).toBe('default_preset');
    expect(legacy.presetId).toBe('preset-1');
  });

  it('prefers vnext fields over legacy aliases when both are present', () => {
    const mixed = normalizeRecallSettings({
      mode: 'standalone',
      maxRecallCount: 12,
      recallCount: 33,
      customDirective: 'vnext directive',
      directive: 'legacy directive',
    });

    expect(mixed.mode).toBe('standalone');
    expect(mixed.maxRecallCount).toBe(12);
    expect(mixed.customDirective).toBe('vnext directive');
  });

  it('clamps numeric settings within safe lower and upper bounds', () => {
    const low = normalizeRecallSettings({
      localFixedCount: -5,
      maxRecallCount: 0,
      contextAiFloors: -10,
      batchSize: -1,
      concurrency: 0,
      judgeRuns: -3,
      maxRetries: -2,
    });
    expect(low.localFixedCount).toBe(MIN_LOCAL_FIXED_COUNT);
    expect(low.maxRecallCount).toBe(MIN_MAX_RECALL_COUNT);
    expect(low.contextAiFloors).toBe(MIN_CONTEXT_AI_FLOORS);
    expect(low.batchSize).toBe(MIN_RECALL_BATCH_SIZE);
    expect(low.concurrency).toBe(MIN_RECALL_CONCURRENCY);
    expect(low.judgeRuns).toBe(MIN_RECALL_JUDGE_RUNS);
    expect(low.maxRetries).toBe(MIN_RECALL_MAX_RETRIES);

    const high = normalizeRecallSettings({
      localFixedCount: 999,
      maxRecallCount: 999,
      contextAiFloors: 999,
      batchSize: 999,
      concurrency: 999,
      judgeRuns: 999,
      maxRetries: 999,
    });
    expect(high.localFixedCount).toBe(MAX_LOCAL_FIXED_COUNT);
    expect(high.maxRecallCount).toBe(MAX_MAX_RECALL_COUNT);
    expect(high.contextAiFloors).toBe(MAX_CONTEXT_AI_FLOORS);
    expect(high.batchSize).toBe(MAX_RECALL_BATCH_SIZE);
    expect(high.concurrency).toBe(MAX_RECALL_CONCURRENCY);
    expect(high.judgeRuns).toBe(MAX_RECALL_JUDGE_RUNS);
    expect(high.maxRetries).toBe(MAX_RECALL_MAX_RETRIES);
  });

  it('evaluates recall mode and vector pause predicates accurately', () => {
    const disabled = createDefaultRecallSettings();
    expect(isRecallEnabled(disabled)).toBe(false);
    expect(isLocalRecallActive(disabled)).toBe(false);
    expect(isStandaloneRecallActive(disabled)).toBe(false);
    expect(isRecallReplacingPlotTasks(disabled)).toBe(false);
    expect(shouldPauseVectorAutoRecall(disabled)).toBe(false);

    const standaloneModel = normalizeRecallSettings({
      enabled: true,
      engine: 'model',
      mode: 'standalone',
      replacePlotRecallTasks: false,
    });
    expect(isRecallEnabled(standaloneModel)).toBe(true);
    expect(isLocalRecallActive(standaloneModel)).toBe(false);
    expect(isStandaloneRecallActive(standaloneModel)).toBe(true);
    expect(isRecallReplacingPlotTasks(standaloneModel)).toBe(false);
    expect(shouldPauseVectorAutoRecall(standaloneModel)).toBe(true);

    const plotReplaceModelNoSwitch = normalizeRecallSettings({
      enabled: true,
      engine: 'model',
      mode: 'plot_replace',
      replacePlotRecallTasks: false,
    });
    expect(isStandaloneRecallActive(plotReplaceModelNoSwitch)).toBe(false);
    expect(isRecallReplacingPlotTasks(plotReplaceModelNoSwitch)).toBe(false);
    expect(shouldPauseVectorAutoRecall(plotReplaceModelNoSwitch)).toBe(false);

    const plotReplaceModelActive = normalizeRecallSettings({
      enabled: true,
      engine: 'model',
      mode: 'plot_replace',
      replacePlotRecallTasks: true,
    });
    expect(isStandaloneRecallActive(plotReplaceModelActive)).toBe(false);
    expect(isRecallReplacingPlotTasks(plotReplaceModelActive)).toBe(true);
    expect(shouldPauseVectorAutoRecall(plotReplaceModelActive)).toBe(false);

    const plotReplaceLocalNoSwitch = normalizeRecallSettings({
      enabled: true,
      engine: 'local',
      mode: 'plot_replace',
      replacePlotRecallTasks: false,
    });
    expect(isLocalRecallActive(plotReplaceLocalNoSwitch)).toBe(false);
    // Vector auto-recall is paused whenever enabled && (engine === 'local' || mode === 'standalone')
    expect(shouldPauseVectorAutoRecall(plotReplaceLocalNoSwitch)).toBe(true);

    const plotReplaceLocalActive = normalizeRecallSettings({
      enabled: true,
      engine: 'local',
      mode: 'plot_replace',
      replacePlotRecallTasks: true,
    });
    expect(isLocalRecallActive(plotReplaceLocalActive)).toBe(true);
    expect(isStandaloneRecallActive(plotReplaceLocalActive)).toBe(false);
    expect(isRecallReplacingPlotTasks(plotReplaceLocalActive)).toBe(true);
    expect(shouldPauseVectorAutoRecall(plotReplaceLocalActive)).toBe(true);
  });

  it('omits uninterpolated $8 placeholder from DEFAULT_RECALL_DIRECTIVE and preserves provider credentials', () => {
    expect(DEFAULT_RECALL_DIRECTIVE).not.toContain('$8');
    expect(DEFAULT_RECALL_DIRECTIVE).toContain('{{recall}}');

    const normalized = normalizeRecallSettings({
      enabled: true,
      provider: 'openrouter',
      openrouterApiKey: 'sk-or-123',
      openrouterModel: 'jev-test',
      scoringContent: 'summary',
    });
    expect(normalized.provider).toBe('default_preset');
    expect(normalized.providerRaw).toBe('openrouter');
    expect(normalized.openrouterApiKey).toBe('sk-or-123');
    expect(normalized.openrouterModel).toBe('jev-test');
    expect(normalized.scoringContent).toBe('summary');
  });
});
