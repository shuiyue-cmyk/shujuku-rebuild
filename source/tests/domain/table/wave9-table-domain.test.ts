/**
 * Wave 9 W9-A remediation tests: P0-02 fresh-chat template materialization,
 * P0-09 special-index renumbering, P0-23 flight-mode conflict/lightweight
 * archive, P0-22 template-switch dormant preservation, P0-12
 * batchUpdateRows lock enforcement, AI-33 fill retry semantics, and
 * PR-07 legacy updateConfig sentinel compatibility.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChatMessageRecord, IHostGateway } from '@core/contracts';
import { mapSqlColumnIdentifiers, resolvePhysicalTableName } from '@core/sheet-identity';
import { createEmptySheet, type TableCatalog, type TableSheet } from '@core/table-model';
import type {
  AiCompletionRequest,
  AiCompletionResult,
  AutoFillSettings,
  IAiGateway,
  ISettingsDomain,
  MutableSettingsDraft,
  ProfileSettingsState,
  SettingsSnapshot,
} from '@domain/contracts';
import {
  applySummaryIndexSequence,
  buildFillGroupPlans,
  canEnableFlightMode,
  classifyTableFillError,
  createDisabledFlightModeState,
  getLockScopeKey,
  getSummaryIndexColumnIndex,
  isSummaryOrChronicleSheet,
  resolveSheetContextDepth,
  resolveSheetSkipFloors,
  resolveSheetUpdateFrequency,
  TableDomainService,
} from '@domain/table';
import {
  SqliteEngine,
  UDB_V3_CHAT_META_FIELD,
  UDB_V3_MESSAGE_FIELD,
  UnifiedChatPersistence,
} from '@infra';

function makeMate(): TableCatalog['mate'] {
  return {
    type: 'chatSheets',
    version: 1,
    updateConfigUiSentinel: -1,
    globalInjectionConfig: {
      readableEntryPlacement: { position: 'at_depth_as_system', depth: 2, order: 10000 },
      wrapperPlacement: { position: 'at_depth_as_system', depth: 2, order: 10000 },
    },
  };
}

function makeSheet(key: string, name: string, headers: string[], rows: (string | number | null)[][], orderNo = 0): TableSheet {
  const sheet = createEmptySheet({ uid: key, name, headers, orderNo });
  sheet.content.push(...rows);
  return sheet;
}

function createMockHost(initialChatId: string, initialChat: ChatMessageRecord[]): {
  host: IHostGateway;
  getSaveCalls: () => number;
} {
  let saveCalls = 0;
  const host: IHostGateway = {
    isHostReady: () => true,
    getChat: () => initialChat,
    getChatLength: () => initialChat.length,
    getChatId: () => initialChatId,
    getCharacterId: () => 'char_1',
    getUserName: () => 'User',
    getPersonaDescription: () => '',
    getCurrentCharacter: () => null,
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
  return { host, getSaveCalls: () => saveCalls };
}

function createMockSettings(options: {
  profileOverrides?: Partial<ProfileSettingsState>;
  templateJson?: string;
} = {}): { settings: ISettingsDomain; profile: ProfileSettingsState } {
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
      batchSize: 1,
    },
    activeTemplatePresetName: '',
    tableUpdateLocks: {},
    specialIndexLocks: {},
    sections: {},
    ...options.profileOverrides,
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
    resolveApiPreset: () => null,
    listApiPresets: () => [],
    upsertApiPreset: async () => ({ ok: true, persisted: true, snapshot }),
    deleteApiPreset: async () => ({ ok: true, persisted: true, snapshot }),
    switchIsolationCode: async () => ({ ok: true, persisted: true, snapshot }),
    listTemplatePresets: () => [],
    upsertTemplatePreset: async () => ({ ok: true, persisted: true, snapshot }),
    deleteTemplatePreset: async () => ({ ok: true, persisted: true, snapshot }),
    getActiveTemplateJson: () => options.templateJson ?? '',
    subscribe: () => () => {},
    dispose: () => {},
  };
  return { settings, profile };
}

function makeAutoFillSettings(overrides: Partial<AutoFillSettings> = {}): AutoFillSettings {
  return {
    enabled: true,
    updateFrequency: 3,
    floorThreshold: 3,
    tokenThreshold: 0,
    minResponseLength: 0,
    skipFloors: 2,
    batchSize: 2,
    ...overrides,
  };
}

describe('Wave 9 W9-A table remediation', () => {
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

  function createService(options: {
    chatId?: string;
    chat: ChatMessageRecord[];
    profileOverrides?: Partial<ProfileSettingsState>;
    templateJson?: string;
    aiGateway?: IAiGateway;
    settings?: ISettingsDomain;
  }): {
    service: TableDomainService;
    getSaveCalls: () => number;
    profile: ProfileSettingsState | null;
  } {
    const mockHost = createMockHost(options.chatId ?? 'w9_chat', options.chat);
    const persistence = new UnifiedChatPersistence();
    const engine = track(new SqliteEngine());
    const settingsPack = options.settings ? null : createMockSettings({
      profileOverrides: options.profileOverrides,
      templateJson: options.templateJson,
    });
    const service = track(new TableDomainService({
      host: mockHost.host,
      persistence,
      sqliteEngine: engine,
      settings: options.settings ?? settingsPack!.settings,
      aiGateway: options.aiGateway,
    }));
    return {
      service,
      getSaveCalls: mockHost.getSaveCalls,
      profile: settingsPack ? settingsPack.profile : null,
    };
  }

  // ── P0-02 ────────────────────────────────────────────────────────────────
  it('P0-02 materializes a header-only template catalog for fresh chats (no frame persisted)', async () => {
    const templateCatalog: TableCatalog = {
      mate: makeMate(),
      sheet_chars: makeSheet('sheet_chars', '角色表', ['row_id', '姓名'], [[1, '种子行不应物化']]),
    };
    const chat: ChatMessageRecord[] = [
      { name: 'User', is_user: true, mes: '你好' },
      { name: 'AI', is_user: false, mes: '第一回复' },
    ];
    const { service, getSaveCalls } = createService({
      chat,
      templateJson: JSON.stringify(templateCatalog),
    });

    const state = await service.loadChatSession('');
    expect(state.ready).toBe(true);
    const catalog = service.getCatalog();
    expect(catalog).not.toBeNull();
    const chars = catalog!.sheet_chars as TableSheet;
    expect(chars.content).toEqual([['row_id', '姓名']]); // header-only, seed stripped
    expect(service.isSqlReadReady()).toBe(true);
    // Load must not persist an empty frame / save the host chat.
    expect(getSaveCalls()).toBe(0);
    expect(chat.some(m => m[UDB_V3_MESSAGE_FIELD] !== undefined)).toBe(false);
  });

  it('P0-02 keeps a 0-message fresh chat ready with a valid catalog (no empty-frame persist)', async () => {
    const templateCatalog: TableCatalog = {
      mate: makeMate(),
      sheet_chars: makeSheet('sheet_chars', '角色表', ['row_id', '姓名'], []),
    };
    const chat: ChatMessageRecord[] = [];
    const { service, getSaveCalls } = createService({
      chat,
      templateJson: JSON.stringify(templateCatalog),
    });

    const state = await service.loadChatSession('');
    expect(state.ready).toBe(true);
    expect(service.getCatalog()).not.toBeNull();
    expect(getSaveCalls()).toBe(0);
  });

  it('P0-02 first manual fill works immediately on a materialized fresh chat', async () => {
    const templateCatalog: TableCatalog = {
      mate: makeMate(),
      sheet_chars: makeSheet('sheet_chars', '角色表', ['row_id', '姓名'], []),
    };
    const chat: ChatMessageRecord[] = [
      { name: 'User', is_user: true, mes: '开始' },
      { name: 'AI', is_user: false, mes: '主角登场了' },
    ];
    const charsTable = resolvePhysicalTableName('角色表', 'sheet_chars');
    const nameCol = mapSqlColumnIdentifiers(['row_id', '姓名']).mappings[1]!.sqlName;
    const mockAi: IAiGateway = {
      complete: async (): Promise<AiCompletionResult> => ({
        content: `<tableEdit>INSERT INTO ${charsTable} (row_id, ${nameCol}) VALUES (1, '林风');</tableEdit>`,
        model: 'mock',
        protocol: 'openai',
        durationMs: 1,
        logId: 'log_mat',
      }),
      testConnection: async () => ({ ok: true, latencyMs: 1, model: 'mock' }),
      fetchOpencodeGoUsage: async () => null,
      getCallLogs: () => [],
      clearCallLogs: () => {},
      dispose: () => {},
    };
    const { service } = createService({ chat, templateJson: JSON.stringify(templateCatalog), aiGateway: mockAi });
    await service.loadChatSession('');

    const res = await service.runFillBatch({
      mode: 'manual',
      maxRetries: 1,
      retryDelayMs: 0,
      buildMessages: async () => [{ role: 'user', content: 'fill' }],
    });
    expect(res.ok).toBe(true);
    const chars = service.getCatalog()!.sheet_chars as TableSheet;
    expect(chars.content.slice(1)).toEqual([[1, '林风']]);
  });

  // ── P0-09 ────────────────────────────────────────────────────────────────
  it('P0-09 renumbering is sequential-by-position when enabled and untouched when disabled', () => {
    const sheet = makeSheet('sheet_summary', '纪要表', ['row_id', '编码索引', '事件'], [
      [1, 'AM0005', '一'],
      [2, 'BAD_CODE', '二'],
      [3, 'AM0005', '三'],
      [4, null, '四'],
    ]);
    const enabled = applySummaryIndexSequence(sheet, { locked: true });
    expect(enabled.sheet.content.slice(1).map(r => r[1])).toEqual(['AM0001', 'AM0002', 'AM0003', 'AM0004']);

    const disabled = applySummaryIndexSequence(sheet, { locked: false });
    expect(disabled.reassignedCount).toBe(0);
    expect(disabled.sheet.content.slice(1).map(r => r[1])).toEqual(['AM0005', 'BAD_CODE', 'AM0005', null]);
  });

  it('P0-09 index detection falls back to the last column and scope is master-exact', () => {
    const fallbackSheet = makeSheet('sheet_summary', '纪要表', ['row_id', '事件', '编号'], [
      [1, '开局', 'AM9999'],
      [2, '秘境', 'junk'],
    ]);
    expect(getSummaryIndexColumnIndex(fallbackSheet)).toBe(2);
    const renumbered = applySummaryIndexSequence(fallbackSheet, { enabled: true });
    expect(renumbered.sheet.content.slice(1).map(r => r[2])).toEqual(['AM0001', 'AM0002']);

    expect(isSummaryOrChronicleSheet(fallbackSheet)).toBe(true);
    expect(isSummaryOrChronicleSheet(makeSheet('sheet_x', '总结表', ['row_id', '编码索引'], []))).toBe(true);
    expect(isSummaryOrChronicleSheet(makeSheet('sheet_x', '总体大纲', ['row_id', '章节'], []))).toBe(true);
    expect(isSummaryOrChronicleSheet(makeSheet('sheet_x', '我的剧情总结表', ['row_id', '编码索引'], []))).toBe(false);
    expect(isSummaryOrChronicleSheet(makeSheet('sheet_x', '角色表', ['row_id', '编码索引'], []))).toBe(false);
  });

  it('P0-09 domain CRUD renumbers on insert/update/delete when lock-enabled', async () => {
    const chat: ChatMessageRecord[] = [{ name: 'AI', is_user: false, mes: 'F1' }];
    const { service } = createService({ chat });
    await service.loadChatSession('');
    await service.upsertSheet(
      'sheet_summary',
      makeSheet('sheet_summary', '纪要表', ['row_id', '编码索引', '事件'], [
        [1, 'AM0007', '一'],
        [2, 'AM0007', '二'],
        [3, 'garbage', '三'],
      ]),
    );
    await service.insertRow('sheet_summary', [4, 'AM0007', '四']);
    let summary = service.getCatalog()!.sheet_summary as TableSheet;
    expect(summary.content.slice(1).map(r => r[1])).toEqual(['AM0001', 'AM0002', 'AM0003', 'AM0004']);

    await service.deleteRow('sheet_summary', '2');
    summary = service.getCatalog()!.sheet_summary as TableSheet;
    expect(summary.content.slice(1).map(r => [r[0], r[1]])).toEqual([[1, 'AM0001'], [3, 'AM0002'], [4, 'AM0003']]);

    await service.updateRow('sheet_summary', '4', [4, 'ZZZ', '四改']);
    summary = service.getCatalog()!.sheet_summary as TableSheet;
    expect(summary.content.find(r => r[0] === 4)?.[1]).toBe('AM0003');
    expect(summary.content.find(r => r[0] === 4)?.[2]).toBe('四改');
  });

  // ── P0-23 ────────────────────────────────────────────────────────────────
  it('P0-23 refuses flight enable when a custom 大总结 sheet exists (pure + domain)', async () => {
    const customBig = makeSheet('sheet_custom_big', '大总结', ['row_id', '我的总结'], [[1, '用户手写总结']]);
    const catalog: TableCatalog = {
      mate: makeMate(),
      sheet_chronicle: makeSheet('sheet_chronicle', '纪要表', ['row_id', '事件'], [[1, '事件一']]),
      sheet_custom_big: customBig,
    };
    const check = canEnableFlightMode(catalog, createDisabledFlightModeState());
    expect(check.canEnable).toBe(false);
    expect(check.reason).toBe('big_summary_sheet_key_conflict');

    const chat: ChatMessageRecord[] = [{ name: 'AI', is_user: false, mes: 'F1' }];
    const { service } = createService({ chat });
    await service.loadChatSession('');
    await service.upsertSheet('sheet_chronicle', makeSheet('sheet_chronicle', '纪要表', ['row_id', '事件'], [[1, '事件一']]));
    await service.upsertSheet('sheet_custom_big', customBig);
    const res = await service.transitionFlightMode(true);
    expect(res.ok).toBe(false);
    expect(res.reason).toBe('big_summary_sheet_key_conflict');
    // Custom definition untouched.
    const after = service.getCatalog()!.sheet_custom_big as TableSheet;
    expect(after.content).toEqual([['row_id', '我的总结'], [1, '用户手写总结']]);
    expect(service.getFlightModeState().enabled).toBe(false);
  });

  it('P0-23 lightweight archive holds headers/config only (no live rows) and disable cleans flight locks', async () => {
    const chat: ChatMessageRecord[] = [{ name: 'AI', is_user: false, mes: 'F1' }];
    const scopeKey = getLockScopeKey('w9_flight', '');
    const flightKey = 'sheet_acu_flight_big_summary';
    const { service, profile } = createService({
      chatId: 'w9_flight',
      chat,
      profileOverrides: {
        tableUpdateLocks: {
          [scopeKey]: {
            [flightKey]: { v: 2, rowIds: ['9'], colNames: [], cells: [] },
          },
        },
        specialIndexLocks: {
          [scopeKey]: { [flightKey]: true },
        },
      },
    });
    await service.loadChatSession('');
    await service.upsertSheet(
      'sheet_chronicle',
      makeSheet('sheet_chronicle', '纪要表', ['row_id', '编码索引', '事件'], [
        [1, 'AM0001', 'SECRET_ROW_TEXT'],
      ]),
    );

    const enabled = await service.transitionFlightMode(true);
    expect(enabled.ok).toBe(true);
    const state = service.getFlightModeState();
    expect(state.enabled).toBe(true);
    const archiveCatalog = state.archive?.templateCatalog;
    expect(archiveCatalog).toBeDefined();
    const archivedChronicle = archiveCatalog!.sheet_chronicle as TableSheet;
    expect(archivedChronicle.content).toEqual([['row_id', '编码索引', '事件']]); // header-only shell
    expect(JSON.stringify(state.archive)).not.toContain('SECRET_ROW_TEXT');
    // Enable forced the flight sheet's special-index lock off (master).
    expect(profile!.specialIndexLocks[scopeKey]).toMatchObject({ [flightKey]: false });

    const disabled = await service.transitionFlightMode(false);
    expect(disabled.ok).toBe(true);
    // Disable deleted every flight-sheet lock (master deleteTableLocksForSheet).
    expect(profile!.tableUpdateLocks[scopeKey]?.[flightKey]).toBeUndefined();
    const specialScoped = profile!.specialIndexLocks[scopeKey];
    expect(specialScoped && typeof specialScoped === 'object' ? specialScoped[flightKey] : undefined).toBeUndefined();
  });

  // ── P0-22 ────────────────────────────────────────────────────────────────
  it('P0-22 template switch preserves unmatched columns as hidden tails, archives history, and dormants dropped sheets', async () => {
    const chat: ChatMessageRecord[] = [
      { name: 'AI', is_user: false, mes: 'F1' },
      { name: 'AI', is_user: false, mes: 'F2' },
    ];
    const { service } = createService({ chat });
    await service.loadChatSession('');
    await service.upsertSheet(
      'sheet_chars_old',
      makeSheet('sheet_chars_old', '角色表', ['row_id', '姓名', '已删列', '境界'], [
        [1, '林风', '隐藏值', '筑基'],
      ]),
    );
    await service.upsertSheet(
      'sheet_old_only',
      makeSheet('sheet_old_only', '道具表', ['row_id', '物品'], [[1, '飞剑']], 1),
    );

    const templateCatalog: TableCatalog = {
      mate: makeMate(),
      sheet_chars_new: makeSheet('sheet_chars_new', '角色表', ['row_id', '姓名', '境界'], [], 0),
    };
    const res = await service.applyTemplateCatalog(templateCatalog, { preserveExistingRows: true });
    expect(res.ok).toBe(true);
    expect(res.archivedPreviousCatalog).toBe(true);
    expect(res.dormantSheetKeys).toContain('sheet_old_only');
    expect(res.hiddenTailColumns).toEqual([{ sheetKey: 'sheet_chars_new', columnName: '已删列' }]);

    const live = service.getCatalog()!;
    expect(live.sheet_old_only).toBeUndefined();
    const chars = live.sheet_chars_new as TableSheet;
    expect(chars.content[0]).toEqual(['row_id', '姓名', '境界', '已删列']);
    expect(chars.content[1]).toEqual([1, '林风', '筑基', '隐藏值']);
    expect(chars.sourceData.hiddenPhysicalColumns).toContain('已删列');

    const meta = service.getChatMeta();
    const scoped = meta!.scopedConfigs[''] as Record<string, unknown>;
    const archives = scoped['templateArchives'] as Array<Record<string, unknown>>;
    expect(archives).toHaveLength(1);
    const archivedCatalog = archives[0]!['catalog'] as TableCatalog;
    expect((archivedCatalog.sheet_old_only as TableSheet).content[1]).toEqual([1, '飞剑']);
    const dormant = scoped['dormantSheets'] as Record<string, { sheet: TableSheet }>;
    expect(dormant['sheet_old_only']!.sheet.content[1]).toEqual([1, '飞剑']);
  });

  // ── P0-12 ────────────────────────────────────────────────────────────────
  it('P0-12 batchUpdateRows skips locked row/col/cell targets and reports them', async () => {
    const chat: ChatMessageRecord[] = [{ name: 'AI', is_user: false, mes: 'F1' }];
    const scopeKey = getLockScopeKey('w9_batch', '');
    const { service } = createService({
      chatId: 'w9_batch',
      chat,
      profileOverrides: {
        tableUpdateLocks: {
          [scopeKey]: {
            sheet_chars: {
              v: 2,
              rowIds: ['2'],
              colNames: ['境界'],
              cells: [['1', '姓名']],
            },
          },
        },
      },
    });
    await service.loadChatSession('');
    await service.upsertSheet(
      'sheet_chars',
      makeSheet('sheet_chars', '角色表', ['row_id', '姓名', '境界'], [
        [1, '林风', '筑基'],
        [2, '苏璃', '金丹'],
        [3, '陈默', '练气'],
      ]),
    );

    const res = await service.batchUpdateRows('sheet_chars', [
      { rowId: '1', values: [1, '被改名', '化神'] },
      { rowId: '2', values: [2, '苏璃改', '元婴'] },
      { rowId: '3', values: [3, '陈默改', '练气'] },
    ]);
    // Row 1 is fully blocked (locked cell 姓名 + locked column 境界), row 2
    // is row-locked; only row 3 (name change, 境界 value unchanged) applies.
    expect(res.updatedRowIds).toEqual(['3']);
    expect(res.lockedRowIds).toEqual(expect.arrayContaining(['1', '2']));
    expect(res.skippedRowIds).toEqual(expect.arrayContaining(['1', '2']));
    expect(res.lockedViolationsBlocked).toBeGreaterThanOrEqual(3);

    const chars = service.getCatalog()!.sheet_chars as TableSheet;
    expect(chars.content.find(r => r[0] === 1)).toEqual([1, '林风', '筑基']);
    // Row 2: fully locked row untouched.
    expect(chars.content.find(r => r[0] === 2)).toEqual([2, '苏璃', '金丹']);
    // Row 3: normal update applied.
    expect(chars.content.find(r => r[0] === 3)).toEqual([3, '陈默改', '练气']);
  });

  // ── AI-33 ────────────────────────────────────────────────────────────────
  it('AI-33 classify: HTTP/network gateway errors are non-retryable infrastructure', () => {
    expect(classifyTableFillError(Object.assign(new Error('HTTP 401 Unauthorized'), { status: 401 }))).toBe('infrastructure');
    expect(classifyTableFillError(new Error('请求失败 503 Service Unavailable'))).toBe('infrastructure');
    expect(classifyTableFillError(new TypeError('fetch failed'))).toBe('infrastructure');
    expect(classifyTableFillError(Object.assign(new Error('retryable empty'), { retryable: true }))).toBe('model');
  });

  it('AI-33 HTTP 401 fails the fill immediately without retries', async () => {
    const chat: ChatMessageRecord[] = [
      { name: 'User', is_user: true, mes: '开始' },
      { name: 'AI', is_user: false, mes: '回复' },
    ];
    let calls = 0;
    const mockAi: IAiGateway = {
      complete: async (): Promise<AiCompletionResult> => {
        calls += 1;
        throw Object.assign(new Error('HTTP 401 Unauthorized'), { status: 401 });
      },
      testConnection: async () => ({ ok: true, latencyMs: 1, model: 'mock' }),
      fetchOpencodeGoUsage: async () => null,
      getCallLogs: () => [],
      clearCallLogs: () => {},
      dispose: () => {},
    };
    const { service } = createService({ chat, aiGateway: mockAi });
    await service.loadChatSession('');
    await service.upsertSheet('sheet_chars', makeSheet('sheet_chars', '角色表', ['row_id', '姓名'], [[1, '林风']]));

    const res = await service.runFillBatch({
      mode: 'manual',
      maxRetries: 3,
      retryDelayMs: 0,
      buildMessages: async () => [{ role: 'user', content: 'fill' }],
    });
    expect(res.ok).toBe(false);
    expect(res.results[0]?.error).toContain('401');
    expect(calls).toBe(1);
  });

  it('AI-33 model-output failure retries with the previous raw reply fed back and a configured delay', async () => {
    const chat: ChatMessageRecord[] = [
      { name: 'User', is_user: true, mes: '开始' },
      { name: 'AI', is_user: false, mes: '回复' },
    ];
    const charsTable = resolvePhysicalTableName('角色表', 'sheet_chars');
    const nameCol = mapSqlColumnIdentifiers(['row_id', '姓名']).mappings[1]!.sqlName;
    const requests: AiCompletionRequest[] = [];
    const mockAi: IAiGateway = {
      complete: async (req: AiCompletionRequest): Promise<AiCompletionResult> => {
        requests.push(req);
        if (requests.length === 1) {
          return {
            content: 'RAW_REPLY_SENTINEL 没有 tableEdit 标签',
            model: 'mock',
            protocol: 'openai',
            durationMs: 1,
            logId: 'log_1',
          };
        }
        return {
          content: `<tableEdit>INSERT INTO ${charsTable} (row_id, ${nameCol}) VALUES (2, '叶凡');</tableEdit>`,
          model: 'mock',
          protocol: 'openai',
          durationMs: 1,
          logId: 'log_2',
        };
      },
      testConnection: async () => ({ ok: true, latencyMs: 1, model: 'mock' }),
      fetchOpencodeGoUsage: async () => null,
      getCallLogs: () => [],
      clearCallLogs: () => {},
      dispose: () => {},
    };
    const sleep = vi.fn(async (_ms: number): Promise<void> => {});
    const { service } = createService({ chat, aiGateway: mockAi });
    await service.loadChatSession('');
    await service.upsertSheet('sheet_chars', makeSheet('sheet_chars', '角色表', ['row_id', '姓名'], [[1, '林风']]));

    const res = await service.runFillBatch({
      mode: 'manual',
      maxRetries: 3,
      retryDelayMs: 7,
      sleep,
      buildMessages: async () => [{ role: 'user', content: 'fill' }],
    });
    expect(res.ok).toBe(true);
    expect(requests).toHaveLength(2);
    expect(sleep).toHaveBeenCalledTimes(1);
    expect(sleep.mock.calls[0]?.[0]).toBe(7);
    const secondPrompt = requests[1]!.messages.map(m => m.content).join('\n');
    expect(secondPrompt).toContain('RAW_REPLY_SENTINEL');
    expect(secondPrompt).toContain('<tableEdit>');
    const chars = service.getCatalog()!.sheet_chars as TableSheet;
    expect(chars.content.some(r => r[1] === '叶凡')).toBe(true);
  });

  // ── PR-07 ────────────────────────────────────────────────────────────────
  it('PR-07 legacy updateConfig 0 without uiSentinel:-1 inherits global; migrated 0 stays explicit', () => {
    const settings = makeAutoFillSettings({ updateFrequency: 3, skipFloors: 2 });

    const legacy = makeSheet('sheet_chars', '角色表', ['row_id', '姓名'], []);
    legacy.updateConfig.uiSentinel = 0;
    legacy.updateConfig.updateFrequency = 0;
    legacy.updateConfig.skipFloors = 0;
    legacy.updateConfig.contextDepth = 0;
    expect(resolveSheetUpdateFrequency(legacy, settings)).toBe(3);
    expect(resolveSheetSkipFloors(legacy, settings)).toBe(2);
    expect(resolveSheetContextDepth(legacy, 5)).toBe(5);

    // Migrated sheet (uiSentinel:-1): 0 keeps the new explicit semantics.
    const migrated = makeSheet('sheet_chars', '角色表', ['row_id', '姓名'], []);
    migrated.updateConfig.updateFrequency = 0;
    migrated.updateConfig.skipFloors = 0;
    expect(resolveSheetUpdateFrequency(migrated, settings)).toBe(0);
    expect(resolveSheetSkipFloors(migrated, settings)).toBe(0);

    // Missing sentinel entirely (raw legacy JSON) also counts as legacy.
    const rawLegacy = makeSheet('sheet_chars', '角色表', ['row_id', '姓名'], []);
    delete (rawLegacy.updateConfig as unknown as Record<string, unknown>)['uiSentinel'];
    rawLegacy.updateConfig.updateFrequency = 0;
    expect(resolveSheetUpdateFrequency(rawLegacy, settings)).toBe(3);

    // Group planning: legacy contextDepth 0 inherits the default depth.
    const catalog: TableCatalog = { mate: makeMate(), sheet_chars: legacy };
    const plans = buildFillGroupPlans(catalog, undefined, { defaultContextDepth: 5 });
    expect(plans[0]?.contextDepth).toBe(5);
  });
});
