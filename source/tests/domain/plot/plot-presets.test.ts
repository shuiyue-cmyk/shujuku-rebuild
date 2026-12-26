import { describe, expect, it } from 'vitest';
import {
  BUILTIN_TIME_RECALL_PRESET_ID,
  DEFAULT_PLOT_CONTEXT_TURNS,
  DEFAULT_PLOT_MAX_RETRIES,
  createBuiltinPlotPresets,
  createBuiltinTimeRecallPreset,
  exportPlotPresetJson,
  importPlotPresetJson,
  normalizePlotPreset,
  normalizePlotTask,
  sanitizePlotId,
} from '../../../src/domain/plot';

describe('plot-presets', () => {
  describe('built-in "时间召回" preset', () => {
    it('ports full built-in promptGroup (including assistant prefills), finalSystemDirective, and d681465c defaults', () => {
      const preset = createBuiltinTimeRecallPreset();

      expect(preset.id).toBe(BUILTIN_TIME_RECALL_PRESET_ID);
      expect(preset.name).toBe('时间召回');
      expect(preset.builtin).toBe(true);
      expect(preset.rateLimitMs).toBe(0);
      expect(preset.contextTurns).toBe(DEFAULT_PLOT_CONTEXT_TURNS);
      expect(preset.contextTurns).toBe(3);
      expect(preset.rateMain).toBe(1);
      expect(preset.ratePersonal).toBe(1);
      // PW-10: master built-in time-recall default has rateErotic at 0.
      expect(preset.rateErotic).toBe(0);
      expect(preset.rateCuckold).toBe(1);
      expect(preset.finalSystemDirective).toContain('<本轮用户输入>\n$8\n</本轮用户输入>');
      expect(preset.finalSystemDirective).toContain('[时间约束词]');
      expect(preset.tasks.length).toBe(1);

      const mainTask = preset.tasks[0]!;
      expect(mainTask.id).toBe('defaultPlotTask');
      expect(mainTask.extractTags).toBe('recall');
      expect(mainTask.maxRetries).toBe(DEFAULT_PLOT_MAX_RETRIES);
      expect(mainTask.maxRetries).toBe(3);
      expect(mainTask.promptGroup?.some(seg => seg.role === 'assistant')).toBe(true);
      expect(mainTask.promptGroup?.some(seg => seg.content.includes('$5'))).toBe(true);
      expect(mainTask.promptGroup?.some(seg => seg.content.includes('$8'))).toBe(true);
    });

    it('returns fresh cloned instances on each call', () => {
      const presetsA = createBuiltinPlotPresets();
      const presetsB = createBuiltinPlotPresets();

      expect(presetsA.length).toBeGreaterThanOrEqual(1);
      expect(presetsA[0]?.id).toBe(BUILTIN_TIME_RECALL_PRESET_ID);
      expect(presetsA).not.toBe(presetsB);
      expect(presetsA[0]).not.toBe(presetsB[0]);
      expect(presetsA[0]?.tasks).not.toBe(presetsB[0]?.tasks);
    });
  });

  describe('sanitizePlotId Unicode safety', () => {
    it('never collapses distinct pure-Chinese preset names to plot_preset', () => {
      const idA = sanitizePlotId('预设甲', 'plot_preset');
      const idB = sanitizePlotId('预设乙', 'plot_preset');
      const idSymA = sanitizePlotId('!!!', 'plot_preset');
      const idSymB = sanitizePlotId('???', 'plot_preset');

      expect(idA).not.toBe('plot_preset');
      expect(idB).not.toBe('plot_preset');
      expect(idA).not.toBe(idB);
      expect(idSymA).not.toBe(idSymB);
    });
  });

  describe('normalizePlotTask', () => {
    it('rejects non-object and empty objects', () => {
      expect(normalizePlotTask(null)).toBeNull();
      expect(normalizePlotTask(undefined)).toBeNull();
      expect(normalizePlotTask('invalid')).toBeNull();
      expect(normalizePlotTask([])).toBeNull();
      expect(normalizePlotTask({})).toBeNull();
    });

    it('normalizes legacy task fields (phase, content, apiPresetId, minLength, allowEmptyTags, maxRetries)', () => {
      const task = normalizePlotTask(
        {
          name: 'Legacy Task',
          enabled: 'false',
          phase: 2,
          order: 3,
          content: 'Advance the plot using {{recall}}',
          systemPrompt: 'You are a planner.',
          extractTags: 'plot，notes, PLOT',
          extractInjectTags: ['plot', 'summary'],
          allowEmptyTags: 'true',
          apiPresetId: 'preset-fast',
          minLength: 42,
        },
        7,
      );

      expect(task).not.toBeNull();
      expect(task?.id).toBe('Legacy_Task');
      expect(task?.name).toBe('Legacy Task');
      expect(task?.enabled).toBe(false);
      expect(task?.stage).toBe(2);
      expect(task?.order).toBe(3);
      expect(task?.prompt).toBe('Advance the plot using {{recall}}');
      expect(task?.systemPrompt).toBe('You are a planner.');
      expect(task?.extractTags).toBe('plot, notes');
      expect(task?.extractInjectTags).toBe('plot, summary');
      expect(task?.allowEmptyTags).toBe(true);
      expect(task?.presetId).toBe('preset-fast');
      expect(task?.minResponseLength).toBe(42);
      expect(task?.maxRetries).toBe(3);
    });

    it('preserves full promptGroup (including assistant prefills) while deriving system/user prompts', () => {
      const task = normalizePlotTask({
        id: 'group_task',
        name: 'Grouped Prompt',
        promptGroup: [
          { role: 'SYSTEM', content: 'System instruction' },
          { role: 'assistant', content: 'Acknowledge' },
          { role: 'USER', content: 'First user block' },
          { role: 'user', content: 'Second user block' },
        ],
        extractTags: 'recall',
      });

      expect(task?.systemPrompt).toBe('System instruction');
      expect(task?.prompt).toBe('First user block\n\nSecond user block');
      expect(task?.promptGroup).toHaveLength(4);
      expect(task?.promptGroup?.[1]).toEqual({ role: 'assistant', content: 'Acknowledge' });
    });

    it('uses fallbackIndex for default id and order', () => {
      const task = normalizePlotTask({ prompt: 'Run step' }, 4);
      expect(task?.id).toBe('plot_task_5');
      expect(task?.order).toBe(4);
      expect(task?.stage).toBe(1);
      expect(task?.enabled).toBe(true);
    });
  });

  describe('normalizePlotPreset', () => {
    it('supports legacy plotTasks field and filters invalid task entries', () => {
      const preset = normalizePlotPreset(
        {
          name: 'Legacy Preset',
          rateLimitMs: 2500,
          contextTurns: 8,
          injectTemplate: '<ctx>{{plot}}</ctx>',
          plotTasks: [
            { name: 'Valid', content: 'Prompt body', extractTags: 'plot' },
            null,
            {},
          ],
        },
        'fallback-id',
      );

      expect(preset).not.toBeNull();
      expect(preset?.id).toBe('fallback-id');
      expect(preset?.name).toBe('Legacy Preset');
      expect(preset?.rateLimitMs).toBe(2500);
      expect(preset?.contextTurns).toBe(8);
      expect(preset?.injectTemplate).toBe('<ctx>{{plot}}</ctx>');
      expect(preset?.tasks).toHaveLength(1);
      expect(preset?.tasks[0]?.name).toBe('Valid');
    });

    it('returns null for empty or non-object inputs', () => {
      expect(normalizePlotPreset(null)).toBeNull();
      expect(normalizePlotPreset(123)).toBeNull();
      expect(normalizePlotPreset({})).toBeNull();
    });
  });

  describe('importPlotPresetJson & exportPlotPresetJson', () => {
    it('round-trips a built-in preset cleanly', () => {
      const original = createBuiltinTimeRecallPreset();
      const json = exportPlotPresetJson(original);
      const imported = importPlotPresetJson(json);

      expect(imported.ok).toBe(true);
      if (imported.ok) {
        expect(imported.preset.id).toBe(original.id);
        expect(imported.preset.name).toBe(original.name);
        expect(imported.preset.tasks).toHaveLength(1);
        expect(imported.preset.tasks[0]?.extractTags).toBe('recall');
        expect(imported.preset.finalSystemDirective).toContain('[时间约束词]');
      }
    });

    it('rejects malformed or invalid JSON payloads with clear errors', () => {
      expect(importPlotPresetJson('').ok).toBe(false);
      expect(importPlotPresetJson('{not json').ok).toBe(false);
      expect(importPlotPresetJson('[]').ok).toBe(false);
      expect(importPlotPresetJson('{"name":"No Tasks"}').ok).toBe(false);
      expect(importPlotPresetJson('{"name":"Bad Tasks","tasks":[null,{}]}').ok).toBe(false);
    });
  });
});
