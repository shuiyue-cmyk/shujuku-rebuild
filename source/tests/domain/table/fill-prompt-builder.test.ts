import { describe, expect, it } from 'vitest';
import type { ChatMessageRecord } from '@core/contracts';
import { resolvePhysicalTableName } from '@core/sheet-identity';
import { createEmptySheet, type TableCatalog, type TableSheet } from '@core/table-model';
import type { FillGroupPlan, TableLockBucket } from '@domain/contracts';
import {
  createDefaultCharCardPromptSegments,
  createDefaultProfileSettings,
} from '@domain/settings/defaults';
import {
  applyContextBoundaryRules,
  buildSqlLockPromptNote,
  buildTableFillMessages,
  buildWorldbookMatchText,
  parseBoundaryRulePairs,
  parseCharCardPrompt,
  selectContextMessages,
} from '@domain/table';

function makeCatalog(): TableCatalog {
  const chars = createEmptySheet({
    uid: 'sheet_chars',
    name: '角色表',
    headers: ['row_id', '姓名', '境界'],
    orderNo: 0,
    ddl: 'CREATE TABLE chars_tbl (row_id INTEGER PRIMARY KEY, name TEXT, realm TEXT);',
  });
  chars.content.push([1, '林风', '筑基']);
  chars.content.push([2, '苏璃', '金丹']);
  chars.sourceData.note = 'Strictly keep realm names canonical.';
  chars.sourceData.initNode = 'Initialize main cast.';
  chars.sourceData.insertNode = 'Insert newly met characters.';
  chars.sourceData.updateNode = 'Update realm on breakthrough.';
  chars.sourceData.deleteNode = 'Delete only when permanently gone.';

  const items = createEmptySheet({
    uid: 'sheet_items',
    name: '道具表',
    headers: ['row_id', '物品', '数量'],
    orderNo: 1,
  });
  items.content.push([7, '灵石', 120]);

  return {
    mate: {
      type: 'chatSheets',
      version: 1,
      updateConfigUiSentinel: -1,
      globalInjectionConfig: {
        readableEntryPlacement: { position: 'at_depth_as_system', depth: 2, order: 10000 },
        wrapperPlacement: { position: 'at_depth_as_system', depth: 2, order: 10000 },
      },
    },
    sheet_chars: chars,
    sheet_items: items,
  };
}

const DEFAULT_GROUP: FillGroupPlan = {
  groupKey: 'batch:1|depth:2',
  sheetKeys: ['sheet_chars', 'sheet_items'],
  batchSize: 1,
  contextDepth: 2,
};

function makeChat(): ChatMessageRecord[] {
  return [
    { name: 'User', is_user: true, mes: 'First user prompt' },
    { name: 'AI', is_user: false, mes: '<thinking>hidden1</thinking><story>AI floor 1</story>' },
    { name: 'Tool', role: 'tool', is_user: false, is_system: false, mes: 'tool output ignored for floor count' },
    { name: 'User', is_user: true, mes: 'Second user prompt' },
    { name: 'AI', is_user: false, mes: '<thinking>hidden2</thinking><story>AI floor 2</story>' },
    { name: 'User', is_user: true, mes: 'Third user prompt' },
    { name: 'AI', is_user: false, mes: '<thinking>hidden3</thinking><story>AI floor 3</story>' },
  ];
}

describe('fill-prompt-builder', () => {
  it('falls back to the full default Chinese SQL prompt and serializes sheets in baseline SQLite commented format', () => {
    const catalog = makeCatalog();
    const physical = new Map<string, string>([
      ['sheet_chars', 'chars_tbl'],
      ['sheet_items', resolvePhysicalTableName('道具表', 'sheet_items')],
    ]);

    const messages = buildTableFillMessages({
      group: DEFAULT_GROUP,
      catalog,
      chat: makeChat(),
      physicalTableNames: physical,
      contextDepth: 1,
      worldbookText: '[Lore] 青云宗位于东荒。',
      extraHint: '只更新本轮突破的境界。',
      characterDescription: '主角是林风。',
    });

    const combined = messages.map(m => m.content).join('\n');
    // Default Chinese SQL segments (baseline DEFAULT_CHAR_CARD_PROMPT_SQL_ACU), no English stub
    expect(combined).not.toContain('UnbirthDB SQL table-fill assistant');
    expect(messages[0]).toEqual({ role: 'system', content: '你是一个助手，负责听从用户的指令完成你的工作' });
    expect(combined).toContain('你是【填表AI】');
    expect(combined).toContain('<thought>');
    expect(combined).toContain('<tableEdit>');
    expect(combined).toContain('## SQL 编写原则');
    expect(combined).toContain('现在开始按此格式执行填表任务。');

    // Baseline SQLite-mode serialization: DDL + `--` guidance + commented tabular rows
    expect(combined).toContain('CREATE TABLE chars_tbl (row_id INTEGER PRIMARY KEY, name TEXT, realm TEXT);');
    expect(combined).toContain('-- SQL 写入时，以上 CREATE TABLE 中的列名是本轮唯一权威');
    expect(combined).toContain('-- SQL 写入必须严格使用本表上方 CREATE TABLE 中的表名 chars_tbl；不得使用其他名称。');
    expect(combined).toContain('-- Note: Strictly keep realm names canonical.');
    expect(combined).toContain('-- INSERT: Insert newly met characters.');
    expect(combined).toContain('-- UPDATE: Update realm on breakthrough.');
    expect(combined).toContain('-- DELETE: Delete only when permanently gone.');
    // INIT is only emitted for empty tables (baseline formatTableForSqliteMode)
    expect(combined).not.toContain('-- INIT:');
    expect(combined).toContain('-- 当前数据 (2 rows)');
    expect(combined).toContain('-- | row_id | name | realm |');
    expect(combined).toContain('-- | 1 | 林风 | 筑基 |');
    expect(combined).toContain('-- | 2 | 苏璃 | 金丹 |');
    expect(combined).toContain('-- | 7 | 灵石 | 120 |');
    // Worldbook & extra hint & character description (via $4/$C/$8 placeholders)
    expect(combined).toContain('[Lore] 青云宗位于东荒。');
    expect(combined).toContain('主角是林风。');
    expect(combined).toContain('只更新本轮突破的境界。');
    // Context depth 1 includes last AI floor + preceding user prompt
    expect(combined).toContain('Third user prompt');
    expect(combined).toContain('AI floor 3');
    expect(combined).not.toContain('First user prompt');
    expect(combined).not.toContain('AI floor 1');
  });

  it('uses charCardPrompt segment arrays with placeholder substitution and appends missing sections', () => {
    const messages = buildTableFillMessages({
      group: DEFAULT_GROUP,
      catalog: makeCatalog(),
      chat: makeChat(),
      contextDepth: 1,
      charCardPrompt: [
        { role: 'SYSTEM', content: 'Custom system for $U ($C)' },
        { role: 'user', content: 'Context:\n$1\n\nTables:\n$0' },
      ],
      userName: '道友甲',
      characterDescription: '修仙世界',
      worldbookText: '世界书条目内容',
      extraHint: '额外说明内容',
    });

    expect(messages[0]).toEqual({ role: 'system', content: 'Custom system for 道友甲 (修仙世界)' });
    expect(messages[1]?.role).toBe('user');
    expect(messages[1]?.content).toContain('AI floor 3');
    expect(messages[1]?.content).toContain('chars_tbl');
    // $4 (worldbook) and $8 (extraHint) were omitted from charCardPrompt -> appended automatically
    expect(messages[2]?.role).toBe('user');
    expect(messages[2]?.content).toContain('世界书条目内容');
    expect(messages[2]?.content).toContain('额外说明内容');
  });

  it('supports string charCardPrompt', () => {
    const messages = buildTableFillMessages({
      group: DEFAULT_GROUP,
      catalog: makeCatalog(),
      chat: makeChat(),
      charCardPrompt: 'Custom string prompt: $0',
    });

    expect(messages[0]?.role).toBe('system');
    expect(messages[0]?.content).toContain('Custom string prompt:');
    expect(messages[0]?.content).toContain('chars_tbl');
    expect(messages[1]?.role).toBe('user');
    expect(messages[1]?.content).toContain('AI floor 3');
  });

  it('supports $0/$1/$4/$6/$8/$9/$U(persona fallback)/$C and {{表名}} placeholders', () => {
    const messages = buildTableFillMessages({
      group: DEFAULT_GROUP,
      catalog: makeCatalog(),
      chat: makeChat(),
      contextDepth: 1,
      charCardPrompt: [
        { role: 'SYSTEM', content: 'User=$U Char=$C Plot=$6 NonDB=$9 Single={{道具表}}' },
        { role: 'user', content: 'WB=$4\nCtx=$1\nTbl=$0\nHint=$8' },
      ],
      userName: '道友甲',
      personaDescription: '穿越者林某',
      characterDescription: '修仙世界',
      worldbookText: '含DB世界书',
      nonDbWorldbookText: '纯非DB世界书',
      lastPlotHistory: '上一轮剧情推进',
      extraHint: '补充说明',
    });

    expect(messages[0]?.content).toContain('User=穿越者林某');
    expect(messages[0]?.content).toContain('Char=修仙世界');
    expect(messages[0]?.content).toContain('Plot=上一轮剧情推进');
    expect(messages[0]?.content).toContain('NonDB=纯非DB世界书');
    expect(messages[0]?.content).toContain('-- | 7 | 灵石 | 120 |');
    expect(messages[1]?.content).toContain('WB=含DB世界书');
    expect(messages[1]?.content).toContain('Hint=补充说明');
  });

  it('slices context by isAiFloor (ignoring tool floors) and honors maxContextMessageIndex', () => {
    const chat = makeChat();

    // contextDepth = 2 should cover AI floor 2 & AI floor 3 (plus preceding user prompt), NOT AI floor 1
    const depth2 = selectContextMessages(chat, { contextDepth: 2 });
    const depth2Text = depth2.map(m => String(m.mes)).join(' | ');
    expect(depth2Text).toContain('Second user prompt');
    expect(depth2Text).toContain('AI floor 2');
    expect(depth2Text).toContain('Third user prompt');
    expect(depth2Text).toContain('AI floor 3');
    expect(depth2Text).not.toContain('AI floor 1');

    // maxContextMessageIndex slices cleanly for catch-up waves
    const wave = selectContextMessages(chat, { contextDepth: 1, maxContextMessageIndex: 4 });
    expect(wave.map(m => m.mes)).toEqual([
      'Second user prompt',
      '<thinking>hidden2</thinking><story>AI floor 2</story>',
    ]);
  });

  it('applies extract and exclude boundary rules and merges tag lists cleanly', () => {
    const raw = '<thinking>secret</thinking><story>Visible <ooc>meta</ooc> text</story>';
    const filtered = applyContextBoundaryRules(
      raw,
      [{ start: '<story>', end: '</story>' }],
      [{ start: '<ooc>', end: '</ooc>' }],
    );
    expect(filtered).toBe('Visible  text');

    expect(
      parseBoundaryRulePairs(
        ['<start>|</end>', { start: '<a>', end: '</a>' }, { start: '<a>', end: '</a>' }],
        'thinking, <ooc>, a',
      ),
    ).toEqual([
      { start: '<start>', end: '</end>' },
      { start: '<a>', end: '</a>' },
      { start: '<thinking>', end: '</thinking>' },
      { start: '<ooc>', end: '</ooc>' },
    ]);

    expect(parseCharCardPrompt('hello')).toBe('hello');
    expect(parseCharCardPrompt('   ')).toBeUndefined();
    expect(parseCharCardPrompt([{ role: 'SYSTEM', content: 'hi' }])).toEqual([{ role: 'SYSTEM', content: 'hi' }]);
  });

  it('filters flight-mode hidden chronicle rows without mutating original catalog', () => {
    const catalog = makeCatalog();
    const chronicle = createEmptySheet({
      uid: 'sheet_chronicle',
      name: '纪要表',
      headers: ['row_id', '事件'],
      orderNo: 2,
    });
    chronicle.content.push([1, '已归纳旧事件'], [2, '当前可见事件']);
    catalog['sheet_chronicle'] = chronicle;

    const messages = buildTableFillMessages({
      group: { groupKey: 'g', sheetKeys: ['sheet_chronicle'], batchSize: 1, contextDepth: 1 },
      catalog,
      chat: makeChat(),
      hiddenChronicleRowIds: ['1'],
    });
    const combined = messages.map(m => m.content).join('\n');
    expect(combined).not.toContain('已归纳旧事件');
    expect(combined).toContain('当前可见事件');
    expect(chronicle.content).toHaveLength(3); // original untouched
  });
});

describe('W9-B P0-10 default Chinese fill prompt on new profile', () => {
  it('seeds sections.charCardPrompt with the full Chinese SQL default segments', () => {
    const profile = createDefaultProfileSettings();
    const segments = profile.sections['charCardPrompt'];
    expect(Array.isArray(segments)).toBe(true);
    const list = segments as readonly { role?: string; content?: string; isMain?: boolean; isMain2?: boolean }[];
    expect(list).toHaveLength(8);
    expect(list[0]).toMatchObject({ role: 'SYSTEM', content: '你是一个助手，负责听从用户的指令完成你的工作' });
    expect(list[1]).toMatchObject({ role: 'assistant' });

    const joined = list.map(seg => String(seg.content ?? '')).join('\n');
    // Placeholder channels the UI displays must all be present in the stored default
    for (const token of ['$U', '$C', '$4', '$1', '$0', '$8']) {
      expect(joined).toContain(token);
    }
    const main = list.find(seg => seg.isMain === true);
    expect(main?.content).toContain('<thought>');
    expect(main?.content).toContain('## SQL 编写原则');
    expect(main?.content).toContain('现在开始按此格式执行填表任务。');
    const tail = list.find(seg => seg.isMain2 === true);
    expect(tail?.content).toContain('<当前表格数据>\n$0\n</当前表格数据>');
    // Prefill segment (verbatim USER_PREFILL_CONTENT_ACU)
    const prefill = list[list.length - 1]?.content ?? '';
    expect(prefill).toContain('"role": "assistant"');
    expect(prefill).toContain('<thinking>我已经完成了思考。');
  });

  it('returns freshly allocated segment copies with no shared references', () => {
    const first = createDefaultCharCardPromptSegments();
    const second = createDefaultCharCardPromptSegments();
    expect(first).not.toBe(second);
    expect(first[0]).not.toBe(second[0]);
    (first as { content: string }[])[0]!.content = 'mutated';
    expect(second[0]!.content).toBe('你是一个助手，负责听从用户的指令完成你的工作');

    const profile = createDefaultProfileSettings();
    expect(profile.sections['charCardPrompt']).not.toBe(createDefaultProfileSettings().sections['charCardPrompt']);
  });

  it('builder falls back to the Chinese default (not an English stub) when charCardPrompt is empty', () => {
    for (const empty of [undefined, '', '   ', []] as const) {
      const messages = buildTableFillMessages({
        group: DEFAULT_GROUP,
        catalog: makeCatalog(),
        chat: makeChat(),
        contextDepth: 1,
        charCardPrompt: empty,
      });
      const combined = messages.map(m => m.content).join('\n');
      expect(combined).toContain('你是【填表AI】');
      expect(combined).toContain('<thought>');
      expect(combined).not.toContain('UnbirthDB SQL table-fill assistant');
      expect(combined).not.toContain('Please output only valid SQLite');
    }
  });
});

function makeChronicleCatalog(rowCount: number): { catalog: TableCatalog; chronicle: ReturnType<typeof createEmptySheet> } {
  const catalog = makeCatalog();
  const chronicle = createEmptySheet({
    uid: 'sheet_chronicle',
    name: '纪要表',
    headers: ['row_id', '编码索引', '事件'],
    orderNo: 2,
  });
  for (let i = 1; i <= rowCount; i += 1) {
    chronicle.content.push([i, `AM${String(i).padStart(4, '0')}`, `纪要事件${String(i).padStart(2, '0')}`]);
  }
  catalog['sheet_chronicle'] = chronicle;
  return { catalog, chronicle };
}

const CHRONICLE_GROUP: FillGroupPlan = {
  groupKey: 'g-chronicle',
  sheetKeys: ['sheet_chronicle'],
  batchSize: 1,
  contextDepth: 1,
};

describe('W9-B TB-04 SQLite prompt format, locks, summary window, worldbook scan', () => {
  it('limits fixed summary sheets to the latest 10 rows by default', () => {
    const { catalog } = makeChronicleCatalog(15);
    const messages = buildTableFillMessages({
      group: CHRONICLE_GROUP,
      catalog,
      chat: makeChat(),
      contextDepth: 1,
    });
    const combined = messages.map(m => m.content).join('\n');
    expect(combined).toContain('-- Note: Showing last 10 of 15 entries (summary table fixed limit).');
    expect(combined).toContain('-- 当前数据 (10 rows)');
    expect(combined).toContain('纪要事件15');
    expect(combined).toContain('纪要事件06');
    expect(combined).not.toContain('纪要事件05');
    // $0 path must not dump the whole unbounded chronicle
    expect(combined).not.toContain('AM0005');
  });

  it('honors explicit sendLatestRows on summary sheets instead of the fixed 10', () => {
    const { catalog, chronicle } = makeChronicleCatalog(15);
    (chronicle.updateConfig as unknown as Record<string, unknown>)['sendLatestRows'] = 3;
    const messages = buildTableFillMessages({
      group: CHRONICLE_GROUP,
      catalog,
      chat: makeChat(),
      contextDepth: 1,
    });
    const combined = messages.map(m => m.content).join('\n');
    expect(combined).toContain('-- Note: Showing last 3 of 15 entries (sendLatestRows=3).');
    expect(combined).toContain('-- 当前数据 (3 rows)');
    expect(combined).toContain('纪要事件15');
    expect(combined).not.toContain('纪要事件12');
  });

  it('sends all visible chronicle rows in flight mode (baseline exception)', () => {
    const { catalog } = makeChronicleCatalog(15);
    const messages = buildTableFillMessages({
      group: CHRONICLE_GROUP,
      catalog,
      chat: makeChat(),
      contextDepth: 1,
      flightModeEnabled: true,
    });
    const combined = messages.map(m => m.content).join('\n');
    expect(combined).not.toContain('summary table fixed limit');
    expect(combined).toContain('-- 当前数据 (15 rows)');
    expect(combined).toContain('纪要事件01');
    expect(combined).toContain('纪要事件15');
  });

  it('windows non-summary sheets by sendLatestRows with the baseline note', () => {
    const catalog = makeCatalog();
    const chars = catalog['sheet_chars'] as TableSheet;
    chars.content.push([3, '陈默', '练气']);
    (chars.updateConfig as unknown as Record<string, unknown>)['sendLatestRows'] = 1;
    const messages = buildTableFillMessages({
      group: { groupKey: 'g', sheetKeys: ['sheet_chars'], batchSize: 1, contextDepth: 1 },
      catalog,
      chat: makeChat(),
      contextDepth: 1,
    });
    const combined = messages.map(m => m.content).join('\n');
    expect(combined).toContain('-- Note: Showing last 1 of 3 entries (sendLatestRows=1).');
    expect(combined).toContain('-- | 3 | 陈默 | 练气 |');
    expect(combined).not.toContain('林风');
  });

  it('emits -- [锁定] soft-constraint comments for locked rows, columns, and cells', () => {
    const catalog = makeCatalog();
    const bucket: TableLockBucket = {
      v: 2,
      rowIds: ['1'],
      colNames: ['境界'],
      cells: [['2', '姓名']],
    };
    const messages = buildTableFillMessages({
      group: { groupKey: 'g', sheetKeys: ['sheet_chars'], batchSize: 1, contextDepth: 1 },
      catalog,
      chat: makeChat(),
      contextDepth: 1,
      lockBucketsBySheetKey: { sheet_chars: bucket },
    });
    const combined = messages.map(m => m.content).join('\n');
    expect(combined).toContain('-- [锁定] 用户已锁定以下目标，请勿在 SQL 中修改它们（违规修改会被系统自动回滚）：');
    expect(combined).toContain('--   锁定行（禁止 UPDATE/DELETE）：row_id ∈ [1]');
    expect(combined).toContain('--   锁定列（禁止修改该列任何值）：「境界」');
    expect(combined).toContain('--   锁定单元格（禁止修改）：(row_id=2, 列「姓名」)');
  });

  it('emits a special-index lock line and no lock note when nothing is locked', () => {
    const { catalog, chronicle: sheet } = makeChronicleCatalog(3);
    expect(buildSqlLockPromptNote('sheet_chronicle', sheet)).toBe('');
    expect(buildSqlLockPromptNote('sheet_chronicle', sheet, {})).toBe('');

    const messages = buildTableFillMessages({
      group: CHRONICLE_GROUP,
      catalog,
      chat: makeChat(),
      contextDepth: 1,
      specialIndexLocksBySheetKey: { sheet_chronicle: true },
    });
    const combined = messages.map(m => m.content).join('\n');
    expect(combined).toContain('-- [锁定] 用户已锁定以下目标，请勿在 SQL 中修改它们（违规修改会被系统自动回滚）：');
    expect(combined).toContain('--   特殊索引锁定（禁止修改编码列「编码索引」）');
  });

  it('formats empty sheets with INIT guidance and the baseline empty marker', () => {
    const catalog = makeCatalog();
    const items = catalog['sheet_items'] as TableSheet;
    items.content.length = 1; // headers only
    items.sourceData.initNode = 'Initialize empty inventory.';
    const messages = buildTableFillMessages({
      group: { groupKey: 'g', sheetKeys: ['sheet_items'], batchSize: 1, contextDepth: 1 },
      catalog,
      chat: makeChat(),
      contextDepth: 1,
    });
    const combined = messages.map(m => m.content).join('\n');
    expect(combined).toContain('-- INIT: Initialize empty inventory.');
    expect(combined).toContain('-- (该表格为空，请进行初始化。)');
  });

  it('buildWorldbookMatchText scans the full fill context window, not max(2, depth*2) messages', () => {
    const chat: ChatMessageRecord[] = [
      { name: 'User', is_user: true, mes: 'u1-早期用户' },
      { name: 'AI', is_user: false, mes: 'a1-早期AI' },
      { name: 'Tool', role: 'tool', is_user: false, is_system: false, mes: 'tool-x' },
      { name: 'Tool', role: 'tool', is_user: false, is_system: false, mes: 'tool-y' },
      { name: 'User', is_user: true, mes: 'u2-窗口内关键词' },
      { name: 'AI', is_user: false, mes: 'a2-窗口内AI' },
      { name: 'Tool', role: 'tool', is_user: false, is_system: false, mes: 'tool-z' },
      { name: 'User', is_user: true, mes: 'u3' },
      { name: 'AI', is_user: false, mes: 'a3-最新AI' },
    ];

    // Depth-2 window spans 5 messages (incl. tool floor) — wider than the
    // old last-max(2, 2*2)=4 raw messages, which would drop u2.
    const depth2 = buildWorldbookMatchText(chat, { contextDepth: 2 });
    expect(depth2).toContain('u2-窗口内关键词');
    expect(depth2).toContain('tool-z');
    expect(depth2).toContain('a3-最新AI');
    expect(depth2).not.toContain('u1-早期用户');

    // Default depth (3 AI floors) reaches back to the first user floor.
    const defaultDepth = buildWorldbookMatchText(chat);
    expect(defaultDepth).toContain('u1-早期用户');
    expect(defaultDepth).toContain('a1-早期AI');
  });
});
