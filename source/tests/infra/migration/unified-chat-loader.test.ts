import { afterEach, describe, expect, it } from 'vitest';
import type { ChatMessageRecord } from '@core/contracts';
import type { TableSheet } from '@core/table-model';
import {
  UDB_V3_CHAT_META_FIELD,
  UDB_V3_MESSAGE_FIELD,
  UnifiedChatPersistence,
  extractCatalogFromSqlite,
} from '@infra';
import { mapSqlColumnIdentifiers, resolvePhysicalTableName } from '@core/sheet-identity';
import { SqliteEngine } from '@infra/sqlite/sqlite-engine';
import {
  GOLDEN_ERA1_CHAT,
  GOLDEN_ERA2_CHAT,
  GOLDEN_ERA3_CHAT,
} from './fixtures/legacy-golden-fixtures';

function cloneMutableChat(source: readonly ChatMessageRecord[]): ChatMessageRecord[] {
  return JSON.parse(JSON.stringify(source)) as ChatMessageRecord[];
}

function snapshotLegacyFields(chat: readonly ChatMessageRecord[]): string {
  const perMessage = chat.map(msg => {
    const legacyOnly: Record<string, unknown> = {};
    for (const key of Object.keys(msg).sort()) {
      if (key.startsWith('TavernDB_ACU_')) {
        legacyOnly[key] = msg[key];
      }
    }
    return legacyOnly;
  });
  return JSON.stringify(perMessage);
}

function getSheet(catalog: Record<string, unknown> | null, key: string): TableSheet {
  expect(catalog).not.toBeNull();
  const sheet = catalog![key];
  expect(sheet).toBeDefined();
  return sheet as TableSheet;
}

describe('UnifiedChatPersistence', () => {
  const engines: SqliteEngine[] = [];

  async function openEngine(): Promise<SqliteEngine> {
    const engine = new SqliteEngine();
    engines.push(engine);
    await engine.init();
    return engine;
  }

  afterEach(() => {
    while (engines.length > 0) {
      engines.pop()?.dispose();
    }
  });

  function createFixedClock(start = 1700100000000): { now: () => number } {
    let t = start;
    return { now: () => (t += 1000) };
  }

  it('seamlessly migrates Era 1 flat chat across hydrate -> SQLite mutate -> commit snap -> delta -> rollback -> fallback', async () => {
    const chat = cloneMutableChat(GOLDEN_ERA1_CHAT);
    const originalLength = chat.length;
    const legacyBefore = snapshotLegacyFields(chat);
    const persistence = new UnifiedChatPersistence({ clock: createFixedClock() });

    // Initial read uses legacy fallback
    expect(persistence.loadChatMeta(chat)).toMatchObject({ source: 'legacy_migrated' });
    expect(persistence.listAllIsolationKeys(chat)).toEqual(['', 'alt_branch']);

    const engine = await openEngine();
    const initialLoad = await persistence.hydrateSlotToSqlite(engine, chat, '');
    expect(initialLoad.found).toBe(true);
    expect(initialLoad.source).toBe('legacy_migrated');
    const charsTable = resolvePhysicalTableName('角色表', 'sheet_chars');
    const charsCols = mapSqlColumnIdentifiers([null, '姓名', '境界']).mappings;
    const nameCol = charsCols[1]!.sqlName;
    const realmCol = charsCols[2]!.sqlName;
    expect(engine.query(`SELECT ${nameCol} FROM ${charsTable} ORDER BY row_id;`).values).toEqual([['林风'], ['苏璃']]);

    // Mutate a row in SQLite and commit onto last floor (first v3 commit -> snap)
    engine.run(`UPDATE ${charsTable} SET ${realmCol} = ? WHERE row_id = 1;`, ['元婴']);
    const afterFloor3Catalog = extractCatalogFromSqlite(engine);
    const snapCommit = persistence.commitSlot(chat, chat.length - 1, '', afterFloor3Catalog, { source: 'manual_crud' });
    expect(snapCommit).toMatchObject({ written: true, kind: 'snap', messageIndex: originalLength - 1 });

    // (a) udb_v3_meta written with migratedFromLegacyAt
    const loadedMeta = persistence.loadChatMeta(chat);
    expect(loadedMeta.source).toBe('udb_v3');
    expect(typeof loadedMeta.meta?.migratedFromLegacyAt).toBe('number');
    expect(loadedMeta.meta?.sheetGuides['']?.sheets.map(s => s.sheetKey)).toEqual(['sheet_chars', 'sheet_summary']);

    // (b) ALL legacy TavernDB_ACU_* fields remain byte-for-byte identical
    expect(snapshotLegacyFields(chat.slice(0, originalLength))).toBe(legacyBefore);

    // (c) Reload now hits the udb_v3 fast path
    const reload = await persistence.loadSlot(chat, '');
    expect(reload.source).toBe('udb_v3');
    expect(getSheet(reload.catalog, 'sheet_chars').content[1]).toEqual([1, '林风', '元婴']);

    // (d) Next turn writes compact delta
    chat.push({ name: 'AI', is_user: false, mes: 'Floor 4' });
    engine.run(`INSERT INTO ${charsTable} (row_id, ${nameCol}, ${realmCol}) VALUES (?, ?, ?);`, [3, '楚云', '筑基']);
    const turn4Catalog = extractCatalogFromSqlite(engine);
    const deltaCommit = persistence.commitSlot(chat, chat.length - 1, '', turn4Catalog, { source: 'auto_fill' });
    expect(deltaCommit).toMatchObject({ written: true, kind: 'delta', messageIndex: originalLength });
    expect(deltaCommit.serializedBytes).toBeLessThan(snapCommit.serializedBytes);

    const afterTurn4 = await persistence.loadSlot(chat, '');
    expect(afterTurn4.source).toBe('udb_v3');
    expect(getSheet(afterTurn4.catalog, 'sheet_chars').content).toHaveLength(4);

    // (e1) Deleting the latest floor rolls back cleanly to the floor 3 snapshot
    chat.pop();
    const afterPop = await persistence.loadSlot(chat, '');
    expect(afterPop.source).toBe('udb_v3');
    expect(getSheet(afterPop.catalog, 'sheet_chars').content).toHaveLength(3);
    expect(getSheet(afterPop.catalog, 'sheet_chars').content[1]).toEqual([1, '林风', '元婴']);

    // (e2) Removing all udb_v3 frames & meta seamlessly falls back to untouched legacy data
    delete chat[originalLength - 1]![UDB_V3_MESSAGE_FIELD];
    delete chat[0]![UDB_V3_CHAT_META_FIELD];
    const fallback = await persistence.loadSlot(chat, '');
    expect(fallback.source).toBe('legacy_migrated');
    expect(getSheet(fallback.catalog, 'sheet_chars').content[1]).toEqual(['1', '林风', '金丹']);
    expect(snapshotLegacyFields(chat)).toBe(legacyBefore);
  });

  it('seamlessly migrates Era 2 IsolatedData chat with SQLite round-trip and preserves legacy fields & guides', async () => {
    const chat = cloneMutableChat(GOLDEN_ERA2_CHAT);
    const legacyBefore = snapshotLegacyFields(chat);
    const persistence = new UnifiedChatPersistence({ clock: createFixedClock() });

    const engine = await openEngine();
    const loaded = await persistence.hydrateSlotToSqlite(engine, chat, '');
    expect(loaded.source).toBe('legacy_migrated');
    expect(loaded.vectorMirror).toMatchObject({ sourceTableKey: 'sheet_quests' });

    const itemsTable = resolvePhysicalTableName('背包表', 'sheet_items');
    const qtyCol = mapSqlColumnIdentifiers([null, '物品名', '数量']).mappings[2]!.sqlName;
    engine.run(`UPDATE ${itemsTable} SET ${qtyCol} = ? WHERE row_id = 3;`, ['250']);
    const updatedCatalog = extractCatalogFromSqlite(engine);
    const snap = persistence.commitSlot(chat, chat.length - 1, '', updatedCatalog, { source: 'manual_crud' });
    expect(snap.kind).toBe('snap');

    // Legacy meta including seedRows migrated into udb_v3_meta
    const metaResult = persistence.loadChatMeta(chat);
    expect(metaResult.source).toBe('udb_v3');
    expect(metaResult.meta?.scopedConfigs['']).toMatchObject({ plot: { enabled: true, presetName: '主线剧情' } });
    expect(metaResult.meta?.sheetGuides['']?.sheets.find(s => s.sheetKey === 'sheet_items')?.seedRows).toEqual([
      ['seed_1', '青铜古剑', '1'],
    ]);
    expect(snapshotLegacyFields(chat)).toBe(legacyBefore);

    // Reload fast path + delta turn + rollback
    const v3Reload = await persistence.loadSlot(chat, '');
    expect(v3Reload.source).toBe('udb_v3');
    expect(getSheet(v3Reload.catalog, 'sheet_items').content[3]).toEqual([3, '灵石', '250']);

    chat.push({ name: 'AI', is_user: false, mes: 'Floor 3' });
    engine.run(`DELETE FROM ${itemsTable} WHERE row_id = 2;`);
    const delta = persistence.commitSlot(chat, chat.length - 1, '', extractCatalogFromSqlite(engine), {
      source: 'auto_fill',
    });
    expect(delta.kind).toBe('delta');

    chat.pop();
    const rolledBack = await persistence.loadSlot(chat, '');
    expect(getSheet(rolledBack.catalog, 'sheet_items').content).toHaveLength(4);
    expect(snapshotLegacyFields(chat.slice(0, GOLDEN_ERA2_CHAT.length))).toBe(legacyBefore);
  });

  it('seamlessly migrates Era 3 storageFrame v2 chat (real SQL replay + vectorMirror) and initializes udb_v3_meta', async () => {
    const chat = cloneMutableChat(GOLDEN_ERA3_CHAT);
    const legacyBefore = snapshotLegacyFields(chat);
    const persistence = new UnifiedChatPersistence({ clock: createFixedClock() });

    const engine = await openEngine();
    const loaded = await persistence.hydrateSlotToSqlite(engine, chat, '');
    expect(loaded.source).toBe('legacy_migrated');
    expect(loaded.vectorMirror).toMatchObject({
      sourceTableKey: 'sheet_log',
      manifestHash: 'sha256_manifest_001',
      vectorRevision: 'rev_001',
    });
    expect(loaded.vectorMirror?.packRefs?.map(p => p.packHash)).toEqual(['sha256_pack_001', 'sha256_pack_002']);

    // Mutate hero HP in SQLite and commit first v3 snapshot
    engine.run('UPDATE zhujuezhuangtai SET hp = ? WHERE row_id = 1;', [200]);
    const snap = persistence.commitSlot(chat, chat.length - 1, '', extractCatalogFromSqlite(engine), {
      source: 'raw_sql',
      vectorMirror: loaded.vectorMirror ?? undefined,
    });
    expect(snap).toMatchObject({ written: true, kind: 'snap' });

    // Even though Era 3 chat[0] had no legacy guide/scoped config, udb_v3_meta is initialized with migratedFromLegacyAt
    const meta = persistence.loadChatMeta(chat);
    expect(meta.source).toBe('udb_v3');
    expect(typeof meta.meta?.migratedFromLegacyAt).toBe('number');
    expect(snapshotLegacyFields(chat)).toBe(legacyBefore);

    // Reload takes v3 fast path and retains vectorMirror pointer
    const v3Reload = await persistence.loadSlot(chat, '');
    expect(v3Reload.source).toBe('udb_v3');
    expect(v3Reload.vectorMirror?.manifestHash).toBe('sha256_manifest_001');
    expect(getSheet(v3Reload.catalog, 'sheet_hero').content[1]).toEqual([1, '艾莉丝', 200, '法师']);

    // Next turn delta + delete fallback
    chat.push({ name: 'AI', is_user: false, mes: 'Floor 3' });
    engine.run('UPDATE zhujuezhuangtai SET hp = ? WHERE row_id = 3;', [110]);
    const delta = persistence.commitSlot(chat, chat.length - 1, '', extractCatalogFromSqlite(engine), {
      source: 'auto_fill',
    });
    expect(delta.kind).toBe('delta');

    chat.pop();
    delete chat[chat.length - 1]![UDB_V3_MESSAGE_FIELD];
    delete chat[0]![UDB_V3_CHAT_META_FIELD];
    const fallback = await persistence.loadSlot(chat, '');
    expect(fallback.source).toBe('legacy_migrated');
    expect(getSheet(fallback.catalog, 'sheet_hero').content[1]).toEqual([1, '艾莉丝', 125, '法师']);
    expect(snapshotLegacyFields(chat)).toBe(legacyBefore);
  });

  it('prefers chatMetadata for legacy chat meta, fills missing slots from chat[0], and rejects mismatched __chatId owners', () => {
    const persistence = new UnifiedChatPersistence({ clock: createFixedClock() });
    const chat: ChatMessageRecord[] = [
      {
        name: 'System',
        is_user: false,
        mes: 'intro',
        TavernDB_ACU_ScopedConfig: {
          version: 1,
          plot: {
            '': { enabled: false, fromChat0: true },
            fallbackTag: { enabled: true },
          },
        },
        TavernDB_ACU_InternalSheetGuide: {
          version: 2,
          tags: {
            fallbackTag: {
              updatedAt: 10,
              data: {
                sheet_fb: { uid: 'sheet_fb', name: '兜底表', content: [['row_id', '名称']] },
              },
            },
          },
        },
      },
    ];

    const matchingMetadata: Record<string, unknown> = {
      TavernDB_ACU_ScopedConfig: {
        version: 1,
        plot: {
          '': { enabled: true, fromMeta: true },
        },
      },
      TavernDB_ACU_ScopedConfig__chatId: 'chat-owner-A',
      TavernDB_ACU_InternalSheetGuide: {
        version: 2,
        tags: {
          '': {
            updatedAt: 20,
            data: {
              sheet_meta: { uid: 'sheet_meta', name: '元数据表', content: [['row_id', '名称']] },
            },
          },
        },
      },
      TavernDB_ACU_InternalSheetGuide__chatId: 'chat-owner-A',
    };

    const matched = persistence.loadChatMeta(chat, matchingMetadata, 'chat-owner-A');
    expect(matched.source).toBe('legacy_migrated');
    expect(matched.meta?.scopedConfigs['']).toMatchObject({ plot: { enabled: true, fromMeta: true } });
    expect(matched.meta?.scopedConfigs['fallbackTag']).toMatchObject({ plot: { enabled: true } });
    expect(matched.meta?.sheetGuides['']?.sheets.map(s => s.sheetKey)).toEqual(['sheet_meta']);
    expect(matched.meta?.sheetGuides['fallbackTag']?.sheets.map(s => s.sheetKey)).toEqual(['sheet_fb']);

    // Mismatched activeChatId must reject chatMetadata to prevent cross-chat contamination
    const mismatched = persistence.loadChatMeta(chat, matchingMetadata, 'chat-owner-B');
    expect(mismatched.source).toBe('legacy_migrated');
    expect(mismatched.meta?.scopedConfigs['']).toMatchObject({ plot: { enabled: false, fromChat0: true } });
    expect(mismatched.meta?.sheetGuides['']).toBeUndefined();
    expect(mismatched.meta?.sheetGuides['fallbackTag']?.sheets.map(s => s.sheetKey)).toEqual(['sheet_fb']);
  });
});
