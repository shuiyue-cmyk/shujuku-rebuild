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

    // 1. Unauthorized SQL target is rejected with no state change
    const unauthRes = await service.applyAiFillResponse(
      `<tableEdit>UPDATE _udb_sheet_meta SET name = 'evil';</tableEdit>`,
    );
    expect(unauthRes.ok).toBe(false);
    expect(unauthRes.error).toMatch(/unauthorized/i);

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
});
