import { describe, expect, it, vi } from 'vitest';
import type { Clock } from '../../../src/core/contracts';
import type {
  AiCompletionRequest,
  AiCompletionResult,
  IAiGateway,
  ISettingsDomain,
  MutableSettingsDraft,
  ProfileSettingsState,
  SettingsSnapshot,
  SettingsWriteResult,
} from '../../../src/domain/contracts';
import type {
  ChronicleRecallSettings,
  IRecallDomain,
  PlotPresetConfig,
} from '../../../src/domain/m4-contracts';
import {
  BUILTIN_TIME_RECALL_PRESET_ID,
  PlotDomainService,
} from '../../../src/domain/plot';
import {
  DEFAULT_TIME_RECALL_PROMPT_GROUP,
  LEGACY_TIME_RECALL_TAIL_CONTENT,
  USER_PREFILL_CONTENT,
  createBuiltinTimeRecallPreset,
  normalizePlotPreset,
  upgradeTimeRecallPrefill,
  upgradeTimeRecallPromptGroup,
} from '../../../src/domain/plot/plot-presets';

/** Pristine built-in group with the tail flipped back to the legacy assistant form. */
function pristineLegacyGroup(): Array<Record<string, unknown>> {
  const group = DEFAULT_TIME_RECALL_PROMPT_GROUP.map(seg => ({ ...seg }) as Record<string, unknown>);
  group[group.length - 1] = { role: 'assistant', content: LEGACY_TIME_RECALL_TAIL_CONTENT };
  return group;
}

function createFakeClock(initial = 1_000): Clock & { advance(ms: number): void } {
  let now = initial;
  return {
    now: () => now,
    advance(ms: number) {
      now += ms;
    },
  };
}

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
        durationMs: 10,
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

function createInMemorySettings(): ISettingsDomain {
  const draft: MutableSettingsDraft = {
    globalMeta: {
      version: 1,
      activeIsolationCode: 'default',
      isolationCodeList: ['default'],
      summaryVectorIndexModeGlobal: false,
      plotEnabledGlobal: true,
      vectorMemoryConfigGlobal: null,
    },
    profiles: {
      default: {
        version: 1,
        apiPresets: [],
        activeApiPresetId: '',
        featurePresetIds: {},
        autoFill: {
          enabled: false,
          updateFrequency: 1,
          floorThreshold: 0,
          tokenThreshold: 0,
          minResponseLength: 0,
          skipFloors: 0,
          batchSize: 1,
        },
        activeTemplatePresetName: '',
        tableUpdateLocks: {},
        specialIndexLocks: {},
        sections: {},
      },
    },
    customTemplates: {},
    templatePresets: {},
  };

  const buildSnapshot = (): SettingsSnapshot => {
    const profile = draft.profiles.default as ProfileSettingsState;
    return {
      version: 1,
      globalMeta: draft.globalMeta,
      activeIsolationCode: draft.globalMeta.activeIsolationCode,
      profile,
      profiles: draft.profiles as Record<string, ProfileSettingsState>,
      customTemplates: draft.customTemplates,
      templatePresets: draft.templatePresets,
      apiPresetRevision: 0,
      migratedFromLegacy: false,
    };
  };

  return {
    load: async () => buildSnapshot(),
    getSnapshot: buildSnapshot,
    getActiveProfile: () => buildSnapshot().profile,
    getActiveIsolationCode: () => draft.globalMeta.activeIsolationCode,
    async withWrite(mutator): Promise<SettingsWriteResult> {
      mutator(draft);
      return { ok: true, persisted: true, snapshot: buildSnapshot() };
    },
    resolveApiPreset: () => null,
    listApiPresets: () => [],
    upsertApiPreset: async () => ({ ok: true, persisted: true, snapshot: buildSnapshot() }),
    deleteApiPreset: async () => ({ ok: true, persisted: true, snapshot: buildSnapshot() }),
    switchIsolationCode: async () => ({ ok: true, persisted: true, snapshot: buildSnapshot() }),
    listTemplatePresets: () => [],
    upsertTemplatePreset: async () => ({ ok: true, persisted: true, snapshot: buildSnapshot() }),
    deleteTemplatePreset: async () => ({ ok: true, persisted: true, snapshot: buildSnapshot() }),
    getActiveTemplateJson: () => '{}',
    subscribe: () => () => {},
    dispose: () => {},
  };
}

function createMockRecallDomain(config: {
  standalone?: boolean;
  replacing?: boolean;
  rawResponse?: string;
  formattedBlock?: string;
}): IRecallDomain {
  const settings: ChronicleRecallSettings = {
    enabled: true,
    engine: 'local',
    mode: config.standalone ? 'standalone' : 'plot_replace',
    replacePlotRecallTasks: Boolean(config.replacing),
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
    isStandaloneActive: () => Boolean(config.standalone),
    isReplacingPlotTasks: () => Boolean(config.replacing),
    shouldPauseVectorAutoRecall: () => false,
    canReplacePlotTask: (task) => Boolean(config.replacing && task?.extractTags === 'recall'),
    runRecall: vi.fn(),
    runForPlotTask: vi.fn(async () => ({
      kind: 'done' as const,
      rawResponse: config.rawResponse ?? '<recall>now =\nAM0007 | 25m</recall>',
      result: {
        status: 'ok' as const,
        engine: 'local' as const,
        selected: [],
        codes: ['AM0007'],
        formattedBlock: config.formattedBlock ?? 'now =\nAM0007 | 25m',
        durationMs: 4,
      },
    })),
    dispose: vi.fn(),
  };
}

describe('PlotDomainService', () => {
  it('returns paused_by_recall immediately when standalone recall is active', async () => {
    const gateway = createMockAiGateway(() => '<plot>Should not run</plot>');
    const recallDomain = createMockRecallDomain({ standalone: true });
    const service = new PlotDomainService({ aiGateway: gateway, recallDomain });

    const result = await service.runPlotProgression({ userInput: 'Knock on the gate' });

    expect(result.status).toBe('paused_by_recall');
    expect(result.taskResults).toHaveLength(0);
    expect(result.finalInjectionText).toBe('');
    expect(gateway.calls).toHaveLength(0);
  });

  it('enforces rate limit cooldown and supports bypassRateLimit', async () => {
    const clock = createFakeClock(10_000);
    const gateway = createMockAiGateway(() => '<recall>AM0001 | 5m</recall><plot>Advance scene</plot>');
    const service = new PlotDomainService({ aiGateway: gateway, clock });

    const preset: PlotPresetConfig = {
      id: 'rate_test',
      name: 'Rate Test',
      rateLimitMs: 5_000,
      tasks: [
        { id: 't1', name: 'Plot', enabled: true, stage: 1, order: 0, prompt: '{{userInput}}', extractTags: 'plot' },
      ],
    };

    const first = await service.runPlotProgression({ userInput: 'Turn 1', presetOverride: preset });
    expect(first.status).toBe('ok');

    clock.advance(2_000);
    const blocked = await service.runPlotProgression({ userInput: 'Turn 2', presetOverride: preset });
    expect(blocked.status).toBe('rate_limited');
    expect(blocked.error).toContain('3000ms');

    const bypassed = await service.runPlotProgression({
      userInput: 'Turn 2 forced',
      presetOverride: preset,
      bypassRateLimit: true,
    });
    expect(bypassed.status).toBe('ok');

    clock.advance(5_000);
    const allowedAgain = await service.runPlotProgression({ userInput: 'Turn 3', presetOverride: preset });
    expect(allowedAgain.status).toBe('ok');
  });

  it('manages preset CRUD persisted in settings while protecting built-in presets', async () => {
    const settings = createInMemorySettings();
    const gateway = createMockAiGateway(() => '<plot>ok</plot>');
    const service = new PlotDomainService({ aiGateway: gateway, settings });

    expect(service.getActivePreset().id).toBe(BUILTIN_TIME_RECALL_PRESET_ID);
    expect(await service.deletePreset(BUILTIN_TIME_RECALL_PRESET_ID)).toBe(false);
    expect(
      await service.upsertPreset({
        id: BUILTIN_TIME_RECALL_PRESET_ID,
        name: 'Tampered',
        tasks: [],
      }),
    ).toBe(false);

    const customPreset: PlotPresetConfig = {
      id: 'custom_mystery',
      name: '悬疑推进',
      builtin: true, // should be stripped for user presets
      tasks: [
        { id: 'clue', name: 'Clue', enabled: true, stage: 1, order: 0, prompt: '{{userInput}}', extractTags: 'clue' },
      ],
    };

    expect(await service.upsertPreset(customPreset)).toBe(true);
    expect(service.listPresets().map(p => p.id)).toEqual([
      BUILTIN_TIME_RECALL_PRESET_ID,
      'custom_mystery',
    ]);
    expect(service.listPresets().find(p => p.id === 'custom_mystery')?.builtin).toBeUndefined();

    expect(await service.setActivePreset('custom_mystery')).toBe(true);
    expect(service.getActivePreset().id).toBe('custom_mystery');

    expect(await service.deletePreset('custom_mystery')).toBe(true);
    expect(service.getActivePreset().id).toBe(BUILTIN_TIME_RECALL_PRESET_ID);
    expect(await service.deletePreset('nonexistent')).toBe(false);
  });

  it('cancels an in-flight run cleanly when abortActiveRun() is called', async () => {
    let signalSeen: AbortSignal | undefined;
    const gateway = createMockAiGateway(async (req) => {
      signalSeen = req.signal;
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, 200);
        req.signal?.addEventListener(
          'abort',
          () => {
            clearTimeout(timer);
            const err = new Error('Aborted');
            err.name = 'AbortError';
            reject(err);
          },
          { once: true },
        );
      });
      return '<plot>late</plot>';
    });

    const service = new PlotDomainService({ aiGateway: gateway });
    const runPromise = service.runPlotProgression({
      userInput: 'Wait for cancel',
      presetOverride: {
        id: 'slow_preset',
        name: 'Slow',
        tasks: [
          { id: 'slow', name: 'Slow', enabled: true, stage: 1, order: 0, prompt: '{{userInput}}', extractTags: 'plot' },
        ],
      },
    });

    await Promise.resolve();
    service.abortActiveRun();

    const result = await runPromise;
    expect(signalSeen?.aborted).toBe(true);
    expect(result.status).toBe('aborted');
    expect(result.finalInjectionText).toBe('');
  });

  it('runs end-to-end 2-stage custom preset with recall delegated to IRecallDomain feeding stage 2 plot task', async () => {
    const clock = createFakeClock(50_000);
    const recallDomain = createMockRecallDomain({
      standalone: false,
      replacing: true,
      rawResponse: '<recall>now =\nAM0012 | 18m</recall>',
      formattedBlock: 'now =\nAM0012 | 18m',
    });

    const gateway = createMockAiGateway(async (req) => {
      const userPrompt = req.messages.find(m => m.role === 'user')?.content ?? '';
      expect(userPrompt).toContain('AM0012 | 18m');
      expect(userPrompt).toContain('城门外风雪交加');
      expect(userPrompt).toContain('推开酒馆木门');
      return '<plot>酒馆内的旧识认出了你身上沾雪的披风，提及十八分钟前的暗号。</plot>';
    });

    const service = new PlotDomainService({ aiGateway: gateway, recallDomain, clock });
    const result = await service.runPlotProgression({
      userInput: '推开酒馆木门',
      worldbookText: '城门外风雪交加',
      recentMessages: ['上一轮对话'],
      presetOverride: {
        id: 'two_stage_test',
        name: '时间召回',
        injectTemplate: '<time_recall>\n{{recall}}\n</time_recall>\n\n<plot_progression>\n{{plot}}\n</plot_progression>',
        tasks: [
          {
            id: 'time_recall',
            name: '时间召回',
            enabled: true,
            stage: 1,
            order: 0,
            prompt: '{{userInput}}',
            extractTags: 'recall',
          },
          {
            id: 'plot_progression',
            name: '剧情推进',
            enabled: true,
            stage: 2,
            order: 0,
            prompt: '{{recall}}\n{{worldbook}}\n{{userInput}}',
            extractTags: 'plot',
          },
        ],
      },
    });

    expect(result.status).toBe('ok');
    expect(result.presetName).toBe('时间召回');
    expect(recallDomain.runForPlotTask).toHaveBeenCalledTimes(1);
    expect(gateway.calls).toHaveLength(1);
    expect(result.taskResults.map(t => [t.taskId, t.status])).toEqual([
      ['time_recall', 'delegated_recall'],
      ['plot_progression', 'ok'],
    ]);
    expect(result.mergedTags).toEqual({
      recall: 'now =\nAM0012 | 18m',
      plot: '酒馆内的旧识认出了你身上沾雪的披风，提及十八分钟前的暗号。',
    });
    expect(result.finalInjectionText).toContain('<time_recall>\nnow =\nAM0012 | 18m\n</time_recall>');
    expect(result.finalInjectionText).toContain(
      '<plot_progression>\n酒馆内的旧识认出了你身上沾雪的披风，提及十八分钟前的暗号。\n</plot_progression>',
    );
    // `$6` history stores RAW task responses, never the final injected text.
    expect(service.getLastPlotHistory()).toBe(
      '【剧情任务：时间召回】\n<recall>now =\nAM0012 | 18m</recall>\n\n'
      + '【剧情任务：剧情推进】\n<plot>酒馆内的旧识认出了你身上沾雪的披风，提及十八分钟前的暗号。</plot>',
    );
    expect(service.getLastPlotHistory()).not.toBe(result.finalInjectionText);
  });

  it('deduplicates concurrent re-entry instead of aborting active run, and fails fast with failedStage/apiRetriesExhausted', async () => {
    let runCount = 0;
    const gateway = createMockAiGateway(async () => {
      runCount += 1;
      await new Promise(resolve => setTimeout(resolve, 20));
      return '<plot>Single run</plot>';
    });
    const service = new PlotDomainService({ aiGateway: gateway });
    const preset: PlotPresetConfig = {
      id: 'dedup_preset',
      name: 'Dedup',
      tasks: [{ id: 't1', name: 'T1', enabled: true, stage: 1, order: 0, prompt: '{{userInput}}', extractTags: 'plot' }],
    };
    const [r1, r2] = await Promise.all([
      service.runPlotProgression({ userInput: 'first', presetOverride: preset }),
      service.runPlotProgression({ userInput: 'second', presetOverride: preset }),
    ]);
    expect(runCount).toBe(1);
    expect(r1.status).toBe('ok');
    expect(r2.status).toBe('ok');

    // Fail-fast on stage 1 error (PW-03: `maxRetries` is the total attempt
    // count — master parity — so 2 means two gateway calls, and API/transport
    // exhaustion is what sets `apiRetriesExhausted`).
    let stage2Called = false;
    const failGateway = createMockAiGateway(async (req) => {
      if (req.messages[0]?.content.includes('STAGE2')) {
        stage2Called = true;
      }
      throw new Error('API unavailable');
    });
    const failService = new PlotDomainService({ aiGateway: failGateway });
    const failResult = await failService.runPlotProgression({
      userInput: 'go',
      presetOverride: {
        id: 'fail_fast',
        name: 'FailFast',
        tasks: [
          { id: 's1', name: 'S1', enabled: true, stage: 1, order: 0, prompt: 'STAGE1', extractTags: 'plot', maxRetries: 2 },
          { id: 's2', name: 'S2', enabled: true, stage: 2, order: 0, prompt: 'STAGE2', extractTags: 'out', maxRetries: 0 },
        ],
      },
    });
    expect(failResult.status).toBe('error');
    expect(failResult.failedStage).toBe(1);
    expect(failResult.apiRetriesExhausted).toBe(true);
    expect(stage2Called).toBe(false);
    expect(failGateway.calls).toHaveLength(2); // maxRetries = total attempts
  });

  it('reads/writes both plotPresets and plotSettings.promptPresets and supports deletion by name', async () => {
    const settings = createInMemorySettings();
    const gateway = createMockAiGateway(() => '<plot>ok</plot>');
    const service = new PlotDomainService({ aiGateway: gateway, settings });

    await service.upsertPreset({
      id: 'cn_preset_id',
      name: '中文剧情预设',
      tasks: [{ id: 't1', name: 'T1', enabled: true, stage: 1, order: 0, prompt: 'hi', extractTags: 'plot' }],
    });

    const sec = settings.getActiveProfile().sections;
    expect(Array.isArray((sec['plotSettings'] as Record<string, unknown>)['promptPresets'])).toBe(true);
    expect(await service.deletePreset('中文剧情预设')).toBe(true);
    expect(service.listPresets().some(p => p.id === 'cn_preset_id')).toBe(false);
  });

  it('reads plotSettings/plotPresetBindingsByChat and collects worldbook context when omitted', async () => {
    const settings = createInMemorySettings();
    await settings.withWrite(draft => {
      draft.profiles.default!.sections['plotSettings'] = {
        promptPresets: [
          {
            id: 'ui_preset',
            name: 'UI预设',
            plotTasks: [
              {
                id: 't1',
                name: 'Task 1',
                enabled: true,
                stage: 1,
                order: 0,
                prompt: '{{worldbook}}\n{{userInput}}',
                extractTags: 'plot',
              },
            ],
          },
        ],
        lastUsedPresetName: 'UI预设',
      };
    });
    const collectWorldbookContext = vi.fn(async () => ({
      entries: [],
      formattedText: 'Collected worldbook lore',
    }));
    const worldbookDomain = {
      resolveTargetBooks: vi.fn(async () => []),
      collectWorldbookContext,
      syncCatalogToWorldbook: vi.fn(),
      deleteAllGeneratedEntries: vi.fn(),
      getAgentControlMode: vi.fn(() => 'disabled' as const),
      setAgentControlMode: vi.fn(),
      saveSkillMeta: vi.fn(),
      deleteSkillMeta: vi.fn(),
      skillifyEntries: vi.fn(),
      evaluateAgentDecision: vi.fn(),
      dispose: vi.fn(),
    };
    const gateway = createMockAiGateway(async (req) => {
      const userText = req.messages.find(m => m.role === 'user')?.content ?? '';
      expect(userText).toContain('Collected worldbook lore');
      return '<plot>Done</plot>';
    });
    const service = new PlotDomainService({
      aiGateway: gateway,
      settings,
      worldbookDomain,
    });

    expect(service.getActivePreset().name).toBe('UI预设');
    const result = await service.runPlotProgression({ userInput: 'Proceed' });
    expect(result.status).toBe('ok');
    expect(collectWorldbookContext).toHaveBeenCalledTimes(1);
    expect(result.finalInjectionText).toContain('Done');
  });
});

describe('time-recall user prefill upgrade (W6-B #68)', () => {
  const legacyTail = { role: 'assistant' as const, content: LEGACY_TIME_RECALL_TAIL_CONTENT };

  it('built-in time-recall preset ends with the user prefill, not the assistant tail', () => {
    const preset = createBuiltinTimeRecallPreset();
    const group = preset.tasks[0]?.promptGroup ?? [];
    const tail = group[group.length - 1];
    expect(tail?.role).toBe('user');
    expect(tail?.content).toBe(USER_PREFILL_CONTENT);
    expect(tail?.content).toContain('我已经完成了思考。');
    expect(tail?.content).toContain('让我开始我的任务。');
    expect(group.map(seg => seg.content)).not.toContain(LEGACY_TIME_RECALL_TAIL_CONTENT);
  });

  it('upgradeTimeRecallPromptGroup rewrites only the legacy tail of a pristine built-in group and preserves metadata', () => {
    const group = pristineLegacyGroup();
    group[group.length - 1] = { ...legacyTail, deletable: true };
    const upgraded = upgradeTimeRecallPromptGroup(
      group as Array<{ role: 'system' | 'user' | 'assistant'; content: string }>,
    );
    expect(upgraded).not.toBeNull();
    expect(upgraded?.[0]).toEqual(DEFAULT_TIME_RECALL_PROMPT_GROUP[0]);
    const tail = upgraded?.[upgraded.length - 1];
    expect(tail?.role).toBe('user');
    expect(tail?.content).toBe(USER_PREFILL_CONTENT);
    expect((tail as Record<string, unknown>)['deletable']).toBe(true);
    // Original untouched; re-running is a no-op (idempotent null).
    expect(group[group.length - 1]?.['role']).toBe('assistant');
    expect(upgraded && upgradeTimeRecallPromptGroup(upgraded)).toBeNull();
  });

  it('does not upgrade non-legacy tails, locked main-slot tails, or customized groups (PW-12)', () => {
    expect(upgradeTimeRecallPromptGroup([
      { role: 'system', content: 'SYS' },
      { role: 'assistant', content: '收到，我将充分描绘主人的意志' },
    ])).toBeNull();
    expect(upgradeTimeRecallPromptGroup([
      { role: 'system', content: 'SYS' },
      { role: 'assistant', content: LEGACY_TIME_RECALL_TAIL_CONTENT, mainSlot: 'B' },
    ])).toBeNull();
    // Customized user group ending with the legacy tail text: never rewritten.
    const customized = pristineLegacyGroup();
    customized[2] = { ...customized[2]!, content: '用户改写过的故事上下文' };
    expect(upgradeTimeRecallPromptGroup(
      customized as Array<{ role: 'system' | 'user' | 'assistant'; content: string }>,
    )).toBeNull();
    expect(upgradeTimeRecallPromptGroup([
      { role: 'system', content: 'SYS-RULES' },
      { role: 'user', content: 'TASK-BODY' },
      { role: 'assistant', content: LEGACY_TIME_RECALL_TAIL_CONTENT },
    ])).toBeNull();
  });

  it('upgradeTimeRecallPrefill upgrades tasks[].promptGroup without mutating the holder', () => {
    const holder: Record<string, unknown> = {
      name: '时间召回',
      tasks: [
        {
          id: 'defaultPlotTask',
          promptGroup: pristineLegacyGroup(),
        },
      ],
    };
    const upgraded = upgradeTimeRecallPrefill(holder);
    expect(upgraded).not.toBeNull();
    const tasks = upgraded?.['tasks'] as Array<Record<string, unknown>>;
    const group = tasks[0]?.['promptGroup'] as Array<Record<string, unknown>>;
    const tail = group[group.length - 1]!;
    expect(tail['role']).toBe('user');
    expect(tail['content']).toBe(USER_PREFILL_CONTENT);
    const origTasks = holder['tasks'] as Array<Record<string, unknown>>;
    const origGroup = origTasks[0]?.['promptGroup'] as Array<Record<string, unknown>>;
    expect(origGroup[origGroup.length - 1]?.['role']).toBe('assistant');
    // Already-upgraded holder → null (legacy idempotent migration semantics).
    expect(upgraded && upgradeTimeRecallPrefill(upgraded)).toBeNull();
  });

  it('upgradeTimeRecallPrefill recurses into promptPresets and top-level promptGroup holders', () => {
    const settingsHolder: Record<string, unknown> = {
      lastUsedPresetName: '时间召回',
      promptPresets: [
        {
          name: '时间召回',
          promptGroup: pristineLegacyGroup(),
        },
        { name: '别的预设', promptGroup: [{ role: 'user', content: 'hi' }] },
      ],
    };
    const upgraded = upgradeTimeRecallPrefill(settingsHolder);
    expect(upgraded).not.toBeNull();
    const presets = upgraded?.['promptPresets'] as Array<Record<string, unknown>>;
    const group = presets[0]?.['promptGroup'] as Array<Record<string, unknown>>;
    const tail = group[group.length - 1]!;
    expect(tail['role']).toBe('user');
    expect(tail['content']).toBe(USER_PREFILL_CONTENT);
    expect(presets[1]).toBe((settingsHolder['promptPresets'] as unknown[])[1]);
  });

  it('normalizePlotPreset automatically upgrades pristine legacy presets and keeps prefill out of derived prompt', () => {
    const normalized = normalizePlotPreset({
      id: 'legacy_recall',
      name: '时间召回',
      tasks: [
        {
          id: 't1',
          name: 'T1',
          promptGroup: pristineLegacyGroup(),
          extractTags: 'recall',
        },
      ],
    });
    expect(normalized).not.toBeNull();
    const group = normalized?.tasks[0]?.promptGroup ?? [];
    const tail = group[group.length - 1];
    expect(tail?.role).toBe('user');
    expect(tail?.content).toBe(USER_PREFILL_CONTENT);
    // Derived legacy prompt contains task text, not the send-time prefill blob.
    expect(normalized?.tasks[0]?.prompt).toContain('已发生的事件概览');
    expect(normalized?.tasks[0]?.prompt).not.toContain('我已经完成了思考。');
    expect(normalized?.tasks[0]?.prompt).not.toContain(LEGACY_TIME_RECALL_TAIL_CONTENT);

    // PW-12: a customized group with the legacy tail is NOT auto-upgraded.
    const customized = normalizePlotPreset({
      id: 'custom_recall',
      name: '自定义召回',
      tasks: [
        {
          id: 't1',
          name: 'T1',
          promptGroup: [
            { role: 'system', content: 'SYS-RULES' },
            { role: 'user', content: 'TASK-BODY' },
            { role: 'assistant', content: LEGACY_TIME_RECALL_TAIL_CONTENT },
          ],
          extractTags: 'recall',
        },
      ],
    });
    const customGroup = customized?.tasks[0]?.promptGroup ?? [];
    expect(customGroup[customGroup.length - 1]?.role).toBe('assistant');
    expect(customGroup[customGroup.length - 1]?.content).toBe(LEGACY_TIME_RECALL_TAIL_CONTENT);
  });
});
