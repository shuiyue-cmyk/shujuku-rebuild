import { expect, it } from 'vitest';
import { compactFillSheetReplace_ACU } from '../../../src/service/table/sheet-diff-operations';
import type { Sheet_ACU, TableDataObject_ACU } from '../../../src/shared/models/table-data';

function setup() {
  const sheet = {
    uid: 'summary', name: '纪要表', sourceData: {}, updateConfig: {}, exportConfig: {}, orderNo: 0,
    content: [['row_id', '纪要', '编码'], ...Array.from({ length: 10 }, (_, i) => [String(i + 1), '内容', null])],
  } as Sheet_ACU;
  const state = { sheet_a: sheet } as TableDataObject_ACU;
  const next: Sheet_ACU = JSON.parse(JSON.stringify(sheet));
  next.content[10][2] = 'AM0010';
  return { state, next, compact: () => compactFillSheetReplace_ACU(state, {
    kind: 'sheet_replace', sheetKey: 'sheet_a', sheet: next, reason: 'system',
  }) };
}

it('编号列保留原文和空值，生成行操作不修改来源', () => {
  const { state, next, compact } = setup();
  next.content[10][1] = null;
  const patches = compact();
  next.content[10][2] = '后来的改动';
  expect(patches).toEqual([{ kind: 'row_upsert', sheetKey: 'sheet_a', rowId: '10', cells: ['10', null, 'AM0010'] }]);
  expect(state.sheet_a.content[10]).toEqual(['10', '内容', null]);
});

it.each([
  ['改名', (s: Sheet_ACU) => { s.name = '改名'; }],
  ['改列', (s: Sheet_ACU) => { s.content[0][2] = '新列'; }],
  ['乱序', (s: Sheet_ACU) => { [s.content[1], s.content[2]] = [s.content[2], s.content[1]]; }],
  ['缺少模板行', (s: Sheet_ACU) => { s.content.push(['11', '种子', null]); }],
  ['删除行', (s: Sheet_ACU) => { s.content.splice(2, 1); }],
  ['重号', (s: Sheet_ACU) => { s.content[1][0] = '2'; }],
  ['行宽不同', (s: Sheet_ACU) => { s.content[1].pop(); }],
  ['批量重排编号', (s: Sheet_ACU) => { s.content.slice(1).forEach(row => { row[2] = 'AM' + row[0]; }); }],
] as const)('%s 时保持整表操作', (_, mutate) => {
  const { next, compact } = setup();
  mutate(next);
  expect(compact()).toBeNull();
});

it('同名表可能触发接管，保持整表操作', () => {
  const { state, next, compact } = setup();
  state.sheet_b = { ...next, uid: 'other' };
  expect(compact()).toBeNull();
});
