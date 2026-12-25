import { describe, expect, it } from 'vitest';
import type { TableSheet } from '@core/table-model';
import { LegacyChatImporter } from '@infra/migration';
import { SqliteEngine } from '@infra/sqlite/sqlite-engine';
import {
  GOLDEN_ERA1_CHAT,
  GOLDEN_ERA2_CHAT,
  GOLDEN_ERA3_CHAT,
  GOLDEN_ERA3_TRANSITION_CHAT,
  deepFreeze,
} from './fixtures/legacy-golden-fixtures';

function getSheet(catalog: Record<string, unknown> | null, key: string): TableSheet {
  expect(catalog).not.toBeNull();
  const sheet = catalog![key];
  expect(sheet).toBeDefined();
  return sheet as TableSheet;
}

describe('LegacyChatImporter', () => {
  const fixedClock = { now: () => 1700099999000 };

  it('returns empty results for empty or non-legacy chats', async () => {
    const importer = new LegacyChatImporter({ clock: fixedClock });
    expect(importer.hasLegacyChatData([])).toBe(false);
    expect(importer.hasLegacyChatData([{ name: 'AI', mes: 'plain message' }])).toBe(false);
    expect(importer.extractLegacyChatMeta([{ name: 'AI', mes: 'plain' }])).toBeNull();

    const emptyResult = await importer.importEntireChat([]);
    expect(emptyResult.hasLegacyData).toBe(false);
    expect(emptyResult.isolationKeys).toEqual([]);
    expect(emptyResult.slots).toEqual({});
  });

  it('imports Era 1 flat fields, honors identity isolation, falls back to TableHeaderGuide, and supports time-travel', async () => {
    const importer = new LegacyChatImporter({ clock: fixedClock });
    expect(importer.hasLegacyChatData(GOLDEN_ERA1_CHAT)).toBe(true);
    expect(importer.listLegacyIsolationKeys(GOLDEN_ERA1_CHAT)).toEqual(['', 'alt_branch']);

    const full = await importer.importEntireChat(GOLDEN_ERA1_CHAT);
    expect(full.hasLegacyData).toBe(true);
    expect(full.meta?.sheetGuides['']?.sheets.map(s => s.sheetKey)).toEqual(['sheet_chars', 'sheet_summary']);

    const defaultSlot = full.slots['']!;
    expect(defaultSlot.era).toBe('legacy_flat');
    expect(defaultSlot.sourceMessageIndices).toEqual([1, 3]);
    expect(getSheet(defaultSlot.catalog, 'sheet_chars').content).toEqual([
      [null, '姓名', '境界'],
      ['1', '林风', '金丹'],
      ['2', '苏璃', '筑基'],
    ]);
    expect(getSheet(defaultSlot.catalog, 'sheet_summary').content).toEqual([
      [null, '事件', '地点'],
      ['1', '入门考核', '青云峰'],
    ]);

    const altSlot = full.slots['alt_branch']!;
    expect(altSlot.era).toBe('legacy_flat');
    expect(getSheet(altSlot.catalog, 'sheet_chars').content).toEqual([
      [null, '姓名', '境界'],
      ['1', '魔修林风', '元婴'],
    ]);

    // Time-travel to floor 1 sees '筑基' before floor 3 override
    const atFloor1 = await importer.importChatSlot(GOLDEN_ERA1_CHAT, '', 1);
    expect(getSheet(atFloor1.catalog, 'sheet_chars').content[1]).toEqual(['1', '林风', '筑基']);
  });

  it('imports Era 2 JSON-stringified IsolatedData with incrementalData deltas, modifiedKeys guard, and seedRows/_seedRows guides', async () => {
    const importer = new LegacyChatImporter({ clock: fixedClock });
    expect(importer.hasLegacyChatData(GOLDEN_ERA2_CHAT)).toBe(true);
    expect(importer.listLegacyIsolationKeys(GOLDEN_ERA2_CHAT)).toEqual(['', 'branch_b']);

    const result = await importer.importEntireChat(GOLDEN_ERA2_CHAT);
    expect(result.meta?.scopedConfigs['']).toMatchObject({
      plot: { enabled: true, presetName: '主线剧情' },
      template: { mode: 'chat_override', presetName: '仙侠模板' },
    });
    expect(result.meta?.scopedConfigs['branch_b']).toMatchObject({
      plot: { enabled: false },
    });

    const guideSheets = result.meta?.sheetGuides['']?.sheets ?? [];
    expect(guideSheets.find(s => s.sheetKey === 'sheet_items')?.seedRows).toEqual([['seed_1', '青铜古剑', '1']]);
    expect(guideSheets.find(s => s.sheetKey === 'sheet_quests')?.seedRows).toEqual([['seed_q1', '寻找残卷', '进行中']]);

    const defaultSlot = result.slots['']!;
    expect(defaultSlot.era).toBe('isolated_v1');
    expect(defaultSlot.sourceMessageIndices).toEqual([1, 2]);

    // Stale independentData sheet_items was skipped; floor 2 incrementalData applied cleanly
    expect(getSheet(defaultSlot.catalog, 'sheet_items').name).toBe('背包表');
    expect(getSheet(defaultSlot.catalog, 'sheet_items').content).toEqual([
      [null, '物品名', '数量'],
      ['1', '青铜古剑', '1'],
      ['2', '回气丹', '3'],
      ['3', '灵石', '100'],
    ]);

    // sheet_quests metaChanged + delete + upsert
    const quests = getSheet(defaultSlot.catalog, 'sheet_quests');
    expect(quests.name).toBe('主线任务表');
    expect(quests.content).toEqual([
      [null, '任务名', '状态'],
      ['2', '前往坊市', '已完成'],
    ]);

    // Legacy manifest vector mirror captured
    expect(defaultSlot.vectorMirror).toMatchObject({
      kind: 'legacy_manifest',
      sourceTableKey: 'sheet_quests',
      packRefs: [{ packHash: 'legacy_hash_1', path: 'vectors/legacy.pack', chunkCount: 4, byteLength: 1024 }],
    });

    // Separate isolation slot unaffected
    const branchB = result.slots['branch_b']!;
    expect(getSheet(branchB.catalog, 'sheet_items').content[1]).toEqual(['1', '激光手枪', '1']);
  });

  it('imports Era 3 storageFrame v2 with real SqliteEngine replay, row/meta ops, perSheetCheckpoints, vectorMirror, and floor time-travel', async () => {
    const importer = new LegacyChatImporter({
      createSqliteEngine: () => new SqliteEngine(),
      clock: fixedClock,
    });

    expect(importer.hasLegacyChatData(GOLDEN_ERA3_CHAT)).toBe(true);

    const slot = await importer.importChatSlot(GOLDEN_ERA3_CHAT, '');
    expect(slot.era).toBe('v2_frame');
    expect(slot.warnings).toEqual([]);
    expect(slot.sourceMessageIndices).toEqual([1, 2]);

    // Verify SQL replay (INSERT + UPDATE + DELETE with bound params) on real SqliteEngine
    const hero = getSheet(slot.catalog, 'sheet_hero');
    expect(hero.seedRows).toEqual([['seed_0', '预设角色', 80, '斥候']]);
    expect(hero.content).toEqual([
      ['row_id', '姓名', '生命值', '职业'],
      [1, '艾莉丝', 125, '法师'],
      [3, '米拉', 90, '牧师'],
    ]);

    // Verify floor 2 row_upsert + row_delete + meta_update
    const log = getSheet(slot.catalog, 'sheet_log');
    expect(log.name).toBe('冒险纪要表');
    expect(log.content).toEqual([
      ['row_id', '标题', '详情'],
      ['2', '迷雾森林', '遭遇哥布林斥候'],
    ]);

    // Verify perSheetCheckpoints introduction
    const inventory = getSheet(slot.catalog, 'sheet_inventory');
    expect(inventory.name).toBe('道具栏');
    expect(inventory.content).toEqual([
      ['row_id', '道具', '数量'],
      ['1', '治疗药水', '4'],
    ]);

    // Verify summaryVectorIndexFrame checkpoint + delta packRef merging
    expect(slot.vectorMirror).toMatchObject({
      kind: 'v2_frame_mirror',
      sourceTableKey: 'sheet_log',
      sourceMessageIndex: 2,
      vectorRevision: 'rev_001',
      manifestHash: 'sha256_manifest_001',
      manifestPath: 'vectors/m_001.json',
      manifestByteLength: 512,
      rowCount: 1,
      logEntryCount: 1,
      embedding: {
        endpointFingerprint: 'ep_abc',
        model: 'text-embedding-3-small',
        dimension: 1536,
        sourceTextVersion: 2,
      },
    });
    expect(slot.vectorMirror?.packRefs.map(p => p.packHash)).toEqual(['sha256_pack_001', 'sha256_pack_002']);

    // Time-travel to floor 1 excludes floor 2 mutations and perSheetCheckpoint
    const floor1 = await importer.importChatSlot(GOLDEN_ERA3_CHAT, '', 1);
    expect(floor1.catalog?.['sheet_inventory']).toBeUndefined();
    expect(getSheet(floor1.catalog, 'sheet_log').name).toBe('纪要表');
    expect(getSheet(floor1.catalog, 'sheet_log').content).toEqual([
      ['row_id', '标题', '详情'],
      [1, '启程', '离开边境小镇'],
    ]);
    expect(floor1.vectorMirror?.packRefs.map(p => p.packHash)).toEqual(['sha256_pack_001']);
  });

  it('prefers newer compatTransitionCheckpoint over spv79TransitionCheckpoint and skips absorbed operations', async () => {
    const importer = new LegacyChatImporter({
      createSqliteEngine: () => new SqliteEngine(),
      clock: fixedClock,
    });

    const slot = await importer.importChatSlot(GOLDEN_ERA3_TRANSITION_CHAT, '');
    expect(slot.era).toBe('v2_frame');
    expect(getSheet(slot.catalog, 'sheet_notes').content).toEqual([
      ['row_id', '内容'],
      ['1', '新 compat 过渡根'],
      ['2', 'cutoff 之后新增'],
    ]);
  });

  it('handles sheet_schema_migrate (v1 & v2), sheet_replace, data_replace, singleton/out-of-order logEntries, and sheet_hide', async () => {
    const importer = new LegacyChatImporter({
      createSqliteEngine: () => new SqliteEngine(),
      clock: fixedClock,
    });

    const chat = deepFreeze([
      { name: 'System', is_user: false, mes: 'init' },
      {
        name: 'AI',
        is_user: false,
        mes: 'floor 1',
        TavernDB_ACU_IsolatedData: {
          '': {
            independentData: {},
            modifiedKeys: [],
            updateGroupKeys: [],
            storageFrame: {
              version: 2,
              checkpoint: {
                kind: 'full',
                createdAt: 1,
                reason: 'init',
                data: {
                  mate: { type: 'chatSheets', version: 2 },
                  sheet_items: {
                    uid: 'sheet_items',
                    name: '道具',
                    orderNo: 0,
                    content: [
                      ['row_id', '名称', '旧备注'],
                      ['1', '铁剑', '锋利'],
                    ],
                  },
                  sheet_temp: {
                    uid: 'sheet_temp',
                    name: '临时表',
                    orderNo: 1,
                    content: [['row_id', '字段'], ['1', '待隐藏']],
                  },
                },
              },
              logEntries: [
                {
                  seq: 3,
                  entryId: 'e3',
                  createdAt: 3,
                  source: 'manual_crud',
                  targetMessageIndex: 1,
                  aiFloor: 1,
                  filledSheetKeys: ['sheet_items'],
                  changedSheetKeys: ['sheet_items'],
                  operations: [
                    {
                      kind: 'sheet_schema_migrate',
                      contractVersion: 1,
                      sheetKey: 'sheet_items',
                      targetSchema: {
                        ddl: 'CREATE TABLE daoju (row_id INTEGER PRIMARY KEY, name TEXT, rarity TEXT);',
                        headers: ['row_id', '物品名', '稀有度'],
                      },
                      columnChanges: [
                        { kind: 'rename_display', physicalName: 'name', fromHeader: '名称', toHeader: '物品名', index: 1 },
                        { kind: 'drop', physicalName: 'old_note', header: '旧备注', index: 2 },
                        { kind: 'add', physicalName: 'rarity', header: '稀有度', index: 2 },
                      ],
                    },
                  ],
                },
                {
                  // Intentionally out of order (seq 2 after seq 3)
                  seq: 2,
                  entryId: 'e2',
                  createdAt: 2,
                  source: 'manual_crud',
                  targetMessageIndex: 1,
                  aiFloor: 1,
                  filledSheetKeys: ['sheet_items'],
                  changedSheetKeys: ['sheet_items'],
                  operations: [
                    {
                      kind: 'row_upsert',
                      sheetKey: 'sheet_items',
                      rowId: '2',
                      cells: ['2', '木盾', '结实'],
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
        mes: 'floor 2 singleton logEntries + sheet_hide',
        TavernDB_ACU_IsolatedData: {
          '': {
            independentData: {},
            modifiedKeys: [],
            updateGroupKeys: [],
            storageFrame: {
              version: 2,
              perSheetCheckpoints: {
                sheet_temp: {
                  kind: 'sheet_full',
                  sheetKey: 'sheet_temp',
                  data: {
                    uid: 'sheet_temp',
                    name: '临时表',
                    orderNo: 1,
                    content: [['row_id', '字段'], ['1', '待隐藏']],
                  },
                  timeline: {
                    kind: 'sheet_hide',
                    activateAtMessageIndex: 2,
                    afterSeq: 5,
                  },
                },
              },
              // Legacy singleton object encoding of logEntries
              logEntries: {
                seq: 4,
                entryId: 'e4',
                createdAt: 4,
                source: 'manual_crud',
                targetMessageIndex: 2,
                aiFloor: 2,
                filledSheetKeys: ['sheet_items'],
                changedSheetKeys: ['sheet_items'],
                operations: [
                  {
                    kind: 'sheet_schema_migrate',
                    contractVersion: 2,
                    sheetKey: 'sheet_items',
                    beforeSchema: {
                      headers: ['row_id', '物品名', '稀有度'],
                      columns: [
                        { index: 0, physicalName: 'row_id' },
                        { index: 1, physicalName: 'name' },
                        { index: 2, physicalName: 'rarity' },
                      ],
                    },
                    targetSchema: {
                      ddl: 'CREATE TABLE daoju (row_id INTEGER PRIMARY KEY, title TEXT, rarity TEXT, count INTEGER);',
                      headers: ['row_id', '标题', '稀有度', '数量'],
                      columns: [
                        { index: 0, physicalName: 'row_id' },
                        { index: 1, physicalName: 'title' },
                        { index: 2, physicalName: 'rarity' },
                        { index: 3, physicalName: 'count' },
                      ],
                    },
                    physicalColumnMappings: [
                      { fromPhysicalName: 'name', toPhysicalName: 'title' },
                    ],
                    fills: {
                      count: { kind: 'literal', literal: { kind: 'integer', sql: '1', value: 1 } },
                    },
                    conversions: [],
                  },
                ],
              },
            },
          },
        },
      },
    ]);

    const slot = await importer.importChatSlot(chat, '');
    expect(slot.era).toBe('v2_frame');
    expect(slot.catalog?.['sheet_temp']).toBeUndefined();
    expect(getSheet(slot.catalog, 'sheet_items').content).toEqual([
      ['row_id', '标题', '稀有度', '数量'],
      ['1', '铁剑', null, 1],
      ['2', '木盾', null, 1],
    ]);
    expect(slot.warnings.some(w => w.includes('out-of-order'))).toBe(true);
    expect(slot.warnings.some(w => w.includes('singleton logEntries'))).toBe(true);
  });
});
