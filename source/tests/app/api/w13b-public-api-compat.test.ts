/**
 * Wave 13 (W13-B) public-API compatibility tests — real domain services, no
 * mocks for the behavior under test (settings/table/worldbook/plot + SQLite).
 *
 * Covers PR-30 (Chinese column aliases + offset), PR-31/PR-32/PR-33 (strict
 * template/data validation), PR-34 (insertRow index + skipChatSave family),
 * PR-35 (Agent/Skill aliases + legacy fields), PR-36 (switchPlotPreset chat
 * default), PR-38 (single tableUpdated callback + skipNotify), PR-39/PR-40
 * (launcher booleans, settings-write failure reporting, exportTemplate
 * scope, migrateLegacyVectorIndex) and callAI compat (developer role,
 * array content parts, empty response -> null).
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
import { SettingsDomainService } from '@domain/settings';
import { TableDomainService } from '@domain/table';
import { WorldbookDomainService } from '@domain/worldbook';
import { PlotDomainService } from '@domain/plot';
import type { AiCompletionRequest, AiCompletionResult, IAiGateway } from '@domain/contracts';
import type { IContinuationDomain, IOptimizationDomain, ISupportAssistantDomain, ITemplateAssistantDomain, IVectorDomain, IVisualizerDomain } from '@domain/m5-contracts';
import type { IRecallDomain } from '@domain/m4-contracts';
import type { IHostEventRouter, IPerformanceTracer, PerformanceSpanRecord, UdbAppServices, UiLauncherHooks } from '@app/contracts';
import { ALL_PUBLIC_API_METHOD_NAMES, createAutoCardUpdaterApi } from '@app/api';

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

type AiBehavior = 'success' | 'empty';

function createControllableAi(): { ai: IAiGateway; calls: AiCompletionRequest[]; setBehavior(b: AiBehavior): void } {
  const calls: AiCompletionRequest[] = [];
  let behavior: AiBehavior = 'success';
  const ai: IAiGateway = {
    async complete(request): Promise<AiCompletionResult> {
      calls.push(request);
      return {
        content: behavior === 'empty' ? '   ' : '{"ok":true}',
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
    },
  };
}

interface TestHarness {
  services: UdbAppServices;
  aiCalls: AiCompletionRequest[];
  setAiBehavior(b: AiBehavior): void;
  worldbooks: Map<string, WorldbookEntryRecord[]>;
  syncChronicleIndex: ReturnType<typeof vi.fn>;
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
  const { host, worldbooks } = createTestHost('chat_w13b_1', chat);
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

  const syncChronicleIndex = vi.fn(async () => ({
    ok: true, indexedRows: 2, skippedRows: 0, removedRows: 0, mirrorRef: null,
  }));
  const vectorStub = {
    getConfig: () => ({
      enabled: false, autoRetrieve: false, embeddingEndpoint: '', embeddingApiKey: '',
      embeddingModel: '', rerankEnabled: false, rerankEndpoint: '', rerankApiKey: '',
      rerankModel: '', rerankBatchSize: 10, topK: 5, minScore: 0.5, lexicalWeight: 0.3,
      vectorWeight: 0.7, batchSize: 10,
    }),
    syncChronicleIndex: syncChronicleIndex as unknown as IVectorDomain['syncChronicleIndex'],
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
    syncChronicleIndex,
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

function asRecord(value: unknown): Record<string, unknown> {
  return value as Record<string, unknown>;
}

describe('W13-B public API compat', () => {
  const disposers: Array<() => void> = [];
  afterEach(() => {
    while (disposers.length > 0) {
      disposers.pop()?.();
    }
    vi.restoreAllMocks();
  });

  it('PR-30: SQL reads/writes resolve Chinese column names/aliases and always report offset', async () => {
    const harness = await createTestHarness();
    disposers.push(harness.cleanup);
    await harness.seedInitialCatalog();
    const created = createAutoCardUpdaterApi(harness.services);
    disposers.push(() => created.dispose());
    const api = created.api;

    const read = api.executeSqlQuery!(`SELECT 姓名, 等级 FROM 角色表 WHERE 姓名 = '林澈'`) as {
      columns: string[]; rows: Array<Record<string, unknown>>; offset?: number; limit?: number;
    } | null;
    expect(read).not.toBeNull();
    expect(read!.offset).toBe(0);
    expect(read!.limit).toBeUndefined();
    expect(read!.rows).toHaveLength(1);
    expect(read!.rows[0]?.['xing_ming']).toBe('林澈');
    expect(String(read!.rows[0]?.['deng_ji'])).toBe('10');

    const aliased = api.querySql!(`SELECT xing_ming AS 姓名显示 FROM 角色表 ORDER BY row_id ASC`) as {
      rows: Array<Record<string, unknown>>; offset?: number;
    } | null;
    expect(aliased).not.toBeNull();
    expect(aliased!.offset).toBe(0);
    expect(aliased!.rows[0]?.['姓名显示']).toBe('林澈');

    const qualified = api.executeSqlQuery!(`SELECT t.姓名 FROM 角色表 t WHERE t.等级 >= 12`) as {
      rows: Array<Record<string, unknown>>;
    } | null;
    expect(qualified).not.toBeNull();
    expect(qualified!.rows).toHaveLength(1);
    expect(qualified!.rows[0]?.['xing_ming']).toBe('苏晚');

    const catalog = harness.services.table.getCatalog()!;
    const physical = resolvePhysicalTableNames(catalog).get('sheet_chars')!;
    expect(physical).toBeTruthy();

    const updateRes = asRecord(await api.executeSqlMutation(
      `UPDATE 角色表 SET 备注 = '已更新' WHERE 姓名 = '苏晚'`,
    ));
    expect(updateRes['errors']).toEqual([]);
    expect(Number(updateRes['changes'])).toBe(1);

    const insertRes = asRecord(await api.executeSqlBatch(
      `INSERT INTO 角色表 (姓名, 等级, 备注) VALUES ('新同学', 3, '新生');`,
    ));
    expect(insertRes['success']).toBe(true);
    expect(insertRes['errors']).toEqual([]);

    const check = api.queryTableRows!({ tableName: '角色表', where: { 姓名: '新同学' } }) as {
      rows: Array<Record<string, unknown>>; offset?: number;
    } | null;
    expect(check).not.toBeNull();
    expect(check!.offset).toBe(0);
    expect(check!.rows).toHaveLength(1);
  });

  it('PR-30: DDL comment column aliases resolve to physical columns', async () => {
    const harness = await createTestHarness();
    disposers.push(harness.cleanup);
    const catalog = createSampleCatalog();
    const sheet = catalog['sheet_chars'] as TableSheet;
    sheet.sourceData.ddl = [
      'CREATE TABLE characters (',
      '  row_id INTEGER PRIMARY KEY,',
      '  xing_ming TEXT, -- 名字别称',
      '  deng_ji INTEGER,',
      '  bei_zhu TEXT',
      ');',
    ].join('\n');
    await harness.seedInitialCatalog(catalog);
    const created = createAutoCardUpdaterApi(harness.services);
    disposers.push(() => created.dispose());
    const api = created.api;

    const read = api.executeSqlQuery!(`SELECT 名字别称 FROM 角色表 WHERE row_id = 1`) as {
      rows: Array<Record<string, unknown>>;
    } | null;
    expect(read).not.toBeNull();
    expect(read!.rows[0]?.['xing_ming']).toBe('林澈');
  });

  it('PR-33: importTableAsJson/restoreTableAsJson reject empty catalogs without touching live tables', async () => {
    const harness = await createTestHarness();
    disposers.push(harness.cleanup);
    await harness.seedInitialCatalog();
    const created = createAutoCardUpdaterApi(harness.services);
    disposers.push(() => created.dispose());
    const api = created.api;

    expect(await api.importTableAsJson('{"mate":{}}')).toBe(false);
    expect(await api.restoreTableAsJson('{"mate":{},"sheet_bad":{"content":123}}')).toBe(false);
    expect(await api.importTableAsJson('{"sheet_only":{"name":"x"}}')).toBe(false);

    const exported = api.exportTableAsJson() as TableCatalog;
    expect(Object.keys(exported).filter(k => k.startsWith('sheet_')).sort()).toEqual(['sheet_chars', 'sheet_extra']);
    expect((exported['sheet_chars'] as TableSheet).content).toHaveLength(3);
  });

  it('PR-34: insertRow returns the 1-based row index; skipChatSave family skips saveChat', async () => {
    const harness = await createTestHarness();
    disposers.push(harness.cleanup);
    await harness.seedInitialCatalog();
    const created = createAutoCardUpdaterApi(harness.services);
    disposers.push(() => created.dispose());
    const api = created.api;
    const saveSpy = vi.spyOn(harness.services.host, 'saveChat');

    // Normal insert returns new 1-based data row index (2 seeded rows -> 3).
    expect(await api.insertRow('角色表', { 姓名: '陆景', 等级: 15, 备注: '法师' })).toBe(3);

    // Row-data skipChatSave: stripped from columns, no saveChat, still indexed.
    saveSpy.mockClear();
    expect(await api.insertRow('角色表', { 姓名: '沈青', 等级: 7, 备注: '弓手', skipChatSave: true })).toBe(4);
    expect(saveSpy).not.toHaveBeenCalled();
    let exported = api.exportTableAsJson() as TableCatalog;
    expect((exported['sheet_chars'] as TableSheet).content[4]?.[1]).toBe('沈青');

    // Options-object isImportMode also skips the chat save.
    saveSpy.mockClear();
    expect(await api.insertRow({ tableName: '角色表', data: { 姓名: '白芷', 等级: 2, 备注: '医师' }, isImportMode: true })).toBe(5);
    expect(saveSpy).not.toHaveBeenCalled();

    // Row-data skipSave on updateRow.
    saveSpy.mockClear();
    expect(await api.updateRow('角色表', 1, { 等级: 99, skipSave: true })).toBe(true);
    expect(saveSpy).not.toHaveBeenCalled();
    exported = api.exportTableAsJson() as TableCatalog;
    expect((exported['sheet_chars'] as TableSheet).content[1]?.[2]).toBe(99);

    // Unknown column still fails the whole call with `false`.
    expect(await api.insertRow('角色表', { 不存在列: 'x' })).toBe(false);
  });

  it('PR-38: SQL mutations fire exactly one tableUpdated callback; skipNotify fires none', async () => {
    const harness = await createTestHarness();
    disposers.push(harness.cleanup);
    await harness.seedInitialCatalog();
    const created = createAutoCardUpdaterApi(harness.services);
    disposers.push(() => created.dispose());
    const api = created.api;
    const callback = vi.fn();
    api.registerTableUpdateCallback(callback);

    const mutation = asRecord(await api.executeSqlMutation(`UPDATE 角色表 SET 备注 = '通知检查' WHERE 姓名 = '林澈'`));
    expect(mutation['errors']).toEqual([]);
    expect(callback).toHaveBeenCalledTimes(1);

    callback.mockClear();
    const silent = asRecord(await api.executeSqlMutation(
      `UPDATE 角色表 SET 备注 = '静默' WHERE 姓名 = '林澈'`,
      undefined,
      { skipNotify: true },
    ));
    expect(silent['errors']).toEqual([]);
    expect(callback).not.toHaveBeenCalled();

    callback.mockClear();
    const batch = asRecord(await api.executeSqlBatch(`INSERT INTO 角色表 (姓名, 等级, 备注) VALUES ('批处理', 1, 'b');`));
    expect(batch['success']).toBe(true);
    expect(callback).toHaveBeenCalledTimes(1);

    callback.mockClear();
    const silentBatch = asRecord(await api.executeSqlBatch(
      `INSERT INTO 角色表 (姓名, 等级, 备注) VALUES ('批处理二', 1, 'b');`,
      { skipNotify: true },
    ));
    expect(silentBatch['success']).toBe(true);
    expect(callback).not.toHaveBeenCalled();
  });

  it('PR-31: overrideWithTemplate validates structure, targets latest AI floor, preserves non-template sheets', async () => {
    const harness = await createTestHarness();
    disposers.push(harness.cleanup);
    await harness.seedInitialCatalog();
    const created = createAutoCardUpdaterApi(harness.services);
    disposers.push(() => created.dispose());
    const api = created.api;

    expect(await api.overrideWithTemplate({ hello: 'world' })).toBe(false);
    expect(await api.overrideWithTemplate('{"mate":{"type":"chatSheets"},"sheet_x":{"content":[["row_id"]]}}')).toBe(false);
    let exported = api.exportTableAsJson() as TableCatalog;
    expect((exported['sheet_chars'] as TableSheet).content).toHaveLength(3);

    const templateOnly = createSampleCatalog();
    delete (templateOnly as Record<string, unknown>)['sheet_extra'];
    expect(await api.overrideWithTemplate(templateOnly)).toBe(true);
    exported = api.exportTableAsJson() as TableCatalog;
    // Template sheet is header-only...
    expect((exported['sheet_chars'] as TableSheet).content).toHaveLength(1);
    // ...while the non-template sheet keeps its local data.
    expect((exported['sheet_extra'] as TableSheet).content).toHaveLength(2);
    expect((exported['sheet_extra'] as TableSheet).content[1]?.[1]).toBe('甲');
  });

  it('PR-31: overrideWithTemplate refuses chats without an AI floor', async () => {
    const harness = await createTestHarness([
      { is_user: true, mes: '只有用户消息' },
      { is_user: true, mes: '仍然只有用户消息' },
    ]);
    disposers.push(harness.cleanup);
    const created = createAutoCardUpdaterApi(harness.services);
    disposers.push(() => created.dispose());
    const api = created.api;
    expect(await api.overrideWithTemplate(createSampleCatalog())).toBe(false);
  });

  it('PR-32: importTemplateFromData validates structure and honors dataMode/conflictPolicy', async () => {
    const harness = await createTestHarness();
    disposers.push(harness.cleanup);
    await harness.seedInitialCatalog();
    const created = createAutoCardUpdaterApi(harness.services);
    disposers.push(() => created.dispose());
    const api = created.api;
    const settings = harness.services.settings;

    const invalid = asRecord(await api.importTemplateFromData({ foo: 1 }, { scope: 'global' }));
    expect(invalid['success']).toBe(false);
    expect(String(invalid['message'])).toContain('mate');

    // Destructive chat import is blocked before any writes.
    const destructive = createSampleCatalog();
    delete (destructive as Record<string, unknown>)['sheet_extra'];
    const blocked = asRecord(await api.importTemplateFromData(destructive, { presetName: 'DROPX', scope: 'chat' }));
    expect(blocked['success']).toBe(false);
    expect(Array.isArray(blocked['blockers']) && (blocked['blockers'] as unknown[]).length > 0).toBe(true);
    expect(api.getTemplatePresetNames()).not.toContain('DROPX');
    let exported = api.exportTableAsJson() as TableCatalog;
    expect(exported['sheet_extra']).toBeDefined();

    const confirmed = asRecord(await api.importTemplateFromData(destructive, {
      presetName: 'DROPX',
      scope: 'chat',
      destructiveChangeConfirmed: true,
    }));
    expect(confirmed['success']).toBe(true);
  });

  it('PR-32: seed preserves runtime rows, replace overwrites, merge honors conflict policies', async () => {
    // seed
    {
      const harness = await createTestHarness();
      disposers.push(harness.cleanup);
      await harness.seedInitialCatalog();
      const created = createAutoCardUpdaterApi(harness.services);
      disposers.push(() => created.dispose());
      const api = created.api;
      const tpl = createSampleCatalog();
      (tpl['sheet_chars'] as TableSheet).content = [['row_id', '姓名', '等级', '备注'], [9, '模板人', 1, 't']];
      const res = asRecord(await api.importTemplateFromData(tpl, { presetName: 'SEED1', scope: 'chat', dataMode: 'seed' }));
      expect(res['success']).toBe(true);
      expect(res['dataMode']).toBe('seed');
      const exported = api.exportTableAsJson() as TableCatalog;
      expect((exported['sheet_chars'] as TableSheet).content[1]?.[1]).toBe('林澈');
    }
    // replace
    {
      const harness = await createTestHarness();
      disposers.push(harness.cleanup);
      await harness.seedInitialCatalog();
      const created = createAutoCardUpdaterApi(harness.services);
      disposers.push(() => created.dispose());
      const api = created.api;
      const tpl = createSampleCatalog();
      (tpl['sheet_chars'] as TableSheet).content = [['row_id', '姓名', '等级', '备注'], [9, '模板人', 1, 't']];
      const res = asRecord(await api.importTemplateFromData(tpl, { presetName: 'REPL1', scope: 'chat', dataMode: 'replace' }));
      expect(res['success']).toBe(true);
      expect(res['dataMode']).toBe('replace');
      const exported = api.exportTableAsJson() as TableCatalog;
      expect((exported['sheet_chars'] as TableSheet).content[1]?.[1]).toBe('模板人');
    }
    // merge keep-current (default policy)
    {
      const harness = await createTestHarness();
      disposers.push(harness.cleanup);
      await harness.seedInitialCatalog();
      const created = createAutoCardUpdaterApi(harness.services);
      disposers.push(() => created.dispose());
      const api = created.api;
      const tpl = createSampleCatalog();
      (tpl['sheet_extra'] as TableSheet).content = [['row_id', '项目']];
      (tpl['sheet_chars'] as TableSheet).content = [
        ['row_id', '姓名', '等级', '备注'],
        [1, '模板改名', 99, 'x'],
        [3, '新行', 5, 'n'],
      ];
      const res = asRecord(await api.importTemplateFromData(tpl, {
        presetName: 'MERGE1',
        scope: 'chat',
        dataMode: 'merge',
      }));
      expect(res['success']).toBe(true);
      expect(res['conflictPolicy']).toBe('keep-current');
      expect(Array.isArray(res['conflicts']) && (res['conflicts'] as unknown[]).length).toBe(1);
      const exported = api.exportTableAsJson() as TableCatalog;
      const rows = (exported['sheet_chars'] as TableSheet).content;
      expect(rows[1]?.[1]).toBe('林澈');
      expect(rows[1]?.[2]).toBe(10);
      expect(rows.some(row => row[1] === '新行')).toBe(true);
    }
    // merge template-wins
    {
      const harness = await createTestHarness();
      disposers.push(harness.cleanup);
      await harness.seedInitialCatalog();
      const created = createAutoCardUpdaterApi(harness.services);
      disposers.push(() => created.dispose());
      const api = created.api;
      const tpl = createSampleCatalog();
      (tpl['sheet_extra'] as TableSheet).content = [['row_id', '项目']];
      (tpl['sheet_chars'] as TableSheet).content = [
        ['row_id', '姓名', '等级', '备注'],
        [1, '模板改名', 99, 'x'],
      ];
      const res = asRecord(await api.importTemplateFromData(tpl, {
        presetName: 'MERGE2',
        scope: 'chat',
        dataMode: 'merge',
        conflictPolicy: 'template-wins',
      }));
      expect(res['success']).toBe(true);
      const exported = api.exportTableAsJson() as TableCatalog;
      expect((exported['sheet_chars'] as TableSheet).content[1]?.[1]).toBe('模板改名');
    }
    // merge reject
    {
      const harness = await createTestHarness();
      disposers.push(harness.cleanup);
      await harness.seedInitialCatalog();
      const created = createAutoCardUpdaterApi(harness.services);
      disposers.push(() => created.dispose());
      const api = created.api;
      const tpl = createSampleCatalog();
      (tpl['sheet_extra'] as TableSheet).content = [['row_id', '项目']];
      (tpl['sheet_chars'] as TableSheet).content = [
        ['row_id', '姓名', '等级', '备注'],
        [1, '模板改名', 99, 'x'],
      ];
      const res = asRecord(await api.importTemplateFromData(tpl, {
        presetName: 'MERGE3',
        scope: 'chat',
        dataMode: 'merge',
        conflictPolicy: 'reject',
      }));
      expect(res['success']).toBe(false);
      expect(Array.isArray(res['conflicts']) && (res['conflicts'] as unknown[]).length).toBe(1);
      expect(api.getTemplatePresetNames()).not.toContain('MERGE3');
      const exported = api.exportTableAsJson() as TableCatalog;
      expect((exported['sheet_chars'] as TableSheet).content[1]?.[1]).toBe('林澈');
    }
  });

  it('PR-32: identical seedRows are deduplicated with a structured audit', async () => {
    const harness = await createTestHarness();
    disposers.push(harness.cleanup);
    await harness.seedInitialCatalog();
    const created = createAutoCardUpdaterApi(harness.services);
    disposers.push(() => created.dispose());
    const api = created.api;

    const tpl = createSampleCatalog();
    (tpl['sheet_chars'] as TableSheet).seedRows = [[1, '林澈', 10, '主角']];
    const res = asRecord(await api.importTemplateFromData(tpl, { presetName: 'DEDUP1', scope: 'global' }));
    expect(res['success']).toBe(true);
    const dedup = res['deduplication'] as Array<Record<string, unknown>>;
    expect(dedup).toHaveLength(1);
    expect(dedup[0]?.['sheetKey']).toBe('sheet_chars');
    expect(dedup[0]?.['removedCount']).toBe(1);
    expect(dedup[0]?.['rowIds']).toEqual(['1']);
  });

  it('PR-35: legacy Agent/Skill aliases exist and legacy control fields are exposed', async () => {
    const harness = await createTestHarness();
    disposers.push(harness.cleanup);
    await harness.seedInitialCatalog();
    const created = createAutoCardUpdaterApi(harness.services);
    disposers.push(() => created.dispose());
    const api = created.api;

    expect(typeof api.skillifyWorldbookEntries).toBe('function');
    expect(api.skillifyWorldbookEntries).toBe(api.runAgentWorldbookSkillify);
    expect(api.saveWorldbookEntrySkillMeta).toBe(api.saveAgentWorldbookSkillMeta);
    expect(api.deleteWorldbookEntrySkillMeta).toBe(api.deleteAgentWorldbookSkillMeta);
    expect(ALL_PUBLIC_API_METHOD_NAMES).toContain('skillifyWorldbookEntries');
    expect(ALL_PUBLIC_API_METHOD_NAMES).toContain('saveWorldbookEntrySkillMeta');
    expect(ALL_PUBLIC_API_METHOD_NAMES).toContain('deleteWorldbookEntrySkillMeta');
    expect(new Set(ALL_PUBLIC_API_METHOD_NAMES).size).toBe(ALL_PUBLIC_API_METHOD_NAMES.length);

    const saved = asRecord(await api.saveWorldbookEntrySkillMeta!('MainBook', 101, {
      skillName: '魔法规则',
      summary: '消耗魔力',
      triggers: ['魔法'],
    }));
    expect(saved['success']).toBe(true);
    const meta = asRecord(await api.getWorldbookEntrySkillMeta('MainBook', 101));
    expect(meta['skillName']).toBe('魔法规则');

    const deleted = asRecord(await api.deleteWorldbookEntrySkillMeta!('MainBook', 101));
    expect(deleted['success']).toBe(true);

    const passive = asRecord(await api.setAgentWorldbookMode('passive', { bookNames: ['MainBook'] }));
    expect(passive['success']).toBe(true);
    expect(asRecord(passive['control'])['mode']).toBe('passive');
    expect(asRecord(passive['write'])['updated']).toBe(true);
    expect(passive['result']).toBeDefined();
    expect(passive['takeover']).toBeUndefined();
    expect(passive['restore']).toBeUndefined();

    const agent = asRecord(await api.setAgentWorldbookMode('agent', { bookNames: ['MainBook'] }));
    expect(agent['success']).toBe(true);
    expect(agent['takeover']).toBeDefined();
    expect(asRecord(agent['control'])['mode']).toBe('agent');

    const disabled = asRecord(await api.setAgentWorldbookMode('disabled', { bookNames: ['MainBook'] }));
    expect(disabled['success']).toBe(true);
    expect(disabled['restore']).toBeDefined();

    const controlRes = asRecord(await api.getAgentWorldbookControl());
    expect(controlRes['success']).toBe(true);
    for (const key of ['source', 'bookName', 'entryUid', 'duplicateCount', 'writableBookName', 'reason']) {
      expect(Object.prototype.hasOwnProperty.call(controlRes, key)).toBe(true);
    }
    expect(controlRes['source']).toBe('legacy_settings');
    expect(controlRes['writableBookName']).toBe('MainBook');
    expect(controlRes['duplicateCount']).toBe(0);
  });

  it('PR-36: switchPlotPreset defaults to chat scope; global only on explicit scope', async () => {
    const harness = await createTestHarness();
    disposers.push(harness.cleanup);
    await harness.seedInitialCatalog();
    const created = createAutoCardUpdaterApi(harness.services);
    disposers.push(() => created.dispose());
    const api = created.api;
    const settings = harness.services.settings;

    await api.importPlotPresetFromData({ name: '剧情A', tasks: [] }, {});
    await api.importPlotPresetFromData({ name: '剧情B', tasks: [] }, {});

    expect(await api.switchPlotPreset('剧情B')).toBe(true);
    expect(api.getCurrentPlotPreset()).toBe('剧情B');
    let sections = settings.getActiveProfile().sections;
    const bindings = sections['plotPresetBindingsByChat'] as Record<string, unknown> | undefined;
    expect(bindings?.['chat_w13b_1']).toBe('剧情B');
    const plotSettings = sections['plotSettings'] as Record<string, unknown> | undefined;
    expect(plotSettings?.['lastUsedPresetName']).not.toBe('剧情B');

    expect(await api.switchPlotPreset('剧情A', { scope: 'global' })).toBe(true);
    expect(api.getCurrentPlotPreset()).toBe('剧情A');
    sections = settings.getActiveProfile().sections;
    const bindingsAfter = sections['plotPresetBindingsByChat'] as Record<string, unknown> | undefined;
    expect(bindingsAfter?.['chat_w13b_1']).toBeUndefined();
  });

  it('PR-39: openSettings/openVisualizer propagate the launcher boolean', async () => {
    const harness = await createTestHarness();
    disposers.push(harness.cleanup);
    await harness.seedInitialCatalog();

    const refusing = {
      openVisualizer: async () => false,
      openSettings: async () => false,
    } as unknown as UiLauncherHooks;
    const createdRefusing = createAutoCardUpdaterApi(harness.services, refusing);
    disposers.push(() => createdRefusing.dispose());
    expect(await createdRefusing.api.openVisualizer()).toBe(false);
    expect(await createdRefusing.api.openSettings('general')).toBe(false);

    const accepting = {
      openVisualizer: async () => true,
      openSettings: async () => true,
    } as unknown as UiLauncherHooks;
    const createdAccepting = createAutoCardUpdaterApi(harness.services, accepting);
    disposers.push(() => createdAccepting.dispose());
    expect(await createdAccepting.api.openVisualizer()).toBe(true);
    expect(await createdAccepting.api.openSettings()).toBe(true);

    const legacyVoid = {
      openVisualizer: vi.fn(),
      openSettings: vi.fn(),
    } as unknown as UiLauncherHooks;
    const createdVoid = createAutoCardUpdaterApi(harness.services, legacyVoid);
    disposers.push(() => createdVoid.dispose());
    expect(await createdVoid.api.openVisualizer()).toBe(true);
    expect(await createdVoid.api.openSettings('general')).toBe(true);
  });

  it('PR-39: settings-write failures roll back and return false for config/manual-selection setters', async () => {
    const harness = await createTestHarness();
    disposers.push(harness.cleanup);
    await harness.seedInitialCatalog();
    const created = createAutoCardUpdaterApi(harness.services);
    disposers.push(() => created.dispose());
    const api = created.api;
    const settings = harness.services.settings;

    const beforeThreshold = asRecord(api.getUpdateConfigParams())['autoUpdateThreshold'];
    vi.spyOn(settings, 'withWrite').mockRejectedValueOnce(new Error('保存失败'));
    expect(await api.setUpdateConfigParams({ autoUpdateThreshold: 42 })).toBe(false);
    expect(asRecord(api.getUpdateConfigParams())['autoUpdateThreshold']).toBe(beforeThreshold);

    expect(await api.setUpdateConfigParams({ autoUpdateThreshold: 42 })).toBe(true);
    expect(asRecord(api.getUpdateConfigParams())['autoUpdateThreshold']).toBe(42);

    const beforeSelection = asRecord(api.getManualSelectedTables());
    vi.spyOn(settings, 'withWrite').mockRejectedValueOnce(new Error('保存失败'));
    expect(await api.setManualSelectedTables(['sheet_chars'])).toBe(false);
    expect(asRecord(api.getManualSelectedTables())).toEqual(beforeSelection);

    expect(await api.setManualSelectedTables(['sheet_chars'])).toBe(true);
    expect(asRecord(api.getManualSelectedTables())['selectedTables']).toEqual(['sheet_chars']);

    vi.spyOn(settings, 'withWrite').mockRejectedValueOnce(new Error('保存失败'));
    expect(await api.clearManualSelectedTables()).toBe(false);
    expect(asRecord(api.getManualSelectedTables())['selectedTables']).toEqual(['sheet_chars']);
  });

  it('PR-40: exportTemplate honors scope and migrateLegacyVectorIndex performs a real check', async () => {
    const harness = await createTestHarness();
    disposers.push(harness.cleanup);
    await harness.seedInitialCatalog();
    const created = createAutoCardUpdaterApi(harness.services);
    disposers.push(() => created.dispose());
    const api = created.api;

    await api.importTemplateFromData(createSampleCatalog('全局角色表'), { presetName: 'G1', scope: 'global' });
    await api.switchTemplatePreset('G1', { scope: 'global' });
    await api.importTemplateFromData(createSampleCatalog('聊天角色表'), { presetName: 'C1', scope: 'chat' });

    const globalExport = await api.exportTemplate({ scope: 'global' });
    expect(typeof globalExport).toBe('string');
    const globalJson = JSON.parse(globalExport as string) as Record<string, TableSheet>;
    expect(globalJson['sheet_chars']?.name).toBe('全局角色表');

    const chatExport = await api.exportTemplate({ scope: 'chat' });
    expect(typeof chatExport).toBe('string');
    const chatJson = JSON.parse(chatExport as string) as Record<string, TableSheet>;
    expect(chatJson['sheet_chars']?.name).toBe('聊天角色表');

    const noLegacy = asRecord(await api.migrateLegacyVectorIndex());
    expect(noLegacy['success']).toBe(true);
    expect(noLegacy['needed']).toBe(false);
    expect(noLegacy['skipped']).toBe(true);
    expect(noLegacy['reason']).toBe('no_legacy_vector_index');
    expect(noLegacy['format']).toBe('udb_v3');

    const chat = harness.services.host.getChat();
    (chat[1] as Record<string, unknown>)['TavernDB_ACU_IsolatedData'] = {
      '': { summaryVectorIndexState: { sourceTableKey: 'sheet_chars' } },
    };
    const migrated = asRecord(await api.migrateLegacyVectorIndex());
    expect(migrated['needed']).toBe(true);
    expect(migrated['migrated']).toBe(2);
    expect(harness.syncChronicleIndex).toHaveBeenCalledTimes(1);
  });

  it('callAI: accepts developer role and array content parts; empty response returns null', async () => {
    const harness = await createTestHarness();
    disposers.push(harness.cleanup);
    await harness.seedInitialCatalog();
    const created = createAutoCardUpdaterApi(harness.services);
    disposers.push(() => created.dispose());
    const api = created.api;

    const before = harness.aiCalls.length;
    const reply = await api.callAI([
      { role: 'developer', content: '执行规则' },
      { role: 'user', content: [{ type: 'text', text: '你' }, { type: 'text', text: '好' }] },
    ]);
    expect(reply).toContain('"ok":true');
    expect(harness.aiCalls.length - before).toBe(1);
    const sent = harness.aiCalls[harness.aiCalls.length - 1]!;
    expect(sent.messages[0]?.role).toBe('system');
    expect(sent.messages[0]?.content).toBe('执行规则');
    expect(sent.messages[1]?.content).toBe('你好');

    harness.setAiBehavior('empty');
    expect(await api.callAI([{ role: 'user', content: 'hi' }])).toBeNull();
    harness.setAiBehavior('success');

    expect(await api.callAI([{ role: 'bogus', content: 'hi' }])).toBeNull();
  });
});
