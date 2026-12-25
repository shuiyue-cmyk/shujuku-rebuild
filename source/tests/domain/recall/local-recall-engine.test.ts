import { describe, expect, it } from 'vitest';
import { createEmptySheet, type TableCatalog, type TableRow } from '@core/table-model';
import {
  extractEntityAliasesFromCatalog,
  readChronicleRowsFromCatalog,
  runLocalChronicleRecall,
} from '@domain/recall';

function makeCatalog(sheets: Record<string, { name: string; content: TableRow[]; orderNo?: number }>): TableCatalog {
  const catalog: TableCatalog = {
    mate: {
      type: 'chatSheets',
      version: 1,
      updateConfigUiSentinel: -1,
      globalInjectionConfig: {
        readableEntryPlacement: { position: 'at_depth_as_system', depth: 2, order: 10000 },
        wrapperPlacement: { position: 'at_depth_as_system', depth: 2, order: 10000 },
      },
    },
  };

  let idx = 0;
  for (const [key, def] of Object.entries(sheets)) {
    const sheet = createEmptySheet({
      uid: key,
      name: def.name,
      orderNo: def.orderNo ?? idx,
    });
    sheet.content = def.content;
    catalog[key] = sheet;
    idx += 1;
  }
  return catalog;
}

describe('local-recall-engine', () => {
  describe('readChronicleRowsFromCatalog', () => {
    it('supports Chinese and English column header variants', () => {
      const catalogCn = makeCatalog({
        sheet_summary: {
          name: '剧情纪要',
          content: [
            ['row_id', '索引编码', '概述', '详细纪要', '关键台词', '召回锚点', '时段', '场所'],
            ['r1', 'AM0001', '初遇林小月', '两人在山道避雨', '「你叫什么名字？」', '初遇, 山道', '第一天傍晚', '青云山道'],
          ],
        },
      });
      const resCn = readChronicleRowsFromCatalog(catalogCn);
      expect(resCn.error).toBeUndefined();
      expect(resCn.sheetKey).toBe('sheet_summary');
      expect(resCn.rows).toHaveLength(1);
      expect(resCn.rows[0]).toMatchObject({
        rowIndex: 0,
        rowId: 'r1',
        indexCode: 'AM0001',
        summary: '初遇林小月',
        chronicle: '两人在山道避雨',
        dialogue: '「你叫什么名字？」',
        recallTags: '初遇, 山道',
        timeSpan: '第一天傍晚',
        location: '青云山道',
      });

      const catalogEn = makeCatalog({
        sheet_chronicle: {
          name: 'Chronicle Log',
          content: [
            ['row_id', 'index_code', 'summary', 'chronicle', 'key_dialogue', 'recall_tags', 'time_span', 'location'],
            ['r2', 'EV0002', 'Oath at harbor', 'They swore to return.', 'Never forget.', 'oath, harbor', 'Day 2', 'Port'],
            ['r3', 'EV0003', '', '', '', '', 'Day 3', 'Empty'], // skipped: no content
            ['r4', 'BAD<CODE>', 'Invalid code', 'Body', '', '', '', ''], // skipped: invalid code
          ],
        },
      });
      const resEn = readChronicleRowsFromCatalog(catalogEn);
      expect(resEn.error).toBeUndefined();
      expect(resEn.rows).toHaveLength(1);
      expect(resEn.rows[0]?.indexCode).toBe('EV0002');
    });

    it('reports diagnostics for missing table, missing header, missing index column, or missing content columns', () => {
      expect(readChronicleRowsFromCatalog(null).error).toContain('没有找到纪要表');
      expect(readChronicleRowsFromCatalog(makeCatalog({
        sheet_chars: { name: '人物表', content: [['row_id', '姓名'], ['r1', '林小月']] },
      })).error).toContain('没有找到纪要表');

      expect(readChronicleRowsFromCatalog(makeCatalog({
        sheet_empty: { name: '纪要表', content: [] },
      })).error).toContain('没有表头');

      expect(readChronicleRowsFromCatalog(makeCatalog({
        sheet_nocode: { name: '纪要表', content: [['row_id', '概要'], ['r1', '内容']] },
      })).error).toContain('缺少编码索引列');

      expect(readChronicleRowsFromCatalog(makeCatalog({
        sheet_nocontent: { name: '纪要表', content: [['row_id', '编码索引', '地点'], ['r1', 'AM0001', '客栈']] },
      })).error).toContain('没有可检索的内容列');
    });
  });

  describe('extractEntityAliasesFromCatalog', () => {
    it('extracts normalized names and aliases from non-chronicle tables while excluding placeholders', () => {
      const catalog = makeCatalog({
        sheet_summary: {
          name: '纪要表',
          content: [
            ['row_id', '编码索引', '概要', '纪要'],
            ['r1', 'AM0001', '茶馆交谈', '林小月出现'],
          ],
        },
        sheet_chars: {
          name: '人物表',
          content: [
            ['row_id', '姓名', '别名', '称号'],
            ['c1', '林小月', '阿月, 寒星', '青云剑主'],
            ['c2', '未知', '暂无, 无名', '不明'],
          ],
        },
        sheet_items: {
          name: '物品表',
          content: [
            ['row_id', '物品', 'alias'],
            ['i1', '玄霜玉佩', '玉佩; 寒玉'],
          ],
        },
      });

      const tokens = extractEntityAliasesFromCatalog(catalog, 'sheet_summary');
      expect(tokens).toContain('林小月');
      expect(tokens).toContain('阿月');
      expect(tokens).toContain('寒星');
      expect(tokens).toContain('青云剑主');
      expect(tokens).toContain('玄霜玉佩');
      expect(tokens).toContain('寒玉');
      expect(tokens).not.toContain('未知');
      expect(tokens).not.toContain('暂无');
      expect(tokens).not.toContain('无名');
      expect(tokens).not.toContain('不明');
    });
  });

  describe('runLocalChronicleRecall', () => {
    it('boosts entity hits via alias mapping from character table', () => {
      const catalog = makeCatalog({
        sheet_chars: {
          name: '人物表',
          content: [
            ['row_id', '姓名', '别名'],
            ['c1', '林小月', '阿月, 寒星'],
          ],
        },
        sheet_summary: {
          name: '纪要表',
          content: [
            ['row_id', '编码索引', '概要', '纪要', '召回标签'],
            ['r1', 'AM0001', '客栈饮茶', '掌柜端上了上好的龙井茶。', '客栈, 饮茶'],
            ['r2', 'AM0002', '阿月留下的字条', '窗台上放着一封写有寒星落款的信。', '字条'],
            ['r3', 'AM0003', '集市买粮', '采购了一批干粮和盐巴。', '集市'],
          ],
        },
      });

      const res = runLocalChronicleRecall({
        userInput: '我想去找林小月确认那件事',
        catalog,
        fixedCount: 0,
        maxRecallCount: 5,
      });

      expect(res.error).toBeUndefined();
      expect(res.hits.length).toBeGreaterThanOrEqual(1);
      expect(res.hits[0]?.row.indexCode).toBe('AM0002');
      expect(res.hits[0]?.reasons.some(r => r.includes('林小月→阿月') || r.includes('林小月→寒星'))).toBe(true);
    });

    it('expands concept synonyms and weights recallTags highest', () => {
      const catalog = makeCatalog({
        sheet_summary: {
          name: '纪要表',
          content: [
            ['row_id', '编码索引', '概要', '纪要', '召回标签'],
            ['r1', 'AM0001', '雨夜谈话', '两人在走廊里讨论了明天的行程安排。', '雨夜'],
            ['r2', 'AM0002', '昔日誓言', '在祠堂前立下了守护彼此的誓言。', '誓言'],
            ['r3', 'AM0003', '山林狩猎', '打到了两只野兔。', '狩猎'],
          ],
        },
      });

      const res = runLocalChronicleRecall({
        userInput: '她还记得当初的约定吗',
        catalog,
        fixedCount: 0,
        maxRecallCount: 5,
      });

      expect(res.error).toBeUndefined();
      expect(res.hits).toHaveLength(1);
      expect(res.hits[0]?.row.indexCode).toBe('AM0002');
      expect(res.hits[0]?.reasons.some(r => r.includes('约定关联誓言'))).toBe(true);
    });

    it('weights recallTags higher than chronicle body for the same term', () => {
      const catalog = makeCatalog({
        sheet_summary: {
          name: '纪要表',
          content: [
            ['row_id', '编码索引', '概要', '纪要', '召回标签'],
            ['r1', 'AM0001', '日常整理', '整理了旧书柜，顺便擦拭了角落里的青铜钥匙。', '日常'],
            ['r2', 'AM0002', '旧物现身', '发现了隐藏的密室入口。', '青铜钥匙'],
          ],
        },
      });

      const res = runLocalChronicleRecall({
        userInput: '青铜钥匙',
        catalog,
        fixedCount: 0,
        maxRecallCount: 5,
      });

      const hit1 = res.hits.find(h => h.row.indexCode === 'AM0001');
      const hit2 = res.hits.find(h => h.row.indexCode === 'AM0002');
      expect(hit1).toBeDefined();
      expect(hit2).toBeDefined();
      expect(hit2!.score).toBeGreaterThan(hit1!.score);
    });

    it('always pins the latest 5 rows and caps additional scored hits at maxRecallCount (20), ordered chronologically', () => {
      const topics = [
        '青云剑宗', '黑风峡谷', '翡翠商行', '玄铁矿脉', '紫竹书院',
        '寒鸦渡口', '赤焰火山', '白鹿原野', '沧海遗迹', '金陵皇城',
        '南疆蛊寨', '北境雪堡', '东海蓬莱', '西漠古城', '忘川酒馆',
        '玲珑宝塔', '鬼市黑店', '天机阁楼', '断魂石桥', '落霞古寺',
        '珊瑚渔村', '幽兰秘境', '铁血镖局', '听雨长廊', '星罗棋局',
        '千机工坊', '碧波湖心', '残阳荒漠', '凌霄仙殿', '浮生药庐',
        '终局之战', '归途风雪', '重逢酒肆', '暗夜潜行', '黎明破晓',
      ];
      const rows: TableRow[] = [['row_id', '编码索引', '概要', '纪要', '召回标签']];
      for (let i = 1; i <= 35; i += 1) {
        const code = `AM${String(i).padStart(4, '0')}`;
        const topic = topics[i - 1] ?? `事件${i}`;
        const tag = i <= 30 ? `密信${i}` : `终章${i}`;
        rows.push([
          `r${i}`,
          code,
          `${topic}出现星陨石异象`,
          `在${topic}深入查探并发现了全新的星陨石碎片线索与当地旧闻。`,
          tag,
        ]);
      }

      const catalog = makeCatalog({
        sheet_summary: { name: '纪要表', content: rows },
      });

      const res = runLocalChronicleRecall({
        userInput: '调查星陨石的下落',
        catalog,
      });

      expect(res.error).toBeUndefined();
      const pinned = res.hits.filter(h => h.pinned);
      const nonPinned = res.hits.filter(h => !h.pinned);

      expect(pinned.map(h => h.row.indexCode)).toEqual([
        'AM0031',
        'AM0032',
        'AM0033',
        'AM0034',
        'AM0035',
      ]);
      expect(nonPinned.length).toBeLessThanOrEqual(20);
      expect(nonPinned.length).toBe(20);
      expect(res.hits).toHaveLength(25);

      // Chronicle ascending order
      for (let i = 1; i < res.hits.length; i += 1) {
        expect(res.hits[i]!.row.rowIndex).toBeGreaterThan(res.hits[i - 1]!.row.rowIndex);
      }
    });

    it('boosts exact index code mentions to score >= 100 with 编码命中 reason', () => {
      const catalog = makeCatalog({
        sheet_summary: {
          name: '纪要表',
          content: [
            ['row_id', '编码索引', '概要', '纪要'],
            ['r1', 'AM0001', '毫无关系的事', '完全不同内容'],
            ['r2', 'AM0002', '最新一条', '固定最新'],
          ],
        },
      });

      const res = runLocalChronicleRecall({
        userInput: '请回顾 AM0001 的细节',
        catalog,
        fixedCount: 1,
        maxRecallCount: 5,
      });

      const hit = res.hits.find(h => h.row.indexCode === 'AM0001');
      expect(hit).toBeDefined();
      expect(hit!.score).toBeGreaterThanOrEqual(100);
      expect(hit!.reasons[0]).toBe('编码命中');
    });

    it('throws AbortError immediately when signal is already aborted', () => {
      const controller = new AbortController();
      controller.abort();

      const catalog = makeCatalog({
        sheet_summary: {
          name: '纪要表',
          content: [
            ['row_id', '编码索引', '概要'],
            ['r1', 'AM0001', '测试'],
          ],
        },
      });

      expect(() =>
        runLocalChronicleRecall({
          userInput: '测试',
          catalog,
          signal: controller.signal,
        }),
      ).toThrow(/abort/i);
    });
  });
});
