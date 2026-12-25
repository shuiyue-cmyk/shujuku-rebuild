import { describe, expect, it, vi } from 'vitest';
import { EpochGuard } from '../../../src/core/concurrency';
import type { AiCompletionRequest, AiCompletionResult, IAiGateway } from '../../../src/domain/contracts';
import type {
  ChronicleRecallSettings,
  IRecallDomain,
  PlotTaskConfig,
  PlotTaskLike,
} from '../../../src/domain/m4-contracts';
import {
  executePlotStages,
  groupTasksByStage,
  interpolatePlotPrompt,
} from '../../../src/domain/plot';

function createMockAiGateway(
  handler: (req: AiCompletionRequest) => Promise<string> | string,
): IAiGateway & { calls: AiCompletionRequest[] } {
  const calls: AiCompletionRequest[] = [];
  return {
    calls,
    async complete(request: AiCompletionRequest): Promise<AiCompletionResult> {
      calls.push(request);
      const content = await handler(request);
      return {
        content,
        model: 'mock-model',
        protocol: 'openai',
        durationMs: 5,
        logId: `log-${calls.length}`,
      };
    },
    testConnection: vi.fn(),
    fetchOpencodeGoUsage: vi.fn(),
    getCallLogs: () => [],
    clearCallLogs: vi.fn(),
    dispose: vi.fn(),
  };
}

function createMockRecallDomain(options: {
  standalone?: boolean;
  replacing?: boolean;
  canReplace?: (task: PlotTaskLike | null | undefined) => boolean;
  runForPlotTask?: IRecallDomain['runForPlotTask'];
}): IRecallDomain {
  const settings: ChronicleRecallSettings = {
    enabled: true,
    engine: 'local',
    mode: options.standalone ? 'standalone' : 'plot_replace',
    replacePlotRecallTasks: Boolean(options.replacing),
    localFixedCount: 3,
    maxRecallCount: 5,
    contextAiFloors: 4,
    provider: 'default_preset',
    batchSize: 10,
    concurrency: 2,
    judgeRuns: 1,
    maxRetries: 1,
    customDirective: '',
  };

  return {
    getSettings: () => settings,
    isStandaloneActive: () => Boolean(options.standalone),
    isReplacingPlotTasks: () => Boolean(options.replacing),
    shouldPauseVectorAutoRecall: () => false,
    canReplacePlotTask: options.canReplace ?? (() => false),
    runRecall: vi.fn(),
    runForPlotTask:
      options.runForPlotTask ??
      (async () => ({
        kind: 'done',
        rawResponse: '<recall>AM0001 | 5m</recall>',
        result: {
          status: 'ok',
          engine: 'local',
          selected: [],
          codes: ['AM0001'],
          formattedBlock: 'AM0001 | 5m',
          durationMs: 2,
        },
      })),
    dispose: vi.fn(),
  };
}

describe('plot-task-scheduler', () => {
  it('groups enabled tasks by ascending stage and order', () => {
    const tasks: PlotTaskConfig[] = [
      { id: 's2b', name: 'S2B', enabled: true, stage: 2, order: 2, prompt: 'p', extractTags: 'b' },
      { id: 'disabled', name: 'Off', enabled: false, stage: 1, order: 0, prompt: 'p', extractTags: 'x' },
      { id: 's1b', name: 'S1B', enabled: true, stage: 1, order: 5, prompt: 'p', extractTags: 'c' },
      { id: 's2a', name: 'S2A', enabled: true, stage: 2, order: 1, prompt: 'p', extractTags: 'a' },
      { id: 's1a', name: 'S1A', enabled: true, stage: 1, order: 0, prompt: 'p', extractTags: 'recall' },
    ];

    const grouped = groupTasksByStage(tasks);
    expect(grouped.map(g => g.stage)).toEqual([1, 2]);
    expect(grouped[0]?.tasks.map(t => t.id)).toEqual(['s1a', 's1b']);
    expect(grouped[1]?.tasks.map(t => t.id)).toEqual(['s2a', 's2b']);
  });

  it('interpolates built-in context vars, previousTags, and named extracted tags', () => {
    const output = interpolatePlotPrompt(
      'Input={{userInput}}\nWorld={{worldbook}}\nRecall={{recall}}\nMissingKnown={{notes}}\nAll={{previousTags}}\nKeep={{literal}}',
      {
        userInput: 'Open the door',
        worldbookText: 'Ancient castle',
        mergedTags: { recall: 'AM0009 | 3h0m' },
        knownTagNames: ['recall', 'notes'],
      },
    );

    expect(output).toBe(
      'Input=Open the door\nWorld=Ancient castle\nRecall=AM0009 | 3h0m\nMissingKnown=\nAll=<recall>\nAM0009 | 3h0m\n</recall>\nKeep={{literal}}',
    );
  });

  it('executes stages sequentially and chains stage 1 tags into stage 2 prompt', async () => {
    const order: string[] = [];
    const gateway = createMockAiGateway(async (req) => {
      const userPrompt = req.messages.find(m => m.role === 'user')?.content ?? '';
      if (userPrompt.includes('STEP_ONE')) {
        order.push('stage1');
        return '<recall>AM0042 | 12m</recall>';
      }
      order.push('stage2');
      expect(userPrompt).toContain('AM0042 | 12m');
      expect(userPrompt).toContain('World Lore');
      expect(userPrompt).toContain('Check the vault');
      return '<plot>Follow up on AM0042.</plot>';
    });

    const result = await executePlotStages({
      tasks: [
        {
          id: 'plot',
          name: 'Plot',
          enabled: true,
          stage: 2,
          order: 0,
          prompt: 'STEP_TWO {{worldbook}} {{userInput}} {{recall}}',
          extractTags: 'plot',
        },
        {
          id: 'recall',
          name: 'Recall',
          enabled: true,
          stage: 1,
          order: 0,
          prompt: 'STEP_ONE {{userInput}}',
          extractTags: 'recall',
          presetId: 'preset-recall',
        },
      ],
      aiGateway: gateway,
      userInput: 'Check the vault',
      worldbookText: 'World Lore',
    });

    expect(result.aborted).toBe(false);
    expect(order).toEqual(['stage1', 'stage2']);
    expect(gateway.calls[0]?.namespace).toBe('plot');
    expect(gateway.calls[0]?.role).toBe('plot');
    expect(gateway.calls[0]?.presetId).toBe('preset-recall');
    expect(result.mergedTags).toEqual({
      recall: 'AM0042 | 12m',
      plot: 'Follow up on AM0042.',
    });
  });

  it('delegates ONLY matching recall task to IRecallDomain while sibling tasks call IAiGateway', async () => {
    const recallSpy = vi.fn<IRecallDomain['runForPlotTask']>(async () => ({
      kind: 'done',
      rawResponse: '<recall>AM0100 | 1d2h0m</recall>',
      result: {
        status: 'ok',
        engine: 'local',
        selected: [],
        codes: ['AM0100'],
        formattedBlock: 'AM0100 | 1d2h0m',
        durationMs: 3,
      },
    }));

    const recallDomain = createMockRecallDomain({
      replacing: true,
      canReplace: (task) => task?.extractTags === 'recall',
      runForPlotTask: recallSpy,
    });

    const gateway = createMockAiGateway(async (req) => {
      const prompt = req.messages.find(m => m.role === 'user')?.content ?? '';
      if (prompt.includes('SIBLING_TASK')) {
        return '<mood>tense</mood>';
      }
      expect(prompt).toContain('AM0100 | 1d2h0m');
      expect(prompt).toContain('tense');
      return '<plot>Tension rises over AM0100.</plot>';
    });

    const result = await executePlotStages({
      tasks: [
        {
          id: 't_recall',
          name: 'Recall Task',
          enabled: true,
          stage: 1,
          order: 0,
          prompt: 'SHOULD_NOT_CALL_AI',
          extractTags: 'recall',
        },
        {
          id: 't_sibling',
          name: 'Sibling Mood',
          enabled: true,
          stage: 1,
          order: 1,
          prompt: 'SIBLING_TASK',
          extractTags: 'mood',
        },
        {
          id: 't_plot',
          name: 'Stage 2 Plot',
          enabled: true,
          stage: 2,
          order: 0,
          prompt: 'Recall={{recall}} Mood={{mood}}',
          extractTags: 'plot',
        },
      ],
      aiGateway: gateway,
      recallDomain,
      userInput: 'Speak with the guard',
    });

    expect(result.aborted).toBe(false);
    expect(recallSpy).toHaveBeenCalledTimes(1);
    expect(gateway.calls).toHaveLength(2);
    expect(result.taskResults.map(t => [t.taskId, t.status])).toEqual([
      ['t_recall', 'delegated_recall'],
      ['t_sibling', 'ok'],
      ['t_plot', 'ok'],
    ]);
    expect(result.mergedTags).toEqual({
      recall: 'AM0100 | 1d2h0m',
      mood: 'tense',
      plot: 'Tension rises over AM0100.',
    });
  });

  it('aborts cleanly on AbortSignal and stale EpochGuard between stages', async () => {
    const controller = new AbortController();
    const epochGuard = new EpochGuard(1);

    const gateway = createMockAiGateway(async () => {
      // Simulate chat switch invalidating epoch after stage 1 finishes
      epochGuard.advance();
      return '<recall>AM0001 | 1m</recall>';
    });

    const staleResult = await executePlotStages({
      tasks: [
        { id: 's1', name: 'S1', enabled: true, stage: 1, order: 0, prompt: '1', extractTags: 'recall' },
        { id: 's2', name: 'S2', enabled: true, stage: 2, order: 0, prompt: '2 {{recall}}', extractTags: 'plot' },
      ],
      aiGateway: gateway,
      userInput: 'hi',
      epochGuard,
      expectedEpoch: 1,
    });

    expect(staleResult.aborted).toBe(true);
    expect(staleResult.staleEpoch).toBe(true);
    expect(gateway.calls).toHaveLength(1);

    controller.abort();
    const abortedResult = await executePlotStages({
      tasks: [{ id: 's1', name: 'S1', enabled: true, stage: 1, order: 0, prompt: '1', extractTags: 'plot' }],
      aiGateway: gateway,
      userInput: 'hi',
      signal: controller.signal,
    });

    expect(abortedResult.aborted).toBe(true);
    expect(abortedResult.staleEpoch).toBe(false);
    expect(gateway.calls).toHaveLength(1);
  });
});
