import { describe, expect, it, vi } from 'vitest';
import type { ISqliteEngine, QueryResult, SqlCellValue, SqliteQueryOptions } from '../../src/core/contracts';
import { createEmptySheet, type TableCatalog, type TableSheet } from '../../src/core/table-model';
import {
  NameMapper,
  TemplateEvalContext,
  evaluateArithmeticExpression,
  evaluateDbSqlVariables,
  evaluateIfBlocks,
  evaluateNumericTags,
  evaluateSeedExpression,
} from '../../src/core/template-vars';

function buildTestCatalog(): TableCatalog {
  const sheet = createEmptySheet({
    uid: 'sheet_characters',
    name: '角色表',
    headers: ['row_id', '姓名', '阵营', '生命值'],
    orderNo: 1,
    ddl: `CREATE TABLE juesebiao ( -- 角色表
      row_id INTEGER PRIMARY KEY, -- 行号
      xing_ming TEXT, -- 姓名
      zhen_ying TEXT, -- 阵营
      sheng_ming_zhi INTEGER -- 生命值
    );`,
  });
  sheet.content.push([1, '爱丽丝', '友方', 120]);
  sheet.content.push([2, '鲍勃', '敌方', 80]);

  return {
    mate: {
      type: 'chatSheets',
      version: 1,
      updateConfigUiSentinel: -1,
      globalInjectionConfig: {
        readableEntryPlacement: { position: 'at_depth_as_system', depth: 2, order: 100 },
        wrapperPlacement: { position: 'at_depth_as_system', depth: 2, order: 99 },
      },
    },
    sheet_characters: sheet as TableSheet,
  };
}

function createMockEngine(handler: (sql: string, params?: readonly SqlCellValue[], options?: SqliteQueryOptions) => QueryResult): ISqliteEngine {
  return {
    isOpen: true,
    init: async () => {},
    open: async () => {},
    exportBytes: () => new Uint8Array(),
    query: vi.fn(handler),
    run: () => ({ changes: 0 }),
    runBatch: () => ({ totalChanges: 0, statementsExecuted: 0 }),
    transaction: fn => fn(),
    getTableNames: () => ['juesebiao'],
    getTableColumns: () => [],
    tableExists: () => true,
    close: () => {},
    dispose: () => {},
  };
}

describe('NameMapper', () => {
  it('maps display/Chinese names from catalog and translates SQL without touching strings/comments', () => {
    const mapper = NameMapper.fromCatalog(buildTestCatalog());
    expect(mapper.tableCount).toBe(1);
    expect(mapper.resolveTableName('角色表')).toBe('juesebiao');
    expect(mapper.resolveColumnName('角色表', '姓名')).toBe('xing_ming');
    expect(mapper.hasColumnName('juesebiao', '生命值')).toBe(true);
    expect(mapper.getChineseTableName('juesebiao')).toBe('角色表');
    expect(mapper.getChineseColumnName('juesebiao', 'xing_ming')).toBe('姓名');

    const sql = "SELECT 姓名, 生命值 FROM 角色表 WHERE 姓名 = '角色表姓名' -- 角色表注释\n";
    expect(mapper.translateSql(sql)).toBe(
      "SELECT xing_ming, sheng_ming_zhi FROM juesebiao WHERE xing_ming = '角色表姓名' -- 角色表注释\n",
    );
  });
});

describe('evaluateNumericTags & arithmetic parser', () => {
  it('evaluates arithmetic safely without eval', () => {
    expect(evaluateArithmeticExpression('2 + 3 * (4 - 1)')).toEqual({ ok: true, value: 11 });
    expect(evaluateArithmeticExpression('-5 + 10 % 4')).toEqual({ ok: true, value: -3 });
    expect(evaluateArithmeticExpression('10 / 0').ok).toBe(false);
    expect(evaluateArithmeticExpression('constructor').ok).toBe(false);
  });

  it('evaluates <random>, <calc>, <max>, <min> in isolated TemplateEvalContext', () => {
    const ctx1 = new TemplateEvalContext();
    const ctx2 = new TemplateEvalContext();
    const catalog = buildTestCatalog();

    // Deterministic RNG sequence
    const seq = [0.5, 0.9];
    let i = 0;
    const rng = () => seq[i++] ?? 0;

    const input =
      '<random min="1" max="10" />|' +
      '<random id="d" min="1" max="10" />' +
      '<calc id="total" expr="$random:d + cell:角色表/爱丽丝/生命值" />' +
      '<max id="hi" values="$random:d, 5, $calc:total" />' +
      '<min id="lo" values="$random:d, 5, $calc:total" />' +
      'd=$random:d,t=$calc:total,hi=$max:hi,lo=$lo,$min:lo';

    const out = evaluateNumericTags(input, ctx1, rng, { catalog });
    expect(out).toBe('6|d=10,t=130,hi=130,lo=$lo,5');
    // Isolation check: ctx2 remains empty
    expect(ctx2.random.size).toBe(0);
    expect(ctx2.calc.size).toBe(0);
  });
});

describe('evaluateSeedExpression & evaluateIfBlocks', () => {
  it('handles keyword OR/AND/NOT and nested grouping', () => {
    expect(evaluateSeedExpression('(战斗&主角),感情', '今天主角进入战斗')).toBe(true);
    expect(evaluateSeedExpression('战斗&!逃跑', '战斗然后逃跑')).toBe(false);
    expect(evaluateSeedExpression('战斗,感情', '只有和平')).toBe(false);
  });

  it('evaluates recursive [if ...][else][/if] and legacy <if ...><else></if>', () => {
    const ctx = new TemplateEvalContext();
    ctx.dbSql.set('score', '10');
    const catalog = buildTestCatalog();

    const bracket =
      '[if keyword:战斗]FIGHT:[if regex:/boss/i]BOSS[else]MOB[/if][else]PEACE[/if]';
    expect(evaluateIfBlocks(bracket, { seedContent: '进入战斗面对Boss', ctx })).toBe('FIGHT:BOSS');
    expect(evaluateIfBlocks(bracket, { seedContent: '逛街', ctx })).toBe('PEACE');

    const angle =
      '<if cell="角色表/爱丽丝/生命值 > 100">HIGH<else>LOW</if>|<if cond="$v:score >= 10">OK<else>NO</if>';
    expect(evaluateIfBlocks(angle, { catalog, ctx })).toBe('HIGH|OK');
  });
});

describe('evaluateDbSqlVariables', () => {
  it('runs read-only ORM and SQL queries through injected engine and rejects mutations', () => {
    const mapper = NameMapper.fromCatalog(buildTestCatalog());
    const ctx = new TemplateEvalContext();
    const engine = createMockEngine((sql, params, options) => {
      expect(options?.readOnly).toBe(true);
      if (sql.includes('COUNT(*)')) {
        expect(params).toEqual(['敌方']);
        return { columns: ['cnt'], values: [[3]] };
      }
      return { columns: ['xing_ming'], values: [['爱丽丝']] };
    });

    const text =
      '{[db.角色表.where("阵营", "敌方").count() as enemies]}' +
      '{[sql "SELECT 姓名 FROM 角色表 WHERE row_id = 1"]}|' +
      'enemies=$v:enemies|' +
      '{[sql "DELETE FROM 角色表"]}';

    const out = evaluateDbSqlVariables(text, { engine, nameMapper: mapper, ctx });
    expect(out).toBe('爱丽丝|enemies=3|{[sql "DELETE FROM 角色表"]}');
    expect(ctx.dbSql.get('enemies')).toBe(3);
    // DELETE must never reach the engine
    expect(engine.query).toHaveBeenCalledTimes(2);
  });

  it('supports db and sql conditions inside [if ...]', () => {
    const mapper = NameMapper.fromCatalog(buildTestCatalog());
    const ctx = new TemplateEvalContext();
    const engine = createMockEngine(() => ({ columns: ['cnt'], values: [[2]] }));

    const tpl =
      '[if db:db.角色表.count() > 1]MANY[else]FEW[/if]|' +
      '[if sql:SELECT COUNT(*) FROM 角色表]HAS[else]EMPTY[/if]';
    expect(evaluateIfBlocks(tpl, { engine, nameMapper: mapper, ctx })).toBe('MANY|HAS');
  });
});
