import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ISqliteEngine, QueryResult, SqlCellValue, SqliteQueryOptions } from '../../../src/core/contracts';
import { SqliteEngine } from '../../../src/infra/sqlite/sqlite-engine';
import { createEmptySheet, type TableCatalog, type TableSheet } from '../../../src/core/table-model';
import {
  NameMapper,
  TemplateEvalContext,
  evaluateCellExpression,
  evaluateCondExpression,
  evaluateDbSqlVariables,
  evaluateIfBlocks,
  evaluateNumericTags,
} from '../../../src/core/template-vars';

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

function buildAnyCellCatalog(): TableCatalog {
  const sheet = createEmptySheet({
    uid: 'sheet_bag',
    name: '背包表',
    headers: ['row_id', '品质', '物品名', '数量'],
    orderNo: 2,
    ddl: `CREATE TABLE beibiao (
      row_id INTEGER PRIMARY KEY,
      pin_zhi TEXT,
      wu_pin_ming TEXT,
      shu_liang INTEGER
    );`,
  });
  sheet.content.push([1, '普通', '铁剑', 3]);
  sheet.content.push([2, '稀有', '盾牌', 1]);
  return {
    ...buildTestCatalog(),
    sheet_bag: sheet as TableSheet,
  };
}

interface CapturedCall {
  readonly sql: string;
  readonly params?: readonly SqlCellValue[];
}

function createMockEngine(handler: (sql: string, params?: readonly SqlCellValue[]) => QueryResult): {
  engine: ISqliteEngine;
  calls: CapturedCall[];
} {
  const calls: CapturedCall[] = [];
  const engine: ISqliteEngine = {
    isOpen: true,
    init: async () => {},
    open: async () => {},
    exportBytes: () => new Uint8Array(),
    query: vi.fn((sql: string, params?: readonly SqlCellValue[], _options?: SqliteQueryOptions) => {
      calls.push({ sql, params });
      return handler(sql, params);
    }),
    run: () => ({ changes: 0 }),
    runBatch: () => ({ totalChanges: 0, statementsExecuted: 0 }),
    transaction: fn => fn(),
    getTableNames: () => ['juesebiao'],
    getTableColumns: () => [],
    tableExists: () => true,
    close: () => {},
    dispose: () => {},
  };
  return { engine, calls };
}

function defaultHandler(sql: string): QueryResult {
  if (sql.includes('COUNT(*)')) return { columns: ['cnt'], values: [[3]] };
  if (sql.includes('SELECT 3')) return { columns: ['v'], values: [[13]] };
  if (sql.includes('AS display')) return { columns: ['display'], values: [['爱丽丝']] };
  return { columns: ['val'], values: [[42]] };
}

describe('evaluateCondExpression — legacy cond engine', () => {
  const catalog = buildTestCatalog();

  it('evaluates seed:/keyword: prefixes against seed and plot content', () => {
    const ctx = new TemplateEvalContext();
    expect(evaluateCondExpression('seed:战斗', { seedContent: '进入战斗', ctx })).toBe(true);
    expect(evaluateCondExpression('seed:战斗', { seedContent: '逛街', ctx })).toBe(false);
    expect(evaluateCondExpression('keyword:战斗', { seedContent: '', plotContent: '剧情战斗推进', ctx })).toBe(true);
    expect(evaluateCondExpression('seed:战斗', { ctx })).toBe(false);
  });

  it('supports negation, parentheses, &/&& and ,/|| with legacy precedence', () => {
    const options = { seedContent: '战斗主角', ctx: new TemplateEvalContext() };
    expect(evaluateCondExpression('!seed:逃跑', options)).toBe(true);
    expect(evaluateCondExpression('!(seed:战斗 & seed:主角)', options)).toBe(false);
    expect(evaluateCondExpression('(seed:感情, seed:战斗) & seed:主角', options)).toBe(true);
    expect(evaluateCondExpression('(seed:感情, seed:战斗) & seed:逃跑', options)).toBe(false);
    expect(evaluateCondExpression('seed:战斗 && seed:主角', options)).toBe(true);
    expect(evaluateCondExpression('seed:逃跑 || seed:主角', options)).toBe(true);
    // `,` binds looser than `&`: 战斗 OR (主角 AND 逃跑)
    expect(evaluateCondExpression('seed:战斗, seed:主角 & seed:逃跑', options)).toBe(true);
    expect(evaluateCondExpression('((seed:战斗))', options)).toBe(true);
    expect(evaluateCondExpression('!calc:missing > 0', options)).toBe(true);
  });

  it('evaluates cell: with any-cell row matching, swap fallback, fuzzy 2-part and full-width ops', () => {
    const ctx = new TemplateEvalContext();
    expect(evaluateCondExpression('cell:角色表/爱丽丝/生命值 > 100', { catalog, ctx })).toBe(true);
    expect(evaluateCondExpression('cell:角色表/爱丽丝/生命值 < 100', { catalog, ctx })).toBe(false);
    // row/col written swapped still resolves via legacy fallback
    expect(evaluateCondExpression('cell:角色表/生命值/爱丽丝 > 100', { catalog, ctx })).toBe(true);
    // full-width operators
    expect(evaluateCondExpression('cell:角色表/爱丽丝/生命值 \uFF1E 100', { catalog, ctx })).toBe(true);
    expect(evaluateCondExpression('cell:角色表/爱丽丝/生命值 \uFF1D 120', { catalog, ctx })).toBe(true);
    // 2-part fuzzy: by column header and by row label
    expect(evaluateCondExpression('cell:角色表/生命值 > 100', { catalog, ctx })).toBe(true);
    expect(evaluateCondExpression('cell:角色表/鲍勃 == 80', { catalog, ctx })).toBe(true);
    expect(evaluateCondExpression('cell:角色表/鲍勃 == 999', { catalog, ctx })).toBe(false);
    // missing table: != is true, other operators false
    expect(evaluateCondExpression('cell:不存在表/行/列 != 0', { catalog, ctx })).toBe(true);
    expect(evaluateCondExpression('cell:不存在表/行/列 > 0', { catalog, ctx })).toBe(false);
    // row identifier living in the 3rd column (any-cell matching)
    expect(evaluateCondExpression('cell:背包表/铁剑/数量 == 3', { catalog: buildAnyCellCatalog(), ctx })).toBe(true);
    expect(evaluateCondExpression('cell:背包表/盾牌/品质 == 稀有', { catalog: buildAnyCellCatalog(), ctx })).toBe(true);
  });

  it('evaluates legacy 2-part cell paths on tables without row_id', () => {
    const legacySheet = createEmptySheet({
      uid: 'sheet_legacy',
      name: '旧表',
      headers: ['属性', '数值'],
      orderNo: 3,
      ddl: '',
    });
    legacySheet.content.push(['生命值', '80']);
    const legacyCatalog: TableCatalog = {
      ...buildTestCatalog(),
      sheet_legacy: legacySheet as TableSheet,
    };
    expect(evaluateCellExpression('旧表/生命值 > 50', legacyCatalog)).toBe(true);
    expect(evaluateCellExpression('旧表/生命值', legacyCatalog)).toBe(false);
  });

  it('evaluates random: inline ranges and variables, calc:/max:/min: variables', () => {
    const ctx = new TemplateEvalContext();
    ctx.random.set('dice', 4);
    ctx.calc.set('total', 15);
    ctx.max.set('hi', 100);
    ctx.min.set('lo', 10);
    expect(evaluateCondExpression('random:1-100 <= 30', { ctx, rng: () => 0.29 })).toBe(true);
    expect(evaluateCondExpression('random:1-100 <= 30', { ctx, rng: () => 0.5 })).toBe(false);
    expect(evaluateCondExpression('random:-5-5 < 0', { ctx, rng: () => 0 })).toBe(true);
    expect(evaluateCondExpression('random:dice > 3', { ctx })).toBe(true);
    expect(evaluateCondExpression('random:missing > 3', { ctx })).toBe(false);
    expect(evaluateCondExpression('calc:total > 10', { ctx })).toBe(true);
    expect(evaluateCondExpression('!calc:total > 10', { ctx })).toBe(false);
    expect(evaluateCondExpression('max:hi >= 100', { ctx })).toBe(true);
    expect(evaluateCondExpression('min:lo < 50', { ctx })).toBe(true);
    expect(evaluateCondExpression('max:missing > 0', { ctx })).toBe(false);
    expect(evaluateCondExpression('min:missing > 0', { ctx })).toBe(false);
  });

  it('evaluates v:/var: variables, bare numeric/string comparisons and $v: substitution', () => {
    const ctx = new TemplateEvalContext();
    ctx.dbSql.set('score', 10);
    ctx.dbSql.set('name', '爱丽丝');
    expect(evaluateCondExpression('v:score >= 10', { ctx })).toBe(true);
    expect(evaluateCondExpression('var:score < 5', { ctx })).toBe(false);
    expect(evaluateCondExpression('v:name == 爱丽丝', { ctx })).toBe(true);
    expect(evaluateCondExpression('v:score', { ctx })).toBe(true);
    expect(evaluateCondExpression('v:missing != 0', { ctx })).toBe(false);
    expect(evaluateCondExpression('$v:score >= 10', { ctx })).toBe(true);
    expect(evaluateCondExpression('10 >= 5', { ctx })).toBe(true);
    expect(evaluateCondExpression("'abc' == 'abc'", { ctx })).toBe(true);
    expect(evaluateCondExpression("'abc' == 'xyz'", { ctx })).toBe(false);
    // vars alias carries the same context
    expect(evaluateCondExpression('v:score >= 10', { vars: ctx })).toBe(true);
  });

  it('evaluates exists:/empty: and regex: sub-conditions', () => {
    const ctx = new TemplateEvalContext();
    ctx.dbSql.set('score', 10);
    ctx.dbSql.set('blank', '');
    const options = { catalog, ctx, seedContent: 'Boss 战出现' };
    expect(evaluateCondExpression('exists:cell:角色表/爱丽丝/生命值', options)).toBe(true);
    expect(evaluateCondExpression('exists:cell:角色表/爱丽丝/不存在列', options)).toBe(false);
    expect(evaluateCondExpression('empty:cell:角色表/爱丽丝/不存在列', options)).toBe(true);
    expect(evaluateCondExpression('exists:v:score', options)).toBe(true);
    expect(evaluateCondExpression('empty:v:blank', options)).toBe(true);
    expect(evaluateCondExpression('exists:战斗', { ...options, seedContent: '进入战斗' })).toBe(true);
    expect(evaluateCondExpression('regex:/boss/i', options)).toBe(true);
    expect(evaluateCondExpression('regex:战', options)).toBe(true);
    expect(evaluateCondExpression('regex:/dragon/i', options)).toBe(false);
  });

  it('evaluates db:/sql: sub-conditions through the injected engine', () => {
    const mapper = NameMapper.fromCatalog(catalog);
    const ctx = new TemplateEvalContext();
    const { engine } = createMockEngine(sql => {
      if (sql.includes('COUNT(*)')) return { columns: ['cnt'], values: [[2]] };
      return { columns: ['val'], values: [[1]] };
    });
    const options = { catalog, ctx, engine, nameMapper: mapper, seedContent: '战斗' };
    expect(evaluateCondExpression('db:db.角色表.count() > 1', options)).toBe(true);
    expect(evaluateCondExpression('db:角色表.count() > 5', options)).toBe(false);
    expect(evaluateCondExpression('db:db.角色表.where("阵营", "敌方").count() >= 2 & seed:战斗', options)).toBe(true);
    expect(evaluateCondExpression('sql:SELECT COUNT(*) FROM 角色表', options)).toBe(true);
    expect(evaluateCondExpression('sql:SELECT COUNT(*) FROM 角色表 > 1, seed:逃跑', options)).toBe(true);
  });

  it('accepts tableData alias for cell conditions', () => {
    const ctx = new TemplateEvalContext();
    expect(evaluateCondExpression('cell:角色表/爱丽丝/生命值 > 100', { tableData: catalog, ctx })).toBe(true);
  });
});

describe('evaluateIfBlocks — seed/keyword/regex/cond context plumbing', () => {
  const catalog = buildTestCatalog();

  it('matches <if seed> against plotContent and the allText alias', () => {
    expect(evaluateIfBlocks('<if seed="战斗">FIGHT<else>PEACE</if>', { plotContent: '剧情推进战斗' })).toBe('FIGHT');
    expect(evaluateIfBlocks('<if seed="战斗">FIGHT<else>PEACE</if>', { allText: '进入战斗' })).toBe('FIGHT');
    expect(evaluateIfBlocks('<if keyword="战斗&主角">BOTH<else>NO</if>', { seedContent: '主角进入战斗' })).toBe('BOTH');
    expect(evaluateIfBlocks('<if regex="boss">BOSS<else>MOB</if>', { seedContent: 'a Boss appears' })).toBe('BOSS');
    expect(evaluateIfBlocks('<if regex="/boss/i">BOSS<else>MOB</if>', { seedContent: 'a Boss appears' })).toBe('BOSS');
  });

  it('routes bracket [if ...] prefixes incl. cond:, v:, random: and leading !', () => {
    const ctx = new TemplateEvalContext();
    ctx.dbSql.set('score', 10);
    ctx.random.set('dice', 4);
    expect(evaluateIfBlocks('[if cond:seed:战斗 & v:score > 5]YES[else]NO[/if]', { seedContent: '战斗', ctx })).toBe('YES');
    expect(evaluateIfBlocks('[if v:score >= 10]YES[else]NO[/if]', { ctx })).toBe('YES');
    expect(evaluateIfBlocks('[if random:dice > 3]LUCKY[else]NO[/if]', { ctx })).toBe('LUCKY');
    expect(evaluateIfBlocks('[if !seed:逃跑]SAFE[else]DANGER[/if]', { seedContent: '战斗', ctx })).toBe('SAFE');
    expect(evaluateIfBlocks('[if calc:missing > 0]YES[else]NO[/if]', { ctx })).toBe('NO');
  });

  it('keeps <if cond> numeric comparisons and tableData/vars aliases working', () => {
    const ctx = new TemplateEvalContext();
    ctx.dbSql.set('score', 10);
    expect(evaluateIfBlocks('<if cond="$v:score >= 10">OK<else>NO</if>', { ctx })).toBe('OK');
    expect(evaluateIfBlocks('<if cond="v:score >= 10">OK<else>NO</if>', { vars: ctx })).toBe('OK');
    expect(
      evaluateIfBlocks('<if cell="角色表/爱丽丝/生命值 \uFF1E 100">HIGH<else>LOW</if>', { tableData: catalog }),
    ).toBe('HIGH');
    expect(evaluateIfBlocks('<if exists="cell:角色表/爱丽丝/生命值">YES<else>NO</if>', { catalog })).toBe('YES');
  });

  it('resolves $v: aliases from an earlier message via the numeric-tags pass', () => {
    const ctx = new TemplateEvalContext();
    ctx.dbSql.set('hp', 42);
    expect(evaluateNumericTags('剩余生命: $v:hp, 未知: $v:missing', ctx)).toBe('剩余生命: 42, 未知: $v:missing');
  });

  it('honors maxNestingDepth for nested if blocks', () => {
    const tpl = '[if seed:A][if seed:A]X[/if][/if]';
    expect(evaluateIfBlocks(tpl, { seedContent: 'A' })).toBe('X');
    expect(evaluateIfBlocks(tpl, { seedContent: 'A', maxNestingDepth: 0 })).toBe('[if seed:A]X[/if]');
    expect(evaluateIfBlocks(tpl, { seedContent: 'A', maxNestingDepth: -1 })).toBe('X');
  });
});

describe('evaluateDbSqlVariables — extended ORM / static db calls', () => {
  const catalog = buildTestCatalog();
  const mapper = NameMapper.fromCatalog(catalog);

  function runDb(text: string, preset?: (ctx: TemplateEvalContext) => void, rng?: () => number) {
    const ctx = new TemplateEvalContext();
    preset?.(ctx);
    const { engine, calls } = createMockEngine(defaultHandler);
    const out = evaluateDbSqlVariables(text, { engine, nameMapper: mapper, ctx, rng });
    return { out, calls, ctx };
  }

  it('builds orWhere groups as OR-ed parenthesized AND groups in param order', () => {
    const { out, calls } = runDb('{[db.角色表.where("阵营", "友方").orWhere("阵营", "敌方").count()]}');
    expect(out).toBe('3');
    expect(calls).toHaveLength(1);
    expect(calls[0]!.sql).toContain('OR');
    expect(calls[0]!.sql).toContain('(zhen_ying = ?)');
    expect(calls[0]!.params).toEqual(['友方', '敌方']);
  });

  it('supports whereIn / whereNotIn / whereBetween including array literals', () => {
    const inRun = runDb('{[db.角色表.whereIn("姓名", ["爱丽丝", "鲍勃"]).count()]}');
    expect(inRun.calls[0]!.sql).toContain('IN (');
    expect(inRun.calls[0]!.params).toEqual(['爱丽丝', '鲍勃']);

    const notInRun = runDb('{[db.角色表.whereNotIn("姓名", ["爱丽丝"]).count()]}');
    expect(notInRun.calls[0]!.sql).toContain('NOT IN (');
    expect(notInRun.calls[0]!.params).toEqual(['爱丽丝']);

    const emptyNotIn = runDb('{[db.角色表.whereNotIn("姓名", []).count()]}');
    expect(emptyNotIn.calls[0]!.sql).not.toContain('NOT IN');

    const between = runDb('{[db.角色表.whereBetween("生命值", 100, 10).count()]}');
    expect(between.calls[0]!.sql).toContain('BETWEEN ? AND ?');
    expect(between.calls[0]!.params).toEqual([10, 100]);
  });

  it('supports extended 3-arg where operators NOT LIKE / IN / IS NOT', () => {
    const like = runDb('{[db.角色表.where("姓名", "NOT LIKE", "%爱%").count()]}');
    expect(like.calls[0]!.sql).toContain('NOT LIKE ?');
    expect(like.calls[0]!.params).toEqual(['%爱%']);

    const inOp = runDb('{[db.角色表.where("姓名", "IN", ["爱丽丝"]).count()]}');
    expect(inOp.calls[0]!.sql).toContain('IN (?)');
    expect(inOp.calls[0]!.params).toEqual(['爱丽丝']);

    const isNot = runDb('{[db.角色表.where("姓名", "IS NOT", null).count()]}');
    expect(isNot.calls[0]!.sql).toContain('IS NOT NULL');
    expect(isNot.calls[0]!.params).toEqual([]);
  });

  it('supports distinct / groupBy / having and rejects semicolon having fragments', () => {
    const grouped = runDb('{[db.角色表.distinct().groupBy("阵营").having("COUNT(*) > 0").all("阵营")]}');
    expect(grouped.calls[0]!.sql).toContain('SELECT DISTINCT');
    expect(grouped.calls[0]!.sql).toContain('GROUP BY zhen_ying');
    expect(grouped.calls[0]!.sql).toContain('HAVING COUNT(*) > 0');

    const bad = runDb('{[db.角色表.groupBy("阵营").having("1; DROP TABLE juesebiao").count()]}');
    expect(bad.calls).toHaveLength(0);
    expect(bad.out).toContain('{[db.角色表.groupBy');
  });

  it('supports value() expressions and toSQL() without executing', () => {
    const val = runDb('{[db.角色表.where("姓名", "爱丽丝").value("SUM(sheng_ming_zhi)")]}');
    expect(val.out).toBe('42');
    expect(val.calls[0]!.sql).toContain('SELECT SUM(sheng_ming_zhi) FROM juesebiao');
    expect(val.calls[0]!.params).toEqual(['爱丽丝']);

    const sqlText = runDb('{[db.角色表.where("阵营", "友方").toSQL()]}');
    expect(sqlText.out).toContain('SELECT * FROM juesebiao');
    expect(sqlText.calls).toHaveLength(0);
  });

  it('inlines $v: references into ORM arguments including quoted strings', () => {
    const preset = (ctx: TemplateEvalContext) => {
      ctx.dbSql.set('minHp', 100);
      ctx.dbSql.set('who', '爱丽丝');
    };
    const numeric = runDb('{[db.角色表.where("生命值", ">", $v:minHp).count()]}', preset);
    expect(numeric.calls[0]!.params).toEqual([100]);

    const quoted = runDb('{[db.角色表.where("姓名", "$v:who").count()]}', preset);
    expect(quoted.calls[0]!.params).toEqual(['爱丽丝']);
  });

  it('executes static db.max/db.min/db.rand/db.calc/db.expr calls', () => {
    const preset = (ctx: TemplateEvalContext) => {
      ctx.dbSql.set('a', 3);
      ctx.dbSql.set('b', 9);
    };
    const maxRun = runDb('{[db.max($v:a, $v:b, 5) as hi]}=$v:hi', preset);
    expect(maxRun.out).toBe('=9');
    const minRun = runDb('{[db.min($v:a, $v:b, 5) as lo]}=$v:lo', preset);
    expect(minRun.out).toBe('=3');

    expect(runDb('{[db.rand(5, 5)]}').out).toBe('5');
    expect(runDb('{[db.rand(10, 1)]}', undefined, () => 0).out).toBe('1');

    const calcRun = runDb('{[db.calc("$v:a + $v:b * 10") as t]}t=$v:t', preset);
    expect(calcRun.out).toBe('t=93');

    const unresolved = runDb('{[db.calc("$v:nope + 1")]}');
    expect(unresolved.out).toContain('{[db.calc(');

    const exprRun = runDb('{[db.expr("3 + 5 * 2")]}');
    expect(exprRun.out).toBe('13');

    const evil = runDb('{[db.expr("1; DELETE FROM juesebiao")]}');
    expect(evil.calls).toHaveLength(0);
    expect(evil.out).toContain('{[db.expr(');
  });

  it('does not mistake unquoted SQL column AS for a template alias, keeps quoted alias working', () => {
    const unquoted = runDb('{[sql SELECT xing_ming AS display FROM juesebiao]}');
    expect(unquoted.out).toBe('爱丽丝');
    expect(unquoted.calls[0]!.sql).toContain('AS display');
    expect(unquoted.ctx.dbSql.has('display')).toBe(false);

    const quoted = runDb('{[sql "SELECT COUNT(*) FROM 角色表" as total]}t=$v:total');
    expect(quoted.out).toBe('t=3');
    expect(quoted.ctx.dbSql.get('total')).toBe('3');
  });

  it('keeps an "as" inside quoted ORM arguments from splitting the template alias', () => {
    const { out, calls, ctx } = runDb('{[db.角色表.where("姓名", "x as y").count() as n]}n=$v:n');
    expect(calls[0]!.params).toEqual(['x as y']);
    expect(out).toBe('n=3');
    expect(ctx.dbSql.get('n')).toBe(3);
  });

  it('handles SQL doubled-quote escapes inside the {[sql ...]} tag scan (P2-04)', () => {
    const mapper = NameMapper.fromCatalog(catalog);
    const ctx = new TemplateEvalContext();
    const { engine, calls } = createMockEngine(() => ({ columns: ['v'], values: [[42]] }));
    const out = evaluateDbSqlVariables("{[sql SELECT 'it''s ]} tricky' FROM juesebiao]}", {
      engine,
      nameMapper: mapper,
      ctx,
    });
    expect(out).toBe('42');
    expect(calls).toHaveLength(1);
    expect(calls[0]!.sql).toContain("'it''s ]} tricky'");
  });
});

// ─── P1-7 / P2-10: real SqliteEngine (no mock) ──────────────────────────────

describe('evaluateCondExpression sql: trailing comparisons against a real SqliteEngine (P1-7)', () => {
  const engines: SqliteEngine[] = [];

  afterEach(() => {
    while (engines.length > 0) {
      engines.pop()?.dispose();
    }
  });

  function buildHpCatalog(): TableCatalog {
    const sheet = createEmptySheet({
      uid: 'sheet_hp',
      name: '角色表',
      headers: ['row_id', '姓名', '阵营', '生命'],
      orderNo: 1,
      ddl: `CREATE TABLE juesebiao ( -- 角色表
        row_id INTEGER PRIMARY KEY, -- 行号
        xing_ming TEXT, -- 姓名
        zhen_ying TEXT, -- 阵营
        sheng_ming INTEGER -- 生命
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
      sheet_hp: sheet as TableSheet,
    };
  }

  async function createRealEngine(): Promise<{ engine: SqliteEngine; catalog: TableCatalog; mapper: NameMapper }> {
    const catalog = buildHpCatalog();
    const engine = new SqliteEngine();
    engines.push(engine);
    await engine.init();
    engine.run('CREATE TABLE juesebiao (row_id INTEGER PRIMARY KEY, xing_ming TEXT, zhen_ying TEXT, sheng_ming INTEGER);');
    engine.run('INSERT INTO juesebiao (row_id, xing_ming, zhen_ying, sheng_ming) VALUES (?, ?, ?, ?);', [1, '爱丽丝', '友方', 120]);
    engine.run('INSERT INTO juesebiao (row_id, xing_ming, zhen_ying, sheng_ming) VALUES (?, ?, ?, ?);', [2, '鲍勃', '敌方', 80]);
    return { engine, catalog, mapper: NameMapper.fromCatalog(catalog) };
  }

  it('splits a trailing comparison after FROM and compares the scalar result', async () => {
    const { engine, catalog, mapper } = await createRealEngine();
    const options = { catalog, ctx: new TemplateEvalContext(), engine, nameMapper: mapper };
    expect(evaluateCondExpression('sql:SELECT COUNT(*) FROM 角色表 > 1', options)).toBe(true);
    expect(evaluateCondExpression('sql:SELECT COUNT(*) FROM 角色表 > 2', options)).toBe(false);
    expect(evaluateCondExpression('sql:SELECT COUNT(*) FROM 角色表 >= 2', options)).toBe(true);
    expect(evaluateCondExpression('sql:SELECT COUNT(*) FROM 角色表 == 2', options)).toBe(true);
    expect(evaluateCondExpression('sql:SELECT COUNT(*) FROM 角色表 != 2', options)).toBe(false);
    expect(evaluateCondExpression('sql:SELECT COUNT(*) FROM 角色表 < 1', options)).toBe(false);
  });

  it('splits a trailing comparison after WHERE without splitting the WHERE clause itself', async () => {
    const { engine, catalog, mapper } = await createRealEngine();
    const options = { catalog, ctx: new TemplateEvalContext(), engine, nameMapper: mapper };
    // 爱丽丝生命=120: `WHERE row_id = 1` is the query, `> 50` is the trailing comparison.
    expect(evaluateCondExpression('sql:SELECT 生命 FROM 角色表 WHERE row_id = 1 > 50', options)).toBe(true);
    expect(evaluateCondExpression('sql:SELECT 生命 FROM 角色表 WHERE row_id = 1 > 200', options)).toBe(false);
    // COUNT(生命 > 50) = 2: the trailing `==` compares against the filtered count.
    expect(evaluateCondExpression('sql:SELECT COUNT(*) FROM 角色表 WHERE 生命 > 50 == 2', options)).toBe(true);
    expect(evaluateCondExpression('sql:SELECT COUNT(*) FROM 角色表 WHERE 生命 > 50 == 1', options)).toBe(false);
  });

  it('keeps bare WHERE comparisons on the whole-SQL truthiness path', async () => {
    const { engine, catalog, mapper } = await createRealEngine();
    const options = { catalog, ctx: new TemplateEvalContext(), engine, nameMapper: mapper, seedContent: '战斗' };
    expect(evaluateCondExpression('sql:SELECT COUNT(*) FROM 角色表 WHERE 生命 > 50', options)).toBe(true);
    expect(evaluateCondExpression('sql:SELECT COUNT(*) FROM 角色表 WHERE 生命 > 500', options)).toBe(false);
    // AND-chained WHERE comparisons stay inside the SQL (truthiness path).
    expect(evaluateCondExpression("sql:SELECT COUNT(*) FROM 角色表 WHERE 生命 > 50 AND 姓名 = '爱丽丝'", options)).toBe(true);
    expect(evaluateCondExpression("sql:SELECT COUNT(*) FROM 角色表 WHERE 生命 > 50 AND 姓名 = '不存在'", options)).toBe(false);
    expect(evaluateCondExpression('sql:SELECT COUNT(*) FROM 角色表 > 5, seed:战斗', options)).toBe(true);
    expect(evaluateCondExpression('sql:SELECT COUNT(*) FROM 角色表 > 5, seed:逃跑', options)).toBe(false);
  });

  it('reports lastInsertRowid for comment-prefixed INSERT/REPLACE only (P2-10)', async () => {
    const { engine } = await createRealEngine();
    const lineCommented = engine.run('-- leading comment\nINSERT INTO juesebiao (row_id, xing_ming, zhen_ying, sheng_ming) VALUES (?, ?, ?, ?);', [3, '卡罗尔', '友方', 60]);
    expect(lineCommented.changes).toBe(1);
    expect(lineCommented.lastInsertRowid).toBe(3);
    const blockCommented = engine.run('/* block\ncomment */ INSERT INTO juesebiao (row_id, xing_ming, zhen_ying, sheng_ming) VALUES (?, ?, ?, ?);', [4, '丹尼尔', '敌方', 30]);
    expect(blockCommented.lastInsertRowid).toBe(4);
    const updated = engine.run('-- bump\nUPDATE juesebiao SET sheng_ming = sheng_ming + 1 WHERE row_id = 1;');
    expect(updated.changes).toBe(1);
    expect(updated.lastInsertRowid).toBeUndefined();
  });
});

// ─── W6-A #55: token-aware NameMapper.translateSql ───────────────────────────

describe('NameMapper.translateSql — token-aware safety (W6-A #55)', () => {
  function buildEnemySheet(): TableSheet {
    const sheet = createEmptySheet({
      uid: 'sheet_enemies',
      name: '敌人表',
      headers: ['row_id', '姓名', '等级'],
      orderNo: 2,
      ddl: `CREATE TABLE direnbiao ( -- 敌人表
        row_id INTEGER PRIMARY KEY, -- 行号
        enemy_name TEXT, -- 姓名
        deng_ji INTEGER -- 等级
      );`,
    });
    return sheet as TableSheet;
  }

  function buildTwoTableCatalog(): TableCatalog {
    const catalog = buildTestCatalog();
    catalog['sheet_enemies'] = buildEnemySheet();
    return catalog;
  }

  it('protects AS aliases (bare and quoted) from column translation', () => {
    const mapper = NameMapper.fromCatalog(buildTestCatalog());
    expect(mapper.translateSql('SELECT 姓名 AS 生命值 FROM 角色表')).toBe(
      'SELECT xing_ming AS 生命值 FROM juesebiao',
    );
    expect(mapper.translateSql('SELECT 姓名 AS "生命值" FROM 角色表')).toBe(
      'SELECT xing_ming AS "生命值" FROM juesebiao',
    );
  });

  it('protects implicit SELECT output aliases', () => {
    const mapper = NameMapper.fromCatalog(buildTestCatalog());
    expect(mapper.translateSql('SELECT 姓名 生命值 FROM 角色表')).toBe(
      'SELECT xing_ming 生命值 FROM juesebiao',
    );
    expect(mapper.translateSql('SELECT COUNT(*) 姓名 FROM 角色表')).toBe(
      'SELECT COUNT(*) 姓名 FROM juesebiao',
    );
    // Operands after operators are not aliases and still translate.
    expect(mapper.translateSql('SELECT 生命值 + 生命值 FROM 角色表')).toBe(
      'SELECT sheng_ming_zhi + sheng_ming_zhi FROM juesebiao',
    );
  });

  it('translates qualified references through their qualifier and fails closed on unknown qualified columns', () => {
    const mapper = NameMapper.fromCatalog(buildTestCatalog());
    expect(mapper.translateSql('SELECT 角色表.姓名 FROM 角色表')).toBe('SELECT juesebiao.xing_ming FROM juesebiao');
    expect(mapper.translateSql('SELECT juesebiao.生命值 FROM 角色表')).toBe('SELECT juesebiao.sheng_ming_zhi FROM juesebiao');
    expect(mapper.translateSql('SELECT 角色表.不存在列 FROM 角色表')).toBe('SELECT juesebiao.不存在列 FROM juesebiao');
    expect(mapper.translateSql('SELECT r.姓名 FROM 角色表 r')).toBe('SELECT r.xing_ming FROM juesebiao r');
  });

  it('does not corrupt identifiers that merely contain a display name as a substring', () => {
    const mapper = NameMapper.fromCatalog(buildTestCatalog());
    expect(mapper.translateSql('SELECT 姓名表 FROM 角色表')).toBe('SELECT 姓名表 FROM juesebiao');
    expect(mapper.translateSql('SELECT my姓名 FROM 角色表')).toBe('SELECT my姓名 FROM juesebiao');
  });

  it('fails closed on unqualified columns owned by multiple referenced tables, but disambiguates by FROM/qualifier', () => {
    const mapper = NameMapper.fromCatalog(buildTwoTableCatalog());
    // 姓名 exists in both tables with different physicals: no silent pick.
    expect(mapper.translateSql('SELECT 姓名 FROM 角色表 JOIN 敌人表')).toBe(
      'SELECT 姓名 FROM juesebiao JOIN direnbiao',
    );
    // Single referenced table disambiguates contextually.
    expect(mapper.translateSql('SELECT 姓名 FROM 角色表')).toBe('SELECT xing_ming FROM juesebiao');
    expect(mapper.translateSql('SELECT 姓名 FROM 敌人表')).toBe('SELECT enemy_name FROM direnbiao');
    // Qualifier disambiguates explicitly.
    expect(mapper.translateSql('SELECT 敌人表.姓名 FROM 角色表 JOIN 敌人表')).toBe(
      'SELECT direnbiao.enemy_name FROM juesebiao JOIN direnbiao',
    );
    // Fragment without FROM and without a unique owner also fails closed.
    expect(mapper.translateSql('SELECT 姓名')).toBe('SELECT 姓名');
    // tableHints resolve ORM-style fragments against their own table.
    expect(mapper.translateSql('姓名 > 0', { tableHints: ['direnbiao'] })).toBe('enemy_name > 0');
  });

  it('translates quoted identifiers while preserving their quote style', () => {
    const mapper = NameMapper.fromCatalog(buildTestCatalog());
    expect(mapper.translateSql('SELECT "姓名", [生命值] FROM "角色表"')).toBe(
      'SELECT "xing_ming", [sheng_ming_zhi] FROM "juesebiao"',
    );
  });

  it('keeps SQL keywords and function names intact while translating their arguments', () => {
    const mapper = NameMapper.fromCatalog(buildTestCatalog());
    expect(mapper.translateSql('SELECT SUM(生命值) FROM 角色表 ORDER BY 生命值 DESC')).toBe(
      'SELECT SUM(sheng_ming_zhi) FROM juesebiao ORDER BY sheng_ming_zhi DESC',
    );
    expect(mapper.translateSql('SELECT COUNT(*) FROM 角色表 WHERE 姓名 = \'x\'')).toBe(
      "SELECT COUNT(*) FROM juesebiao WHERE xing_ming = 'x'",
    );
  });

  it('supports declared tableAliases and columnAliases from sourceData', () => {
    const catalog = buildTestCatalog();
    const sheet = catalog['sheet_characters'] as TableSheet;
    sheet.sourceData.tableAliases = ['旧角色表'];
    sheet.sourceData.columnAliases = { xing_ming: ['旧名字'] };
    const mapper = NameMapper.fromCatalog(catalog);
    expect(mapper.resolveTableName('旧角色表')).toBe('juesebiao');
    expect(mapper.resolveColumnName('juesebiao', '旧名字')).toBe('xing_ming');
    expect(mapper.translateSql('SELECT 旧名字 FROM 旧角色表')).toBe('SELECT xing_ming FROM juesebiao');
  });

  it('resolves pinyin slugs to authored physical columns (fromCatalog and fromDDLs)', () => {
    const sheet = createEmptySheet({
      uid: 'sheet_slug',
      name: '角色表',
      headers: ['row_id', '姓名'],
      orderNo: 1,
      ddl: `CREATE TABLE juesebiao ( -- 角色表
        row_id INTEGER PRIMARY KEY, -- 行号
        name TEXT -- 姓名
      );`,
    });
    const catalog: TableCatalog = {
      mate: buildTestCatalog().mate,
      sheet_slug: sheet as TableSheet,
    };
    const fromCatalog = NameMapper.fromCatalog(catalog);
    expect(fromCatalog.translateSql('SELECT xing_ming FROM 角色表')).toBe('SELECT name FROM juesebiao');

    const fromDDLs = NameMapper.fromDDLs(new Map([['juesebiao', (sheet as TableSheet).sourceData.ddl!]]));
    expect(fromDDLs.translateSql('SELECT xing_ming FROM 角色表')).toBe('SELECT name FROM juesebiao');
  });

  it('fails closed when a declared table alias is claimed by two tables', () => {
    const catalog = buildTwoTableCatalog();
    (catalog['sheet_characters'] as TableSheet).sourceData.tableAliases = ['共享表'];
    (catalog['sheet_enemies'] as TableSheet).sourceData.tableAliases = ['共享表'];
    const mapper = NameMapper.fromCatalog(catalog);
    expect(mapper.resolveTableName('共享表')).toBe('共享表');
    expect(mapper.translateSql('SELECT * FROM 共享表')).toBe('SELECT * FROM 共享表');
  });

  it('matches multi-word display names as phrases', () => {
    const sheet = createEmptySheet({
      uid: 'sheet_phrase',
      name: '角色表',
      headers: ['row_id', '生命 当前值'],
      orderNo: 1,
      ddl: `CREATE TABLE juesebiao ( -- 角色表
        row_id INTEGER PRIMARY KEY, -- 行号
        sheng_ming_zhi INTEGER -- 生命 当前值
      );`,
    });
    const catalog: TableCatalog = {
      mate: buildTestCatalog().mate,
      sheet_phrase: sheet as TableSheet,
    };
    const mapper = NameMapper.fromCatalog(catalog);
    expect(mapper.translateSql('SELECT 生命 当前值 FROM 角色表')).toBe('SELECT sheng_ming_zhi FROM juesebiao');
  });
});
