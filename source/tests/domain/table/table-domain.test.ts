import { afterEach, describe, expect, it } from 'vitest';
import { StaleEpochError } from '@core/concurrency';
import type { ChatMessageRecord, IHostGateway } from '@core/contracts';
import { mapSqlColumnIdentifiers, resolvePhysicalTableName } from '@core/sheet-identity';
import { createEmptySheet, type TableSheet } from '@core/table-model';
import type {
  AiCompletionRequest,
  AiCompletionResult,
  IAiGateway,
  ISettingsDomain,
  ProfileSettingsState,
  SettingsSnapshot,
  TableFillStartEvent,
  TableUpdateEvent,
} from '@domain/contracts';
import {
  getLockScopeKey,
  TableDomainService,
  TableRuntimeNotReadyError,
} from '@domain/table';
import {
  ReadOnlySqlError,
  SqliteEngine,
  UDB_V3_CHAT_META_FIELD,
  UDB_V3_MESSAGE_FIELD,
  UnifiedChatPersistence,
} from '@infra';
import {
  GOLDEN_ERA2_CHAT,
  GOLDEN_ERA3_CHAT,
} from '../../infra/migration/fixtures/legacy-golden-fixtures';

function cloneMutableChat(source: readonly ChatMessageRecord[]): ChatMessageRecord[] {
  return JSON.parse(JSON.stringify(source)) as ChatMessageRecord[];
}

function createMockHost(initialChatId: string, initialChat: ChatMessageRecord[]): {
  host: IHostGateway;
  setActiveChat: (chatId: string, chat: ChatMessageRecord[]) => void;
  saveCalls: number;
  coalesceBeginCount: number;
  coalesceEndCount: number;
  getSaveCalls: () => number;
} {
  let chatId = initialChatId;
  let chat = initialChat;
  let saveCalls = 0;
  let coalesceDepth = 0;
  let dirtyInWindow = false;
  let coalesceBeginCount = 0;
  let coalesceEndCount = 0;

  const host: IHostGateway = {
    isHostReady: () => true,
    getChat: () => chat,
    getChatLength: () => chat.length,
    getChatId: () => chatId,
    getCharacterId: () => 'char_1',
    getUserName: () => 'User',
    getPersonaDescription: () => '',
    getCurrentCharacter: () => null,
    getExtensionSettings: () => null,
    saveSettingsDebounced: () => {},
    saveChat: async () => {
      if (coalesceDepth > 0) {
        dirtyInWindow = true;
        return true;
      }
      saveCalls += 1;
      return true;
    },
    beginCoalescedSaveWindow: () => {
      coalesceDepth += 1;
      coalesceBeginCount += 1;
      let closed = false;
      return async () => {
        if (closed) return;
        closed = true;
        coalesceDepth = Math.max(0, coalesceDepth - 1);
        coalesceEndCount += 1;
        if (coalesceDepth === 0 && dirtyInWindow) {
          dirtyInWindow = false;
          saveCalls += 1;
        }
      };
    },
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
    setActiveChat: (nextId: string, nextChat: ChatMessageRecord[]) => {
      chatId = nextId;
      chat = nextChat;
    },
    get saveCalls() {
      return saveCalls;
    },
    get coalesceBeginCount() {
      return coalesceBeginCount;
    },
    get coalesceEndCount() {
      return coalesceEndCount;
    },
    getSaveCalls: () => saveCalls,
  };
}

function createMockSettings(profileOverrides: Partial<ProfileSettingsState> = {}): ISettingsDomain {
  const profile: ProfileSettingsState = {
    version: 1,
    apiPresets: [],
    activeApiPresetId: '',
    featurePresetIds: {},
    autoFill: {
      enabled: true,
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
    ...profileOverrides,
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

  return {
    load: async () => snapshot,
    getSnapshot: () => snapshot,
    getActiveProfile: () => profile,
    getActiveIsolationCode: () => '',
    withWrite: async () => ({ ok: true, persisted: true, snapshot }),
    resolveApiPreset: () => null,
    listApiPresets: () => [],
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
}

function makeFreshV3Chat(): ChatMessageRecord[] {
  return [
    { name: 'System', is_user: false, mes: 'Opening' },
    { name: 'AI', is_user: false, mes: 'Floor 1 reply' },
    { name: 'AI', is_user: false, mes: 'Floor 2 reply' },
  ];
}

function makeSheet(key: string, name: string, headers: string[], rows: (string | number | null)[][]): TableSheet {
  const sheet = createEmptySheet({
    uid: key,
    name,
    headers,
    orderNo: 0,
  });
  sheet.content.push(...rows);
  return sheet;
}

describe('TableDomainService (real sql.js WASM)', () => {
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

  it('loads legacy Era 2 and Era 3 chats seamlessly and persists subsequent writes exclusively to udb_v3', async () => {
    const era2Chat = cloneMutableChat(GOLDEN_ERA2_CHAT);
    const mockHost = createMockHost('era2_chat', era2Chat);
    const persistence = new UnifiedChatPersistence();
    const engine = track(new SqliteEngine());
    const service = track(
      new TableDomainService({
        host: mockHost.host,
        persistence,
        sqliteEngine: engine,
      }),
    );

    expect(service.isSqlReadReady()).toBe(false);
    expect(() => service.queryReadOnly('SELECT 1;')).toThrow(TableRuntimeNotReadyError);

    const era2State = await service.loadChatSession('');
    expect(era2State.ready).toBe(true);
    expect(era2State.origin).toBe('legacy_migrated');
    expect(service.isSqlReadReady()).toBe(true);
    expect(service.getCatalog()).not.toBeNull();
    expect(Object.keys(service.getCatalog()!).filter(k => k.startsWith('sheet_'))).toContain('sheet_items');

    // Write via insertRow -> creates udb_v3 frame
    const commit = await service.insertRow('sheet_items', [null, '灵石', 100]);
    expect(commit.written).toBe(true);
    expect(era2Chat[era2Chat.length - 1]![UDB_V3_MESSAGE_FIELD]).toBeDefined();
    expect(mockHost.getSaveCalls()).toBe(1);

    // Switch to Era 3 chat
    const era3Chat = cloneMutableChat(GOLDEN_ERA3_CHAT);
    mockHost.setActiveChat('era3_chat', era3Chat);
    const era3State = await service.loadChatSession('');
    expect(era3State.ready).toBe(true);
    expect(era3State.origin).toBe('legacy_migrated');
    expect(era3State.epoch).toBeGreaterThan(era2State.epoch);
    expect(service.getCatalog()).not.toBeNull();

    // Reloading the mutated Era 2 chat now hits the udb_v3 fast path
    mockHost.setActiveChat('era2_chat', era2Chat);
    const reloaded = await service.loadChatSession('');
    expect(reloaded.origin).toBe('udb_v3');
  });

  it('enforces read-only SQL gate and rejects mutating queries', async () => {
    const chat = makeFreshV3Chat();
    const mockHost = createMockHost('ro_chat', chat);
    const persistence = new UnifiedChatPersistence();
    const engine = track(new SqliteEngine());
    const service = track(
      new TableDomainService({ host: mockHost.host, persistence, sqliteEngine: engine }),
    );

    await service.loadChatSession('');
    await service.upsertSheet(
      'sheet_chars',
      makeSheet('sheet_chars', '角色表', ['row_id', '姓名', '境界'], [
        [1, '林风', '筑基'],
        [2, '苏璃', '金丹'],
      ]),
    );

    const tableName = resolvePhysicalTableName('角色表', 'sheet_chars');
    const cols = mapSqlColumnIdentifiers(['row_id', '姓名', '境界']).mappings;
    const nameCol = cols[1]!.sqlName;

    const okResult = service.queryReadOnly(`SELECT row_id, ${nameCol} FROM ${tableName} ORDER BY row_id;`);
    expect(okResult.values).toEqual([
      [1, '林风'],
      [2, '苏璃'],
    ]);

    expect(() => service.queryReadOnly(`DELETE FROM ${tableName};`)).toThrow(ReadOnlySqlError);
    expect(() => service.queryReadOnly(`DROP TABLE ${tableName};`)).toThrow(ReadOnlySqlError);
  });

  it('applies AI fill responses with lock protection, blocks unauthorized SQL, and rolls back on SQL errors', async () => {
    const chat = makeFreshV3Chat();
    const scopeKey = getLockScopeKey('lock_chat', '');
    const mockSettings = createMockSettings({
      tableUpdateLocks: {
        [scopeKey]: {
          sheet_chars: {
            v: 2,
            rowIds: ['1'],
            colNames: [],
            cells: [['2', '境界']],
          },
        },
      },
      specialIndexLocks: {
        sheet_summary: true,
      },
    });
    const mockHost = createMockHost('lock_chat', chat);
    const persistence = new UnifiedChatPersistence();
    const engine = track(new SqliteEngine());
    const service = track(
      new TableDomainService({
        host: mockHost.host,
        persistence,
        sqliteEngine: engine,
        settings: mockSettings,
      }),
    );

    const updates: TableUpdateEvent[] = [];
    service.onTableUpdated(ev => updates.push(ev));

    await service.loadChatSession('');
    await service.upsertSheet(
      'sheet_chars',
      makeSheet('sheet_chars', '角色表', ['row_id', '姓名', '境界'], [
        [1, '林风', '筑基'],
        [2, '苏璃', '金丹'],
      ]),
    );
    await service.upsertSheet(
      'sheet_summary',
      {
        ...makeSheet('sheet_summary', '纪要表', ['row_id', '编码索引', '事件'], [
          [1, 'AM0001', '开局'],
        ]),
        orderNo: 1,
      },
    );

    const charsTable = resolvePhysicalTableName('角色表', 'sheet_chars');
    const summaryTable = resolvePhysicalTableName('纪要表', 'sheet_summary');
    const charsCols = mapSqlColumnIdentifiers(['row_id', '姓名', '境界']).mappings;
    const summaryCols = mapSqlColumnIdentifiers(['row_id', '编码索引', '事件']).mappings;

    // 1. Unauthorized SQL: default discard policy (legacy `!== false`)
    //    drops the statement and succeeds with zero changes; explicitly
    //    disabling discard rejects the whole response.
    const unauthRes = await service.applyAiFillResponse(
      `<tableEdit>UPDATE _udb_sheet_meta SET name = 'evil';</tableEdit>`,
    );
    expect(unauthRes.ok).toBe(true);
    expect(unauthRes.statementsExecuted).toBe(0);

    const unauthStrictRes = await service.applyAiFillResponse(
      `<tableEdit>UPDATE _udb_sheet_meta SET name = 'evil';</tableEdit>`,
      { discardUnauthorizedTableEdits: false },
    );
    expect(unauthStrictRes.ok).toBe(false);
    expect(unauthStrictRes.error).toMatch(/unauthorized/i);

    // 2. Failing multi-statement SQL rolls back atomically
    const rollbackRes = await service.applyAiFillResponse(
      `<tableEdit>
        INSERT INTO ${charsTable} (row_id, ${charsCols[1]!.sqlName}, ${charsCols[2]!.sqlName}) VALUES (3, '临时', '练气');
        INSERT INTO ${charsTable} (row_id, nonexistent_col) VALUES (4, 'boom');
      </tableEdit>`,
    );
    expect(rollbackRes.ok).toBe(false);
    expect(service.queryReadOnly(`SELECT row_id FROM ${charsTable} ORDER BY row_id;`).values).toEqual([[1], [2]]);

    // 3. Valid SQL + lock enforcement + special summary index sequence
    const aiResp = `
<tableEdit>
DELETE FROM ${charsTable} WHERE row_id = 1;
UPDATE ${charsTable} SET ${charsCols[1]!.sqlName} = '苏璃·真', ${charsCols[2]!.sqlName} = '化神' WHERE row_id = 2;
INSERT INTO ${charsTable} (row_id, ${charsCols[1]!.sqlName}, ${charsCols[2]!.sqlName}) VALUES (3, '陈默', '筑基');
UPDATE ${summaryTable} SET ${summaryCols[1]!.sqlName} = 'AM9999', ${summaryCols[2]!.sqlName} = '开局·改' WHERE row_id = 1;
INSERT INTO ${summaryTable} (row_id, ${summaryCols[1]!.sqlName}, ${summaryCols[2]!.sqlName}) VALUES (2, NULL, '新事件');
</tableEdit>
`;
    const applied = await service.applyAiFillResponse(aiResp, { source: 'auto_fill' });
    expect(applied.ok).toBe(true);
    expect(applied.lockedViolationsBlocked).toBe(3);

    const chars = service.getCatalog()!.sheet_chars as TableSheet;
    expect(chars.content.find(r => r[0] === 1)).toEqual([1, '林风', '筑基']);
    expect(chars.content.find(r => r[0] === 2)).toEqual([2, '苏璃·真', '金丹']);
    expect(chars.content.find(r => r[0] === 3)).toEqual([3, '陈默', '筑基']);

    const summary = service.getCatalog()!.sheet_summary as TableSheet;
    expect(summary.content.find(r => r[0] === 1)).toEqual([1, 'AM0001', '开局·改']);
    expect(summary.content.find(r => r[0] === 2)).toEqual([2, 'AM0002', '新事件']);

    // Verify SQLite stayed in sync with lock restoration
    const sqlRows = service.queryReadOnly(`SELECT row_id, ${charsCols[2]!.sqlName} FROM ${charsTable} ORDER BY row_id;`);
    expect(sqlRows.values).toEqual([
      [1, '筑基'],
      [2, '金丹'],
      [3, '筑基'],
    ]);
    expect(updates.length).toBeGreaterThanOrEqual(3);
  });

  it('serializes concurrent mutations without lost updates', async () => {
    const chat = makeFreshV3Chat();
    const mockHost = createMockHost('concurrent_chat', chat);
    const persistence = new UnifiedChatPersistence();
    const engine = track(new SqliteEngine());
    const service = track(
      new TableDomainService({ host: mockHost.host, persistence, sqliteEngine: engine }),
    );

    await service.loadChatSession('');
    await service.upsertSheet(
      'sheet_items',
      makeSheet('sheet_items', '道具表', ['row_id', '名称'], [[1, '基础道具']]),
    );

    // Fire 10 parallel inserts simultaneously
    await Promise.all(
      Array.from({ length: 10 }, (_, idx) =>
        service.insertRow('sheet_items', [idx + 2, `道具-${idx + 2}`]),
      ),
    );

    const sheet = service.getCatalog()!.sheet_items as TableSheet;
    expect(sheet.content.length).toBe(12); // header + 1 seed + 10 concurrent inserts
    const ids = sheet.content.slice(1).map(r => r[0]);
    expect(ids).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
  });

  it('aborts mid-flight AI fill with StaleEpochError on chat switch without cross-chat corruption', async () => {
    const chatA = makeFreshV3Chat();
    const chatB = makeFreshV3Chat();
    const mockHost = createMockHost('chat_A', chatA);
    const persistence = new UnifiedChatPersistence();
    const engine = track(new SqliteEngine());

    let resolveAi!: (result: AiCompletionResult) => void;
    const aiStarted = new Promise<void>(resolve => {
      // resolved inside complete()
      void resolve;
    });
    void aiStarted;

    let markAiStarted!: () => void;
    const aiStartedSignal = new Promise<void>(resolve => {
      markAiStarted = resolve;
    });

    const mockAi: IAiGateway = {
      complete: async (_req: AiCompletionRequest): Promise<AiCompletionResult> => {
        markAiStarted();
        return new Promise<AiCompletionResult>(resolve => {
          resolveAi = resolve;
        });
      },
      testConnection: async () => ({ ok: true, latencyMs: 1, model: 'mock' }),
      fetchOpencodeGoUsage: async () => null,
      getCallLogs: () => [],
      clearCallLogs: () => {},
      dispose: () => {},
    };

    const service = track(
      new TableDomainService({
        host: mockHost.host,
        persistence,
        sqliteEngine: engine,
        aiGateway: mockAi,
      }),
    );

    const fillStarts: TableFillStartEvent[] = [];
    service.onFillStart(ev => fillStarts.push(ev));

    // Seed Chat A
    await service.loadChatSession('');
    await service.upsertSheet(
      'sheet_chars',
      makeSheet('sheet_chars', '角色表', ['row_id', '姓名'], [[1, 'ChatA角色']]),
    );
    const charsTable = resolvePhysicalTableName('角色表', 'sheet_chars');
    const nameCol = mapSqlColumnIdentifiers(['row_id', '姓名']).mappings[1]!.sqlName;

    // Seed Chat B directly via switch
    mockHost.setActiveChat('chat_B', chatB);
    await service.loadChatSession('');
    await service.upsertSheet(
      'sheet_chars',
      makeSheet('sheet_chars', '角色表', ['row_id', '姓名'], [[1, 'ChatB角色']]),
    );

    // Switch back to Chat A and start a fill batch
    mockHost.setActiveChat('chat_A', chatA);
    await service.loadChatSession('');

    const fillPromise = service.runFillBatch({ mode: 'auto' });
    await aiStartedSignal;

    // While AI completion is in-flight for Chat A, user switches to Chat B!
    mockHost.setActiveChat('chat_B', chatB);
    await service.loadChatSession('');

    // Now the stale AI completion for Chat A resolves with a mutating SQL statement
    resolveAi({
      content: `<tableEdit>INSERT INTO ${charsTable} (row_id, ${nameCol}) VALUES (99, '污染数据');</tableEdit>`,
      model: 'mock',
      protocol: 'openai',
      durationMs: 10,
      logId: 'log_1',
    });

    await expect(fillPromise).rejects.toBeInstanceOf(StaleEpochError);

    // Verify Chat B is completely untouched
    const chatBSheet = service.getCatalog()!.sheet_chars as TableSheet;
    expect(chatBSheet.content.slice(1)).toEqual([[1, 'ChatB角色']]);

    // Verify Chat A also was NOT mutated by the stale completion
    const replayedA = await persistence.loadSlot(chatA, '');
    const chatASheet = replayedA.catalog!.sheet_chars as TableSheet;
    expect(chatASheet.content.slice(1)).toEqual([[1, 'ChatA角色']]);

    expect(fillStarts).toHaveLength(1);
    expect(mockHost.coalesceBeginCount).toBe(1);
    expect(mockHost.coalesceEndCount).toBe(1);
  });

  it('supports legacy DSL commands in applyAiFillResponse and CRUD update/delete/drop operations', async () => {
    const chat = makeFreshV3Chat();
    const mockHost = createMockHost('dsl_chat', chat);
    const persistence = new UnifiedChatPersistence();
    const engine = track(new SqliteEngine());
    const service = track(
      new TableDomainService({ host: mockHost.host, persistence, sqliteEngine: engine }),
    );

    await service.loadChatSession('');
    await service.upsertSheet(
      'sheet_chars',
      makeSheet('sheet_chars', '角色表', ['row_id', '姓名', '境界'], [
        [1, '林风', '筑基'],
        [2, '苏璃', '金丹'],
      ]),
    );

    const dslRes = await service.applyAiFillResponse(`
<tableEdit>
<!--
insertRow(0, {"0": "萧炎", "1": "斗师"})
updateRow(0, 0, {"1": "金丹"})
deleteRow(0, 1)
-->
</tableEdit>
`);
    expect(dslRes.ok).toBe(true);
    expect(dslRes.totalChanges).toBe(3);

    const afterDsl = service.getCatalog()!.sheet_chars as TableSheet;
    expect(afterDsl.content.slice(1)).toEqual([
      [1, '林风', '金丹'],
      [3, '萧炎', '斗师'],
    ]);

    await service.updateRow('sheet_chars', '3', [3, '萧炎', '斗王']);
    await service.deleteRow('sheet_chars', '1');
    const afterCrud = service.getCatalog()!.sheet_chars as TableSheet;
    expect(afterCrud.content.slice(1)).toEqual([[3, '萧炎', '斗王']]);

    await service.dropSheet('sheet_chars');
    expect(service.getCatalog()!.sheet_chars).toBeUndefined();
  });

  it('treats undefined specialIndexLocks as lock-enabled (renumber) and false as disabled (preserve)', async () => {
    const chat = makeFreshV3Chat();
    const mockHost = createMockHost('special_lock_chat', chat);
    const persistence = new UnifiedChatPersistence();
    const engine = track(new SqliteEngine());
    const service = track(
      new TableDomainService({
        host: mockHost.host,
        persistence,
        sqliteEngine: engine,
        settings: createMockSettings({ specialIndexLocks: {} }),
      }),
    );

    await service.loadChatSession('');
    await service.upsertSheet(
      'sheet_summary',
      makeSheet('sheet_summary', '纪要表', ['row_id', '编码索引', '事件'], [
        [1, 'AM0005', '开局'],
      ]),
    );

    // P0-09 master semantics: lock enabled by default -> the WHOLE index
    // column is renumbered sequentially by position on row mutation.
    await service.insertRow('sheet_summary', [2, 'BAD_CODE', '第二事件']);
    const afterDefaultLock = service.getCatalog()!.sheet_summary as TableSheet;
    expect(afterDefaultLock.content.find(r => r[0] === 1)?.[1]).toBe('AM0001');
    expect(afterDefaultLock.content.find(r => r[0] === 2)?.[1]).toBe('AM0002');

    // Explicit false disables sequencing -> existing codes (even garbled
    // or out-of-sequence ones) are left completely intact.
    const unlockedEngine = track(new SqliteEngine());
    const unlockedService = track(
      new TableDomainService({
        host: mockHost.host,
        persistence,
        sqliteEngine: unlockedEngine,
        settings: createMockSettings({ specialIndexLocks: { sheet_summary: false } }),
      }),
    );
    await unlockedService.loadChatSession('');
    await unlockedService.upsertSheet(
      'sheet_summary',
      makeSheet('sheet_summary', '纪要表', ['row_id', '编码索引', '事件'], [
        [1, 'CUSTOM-X', '开局'],
        [2, 'AM9999', '第二事件'],
      ]),
    );
    await unlockedService.insertRow('sheet_summary', [3, null, '第三事件']);
    const afterUnlock = unlockedService.getCatalog()!.sheet_summary as TableSheet;
    expect(afterUnlock.content.find(r => r[0] === 1)?.[1]).toBe('CUSTOM-X');
    expect(afterUnlock.content.find(r => r[0] === 2)?.[1]).toBe('AM9999');
    expect(afterUnlock.content.find(r => r[0] === 3)?.[1]).toBeNull();
  });

  it('loads migrated chat meta via loadChatSession() and exposes it via getChatMeta()', async () => {
    const era2Chat = cloneMutableChat(GOLDEN_ERA2_CHAT);
    const mockHost = createMockHost('meta_chat', era2Chat);
    const persistence = new UnifiedChatPersistence();
    const engine = track(new SqliteEngine());
    const service = track(
      new TableDomainService({ host: mockHost.host, persistence, sqliteEngine: engine }),
    );

    expect(service.getChatMeta()).toBeNull();
    await service.loadChatSession('');
    const meta = service.getChatMeta();
    expect(meta).not.toBeNull();
    expect(meta?.v).toBe(3);
  });

  it('uses real buildTableFillMessages, resolves tableApiPresetOverridesByName, and fires onFillRunEnded in finally', async () => {
    const chat: ChatMessageRecord[] = [
      { name: 'User', is_user: true, mes: 'Enter the valley' },
      { name: 'AI', is_user: false, mes: '<think>secret</think>Found a spirit sword.' },
    ];
    const mockHost = createMockHost('real_fill_chat', chat);
    const persistence = new UnifiedChatPersistence();
    const engine = track(new SqliteEngine());
    const capturedRequests: AiCompletionRequest[] = [];
    let failAi = false;

    const mockAi: IAiGateway = {
      complete: async (req: AiCompletionRequest): Promise<AiCompletionResult> => {
        capturedRequests.push(req);
        if (failAi) {
          throw new Error('AI boom');
        }
        return {
          content: '<tableEdit></tableEdit>',
          model: 'mock',
          protocol: 'openai',
          durationMs: 5,
          logId: 'log_fill',
        };
      },
      testConnection: async () => ({ ok: true, latencyMs: 1, model: 'mock' }),
      fetchOpencodeGoUsage: async () => null,
      getCallLogs: () => [],
      clearCallLogs: () => {},
      dispose: () => {},
    };

    const baseSettings = createMockSettings({
      apiPresets: [
        {
          id: 'preset_custom_1',
          name: 'CustomFill',
          protocol: 'openai',
          endpoint: 'https://example.test',
          apiKey: 'k',
          model: 'm',
          stream: false,
          reasoningEffort: 'auto',
          temperature: 0.7,
          maxTokens: 1000,
          contextLimitTokens: 8000,
          maxConcurrency: 1,
          rateLimitRpm: 60,
          customHeaders: {},
          extraPrompts: { scopeGuardTargets: [], safetyReviewTargets: [] },
        },
      ],
      sections: {
        charCardPrompt: [{ role: 'SYSTEM', content: 'Custom fill system!' }],
        tableContextExcludeRules: [{ start: '<think>', end: '</think>' }],
        tableApiPresetOverridesByName: { 角色表: 'CustomFill' },
      },
    });
    const mockSettings: ISettingsDomain = {
      ...baseSettings,
      listApiPresets: () => baseSettings.getActiveProfile().apiPresets,
    };

    const service = track(
      new TableDomainService({
        host: mockHost.host,
        persistence,
        sqliteEngine: engine,
        settings: mockSettings,
        aiGateway: mockAi,
      }),
    );

    let fillEndedCount = 0;
    service.onFillRunEnded(() => {
      fillEndedCount += 1;
    });

    await service.loadChatSession('');
    await service.upsertSheet(
      'sheet_chars',
      makeSheet('sheet_chars', '角色表', ['row_id', '姓名'], [[1, '林风']]),
    );

    await service.runFillBatch({ mode: 'manual' });
    expect(fillEndedCount).toBe(1);
    expect(capturedRequests).toHaveLength(1);
    expect(capturedRequests[0]?.presetId).toBe('preset_custom_1');
    expect(capturedRequests[0]?.messages[0]?.content).toBe('Custom fill system!');
    const fullPrompt = capturedRequests[0]?.messages.map(m => m.content).join('\n') ?? '';
    expect(fullPrompt).toContain('Found a spirit sword.');
    expect(fullPrompt).not.toContain('<think>secret</think>');
    expect(fullPrompt.includes('[1,"林风"]') || fullPrompt.includes('| 1 | 林风 |')).toBe(true);

    // onFillRunEnded must still fire in finally when AI throws across retries
    failAi = true;
    const failedBatch = await service.runFillBatch({ mode: 'manual', maxRetries: 2 });
    expect(failedBatch.ok).toBe(false);
    expect(failedBatch.results[0]?.error).toBe('AI boom');
    expect(fillEndedCount).toBe(2);
  });

  it('retries on short output, missing <tableEdit>, and SQL error; discards unauthorized edits when enabled', async () => {
    const chat: ChatMessageRecord[] = [
      { name: 'User', is_user: true, mes: 'Go' },
      { name: 'AI', is_user: false, mes: 'Updated hero.' },
    ];
    const mockHost = createMockHost('retry_chat', chat);
    const persistence = new UnifiedChatPersistence();
    const engine = track(new SqliteEngine());
    const service = track(
      new TableDomainService({ host: mockHost.host, persistence, sqliteEngine: engine }),
    );
    await service.loadChatSession('');
    await service.upsertSheet('sheet_chars', makeSheet('sheet_chars', '角色表', ['row_id', '姓名'], [[1, '林风']]));
    const charsPhysical = engine.getTableNames(false)[0]!;
    const charsNameCol = engine.getTableColumns(charsPhysical)[1]!.name;
    const replies = [
      'short', // fails minResponseLength
      'no tableEdit tags at all here, long enough response', // fails missing <tableEdit>
      `<tableEdit>INSERT INTO unauthorized_tbl (x) VALUES (1); INSERT INTO ${charsPhysical} (row_id, ${charsNameCol}) VALUES (2, '叶凡');</tableEdit>`,
    ];
    let callIdx = 0;
    const mockAi: IAiGateway = {
      complete: async (): Promise<AiCompletionResult> => ({
        content: replies[Math.min(callIdx++, replies.length - 1)]!,
        model: 'mock',
        protocol: 'openai',
        durationMs: 1,
        logId: `log_${callIdx}`,
      }),
      testConnection: async () => ({ ok: true, latencyMs: 1, model: 'mock' }),
      fetchOpencodeGoUsage: async () => null,
      getCallLogs: () => [],
      clearCallLogs: () => {},
      dispose: () => {},
    };
    const service2 = track(
      new TableDomainService({ host: mockHost.host, persistence, sqliteEngine: engine, aiGateway: mockAi }),
    );
    await service2.loadChatSession('');

    const missingTagDirect = await service2.applyAiFillResponse('plain text without tag');
    expect(missingTagDirect.ok).toBe(false);
    expect(missingTagDirect.error).toContain('<tableEdit>');

    const res = await service2.runFillBatch({
      mode: 'manual',
      maxRetries: 3,
      retryDelayMs: 0,
      minResponseLength: 10,
      discardUnauthorizedTableEdits: true,
    });
    expect(res.ok).toBe(true);
    expect(callIdx).toBe(3);
    const sheet = service2.getCatalog()?.['sheet_chars'] as { content: unknown[][] };
    expect(sheet.content.some(row => row[1] === '叶凡')).toBe(true);
  });

  it('supports batchUpdateRows, pruneFramesBeyondRetainLayers, and flight mode lifecycle', async () => {
    const chat: ChatMessageRecord[] = [
      { name: 'AI', is_user: false, mes: 'F1' },
      { name: 'AI', is_user: false, mes: 'F2' },
      { name: 'AI', is_user: false, mes: 'F3' },
      { name: 'AI', is_user: false, mes: 'F4' },
    ];
    const mockHost = createMockHost('flight_prune_chat', chat);
    const persistence = new UnifiedChatPersistence();
    const engine = track(new SqliteEngine());
    const service = track(
      new TableDomainService({ host: mockHost.host, persistence, sqliteEngine: engine }),
    );
    await service.loadChatSession('');

    await service.upsertSheet(
      'sheet_chronicle',
      makeSheet('sheet_chronicle', '纪要表', ['row_id', '事件'], [[1, '事件1'], [2, '事件2']]),
      0,
    );
    await service.insertRow('sheet_chronicle', [3, '事件3'], 1);
    await service.batchUpdateRows(
      'sheet_chronicle',
      [
        { rowId: '1', values: [1, '事件1-改'] },
        { rowId: '2', values: [2, '事件2-改'] },
      ],
      2,
    );
    const afterBatch = service.getCatalog()?.['sheet_chronicle'] as { content: unknown[][] };
    expect(afterBatch.content[1]?.[1]).toBe('事件1-改');
    expect(afterBatch.content[2]?.[1]).toBe('事件2-改');

    // Prune keeping only last 2 AI floors (boundary at idx 2). The legacy
    // 20-layer buffer gate is bypassed explicitly here (small fixture chat).
    const pruned = await service.pruneFramesBeyondRetainLayers(2, { force: true });
    expect(pruned.prunedCount).toBe(2);
    expect(pruned.promotedBoundaryIndex).toBe(2);
    expect(chat[0]?.['udb_v3']).toBeUndefined();
    expect(chat[1]?.['udb_v3']).toBeUndefined();

    // Enable flight mode
    const enabled = await service.transitionFlightMode(true, { messageIndex: 3 });
    expect(enabled.ok).toBe(true);
    expect(enabled.state.enabled).toBe(true);
    expect(service.getCatalog()?.[enabled.state.bigSummarySheetKey]).toBeDefined();

    // Insert big summary row -> hides pre-existing chronicle rows [1, 2, 3]
    await service.insertRow(enabled.state.bigSummarySheetKey, [1, '第一阶段', '阶段总结'], 3);
    expect(service.getHiddenChronicleRowIds()).toEqual(['1', '2', '3']);

    // Disable flight mode -> clears big summary sheet and hiddenRowIds
    const disabled = await service.transitionFlightMode(false, { messageIndex: 3 });
    expect(disabled.ok).toBe(true);
    expect(service.getFlightModeState().enabled).toBe(false);
    expect(service.getHiddenChronicleRowIds()).toEqual([]);
    expect(service.getCatalog()?.[enabled.state.bigSummarySheetKey]).toBeUndefined();
  });

  it('rejects enabling flight mode when visible chronicle rows exceed 15', async () => {
    const chat: ChatMessageRecord[] = [{ name: 'AI', is_user: false, mes: 'F1' }];
    const mockHost = createMockHost('flight_limit_chat', chat);
    const persistence = new UnifiedChatPersistence();
    const engine = track(new SqliteEngine());
    const service = track(
      new TableDomainService({ host: mockHost.host, persistence, sqliteEngine: engine }),
    );
    await service.loadChatSession('');
    const rows = Array.from({ length: 16 }, (_, idx) => [idx + 1, `事件${idx + 1}`]);
    await service.upsertSheet(
      'sheet_chronicle',
      makeSheet('sheet_chronicle', '纪要表', ['row_id', '事件'], rows),
    );

    const res = await service.transitionFlightMode(true);
    expect(res.ok).toBe(false);
    expect(res.reason).toBe('too_many_visible_chronicle_rows');
    expect(res.visibleCount).toBe(16);
  });

  it('deleteDataInFloorRange removes only requested floors and preserves outside floors without wiping other rows', async () => {
    const chat: ChatMessageRecord[] = [
      { name: 'AI', is_user: false, mes: 'Floor 1' }, // AI floor 1 (idx 0)
      { name: 'AI', is_user: false, mes: 'Floor 2' }, // AI floor 2 (idx 1)
      { name: 'AI', is_user: false, mes: 'Floor 3' }, // AI floor 3 (idx 2)
    ];
    const mockHost = createMockHost('range_del_chat', chat);
    const persistence = new UnifiedChatPersistence();
    const engine = track(new SqliteEngine());
    const service = track(
      new TableDomainService({ host: mockHost.host, persistence, sqliteEngine: engine }),
    );

    await service.loadChatSession('');
    await service.upsertSheet(
      'sheet_chars',
      makeSheet('sheet_chars', '角色表', ['row_id', '姓名'], [[1, 'Floor1Char']]),
      0,
    );
    await service.insertRow('sheet_chars', [2, 'Floor2Char'], 1);
    await service.insertRow('sheet_chars', [3, 'Floor3Char'], 2);

    // Delete ONLY AI floor 2
    const rangeRes = await service.deleteDataInFloorRange(2, 2);
    expect(rangeRes.ok).toBe(true);
    expect(rangeRes.removedFrames).toBe(1);

    const remaining = service.getCatalog()!.sheet_chars as TableSheet;
    expect(remaining.content.slice(1)).toEqual([
      [1, 'Floor1Char'],
      [3, 'Floor3Char'],
    ]);

    // Deleting floor 1 (a snapshot) promotes floor 3 delta to snapshot and preserves Floor3Char!
    const snapDelRes = await service.deleteDataInFloorRange(1, 1);
    expect(snapDelRes.ok).toBe(true);
    expect(snapDelRes.removedFrames).toBe(1);
    expect(snapDelRes.modifiedFrames).toBe(1);
    const afterSnapDel = service.getCatalog()!.sheet_chars as TableSheet;
    expect(afterSnapDel.content.slice(1)).toEqual([[3, 'Floor3Char']]);

    // Sheet-scoped range delete reverts only target sheet while leaving other sheet untouched
    await service.upsertSheet(
      'sheet_items',
      makeSheet('sheet_items', '道具表', ['row_id', '物品'], [[1, '剑']]),
      2,
    );
    const scopedRes = await service.deleteDataInFloorRange(3, 3, ['sheet_items']);
    expect(scopedRes.ok).toBe(true);
    expect(service.getCatalog()!.sheet_items).toBeUndefined();
    expect((service.getCatalog()!.sheet_chars as TableSheet).content.slice(1)).toEqual([[3, 'Floor3Char']]);
  });

  it('purgeChatData clears frames and chat meta for current isolation key and resets SQLite', async () => {
    const chat = makeFreshV3Chat();
    const mockHost = createMockHost('purge_chat', chat);
    const persistence = new UnifiedChatPersistence();
    const engine = track(new SqliteEngine());
    const service = track(
      new TableDomainService({ host: mockHost.host, persistence, sqliteEngine: engine }),
    );

    const updates: TableUpdateEvent[] = [];
    service.onTableUpdated(ev => updates.push(ev));

    await service.loadChatSession('iso_a');
    await service.upsertSheet(
      'sheet_chars',
      makeSheet('sheet_chars', '角色表', ['row_id', '姓名'], [[1, '林风']]),
    );
    // Also place a frame in another isolation key to ensure isolation safety
    persistence.commitSlot(
      chat,
      0,
      'iso_b',
      service.getCatalog()!,
      { source: 'system', forceSnapshot: true },
    );

    const purgeRes = await service.purgeChatData();
    expect(purgeRes.ok).toBe(true);
    expect(purgeRes.clearedFrames).toBe(1);
    // P0-02: purge resets to a fresh header-only template catalog (valid
    // catalog, no sheets for the empty mock template) instead of null.
    expect(service.getCatalog()).not.toBeNull();
    expect(Object.keys(service.getCatalog()!).filter(k => k.startsWith('sheet_'))).toEqual([]);
    expect(service.getSessionState().origin).toBe('empty');
    expect(chat[chat.length - 1]?.[UDB_V3_MESSAGE_FIELD]).toBeUndefined();
    // iso_b frame must stay untouched
    const isoBEnvelope = chat[0]?.[UDB_V3_MESSAGE_FIELD] as Record<string, unknown> | undefined;
    expect(isoBEnvelope?.iso_b).toBeDefined();
    expect(updates.length).toBeGreaterThanOrEqual(2);
  });

  it('applyTemplateCatalog preserves matching existing rows by sheetKey/name/column and writes snap + sheet guide', async () => {
    const chat = makeFreshV3Chat();
    const mockHost = createMockHost('tpl_apply_chat', chat);
    const persistence = new UnifiedChatPersistence();
    const engine = track(new SqliteEngine());
    const service = track(
      new TableDomainService({ host: mockHost.host, persistence, sqliteEngine: engine }),
    );

    await service.loadChatSession('tpl_iso');
    await service.upsertSheet(
      'sheet_chars_old',
      makeSheet('sheet_chars_old', '角色表', ['row_id', '姓名', '境界'], [
        [1, '林风', '筑基'],
        [2, '苏璃', '金丹'],
      ]),
    );

    const templateCatalog = {
      mate: {
        type: 'chatSheets',
        version: 1,
        updateConfigUiSentinel: -1,
        globalInjectionConfig: {
          readableEntryPlacement: { position: 'at_depth_as_system', depth: 2, order: 10000 },
          wrapperPlacement: { position: 'at_depth_as_system', depth: 2, order: 10000 },
        },
      },
      sheet_chars_new: makeSheet('sheet_chars_new', '角色表', ['row_id', '姓名', '新字段', '境界'], []),
      sheet_quests: makeSheet('sheet_quests', '任务表', ['row_id', '标题'], [[1, '入门试炼']]),
    };

    const res = await service.applyTemplateCatalog(templateCatalog, { preserveExistingRows: true });
    expect(res.ok).toBe(true);
    expect(res.preservedRowCount).toBe(2);
    expect(res.updatedSheets).toEqual(['sheet_chars_new']);
    expect(res.addedSheets).toEqual(['sheet_quests']);

    const live = service.getCatalog()!;
    expect(live.sheet_chars_old).toBeUndefined();
    const chars = live.sheet_chars_new as TableSheet;
    expect(chars.content.slice(1)).toEqual([
      [1, '林风', null, '筑基'],
      [2, '苏璃', null, '金丹'],
    ]);
    expect((live.sheet_quests as TableSheet).content.slice(1)).toEqual([[1, '入门试炼']]);

    // Sheet guide written to chat[0].udb_v3_meta
    const rawMeta = chat[0]?.[UDB_V3_CHAT_META_FIELD] as { sheetGuides?: Record<string, { sheets: unknown[] }> } | undefined;
    expect(rawMeta?.sheetGuides?.tpl_iso?.sheets).toHaveLength(2);
    expect(service.getChatMeta()?.sheetGuides.tpl_iso?.sheets).toHaveLength(2);
  });
});
