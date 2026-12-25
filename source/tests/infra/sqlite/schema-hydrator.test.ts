import { afterEach, describe, expect, it } from 'vitest';
import { PhysicalTableNameCollisionError } from '@core/sheet-identity';
import { createEmptySheet } from '@core/table-model';
import type { TableCatalog, TableMate, TableSheet } from '@core/table-model';
import {
  UDB_CATALOG_META_TABLE,
  UDB_SHEET_META_TABLE,
  extractCatalogFromSqlite,
  hydrateCatalogToSqlite,
  querySheetRows,
} from '@infra/sqlite/schema-hydrator';
import { SqliteEngine } from '@infra/sqlite/sqlite-engine';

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

function createCharacterSheet(): TableSheet {
  const sheet = createEmptySheet({
    uid: 'uid_characters',
    name: '角色表',
    headers: ['row_id', '姓名', '年龄', '备注'],
    orderNo: 1,
    ddl: `CREATE TABLE characters ( -- 角色表
  row_id INTEGER PRIMARY KEY, -- 行号
  char_name TEXT NOT NULL, -- 姓名
  age INTEGER, -- 年龄
  note TEXT -- 备注
);`,
  });
  sheet.sourceData.note = '主要角色信息';
  sheet.sourceData.initNode = '初始化角色';
  sheet.sourceData.tableAliases = ['人物表'];
  sheet.content.push(
    [1, '林黛玉', 16, '潇湘馆'],
    [3, '贾宝玉', 17, null],
  );
  return sheet;
}

function createFallbackInventorySheet(): TableSheet {
  const sheet = createEmptySheet({
    uid: 'uid_inventory',
    name: '背包物品',
    headers: ['row_id', '物品名称', '数量', '描述'],
    orderNo: 2,
  });
  sheet.content.push(
    ['1', '青铜剑', '2', '微弱发光'],
    ['5', '疗伤药', '10', '恢复体力'],
  );
  return sheet;
}

function createEmptyQuestSheet(): TableSheet {
  return createEmptySheet({
    uid: 'uid_quests',
    name: '任务记录',
    headers: ['row_id', '任务名', '状态'],
    orderNo: 3,
  });
}

describe('schema-hydrator (real sql.js WASM)', () => {
  const engines: SqliteEngine[] = [];

  async function createOpenEngine(): Promise<SqliteEngine> {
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

  it('round-trips a TableCatalog with Chinese names, explicit DDL, fallback DDL, row_id gaps, and mate', async () => {
    const engine = await createOpenEngine();

    const catalog: TableCatalog = {
      mate: createMate(),
      sheet_characters: createCharacterSheet(),
      sheet_inventory: createFallbackInventorySheet(),
      sheet_quests: createEmptyQuestSheet(),
    };

    const hydrateResult = hydrateCatalogToSqlite(engine, catalog);

    expect(hydrateResult.diagnostics).toEqual([]);
    expect(hydrateResult.sheets.length).toBe(3);
    expect(hydrateResult.totalRowsInserted).toBe(4);
    expect(engine.tableExists(UDB_SHEET_META_TABLE)).toBe(true);
    expect(engine.tableExists(UDB_CATALOG_META_TABLE)).toBe(true);

    const charInfo = hydrateResult.sheets.find(s => s.sheetKey === 'sheet_characters');
    expect(charInfo?.usedFallbackDdl).toBe(false);
    expect(charInfo?.rowCount).toBe(2);

    const invInfo = hydrateResult.sheets.find(s => s.sheetKey === 'sheet_inventory');
    expect(invInfo?.usedFallbackDdl).toBe(true);
    expect(invInfo?.rowCount).toBe(2);

    const questInfo = hydrateResult.sheets.find(s => s.sheetKey === 'sheet_quests');
    expect(questInfo?.usedFallbackDdl).toBe(true);
    expect(questInfo?.rowCount).toBe(0);

    // User tables exclude internal metadata tables
    const userTables = engine.getTableNames(false);
    expect(userTables).toHaveLength(3);
    expect(userTables).not.toContain(UDB_SHEET_META_TABLE);
    expect(userTables).not.toContain(UDB_CATALOG_META_TABLE);

    // Extract and verify full fidelity
    const extracted = extractCatalogFromSqlite(engine);
    expect(extracted.mate).toEqual(catalog.mate);

    const extChars = extracted['sheet_characters'] as TableSheet;
    expect(extChars.uid).toBe('uid_characters');
    expect(extChars.name).toBe('角色表');
    expect(extChars.orderNo).toBe(1);
    expect(extChars.sourceData.note).toBe('主要角色信息');
    expect(extChars.sourceData.tableAliases).toEqual(['人物表']);
    expect(extChars.sourceData.ddl).toBe((catalog['sheet_characters'] as TableSheet).sourceData.ddl);
    // Exact row_id preservation including gap (1, 3) and NULL + INTEGER affinity
    expect(extChars.content).toEqual([
      ['row_id', '姓名', '年龄', '备注'],
      [1, '林黛玉', 16, '潇湘馆'],
      [3, '贾宝玉', 17, null],
    ]);

    const extInv = extracted['sheet_inventory'] as TableSheet;
    expect(extInv.name).toBe('背包物品');
    expect(extInv.content).toEqual([
      ['row_id', '物品名称', '数量', '描述'],
      [1, '青铜剑', '2', '微弱发光'],
      [5, '疗伤药', '10', '恢复体力'],
    ]);

    const extQuests = extracted['sheet_quests'] as TableSheet;
    expect(extQuests.content).toEqual([['row_id', '任务名', '状态']]);
  });

  it('preserves full round-trip fidelity across binary export/reload', async () => {
    const engineA = await createOpenEngine();
    const catalog: TableCatalog = {
      mate: createMate(),
      sheet_characters: createCharacterSheet(),
    };
    hydrateCatalogToSqlite(engineA, catalog);

    const bytes = engineA.exportBytes();
    const engineB = new SqliteEngine();
    engines.push(engineB);
    await engineB.open(bytes);

    const extracted = extractCatalogFromSqlite(engineB);
    expect(extracted.mate).toEqual(catalog.mate);
    expect((extracted['sheet_characters'] as TableSheet).content).toEqual([
      ['row_id', '姓名', '年龄', '备注'],
      [1, '林黛玉', 16, '潇湘馆'],
      [3, '贾宝玉', 17, null],
    ]);
  });

  it('fails loudly with PhysicalTableNameCollisionError on colliding sheet names without mutating DB', async () => {
    const engine = await createOpenEngine();
    engine.run('CREATE TABLE existing_table (id INTEGER PRIMARY KEY);');

    const sheetA = createEmptySheet({
      uid: 'uid_a',
      name: '角色表',
      headers: ['row_id', '名称'],
      orderNo: 1,
    });
    const sheetB = createEmptySheet({
      uid: 'uid_b',
      name: '角色表',
      headers: ['row_id', '名称'],
      orderNo: 2,
    });

    const catalog: TableCatalog = {
      mate: createMate(),
      sheet_a: sheetA,
      sheet_b: sheetB,
    };

    expect(() => hydrateCatalogToSqlite(engine, catalog)).toThrow(PhysicalTableNameCollisionError);
    // DB was NOT cleared or mutated before collision check failed.
    expect(engine.tableExists('existing_table')).toBe(true);
    expect(engine.tableExists(UDB_SHEET_META_TABLE)).toBe(false);
  });

  it('supports fallback DDL when explicit DDL is unparseable and records diagnostic', async () => {
    const engine = await createOpenEngine();
    const sheet = createEmptySheet({
      uid: 'uid_broken_ddl',
      name: '异常表',
      headers: ['row_id', '标题'],
      orderNo: 1,
      ddl: 'NOT VALID CREATE TABLE STATEMENT',
    });
    sheet.content.push([1, '保留的数据']);

    const result = hydrateCatalogToSqlite(engine, {
      mate: createMate(),
      sheet_broken: sheet,
    });

    expect(result.sheets[0]?.usedFallbackDdl).toBe(true);
    expect(result.diagnostics.length).toBe(1);
    expect(result.diagnostics[0]).toContain('fallback DDL');

    const extracted = extractCatalogFromSqlite(engine);
    expect((extracted['sheet_broken'] as TableSheet).content).toEqual([
      ['row_id', '标题'],
      [1, '保留的数据'],
    ]);
  });

  it('supports legacyReplayMode by downgrading row_id INTEGER PRIMARY KEY', async () => {
    const engine = await createOpenEngine();
    const sheet = createCharacterSheet();

    const result = hydrateCatalogToSqlite(
      engine,
      { mate: createMate(), sheet_characters: sheet },
      { legacyReplayMode: true },
    );

    const physicalName = result.sheets[0]!.physicalTableName;
    const cols = engine.getTableColumns(physicalName);
    expect(cols[0]?.name).toBe('row_id');
    expect(cols[0]?.pk).toBe(0);
  });

  it('querySheetRows returns empty array for empty tables and maps null header placeholder at col 0', async () => {
    const engine = await createOpenEngine();
    const sheet = createEmptySheet({
      uid: 'uid_null_header',
      name: '空头表',
      headers: [null, '名称', '值'],
      orderNo: 1,
    });

    const emptyResult = hydrateCatalogToSqlite(engine, {
      mate: createMate(),
      sheet_null_header: sheet,
    });
    const physical = emptyResult.sheets[0]!.physicalTableName;
    expect(querySheetRows(engine, physical, [null, '名称', '值'])).toEqual([]);

    engine.run(`INSERT INTO "${physical}" (row_id, ming_cheng, zhi) VALUES (7, 'foo', 'bar');`);
    expect(querySheetRows(engine, physical, [null, '名称', '值'])).toEqual([
      [7, 'foo', 'bar'],
    ]);
  });

  it('extractCatalogFromSqlite throws clearly on an unhydrated database', async () => {
    const engine = await createOpenEngine();
    expect(() => extractCatalogFromSqlite(engine)).toThrow(/metadata tables/i);
  });
});
