import { describe, expect, it } from 'vitest';

import {
  AGENT_WORLDBOOK_CONFIG_COMMENT,
  AGENT_WORLDBOOK_GREENLIGHT_PREFIX,
  EXTERNAL_TABLE_EXPORT_MARKER,
  IMPORT_BATCH_PREFIX,
  OUTLINE_TABLE_NAME,
  SUMMARY_TABLE_NAME,
  WORLDBOOK_CUSTOM_EXPORT_PREFIX,
  WORLDBOOK_MEMORY_END_COMMENT,
  WORLDBOOK_MEMORY_START_COMMENT,
  WORLDBOOK_OUTLINE_TABLE_COMMENT,
  WORLDBOOK_READABLE_TABLE_COMMENT,
  WORLDBOOK_SUMMARY_ENTRY_PREFIX,
  WORLDBOOK_WRAPPER_END_COMMENT,
  WORLDBOOK_WRAPPER_START_COMMENT,
} from '../../src/core/constants';
import type { WorldbookEntry } from '../../src/core/types/host';
import type { SheetExportConfig, TableDatabase, TableSheet } from '../../src/core/types/table';
import {
  buildExternalTableExportComment,
  buildCustomArtifactComment,
  buildInjectionPlan,
  buildScopedComment,
  parseExternalTableExportMarker,
  allocConsecutiveOrderBlock,
  allocOrder,
  applyPlacementToEntry,
  buildUsedOrderSet,
  ensureExportConfigDefaults,
  ensureGlobalInjectionConfig,
  getEntryOrderNumber,
  getFixedPlacementDefaultsForTable,
  isEntryPlacementMatched,
  normalizeLorebookPosition,
  normalizePlacementConfig,
  placementFields,
  resolveIsolationPrefix,
} from '../../src/services/worldbook/injection-engine';
import {
  buildPersonNameKeywords,
  buildPersonRowPlans,
  buildSummaryRowPlans,
  formatCustomExports,
  formatDatabaseReadable,
  formatMarkdownTable,
  formatMemoryStartContent,
  formatOutlineContent,
  formatPersonsHeaderContent,
  formatPersonsIndexContent,
  formatSummaryHeaderContent,
  getSheetColumnProjection,
  hasAnyNonEmptyVisibleCell,
  hasNonEmptyVisibleCell,
  IMPORTANT_PERSONS_TABLE_NAME,
  projectSheetRows,
  splitKeywordsByComma,
} from '../../src/services/worldbook/formatter';
import {
  classifyScopedComment,
  cleanupEntriesAfterDataDeletion,
  createGatewayCleanupStore,
  deleteAllGeneratedEntries,
  deleteStaleEntries,
  findStaleEntries,
  isCleanupEligibleEntry,
  isDatabaseGeneratedEntry,
  isExternalImportEntry,
  isImportProtectedComment,
  isManagedEntry,
  mergeKnownCustomEntryNames,
  normalizeInternalComment,
  purgeStructuralEntriesAcrossScopes,
  STRUCTURAL_CLEANUP_BASE_COMMENTS,
  type CleanupStore,
} from '../../src/services/worldbook/cleaner';
import {
  assignDesiredEntryOrders,
  hasDefaultHostOptions,
  isReplacementEquivalent,
  resolveInjectionTarget,
  restoreSummaryIndexContent,
  resetWorldbookPipelineState,
  syncWorldbook,
  WorldbookSyncPipeline,
} from '../../src/services/worldbook/pipeline';
import { WorldbookSyncPipeline as PipelineClass } from '../../src/services/worldbook';

// ─── Helpers ────────────────────────────────────────────────────────────────

function makeExportConfig(overrides: Partial<SheetExportConfig> = {}): SheetExportConfig {
  return {
    enabled: false,
    splitByRow: false,
    entryName: '',
    entryType: 'constant',
    keywords: '',
    preventRecursion: true,
    injectionTemplate: '',
    extraIndexEnabled: false,
    extraIndexEntryName: '',
    extraIndexColumns: [],
    extraIndexColumnModes: {},
    extraIndexInjectionTemplate: '',
    sqlInjectionTemplate: '',
    entryPlacement: { position: 'at_depth_as_system', depth: 2, order: 10000 },
    extraIndexPlacement: { position: 'at_depth_as_system', depth: 2, order: 10010 },
    fixedEntryPlacement: { position: 'at_depth_as_system', depth: 2, order: 99990 },
    fixedIndexPlacement: { position: 'at_depth_as_system', depth: 2, order: 99991 },
    ...overrides,
  };
}

function makeSheet(overrides: Partial<TableSheet> = {}): TableSheet {
  return {
    uid: 'sheet-uid',
    name: '测试表',
    sourceData: {
      note: '',
      initNode: '',
      deleteNode: '',
      updateNode: '',
      insertNode: '',
      ddl: 'CREATE TABLE "test" ("row_id" INTEGER PRIMARY KEY, "名称" TEXT, "内容" TEXT)',
    },
    content: [
      ['row_id', '名称', '内容'],
      [1, '甲', '内容甲'],
    ],
    updateConfig: {},
    exportConfig: makeExportConfig(),
    orderNo: 0,
    ...overrides,
  };
}

function makeDb(sheets: Record<string, TableSheet> = {}, mate: Record<string, unknown> = {}): TableDatabase {
  return {
    mate: {
      type: 'chatSheets',
      version: 1,
      updateConfigUiSentinel: 0,
      globalInjectionConfig: {
        readableEntryPlacement: { position: 'before_character_definition', depth: 2, order: 99981 },
        wrapperPlacement: { position: 'before_character_definition', depth: 2, order: 99980 },
      },
    },
    ...sheets,
    ...mate,
  } as TableDatabase;
}

function makeEntry(overrides: Partial<WorldbookEntry> = {}): WorldbookEntry {
  return {
    uid: 1,
    comment: 'TavernDB-ACU-ReadableDataTable',
    content: '内容',
    keys: ['k'],
    type: 'constant',
    enabled: true,
    position: 'at_depth_as_system',
    depth: 2,
    order: 100,
    prevent_recursion: true,
    ...overrides,
  };
}

function makeCleanupStore(initial: WorldbookEntry[] = []): CleanupStore & {
  entries: WorldbookEntry[];
  reads: number;
  failRead: boolean;
  failDelete: boolean;
} {
  const store = {
    entries: initial.map(entry => ({ ...entry })),
    reads: 0,
    failRead: false,
    failDelete: false,
    async readEntries() {
      store.reads += 1;
      if (store.failRead) throw Object.assign(new Error('read failed'), { code: 'E_READ' });
      return store.entries.map(entry => ({ ...entry }));
    },
    async deleteEntries(_bookName: string, predicate: (entry: WorldbookEntry, index: number) => boolean) {
      const kept: WorldbookEntry[] = [];
      store.entries.forEach((entry, index) => {
        if (!predicate(entry, index)) kept.push(entry);
      });
      if (store.failDelete) throw new Error('delete failed');
      store.entries = kept;
      return store.entries.map(entry => ({ ...entry }));
    },
  };
  return store;
}

function makeWorldbookStore(initialEntries: WorldbookEntry[] = [], primaryName: string | null = '主世界书') {
  const books = new Map<string, WorldbookEntry[]>();
  if (primaryName) books.set(primaryName, initialEntries.map(entry => ({ ...entry })));
  let nextUid = initialEntries.reduce((max, entry) => Math.max(max, entry.uid), 0) + 1;
  const store = {
    books,
    writes: [] as Array<{ kind: 'upsert' | 'delete'; bookName: string; payload?: unknown }>,
    failRead: false,
    failUpsert: false,
    failDelete: false,
    names: primaryName ? [primaryName] : [],
    async listNames() {
      return [...store.names];
    },
    async getPrimaryBookName() {
      return primaryName;
    },
    async readEntries(bookName: string) {
      if (store.failRead) throw new Error('read failed');
      return (books.get(bookName) ?? []).map(entry => ({ ...entry }));
    },
    async upsertEntries(bookName: string, entries: Array<Partial<WorldbookEntry>>) {
      if (store.failUpsert) throw new Error('upsert failed');
      const list = books.get(bookName) ?? [];
      for (const patch of entries) {
        const existing = patch.uid != null ? list.find(entry => entry.uid === patch.uid) : undefined;
        if (existing) {
          Object.assign(existing, patch);
        } else {
          const created = { ...patch, uid: patch.uid ?? nextUid++ } as WorldbookEntry;
          list.push(created);
        }
      }
      books.set(bookName, list);
      store.writes.push({ kind: 'upsert', bookName, payload: entries });
      return list.map(entry => ({ ...entry }));
    },
    async deleteEntries(bookName: string, predicate: (entry: WorldbookEntry, index: number) => boolean) {
      if (store.failDelete) throw new Error('delete failed');
      const list = books.get(bookName) ?? [];
      const kept = list.filter((entry, index) => !predicate(entry, index));
      books.set(bookName, kept);
      store.writes.push({ kind: 'delete', bookName });
      return kept.map(entry => ({ ...entry }));
    },
  };
  return store;
}

// ─── Formatter ──────────────────────────────────────────────────────────────

describe('worldbook formatter — column projection', () => {
  it('projects columns from headers and DDL and honors hidden physical columns', () => {
    const sheet = makeSheet({
      content: [
        ['row_id', '名称', '内容'],
        [1, '甲', '秘密'],
      ],
      sourceData: {
        note: '',
        initNode: '',
        deleteNode: '',
        updateNode: '',
        insertNode: '',
        ddl: 'CREATE TABLE "test" ("row_id" INTEGER PRIMARY KEY, "名称" TEXT, "内容" TEXT)',
        hiddenPhysicalColumns: ['内容'],
      },
    });
    const projection = getSheetColumnProjection(sheet);
    expect(projection.columns.map(column => column.header)).toEqual(['row_id', '名称', '内容']);
    expect(projection.columns.map(column => column.physicalName)).toEqual(['row_id', '名称', '内容']);
    expect(projection.visibleColumns.map(column => column.header)).toEqual(['row_id', '名称']);

    const projected = projectSheetRows(sheet);
    expect(projected.headers).toEqual(['名称']);
    expect(projected.rows).toEqual([['甲']]);
    expect(projected.sourceRows).toHaveLength(1);
    expect(hasNonEmptyVisibleCell(sheet)).toBe(true);
  });

  it('rejects malformed hiddenPhysicalColumns and unknown or row_id targets', () => {
    const base = makeSheet();
    expect(() => getSheetColumnProjection({
      ...base,
      sourceData: { ...base.sourceData, hiddenPhysicalColumns: '名称' as unknown as string[] },
    })).toThrow('hiddenPhysicalColumns 必须是 physical column 字符串数组。');

    expect(() => getSheetColumnProjection({
      ...base,
      sourceData: { ...base.sourceData, hiddenPhysicalColumns: ['名称', '名称'] },
    })).toThrow('重复');

    expect(() => getSheetColumnProjection({
      ...base,
      sourceData: { ...base.sourceData, hiddenPhysicalColumns: ['row_id'] },
    })).toThrow('row_id 不允许隐藏');

    expect(() => getSheetColumnProjection({
      ...base,
      sourceData: { ...base.sourceData, hiddenPhysicalColumns: ['不存在'] },
    })).toThrow('不存在的 physical column');
  });

  it('detects empty visible cells even when hidden columns carry data', () => {
    const sheet = makeSheet({
      content: [
        ['row_id', '名称', '内容'],
        [1, '', '仅隐藏列有值'],
      ],
      sourceData: {
        note: '',
        initNode: '',
        deleteNode: '',
        updateNode: '',
        insertNode: '',
        hiddenPhysicalColumns: ['内容'],
      },
    });
    expect(hasNonEmptyVisibleCell(sheet)).toBe(false);
    expect(hasAnyNonEmptyVisibleCell(makeDb({ sheet_a: sheet }))).toBe(false);
    expect(hasNonEmptyVisibleCell({ ...sheet, content: [['row_id', '名称']] })).toBe(false);
    expect(hasNonEmptyVisibleCell({ ...sheet, sourceData: { ...sheet.sourceData, hiddenPhysicalColumns: ['x'] } })).toBe(false);
  });
});

describe('worldbook formatter — readable and markdown output', () => {
  it('formats markdown tables and splits comma-separated keywords', () => {
    expect(formatMarkdownTable([], [])).toBe('');
    expect(formatMarkdownTable(['A', 'B'], [['1', null as unknown as string]])).toBe(
      '| A | B |\n|---|---|\n| 1 |  |',
    );
    expect(splitKeywordsByComma(' 甲，乙, 丙 ,')).toEqual(['甲', '乙', '丙']);
    expect(splitKeywordsByComma('')).toEqual([]);
  });

  it('builds global readable text while extracting special tables', () => {
    const readable = makeSheet({
      uid: 'readable',
      name: '普通表',
      content: [['row_id', '名称'], [1, '甲']],
      orderNo: 1,
    });
    const disabled = makeSheet({
      uid: 'disabled',
      name: '禁用导出',
      exportConfig: makeExportConfig({ enabled: true }),
      orderNo: 2,
    });
    const summary = makeSheet({
      uid: 'summary',
      name: SUMMARY_TABLE_NAME,
      content: [['row_id', '编码索引', '总结'], [1, 'K1,K2', '摘要']],
      orderNo: 3,
    });
    const outline = makeSheet({
      uid: 'outline',
      name: OUTLINE_TABLE_NAME,
      content: [['row_id', '阶段', '内容'], [1, '一', '开篇']],
      orderNo: 4,
    });
    const persons = makeSheet({
      uid: 'persons',
      name: IMPORTANT_PERSONS_TABLE_NAME,
      content: [['row_id', '姓名', '简介'], [1, '张三（别名）', '主角']],
      orderNo: 5,
    });
    const result = formatDatabaseReadable(makeDb({
      sheet_readable: readable,
      sheet_disabled: disabled,
      sheet_summary: summary,
      sheet_outline: outline,
      sheet_persons: persons,
    }));
    expect(result.readableText).toContain('# 普通表');
    expect(result.readableText).toContain('| 名称 |');
    expect(result.readableText).toContain('| 甲 |');
    expect(result.readableText).not.toContain('禁用导出');
    expect(result.readableText).not.toContain(SUMMARY_TABLE_NAME);
    expect(result.readableText).not.toContain(OUTLINE_TABLE_NAME);
    expect(result.readableText).not.toContain(IMPORTANT_PERSONS_TABLE_NAME);
    expect(result.summaryTable?.name).toBe(SUMMARY_TABLE_NAME);
    expect(result.outlineTable?.name).toBe(OUTLINE_TABLE_NAME);
    expect(result.importantPersonsTable?.name).toBe(IMPORTANT_PERSONS_TABLE_NAME);

    expect(formatDatabaseReadable(null).readableText).toBe('数据库为空。');
    expect(formatDatabaseReadable([] as unknown as TableDatabase).readableText).toBe('数据库为空。');
  });

  it('uses sqlInjectionTemplate in sqlite mode and skips injectIntoWorldbook=false tables', () => {
    const templated = makeSheet({
      uid: 'templated',
      name: '模板表',
      exportConfig: makeExportConfig({ sqlInjectionTemplate: 'SELECT * FROM 模板表;' }),
      orderNo: 1,
    });
    const noInject = makeSheet({
      uid: 'noInject',
      name: '不注入表',
      exportConfig: makeExportConfig({ injectIntoWorldbook: false }),
      orderNo: 2,
    });
    const db = makeDb({ sheet_a: templated, sheet_b: noInject });
    const sqlite = formatDatabaseReadable(db, { sqliteMode: true });
    expect(sqlite.readableText).toContain('SELECT * FROM 模板表;');
    expect(sqlite.readableText).not.toContain('# 模板表');
    expect(sqlite.readableText).not.toContain('不注入表');
    const plain = formatDatabaseReadable(db);
    expect(plain.readableText).toContain('# 模板表');
    expect(plain.readableText).not.toContain('SELECT * FROM 模板表;');
  });

  it('formats outline, summary headers and memory start content', () => {
    const outline = makeSheet({
      name: OUTLINE_TABLE_NAME,
      content: [['row_id', '阶段'], [1, '开篇']],
    });
    expect(formatOutlineContent(null)).toBeNull();
    expect(formatOutlineContent({ ...outline, content: [['row_id', '阶段']] })).toBeNull();
    const outlineText = formatOutlineContent(outline)!;
    expect(outlineText).toContain('<剧情大纲编码索引>');
    expect(outlineText).toContain('# 总体大纲');
    expect(outlineText).toContain('| 开篇 |');
    expect(outlineText).toContain('</剧情大纲编码索引>');

    const summary = makeSheet({
      name: SUMMARY_TABLE_NAME,
      content: [['row_id', '编码索引', '总结'], [1, 'K1', '摘要']],
    });
    const header = formatSummaryHeaderContent(summary);
    expect(header).toContain('# 总结表');
    expect(header).toContain('| 编码索引 | 总结 |');
    expect(formatSummaryHeaderContent(null)).toBe('');
    expect(formatMemoryStartContent(header)).toContain('<过往记忆>');
    expect(formatMemoryStartContent(header)).toContain(header);
    expect(formatMemoryStartContent('')).toContain('<过往记忆>');
    expect(formatMemoryStartContent('')).not.toContain('undefined');
  });
});

describe('worldbook formatter — summary and persons plans', () => {
  it('builds summary row plans with keyword keys and rejects missing index column', () => {
    const summary = makeSheet({
      name: SUMMARY_TABLE_NAME,
      content: [
        ['row_id', '编码索引', '总结'],
        [1, '甲,乙', '第一条'],
        [2, '', '跳过'],
        [3, '丙', '第三条'],
      ],
    });
    const plan = buildSummaryRowPlans(summary);
    expect(plan.headers).toEqual(['编码索引', '总结']);
    expect(plan.rows).toEqual([
      { commentIndex: 1, content: '| 甲,乙 | 第一条 |\n', keys: ['甲', '乙'] },
      { commentIndex: 3, content: '| 丙 | 第三条 |\n', keys: ['丙'] },
    ]);
    expect(buildSummaryRowPlans(null)).toEqual({ headers: [], rows: [] });
    expect(buildSummaryRowPlans({ ...summary, content: [['row_id', '总结']] })).toEqual({ headers: [], rows: [] });
    expect(() => buildSummaryRowPlans({
      ...summary,
      content: [['row_id', '标题'], [1, '内容']],
    })).toThrow('编码索引');
  });

  it('builds person name keywords and row plans', () => {
    expect(buildPersonNameKeywords('')).toEqual([]);
    expect(buildPersonNameKeywords('张三（别名）,李四(化名)')).toEqual(['张三（别名）', '张三', '李四(化名)', '李四']);
    const persons = makeSheet({
      name: IMPORTANT_PERSONS_TABLE_NAME,
      content: [
        ['row_id', '角色名', '简介'],
        [1, '张三（别名）', '主角'],
        [2, '', '无姓名'],
      ],
    });
    const plan = buildPersonRowPlans(persons);
    expect(plan.nameHeader).toBe('角色名');
    expect(plan.rowCount).toBe(2);
    expect(plan.rows).toEqual([
      {
        commentIndex: 1,
        content: '| 张三（别名） | 主角 |',
        keys: ['张三（别名）', '张三'],
        name: '张三（别名）',
      },
    ]);
    expect(buildPersonRowPlans(null)).toEqual({ headers: [], nameHeader: '', rowCount: 0, rows: [] });
    expect(() => buildPersonRowPlans({
      ...persons,
      content: [['row_id', '简介'], [1, 'x']],
    })).toThrow('姓名');
    expect(formatPersonsHeaderContent(persons, ['角色名', '简介'])).toContain('# 重要人物表');
    expect(formatPersonsIndexContent('角色名', ['张三'])).toContain('| 张三 |');
    expect(formatPersonsIndexContent('角色名', [])).not.toContain('|  |');
  });
});

describe('worldbook formatter — custom export artifacts', () => {
  it('merges whole-table exports by entry identity and applies templates', () => {
    const a = makeSheet({
      uid: 'a',
      name: '甲表',
      content: [['row_id', '名称'], [1, '一']],
      exportConfig: makeExportConfig({
        enabled: true,
        entryName: '合并条目',
        keywords: '关键词',
        injectionTemplate: '前置\n$1\n后置',
      }),
      orderNo: 1,
    });
    const b = makeSheet({
      uid: 'b',
      name: '乙表',
      content: [['row_id', '名称'], [2, '二']],
      exportConfig: makeExportConfig({
        enabled: true,
        entryName: '合并条目',
        keywords: '关键词',
      }),
      orderNo: 2,
    });
    const artifacts = formatCustomExports(makeDb({ sheet_a: a, sheet_b: b }));
    const main = artifacts.find(artifact => artifact.role === 'main')!;
    expect(artifacts.filter(artifact => artifact.role === 'main')).toHaveLength(1);
    expect(main.name).toBe('合并条目');
    expect(main.keys).toEqual(['关键词']);
    expect(main.content).toBe('| 一 |\n\n| 二 |');
    const wrapperBefore = artifacts.find(artifact => artifact.role === 'wrapper_before')!;
    expect(wrapperBefore.content).toContain('前置');
    expect(wrapperBefore.content).toContain('# 甲表');
    expect(wrapperBefore.content).toContain('# 乙表');
    expect(artifacts.find(artifact => artifact.role === 'wrapper_after')?.content).toBe('后置');
  });

  it('emits split-by-row artifacts with headers, keyword expansion and extra index', () => {
    const sheet = makeSheet({
      name: '人物表',
      content: [
        ['row_id', '姓名', '备注'],
        [1, '张三,三哥', '甲'],
        [2, '李四', '乙'],
      ],
      exportConfig: makeExportConfig({
        enabled: true,
        splitByRow: true,
        entryName: '人物',
        entryType: 'selective',
        keywords: '姓名,固定词',
        extraIndexEnabled: true,
        extraIndexEntryName: '纪要索引',
        extraIndexColumns: ['姓名'],
        extraIndexColumnModes: { 姓名: 'index_only' },
      }),
    });
    const artifacts = formatCustomExports(makeDb({ sheet_a: sheet }));
    expect(artifacts.map(artifact => artifact.role)).toEqual(['header', 'row', 'row', 'index']);
    const rows = artifacts.filter(artifact => artifact.role === 'row');
    expect(rows[0].name).toBe('人物-1');
    expect(rows[0].keys).toEqual(['张三', '三哥', '固定词']);
    // 姓名 is index_only, so the main table keeps only the remaining column.
    expect(rows[0].content).toBe('| 甲 |\n');
    expect(rows[1].keys).toEqual(['李四', '固定词']);
    expect(rows[1].content).toBe('| 乙 |\n');
    const index = artifacts.find(artifact => artifact.role === 'index')!;
    expect(index.isSummaryIndex).toBe(true);
    expect(index.content).toContain('| 姓名 |');
    expect(index.content).not.toContain('备注');
    expect(index.enabled).toBe(true);
    expect(index.summaryIndexSourceRows).toEqual([
      JSON.stringify(['sheet_a', '1']),
      JSON.stringify(['sheet_a', '2']),
    ]);
  });

  it('supports wrapper templates, disabled summary index and sql injection exports', () => {
    const wrapped = makeSheet({
      name: '包裹表',
      content: [['row_id', '名称'], [1, '甲']],
      exportConfig: makeExportConfig({
        enabled: true,
        entryName: '包裹',
        injectionTemplate: '<<开始>>\n$1\n<<结束>>',
      }),
    });
    const wrappedArtifacts = formatCustomExports(makeDb({ sheet_a: wrapped }));
    expect(wrappedArtifacts.map(artifact => artifact.role)).toEqual(['wrapper_before', 'main', 'wrapper_after']);
    expect(wrappedArtifacts[0].content).toContain('<<开始>>');
    expect(wrappedArtifacts[0].content).toContain('# 包裹表');
    expect(wrappedArtifacts[1].content).toBe('| 甲 |');
    expect(wrappedArtifacts[2].content).toBe('<<结束>>');
    expect(wrappedArtifacts[1].preferredOrderOffset).toBe(1);

    const sqlSheet = makeSheet({
      name: 'SQL表',
      content: [['row_id', '名称'], [1, '甲']],
      exportConfig: makeExportConfig({
        enabled: true,
        entryName: 'SQL条目',
        sqlInjectionTemplate: 'SELECT * FROM sql_table;',
        extraIndexEnabled: true,
        extraIndexEntryName: '纪要索引',
        extraIndexColumns: ['名称'],
      }),
    });
    const sqlArtifacts = formatCustomExports(makeDb({ sheet_a: sqlSheet }), { sqliteMode: true, summaryIndexEnabled: false });
    const sqlMain = sqlArtifacts.find(artifact => artifact.role === 'main')!;
    expect(sqlMain.content).toBe('SELECT * FROM sql_table;');
    expect(sqlMain.blockKey).toBe('custom-sql:sheet_a:SQL条目');
    const index = sqlArtifacts.find(artifact => artifact.role === 'index')!;
    expect(index.enabled).toBe(false);
    expect(formatCustomExports(null)).toEqual([]);
  });

  it('skips hidden rows, empty tables and selective entries without keys', () => {
    const sheet = makeSheet({
      name: '过滤表',
      content: [
        ['row_id', '名称'],
        [1, '可见'],
        [2, '隐藏'],
        [3, ''],
      ],
      exportConfig: makeExportConfig({ enabled: true, entryName: '过滤条目' }),
    });
    const artifacts = formatCustomExports(makeDb({ sheet_a: sheet }), {
      isRowHidden: (_sheetKey, rowId) => rowId === '2',
    });
    const main = artifacts.find(artifact => artifact.role === 'main')!;
    expect(main.content).toContain('可见');
    expect(main.content).not.toContain('隐藏');

    const selective = makeSheet({
      name: '选择表',
      content: [['row_id', '名称'], [1, '甲']],
      exportConfig: makeExportConfig({ enabled: true, entryType: 'selective' }),
    });
    expect(formatCustomExports(makeDb({ sheet_a: selective }))).toEqual([]);

    const empty = makeSheet({
      name: '空表',
      content: [['row_id', '名称'], [1, '']],
      exportConfig: makeExportConfig({ enabled: true }),
    });
    expect(formatCustomExports(makeDb({ sheet_a: empty }))).toEqual([]);
  });
});

// ─── Injection engine ───────────────────────────────────────────────────────

describe('worldbook injection engine — placement and order helpers', () => {
  it('normalizes positions, placements and fixed defaults', () => {
    expect(normalizeLorebookPosition('0')).toBe('before_character_definition');
    expect(normalizeLorebookPosition('system')).toBe('at_depth_as_system');
    expect(normalizeLorebookPosition('unknown', 'after_char')).toBe('after_character_definition');
    expect(normalizeLorebookPosition(undefined, 'unknown')).toBe('at_depth_as_system');

    expect(normalizePlacementConfig({ position: '1', depth: '5', order: '20' })).toEqual({
      position: 'after_character_definition',
      depth: 5,
      order: 20,
    });
    expect(normalizePlacementConfig(null)).toEqual({ position: 'at_depth_as_system', depth: 2, order: 10000 });

    expect(getFixedPlacementDefaultsForTable(SUMMARY_TABLE_NAME)).toEqual({
      entry: { position: 'at_depth_as_system', depth: 9999, order: 99987 },
      index: { position: 'at_depth_as_system', depth: 9999, order: 99988 },
    });
    expect(getFixedPlacementDefaultsForTable(OUTLINE_TABLE_NAME).entry.order).toBe(99985);
    expect(getFixedPlacementDefaultsForTable(IMPORTANT_PERSONS_TABLE_NAME).index.order).toBe(99984);
    expect(getFixedPlacementDefaultsForTable('全局数据表').entry.position).toBe('before_character_definition');
    expect(getFixedPlacementDefaultsForTable('其他表').entry.order).toBe(99990);

    expect(ensureGlobalInjectionConfig(null)).toEqual({
      readableEntryPlacement: { position: 'before_character_definition', depth: 2, order: 99981 },
      wrapperPlacement: { position: 'before_character_definition', depth: 2, order: 99980 },
    });
    const defaults = ensureExportConfigDefaults({ entryType: 'selective' }, '自定义');
    expect(defaults.entryName).toBe('自定义');
    expect(defaults.entryType).toBe('selective');
    expect(defaults.extraIndexEntryName).toBe('自定义-索引');
    expect(defaults.fixedEntryPlacement.order).toBe(99990);
    expect(ensureExportConfigDefaults(null, '').extraIndexEntryName).toBe('表格-索引');
  });

  it('derives placement fields and matches entry placement', () => {
    expect(placementFields({ position: 'at_depth_as_system', depth: 4, order: 1 })).toEqual({
      position: 'at_depth_as_system',
      depth: 4,
    });
    expect(placementFields({ position: 'before_character_definition', depth: 4, order: 1 })).toEqual({
      position: 'before_character_definition',
      depth: null,
    });
    const applied = applyPlacementToEntry({ depth: 9 }, { position: 'before_author_note', depth: 3, order: 1 });
    expect(applied.position).toBe('before_author_note');
    expect('depth' in applied).toBe(false);
    expect(applyPlacementToEntry({}, { position: 'at_depth_as_system', depth: 3, order: 1 }).depth).toBe(3);

    expect(isEntryPlacementMatched({ position: 'at_depth_as_system', depth: 2 }, { position: 'at_depth_as_system', depth: 2 })).toBe(true);
    expect(isEntryPlacementMatched({ position: 'at_depth_as_system', depth: '3' }, { position: 'at_depth_as_system', depth: 2 })).toBe(false);
    expect(isEntryPlacementMatched({ position: 'before_character_definition', depth: 99 }, { position: 'before_character_definition' })).toBe(true);
    expect(isEntryPlacementMatched({ position: 'after_character_definition' }, { position: 'before_character_definition' })).toBe(false);
  });

  it('allocates single and consecutive orders with wrapping', () => {
    expect(getEntryOrderNumber({ order: '12' })).toBe(12);
    expect(getEntryOrderNumber({ order: 'abc' })).toBeNull();
    expect(getEntryOrderNumber(null)).toBeNull();
    const used = buildUsedOrderSet([{ order: 1 }, { order: 2 }, { order: '3' }, { order: 'x' }]);
    expect([...used].sort()).toEqual([1, 2, 3]);
    expect([...buildUsedOrderSet(null)]).toEqual([]);

    expect(allocOrder(new Set([1, 2]), 1, 1, 5)).toBe(3);
    const wrapSet = new Set([3, 4, 5]);
    expect(allocOrder(wrapSet, 3, 1, 5)).toBe(1);
    expect(wrapSet.has(1)).toBe(true);
    expect(() => allocOrder(new Set([1, 2, 3]), 1, 1, 3)).toThrow('无法分配');

    const blockUsed = new Set([1, 2, 4, 5]);
    expect(allocConsecutiveOrderBlock(blockUsed, 3, 1, 1, 10)).toBe(6);
    expect([...blockUsed].sort()).toEqual([1, 2, 4, 5, 6, 7, 8]);
    const wrapBlock = new Set([3, 4, 5, 6]);
    expect(allocConsecutiveOrderBlock(wrapBlock, 2, 6, 1, 6)).toBe(1);
    expect(wrapBlock.has(1)).toBe(true);
    expect(wrapBlock.has(2)).toBe(true);
    expect(() => allocConsecutiveOrderBlock(new Set([1, 2, 3]), 2, 1, 1, 3)).toThrow('无法分配');
  });
});

describe('worldbook injection engine — scope, comments and markers', () => {
  it('resolves isolation prefixes and builds scoped comments', () => {
    expect(resolveIsolationPrefix({})).toBe('');
    expect(resolveIsolationPrefix({ isolationCode: 'abc' })).toBe('ACU-[abc]-');
    expect(resolveIsolationPrefix({ isolationCode: 'abc', isolationEnabled: false })).toBe('');
    expect(resolveIsolationPrefix({ isolationPrefix: 'CUSTOM-', isolationCode: 'abc' })).toBe('CUSTOM-');
    expect(buildScopedComment('base', { isolationPrefix: 'ACU-[abc]-', isImport: false })).toBe('ACU-[abc]-base');
    expect(buildScopedComment('base', { isolationPrefix: 'ACU-[abc]-', isImport: true })).toBe(`ACU-[abc]-${IMPORT_BATCH_PREFIX}base`);
  });

  it('round-trips external table export markers and rejects invalid ones', () => {
    const marker = {
      version: 1 as const,
      kind: 'custom_table_export' as const,
      sheetKey: 'sheet_a',
      tableName: '表',
      entryName: '条目',
      role: 'row' as const,
      rowIndex: 2,
    };
    const comment = buildExternalTableExportComment('外部导入-条目', marker);
    expect(comment).toContain(EXTERNAL_TABLE_EXPORT_MARKER);
    expect(parseExternalTableExportMarker(comment)).toEqual(marker);
    expect(parseExternalTableExportMarker('无标记')).toBeNull();
    expect(parseExternalTableExportMarker(`<!-- ${EXTERNAL_TABLE_EXPORT_MARKER} {"version":2} -->`)).toBeNull();
    expect(parseExternalTableExportMarker(`<!-- ${EXTERNAL_TABLE_EXPORT_MARKER} not-json -->`)).toBeNull();

    const artifact = {
      role: 'main' as const,
      name: '条目',
      markerEntryName: '条目',
      sheetKey: 'sheet_a',
      tableName: '表',
      content: '内容',
      keys: [],
      type: 'constant' as const,
      enabled: true,
      preventRecursion: true,
      placementKey: 'entryPlacement' as const,
      placementConfig: undefined,
      blockKey: 'b',
      blockSlot: 0,
      blockSize: 1,
      preferredOrderOffset: 0,
    };
    expect(buildCustomArtifactComment(artifact, { isolationPrefix: '', isImport: false }))
      .toBe(`${WORLDBOOK_CUSTOM_EXPORT_PREFIX}-条目`);
    const importComment = buildCustomArtifactComment(artifact, { isolationPrefix: 'ACU-[x]-', isImport: true });
    expect(importComment).toContain(`${IMPORT_BATCH_PREFIX}条目`);
    expect(parseExternalTableExportMarker(importComment)?.role).toBe('main');
  });
});

describe('worldbook injection engine — buildInjectionPlan', () => {
  it('returns an empty plan for missing or empty databases', () => {
    const plan = buildInjectionPlan(null);
    expect(plan.entries).toEqual([]);
    expect(plan.hasAnyData).toBe(false);
    expect(plan.isEmptyDatabase).toBe(true);
    expect(plan.readableText).toBe('数据库为空。');
    expect(plan.summaryIndexComment).toBe(`${WORLDBOOK_CUSTOM_EXPORT_PREFIX}-纪要索引`);
  });

  it('plans built-in entries for summary, outline, persons and global data', () => {
    const summary = makeSheet({
      uid: 'summary',
      name: SUMMARY_TABLE_NAME,
      content: [
        ['row_id', '编码索引', '总结'],
        [1, '甲', '摘要一'],
      ],
      orderNo: 0,
    });
    const outline = makeSheet({
      uid: 'outline',
      name: OUTLINE_TABLE_NAME,
      content: [
        ['row_id', '阶段', '内容'],
        [1, '一', '开篇'],
      ],
      exportConfig: makeExportConfig({
        fixedEntryPlacement: getFixedPlacementDefaultsForTable(OUTLINE_TABLE_NAME).entry,
      }),
      orderNo: 1,
    });
    const persons = makeSheet({
      uid: 'persons',
      name: IMPORTANT_PERSONS_TABLE_NAME,
      content: [
        ['row_id', '姓名', '简介'],
        [1, '张三', '主角'],
      ],
      orderNo: 2,
    });
    const readable = makeSheet({
      uid: 'readable',
      name: '普通表',
      content: [
        ['row_id', '名称'],
        [1, '甲'],
      ],
      orderNo: 3,
    });
    const plan = buildInjectionPlan(makeDb({
      sheet_summary: summary,
      sheet_outline: outline,
      sheet_persons: persons,
      sheet_readable: readable,
    }));
    const comments = plan.entries.map(entry => entry.comment);
    expect(comments).toContain(WORLDBOOK_WRAPPER_START_COMMENT);
    expect(comments).toContain(WORLDBOOK_READABLE_TABLE_COMMENT);
    expect(comments).toContain(WORLDBOOK_WRAPPER_END_COMMENT);
    expect(comments).toContain(WORLDBOOK_MEMORY_START_COMMENT);
    expect(comments).toContain(WORLDBOOK_MEMORY_END_COMMENT);
    expect(comments).toContain(WORLDBOOK_OUTLINE_TABLE_COMMENT);
    expect(comments).toContain('TavernDB-ACU-PersonsHeader');
    expect(comments).toContain('TavernDB-ACU-ImportantPersonsIndex');
    expect(comments).toContain(`${WORLDBOOK_SUMMARY_ENTRY_PREFIX}1`);
    expect(comments).toContain('重要人物条目1');
    expect(plan.hasAnyData).toBe(true);
    expect(plan.isEmptyDatabase).toBe(false);

    const outlineEntry = plan.entries.find(entry => entry.comment === WORLDBOOK_OUTLINE_TABLE_COMMENT)!;
    expect(outlineEntry.preserveExistingOrder).toBe(true);
    expect(outlineEntry.position).toBe('at_depth_as_system');
    expect(outlineEntry.depth).toBe(9998);

    const memoryStart = plan.entries.find(entry => entry.comment === WORLDBOOK_MEMORY_START_COMMENT)!;
    expect(memoryStart.keys).toEqual(['AM']);
    expect(memoryStart.content).toContain('# 总结表');

    const summaryRow = plan.entries.find(entry => entry.comment === `${WORLDBOOK_SUMMARY_ENTRY_PREFIX}1`)!;
    expect(summaryRow.keys).toEqual(['甲']);
    expect(summaryRow.blockId).toBe('builtin:summary');
    expect(summaryRow.blockSlot).toBe(1);
  });

  it('applies zero-TK policy, import markers and isolation prefixes', () => {
    const sheet = makeSheet({
      name: '导出表',
      content: [['row_id', '名称'], [1, '甲']],
      exportConfig: makeExportConfig({
        enabled: true,
        entryName: '导出条目',
        extraIndexEnabled: true,
        extraIndexColumns: ['名称'],
      }),
    });
    const db = makeDb({ sheet_a: sheet });
    const zeroTk = buildInjectionPlan(db, { zeroTkOccupyMode: true });
    expect(zeroTk.entries.find(entry => entry.comment === WORLDBOOK_OUTLINE_TABLE_COMMENT)).toBeUndefined();
    expect(zeroTk.entries.find(entry => entry.comment === WORLDBOOK_OUTLINE_TABLE_COMMENT)?.enabled).toBeUndefined();

    const imported = buildInjectionPlan(db, { isImport: true, isolationCode: 'iso1' });
    expect(imported.scope).toEqual({ isolationPrefix: 'ACU-[iso1]-', isImport: true });
    expect(imported.summaryIndexComment).toBe('');
    const custom = imported.entries.find(entry => entry.comment.includes(IMPORT_BATCH_PREFIX) && entry.comment.includes('导出条目'))!;
    expect(custom.comment).toContain(`ACU-[iso1]-${IMPORT_BATCH_PREFIX}`);
    expect(parseExternalTableExportMarker(custom.comment)?.entryName).toBe('导出条目');
    expect(custom.knownCustomName).toBeUndefined();
    expect(imported.knownCustomNames).toEqual([]);

    const isolated = buildInjectionPlan(db, { isolationCode: 'iso1' });
    expect(isolated.knownCustomNames).toContain(`ACU-[iso1]-${WORLDBOOK_CUSTOM_EXPORT_PREFIX}-导出条目`);
    expect(isolated.entries.every(entry => entry.comment.startsWith('ACU-[iso1]-'))).toBe(true);
  });
});

// ─── Cleaner ────────────────────────────────────────────────────────────────

describe('worldbook cleaner — classification', () => {
  it('classifies scoped comments across isolation and import prefixes', () => {
    expect(classifyScopedComment('TavernDB-ACU-WrapperStart', {})).toEqual({
      inScope: true,
      imported: false,
      base: 'TavernDB-ACU-WrapperStart',
      scoped: 'TavernDB-ACU-WrapperStart',
    });
    expect(classifyScopedComment(`ACU-[a]-${IMPORT_BATCH_PREFIX}TavernDB-ACU-CustomExport-x`, { isolationPrefix: 'ACU-[a]-' })).toEqual({
      inScope: true,
      imported: true,
      base: 'TavernDB-ACU-CustomExport-x',
      scoped: `${IMPORT_BATCH_PREFIX}TavernDB-ACU-CustomExport-x`,
    });
    expect(classifyScopedComment('ACU-[b]-x', { isolationPrefix: 'ACU-[a]-' }).inScope).toBe(false);
    expect(classifyScopedComment('TavernDB-ACU-x', { isolationPrefix: 'ACU-[a]-' }).inScope).toBe(false);
    expect(classifyScopedComment('ACU-[a]-x', {}).inScope).toBe(false);
    expect(classifyScopedComment(null, {}).base).toBe('');
  });

  it('distinguishes managed, cleanup-eligible and import-protected entries', () => {
    const scope = { isolationPrefix: '', knownCustomEntryNames: ['自定义条目'] };
    expect(isManagedEntry({ comment: 'TavernDB-ACU-ReadableDataTable' }, scope)).toBe(true);
    expect(isManagedEntry({ comment: '自定义条目' }, scope)).toBe(true);
    expect(isManagedEntry({ comment: '用户条目' }, scope)).toBe(false);
    expect(isManagedEntry({ comment: `${IMPORT_BATCH_PREFIX}TavernDB-ACU-ReadableDataTable` }, scope)).toBe(false);
    expect(isManagedEntry({ comment: `${IMPORT_BATCH_PREFIX}TavernDB-ACU-ReadableDataTable` }, { ...scope, isImport: true })).toBe(true);

    expect(isCleanupEligibleEntry({ comment: 'TavernDB-ACU-ReadableDataTable' }, scope)).toBe(true);
    expect(isCleanupEligibleEntry({ comment: `${IMPORT_BATCH_PREFIX}TavernDB-ACU-ReadableDataTable` }, { ...scope, isImport: true })).toBe(false);
    expect(isImportProtectedComment({ comment: `${IMPORT_BATCH_PREFIX}TavernDB-ACU-ReadableDataTable` }, scope)).toBe(true);
    expect(isImportProtectedComment('用户条目', scope)).toBe(false);
    expect(isCleanupEligibleEntry({ comment: 'ACU-[other]-TavernDB-ACU-WrapperStart' }, { isolationPrefix: 'ACU-[mine]-' })).toBe(false);
  });

  it('normalizes internal comments and recognizes generated vs imported entries', () => {
    expect(normalizeInternalComment(`ACU-[x]-<!-- ${EXTERNAL_TABLE_EXPORT_MARKER} {"a":1} -->TavernDB-ACU-ReadableDataTable`))
      .toBe('TavernDB-ACU-ReadableDataTable');
    expect(isExternalImportEntry({ comment: `${IMPORT_BATCH_PREFIX}TavernDB-ACU-ReadableDataTable` })).toBe(true);
    expect(isExternalImportEntry({ name: '外部导入-条目' })).toBe(true);
    expect(isExternalImportEntry(null)).toBe(false);

    expect(isDatabaseGeneratedEntry({ comment: 'TavernDB-ACU-ReadableDataTable' })).toBe(true);
    expect(isDatabaseGeneratedEntry({ comment: AGENT_WORLDBOOK_CONFIG_COMMENT })).toBe(true);
    expect(isDatabaseGeneratedEntry({ comment: `${AGENT_WORLDBOOK_GREENLIGHT_PREFIX}-1` })).toBe(false);
    expect(isDatabaseGeneratedEntry({ comment: `${IMPORT_BATCH_PREFIX}TavernDB-ACU-ReadableDataTable` })).toBe(false);
    expect(isDatabaseGeneratedEntry({ comment: '用户条目' })).toBe(false);
    expect(isDatabaseGeneratedEntry(null)).toBe(false);
  });

  it('finds stale entries and merges known custom names per scope', () => {
    const entries = [
      makeEntry({ uid: 1, comment: 'TavernDB-ACU-ReadableDataTable' }),
      makeEntry({ uid: 2, comment: 'TavernDB-ACU-WrapperStart' }),
      makeEntry({ uid: 3, comment: '用户条目' }),
      makeEntry({ uid: 4, comment: `${IMPORT_BATCH_PREFIX}TavernDB-ACU-ReadableDataTable` }),
    ];
    const stale = findStaleEntries(entries, {}, new Set(['TavernDB-ACU-WrapperStart']));
    expect(stale.map(entry => entry.uid)).toEqual([1]);

    expect(mergeKnownCustomEntryNames(['ACU-[a]-x', 'ACU-[b]-y'], ['ACU-[a]-z'], { isolationPrefix: 'ACU-[a]-' }))
      .toEqual(['ACU-[b]-y', 'ACU-[a]-z']);
    expect(mergeKnownCustomEntryNames(['old'], ['new'], { isImport: true })).toEqual(['old']);
    expect(mergeKnownCustomEntryNames(null, ['new'], {})).toEqual(['new']);
  });
});

describe('worldbook cleaner — safe deletion', () => {
  it('deletes stale managed entries and preserves user/import entries', async () => {
    const store = makeCleanupStore([
      makeEntry({ uid: 1, comment: 'TavernDB-ACU-ReadableDataTable' }),
      makeEntry({ uid: 2, comment: 'TavernDB-ACU-WrapperStart' }),
      makeEntry({ uid: 3, comment: '用户条目' }),
      makeEntry({ uid: 4, comment: `${IMPORT_BATCH_PREFIX}TavernDB-ACU-ReadableDataTable` }),
    ]);
    const result = await deleteStaleEntries('book', {
      scope: {},
      desiredComments: new Set(['TavernDB-ACU-WrapperStart']),
      store,
    });
    expect(result).toEqual({ status: 'ok', removed: 1 });
    expect(store.entries.map(entry => entry.uid)).toEqual([2, 3, 4]);
  });

  it('skips deletion on read errors and reports delete failures', async () => {
    const readFail = makeCleanupStore([makeEntry({ uid: 1 })]);
    readFail.failRead = true;
    const skipped = await deleteStaleEntries('book', { scope: {}, desiredComments: [], store: readFail });
    expect(skipped).toEqual({ status: 'skipped', removed: 0, reason: 'E_READ' });
    expect(readFail.entries).toHaveLength(1);

    const deleteFail = makeCleanupStore([makeEntry({ uid: 1, comment: 'TavernDB-ACU-ReadableDataTable' })]);
    deleteFail.failDelete = true;
    const failed = await deleteAllGeneratedEntries('book', { scope: {}, store: deleteFail });
    expect(failed).toEqual({ status: 'failed', removed: 0, reason: 'delete failed' });
  });

  it('requires isolation prefix when isolation is enabled for full cleanup', async () => {
    const store = makeCleanupStore([]);
    const result = await deleteAllGeneratedEntries('book', {
      scope: { isolationEnabled: true, isolationPrefix: '' },
      store,
    });
    expect(result).toEqual({ status: 'skipped', removed: 0, reason: 'missing_isolation_prefix' });
    expect(store.reads).toBe(0);

    const all = await deleteAllGeneratedEntries('book', {
      scope: { isolationPrefix: 'ACU-[a]-' },
      store: makeCleanupStore([
        makeEntry({ uid: 1, comment: 'ACU-[a]-TavernDB-ACU-ReadableDataTable' }),
        makeEntry({ uid: 2, comment: 'ACU-[b]-TavernDB-ACU-ReadableDataTable' }),
        makeEntry({ uid: 3, comment: `${IMPORT_BATCH_PREFIX}ACU-[a]-TavernDB-ACU-ReadableDataTable` }),
      ]),
    });
    expect(all).toEqual({ status: 'ok', removed: 1 });
  });

  it('cleans structural entries in scope and across all scopes while preserving imports', async () => {
    const store = makeCleanupStore([
      makeEntry({ uid: 1, comment: 'ACU-[a]-TavernDB-ACU-WrapperStart' }),
      makeEntry({ uid: 2, comment: 'ACU-[b]-TavernDB-ACU-WrapperEnd' }),
      makeEntry({ uid: 3, comment: 'TavernDB-ACU-ReadableDataTable' }),
      makeEntry({ uid: 4, comment: `ACU-[a]-${IMPORT_BATCH_PREFIX}TavernDB-ACU-WrapperStart` }),
    ]);
    const scoped = await cleanupEntriesAfterDataDeletion('book', {
      scope: { isolationPrefix: 'ACU-[a]-' },
      store,
    });
    expect(scoped).toEqual({ status: 'ok', removed: 1 });
    expect(store.entries.map(entry => entry.uid)).toEqual([2, 3, 4]);

    const across = await purgeStructuralEntriesAcrossScopes('book', store);
    expect(across).toEqual({ status: 'ok', removed: 1 });
    expect(store.entries.map(entry => entry.uid)).toEqual([3, 4]);
    expect(STRUCTURAL_CLEANUP_BASE_COMMENTS).toContain(WORLDBOOK_MEMORY_END_COMMENT);
    expect(createGatewayCleanupStore().readEntries).toBeTypeOf('function');
  });
});

// ─── Pipeline ───────────────────────────────────────────────────────────────

describe('worldbook pipeline — target resolution and ordering', () => {
  it('resolves character, explicit and listed injection targets', async () => {
    const store = makeWorldbookStore([], '角色世界书');
    expect(await resolveInjectionTarget(store)).toBe('角色世界书');
    expect(await resolveInjectionTarget(store, { injectionTarget: 'character' })).toBe('角色世界书');
    expect(await resolveInjectionTarget(store, { targetBook: ' 指定书 ' })).toBe(' 指定书 ');
    expect(await resolveInjectionTarget(store, { injectionTarget: '不存在' })).toBeNull();

    const emptyStore = makeWorldbookStore([], null);
    emptyStore.names = [];
    expect(await resolveInjectionTarget(emptyStore, { injectionTarget: '新书' })).toBe('新书');

    const listStore = makeWorldbookStore([], '主书');
    listStore.names = ['主书', 'Other Book'];
    expect(await resolveInjectionTarget(listStore, { injectionTarget: 'Other Book' })).toBe('Other Book');
    expect(await resolveInjectionTarget(listStore, { injectionTarget: 'other book' })).toBeNull();
  });

  it('assigns deterministic block orders while outsiders keep their orders', () => {
    const desired = buildInjectionPlan(makeDb({
      sheet_readable: makeSheet({
        name: '普通表',
        content: [['row_id', '名称'], [1, '甲']],
      }),
    })).entries;
    const outsider = makeEntry({ uid: 99, comment: '用户条目', order: 10000 });
    const existing = [
      outsider,
      makeEntry({ uid: 1, comment: WORLDBOOK_WRAPPER_START_COMMENT, order: 5 }),
    ];
    const first = assignDesiredEntryOrders(desired, existing, {});
    const second = assignDesiredEntryOrders(desired, existing, {});
    expect(first.map(entry => [entry.comment, entry.order])).toEqual(second.map(entry => [entry.comment, entry.order]));
    const readable = first.find(entry => entry.comment === WORLDBOOK_READABLE_TABLE_COMMENT)!;
    expect(readable.order).not.toBe(10000);
    const wrapperStart = first.find(entry => entry.comment === WORLDBOOK_WRAPPER_START_COMMENT)!;
    const wrapperEnd = first.find(entry => entry.comment === WORLDBOOK_WRAPPER_END_COMMENT)!;
    expect(wrapperStart.order).toBe(99980);
    expect(wrapperEnd.order).toBe(99982);

    const outlineDesired = buildInjectionPlan(makeDb({
      sheet_outline: makeSheet({
        name: OUTLINE_TABLE_NAME,
        content: [['row_id', '阶段'], [1, '开篇']],
      }),
    })).entries;
    const outlineExisting = [
      makeEntry({ uid: 7, comment: WORLDBOOK_OUTLINE_TABLE_COMMENT, order: 4321 }),
    ];
    const ordered = assignDesiredEntryOrders(outlineDesired, outlineExisting, {});
    expect(ordered.find(entry => entry.comment === WORLDBOOK_OUTLINE_TABLE_COMMENT)?.order).toBe(4321);
  });

  it('evaluates default host options and replacement equivalence', () => {
    expect(hasDefaultHostOptions(makeEntry())).toBe(true);
    expect(hasDefaultHostOptions(makeEntry({ probability: 50 }))).toBe(false);
    expect(hasDefaultHostOptions(makeEntry({ group: 'g' }))).toBe(false);
    expect(hasDefaultHostOptions(makeEntry({ sticky: 1 }))).toBe(false);
    expect(hasDefaultHostOptions(makeEntry({ scan_depth: 4 }))).toBe(false);
    expect(hasDefaultHostOptions(makeEntry({ group_weight: 99 }))).toBe(false);

    const desired = {
      comment: 'c',
      content: 'x',
      keys: ['k'],
      type: 'constant' as const,
      enabled: true,
      position: 'at_depth_as_system' as const,
      depth: 2,
      prevent_recursion: true,
      blockId: 'b',
      blockSlot: 0,
      blockSize: 1,
      preferredStartOrder: 1,
      policy: 'replace' as const,
      order: 10,
    };
    expect(isReplacementEquivalent(makeEntry({ comment: 'c', content: 'x', keys: ['k'], order: 10 }), desired)).toBe(true);
    expect(isReplacementEquivalent(makeEntry({ comment: 'c', content: 'x', keys: ['k'], order: 10, group: 'g' }), desired)).toBe(false);
    expect(isReplacementEquivalent(makeEntry({ comment: 'c', content: 'y', keys: ['k'], order: 10 }), desired)).toBe(false);
  });
});

describe('worldbook pipeline — sync lifecycle', () => {
  function simpleDb(name = '甲', content = '内容一'): TableDatabase {
    return makeDb({
      sheet_a: makeSheet({
        name: '普通表',
        content: [['row_id', '名称', '内容'], [1, name, content]],
      }),
    });
  }

  it('creates desired entries, then skips writes on unchanged refresh', async () => {
    const store = makeWorldbookStore();
    const pipeline = new WorldbookSyncPipeline(store);
    const first = await pipeline.sync({ database: simpleDb(), chatIdentifier: 'chat-1' });
    expect(first.status).toBe('updated');
    expect(first.created).toBeGreaterThan(0);
    expect(first.skippedWrites).toBe(false);
    expect(store.writes).toHaveLength(1);
    expect(store.books.get('主世界书')!.length).toBe(first.created);

    const second = await pipeline.sync({ database: simpleDb(), chatIdentifier: 'chat-1' });
    expect(second.status).toBe('unchanged');
    expect(second.skippedWrites).toBe(true);
    expect(store.writes).toHaveLength(1);

    const updated = await pipeline.sync({ database: simpleDb('甲', '内容二'), chatIdentifier: 'chat-1' });
    expect(updated.status).toBe('updated');
    expect(updated.deleted).toBeGreaterThan(0);
    expect(updated.created).toBeGreaterThan(0);
    expect(store.writes).toHaveLength(3);
    const readable = store.books.get('主世界书')!.find(entry => entry.comment === WORLDBOOK_READABLE_TABLE_COMMENT)!;
    expect(readable.content).toContain('内容二');
  });

  it('handles stale, missing target, read failures and write failures safely', async () => {
    const store = makeWorldbookStore();
    const pipeline = new WorldbookSyncPipeline(store);
    const stale = await pipeline.sync({ database: simpleDb(), isCurrent: () => false });
    expect(stale.status).toBe('stale');
    expect(store.writes).toHaveLength(0);

    const noTargetStore = makeWorldbookStore([], null);
    const noTarget = await new WorldbookSyncPipeline(noTargetStore).sync({ database: simpleDb() });
    expect(noTarget.status).toBe('no-target');

    store.failRead = true;
    const failedRead = await pipeline.sync({ database: simpleDb() });
    expect(failedRead.status).toBe('failed');
    expect(failedRead.skippedWrites).toBe(true);
    expect(store.writes).toHaveLength(0);
    store.failRead = false;

    store.failUpsert = true;
    const failedWrite = await pipeline.sync({ database: simpleDb() });
    expect(failedWrite.status).toBe('failed');
    expect(failedWrite.error).toContain('upsert failed');
    store.failUpsert = false;

    const emptyPipeline = new WorldbookSyncPipeline(makeWorldbookStore());
    const emptyResult = await emptyPipeline.sync({ database: null });
    expect(emptyResult.status).toBe('unchanged');
    expect(emptyResult.created).toBe(0);
    expect(emptyResult.skippedWrites).toBe(true);
  });

  it('deletes stale managed entries and keeps imports protected', async () => {
    const initial = [
      makeEntry({ uid: 1, comment: `${WORLDBOOK_CUSTOM_EXPORT_PREFIX}-StaleEntry`, order: 500 }),
      makeEntry({ uid: 2, comment: `${IMPORT_BATCH_PREFIX}TavernDB-ACU-CustomExport-x`, order: 501 }),
      makeEntry({ uid: 3, comment: '用户条目', order: 502 }),
    ];
    const store = makeWorldbookStore(initial);
    const pipeline = new WorldbookSyncPipeline(store);
    const result = await pipeline.sync({ database: simpleDb() });
    expect(result.status).toBe('updated');
    const comments = store.books.get('主世界书')!.map(entry => entry.comment);
    expect(comments).toContain(`${IMPORT_BATCH_PREFIX}TavernDB-ACU-CustomExport-x`);
    expect(comments).toContain('用户条目');
    expect(comments.some(comment => comment.includes('StaleEntry'))).toBe(false);
  });

  it('protects and restores summary index content in crossfire mode', async () => {
    const summaryIndexSheet = () =>
      makeSheet({
        name: '索引来源表',
        content: [
          ['row_id', '名称', '备注'],
          [1, '甲', '备注一'],
        ],
        exportConfig: makeExportConfig({
          enabled: true,
          injectIntoWorldbook: false,
          entryName: '来源条目',
          extraIndexEnabled: true,
          extraIndexEntryName: '纪要索引',
          extraIndexColumns: ['名称'],
        }),
      });
    const db = makeDb({ sheet_a: summaryIndexSheet() });
    const store = makeWorldbookStore();
    const pipeline = new WorldbookSyncPipeline(store);
    const first = await pipeline.sync({
      database: db,
      chatIdentifier: 'chat-1',
      summaryVectorIndexModeEnabled: true,
    });
    expect(first.status).toBe('updated');
    const indexComment = `${WORLDBOOK_CUSTOM_EXPORT_PREFIX}-纪要索引`;
    const indexEntry = store.books.get('主世界书')!.find(entry => entry.comment === indexComment)!;
    expect(indexEntry).toBeTruthy();
    expect(indexEntry.content).toContain('甲');

    const cachedContent = indexEntry.content;
    indexEntry.content = '被外部改写';
    const restored = await pipeline.restoreSummaryIndexContent({
      store,
      chatIdentifier: 'chat-1',
    });
    expect(restored).toBe(true);
    expect(store.books.get('主世界书')!.find(entry => entry.comment === indexComment)?.content).toBe(cachedContent);
    expect(await pipeline.restoreSummaryIndexContent({ store, chatIdentifier: 'chat-1' })).toBe(false);
    expect(await pipeline.restoreSummaryIndexContent({ store, chatIdentifier: 'other-chat' })).toBe(false);
    expect(await pipeline.restoreSummaryIndexContent({ store, chatIdentifier: 'chat-1', isCurrent: () => false })).toBe(false);
  });

  it('serializes concurrent syncs per target book', async () => {
    const store = makeWorldbookStore();
    const pipeline = new WorldbookSyncPipeline(store);
    const [a, b] = await Promise.all([
      pipeline.sync({ database: simpleDb('甲', '一'), chatIdentifier: 'c' }),
      pipeline.sync({ database: simpleDb('甲', '二'), chatIdentifier: 'c' }),
    ]);
    expect([a.status, b.status]).toEqual(['updated', 'updated']);
    expect(store.writes.length).toBeGreaterThanOrEqual(2);
  });
});

describe('worldbook pipeline — module facade', () => {
  it('exposes a default pipeline singleton facade and resets state', async () => {
    resetWorldbookPipelineState();
    expect(typeof syncWorldbook).toBe('function');
    expect(typeof restoreSummaryIndexContent).toBe('function');
    expect(PipelineClass).toBe(WorldbookSyncPipeline);
    expect(typeof createGatewayCleanupStore).toBe('function');
  });
});
