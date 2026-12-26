import { describe, expect, it, vi } from 'vitest';
import type { ChatMessageRecord, IHostGateway } from '../../../src/core/contracts';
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
import type { PlotPresetConfig, WorldbookReadConfig } from '../../../src/domain/m4-contracts';
import { PlotDomainService } from '../../../src/domain/plot/plot-domain';
import {
  normalizePlotPreset,
  normalizePlotTask,
  resolvePlotWorldbookReadConfig,
  resolvePlotWorldbookReadConfigs,
} from '../../../src/domain/plot';
import {
  applyContextTagFilters,
  buildPlotHistoryTextFromTaskResults,
  collectRecentAiMessages,
  parseContextBoundaryRules,
} from '../../../src/domain/plot/plot-tag-utils';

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

function createInMemorySettings(): ISettingsDomain & { draft: MutableSettingsDraft } {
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

  const domain: ISettingsDomain & { draft: MutableSettingsDraft } = {
    draft,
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
  return domain;
}

interface MockHostHandle {
  readonly host: IHostGateway;
  getChat(): ChatMessageRecord[];
  readonly savedChats: number;
}

function createMockHost(
  initialChat: ChatMessageRecord[],
  chatId = 'chat-1',
): MockHostHandle {
  let chat = initialChat.map(message => ({ ...message }));
  let savedChats = 0;
  const host = {
    getChat: () => chat,
    getChatId: () => chatId,
    getPersonaDescription: () => '',
    getCurrentCharacter: () => null,
    setChatMessages: async (messages: readonly ChatMessageRecord[]) => {
      chat = messages.map(message => ({ ...message }));
      return true;
    },
    saveChat: async () => {
      savedChats += 1;
      return true;
    },
  } as unknown as IHostGateway;
  return {
    host,
    getChat: () => chat,
    get savedChats() {
      return savedChats;
    },
  };
}

function richRawPreset(): Record<string, unknown> {
  return {
    id: 'rich_preset',
    name: '富文本预设',
    description: 'preset desc',
    contextExtractTags: 'keepme',
    contextExcludeTags: 'dropme',
    finalSystemDirective: 'DIR $8 {{plot}}',
    tasks: [
      {
        id: 'rich_task',
        name: 'Rich Task',
        enabled: true,
        stage: 1,
        order: 0,
        prompt: 'PROMPT',
        promptGroup: [
          { role: 'system', content: 'SYS', deletable: false, mainSlot: 'A', isMain: true },
          { role: 'user', content: 'USR', deletable: true, mainSlot: 'B', isMain2: true, customSegField: 7 },
        ],
        extractTags: 'plot',
        description: 'task desc',
        triggerWhen: 'when poison',
        mergeStrategy: 'replace',
        finalDirectiveTemplate: 'FDTPL',
        taskApiPreset: 'api-fast',
        agentControl: { dependsOnTaskIds: ['x'] },
      },
    ],
  };
}

function simplePreset(id: string, name: string, prompt: string): PlotPresetConfig {
  return {
    id,
    name,
    tasks: [
      { id: `${id}_task`, name: 'T', enabled: true, stage: 1, order: 0, prompt, extractTags: 'plot' },
    ],
  };
}

describe('plot context boundary rules (P0-F5)', () => {
  it('parses JSON-string, array, pipe-string and legacy-tag rule shapes', () => {
    expect(parseContextBoundaryRules(JSON.stringify([{ start: '<thinking', end: '</thinking>' }]))).toEqual([
      { start: '<thinking', end: '</thinking>' },
    ]);
    expect(parseContextBoundaryRules([{ begin: '<a', close: '</a>' }, '<b|</b>'])).toEqual([
      { start: '<a', end: '</a>' },
      { start: '<b', end: '</b>' },
    ]);
    expect(parseContextBoundaryRules(undefined, 'thinking, think')).toEqual([
      { start: '<thinking', end: '</thinking>' },
      { start: '<think', end: '</think>' },
    ]);
    expect(parseContextBoundaryRules('noise, secret')).toEqual([
      { start: '<noise', end: '</noise>' },
      { start: '<secret', end: '</secret>' },
    ]);
  });

  it('applies extract-then-exclude with stack-paired literal boundaries', () => {
    const text = 'pre <keep>K1 <drop>D</drop></keep> mid <keep>K2</keep> <thinking>secret</thinking> post';
    const filtered = applyContextTagFilters(text, {
      extractRules: [{ start: '<keep', end: '</keep>' }],
      excludeRules: [{ start: '<thinking', end: '</thinking>' }],
    });
    expect(filtered).toContain('<keep>K2</keep>');
    expect(filtered).not.toContain('K1');
    expect(filtered).not.toContain('secret');
  });

  it('collects only recent AI floors, excludes current user floor and tool floors', () => {
    const chat: ChatMessageRecord[] = [
      { is_user: false, mes: 'AI one' },
      { is_user: true, mes: 'user mid' },
      { is_user: false, role: 'tool', mes: 'TOOLSECRET' },
      { is_user: false, mes: 'AI two <thinking>s2</thinking> tail2' },
      { is_user: false, mes: 'AI three tail3' },
      { is_user: true, mes: 'CURRENT' },
    ];
    const collected = collectRecentAiMessages(chat, {
      contextTurns: 2,
      currentUserInput: 'CURRENT',
      excludeRules: [{ start: '<thinking', end: '</thinking>' }],
    });
    expect(collected.join('\n\n')).toContain('tail2');
    expect(collected.join('\n\n')).toContain('tail3');
    expect(collected.join('\n\n')).not.toContain('AI one');
    expect(collected.join('\n\n')).not.toContain('TOOLSECRET');
    expect(collected.join('\n\n')).not.toContain('user mid');
    expect(collected.join('\n\n')).not.toContain('CURRENT');
    expect(collectRecentAiMessages(chat, { contextTurns: 0 })).toEqual([]);
  });

  it('builds legacy raw history text from successful task results only', () => {
    expect(buildPlotHistoryTextFromTaskResults([
      { taskId: 'a', taskName: 'A', status: 'ok', rawResponse: '  <plot>one</plot>  ' },
    ])).toBe('<plot>one</plot>');
    expect(buildPlotHistoryTextFromTaskResults([
      { taskId: 'a', taskName: '任务甲', status: 'ok', rawResponse: '<x>1</x>' },
      { taskId: 'b', taskName: '任务乙', status: 'error', rawResponse: '<y>2</y>' },
      { taskId: 'c', taskName: '任务丙', status: 'delegated_recall', rawResponse: '<z>3</z>' },
    ])).toBe('【剧情任务：任务甲】\n<x>1</x>\n\n【剧情任务：任务丙】\n<z>3</z>');
  });
});

describe('lossless preset normalization (P0-F3)', () => {
  it('preserves rich task/segment/preset fields through normalize', () => {
    const tasks = richRawPreset()['tasks'] as Record<string, unknown>[];
    const normalizedTask = normalizePlotTask(tasks[0]);
    expect(normalizedTask?.description).toBe('task desc');
    expect(normalizedTask?.triggerWhen).toBe('when poison');
    expect(normalizedTask?.mergeStrategy).toBe('replace');
    expect(normalizedTask?.finalDirectiveTemplate).toBe('FDTPL');
    expect(normalizedTask?.taskApiPreset).toBe('api-fast');
    expect(normalizedTask?.presetId).toBe('api-fast');
    const segments = normalizedTask?.promptGroup ?? [];
    expect(segments[0]).toMatchObject({ deletable: false, mainSlot: 'A', isMain: true });
    expect(segments[1]).toMatchObject({ deletable: true, mainSlot: 'B', isMain2: true, customSegField: 7 });

    const preset = normalizePlotPreset(richRawPreset());
    expect(preset?.description).toBe('preset desc');
    expect(preset?.['contextExtractTags']).toBe('keepme');
    expect(preset?.['contextExcludeTags']).toBe('dropme');
    expect(preset?.tasks[0]?.description).toBe('task desc');
  });

  it('domain writes never clobber raw promptPresets entries', async () => {
    const settings = createInMemorySettings();
    const seeded = richRawPreset();
    const other = {
      id: 'other_preset',
      name: 'Other',
      tasks: [{ id: 'ot', name: 'OT', enabled: true, stage: 1, order: 0, prompt: 'x', extractTags: 'plot' }],
    };
    await settings.withWrite(draft => {
      draft.profiles.default!.sections['plotSettings'] = {
        promptPresets: [structuredClone(seeded), structuredClone(other)],
        lastUsedPresetName: 'Other',
      };
    });
    const gateway = createMockAiGateway(() => '<plot>ok</plot>');
    const service = new PlotDomainService({ aiGateway: gateway, settings });

    const readPromptPresets = (): Record<string, unknown>[] => {
      const sections = settings.getActiveProfile().sections;
      const plotSettings = sections['plotSettings'] as Record<string, unknown>;
      return plotSettings['promptPresets'] as Record<string, unknown>[];
    };
    const findRich = (): Record<string, unknown> | undefined =>
      readPromptPresets().find(item => item['id'] === 'rich_preset');

    expect(findRich()).toEqual(seeded);

    expect(await service.setActivePreset('other_preset')).toBe(true);
    expect(findRich()).toEqual(seeded);

    expect(await service.upsertPreset(simplePreset('third_preset', 'Third', 'hi'))).toBe(true);
    expect(findRich()).toEqual(seeded);

    expect(await service.deletePreset('third_preset')).toBe(true);
    expect(findRich()).toEqual(seeded);

    // Replacing the rich preset itself stores the RAW incoming object.
    const replacement = richRawPreset();
    replacement['description'] = 'preset desc v2';
    expect(await service.upsertPreset(replacement as unknown as PlotPresetConfig)).toBe(true);
    expect(findRich()?.['description']).toBe('preset desc v2');
    expect(findRich()).toEqual(replacement);
  });
});

describe('chat-scoped preset binding isolation (P0-F4)', () => {
  it('chat binding never writes global default; default setter clears current chat binding only', async () => {
    const settings = createInMemorySettings();
    const gateway = createMockAiGateway(() => '<plot>ok</plot>');
    const getChatId = (): string => 'chat-1';
    const service = new PlotDomainService({ aiGateway: gateway, settings, getChatId });

    await service.upsertPreset(simplePreset('preset_a', 'PresetA', 'a'));
    await service.upsertPreset(simplePreset('preset_b', 'PresetB', 'b'));
    await service.upsertPreset(simplePreset('preset_c', 'PresetC', 'c'));
    expect(await service.setDefaultPreset('preset_a')).toBe(true);
    expect(service.getActivePreset().id).toBe('preset_a');

    expect(await service.setActivePresetForCurrentChat('preset_b')).toBe(true);
    // Immediate deterministic read-back (no bounce to global default).
    expect(service.getActivePreset().id).toBe('preset_b');
    expect(service.getChatPresetBinding()).toBe('PresetB');
    expect(service.getChatPresetBinding('chat-2')).toBeUndefined();

    const sections = settings.getActiveProfile().sections;
    const plotSettings = sections['plotSettings'] as Record<string, unknown>;
    expect(plotSettings['lastUsedPresetName']).toBe('PresetA');
    const plotPresetsSection = sections['plotPresets'] as Record<string, unknown>;
    expect(plotPresetsSection['activePresetId']).toBe('preset_a');

    // Fresh service over the same settings sees the same chat binding.
    const fresh = new PlotDomainService({ aiGateway: gateway, settings, getChatId });
    expect(fresh.getActivePreset().id).toBe('preset_b');

    // Seeded binding for another chat is unaffected by global default change.
    await settings.withWrite(draft => {
      const bindings = { ...(draft.profiles.default!.sections['plotPresetBindingsByChat'] as Record<string, unknown>) };
      bindings['chat-2'] = 'PresetC';
      draft.profiles.default!.sections['plotPresetBindingsByChat'] = bindings;
    });
    expect(await service.setDefaultPreset('preset_c')).toBe(true);
    expect(service.getActivePreset().id).toBe('preset_c');
    expect(service.getChatPresetBinding('chat-1')).toBeUndefined();
    expect(service.getChatPresetBinding('chat-2')).toBe('PresetC');

    expect(await service.clearActivePresetForCurrentChat('chat-2')).toBe(true);
    expect(service.getChatPresetBinding('chat-2')).toBeUndefined();
  });
});

describe('persistent $6 plot history (P0-F1)', () => {
  it('survives service recreation via settings store and isolates by preset', async () => {
    const settings = createInMemorySettings();
    const getChatId = (): string => 'chat-A';
    const gateway = createMockAiGateway(() => '<plot>first raw</plot>');
    const first = new PlotDomainService({ aiGateway: gateway, settings, getChatId });
    const result = await first.runPlotProgression({
      userInput: 'go-1',
      presetOverride: simplePreset('hist_a', 'HistoryA', 'GO'),
    });
    expect(result.status).toBe('ok');
    expect(first.getLastPlotHistory('HistoryA')).toBe('<plot>first raw</plot>');

    // New instance, same settings store (simulated WebView reload).
    const prompts: string[] = [];
    const gateway2 = createMockAiGateway(async (req) => {
      prompts.push(req.messages.map(m => m.content).join('\n'));
      return '<plot>second raw</plot>';
    });
    const second = new PlotDomainService({ aiGateway: gateway2, settings, getChatId });
    expect(second.getLastPlotHistory('HistoryA')).toBe('<plot>first raw</plot>');
    expect(second.getLastPlotHistory('HistoryB')).toBe('');

    const secondRun = await second.runPlotProgression({
      userInput: 'go-2',
      presetOverride: simplePreset('hist_a', 'HistoryA', 'PREV:$6'),
    });
    expect(secondRun.status).toBe('ok');
    expect(prompts.join('\n')).toContain('PREV:<plot>first raw</plot>');
    expect(second.getLastPlotHistory('HistoryA')).toBe('<plot>second raw</plot>');
  });

  it('persists qrf_plot fields onto the host user message and reads them back preset-tagged', async () => {
    const settings = createInMemorySettings();
    const handle = createMockHost([
      { is_user: false, mes: 'opening ai line' },
      { is_user: true, mes: 'push the door' },
    ]);
    const gateway = createMockAiGateway(() => '<plot>rooftop raw</plot>');
    const service = new PlotDomainService({
      aiGateway: gateway,
      settings,
      host: handle.host,
      getChatId: () => 'chat-99',
    });
    const result = await service.runPlotProgression({
      userInput: 'push the door',
      presetOverride: {
        id: 'chat_hist',
        name: 'ChatHistoryPreset',
        finalSystemDirective: 'DIRECTIVE-BOILERPLATE $8',
        tasks: [
          { id: 't1', name: 'T1', enabled: true, stage: 1, order: 0, prompt: 'GO', extractTags: 'plot' },
        ],
      },
    });
    expect(result.status).toBe('ok');
    expect(result.finalInjectionText).toContain('DIRECTIVE-BOILERPLATE');

    const chat = handle.getChat();
    const userMessage = chat[1] as Record<string, unknown>;
    expect(userMessage['qrf_plot']).toBe('<plot>rooftop raw</plot>');
    expect(userMessage['qrf_plot_preset']).toBe('ChatHistoryPreset');
    expect(userMessage['qrf_plot_tasks']).toEqual({ t1: '<plot>rooftop raw</plot>' });
    expect(handle.savedChats).toBeGreaterThanOrEqual(1);

    expect(service.getLastPlotHistory('ChatHistoryPreset')).toBe('<plot>rooftop raw</plot>');
    expect(service.getLastPlotHistory('OtherPreset')).toBe('');
    expect(service.getLastPlotHistory('ChatHistoryPreset')).not.toContain('DIRECTIVE-BOILERPLATE');
    expect(service.getLastPlotHistory('ChatHistoryPreset')).not.toContain('push the door');
  });
});

describe('per-task worldbook $1 vs $9 (P0-F2)', () => {
  it('resolves nested plotWorldbookConfig first with top-level fallback', () => {
    const nested = resolvePlotWorldbookReadConfig({
      plotSettings: {
        plotWorldbookConfig: {
          source: 'manual',
          manualSelection: ['BookA'],
          enabledEntries: { BookA: [1, '2', true] },
          excludeDatabaseGenerated: false,
          excludeOutlineAndSummaryIndex: false,
        },
      },
      plotWorldbookConfig: { source: 'character', manualSelection: ['Wrong'] },
    });
    expect(nested.sourceMode).toBe('manual');
    expect(nested.manualBookNames).toEqual(['BookA']);
    expect(nested.enabledEntriesByBook).toEqual({ BookA: [1, '2'] });
    expect(nested.excludeDatabaseGenerated).toBe(false);
    expect(nested.excludeOutlineAndSummaryIndex).toBe(false);

    const fallback = resolvePlotWorldbookReadConfig({
      plotWorldbookConfig: { source: 'chat', manualSelection: ['BookB'] },
    });
    expect(fallback.sourceMode).toBe('chat');
    expect(fallback.manualBookNames).toEqual(['BookB']);

    const { full, noDb } = resolvePlotWorldbookReadConfigs({
      plotSettings: { plotWorldbookConfig: { source: 'character', excludeDatabaseGenerated: false } },
    });
    expect(full.excludeDatabaseGenerated).toBe(false);
    expect(noDb.excludeDatabaseGenerated).toBe(true);
  });

  it('collects per task with distinct $1/$9 even when host forces a global string', async () => {
    const settings = createInMemorySettings();
    await settings.withWrite(draft => {
      draft.profiles.default!.sections['plotSettings'] = {
        promptPresets: [],
        plotWorldbookConfig: {
          source: 'manual',
          manualSelection: ['BookA'],
          enabledEntries: { BookA: [3, 4] },
          excludeDatabaseGenerated: false,
          excludeOutlineAndSummaryIndex: false,
        },
      };
    });
    const seenConfigs: WorldbookReadConfig[] = [];
    const collectWorldbookContext = vi.fn(async (config: WorldbookReadConfig) => {
      seenConfigs.push(config);
      return {
        entries: [],
        formattedText: config.excludeDatabaseGenerated ? 'NODB-TEXT' : 'FULL-TEXT',
      };
    });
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
    let capturedPrompt = '';
    const gateway = createMockAiGateway(async (req) => {
      capturedPrompt = req.messages.map(m => m.content).join('\n');
      return '<plot>done</plot>';
    });
    const service = new PlotDomainService({ aiGateway: gateway, settings, worldbookDomain });
    const result = await service.runPlotProgression({
      userInput: 'enter',
      worldbookText: 'HOST-GLOBAL-FORCED',
      presetOverride: {
        id: 'wb_preset',
        name: 'WB',
        tasks: [
          {
            id: 't1', name: 'T', enabled: true, stage: 1, order: 0,
            prompt: 'ONE:$1|NINE:$9', extractTags: 'plot',
          },
        ],
      },
    });
    expect(result.status).toBe('ok');
    expect(collectWorldbookContext).toHaveBeenCalledTimes(2);
    expect(seenConfigs[0]?.sourceMode).toBe('manual');
    expect(seenConfigs[0]?.manualBookNames).toEqual(['BookA']);
    expect(seenConfigs[0]?.enabledEntriesByBook).toEqual({ BookA: [3, 4] });
    expect(seenConfigs[0]?.excludeOutlineAndSummaryIndex).toBe(false);
    expect(seenConfigs[0]?.excludeDatabaseGenerated).toBe(false);
    expect(seenConfigs[1]?.excludeDatabaseGenerated).toBe(true);
    // PW-06: `$1`/`$9` injections are wrapped in `<worldbook_context>` (master).
    expect(capturedPrompt).toContain('ONE:\n<worldbook_context>\nFULL-TEXT\n</worldbook_context>\n|NINE:');
    expect(capturedPrompt).toContain('<worldbook_context>\nNODB-TEXT\n</worldbook_context>');
    expect(capturedPrompt).not.toContain('HOST-GLOBAL-FORCED');
  });
});

describe('$7 context window end-to-end (P0-F5)', () => {
  it('uses last contextTurns AI floors from host chat with exclude rules applied', async () => {
    const handle = createMockHost([
      { is_user: false, mes: 'AI one <thinking>secret1</thinking> tail1' },
      { is_user: true, mes: 'user mid' },
      { is_user: false, role: 'tool', mes: 'TOOLSECRET' },
      { is_user: false, mes: 'AI two <thinking>secret2</thinking> tail2' },
      { is_user: false, mes: 'AI three tail3' },
      { is_user: true, mes: 'CURRENT INPUT' },
    ]);
    let capturedPrompt = '';
    const gateway = createMockAiGateway(async (req) => {
      capturedPrompt = req.messages.map(m => m.content).join('\n---\n');
      return '<plot>done</plot>';
    });
    const service = new PlotDomainService({ aiGateway: gateway, host: handle.host });
    const result = await service.runPlotProgression({
      userInput: 'CURRENT INPUT',
      // Host-event-router style mixed tail — must be ignored in favor of host chat.
      recentMessages: ['user mid', 'CURRENT INPUT'],
      presetOverride: {
        id: 'ctx_preset',
        name: 'CtxPreset',
        contextTurns: 2,
        contextExcludeRules: JSON.stringify([{ start: '<thinking', end: '</thinking>' }]),
        tasks: [
          {
            id: 't1', name: 'T', enabled: true, stage: 1, order: 0,
            prompt: 'CTX-BEGIN\n$7\nCTX-END', extractTags: 'plot',
          },
        ],
      },
    });
    expect(result.status).toBe('ok');
    const ctxSection = capturedPrompt.split('CTX-BEGIN\n')[1]?.split('\nCTX-END')[0] ?? '';
    expect(ctxSection).toContain('tail2');
    expect(ctxSection).toContain('tail3');
    expect(ctxSection).not.toContain('secret1');
    expect(ctxSection).not.toContain('secret2');
    expect(ctxSection).not.toContain('tail1');
    expect(ctxSection).not.toContain('TOOLSECRET');
    expect(ctxSection).not.toContain('user mid');
    expect(ctxSection).not.toContain('CURRENT INPUT');
  });
});
