import { describe, expect, it } from 'vitest';
import {
  buildColumnNameMap,
  downgradeRowIdPrimaryKeyForLegacyReplay,
  generateFallbackDDL,
  matchesDDLColumnHeader,
  parseDDLChineseName,
  parseDDLColumnComments,
  parseDDLColumnInfos,
  parseDDLColumnNames,
  parseDDLTableConstraints,
  parseDDLTableName,
  parseDDLTableSuffix,
  rebindCreateTableName,
} from '../../src/core/sql-ddl';

const COMPLEX_DDL = `-- leading comment
CREATE TABLE IF NOT EXISTS "my_chars" ( -- 角色表
  /* block comment */ row_id INTEGER PRIMARY KEY, -- 行号
  name TEXT NOT NULL DEFAULT 'a, (b) -- c', -- 姓名
  hp INTEGER DEFAULT (max(0, 100)) CHECK (hp >= 0 AND hp <= 999), -- 生命值
  [guild rank] TEXT DEFAULT 'none' NOT NULL, -- 工会等级
  \`note\` TEXT, -- 备注
  UNIQUE (name, [guild rank]),
  CONSTRAINT chk_hp CHECK (hp != -1)
) STRICT;`;

describe('sql-ddl', () => {
  it('parses table name, chinese name, column names, comments, constraints, and suffix', () => {
    const simpleHeader = COMPLEX_DDL.split('\n').slice(1).join('\n');
    expect(parseDDLTableName(COMPLEX_DDL)).toBe('"my_chars"');
    expect(parseDDLChineseName(simpleHeader)).toBe('角色表');
    expect(parseDDLColumnNames(COMPLEX_DDL)).toEqual([
      'row_id',
      'name',
      'hp',
      '[guild rank]',
      '`note`',
    ]);

    const comments = parseDDLColumnComments(COMPLEX_DDL);
    expect(comments.get('row_id')).toBe('行号');
    expect(comments.get('name')).toBe('姓名');
    expect(comments.get('hp')).toBe('生命值');
    expect(comments.get('[guild rank]')).toBe('工会等级');
    expect(comments.get('`note`')).toBe('备注');

    expect(parseDDLTableConstraints(COMPLEX_DDL)).toHaveLength(2);
    expect(parseDDLTableSuffix(COMPLEX_DDL)).toBe('STRICT');
  });

  it('parses column metadata including nested defaults and NOT NULL / PK flags', () => {
    const infos = parseDDLColumnInfos(COMPLEX_DDL);
    expect(infos).toHaveLength(5);
    expect(infos[0]).toMatchObject({ sqlName: 'row_id', declaredType: 'INTEGER', isPrimaryKey: true });
    expect(infos[1]).toMatchObject({
      sqlName: 'name',
      declaredType: 'TEXT',
      isNotNull: true,
      hasDefault: true,
      defaultExpression: "'a, (b) -- c'",
    });
    expect(infos[2]).toMatchObject({
      sqlName: 'hp',
      declaredType: 'INTEGER',
      hasDefault: true,
      defaultExpression: '(max(0, 100))',
    });
    expect(infos[3]).toMatchObject({
      sqlName: '[guild rank]',
      declaredType: 'TEXT',
      isNotNull: true,
      defaultExpression: "'none'",
    });
  });

  it('rebinds only the CREATE TABLE identifier', () => {
    const rebound = rebindCreateTableName(COMPLEX_DDL, 'juesebiao');
    expect(parseDDLTableName(rebound)).toBe('juesebiao');
    expect(rebound).toContain("DEFAULT 'a, (b) -- c'");
    expect(rebound).toContain('-- 角色表');
    expect(() => rebindCreateTableName(COMPLEX_DDL, 'bad name!')).toThrow();
  });

  it('builds column name map from comments and optional headers fallback', () => {
    const ddl = `CREATE TABLE items (
      row_id INTEGER PRIMARY KEY,
      title TEXT, -- 标题
      price INTEGER
    );`;
    const map1 = buildColumnNameMap(ddl);
    expect(map1.sqlToChinese.get('title')).toBe('标题');
    expect(map1.chineseToSql.get('标题')).toBe('title');
    expect(map1.sqlToChinese.has('price')).toBe(false);

    const map2 = buildColumnNameMap(ddl, [null, '忽略', '价格']);
    expect(map2.sqlToChinese.get('title')).toBe('标题');
    expect(map2.sqlToChinese.get('price')).toBe('价格');
    expect(map2.chineseToSql.get('价格')).toBe('price');
    expect(matchesDDLColumnHeader('row_id', null, '行号')).toBe(true);
  });

  it('generates fallback DDL with optional chinese table name and rejects invalid headers', () => {
    const ddl = generateFallbackDDL('characters', [null, '姓名', '等级'], '角色表');
    expect(parseDDLTableName(ddl)).toBe('characters');
    expect(parseDDLChineseName(ddl)).toBe('角色表');
    expect(parseDDLColumnNames(ddl)).toEqual(['row_id', 'xing_ming', 'deng_ji']);
    expect(parseDDLColumnComments(ddl).get('xing_ming')).toBe('姓名');

    expect(() => generateFallbackDDL('bad', ['name', 'hp'])).toThrow();
    expect(() => generateFallbackDDL('bad', ['row_id', ''])).toThrow();
    expect(() => generateFallbackDDL('bad', ['row_id', 'a', 'a'])).toThrow();
  });

  it('downgrades row_id INTEGER PRIMARY KEY AUTOINCREMENT for legacy replay', () => {
    const ddl = `CREATE TABLE t (
      /* lead */ row_id INTEGER PRIMARY KEY AUTOINCREMENT, -- 行号
      name TEXT
    );`;
    const downgraded = downgradeRowIdPrimaryKeyForLegacyReplay(ddl);
    const cols = parseDDLColumnInfos(downgraded);
    expect(cols[0]!.sqlName).toBe('row_id');
    expect(cols[0]!.declaredType).toBe('INTEGER');
    expect(cols[0]!.isPrimaryKey).toBe(false);
    expect(downgraded).not.toMatch(/AUTOINCREMENT/i);

    const withoutRowId = 'CREATE TABLE t (row_id INTEGER PRIMARY KEY, x TEXT) WITHOUT ROWID;';
    expect(() => downgradeRowIdPrimaryKeyForLegacyReplay(withoutRowId)).toThrow(/WITHOUT ROWID/);
  });
});
