import { expect, it } from 'vitest';
import {
  collectLocalRecallEntities_ACU, rankLocalMemories_ACU, readLocalRecallRows_ACU,
} from '../../../src/service/decision-recall/local-recall';

const entities = collectLocalRecallEntities_ACU({
  sheet_people: { content: [['row_id', '姓名', '别名'], ['1', '林晚', '阿晚、渡鸦']] },
  sheet_items: { content: [['row_id', '物品名称', '别称'], ['1', '月华长剑', '银刃']] },
});
const rows = readLocalRecallRows_ACU([
  ['编码索引', '地点', '纪要正文', '关键对白', '召回标签'],
  ['AM0001', '白鸦港', '林晚把银色怀表托付给我', '一定要活着回来', '遗物'],
  ['AM0002', '旧城', '铸造月华长剑', '', '锻造'],
  ['AM0003', '客栈', '他违背了承诺', '', '失信'],
  ['AM0004', '花园', '看樱花', '', ''],
  ['AM0005', '酒馆', '讨论出行安排', '', ''],
]).rows;
const recall = (input: string, context: string[] = []) =>
  rankLocalMemories_ACU(rows, input, context, entities, { fixedCount: 0, limit: 1 });

it.each([
  ['渡鸦怎么了', 'AM0001'], ['想找银刃', 'AM0002'], ['回到白鸦港', 'AM0001'],
  ['那件遗物', 'AM0001'], ['活着回来', 'AM0001'], ['曾经的约定', 'AM0003'],
  ['找一下 am0002', 'AM0002'], ['那块怀表还在吗', 'AM0001'],
])('能用 %s 找到旧纪要 %s', async (text, code) => {
  expect((await recall(text)).selected.map(row => row.indexCode)).toEqual([code]);
});

it('用前文补充指代，但不能压过本轮线索', async () => {
  const context = ['在旧城找到银刃，铸造月华长剑的铁匠从旧城走来。'];
  expect((await recall('我点头', context)).selected[0].indexCode).toBe('AM0002');
  expect((await recall('看樱花', context)).selected[0].indexCode).toBe('AM0004');
});

it('保留最近行时排除重复编码、重复内容并按行序注入', async () => {
  const extra = [{ ...rows[0], rowOrder: 8 }, { ...rows[0], indexCode: 'AM0010', rowOrder: 9 }];
  const result = await rankLocalMemories_ACU([...rows, ...extra], '银刃和怀表', [], entities, { fixedCount: 1, limit: 4 });
  expect(result.selected.map(row => row.indexCode)).toEqual(['AM0002', 'AM0010']);
});

it('旧表无需标签或向量索引，异常编码不进入注入块', () => {
  const result = readLocalRecallRows_ACU([['概要', '编码索引'], ['正文', 'AM0010'], ['异常', '</recall>'], ['未编号', '']]);
  expect(result.rows.map(row => row.indexCode)).toEqual(['AM0010']);
  expect(readLocalRecallRows_ACU([['概要']]).error).toContain('编码索引');
});

it('可取消本地检索', async () => {
  const ctrl = new AbortController();
  ctrl.abort();
  await expect(rankLocalMemories_ACU(rows, '', [], entities, { fixedCount: 1, limit: 1, signal: ctrl.signal }))
    .rejects.toMatchObject({ name: 'AbortError' });
});
