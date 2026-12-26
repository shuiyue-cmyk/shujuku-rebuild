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
import type {
  AiCompletionRequest,
  AiCompletionResult,
  IAiGateway,
} from '@domain/contracts';
import type {
  IContinuationDomain,
  IOptimizationDomain,
  ISupportAssistantDomain,
  ITemplateAssistantDomain,
  IVectorDomain,
  IVisualizerDomain,
} from '@domain/m5-contracts';
import type { IRecallDomain } from '@domain/m4-contracts';
import {
  RUNTIME_GATED_SQL_READ_METHODS,
  type IHostEventRouter,
  type IPerformanceTracer,
  type PerformanceSpanRecord,
  type UdbAppServices,
  type UiLauncherHooks,
} from '@app/contracts';
import {
  ALL_PUBLIC_API_METHOD_NAMES,
  createAutoCardUpdaterApi,
  mountAutoCardUpdaterApi,
} from '@app/api';

function createSampleCatalog(): TableCatalog {
  const sheet: TableSheet = createEmptySheet({
    uid: 'sheet_chars',
    name: '角色表',
    headers: ['row_id', '姓名', '等级', '备注'],
    orderNo: 0,
  });
  sheet.content.push([1, '林澈', 10, '主角']);
  sheet.content.push([2, '苏晚', 12, '同行']);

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
      if (limit !== undefined && limit > 0) {
        return spans.slice(-limit);
      }
      return spans.slice();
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
  const extensionSettings: Record<string, unknown> = {};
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
          enabled: true,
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
    getExtensionSettings: () => extensionSettings,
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
      worldbooks.set(
        bookName,
        entries.map(entry => ({
          ...entry,
          keys: entry.keys.slice(),
          secondaryKeys: entry.secondaryKeys.slice(),
        })),
      );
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
      worldbooks.set(
        bookName,
        list.filter(entry => !drop.has(String(entry.uid))),
      );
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

function createFakeAiGateway(): { ai: IAiGateway; calls: AiCompletionRequest[] } {
  const calls: AiCompletionRequest[] = [];
  const ai: IAiGateway = {
    async complete(request): Promise<AiCompletionResult> {
      calls.push(request);
      return {
        content: JSON.stringify({
          skillName: '魔法消耗规则',
          summary: '元素魔法消耗魔力值。',
          triggers: ['魔法', '魔力'],
        }),
        model: 'test-model',
        protocol: 'openai',
        durationMs: 12,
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
  return { ai, calls };
}

function createStubServices(overrides: Partial<UdbAppServices> & {
  host: IHostGateway;
  storageBridge: SettingsStorageBridge;
  sqliteEngine: SqliteEngine;
  persistence: UnifiedChatPersistence;
  settings: SettingsDomainService;
  ai: IAiGateway;
  table: TableDomainService;
  worldbook: WorldbookDomainService;
  plot: PlotDomainService;
  tracer: IPerformanceTracer;
  epochGuard: EpochGuard;
}): UdbAppServices {
  const recallStub: IRecallDomain = {
    getSettings: () => ({
      enabled: false,
      engine: 'local',
      mode: 'standalone',
      replacePlotRecallTasks: false,
      localFixedCount: 0,
      maxRecallCount: 5,
      contextAiFloors: 3,
      provider: 'default_preset',
      batchSize: 5,
      concurrency: 1,
      judgeRuns: 1,
      maxRetries: 1,
      customDirective: '',
    }),
    isStandaloneActive: () => false,
    isReplacingPlotTasks: () => false,
    shouldPauseVectorAutoRecall: () => false,
    canReplacePlotTask: () => false,
    runRecall: async () => ({
      status: 'disabled',
      engine: 'local',
      selected: [],
      codes: [],
      formattedBlock: '',
      durationMs: 0,
    }),
    runForPlotTask: async () => ({
      kind: 'done',
      rawResponse: '',
      result: {
        status: 'disabled',
        engine: 'local',
        selected: [],
        codes: [],
        formattedBlock: '',
        durationMs: 0,
      },
    }),
    dispose: () => {},
  };

  const vectorStub: IVectorDomain = {
    getConfig: () => ({
      enabled: false,
      autoRetrieve: false,
      embeddingEndpoint: '',
      embeddingApiKey: '',
      embeddingModel: '',
      rerankEnabled: false,
      rerankEndpoint: '',
      rerankApiKey: '',
      rerankModel: '',
      rerankBatchSize: 10,
      topK: 5,
      minScore: 0.5,
      lexicalWeight: 0.3,
      vectorWeight: 0.7,
      batchSize: 10,
    }),
    syncChronicleIndex: async () => ({
      ok: true,
      indexedRows: 0,
      skippedRows: 0,
      removedRows: 0,
      mirrorRef: null,
    }),
    search: async () => ({ ok: true, hits: [], durationMs: 0 }),
    getPackRefs: () => [],
    clearScopeCache: () => {},
    dispose: () => {},
  };

  const stopAutoCompression = vi.fn();
  const optimizationStub: IOptimizationDomain = {
    getOptimizationSettings: () => ({
      enabled: true,
      autoApply: false,
      parallelCount: 1,
      minContentLength: 10,
      systemPrompt: '',
      userPromptTemplate: '',
      decisionGate: {
        enabled: false,
        provider: 'default_preset',
        endpoint: '',
        apiKey: '',
        model: '',
        timeoutMs: 3000,
        directive: '',
      },
    }),
    getTokenSavingsSettings: () => ({
      enabled: false,
      autoChronicle: false,
      concurrency: 1,
      compressionPreset: '',
      auditPreset: '',
    }),
    optimizeContent: async req => ({
      status: 'ok',
      originalContent: req.content,
      candidates: [{ index: 0, content: `${req.content} (optimized)`, model: 'test-model', durationMs: 1 }],
      selectedContent: `${req.content} (optimized)`,
    }),
    getCachedOriginal: () => null,
    restoreCachedOriginal: () => null,
    compressChronicleEntries: async () => ({
      status: 'disabled',
      compressedCount: 0,
      auditedCount: 0,
      savedChars: 0,
      outputs: [],
    }),
    stopAutoCompression,
    dispose: () => {},
  };

  const continuationStub: IContinuationDomain = {
    getSession: () => null,
    listSessions: () => [],
    createSession: () => {
      throw new Error('not implemented in test');
    },
    upsertMaterial: () => {},
    listMaterials: () => [],
    planStageOutline: async () => {
      throw new Error('not implemented in test');
    },
    approveOutline: () => {
      throw new Error('not implemented in test');
    },
    startOrResume: async () => {
      throw new Error('not implemented in test');
    },
    pause: () => null,
    stopAfterInflight: () => null,
    canResume: () => false,
    dispose: () => {},
  };

  const templateAssistantStub: ITemplateAssistantDomain = {
    compileProposal: () => ({ valid: false, operations: [], previewCatalog: null, errors: [], warnings: [] }),
    proposeChangesFromAi: async () => ({ valid: false, operations: [], previewCatalog: null, errors: [], warnings: [] }),
    applyCompiledProposal: async () => ({ ok: false }),
    dispose: () => {},
  };

  const supportAssistantStub: ISupportAssistantDomain = {
    getSettings: () => ({
      apiSource: 'preset',
      apiPresetName: '',
      customApiConfig: {
        url: '',
        apiKey: '',
        model: '',
        customApiFormat: 'openai_compat',
        maxTokens: 1024,
        temperature: 0.7,
      },
      includeDiagnostics: false,
    }),
    listKnowledgeTopics: () => [],
    getKnowledgeArticle: () => null,
    ask: async () => ({ ok: false, reply: '', consultedTopics: [], diagnosticsAttached: false }),
    dispose: () => {},
  };

  const visualizerStub: IVisualizerDomain = {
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
  };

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

  return {
    recall: recallStub,
    vector: vectorStub,
    optimization: optimizationStub,
    continuation: continuationStub,
    templateAssistant: templateAssistantStub,
    supportAssistant: supportAssistantStub,
    visualizer: visualizerStub,
    eventRouter: eventRouterStub,
    ...overrides,
  };
}

interface TestHarness {
  services: UdbAppServices;
  sqliteEngine: SqliteEngine;
  aiCalls: AiCompletionRequest[];
  worldbooks: Map<string, WorldbookEntryRecord[]>;
  cleanup: () => void;
  seedInitialCatalog: (catalog?: TableCatalog) => Promise<void>;
}

async function createTestHarness(seedChat?: ChatMessageRecord[]): Promise<TestHarness> {
  const chat: ChatMessageRecord[] = seedChat ?? [
    { is_user: true, mes: '开始冒险。' },
    { is_user: false, mes: '你站在晨雾弥漫的港口。' },
    { is_user: true, mes: '查看周围。' },
    { is_user: false, mes: '林澈与苏晚正望着远处的灯塔。' },
  ];
  const { host, worldbooks } = createTestHost('chat_parity_1', chat);
  const storageBridge = new SettingsStorageBridge({ host });
  const sqliteEngine = new SqliteEngine();
  await sqliteEngine.init();
  const persistence = new UnifiedChatPersistence();
  const settings = new SettingsDomainService({ storageBridge });
  await settings.load();
  const { ai, calls } = createFakeAiGateway();
  const epochGuard = new EpochGuard();
  const table = new TableDomainService({
    host,
    persistence,
    sqliteEngine,
    settings,
    aiGateway: ai,
  });
  const worldbook = new WorldbookDomainService({
    host,
    settings,
    aiGateway: ai,
  });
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

  const services = createStubServices({
    host,
    storageBridge,
    sqliteEngine,
    persistence,
    settings,
    ai,
    table,
    worldbook,
    plot,
    tracer,
    epochGuard,
  });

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
    sqliteEngine,
    aiCalls: calls,
    worldbooks,
    seedInitialCatalog,
    cleanup: () => {
      table.dispose();
      worldbook.dispose();
      plot.dispose();
      settings.dispose();
      sqliteEngine.close();
    },
  };
}

const LEGACY_INVENTORY: readonly string[] = [
  'registerTableUpdateCallback',
  'unregisterTableUpdateCallback',
  '_notifyTableUpdate',
  'registerTableFillStartCallback',
  'unregisterTableFillStartCallback',
  '_notifyTableFillStart',
  'exportTableAsJson',
  'importTableAsJson',
  'restoreTableAsJson',
  'triggerUpdate',
  'exportTableSnapshotsAtMessages',
  'executeSqlQuery',
  'querySql',
  'queryTableRows',
  'getLastSqlApiError',
  'executeSqlMutation',
  'executeSqlBatch',
  'executeSql',
  'updateCell',
  'updateRow',
  'insertRow',
  'deleteRow',
  'getTableLockState',
  'setTableLockState',
  'clearTableLocks',
  'lockTableRowById',
  'lockTableRow',
  'lockTableCol',
  'lockTableCell',
  'toggleTableRowLock',
  'toggleTableColLock',
  'toggleTableCellLock',
  'getSpecialIndexLockEnabled',
  'setSpecialIndexLockEnabled',
  'openVisualizer',
  'openSettings',
  'manualUpdate',
  'getUpdateConfigParams',
  'setUpdateConfigParams',
  'getManualSelectedTables',
  'setManualSelectedTables',
  'clearManualSelectedTables',
  'getApiPresets',
  'getTableApiPreset',
  'setTableApiPreset',
  'getPlotApiPreset',
  'setPlotApiPreset',
  'saveApiPreset',
  'loadApiPreset',
  'deleteApiPreset',
  'getAgentPromptConfig',
  'getAgentPromptTemplates',
  'setAgentPromptTemplates',
  'resetAgentPromptTemplates',
  'getAgentContextSettings',
  'setAgentContextSettings',
  'resetAgentContextSettings',
  'getAgentDecisionPromptSegments',
  'setAgentDecisionPromptSegments',
  'resetAgentDecisionPromptSegments',
  'getAgentSkillifyPromptSegments',
  'setAgentSkillifyPromptSegments',
  'resetAgentSkillifyPromptSegments',
  'getTemplatePresetNames',
  'switchTemplatePreset',
  'injectTemplatePresetToCurrentChat',
  'importTemplateFromData',
  'getTableTemplate',
  'getPlotPresets',
  'getCurrentPlotPreset',
  'switchPlotPreset',
  'injectPlotPresetToCurrentChat',
  'getPlotPresetDetails',
  'getPlotPresetNames',
  'importPlotPresetFromData',
  'importPlotPresetsFromData',
  'exportAllPlotPresets',
  'initGameSession',
  'getAgentWorldbookControl',
  'setAgentWorldbookMode',
  'clearAgentWorldbookSkillMetas',
  'runAgentWorldbookSkillify',
  'saveAgentWorldbookSkillMeta',
  'deleteAgentWorldbookSkillMeta',
  'skillifyWorldbookEntries',
  'saveWorldbookEntrySkillMeta',
  'deleteWorldbookEntrySkillMeta',
  'syncWorldbookEntries',
  'refreshDataAndWorldbook',
  'reoptimizeMessage',
  'cancelContentOptimization',
  'deleteInjectedEntries',
  'setOutlineEntryEnabled',
  'getWorldbookEntrySkillMeta',
  'listWorldbookSkillMetas',
  'callAI',
  'getStoryContext',
  'importTemplate',
  'exportTemplate',
  'resetTemplate',
  'resetAllDefaults',
  'exportJsonData',
  'importCombinedSettings',
  'exportCombinedSettings',
  'overrideWithTemplate',
  'migrateLegacyVectorIndex',
  'scanSeedPollution',
  'prepareSeedMigration',
  'commitSeedMigration',
  'rollbackSeedMigration',
  'prepareV2Recovery',
  'commitV2Recovery',
  'getRecentPerformanceSpans',
  'getPerformanceRun',
  'clearPerformanceSpans',
];

describe('AutoCardUpdaterAPI External Contract Facade', () => {
  const disposers: Array<() => void> = [];

  afterEach(() => {
    while (disposers.length > 0) {
      disposers.pop()?.();
    }
  });

  it('exposes every single method in the full legacy AutoCardUpdaterAPI inventory with zero duplicates', async () => {
    const harness = await createTestHarness();
    disposers.push(harness.cleanup);

    const duplicates: string[] = [];
    const created = createAutoCardUpdaterApi(harness.services, undefined, {
      onDuplicateKey: (key, group) => duplicates.push(`${group}:${key}`),
    });
    disposers.push(() => created.dispose());

    expect(duplicates).toEqual([]);
    expect(ALL_PUBLIC_API_METHOD_NAMES.length).toBe(LEGACY_INVENTORY.length);
    expect(new Set(ALL_PUBLIC_API_METHOD_NAMES).size).toBe(LEGACY_INVENTORY.length);

    for (const name of LEGACY_INVENTORY) {
      expect(Object.prototype.hasOwnProperty.call(created.api, name)).toBe(true);
      expect(ALL_PUBLIC_API_METHOD_NAMES).toContain(name);
    }
  });

  it('gates executeSqlQuery / querySql / queryTableRows dynamically on SQLite readiness and enforces read-only SQL', async () => {
    const harness = await createTestHarness();
    disposers.push(harness.cleanup);

    const created = createAutoCardUpdaterApi(harness.services);
    disposers.push(() => created.dispose());
    const api = created.api;

    // 1. Before loadChatSession(), all 3 runtime-gated read methods MUST be undefined
    for (const methodName of RUNTIME_GATED_SQL_READ_METHODS) {
      expect(api[methodName]).toBeUndefined();
    }

    // 2. After hydrating & loading session, they become callable functions
    await harness.seedInitialCatalog();
    for (const methodName of RUNTIME_GATED_SQL_READ_METHODS) {
      expect(typeof api[methodName]).toBe('function');
    }

    const catalog = harness.services.table.getCatalog()!;
    const physicalName = resolvePhysicalTableNames(catalog).get('sheet_chars')!;

    // 3. Real SELECT via executeSqlQuery and querySql
    const q1 = api.executeSqlQuery!(`SELECT * FROM "${physicalName}" ORDER BY row_id ASC`) as {
      columns: string[];
      rows: Record<string, unknown>[];
    };
    expect(q1).not.toBeNull();
    expect(q1.rows.length).toBe(2);
    expect(q1.rows[0]?.row_id).toBe(1);

    const q2 = api.querySql!(`SELECT * FROM "${physicalName}" WHERE row_id = ?`, [2]) as {
      rows: Record<string, unknown>[];
    };
    expect(q2.rows.length).toBe(1);
    expect(q2.rows[0]?.row_id).toBe(2);

    // 4. queryTableRows resolves by Chinese name, sheetKey, and physical name with where & limit
    const qrByChinese = api.queryTableRows!({
      tableName: '角色表',
      where: { 姓名: '苏晚' },
      limit: 10,
    }) as { rows: Record<string, unknown>[] };
    expect(qrByChinese.rows.length).toBe(1);

    const qrByKey = api.queryTableRows!({
      sheetKey: 'sheet_chars',
      orderBy: [{ column: 'row_id', direction: 'DESC' }],
      limit: 1,
    }) as { rows: Record<string, unknown>[] };
    expect(qrByKey.rows.length).toBe(1);
    expect(qrByKey.rows[0]?.row_id).toBe(2);

    // 5. Mutating SQL is rejected on read-only endpoints and captured in getLastSqlApiError()
    const rejected = api.executeSqlQuery!(`DROP TABLE "${physicalName}"`);
    expect(rejected).toBeNull();
    const lastErr = api.getLastSqlApiError() as { method: string; message: string } | null;
    expect(lastErr).not.toBeNull();
    expect(lastErr?.method).toBe('executeSqlQuery');

    // 6. executeSql routes read vs mutation; executeSqlBatch supports multi-statement and strictDml
    const routedRead = (await api.executeSql(`SELECT COUNT(*) AS cnt FROM "${physicalName}"`)) as {
      type: string;
      result: { rows: Array<{ cnt: number }> };
    };
    expect(routedRead.type).toBe('query');
    expect(routedRead.result.rows[0]?.cnt).toBe(2);

    const strictDrop = (await api.executeSqlMutation(`DROP TABLE "${physicalName}"`, undefined, {
      strictDml: true,
    })) as { changes: number; errors: string[] };
    expect(strictDrop.errors.length).toBeGreaterThan(0);

    const batchRes = (await api.executeSqlBatch(
      `INSERT INTO "${physicalName}" (row_id, xing_ming, deng_ji, bei_zhu) VALUES (3, '顾宁', 8, '新队友');`,
    )) as { success: boolean; changes: number; errors: string[] };
    expect(batchRes.success).toBe(true);
    expect(batchRes.errors).toEqual([]);

    // 7. When SQLite runtime is closed/unloaded, gated getters immediately return undefined again
    harness.sqliteEngine.close();
    for (const methodName of RUNTIME_GATED_SQL_READ_METHODS) {
      expect(api[methodName]).toBeUndefined();
    }
  });

  it('supports st-acu-visualizer CRUD (1-based rowIndex, Chinese name & sheetKey) and enforces identity locks', async () => {
    const harness = await createTestHarness();
    disposers.push(harness.cleanup);
    await harness.seedInitialCatalog();

    const created = createAutoCardUpdaterApi(harness.services);
    disposers.push(() => created.dispose());
    const api = created.api;

    // Insert row by Chinese table name (stripping legacy option flags);
    // PR-34: success returns the new 1-based data row index (2 seeded -> 3).
    expect(
      await api.insertRow('角色表', {
        姓名: '陆景',
        等级: 15,
        备注: '法师',
        isImportMode: true,
        skipNotify: true,
      }),
    ).toBe(3);

    let exported = api.exportTableAsJson() as TableCatalog;
    let sheet = exported['sheet_chars'] as TableSheet;
    expect(sheet.content.length).toBe(4); // header + 3 rows
    expect(sheet.content[3]?.[1]).toBe('陆景');

    // Update cell (1-based rowIndex = 1 -> first data row 林澈)
    expect(await api.updateCell('角色表', 1, '等级', 20)).toBe(true);
    expect(await api.updateCell('sheet_chars', 1, 3, '升级主角')).toBe(true);
    // Header row (0) and row_id column (0) must be rejected
    expect(await api.updateCell('角色表', 0, '等级', 99)).toBe(false);
    expect(await api.updateCell('角色表', 1, 0, 999)).toBe(false);

    // Update row
    expect(await api.updateRow('sheet_chars', 2, { 等级: 18, 备注: '强化同行' })).toBe(true);
    expect(await api.updateRow('sheet_chars', 2, { row_id: 99 })).toBe(false);

    exported = api.exportTableAsJson() as TableCatalog;
    sheet = exported['sheet_chars'] as TableSheet;
    expect(sheet.content[1]?.[2]).toBe(20);
    expect(sheet.content[1]?.[3]).toBe('升级主角');
    expect(sheet.content[2]?.[2]).toBe(18);
    expect(sheet.content[2]?.[3]).toBe('强化同行');

    // Table locks: row lock (0-based index 0 -> row 1 林澈)
    expect(api.lockTableRow('sheet_chars', 0, true)).toBe(true);
    expect((api.getTableLockState('sheet_chars') as { rows: number[] }).rows).toEqual([0]);
    expect(await api.updateCell('角色表', 1, '等级', 999)).toBe(false);
    expect(await api.deleteRow('角色表', 1)).toBe(false);

    // Column lock (0-based col 1 -> 等级)
    expect(api.lockTableCol('sheet_chars', 1, true)).toBe(true);
    expect(await api.updateCell('角色表', 2, '等级', 999)).toBe(false);

    // Cell lock (0-based row 1 / col 2 -> 苏晚's 备注) blocks both update & deleteRow
    expect(api.lockTableCell('sheet_chars', 1, 2, true)).toBe(true);
    expect(await api.updateCell('角色表', 2, '备注', '篡改')).toBe(false);
    expect(await api.deleteRow('角色表', 2)).toBe(false);

    // Unlock / toggle / lockTableRowById / special index lock
    expect(api.toggleTableRowLock('sheet_chars', 0)).toBe(true);
    expect(api.toggleTableColLock('sheet_chars', 1)).toBe(true);
    expect(api.toggleTableCellLock('sheet_chars', 1, 2)).toBe(true);
    expect(api.lockTableRowById('sheet_chars', '2', true)).toBe(true);
    expect(api.lockTableRowById('sheet_chars', '999', true)).toBe(false);
    expect(api.setSpecialIndexLockEnabled('sheet_chars', true)).toBe(true);
    expect(api.getSpecialIndexLockEnabled('sheet_chars')).toBe(true);

    expect(api.clearTableLocks('sheet_chars')).toBe(true);
    expect(api.getTableLockState('sheet_chars')).toEqual({ rows: [], cols: [], cells: [] });

    // Now deleteRow succeeds on row 3 (陆景)
    expect(await api.deleteRow('角色表', 3)).toBe(true);
    exported = api.exportTableAsJson() as TableCatalog;
    sheet = exported['sheet_chars'] as TableSheet;
    expect(sheet.content.length).toBe(3);

    // exportTableAsJson returns a deep clone
    sheet.content[1]![1] = 'MUTATED_EXTERNALLY';
    const freshExport = api.exportTableAsJson() as TableCatalog;
    expect((freshExport['sheet_chars'] as TableSheet).content[1]?.[1]).toBe('林澈');
  });

  it('coalesces re-entrant table update callbacks conservatively and isolates listener errors', async () => {
    const harness = await createTestHarness();
    disposers.push(harness.cleanup);
    await harness.seedInitialCatalog();

    const created = createAutoCardUpdaterApi(harness.services);
    disposers.push(() => created.dispose());
    const api = created.api;

    const seenPersisted: boolean[] = [];
    let triggeredNested = false;
    const cb = (_data: unknown, meta: { persisted: boolean }) => {
      seenPersisted.push(meta.persisted);
      if (!triggeredNested) {
        triggeredNested = true;
        api._notifyTableUpdate({ persisted: true });
        api._notifyTableUpdate({ persisted: false });
        api._notifyTableUpdate({ persisted: true });
      }
    };
    const throwingCb = () => {
      throw new Error('boom');
    };
    const fillCb = vi.fn();

    api.registerTableUpdateCallback(throwingCb);
    api.registerTableUpdateCallback(cb);
    api.registerTableFillStartCallback(fillCb);

    api._notifyTableUpdate({ persisted: true });
    // First delivery + ONE coalesced follow-up downgraded to persisted=false
    expect(seenPersisted).toEqual([true, false]);

    api._notifyTableFillStart();
    expect(fillCb).toHaveBeenCalledTimes(1);

    api.unregisterTableUpdateCallback(cb);
    api.unregisterTableFillStartCallback(fillCb);
    api._notifyTableUpdate({ persisted: true });
    api._notifyTableFillStart();
    expect(seenPersisted.length).toBe(2);
    expect(fillCb).toHaveBeenCalledTimes(1);
  });

  it('replays historical snapshots via exportTableSnapshotsAtMessages and handles import/restore', async () => {
    const harness = await createTestHarness();
    disposers.push(harness.cleanup);
    await harness.seedInitialCatalog(); // committed at floor 1

    const created = createAutoCardUpdaterApi(harness.services);
    disposers.push(() => created.dispose());
    const api = created.api;

    // Commit a mutation at floor 3
    await harness.services.table.insertRow('sheet_chars', [3, '顾宁', 7, 'floor3'], 3);

    const history = (await api.exportTableSnapshotsAtMessages([1, 3, 1])) as {
      success: true;
      snapshots: Array<{ messageIndex: number; data: TableCatalog }>;
    };
    expect(history.success).toBe(true);
    expect(history.snapshots.map(s => s.messageIndex)).toEqual([1, 3]);
    expect((history.snapshots[0]!.data['sheet_chars'] as TableSheet).content.length).toBe(3);
    expect((history.snapshots[1]!.data['sheet_chars'] as TableSheet).content.length).toBe(4);

    const invalid = (await api.exportTableSnapshotsAtMessages([-1])) as { success: false; code: string };
    expect(invalid.success).toBe(false);
    expect(invalid.code).toBe('invalid_message_indices');

    // Runtime-only restore does not crash and notifies with persisted=false
    const persistedFlags: boolean[] = [];
    api.registerTableUpdateCallback((_d: unknown, m: { persisted: boolean }) => persistedFlags.push(m.persisted));
    const replacement = createSampleCatalog();
    (replacement['sheet_chars'] as TableSheet).content[1]![1] = '恢复角色';
    expect(await api.restoreTableAsJson(JSON.stringify(replacement))).toBe(true);
    expect(persistedFlags).toEqual([false]);
  });

  it('wires settings, UI launchers, presets, worldbook/agent skills, callAI, diagnostics, and clean mount/unmount', async () => {
    const harness = await createTestHarness();
    disposers.push(harness.cleanup);
    await harness.seedInitialCatalog();

    const launcher: UiLauncherHooks = {
      openVisualizer: vi.fn(),
      openSettings: vi.fn(),
    };
    const created = createAutoCardUpdaterApi(harness.services, launcher);
    disposers.push(() => created.dispose());
    const api = created.api;

    // UI launchers
    expect(await api.openVisualizer()).toBe(true);
    expect(await api.openSettings('general')).toBe(true);
    expect(launcher.openVisualizer).toHaveBeenCalledTimes(1);
    expect(launcher.openSettings).toHaveBeenCalledWith('general');

    // Security-hardened API preset public stubs
    expect(api.getApiPresets()).toEqual([]);
    expect(api.getTableApiPreset()).toBe('');
    expect(api.setTableApiPreset('x')).toBe(false);
    expect(api.getPlotApiPreset()).toBe('');
    expect(api.setPlotApiPreset('x')).toBe(false);
    expect(api.saveApiPreset({})).toBe(false);
    expect(api.loadApiPreset('x')).toBe(false);
    expect(api.deleteApiPreset('x')).toBe(false);

    // Update config & manual selected tables (PR-39: setters await the
    // settings write and report its real outcome)
    expect(await api.setUpdateConfigParams({ autoUpdateThreshold: 5, updateBatchSize: 3 })).toBe(true);
    expect(await api.setManualSelectedTables(['sheet_chars', 'sheet_missing'])).toBe(true);
    expect(api.getManualSelectedTables()).toEqual({
      selectedTables: ['sheet_chars'],
      hasManualSelection: true,
    });
    expect(await api.clearManualSelectedTables()).toBe(true);
    expect(api.getManualSelectedTables()).toEqual({ selectedTables: [], hasManualSelection: false });

    // Agent prompt config (10-field structure aligned with d681465c)
    expect(await api.setAgentContextSettings({ decisionWorldbookCandidateLimit: 20 })).toBe(true);
    const updatedAgentCtx = (await api.getAgentContextSettings()) as Record<string, number>;
    expect(updatedAgentCtx['decisionWorldbookCandidateLimit']).toBe(20);
    expect(Object.keys(updatedAgentCtx)).toHaveLength(10);
    expect(await api.resetAgentContextSettings()).toBe(true);
    expect(
      ((await api.getAgentPromptConfig()) as { contextSettings: { decisionWorldbookCandidateLimit: number } })
        .contextSettings.decisionWorldbookCandidateLimit,
    ).toBe(100);

    // Template presets
    const importedTpl = (await api.importTemplateFromData(createSampleCatalog(), {
      presetName: '测试模板',
      scope: 'global',
    })) as { success: boolean; presetName: string };
    expect(importedTpl.success).toBe(true);
    expect(api.getTemplatePresetNames()).toContain('测试模板');
    expect(((await api.switchTemplatePreset('测试模板', { scope: 'global' })) as { success: boolean }).success).toBe(true);
    expect(api.getTableTemplate()).not.toBeNull();

    // Plot presets
    const plotImport = (await api.importPlotPresetFromData(
      { name: '自定义剧情', tasks: [{ id: 't1', name: '任务1', enabled: true, stage: 1, order: 1, prompt: 'test', extractTags: '' }] },
      { switchTo: true },
    )) as { success: boolean; presetName: string };
    expect(plotImport.success).toBe(true);
    expect(api.getPlotPresetNames()).toContain('自定义剧情');
    expect(api.getCurrentPlotPreset()).toBe('自定义剧情');
    expect(api.getPlotPresetDetails('自定义剧情')).not.toBeNull();
    expect((api.exportAllPlotPresets() as unknown[]).length).toBeGreaterThanOrEqual(1);

    // Worldbook & Agent/Skill APIs
    expect(((await api.saveAgentWorldbookSkillMeta('MainBook', 101, {
      skillName: '魔法规则',
      summary: '消耗魔力',
      triggers: ['魔法'],
    })) as { success: boolean }).success).toBe(true);
    const meta = (await api.getWorldbookEntrySkillMeta('MainBook', 101)) as { skillName: string } | null;
    expect(meta?.skillName).toBe('魔法规则');
    expect((await api.listWorldbookSkillMetas(['MainBook']) as unknown[]).length).toBe(1);
    expect(((await api.setAgentWorldbookMode('agent', { bookNames: ['MainBook'] })) as { success: boolean }).success).toBe(true);
    expect(((await api.getAgentWorldbookControl()) as { control: { mode: string } }).control.mode).toBe('agent');
    expect(((await api.setAgentWorldbookMode('disabled', { bookNames: ['MainBook'] })) as { success: boolean }).success).toBe(true);
    expect(await api.syncWorldbookEntries({ targetBook: 'MainBook' })).toBe(true);
    expect(await api.deleteInjectedEntries()).toBe(true);

    // callAI rejects forbidden fields and succeeds on allowed call
    expect(await api.callAI([{ role: 'user', content: 'hi' }], { apiKey: 'steal' })).toBeNull();
    expect(await api.callAI([{ role: 'user', content: 'hi' }], { maxTokens: 128 })).toBeTruthy();
    expect(harness.aiCalls.length).toBe(1);
    expect(api.getStoryContext(1)).toContain('林澈与苏晚');

    // Data admin & udb_v3 compatibility diagnostics
    expect(((await api.prepareV2Recovery()) as { success: boolean; needed: boolean; format: string })).toMatchObject({
      success: true,
      needed: false,
      format: 'udb_v3',
    });
    expect(((await api.scanSeedPollution()) as { success: boolean; polluted: boolean; format: string })).toMatchObject({
      success: true,
      polluted: false,
      format: 'udb_v3',
    });

    // Performance spans
    const span = harness.services.tracer.startSpan('test-op', { ok: true }, 'run_abc');
    span.end();
    expect((api.getRecentPerformanceSpans() as PerformanceSpanRecord[]).length).toBe(1);
    expect((api.getPerformanceRun('run_abc') as PerformanceSpanRecord[]).length).toBe(1);
    expect(api.clearPerformanceSpans()).toBe(true);
    expect((api.getRecentPerformanceSpans() as PerformanceSpanRecord[]).length).toBe(0);

    // Mount & clean unmount restoring prior value
    const fakeWindow: Record<string, unknown> = { AutoCardUpdaterAPI: 'PREVIOUS_VALUE' };
    const unmount = mountAutoCardUpdaterApi(fakeWindow, api);
    expect(fakeWindow['AutoCardUpdaterAPI']).toBe(api);
    unmount();
    expect(fakeWindow['AutoCardUpdaterAPI']).toBe('PREVIOUS_VALUE');
  });

  it('exercises remaining prompt segment, template/plot batch, skillify, optimization, and data-admin methods', async () => {
    const harness = await createTestHarness();
    disposers.push(harness.cleanup);
    await harness.seedInitialCatalog();

    const created = createAutoCardUpdaterApi(harness.services);
    disposers.push(() => created.dispose());
    const api = created.api;

    // Agent prompt templates & segments
    const customSegs = [{ role: 'system', content: 'custom', deletable: true }];
    expect(api.setAgentPromptTemplates({
      agentDecisionPromptSegments: customSegs,
      agentSkillifyPromptSegments: customSegs,
    })).toBe(true);
    expect((api.getAgentPromptTemplates() as { agentDecisionPromptSegments: Array<{ content: string }> }).agentDecisionPromptSegments[0]?.content).toBe('custom');
    expect(api.resetAgentPromptTemplates()).toBe(true);
    expect(await api.setAgentDecisionPromptSegments(customSegs)).toBe(true);
    expect(((await api.getAgentDecisionPromptSegments()) as Array<{ content: string }>)[0]?.content).toBe('custom');
    expect(await api.resetAgentDecisionPromptSegments()).toBe(true);
    expect(await api.setAgentSkillifyPromptSegments(customSegs)).toBe(true);
    expect(((await api.getAgentSkillifyPromptSegments()) as Array<{ content: string }>)[0]?.content).toBe('custom');
    expect(await api.resetAgentSkillifyPromptSegments()).toBe(true);

    // Table lock merge mode
    expect(api.setTableLockState('sheet_chars', { rows: [0] })).toBe(true);
    expect(api.setTableLockState('sheet_chars', { cols: [1] }, { merge: true })).toBe(true);
    const mergedLocks = api.getTableLockState('sheet_chars') as { rows: number[]; cols: number[]; cells: string[] };
    expect(mergedLocks.rows).toContain(0);
    expect(mergedLocks.cols).toContain(1);

    // Persisted importTableAsJson & injectTemplatePresetToCurrentChat
    const importedChat = (await api.importTemplateFromData(createSampleCatalog(), {
      presetName: '聊天模板',
      scope: 'chat',
    })) as { success: boolean };
    expect(importedChat.success).toBe(true);
    expect(((await api.injectTemplatePresetToCurrentChat('聊天模板')) as { success: boolean }).success).toBe(true);
    expect(await api.importTableAsJson(JSON.stringify(createSampleCatalog()))).toBe(true);

    // Batch plot import & initGameSession
    const batchPlot = (await api.importPlotPresetsFromData([
      { name: '批量A', tasks: [] },
      { name: '批量B', tasks: [] },
    ])) as { success: boolean; imported: number; failed: number };
    expect(batchPlot.success).toBe(true);
    expect(batchPlot.imported).toBe(2);
    expect(await api.switchPlotPreset('批量A')).toBe(true);
    expect(await api.injectPlotPresetToCurrentChat('批量B')).toBe(true);
    const gameInit = (await api.initGameSession(
      { name: '勇者角色' },
      { templateData: createSampleCatalog(), presetData: { name: '初始剧情', tasks: [] } },
    )) as { success: boolean; templateInjected: boolean; presetLoaded: boolean };
    expect(gameInit.success).toBe(true);
    expect(gameInit.templateInjected).toBe(true);
    expect(gameInit.presetLoaded).toBe(true);

    // Worldbook skillify, delete/clear, refresh, outline, optimization
    expect(((await api.runAgentWorldbookSkillify({ bookNames: ['MainBook'], uids: [101] })) as { success: boolean }).success).toBe(true);
    expect(((await api.deleteAgentWorldbookSkillMeta('MainBook', 101)) as { success: boolean }).success).toBe(true);
    expect(((await api.clearAgentWorldbookSkillMetas(['MainBook'])) as { success: boolean }).success).toBe(true);
    expect(await api.refreshDataAndWorldbook()).toBe(true);
    expect(await api.setOutlineEntryEnabled(true)).toBe(true);
    expect(await api.reoptimizeMessage(1)).toBe(true);
    expect(api.cancelContentOptimization('user')).toBe(true);

    // Data admin & udb_v3 compatibility stubs (without DOM, export* returns serialized JSON)
    expect(await api.importTemplate({ templateData: createSampleCatalog(), presetName: 'admin_tpl' })).toBe(true);
    const exportedTpl = await api.exportTemplate();
    expect(typeof exportedTpl === 'string' && JSON.parse(exportedTpl)).toBeTruthy();
    const exportedData = await api.exportJsonData();
    expect(typeof exportedData === 'string' && JSON.parse(exportedData)).toBeTruthy();
    const exportedCombined = await api.exportCombinedSettings();
    expect(typeof exportedCombined === 'string' && JSON.parse(exportedCombined)).toBeTruthy();
    expect(await api.importCombinedSettings({ format: 'udb_v3_combined_settings', templatePresets: {} })).toBe(true);
    expect(await api.overrideWithTemplate(createSampleCatalog())).toBe(true);
    expect(await api.resetTemplate()).toBe(true);
    expect(await api.resetAllDefaults()).toBe(true);
    expect(((await api.migrateLegacyVectorIndex()) as { success: boolean; format: string }).format).toBe('udb_v3');
    expect(((await api.prepareSeedMigration()) as { success: boolean; format: string }).format).toBe('udb_v3');
    expect(((await api.commitSeedMigration('p1', { confirm: true })) as { success: boolean; format: string }).format).toBe('udb_v3');
    expect(((await api.rollbackSeedMigration('p1')) as { success: boolean; format: string }).format).toBe('udb_v3');
    expect(((await api.commitV2Recovery('p1', { confirmOrphanDataReplace: true })) as { success: boolean; format: string }).format).toBe('udb_v3');
  });

  it('wires triggerUpdate/manualUpdate to runFillBatch, chat-scoped template presets to ChatMetaStore, and reoptimizeMessage writeback', async () => {
    const harness = await createTestHarness();
    disposers.push(harness.cleanup);
    await harness.seedInitialCatalog();
    const created = createAutoCardUpdaterApi(harness.services);
    disposers.push(() => created.dispose());
    const api = created.api;
    const services = harness.services;
    const runFillBatchSpy = vi.fn(async () => ({ ok: true, epoch: 1, groupsProcessed: 1, results: [] }));
    (services.table as unknown as Record<string, unknown>)['runFillBatch'] = runFillBatchSpy;

    expect(await api.triggerUpdate()).toBe(true);
    expect(runFillBatchSpy).toHaveBeenCalledWith({ mode: 'manual' });
    expect(await api.manualUpdate()).toBe(true);
    expect(runFillBatchSpy).toHaveBeenCalledTimes(2);

    // Chat-scoped template preset writes to sections.chatTemplateOverrides
    // (the key TableDomain/UI actually read) instead of mutating global profile
    const globalBefore = services.settings.getActiveProfile().activeTemplatePresetName;
    await api.importTemplateFromData(createSampleCatalog(), { presetName: 'chat_tpl', scope: 'global' });
    const chatRes = (await api.switchTemplatePreset('chat_tpl', { scope: 'chat' })) as { success: boolean; scope: string };
    expect(chatRes.success).toBe(true);
    expect(chatRes.scope).toBe('chat');
    expect(services.settings.getActiveProfile().activeTemplatePresetName).toBe(globalBefore);
    const overrides = services.settings.getActiveProfile().sections['chatTemplateOverrides'] as Record<string, unknown> | undefined;
    expect(overrides?.['chat_parity_1']).toBe('chat_tpl');

    // reoptimizeMessage writes back selectedContent to chat[idx].mes and saves chat
    const saveSpy = vi.spyOn(services.host, 'saveChat');
    const optSpy = vi.spyOn(services.optimization, 'optimizeContent').mockResolvedValueOnce({
      status: 'ok',
      originalContent: services.host.getChat()[1]?.mes ?? '',
      candidates: [],
      selectedContent: '重新优化后的正文内容',
    });
    expect(await api.reoptimizeMessage(1)).toBe(true);
    expect(optSpy).toHaveBeenCalledTimes(1);
    expect(services.host.getChat()[1]?.mes).toBe('重新优化后的正文内容');
    expect(saveSpy).toHaveBeenCalled();

    // cancelContentOptimization invokes cancelContentOptimization if present
    const cancelSpy = vi.fn();
    (services.optimization as unknown as Record<string, unknown>)['cancelContentOptimization'] = cancelSpy;
    expect(api.cancelContentOptimization('user_stop')).toBe(true);
    expect(cancelSpy).toHaveBeenCalledWith('user_stop');
  });
});
