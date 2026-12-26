/**
 * Wave 3 (W3-B) public-API regression tests — real domain services, no mocks
 * for the behavior under test (settings/table/worldbook/plot + SQLite).
 *
 * Covers: resetAllDefaults credential preservation, Agent APIs on the real
 * `agentWorldbookControl` / `agentPromptTemplateDefaults` keys, manual
 * selection on `manualUpdate` + triggerUpdate targeting, chat/global template
 * presets on `chatTemplateOverrides` + applyTemplateCatalog, plot chat
 * bindings on the top-level sections, runtime restore into the in-memory
 * catalog, passive Agent mode, TT tool-floor exclusion in getStoryContext,
 * SQL error compat + targetSheetKeys enforcement, initGameSession defaults,
 * callAI retry, JSON download revoke delay (>=3000ms), and legacy diagnostic
 * parameter validation.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EpochGuard } from '@core/concurrency';
import type {
  CharacterWorldbookBinding,
  ChatMessageRecord,
  IHostGateway,
  WorldbookEntryRecord,
} from '@core/contracts';
import { resolvePhysicalTableNames } from '@core/sheet-identity';
import { createEmptySheet, type TableCatalog, type TableSheet } from '@core/table-model';
import { SettingsStorageBridge, SqliteEngine, UnifiedChatPersistence } from '@infra';
import { SettingsDomainService, createDefaultApiPreset } from '@domain/settings';
import { TableDomainService } from '@domain/table';
import { WorldbookDomainService } from '@domain/worldbook';
import { PlotDomainService } from '@domain/plot';
import type { AiCompletionRequest, AiCompletionResult, IAiGateway } from '@domain/contracts';
import type { IContinuationDomain, IOptimizationDomain, ISupportAssistantDomain, ITemplateAssistantDomain, IVectorDomain, IVisualizerDomain } from '@domain/m5-contracts';
import type { IRecallDomain } from '@domain/m4-contracts';
import type { IHostEventRouter, IPerformanceTracer, PerformanceSpanRecord, UdbAppServices } from '@app/contracts';
import { createAutoCardUpdaterApi } from '@app/api';
import { JSON_DOWNLOAD_REVOKE_DELAY_MS, triggerJsonDownloadOrReturn } from '@app/api/helpers';

function createSampleCatalog(sheetName = '角色表'): TableCatalog {
  const sheet: TableSheet = createEmptySheet({
    uid: 'sheet_chars',
    name: sheetName,
    headers: ['row_id', '姓名', '等级', '备注'],
    orderNo: 0,
  });
  sheet.content.push([1, '林澈', 10, '主角']);
  sheet.content.push([2, '苏晚', 12, '同行']);
  const extra: TableSheet = createEmptySheet({
    uid: 'sheet_extra',
    name: '额外表',
    headers: ['row_id', '项目'],
    orderNo: 1,
  });
  extra.content.push([1, '甲']);
  return {
    mate: {
      type: 'chatSheets',
      version: 1,
      updateConfigUiSentinel: -1,
      globalInjectionConfig: {
        readableEntryPlacement: { position: 'at_depth_as_system', depth: 2, order: 10000 },
        wrapperPlacement: { position: 'at_depth_as_system', depth: 2, order: 10000 },
      },
    },
    sheet_chars: sheet,
    sheet_extra: extra,
  };
}

function createInMemoryTracer(): IPerformanceTracer {
  const spans: PerformanceSpanRecord[] = [];
  let seq = 0;
  return {
    startSpan(name, meta, runId) {
      const id = `span_${++seq}`;
      const effectiveRunId = runId ?? `run_${seq}`;
      const startedAt = Date.now();
      return {
        id,
        runId: effectiveRunId,
        name,
        startedAt,
        end(extraMeta) {
          const endedAt = Date.now();
          const record: PerformanceSpanRecord = {
            id,
            runId: effectiveRunId,
            name,
            startedAt,
            endedAt,
            durationMs: Math.max(0, endedAt - startedAt),
            ...(meta || extraMeta ? { meta: { ...(meta ?? {}), ...(extraMeta ?? {}) } } : {}),
          };
          spans.push(record);
          return record;
        },
      };
    },
    getRecentSpans(limit) {
      return limit !== undefined && limit > 0 ? spans.slice(-limit) : spans.slice();
    },
    getRun(runId) {
      return spans.filter(s => s.runId === runId);
    },
    clearSpans() {
      spans.length = 0;
    },
  };
}

function createTestHost(initialChatId: string, initialChat: ChatMessageRecord[]) {
  let chatId = initialChatId;
  let chat = initialChat;
  const worldbooks = new Map<string, WorldbookEntryRecord[]>([
    [
      'MainBook',
      [
        {
          uid: 101,
          comment: '魔法系统设定',
          content: '元素魔法需要消耗魔力值。',
          keys: ['魔法'],
          secondaryKeys: [],
          constant: false,
          enabled: false,
          selective: false,
          order: 100,
          position: 'before_char',
        },
      ],
    ],
  ]);
  const host: IHostGateway = {
    isHostReady: () => true,
    getChat: () => chat,
    getChatLength: () => chat.length,
    getChatId: () => chatId,
    getCharacterId: () => 'char_01',
    getUserName: () => 'Tester',
    getPersonaDescription: () => '',
    getCurrentCharacter: () => null,
    getExtensionSettings: () => ({}),
    saveSettingsDebounced: () => {},
    saveChat: async () => true,
    beginCoalescedSaveWindow: () => async () => {},
    onPostChatSave: () => () => {},
    setChatMessages: async () => true,
    deleteLastMessage: async () => true,
    stopGeneration: () => {},
    getRequestHeaders: () => ({}),
    onHostEvent: () => () => {},
    emitHostEvent: () => {},
    isWorldbookAvailable: () => true,
    listWorldbooks: async () => Array.from(worldbooks.keys()),
    resolveRawWorldbookName: async name => (worldbooks.has(name) ? name : null),
    getCharacterWorldbookBinding: async (): Promise<CharacterWorldbookBinding> => ({
      primary: 'MainBook',
      additional: [],
    }),
    getWorldbookEntries: async bookName =>
      (worldbooks.get(bookName) ?? []).map(entry => ({
        ...entry,
        keys: entry.keys.slice(),
        secondaryKeys: entry.secondaryKeys.slice(),
      })),
    setWorldbookEntries: async (bookName, entries) => {
      worldbooks.set(bookName, entries.map(entry => ({ ...entry, keys: entry.keys.slice(), secondaryKeys: entry.secondaryKeys.slice() })));
      return true;
    },
    createWorldbookEntries: async (bookName, entries) => {
      const list = worldbooks.get(bookName) ?? [];
      let nextUid = 500;
      for (const e of entries) {
        list.push({
          uid: e.uid ?? nextUid++,
          comment: e.comment ?? '',
          content: e.content ?? '',
          keys: e.keys ? e.keys.slice() : [],
          secondaryKeys: e.secondaryKeys ? e.secondaryKeys.slice() : [],
          constant: e.constant ?? false,
          enabled: e.enabled ?? true,
          selective: e.selective ?? false,
          order: e.order ?? 100,
          position: e.position ?? 'before_char',
          ...(e.raw ? { raw: { ...e.raw } } : {}),
        });
      }
      worldbooks.set(bookName, list);
      return true;
    },
    deleteWorldbookEntries: async (bookName, uids) => {
      const list = worldbooks.get(bookName) ?? [];
      const drop = new Set(uids.map(String));
      worldbooks.set(bookName, list.filter(entry => !drop.has(String(entry.uid))));
      return true;
    },
    dispose: () => {},
  };
  return {
    host,
    worldbooks,
    setChat: (nextId: string, nextChat: ChatMessageRecord[]) => {
      chatId = nextId;
      chat = nextChat;
    },
  };
}

type AiBehavior = 'success' | 'retry-then-success' | 'fatal';

function createControllableAi(): { ai: IAiGateway; calls: AiCompletionRequest[]; setBehavior(b: AiBehavior): void } {
  const calls: AiCompletionRequest[] = [];
  let behavior: AiBehavior = 'success';
  let retryFailuresDone = 0;
  const ai: IAiGateway = {
    async complete(request): Promise<AiCompletionResult> {
      calls.push(request);
      if (behavior === 'retry-then-success' && retryFailuresDone < 2) {
        retryFailuresDone += 1;
        const error = new Error('429 Too Many Requests') as Error & { status?: number };
        error.status = 429;
        throw error;
      }
      if (behavior === 'fatal') {
        const error = new Error('401 Unauthorized') as Error & { status?: number };
        error.status = 401;
        throw error;
      }
      return {
        content: '{"ok":true}',
        model: 'test-model',
        protocol: 'openai',
        durationMs: 5,
        logId: `log_${calls.length}`,
      };
    },
    async testConnection(preset) {
      return { ok: true, latencyMs: 5, model: preset.model || 'test-model' };
    },
    async fetchOpencodeGoUsage() {
      return null;
    },
    getCallLogs: () => [],
    clearCallLogs: () => {},
    dispose: () => {},
  };
  return {
    ai,
    calls,
    setBehavior(b: AiBehavior): void {
      behavior = b;
      retryFailuresDone = 0;
    },
  };
}

interface TestHarness {
  services: UdbAppServices;
  aiCalls: AiCompletionRequest[];
  setAiBehavior(b: AiBehavior): void;
  worldbooks: Map<string, WorldbookEntryRecord[]>;
  cleanup: () => void;
  seedInitialCatalog: (catalog?: TableCatalog) => Promise<void>;
  flushWrites: () => Promise<void>;
}

async function createTestHarness(seedChat?: ChatMessageRecord[]): Promise<TestHarness> {
  const chat: ChatMessageRecord[] = seedChat ?? [
    { is_user: true, mes: '开始冒险。' },
    { is_user: false, mes: '你站在晨雾弥漫的港口。' },
    { is_user: true, mes: '查看周围。' },
    { is_user: false, mes: '林澈与苏晚正望着远处的灯塔。' },
  ];
  const { host, worldbooks } = createTestHost('chat_wave3_1', chat);
  const storageBridge = new SettingsStorageBridge({ host });
  const sqliteEngine = new SqliteEngine();
  await sqliteEngine.init();
  const persistence = new UnifiedChatPersistence();
  const settings = new SettingsDomainService({ storageBridge });
  await settings.load();
  const { ai, calls, setBehavior } = createControllableAi();
  const epochGuard = new EpochGuard();
  const table = new TableDomainService({ host, persistence, sqliteEngine, settings, aiGateway: ai });
  const worldbook = new WorldbookDomainService({ host, settings, aiGateway: ai });
  const plot = new PlotDomainService({
    aiGateway: ai,
    settings,
    worldbookDomain: worldbook,
    tableDomain: table,
    host,
    getChatId: () => host.getChatId(),
    epochGuard,
  });
  const tracer = createInMemoryTracer();

  const recallStub = {
    getSettings: () => ({
      enabled: false, engine: 'local', mode: 'standalone', replacePlotRecallTasks: false,
      localFixedCount: 0, maxRecallCount: 5, contextAiFloors: 3, provider: 'default_preset',
      batchSize: 5, concurrency: 1, judgeRuns: 1, maxRetries: 1, customDirective: '',
    }),
    isStandaloneActive: () => false,
    isReplacingPlotTasks: () => false,
    shouldPauseVectorAutoRecall: () => false,
    canReplacePlotTask: () => false,
    runRecall: async () => ({ status: 'disabled', engine: 'local', selected: [], codes: [], formattedBlock: '', durationMs: 0 }),
    runForPlotTask: async () => ({
      kind: 'done', rawResponse: '',
      result: { status: 'disabled', engine: 'local', selected: [], codes: [], formattedBlock: '', durationMs: 0 },
    }),
    dispose: () => {},
  } as unknown as IRecallDomain;

  const vectorStub = {
    getConfig: () => ({
      enabled: false, autoRetrieve: false, embeddingEndpoint: '', embeddingApiKey: '',
      embeddingModel: '', rerankEnabled: false, rerankEndpoint: '', rerankApiKey: '',
      rerankModel: '', rerankBatchSize: 10, topK: 5, minScore: 0.5, lexicalWeight: 0.3,
      vectorWeight: 0.7, batchSize: 10,
    }),
    syncChronicleIndex: async () => ({ ok: true, indexedRows: 0, skippedRows: 0, removedRows: 0, mirrorRef: null }),
    search: async () => ({ ok: true, hits: [], durationMs: 0 }),
    getPackRefs: () => [],
    clearScopeCache: () => {},
    dispose: () => {},
  } as unknown as IVectorDomain;

  const optimizationStub = {
    getOptimizationSettings: () => ({
      enabled: true, autoApply: false, parallelCount: 1, minContentLength: 10,
      systemPrompt: '', userPromptTemplate: '',
      decisionGate: { enabled: false, provider: 'default_preset', endpoint: '', apiKey: '', model: '', timeoutMs: 3000, directive: '' },
    }),
    getTokenSavingsSettings: () => ({ enabled: false, autoChronicle: false, concurrency: 1, compressionPreset: '', auditPreset: '' }),
    optimizeContent: async (req: { content: string }) => ({
      status: 'ok', originalContent: req.content,
      candidates: [{ index: 0, content: req.content, model: 'test-model', durationMs: 1 }],
      selectedContent: req.content,
    }),
    getCachedOriginal: () => null,
    restoreCachedOriginal: () => null,
    compressChronicleEntries: async () => ({ status: 'disabled', compressedCount: 0, auditedCount: 0, savedChars: 0, outputs: [] }),
    stopAutoCompression: () => {},
    dispose: () => {},
  } as unknown as IOptimizationDomain;

  const continuationStub = {
    getSession: () => null,
    listSessions: () => [],
    createSession: () => { throw new Error('not implemented in test'); },
    upsertMaterial: () => {},
    listMaterials: () => [],
    planStageOutline: async () => { throw new Error('not implemented in test'); },
    approveOutline: () => {},
    startOrResume: async () => { throw new Error('not implemented in test'); },
    pause: () => null,
    stopAfterInflight: () => null,
    canResume: () => false,
    dispose: () => {},
  } as unknown as IContinuationDomain;

  const templateAssistantStub = {
    compileProposal: () => ({ valid: false, operations: [], previewCatalog: null, errors: [], warnings: [] }),
    proposeChangesFromAi: async () => ({ valid: false, operations: [], previewCatalog: null, errors: [], warnings: [] }),
    applyCompiledProposal: async () => ({ ok: false }),
    dispose: () => {},
  } as unknown as ITemplateAssistantDomain;

  const supportAssistantStub = {
    getSettings: () => ({
      apiSource: 'preset', apiPresetName: '',
      customApiConfig: { url: '', apiKey: '', model: '', customApiFormat: 'openai_compat', maxTokens: 1024, temperature: 0.7 },
      includeDiagnostics: false,
    }),
    listKnowledgeTopics: () => [],
    getKnowledgeArticle: () => null,
    ask: async () => ({ ok: false, reply: '', consultedTopics: [], diagnosticsAttached: false }),
    dispose: () => {},
  } as unknown as ISupportAssistantDomain;

  const visualizerStub = {
    getSourceRevision: () => 0,
    bumpRevision: () => 1,
    getCatalog: () => null,
    updateCell: async () => ({ ok: false, revision: 0 }),
    addRow: async () => ({ ok: false, revision: 0 }),
    deleteRow: async () => ({ ok: false, revision: 0 }),
    addColumn: async () => ({ ok: false, revision: 0 }),
    renameColumn: async () => ({ ok: false, revision: 0 }),
    dropColumn: async () => ({ ok: false, revision: 0 }),
    reorderSheets: async () => ({ ok: false, revision: 0 }),
    exportSheetJson: () => null,
    dispose: () => {},
  } as unknown as IVisualizerDomain;

  const eventRouterStub: IHostEventRouter = {
    start: () => {},
    stop: () => {},
    isRunning: () => false,
    handleChatChanged: async () => {},
    handleGenerationEnded: async () => {},
    handleMessageSent: async () => {},
    handleChatMutated: async () => {},
    dispose: () => {},
  };

  const services: UdbAppServices = {
    host,
    storageBridge,
    sqliteEngine,
    persistence,
    settings,
    ai,
    table,
    worldbook,
    recall: recallStub,
    plot,
    vector: vectorStub,
    optimization: optimizationStub,
    continuation: continuationStub,
    templateAssistant: templateAssistantStub,
    supportAssistant: supportAssistantStub,
    visualizer: visualizerStub,
    tracer,
    eventRouter: eventRouterStub,
    epochGuard,
  };

  const seedInitialCatalog = async (catalog = createSampleCatalog()): Promise<void> => {
    const activeChat = host.getChat();
    persistence.commitSlot(activeChat, 1, '', catalog, {
      source: 'import',
      forceSnapshot: true,
      skipIfUnchanged: false,
    });
    await table.loadChatSession('');
  };

  return {
    services,
    aiCalls: calls,
    setAiBehavior: setBehavior,
    worldbooks,
    seedInitialCatalog,
    flushWrites: async () => {
      await settings.withWrite(() => {});
    },
    cleanup: () => {
      table.dispose();
      worldbook.dispose();
      plot.dispose();
      settings.dispose();
      sqliteEngine.close();
    },
  };
}

describe('W3-B public API fixes', () => {
  const disposers: Array<() => void> = [];
  afterEach(() => {
    while (disposers.length > 0) {
      disposers.pop()?.();
    }
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('resetAllDefaults preserves API presets/keys, locks and sections while resetting form-fill + template defaults', async () => {
    const harness = await createTestHarness();
    disposers.push(harness.cleanup);
    await harness.seedInitialCatalog();
    const created = createAutoCardUpdaterApi(harness.services);
    disposers.push(() => created.dispose());
    const api = created.api;
    const settings = harness.services.settings;

    const preset = createDefaultApiPreset({
      id: 'preset_secret',
      name: 'SecretPreset',
      endpoint: 'https://example.invalid/v1',
      apiKey: 'sk-SECRET-KEY-123',
      model: 'test-model',
    });
    expect((await settings.upsertApiPreset(preset)).ok).toBe(true);
    await settings.withWrite(draft => {
      const profile = draft.profiles[''];
      if (!profile) return;
      profile.activeApiPresetId = 'preset_secret';
      profile.featurePresetIds = { table: 'preset_secret' };
      profile.autoFill = { ...profile.autoFill, floorThreshold: 99, batchSize: 9 };
      profile.activeTemplatePresetName = '测试模板';
      profile.tableUpdateLocks = { 'chat_wave3_1::': { sheet_chars: { v: 2, rowIds: ['1'], colNames: [], cells: [] } } };
      profile.sections['myCustomSection'] = { keep: true };
      profile.sections['charCardPrompt'] = { custom: 'prompt' };
      draft.customTemplates[''] = '{"sheet_x":{}}';
      draft.templatePresets['测试模板'] = { name: '测试模板', templateJson: '{}', updatedAt: 1 };
    });

    expect(await api.resetAllDefaults()).toBe(true);

    const profile = settings.getActiveProfile();
    expect(profile.apiPresets).toHaveLength(1);
    expect(profile.apiPresets[0]?.apiKey).toBe('sk-SECRET-KEY-123');
    expect(profile.activeApiPresetId).toBe('preset_secret');
    expect(profile.featurePresetIds['table']).toBe('preset_secret');
    expect(profile.autoFill.floorThreshold).toBe(3);
    expect(profile.autoFill.batchSize).toBe(3);
    expect(profile.activeTemplatePresetName).toBe('');
    expect(profile.tableUpdateLocks['chat_wave3_1::']?.['sheet_chars']).toBeDefined();
    expect(profile.sections['myCustomSection']).toEqual({ keep: true });
    expect(profile.sections['charCardPrompt']).toBeUndefined();
    expect(settings.getSnapshot().customTemplates['']).toBeUndefined();
    expect(settings.getSnapshot().templatePresets['测试模板']).toBeDefined();
  });

  it('P2-21c resetAllDefaults resets the in-memory catalog to the default template while preserving API presets/keys', async () => {
    const harness = await createTestHarness();
    disposers.push(harness.cleanup);
    await harness.seedInitialCatalog();
    const created = createAutoCardUpdaterApi(harness.services);
    disposers.push(() => created.dispose());
    const api = created.api;
    const settings = harness.services.settings;

    const preset = createDefaultApiPreset({
      id: 'preset_catalog',
      name: 'CatalogPreset',
      endpoint: 'https://example.invalid/v1',
      apiKey: 'sk-CATALOG-KEY-456',
      model: 'test-model',
    });
    expect((await settings.upsertApiPreset(preset)).ok).toBe(true);
    await settings.withWrite(draft => {
      const profile = draft.profiles[''];
      if (!profile) return;
      profile.activeApiPresetId = 'preset_catalog';
      profile.autoFill = { ...profile.autoFill, floorThreshold: 99, batchSize: 9 };
      profile.activeTemplatePresetName = '自定义模板';
      draft.customTemplates[''] = '{"sheet_x":{}}';
    });
    expect(harness.services.table.getCatalog()?.['sheet_chars']).toBeDefined();

    expect(await api.resetAllDefaults()).toBe(true);

    // In-memory catalog synchronized with the reset (same as resetTemplate):
    // the seeded custom sheets are gone and the built-in default sheets apply.
    const catalog = harness.services.table.getCatalog();
    const keys = Object.keys(catalog ?? {}).filter(k => k.startsWith('sheet_'));
    expect(keys).not.toContain('sheet_chars');
    expect(keys).not.toContain('sheet_extra');
    expect(keys).toContain('sheet_dCudvUnH');
    expect(keys.length).toBeGreaterThanOrEqual(8);
    const exported = api.exportTableAsJson() as TableCatalog;
    expect(Object.keys(exported).filter(k => k.startsWith('sheet_'))).toContain('sheet_dCudvUnH');

    // Credentials and the active preset binding survive untouched.
    const profile = settings.getActiveProfile();
    expect(profile.apiPresets).toHaveLength(1);
    expect(profile.apiPresets[0]?.apiKey).toBe('sk-CATALOG-KEY-456');
    expect(profile.activeApiPresetId).toBe('preset_catalog');
    expect(profile.autoFill.floorThreshold).toBe(3);
    expect(profile.autoFill.batchSize).toBe(3);
    expect(profile.activeTemplatePresetName).toBe('');
    expect(settings.getSnapshot().customTemplates['']).toBeUndefined();
  });

  it('Agent APIs round-trip through agentWorldbookControl + agentPromptTemplateDefaults (no dead agentPromptConfig key)', async () => {
    const harness = await createTestHarness();
    disposers.push(harness.cleanup);
    await harness.seedInitialCatalog();
    const created = createAutoCardUpdaterApi(harness.services);
    disposers.push(() => created.dispose());
    const api = created.api;
    const settings = harness.services.settings;

    expect(await api.setAgentContextSettings({ decisionWorldbookCandidateLimit: 20 })).toBe(true);
    let sections = settings.getActiveProfile().sections;
    const control = sections['agentWorldbookControl'] as Record<string, unknown> | undefined;
    expect((control?.['contextSettings'] as Record<string, unknown> | undefined)?.['decisionWorldbookCandidateLimit']).toBe(20);
    expect(sections['agentPromptConfig']).toBeUndefined();
    expect((await api.getAgentContextSettings() as Record<string, number>)['decisionWorldbookCandidateLimit']).toBe(20);

    // Externally-written control segments (what the agent engine / UI read) are visible via the API.
    await settings.withWrite(draft => {
      const profile = draft.profiles[''];
      if (!profile) return;
      const existing = (profile.sections['agentWorldbookControl'] as Record<string, unknown> | undefined) ?? {};
      profile.sections['agentWorldbookControl'] = {
        ...existing,
        mode: 'agent',
        agentDecisionPromptSegments: [{ role: 'system', content: 'EXT-DECISION', deletable: false }],
        agentSkillifyPromptSegments: [{ role: 'system', content: 'EXT-SKILLIFY', deletable: false }],
      };
    });
    expect(((await api.getAgentDecisionPromptSegments()) as Array<{ content: string }>)[0]?.content).toBe('EXT-DECISION');
    expect(((await api.getAgentSkillifyPromptSegments()) as Array<{ content: string }>)[0]?.content).toBe('EXT-SKILLIFY');
    const fullControl = (await api.getAgentWorldbookControl()) as { control: Record<string, unknown> };
    expect(fullControl.control['mode']).toBe('agent');
    expect(fullControl.control['contextSettings']).toBeDefined();
    expect(fullControl.control['agentDecisionPromptSegments']).toEqual([expect.objectContaining({ content: 'EXT-DECISION' })]);

    // Global template defaults have their own section (legacy get/setAgentPromptTemplates semantics).
    expect(api.setAgentPromptTemplates({
      agentDecisionPromptSegments: [{ role: 'system', content: 'GLOBAL-DEC', deletable: true }],
      agentSkillifyPromptSegments: [{ role: 'system', content: 'GLOBAL-SKI', deletable: true }],
    })).toBe(true);
    await harness.flushWrites();
    sections = settings.getActiveProfile().sections;
    const globals = sections['agentPromptTemplateDefaults'] as Record<string, unknown> | undefined;
    expect(globals?.['agentDecisionPromptSegments']).toEqual([expect.objectContaining({ content: 'GLOBAL-DEC' })]);
    expect(((api.getAgentPromptTemplates() as { agentDecisionPromptSegments: Array<{ content: string }> }).agentDecisionPromptSegments)[0]?.content).toBe('GLOBAL-DEC');

    expect(await api.setAgentDecisionPromptSegments([{ role: 'user', content: 'CONTROL-DEC', deletable: true }])).toBe(true);
    const controlAfter = settings.getActiveProfile().sections['agentWorldbookControl'] as Record<string, unknown>;
    expect(controlAfter['agentDecisionPromptSegments']).toEqual([expect.objectContaining({ content: 'CONTROL-DEC' })]);
    expect(controlAfter['mode']).toBe('agent');
  });

  it('manual selection writes sections.manualUpdate and triggerUpdate applies it with in-flight mutex', async () => {
    const harness = await createTestHarness();
    disposers.push(harness.cleanup);
    await harness.seedInitialCatalog();
    const created = createAutoCardUpdaterApi(harness.services);
    disposers.push(() => created.dispose());
    const api = created.api;
    const settings = harness.services.settings;

    const fillStartCb = vi.fn();
    api.registerTableFillStartCallback(fillStartCb);

    let releaseBatch: (() => void) | null = null;
    const runFillBatchSpy = vi.fn(async (_req?: { mode?: string; targetSheetKeys?: readonly string[] }) => {
      if (releaseBatch) {
        await new Promise<void>(resolve => {
          releaseBatch = resolve;
        });
      }
      return { ok: true, epoch: 1, groupsProcessed: 1, results: [] };
    });
    (harness.services.table as unknown as Record<string, unknown>)['runFillBatch'] = runFillBatchSpy;

    expect(await api.setManualSelectedTables(['sheet_chars', 'sheet_missing'])).toBe(true);
    expect(api.getManualSelectedTables()).toEqual({ selectedTables: ['sheet_chars'], hasManualSelection: true });
    await harness.flushWrites();
    const sections = settings.getActiveProfile().sections;
    expect(sections['manualUpdate']).toEqual(expect.objectContaining({ selectedKeys: ['sheet_chars'], hasSelection: true }));
    expect(sections['manualSelectedTables']).toBeUndefined();

    expect(await api.triggerUpdate()).toBe(true);
    expect(runFillBatchSpy).toHaveBeenCalledWith(expect.objectContaining({ mode: 'manual', targetSheetKeys: ['sheet_chars'] }));
    // No duplicate manual fill-start notification from triggerUpdate itself.
    expect(fillStartCb).not.toHaveBeenCalled();

    // In-flight mutex: a concurrent trigger is rejected while a batch runs.
    releaseBatch = () => {};
    const first = api.triggerUpdate();
    const second = await api.triggerUpdate();
    expect(second).toBe(false);
    (releaseBatch as unknown as () => void)();
    releaseBatch = null;
    expect(await first).toBe(true);

    expect(await api.clearManualSelectedTables()).toBe(true);
    await harness.flushWrites();
    runFillBatchSpy.mockClear();
    expect(await api.triggerUpdate()).toBe(true);
    const lastRequest = runFillBatchSpy.mock.calls.at(-1)?.[0] as { targetSheetKeys?: string[] } | undefined;
    expect(lastRequest?.targetSheetKeys).toBeUndefined();
  });

  it('template presets: chat scope writes chatTemplateOverrides + applies catalog without touching globals', async () => {
    const harness = await createTestHarness();
    disposers.push(harness.cleanup);
    await harness.seedInitialCatalog();
    const created = createAutoCardUpdaterApi(harness.services);
    disposers.push(() => created.dispose());
    const api = created.api;
    const settings = harness.services.settings;

    const globalImport = (await api.importTemplateFromData(createSampleCatalog('全局角色表'), {
      presetName: 'G1',
      scope: 'global',
    })) as { success: boolean };
    expect(globalImport.success).toBe(true);
    expect(((await api.switchTemplatePreset('G1', { scope: 'global' })) as { success: boolean }).success).toBe(true);
    expect(settings.getActiveProfile().activeTemplatePresetName).toBe('G1');

    const chatImport = (await api.importTemplateFromData(createSampleCatalog('聊天角色表'), {
      presetName: 'C1',
      scope: 'chat',
    })) as { success: boolean; presetName?: string };
    expect(chatImport.success).toBe(true);
    expect(settings.getActiveProfile().activeTemplatePresetName).toBe('G1');
    expect(settings.getSnapshot().customTemplates['']).toBeUndefined();
    const overrides = settings.getActiveProfile().sections['chatTemplateOverrides'] as Record<string, unknown> | undefined;
    expect(overrides?.['chat_wave3_1']).toBe('C1');

    const chatTemplate = api.getTableTemplate() as Record<string, TableSheet>;
    expect(chatTemplate['sheet_chars']?.name).toBe('聊天角色表');
    const globalTemplate = api.getTableTemplate({ scope: 'global' }) as Record<string, TableSheet>;
    expect(globalTemplate['sheet_chars']?.name).toBe('全局角色表');

    // Destructive switch without confirmation reports blockers and changes nothing.
    const destructiveCatalog = createSampleCatalog('全新表结构');
    (destructiveCatalog as Record<string, unknown>)['sheet_brand_new'] = createEmptySheet({
      uid: 'sheet_brand_new',
      name: '全新表',
      headers: ['row_id', '项目'],
      orderNo: 5,
    });
    delete (destructiveCatalog as Record<string, unknown>)['sheet_extra'];
    await api.importTemplateFromData(destructiveCatalog, { presetName: 'DESTRUCT', scope: 'global' });
    const blocked = (await api.switchTemplatePreset('DESTRUCT', { scope: 'global' })) as { success: boolean; blockers?: string[] };
    expect(blocked.success).toBe(false);
    expect((blocked.blockers ?? []).length).toBeGreaterThan(0);
    expect(settings.getActiveProfile().activeTemplatePresetName).toBe('G1');
    const confirmed = (await api.switchTemplatePreset('DESTRUCT', {
      scope: 'global',
      destructiveChangeConfirmed: true,
    })) as { success: boolean };
    expect(confirmed.success).toBe(true);
    expect(settings.getActiveProfile().activeTemplatePresetName).toBe('DESTRUCT');
  });

  it('plot presets: chat injection writes top-level bindings; global switch clears the chat binding', async () => {
    const harness = await createTestHarness();
    disposers.push(harness.cleanup);
    await harness.seedInitialCatalog();
    const created = createAutoCardUpdaterApi(harness.services);
    disposers.push(() => created.dispose());
    const api = created.api;
    const settings = harness.services.settings;

    await api.importPlotPresetFromData({ name: '剧情A', tasks: [] }, {});
    await api.importPlotPresetFromData({ name: '剧情B', tasks: [] }, {});

    expect(await api.injectPlotPresetToCurrentChat('剧情A')).toBe(true);
    let sections = settings.getActiveProfile().sections;
    const bindings = sections['plotPresetBindingsByChat'] as Record<string, unknown> | undefined;
    const legacyBindings = sections['plotPresetBindings'] as Record<string, unknown> | undefined;
    expect(bindings?.['chat_wave3_1']).toBe('剧情A');
    expect(legacyBindings?.['chat_wave3_1']).toBe('剧情A');
    expect((sections['plotSettings'] as Record<string, unknown> | undefined)?.['plotPresetBindingsByChat']).toBeUndefined();
    expect(api.getCurrentPlotPreset()).toBe('剧情A');

    // PR-36: switchPlotPreset defaults to chat scope (global untouched);
    // an explicit global scope then clears the chat binding.
    expect(await api.switchPlotPreset('剧情B')).toBe(true);
    expect(api.getCurrentPlotPreset()).toBe('剧情B');
    sections = settings.getActiveProfile().sections;
    const bindingsAfter = sections['plotPresetBindingsByChat'] as Record<string, unknown> | undefined;
    expect(bindingsAfter?.['chat_wave3_1']).toBe('剧情B');

    expect(await api.switchPlotPreset('剧情B', { scope: 'global' })).toBe(true);
    expect(api.getCurrentPlotPreset()).toBe('剧情B');
    sections = settings.getActiveProfile().sections;
    const bindingsGlobal = sections['plotPresetBindingsByChat'] as Record<string, unknown> | undefined;
    expect(bindingsGlobal?.['chat_wave3_1']).toBeUndefined();

    const imported = (await api.importPlotPresetFromData({ name: '剧情C', tasks: [] }, { switchTo: true })) as { success: boolean };
    expect(imported.success).toBe(true);
    expect(api.getCurrentPlotPreset()).toBe('剧情C');
  });

  it('restoreTableAsJson / importTableAsJson(persist:false) update the in-memory catalog', async () => {
    const harness = await createTestHarness();
    disposers.push(harness.cleanup);
    await harness.seedInitialCatalog();
    const created = createAutoCardUpdaterApi(harness.services);
    disposers.push(() => created.dispose());
    const api = created.api;

    const replacement = createSampleCatalog();
    (replacement['sheet_chars'] as TableSheet).content[1]![1] = '恢复后的角色';
    expect(await api.restoreTableAsJson(JSON.stringify(replacement))).toBe(true);
    const exported = api.exportTableAsJson() as TableCatalog;
    expect((exported['sheet_chars'] as TableSheet).content[1]?.[1]).toBe('恢复后的角色');
    expect((harness.services.table.getCatalog()?.['sheet_chars'] as TableSheet).content[1]?.[1]).toBe('恢复后的角色');

    const replacement2 = createSampleCatalog();
    (replacement2['sheet_chars'] as TableSheet).content[1]![1] = '二次恢复';
    expect(await api.importTableAsJson(JSON.stringify(replacement2), { persist: false })).toBe(true);
    expect(((api.exportTableAsJson() as TableCatalog)['sheet_chars'] as TableSheet).content[1]?.[1]).toBe('二次恢复');
  });

  it("setAgentWorldbookMode('passive') keeps passive mode and never restores worldbooks", async () => {
    const harness = await createTestHarness();
    disposers.push(harness.cleanup);
    await harness.seedInitialCatalog();
    const created = createAutoCardUpdaterApi(harness.services);
    disposers.push(() => created.dispose());
    const api = created.api;

    const before = harness.worldbooks.get('MainBook')?.map(e => ({ uid: e.uid, enabled: e.enabled, constant: e.constant }));
    const res = (await api.setAgentWorldbookMode('passive', { bookNames: ['MainBook'] })) as { success: boolean; mode: string };
    expect(res.success).toBe(true);
    expect(res.mode).toBe('passive');
    const sections = harness.services.settings.getActiveProfile().sections;
    expect((sections['agentWorldbookControl'] as Record<string, unknown> | undefined)?.['mode']).toBe('passive');
    const after = harness.worldbooks.get('MainBook')?.map(e => ({ uid: e.uid, enabled: e.enabled, constant: e.constant }));
    expect(after).toEqual(before);
    const control = (await api.getAgentWorldbookControl()) as { control: Record<string, unknown> };
    expect(control.control['mode']).toBe('passive');

    const invalid = (await api.setAgentWorldbookMode('bogus')) as { success: boolean };
    expect(invalid.success).toBe(false);
  });

  it('getStoryContext excludes TT role:tool floors even when unhidden', async () => {
    const harness = await createTestHarness([
      { is_user: true, mes: '第一问' },
      { is_user: false, mes: '第一段AI正文' },
      { role: 'tool', is_user: false, is_system: false, mes: 'TOOL-SECRET-OUTPUT' },
      { is_user: true, mes: '第二问' },
      { is_user: false, mes: '第二段AI正文' },
    ]);
    disposers.push(harness.cleanup);
    const created = createAutoCardUpdaterApi(harness.services);
    disposers.push(() => created.dispose());
    const context = created.api.getStoryContext(5) as string;
    expect(context).toContain('第一段AI正文');
    expect(context).toContain('第二段AI正文');
    expect(context).not.toContain('TOOL-SECRET-OUTPUT');
  });

  it('SQL API: legacy error shape/code, read-only capture, targetSheetKeys enforcement', async () => {
    const harness = await createTestHarness();
    disposers.push(harness.cleanup);
    await harness.seedInitialCatalog();
    const created = createAutoCardUpdaterApi(harness.services);
    disposers.push(() => created.dispose());
    const api = created.api;
    const catalog = harness.services.table.getCatalog()!;
    const physical = resolvePhysicalTableNames(catalog).get('sheet_chars')!;

    expect(api.executeSqlQuery!(`DROP TABLE "${physical}"`)).toBeNull();
    const readError = api.getLastSqlApiError() as { method: string; code: string; at: number; timestamp: number } | null;
    expect(readError?.method).toBe('executeSqlQuery');
    expect(readError?.code).toBe('read_only_violation');
    expect(typeof readError?.at).toBe('number');
    expect(readError?.timestamp).toBe(readError?.at);

    const failedMutation = (await api.executeSqlMutation(`INSERT INTO "${physical}" (row_id) VALUES ('not-a-number-row')`)) as { errors: string[] };
    expect(failedMutation.errors.length).toBeGreaterThan(0);
    // Write errors must not overwrite the last READ error.
    expect((api.getLastSqlApiError() as { method: string }).method).toBe('executeSqlQuery');

    const countRows = (): number =>
      ((api.executeSqlQuery!(`SELECT COUNT(*) AS cnt FROM "${physical}"`) as { rows: Array<{ cnt: number }> }).rows[0]?.cnt ?? -1);
    const before = countRows();
    const blocked = (await api.executeSqlMutation(
      `INSERT INTO "${physical}" (row_id, xing_ming, deng_ji, bei_zhu) VALUES (90, '越界', 1, 'x')`,
      undefined,
      { targetSheetKeys: ['sheet_extra'] },
    )) as { errors: string[] };
    expect(blocked.errors.join(' ')).toContain('targetSheetKeys');
    expect(countRows()).toBe(before);

    const allowed = (await api.executeSqlMutation(
      `INSERT INTO "${physical}" (row_id, xing_ming, deng_ji, bei_zhu) VALUES (91, '范围内', 1, 'x')`,
      undefined,
      { targetSheetKeys: ['sheet_chars'] },
    )) as { errors: string[] };
    expect(allowed.errors).toEqual([]);
    expect(countRows()).toBe(before + 1);

    expect(api.queryTableRows!({ tableName: 'no_such_table_xyz' })).toBeNull();
    expect((api.getLastSqlApiError() as { code: string }).code).toBe('table_not_found');
  });

  it('initGameSession builds the default template, warns about missing presetData, and honors resetExistingTableData:false', async () => {
    const harness = await createTestHarness();
    disposers.push(harness.cleanup);
    const created = createAutoCardUpdaterApi(harness.services);
    disposers.push(() => created.dispose());
    const api = created.api;

    const initialized = (await api.initGameSession({ data: { name: '勇者' } })) as {
      success: boolean; templateInjected: boolean; warning: string;
    };
    expect(initialized.success).toBe(true);
    expect(initialized.templateInjected).toBe(true);
    expect(initialized.warning).toContain('presetData');
    const catalog = api.exportTableAsJson() as TableCatalog;
    expect(Object.keys(catalog).filter(k => k.startsWith('sheet_')).length).toBeGreaterThan(0);
    expect(harness.services.settings.getSnapshot().templatePresets['勇者']).toBeDefined();

    // Preserve-existing-rows path keeps seeded rows.
    const harness2 = await createTestHarness();
    disposers.push(harness2.cleanup);
    await harness2.seedInitialCatalog();
    const created2 = createAutoCardUpdaterApi(harness2.services);
    disposers.push(() => created2.dispose());
    const preserved = (await created2.api.initGameSession(
      { name: '勇者二号' },
      { templateData: createSampleCatalog(), presetData: { name: '初始剧情', tasks: [] }, resetExistingTableData: false },
    )) as { success: boolean; templateInjected: boolean; presetLoaded: boolean };
    expect(preserved.success).toBe(true);
    expect(preserved.templateInjected).toBe(true);
    expect(preserved.presetLoaded).toBe(true);
    const exported = created2.api.exportTableAsJson() as TableCatalog;
    expect((exported['sheet_chars'] as TableSheet).content[1]?.[1]).toBe('林澈');
  });

  it('callAI retries transient 429s with backoff and does not retry fatal errors', async () => {
    const harness = await createTestHarness();
    disposers.push(harness.cleanup);
    await harness.seedInitialCatalog();
    const created = createAutoCardUpdaterApi(harness.services);
    disposers.push(() => created.dispose());
    const api = created.api;

    harness.setAiBehavior('retry-then-success');
    const before = harness.aiCalls.length;
    const content = await api.callAI([{ role: 'user', content: 'hi' }]);
    expect(content).toContain('"ok":true');
    expect(harness.aiCalls.length - before).toBe(3);

    harness.setAiBehavior('fatal');
    const beforeFatal = harness.aiCalls.length;
    expect(await api.callAI([{ role: 'user', content: 'hi' }])).toBeNull();
    expect(harness.aiCalls.length - beforeFatal).toBe(1);
  }, 30000);

  it('exportTableAsJson returns {} when unloaded; importCombinedSettings() requires a bundle; diagnostics validate planId', async () => {
    const harness = await createTestHarness();
    disposers.push(harness.cleanup);
    const created = createAutoCardUpdaterApi(harness.services);
    disposers.push(() => created.dispose());
    const api = created.api;

    const exported = api.exportTableAsJson() as Record<string, unknown> | null;
    expect(exported).not.toBeNull();
    expect(Object.keys(exported ?? {})).toEqual([]);

    expect(await api.importCombinedSettings()).toBe(false);
    expect(((await api.commitSeedMigration('')) as { success: boolean }).success).toBe(false);
    expect(((await api.commitSeedMigration(null)) as { success: boolean }).success).toBe(false);
    expect(((await api.rollbackSeedMigration('   ')) as { success: boolean }).success).toBe(false);
    expect(((await api.commitV2Recovery(undefined)) as { success: boolean }).success).toBe(false);
    expect(((await api.prepareSeedMigration('nope')) as { success: boolean }).success).toBe(false);
    expect(((await api.commitSeedMigration('plan-1')) as { success: boolean }).success).toBe(true);
  });

  it('JSON download keeps the object URL alive >= 2000ms (3000ms) on the host document', () => {
    expect(JSON_DOWNLOAD_REVOKE_DELAY_MS).toBeGreaterThanOrEqual(2000);
    vi.useFakeTimers();
    const click = vi.fn();
    const remove = vi.fn();
    const fakeLink = { href: '', download: '', click, remove };
    const fakeDoc = {
      body: {
        appendChild: vi.fn(),
        removeChild: vi.fn(),
      },
      createElement: vi.fn(() => fakeLink),
    };
    const revokeObjectURL = vi.fn();
    vi.stubGlobal('document', fakeDoc);
    vi.stubGlobal('URL', {
      createObjectURL: vi.fn(() => 'blob:fake-url'),
      revokeObjectURL,
    });

    const result = triggerJsonDownloadOrReturn('{"a":1}', 'x.json');
    expect(result).toBe(true);
    expect(click).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1000);
    expect(revokeObjectURL).not.toHaveBeenCalled();
    vi.advanceTimersByTime(JSON_DOWNLOAD_REVOKE_DELAY_MS - 1000);
    expect(revokeObjectURL).toHaveBeenCalledTimes(1);
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:fake-url');
  });
});
