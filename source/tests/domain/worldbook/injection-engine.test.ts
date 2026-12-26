import { describe, expect, it } from 'vitest';
import { createEmptySheet, type TableCatalog, type TableSheet } from '../../../src/core/table-model';
import { WorldbookInjectionEngine } from '../../../src/domain/worldbook';
import {
  decodeCatalogCompact,
  encodeCatalogCompact,
  getFixedPlacementDefaultsForTable,
} from '../../../src/infra/persistence/codec';
import { createMockHost, makeEntry } from './test-helpers';

function stripExportKeys(sheet: TableSheet, keys: readonly string[]): void {
  const cfg = sheet.exportConfig as unknown as Record<string, unknown>;
  for (const key of keys) {
    delete cfg[key];
  }
}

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
    // PW-33: the combined readable export + wrapper trio are created by
    // default on sync (1 quest entry + WrapperStart/ReadableDataTable/WrapperEnd).
    expect(result.created).toBe(4);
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
    // PW-33 default combined export: main entry + wrapper trio.
    expect(res.created).toBe(4);

    const entries = state.books.get('MainBook')!;
    expect(entries).toHaveLength(4);
    expect(entries.every(e => e.enabled === false)).toBe(true);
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

  it('restores legacy summary/persons 3-deep ordering, <过往记忆> wrapper, and bracket-alias person keys', () => {
    const { host } = createMockHost({ books: { MainBook: [] } });
    const engine = new WorldbookInjectionEngine({ host });

    const summary = createEmptySheet({ uid: 's-sum', name: '总结表', headers: ['row_id', '编码索引', '内容'] });
    summary.content.push([1, 'AM0001', '初入宗门']);
    summary.content.push([2, 'AM0002', '下山历练']);
    summary.exportConfig.enabled = true;
    summary.exportConfig.entryPlacement = { position: 'at_depth_as_system', depth: 4, order: 200 };
    summary.exportConfig.fixedEntryPlacement = { position: 'at_depth_as_system', depth: 4, order: 200 };
    summary.exportConfig.fixedIndexPlacement = { position: 'before_char', depth: 0, order: 999 };

    const summaryDrafts = engine.renderSheetEntries(summary);
    const start = summaryDrafts.find(d => d.raw.udbRole === 'memory_start')!;
    const rows = summaryDrafts.filter(d => d.raw.udbRole === 'row');
    const end = summaryDrafts.find(d => d.raw.udbRole === 'memory_end')!;
    expect(start.order).toBe(199);
    expect(rows.map(r => r.order)).toEqual([200, 200]);
    expect(end.order).toBe(201);
    expect(start.content).toContain('<过往记忆>');
    expect(start.content).toContain('# 总结表');
    expect(start.content).toContain('| 编码索引 | 内容 |');
    expect(end.content).toBe('</过往记忆>');
    expect(start.constant).toBe(false);
    expect(start.keys).toEqual(['AM']);
    expect(end.keys).toEqual(['AM']);
    expect(start.position).toBe('before_char');

    const persons = createEmptySheet({ uid: 's-per', name: '重要人物表', headers: ['row_id', '姓名', '身份'] });
    persons.content.push([1, '张三（少年）', '弟子']);
    persons.content.push([2, '李四(重伤)', '长老']);
    persons.exportConfig.enabled = true;
    persons.exportConfig.entryPlacement = { position: 'at_depth_as_system', depth: 2, order: 300 };
    persons.exportConfig.fixedEntryPlacement = { position: 'at_depth_as_system', depth: 2, order: 300 };

    const personDrafts = engine.renderSheetEntries(persons);
    const header = personDrafts.find(d => d.raw.udbRole === 'persons_header')!;
    const personRows = personDrafts.filter(d => d.raw.udbRole === 'row');
    const index = personDrafts.find(d => d.raw.udbRole === 'persons_index')!;
    expect(header.order).toBe(299);
    expect(personRows.map(r => r.order)).toEqual([300, 300]);
    expect(index.order).toBe(301);
    expect(header.content).toContain('# 重要人物表');
    expect(header.content).toContain('| 姓名 | 身份 |');
    expect(personRows[0]?.content).toBe('| 张三（少年） | 弟子 |');
    expect(personRows[0]?.keys).toEqual(['张三（少年）', '张三']);
    expect(personRows[1]?.keys).toEqual(['李四(重伤)', '李四']);
    expect(index.content).toContain('# 以下是之前剧情中登场过的角色');
    expect(index.content).toContain('| 张三（少年） |');
    expect(index.keys).toEqual(['TavernDB-ACU-ImportantPersonsIndex-Key']);
  });

  it('does not duplicate bare-TT legacy summary/person entries on re-sync and preserves Agent entries', async () => {
    const { host, state } = createMockHost({
      books: {
        MainBook: [
          makeEntry({ uid: 11, comment: '总结条目1', content: 'stale summary', keys: ['AM0001'], order: 1 }),
          makeEntry({ uid: 12, comment: '重要人物条目1', content: 'stale person', keys: ['林风'], order: 2 }),
          makeEntry({ uid: 13, comment: 'TavernDB-ACU-AgentWorldbookConfig', content: '{}', constant: true, enabled: true, order: 3 }),
        ],
      },
    });
    const engine = new WorldbookInjectionEngine({ host });

    const summary = createEmptySheet({ uid: 's-sum', name: '总结表', headers: ['row_id', '编码索引', '内容'] });
    summary.content.push([1, 'AM0001', '初入宗门']);
    summary.exportConfig.enabled = true;
    const persons = createEmptySheet({ uid: 's-per', name: '重要人物表', headers: ['row_id', '姓名', '身份'] });
    persons.content.push([1, '林风', '主角']);
    persons.exportConfig.enabled = true;
    const catalog = makeCatalog({ sheet_summary: summary, sheet_persons: persons });

    const first = await engine.syncCatalogToWorldbook(catalog, 'MainBook');
    expect(first.ok).toBe(true);
    expect(first.created).toBeGreaterThan(0);

    let entries = state.books.get('MainBook')!;
    expect(entries.filter(e => e.comment === '总结条目1')).toHaveLength(1);
    expect(entries.filter(e => e.comment === '重要人物条目1')).toHaveLength(1);
    expect(entries.find(e => e.comment === '总结条目1')?.uid).toBe(11);
    expect(entries.find(e => e.comment === '重要人物条目1')?.uid).toBe(12);
    // Agent config entry must survive table sync untouched.
    expect(entries.find(e => e.uid === 13)?.comment).toBe('TavernDB-ACU-AgentWorldbookConfig');

    const second = await engine.syncCatalogToWorldbook(catalog, 'MainBook');
    expect(second.created).toBe(0);
    entries = state.books.get('MainBook')!;
    expect(entries.filter(e => e.comment === '总结条目1')).toHaveLength(1);
    expect(entries.filter(e => e.comment === '重要人物条目1')).toHaveLength(1);
  });

  it('keeps extraIndex entries when injectIntoWorldbook is false and appends default content for placeholder-less templates', () => {
    const { host } = createMockHost({ books: { MainBook: [] } });
    const engine = new WorldbookInjectionEngine({ host });

    const sheet = createEmptySheet({ uid: 's-npcs', name: 'NPC表', headers: ['row_id', '名字', '阵营'], orderNo: 1 });
    sheet.content.push(['r1', 'Bob', 'Guild']);
    sheet.exportConfig.enabled = true;
    sheet.exportConfig.injectIntoWorldbook = false;
    sheet.exportConfig.entryName = 'NPC档案';
    sheet.exportConfig.extraIndexEnabled = true;
    sheet.exportConfig.extraIndexEntryName = 'NPC总览';
    sheet.exportConfig.extraIndexColumns = ['名字'];

    const drafts = engine.renderSheetEntries(sheet);
    expect(drafts.map(d => d.comment)).toEqual(['TavernDB-ACU-NPC总览']);

    const templated = createEmptySheet({ uid: 's-tpl', name: '物品表', headers: ['row_id', '名称'], orderNo: 2 });
    templated.content.push(['r1', '飞剑']);
    templated.exportConfig.enabled = true;
    templated.exportConfig.entryName = '物品表';
    templated.exportConfig.injectionTemplate = '固定前缀没有任何占位符';
    const tplDrafts = engine.renderSheetEntries(templated);
    expect(tplDrafts[0]?.content).toContain('固定前缀没有任何占位符');
    expect(tplDrafts[0]?.content).toContain('# 物品表');
    expect(tplDrafts[0]?.content).toContain('飞剑');
  });

  it('excludes Flight Mode hidden chronicle rows from worldbook export', async () => {
    const { host, state } = createMockHost({ books: { MainBook: [] } });
    const engine = new WorldbookInjectionEngine({ host });

    const chronicle = createEmptySheet({ uid: 's-chron', name: '纪要表', headers: ['row_id', '编码索引', '内容'] });
    chronicle.content.push(['h1', 'AM0001', '隐藏纪要正文']);
    chronicle.content.push(['h2', 'AM0002', '可见纪要正文']);
    chronicle.exportConfig.enabled = true;
    chronicle.exportConfig.entryName = '纪要表';
    const catalog = makeCatalog({ sheet_chronicle: chronicle });

    const res = await engine.syncCatalogToWorldbook(catalog, 'MainBook', {
      hiddenChronicleRowIds: ['h1'],
    });
    expect(res.ok).toBe(true);
    const entries = state.books.get('MainBook')!;
    const allContent = entries.map(e => e.content).join('\n');
    expect(allContent).not.toContain('隐藏纪要正文');
    expect(allContent).toContain('可见纪要正文');
  });

  it('scopes deleteAllGeneratedEntries to the default slot unless "*" is given', async () => {
    const { host, state } = createMockHost({
      books: {
        MainBook: [
          makeEntry({ uid: 1, comment: '用户条目' }),
          makeEntry({ uid: 2, comment: 'TavernDB-ACU-默认表', raw: { udbManaged: true, udbIsolationKey: '' } }),
          makeEntry({ uid: 3, comment: 'ACU-[slotA]-TavernDB-ACU-表1', raw: { udbManaged: true, udbIsolationKey: 'slotA' } }),
          makeEntry({ uid: 4, comment: 'TavernDB-ACU-AgentWorldbookConfig', content: '{}' }),
        ],
      },
    });
    const engine = new WorldbookInjectionEngine({ host });

    // Default slot: removes the unisolated table entry and the (unisolated)
    // Agent config, but keeps the slotA entry.
    expect(await engine.deleteAllGeneratedEntries('MainBook')).toBe(2);
    expect(state.books.get('MainBook')!.map(e => e.uid)).toEqual([1, 3]);

    expect(await engine.deleteAllGeneratedEntries('MainBook', '*')).toBe(1);
    expect(state.books.get('MainBook')!.map(e => e.uid)).toEqual([1]);
  });

  it('logs and skips summary/persons sheets missing their key column instead of stamping shared keywords', () => {
    const { host } = createMockHost({ books: { MainBook: [] } });
    const engine = new WorldbookInjectionEngine({ host });

    const summary = createEmptySheet({ uid: 's-sum', name: '总结表', headers: ['row_id', '内容'] });
    summary.content.push([1, '无编码正文']);
    summary.exportConfig.enabled = true;
    summary.exportConfig.keywords = '共享关键词';
    expect(engine.renderSheetEntries(summary)).toEqual([]);

    const persons = createEmptySheet({ uid: 's-per', name: '重要人物表', headers: ['row_id', '编号', '身份'] });
    persons.content.push([1, '001', '弟子']);
    persons.exportConfig.enabled = true;
    expect(engine.renderSheetEntries(persons)).toEqual([]);
  });

  it('resolves legacy per-table fixed defaults when fixed placements are missing', () => {
    const { host } = createMockHost({ books: { MainBook: [] } });
    const engine = new WorldbookInjectionEngine({ host });

    const summary = createEmptySheet({ uid: 's-sum', name: '总结表', headers: ['row_id', '编码索引', '内容'] });
    summary.content.push([1, 'AM0001', '初入宗门']);
    summary.exportConfig.enabled = true;
    stripExportKeys(summary, ['fixedEntryPlacement', 'fixedIndexPlacement']);
    const summaryDrafts = engine.renderSheetEntries(summary);
    const summaryRow = summaryDrafts.find(d => d.raw.udbRole === 'row')!;
    expect(summaryRow.order).toBe(99987);
    expect(summaryRow.depth).toBe(9999);
    expect(summaryRow.position).toBe('at_depth_as_system');
    const memoryStart = summaryDrafts.find(d => d.raw.udbRole === 'memory_start')!;
    expect(memoryStart.order).toBe(99986);
    expect(memoryStart.depth).toBe(9999);

    const persons = createEmptySheet({ uid: 's-per', name: '重要人物表', headers: ['row_id', '姓名', '身份'] });
    persons.content.push([1, '林风', '主角']);
    persons.exportConfig.enabled = true;
    stripExportKeys(persons, ['fixedEntryPlacement', 'fixedIndexPlacement']);
    const personDrafts = engine.renderSheetEntries(persons);
    const personRow = personDrafts.find(d => d.raw.udbRole === 'row')!;
    expect(personRow.order).toBe(99983);
    expect(personRow.depth).toBe(10000);
    const personsHeader = personDrafts.find(d => d.raw.udbRole === 'persons_header')!;
    expect(personsHeader.order).toBe(99982);
    const personsIndex = personDrafts.find(d => d.raw.udbRole === 'persons_index')!;
    expect(personsIndex.order).toBe(99984);

    const outline = createEmptySheet({ uid: 's-out', name: '总体大纲', headers: ['row_id', '章节'] });
    outline.content.push([1, '第一章']);
    outline.exportConfig.enabled = true;
    stripExportKeys(outline, ['fixedEntryPlacement', 'fixedIndexPlacement']);
    const outlineDrafts = engine.renderSheetEntries(outline);
    expect(outlineDrafts[0]?.order).toBe(99985);
    expect(outlineDrafts[0]?.depth).toBe(9998);
    expect(outlineDrafts[0]?.position).toBe('at_depth_as_system');
  });

  it('honors explicit fixed placements verbatim and fills only missing fields', () => {
    const { host } = createMockHost({ books: { MainBook: [] } });
    const engine = new WorldbookInjectionEngine({ host });

    const summary = createEmptySheet({ uid: 's-sum', name: '总结表', headers: ['row_id', '编码索引', '内容'] });
    summary.content.push([1, 'AM0001', '初入宗门']);
    summary.exportConfig.enabled = true;
    // Flat 10000 here is an explicit present placement: must not be overridden.
    summary.exportConfig.fixedEntryPlacement = { position: 'at_depth_as_system', depth: 2, order: 10000 };
    const flatRow = engine.renderSheetEntries(summary).find(d => d.raw.udbRole === 'row')!;
    expect(flatRow.order).toBe(10000);
    expect(flatRow.depth).toBe(2);

    // Partial placement: order honored, position/depth from the per-table default.
    summary.exportConfig.fixedEntryPlacement = { order: 4242 } as TableSheet['exportConfig']['fixedEntryPlacement'];
    const partialRow = engine.renderSheetEntries(summary).find(d => d.raw.udbRole === 'row')!;
    expect(partialRow.order).toBe(4242);
    expect(partialRow.depth).toBe(9999);
    expect(partialRow.position).toBe('at_depth_as_system');
  });

  it('resolves global-table defaults when entry placement is missing and names extra indexes by table', () => {
    const { host } = createMockHost({ books: { MainBook: [] } });
    const engine = new WorldbookInjectionEngine({ host });

    const global = createEmptySheet({ uid: 's-g', name: '全局表', headers: ['row_id', '状态'] });
    global.content.push([1, '平静']);
    global.exportConfig.enabled = true;
    stripExportKeys(global, ['entryPlacement']);
    const globalDrafts = engine.renderSheetEntries(global);
    expect(globalDrafts[0]?.order).toBe(99981);
    expect(globalDrafts[0]?.position).toBe('before_character_definition');
    expect(globalDrafts[0]?.depth).toBe(2);

    const npc = createEmptySheet({ uid: 's-npc', name: 'NPC表', headers: ['row_id', '名字'] });
    npc.content.push(['r1', 'Bob']);
    npc.exportConfig.enabled = true;
    npc.exportConfig.entryName = 'NPC档案';
    npc.exportConfig.extraIndexEnabled = true;
    npc.exportConfig.extraIndexEntryName = '';
    npc.exportConfig.extraIndexColumns = ['名字'];
    const npcDrafts = engine.renderSheetEntries(npc);
    expect(npcDrafts.map(d => d.comment)).toContain('TavernDB-ACU-NPC表-索引');
  });

  it('falls back to legacy global placements for the combined readable export when mate config is missing', async () => {
    const { host, state } = createMockHost({ books: { MainBook: [] } });
    const engine = new WorldbookInjectionEngine({ host });

    const normal = createEmptySheet({ uid: 's-norm', name: '背包表', headers: ['row_id', '物品'] });
    normal.content.push([1, '飞剑']);
    normal.exportConfig.enabled = true;
    const catalog = makeCatalog({ sheet_normal: normal });
    (catalog.mate as unknown as { globalInjectionConfig?: unknown }).globalInjectionConfig = undefined;

    const res = await engine.syncCatalogToWorldbook(catalog, 'MainBook', {
      includeCombinedReadableExport: true,
    });
    expect(res.ok).toBe(true);
    const entries = state.books.get('MainBook')!;
    const readable = entries.find(e => e.comment === 'TavernDB-ACU-ReadableDataTable')!;
    expect(readable.order).toBe(99981);
    expect(readable.position).toBe('before_character_definition');
    const wrapperStart = entries.find(e => e.comment === 'TavernDB-ACU-WrapperStart')!;
    expect(wrapperStart.order).toBe(99980);
    expect(wrapperStart.position).toBe('before_character_definition');
  });
});

describe('per-table fixed placement defaults & codec decode (W6-D #41)', () => {
  it('maps special tables to their exact d681465c fixed defaults', () => {
    expect(getFixedPlacementDefaultsForTable('全局数据表')).toEqual({
      entry: { position: 'before_character_definition', depth: 2, order: 99981 },
      index: { position: 'before_character_definition', depth: 2, order: 99982 },
    });
    expect(getFixedPlacementDefaultsForTable('全局表')).toEqual(
      getFixedPlacementDefaultsForTable('全局数据表'),
    );
    expect(getFixedPlacementDefaultsForTable('总结表')).toEqual({
      entry: { position: 'at_depth_as_system', depth: 9999, order: 99987 },
      index: { position: 'at_depth_as_system', depth: 9999, order: 99988 },
    });
    expect(getFixedPlacementDefaultsForTable('纪要表')).toEqual(
      getFixedPlacementDefaultsForTable('总结表'),
    );
    expect(getFixedPlacementDefaultsForTable('总体大纲')).toEqual({
      entry: { position: 'at_depth_as_system', depth: 9998, order: 99985 },
      index: { position: 'at_depth_as_system', depth: 9998, order: 99986 },
    });
    expect(getFixedPlacementDefaultsForTable('重要人物表')).toEqual({
      entry: { position: 'at_depth_as_system', depth: 10000, order: 99983 },
      index: { position: 'at_depth_as_system', depth: 10000, order: 99984 },
    });
    expect(getFixedPlacementDefaultsForTable('任意表')).toEqual({
      entry: { position: 'at_depth_as_system', depth: 2, order: 99990 },
      index: { position: 'at_depth_as_system', depth: 2, order: 99991 },
    });
  });

  it('decodes legacy compact frames missing fixed placements to per-table defaults', () => {
    const global = createEmptySheet({ uid: 's-g', name: '全局数据表', headers: ['row_id', '状态'] });
    global.content.push([1, '平静']);
    const catalog = makeCatalog({ sheet_global: global });
    const compact = encodeCatalogCompact(catalog);
    const compactSheet = compact.sheets[0]!;
    const exportRecord = compactSheet.exportConfig as unknown as Record<string, unknown>;
    delete exportRecord['fixedEntryPlacement'];
    delete exportRecord['fixedIndexPlacement'];
    delete exportRecord['extraIndexEntryName'];

    const decoded = decodeCatalogCompact(compact).sheet_global as TableSheet;
    expect(decoded.exportConfig.fixedEntryPlacement).toEqual({
      position: 'before_character_definition',
      depth: 2,
      order: 99981,
    });
    expect(decoded.exportConfig.fixedIndexPlacement).toEqual({
      position: 'before_character_definition',
      depth: 2,
      order: 99982,
    });
    expect(decoded.exportConfig.extraIndexEntryName).toBe('全局数据表-索引');
  });

  it('honors explicit compact placements verbatim and fills only missing fields', () => {
    const summary = createEmptySheet({ uid: 's-sum', name: '总结表', headers: ['row_id', '编码索引', '内容'] });
    summary.content.push([1, 'AM0001', '初入宗门']);
    summary.exportConfig.fixedEntryPlacement = { position: 'before_char', depth: 7, order: 31337 };
    const catalog = makeCatalog({ sheet_summary: summary });
    const decoded = decodeCatalogCompact(encodeCatalogCompact(catalog)).sheet_summary as TableSheet;
    expect(decoded.exportConfig.fixedEntryPlacement).toEqual({
      position: 'before_char',
      depth: 7,
      order: 31337,
    });

    const compact2 = encodeCatalogCompact(catalog);
    const export2 = compact2.sheets[0]!.exportConfig as unknown as Record<string, unknown>;
    export2['fixedEntryPlacement'] = { order: 777 };
    const decoded2 = decodeCatalogCompact(compact2).sheet_summary as TableSheet;
    expect(decoded2.exportConfig.fixedEntryPlacement).toEqual({
      position: 'at_depth_as_system',
      depth: 9999,
      order: 777,
    });
  });
});

describe('W10-B P0-17/PW-33 worldbook export regressions', () => {
  it('P0-17 resolves a column-name keyword per row (编码索引 -> AM codes) and names 纪要索引 with the legacy CustomExport form', () => {
    const { host } = createMockHost({ books: { MainBook: [] } });
    const engine = new WorldbookInjectionEngine({ host });

    const chronicle = createEmptySheet({
      uid: 's-chron',
      name: '纪要表',
      headers: ['row_id', '编码索引', '时间跨度', '概览'],
    });
    chronicle.content.push(['r1', 'AM0001', '2026-01-01', '开局']);
    chronicle.content.push(['r2', 'AM0002，AM0003', '2026-01-02', '转折']);
    chronicle.content.push(['r3', '', '2026-01-03', '无编码行']);
    chronicle.exportConfig.enabled = true;
    chronicle.exportConfig.splitByRow = true;
    chronicle.exportConfig.entryName = '纪要';
    chronicle.exportConfig.entryType = 'keyword';
    chronicle.exportConfig.keywords = '编码索引';
    chronicle.exportConfig.extraIndexEnabled = true;
    chronicle.exportConfig.extraIndexEntryName = '纪要索引';
    chronicle.exportConfig.extraIndexColumns = ['编码索引', '概览'];

    const drafts = engine.renderSheetEntries(chronicle);
    const rowDrafts = drafts.filter(d => d.raw.udbRole === 'row');
    // Empty-code keyword row is skipped (legacy), codes split on Chinese commas.
    expect(rowDrafts).toHaveLength(2);
    expect(rowDrafts[0]?.keys).toEqual(['AM0001']);
    expect(rowDrafts[1]?.keys).toEqual(['AM0002', 'AM0003']);
    for (const draft of drafts) {
      expect(draft.keys).not.toContain('编码索引');
    }
    const indexDraft = drafts.find(d => d.raw.udbRole === 'extra_index')!;
    expect(indexDraft.comment).toBe('TavernDB-ACU-CustomExport-纪要索引');
  });

  it('P0-17 keeps non-column keywords literal alongside resolved column values', () => {
    const { host } = createMockHost({ books: { MainBook: [] } });
    const engine = new WorldbookInjectionEngine({ host });

    const sheet = createEmptySheet({
      uid: 's-mixed',
      name: '事件表',
      headers: ['row_id', '编码索引', '标题'],
    });
    sheet.content.push(['r1', 'AM0010,AM0011', '出事了']);
    sheet.exportConfig.enabled = true;
    sheet.exportConfig.splitByRow = true;
    sheet.exportConfig.entryName = '事件';
    sheet.exportConfig.entryType = 'keyword';
    sheet.exportConfig.keywords = '编码索引，共同词';

    const drafts = engine.renderSheetEntries(sheet);
    expect(drafts).toHaveLength(1);
    expect(drafts[0]?.keys).toEqual(['AM0010', 'AM0011', '共同词']);
  });

  it('PW-33 special sheets still export when generic exportConfig.enabled is false, generic sheets do not', () => {
    const { host } = createMockHost({ books: { MainBook: [] } });
    const engine = new WorldbookInjectionEngine({ host });

    const outline = createEmptySheet({ uid: 's-out', name: '总体大纲', headers: ['row_id', '章节'] });
    outline.content.push([1, '第一章']);
    outline.exportConfig.enabled = false;
    const outlineDrafts = engine.renderSheetEntries(outline);
    expect(outlineDrafts.map(d => d.comment)).toContain('TavernDB-ACU-OutlineTable');

    const summary = createEmptySheet({ uid: 's-sum', name: '总结表', headers: ['row_id', '编码索引', '内容'] });
    summary.content.push([1, 'AM0001', '初入宗门']);
    summary.exportConfig.enabled = false;
    const summaryDrafts = engine.renderSheetEntries(summary);
    expect(summaryDrafts.map(d => d.comment)).toContain('TavernDB-ACU-MemoryStart');
    expect(summaryDrafts.map(d => d.comment)).toContain('总结条目1');
    expect(summaryDrafts.map(d => d.comment)).toContain('TavernDB-ACU-MemoryEnd');
    expect(summaryDrafts.find(d => d.raw.udbRole === 'row')?.keys).toEqual(['AM0001']);

    const persons = createEmptySheet({ uid: 's-per', name: '重要人物表', headers: ['row_id', '姓名', '身份'] });
    persons.content.push([1, '林风', '主角']);
    persons.exportConfig.enabled = false;
    const personDrafts = engine.renderSheetEntries(persons);
    expect(personDrafts.map(d => d.comment)).toContain('重要人物条目1');
    expect(personDrafts.map(d => d.comment)).toContain('TavernDB-ACU-ImportantPersonsIndex');

    const chronicle = createEmptySheet({ uid: 's-chron', name: '纪要表', headers: ['row_id', '编码索引', '内容'] });
    chronicle.content.push(['r1', 'AM0001', '开局纪要']);
    chronicle.exportConfig.enabled = false;
    chronicle.exportConfig.splitByRow = true;
    chronicle.exportConfig.entryName = '纪要';
    chronicle.exportConfig.entryType = 'keyword';
    chronicle.exportConfig.keywords = '编码索引';
    const chronicleDrafts = engine.renderSheetEntries(chronicle);
    expect(chronicleDrafts).toHaveLength(1);
    expect(chronicleDrafts[0]?.keys).toEqual(['AM0001']);

    const generic = createEmptySheet({ uid: 's-gen', name: 'NPC表', headers: ['row_id', '名字'] });
    generic.content.push(['r1', 'Bob']);
    generic.exportConfig.enabled = false;
    expect(engine.renderSheetEntries(generic)).toEqual([]);
  });

  it('PW-33 combined readable export + wrapper trio are generated by default and omitted only on explicit false', async () => {
    const buildCatalog = (): TableCatalog => {
      const normal = createEmptySheet({ uid: 's-norm', name: '背包表', headers: ['row_id', '物品'] });
      normal.content.push([1, '飞剑']);
      normal.exportConfig.enabled = true;
      return makeCatalog({ sheet_normal: normal });
    };

    const defaultHost = createMockHost({ books: { MainBook: [] } });
    const defaultEngine = new WorldbookInjectionEngine({ host: defaultHost.host });
    const defaultRes = await defaultEngine.syncCatalogToWorldbook(buildCatalog(), 'MainBook');
    expect(defaultRes.ok).toBe(true);
    const defaultComments = defaultHost.state.books.get('MainBook')!.map(e => e.comment);
    expect(defaultComments).toContain('TavernDB-ACU-WrapperStart');
    expect(defaultComments).toContain('TavernDB-ACU-ReadableDataTable');
    expect(defaultComments).toContain('TavernDB-ACU-WrapperEnd');
    expect(defaultHost.state.books.get('MainBook')!
      .find(e => e.comment === 'TavernDB-ACU-ReadableDataTable')?.content).toContain('飞剑');

    const optedOutHost = createMockHost({ books: { MainBook: [] } });
    const optedOutEngine = new WorldbookInjectionEngine({ host: optedOutHost.host });
    const optedOutRes = await optedOutEngine.syncCatalogToWorldbook(buildCatalog(), 'MainBook', {
      includeCombinedReadableExport: false,
    });
    expect(optedOutRes.ok).toBe(true);
    const optedOutComments = optedOutHost.state.books.get('MainBook')!.map(e => e.comment);
    expect(optedOutComments).not.toContain('TavernDB-ACU-ReadableDataTable');
    expect(optedOutComments).not.toContain('TavernDB-ACU-WrapperStart');
    expect(optedOutComments).not.toContain('TavernDB-ACU-WrapperEnd');
    expect(optedOutComments).toContain('TavernDB-ACU-背包表');
  });
});
