import { afterEach, describe, expect, it } from 'vitest';
import type { ChatMessageRecord, IHostGateway } from '@core/contracts';
import { mapSqlColumnIdentifiers, resolvePhysicalTableName } from '@core/sheet-identity';
import { createEmptySheet, type TableCatalog, type TableSheet } from '@core/table-model';
import type {
  AiCompletionRequest,
  AiCompletionResult,
  IAiGateway,
  ISettingsDomain,
  MutableSettingsDraft,
  ProfileSettingsState,
  SettingsSnapshot,
} from '@domain/contracts';
import type { IWorldbookDomain, WorldbookReadConfig } from '@domain/m4-contracts';
import {
  buildFillGroupPlans,
  buildFlightModeBigSummarySheet,
  buildTableFillMessages,
  extractTableEditBlocks,
  extractTableEditBlocksFromNativeToolCalls,
  getHiddenChronicleRowIdsAfterBigSummaryInsert,
  normalizeFlightModeState,
  parseLegacyFlightTemplateCatalog,
  parseWorldbookReadConfigFromSection,
  resolveDiscardUnauthorizedTableEdits,
  resolveRetainRecentLayers,
  resolveSpecialIndexLocksForScope,
  resolveTableFillMinResponseLength,
  TableDomainService,
  type FlightModeState,
} from '@domain/table';
import {
  SqliteEngine,
  UDB_V3_CHAT_META_FIELD,
  UnifiedChatPersistence,
} from '@infra';

function makeSheet(key: string, name: string, headers: string[], rows: (string | number | null)[][], orderNo = 0): TableSheet {
  const sheet = createEmptySheet({ uid: key, name, headers, orderNo });
  sheet.content.push(...rows);
  return sheet;
}

function createHost(options: {
  chatId: string;
  chat: ChatMessageRecord[];
  chatMetadata?: Record<string, unknown> | null;
  persona?: string;
}): {
  host: IHostGateway;
  setActiveChat: (chatId: string, chat: ChatMessageRecord[]) => void;
  getSaveCalls: () => number;
} {
  let chatId = options.chatId;
  let chat = options.chat;
  let saveCalls = 0;
  const host: IHostGateway = {
    isHostReady: () => true,
    getChat: () => chat,
    getChatLength: () => chat.length,
    getChatId: () => chatId,
    getCharacterId: () => 'char_1',
    getUserName: () => '道友',
    getPersonaDescription: () => options.persona ?? '穿越者林某',
    getCurrentCharacter: () => ({ id: 'char_1', name: '角色', description: '修仙世界', raw: {} }),
    getChatMetadata: () => options.chatMetadata ?? null,
    getExtensionSettings: () => null,
    saveSettingsDebounced: () => {},
    saveChat: async () => {
      saveCalls += 1;
      return true;
    },
    beginCoalescedSaveWindow: () => async () => {},
    onPostChatSave: () => () => {},
    setChatMessages: async () => true,
    deleteLastMessage: async () => true,
    stopGeneration: () => {},
    getRequestHeaders: () => ({}),
    onHostEvent: () => () => {},
    emitHostEvent: () => {},
    isWorldbookAvailable: () => false,
    listWorldbooks: async () => [],
    resolveRawWorldbookName: async () => null,
    getCharacterWorldbookBinding: async () => ({ primary: null, additional: [] }),
    getWorldbookEntries: async () => [],
    setWorldbookEntries: async () => false,
    createWorldbookEntries: async () => false,
    deleteWorldbookEntries: async () => false,
    dispose: () => {},
  };
  return {
    host,
    setActiveChat: (nextId, nextChat) => {
      chatId = nextId;
      chat = nextChat;
    },
    getSaveCalls: () => saveCalls,
  };
}

function createSettings(overrides: Partial<ProfileSettingsState> = {}): {
  settings: ISettingsDomain;
  profile: ProfileSettingsState;
} {
  const profile: ProfileSettingsState = {
    version: 1,
    apiPresets: [],
    activeApiPresetId: '',
    featurePresetIds: {},
    autoFill: {
      enabled: true,
      updateFrequency: 1,
      floorThreshold: 3,
      tokenThreshold: 0,
      minResponseLength: 0,
      skipFloors: 0,
      batchSize: 2,
    },
    activeTemplatePresetName: '',
    tableUpdateLocks: {},
    specialIndexLocks: {},
    sections: {},
    ...overrides,
  };
  const snapshot: SettingsSnapshot = {
    version: 1,
    globalMeta: {
      version: 1,
      activeIsolationCode: '',
      isolationCodeList: [''],
      summaryVectorIndexModeGlobal: false,
      plotEnabledGlobal: false,
      vectorMemoryConfigGlobal: null,
    },
    activeIsolationCode: '',
    profile,
    profiles: { '': profile },
    customTemplates: {},
    templatePresets: {},
    apiPresetRevision: 1,
    migratedFromLegacy: false,
  };
  const settings: ISettingsDomain = {
    load: async () => snapshot,
    getSnapshot: () => snapshot,
    getActiveProfile: () => profile,
    getActiveIsolationCode: () => '',
    withWrite: async mutator => {
      const draft = { profiles: { '': profile as never } } as unknown as MutableSettingsDraft;
      mutator(draft);
      return { ok: true, persisted: true, snapshot };
    },
    resolveApiPreset: (_role, explicit) => {
      if (!explicit) return null;
      return profile.apiPresets.find(p => p.id === explicit || p.name === explicit) ?? null;
    },
    listApiPresets: () => profile.apiPresets,
    upsertApiPreset: async () => ({ ok: true, persisted: true, snapshot }),
    deleteApiPreset: async () => ({ ok: true, persisted: true, snapshot }),
    switchIsolationCode: async () => ({ ok: true, persisted: true, snapshot }),
    listTemplatePresets: () => [],
    upsertTemplatePreset: async () => ({ ok: true, persisted: true, snapshot }),
    deleteTemplatePreset: async () => ({ ok: true, persisted: true, snapshot }),
    getActiveTemplateJson: () => '',
    subscribe: () => () => {},
    dispose: () => {},
  };
  return { settings, profile };
}

function makeAi(
  handler: (req: AiCompletionRequest, callIndex: number) => AiCompletionResult | Promise<AiCompletionResult>,
): { gateway: IAiGateway; requests: AiCompletionRequest[] } {
  const requests: AiCompletionRequest[] = [];
  const gateway: IAiGateway = {
    complete: async req => {
      requests.push(req);
      return handler(req, requests.length - 1);
    },
    testConnection: async () => ({ ok: true, latencyMs: 1, model: 'mock' }),
    fetchOpencodeGoUsage: async () => null,
    getCallLogs: () => [],
    clearCallLogs: () => {},
    dispose: () => {},
  };
  return { gateway, requests };
}

function textResult(content: string): AiCompletionResult {
  return { content, model: 'mock', protocol: 'openai', durationMs: 1, logId: 'log_mock' };
}

function aiChat(floors: number): ChatMessageRecord[] {
  const chat: ChatMessageRecord[] = [{ name: 'System', is_user: false, is_system: true, mes: 'opening' }];
  for (let i = 1; i <= floors; i += 1) {
    chat.push({ name: 'User', is_user: true, mes: `User prompt ${i}` });
    chat.push({ name: 'AI', is_user: false, mes: `AI floor ${i} 突破` });
  }
  return chat;
}

const disposables: Array<{ dispose(): void | Promise<void> }> = [];
function track<T extends { dispose(): void | Promise<void> }>(item: T): T {
  disposables.push(item);
  return item;
}
afterEach(() => {
  while (disposables.length > 0) {
    void disposables.pop()?.dispose();
  }
});

function makeService(options: {
  host: IHostGateway;
  settings?: ISettingsDomain;
  aiGateway?: IAiGateway;
  worldbook?: IWorldbookDomain;
  getLastPlotHistory?: () => string;
}): TableDomainService {
  const engine = track(new SqliteEngine());
  return track(new TableDomainService({
    host: options.host,
    persistence: new UnifiedChatPersistence(),
    sqliteEngine: engine,
    settings: options.settings,
    aiGateway: options.aiGateway,
    worldbook: options.worldbook,
    getLastPlotHistory: options.getLastPlotHistory,
  }));
}

describe('wave2 pure helpers', () => {
  it('maps worldbook source active -> chat and defaults discard/min-length/retain canonically', () => {
    expect(parseWorldbookReadConfigFromSection({ source: 'active', manualSelection: ['BookA'] })?.sourceMode).toBe('chat');
    expect(parseWorldbookReadConfigFromSection({ sourceMode: 'manual', manualSelection: 'BookB' })?.manualBookNames).toEqual(['BookB']);
    expect(parseWorldbookReadConfigFromSection({ source: 'character' })?.sourceMode).toBe('character');

    expect(resolveDiscardUnauthorizedTableEdits(undefined)).toBe(true);
    expect(resolveDiscardUnauthorizedTableEdits({ discardUnauthorizedTableEditsEnabled: false })).toBe(false);
    expect(resolveDiscardUnauthorizedTableEdits({ discardUnauthorizedTableEditsEnabled: false }, true)).toBe(true);

    // autoFill is the single source of truth; legacy section key must not shadow it.
    expect(resolveTableFillMinResponseLength(0, { tableFillMinResponseLength: 999 })).toBe(0);
    expect(resolveTableFillMinResponseLength(42, { tableFillMinResponseLength: 999 })).toBe(42);
    expect(resolveTableFillMinResponseLength(undefined, { tableFillMinResponseLength: 7 })).toBe(7);

    expect(resolveRetainRecentLayers({ retainRecentLayers: 100 })).toBe(100);
    expect(resolveRetainRecentLayers({ dataManagement: { retainRecentLayers: 55 } })).toBe(55);
    expect(resolveRetainRecentLayers({ storageSettings: { retainRecentLayers: 9 } })).toBe(9);
    expect(resolveRetainRecentLayers({})).toBe(0);
  });

  it('merges flat and scoped special-index locks (scoped wins, flat not swallowed)', () => {
    const merged = resolveSpecialIndexLocksForScope(
      {
        sheet_flat: false,
        sheet_both: false,
        'chat::': { sheet_both: true, sheet_scoped: false },
      },
      'chat::',
    );
    expect(merged).toEqual({ sheet_flat: false, sheet_both: true, sheet_scoped: false });
  });

  it('detects big-summary rewrite under a reused row_id', () => {
    const catalogWith = (summaryRows: (string | number | null)[][], chronicleRows: (string | number | null)[][]): TableCatalog => ({
      mate: {
        type: 'chatSheets',
        version: 1,
        updateConfigUiSentinel: -1,
        globalInjectionConfig: {
          readableEntryPlacement: { position: 'at_depth_as_system', depth: 2, order: 1 },
          wrapperPlacement: { position: 'at_depth_as_system', depth: 2, order: 1 },
        },
      },
      sheet_big: makeSheet('sheet_big', '大总结', ['row_id', '时间跨度', '大总结'], summaryRows),
      sheet_chronicle: makeSheet('sheet_chronicle', '纪要表', ['row_id', '事件'], chronicleRows, 1),
    });
    const state: FlightModeState = {
      enabled: true,
      enabledAt: 1,
      hiddenRowIds: [],
      bigSummarySheetKey: 'sheet_big',
    };
    const before = catalogWith([[1, '阶段1', '旧总结']], [[1, '事件1'], [2, '事件2']]);
    const rewritten = catalogWith([[1, '阶段1', '新总结']], [[1, '事件1'], [2, '事件2']]);
    expect(getHiddenChronicleRowIdsAfterBigSummaryInsert(before, rewritten, state)).toEqual(['1', '2']);
    const unchanged = catalogWith([[1, '阶段1', '旧总结']], [[1, '事件1'], [2, '事件2']]);
    expect(getHiddenChronicleRowIdsAfterBigSummaryInsert(before, unchanged, state)).toBeNull();
  });

  it('builds the legacy 2-column flight_big_summary sheet (d681465c sheet-def)', () => {
    const chronicle = makeSheet('sheet_chronicle', '纪要表', ['row_id', '事件'], [[1, '事件1']], 3);
    const catalog: TableCatalog = {
      mate: {
        type: 'chatSheets',
        version: 1,
        updateConfigUiSentinel: -1,
        globalInjectionConfig: {
          readableEntryPlacement: { position: 'before_character_definition', depth: 2, order: 99981 },
          wrapperPlacement: { position: 'before_character_definition', depth: 2, order: 99980 },
        },
      },
      sheet_chronicle: chronicle,
    };
    const sheet = buildFlightModeBigSummarySheet(chronicle, catalog);
    expect(sheet.uid).toBe('sheet_acu_flight_big_summary');
    expect(sheet.name).toBe('大总结');
    expect(sheet.content).toEqual([['row_id', '总结']]);
    expect(sheet.sourceData.ddl).toContain('CREATE TABLE flight_big_summary');
    expect(sheet.sourceData.ddl).toContain('summary_text TEXT NOT NULL');
    expect(sheet.sourceData.ddl).not.toContain('time_span');
    expect(sheet.sourceData.insertNode).toContain('无需写纪要引用范围');
    expect(sheet.orderNo).toBe(4);
    expect(sheet.exportConfig.entryName).toBe('大总结');
    expect(sheet.exportConfig.entryPlacement).toEqual({
      position: 'at_depth_as_system',
      depth: 1000,
      order: 10010,
    });
  });

  it('hides chronicle rows after a 2-column big-summary insert, preserving same-round rows', () => {
    const catalogWith = (
      summaryRows: (string | number | null)[][],
      chronicleRows: (string | number | null)[][],
    ): TableCatalog => ({
      mate: {
        type: 'chatSheets',
        version: 1,
        updateConfigUiSentinel: -1,
        globalInjectionConfig: {
          readableEntryPlacement: { position: 'before_character_definition', depth: 2, order: 99981 },
          wrapperPlacement: { position: 'before_character_definition', depth: 2, order: 99980 },
        },
      },
      sheet_big: makeSheet('sheet_big', '大总结', ['row_id', '总结'], summaryRows),
      sheet_chronicle: makeSheet('sheet_chronicle', '纪要表', ['row_id', '事件'], chronicleRows, 1),
    });
    const state: FlightModeState = {
      enabled: true,
      enabledAt: 1,
      hiddenRowIds: [],
      bigSummarySheetKey: 'sheet_big',
    };
    const before = catalogWith([], [[1, '事件1'], [2, '事件2']]);
    // Row 3 was written in the same round as the summary: it must stay visible.
    const after = catalogWith([[1, '第一阶段完整总结']], [[1, '事件1'], [2, '事件2'], [3, '同轮新事件']]);
    expect(getHiddenChronicleRowIdsAfterBigSummaryInsert(before, after, state)).toEqual(['1', '2']);
    const unchanged = catalogWith([], [[1, '事件1'], [2, '事件2']]);
    expect(getHiddenChronicleRowIdsAfterBigSummaryInsert(before, unchanged, state)).toBeNull();
  });

  it('fills legacy global injection defaults when a parsed flight catalog has no mate', () => {
    const sheet = makeSheet('sheet_chronicle', '纪要表', ['row_id', '事件'], []);
    const parsed = parseLegacyFlightTemplateCatalog({
      templateScope: { sheet_chronicle: sheet },
    });
    expect(parsed?.sheet_chronicle).toBeDefined();
    expect(parsed?.mate.globalInjectionConfig).toEqual({
      readableEntryPlacement: { position: 'before_character_definition', depth: 2, order: 99981 },
      wrapperPlacement: { position: 'before_character_definition', depth: 2, order: 99980 },
    });
  });

  it('parses double-encoded legacy flight templateScope strings', () => {
    const sheet = makeSheet('sheet_chronicle', '纪要表', ['row_id', '事件'], []);
    const catalog = { sheet_chronicle: sheet };
    const parsed = parseLegacyFlightTemplateCatalog({
      templateScope: JSON.stringify(JSON.stringify(catalog)),
    });
    expect(parsed?.sheet_chronicle).toBeDefined();
    expect(parsed?.mate.globalInjectionConfig.readableEntryPlacement.order).toBe(99981);
  });

  it('parses legacy flight archives (templateScope.templateStr) and preserves legacy fields', () => {
    const archived = createEmptySheet({ uid: 'sheet_chronicle', name: '纪要表', headers: ['row_id', '事件'] });
    const catalog: TableCatalog = {
      mate: {
        type: 'chatSheets',
        version: 1,
        updateConfigUiSentinel: -1,
        globalInjectionConfig: {
          readableEntryPlacement: { position: 'at_depth_as_system', depth: 2, order: 1 },
          wrapperPlacement: { position: 'at_depth_as_system', depth: 2, order: 1 },
        },
      },
      sheet_chronicle: archived,
    };
    const state = normalizeFlightModeState({
      enabled: true,
      enabledAt: 5,
      hiddenRowIds: ['1'],
      bigSummarySheetKey: 'sheet_big',
      archive: {
        templateScopeWasAbsent: true,
        enabledTemplateStr: '{"legacy":true}',
        templateScope: { templateStr: JSON.stringify(catalog), presetName: 'p1' },
      },
    });
    expect(state.archive?.enabledTemplateStr).toBe('{"legacy":true}');
    expect(state.archive?.templateScopeWasAbsent).toBe(true);
    const parsed = parseLegacyFlightTemplateCatalog(state.archive);
    expect(parsed?.sheet_chronicle).toBeDefined();
    expect((parsed!.sheet_chronicle as TableSheet).name).toBe('纪要表');
  });

  it('keeps DSL string values containing commas/colons intact', () => {
    const extracted = extractTableEditBlocks(
      `<tableEdit>insertRow(0, {"0": "a, b: c", "1": "x, y: z"})</tableEdit>`,
    );
    expect(extracted.dslCommands).toHaveLength(1);
    expect(extracted.dslCommands[0]).toMatchObject({
      kind: 'insertRow',
      rowData: { '0': 'a, b: c', '1': 'x, y: z' },
    });
  });

  it('extracts statements from explicit native tool calls only', () => {
    const fromTools = extractTableEditBlocksFromNativeToolCalls([
      { id: 'c1', name: 'table_sql', arguments: JSON.stringify({ sql: "INSERT INTO t (a) VALUES (1);" }) },
    ]);
    expect(fromTools.sqlStatements).toEqual(['INSERT INTO t (a) VALUES (1)']);
    const none = extractTableEditBlocksFromNativeToolCalls([
      { id: 'c2', name: 'some_other_tool', arguments: '{}' },
    ]);
    expect(none.rawBlocks).toEqual([]);
  });
});

describe('wave2 fill-prompt-builder hardening', () => {
  const group = { groupKey: 'g', sheetKeys: ['sheet_chars'], batchSize: 1, contextDepth: 3 };

  function baseCatalog(): TableCatalog {
    const chars = makeSheet('sheet_chars', '角色表', ['row_id', '姓名'], [[1, '林风'], [2, '苏璃'], [3, '陈默']]);
    return {
      mate: {
        type: 'chatSheets',
        version: 1,
        updateConfigUiSentinel: -1,
        globalInjectionConfig: {
          readableEntryPlacement: { position: 'at_depth_as_system', depth: 2, order: 1 },
          wrapperPlacement: { position: 'at_depth_as_system', depth: 2, order: 1 },
        },
      },
      sheet_chars: chars,
    };
  }

  it('never re-processes injected $ placeholders or {{table}} tokens from untrusted content', () => {
    const chat: ChatMessageRecord[] = [
      { name: 'User', is_user: true, mes: 'hello $9 and {{角色表}}' },
      { name: 'AI', is_user: false, mes: 'reply $0' },
    ];
    const messages = buildTableFillMessages({
      group,
      catalog: baseCatalog(),
      chat,
      contextDepth: 1,
      charCardPrompt: [{ role: 'system', content: 'CTX=$1 WB=$4' }],
      worldbookText: 'lore containing $0 literal',
    });
    const combined = messages.map(m => m.content).join('\n');
    // Chat literals survive verbatim (not expanded into worldbook/table text)…
    expect(combined).toContain('hello $9 and {{角色表}}');
    expect(combined).toContain('reply $0');
    // …and the worldbook literal $0 is not replaced by table data.
    expect(combined).toContain('lore containing $0 literal');
  });

  it('applies exclude rules to worldbook/table injected text, and defaults depth 0 to 3 floors', () => {
    const chat = aiChat(5);
    const messages = buildTableFillMessages({
      group: { ...group, contextDepth: 0 },
      catalog: baseCatalog(),
      chat,
      charCardPrompt: [{ role: 'system', content: 'WB=$4\n$1' }],
      worldbookText: '<thinking>wb-secret</thinking>wb-visible',
      tableContextExcludeRules: [{ start: '<thinking>', end: '</thinking>' }],
    });
    const combined = messages.map(m => m.content).join('\n');
    expect(combined).not.toContain('wb-secret');
    expect(combined).toContain('wb-visible');
    // depth 0 -> last 3 AI floors (3,4,5), never the whole history.
    expect(combined).toContain('AI floor 5');
    expect(combined).toContain('AI floor 3');
    expect(combined).not.toContain('AI floor 1');
    expect(combined).not.toContain('AI floor 2');
  });

  it('decouples $C/$6 fallbacks from $4 usage', () => {
    const messages = buildTableFillMessages({
      group,
      catalog: baseCatalog(),
      chat: aiChat(1),
      charCardPrompt: [{ role: 'system', content: 'Only worldbook: $4' }],
      worldbookText: 'WB-TEXT',
      characterDescription: 'CHAR-DESC',
      lastPlotHistory: 'PLOT-HISTORY',
    });
    const combined = messages.map(m => m.content).join('\n');
    expect(combined).toContain('CHAR-DESC');
    expect(combined).toContain('PLOT-HISTORY');

    const messages2 = buildTableFillMessages({
      group,
      catalog: baseCatalog(),
      chat: aiChat(1),
      charCardPrompt: [{ role: 'system', content: 'Only char: $C' }],
      worldbookText: 'WB-ONLY',
      characterDescription: 'CHAR-ONLY',
    });
    const combined2 = messages2.map(m => m.content).join('\n');
    expect(combined2).toContain('WB-ONLY');
  });

  it('honors sendLatestRows for non-summary sheets only', () => {
    const catalog = baseCatalog();
    const chars = catalog.sheet_chars as TableSheet;
    (chars.updateConfig as unknown as Record<string, unknown>)['sendLatestRows'] = 1;
    const messages = buildTableFillMessages({
      group,
      catalog,
      chat: aiChat(1),
      contextDepth: 1,
    });
    const combined = messages.map(m => m.content).join('\n');
    expect(combined.includes('[3,"陈默"]') || combined.includes('| 3 | 陈默 |')).toBe(true);
    expect(combined).not.toContain('[1,"林风"]');
    expect(combined).not.toContain('| 1 | 林风 |');
    expect(combined).toContain('sendLatestRows=1');
  });
});

describe('wave2 TableDomainService integration', () => {
  it('preserves same-floor multi-commit groups after reload (no lost group)', async () => {
    const chat = aiChat(2);
    const { host } = createHost({ chatId: 'same_floor', chat });
    const service = makeService({ host });
    await service.loadChatSession('');
    await service.upsertSheet('sheet_chars', makeSheet('sheet_chars', '角色表', ['row_id', '姓名'], [[1, '林风']]), 1);
    await service.upsertSheet('sheet_items', makeSheet('sheet_items', '道具表', ['row_id', '物品'], [[1, '飞剑']], 1), 1);

    const charsTable = resolvePhysicalTableName('角色表', 'sheet_chars');
    const itemsTable = resolvePhysicalTableName('道具表', 'sheet_items');
    const nameCol = mapSqlColumnIdentifiers(['row_id', '姓名']).mappings[1]!.sqlName;
    const itemCol = mapSqlColumnIdentifiers(['row_id', '物品']).mappings[1]!.sqlName;

    const first = await service.applyAiFillResponse(
      `<tableEdit>INSERT INTO ${charsTable} (row_id, ${nameCol}) VALUES (2, '苏璃');</tableEdit>`,
      { messageIndex: 3 },
    );
    expect(first.ok).toBe(true);
    const second = await service.applyAiFillResponse(
      `<tableEdit>INSERT INTO ${itemsTable} (row_id, ${itemCol}) VALUES (2, '丹药');</tableEdit>`,
      { messageIndex: 3 },
    );
    expect(second.ok).toBe(true);

    const reloaded = await service.loadChatSession('');
    expect(reloaded.origin).toBe('udb_v3');
    const catalog = service.getCatalog()!;
    expect((catalog.sheet_chars as TableSheet).content.slice(1)).toEqual([[1, '林风'], [2, '苏璃']]);
    expect((catalog.sheet_items as TableSheet).content.slice(1)).toEqual([[1, '飞剑'], [2, '丹药']]);
  });

  it('loads chatMetadata scoped config/guide on session load and preserves them on first write', async () => {
    const chat = aiChat(1);
    const guideSheet = makeSheet('sheet_chars', '角色表', ['row_id', '姓名'], []);
    const chatMetadata: Record<string, unknown> = {
      TavernDB_ACU_ScopedConfig: JSON.stringify({
        version: 1,
        template: { '': { name: 'legacy-template' } },
        flightModeByIsolationKey: {
          '': { enabled: false, enabledAt: 0, hiddenRowIds: [], bigSummarySheetKey: 'sheet_acu_flight_big_summary' },
        },
      }),
      TavernDB_ACU_ScopedConfig__chatId: 'meta_chat',
      TavernDB_ACU_InternalSheetGuide: JSON.stringify({
        version: 2,
        tags: {
          '': {
            updatedAt: 123,
            data: {
              mate: {
                type: 'chatSheets',
                version: 1,
                updateConfigUiSentinel: -1,
                globalInjectionConfig: {
                  readableEntryPlacement: { position: 'at_depth_as_system', depth: 2, order: 10000 },
                  wrapperPlacement: { position: 'at_depth_as_system', depth: 2, order: 10000 },
                },
              },
              sheet_chars: JSON.parse(JSON.stringify(guideSheet)) as unknown,
            },
          },
        },
      }),
      TavernDB_ACU_InternalSheetGuide__chatId: 'meta_chat',
    };
    const { host } = createHost({ chatId: 'meta_chat', chat, chatMetadata });
    const service = makeService({ host });
    await service.loadChatSession('');

    const meta = service.getChatMeta();
    expect(meta).not.toBeNull();
    expect(meta!.scopedConfigs['']?.['template']).toEqual({ name: 'legacy-template' });
    expect(meta!.sheetGuides['']?.sheets.map(s => s.sheetKey)).toContain('sheet_chars');

    // First v3 write must not permanently shadow the legacy meta with empties.
    await service.upsertSheet('sheet_chars', makeSheet('sheet_chars', '角色表', ['row_id', '姓名'], [[1, '林风']]));
    const rawMeta = chat[0]![UDB_V3_CHAT_META_FIELD] as {
      scopedConfigs: Record<string, Record<string, unknown>>;
      sheetGuides: Record<string, { sheets: Array<{ sheetKey: string }> }>;
    };
    expect(rawMeta.scopedConfigs['']?.['template']).toEqual({ name: 'legacy-template' });
    expect(rawMeta.sheetGuides['']?.sheets.map(s => s.sheetKey)).toContain('sheet_chars');
  });

  it('isolates flight mode strictly per chat (no profile mirror, no cross-chat fallback)', async () => {
    const chatA = aiChat(1);
    const chatB = aiChat(1);
    const { host, setActiveChat } = createHost({ chatId: 'chat_a', chat: chatA });
    const { settings, profile } = createSettings();
    const service = makeService({ host, settings });

    await service.loadChatSession('');
    await service.upsertSheet('sheet_chronicle', makeSheet('sheet_chronicle', '纪要表', ['row_id', '事件'], [[1, '事件1']]));
    const enabled = await service.transitionFlightMode(true);
    expect(enabled.ok).toBe(true);
    expect(service.getFlightModeState().enabled).toBe(true);
    // No profile-level mirror may be written.
    expect(profile.sections['flightModeByIsolationKey']).toBeUndefined();

    // Switch to a different chat: flight mode must not leak into it.
    setActiveChat('chat_b', chatB);
    await service.loadChatSession('');
    expect(service.getFlightModeState().enabled).toBe(false);
    expect(service.getHiddenChronicleRowIds()).toEqual([]);
    // P0-02: a fresh chat materializes a header-only template catalog
    // (mate-only for the empty mock template) instead of null — and it
    // contains no chronicle sheet leaked from Chat A.
    expect(service.projectCatalogForPrompt()).not.toBeNull();
    expect(service.getCatalog()?.['sheet_chronicle']).toBeUndefined();
  });

  it('reads legacy flight state stuffed under the empty scoped slot for non-default isolation keys', async () => {
    const chat = aiChat(1);
    const { host } = createHost({ chatId: 'legacy_flight', chat });
    const service = makeService({ host });
    await service.loadChatSession('iso_x');
    await service.upsertSheet('sheet_chronicle', makeSheet('sheet_chronicle', '纪要表', ['row_id', '事件'], [[1, '事件1']]));

    // Simulate an older migrator output: whole flight map under scopedConfigs[''].
    chat[0]![UDB_V3_CHAT_META_FIELD] = {
      v: 3,
      updatedAt: 1,
      isolationTags: ['iso_x'],
      scopedConfigs: {
        '': {
          flightModeByIsolationKey: {
            iso_x: {
              enabled: true,
              enabledAt: 1,
              hiddenRowIds: ['1'],
              bigSummarySheetKey: 'sheet_acu_flight_big_summary',
            },
          },
        },
      },
      sheetGuides: {},
    };
    expect(service.getFlightModeState().enabled).toBe(true);
    expect(service.getHiddenChronicleRowIds()).toEqual(['1']);
  });

  it('gates flight disable on template changes, rewrites chronicle export on enable, restores archive on confirmed disable', async () => {
    const chat = aiChat(1);
    const { host } = createHost({ chatId: 'flight_gate', chat });
    const service = makeService({ host });
    await service.loadChatSession('');

    const chronicle = makeSheet('sheet_chronicle', '纪要表', ['row_id', '事件'], [[1, '事件1'], [2, '事件2']]);
    chronicle.exportConfig = {
      ...chronicle.exportConfig,
      entryType: 'keyword',
      extraIndexEnabled: true,
      entryName: 'orig-chronicle',
    };
    chronicle.sourceData.note = 'orig-note';
    await service.upsertSheet('sheet_chronicle', chronicle);

    const enabled = await service.transitionFlightMode(true);
    expect(enabled.ok).toBe(true);
    const duringFlight = service.getCatalog()!.sheet_chronicle as TableSheet;
    expect(duringFlight.exportConfig.entryType).toBe('constant');
    expect(duringFlight.exportConfig.extraIndexEnabled).toBe(false);

    // Edit a sheet definition during flight mode.
    const edited = makeSheet('sheet_chronicle', '纪要表', ['row_id', '事件'], [[1, '事件1'], [2, '事件2'], [3, '事件3']]);
    edited.sourceData.note = 'edited-note';
    edited.exportConfig = { ...duringFlight.exportConfig };
    await service.upsertSheet('sheet_chronicle', edited);

    const blocked = await service.transitionFlightMode(false);
    expect(blocked.ok).toBe(false);
    expect(blocked.reason).toBe('template_scope_changed');
    expect(service.getFlightModeState().enabled).toBe(true);

    const confirmed = await service.transitionFlightMode(false, { confirmTemplateScopeChange: true });
    expect(confirmed.ok).toBe(true);
    const restored = service.getCatalog()!.sheet_chronicle as TableSheet;
    expect(restored.sourceData.note).toBe('orig-note');
    expect(restored.exportConfig.entryType).toBe('keyword');
    expect(restored.exportConfig.extraIndexEnabled).toBe(true);
    // Runtime rows created during flight survive definition restore.
    expect(restored.content.slice(1).map(r => r[0])).toContain(3);
    expect(service.getCatalog()![enabled.state.bigSummarySheetKey]).toBeUndefined();
  });

  it('does not execute bare sql fences or unclosed tableEdit responses', async () => {
    const chat = aiChat(1);
    const { host } = createHost({ chatId: 'bare_fence', chat });
    const service = makeService({ host });
    await service.loadChatSession('');
    await service.upsertSheet('sheet_chars', makeSheet('sheet_chars', '角色表', ['row_id', '姓名'], [[1, '林风']]));
    const charsTable = resolvePhysicalTableName('角色表', 'sheet_chars');
    const nameCol = mapSqlColumnIdentifiers(['row_id', '姓名']).mappings[1]!.sqlName;

    const bare = await service.applyAiFillResponse(
      '```sql\nINSERT INTO ' + charsTable + ' (row_id, ' + nameCol + ") VALUES (2, 'evil');\n```",
    );
    expect(bare.ok).toBe(false);
    expect(bare.error).toContain('<tableEdit>');

    const unclosed = await service.applyAiFillResponse(
      '<tableEdit>INSERT INTO ' + charsTable + ' (row_id, ' + nameCol + ") VALUES (2, 'evil');",
    );
    expect(unclosed.ok).toBe(false);

    const sheet = service.getCatalog()!.sheet_chars as TableSheet;
    expect(sheet.content.slice(1)).toEqual([[1, '林风']]);
  });

  it('reads minResponseLength from autoFill (new UI field), not the shadowed legacy section', async () => {
    const chat = aiChat(1);
    const { host } = createHost({ chatId: 'minlen', chat });
    const { settings } = createSettings({
      sections: { tableFillMinResponseLength: 9999 },
      autoFill: {
        enabled: true,
        updateFrequency: 1,
        floorThreshold: 3,
        tokenThreshold: 0,
        minResponseLength: 0,
        skipFloors: 0,
        batchSize: 1,
      },
    });
    const { gateway, requests } = makeAi(() => textResult('<tableEdit></tableEdit>'));
    const service = makeService({ host, settings, aiGateway: gateway });
    await service.loadChatSession('');
    await service.upsertSheet('sheet_chars', makeSheet('sheet_chars', '角色表', ['row_id', '姓名'], [[1, '林风']]));

    const res = await service.runFillBatch({ mode: 'manual' });
    expect(res.ok).toBe(true);
    expect(requests).toHaveLength(1);
  });

  it('preserves groupId/sendLatestRows extras through clone + grouping', async () => {
    const chat = aiChat(1);
    const { host } = createHost({ chatId: 'extras', chat });
    const service = makeService({ host });
    await service.loadChatSession('');
    const sheet = makeSheet('sheet_chars', '角色表', ['row_id', '姓名'], [[1, '林风']]);
    (sheet.updateConfig as unknown as Record<string, unknown>)['groupId'] = 7;
    (sheet.updateConfig as unknown as Record<string, unknown>)['sendLatestRows'] = 1;
    await service.upsertSheet('sheet_chars', sheet);

    const catalog = service.getCatalog()!;
    const stored = catalog.sheet_chars as TableSheet;
    expect((stored.updateConfig as unknown as Record<string, unknown>)['groupId']).toBe(7);
    expect((stored.updateConfig as unknown as Record<string, unknown>)['sendLatestRows']).toBe(1);

    const plans = buildFillGroupPlans(catalog);
    expect(plans).toHaveLength(1);
    expect(plans[0]?.groupId).toBe('7');
    expect(plans[0]?.groupKey).toContain('group:7');
  });

  it('auto-fill honors skipFloors + batchSize backlog waves and reports filled-through counts', async () => {
    const chat = aiChat(6);
    const { host } = createHost({ chatId: 'waves', chat });
    const { settings } = createSettings({
      autoFill: {
        enabled: true,
        updateFrequency: 1,
        floorThreshold: 3,
        tokenThreshold: 0,
        minResponseLength: 0,
        skipFloors: 1,
        batchSize: 2,
      },
    });
    const { gateway, requests } = makeAi(() => textResult('<tableEdit></tableEdit>'));
    const service = makeService({ host, settings, aiGateway: gateway });
    await service.loadChatSession('');
    await service.upsertSheet('sheet_chars', makeSheet('sheet_chars', '角色表', ['row_id', '姓名'], [[1, '林风']]));

    const res = await service.runFillBatch({
      mode: 'auto',
      sheetLastTrackedAiFloorMap: { sheet_chars: 1 },
    });
    expect(res.ok).toBe(true);
    // Backlog = AI floors 2..5 (skip last), in 2 waves of 2.
    expect(requests).toHaveLength(2);
    const waveTexts = requests.map(req => req.messages.map(m => m.content).join('\n'));
    expect(waveTexts[0]).toContain('AI floor 3');
    expect(waveTexts[0]).not.toContain('AI floor 6');
    expect(waveTexts[0]).not.toContain('AI floor 1');
    expect(waveTexts[1]).toContain('AI floor 5');
    expect(waveTexts[1]).not.toContain('AI floor 6');
    // Watermark must stop at the skip-adjusted ceiling (5), not raw total (6).
    expect(res.effectiveAiFloorCountBySheet?.['sheet_chars']).toBe(5);
    expect(res.filledThroughAiFloorCountBySheet?.['sheet_chars']).toBe(5);
  });

  it('wires native table_sql tools end-to-end (submit -> receipt -> done)', async () => {
    const chat = aiChat(1);
    const { host } = createHost({ chatId: 'tools', chat });
    const { settings } = createSettings({
      sections: { tableFillNativeToolsEnabled: true },
    });
    const charsTable = resolvePhysicalTableName('角色表', 'sheet_chars');
    const nameCol = mapSqlColumnIdentifiers(['row_id', '姓名']).mappings[1]!.sqlName;
    const { gateway, requests } = makeAi((_req, idx) => {
      if (idx === 0) {
        return {
          ...textResult('<thought>需要新增苏璃</thought>'),
          toolCalls: [{
            id: 'call_1',
            type: 'function' as const,
            name: 'table_sql',
            arguments: JSON.stringify({ sql: `INSERT INTO ${charsTable} (row_id, ${nameCol}) VALUES (2, '苏璃');` }),
            function: {
              name: 'table_sql',
              arguments: JSON.stringify({ sql: `INSERT INTO ${charsTable} (row_id, ${nameCol}) VALUES (2, '苏璃');` }),
            },
          }],
        };
      }
      return {
        ...textResult(''),
        toolCalls: [{
          id: 'call_2',
          type: 'function' as const,
          name: 'table_fill_done',
          arguments: JSON.stringify({ confirmed: true }),
          function: { name: 'table_fill_done', arguments: JSON.stringify({ confirmed: true }) },
        }],
      };
    });
    const service = makeService({ host, settings, aiGateway: gateway });
    await service.loadChatSession('');
    await service.upsertSheet('sheet_chars', makeSheet('sheet_chars', '角色表', ['row_id', '姓名'], [[1, '林风']]));

    const res = await service.runFillBatch({ mode: 'manual' });
    expect(res.ok).toBe(true);
    expect(requests).toHaveLength(2);
    expect(requests[0]?.tools?.some(t => t.function?.name === 'table_sql' || t.name === 'table_sql')).toBe(true);
    expect(requests[0]?.toolChoice).toBe('auto');
    expect(requests[0]?.messages.map(m => m.content).join('\n')).toContain('table_sql');
    // Second turn carries the tool receipt back to the model.
    expect(requests[1]?.messages.some(m => m.toolCallId === 'call_1' || m.content.includes('已暂存'))).toBe(true);
    const sheet = service.getCatalog()!.sheet_chars as TableSheet;
    expect(sheet.content.slice(1)).toEqual([[1, '林风'], [2, '苏璃']]);
  });

  it('native tools: done-only first turn is a successful no-op; applyAiFillResponse accepts explicit toolCalls', async () => {
    const chat = aiChat(1);
    const { host } = createHost({ chatId: 'tools_done', chat });
    const { settings } = createSettings({ sections: { tableFillNativeToolsEnabled: true } });
    const { gateway, requests } = makeAi(() => ({
      ...textResult('无需修改'),
      toolCalls: [{
        id: 'call_done',
        type: 'function' as const,
        name: 'table_fill_done',
        arguments: JSON.stringify({ confirmed: true }),
        function: { name: 'table_fill_done', arguments: JSON.stringify({ confirmed: true }) },
      }],
    }));
    const service = makeService({ host, settings, aiGateway: gateway });
    await service.loadChatSession('');
    await service.upsertSheet('sheet_chars', makeSheet('sheet_chars', '角色表', ['row_id', '姓名'], [[1, '林风']]));

    const res = await service.runFillBatch({ mode: 'manual' });
    expect(res.ok).toBe(true);
    expect(requests).toHaveLength(1);

    const charsTable = resolvePhysicalTableName('角色表', 'sheet_chars');
    const nameCol = mapSqlColumnIdentifiers(['row_id', '姓名']).mappings[1]!.sqlName;
    const applied = await service.applyAiFillResponse('', {
      toolCalls: [{
        id: 'c9',
        name: 'table_sql',
        arguments: JSON.stringify({ sql: `INSERT INTO ${charsTable} (row_id, ${nameCol}) VALUES (5, '工具行');` }),
      }],
    });
    expect(applied.ok).toBe(true);
    const sheet = service.getCatalog()!.sheet_chars as TableSheet;
    expect(sheet.content.slice(1)).toContainEqual([5, '工具行']);
  });

  it('aborts cleanly without retrying when the user cancels mid-fill', async () => {
    const chat = aiChat(1);
    const { host } = createHost({ chatId: 'abort_fill', chat });
    const controller = new AbortController();
    let markStarted!: () => void;
    const started = new Promise<void>(resolve => {
      markStarted = resolve;
    });
    const { gateway, requests } = makeAi(req => new Promise<AiCompletionResult>((_resolve, reject) => {
      markStarted();
      req.signal?.addEventListener('abort', () => {
        const err = new Error('aborted');
        err.name = 'AbortError';
        reject(err);
      }, { once: true });
    }));
    const service = makeService({ host, aiGateway: gateway });
    await service.loadChatSession('');
    await service.upsertSheet('sheet_chars', makeSheet('sheet_chars', '角色表', ['row_id', '姓名'], [[1, '林风']]));

    const pending = service.runFillBatch({ mode: 'manual', signal: controller.signal, maxRetries: 3 });
    await started;
    controller.abort();
    const res = await pending;
    expect(res.aborted).toBe(true);
    expect(res.ok).toBe(false);
    expect(res.results[0]?.error).toContain('aborted');
    expect(requests).toHaveLength(1);
  });

  it('unified buildFillMessages applies template-vars, persona, $6/$9, and flight projection', async () => {
    const chat = aiChat(2);
    const { host } = createHost({ chatId: 'unified', chat, persona: '穿越者林某' });
    const { settings } = createSettings({
      sections: {
        charCardPrompt: [{
          role: 'system',
          content: 'REALM={[db.角色表.where("姓名", "=", "林风").get("境界")]} [if keyword:突破]BOOM[else]CALM[/if] U=$U P6=$6 P9=$9',
        }],
        worldbookConfig: { source: 'active' },
        tableContextExcludeTags: 'thinking',
      },
    });
    const worldbook: IWorldbookDomain = {
      resolveTargetBooks: async () => [],
      collectWorldbookContext: async (config: WorldbookReadConfig) => ({
        entries: [],
        formattedText: config.excludeDatabaseGenerated ? 'NONDB-WB' : 'ALL-WB',
      }),
      syncCatalogToWorldbook: async () => ({ ok: true, targetBook: '', created: 0, updated: 0, deleted: 0 }),
      dispose: () => {},
    } as unknown as IWorldbookDomain;
    const service = makeService({ host, settings, worldbook, getLastPlotHistory: () => 'PLOT6' });
    await service.loadChatSession('');

    const chars = makeSheet('sheet_chars', '角色表', ['row_id', '姓名', '境界'], [[1, '林风', '筑基']]);
    await service.upsertSheet('sheet_chars', chars);
    const chronicle = makeSheet('sheet_chronicle', '纪要表', ['row_id', '事件'], [[1, '已归纳事件'], [2, '当前事件']], 1);
    await service.upsertSheet('sheet_chronicle', chronicle);
    const enabled = await service.transitionFlightMode(true);
    expect(enabled.ok).toBe(true);
    await service.insertRow(enabled.state.bigSummarySheetKey, [1, '阶段总结'], chat.length - 1);
    expect(service.getHiddenChronicleRowIds()).toEqual(['1', '2']);

    const group = { groupKey: 'g', sheetKeys: ['sheet_chars', 'sheet_chronicle'], batchSize: 1, contextDepth: 2 };
    const messages = await service.buildFillMessages(group);
    const combined = messages.map(m => m.content).join('\n');
    expect(combined).toContain('REALM=筑基');
    expect(combined).toContain('BOOM');
    expect(combined).not.toContain('CALM');
    expect(combined).not.toContain('{[db.');
    expect(combined).toContain('U=穿越者林某');
    expect(combined).toContain('P6=PLOT6');
    expect(combined).toContain('P9=NONDB-WB');
    // Flight-hidden chronicle rows are projected out of $0.
    expect(combined).not.toContain('当前事件');
    expect(combined).not.toContain('已归纳事件');
  });

  it('prune honors the buffer gate by default and syncs lastFrameMessageIndex when forced', async () => {
    const chat = aiChat(4);
    const { host } = createHost({ chatId: 'prune_gate', chat });
    const service = makeService({ host });
    await service.loadChatSession('');
    await service.upsertSheet('sheet_chars', makeSheet('sheet_chars', '角色表', ['row_id', '姓名'], [[1, '林风']]), 1);
    await service.insertRow('sheet_chars', [2, '苏璃'], 3);
    expect(service.getSessionState().lastFrameMessageIndex).toBe(3);

    // Default buffer (20): 4 AI floors << retain(2)+buffer -> no-op.
    const gated = await service.pruneFramesBeyondRetainLayers(2);
    expect(gated.prunedCount).toBe(0);
    expect(gated.bufferLayers).toBe(20);

    const forced = await service.pruneFramesBeyondRetainLayers(2, { force: true });
    expect(forced.prunedCount).toBeGreaterThan(0);
    expect(forced.promotedBoundaryIndex).not.toBeNull();
    expect(service.getSessionState().lastFrameMessageIndex).toBeGreaterThanOrEqual(forced.promotedBoundaryIndex!);
  });
});
