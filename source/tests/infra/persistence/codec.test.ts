import { describe, expect, it } from 'vitest';
import { createEmptySheet } from '@core/table-model';
import type { TableCatalog, TableMate, TableRow, TableSheet } from '@core/table-model';
import {
  applyDeltaToCatalog,
  canonicalEqual,
  computeCatalogDelta,
  decodeCatalogCompact,
  deepCloneValue,
  encodeCatalogCompact,
} from '@infra/persistence/codec';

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

function createSampleCatalog(): TableCatalog {
  const characters = createEmptySheet({
    uid: 'uid_chars',
    name: '角色表',
    headers: ['row_id', '姓名', '等级', '备注'],
    orderNo: 2,
    ddl: `CREATE TABLE characters (row_id INTEGER PRIMARY KEY, name TEXT, level INTEGER, note TEXT);`,
  });
  characters.sourceData.note = '主要角色';
  characters.sourceData.tableAliases = ['人物表'];
  characters.sourceData.columnAliases = { name: ['名字'] };
  characters.sourceData.hiddenPhysicalColumns = ['secret_col'];
  characters.updateConfig.contextDepth = 4;
  characters.exportConfig.enabled = true;
  characters.exportConfig.entryName = '角色档案';
  characters.content.push(
    [1, '林黛玉', 10, '潇湘馆'],
    [2, '贾宝玉', 12, '怡红院'],
    [3, '薛宝钗', 11, null],
  );
  characters.seedRows = [[0, '旁白', 0, '系统']];
  (characters as unknown as Record<string, unknown>).legacyExtraFlag = { nested: [1, 2, 3] };

  const items = createEmptySheet({
    uid: 'uid_items',
    name: '物品表',
    headers: ['row_id', '名称', '数量'],
    orderNo: 0,
  });
  items.exportConfig.entryName = '';
  items.content.push(
    [1, '通灵宝玉', 1],
    [2, '金锁', 1],
  );

  return {
    mate: createMate(),
    sheet_chars: characters,
    sheet_items: items,
  };
}

describe('udb_v3 codec', () => {
  it('round-trips TableCatalog losslessly while omitting default noise and sorting sheets', () => {
    const original = createSampleCatalog();
    const compact = encodeCatalogCompact(original);

    // Sorted by orderNo ascending (items: 0, chars: 2).
    expect(compact.sheets.map(s => s.sheetKey)).toEqual(['sheet_items', 'sheet_chars']);

    // Default fields are omitted on sheet_items.
    const compactItems = compact.sheets[0]!;
    expect(compactItems.orderNo).toBeUndefined();
    expect(compactItems.ddl).toBeUndefined();
    expect(compactItems.sourceData).toBeUndefined();
    expect(compactItems.updateConfig).toBeUndefined();
    // Non-default empty entryName MUST be retained since sheet name is '物品表'.
    expect(compactItems.exportConfig).toEqual({ entryName: '' });

    // Custom fields, ddl, seedRows, and extra unknown sheet fields are preserved on sheet_chars.
    const compactChars = compact.sheets[1]!;
    expect(compactChars.orderNo).toBe(2);
    expect(compactChars.ddl).toContain('CREATE TABLE characters');
    expect(compactChars.extra).toEqual({
      seedRows: [[0, '旁白', 0, '系统']],
      legacyExtraFlag: { nested: [1, 2, 3] },
    });

    const decoded = decodeCatalogCompact(compact);
    expect(decoded).toEqual(original);
    expect(decoded.sheet_chars).not.toBe(original.sheet_chars);
    expect((decoded.sheet_chars as TableSheet).content).not.toBe(
      (original.sheet_chars as TableSheet).content,
    );

    // Mutating decoded copy does not mutate compact or original.
    (decoded.sheet_chars as TableSheet).content[1]![1] = '变更';
    expect((original.sheet_chars as TableSheet).content[1]![1]).toBe('林黛玉');
  });

  it('preserves explicit empty ddl string losslessly', () => {
    const catalog = createSampleCatalog();
    (catalog.sheet_items as TableSheet).sourceData.ddl = '';
    const compact = encodeCatalogCompact(catalog);
    const decoded = decodeCatalogCompact(compact);
    expect((decoded.sheet_items as TableSheet).sourceData.ddl).toBe('');
  });

  it('returns noop for identical catalogs regardless of key order', () => {
    const base = createSampleCatalog();
    const cloned = deepCloneValue(base);
    const reorderedMate: TableCatalog = {
      sheet_items: cloned.sheet_items!,
      mate: {
        globalInjectionConfig: {
          wrapperPlacement: { order: 9999, depth: 2, position: 'at_depth_as_system' },
          readableEntryPlacement: { order: 10000, depth: 2, position: 'at_depth_as_system' },
        },
        updateConfigUiSentinel: 1,
        version: 3,
        type: 'chatSheets',
      },
      sheet_chars: cloned.sheet_chars!,
    };

    expect(canonicalEqual(base, reorderedMate)).toBe(true);
    expect(computeCatalogDelta(base, reorderedMate)).toEqual({ status: 'noop' });
  });

  it('computes minimal row insert/update/delete deltas without unnecessary rowOrder', () => {
    const prev = createSampleCatalog();
    const next = deepCloneValue(prev);
    const chars = next.sheet_chars as TableSheet;

    chars.content[2] = [2, '贾宝玉', 15, '神瑛侍者']; // update row 2
    chars.content.splice(3, 1); // delete row 3
    chars.content.push([4, '王熙凤', 20, '凤姐']); // append row 4

    const result = computeCatalogDelta(prev, next);
    expect(result.status).toBe('delta');
    if (result.status !== 'delta') return;

    expect(result.changedSheetKeys).toEqual(['sheet_chars']);
    expect(result.delta.sheets).toEqual([
      {
        sheetKey: 'sheet_chars',
        upsertRows: [
          [2, '贾宝玉', 15, '神瑛侍者'],
          [4, '王熙凤', 20, '凤姐'],
        ],
        deleteRowIds: ['3'],
      },
    ]);

    const applied = applyDeltaToCatalog(prev, result.delta);
    expect(applied).toEqual(next);
    // Original catalog must remain untouched.
    expect((prev.sheet_chars as TableSheet).content.length).toBe(4);
  });

  it('emits rowOrder when rows are reordered or inserted in the middle', () => {
    const prev = createSampleCatalog();
    const next = deepCloneValue(prev);
    const chars = next.sheet_chars as TableSheet;

    const header = chars.content[0]!;
    const r1 = chars.content[1]!;
    const r2 = chars.content[2]!;
    const r3 = chars.content[3]!;
    chars.content = [header, r3, [4, '晴雯', 9, '撕扇'], r1, r2];

    const result = computeCatalogDelta(prev, next);
    expect(result.status).toBe('delta');
    if (result.status !== 'delta') return;

    expect(result.delta.sheets?.[0]?.rowOrder).toEqual(['3', '4', '1', '2']);
    expect(applyDeltaToCatalog(prev, result.delta)).toEqual(next);
  });

  it('computes metaPatch, addedSheets, droppedSheetKeys, and matePatch cleanly', () => {
    const prev = createSampleCatalog();
    const next = deepCloneValue(prev);

    next.mate.version = 4;
    next.mate.globalInjectionConfig.wrapperPlacement.depth = 5;

    const chars = next.sheet_chars as TableSheet;
    chars.name = '金陵角色表';
    chars.orderNo = 10;
    chars.sourceData.note = '更新说明';
    chars.updateConfig.batchSize = 5;
    chars.exportConfig.preventRecursion = false;

    delete next.sheet_items;

    const quests = createEmptySheet({
      uid: 'uid_quests',
      name: '任务表',
      headers: ['row_id', '标题', '状态'],
      orderNo: 3,
    });
    quests.content.push([1, '进京', '进行中']);
    next.sheet_quests = quests;

    const result = computeCatalogDelta(prev, next);
    expect(result.status).toBe('delta');
    if (result.status !== 'delta') return;

    expect(result.changedSheetKeys).toEqual(['sheet_chars', 'sheet_items', 'sheet_quests']);
    expect(result.delta.droppedSheetKeys).toEqual(['sheet_items']);
    expect(result.delta.addedSheets?.map(s => s.sheetKey)).toEqual(['sheet_quests']);
    expect(result.delta.matePatch).toEqual({
      version: 4,
      globalInjectionConfig: next.mate.globalInjectionConfig,
    });

    const applied = applyDeltaToCatalog(prev, result.delta);
    expect(applied).toEqual(next);
  });

  it('escalates to requires_snapshot on schema, ddl, unstable row_id, full drop, deleted key, and large rewrite', () => {
    const base = createSampleCatalog();

    // 1. Headers changed
    const headerChanged = deepCloneValue(base);
    (headerChanged.sheet_chars as TableSheet).content[0]!.push('新列');
    expect(computeCatalogDelta(base, headerChanged).status).toBe('requires_snapshot');

    // 2. DDL changed
    const ddlChanged = deepCloneValue(base);
    (ddlChanged.sheet_chars as TableSheet).sourceData.ddl = 'CREATE TABLE characters (row_id INTEGER PRIMARY KEY);';
    expect(computeCatalogDelta(base, ddlChanged).status).toBe('requires_snapshot');

    // 3. Duplicate row_id
    const dupRowId = deepCloneValue(base);
    (dupRowId.sheet_chars as TableSheet).content.push([1, '重复', 1, null]);
    expect(computeCatalogDelta(base, dupRowId).status).toBe('requires_snapshot');

    // 4. Empty row_id
    const emptyRowId = deepCloneValue(base);
    (emptyRowId.sheet_chars as TableSheet).content.push(['   ', '空', 1, null]);
    expect(computeCatalogDelta(base, emptyRowId).status).toBe('requires_snapshot');

    // 5. All sheets dropped
    const allDropped: TableCatalog = { mate: createMate() };
    expect(computeCatalogDelta(base, allDropped)).toMatchObject({
      status: 'requires_snapshot',
      reason: 'all_sheets_dropped',
    });

    // 6. Deleted optional config key
    const deletedKey = deepCloneValue(base);
    delete (deletedKey.sheet_chars as TableSheet).sourceData.tableAliases;
    expect(computeCatalogDelta(base, deletedKey).status).toBe('requires_snapshot');

    // 7. Extra unknown field changed
    const extraChanged = deepCloneValue(base);
    (extraChanged.sheet_chars as unknown as Record<string, unknown>).legacyExtraFlag = { nested: [9] };
    expect(computeCatalogDelta(base, extraChanged).status).toBe('requires_snapshot');

    // 8. Large table rewrite where >50% rows change and delta does not save space
    const largePrev = createEmptySheet({
      uid: 'uid_large',
      name: '大表',
      headers: ['row_id', '正文'],
      orderNo: 1,
    });
    for (let i = 1; i <= 30; i += 1) {
      largePrev.content.push([i, `原始长文本_${i}_${'A'.repeat(120)}`]);
    }
    const largeCatalogPrev: TableCatalog = { mate: createMate(), sheet_large: largePrev };
    const largeCatalogNext = deepCloneValue(largeCatalogPrev);
    const largeNextSheet = largeCatalogNext.sheet_large as TableSheet;
    for (let i = 1; i <= 29; i += 1) {
      largeNextSheet.content[i] = [i, `重写长文本_${i}_${'B'.repeat(160)}`];
    }
    expect(computeCatalogDelta(largeCatalogPrev, largeCatalogNext)).toMatchObject({
      status: 'requires_snapshot',
      reason: 'delta_not_smaller_than_snapshot',
    });
  });

  it('applies deltas resiliently even when an intermediate floor was deleted', () => {
    const floor0 = createSampleCatalog();
    const floor1 = deepCloneValue(floor0);
    (floor1.sheet_chars as TableSheet).content.push([4, '平儿', 18, '丫鬟']);
    (floor1.sheet_chars as TableSheet).content.splice(2, 1); // delete row 2

    const floor2 = deepCloneValue(floor1);
    const f2Chars = floor2.sheet_chars as TableSheet;
    f2Chars.content[3] = [4, '平儿', 19, '管事']; // update row 4 (added in deleted floor1)
    f2Chars.content.splice(1, 1); // delete row 1

    const delta2 = computeCatalogDelta(floor1, floor2);
    expect(delta2.status).toBe('delta');
    if (delta2.status !== 'delta') return;

    // Replay delta2 directly onto floor0 (skipping deleted floor1) and add a missing delete + missing rowOrder id.
    const resilientDelta = {
      ...delta2.delta,
      sheets: [
        {
          sheetKey: 'sheet_chars',
          deleteRowIds: ['1', '999_missing'],
          upsertRows: [[4, '平儿', 19, '管事'] as TableRow],
          rowOrder: ['missing_id', '4', '3'],
        },
        {
          sheetKey: 'sheet_nonexistent',
          deleteRowIds: ['1'],
        },
      ],
    };

    const replayed = applyDeltaToCatalog(floor0, resilientDelta);
    const rows = (replayed.sheet_chars as TableSheet).content.slice(1);
    // Row 1 deleted, row 999 ignored, row 4 inserted despite not existing in floor0,
    // row 3 reordered after 4, unmentioned surviving row 2 preserved at the end!
    expect(rows.map(r => r[0])).toEqual([4, 3, 2]);
    expect(rows[0]).toEqual([4, '平儿', 19, '管事']);
  });
});
