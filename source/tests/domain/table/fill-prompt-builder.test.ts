import { describe, expect, it } from 'vitest';
import type { ChatMessageRecord } from '@core/contracts';
import { resolvePhysicalTableName } from '@core/sheet-identity';
import { createEmptySheet, type TableCatalog } from '@core/table-model';
import type { FillGroupPlan } from '@domain/contracts';
import {
  applyContextBoundaryRules,
  buildTableFillMessages,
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
  it('builds fallback SQL system instructions and serializes all target sheets with rows, row_ids, DDL, and sourceData nodes', () => {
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

    expect(messages).toHaveLength(2);
    expect(messages[0]?.role).toBe('system');
    expect(messages[0]?.content).toContain('<tableEdit>');

    const userContent = messages[1]?.content ?? '';
    // Target sheet metadata & DDL & existing rows with row_id
    expect(userContent).toContain('### Table: 角色表 (sheet_chars)');
    expect(userContent).toContain('Physical table name: chars_tbl');
    expect(userContent).toContain('CREATE TABLE chars_tbl');
    expect(userContent).toContain('[1,"林风","筑基"]');
    expect(userContent).toContain('[2,"苏璃","金丹"]');
    expect(userContent).toContain('### Table: 道具表 (sheet_items)');
    expect(userContent).toContain('[7,"灵石",120]');
    // All sourceData guidance fields
    expect(userContent).toContain('note: Strictly keep realm names canonical.');
    expect(userContent).toContain('initNode: Initialize main cast.');
    expect(userContent).toContain('insertNode: Insert newly met characters.');
    expect(userContent).toContain('updateNode: Update realm on breakthrough.');
    expect(userContent).toContain('deleteNode: Delete only when permanently gone.');
    // Worldbook & extra hint & character description
    expect(userContent).toContain('[Lore] 青云宗位于东荒。');
    expect(userContent).toContain('主角是林风。');
    expect(userContent).toContain('只更新本轮突破的境界。');
    // Context depth 1 includes last AI floor + preceding user prompt
    expect(userContent).toContain('Third user prompt');
    expect(userContent).toContain('AI floor 3');
    expect(userContent).not.toContain('First user prompt');
    expect(userContent).not.toContain('AI floor 1');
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
    expect(messages[1]?.content).toContain('sheet_chars');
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
    expect(messages[0]?.content).toContain('sheet_chars');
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
    expect(messages[0]?.content).toContain('### Table: 道具表 (sheet_items)');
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
