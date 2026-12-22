import initSqlJs from 'sql.js';
import { describe, expect, it, vi } from 'vitest';
import type { AiCompletionRequest, AiCompletionResponse } from '../../src/core/types/ai';
import type { ChatMessage } from '../../src/core/types/host';
import type {
  SheetExportConfig,
  SheetSourceData,
  SheetUpdateConfig,
  TableDatabase,
  TableMate,
  TableRow,
  TableSheet,
} from '../../src/core/types/table';
import type { SqliteExecutorLike } from '../../src/data/sqlite/sync-bridge';
import { applyFrameV2Delta, encodeFrameV2Delta } from '../../src/data/storage/frame-codec';
import {
  SQL_ERROR_FEEDBACK_MARKER,
  TABLE_FILL_TOOL_NAMES,
  allocateNextRowId,
  applyTableFillTurn,
  buildTableFillToolDefinitions,
  createTableFillToolExecutor,
  diffChangedSheetKeys,
  extractTableEditBlocks,
  extractTableEditText,
  parseJsonCommandCalls,
  stripHtmlCommentMarkers,
  toAnthropicToolDefinitions,
} from '../../src/services/table/fill-tools';
import {
  DEFAULT_TABLE_FILL_SCHEDULE_SETTINGS,
  TableUpdateOrchestrator,
  planTableUpdateGroups,
  resolveTableFillScheduleSettings,
  type SaveDbToFloorPayload,
  type TableFillResumeState,
  type TableUpdatePlan,
  type TableUpdateProgressEvent,
} from '../../src/services/table/update-orchestrator';
import {
  TableUpdateScheduler,
  evaluateAutoUpdateTrigger,
  type TableSchedulerEvent,
  type TableSchedulerRunContext,
  type TableUpdateSchedulerOptions,
} from '../../src/services/table/update-scheduler';

// ── sql.js executor adapter ───────────────────────────────────────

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

function makeUpdateConfig(overrides: Partial<SheetUpdateConfig> = {}): SheetUpdateConfig {
  return { uiSentinel: -1, contextDepth: 2, updateFrequency: 1, batchSize: 2, skipFloors: -1, ...overrides };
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
  return { note: '', initNode: '', deleteNode: '', updateNode: '', insertNode: '', ...partial };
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
  updateConfig?: Partial<SheetUpdateConfig>;
}): TableSheet {
  return {
    uid: input.uid,
    name: input.name,
    sourceData: makeSourceData(input.sourceData),
    content: input.content,
    updateConfig: makeUpdateConfig(input.updateConfig),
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

function makeProtagonistSheet(updateConfig: Partial<SheetUpdateConfig> = { groupId: '1', batchSize: 1 }): TableSheet {
  return makeSheet({
    uid: 'uid_protagonist',
    name: '主角信息表',
    orderNo: 1,
    updateConfig,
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

function makeInventorySheet(updateConfig: Partial<SheetUpdateConfig> = { groupId: '2', batchSize: 1 }): TableSheet {
  return makeSheet({
    uid: 'uid_inventory',
    name: '背包表',
    orderNo: 2,
    updateConfig,
    sourceData: { note: '背包物品' },
    content: [
      ['row_id', '物品', '数量'],
      ['1', '治疗药水', '3'],
      ['2', '铁剑', '1'],
    ],
  });
}

function makeEmptySheet(updateConfig: Partial<SheetUpdateConfig> = { updateFrequency: 0 }): TableSheet {
  return makeSheet({
    uid: 'uid_empty',
    name: '空表',
    orderNo: 3,
    updateConfig,
    sourceData: { note: '空表' },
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

function makeChat(turns: number, prefix = '剧情'): ChatMessage[] {
  const chat: ChatMessage[] = [];
  for (let turn = 0; turn < turns; turn += 1) {
    chat.push({ is_user: true, mes: `第${turn + 1}轮用户输入` });
    chat.push({
      is_user: false,
      role: 'assistant',
      mes: `${prefix}${turn + 1}：` + '剧情内容'.repeat(120),
    });
  }
  return chat;
}

function sqlLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

// ── fill-tools: definitions ───────────────────────────────────────

describe('fill-tools: tool definitions', () => {
  it('builds OpenAI tool definitions for JSON and SQLite modes', () => {
    const defaults = buildTableFillToolDefinitions();
    expect(defaults.map(tool => tool.function.name)).toEqual([
      TABLE_FILL_TOOL_NAMES.READ_TABLE,
      TABLE_FILL_TOOL_NAMES.INSERT_ROW,
      TABLE_FILL_TOOL_NAMES.UPDATE_ROW,
      TABLE_FILL_TOOL_NAMES.DELETE_ROW,
      TABLE_FILL_TOOL_NAMES.EXECUTE_SQL,
      TABLE_FILL_TOOL_NAMES.FINISH_TABLE_UPDATE,
    ]);
    expect(defaults.every(tool => tool.type === 'function')).toBe(true);

    const jsonOnly = buildTableFillToolDefinitions({ sqlite: false });
    expect(jsonOnly.map(tool => tool.function.name)).not.toContain(TABLE_FILL_TOOL_NAMES.EXECUTE_SQL);

    const legacy = buildTableFillToolDefinitions({ legacyOnly: true });
    expect(legacy.map(tool => tool.function.name)).toEqual(['table_sql', 'table_fill_done']);

    const withLegacy = buildTableFillToolDefinitions({ includeLegacyTools: true });
    expect(withLegacy.map(tool => tool.function.name)).toEqual(expect.arrayContaining(['table_sql', 'table_fill_done', 'read_table']));
  });

  it('maps canonical definitions to Anthropic tool shape', () => {
    const anthropic = toAnthropicToolDefinitions(buildTableFillToolDefinitions({ sqlite: false }));
    expect(anthropic.map(tool => tool.name)).toEqual([
      'read_table', 'insert_row', 'update_row', 'delete_row', 'finish_table_update',
    ]);
    const insert = anthropic.find(tool => tool.name === 'insert_row')!;
    expect(insert.description.length).toBeGreaterThan(0);
    expect(insert.input_schema).toMatchObject({ type: 'object', required: ['sheet', 'cells'] });
  });
});

// ── fill-tools: JSON executor ─────────────────────────────────────

describe('fill-tools: JSON row executor', () => {
  it('reads, inserts with stable row ids, updates, deletes and finishes', () => {
    const executor = createTableFillToolExecutor(createFixtureDatabase(), { mode: 'json' });

    const read = executor.execute({ name: 'read_table', arguments: { sheet: '背包表', limit: 1 } });
    expect(read.ok).toBe(true);
    if (read.ok) {
      const payload = JSON.parse(read.text) as { headers: TableRow; rows: TableRow[]; totalRows: number };
      expect(payload.headers).toEqual(['row_id', '物品', '数量']);
      expect(payload.rows).toEqual([['1', '治疗药水', '3']]);
      expect(payload.totalRows).toBe(2);
    }

    const inserted = executor.execute({
      name: 'insert_row',
      arguments: JSON.stringify({ sheet: '背包表', cells: { 物品: '魔法卷轴', 数量: 2, row_id: '999' } }),
    });
    expect(inserted.ok).toBe(true);
    if (inserted.ok) expect(inserted.text).toContain('row_id = 3');

    const insertedArray = executor.execute({
      name: 'insert_row',
      arguments: { sheet: 'sheet_inventory', cells: ['铁盾', 1] },
    });
    expect(insertedArray.ok).toBe(true);
    if (insertedArray.ok) expect(insertedArray.text).toContain('row_id = 4');

    const updated = executor.execute({
      name: 'update_row',
      arguments: { sheet: '背包表', row_id: '1', cells: { 数量: '9' } },
    });
    expect(updated.ok).toBe(true);

    const deleted = executor.execute({ name: 'delete_row', arguments: { sheet: '背包表', row_id: '2' } });
    expect(deleted.ok).toBe(true);

    const inventory = executor.getDatabase().sheet_inventory as TableSheet;
    expect(inventory.content).toEqual([
      ['row_id', '物品', '数量'],
      ['1', '治疗药水', '9'],
      ['3', '魔法卷轴', '2'],
      ['4', '铁盾', '1'],
    ]);
    expect(executor.getChangedSheetKeys()).toEqual(['sheet_inventory']);
    expect(executor.getFilledSheetKeys()).toEqual(['sheet_inventory']);

    expect(executor.isFinished()).toBe(false);
    const pendingFinish = executor.execute({ name: 'finish_table_update', arguments: { confirmed: false } });
    expect(pendingFinish.ok).toBe(true);
    expect(executor.isFinished()).toBe(false);
    const finish = executor.execute({
      name: 'finish_table_update',
      arguments: { confirmed: true, summary: '已更新背包表' },
    });
    expect(finish.ok).toBe(true);
    expect(executor.isFinished()).toBe(true);
    expect(executor.getFinishSummary()).toBe('已更新背包表');
  });

  it('returns structured errors without mutating state', () => {
    const executor = createTableFillToolExecutor(createFixtureDatabase(), {
      mode: 'json',
      allowedSheetKeys: ['sheet_inventory'],
    });
    const before = JSON.stringify(executor.getDatabase());

    expect(executor.execute({ name: 'insert_row', arguments: { sheet: '主角信息表', cells: {} } })).toEqual({
      ok: false,
      error: expect.stringContaining('不在本次允许更新'),
    });
    expect(executor.execute({ name: 'insert_row', arguments: { sheet: '不存在表', cells: {} } })).toEqual({
      ok: false,
      error: expect.stringContaining('未找到表格'),
    });
    expect(executor.execute({ name: 'update_row', arguments: { sheet: '背包表', row_id: '99', cells: { 数量: '1' } } })).toEqual({
      ok: false,
      error: expect.stringContaining('未找到 row_id'),
    });
    expect(executor.execute({ name: 'update_row', arguments: { sheet: '背包表', row_id: '1', cells: { 不存在列: 'x' } } })).toEqual({
      ok: false,
      error: expect.stringContaining('不存在列'),
    });
    expect(executor.execute({ name: 'update_row', arguments: { sheet: '背包表', row_id: '1', cells: { row_id: '5' } } })).toEqual({
      ok: false,
      error: expect.stringContaining('row_id'),
    });
    expect(executor.execute({ name: 'delete_row', arguments: { sheet: '背包表', row_id: '77' } })).toEqual({
      ok: false,
      error: expect.stringContaining('未找到 row_id'),
    });
    expect(executor.execute({ name: 'insert_row', arguments: '不是 JSON' })).toEqual({
      ok: false,
      error: expect.stringContaining('合法 JSON'),
    });
    expect(executor.execute({ name: 'unknown_tool', arguments: {} })).toEqual({
      ok: false,
      error: expect.stringContaining('未知工具'),
    });
    // Wrong array width is rejected.
    expect(executor.execute({ name: 'insert_row', arguments: { sheet: '背包表', cells: ['a', 'b', 'c', 'd'] } }).ok).toBe(false);

    expect(JSON.stringify(executor.getDatabase())).toBe(before);
    expect(executor.getChangedSheetKeys()).toEqual([]);
  });

  it('allocates stable row ids from the max numeric id and skips collisions', () => {
    expect(allocateNextRowId([])).toBe('1');
    expect(allocateNextRowId([['1'], ['5'], ['2']])).toBe('6');
    expect(allocateNextRowId([['1'], ['3'], ['3']])).toBe('4');
    expect(() => allocateNextRowId([[String(Number.MAX_SAFE_INTEGER)]])).toThrow(/安全整数/);
  });
});

// ── fill-tools: SQLite executor ───────────────────────────────────

describe('fill-tools: SQLite executor', () => {
  it('executes normalized SQL mutations through applySqlMutations', async () => {
    const engine = await createExecutor();
    try {
      const executor = createTableFillToolExecutor(createFixtureDatabase(), { mode: 'sqlite', engine });
      const result = executor.execute({
        name: 'execute_sql',
        arguments: {
          sql: `INSERT INTO 主角信息表 (编号, 姓名, 年龄, 备注) VALUES (' am0010 ', '王五', 30, '新角色');
UPDATE 主角表 SET 姓名 = '赵六', 年龄 = 31 WHERE row_id = 1;
DELETE FROM 背包表 WHERE row_id = 2;`,
        },
      });
      expect(result.ok).toBe(true);
      if (result.ok) expect(result.text).toContain('已执行 3 条 SQL 语句');

      const protagonist = executor.getDatabase().sheet_protagonist as TableSheet;
      expect(protagonist.content).toEqual([
        ['row_id', '编号', '姓名', '年龄', '备注'],
        ['1', 'AM0001', '赵六', '31', '初登场'],
        ['2', 'AM0002', '李四', '20', null],
        ['3', 'AM0010', '王五', '30', '新角色'],
      ]);
      const inventory = executor.getDatabase().sheet_inventory as TableSheet;
      expect(inventory.content).toEqual([
        ['row_id', '物品', '数量'],
        ['1', '治疗药水', '3'],
      ]);
      expect(executor.getChangedSheetKeys()).toEqual(['sheet_inventory', 'sheet_protagonist']);
      expect(executor.getFilledSheetKeys().sort()).toEqual(['sheet_inventory', 'sheet_protagonist']);
    } finally {
      engine.dispose();
    }
  });

  it('rejects destructive, malformed, cross-scope and JSON-mode SQL without changing data', async () => {
    const engine = await createExecutor();
    try {
      const executor = createTableFillToolExecutor(createFixtureDatabase(), {
        mode: 'sqlite',
        engine,
        allowedSheetKeys: ['sheet_inventory'],
      });
      const before = JSON.stringify(executor.getDatabase());

      const drop = executor.execute({ name: 'execute_sql', arguments: { sql: 'DROP TABLE 背包表;' } });
      expect(drop.ok).toBe(false);
      const broken = executor.execute({ name: 'execute_sql', arguments: { sql: "UPDATE 背包表 SET 数量 = '9' WHERE row_id = 99 AND broken(" } });
      expect(broken.ok).toBe(false);
      const crossScope = executor.execute({ name: 'execute_sql', arguments: { sql: "UPDATE 主角信息表 SET 姓名 = '越权' WHERE row_id = 1;" } });
      expect(crossScope.ok).toBe(false);
      if (!crossScope.ok) expect(crossScope.error).toContain('不允许更新');
      expect(JSON.stringify(executor.getDatabase())).toBe(before);

      const jsonExecutor = createTableFillToolExecutor(createFixtureDatabase(), { mode: 'json' });
      const rejected = jsonExecutor.execute({ name: 'execute_sql', arguments: { sql: "DELETE FROM 背包表 WHERE row_id = 1;" } });
      expect(rejected.ok).toBe(false);
      if (!rejected.ok) expect(rejected.error).toContain('JSON 模式');

      const legacy = executor.execute({ name: 'table_sql', arguments: { sql: "UPDATE 背包表 SET 数量 = '9' WHERE row_id = 1;" } });
      expect(legacy.ok).toBe(true);
      expect((executor.getDatabase().sheet_inventory as TableSheet).content[1]).toEqual(['1', '治疗药水', '9']);
    } finally {
      engine.dispose();
    }
  });
});

// ── fill-tools: legacy parsing & applyText ────────────────────────

describe('fill-tools: legacy protocol parsing', () => {
  it('strips HTML comment markers only outside SQL literals', () => {
    const source = "<!-- note -->UPDATE t SET note = '<!-- keep -->' WHERE row_id = 1; <!-- tail -->";
    const cleaned = stripHtmlCommentMarkers(source);
    expect(cleaned).toContain(' note UPDATE t SET note');
    expect(cleaned).toContain("'<!-- keep -->'");
    expect(cleaned).toContain('1;  tail ');
    expect(cleaned.match(/<!--/g)).toHaveLength(1);
    expect(cleaned.match(/-->/g)).toHaveLength(1);
    // SQL line comments are preserved verbatim, including comment-like text inside them.
    expect(stripHtmlCommentMarkers("UPDATE t SET a = 1; -- <!-- has -->\nSELECT 1;")).toContain('-- <!-- has -->');
  });

  it('extracts tableEdit blocks with last-pair, joined and comment fallback modes', () => {
    const response = '说明\n<tableEdit>\nINSERT INTO a VALUES (1);\n</tableEdit>\n中间\n<tableEdit>\n<!-- UPDATE a SET x = 1 WHERE row_id = 1; -->\n</tableEdit>';
    expect(extractTableEditBlocks(response)).toEqual([
      'INSERT INTO a VALUES (1);',
      'UPDATE a SET x = 1 WHERE row_id = 1;',
    ]);
    expect(extractTableEditText(response)).toBe('UPDATE a SET x = 1 WHERE row_id = 1;');
    expect(extractTableEditText(response, { lastPairOnly: false })).toContain('INSERT INTO a VALUES (1);');
    expect(extractTableEditText('无标签 <!-- insertRow(1, {"0":"x"}) -->', { allowCommentFallback: true }))
      .toBe('insertRow(1, {"0":"x"})');
    expect(extractTableEditText('没有指令的文本')).toBeNull();
  });

  it('parses JSON command blocks in object and array forms', () => {
    const fromObject = parseJsonCommandCalls('```json\n{"commands":[{"action":"insert_row","sheet":"背包表","cells":{"物品":"卷轴"}}]}\n```');
    expect(fromObject).toEqual([
      { name: 'insert_row', arguments: { sheet: '背包表', cells: { 物品: '卷轴' } } },
    ]);
    const fromArray = parseJsonCommandCalls('[{"tool":"execute_sql","sql":"DELETE FROM 背包表 WHERE row_id = 1;"}]');
    expect(fromArray).toEqual([
      { name: 'execute_sql', arguments: { sql: 'DELETE FROM 背包表 WHERE row_id = 1;' } },
    ]);
    expect(parseJsonCommandCalls('普通文本')).toBeNull();
  });

  it('applies legacy DSL commands against ordered sheets', () => {
    const executor = createTableFillToolExecutor(createFixtureDatabase(), { mode: 'json' });
    const result = executor.applyText(`
insertRow(1, {"0":"魔法卷轴","1":"2"});
updateRow(1, 2, {"1":"5"});
deleteRow(1, 1);
`);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.text).toContain('3 条旧版填表指令');
    expect((executor.getDatabase().sheet_inventory as TableSheet).content).toEqual([
      ['row_id', '物品', '数量'],
      ['1', '治疗药水', '3'],
      ['3', '魔法卷轴', '5'],
    ]);
    expect(executor.getChangedSheetKeys()).toEqual(['sheet_inventory']);
  });

  it('rejects legacy DSL row indices that are negative or non-integer', () => {
    const executor = createTableFillToolExecutor(createFixtureDatabase(), { mode: 'json' });
    const before = JSON.stringify(executor.getDatabase());
    for (const text of ['deleteRow(1, -1);', 'updateRow(1, -1, {"0":"bad"});', 'deleteRow(1, 0.5);']) {
      expect(executor.applyText(text).ok).toBe(false);
    }
    expect(JSON.stringify(executor.getDatabase())).toBe(before);
  });

  it('applies JSON command blocks and rolls back when any command fails', () => {
    const executor = createTableFillToolExecutor(createFixtureDatabase(), { mode: 'json' });
    const ok = executor.applyText(JSON.stringify({
      commands: [
        { action: 'insert_row', sheet: '背包表', cells: { 物品: '魔法卷轴', 数量: '2' } },
        { action: 'update_row', sheet: '背包表', row_id: '1', cells: { 数量: '9' } },
        { action: 'delete_row', sheet: '背包表', row_id: '2' },
      ],
    }));
    expect(ok.ok).toBe(true);
    expect((executor.getDatabase().sheet_inventory as TableSheet).content).toEqual([
      ['row_id', '物品', '数量'],
      ['1', '治疗药水', '9'],
      ['3', '魔法卷轴', '2'],
    ]);

    const before = JSON.stringify(executor.getDatabase());
    const failed = executor.applyText(JSON.stringify({
      commands: [
        { action: 'insert_row', sheet: '背包表', cells: { 物品: '会回滚', 数量: '1' } },
        { action: 'insert_row', sheet: '不存在表', cells: {} },
      ],
    }));
    expect(failed.ok).toBe(false);
    expect(JSON.stringify(executor.getDatabase())).toBe(before);
  });

  it('rolls back finish state when a JSON command batch fails', () => {
    const executor = createTableFillToolExecutor(createFixtureDatabase(), { mode: 'json' });
    const result = executor.applyText(JSON.stringify({
      commands: [
        { action: 'finish_table_update', confirmed: true, summary: '不应保留' },
        { action: 'delete_row', sheet: '背包表', row_id: '999' },
      ],
    }));
    expect(result.ok).toBe(false);
    expect(executor.isFinished()).toBe(false);
    expect(executor.getFinishSummary()).toBeUndefined();
  });

  it('applies legacy <tableEdit> SQL through applyText and rejects invalid SQL', async () => {
    const engine = await createExecutor();
    try {
      const executor = createTableFillToolExecutor(createFixtureDatabase(), { mode: 'sqlite', engine });
      const ok = executor.applyText(`<!-- INSERT INTO 背包表 (物品, 数量) VALUES (${sqlLiteral('卷轴')}, '2'); -->
UPDATE 背包表 SET 数量 = '4' WHERE row_id = 1;`);
      expect(ok.ok).toBe(true);
      expect((executor.getDatabase().sheet_inventory as TableSheet).content).toEqual([
        ['row_id', '物品', '数量'],
        ['1', '治疗药水', '4'],
        ['2', '铁剑', '1'],
        ['3', '卷轴', '2'],
      ]);

      const before = JSON.stringify(executor.getDatabase());
      const failed = executor.applyText('INSERT INTO 背包表 (物品) VALUES (\'缺列ok?);');
      expect(failed.ok).toBe(false);
      expect(JSON.stringify(executor.getDatabase())).toBe(before);
    } finally {
      engine.dispose();
    }
  });

  it('applies a whole model turn with tools, legacy fallback and finish-only fallback', async () => {
    const engine = await createExecutor();
    try {
      const executor = createTableFillToolExecutor(createFixtureDatabase(), { mode: 'sqlite', engine });
      const toolTurn = applyTableFillTurn(executor, {
        content: '',
        toolCalls: [{ name: 'insert_row', arguments: JSON.stringify({ sheet: '背包表', cells: ['卷轴', '2'] }) }],
      });
      expect(toolTurn.ok).toBe(true);
      expect(toolTurn.viaTool).toBe(true);
      expect(toolTurn.changedSheetKeys).toEqual(['sheet_inventory']);

      const legacyExecutor = createTableFillToolExecutor(createFixtureDatabase(), { mode: 'sqlite', engine });
      const legacyTurn = applyTableFillTurn(legacyExecutor, {
        content: `<tableEdit>\nUPDATE 背包表 SET 数量 = '7' WHERE row_id = 1;\n</tableEdit>`,
        toolCalls: [],
      });
      expect(legacyTurn.ok).toBe(true);
      expect(legacyTurn.viaTool).toBe(false);
      expect((legacyExecutor.getDatabase().sheet_inventory as TableSheet).content[1]).toEqual(['1', '治疗药水', '7']);

      const finishOnlyExecutor = createTableFillToolExecutor(createFixtureDatabase(), { mode: 'sqlite', engine });
      const finishTurn = applyTableFillTurn(finishOnlyExecutor, {
        content: `<tableEdit>\nUPDATE 背包表 SET 数量 = '8' WHERE row_id = 1;\n</tableEdit>`,
        toolCalls: [{ name: 'finish_table_update', arguments: { confirmed: true } }],
      });
      expect(finishTurn.ok).toBe(true);
      expect(finishTurn.finished).toBe(true);
      expect((finishOnlyExecutor.getDatabase().sheet_inventory as TableSheet).content[1]).toEqual(['1', '治疗药水', '8']);

      const failingExecutor = createTableFillToolExecutor(createFixtureDatabase(), { mode: 'sqlite', engine });
      const failedTurn = applyTableFillTurn(failingExecutor, {
        content: '',
        toolCalls: [{ name: 'delete_row', arguments: { sheet: '背包表', row_id: '99' } }],
      });
      expect(failedTurn.ok).toBe(false);
      expect(failedTurn.error).toContain('未找到 row_id');
      expect(diffChangedSheetKeys(createFixtureDatabase(), failingExecutor.getDatabase())).toEqual([]);
    } finally {
      engine.dispose();
    }
  });

  it('uses the SQL error feedback marker helper constant', () => {
    expect(SQL_ERROR_FEEDBACK_MARKER).toBe('<!-- SQL_ERROR_FEEDBACK -->');
  });
});

// ── update-orchestrator: planning ─────────────────────────────────

describe('update-orchestrator: planning', () => {
  function makePlanDatabase(): TableDatabase {
    return {
      mate: makeMate(),
      sheet_protagonist: makeProtagonistSheet({ groupId: '1', contextDepth: 2, updateFrequency: 1, batchSize: 2 }),
      sheet_inventory: makeInventorySheet({ groupId: '1', contextDepth: 2, updateFrequency: 1, batchSize: 2 }),
      sheet_empty: makeEmptySheet({ updateFrequency: 0 }),
    };
  }

  it('groups sheets by schedule signature and splits indices by batchSize', () => {
    const chat = makeChat(5);
    const plan: TableUpdatePlan = {
      mode: 'auto',
      targetMessageIndex: 9,
      chat,
      lastFilledAiFloorBySheet: { sheet_protagonist: 3, sheet_inventory: 3 },
      settings: { autoUpdateThreshold: 2, updateBatchSize: 2, autoUpdateFrequency: 1, autoUpdateTokenThreshold: 0 },
    };
    const settings = resolveTableFillScheduleSettings(undefined, plan.settings);
    const result = planTableUpdateGroups(makePlanDatabase(), plan, settings);
    expect(result.aiMessageIndices).toEqual([1, 3, 5, 7, 9]);
    expect(result.groups).toHaveLength(1);
    const group = result.groups[0];
    expect(group.sheetKeys).toEqual(['sheet_protagonist', 'sheet_inventory']);
    expect(group.indices).toEqual([7, 9]);
    expect(group.batchSize).toBe(2);
    expect(group.contextDepth).toBe(2);
    expect(group.contextIndices).toEqual([7, 9]);
    expect(group.requiresBoundaryStaging).toBe(false);
    expect(result.skippedSheetKeys).toEqual(['sheet_empty']);
    expect(result.skipReasons.sheet_empty).toBe('opt_out');
  });

  it('respects skip floors, frequency, boundary staging and batch mode', () => {
    const chat = makeChat(4);
    const db = makePlanDatabase();
    db.sheet_protagonist = makeProtagonistSheet({ groupId: '1', contextDepth: 2, updateFrequency: 2, batchSize: 1 });

    const skipPlan: TableUpdatePlan = {
      mode: 'auto',
      targetMessageIndex: 7,
      chat,
      lastFilledAiFloorBySheet: { sheet_protagonist: 0, sheet_inventory: 0 },
      settings: { autoUpdateThreshold: 2, updateBatchSize: 2, autoUpdateFrequency: 1, skipUpdateFloors: 1, autoUpdateTokenThreshold: 0 },
      fullCheckpointMessageIndex: 5,
    };
    const skipResult = planTableUpdateGroups(db, skipPlan, resolveTableFillScheduleSettings(undefined, skipPlan.settings));
    // skipFloors drops the last floor index (7); remaining [1,3,5] starts before the full checkpoint index 5.
    const protagonistGroup = skipResult.groups.find(group => group.sheetKeys.includes('sheet_protagonist'))!;
    expect(protagonistGroup.indices).toEqual([1, 3, 5]);
    expect(protagonistGroup.requiresBoundaryStaging).toBe(true);
    const inventoryGroup = skipResult.groups.find(group => group.sheetKeys.includes('sheet_inventory'))!;
    expect(inventoryGroup.indices).toEqual([1, 3, 5]);
    expect(inventoryGroup.batchSize).toBe(2);
    expect(skipResult.groups.every(group => group.requiresBoundaryStaging)).toBe(true);

    const freqPlan: TableUpdatePlan = {
      mode: 'auto',
      targetMessageIndex: 7,
      chat,
      lastFilledAiFloorBySheet: { sheet_protagonist: 3, sheet_inventory: 3 },
      settings: { autoUpdateThreshold: 2, updateBatchSize: 2, autoUpdateFrequency: 1, autoUpdateTokenThreshold: 0 },
    };
    const freqResult = planTableUpdateGroups(db, freqPlan, resolveTableFillScheduleSettings(undefined, freqPlan.settings));
    expect(freqResult.skippedSheetKeys).toContain('sheet_protagonist');
    expect(freqResult.skipReasons.sheet_protagonist).toBe('below_frequency');
    expect(freqResult.groups.map(group => group.sheetKeys)).toEqual([['sheet_inventory']]);

    const batchPlan: TableUpdatePlan = {
      mode: 'batch',
      targetMessageIndex: 7,
      chat,
      floors: [1, 4],
      sheetKeys: ['sheet_inventory'],
      settings: { manualUpdateBatchSize: 1, autoUpdateTokenThreshold: 0 },
    };
    const batchResult = planTableUpdateGroups(db, batchPlan, resolveTableFillScheduleSettings(undefined, batchPlan.settings));
    expect(batchResult.groups).toHaveLength(1);
    expect(batchResult.groups[0].indices).toEqual([1, 7]);

    const manualPlan: TableUpdatePlan = {
      mode: 'manual',
      targetMessageIndex: 7,
      chat,
      sheetKeys: ['sheet_inventory'],
      settings: { manualUpdateContextDepth: 2, manualUpdateBatchSize: 1, autoUpdateTokenThreshold: 0 },
    };
    const manualResult = planTableUpdateGroups(db, manualPlan, resolveTableFillScheduleSettings(undefined, manualPlan.settings));
    expect(manualResult.groups[0].indices).toEqual([5, 7]);
  });

  it('falls back to the plan preset when a per-sheet override is blank', () => {
    const chat = makeChat(5);
    const plan: TableUpdatePlan = {
      mode: 'auto',
      targetMessageIndex: 9,
      chat,
      lastFilledAiFloorBySheet: { sheet_protagonist: 3, sheet_inventory: 3 },
      presetName: 'FallbackPreset',
      apiPresetOverridesByName: { 主角信息表: '   ', 背包表: 'FallbackPreset' },
      settings: { autoUpdateThreshold: 2, updateBatchSize: 2, autoUpdateFrequency: 1, autoUpdateTokenThreshold: 0 },
    };
    const result = planTableUpdateGroups(makePlanDatabase(), plan, resolveTableFillScheduleSettings(undefined, plan.settings));
    expect(result.groups).toHaveLength(1);
    expect(result.groups[0].apiPreset).toBe('FallbackPreset');
  });
});

// ── update-orchestrator: execution ────────────────────────────────

describe('update-orchestrator: execution', () => {
  function createPorts(overrides: Partial<ConstructorParameters<typeof TableUpdateOrchestrator>[0]> = {}) {
    const db = createFixtureDatabase();
    const payloads: SaveDbToFloorPayload[] = [];
    const progress: TableUpdateProgressEvent[] = [];
    const syncWorldbook = vi.fn(async () => undefined);
    const saveDbToFloor = vi.fn(async (payload: SaveDbToFloorPayload) => {
      payloads.push(payload);
    });
    const loadCurrentDb = vi.fn(() => db);
    return { db, payloads, progress, syncWorldbook, saveDbToFloor, loadCurrentDb, overrides };
  }

  it('runs grouped updates concurrently and commits one atomic delta frame', async () => {
    const harness = createPorts();
    const chat = makeChat(1);
    let active = 0;
    let maxActive = 0;
    const aiComplete = vi.fn(async (request: AiCompletionRequest): Promise<AiCompletionResponse> => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise(resolve => setTimeout(resolve, 10));
      active -= 1;
      const userText = request.messages.find(message => message.role === 'user')?.content ?? '';
      if (userText.includes('主角信息表')) {
        return {
          text: '',
          toolCalls: [{
            id: 'c1',
            name: 'insert_row',
            arguments: JSON.stringify({
              sheet: '主角信息表',
              cells: { 编号: 'AM0003', 姓名: '王五', 年龄: '25', 备注: '新角色' },
            }),
          }],
        };
      }
      return {
        text: `<tableEdit>\nINSERT INTO 背包表 (物品, 数量) VALUES (${sqlLiteral('魔法卷轴')}, '2');\n</tableEdit>`,
        toolCalls: [],
      };
    });
    const engine = await createExecutor();
    try {
      const orchestrator = new TableUpdateOrchestrator({
        aiComplete,
        loadCurrentDb: harness.loadCurrentDb,
        saveDbToFloor: harness.saveDbToFloor,
        syncWorldbook: harness.syncWorldbook,
        onProgress: event => harness.progress.push(event),
        sqlEngine: engine,
        defaults: { maxConcurrentGroups: 2, autoUpdateThreshold: 2, autoUpdateTokenThreshold: 0 },
      });
      const plan: TableUpdatePlan = {
        mode: 'auto',
        targetMessageIndex: 1,
        chat,
        sheetKeys: ['sheet_protagonist', 'sheet_inventory'],
        requestId: 'req-1',
      };
      const result = await orchestrator.run(plan, new AbortController().signal);

      expect(result.success).toBe(true);
      expect(result.totalGroups).toBe(2);
      expect(result.completedGroups).toBe(2);
      expect(result.failedGroups).toBe(0);
      expect(result.committed).toBe(true);
      expect(result.checkpointWritten).toBe(false);
      expect(maxActive).toBe(2);
      expect(aiComplete).toHaveBeenCalledTimes(2);
      const request = aiComplete.mock.calls[0][0] as AiCompletionRequest;
      expect(request.namespace).toBe('table-fill');
      expect(request.tools?.map(tool => tool.function.name)).toEqual(expect.arrayContaining(['read_table', 'insert_row', 'execute_sql', 'finish_table_update']));
      expect(request.signal).toBeInstanceOf(AbortSignal);

      expect(harness.saveDbToFloor).toHaveBeenCalledTimes(1);
      const payload = harness.payloads[0];
      expect(payload.requestId).toBe('req-1');
      expect(payload.source).toBe('auto_fill');
      expect(payload.mode).toBe('auto');
      expect(payload.checkpoint).toBe(false);
      expect(payload.groupKeys).toHaveLength(2);

      const protagonist = payload.nextDb.sheet_protagonist as TableSheet;
      expect(protagonist.content).toEqual([
        ['row_id', '编号', '姓名', '年龄', '备注'],
        ['1', 'AM0001', '张三', '18', '初登场'],
        ['2', 'AM0002', '李四', '20', null],
        ['3', 'AM0003', '王五', '25', '新角色'],
      ]);
      const inventory = payload.nextDb.sheet_inventory as TableSheet;
      expect(inventory.content).toEqual([
        ['row_id', '物品', '数量'],
        ['1', '治疗药水', '3'],
        ['2', '铁剑', '1'],
        ['3', '魔法卷轴', '2'],
      ]);
      // Atomic delta replays exactly to the committed database.
      expect(applyFrameV2Delta(payload.previousDb, payload.delta)).toEqual(payload.nextDb);
      expect(payload.changedSheetKeys).toEqual(['sheet_inventory', 'sheet_protagonist']);

      expect(harness.syncWorldbook).toHaveBeenCalledTimes(1);
      expect(harness.syncWorldbook.mock.calls[0][0]).toMatchObject({
        targetMessageIndex: 1,
        changedSheetKeys: ['sheet_inventory', 'sheet_protagonist'],
      });

      const kinds = harness.progress.map(event => event.kind);
      expect(kinds).toContain('run_start');
      expect(kinds).toContain('plan_ready');
      expect(kinds.filter(kind => kind === 'group_success')).toHaveLength(2);
      expect(kinds).toContain('batch_done');
      expect(kinds.indexOf('commit_start')).toBeGreaterThan(kinds.indexOf('group_success'));
      expect(kinds).toContain('commit_done');
      expect(kinds[kinds.length - 1]).toBe('run_complete');
    } finally {
      engine.dispose();
    }
  });

  it('retries a failed group cleanly from the base database without duplicating edits', async () => {
    const harness = createPorts();
    const chat = makeChat(1);
    let calls = 0;
    const aiComplete = vi.fn(async (): Promise<AiCompletionResponse> => {
      calls += 1;
      if (calls === 1) {
        return {
          text: '',
          toolCalls: [
            {
              id: 'ok-insert',
              name: 'insert_row',
              arguments: JSON.stringify({ sheet: '主角信息表', cells: { 编号: 'AM0003', 姓名: '王五', 年龄: '25', 备注: '新角色' } }),
            },
            { id: 'bad-delete', name: 'delete_row', arguments: { sheet: '主角信息表', row_id: '999' } },
          ],
        };
      }
      return {
        text: '',
        toolCalls: [{
          id: 'retry-insert',
          name: 'insert_row',
          arguments: JSON.stringify({ sheet: '主角信息表', cells: { 编号: 'AM0003', 姓名: '王五', 年龄: '25', 备注: '新角色' } }),
        }],
      };
    });
    const orchestrator = new TableUpdateOrchestrator({
      aiComplete,
      loadCurrentDb: harness.loadCurrentDb,
      saveDbToFloor: harness.saveDbToFloor,
      onProgress: event => harness.progress.push(event),
      defaults: { autoUpdateThreshold: 2, autoUpdateTokenThreshold: 0, tableMaxRetries: 2 },
    });
    const result = await orchestrator.run({
      mode: 'auto',
      targetMessageIndex: 1,
      chat,
      sheetKeys: ['sheet_protagonist'],
      maxRetries: 2,
    });

    expect(result.success).toBe(true);
    expect(aiComplete).toHaveBeenCalledTimes(2);
    const retryEvent = harness.progress.find(event => event.kind === 'group_retry');
    expect(retryEvent?.attempt).toBe(1);
    expect(retryEvent?.error).toContain('未找到 row_id');
    const payload = harness.payloads[0];
    const protagonist = payload.nextDb.sheet_protagonist as TableSheet;
    expect(protagonist.content).toEqual([
      ['row_id', '编号', '姓名', '年龄', '备注'],
      ['1', 'AM0001', '张三', '18', '初登场'],
      ['2', 'AM0002', '李四', '20', null],
      ['3', 'AM0003', '王五', '25', '新角色'],
    ]);
    expect(result.filledSheetKeys).toEqual(['sheet_protagonist']);
    expect(result.changedSheetKeys).toEqual(['sheet_protagonist']);
  });

  it('sends error feedback on retry and records failures after retries are exhausted', async () => {
    const harness = createPorts();
    const chat = makeChat(1);
    const aiComplete = vi.fn(async (): Promise<AiCompletionResponse> => ({
      text: '<tableEdit>\nDELETE FROM 不存在的表 WHERE row_id = 1;\n</tableEdit>',
      toolCalls: [],
    }));
    const orchestrator = new TableUpdateOrchestrator({
      aiComplete,
      loadCurrentDb: harness.loadCurrentDb,
      saveDbToFloor: harness.saveDbToFloor,
      onProgress: event => harness.progress.push(event),
      defaults: { autoUpdateThreshold: 2, autoUpdateTokenThreshold: 0 },
    });
    const result = await orchestrator.run({
      mode: 'auto',
      targetMessageIndex: 1,
      chat,
      sheetKeys: ['sheet_inventory'],
      maxRetries: 2,
    });
    expect(result.success).toBe(false);
    expect(result.failedGroups).toBe(1);
    expect(result.committed).toBe(false);
    expect(harness.saveDbToFloor).not.toHaveBeenCalled();
    expect(aiComplete).toHaveBeenCalledTimes(2);
    const secondRequest = aiComplete.mock.calls[1][0] as AiCompletionRequest;
    expect(secondRequest.messages.some(message => message.content.includes(SQL_ERROR_FEEDBACK_MARKER))).toBe(true);
    expect(harness.progress.some(event => event.kind === 'group_failed')).toBe(true);
  });

  it('supports manual mode with a forced full checkpoint', async () => {
    const harness = createPorts();
    const chat = makeChat(1);
    const aiComplete = vi.fn(async (): Promise<AiCompletionResponse> => ({
      text: '',
      toolCalls: [{
        name: 'insert_row',
        arguments: { sheet: '背包表', cells: { 物品: '魔法卷轴', 数量: '2' } },
      }],
    }));
    const orchestrator = new TableUpdateOrchestrator({
      aiComplete,
      loadCurrentDb: harness.loadCurrentDb,
      saveDbToFloor: harness.saveDbToFloor,
      defaults: { autoUpdateTokenThreshold: 0 },
    });
    const result = await orchestrator.run({
      mode: 'manual',
      targetMessageIndex: 1,
      chat,
      sheetKeys: ['sheet_inventory'],
      range: { startFloor: 1, endFloor: 1 },
      forceCheckpoint: true,
    });
    expect(result.success).toBe(true);
    expect(result.committed).toBe(true);
    expect(result.checkpointWritten).toBe(true);
    expect(result.checkpointReason).toBe('manual');
    const payload = harness.payloads[0];
    expect(payload.checkpoint).toBe(true);
    expect(payload.source).toBe('manual_fill');
    expect(payload.delta.checkpoint?.kind).toBe('full');
    expect(payload.delta.checkpoint?.reason).toBe('manual');
    expect(applyFrameV2Delta(null, payload.delta)).toEqual(payload.nextDb);
  });

  it('aborts cleanly without committing when the AbortSignal fires', async () => {
    const harness = createPorts();
    const chat = makeChat(1);
    const aiComplete = vi.fn((request: AiCompletionRequest) => new Promise<AiCompletionResponse>((_, reject) => {
      const signal = request.signal;
      const fail = (): void => reject((signal as { reason?: unknown } | undefined)?.reason ?? new Error('aborted'));
      if (signal?.aborted) fail();
      else signal?.addEventListener('abort', fail, { once: true });
    }));
    const orchestrator = new TableUpdateOrchestrator({
      aiComplete,
      loadCurrentDb: harness.loadCurrentDb,
      saveDbToFloor: harness.saveDbToFloor,
      onProgress: event => harness.progress.push(event),
      defaults: { autoUpdateTokenThreshold: 0 },
    });
    const controller = new AbortController();
    const runPromise = orchestrator.run({
      mode: 'auto',
      targetMessageIndex: 1,
      chat,
      sheetKeys: ['sheet_inventory'],
    }, controller.signal);
    await vi.waitFor(() => expect(aiComplete).toHaveBeenCalledTimes(1));
    controller.abort();
    await expect(runPromise).rejects.toMatchObject({ name: 'AbortError' });
    expect(harness.saveDbToFloor).not.toHaveBeenCalled();
    expect(harness.progress.some(event => event.kind === 'run_aborted')).toBe(true);
  });

  it('resumes a matching run by skipping completed groups and ignores mismatched state', async () => {
    const harness = createPorts();
    const chat = makeChat(1);
    const aiComplete = vi.fn(async (request: AiCompletionRequest): Promise<AiCompletionResponse> => {
      const userText = request.messages.find(message => message.role === 'user')?.content ?? '';
      if (userText.includes('主角信息表')) {
        return {
          text: '',
          toolCalls: [{ name: 'insert_row', arguments: { sheet: '主角信息表', cells: { 编号: 'AM0003', 姓名: '王五', 年龄: '25', 备注: '新角色' } } }],
        };
      }
      return {
        text: '',
        toolCalls: [{ name: 'insert_row', arguments: { sheet: '背包表', cells: { 物品: '魔法卷轴', 数量: '2' } } }],
      };
    });
    const planBase: TableUpdatePlan = {
      mode: 'auto',
      targetMessageIndex: 1,
      chat,
      sheetKeys: ['sheet_protagonist', 'sheet_inventory'],
      settings: { autoUpdateThreshold: 2, autoUpdateTokenThreshold: 0 },
    };
    const orchestrator = new TableUpdateOrchestrator({
      aiComplete,
      loadCurrentDb: harness.loadCurrentDb,
      saveDbToFloor: harness.saveDbToFloor,
      defaults: { autoUpdateThreshold: 2, autoUpdateTokenThreshold: 0 },
    });
    const first = await orchestrator.run(planBase);
    expect(first.success).toBe(true);
    expect(first.resumeState.completedGroupKeys).toHaveLength(2);

    const firstGroupKey = first.resumeState.completedGroupKeys[0];
    const partialResume: TableFillResumeState = {
      ...first.resumeState,
      completedGroupKeys: [firstGroupKey],
    };
    aiComplete.mockClear();
    harness.saveDbToFloor.mockClear();
    const second = await orchestrator.run({ ...planBase, mode: 'resume', resumeState: partialResume });
    expect(second.success).toBe(true);
    expect(second.skippedGroupKeys).toEqual([firstGroupKey]);
    expect(second.completedGroups).toBe(2);
    expect(aiComplete).toHaveBeenCalledTimes(1);
    expect(second.changedSheetKeys).toEqual(['sheet_inventory']);

    aiComplete.mockClear();
    harness.saveDbToFloor.mockClear();
    const mismatched: TableFillResumeState = { ...first.resumeState, planSignature: 'stale-signature' };
    const third = await orchestrator.run({ ...planBase, mode: 'resume', resumeState: mismatched });
    expect(third.success).toBe(true);
    expect(third.warnings.join('')).toContain('续跑进度与当前计划不匹配');
    expect(aiComplete).toHaveBeenCalledTimes(2);
  });

  it('returns a failure result when no database is available and skips empty plans', async () => {
    const aiComplete = vi.fn(async (): Promise<AiCompletionResponse> => ({ text: '', toolCalls: [] }));
    const saveDbToFloor = vi.fn();
    const orchestrator = new TableUpdateOrchestrator({
      aiComplete,
      loadCurrentDb: () => null,
      saveDbToFloor,
    });
    const noDb = await orchestrator.run({ mode: 'auto', targetMessageIndex: 1, chat: makeChat(1) });
    expect(noDb.success).toBe(false);
    expect(noDb.errors[0]).toContain('未找到当前表格数据');
    expect(saveDbToFloor).not.toHaveBeenCalled();

    const db = createFixtureDatabase();
    const quiet = new TableUpdateOrchestrator({
      aiComplete,
      loadCurrentDb: () => db,
      saveDbToFloor,
      defaults: { autoUpdateThreshold: 2, autoUpdateTokenThreshold: 0 },
    });
    const empty = await quiet.run({
      mode: 'auto',
      targetMessageIndex: 1,
      chat: makeChat(1),
      sheetKeys: ['sheet_empty'],
    });
    expect(empty.success).toBe(true);
    expect(empty.totalGroups).toBe(0);
    expect(empty.skippedSheetKeys).toEqual(['sheet_empty']);
    expect(saveDbToFloor).not.toHaveBeenCalled();
  });

  it('caps concurrency at maxConcurrentGroups across three groups', async () => {
    const db: TableDatabase = {
      mate: makeMate(),
      sheet_protagonist: makeProtagonistSheet({ groupId: '1', batchSize: 1 }),
      sheet_inventory: makeInventorySheet({ groupId: '2', batchSize: 1 }),
      sheet_empty: makeEmptySheet({ groupId: '3', batchSize: 1, updateFrequency: 1 }),
    };
    let active = 0;
    let maxActive = 0;
    const aiComplete = vi.fn(async (request: AiCompletionRequest): Promise<AiCompletionResponse> => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise(resolve => setTimeout(resolve, 10));
      active -= 1;
      const userText = request.messages.find(message => message.role === 'user')?.content ?? '';
      const sheet = userText.includes('空表') ? '空表' : (userText.includes('背包表') ? '背包表' : '主角信息表');
      if (sheet === '空表') return { text: '', toolCalls: [{ name: 'finish_table_update', arguments: { confirmed: true } }] };
      const cells = sheet === '背包表' ? { 物品: '新物品', 数量: '1' } : { 编号: 'AM0009', 姓名: '王五', 年龄: '25', 备注: '新' };
      return { text: '', toolCalls: [{ name: 'insert_row', arguments: { sheet, cells } }] };
    });
    const saveDbToFloor = vi.fn();
    const orchestrator = new TableUpdateOrchestrator({
      aiComplete,
      loadCurrentDb: () => db,
      saveDbToFloor,
      defaults: { maxConcurrentGroups: 2, autoUpdateThreshold: 2, autoUpdateTokenThreshold: 0 },
    });
    const result = await orchestrator.run({ mode: 'auto', targetMessageIndex: 1, chat: makeChat(1) });
    expect(result.success).toBe(true);
    expect(result.totalGroups).toBe(3);
    expect(maxActive).toBe(2);
    expect(saveDbToFloor).toHaveBeenCalledTimes(1);
  });

  it('encodes checkpoint frames only when requested or forced', () => {
    const prev = createFixtureDatabase();
    const next = createFixtureDatabase();
    (next.sheet_inventory as TableSheet).content.push(['3', '魔法卷轴', '2']);
    const delta = encodeFrameV2Delta(prev, next, { forceCheckpoint: true, checkpointReason: 'periodic' });
    expect(delta.checkpoint?.kind).toBe('full');
    const incremental = encodeFrameV2Delta(prev, next, { maxRowPatchesPerSheet: 8 });
    expect(incremental.checkpoint).toBeUndefined();
    expect(applyFrameV2Delta(prev, incremental)).toEqual(next);
    expect(DEFAULT_TABLE_FILL_SCHEDULE_SETTINGS.autoUpdateTokenThreshold).toBeGreaterThan(0);
  });
});

// ── update-scheduler: trigger evaluation ──────────────────────────

describe('update-scheduler: trigger evaluation', () => {
  function makeTriggerDb(): TableDatabase {
    return {
      mate: makeMate(),
      sheet_protagonist: makeProtagonistSheet({ contextDepth: 2, updateFrequency: -1, batchSize: 2 }),
      sheet_inventory: makeInventorySheet({ updateFrequency: 0 }),
    };
  }

  it('evaluates per-sheet frequency, skip floors and opt-out rules', () => {
    const chat = makeChat(2);
    const db = makeTriggerDb();
    const ready = evaluateAutoUpdateTrigger({
      chat,
      database: db,
      settings: { autoUpdateThreshold: 2, autoUpdateFrequency: 1, autoUpdateTokenThreshold: 0 },
    });
    expect(ready.shouldRun).toBe(true);
    expect(ready.reason).toBe('ready');
    expect(ready.totalAiFloors).toBe(2);
    expect(ready.aiMessageIndices).toEqual([1, 3]);
    expect(ready.targetMessageIndex).toBe(3);
    expect(ready.triggeredSheetKeys).toEqual(['sheet_protagonist']);
    const inventoryDecision = ready.sheets.find(sheet => sheet.sheetKey === 'sheet_inventory')!;
    expect(inventoryDecision.shouldUpdate).toBe(false);
    expect(inventoryDecision.skipReason).toBe('opt_out');

    const skipped = evaluateAutoUpdateTrigger({
      chat,
      database: db,
      settings: { autoUpdateThreshold: 2, autoUpdateFrequency: 1, skipUpdateFloors: 1, autoUpdateTokenThreshold: 0 },
      lastFilledAiFloorBySheet: { sheet_protagonist: 1 },
    });
    expect(skipped.shouldRun).toBe(false);
    expect(skipped.reason).toBe('no_triggered_sheets');
    expect(skipped.sheets[0].skipReason).toBe('no_gap');
    expect(skipped.effectiveAiMessageIndices).toEqual([1]);

    const belowFrequency = evaluateAutoUpdateTrigger({
      chat,
      database: db,
      settings: { autoUpdateThreshold: 2, autoUpdateFrequency: 2, autoUpdateTokenThreshold: 0 },
      lastFilledAiFloorBySheet: { sheet_protagonist: 1 },
    });
    expect(belowFrequency.shouldRun).toBe(false);
    expect(belowFrequency.sheets[0].skipReason).toBe('below_frequency');
  });

  it('handles disabled, short chats, missing tables, zero thresholds and token gate', () => {
    const chat = makeChat(2);
    const db = makeTriggerDb();
    expect(evaluateAutoUpdateTrigger({
      chat, database: db, settings: { autoUpdateEnabled: false },
    }).reason).toBe('auto_update_disabled');
    expect(evaluateAutoUpdateTrigger({
      chat: [{ is_user: true, mes: 'hi' }], database: db, settings: { autoUpdateTokenThreshold: 0 },
    }).reason).toBe('chat_too_short');
    expect(evaluateAutoUpdateTrigger({
      chat, database: { mate: makeMate() }, settings: { autoUpdateTokenThreshold: 0 },
    }).reason).toBe('no_tables');

    const noThreshold = evaluateAutoUpdateTrigger({
      chat,
      database: { mate: makeMate(), sheet_protagonist: makeProtagonistSheet({ contextDepth: 0, updateFrequency: 1 }) },
      settings: { autoUpdateThreshold: 0, autoUpdateTokenThreshold: 0 },
    });
    expect(noThreshold.shouldRun).toBe(false);
    expect(noThreshold.sheets[0].skipReason).toBe('disabled_threshold');

    const tokenGated = evaluateAutoUpdateTrigger({
      chat,
      database: db,
      settings: { autoUpdateThreshold: 2, autoUpdateFrequency: 1, autoUpdateTokenThreshold: 100_000 },
    });
    expect(tokenGated.shouldRun).toBe(false);
    expect(tokenGated.reason).toBe('below_token_threshold');
    expect(tokenGated.triggeredSheetKeys).toEqual(['sheet_protagonist']);
    expect(tokenGated.unrecordedTokenEstimate).toBeGreaterThan(0);
    expect(tokenGated.unrecordedTokenEstimate).toBeLessThan(100_000);
  });
});

// ── update-scheduler: debounce, serial queue, chat switch ─────────

describe('update-scheduler: scheduler', () => {
  function baseOptions(runUpdate: TableUpdateSchedulerOptions['runUpdate']) {
    const chat = makeChat(2);
    const db = createFixtureDatabase();
    (db.sheet_inventory as TableSheet).updateConfig.updateFrequency = 0;
    const events: TableSchedulerEvent[] = [];
    const options: TableUpdateSchedulerOptions = {
      runUpdate,
      getChat: () => chat,
      loadDatabase: () => db,
      getLastFilledAiFloorBySheet: () => ({}),
      getSettings: () => ({ autoUpdateThreshold: 2, autoUpdateFrequency: 1, autoUpdateTokenThreshold: 0 }),
      onEvent: event => events.push(event),
    };
    return { chat, db, events, options };
  }

  it('debounces floor increases and runs once after the floor delay', async () => {
    let callback: (() => void) | null = null;
    let scheduledDelay = -1;
    let nextHandle = 0;
    let currentHandle = 0;
    const setTimer = vi.fn((cb: () => void, ms: number) => {
      callback = cb;
      scheduledDelay = ms;
      currentHandle = nextHandle += 1;
      return currentHandle;
    });
    const clearTimer = vi.fn((handle: unknown) => {
      if (handle === currentHandle) callback = null;
    });
    const runUpdate = vi.fn(async (_context: TableSchedulerRunContext) => 'ok');
    const harness = baseOptions(runUpdate);
    const scheduler = new TableUpdateScheduler({
      ...harness.options,
      floorIncreaseDelayMs: 2000,
      debounceMs: 500,
      setTimer,
      clearTimer,
    });
    scheduler.onFloorIncrease();
    scheduler.onFloorIncrease();
    expect(setTimer).toHaveBeenCalledTimes(2);
    expect(clearTimer).toHaveBeenCalledTimes(1);
    expect(scheduledDelay).toBe(2000);
    expect(callback).not.toBeNull();
    const fire = callback!;
    callback = null;
    fire();
    await scheduler.waitForIdle();
    expect(runUpdate).toHaveBeenCalledTimes(1);
    const context = runUpdate.mock.calls[0][0] as TableSchedulerRunContext;
    expect(context.reason).toBe('floor_increase');
    expect(context.chatEpoch).toBe(0);
    expect(context.targetMessageIndex).toBe(3);
    expect(context.trigger.triggeredSheetKeys).toEqual(['sheet_protagonist']);
    expect(context.settings.maxConcurrentGroups).toBe(1);
    expect(harness.events.some(event => event.kind === 'debounce_scheduled')).toBe(true);
    expect(harness.events.some(event => event.kind === 'run_completed')).toBe(true);
  });

  it('serializes updates so runs never overlap', async () => {
    let active = 0;
    let maxActive = 0;
    const resolvers: Array<() => void> = [];
    const runUpdate = vi.fn((_context: TableSchedulerRunContext) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      return new Promise<void>(resolve => {
        resolvers.push(() => {
          active -= 1;
          resolve();
        });
      });
    });
    const harness = baseOptions(runUpdate);
    const scheduler = new TableUpdateScheduler(harness.options);
    const first = scheduler.triggerNow();
    const second = scheduler.triggerNow();
    await vi.waitFor(() => expect(runUpdate).toHaveBeenCalledTimes(1));
    expect(scheduler.isRunning).toBe(true);
    expect(resolvers).toHaveLength(1);
    resolvers[0]();
    await expect(first).resolves.toBe(true);
    await vi.waitFor(() => expect(runUpdate).toHaveBeenCalledTimes(2));
    expect(maxActive).toBe(1);
    expect(resolvers).toHaveLength(2);
    resolvers[1]();
    await expect(second).resolves.toBe(true);
    await scheduler.waitForIdle();
    expect(maxActive).toBe(1);
  });

  it('invalidates stale runs and queued checks on chat switch, then runs on the new epoch', async () => {
    let calls = 0;
    let abortedSignal: AbortSignal | null = null;
    let releaseStarted!: () => void;
    const started = new Promise<void>(resolve => { releaseStarted = resolve; });
    const runUpdate = vi.fn((context: TableSchedulerRunContext) => {
      calls += 1;
      if (calls === 1) {
        return new Promise<string>((_, reject) => {
          abortedSignal = context.signal;
          releaseStarted();
          context.signal.addEventListener('abort', () => {
            const reason = (context.signal as { reason?: unknown }).reason;
            reject(reason ?? new Error('aborted'));
          }, { once: true });
        });
      }
      return Promise.resolve('fresh-run');
    });
    const harness = baseOptions(runUpdate);
    const scheduler = new TableUpdateScheduler(harness.options);
    const first = scheduler.triggerNow();
    const queuedStale = scheduler.triggerNow();
    await started;
    const epochBefore = scheduler.chatEpoch;
    scheduler.onChatChanged();
    expect(scheduler.chatEpoch).toBe(epochBefore + 1);
    expect(abortedSignal?.aborted).toBe(true);
    await expect(first).resolves.toBe(false);
    await expect(queuedStale).resolves.toBe(false);
    expect(runUpdate).toHaveBeenCalledTimes(1);
    expect(harness.events.some(event => event.kind === 'chat_changed')).toBe(true);
    expect(harness.events.filter(event => event.kind === 'run_cancelled_stale').length).toBeGreaterThanOrEqual(2);

    await expect(scheduler.triggerNow()).resolves.toBe(true);
    expect(runUpdate).toHaveBeenCalledTimes(2);
    const freshContext = runUpdate.mock.calls[1][0] as TableSchedulerRunContext;
    expect(freshContext.chatEpoch).toBe(epochBefore + 1);
    expect(freshContext.signal.aborted).toBe(false);
  });

  it('cancels pending debounced checks on chat switch', async () => {
    let callback: (() => void) | null = null;
    const runUpdate = vi.fn(async () => 'ok');
    const scheduler = new TableUpdateScheduler({
      ...baseOptions(runUpdate).options,
      setTimer: (cb: () => void) => { callback = cb; return 1; },
      clearTimer: () => { callback = null; },
    });
    scheduler.onFloorIncrease();
    expect(callback).not.toBeNull();
    scheduler.onChatChanged();
    expect(callback).toBeNull();
    await expect(scheduler.flushDebounce()).resolves.toBe(false);
    expect(runUpdate).not.toHaveBeenCalled();
  });

  it('skips runs without a valid trigger and stops after dispose', async () => {
    const runUpdate = vi.fn(async () => 'ok');
    const harness = baseOptions(runUpdate);
    harness.options.getSettings = () => ({ autoUpdateEnabled: false });
    const scheduler = new TableUpdateScheduler(harness.options);
    await expect(scheduler.triggerNow()).resolves.toBe(false);
    expect(runUpdate).not.toHaveBeenCalled();
    const skipEvent = harness.events.find(event => event.kind === 'trigger_skipped');
    expect(skipEvent?.reason).toBe('auto_update_disabled');

    let callback: (() => void) | null = null;
    const timerScheduler = new TableUpdateScheduler({
      ...baseOptions(runUpdate).options,
      setTimer: (cb: () => void) => { callback = cb; return 1; },
      clearTimer: () => { callback = null; },
    });
    timerScheduler.onFloorIncrease();
    expect(callback).not.toBeNull();
    timerScheduler.dispose();
    expect(callback).toBeNull();
    await expect(timerScheduler.triggerNow()).resolves.toBe(false);
    expect(runUpdate).not.toHaveBeenCalled();
  });
});
