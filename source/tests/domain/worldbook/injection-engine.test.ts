import { describe, expect, it } from 'vitest';
import { createEmptySheet, type TableCatalog, type TableSheet } from '../../../src/core/table-model';
import { WorldbookInjectionEngine } from '../../../src/domain/worldbook';
import { createMockHost, makeEntry } from './test-helpers';

function makeCatalog(sheets: Record<string, TableSheet>): TableCatalog {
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
    ...sheets,
  };
}

describe('worldbook/injection-engine', () => {
  it('skips row_id col 0 and hiddenPhysicalColumns (direct name and DDL-mapped)', () => {
    const sheet = createEmptySheet({
      uid: 's-1',
      name: '角色表',
      headers: ['row_id', '姓名', '秘密', '备注', 'HP'],
      ddl: `CREATE TABLE characters (
        row_id TEXT PRIMARY KEY,
        char_name TEXT, -- 姓名
        secret_note TEXT, -- 秘密
        memo TEXT, -- 备注
        hp INTEGER -- HP
      );`,
    });
    sheet.sourceData.hiddenPhysicalColumns = ['secret_note', '备注'];
    sheet.content.push(['r1', 'Alice', 'Royal Spy', 'Heroine', 100]);

    const { host } = createMockHost();
    const engine = new WorldbookInjectionEngine({ host });
    const projected = engine.projectSheetForWorldbook(sheet);

    expect(projected.headers).toEqual(['姓名', 'HP']);
    expect(projected.rowIds).toEqual(['r1']);
    expect(projected.rows).toEqual([['Alice', 100]]);
  });

  it('renders splitByRow entries plus extraIndex entry respecting exportConfig', () => {
    const sheet = createEmptySheet({
      uid: 's-npcs',
      name: 'NPC表',
      headers: ['row_id', '名字', '阵营', '秘密'],
      orderNo: 1,
    });
    sheet.sourceData.hiddenPhysicalColumns = ['秘密'];
    sheet.content.push(['r1', 'Bob', 'Guild', 'Hidden1']);
    sheet.content.push(['r2', 'Eve', 'Empire', 'Hidden2']);
    sheet.exportConfig.enabled = true;
    sheet.exportConfig.injectIntoWorldbook = true;
    sheet.exportConfig.splitByRow = true;
    sheet.exportConfig.entryName = 'NPC档案';
    sheet.exportConfig.entryType = 'keyword';
    sheet.exportConfig.keywords = '';
    sheet.exportConfig.preventRecursion = true;
    sheet.exportConfig.injectionTemplate = '【{{名字}}】隶属{{阵营}}';
    sheet.exportConfig.extraIndexEnabled = true;
    sheet.exportConfig.extraIndexEntryName = 'NPC总览';
    sheet.exportConfig.extraIndexColumns = ['名字', '秘密']; // 秘密 is hidden and must stay excluded
    sheet.exportConfig.entryPlacement = { position: 'at_depth_as_system', depth: 3, order: 200 };
    sheet.exportConfig.extraIndexPlacement = { position: 'before_char', depth: 0, order: 150 };

    const { host } = createMockHost();
    const engine = new WorldbookInjectionEngine({ host });
    const drafts = engine.renderSheetEntries(sheet);

    expect(drafts).toHaveLength(3);
    expect(drafts[0]?.comment).toBe('TavernDB-ACU-NPC档案-Bob');
    expect(drafts[0]?.content).toBe('【Bob】隶属Guild');
    expect(drafts[0]?.constant).toBe(false);
    expect(drafts[0]?.keys).toEqual(['Bob']);
    expect(drafts[0]?.preventRecursion).toBe(true);

    expect(drafts[1]?.comment).toBe('TavernDB-ACU-NPC档案-Eve');
    expect(drafts[1]?.content).toBe('【Eve】隶属Empire');

    const indexDraft = drafts[2]!;
    expect(indexDraft.comment).toBe('TavernDB-ACU-NPC总览');
    expect(indexDraft.content).toContain('| 名字 |');
    expect(indexDraft.content).not.toContain('秘密');
    expect(indexDraft.content).not.toContain('Hidden1');
    expect(indexDraft.position).toBe('before_char');
    expect(indexDraft.order).toBe(150);
  });

  it('allocates collision-free orders and consecutive order blocks', () => {
    const { host } = createMockHost();
    const engine = new WorldbookInjectionEngine({ host });
    const used = new Set<number>([100, 101, 103]);

    expect(engine.allocOrder(used, 100)).toBe(102);
    expect(used.has(102)).toBe(true);

    const blockStart = engine.allocConsecutiveOrderBlock(used, 100, 3);
    expect(blockStart).toBe(104);
    expect(used.has(104)).toBe(true);
    expect(used.has(105)).toBe(true);
    expect(used.has(106)).toBe(true);
  });

  it('diff-syncs catalog: creates, updates, deletes stale managed entries, and preserves user entries', async () => {
    const userEntry = makeEntry({
      uid: 1,
      comment: '用户世界观设定',
      content: '绝对不要修改或删除',
      order: 10000,
      enabled: true,
      constant: true,
    });
    const staleManaged = makeEntry({
      uid: 2,
      comment: 'TavernDB-ACU-旧表',
      content: 'old table',
      order: 10001,
      raw: { udbManaged: true, udbIsolationKey: '' },
    });
    const existingManaged = makeEntry({
      uid: 3,
      comment: 'TavernDB-ACU-物品表',
      content: 'outdated content',
      order: 10002,
      constant: true,
      enabled: true,
      position: 'at_depth_as_system',
      depth: 2,
      preventRecursion: true,
      excludeRecursion: true,
      raw: { udbManaged: true, udbIsolationKey: '' },
    });

    const { host, state } = createMockHost({
      books: {
        MainBook: [userEntry, staleManaged, existingManaged],
      },
    });
    const engine = new WorldbookInjectionEngine({ host });

    const itemsSheet = createEmptySheet({
      uid: 's-items',
      name: '物品表',
      headers: ['row_id', '名称', '数量'],
      orderNo: 1,
    });
    itemsSheet.content.push(['r1', '药水', 3]);
    itemsSheet.exportConfig.enabled = true;
    itemsSheet.exportConfig.entryName = '物品表';

    const questsSheet = createEmptySheet({
      uid: 's-quests',
      name: '任务表',
      headers: ['row_id', '任务名', '状态'],
      orderNo: 2,
    });
    questsSheet.content.push(['r1', '讨伐史莱姆', '进行中']);
    questsSheet.exportConfig.enabled = true;
    questsSheet.exportConfig.entryName = '任务表';

    const catalog = makeCatalog({
      sheet_items: itemsSheet,
      sheet_quests: questsSheet,
    });

    const result = await engine.syncCatalogToWorldbook(catalog, 'MainBook');
    expect(result.ok).toBe(true);
    expect(result.updated).toBe(1);
    expect(result.created).toBe(1);
    expect(result.deleted).toBe(1);

    const finalEntries = state.books.get('MainBook')!;
    expect(finalEntries.find(e => e.uid === 1)).toEqual(userEntry);
    expect(finalEntries.find(e => e.uid === 2)).toBeUndefined();

    const updatedItems = finalEntries.find(e => e.comment === 'TavernDB-ACU-物品表')!;
    expect(updatedItems.content).toContain('药水');
    expect(updatedItems.order).not.toBe(userEntry.order);

    const createdQuests = finalEntries.find(e => e.comment === 'TavernDB-ACU-任务表')!;
    expect(createdQuests.content).toContain('讨伐史莱姆');
  });

  it('disables generated entries when suppressInGreeting is true', async () => {
    const { host, state } = createMockHost({
      books: { MainBook: [] },
    });
    const engine = new WorldbookInjectionEngine({ host });

    const sheet = createEmptySheet({
      uid: 's-1',
      name: '状态表',
      headers: ['row_id', '状态'],
    });
    sheet.content.push(['r1', '正常']);
    sheet.exportConfig.enabled = true;
    sheet.exportConfig.entryName = '状态表';

    const catalog = makeCatalog({ sheet_status: sheet });
    const res = await engine.syncCatalogToWorldbook(catalog, 'MainBook', { suppressInGreeting: true });
    expect(res.ok).toBe(true);
    expect(res.created).toBe(1);

    const entries = state.books.get('MainBook')!;
    expect(entries).toHaveLength(1);
    expect(entries[0]?.enabled).toBe(false);
  });

  it('deletes only DB-generated entries matching isolationKey in deleteAllGeneratedEntries', async () => {
    const { host, state } = createMockHost({
      books: {
        MainBook: [
          makeEntry({ uid: 1, comment: '用户条目' }),
          makeEntry({ uid: 2, comment: 'TavernDB-ACU-slotA-表1', raw: { udbManaged: true, udbIsolationKey: 'slotA' } }),
          makeEntry({ uid: 3, comment: 'TavernDB-ACU-slotB-表1', raw: { udbManaged: true, udbIsolationKey: 'slotB' } }),
        ],
      },
    });
    const engine = new WorldbookInjectionEngine({ host });

    const deletedCount = await engine.deleteAllGeneratedEntries('MainBook', 'slotA');
    expect(deletedCount).toBe(1);

    const remaining = state.books.get('MainBook')!;
    expect(remaining.map(e => e.uid)).toEqual([1, 3]);
  });

  it('skips empty tables, supports $1 template safely without $& expansion, and exports special tables + combined Wrapper/ReadableDataTable', async () => {
    const { host, state } = createMockHost({ books: { MainBook: [] } });
    const engine = new WorldbookInjectionEngine({ host });

    const emptySheet = createEmptySheet({ uid: 's-empty', name: '空表', headers: ['row_id', '字段'] });
    emptySheet.exportConfig.enabled = true;
    expect(engine.renderSheetEntries(emptySheet)).toHaveLength(0);

    const outline = createEmptySheet({ uid: 's-out', name: '大纲表', headers: ['row_id', '章节'] });
    outline.content.push([1, '第一章 $& 原样']);
    outline.exportConfig.enabled = true;
    outline.exportConfig.sqlInjectionTemplate = '<outline>\n$1\n</outline>';

    const summary = createEmptySheet({ uid: 's-sum', name: '总结表', headers: ['row_id', '编码索引', '内容'] });
    summary.content.push([1, 'AM0001', '初入宗门']);
    summary.exportConfig.enabled = true;
    summary.exportConfig.extraIndexEnabled = true;

    const persons = createEmptySheet({ uid: 's-per', name: '重要人物表', headers: ['row_id', '姓名', '身份'] });
    persons.content.push([1, '林风', '主角']);
    persons.exportConfig.enabled = true;

    const normal = createEmptySheet({ uid: 's-norm', name: '背包表', headers: ['row_id', '物品'] });
    normal.content.push([1, '飞剑']);
    normal.exportConfig.enabled = true;

    const catalog = makeCatalog({
      sheet_empty: emptySheet,
      sheet_outline: outline,
      sheet_summary: summary,
      sheet_persons: persons,
      sheet_normal: normal,
    });

    const res = await engine.syncCatalogToWorldbook(catalog, 'MainBook', {
      outlineEntryEnabled: false,
      includeCombinedReadableExport: true,
    });
    expect(res.ok).toBe(true);

    const entries = state.books.get('MainBook')!;
    const comments = entries.map(e => e.comment);
    expect(comments).not.toContain('TavernDB-ACU-空表');
    expect(comments).toContain('TavernDB-ACU-OutlineTable');
    expect(entries.find(e => e.comment === 'TavernDB-ACU-OutlineTable')?.enabled).toBe(false);
    expect(entries.find(e => e.comment === 'TavernDB-ACU-OutlineTable')?.content).toContain('第一章 $& 原样');
    expect(comments).toContain('TavernDB-ACU-MemoryStart');
    expect(comments).toContain('总结条目1');
    expect(comments).toContain('TavernDB-ACU-MemoryEnd');
    expect(comments).toContain('TavernDB-ACU-CustomExport-纪要索引');
    expect(comments).toContain('TavernDB-ACU-PersonsHeader');
    expect(comments).toContain('重要人物条目1');
    expect(comments).toContain('TavernDB-ACU-ImportantPersonsIndex');
    expect(comments).toContain('TavernDB-ACU-WrapperStart');
    expect(comments).toContain('TavernDB-ACU-ReadableDataTable');
    expect(comments).toContain('TavernDB-ACU-WrapperEnd');
  });
});
