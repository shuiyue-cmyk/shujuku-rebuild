import { describe, expect, it, vi } from 'vitest';
import { normalizeDecisionRecallSettings } from '../../src/core/defaults/decision';
import type {
  DecisionRecallCandidate,
  PlotPreset,
  PlotTask,
  PlotTaskResult,
} from '../../src/core/types/plot';
import {
  aggregatePlotTaskTags,
  applyContextTagFilters,
  buildFinalPlotInjectionMessage,
  buildPlotSavePatch,
  buildPlotTagMapFromText,
  executePlotTasks,
  extractLastTagContent,
  extractPlotTagsFromResponse,
  listPresets,
  normalizePlotTasks,
  replacePlotTagPlaceholders,
  resolveActivePreset,
  resolvePlotTaskApiPreset,
  renderPlotTaskMessages,
  renderPlotTaskPromptContent,
  unwrapPlotUserInputShell,
} from '../../src/services/plot/plot-service';
import type { AiCompletionPort, PlotSettingsLike } from '../../src/services/plot/plot-service';
import {
  buildDecisionRecallBatchBody,
  buildDecisionRecallFinalMessage,
  buildDecisionRecallPlotTaskResponse,
  buildDecisionRecallState,
  buildRecallTagBlock,
  canPlotTaskUseDecisionRecall,
  collectIndexedCodes,
  collectLocalRecallEntities,
  describeDecisionRecallWarning,
  estimateCandidateTokens,
  interpretDecisionRecallBatchResponse,
  planDecisionRecall,
  rankLocalRecallCandidates,
  readLocalRecallRows,
  readRecallCandidatesFromDatabase,
  resolveDecisionRecallEndpoint,
  runDecisionRecall,
  runDecisionRecallForPlotTask,
  selectRecallWithinTokenBudget,
} from '../../src/services/plot/decision-recall';
import {
  computeHiddenRowIdsAfterBigSummaryInsert,
  createFlightModeController,
  evaluateFlightModeEnable,
  FLIGHT_MODE_BIG_SUMMARY_SHEET_KEY,
  projectFlightModeHiddenChronicleRows,
  readFlightModeState,
  writeFlightModeState,
} from '../../src/services/plot/flight-mode';
import {
  createAutoLoopController,
  findMissingLoopTags,
  validateLoopTags,
} from '../../src/services/plot/auto-loop';
import { createGenerateInterceptor } from '../../src/services/plot/interceptor';

// ─── Fixtures ───────────────────────────────────────────────────────────────

function makeTask(overrides: Partial<PlotTask> & Record<string, unknown> = {}): PlotTask {
  return {
    id: 'task-1',
    name: '任务一',
    enabled: true,
    promptGroup: [{ role: 'user', content: '输入:$8', deletable: false }],
    extractTags: 'recall',
    extractInjectTags: '',
    allowEmptyTags: false,
    finalDirectiveTemplate: '',
    minLength: 0,
    maxRetries: 1,
    mergeStrategy: 'append',
    stage: 1,
    order: 0,
    description: '',
    triggerWhen: '',
    agentControl: {
      enabled: false,
      selectable: false,
      defaultSelected: false,
      allowSequential: true,
      allowParallel: false,
      dependsOnTaskIds: [],
      blocksTaskIds: [],
    },
    ...overrides,
  } as PlotTask;
}

function makePreset(overrides: Partial<PlotPreset> & Record<string, unknown> = {}): PlotPreset {
  return {
    name: '自定义预设',
    promptGroup: [],
    finalSystemDirective: '',
    extractTags: 'recall',
    contextExtractRules: [],
    contextExcludeRules: [],
    plotTasks: [],
    ...overrides,
  } as PlotPreset;
}

function makeSettings(overrides: Partial<PlotSettingsLike> = {}): PlotSettingsLike {
  return {
    enabled: true,
    promptPresets: [],
    plotTasks: [],
    promptGroup: [],
    finalSystemDirective: '',
    extractTags: 'recall',
    recallCount: 25,
    rateMain: 1,
    ratePersonal: 1,
    rateErotic: 0,
    rateCuckold: 1,
    contextExtractRules: [],
    contextExcludeRules: [],
    plotTaskApiPresetOverridesById: {},
    lastUsedPresetName: '',
    loopSettings: {},
    ...overrides,
  };
}

function makeCandidate(
  indexCode: string,
  rowOrder: number,
  overrides: Partial<DecisionRecallCandidate> = {},
): DecisionRecallCandidate {
  return {
    rowKey: indexCode,
    rowOrder,
    indexCode,
    timeSpan: '',
    location: '',
    summary: '',
    chronicleText: '',
    recallTags: '',
    keyDialogue: '',
    ...overrides,
  };
}

function makeAi(handler: (request: Parameters<AiCompletionPort['complete']>[0], callIndex: number) => Promise<string> | string): AiCompletionPort & { calls: Parameters<AiCompletionPort['complete']>[0][] } {
  const calls: Parameters<AiCompletionPort['complete']>[0][] = [];
  return {
    calls,
    async complete(request) {
      calls.push(request);
      return handler(request, calls.length);
    },
  };
}

function chatFixture(): Array<Record<string, unknown>> {
  return [{ is_user: false, mes: '' }];
}

// ─── Plot tag utilities ─────────────────────────────────────────────────────

describe('plot tag utilities', () => {
  it('extracts the last closed tag content case-insensitively', () => {
    const text = '<recall>AM0001</recall> noise <RECALL>AM0002</RECALL>';
    expect(extractLastTagContent(text, 'recall')).toBe('AM0002');
    expect(extractLastTagContent(text, 'missing')).toBeNull();
  });

  it('splits extractInjectTags into inject-only fragments and avoids duplicates', () => {
    const result = extractPlotTagsFromResponse(
      '<thought>think</thought><recall>AM0001</recall><note>hello</note>',
      'recall,note',
      'thought,recall',
    );
    expect(result.extractedTags).toEqual({
      thought: 'think',
      recall: 'AM0001',
      note: 'hello',
    });
    expect(result.injectOnlyTagNames).toEqual(['thought', 'recall']);
    expect(result.injectedFragments).toContain('<thought>think</thought>');
    expect(result.injectedFragments).toContain('<recall>AM0001</recall>');
  });

  it('replaces {{tag}} placeholders preferring relay over history', () => {
    const relay = new Map<string, string | string[]>([['recall', ['NEW']]]);
    const history = buildPlotTagMapFromText('<recall>OLD</recall><note>N</note>');
    expect(replacePlotTagPlaceholders('R={{recall}} N={{note}}', relay, history))
      .toBe('R=<recall>NEW</recall> N=<note>N</note>');
  });

  it('aggregates task tags by stage/order and builds final injection with fallbacks', () => {
    const results: PlotTaskResult[] = [
      {
        taskId: 'a', taskName: 'A', success: true, rawResponse: 'raw-a',
        extractedTags: { recall: 'AM0001' }, injectedFragments: [], error: null, stage: 1, order: 0,
      },
      {
        taskId: 'b', taskName: 'B', success: true, rawResponse: 'raw-b',
        extractedTags: { recall: 'AM0002', note: 'N' }, injectedFragments: [],
        injectOnlyTagNames: ['note'], error: null, stage: 1, order: 1,
      },
    ];
    const { aggregated, injectOnlyTagNames } = aggregatePlotTaskTags(results);
    expect(aggregated.get('recall')).toEqual(['AM0001', 'AM0002']);
    expect(injectOnlyTagNames.has('note')).toBe(true);

    const withPlaceholder = buildFinalPlotInjectionMessage('DIR {{recall}}', results, aggregated, injectOnlyTagNames);
    expect(withPlaceholder).toContain('<recall>AM0001\n\nAM0002</recall>');
    // note is inject-only, so it is not appended as an unused tag block.
    expect(withPlaceholder).not.toContain('<note>N</note>');

    const noPlaceholder = buildFinalPlotInjectionMessage('DIR', results, aggregated, injectOnlyTagNames);
    expect(noPlaceholder).toContain('<recall>AM0001\n\nAM0002</recall>');
    expect(noPlaceholder).not.toContain('<note>');

    const fallback = buildFinalPlotInjectionMessage('DIR', results, new Map());
    expect(fallback).toContain('【剧情任务：A】\nraw-a');
    expect(fallback).toContain('【剧情任务：B】\nraw-b');
  });

  it('unwraps nested user input shells only when complete', () => {
    expect(unwrapPlotUserInputShell('以下是用户的本轮输入：\n<本轮用户输入><本轮用户输入>真输入</本轮用户输入></本轮用户输入>'))
      .toBe('真输入');
    expect(unwrapPlotUserInputShell('前缀 <本轮用户输入>内容</本轮用户输入>')).toBe('前缀 <本轮用户输入>内容</本轮用户输入>');
    expect(unwrapPlotUserInputShell('<本轮用户输入>   </本轮用户输入>')).toBe('<本轮用户输入>   </本轮用户输入>');
  });

  it('filters context tags with extract-last and exclude-all boundary rules', () => {
    const text = '<think>first</think><think>last</think><bad>remove me</bad>keep';
    const extracted = applyContextTagFilters(text, {
      extractRules: [{ start: '<think>', end: '</think>' }],
      excludeRules: [{ start: '<bad>', end: '</bad>' }],
    });
    expect(extracted).toBe('<think>last</think>');
    expect(applyContextTagFilters(text, { excludeTags: 'bad' })).toBe('<think>first</think><think>last</think>keep');
  });
});

// ─── Presets & normalization ────────────────────────────────────────────────

describe('plot presets and normalization', () => {
  it('always lists the built-in Time Recall preset', () => {
    const presets = listPresets(makeSettings());
    expect(presets[0].name).toBe('时间召回');
    expect(presets[0]._acuBuiltinPresetId).toBe('time-recall');
  });

  it('resolves override, sentinel binding, named binding and last-used preset', () => {
    const custom = makePreset({ name: '我的预设', plotTasks: [makeTask({ id: 't-custom' })] });
    const settings = makeSettings({
      promptPresets: [custom],
      lastUsedPresetName: '我的预设',
    });
    expect(resolveActivePreset({ plotSettings: settings }).presetName).toBe('我的预设');
    expect(resolveActivePreset({ plotSettings: settings }).origin).toBe('last_used');

    const sentinelBinding = resolveActivePreset({
      plotSettings: settings,
      chatId: 'chat-1',
      bindings: {
        'chat-1': { presetName: '__ACU_DEFAULT_PRESET__', source: 'inherit', isExplicit: false, updatedAt: 1 },
      },
    });
    expect(sentinelBinding.isBuiltin).toBe(true);
    expect(sentinelBinding.usedDefaultSentinel).toBe(true);
    expect(sentinelBinding.origin).toBe('binding');

    const namedBinding = resolveActivePreset({
      plotSettings: settings,
      chatId: 'chat-1',
      bindings: {
        'chat-1': { presetName: '我的预设', source: 'ui', isExplicit: true, updatedAt: 1 },
      },
    });
    expect(namedBinding.presetName).toBe('我的预设');
    expect(namedBinding.preset.plotTasks[0].id).toBe('t-custom');

    const override = resolveActivePreset({ plotSettings: settings, presetNameOverride: '时间召回' });
    expect(override.isBuiltin).toBe(true);
    expect(override.origin).toBe('override');
  });

  it('normalizes legacy tasks, sorts by stage/order and fills defaults', () => {
    const tasks = normalizePlotTasks([
      { name: '后', stage: 2, order: 1 },
      { id: 'first', name: '前', stage: 1, order: 2, maxRetries: 5 },
      { id: 'zero', enabled: false, stage: 1, order: 0 },
    ]);
    expect(tasks.map((task) => task.id)).toEqual(['zero', 'first', 'defaultPlotTask']);
    expect(tasks[0].name).toBe('默认任务');
    expect(tasks[0].maxRetries).toBe(3);
    expect(tasks[1].maxRetries).toBe(5);
    expect(tasks[1].order).toBe(2);
  });

  it('resolves task API preset precedence', () => {
    const task = makeTask({ id: 't1' }) as PlotTask & { taskApiPreset?: string };
    expect(resolvePlotTaskApiPreset(task, { overrides: { t1: 'override' }, globalPreset: 'global', stagePreset: 'stage' })).toBe('override');
    task.taskApiPreset = 'legacy';
    expect(resolvePlotTaskApiPreset(task, { overrides: {}, globalPreset: 'global', stagePreset: 'stage' })).toBe('legacy');
    delete task.taskApiPreset;
    expect(resolvePlotTaskApiPreset(task, { overrides: {}, globalPreset: 'global', stagePreset: 'stage' })).toBe('stage');
    expect(resolvePlotTaskApiPreset(task, { overrides: {}, globalPreset: 'global' })).toBe('global');
  });
});

// ─── Prompt rendering ───────────────────────────────────────────────────────

describe('plot prompt rendering', () => {
  it('renders placeholders, worldbook wrappers, tags and drops empty segments', async () => {
    const task = makeTask({
      promptGroup: [
        { role: 'SYSTEM', content: '世界:$1\n排除:$9', deletable: false },
        { role: 'USER', content: '输入:$8 / 大纲:$5 / 计数:{zhaohui} / 倍率:sulv1 / 角色:$C / 标签:{{recall}} / 表:{{表名}}', deletable: false },
        { role: 'assistant', content: '   ', deletable: true },
      ],
    });
    const messages = await renderPlotTaskMessages(task, {
      userMessage: '以下是用户的本轮输入：\n<本轮用户输入>真实输入</本轮用户输入>',
      worldbookContent: 'WB',
      worldbookExcludedContent: '',
      outlineTableContent: 'OUTLINE',
      characterCard: 'CHAR',
      recallCount: 7,
      rates: { main: 2, personal: 1, erotic: 0, cuckold: 1 },
      relayTagMap: new Map<string, string | string[]>([['recall', ['AM0001']]]),
      resolveTableTokens: (text) => text.replace('{{表名}}', 'TABLE-SECRET'),
    });
    expect(messages).toHaveLength(2);
    expect(messages[0]).toEqual({ role: 'system', content: '世界:\n<worldbook_context>\nWB\n</worldbook_context>\n\n排除:' });
    expect(messages[1].role).toBe('user');
    expect(messages[1].content).toContain('输入:真实输入');
    expect(messages[1].content).toContain('大纲:OUTLINE');
    expect(messages[1].content).toContain('计数:7');
    expect(messages[1].content).toContain('倍率:2');
    expect(messages[1].content).toContain('角色:CHAR');
    expect(messages[1].content).toContain('标签:<recall>AM0001</recall>');
    expect(messages[1].content).toContain('表:TABLE-SECRET');
  });

  it('skips tag replacement when rendering the final directive', async () => {
    const rendered = await renderPlotTaskPromptContent('{{recall}}', {
      userMessage: 'hi',
      relayTagMap: new Map<string, string | string[]>([['recall', ['AM1']]]),
    });
    expect(rendered).toBe('<recall>AM1</recall>');
  });
});

// ─── Plot task execution ────────────────────────────────────────────────────

describe('executePlotTasks', () => {
  const presetWith = (tasks: PlotTask[], overrides: Partial<PlotPreset> = {}): PlotPreset =>
    makePreset({ name: '执行预设', promptGroup: [], plotTasks: tasks, ...overrides });

  const settingsWith = (preset: PlotPreset, extra: Partial<PlotSettingsLike> = {}): PlotSettingsLike =>
    makeSettings({
      promptPresets: [preset],
      lastUsedPresetName: preset.name,
      plotTasks: preset.plotTasks,
      finalSystemDirective: preset.finalSystemDirective ?? '',
      ...extra,
    });

  it('runs same-stage tasks concurrently and later stages serially', async () => {
    const events: string[] = [];
    const resolvers: Record<string, (value: string) => void> = {};
    const ai: AiCompletionPort = {
      complete: (request) => {
        const subScope = request.subScope ?? '';
        events.push(`start:${subScope}`);
        return new Promise<string>((resolve) => { resolvers[subScope] = resolve; });
      },
    };
    const taskA = makeTask({
      id: 'a', order: 0, stage: 1,
      promptGroup: [{ role: 'user', content: 'A', deletable: false }],
    });
    const taskB = makeTask({
      id: 'b', order: 1, stage: 1,
      promptGroup: [{ role: 'user', content: 'B', deletable: false }],
    });
    const taskC = makeTask({
      id: 'c', order: 0, stage: 2,
      promptGroup: [{ role: 'user', content: 'C', deletable: false }],
    });
    const promise = executePlotTasks({
      plotSettings: settingsWith(presetWith([taskA, taskB, taskC])),
      userInput: 'hi',
      ai,
      retryDelayMs: 0,
    });
    await vi.waitFor(() => expect(events).toEqual(['start:stage:1:task:a', 'start:stage:1:task:b']));
    resolvers['stage:1:task:a']('<recall>A</recall>');
    await vi.waitFor(() => expect(resolvers['stage:1:task:b']).toBeTypeOf('function'));
    resolvers['stage:1:task:b']('<recall>B</recall>');
    await vi.waitFor(() => expect(events).toContain('start:stage:2:task:c'));
    resolvers['stage:2:task:c']('<recall>C</recall>');
    const result = await promise;
    expect(result.success).toBe(true);
    expect(result.taskResults?.map((r) => r.taskId)).toEqual(['a', 'b', 'c']);
    expect(result.finalMessage).toContain('<recall>A\n\nB\n\nC</recall>');
    expect(result.aggregatedTagNames).toEqual(['recall']);
  });

  it('builds final injection and a persisted qrf_plot save patch', async () => {
    const task = makeTask({
      id: 't1',
      promptGroup: [{ role: 'user', content: '输入:$8', deletable: false }],
      extractTags: 'recall',
    });
    const preset = presetWith([task], { finalSystemDirective: 'DIRECTIVE {{recall}}' });
    const ai = makeAi(() => '<recall>AM0001</recall>');
    const result = await executePlotTasks({
      plotSettings: settingsWith(preset),
      userInput: '你好',
      ai,
    });
    expect(ai.calls[0].messages[0].content).toBe('输入:你好');
    expect(result.success).toBe(true);
    expect(result.finalMessage).toBe('DIRECTIVE <recall>AM0001</recall>');
    expect(result.savePatch?.qrf_plot).toBe('<recall>AM0001</recall>');
    expect(result.savePatch?.qrf_plot_preset).toBe('执行预设');
    expect(result.savePatch?.qrf_plot_tasks).toEqual({ t1: '<recall>AM0001</recall>' });
    expect(result.savePatch?._qrf_plot_round_id).toBe(result.roundId);
    expect(buildPlotSavePatch(result.taskResults ?? [], 'p', 'r').qrf_plot_preset).toBe('p');
  });

  it('retries content failures up to maxRetries and marks API exhaustion distinctly', async () => {
    const task = makeTask({ id: 't', maxRetries: 2, extractTags: 'recall' });
    const ai = makeAi((_request, call) => (call === 1 ? '<recall></recall>' : '<recall>OK</recall>'));
    const okResult = await executePlotTasks({
      plotSettings: settingsWith(presetWith([task])),
      userInput: 'x',
      ai,
      retryDelayMs: 0,
    });
    expect(okResult.success).toBe(true);
    expect(ai.calls).toHaveLength(2);

    const throwAi: AiCompletionPort = {
      complete: () => { throw new Error('boom'); },
    };
    const failedResult = await executePlotTasks({
      plotSettings: settingsWith(presetWith([task])),
      userInput: 'x',
      ai: throwAi,
      retryDelayMs: 0,
    });
    expect(failedResult.success).toBe(false);
    expect(failedResult.apiRetriesExhausted).toBe(true);
    expect(failedResult.errorType).toBe('api_retries_exhausted');
    expect(failedResult.failedStage).toBe(1);
    expect(failedResult.taskResults?.[0].apiRetriesExhausted).toBe(true);

    const contentFailAi = makeAi(() => 'no tags here');
    const contentFail = await executePlotTasks({
      plotSettings: settingsWith(presetWith([makeTask({ id: 't', maxRetries: 1 })])) ,
      userInput: 'x',
      ai: contentFailAi,
      retryDelayMs: 0,
    });
    expect(contentFail.success).toBe(false);
    expect(contentFail.apiRetriesExhausted).toBeUndefined();
    expect(contentFail.errorType).toBe('stage_failure');
  });

  it('stops later stages after a failed stage', async () => {
    const aiCalls: string[] = [];
    const ai: AiCompletionPort = {
      complete: (request) => {
        aiCalls.push(request.subScope ?? '');
        if ((request.subScope ?? '').includes('task:a')) throw new Error('fail');
        return '<recall>OK</recall>';
      },
    };
    const a = makeTask({ id: 'a', stage: 1, promptGroup: [{ role: 'user', content: 'A', deletable: false }] });
    const b = makeTask({ id: 'b', stage: 2, promptGroup: [{ role: 'user', content: 'B', deletable: false }] });
    const result = await executePlotTasks({
      plotSettings: settingsWith(presetWith([a, b])),
      userInput: 'x',
      ai,
      retryDelayMs: 0,
    });
    expect(result.success).toBe(false);
    expect(aiCalls).toEqual(['stage:1:task:a']);
  });

  it('returns no_tasks when no enabled task exists and honors explicit empty presets', async () => {
    const preset = presetWith([], { name: '空预设' });
    const result = await executePlotTasks({
      plotSettings: settingsWith(preset, { plotTasks: [makeTask()] }),
      userInput: 'x',
      ai: makeAi(() => 'never'),
    });
    expect(result.skipped).toBe(true);
    expect(result.reason).toBe('no_tasks');
  });

  it('applies stage-effective API preset to sibling tasks while preserving overrides', async () => {
    const ai = makeAi(() => '<recall>OK</recall>');
    const first = makeTask({
      id: 'a', order: 0, stage: 1,
      promptGroup: [{ role: 'user', content: 'A', deletable: false }],
    }) as PlotTask & { taskApiPreset?: string };
    first.taskApiPreset = 'stage-preset';
    const second = makeTask({
      id: 'b', order: 1, stage: 1,
      promptGroup: [{ role: 'user', content: 'B', deletable: false }],
    });
    await executePlotTasks({
      plotSettings: settingsWith(presetWith([first, second])),
      userInput: 'x',
      ai,
      apiPresetOverrides: { b: 'task-override' },
    });
    expect(ai.calls.find((call) => call.subScope?.includes('task:a'))?.presetName).toBe('stage-preset');
    expect(ai.calls.find((call) => call.subScope?.includes('task:b'))?.presetName).toBe('task-override');
  });

  it('replaces recall-only plot tasks with local decision recall without calling the AI', async () => {
    const ai = makeAi(() => 'AI_SHOULD_NOT_RUN');
    const task = makeTask({ id: 'recall-task', extractTags: 'recall', extractInjectTags: '', promptGroup: [] });
    const preset = presetWith([task], { finalSystemDirective: 'DIR {{recall}}' });
    const candidates = [
      makeCandidate('AM0001', 0, { summary: '巨龙与宝剑', chronicleText: '勇者挥舞巨龙宝剑' }),
      makeCandidate('AM0002', 1, { summary: '茶壶碎了', chronicleText: '厨房茶壶掉落' }),
    ];
    const result = await executePlotTasks({
      plotSettings: settingsWith(preset),
      userInput: '寻找巨龙的宝剑',
      ai,
      retryDelayMs: 0,
      decisionRecallSettings: {
        enabled: true,
        engine: 'local',
        mode: 'plot_task',
        replacePlotRecallTasks: true,
        localFixedCount: 0,
        recallCount: 1,
      },
      decisionRecallOptions: { candidates },
    });
    expect(ai.calls).toHaveLength(0);
    expect(result.success).toBe(true);
    expect(result.taskResults?.[0].rawResponse).toBe('<recall>\nAM0001\n</recall>');
    expect(result.finalMessage).toBe('DIR <recall>\nAM0001\n</recall>');
  });

  it('reports aborted and scope_changed outcomes without throwing', async () => {
    const controller = new AbortController();
    controller.abort();
    const aborted = await executePlotTasks({
      plotSettings: settingsWith(presetWith([makeTask()])),
      userInput: '保留文本',
      ai: makeAi(() => '<recall>OK</recall>'),
      signal: controller.signal,
    });
    expect(aborted.success).toBe(false);
    expect(aborted.aborted).toBe(true);
    expect(aborted.restoreText).toBe('保留文本');

    const scope = await executePlotTasks({
      plotSettings: settingsWith(presetWith([makeTask()])),
      userInput: 'x',
      ai: makeAi(() => '<recall>OK</recall>'),
      isCurrent: () => false,
    });
    expect(scope.success).toBe(false);
    expect(scope.errorType).toBe('scope_changed');
    expect(scope.scopeChanged).toBe(true);
  });

  it('supports explicit preset override without plotSettings', async () => {
    const ai = makeAi(() => '<recall>OK</recall>');
    const result = await executePlotTasks({
      preset: presetWith([makeTask({ id: 'only' })]),
      userInput: 'x',
      ai,
    });
    expect(result.success).toBe(true);
    expect(result.taskResults?.[0].taskId).toBe('only');
  });
});

// ─── Decision recall formatting & selection ─────────────────────────────────

describe('decision recall formatting and selection', () => {
  it('builds recall tag blocks and standalone directive messages', () => {
    expect(buildRecallTagBlock(['AM0001', 'AM0002'])).toBe('<recall>\nAM0001\nAM0002\n</recall>');
    expect(buildDecisionRecallFinalMessage('D:$8 C:{{recall}}', 'hello', ['AM1']))
      .toBe('D:hello C:<recall>\nAM1\n</recall>');
    expect(buildDecisionRecallFinalMessage('no placeholders', 'u', ['AM1']))
      .toBe('u\n\nno placeholders\n<recall>\nAM1\n</recall>');
    expect(buildDecisionRecallFinalMessage('{{recall}} only', 'u', ['AM1']))
      .toBe('u\n\n<recall>\nAM1\n</recall> only');
    expect(buildDecisionRecallFinalMessage('ignore $8', '$8', ['AM1']))
      .toBe('ignore $8\n<recall>\nAM1\n</recall>');
    expect(buildDecisionRecallFinalMessage('D:$8 C:{{recall}}', 'raw', [])).toBe('raw');
  });

  it('does not double-substitute user input containing placeholder tokens', () => {
    const message = buildDecisionRecallFinalMessage('D:$8 C:{{recall}}', '$8 {{recall}}', ['AM1']);
    expect(message).toBe('D:$8 {{recall}} C:<recall>\nAM1\n</recall>');
  });

  it('identifies recall-only plot tasks and respects allowEmptyTags', () => {
    expect(canPlotTaskUseDecisionRecall({ enabled: true, extractTags: 'Recall', extractInjectTags: 'recall' })).toBe(true);
    expect(canPlotTaskUseDecisionRecall({ enabled: true, extractTags: 'recall,note', extractInjectTags: '' })).toBe(false);
    expect(canPlotTaskUseDecisionRecall({ enabled: false, extractTags: 'recall' })).toBe(false);
    expect(buildDecisionRecallPlotTaskResponse({ extractTags: 'Recall', allowEmptyTags: false }, [])).toBe('');
    expect(buildDecisionRecallPlotTaskResponse({ extractTags: 'Recall', allowEmptyTags: true }, []))
      .toBe('<Recall>\n\n</Recall>');
  });

  it('plans fixed recent rows and candidate pool filtering', () => {
    const rows = Array.from({ length: 8 }, (_, index) => makeCandidate(`AM000${index + 1}`, index));
    const plan = planDecisionRecall(rows, { candidateCodes: new Set(['AM0001', 'AM0002']), recallCount: 1 });
    expect(plan.fixed.map((row) => row.indexCode)).toEqual(['AM0004', 'AM0005', 'AM0006', 'AM0007', 'AM0008']);
    expect(plan.pool.map((row) => row.indexCode)).toEqual(['AM0001', 'AM0002']);
    expect(plan.needsScoring).toBe(true);
    const localPlan = planDecisionRecall(rows, { candidateCodes: null, recallCount: 5, fixedCount: 2 });
    expect(localPlan.fixed.length).toBe(2);
  });

  it('parses chronicle rows with column aliases and skips malformed rows', () => {
    const header = ['row_id', '索引编码', '摘要', '正文', '时间', '场景', '召回标签', '关键对话'];
    const rows = [
      header,
      ['r1', 'AM0001', '概要一', '正文一', '昨天', '王都', '龙', '对话一'],
      ['r2', 'bad<code', 'x', 'y', '', '', '', ''],
      ['r3', '', 'x', 'y', '', '', '', ''],
      ['r4', 'AM0002', '概要二', '正文二', '今天', '城堡', '', ''],
    ];
    const parsed = readLocalRecallRows(rows);
    expect(parsed.error).toBe('');
    expect(parsed.rows).toHaveLength(2);
    expect(parsed.rows[1]).toMatchObject({
      indexCode: 'AM0002', summary: '概要二', chronicleText: '正文二',
      timeSpan: '今天', location: '城堡', rowOrder: 3,
    });
    expect(readLocalRecallRows([['foo', 'bar']]).error).toBe('纪要表缺少编码索引列。');
  });

  it('reads candidates and entities from a table database', () => {
    const sheet = {
      uid: 'u1',
      name: '纪要表',
      content: [
        ['编码索引', '概要', '纪要'],
        ['AM0001', '事件一', '正文一'],
      ],
      sourceData: { note: '', initNode: '', deleteNode: '', updateNode: '', insertNode: '' },
      updateConfig: {},
      exportConfig: {},
      orderNo: 0,
    };
    const entitySheet = {
      uid: 'u2',
      name: '人物表',
      content: [
        ['姓名', '别名'],
        ['张三', '三哥、小张'],
      ],
      sourceData: { note: '', initNode: '', deleteNode: '', updateNode: '', insertNode: '' },
      updateConfig: {},
      exportConfig: {},
      orderNo: 1,
    };
    const db = { sheet_chronicle: sheet, sheet_people: entitySheet };
    const rows = readRecallCandidatesFromDatabase(db);
    expect(rows.error).toBe('');
    expect(rows.rows[0].indexCode).toBe('AM0001');
    expect(rows.entities).toEqual([['张三', '三哥', '小张']]);
    expect(collectLocalRecallEntities({ sheet_x: { content: [['姓名'], ['李四']] } })).toEqual([['李四']]);
  });

  it('ranks local memories by keywords, exact code hits and similarity', async () => {
    const rows = [
      makeCandidate('AM0001', 0, { summary: '勇者拔出巨龙的宝剑', chronicleText: '巨龙宝剑闪耀' }),
      makeCandidate('AM0002', 1, { summary: '厨房里的茶壶碎了', chronicleText: '茶壶掉落' }),
    ];
    const keywordRank = await rankLocalRecallCandidates(rows, '巨龙宝剑', [], [], { fixedCount: 0, limit: 1, signal: null });
    expect(keywordRank.selected.map((row) => row.indexCode)).toEqual(['AM0001']);
    expect(keywordRank.scored[0].reasons?.length).toBeGreaterThan(0);

    const codeRank = await rankLocalRecallCandidates(rows, '参考 am0002 这条', [], [], { fixedCount: 0, limit: 1, signal: null });
    expect(codeRank.selected.map((row) => row.indexCode)).toEqual(['AM0002']);
    expect(codeRank.scored[0].score).toBeGreaterThanOrEqual(100);

    // Near-duplicate rows are deduped at 80% similarity.
    const duplicate = makeCandidate('AM0003', 2, { summary: '勇者拔出巨龙的宝剑', chronicleText: '巨龙宝剑闪耀' });
    const deduped = await rankLocalRecallCandidates([...rows, duplicate], '巨龙宝剑', [], [], { fixedCount: 0, limit: 2, signal: null });
    expect(deduped.selected).toHaveLength(1);
    expect(['AM0001', 'AM0003']).toContain(deduped.selected[0].indexCode);
  });

  it('trims selected rows to a token budget and supports optional rerank scoring', async () => {
    const r1 = makeCandidate('AM0001', 0, { summary: 'f'.repeat(20) });
    const r2 = makeCandidate('AM0002', 1, { summary: 'a'.repeat(20) });
    const r3 = makeCandidate('AM0003', 2, { summary: 'b'.repeat(20) });
    const budget = estimateCandidateTokens(r1) + estimateCandidateTokens(r3);
    const selected = selectRecallWithinTokenBudget(
      [r1],
      [{ row: r2, score: 1 }, { row: r3, score: 5 }],
      2,
      budget,
    );
    expect(selected.map((row) => row.indexCode)).toEqual(['AM0001', 'AM0003']);

    const rows = [
      makeCandidate('AM0001', 0, { summary: '宝剑之一', chronicleText: '宝剑' }),
      makeCandidate('AM0002', 1, { summary: '宝剑之二', chronicleText: '宝剑' }),
    ];
    const result = await runDecisionRecall(
      {
        userInput: '宝剑',
        candidates: rows,
        settings: {
          enabled: true, engine: 'local', mode: 'plot_task', replacePlotRecallTasks: true,
          localFixedCount: 0, recallCount: 1,
        },
      },
      {
        rerank: async () => new Map([['AM0001', 1], ['AM0002', 99]]),
      },
    );
    expect(result.status).toBe('ok');
    if (result.status === 'ok') {
      expect(result.selected.map((row) => row.indexCode)).toEqual(['AM0002']);
      expect(result.scored[0].reasons).toContain('向量重排');
    }
  });

  it('collects crossfire index codes from markdown tables', () => {
    const rows = [makeCandidate('AM0001', 0), makeCandidate('AM0002', 1), makeCandidate('AM0003', 2)];
    const content = '| 摘要 | AM0002 |\n| 摘要 | AM0001, AM0003 |';
    expect(collectIndexedCodes(content, rows)).toEqual(new Set(['AM0001', 'AM0002', 'AM0003']));
    expect(collectIndexedCodes('no table', rows)).toBeNull();
  });
});

// ─── Decision recall model engine ───────────────────────────────────────────

describe('decision recall model engine', () => {
  const baseModelSettings = (overrides: Record<string, unknown> = {}) => ({
    enabled: true,
    engine: 'model' as const,
    mode: 'standalone' as const,
    provider: 'custom' as const,
    customUrl: 'https://example.com/decide',
    customModel: 'judge-model',
    customApiKey: 'sk-secret',
    contextAiFloors: 0,
    judgeRuns: 1,
    batchSize: 20,
    concurrency: 2,
    maxRetries: 0,
    recallCount: 1,
    scoringContent: 'full' as const,
    ...overrides,
  });

  const eightRows = (): DecisionRecallCandidate[] =>
    Array.from({ length: 8 }, (_, index) =>
      makeCandidate(`AM000${index + 1}`, index, { summary: `概要${index + 1}`, chronicleText: `正文${index + 1}` }));

  it('resolves provider endpoints and validates custom URLs', () => {
    const custom = resolveDecisionRecallEndpoint(
      normalizeDecisionRecallSettings({ provider: 'custom', customUrl: 'https://example.com/x', customModel: 'm' }),
    );
    expect(custom.missing).toBe('');
    const invalid = resolveDecisionRecallEndpoint(
      normalizeDecisionRecallSettings({ provider: 'custom', customUrl: 'ftp://user:pass@example.com', customModel: 'm' }),
    );
    expect(invalid.missing).toBe('接口地址');
    expect(invalid.endpointError).toBeTruthy();
    const openrouter = resolveDecisionRecallEndpoint(normalizeDecisionRecallSettings({ provider: 'openrouter' }));
    expect(openrouter.missing).toBe('Key');
    expect(openrouter.url).toBe('https://openrouter.ai/api/alpha/decisions');
  });

  it('builds the batch protocol body and interprets probability/choice answers', () => {
    const rows = [makeCandidate('AM0001', 0, { summary: 'S', timeSpan: 'T', location: 'L', chronicleText: 'C' })];
    const state = buildDecisionRecallState({ aiFloors: ['AI1'], userInput: 'U', worldbook: 'WB' });
    expect(state).toContain('WB');
    expect(state).toContain('AI1');
    expect(state).toContain('U');
    const body = buildDecisionRecallBatchBody('m', state, rows, 'full');
    expect(body.model).toBe('m');
    expect(body.questions.r1.type).toBe('choice');
    expect(body.questions.r1.instructions).toContain('纪要正文：C');
    expect(Object.keys(body.questions.r1.criteria)).toHaveLength(5);

    const scores = interpretDecisionRecallBatchResponse({
      answers: {
        r1: { choice: '一般相关', probabilities: { 无关: 0.2, 一般相关: 0.6, 强相关: 0.2 } },
      },
    }, rows);
    expect(scores.get('AM0001')).toBeCloseTo(1 * 0.2 + 3 * 0.6 + 5 * 0.2, 5);
    expect(interpretDecisionRecallBatchResponse({ answers: { r1: { choice: '强相关' } } }, rows).get('AM0001')).toBe(5);
    expect(interpretDecisionRecallBatchResponse({ answers: { r1: { choice: 'unknown' } } }, rows).size).toBe(0);
  });

  it('skips scoring when candidate pool fits recallCount and handles missing key', async () => {
    const small = eightRows().slice(0, 3);
    const fetchSpy = vi.fn();
    const noScoring = await runDecisionRecall(
      { userInput: 'u', candidates: small, settings: baseModelSettings() },
      { fetch: fetchSpy as unknown as typeof fetch },
    );
    expect(noScoring.status).toBe('ok');
    if (noScoring.status === 'ok') {
      expect(noScoring.selected).toHaveLength(3);
      expect(noScoring.batchCount).toBe(0);
      expect(noScoring.candidateSource).toBe('all_rows');
    }
    expect(fetchSpy).not.toHaveBeenCalled();

    const missing = await runDecisionRecall(
      {
        userInput: 'u',
        candidates: eightRows(),
        settings: baseModelSettings({ provider: 'openrouter', openrouterApiKey: '', recallCount: 2 }),
      },
      { fetch: fetchSpy as unknown as typeof fetch },
    );
    expect(missing.status).toBe('ok');
    if (missing.status === 'ok') {
      expect(missing.missingKey).toBe(true);
      expect(missing.missingField).toBe('Key');
      expect(missing.selected.map((row) => row.indexCode)).toEqual(['AM0004', 'AM0005', 'AM0006', 'AM0007', 'AM0008']);
      expect(missing.unscoredCount).toBe(3);
      expect(describeDecisionRecallWarning(missing)).toContain('本次只带上最新 5 条纪要');
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('scores batches with judgeRuns averaging and worldbook context', async () => {
    const responses = [
      { answers: { r1: { choice: '强相关' }, r2: { choice: '一般相关' }, r3: { choice: '无关' } } },
      { answers: { r1: { choice: '弱相关' }, r2: { choice: '一般相关' }, r3: { choice: '强相关' } } },
    ];
    let callCount = 0;
    const bodies: Array<Record<string, unknown>> = [];
    const fakeFetch = vi.fn(async (_url: unknown, init?: { body?: string }) => {
      bodies.push(JSON.parse(String(init?.body ?? '{}')));
      const payload = responses[Math.min(callCount, responses.length - 1)];
      callCount += 1;
      return { ok: true, status: 200, json: async () => payload, text: async () => JSON.stringify(payload) };
    });
    const result = await runDecisionRecall(
      {
        userInput: '当前问题',
        candidates: eightRows(),
        aiFloors: ['上一楼'],
        settings: baseModelSettings({ judgeRuns: 2, agentX: undefined } as Record<string, unknown>),
      },
      {
        fetch: fakeFetch as unknown as typeof fetch,
        sources: { loadWorldbookContent: async () => '世界书正文' },
      },
    );
    expect(result.status).toBe('ok');
    if (result.status === 'ok') {
      expect(result.batchCount).toBe(1);
      expect(result.judgeRuns).toBe(2);
      expect(result.failedRunCount).toBe(0);
      expect(result.failedBatchCount).toBe(0);
      expect(result.worldbookChars).toBe(5);
      const scores = new Map(result.scored.map((entry) => [entry.row.indexCode, entry.score]));
      expect(scores.get('AM0001')).toBeCloseTo(3.5, 5);
      expect(scores.get('AM0002')).toBeCloseTo(3, 5);
      expect(scores.get('AM0003')).toBeCloseTo(3, 5);
      // Highest score AM0001 + five fixed rows, ordered by rowOrder.
      expect(result.selected.map((row) => row.indexCode))
        .toEqual(['AM0001', 'AM0004', 'AM0005', 'AM0006', 'AM0007', 'AM0008']);
    }
    expect(fakeFetch).toHaveBeenCalledTimes(2);
    expect(bodies[0].model).toBe('judge-model');
    expect(String(bodies[0].state)).toContain('世界书正文');
    expect(String(bodies[0].state)).toContain('上一楼');
  });

  it('stops remaining groups on fatal auth errors and sanitizes the API key', async () => {
    const fakeFetch = vi.fn(async () => ({
      ok: false,
      status: 401,
      json: async () => ({}),
      text: async () => JSON.stringify({ error: { message: 'bad key sk-secret' } }),
    }));
    const result = await runDecisionRecall(
      {
        userInput: 'u',
        candidates: eightRows(),
        settings: baseModelSettings({ batchSize: 1, concurrency: 1, maxRetries: 2, recallCount: 1 }),
      },
      { fetch: fakeFetch as unknown as typeof fetch },
    );
    expect(result.status).toBe('ok');
    if (result.status === 'ok') {
      expect(result.failedBatchCount).toBe(3);
      expect(result.failedRunCount).toBe(3);
      expect(result.selected.map((row) => row.indexCode)).toEqual(['AM0004', 'AM0005', 'AM0006', 'AM0007', 'AM0008']);
      expect(result.errors.join(' ')).not.toContain('sk-secret');
      expect(describeDecisionRecallWarning(result)).toContain('全部 3 组打分都失败了');
    }
    expect(fakeFetch).toHaveBeenCalledTimes(1);
  });

  it('filters candidate pool through crossfire index content', async () => {
    const fetchSpy = vi.fn();
    const rows = eightRows();
    const result = await runDecisionRecall(
      {
        userInput: 'u',
        candidates: rows,
        settings: baseModelSettings({ recallCount: 2 }),
        crossfireIndexContent: '| 摘要 | AM0002 |',
      },
      { fetch: fetchSpy as unknown as typeof fetch },
    );
    // Pool shrinks to 1 row (<= recallCount 2), so no scoring is needed.
    expect(result.status).toBe('ok');
    if (result.status === 'ok') {
      expect(result.candidateSource).toBe('crossfire_index');
      expect(result.candidateCount).toBe(1);
      expect(result.selected.map((row) => row.indexCode))
        .toEqual(['AM0002', 'AM0004', 'AM0005', 'AM0006', 'AM0007', 'AM0008']);
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('returns aborted when the signal is already aborted and builds plot task outputs', async () => {
    const controller = new AbortController();
    controller.abort();
    expect((await runDecisionRecall({ userInput: 'u', candidates: eightRows(), signal: controller.signal })).status).toBe('aborted');

    const outcome = await runDecisionRecallForPlotTask(
      { extractTags: 'recall', allowEmptyTags: false },
      { userInput: 'u', candidates: [], settings: baseModelSettings({ engine: 'local' }) },
    );
    expect(outcome.kind).toBe('done');
    expect(outcome.rawResponse).toBe('');
    expect(outcome.result?.status).toBe('skipped');
  });
});

// ─── Flight mode ────────────────────────────────────────────────────────────

describe('flight mode', () => {
  it('checks enable preconditions against the 15 visible-row cap', () => {
    const rows = (count: number) => Array.from({ length: count }, (_, index) => [String(index + 1), `row ${index + 1}`]);
    const sheetWith = (count: number) => ({ content: [['id', 'text'], ...rows(count)] });
    expect(evaluateFlightModeEnable(sheetWith(15)).canEnable).toBe(true);
    expect(evaluateFlightModeEnable(sheetWith(16))).toMatchObject({
      canEnable: false,
      visibleChronicleRowCount: 16,
      reason: 'too_many_visible_chronicle_rows',
    });
    expect(evaluateFlightModeEnable(sheetWith(16), ['1']).canEnable).toBe(true);
    expect(evaluateFlightModeEnable(null).reason).toBe('chronicle_not_found');
  });

  it('projects hidden rows read-only and computes hidden ids after a big-summary insert', () => {
    const data = {
      sheet_chron: {
        uid: 'u', name: '纪要表', orderNo: 0,
        content: [['id', 'text'], ['r1', 'one'], ['r2', 'two'], ['r3', 'three']],
        sourceData: { note: '', initNode: '', deleteNode: '', updateNode: '', insertNode: '' },
        updateConfig: {}, exportConfig: {},
      },
    };
    const projected = projectFlightModeHiddenChronicleRows(data as never, {
      enabled: true, enabledAt: 1, hiddenRowIds: ['r2'], bigSummarySheetKey: 'sheet_big',
    });
    expect((projected as typeof data).sheet_chron.content.map((row) => row[0])).toEqual(['id', 'r1', 'r3']);
    // Original data is untouched.
    expect(data.sheet_chron.content).toHaveLength(4);

    expect(computeHiddenRowIdsAfterBigSummaryInsert(['r1'], ['r2', 'r3'], ['r1', 'r2', 'r3', 'r4']))
      .toEqual(['r1', 'r2', 'r3']);
  });

  it('persists state per isolation key, enforces key/template guards and bypasses heavy work', () => {
    const chat = chatFixture();
    const controller = createFlightModeController({ getChat: () => chat, now: () => 1234 });
    expect(controller.isActive('iso')).toBe(false);
    expect(controller.shouldBypass('plot', 'iso')).toBe(false);

    expect(controller.enable('iso', { bigSummarySheetKey: FLIGHT_MODE_BIG_SUMMARY_SHEET_KEY, chat }).reason)
      .toBe('big_summary_sheet_key_unresolved');

    const enabled = controller.enable('iso', {
      bigSummarySheetKey: 'sheet_real_big',
      archive: { enabledTemplateStr: 'tpl-v1', templateScopeWasAbsent: false },
      chat,
    });
    expect(enabled.ok).toBe(true);
    expect(controller.isActive('iso')).toBe(true);
    expect(controller.shouldBypass('vector', 'iso')).toBe(true);
    expect(controller.shouldBypass('plot', 'iso')).toBe(true);
    expect(controller.getBypassSnapshot('iso').bypassBackground).toBe(true);
    expect(controller.enable('iso', { bigSummarySheetKey: 'sheet_other', chat }).reason).toBe('already_enabled');

    const stored = readFlightModeState(chat, 'iso');
    expect(stored?.enabled).toBe(true);
    expect(stored?.bigSummarySheetKey).toBe('sheet_real_big');
    expect(stored?.enabledAt).toBe(1234);

    const changed = controller.disable('iso', { currentTemplateStr: 'tpl-v2', chat });
    expect(changed).toMatchObject({ ok: false, reason: 'template_scope_changed' });
    expect(controller.isActive('iso')).toBe(true);

    const disabled = controller.disable('iso', { currentTemplateStr: 'tpl-v2', confirmScopeChange: true, chat });
    expect(disabled.ok).toBe(true);
    expect(controller.isActive('iso')).toBe(false);
    expect(controller.shouldBypass('ai', 'iso')).toBe(false);
    expect(controller.disable('iso', { chat }).reason).toBe('already_disabled');

    const events: boolean[] = [];
    controller.subscribe((event) => events.push(event.active));
    writeFlightModeState(chat, 'other', {
      enabled: true, enabledAt: 1, hiddenRowIds: [], bigSummarySheetKey: 'sheet_other_big',
    });
    expect(controller.isActive('other')).toBe(true);
    expect(events).toEqual([]);
  });
});

// ─── Auto loop ──────────────────────────────────────────────────────────────

describe('auto loop controller', () => {
  it('validates loop tags as substrings', () => {
    expect(validateLoopTags('abc', '')).toBe(true);
    expect(validateLoopTags('abc', '  ')).toBe(true);
    expect(validateLoopTags('hello <loop> world', '<loop>')).toBe(true);
    expect(validateLoopTags('hello world', '<loop>')).toBe(false);
    expect(validateLoopTags('<a> <b>', '<a>，<b>')).toBe(true);
    expect(validateLoopTags('', 'x')).toBe(false);
    expect(findMissingLoopTags('<a>', '<a>,<b>')).toEqual(['<b>']);
  });

  it('stops at max iterations and reports status events', async () => {
    const statuses: string[] = [];
    const runner = vi.fn(() => ({ continueLoop: true }));
    const controller = createAutoLoopController({ runIteration: runner, maxIterations: 3 });
    controller.subscribe((event) => statuses.push(event.type));
    await controller.start();
    expect(runner).toHaveBeenCalledTimes(3);
    const state = controller.getState();
    expect(state.currentIteration).toBe(3);
    expect(state.active).toBe(false);
    expect(state.stopReason).toBe('stage_limit_reached');
    expect(statuses).toContain('started');
    expect(statuses).toContain('iteration_completed');
    expect(statuses.filter((type) => type === 'stopped')).toHaveLength(1);
  });

  it('stops on completion outcome, on error by default, and retries when stopOnError is false', async () => {
    const completed = createAutoLoopController({
      runIteration: () => ({ status: 'completed' }),
      maxIterations: 5,
    });
    await completed.start();
    expect(completed.getState().currentIteration).toBe(1);
    expect(completed.getState().stopReason).toBe('completed');

    const failing = createAutoLoopController({
      runIteration: () => { throw new Error('boom'); },
      maxIterations: 5,
    });
    await failing.start();
    expect(failing.getState().stopReason).toBe('error');
    expect(failing.getState().lastError).toContain('boom');

    let calls = 0;
    const retrying = createAutoLoopController({
      runIteration: () => {
        calls += 1;
        if (calls === 1) throw new Error('transient');
        return { continueLoop: true };
      },
      maxIterations: 2,
      stopOnError: false,
      retryLimit: 1,
      retryDelayMs: 0,
    });
    await retrying.start();
    const retryState = retrying.getState();
    expect(retryState.retryCount).toBe(1);
    expect(retryState.currentIteration).toBe(2);
    expect(retryState.stopReason).toBe('stage_limit_reached');

    const exhausted = createAutoLoopController({
      runIteration: () => { throw new Error('always'); },
      maxIterations: 3,
      stopOnError: false,
      retryLimit: 2,
      retryDelayMs: 0,
    });
    await exhausted.start();
    expect(exhausted.getState().retryCount).toBe(2);
    expect(exhausted.getState().stopReason).toBe('retry_exhausted');
  });

  it('pauses, guards epochs against late results, and resumes', async () => {
    let resolveFirst: ((value: { awaitGenerationEnd: boolean }) => void) | null = null;
    let calls = 0;
    const statuses: string[] = [];
    const controller = createAutoLoopController({
      runIteration: () => {
        calls += 1;
        if (calls === 1) {
          return new Promise<{ awaitGenerationEnd: boolean }>((resolve) => { resolveFirst = resolve; });
        }
        return { status: 'completed' };
      },
      maxIterations: 3,
    });
    controller.subscribe((event) => statuses.push(event.type));
    const startPromise = controller.start();
    expect(calls).toBe(1);
    controller.pause();
    expect(controller.getState().active).toBe(false);
    expect(controller.getState().stopReason).toBe('manual');
    expect(controller.getState().currentIteration).toBe(0);
    resolveFirst!({ awaitGenerationEnd: true });
    await startPromise;
    // Late result from the aborted epoch must not emit iteration_completed or resume.
    expect(statuses).not.toContain('iteration_completed');
    expect(controller.getState().currentIteration).toBe(0);
    expect(controller.getPhase()).toBe('paused');

    await controller.resume();
    expect(calls).toBe(2);
    expect(controller.getState().currentIteration).toBe(1);
    expect(controller.getState().stopReason).toBe('completed');
  });

  it('resumes from generation-end hook only for matching identity/epoch and valid loop tags', async () => {
    let calls = 0;
    const controller = createAutoLoopController({
      runIteration: () => {
        calls += 1;
        return calls === 1 ? { awaitGenerationEnd: true } : { status: 'completed' };
      },
      maxIterations: 3,
      loopTags: '<loop>',
    });
    await controller.start({ chatIdentity: 'chatA', taskId: 'task1' });
    expect(controller.getPhase()).toBe('awaiting_generation');
    expect(controller.getState().active).toBe(true);

    expect(await controller.handleGenerationEnd({ chatIdentity: 'chatB', content: 'ok<loop>' })).toBe(false);
    expect(await controller.handleGenerationEnd({ epoch: controller.getEpoch() + 1, content: 'ok<loop>' })).toBe(false);
    expect(await controller.handleGenerationEnd({ chatIdentity: 'chatA', taskId: 'task1', content: 'ok<loop>' })).toBe(true);
    expect(calls).toBe(2);
    expect(controller.getState().currentIteration).toBe(2);
    expect(controller.getState().stopReason).toBe('completed');

    const invalidTags = createAutoLoopController({
      runIteration: () => ({ awaitGenerationEnd: true }),
      maxIterations: 2,
      loopTags: '<loop>,<end>',
    });
    await invalidTags.start();
    expect(await invalidTags.handleGenerationEnd({ content: '<loop>' })).toBe(true);
    expect(invalidTags.getState().stopReason).toBe('error');
    expect(invalidTags.getState().lastError).toContain('循环标签缺失');
  });

  it('stops when the total duration deadline is reached', async () => {
    let now = 0;
    const controller = createAutoLoopController({
      runIteration: () => {
        now = 10;
        return { continueLoop: true };
      },
      maxIterations: 10,
      totalDurationMs: 5,
      now: () => now,
    });
    await controller.start();
    expect(controller.getState().currentIteration).toBe(1);
    expect(controller.getState().stopReason).toBe('duration_reached');
  });
});

// ─── Generate interceptor ───────────────────────────────────────────────────

describe('generate interceptor', () => {
  function plotDeps(overrides: Record<string, unknown> = {}) {
    const task = makeTask({
      id: 't1',
      promptGroup: [{ role: 'user', content: '输入:$8', deletable: false }],
      extractTags: 'recall',
      maxRetries: 1,
    });
    const preset = makePreset({
      name: '拦截预设',
      plotTasks: [task],
      finalSystemDirective: 'DIR {{recall}}',
    });
    const settings = makeSettings({
      promptPresets: [preset],
      lastUsedPresetName: '拦截预设',
      plotTasks: [task],
      finalSystemDirective: preset.finalSystemDirective ?? '',
    });
    const abort = vi.fn();
    const ai = makeAi(() => '<recall>AM0009</recall>');
    return {
      abort,
      ai,
      task,
      preset,
      settings,
      deps: {
        getPlotSettings: () => settings,
        ai,
        abort,
        onWarning: vi.fn(),
        ...overrides,
      },
    };
  }

  it('runs plot tasks and mutates prompt / message / chat payloads safely', async () => {
    const fixture = plotDeps();

    const promptPayload = { prompt: '原始输入' };
    const promptOutcome = await createGenerateInterceptor(fixture.deps)(promptPayload, { userInput: '原始输入' });
    expect(promptOutcome.applied).toBe(true);
    expect(promptOutcome.finalMessage).toBe('DIR <recall>AM0009</recall>');
    expect(promptPayload.prompt).toBe('DIR <recall>AM0009</recall>');

    const messagePayload = { messages: [{ role: 'user', content: '原始输入' }] };
    const messageOutcome = await createGenerateInterceptor(fixture.deps)(messagePayload);
    expect(messageOutcome.applied).toBe(true);
    expect(messagePayload.messages[0].content).toBe('DIR <recall>AM0009</recall>');

    const chatPayload = { chat: [{ is_user: true, mes: '原始输入' }] };
    const chatOutcome = await createGenerateInterceptor(fixture.deps)(chatPayload);
    expect(chatOutcome.applied).toBe(true);
    expect(chatPayload.chat[0].mes).toBe('DIR <recall>AM0009</recall>');
  });

  it('skips heavy work in flight mode and on dry_run/quiet/skip flags', async () => {
    const fixture = plotDeps({ isFlightModeActive: () => true });
    const payload = { prompt: 'keep' };
    const outcome = await createGenerateInterceptor(fixture.deps)(payload, { userInput: 'keep' });
    expect(outcome).toMatchObject({ applied: false, skipped: true, reason: 'flight_mode' });
    expect(payload.prompt).toBe('keep');
    expect(fixture.ai.calls).toHaveLength(0);

    const normal = plotDeps();
    expect(await createGenerateInterceptor(normal.deps)({ prompt: 'x', dryRun: true }).then((r) => r.reason)).toBe('dry_run');
    expect(await createGenerateInterceptor(normal.deps)({ prompt: 'x', type: 'quiet' }).then((r) => r.reason)).toBe('quiet');
    expect(await createGenerateInterceptor(normal.deps)({ prompt: 'x', skipPlot: true }).then((r) => r.reason)).toBe('disabled');
    expect(normal.ai.calls).toHaveLength(0);
  });

  it('injects standalone decision recall via directive', async () => {
    const candidates = [makeCandidate('AM0001', 0, { summary: '巨龙宝剑', chronicleText: '巨龙' })];
    const abort = vi.fn();
    const interceptor = createGenerateInterceptor({
      getDecisionRecallSettings: () => ({
        enabled: true,
        engine: 'local',
        mode: 'standalone',
        localFixedCount: 5,
        recallCount: 5,
        directive: '输入:$8\n编码:{{recall}}',
      }),
      getDecisionRecallCandidates: () => candidates,
      abort,
    });
    const payload = { prompt: '你好' };
    const outcome = await interceptor(payload, { userInput: '你好' });
    expect(outcome.applied).toBe(true);
    expect(outcome.reason).toBe('decision_recall');
    expect(outcome.finalMessage).toBe('输入:你好\n编码:<recall>\nAM0001\n</recall>');
    expect(payload.prompt).toBe(outcome.finalMessage);
    expect(abort).not.toHaveBeenCalled();
  });

  it('stops sending on API exhaustion, tolerates no_tasks, and handles abort/scope changes', async () => {
    const fixture = plotDeps();
    const failingAi: AiCompletionPort = { complete: () => { throw new Error('network down'); } };
    const failing = createGenerateInterceptor({ ...fixture.deps, ai: failingAi });
    const payload = { prompt: '原始' };
    const blocked = await failing(payload, { userInput: '原始' });
    expect(blocked.blocked).toBe(true);
    expect(blocked.stopSend).toBe(true);
    expect(blocked.apiRetriesExhausted).toBe(true);
    expect(payload.prompt).toBe('原始');
    expect(fixture.abort).toHaveBeenCalledWith(true);

    const emptyPreset = makePreset({ name: '空预设', plotTasks: [], finalSystemDirective: '' });
    const emptySettings = makeSettings({ promptPresets: [emptyPreset], lastUsedPresetName: '空预设', plotTasks: [] });
    const noTasks = await createGenerateInterceptor({
      getPlotSettings: () => emptySettings,
      ai: fixture.ai,
      abort: vi.fn(),
    })({ prompt: '继续' }, { userInput: '继续' });
    expect(noTasks.skipped).toBe(true);
    expect(noTasks.reason).toBe('no_tasks');
    expect(noTasks.stopSend).toBeUndefined();

    const controller = new AbortController();
    controller.abort();
    const aborted = await createGenerateInterceptor(plotDeps().deps)({ prompt: '保留' }, { userInput: '保留', signal: controller.signal });
    expect(aborted).toMatchObject({ aborted: true, stopSend: true, restoreText: '保留' });

    const scoped = await createGenerateInterceptor(fixture.deps)({ prompt: '原' }, { userInput: '原', isCurrent: () => false });
    expect(scoped).toMatchObject({ skipped: true, reason: 'scope_changed' });
  });

  it('installs globalThis.unbirthDBPrepareCompletion and delegates the 4-arg host hook', async () => {
    const fixture = plotDeps();
    const prepareSpy = vi.fn();
    const interceptor = createGenerateInterceptor({
      ...fixture.deps,
      prepareCompletion: prepareSpy,
    });
    const uninstall = interceptor.install();
    const hostHook = (globalThis as Record<string, unknown>).unbirthDBPrepareCompletion as
      ((chat: unknown, budget: number, abort: (immediate: boolean) => void, type: string) => Promise<void>);
    expect(typeof hostHook).toBe('function');
    expect(interceptor.installed).toBe(true);

    const chat = [{ is_user: true, mes: '原始输入' }];
    const hostAbort = vi.fn();
    await hostHook(chat, 4096, hostAbort, 'normal');
    expect(chat[0].mes).toBe('DIR <recall>AM0009</recall>');
    expect(prepareSpy).toHaveBeenCalledWith(chat, 4096, hostAbort, 'normal');
    expect(hostAbort).not.toHaveBeenCalled();

    uninstall();
    expect(interceptor.installed).toBe(false);
    expect((globalThis as Record<string, unknown>).unbirthDBPrepareCompletion).toBeUndefined();
  });
});
