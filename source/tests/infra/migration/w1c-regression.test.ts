import { describe, expect, it } from 'vitest';
import type { ChatMessageRecord } from '@core/contracts';
import { createEmptySheet, deepCloneTableCatalog } from '@core/table-model';
import type { TableCatalog, TableMate, TableSheet } from '@core/table-model';
import { LegacySettingsMigrator, getLegacyProfileSettingsKey } from '@infra/migration';
import { LegacyChatImporter, repairLegacyAutoMergedRowTails } from '@infra/migration/chat-migrator';
import {
  LEGACY_AGENT_FINAL_GENERATION_GREENLIGHTS_COMMENT,
  LEGACY_AGENT_WORLDBOOK_CONFIG_COMMENT,
  LEGACY_AGENT_WORLDBOOK_SNAPSHOT_COMMENT,
  applyLegacyAgentWorldbookStateToSettings,
  extractLegacyAgentWorldbookState,
} from '@infra/migration/settings-migrator';
import { UnifiedChatPersistence } from '@infra/migration/unified-chat-loader';
import { UdbV3JournalStore } from '@infra/persistence/journal-store';
import { UDB_V3_FORMAT_VERSION } from '@infra/persistence/types';
import { decodeCatalogCompact } from '@infra/persistence/codec';
import {
  extractCatalogFromSqlite,
  hydrateCatalogToSqlite,
} from '@infra/sqlite/schema-hydrator';
import { SqliteEngine } from '@infra/sqlite/sqlite-engine';

const fixedClock = { now: () => 1700100000000 };

function createMate(): TableMate {
  return {
    type: 'chatSheets',
    version: 3,
    updateConfigUiSentinel: 1,
    globalInjectionConfig: {
      readableEntryPlacement: { position: 'at_depth_as_system', depth: 2, order: 10000 },
      wrapperPlacement: { position: 'at_depth_as_system', depth: 2, order: 9999 },
    },
  };
}

function createCatalog(): TableCatalog {
  const chars = createEmptySheet({
    uid: 'uid_chars',
    name: '角色表',
    headers: ['row_id', '姓名', '位置'],
    orderNo: 1,
  });
  chars.content.push([1, '林黛玉', '潇湘馆'], [2, '薛宝钗', '蘅芜苑']);
  const events = createEmptySheet({
    uid: 'uid_events',
    name: '事件表',
    headers: ['row_id', '事件', '摘要'],
    orderNo: 2,
  });
  events.content.push([1, '初入贾府', '拜见荣国府']);
  return { mate: createMate(), sheet_chars: chars, sheet_events: events };
}

function createChat(count: number): ChatMessageRecord[] {
  const chat: ChatMessageRecord[] = [];
  for (let i = 0; i < count; i += 1) {
    chat.push({ name: i % 2 === 0 ? 'User' : 'Assistant', is_user: i % 2 === 0, mes: `m${i}` });
  }
  return chat;
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    for (const entry of Object.values(value as Record<string, unknown>)) {
      deepFreeze(entry);
    }
    Object.freeze(value);
  }
  return value;
}

function rawSheet(sheetKey: string, name: string, rows: unknown[], orderNo = 0): Record<string, unknown> {
  return {
    uid: sheetKey,
    name,
    orderNo,
    content: rows,
    sourceData: {},
    updateConfig: {},
    exportConfig: {},
  };
}

describe('W1-C settings migration: Chinese preset ids + Agent state (P0-B1/P0-E5)', () => {
  it('assigns deterministic collision-free ids to multiple Chinese presets and remaps references', () => {
    const settings: Record<string, unknown> = {
      apiPresets: [
        { name: '深求', apiConfig: { endpoint: 'https://a.example/v1', model: 'm1', apiKey: 'k1' } },
        { name: '克劳德', apiConfig: { endpoint: 'https://b.example/v1', model: 'm2', apiKey: 'k2' } },
        { name: '中转站', apiConfig: { endpoint: 'https://c.example/v1', model: 'm3', apiKey: 'k3' } },
      ],
      activeApiPresetId: '深求',
      featurePresetIds: { table: '克劳德' },
      tableApiPreset: '中转站',
    };
    const namespace: Record<string, unknown> = {
      [getLegacyProfileSettingsKey('')]: settings,
    };
    const bundle = new LegacySettingsMigrator().migrateFromRawNamespace(namespace);
    const migrated = bundle.profiles['']!.settings!;
    const presets = migrated['apiPresets'] as Array<Record<string, unknown>>;
    expect(presets).toHaveLength(3);
    const ids = presets.map(p => String(p['id']));
    expect(new Set(ids).size).toBe(3);
    expect(ids).not.toContain('preset_default');
    expect(ids.every(id => id.startsWith('preset_'))).toBe(true);
    // References follow the assigned ids.
    expect(migrated['activeApiPresetId']).toBe(ids[0]);
    expect((migrated['featurePresetIds'] as Record<string, unknown>)['table']).toBe(ids[1]);
    expect(migrated['tableApiPreset']).toBe(ids[2]);
    // Names/endpoints preserved.
    expect(presets.map(p => p['name'])).toEqual(['深求', '克劳德', '中转站']);
    // Input not mutated (migrator is read-only on the raw namespace object copy semantics:
    // the source preset objects gain no id because the migrator clones on parse).
    const sourcePresets = settings['apiPresets'] as Array<Record<string, unknown>>;
    expect(sourcePresets[0]!['id']).toBeUndefined();
  });

  it('disambiguates same-slug ASCII preset names deterministically', () => {
    const namespace: Record<string, unknown> = {
      [getLegacyProfileSettingsKey('')]: {
        apiPresets: [
          { name: 'My Preset!', apiConfig: { model: 'a' } },
          { name: 'My Preset?', apiConfig: { model: 'b' } },
        ],
      },
    };
    const bundle = new LegacySettingsMigrator().migrateFromRawNamespace(namespace);
    const presets = bundle.profiles['']!.settings!['apiPresets'] as Array<Record<string, unknown>>;
    expect(String(presets[0]!['id'])).toBe('preset_my_preset');
    expect(String(presets[1]!['id'])).toBe('preset_my_preset_2');
  });

  it('inherits legacy global streaming/reasoning fallbacks into presets lacking them (track05 P2-1)', () => {
    const namespace: Record<string, unknown> = {
      [getLegacyProfileSettingsKey('')]: {
        streamingEnabled: true,
        reasoningEffort: 'high',
        apiPresets: [
          { name: '深求', apiConfig: { model: 'a' } },
          { name: '克劳德', stream: false, reasoningEffort: 'low', apiConfig: { model: 'b' } },
        ],
        sections: {
          apiPresets: [
            { name: '深求', apiConfig: { model: 'a' } },
          ],
        },
      },
    };
    const bundle = new LegacySettingsMigrator().migrateFromRawNamespace(namespace);
    const migrated = bundle.profiles['']!.settings!;
    const presets = migrated['apiPresets'] as Array<Record<string, unknown>>;
    expect(presets[0]!['streamingEnabled']).toBe(true);
    expect(presets[0]!['reasoningEffort']).toBe('high');
    // Explicit preset values win over the global fallback.
    expect(presets[1]!['stream']).toBe(false);
    expect(presets[1]!['streamingEnabled']).toBeUndefined();
    expect(presets[1]!['reasoningEffort']).toBe('low');
    // Sections mirror copy shares the primary collection's assigned id.
    const mirror = (migrated['sections'] as Record<string, unknown>)['apiPresets'] as Array<Record<string, unknown>>;
    expect(mirror[0]!['id']).toBe(presets[0]!['id']);
  });

  it('preserves the shared id for half-migrated apiPresets/sections mirrors (P2-08)', () => {
    const namespace: Record<string, unknown> = {
      [getLegacyProfileSettingsKey('')]: {
        apiPresets: [
          { id: 'preset_shared_alpha', name: '共享预设', apiConfig: { endpoint: 'https://a.example/v1', model: 'm1' } },
          { id: 'preset_shared_beta', name: 'BetaPreset', apiConfig: { endpoint: 'https://b.example/v1', model: 'm2' } },
        ],
        sections: {
          apiPresets: [
            { id: 'preset_shared_alpha', name: '共享预设', apiConfig: { endpoint: 'https://a.example/v1', model: 'm1' } },
            { id: 'preset_shared_beta', name: 'BetaPreset', apiConfig: { endpoint: 'https://b.example/v1', model: 'm2' } },
          ],
        },
      },
    };
    const bundle = new LegacySettingsMigrator().migrateFromRawNamespace(namespace);
    const migrated = bundle.profiles['']!.settings!;
    const presets = migrated['apiPresets'] as Array<Record<string, unknown>>;
    const mirror = (migrated['sections'] as Record<string, unknown>)['apiPresets'] as Array<Record<string, unknown>>;
    expect(presets.map(p => p['id'])).toEqual(['preset_shared_alpha', 'preset_shared_beta']);
    expect(mirror.map(p => p['id'])).toEqual(['preset_shared_alpha', 'preset_shared_beta']);
    expect(mirror.some(p => String(p['id']).endsWith('_2'))).toBe(false);
  });

  it('migrates legacy Agent control/snapshot/prompts/favorites into vnext sections', () => {
    const namespace: Record<string, unknown> = {
      [getLegacyProfileSettingsKey('')]: {
        agentFavoriteWorldbooks: ['收藏书A', '收藏书B'],
        plotSettings: {
          agentWorldbookControl: { mode: 'agent', agentApiPreset: '深求', worldbookScope: 'all' },
          agentWorldbookControlSnapshot: { books: { 老书: { entries: {} } } },
          agentPromptTemplates: { decision: 'DECISION_PROMPT', skillify: 'SKILLIFY_PROMPT' },
        },
      },
    };
    const bundle = new LegacySettingsMigrator().migrateFromRawNamespace(namespace);
    const migrated = bundle.profiles['']!.settings!;
    const sections = migrated['sections'] as Record<string, unknown>;
    expect(sections['agentWorldbookControl']).toEqual({ mode: 'agent', agentApiPreset: '深求', worldbookScope: 'all' });
    expect(sections['agentWorldbookControlSnapshot']).toEqual({ books: { 老书: { entries: {} } } });
    expect(sections['agentPromptTemplateDefaults']).toEqual({ decision: 'DECISION_PROMPT', skillify: 'SKILLIFY_PROMPT' });
    expect(sections['favoriteWorldbooks']).toEqual(['收藏书A', '收藏书B']);
    // Legacy keys preserved for rollback safety.
    const plot = migrated['plotSettings'] as Record<string, unknown>;
    expect(plot['agentWorldbookControl']).toEqual({ mode: 'agent', agentApiPreset: '深求', worldbookScope: 'all' });
    expect(migrated['agentFavoriteWorldbooks']).toEqual(['收藏书A', '收藏书B']);
  });
});

describe('W1-C journal: same-floor consecutive commits + noop supersede (P0-D1/P2-4)', () => {
  it('preserves both groups when the same floor is committed twice with chained previousCatalog', () => {
    const store = new UdbV3JournalStore({ clock: fixedClock });
    const chat = createChat(3);
    const base = createCatalog();
    store.commitCatalogAtFloor(chat, 0, '', base, { source: 'manual_fill' });

    const group1 = deepCloneTableCatalog(base);
    (group1.sheet_chars as TableSheet).content[1]![2] = '怡红院';
    store.commitCatalogAtFloor(chat, 1, '', group1, { source: 'group_fill', previousCatalog: base });

    const group2 = deepCloneTableCatalog(group1);
    (group2.sheet_events as TableSheet).content[1]![2] = '改摘要-第二组';
    store.commitCatalogAtFloor(chat, 1, '', group2, { source: 'group_fill', previousCatalog: group1 });

    const replay = store.replayUpTo(chat, '', 1);
    expect(replay.found).toBe(true);
    expect((replay.catalog!.sheet_chars as TableSheet).content[1]![2]).toBe('怡红院');
    expect((replay.catalog!.sheet_events as TableSheet).content[1]![2]).toBe('改摘要-第二组');
  });

  it('replaces (not silently keeps) an existing frame when recommitting the pre-floor state', () => {
    const store = new UdbV3JournalStore({ clock: fixedClock });
    const chat = createChat(3);
    const base = createCatalog();
    store.commitCatalogAtFloor(chat, 0, '', base, { source: 'manual_fill' });

    const changed = deepCloneTableCatalog(base);
    (changed.sheet_chars as TableSheet).content[1]![2] = '临时改动';
    store.commitCatalogAtFloor(chat, 1, '', changed, { source: 'auto_fill', previousCatalog: base });

    // Revert floor 1 back to the floor-0 state: must supersede the old frame.
    const revert = store.commitCatalogAtFloor(chat, 1, '', deepCloneTableCatalog(base), {
      source: 'manual_crud',
      previousCatalog: changed,
    });
    expect(revert.written).toBe(true);
    const replay = store.replayUpTo(chat, '', 1);
    expect((replay.catalog!.sheet_chars as TableSheet).content[1]![2]).toBe('潇湘馆');
  });

  it('rejects corrupt frames with non-sheet keys for mate/__proto__', () => {
    const store = new UdbV3JournalStore({ logger: { debug() {}, info() {}, warn() {}, error() {} } });
    const chat = createChat(2);
    chat[0]![ 'udb_v3'] = {
      '': {
        v: UDB_V3_FORMAT_VERSION,
        kind: 'delta',
        seq: 1,
        createdAt: 1,
        source: 'auto_fill',
        delta: { sheets: [{ sheetKey: 'mate', upsertRows: [[1]] }] },
      },
    };
    expect(store.readSlotFrame(chat[0], '')).toBeNull();

    const decoded = decodeCatalogCompact({
      mate: createMate(),
      sheets: [
        { sheetKey: 'mate', uid: 'x', name: 'evil', headers: ['row_id'], rows: [] },
        { sheetKey: '__proto__', uid: 'y', name: 'evil2', headers: ['row_id'], rows: [] },
        { sheetKey: 'sheet_ok', uid: 'z', name: '正常表', headers: ['row_id'], rows: [] },
      ] as never,
    });
    expect(decoded.mate.type).toBe('chatSheets');
    expect((decoded as Record<string, unknown>)['sheet_ok']).toBeDefined();
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
  });
});

describe('W1-C loader: tombstones, no-resurrection, chatMetadata passthrough (P0-B5/P0-B6/P2-3)', () => {
  function legacyChat(): ChatMessageRecord[] {
    return [
      { name: 'System', is_user: false, mes: 'init' },
      {
        name: 'AI',
        is_user: false,
        mes: 'floor1',
        TavernDB_ACU_Data: {
          sheet_chars: rawSheet('sheet_chars', '角色表', [
            ['row_id', '姓名', '位置'],
            ['1', '林黛玉', '潇湘馆'],
          ]),
        },
      },
    ];
  }

  it('clearSlot tombstones the slot so legacy data never resurrects, even after meta deletion', async () => {
    const persistence = new UnifiedChatPersistence({ clock: fixedClock });
    const chat = legacyChat();

    const before = await persistence.loadSlot(chat, '');
    expect(before.found).toBe(true);

    const cleared = persistence.clearSlot(chat, '');
    expect(cleared).toBe(0); // no v3 frames existed yet
    expect(persistence.isLegacySuppressed(chat, '')).toBe(true);

    const after = await persistence.loadSlot(chat, '');
    expect(after.found).toBe(false);
    expect(after.catalog).toBeNull();

    // Legacy fields are still physically present (never mutated)...
    expect(chat[1]!['TavernDB_ACU_Data']).toBeDefined();
    // ...but deleting udb_v3_meta entirely must not resurrect them either.
    delete chat[0]!['udb_v3_meta'];
    const afterMetaWipe = await persistence.loadSlot(chat, '');
    expect(afterMetaWipe.found).toBe(false);

    // A fresh v3 write clears the tombstone and wins.
    const catalog = createCatalog();
    persistence.commitSlot(chat, 1, '', catalog, { source: 'manual_fill' });
    expect(persistence.isLegacySuppressed(chat, '')).toBe(false);
    const reloaded = await persistence.loadSlot(chat, '');
    expect(reloaded.source).toBe('udb_v3');
    expect(reloaded.catalog).toEqual(catalog);
  });

  it('forwards chatMetadata+activeChatId on first write so authoritative scoped config/guide persist', async () => {
    const persistence = new UnifiedChatPersistence({ clock: fixedClock });
    const chat = legacyChat();
    const chatMetadata: Record<string, unknown> = {
      TavernDB_ACU_ScopedConfig: {
        version: 2,
        template: { '': { mode: 'meta_template' } },
      },
      TavernDB_ACU_ScopedConfig__chatId: 'chat-42',
      TavernDB_ACU_InternalSheetGuide: {
        version: 2,
        tags: {
          '': {
            updatedAt: 7,
            data: {
              mate: { type: 'chatSheets', version: 2 },
              sheet_chars: rawSheet('sheet_chars', '角色表', [['row_id', '姓名', '位置']]),
            },
          },
        },
      },
      TavernDB_ACU_InternalSheetGuide__chatId: 'chat-42',
    };

    const catalog = createCatalog();
    persistence.commitSlot(chat, 1, '', catalog, {
      source: 'manual_fill',
      chatMetadata,
      activeChatId: 'chat-42',
    });

    // Even without re-passing chatMetadata, the first write pinned the
    // authoritative metadata instead of an empty shadow meta.
    const loaded = persistence.loadChatMeta(chat);
    expect(loaded.source).toBe('udb_v3');
    expect(loaded.meta!.scopedConfigs['']).toMatchObject({ template: { mode: 'meta_template' } });
    expect(loaded.meta!.sheetGuides['']?.sheets.map(s => s.sheetKey)).toEqual(['sheet_chars']);
  });

  it('recovers from legacy when only orphan v3 deltas exist without a base snap (P0-13)', async () => {
    const persistence = new UnifiedChatPersistence({ clock: fixedClock });
    const chat = legacyChat();
    chat[1]!['udb_v3'] = {
      '': {
        v: UDB_V3_FORMAT_VERSION,
        kind: 'delta',
        seq: 1,
        createdAt: 1,
        source: 'auto_fill',
        delta: { sheets: [{ sheetKey: 'sheet_chars', upsertRows: [['1', '幽灵', 'x']] }] },
      },
    };
    // P0-13: when the sole snapshot floor was deleted leaving orphan v3 deltas,
    // recover from legacy frames rather than wiping the table to null.
    const loaded = await persistence.loadSlot(chat, '');
    expect(loaded.found).toBe(true);
    expect(loaded.catalog).not.toBeNull();
    expect(loaded.warnings.some(w => w.includes('orphan') || w.includes('snapshot') || w.includes('legacy'))).toBe(true);
  });
});

describe('W1-C Era3 replay: alias rebinding, DSL, replacement anchor, vector fallback (P0-B7/P1-3/P1-4/P1-5)', () => {
  const importer = new LegacyChatImporter({ createSqliteEngine: () => new SqliteEngine(), clock: fixedClock });

  it('rebinds historical table/column names in sql_sheet_batch to current physical names', async () => {
    const heroSheet = rawSheet('sheet_hero', '英雄表', [
      ['row_id', '姓名', '生命值'],
      ['1', '艾莉丝', '100'],
    ]);
    (heroSheet['sourceData'] as Record<string, unknown>)['ddl'] =
      'CREATE TABLE yingxiong (row_id INTEGER PRIMARY KEY, name TEXT, hp INTEGER);';
    const chat: ChatMessageRecord[] = [
      { name: 'System', is_user: false, mes: 'init' },
      {
        name: 'AI',
        is_user: false,
        mes: 'floor1',
        TavernDB_ACU_IsolatedData: {
          '': {
            storageFrame: {
              version: 2,
              checkpoint: {
                kind: 'full',
                createdAt: 1,
                data: { mate: { type: 'chatSheets', version: 2 }, sheet_hero: heroSheet },
              },
              logEntries: [],
            },
          },
        },
      },
      {
        name: 'AI',
        is_user: false,
        mes: 'floor2',
        TavernDB_ACU_IsolatedData: {
          '': {
            storageFrame: {
              version: 2,
              logEntries: [
                {
                  seq: 1,
                  operations: [
                    {
                      kind: 'row_upsert',
                      sheetKey: 'sheet_hero',
                      rowId: '1',
                      cells: ['1', '艾莉丝', '100'],
                    },
                  ],
                },
                {
                  seq: 2,
                  operations: [
                    {
                      kind: 'sql_sheet_batch',
                      sheetKey: 'sheet_hero',
                      tableName: 'old_hero_table',
                      statements: [
                        'UPDATE old_hero_table SET 生命值 = 生命值 + 10 WHERE row_id = 1;',
                        "INSERT INTO old_hero_table (姓名, 生命值) VALUES ('张三', 55);",
                      ],
                    },
                  ],
                },
              ],
            },
          },
        },
      },
    ];
    const slot = await importer.importChatSlot(chat, '');
    expect(slot.warnings.filter(w => w.includes('SQL replay failed'))).toEqual([]);
    const hero = slot.catalog!['sheet_hero'] as TableSheet;
    expect(hero.content[1]).toEqual([1, '艾莉丝', 110]);
    expect(hero.content[2]).toEqual([hero.content[2]![0], '张三', 55]);
  });

  it('replays table_edit_dsl insert/update/delete commands', async () => {
    const chat: ChatMessageRecord[] = [
      { name: 'System', is_user: false, mes: 'init' },
      {
        name: 'AI',
        is_user: false,
        mes: 'floor1',
        TavernDB_ACU_IsolatedData: {
          '': {
            storageFrame: {
              version: 2,
              checkpoint: {
                kind: 'full',
                createdAt: 1,
                data: {
                  mate: { type: 'chatSheets', version: 2 },
                  sheet_items: rawSheet('sheet_items', '道具表', [
                    ['row_id', '名称', '数量'],
                    ['1', '铁剑', '2'],
                  ], 0),
                  sheet_notes: rawSheet('sheet_notes', '笔记表', [
                    ['row_id', '内容'],
                    ['1', '旧笔记'],
                  ], 1),
                },
              },
              logEntries: [
                {
                  seq: 1,
                  operations: [
                    {
                      kind: 'table_edit_dsl',
                      // Baseline DSL keys are 0-based over non-row_id columns.
                      text: 'insertRow(0, {"0": "木盾", "1": "5"}); updateRow(0, 0, {"1": "99"}); deleteRow(1, 0);',
                    },
                  ],
                },
              ],
            },
          },
        },
      },
    ];
    const slot = await importer.importChatSlot(chat, '');
    expect(slot.warnings.filter(w => w.includes('table_edit_dsl'))).toEqual([]);
    const items = slot.catalog!['sheet_items'] as TableSheet;
    expect(items.content[1]).toEqual(['1', '铁剑', '99']);
    expect(items.content[2]![1]).toBe('木盾');
    expect(items.content[2]![2]).toBe('5');
    const notes = slot.catalog!['sheet_notes'] as TableSheet;
    expect(notes.content).toEqual([['row_id', '内容']]);
  });

  it('uses the last data_replace as replacement anchor when no full checkpoint exists (P1-4)', async () => {
    const chat: ChatMessageRecord[] = [
      { name: 'System', is_user: false, mes: 'init' },
      {
        name: 'AI',
        is_user: false,
        mes: 'floor1',
        TavernDB_ACU_IsolatedData: {
          '': {
            storageFrame: {
              version: 2,
              logEntries: [
                {
                  seq: 1,
                  operations: [
                    {
                      kind: 'data_replace',
                      data: {
                        mate: { type: 'chatSheets', version: 2 },
                        sheet_notes: rawSheet('sheet_notes', '笔记表', [
                          ['row_id', '内容'],
                          ['1', '锚点状态'],
                        ]),
                      },
                    },
                  ],
                },
              ],
            },
          },
        },
      },
      {
        name: 'AI',
        is_user: false,
        mes: 'floor2',
        TavernDB_ACU_IsolatedData: {
          '': {
            storageFrame: {
              version: 2,
              logEntries: [
                {
                  seq: 1,
                  operations: [
                    { kind: 'row_upsert', sheetKey: 'sheet_notes', rowId: '2', cells: ['2', '后续行'] },
                  ],
                },
              ],
            },
          },
        },
      },
    ];
    const slot = await importer.importChatSlot(chat, '');
    expect(slot.catalog).not.toBeNull();
    expect(slot.warnings.some(w => w.includes('replacement anchor'))).toBe(true);
    const notes = slot.catalog!['sheet_notes'] as TableSheet;
    expect(notes.content).toEqual([
      ['row_id', '内容'],
      ['1', '锚点状态'],
      ['2', '后续行'],
    ]);
  });

  it('falls through to Era1 data when V2 has only a vector mirror (P1-5)', async () => {
    const chat: ChatMessageRecord[] = [
      { name: 'System', is_user: false, mes: 'init' },
      {
        name: 'AI',
        is_user: false,
        mes: 'floor1',
        TavernDB_ACU_Data: {
          sheet_chars: rawSheet('sheet_chars', '角色表', [
            ['row_id', '姓名'],
            ['1', '林黛玉'],
          ]),
        },
        TavernDB_ACU_IsolatedData: {
          '': {
            storageFrame: { version: 2, logEntries: [] },
            summaryVectorIndexManifest: {
              sourceTableKey: 'sheet_chars',
              packRefs: [{ packHash: 'h1', path: 'v/1.pack', chunkCount: 2, byteLength: 10 }],
            },
          },
        },
      },
    ];
    const slot = await importer.importChatSlot(chat, '');
    expect(slot.era).toBe('legacy_flat');
    expect((slot.catalog!['sheet_chars'] as TableSheet).content[1]).toEqual(['1', '林黛玉']);
    expect(slot.vectorMirror).toMatchObject({ kind: 'legacy_manifest', sourceTableKey: 'sheet_chars' });
  });

  it('keeps cutoff-floor timed checkpoints absorbed by the transition root (P1-6)', async () => {
    const chat: ChatMessageRecord[] = [
      { name: 'System', is_user: false, mes: 'init' },
      {
        name: 'AI',
        is_user: false,
        mes: 'floor1',
        TavernDB_ACU_IsolatedData: {
          '': {
            compatTransitionCheckpoint: {
              version: 1,
              kind: 'compat_replay_transition',
              createdAt: 10,
              data: {
                mate: { type: 'chatSheets', version: 2 },
                sheet_notes: rawSheet('sheet_notes', '笔记表', [
                  ['row_id', '内容'],
                  ['1', 'transition根状态'],
                ]),
              },
              cutoff: { messageIndex: 1, seq: 5, operationIndex: 0 },
            },
            storageFrame: {
              version: 2,
              perSheetCheckpoints: {
                sheet_notes: {
                  kind: 'sheet_full',
                  sheetKey: 'sheet_notes',
                  data: rawSheet('sheet_notes', '笔记表', [
                    ['row_id', '内容'],
                    ['1', 'timed不应应用'],
                  ]),
                  timeline: { kind: 'sheet_rebase', activateAtMessageIndex: 1, afterSeq: 9 },
                },
              },
              logEntries: [],
            },
          },
        },
      },
    ];
    const slot = await importer.importChatSlot(chat, '');
    const notes = slot.catalog!['sheet_notes'] as TableSheet;
    expect(notes.content[1]).toEqual(['1', 'transition根状态']);
  });
});

describe('W1-C hydrator: seedRows/extra/row-order preservation + legacy row repair (P1-7/P2-5)', () => {
  it('round-trips seedRows, extra fields and manual row order through SQLite', async () => {
    const engine = new SqliteEngine();
    try {
      await engine.init();
      const catalog = createCatalog();
      const chars = catalog.sheet_chars as TableSheet;
      chars.seedRows = [['seed_0', '种子角色', '种子地']];
      (chars as unknown as Record<string, unknown>)['_customFlag'] = '保留我';
      chars.content = [
        ['row_id', '姓名', '位置'],
        [2, '薛宝钗', '蘅芜苑'],
        [1, '林黛玉', '潇湘馆'],
      ];
      hydrateCatalogToSqlite(engine, catalog);
      const extracted = extractCatalogFromSqlite(engine);
      const out = extracted.sheet_chars as TableSheet;
      expect(out.seedRows).toEqual([['seed_0', '种子角色', '种子地']]);
      expect((out as unknown as Record<string, unknown>)['_customFlag']).toBe('保留我');
      expect(new Set(out.content.slice(1).map(r => r[0]))).toEqual(new Set([1, 2]));
      expect(out.content[1]![0]).toBe(2);
      expect(out.content[2]![0]).toBe(1);
    } finally {
      engine.dispose();
    }
  });

  it('hydrates legacy sheets with auto_merged tails, orphan columns and duplicate row_ids without throwing', async () => {
    const engine = new SqliteEngine();
    try {
      await engine.init();
      const catalog = createCatalog();
      const chars = catalog.sheet_chars as TableSheet;
      chars.content = [
        ['row_id', '姓名', '位置'],
        [1, '林黛玉', '潇湘馆', 'auto_merged'],
        [1, '重复行', '别处'],
        ['', '空id行', '无处'],
      ];
      expect(() => hydrateCatalogToSqlite(engine, catalog)).not.toThrow();
      const extracted = extractCatalogFromSqlite(engine);
      const out = extracted.sheet_chars as TableSheet;
      expect(out.content).toHaveLength(4);
      const ids = out.content.slice(1).map(r => String(r[0]));
      expect(new Set(ids).size).toBe(3);
      expect(JSON.stringify(out.content)).not.toContain('auto_merged');
    } finally {
      engine.dispose();
    }
  });
});

describe('W1-C sqlite engine: shared runtime + runMany (P1-2/P1-3)', () => {
  it('initializes a custom sqlJsLoader once across engines sharing the loader', async () => {
    const probe = new SqliteEngine();
    await probe.init();
    const runtime = (probe as unknown as { sqlJs: never }).sqlJs;
    let calls = 0;
    const loader = async (): Promise<never> => {
      calls += 1;
      return runtime;
    };
    const e1 = new SqliteEngine({ sqlJsLoader: loader });
    const e2 = new SqliteEngine({ sqlJsLoader: loader });
    try {
      await Promise.all([e1.init(), e2.init()]);
      expect(calls).toBe(1);
      e1.run('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT);');
      const used = e1.runMany('INSERT INTO t (id, v) VALUES (?, ?);', [[1, 'a'], [2, 'b'], [3, 'c']]);
      expect(used).toBe(3);
      expect(e1.query('SELECT COUNT(*) FROM t;').values[0]![0]).toBe(3);
    } finally {
      e1.dispose();
      e2.dispose();
      probe.dispose();
    }
  });

  it('multiple default engines init independently against the shared runtime', async () => {
    const a = new SqliteEngine();
    const b = new SqliteEngine();
    try {
      await a.init();
      await b.init();
      a.run('CREATE TABLE ta (id INTEGER);');
      expect(a.tableExists('ta')).toBe(true);
      expect(b.tableExists('ta')).toBe(false);
    } finally {
      a.dispose();
      b.dispose();
    }
  });
});

describe('W6-C #9 seedRows auto_merged overflow repair', () => {
  it('repairs BOTH content and seedRows tails while leaving other widths untouched', () => {
    const data: Record<string, unknown> = {
      mate: { type: 'chatSheets', version: 2 },
      sheet_chars: {
        content: [
          ['row_id', '姓名', '位置'],
          ['1', '林黛玉', '潇湘馆', 'auto_merged'],
          ['2', '薛宝钗', '蘅芜苑'],
          ['3', '宽行', 'x', 'extra', 'auto_merged'],
        ],
        seedRows: [
          ['seed_1', '种子甲', '种子地', 'auto_merged'],
          ['seed_2', '种子乙', '种子地二'],
        ],
      },
      sheet_empty: { content: [['row_id']], seedRows: [] },
    };

    const changed = repairLegacyAutoMergedRowTails(data);

    expect(changed).toEqual(['sheet_chars']);
    const sheet = data['sheet_chars'] as { content: string[][]; seedRows: string[][] };
    expect(sheet.content).toEqual([
      ['row_id', '姓名', '位置'],
      ['1', '林黛玉', '潇湘馆'],
      ['2', '薛宝钗', '蘅芜苑'],
      ['3', '宽行', 'x', 'extra', 'auto_merged'],
    ]);
    expect(sheet.seedRows).toEqual([
      ['seed_1', '种子甲', '种子地'],
      ['seed_2', '种子乙', '种子地二'],
    ]);
    // Idempotent: a second pass changes nothing.
    expect(repairLegacyAutoMergedRowTails(data)).toEqual([]);
  });

  it('repairs seedRows during LegacyChatImporter Era1 import', async () => {
    const importer = new LegacyChatImporter({ createSqliteEngine: () => new SqliteEngine(), clock: fixedClock });
    const sheet = rawSheet('sheet_chars', '角色表', [
      ['row_id', '姓名', '位置'],
      ['1', '林黛玉', '潇湘馆', 'auto_merged'],
    ]);
    sheet['seedRows'] = [
      ['seed_1', '种子角色', '种子地', 'auto_merged'],
      ['seed_2', '种子二号', '种子地二'],
    ];
    const chat: ChatMessageRecord[] = [
      { name: 'System', is_user: false, mes: 'init' },
      { name: 'AI', is_user: false, mes: 'floor1', TavernDB_ACU_Data: { sheet_chars: sheet } },
    ];

    const slot = await importer.importChatSlot(chat, '');
    const imported = slot.catalog!['sheet_chars'] as TableSheet;
    expect(imported.content).toEqual([
      ['row_id', '姓名', '位置'],
      ['1', '林黛玉', '潇湘馆'],
    ]);
    expect(imported.seedRows).toEqual([
      ['seed_1', '种子角色', '种子地'],
      ['seed_2', '种子二号', '种子地二'],
    ]);
    // Input chat rows are not mutated by the repair.
    const sourceRows = (sheet['content'] as string[][])[1]!;
    expect(sourceRows[sourceRows.length - 1]).toBe('auto_merged');
  });

  it('repairs seedRows in TableHeaderGuide sheet-guide entries', () => {
    const importer = new LegacyChatImporter({ createSqliteEngine: () => new SqliteEngine(), clock: fixedClock });
    const chat: ChatMessageRecord[] = [
      {
        name: 'System',
        is_user: false,
        mes: 'init',
        TavernDB_ACU_TableHeaderGuide: {
          version: 1,
          tags: {
            '': {
              headers: [
                {
                  uid: 'sheet_chars',
                  name: '角色表',
                  headers: ['row_id', '姓名', '位置'],
                  seedRows: [['seed_1', '种子角色', '种子地', 'auto_merged']],
                },
              ],
            },
          },
        },
      },
    ];

    const meta = importer.extractLegacyChatMeta(chat);
    expect(meta?.sheetGuides['']?.sheets[0]?.seedRows).toEqual([
      ['seed_1', '种子角色', '种子地'],
    ]);
  });
});

describe('W6-C #42 legacy Agent worldbook hidden-entry migration', () => {
  const controlV2 = {
    mode: 'agent',
    agentApiPreset: '深求',
    worldbookScope: { source: 'manual', manualSelection: ['书A'] },
  };
  const snapshotV2 = {
    active: true,
    selectionSignature: 'sig-a',
    createdAt: 5,
    books: {
      书A: [{ uid: 1, previousEnabled: true, previousKeys: ['k1'] }],
    },
  };
  function configEntry(uid: number, updatedAt: number, control: unknown, snapshot?: unknown): Record<string, unknown> {
    return {
      uid,
      comment: LEGACY_AGENT_WORLDBOOK_CONFIG_COMMENT,
      content: JSON.stringify({
        version: 2,
        kind: 'agent_worldbook_state',
        updatedAt,
        identity: { marker: LEGACY_AGENT_WORLDBOOK_CONFIG_COMMENT, stateEntryUid: uid, hostBookName: '书A' },
        control,
        ...(snapshot !== undefined ? { snapshot } : {}),
      }),
    };
  }

  it('extracts v2 control + takeover snapshot + greenlight refs read-only from frozen entries', () => {
    const entries = deepFreeze([
      configEntry(7, 100, controlV2, snapshotV2),
      {
        // Stale standalone snapshot must not shadow the usable v2 snapshot.
        uid: 8,
        comment: LEGACY_AGENT_WORLDBOOK_SNAPSHOT_COMMENT,
        content: JSON.stringify({ active: true, books: { 旧书: [{ uid: 9 }] } }),
      },
      {
        uid: 10,
        comment: LEGACY_AGENT_FINAL_GENERATION_GREENLIGHTS_COMMENT,
        content: JSON.stringify([
          { bookName: '书A', uid: 1, reason: 'ok' },
          { bookName: '书A', uid: 1, reason: 'dup' },
          { uid: 2 },
        ]),
      },
      { uid: 11, comment: '普通条目', content: 'hello' },
    ]);

    const state = extractLegacyAgentWorldbookState(entries, { hostBookName: '书A' });

    expect(state).not.toBeNull();
    expect(state!.control).toEqual(controlV2);
    expect(state!.snapshot).toEqual(snapshotV2);
    expect(state!.finalGenerationGreenlights).toEqual([
      { bookName: '书A', uid: 1, reason: 'ok' },
      { bookName: '书A', uid: 2 },
    ]);
    expect(state!.agentFinalGenerationGreenlights).toEqual(state!.finalGenerationGreenlights);
    expect(state!.hostBookName).toBe('书A');
    expect(state!.updatedAt).toBe(100);
    expect(state!.duplicateCount).toBe(0);
  });

  it('selects the best duplicate config candidate (identity uid agreement + newest wins)', () => {
    const entries = [
      configEntry(1, 1, { mode: 'passive' }, snapshotV2),
      configEntry(2, 9, { mode: 'agent', agentApiPreset: '新预设' }, snapshotV2),
    ];
    const state = extractLegacyAgentWorldbookState(entries);
    expect(state!.control).toEqual({ mode: 'agent', agentApiPreset: '新预设' });
    expect(state!.duplicateCount).toBe(1);
    expect(state!.updatedAt).toBe(9);
  });

  it('extracts v1 config plus a standalone wrapped snapshot and object-wrapped greenlights', () => {
    const entries = [
      {
        uid: 3,
        comment: LEGACY_AGENT_WORLDBOOK_CONFIG_COMMENT,
        content: JSON.stringify({
          version: 1,
          kind: 'agent_worldbook_config',
          updatedAt: 42,
          control: { mode: 'passive', agentSkillApiPreset: '技能预设' },
        }),
      },
      {
        uid: 4,
        comment: LEGACY_AGENT_WORLDBOOK_SNAPSHOT_COMMENT,
        content: JSON.stringify({ snapshot: snapshotV2 }),
      },
      {
        uid: 5,
        comment: LEGACY_AGENT_FINAL_GENERATION_GREENLIGHTS_COMMENT,
        content: JSON.stringify({ greenlights: [{ bookName: '书B', uid: 'u-1' }] }),
      },
    ];

    const state = extractLegacyAgentWorldbookState(entries);
    expect(state!.control).toEqual({ mode: 'passive', agentSkillApiPreset: '技能预设' });
    expect(state!.snapshot).toEqual(snapshotV2);
    expect(state!.finalGenerationGreenlights).toEqual([{ bookName: '书B', uid: 'u-1' }]);
  });

  it('returns null when no Agent state is present', () => {
    expect(extractLegacyAgentWorldbookState([])).toBeNull();
    expect(extractLegacyAgentWorldbookState(null)).toBeNull();
    expect(extractLegacyAgentWorldbookState([{ uid: 1, comment: '无关', content: '{}' }])).toBeNull();
    expect(extractLegacyAgentWorldbookState('not-entries')).toBeNull();
  });

  it('applies extracted state copy-if-absent without overwriting migrated Agent state', () => {
    const state = extractLegacyAgentWorldbookState([
      configEntry(7, 100, controlV2, snapshotV2),
    ]);
    const settings: Record<string, unknown> = {
      sections: { agentWorldbookControl: { mode: 'passive' } },
    };
    expect(applyLegacyAgentWorldbookStateToSettings(settings, state)).toBe(true);
    const sections = settings['sections'] as Record<string, unknown>;
    expect(sections['agentWorldbookControl']).toEqual({ mode: 'passive' });
    expect(sections['agentWorldbookControlSnapshot']).toEqual(snapshotV2);
  });

  it('integrates into LegacySettingsMigrator via per-book worldbook entries (read-only)', () => {
    const entriesByBook = deepFreeze({ 书A: [configEntry(7, 100, controlV2, snapshotV2)] });
    const namespace: Record<string, unknown> = {
      [getLegacyProfileSettingsKey('')]: { sections: {} },
    };
    const bundle = new LegacySettingsMigrator().migrateFromRawNamespace(namespace, {
      agentWorldbookEntriesByBook: entriesByBook,
    });
    const sections = bundle.profiles['']!.settings!['sections'] as Record<string, unknown>;
    expect(sections['agentWorldbookControl']).toEqual(controlV2);
    expect(sections['agentWorldbookControlSnapshot']).toEqual(snapshotV2);
  });

  it('integrates entries embedded in the raw namespace and records the source key', () => {
    const namespace: Record<string, unknown> = {
      [getLegacyProfileSettingsKey('')]: {},
      agentWorldbookEntries: [configEntry(7, 100, controlV2, snapshotV2)],
    };
    const bundle = new LegacySettingsMigrator().migrateFromRawNamespace(namespace);
    expect(bundle.found).toBe(true);
    expect(bundle.sourceKeysRead).toContain('agentWorldbookEntries');
    const sections = bundle.profiles['']!.settings!['sections'] as Record<string, unknown>;
    expect(sections['agentWorldbookControl']).toEqual(controlV2);
    expect(sections['agentWorldbookControlSnapshot']).toEqual(snapshotV2);
  });

  it('does not overwrite plotSettings-migrated Agent control, but fills the missing snapshot', () => {
    const namespace: Record<string, unknown> = {
      [getLegacyProfileSettingsKey('')]: {
        plotSettings: { agentWorldbookControl: { mode: 'passive' } },
      },
    };
    const migrator = new LegacySettingsMigrator({
      agentWorldbookEntries: [configEntry(7, 100, controlV2, snapshotV2)],
    });
    const bundle = migrator.migrateFromRawNamespace(namespace);
    const sections = bundle.profiles['']!.settings!['sections'] as Record<string, unknown>;
    expect(sections['agentWorldbookControl']).toEqual({ mode: 'passive' });
    expect(sections['agentWorldbookControlSnapshot']).toEqual(snapshotV2);
  });

  it('synthesizes a default-slot profile when only hidden Agent entries exist', () => {
    const bundle = new LegacySettingsMigrator().migrateFromRawNamespace({}, {
      agentWorldbookEntries: [configEntry(7, 100, controlV2, snapshotV2)],
    });
    expect(bundle.found).toBe(true);
    const sections = bundle.profiles['']!.settings!['sections'] as Record<string, unknown>;
    expect(sections['agentWorldbookControl']).toEqual(controlV2);
    expect(sections['agentWorldbookControlSnapshot']).toEqual(snapshotV2);
  });
});
