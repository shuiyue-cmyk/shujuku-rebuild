import initSqlJs from 'sql.js';
import { describe, expect, it } from 'vitest';
import type {
  SheetExportConfig,
  SheetSourceData,
  SheetUpdateConfig,
  TableDatabase,
  TableMate,
  TableRow,
  TableSheet,
} from '../../src/core/types/table';
import {
  PhysicalTableNameCollisionError,
  buildCreateTableDdl,
  buildSheetMapping,
  buildSheetMappings,
  derivePhysicalTableName,
  mapRowToSqlValues,
  mapSqlRowToTableRow,
  resolvePhysicalTableNames,
} from '../../src/data/sqlite/schema-mapper';
import {
  extractMutationTableNames,
  mapTableNamesToSheetKeys,
  normalizeAiSql,
  normalizeConstrainedValue,
  normalizeSqlStructure,
  resolveMappedSqlIdentifiers,
} from '../../src/data/sqlite/sql-normalizer';
import {
  SqliteSyncBridge,
  applySqlMutations,
  exportSqliteToDatabase,
  listUserTables,
  loadDatabaseIntoSqlite,
  type SqliteExecutorLike,
} from '../../src/data/sqlite/sync-bridge';

// ── sql.js executor adapter for tests ─────────────────────────────

let sqlRuntimePromise: Promise<Awaited<ReturnType<typeof initSqlJs>>> | null = null;

function getSqlRuntime(): Promise<Awaited<ReturnType<typeof initSqlJs>>> {
  if (!sqlRuntimePromise) sqlRuntimePromise = initSqlJs();
  return sqlRuntimePromise;
}

interface TestExecutor extends SqliteExecutorLike {
  dispose(): void;
}

async function createExecutor(): Promise<TestExecutor> {
  const runtime = await getSqlRuntime();
  const db = new runtime.Database();
  return {
    exec(sql, params) {
      db.run(sql, params ? [...params] : undefined);
    },
    query(sql, params) {
      const statement = db.prepare(sql);
      try {
        if (params) statement.bind([...params]);
        const columns = statement.getColumnNames();
        const values: Array<Array<string | number | Uint8Array | null>> = [];
        while (statement.step()) values.push(statement.get());
        return { columns, values };
      } finally {
        statement.free();
      }
    },
    transaction<T>(fn: () => T): T {
      db.run('BEGIN');
      try {
        const result = fn();
        db.run('COMMIT');
        return result;
      } catch (error) {
        try {
          db.run('ROLLBACK');
        } catch {
          // Preserve the original error.
        }
        throw error;
      }
    },
    listTables() {
      const result = db.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'");
      return result.length > 0 ? result[0].values.map(row => String(row[0])) : [];
    },
    dispose() {
      db.close();
    },
  };
}

// ── Fixtures ──────────────────────────────────────────────────────

const placement = { position: 'at_depth_as_system', depth: 2, order: 100 };

function makeUpdateConfig(): SheetUpdateConfig {
  return { uiSentinel: -1, contextDepth: 2, updateFrequency: 1, batchSize: 2, skipFloors: 0 };
}

function makeExportConfig(entryName: string): SheetExportConfig {
  return {
    enabled: true,
    splitByRow: false,
    entryName,
    entryType: 'selective',
    keywords: '',
    preventRecursion: true,
    injectionTemplate: '{{content}}',
    extraIndexEnabled: false,
    extraIndexEntryName: '',
    extraIndexColumns: [],
    extraIndexColumnModes: {},
    extraIndexInjectionTemplate: '',
    entryPlacement: placement,
    extraIndexPlacement: placement,
    fixedEntryPlacement: placement,
    fixedIndexPlacement: placement,
  };
}

function makeSourceData(partial: Partial<SheetSourceData> = {}): SheetSourceData {
  return {
    note: '',
    initNode: '',
    deleteNode: '',
    updateNode: '',
    insertNode: '',
    ...partial,
  };
}

function makeMate(): TableMate {
  return {
    type: 'chatSheets',
    version: 2,
    updateConfigUiSentinel: -1,
    globalInjectionConfig: { readableEntryPlacement: placement, wrapperPlacement: placement },
  };
}

function makeSheet(input: {
  uid: string;
  name: string;
  content: TableRow[];
  sourceData?: Partial<SheetSourceData>;
  orderNo?: number;
}): TableSheet {
  return {
    uid: input.uid,
    name: input.name,
    sourceData: makeSourceData(input.sourceData),
    content: input.content,
    updateConfig: makeUpdateConfig(),
    exportConfig: makeExportConfig(input.name),
    orderNo: input.orderNo ?? 0,
  };
}

const PROTAGONIST_DDL = `CREATE TABLE 主角信息表 (
  row_id INTEGER PRIMARY KEY, -- 行号
  name TEXT, -- 姓名
  age INTEGER, -- 年龄
  code_index TEXT, -- 编号
  note TEXT DEFAULT '无' -- 备注
);`;

const EMPTY_DDL = `CREATE TABLE 空表 (
  row_id INTEGER PRIMARY KEY, -- 行号
  title TEXT -- 名称
);`;

function makeProtagonistSheet(): TableSheet {
  return makeSheet({
    uid: 'uid_protagonist',
    name: '主角信息表',
    orderNo: 1,
    sourceData: {
      note: '主角信息',
      ddl: PROTAGONIST_DDL,
      tableAliases: ['主角表'],
      columnAliases: { name: ['角色名'] },
    },
    content: [
      ['row_id', '编号', '姓名', '年龄', '备注'],
      ['1', 'AM0001', '张三', '18', '初登场'],
      ['2', 'AM0002', '李四', '20', null],
    ],
  });
}

function makeInventorySheet(): TableSheet {
  return makeSheet({
    uid: 'uid_inventory',
    name: '背包表',
    orderNo: 2,
    sourceData: { note: '背包物品' },
    content: [
      ['row_id', '物品', '数量'],
      ['1', '治疗药水', '3'],
      ['2', '铁剑', '1'],
    ],
  });
}

function makeEmptySheet(): TableSheet {
  return makeSheet({
    uid: 'uid_empty',
    name: '空表',
    orderNo: 3,
    sourceData: { note: '空表', ddl: EMPTY_DDL },
    content: [['row_id', '名称']],
  });
}

function createFixtureDatabase(): TableDatabase {
  return {
    mate: makeMate(),
    sheet_protagonist: makeProtagonistSheet(),
    sheet_inventory: makeInventorySheet(),
    sheet_empty: makeEmptySheet(),
  };
}

function sqlLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

// ── schema-mapper ─────────────────────────────────────────────────

describe('schema-mapper', () => {
  it('derives deterministic ASCII physical table names from Chinese display names', () => {
    expect(derivePhysicalTableName({ name: '主角信息表' }, 'sheet_whatever')).toBe('zhujuexinxibiao');
    expect(derivePhysicalTableName({ name: '主角信息表' }, 'sheet_other')).toBe('zhujuexinxibiao');
    expect(derivePhysicalTableName({ name: '背包表' }, 'sheet_inventory')).toBe('beibaobiao');
    expect(derivePhysicalTableName({ name: '123表' }, 'sheet_n')).toBe('table_123biao');
    expect(derivePhysicalTableName({ name: '' }, 'sheet_测试')).toBe('ceshi');
  });

  it('generates a fallback all-TEXT DDL preserving header order and row_id', () => {
    const sheet = makeInventorySheet();
    const mapping = buildSheetMapping(sheet, { sheetKey: 'sheet_inventory' });
    expect(mapping.tableName).toBe('beibaobiao');
    expect(mapping.ddlSource).toBe('fallback_missing');
    expect(mapping.ddl).toBe(buildCreateTableDdl(sheet));
    expect(mapping.ddl).toContain('CREATE TABLE "beibaobiao"');
    expect(mapping.ddl.indexOf('row_id INTEGER PRIMARY KEY')).toBeLessThan(mapping.ddl.indexOf('"wu_pin" TEXT'));
    expect(mapping.ddl.indexOf('"wu_pin" TEXT')).toBeLessThan(mapping.ddl.indexOf('"shu_liang" TEXT'));
    expect(mapping.ddl).toContain('-- 物品');
    expect(mapping.ddl).toContain('-- 数量');
    expect(mapping.columns.map(column => column.sqlName)).toEqual(['row_id', 'wu_pin', 'shu_liang']);
    expect(mapping.columns.map(column => column.sourceIndex)).toEqual([0, 1, 2]);
    expect(mapping.columns.every(column => column.declaredType !== null)).toBe(true);
    expect(mapping.columnAliases.wu_pin).toContain('物品');
    expect(mapping.columnAliases.shu_liang).toContain('数量');
  });

  it('deduplicates homophone column slugs deterministically', () => {
    const sheet = makeSheet({
      uid: 'uid_homophone',
      name: '同音列',
      content: [
        ['row_id', '角', '脚'],
        ['1', 'a', 'b'],
      ],
    });
    const mapping = buildSheetMapping(sheet);
    expect(mapping.columns.map(column => column.sqlName)).toEqual(['row_id', 'jiao', 'jiao_2']);
    expect(mapping.columns.map(column => column.sourceIndex)).toEqual([0, 1, 2]);
  });

  it('maps an authored Chinese DDL with reordered headers and preserves row_id first', () => {
    const mapping = buildSheetMapping(makeProtagonistSheet(), { sheetKey: 'sheet_protagonist' });
    expect(mapping.ddlSource).toBe('authored');
    expect(mapping.tableName).toBe('zhujuexinxibiao');
    expect(mapping.ddl).toContain('CREATE TABLE "zhujuexinxibiao"');
    expect(mapping.columns.map(column => column.sqlName)).toEqual(['row_id', 'name', 'age', 'code_index', 'note']);
    expect(mapping.columns.map(column => column.sourceIndex)).toEqual([0, 2, 3, 1, 4]);
    expect(mapping.columns[0].isRowId).toBe(true);
    expect(mapping.columns[0].required).toBe(true);
    expect(mapping.columns.find(column => column.sqlName === 'note')?.hasDefault).toBe(true);
    expect(mapping.tableAliases).toEqual(expect.arrayContaining(['zhujuexinxibiao', '主角信息表', '主角表', 'uid_protagonist', 'sheet_protagonist']));
    expect(mapping.columnAliases.name).toEqual(expect.arrayContaining(['name', '姓名', '角色名', 'xing_ming']));
    expect(mapping.columnAliases.code_index).toContain('编号');
  });

  it('falls back to generated schema when authored DDL lacks row_id INTEGER PRIMARY KEY', () => {
    const sheet = makeSheet({
      uid: 'uid_bad_ddl',
      name: '坏表',
      sourceData: { ddl: 'CREATE TABLE 坏表 (id INTEGER PRIMARY KEY, name TEXT);' },
      content: [
        ['row_id', '名称'],
        ['1', 'x'],
      ],
    });
    const mapping = buildSheetMapping(sheet);
    expect(mapping.ddlSource).toBe('fallback_invalid');
    expect(mapping.diagnostics.length).toBeGreaterThan(0);
    expect(mapping.columns.map(column => column.sqlName)).toEqual(['row_id', 'ming_cheng']);
    expect(mapping.columns.every(column => column.declaredType === 'INTEGER' || column.declaredType === 'TEXT')).toBe(true);
  });

  it('rejects authored DDL that smuggles extra statements and keeps table options', () => {
    const injected = makeSheet({
      uid: 'uid_injected_ddl',
      name: '注入表',
      sourceData: {
        ddl: 'CREATE TABLE 注入表 (row_id INTEGER PRIMARY KEY, name TEXT); CREATE TABLE injected_table (x TEXT);',
      },
      content: [
        ['row_id', '名称'],
        ['1', 'x'],
      ],
    });
    const mapping = buildSheetMapping(injected);
    expect(mapping.ddlSource).toBe('fallback_invalid');
    expect(mapping.ddl).not.toContain('injected_table');
    expect(mapping.diagnostics.join(' ')).toMatch(/一条 CREATE TABLE/);

    const withOptions = makeSheet({
      uid: 'uid_strict_ddl',
      name: '严格表',
      sourceData: {
        ddl: 'CREATE TABLE 严格表 (\n  row_id INTEGER PRIMARY KEY, -- 行号\n  name TEXT -- 名称\n) STRICT;',
      },
      content: [
        ['row_id', '名称'],
        ['1', 'x'],
      ],
    });
    expect(buildSheetMapping(withOptions).ddlSource).toBe('authored');
  });

  it('forceFallbackDdl ignores authored DDL for runtime retry', () => {
    const mapping = buildSheetMapping(makeProtagonistSheet(), { sheetKey: 'sheet_protagonist', forceFallbackDdl: true });
    expect(mapping.ddlSource).toBe('fallback_invalid');
    expect(mapping.columns.map(column => column.sqlName)).toEqual([
      'row_id',
      'bian_hao',
      'xing_ming',
      'nian_ling',
      'bei_zhu',
    ]);
  });

  it('fails closed on duplicate, empty, or missing row_id fallback headers', () => {
    const duplicate = makeSheet({
      uid: 'uid_dup_header',
      name: '重复表头',
      content: [['row_id', '名称', '名称'], ['1', 'a', 'b']],
    });
    expect(() => buildSheetMapping(duplicate)).toThrow(/重复/);

    const missingRowId = makeSheet({
      uid: 'uid_no_rowid',
      name: '缺行号',
      content: [['名称', '备注'], ['a', 'b']],
    });
    expect(() => buildSheetMapping(missingRowId)).toThrow(/row_id/);

    const emptyHeader = makeSheet({
      uid: 'uid_empty_header',
      name: '空表头',
      content: [['row_id', '名称', ' '], ['1', 'a', null]],
    });
    expect(() => buildSheetMapping(emptyHeader)).toThrow(/为空/);
  });

  it('fails closed on unmapped required columns and unmapped non-empty data in authored DDL', () => {
    const missingRequired = makeSheet({
      uid: 'uid_missing_required',
      name: '缺必需列',
      sourceData: { ddl: 'CREATE TABLE 缺必需列 (row_id INTEGER PRIMARY KEY, name TEXT NOT NULL);' },
      content: [['row_id', '名称'], ['1', 'x']],
    });
    expect(() => buildSheetMapping(missingRequired)).toThrow(/缺少必需 DDL 列/);

    const unmappedData = makeSheet({
      uid: 'uid_unmapped_data',
      name: '多列数据',
      sourceData: { ddl: 'CREATE TABLE 多列数据 (row_id INTEGER PRIMARY KEY, name TEXT);' },
      content: [
        ['row_id', '姓名', '多余列'],
        ['1', 'x', '不可丢弃'],
      ],
    });
    expect(() => buildSheetMapping(unmappedData)).toThrow(/拒绝丢弃非空数据/);

    const unmappedEmptyData = makeSheet({
      uid: 'uid_unmapped_empty',
      name: '空列数据',
      sourceData: { ddl: 'CREATE TABLE 空列数据 (row_id INTEGER PRIMARY KEY, 姓名 TEXT);' },
      content: [
        ['row_id', '姓名', '空列'],
        ['1', 'x', null],
      ],
    });
    const mapping = buildSheetMapping(unmappedEmptyData);
    expect(mapping.sourceWidth).toBe(3);
    expect(mapping.columns.map(column => column.sqlName)).toEqual(['row_id', '姓名']);
  });

  it('throws a typed collision error when two sheets resolve to the same physical name', () => {
    const db: TableDatabase = {
      mate: makeMate(),
      sheet_a: makeSheet({ uid: 'ua', name: '同名表', content: [['row_id'], ['1']] }),
      sheet_b: makeSheet({ uid: 'ub', name: '同名表', content: [['row_id'], ['1']] }),
    };
    expect(() => resolvePhysicalTableNames(db)).toThrow(PhysicalTableNameCollisionError);
    expect(() => buildSheetMappings(db)).toThrow(PhysicalTableNameCollisionError);
  });

  it('maps rows to bound SQL values with affinity and constrained-value normalization', () => {
    const mapping = buildSheetMapping(makeProtagonistSheet(), { sheetKey: 'sheet_protagonist' });
    const values = mapRowToSqlValues(['1', ' am0001 ', '张三', '18', null], mapping, { rowNumber: 1 });
    expect(values).toEqual([1, '张三', 18, 'AM0001', null]);

    const textMapping = buildSheetMapping(makeInventorySheet(), { sheetKey: 'sheet_inventory' });
    expect(mapRowToSqlValues(['1', '药水', '08'], textMapping, { rowNumber: 1 })).toEqual([1, '药水', '08']);

    expect(() => mapRowToSqlValues([null, 'AM0001', '张三', '18', null], mapping, { rowNumber: 2 }))
      .toThrow(/第 2 行缺少必需列「row_id」/);
  });

  it('maps SQL rows back to source column positions and string cells', () => {
    const mapping = buildSheetMapping(makeProtagonistSheet(), { sheetKey: 'sheet_protagonist' });
    const sqlColumns = ['row_id', 'name', 'age', 'code_index', 'note'];
    const sqlRow = [1, '张三', 18, 'AM0001', null];
    const row = mapSqlRowToTableRow(sqlRow, mapping, sqlColumns);
    expect(row).toEqual(['1', 'AM0001', '张三', '18', null]);
    expect(mapSqlRowToTableRow(sqlRow, mapping)).toEqual(['1', 'AM0001', '张三', '18', null]);
    expect(mapSqlRowToTableRow([1, new Uint8Array([1, 2])], mapping, ['row_id', 'name']))
      .toEqual(['1', null, '[BLOB]', null, null]);
  });
});

// ── sql-normalizer ────────────────────────────────────────────────

describe('sql-normalizer', () => {
  it('normalizes full-width structural punctuation only outside strings, identifiers and comments', () => {
    const source = 'SELECT　＊ FROM "表　名" WHERE note = \'ａ；ｂ\' -- 注释（全角）\nUPDATE t SET a＝1；';
    const result = normalizeSqlStructure(source);
    expect(result).toContain('SELECT * FROM "表　名" WHERE note = \'ａ；ｂ\' -- 注释（全角）');
    expect(result).toContain('UPDATE t SET a=1;');
    expect(result).toContain("'ａ；ｂ'");
    expect(result).toContain('"表　名"');
    expect(result).toContain('-- 注释（全角）');
  });

  it('normalizes only whitelisted constrained values', () => {
    expect(normalizeConstrainedValue('code_index', '  ａｍ１  ')).toBe('AM1');
    expect(normalizeConstrainedValue('CODE_INDEX', 'am0001')).toBe('AM0001');
    expect(normalizeConstrainedValue('name', ' 张三 ')).toBe(' 张三 ');
    expect(normalizeConstrainedValue('code_index', null)).toBeNull();
  });

  it('resolves Chinese table/column names, strips fences, splits statements and normalizes values', () => {
    const mappings = buildSheetMappings(createFixtureDatabase());
    const raw = "好的：\n```sql\nINSERT INTO 主角信息表 (row_id, 编号, 姓名, 年龄, 备注) VALUES (3, ' am0003 ', '王五', '25', '新角色');\nUPDATE 主角表 SET 姓名 = '赵六', 年龄 = 26 WHERE row_id = 3;\nDELETE FROM 背包表 WHERE row_id = 2;\n```";
    const result = normalizeAiSql(raw, mappings);
    expect(result.valid).toBe(true);
    expect(result.errors).toEqual([]);
    expect(result.statements).toHaveLength(3);
    expect(result.statements[0]).toContain('INSERT INTO zhujuexinxibiao (row_id, code_index, name, age, note)');
    expect(result.statements[0]).toContain("'AM0003'");
    expect(result.statements[1]).toBe("UPDATE zhujuexinxibiao SET name = '赵六', age = 26 WHERE row_id = 3");
    expect(result.statements[2]).toBe('DELETE FROM beibaobiao WHERE row_id = 2');
  });

  it('normalizes constrained values across multi-row and INSERT OR REPLACE statements', () => {
    const mappings = buildSheetMappings(createFixtureDatabase());
    const multi = normalizeAiSql(
      "INSERT INTO 主角信息表 (row_id, 编号, 姓名) VALUES (3, ' am0003 ', '王五'), (4, 'am0004', '赵六');",
      mappings,
    );
    expect(multi.valid).toBe(true);
    expect(multi.statements[0]).toBe(
      "INSERT INTO zhujuexinxibiao (row_id, code_index, name) VALUES (3, 'AM0003', '王五'), (4, 'AM0004', '赵六')",
    );

    const replace = normalizeAiSql(
      "INSERT OR REPLACE INTO 主角信息表 (row_id, 编号) VALUES (1, ' am0001 ');",
      mappings,
    );
    expect(replace.valid).toBe(true);
    expect(replace.statements[0]).toBe(
      "INSERT OR REPLACE INTO zhujuexinxibiao (row_id, code_index) VALUES (1, 'AM0001')",
    );

    const withFunction = normalizeAiSql(
      "INSERT INTO 主角信息表 (row_id, 编号, 备注) VALUES (5, 'am0005', COALESCE('x', 'y'));",
      mappings,
    );
    expect(withFunction.valid).toBe(true);
    expect(withFunction.statements[0]).toBe(
      "INSERT INTO zhujuexinxibiao (row_id, code_index, note) VALUES (5, 'AM0005', COALESCE('x', 'y'))",
    );
  });

  it('preserves quoted identifier styles and leaves string literals untouched', () => {
    const mappings = buildSheetMappings(createFixtureDatabase());
    const result = normalizeAiSql(
      'INSERT INTO "主角信息表" ("姓名", [年龄]) VALUES (\'姓名 主角信息表\', 1); UPDATE 主角信息表 SET 备注 = \'姓名 主角信息表\' WHERE row_id = 1;',
      mappings,
    );
    expect(result.valid).toBe(true);
    expect(result.statements[0]).toBe('INSERT INTO "zhujuexinxibiao" ("name", [age]) VALUES (\'姓名 主角信息表\', 1)');
    expect(result.statements[1]).toBe("UPDATE zhujuexinxibiao SET note = '姓名 主角信息表' WHERE row_id = 1");
  });

  it('resolves SELECT statements and fallback physical column names', () => {
    const mappings = buildSheetMappings(createFixtureDatabase());
    const select = normalizeAiSql("SELECT 姓名, 年龄 FROM 主角信息表 WHERE 姓名 = '张三' ORDER BY row_id;", mappings);
    expect(select.valid).toBe(true);
    expect(select.statements[0]).toBe("SELECT name, age FROM zhujuexinxibiao WHERE name = '张三' ORDER BY row_id");

    const fallback = normalizeAiSql("INSERT INTO 背包表 (row_id, 物品, 数量) VALUES (3, '药水', '1');", mappings);
    expect(fallback.valid).toBe(true);
    expect(fallback.statements[0]).toBe("INSERT INTO beibaobiao (row_id, wu_pin, shu_liang) VALUES (3, '药水', '1')");
  });

  it('enforces restricted DML validation and strict mode', () => {
    const mappings = buildSheetMappings(createFixtureDatabase());
    const drop = normalizeAiSql('DROP TABLE 主角信息表;', mappings);
    expect(drop.valid).toBe(false);
    expect(drop.errors.join(' ')).toMatch(/不允许|禁止/);
    expect(() => normalizeAiSql('DROP TABLE 主角信息表;', mappings, { strict: true })).toThrow();
    expect(normalizeAiSql('PRAGMA table_info("zhujuexinxibiao");', mappings).valid).toBe(false);
    expect(normalizeAiSql('CREATE TABLE x (row_id INTEGER PRIMARY KEY);', mappings).valid).toBe(false);

    const validationOff = normalizeAiSql('DROP TABLE 主角信息表;', mappings, { validateDml: false });
    expect(validationOff.valid).toBe(true);
  });

  it('rejects ambiguous table aliases and reports unterminated literals', () => {
    const first = buildSheetMapping(makeSheet({
      uid: 'u1',
      name: '重名表',
      content: [['row_id', '名称'], ['1', 'a']],
    }), { sheetKey: 'sheet_one', tableName: 'table_one' });
    const second = buildSheetMapping(makeSheet({
      uid: 'u2',
      name: '重名表',
      content: [['row_id', '名称'], ['1', 'b']],
    }), { sheetKey: 'sheet_two', tableName: 'table_two' });
    const ambiguous = normalizeAiSql('DELETE FROM 重名表 WHERE row_id = 1;', [first, second]);
    expect(ambiguous.valid).toBe(false);
    expect(ambiguous.errors.join(' ')).toMatch(/歧义/);

    const unterminated = normalizeAiSql("UPDATE 重名表 SET 名称 = '未闭合;", [first]);
    expect(unterminated.valid).toBe(false);
    expect(() => resolveMappedSqlIdentifiers("UPDATE t SET a = 'x", [first])).toThrow(/未闭合/);
  });

  it('extracts mutation target table names and maps them to sheet keys', () => {
    const mappings = buildSheetMappings(createFixtureDatabase());
    const statements = [
      'INSERT INTO 主角信息表 (row_id, 姓名) VALUES (3, \'王五\')',
      'UPDATE 主角表 SET 姓名 = \'赵六\' WHERE row_id = 1',
      'DELETE FROM 背包表 WHERE row_id = 2',
    ];
    expect(extractMutationTableNames(statements)).toEqual(['主角信息表', '主角表', '背包表']);
    expect(mapTableNamesToSheetKeys(['主角信息表', '主角表', '背包表', '未知表'], mappings))
      .toEqual(['sheet_protagonist', 'sheet_inventory']);
  });
});

// ── sync-bridge ───────────────────────────────────────────────────

describe('sync-bridge', () => {
  it('round-trips TableDatabase through SQLite preserving metadata, headers and values', async () => {
    const executor = await createExecutor();
    try {
      const db = createFixtureDatabase();
      const mappings = loadDatabaseIntoSqlite(executor, db);
      expect(mappings.map(mapping => mapping.tableName)).toEqual(['zhujuexinxibiao', 'beibaobiao', 'kongbiao']);
      expect(listUserTables(executor).sort()).toEqual(['beibaobiao', 'kongbiao', 'zhujuexinxibiao']);

      const sqliteTables = executor.query('SELECT name FROM sqlite_master WHERE type = \'table\' AND name NOT LIKE \'sqlite_%\' ORDER BY name');
      expect(sqliteTables.values.map(row => String(row[0]))).toEqual(['_acu_sheet_meta', 'beibaobiao', 'kongbiao', 'zhujuexinxibiao']);

      const metaRows = executor.query('SELECT sheet_key, physical_table_name FROM _acu_sheet_meta ORDER BY sheet_key');
      expect(metaRows.values).toEqual([
        ['sheet_empty', 'kongbiao'],
        ['sheet_inventory', 'beibaobiao'],
        ['sheet_protagonist', 'zhujuexinxibiao'],
      ]);

      const protagonistRows = executor.query('SELECT row_id, name, age, code_index, note FROM "zhujuexinxibiao" ORDER BY row_id');
      expect(protagonistRows.values).toEqual([
        [1, '张三', 18, 'AM0001', '初登场'],
        [2, '李四', 20, 'AM0002', null],
      ]);

      const inventoryRows = executor.query('SELECT row_id, wu_pin, shu_liang FROM "beibaobiao" ORDER BY row_id');
      expect(inventoryRows.values).toEqual([
        [1, '治疗药水', '3'],
        [2, '铁剑', '1'],
      ]);

      const exported = exportSqliteToDatabase(executor, db, mappings);
      expect(exported).toEqual(db);
      expect(exported).not.toBe(db);
      expect(exported.sheet_protagonist).not.toBe(db.sheet_protagonist);
      expect((exported.sheet_empty as TableSheet).content).toEqual([['row_id', '名称']]);
    } finally {
      executor.dispose();
    }
  });

  it('drops stale tables, reloads atomically and tolerates foreign_keys pragma', async () => {
    const executor = await createExecutor();
    try {
      executor.exec('PRAGMA foreign_keys = ON;');
      executor.exec('CREATE TABLE stale_table (x TEXT);');
      executor.exec("INSERT INTO stale_table VALUES ('old');");

      const db = createFixtureDatabase();
      const mappings = loadDatabaseIntoSqlite(executor, db);
      expect(mappings).toHaveLength(3);
      expect(listUserTables(executor)).not.toContain('stale_table');
      expect(() => executor.query('SELECT * FROM stale_table')).toThrow();
      expect(listUserTables(executor).sort()).toEqual(['beibaobiao', 'kongbiao', 'zhujuexinxibiao']);

      const updatedDb = createFixtureDatabase();
      const protagonist = updatedDb.sheet_protagonist as TableSheet;
      protagonist.content = [
        ['row_id', '编号', '姓名', '年龄', '备注'],
        ['1', 'AM0001', '张三', '18', '初登场'],
        ['2', 'AM0002', '李四', '21', '已更新'],
      ];
      const updatedMappings = loadDatabaseIntoSqlite(executor, updatedDb);
      const exported = exportSqliteToDatabase(executor, updatedDb, updatedMappings);
      expect((exported.sheet_protagonist as TableSheet).content).toEqual(protagonist.content);
      expect(listUserTables(executor).sort()).toEqual(['beibaobiao', 'kongbiao', 'zhujuexinxibiao']);
    } finally {
      executor.dispose();
    }
  });

  it('falls back at runtime only when the CREATE TABLE statement fails', async () => {
    const executor = await createExecutor();
    try {
      const db: TableDatabase = {
        mate: makeMate(),
        sheet_duplicate: makeSheet({
          uid: 'uid_duplicate',
          name: '重复列',
          sourceData: {
            ddl: 'CREATE TABLE 重复列 (\n  row_id INTEGER PRIMARY KEY, -- 行号\n  name TEXT, -- 姓名\n  name TEXT -- 别名\n);',
          },
          content: [
            ['row_id', '姓名', '别名'],
            ['1', '张三', '小张'],
          ],
        }),
      };
      const mappings = loadDatabaseIntoSqlite(executor, db);
      expect(mappings[0].ddlSource).toBe('fallback_invalid');
      expect(mappings[0].columns.map(column => column.sqlName)).toEqual(['row_id', 'xing_ming', 'bie_ming']);
      const exported = exportSqliteToDatabase(executor, db, mappings);
      expect(exported).toEqual(db);
    } finally {
      executor.dispose();
    }
  });

  it('never executes trailing statements smuggled in authored DDL', async () => {
    const executor = await createExecutor();
    try {
      const db: TableDatabase = {
        mate: makeMate(),
        sheet_evil: makeSheet({
          uid: 'uid_evil',
          name: '注入表',
          sourceData: {
            ddl: 'CREATE TABLE 注入表 (row_id INTEGER PRIMARY KEY, name TEXT); CREATE TABLE injected_table (x TEXT);',
          },
          content: [
            ['row_id', '名称'],
            ['1', '张三'],
          ],
        }),
      };
      const mappings = loadDatabaseIntoSqlite(executor, db);
      expect(mappings[0].ddlSource).toBe('fallback_invalid');
      const tables = executor.query("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
        .values.map(row => String(row[0]));
      expect(tables).not.toContain('injected_table');
      expect(tables).toContain(mappings[0].tableName);
      expect(exportSqliteToDatabase(executor, db, mappings)).toEqual(db);
    } finally {
      executor.dispose();
    }
  });

  it('never hides INSERT constraint failures behind the DDL fallback', async () => {
    const executor = await createExecutor();
    try {
      const db: TableDatabase = {
        mate: makeMate(),
        sheet_constrained: makeSheet({
          uid: 'uid_constrained',
          name: '受限表',
          sourceData: {
            ddl: 'CREATE TABLE 受限表 (\n  row_id INTEGER PRIMARY KEY, -- 行号\n  age INTEGER CHECK (age >= 0) -- 年龄\n);',
          },
          content: [
            ['row_id', '年龄'],
            ['1', '-5'],
          ],
        }),
      };
      expect(() => loadDatabaseIntoSqlite(executor, db)).toThrow();
      expect(listUserTables(executor)).toEqual([]);
    } finally {
      executor.dispose();
    }
  });

  it('applies normalized Chinese SQL mutations and reports affected sheets', async () => {
    const executor = await createExecutor();
    try {
      const db = createFixtureDatabase();
      const originalSnapshot = JSON.stringify(db);
      const sql = "```sql\nINSERT INTO 主角信息表 (row_id, 编号, 姓名, 年龄, 备注) VALUES (3, ' am0009 ', '王五', '30', '新角色');\nUPDATE 主角表 SET 姓名 = '赵六', 年龄 = 31 WHERE row_id = 1;\nDELETE FROM 背包表 WHERE row_id = 2;\n```";
      const result = applySqlMutations(executor, db, sql);
      expect(JSON.stringify(db)).toBe(originalSnapshot);
      expect(result.statements).toHaveLength(3);
      expect(result.affectedSheetKeys).toEqual(['sheet_protagonist', 'sheet_inventory']);

      const protagonistContent = (result.database.sheet_protagonist as TableSheet).content;
      expect(protagonistContent).toEqual([
        ['row_id', '编号', '姓名', '年龄', '备注'],
        ['1', 'AM0001', '赵六', '31', '初登场'],
        ['2', 'AM0002', '李四', '20', null],
        ['3', 'AM0009', '王五', '30', '新角色'],
      ]);
      const inventoryContent = (result.database.sheet_inventory as TableSheet).content;
      expect(inventoryContent).toEqual([
        ['row_id', '物品', '数量'],
        ['1', '治疗药水', '3'],
      ]);
      // Metadata survives the mutation export.
      expect(result.database.mate).toEqual(db.mate);
      expect((result.database.sheet_protagonist as TableSheet).sourceData).toEqual((db.sheet_protagonist as TableSheet).sourceData);

      const exportedAgain = exportSqliteToDatabase(executor, db, loadDatabaseIntoSqlite(executor, result.database));
      expect(exportedAgain).toEqual(result.database);
    } finally {
      executor.dispose();
    }
  });

  it('accepts statement arrays without trailing semicolons and reuses loaded mappings', async () => {
    const executor = await createExecutor();
    try {
      const db = createFixtureDatabase();
      const mappings = loadDatabaseIntoSqlite(executor, db);
      const result = applySqlMutations(
        executor,
        db,
        [
          'INSERT INTO 背包表 (row_id, 物品, 数量) VALUES (3, \'魔法卷轴\', \'2\')',
          'UPDATE 主角信息表 SET 备注 = \'更新\' WHERE row_id = 2',
        ],
        { mappings },
      );
      expect(result.affectedSheetKeys).toEqual(['sheet_inventory', 'sheet_protagonist']);
      expect((result.database.sheet_inventory as TableSheet).content).toEqual([
        ['row_id', '物品', '数量'],
        ['1', '治疗药水', '3'],
        ['2', '铁剑', '1'],
        ['3', '魔法卷轴', '2'],
      ]);
      expect((result.database.sheet_protagonist as TableSheet).content[2]).toEqual(['2', 'AM0002', '李四', '20', '更新']);
    } finally {
      executor.dispose();
    }
  });

  it('rolls back the whole mutation batch when any SQL statement fails', async () => {
    const executor = await createExecutor();
    try {
      const db = createFixtureDatabase();
      const mappings = loadDatabaseIntoSqlite(executor, db);
      const invalidBatch = [
        "INSERT INTO 主角信息表 (row_id, 姓名) VALUES (3, '新人')",
        "INSERT INTO 主角信息表 (row_id, 姓名) VALUES (3, '重复主键')",
      ];
      expect(() => applySqlMutations(executor, db, invalidBatch, { mappings })).toThrow();
      const after = exportSqliteToDatabase(executor, db, mappings);
      expect(after).toEqual(db);
      const rows = executor.query('SELECT count(*) FROM "zhujuexinxibiao"');
      expect(rows.values[0][0]).toBe(2);
    } finally {
      executor.dispose();
    }
  });

  it('rejects destructive SQL before execution and leaves data unchanged', async () => {
    const executor = await createExecutor();
    try {
      const db = createFixtureDatabase();
      const mappings = loadDatabaseIntoSqlite(executor, db);
      expect(() => applySqlMutations(executor, db, 'DROP TABLE 主角信息表;', { mappings })).toThrow(/不允许|禁止/);
      const after = exportSqliteToDatabase(executor, db, mappings);
      expect(after).toEqual(db);
      expect(() => applySqlMutations(executor, db, 'DELETE FROM 不存在的表 WHERE row_id = 1;', { mappings })).toThrow();
      expect(exportSqliteToDatabase(executor, db, mappings)).toEqual(db);
    } finally {
      executor.dispose();
    }
  });

  it('returns an unchanged clone for empty SQL and works through SqliteSyncBridge', async () => {
    const executor = await createExecutor();
    try {
      const db = createFixtureDatabase();
      const empty = applySqlMutations(executor, db, '   ');
      expect(empty.statements).toEqual([]);
      expect(empty.affectedSheetKeys).toEqual([]);
      expect(empty.database).toEqual(db);
      expect(empty.database).not.toBe(db);

      const bridge = new SqliteSyncBridge(executor);
      const mappings = bridge.loadDatabaseIntoSqlite(db);
      const result = bridge.applySqlMutations(
        db,
        `UPDATE 主角信息表 SET 姓名 = ${sqlLiteral('陈七')} WHERE row_id = 2;`,
        { mappings },
      );
      expect(result.affectedSheetKeys).toEqual(['sheet_protagonist']);
      expect(bridge.exportSqliteToDatabase(db, mappings).sheet_protagonist).toEqual(result.database.sheet_protagonist);
    } finally {
      executor.dispose();
    }
  });
});
