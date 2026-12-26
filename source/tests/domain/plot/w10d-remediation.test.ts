/**
 * W10-D remediation tests — Plot Progression behavior parity with master
 * `d681465c` (BEHAVIOR-DIFF P0-19, PR-06, PW-01..PW-07, PW-10..PW-12).
 */
import { describe, expect, it, vi } from 'vitest';
import type { ChatMessageRecord, IHostGateway } from '../../../src/core/contracts';
import { createEmptySheet, type TableCatalog, type TableSheet } from '../../../src/core/table-model';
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
  IWorldbookDomain,
  PlotPresetConfig,
  WorldbookReadConfig,
} from '../../../src/domain/m4-contracts';
import {
  PlotDomainService,
  resolvePlotWorldbookReadConfig,
  resolvePlotWorldbookReadConfigs,
} from '../../../src/domain/plot/plot-domain';
import {
  normalizePlotPreset,
  normalizePlotTask,
} from '../../../src/domain/plot/plot-presets';
import {
  executePlotStages,
  formatSummaryIndexFromCatalog,
  interpolatePlotPrompt,
  resolvePlotMaxAttempts,
} from '../../../src/domain/plot/plot-task-scheduler';
import { formatRecentAiMessagesForPlot } from '../../../src/domain/plot/plot-tag-utils';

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
  append(messages: ChatMessageRecord[]): Promise<void>;
  truncate(length: number): Promise<void>;
  replace(messages: ChatMessageRecord[]): Promise<void>;
}

function createMockHost(
  initialChat: ChatMessageRecord[],
  options?: { chatId?: string },
): MockHostHandle {
  let chat = initialChat.map(message => ({ ...message }));
  const chatId = options?.chatId ?? 'chat-1';
  const host = {
    getChat: () => chat,
    getChatId: () => chatId,
    getCharacterId: () => 'char-1',
    getPersonaDescription: () => 'persona-text',
    getCurrentCharacter: () => ({
      id: 'char-1',
      name: 'Alice',
      description: 'desc',
      raw: { avatar: 'Alice.png', name: 'Alice' },
    }),
    setChatMessages: async (messages: readonly ChatMessageRecord[]) => {
      chat = messages.map(message => ({ ...message }));
      return true;
    },
    saveChat: async () => true,
  } as unknown as IHostGateway;
  return {
    host,
    getChat: () => chat,
    append: async (messages) => {
      chat = [...chat, ...messages.map(message => ({ ...message }))];
    },
    truncate: async (length) => {
      chat = chat.slice(0, length);
    },
    replace: async (messages) => {
      chat = messages.map(message => ({ ...message }));
    },
  };
}

function plotPreset(
  id: string,
  name: string,
  prompt: string,
  extra?: Partial<PlotPresetConfig>,
): PlotPresetConfig {
  return {
    id,
    name,
    tasks: [
      { id: `${id}_task`, name: 'T', enabled: true, stage: 1, order: 0, prompt, extractTags: 'plot' },
    ],
    ...extra,
  };
}

function makeSheet(key: string, name: string, orderNo: number, headers: string[], rows: string[][]): TableSheet {
  const sheet = createEmptySheet({ uid: key, name, headers, orderNo });
  sheet.content.push(...rows.map(row => [...row]));
  return sheet;
}

function makeCatalog(sheets: TableSheet[]): TableCatalog {
  const catalog: TableCatalog = {
    mate: {
      type: 'table_template',
      version: 1,
      updateConfigUiSentinel: -1,
      globalInjectionConfig: {
        readableEntryPlacement: { position: 'before_char', depth: 4, order: 100 },
        wrapperPlacement: { position: 'before_char', depth: 4, order: 100 },
      },
    },
  };
  for (const sheet of sheets) {
    catalog[sheet.uid] = sheet;
  }
  return catalog;
}

describe('P0-19 $6 anchoring + deferred Strategy-2 write', () => {
  it('reads the latest history strictly prior to the active floor for repeated identical inputs', async () => {
    const handle = createMockHost([
      { is_user: true, mes: '继续', qrf_plot: '<plot>H1</plot>', qrf_plot_preset: 'P' },
      { is_user: false, mes: 'AI reply 1' },
      { is_user: true, mes: '继续' },
    ]);
    const prompts: string[] = [];
    const gateway = createMockAiGateway((req) => {
      prompts.push(req.messages.map(m => m.content).join('\n'));
      return '<plot>H2</plot>';
    });
    const service = new PlotDomainService({ aiGateway: gateway, host: handle.host });
    const result = await service.runPlotProgression({
      userInput: '继续',
      presetOverride: plotPreset('p1', 'P', 'PREV:$6'),
    });
    expect(result.status).toBe('ok');
    expect(prompts.join('\n')).toContain('PREV:<plot>H1</plot>');
  });

  it('does not skip the previous round when the new floor has not materialized (Strategy 2)', async () => {
    // Chat ends with the AI reply of the previous round; the repeated input
    // '继续' exists only as the previous round's (claimed) user floor.
    const handle = createMockHost([
      { is_user: true, mes: '继续', qrf_plot: '<plot>H1</plot>', qrf_plot_preset: 'P' },
      { is_user: false, mes: 'AI reply 1' },
    ]);
    const prompts: string[] = [];
    const gateway = createMockAiGateway((req) => {
      prompts.push(req.messages.map(m => m.content).join('\n'));
      return '<plot>H2</plot>';
    });
    const service = new PlotDomainService({ aiGateway: gateway, host: handle.host });
    const result = await service.runPlotProgression({
      userInput: '继续',
      presetOverride: plotPreset('p1', 'P', 'PREV:$6'),
    });
    expect(result.status).toBe('ok');
    expect(prompts.join('\n')).toContain('PREV:<plot>H1</plot>');
  });

  it('stages a pending payload and commits it onto the newly created floor on flush, never overwriting the older same-text floor', async () => {
    const handle = createMockHost([
      { is_user: false, mes: 'opening' },
      { is_user: true, mes: '继续', qrf_plot: '<plot>OLD</plot>', qrf_plot_preset: 'P' },
      { is_user: false, mes: 'AI reply 1' },
    ]);
    const gateway = createMockAiGateway(() => '<plot>NEWRAW</plot>');
    const service = new PlotDomainService({ aiGateway: gateway, host: handle.host });

    const result = await service.runPlotProgression({
      userInput: '继续',
      presetOverride: plotPreset('p1', 'P', 'GO'),
    });
    expect(result.status).toBe('ok');

    // Strategy 2: no new floor yet — the older floor is untouched and a
    // pending payload (roundId/userInputHash/finalMessageHash/content/
    // presetName/tasks/chatId) is staged instead of overwriting it.
    let chat = handle.getChat();
    expect((chat[1] as Record<string, unknown>)['qrf_plot']).toBe('<plot>OLD</plot>');
    const pending = service.getPendingPlotHistory();
    expect(pending).not.toBeNull();
    expect(pending?.content).toBe('<plot>NEWRAW</plot>');
    expect(pending?.presetName).toBe('P');
    expect(pending?.userInputHash).toBeTruthy();
    expect(pending?.finalMessageHash).toBeTruthy();
    expect(pending?.roundId).toBeTruthy();
    expect(pending?.tasks).toEqual({ p1_task: '<plot>NEWRAW</plot>' });

    // The host creates the new user floor; flush commits onto THAT floor.
    await handle.append([{ is_user: true, mes: '继续' }]);
    expect(await service.flushPendingPlotHistory()).toBe(true);
    chat = handle.getChat();
    const newFloor = chat[3] as Record<string, unknown>;
    expect(newFloor['qrf_plot']).toBe('<plot>NEWRAW</plot>');
    expect(newFloor['qrf_plot_preset']).toBe('P');
    expect(newFloor['qrf_plot_tasks']).toEqual({ p1_task: '<plot>NEWRAW</plot>' });
    expect(newFloor['_qrf_plot_round_id']).toBe(pending?.roundId);
    expect((chat[1] as Record<string, unknown>)['qrf_plot']).toBe('<plot>OLD</plot>');
    expect(service.getPendingPlotHistory()).toBeNull();
    expect(service.getLastPlotHistory('P')).toBe('<plot>NEWRAW</plot>');
  });

  it('commits on the next floor read when Strategy 2 floor appears after the run', async () => {
    const handle = createMockHost([
      { is_user: true, mes: '好', qrf_plot: '<plot>OLD</plot>', qrf_plot_preset: 'P' },
      { is_user: false, mes: 'AI reply' },
    ]);
    const prompts: string[] = [];
    const gateway = createMockAiGateway((req) => {
      prompts.push(req.messages.map(m => m.content).join('\n'));
      return '<plot>NEXT</plot>';
    });
    const service = new PlotDomainService({ aiGateway: gateway, host: handle.host });
    await service.runPlotProgression({
      userInput: '好',
      presetOverride: plotPreset('p1', 'P', 'GO'),
    });
    expect(service.getPendingPlotHistory()).not.toBeNull();

    // Next run's $6 read flushes the staged payload onto its (previous)
    // floor first, then reads it as strictly-prior history.
    await handle.append([{ is_user: true, mes: '好' }, { is_user: false, mes: 'AI reply 2' }]);
    const result = await service.runPlotProgression({
      userInput: '继续',
      presetOverride: plotPreset('p1', 'P', 'PREV:$6'),
    });
    expect(result.status).toBe('ok');
    const chat = handle.getChat();
    expect((chat[2] as Record<string, unknown>)['qrf_plot']).toBe('<plot>NEXT</plot>');
    expect((chat[0] as Record<string, unknown>)['qrf_plot']).toBe('<plot>OLD</plot>');
    expect(prompts[prompts.length - 1]).toContain('PREV:<plot>NEXT</plot>');
  });

  it('invalidates cached history when the chat shrinks (floor deletion)', async () => {
    const settings = createInMemorySettings();
    const handle = createMockHost([
      { is_user: false, mes: 'opening' },
      { is_user: true, mes: 'go-1' },
    ]);
    let call = 0;
    const gateway = createMockAiGateway(() => {
      call += 1;
      return call === 1 ? '<plot>H1</plot>' : '<plot>H2</plot>';
    });
    const service = new PlotDomainService({ aiGateway: gateway, settings, host: handle.host });

    await service.runPlotProgression({
      userInput: 'go-1',
      presetOverride: plotPreset('p1', 'P', 'GO'),
    });
    expect(service.getLastPlotHistory('P')).toBe('<plot>H1</plot>');

    await handle.append([{ is_user: false, mes: 'AI reply' }, { is_user: true, mes: 'go-2' }]);
    await service.runPlotProgression({
      userInput: 'go-2',
      presetOverride: plotPreset('p1', 'P', 'GO2'),
    });
    expect(service.getLastPlotHistory('P')).toBe('<plot>H2</plot>');

    // Delete the floors carrying H2 (chat shrinks from 4 to 2): the cached
    // H2 entry must be invalidated everywhere; H1 stays readable.
    await handle.truncate(2);
    expect(service.getLastPlotHistory('P')).toBe('<plot>H1</plot>');

    // Deleting everything invalidates all cached history.
    await handle.truncate(0);
    expect(service.getLastPlotHistory('P')).toBe('');
    const sections = settings.getActiveProfile().sections;
    const byChat = sections['plotHistoryByChat'] as Record<string, unknown[]> | undefined;
    expect(byChat?.['chat-1'] ?? []).toEqual([]);
  });
});

describe('PR-06 per-character plot worldbook config', () => {
  it('reads sections.plotWorldbookConfigByCharacter[charKey] before the global fallback', () => {
    const sections: Record<string, unknown> = {
      plotWorldbookConfigByCharacter: {
        'char:Alice.png': {
          source: 'manual',
          manualSelection: ['AliceBook'],
          excludeDatabaseGenerated: true,
        },
      },
      plotSettings: {
        plotWorldbookConfig: { source: 'character', manualSelection: ['GlobalBook'] },
      },
      plotWorldbookConfig: { source: 'character', manualSelection: ['TopBook'] },
    };
    const alice = resolvePlotWorldbookReadConfig(sections, 'char:Alice.png');
    expect(alice.sourceMode).toBe('manual');
    expect(alice.manualBookNames).toEqual(['AliceBook']);
    expect(alice.excludeDatabaseGenerated).toBe(true);

    const bob = resolvePlotWorldbookReadConfig(sections, 'char:Bob.png');
    expect(bob.manualBookNames).toEqual(['GlobalBook']);
  });

  it('uses the character-scoped config during a run and seeds it from the fallback when missing', async () => {
    const settings = createInMemorySettings();
    const seenConfigs: WorldbookReadConfig[] = [];
    const collectWorldbookContext = vi.fn(async (config: WorldbookReadConfig) => {
      seenConfigs.push(config);
      return { entries: [], formattedText: 'WB' };
    });
    const worldbookDomain = {
      collectWorldbookContext,
    } as unknown as IWorldbookDomain;
    const handle = createMockHost([{ is_user: false, mes: 'opening' }]);
    const gateway = createMockAiGateway(() => '<plot>done</plot>');
    const service = new PlotDomainService({
      aiGateway: gateway,
      settings,
      host: handle.host,
      worldbookDomain,
    });

    await settings.withWrite(draft => {
      draft.profiles.default!.sections['plotWorldbookConfigByCharacter'] = {
        'char:Alice.png': { source: 'manual', manualSelection: ['AliceBook'] },
      };
      draft.profiles.default!.sections['plotSettings'] = {
        plotWorldbookConfig: { source: 'character', manualSelection: ['GlobalBook'] },
      };
    });

    const result = await service.runPlotProgression({
      userInput: 'go',
      presetOverride: plotPreset('p1', 'P', '{{worldbook}}'),
    });
    expect(result.status).toBe('ok');
    expect(seenConfigs[0]?.manualBookNames).toEqual(['AliceBook']);

    // Seeding: no per-character entry yet — the fallback config is persisted
    // under the current character's key during the run.
    const settings2 = createInMemorySettings();
    await settings2.withWrite(draft => {
      draft.profiles.default!.sections['plotSettings'] = {
        plotWorldbookConfig: { source: 'manual', manualSelection: ['SeedBook'] },
      };
    });
    const service2 = new PlotDomainService({
      aiGateway: gateway,
      settings: settings2,
      host: handle.host,
      worldbookDomain,
    });
    await service2.runPlotProgression({
      userInput: 'go',
      presetOverride: plotPreset('p1', 'P', '{{worldbook}}'),
    });
    const sections2 = settings2.getActiveProfile().sections;
    const byChar = sections2['plotWorldbookConfigByCharacter'] as Record<string, unknown>;
    expect(byChar['char:Alice.png']).toMatchObject({ manualSelection: ['SeedBook'] });
  });
});

describe('PW-02 $1 default excludeDatabaseGenerated=false', () => {
  it('defaults $1 to include database-generated entries while $9 forces exclusion', () => {
    const { full, noDb } = resolvePlotWorldbookReadConfigs({});
    expect(full.excludeDatabaseGenerated).toBe(false);
    expect(noDb.excludeDatabaseGenerated).toBe(true);
    const explicit = resolvePlotWorldbookReadConfigs({
      plotSettings: { plotWorldbookConfig: { excludeDatabaseGenerated: true } },
    });
    expect(explicit.full.excludeDatabaseGenerated).toBe(true);
    expect(explicit.noDb.excludeDatabaseGenerated).toBe(true);
  });
});

describe('PW-01 $5 summary index priority and format', () => {
  it('strictly prioritizes 纪要表 over 总体大纲 regardless of sheet order, in compact 2-column format', () => {
    const outline = makeSheet('sheet_outline', '总体大纲', 0, ['row_id', '大纲内容'], [['1', 'OUTLINE-SECRET']]);
    const chronicle = makeSheet('sheet_chronicle', '纪要表', 1, ['row_id', '编码索引', '概要', '纪要正文'], [
      ['1', 'AM0001', '第一次相遇', 'CHRONICLE-BODY-SECRET'],
      ['2', 'AM0002', '第二次相遇', 'MORE-BODY'],
    ]);
    const text = formatSummaryIndexFromCatalog(makeCatalog([outline, chronicle]));
    expect(text).toContain('## 表格: 纪要索引');
    expect(text).toContain('- [0] 概要: 第一次相遇 | 编码索引: AM0001');
    expect(text).toContain('- [1] 概要: 第二次相遇 | 编码索引: AM0002');
    expect(text).not.toContain('OUTLINE-SECRET');
    expect(text).not.toContain('CHRONICLE-BODY-SECRET');
  });

  it('falls back to 总结表, then to the 总体大纲 outline format', () => {
    const outline = makeSheet('sheet_outline', '总体大纲', 0, ['row_id', '大纲内容'], [['1', '大纲行']]);
    const summary = makeSheet('sheet_summary', '总结表', 2, ['row_id', '概要', '编码索引'], [['1', '总结概要', 'AM0009']]);
    expect(formatSummaryIndexFromCatalog(makeCatalog([outline, summary]))).toContain(
      '- [0] 概要: 总结概要 | 编码索引: AM0009',
    );
    const outlineOnly = formatSummaryIndexFromCatalog(makeCatalog([outline]));
    expect(outlineOnly).toContain('## 表格: 总体大纲');
    expect(outlineOnly).toContain('- [0] 大纲内容: 大纲行');
  });

  it('preferentially uses the CustomExport-纪要索引 worldbook entry over the catalog', async () => {
    const settings = createInMemorySettings();
    const chronicle = makeSheet('sheet_chronicle', '纪要表', 0, ['row_id', '概要', '编码索引'], [['1', 'CATALOG概要', 'AM0001']]);
    const catalog = makeCatalog([chronicle]);
    const collectWorldbookContext = vi.fn(async () => ({
      entries: [
        {
          bookName: 'StoryBook',
          displayLabel: '纪要索引',
          matchedBy: 'constant' as const,
          entry: {
            uid: 7,
            comment: 'TavernDB-ACU-CustomExport-纪要索引',
            content: 'WB-SUMMARY-INDEX-CONTENT',
            keys: [],
            secondaryKeys: [],
            constant: true,
            enabled: true,
            selective: false,
            order: 1,
            position: 0,
          },
        },
      ],
      formattedText: 'FULL-WB',
    }));
    const worldbookDomain = { collectWorldbookContext } as unknown as IWorldbookDomain;
    const prompts: string[] = [];
    const gateway = createMockAiGateway((req) => {
      prompts.push(req.messages.map(m => m.content).join('\n'));
      return '<plot>done</plot>';
    });
    const service = new PlotDomainService({ aiGateway: gateway, settings, worldbookDomain });
    const result = await service.runPlotProgression({
      userInput: 'go',
      catalog,
      presetOverride: plotPreset('p1', 'P', 'SUMMARY_BEGIN\n$5\nSUMMARY_END'),
    });
    expect(result.status).toBe('ok');
    const joined = prompts.join('\n');
    expect(joined).toContain('WB-SUMMARY-INDEX-CONTENT');
    expect(joined).not.toContain('CATALOG概要');
  });
});

describe('PW-03 retry count and failure distinction', () => {
  it('resolves the default attempt budget to 3', () => {
    expect(resolvePlotMaxAttempts(undefined)).toBe(3);
    expect(resolvePlotMaxAttempts(2)).toBe(2);
    expect(resolvePlotMaxAttempts(0)).toBe(1);
  });

  it('makes exactly 3 attempts by default on API failure and flags apiRetriesExhausted', async () => {
    const gateway = createMockAiGateway(() => {
      throw new Error('transport down');
    });
    const result = await executePlotStages({
      tasks: [
        { id: 't1', name: 'T', enabled: true, stage: 1, order: 0, prompt: 'GO', extractTags: 'plot' },
      ],
      aiGateway: gateway,
      userInput: 'go',
    });
    expect(gateway.calls).toHaveLength(3);
    expect(result.failedStage).toBe(1);
    expect(result.apiRetriesExhausted).toBe(true);
    const taskResult = result.taskResults[0] as unknown as Record<string, unknown>;
    expect(taskResult['apiRetriesExhausted']).toBe(true);
  });

  it('distinguishes content-quality failures from API exhaustion', async () => {
    const gateway = createMockAiGateway(() => 'no tags here');
    const result = await executePlotStages({
      tasks: [
        { id: 't1', name: 'T', enabled: true, stage: 1, order: 0, prompt: 'GO', extractTags: 'plot' },
      ],
      aiGateway: gateway,
      userInput: 'go',
    });
    expect(gateway.calls).toHaveLength(3);
    expect(result.failedStage).toBe(1);
    expect(result.apiRetriesExhausted).toBeUndefined();
    const taskResult = result.taskResults[0] as unknown as Record<string, unknown>;
    expect(taskResult['apiRetriesExhausted']).toBeUndefined();

    // Too-short responses are also content failures, not API exhaustion.
    const shortGateway = createMockAiGateway(() => '<plot>x</plot>');
    const shortResult = await executePlotStages({
      tasks: [
        {
          id: 't1', name: 'T', enabled: true, stage: 1, order: 0,
          prompt: 'GO', extractTags: 'plot', minResponseLength: 100,
        },
      ],
      aiGateway: shortGateway,
      userInput: 'go',
    });
    expect(shortGateway.calls).toHaveLength(3);
    expect(shortResult.apiRetriesExhausted).toBeUndefined();
  });
});

describe('PW-04 template syntax evaluation (zero eval)', () => {
  it('evaluates <random>/<calc>/<max>/<min>/$random: and <if> in task prompts', async () => {
    const prompts: string[] = [];
    const gateway = createMockAiGateway((req) => {
      prompts.push(req.messages.map(m => m.content).join('\n'));
      return '<plot>done</plot>';
    });
    const result = await executePlotStages({
      tasks: [
        {
          id: 't1', name: 'T', enabled: true, stage: 1, order: 0,
          prompt: '<random id="r" min="5" max="5"/>R=$random:r <calc id="c" expr="$random:r + 2"/>C=$calc:c <max id="mx" values="3, $calc:c"/>M=$max:mx',
          extractTags: 'plot',
        },
      ],
      aiGateway: gateway,
      userInput: 'go',
    });
    expect(result.taskResults[0]?.status).toBe('ok');
    expect(prompts.join('\n')).toContain('R=5 C=7 M=7');

    const ifPrompts: string[] = [];
    const ifGateway = createMockAiGateway((req) => {
      ifPrompts.push(req.messages.map(m => m.content).join('\n'));
      return '<plot>done</plot>';
    });
    await executePlotStages({
      tasks: [
        {
          id: 't1', name: 'T', enabled: true, stage: 1, order: 0,
          prompt: '<if seed="进入城门">INSIDE<else>OUTSIDE</if>',
          extractTags: 'plot',
        },
      ],
      aiGateway: ifGateway,
      userInput: '推开酒馆木门，进入城门',
    });
    expect(ifPrompts.join('\n')).toContain('INSIDE');
    expect(ifPrompts.join('\n')).not.toContain('OUTSIDE');
  });

  it('evaluates template syntax in finalSystemDirective', async () => {
    const gateway = createMockAiGateway(() => '<plot>done</plot>');
    const service = new PlotDomainService({ aiGateway: gateway });
    const result = await service.runPlotProgression({
      userInput: 'go',
      presetOverride: plotPreset('p1', 'P', 'GO', {
        finalSystemDirective: '<random id="r" min="3" max="3"/>ROLL=$random:r {{plot}}',
      }),
    });
    expect(result.status).toBe('ok');
    expect(result.finalInjectionText).toContain('ROLL=3');
    // Final-directive {{tag}} placeholders use master's wrapped block form.
    expect(result.finalInjectionText).toContain('<plot>done</plot>');
    expect(result.finalInjectionText).not.toContain('<random');
  });

  it('falls back to the master default SYSTEM_DIRECTIVE when no directive/template is set (PW-05)', async () => {
    const gateway = createMockAiGateway(() => '<plot>done</plot>');
    const service = new PlotDomainService({ aiGateway: gateway });
    const result = await service.runPlotProgression({
      userInput: 'go',
      presetOverride: plotPreset('p1', 'P', 'GO'),
    });
    expect(result.status).toBe('ok');
    expect(result.finalInjectionText).toContain(
      '[SYSTEM_DIRECTIVE: You are a storyteller. The following <plot> block is your absolute script for this turn. You MUST follow the <directive> within it to generate the story.]',
    );
    expect(result.finalInjectionText).toContain('done');
  });
});

describe('PW-06 $7 formatting and contextExcludeRules', () => {
  it('formats $7 with assistant："" style, header prefix, and HTML sanitization', () => {
    const formatted = formatRecentAiMessagesForPlot([
      '第一条 <b>回复</b><br>第二行 &amp; 实体',
      '  第二条回复  ',
    ]);
    expect(formatted).toContain('以下是前文的故事发展（AI输出），给你用作参考：');
    expect(formatted).toContain('assistant："第一条 回复\n第二行 & 实体"');
    expect(formatted).toContain('assistant："第二条回复"');
    expect(formatRecentAiMessagesForPlot([])).toBe('');
    expect(formatRecentAiMessagesForPlot(undefined)).toBe('');
  });

  it('applies contextExcludeRules to $1/$5/$6/$7/$8/$9/$U/$C interpolations', () => {
    const output = interpolatePlotPrompt('A=$8|H=$6|P=$U', {
      userInput: '输入<secret>机密</secret>尾巴',
      previousPlotHistory: '历史<secret>机密</secret>',
      userPersona: '人设<secret>机密</secret>',
      mergedTags: {},
      contextExcludeRules: [{ start: '<secret', end: '</secret>' }],
    });
    expect(output).toBe('A=输入尾巴|H=历史|P=人设');
  });

  it('wraps $1 in <worldbook_context> only when non-empty', () => {
    const withWb = interpolatePlotPrompt('X:$1|Y', {
      userInput: 'go',
      worldbookText: 'LORE',
      mergedTags: {},
    });
    expect(withWb).toBe('X:\n<worldbook_context>\nLORE\n</worldbook_context>\n|Y');
    const withoutWb = interpolatePlotPrompt('X:$1|Y', {
      userInput: 'go',
      mergedTags: {},
    });
    expect(withoutWb).toBe('X:|Y');
  });
});

describe('PW-07 worldbook trigger window', () => {
  it('includes recent user messages and previous-round lastPlotContent tag contents in the match text', async () => {
    const seenMatchTexts: string[] = [];
    const gateway = createMockAiGateway(() => '<plot>done</plot>');
    const result = await executePlotStages({
      tasks: [
        {
          id: 't1', name: 'T', enabled: true, stage: 1, order: 0,
          prompt: 'STATE={{state}}', extractTags: 'plot',
        },
      ],
      aiGateway: gateway,
      userInput: '当前输入',
      recentMessages: ['AI最近回复'],
      recentUserMessages: ['最近用户楼层文本'],
      previousPlotHistory: 'PREV <state>状态关键词城门</state> tail',
      collectWorldbookForTask: async (_task, matchText) => {
        seenMatchTexts.push(matchText);
        return { worldbookText: 'WB' };
      },
    });
    expect(result.taskResults[0]?.status).toBe('ok');
    const matchText = seenMatchTexts.join('\n');
    expect(matchText).toContain('最近用户楼层文本');
    expect(matchText).toContain('AI最近回复');
    expect(matchText).toContain('状态关键词城门');
  });
});

describe('PW-11 deleted preset fallback + binding cleanup', () => {
  it('falls back to the global active preset when the chat-bound preset is deleted', async () => {
    const settings = createInMemorySettings();
    const gateway = createMockAiGateway(() => '<plot>ok</plot>');
    const service = new PlotDomainService({
      aiGateway: gateway,
      settings,
      getChatId: () => 'chat-1',
    });
    await service.upsertPreset(plotPreset('preset_a', 'PresetA', 'a'));
    await service.upsertPreset(plotPreset('preset_b', 'PresetB', 'b'));
    expect(await service.setDefaultPreset('preset_a')).toBe(true);
    expect(await service.setActivePresetForCurrentChat('preset_b')).toBe(true);
    expect(service.getActivePreset().id).toBe('preset_b');

    expect(await service.deletePreset('preset_b')).toBe(true);
    // Falls back to the GLOBAL active preset (PresetA), not the built-in.
    expect(service.getActivePreset().id).toBe('preset_a');
    // Stale binding cleaned up in settings.
    const sections = settings.getActiveProfile().sections;
    const bindings = sections['plotPresetBindingsByChat'] as Record<string, unknown>;
    expect(bindings['chat-1']).toBeUndefined();
  });

  it('falls back to the built-in only when the global active preset is also gone', async () => {
    const settings = createInMemorySettings();
    const gateway = createMockAiGateway(() => '<plot>ok</plot>');
    const service = new PlotDomainService({
      aiGateway: gateway,
      settings,
      getChatId: () => 'chat-1',
    });
    await service.upsertPreset(plotPreset('preset_a', 'PresetA', 'a'));
    expect(await service.setDefaultPreset('preset_a')).toBe(true);
    expect(await service.deletePreset('preset_a')).toBe(true);
    expect(service.getActivePreset().id).toBe('builtin_time_recall');
  });
});

describe('PW-12 role normalization', () => {
  it("normalizes legacy role 'AI' to 'assistant' in tasks and prompt groups", () => {
    const task = normalizePlotTask({
      id: 't1',
      name: 'T',
      prompt: 'GO',
      promptGroup: [
        { role: 'AI', content: '旧式AI段' },
        { role: 'SYSTEM', content: '系统段' },
        { role: 'USER', content: '用户段' },
      ],
      extractTags: 'plot',
    });
    expect(task?.promptGroup?.[0]?.role).toBe('assistant');
    expect(task?.promptGroup?.[1]?.role).toBe('system');
    expect(task?.promptGroup?.[2]?.role).toBe('user');

    const preset = normalizePlotPreset({
      id: 'p1',
      name: 'P',
      promptGroup: [{ role: 'AI', content: '顶层AI段' }],
    });
    expect(preset?.tasks[0]?.promptGroup?.[0]?.role).toBe('assistant');
  });
});
