import { describe, expect, it } from 'vitest';

import { DEFAULT_MATE_CONFIG } from '../../src/core/defaults/templates';
import type {
  SheetExportConfig,
  TableCellValue,
  TableDatabase,
  TableRow,
  TableSheet,
} from '../../src/core/types/table';
import {
  DEFAULT_VISUALIZER_UNDO_LIMIT,
  VISUALIZER_TEMP_ROW_PREFIX,
  VisualizerService,
  formatCsv,
  formatMarkdownTable,
  parseCsv,
  parseMarkdownTable,
} from '../../src/services/visualizer';

function makeExportConfig(name: string): SheetExportConfig {
  return {
    enabled: false,
    splitByRow: false,
    entryName: name,
    entryType: 'constant',
    keywords: '',
    preventRecursion: true,
    injectionTemplate: '',
    extraIndexEnabled: false,
    extraIndexEntryName: `${name}-索引`,
    extraIndexColumns: [],
    extraIndexColumnModes: {},
    extraIndexInjectionTemplate: '',
    entryPlacement: { position: 'at_depth_as_system', depth: 2, order: 10000 },
    extraIndexPlacement: { position: 'at_depth_as_system', depth: 2, order: 10010 },
    fixedEntryPlacement: { position: 'before_char', depth: 2, order: 99981 },
    fixedIndexPlacement: { position: 'before_char', depth: 2, order: 99980 },
  };
}

function makeSheet(
  key: string,
  name: string,
  headers: string[],
  rows: TableCellValue[][],
  orderNo: number,
): TableSheet {
  return {
    uid: key,
    name,
    sourceData: {
      note: '',
      initNode: '',
      deleteNode: '',
      updateNode: '',
      insertNode: '',
      ddl: `CREATE TABLE ${key} (\n  row_id INTEGER PRIMARY KEY, -- 行号\n${headers
        .map((header, index) => `  col_${index + 1} TEXT${index < headers.length - 1 ? ',' : ''} -- ${header}`)
        .join('\n')}\n);`,
    },
    content: [
      ['row_id', ...headers],
      ...rows.map((row, index) => [String(index + 1), ...row] as TableRow),
    ],
    updateConfig: {
      uiSentinel: -1,
      contextDepth: -1,
      updateFrequency: -1,
      batchSize: -1,
      skipFloors: -1,
    },
    exportConfig: makeExportConfig(name),
    orderNo,
  };
}

function makeDatabase(): TableDatabase {
  return {
    mate: JSON.parse(JSON.stringify(DEFAULT_MATE_CONFIG)),
    sheet_players: makeSheet(
      'sheet_players',
      '角色表',
      ['姓名', '年龄', '备注'],
      [['阿明', '20', '剑士'], ['小红', '18', '法师']],
      1,
    ),
    sheet_items: makeSheet(
      'sheet_items',
      '物品表',
      ['名称', '数量'],
      [['药水', '3'], ['剑士徽章', '1']],
      0,
    ),
  };
}

function createService(options: ConstructorParameters<typeof VisualizerService>[0] = {}): VisualizerService {
  const service = new VisualizerService(options);
  service.load(makeDatabase());
  return service;
}

describe('VisualizerService — view models and loading', () => {
  it('builds ordered view models with headers, rows, columns, stats and dirty flags', () => {
    const service = createService();
    const views = service.getTableViews();
    expect(views.map(view => view.sheetKey)).toEqual(['sheet_items', 'sheet_players']);
    expect(views.map(view => view.sheetName)).toEqual(['物品表', '角色表']);

    const players = service.getTableViewModel('sheet_players')!;
    expect(players.headers).toEqual(['姓名', '年龄', '备注']);
    expect(players.columns.map(column => column.label)).toEqual(['姓名', '年龄', '备注']);
    expect(players.columns.map(column => column.index)).toEqual([0, 1, 2]);
    expect(players.columns.every(column => column.editable && !column.locked)).toBe(true);
    expect(players.rowCount).toBe(2);
    expect(players.columnCount).toBe(3);
    expect(players.dirty).toBe(false);
    expect(players.isTemplate).toBe(false);
    expect(players.readonly).toBe(false);
    expect(players.rows[0].rowId).toBe('1');
    expect(players.rows[0].cells.map(cell => cell.value)).toEqual(['阿明', '20', '剑士']);
    expect(players.rows[0].cells[0]).toMatchObject({ rowId: '1', columnKey: '姓名', columnIndex: 0, locked: false });
    expect(players.columnStats[0]).toEqual({
      columnKey: '姓名',
      header: '姓名',
      columnIndex: 0,
      totalCount: 2,
      nonEmptyCount: 2,
      emptyCount: 0,
      distinctCount: 2,
      maxLength: 2,
    });
    expect(service.getSheetSummaries()).toEqual([
      { key: 'sheet_items', name: '物品表', rowCount: 2, columnCount: 2 },
      { key: 'sheet_players', name: '角色表', rowCount: 2, columnCount: 3 },
    ]);
  });

  it('normalizes load input, preserves unknown fields, and fills a missing mate', () => {
    const raw: Record<string, unknown> = {
      mate: { type: 'chatSheets', version: 1, customFlag: true, globalInjectionConfig: DEFAULT_MATE_CONFIG.globalInjectionConfig },
      customTopLevel: { keep: true },
      sheet_b: makeSheet('sheet_b', '乙表', ['列A'], [['1']], 10),
      sheet_a: makeSheet('sheet_a', '甲表', ['列A'], [['2']], 5),
    };
    const service = new VisualizerService();
    service.load(raw);
    expect(service.getTableViews().map(view => view.sheetKey)).toEqual(['sheet_a', 'sheet_b']);
    expect(service.getTableViews().map(view => view.dirty)).toEqual([false, false]);
    const database = service.getDatabase();
    expect((database.sheet_a as TableSheet).orderNo).toBe(0);
    expect((database.sheet_b as TableSheet).orderNo).toBe(1);
    expect((database.mate as unknown as Record<string, unknown>).customFlag).toBe(true);
    expect(database.customTopLevel).toEqual({ keep: true });

    const emptyService = new VisualizerService();
    emptyService.load(null);
    expect(emptyService.getTableViews()).toEqual([]);
    expect(emptyService.getDatabase().mate).toEqual(DEFAULT_MATE_CONFIG);

    const brokenMateService = new VisualizerService();
    brokenMateService.load({ mate: 'bad', sheet_a: makeSheet('sheet_a', '甲表', ['列A'], [], 0) });
    expect(brokenMateService.getDatabase().mate).toEqual(DEFAULT_MATE_CONFIG);
    expect(brokenMateService.getTableViews()).toHaveLength(1);
  });

  it('applies template/readonly flags and lock drafts to view models', () => {
    const service = createService({
      templateSheetKeys: ['sheet_players'],
      readonlySheetKeys: ['sheet_items'],
      lockDrafts: {
        sheet_players: { rows: [0], cols: [1], cells: ['1:2'], specialIndexLocked: true },
      },
    });
    const players = service.getTableViewModel('sheet_players')!;
    expect(players.isTemplate).toBe(true);
    expect(players.columns[1].locked).toBe(true);
    expect(players.columns[1].editable).toBe(false);
    expect(players.rows[0].locked).toBe(true);
    expect(players.rows[0].cells.every(cell => cell.locked)).toBe(true);
    expect(players.rows[1].cells[1].locked).toBe(true);
    expect(players.rows[1].cells[2].locked).toBe(true);
    expect(players.rows[1].cells[0].locked).toBe(false);

    const items = service.getTableViewModel('sheet_items')!;
    expect(items.readonly).toBe(true);
    expect(items.columns.every(column => !column.editable)).toBe(true);
    expect(items.columns.every(column => !column.locked)).toBe(true);

    service.setLockDrafts({});
    expect(service.getTableViewModel('sheet_players')!.rows[0].locked).toBeUndefined();
  });

  it('tracks selected sheet without touching history', () => {
    const service = createService();
    expect(service.getSelectedSheetKey()).toBe('sheet_items');
    expect(service.selectSheet('sheet_players')).toBe(true);
    expect(service.getSelectedSheetKey()).toBe('sheet_players');
    expect(service.selectSheet('missing')).toBe(false);
    expect(service.undoDepth).toBe(0);
    expect(service.getSelectedSheetKey()).toBe('sheet_players');
  });
});

describe('VisualizerService — row editing', () => {
  it('edits cells by header or index, marks dirty, and ignores no-op edits', () => {
    const service = createService();
    expect(service.editCell('sheet_players', '1', '备注', '骑士')).toBe(true);
    expect(service.getTableViewModel('sheet_players')!.rows[0].cells[2].value).toBe('骑士');
    expect(service.getTableViewModel('sheet_players')!.dirty).toBe(true);
    expect(service.getTableViewModel('sheet_items')!.dirty).toBe(false);
    expect(service.undoDepth).toBe(1);

    expect(service.editCell('sheet_players', '1', '备注', '骑士')).toBe(false);
    expect(service.undoDepth).toBe(1);

    expect(service.editCell('sheet_players', '2', 1, '19')).toBe(true);
    expect(service.getTableViewModel('sheet_players')!.rows[1].cells[1].value).toBe('19');

    expect(service.editCell('sheet_players', '2', 1, null)).toBe(true);
    expect(service.getTableViewModel('sheet_players')!.rows[1].cells[1].value).toBe('');

    expect(service.editCell('sheet_players', '999', '姓名', 'x')).toBe(false);
    expect(() => service.editCell('sheet_players', '1', '不存在', 'x')).toThrow(/不存在/);
    expect(() => service.editCell('missing', '1', '姓名', 'x')).toThrow(/不存在/);
  });

  it('inserts temporary rows with values by record/array and at an index', () => {
    let counter = 0;
    const service = createService({ tempRowIdFactory: () => `${VISUALIZER_TEMP_ROW_PREFIX}test_${++counter}` });
    const rowId = service.insertRow('sheet_players', { values: { 姓名: '阿强', 年龄: '30' } });
    expect(rowId).toBe(`${VISUALIZER_TEMP_ROW_PREFIX}test_1`);
    const rows = service.getTableViewModel('sheet_players')!.rows;
    expect(rows).toHaveLength(3);
    expect(rows[2].rowId).toBe(rowId);
    expect(rows[2].isTemporary).toBe(true);
    expect(rows[2].cells.map(cell => cell.value)).toEqual(['阿强', '30', '']);

    const insertedAt = service.insertRow('sheet_players', { rowId: '9', values: ['新人', '16'], at: 0 });
    expect(insertedAt).toBe('9');
    const reordered = service.getTableViewModel('sheet_players')!.rows;
    expect(reordered.map(row => row.rowId)).toEqual(['9', '1', '2', rowId]);
    expect(reordered[0].isTemporary).toBeUndefined();

    expect(() => service.insertRow('sheet_players', { rowId: '1' })).toThrow(/已存在/);
    expect(() => service.insertRow('sheet_players', { rowId: '  ' })).toThrow(/不能为空/);
    expect(() => service.insertRow('sheet_players', { values: { 不存在: 'x' } })).toThrow(/不存在/);
  });

  it('deletes and reorders rows with undo/redo', () => {
    const service = createService();
    expect(service.deleteRow('sheet_players', '1')).toBe(true);
    expect(service.getTableViewModel('sheet_players')!.rows.map(row => row.rowId)).toEqual(['2']);
    expect(service.deleteRow('sheet_players', 'missing')).toBe(false);

    expect(service.reorderRow('sheet_players', '2', 0)).toBe(false);
    const tempId = service.insertRow('sheet_players', { values: ['阿强', '30', '猎人'] });
    expect(service.reorderRow('sheet_players', tempId, 0)).toBe(true);
    expect(service.getTableViewModel('sheet_players')!.rows.map(row => row.rowId)).toEqual([tempId, '2']);
    expect(service.reorderRow('sheet_players', 'missing', 0)).toBe(false);

    expect(service.undo()).toBe(true);
    expect(service.getTableViewModel('sheet_players')!.rows.map(row => row.rowId)).toEqual(['2', tempId]);
    expect(service.undo()).toBe(true);
    expect(service.getTableViewModel('sheet_players')!.rows.map(row => row.rowId)).toEqual(['2']);
    expect(service.redo()).toBe(true);
    expect(service.getTableViewModel('sheet_players')!.rows.map(row => row.rowId)).toEqual(['2', tempId]);

    while (service.canUndo) service.undo();
    expect(service.getTableViewModel('sheet_players')!.rows.map(row => row.rowId)).toEqual(['1', '2']);
    expect(service.getTableViewModel('sheet_players')!.dirty).toBe(false);
  });
});

describe('VisualizerService — column editing', () => {
  it('adds columns at the end or at an index with null cells', () => {
    const service = createService();
    expect(service.addColumn('sheet_players', '职业')).toBe(3);
    let view = service.getTableViewModel('sheet_players')!;
    expect(view.headers).toEqual(['姓名', '年龄', '备注', '职业']);
    expect(view.rows.map(row => row.cells[3].value)).toEqual(['', '']);
    expect((service.getDatabase().sheet_players as TableSheet).content[1][4]).toBeNull();

    expect(service.addColumn('sheet_players', '编号', { at: 0 })).toBe(0);
    view = service.getTableViewModel('sheet_players')!;
    expect(view.headers).toEqual(['编号', '姓名', '年龄', '备注', '职业']);
    expect(view.rows[0].cells.map(cell => cell.value)).toEqual(['', '阿明', '20', '剑士', '']);

    expect(() => service.addColumn('sheet_players', '姓名')).toThrow(/已存在/);
    expect(() => service.addColumn('sheet_players', '  ')).toThrow(/不能为空/);
  });

  it('renames columns and keeps extra-index config in sync', () => {
    const service = createService();
    service.updateExportConfig('sheet_players', {
      extraIndexEnabled: true,
      extraIndexColumns: ['备注', '姓名'],
      extraIndexColumnModes: { 备注: 'index_only' },
    });
    expect(service.renameColumn('sheet_players', '备注', '简介')).toBe(true);
    const view = service.getTableViewModel('sheet_players')!;
    expect(view.headers).toEqual(['姓名', '年龄', '简介']);
    const exportConfig = (service.getDatabase().sheet_players as TableSheet).exportConfig;
    expect(exportConfig.extraIndexColumns).toEqual(['简介', '姓名']);
    expect(exportConfig.extraIndexColumnModes).toEqual({ 简介: 'index_only' });

    expect(service.renameColumn('sheet_players', 2, '简介')).toBe(false);
    expect(() => service.renameColumn('sheet_players', 2, '姓名')).toThrow(/已存在/);
    expect(() => service.renameColumn('sheet_players', 2, '')).toThrow(/不能为空/);
  });

  it('deletes and reorders columns by header or index', () => {
    const service = createService();
    expect(service.deleteColumn('sheet_players', '年龄')).toBe(true);
    let view = service.getTableViewModel('sheet_players')!;
    expect(view.headers).toEqual(['姓名', '备注']);
    expect(view.rows.map(row => row.cells.map(cell => cell.value))).toEqual([
      ['阿明', '剑士'],
      ['小红', '法师'],
    ]);

    expect(service.reorderColumn('sheet_players', 0, 1)).toBe(true);
    view = service.getTableViewModel('sheet_players')!;
    expect(view.headers).toEqual(['备注', '姓名']);
    expect(view.rows.map(row => row.cells.map(cell => cell.value))).toEqual([
      ['剑士', '阿明'],
      ['法师', '小红'],
    ]);

    expect(service.reorderColumn('sheet_players', '姓名', 0)).toBe(true);
    expect(service.reorderColumn('sheet_players', '姓名', 0)).toBe(false);
    expect(() => service.deleteColumn('sheet_players', 5)).toThrow(/超出范围/);
    expect(() => service.reorderColumn('sheet_players', '不存在', 0)).toThrow(/不存在/);

    service.undo();
    expect(service.getTableViewModel('sheet_players')!.headers).toEqual(['备注', '姓名']);
    service.deleteColumn('sheet_players', '备注');
    expect(service.reorderColumn('sheet_players', 0, 0)).toBe(false);
  });
});

describe('VisualizerService — sheet and metadata editing', () => {
  it('adds sheets with defaults, stable keys, and merged overrides', () => {
    const service = createService();
    const key = service.addSheet({ name: '敌人表' });
    expect(key).toMatch(/^sheet_/);
    const sheet = service.getDatabase()[key] as TableSheet;
    expect(sheet.uid).toBe(key);
    expect(sheet.name).toBe('敌人表');
    expect(sheet.content).toEqual([['row_id', '列1', '列2']]);
    expect(sheet.sourceData).toMatchObject({
      note: '新表格说明',
      initNode: '',
      deleteNode: '',
      updateNode: '',
      insertNode: '',
    });
    expect(sheet.sourceData.ddl).toContain('CREATE TABLE');
    expect(sheet.updateConfig).toMatchObject({
      uiSentinel: -1,
      contextDepth: -1,
      updateFrequency: -1,
      batchSize: -1,
      skipFloors: -1,
    });
    expect(sheet.exportConfig.entryName).toBe('敌人表');
    expect(sheet.exportConfig.extraIndexEntryName).toBe('敌人表-索引');
    expect(sheet.orderNo).toBe(2);
    expect(service.getSelectedSheetKey()).toBe(key);
    expect(service.getTableViews().at(-1)!.sheetKey).toBe(key);
    expect(service.getTableViewModel(key)!.dirty).toBe(true);

    const key2 = service.addSheet({
      name: '任务表',
      key: 'sheet_custom',
      headers: ['标题', '状态'],
      sourceData: { note: '自定义说明' },
      updateConfig: { batchSize: 4 },
      exportConfig: { enabled: true },
    });
    const sheet2 = service.getDatabase()[key2] as TableSheet;
    expect(key2).toBe('sheet_custom');
    expect(sheet2.content).toEqual([['row_id', '标题', '状态']]);
    expect(sheet2.sourceData.note).toBe('自定义说明');
    expect(sheet2.updateConfig.batchSize).toBe(4);
    expect(sheet2.updateConfig.uiSentinel).toBe(-1);
    expect(sheet2.exportConfig.enabled).toBe(true);
    expect(sheet2.exportConfig.entryName).toBe('任务表');

    expect(() => service.addSheet({ name: '任务表' })).toThrow(/重复/);
    expect(() => service.addSheet({ name: '新表', key: 'bad_key' })).toThrow(/sheet_/);
    expect(() => service.addSheet({ name: '新表', key: 'sheet_custom' })).toThrow(/已存在/);
    expect(() => service.addSheet({ name: '坏表', headers: ['列', '列'] })).toThrow(/重复/);
  });

  it('allocates hashed keys when slugs collide and supports explicit content', () => {
    const service = createService();
    const first = service.addSheet({ name: 'Test' });
    expect(first).toBe('sheet_test');
    const second = service.addSheet({ name: 'test!' });
    expect(second).not.toBe(first);
    expect(second).toMatch(/^sheet_test_[0-9a-f]{10}$/);

    const key = service.addSheet({
      name: '导入内容表',
      content: [['row_id', 'A', 'B'], ['7', 'x', 'y']],
    });
    const sheet = service.getDatabase()[key] as TableSheet;
    expect(sheet.content).toEqual([['row_id', 'A', 'B'], ['7', 'x', 'y']]);
    expect(service.getTableViewModel(key)!.headers).toEqual(['A', 'B']);
  });

  it('renames sheets, accumulating aliases and updating export config', () => {
    const service = createService();
    expect(service.renameSheet('sheet_players', '英雄表')).toBe(true);
    let sheet = service.getDatabase().sheet_players as TableSheet;
    expect(sheet.name).toBe('英雄表');
    expect(sheet.sourceData.tableAliases).toEqual(['角色表']);
    expect(sheet.exportConfig.entryName).toBe('英雄表');
    expect(sheet.exportConfig.extraIndexEntryName).toBe('英雄表-索引');

    expect(service.renameSheet('sheet_players', '探险队')).toBe(true);
    sheet = service.getDatabase().sheet_players as TableSheet;
    expect(sheet.sourceData.tableAliases).toEqual(['角色表', '英雄表']);
    expect(sheet.exportConfig.entryName).toBe('探险队');

    expect(service.renameSheet('sheet_players', '探险队')).toBe(false);
    expect(() => service.renameSheet('sheet_players', '物品表')).toThrow(/重复/);
    expect(() => service.renameSheet('sheet_players', '  ')).toThrow(/不能为空/);

    service.undo();
    sheet = service.getDatabase().sheet_players as TableSheet;
    expect(sheet.name).toBe('英雄表');
    expect(sheet.sourceData.tableAliases).toEqual(['角色表']);
  });

  it('deletes and reorders sheets, updating orderNo and selection', () => {
    const service = createService();
    service.selectSheet('sheet_players');
    expect(service.reorderSheet('sheet_players', 0)).toBe(true);
    let db = service.getDatabase();
    expect((db.sheet_players as TableSheet).orderNo).toBe(0);
    expect((db.sheet_items as TableSheet).orderNo).toBe(1);
    expect(service.getTableViews().map(view => view.sheetKey)).toEqual(['sheet_players', 'sheet_items']);
    expect(service.reorderSheet('sheet_players', 0)).toBe(false);
    expect(service.reorderSheet('sheet_items', 99)).toBe(false);

    expect(service.deleteSheet('sheet_players')).toBe(true);
    expect(service.deleteSheet('sheet_players')).toBe(false);
    db = service.getDatabase();
    expect(db.sheet_players).toBeUndefined();
    expect(service.getSelectedSheetKey()).toBe('sheet_items');
    expect(service.getTableViews().map(view => view.sheetKey)).toEqual(['sheet_items']);

    const reAdded = service.addSheet({ name: '角色表' });
    expect(reAdded).not.toBe('sheet_players');
    expect(service.getTableViews().map(view => view.sheetKey)).toEqual(['sheet_items', reAdded]);

    expect(service.undo()).toBe(true);
    expect(service.undo()).toBe(true);
    expect(service.getTableViews().map(view => view.sheetKey)).toEqual(['sheet_players', 'sheet_items']);
    expect(service.getDatabase().sheet_players).toBeDefined();
  });

  it('edits sourceData, DDL, updateConfig, and exportConfig', () => {
    const service = createService();
    expect(service.updateSourceData('sheet_players', { note: '新的说明', tableAliases: ['主角'] })).toBe(true);
    let sheet = service.getDatabase().sheet_players as TableSheet;
    expect(sheet.sourceData.note).toBe('新的说明');
    expect(sheet.sourceData.tableAliases).toEqual(['主角']);
    expect(service.updateSourceData('sheet_players', { note: undefined })).toBe(true);
    sheet = service.getDatabase().sheet_players as TableSheet;
    expect(sheet.sourceData.note).toBeUndefined();

    const validDdl = 'CREATE TABLE hero (\n  row_id INTEGER PRIMARY KEY, -- 行号\n  name TEXT -- 姓名\n);';
    expect(service.setSheetDdl('sheet_players', validDdl)).toBe(true);
    expect((service.getDatabase().sheet_players as TableSheet).sourceData.ddl).toBe(validDdl);
    const validation = service.validateDdl(validDdl, 'sheet_players');
    expect(validation).toMatchObject({
      valid: false,
      empty: false,
      tableName: 'hero',
      columnNames: ['row_id', 'name'],
    });
    expect(validation.issues.some(issue => issue.includes('列数'))).toBe(true);
    const matchingDdl = makeSheet('sheet_players', '角色表', ['姓名', '年龄', '备注'], [], 0).sourceData.ddl!;
    expect(service.validateDdl(matchingDdl, 'sheet_players').valid).toBe(true);
    expect(service.validateDdl('', 'sheet_players')).toMatchObject({ valid: false, empty: true });
    const noPk = 'CREATE TABLE t (row_id TEXT, a TEXT);';
    expect(service.validateDdl(noPk).valid).toBe(false);
    expect(service.validateDdl(noPk).issues.join(' ')).toContain('row_id INTEGER PRIMARY KEY');

    expect(service.updateUpdateConfig('sheet_players', { batchSize: 5, contextDepth: 2 })).toBe(true);
    sheet = service.getDatabase().sheet_players as TableSheet;
    expect(sheet.updateConfig).toMatchObject({ batchSize: 5, contextDepth: 2, uiSentinel: -1 });
    expect(service.updateUpdateConfig('sheet_players', { uiSentinel: 3 })).toBe(true);
    expect((service.getDatabase().sheet_players as TableSheet).updateConfig.uiSentinel).toBe(3);
    expect(service.updateUpdateConfig('sheet_players', { sendLatestRows: 4 })).toBe(true);
    expect((service.getDatabase().sheet_players as TableSheet).updateConfig.uiSentinel).toBe(-1);

    expect(service.updateExportConfig('sheet_players', {
      enabled: true,
      entryPlacement: { depth: 6 } as never,
      extraIndexColumns: ['姓名'],
    })).toBe(true);
    const exportConfig = (service.getDatabase().sheet_players as TableSheet).exportConfig;
    expect(exportConfig.enabled).toBe(true);
    expect(exportConfig.entryPlacement).toEqual({ position: 'at_depth_as_system', depth: 6, order: 10000 });
    expect(exportConfig.extraIndexColumns).toEqual(['姓名']);
  });
});

describe('VisualizerService — undo/redo bounds', () => {
  it('bounds the undo stack and clears redo on new edits', () => {
    const service = createService({ undoLimit: 2 });
    service.editCell('sheet_players', '1', '备注', 'v1');
    service.editCell('sheet_players', '1', '备注', 'v2');
    service.editCell('sheet_players', '1', '备注', 'v3');
    expect(service.undoDepth).toBe(2);
    expect(service.undo()).toBe(true);
    expect(service.getTableViewModel('sheet_players')!.rows[0].cells[2].value).toBe('v2');
    expect(service.redoDepth).toBe(1);
    service.editCell('sheet_players', '1', '备注', 'v4');
    expect(service.canRedo).toBe(false);
    expect(service.redoDepth).toBe(0);
    expect(service.undo()).toBe(true);
    expect(service.undo()).toBe(true);
    expect(service.getTableViewModel('sheet_players')!.rows[0].cells[2].value).toBe('v1');
    expect(service.canUndo).toBe(false);
    expect(service.undo()).toBe(false);
  });

  it('supports a zero undo limit and default limit constant', () => {
    expect(DEFAULT_VISUALIZER_UNDO_LIMIT).toBe(50);
    const service = createService({ undoLimit: 0 });
    service.editCell('sheet_players', '1', '备注', 'x');
    expect(service.canUndo).toBe(false);
    expect(service.undo()).toBe(false);
    expect(service.getTableViewModel('sheet_players')!.rows[0].cells[2].value).toBe('x');
  });
});

describe('VisualizerService — search', () => {
  it('searches across sheets, reports matched columns, and filters temporary rows', () => {
    const service = createService();
    const result = service.searchRows('剑士');
    expect(result.totalMatches).toBe(2);
    expect(result.sheetsSearched).toBe(2);
    expect(result.matches.map(match => [match.sheetKey, match.rowId, match.matchedColumns])).toEqual([
      ['sheet_items', '2', ['名称']],
      ['sheet_players', '1', ['备注']],
    ]);
    expect(result.matches[0].cells).toEqual({ 名称: '剑士徽章', 数量: '1' });
    expect(result.matches[0].rowIndex).toBe(1);
    expect(result.matches[0].isTemporary).toBe(false);

    service.insertRow('sheet_players', { values: ['临时剑士', '99', ''] });
    expect(service.searchRows('剑士', { includeTemporaryRows: false }).totalMatches).toBe(2);
    const withTemp = service.searchRows('剑士');
    expect(withTemp.totalMatches).toBe(3);
    expect(withTemp.matches[2].isTemporary).toBe(true);
    expect(withTemp.matches[2].sheetKey).toBe('sheet_players');
  });

  it('supports sheet/column filters, exact mode, regex, and pagination', () => {
    const service = createService();
    expect(service.searchRows('剑士', { sheetKey: 'sheet_items' }).matches.map(match => match.rowId)).toEqual(['2']);
    expect(service.searchRows('剑士', { columns: ['备注'] }).matches.map(match => match.rowId)).toEqual(['1']);
    expect(service.searchRows('剑士', { columns: ['不存在'] }).totalMatches).toBe(0);

    expect(service.searchRows('阿明', { matchMode: 'exact' }).totalMatches).toBe(1);
    expect(service.searchRows('阿', { matchMode: 'exact' }).totalMatches).toBe(0);
    expect(service.searchRows('^阿', { useRegex: true }).matches.map(match => match.rowId)).toEqual(['1']);
    const invalidRegex = service.searchRows('[', { useRegex: true });
    expect(invalidRegex.totalMatches).toBe(0);
    expect(invalidRegex.error).toContain('正则');

    const firstTemp = service.insertRow('sheet_items', { values: ['剑士护符', '1'] });
    const secondTemp = service.insertRow('sheet_items', { values: ['剑士卷轴', '2'] });
    const paged = service.searchRows('剑士', { offset: 1, limit: 2 });
    expect(paged.totalMatches).toBe(4);
    expect(paged.matches).toHaveLength(2);
    expect(paged.matches.map(match => match.rowId)).toEqual([firstTemp, secondTemp]);
    expect(service.searchRows('剑士', { offset: 10 }).totalMatches).toBe(4);
    expect(service.searchRows('剑士', { offset: 10 }).matches).toEqual([]);
    expect(service.searchRows('').totalMatches).toBe(0);
  });

  it('honors case sensitivity', () => {
    const service = createService();
    service.insertRow('sheet_items', { values: ['Potion', '1'] });
    expect(service.searchRows('potion', { columns: ['名称'] }).totalMatches).toBe(1);
    expect(service.searchRows('potion', { columns: ['名称'], caseSensitive: true }).totalMatches).toBe(0);
    expect(service.searchRows('Potion', { columns: ['名称'], caseSensitive: true }).totalMatches).toBe(1);
  });
});

describe('VisualizerService — diff summary', () => {
  it('starts clean and reports row/column/meta changes against the baseline', () => {
    const service = createService();
    expect(service.hasPendingChanges()).toBe(false);
    const clean = service.getPendingChangesSummary();
    expect(clean).toMatchObject({
      hasChanges: false,
      dirtySheetKeys: [],
      addedSheets: [],
      removedSheets: [],
      renamedSheets: [],
      reorderedSheets: false,
      modifiedSheets: [],
    });

    service.editCell('sheet_players', '1', '备注', '骑士');
    let summary = service.getPendingChangesSummary();
    expect(summary.hasChanges).toBe(true);
    expect(summary.dirtySheetKeys).toEqual(['sheet_players']);
    expect(summary.modifiedSheets).toEqual([{
      sheetKey: 'sheet_players',
      sheetName: '角色表',
      rowsAdded: 0,
      rowsRemoved: 0,
      rowsUpdated: 1,
      columnsAdded: [],
      columnsRemoved: [],
      columnsRenamed: [],
      columnsReordered: false,
      metaChanged: [],
    }]);
    expect(summary.totals.rowsUpdated).toBe(1);

    service.insertRow('sheet_players', { values: ['阿强', '30', ''] });
    service.deleteRow('sheet_players', '2');
    summary = service.getPendingChangesSummary();
    expect(summary.modifiedSheets[0]).toMatchObject({ rowsAdded: 1, rowsRemoved: 1, rowsUpdated: 1 });
    expect(summary.totals).toMatchObject({ rowsAdded: 1, rowsRemoved: 1, rowsUpdated: 1 });
  });

  it('summarizes column add/rename/delete/reorder and meta changes', () => {
    const service = createService();
    service.addColumn('sheet_items', '说明');
    let summary = service.getPendingChangesSummary();
    expect(summary.modifiedSheets[0].columnsAdded).toEqual(['说明']);
    expect(summary.modifiedSheets[0].columnsRenamed).toEqual([]);
    service.undo();

    service.renameColumn('sheet_items', '数量', '库存');
    summary = service.getPendingChangesSummary();
    expect(summary.modifiedSheets[0].columnsRenamed).toEqual([{ columnIndex: 1, from: '数量', to: '库存' }]);
    expect(summary.modifiedSheets[0].columnsAdded).toEqual([]);
    expect(summary.modifiedSheets[0].columnsRemoved).toEqual([]);
    service.undo();

    service.deleteColumn('sheet_items', '数量');
    summary = service.getPendingChangesSummary();
    expect(summary.modifiedSheets[0].columnsRemoved).toEqual(['数量']);
    service.undo();

    service.reorderColumn('sheet_items', '数量', 0);
    summary = service.getPendingChangesSummary();
    expect(summary.modifiedSheets[0].columnsReordered).toBe(true);
    expect(summary.modifiedSheets[0].columnsRenamed).toEqual([]);
    expect(summary.modifiedSheets[0].columnsAdded).toEqual([]);
    service.undo();

    service.updateSourceData('sheet_players', { note: '改说明' });
    expect(service.getPendingChangesSummary().modifiedSheets[0].metaChanged).toEqual(['sourceData']);
    service.setSheetDdl('sheet_players', 'CREATE TABLE x (row_id INTEGER PRIMARY KEY, a TEXT);');
    expect(service.getPendingChangesSummary().modifiedSheets[0].metaChanged).toEqual(['sourceData', 'ddl']);
    service.updateUpdateConfig('sheet_players', { batchSize: 9 });
    service.updateExportConfig('sheet_players', { enabled: true });
    expect(service.getPendingChangesSummary().modifiedSheets[0].metaChanged).toEqual([
      'sourceData',
      'ddl',
      'updateConfig',
      'exportConfig',
    ]);
  });

  it('summarizes sheet add/remove/rename/reorder', () => {
    const service = createService();
    service.addSheet({ name: '敌人表', key: 'sheet_enemies' });
    let summary = service.getPendingChangesSummary();
    expect(summary.addedSheets).toEqual([{ sheetKey: 'sheet_enemies', name: '敌人表', rowCount: 0, columnCount: 2 }]);
    expect(summary.totals.sheetsAdded).toBe(1);
    expect(summary.dirtySheetKeys).toEqual(['sheet_enemies']);

    service.renameSheet('sheet_players', '英雄表');
    summary = service.getPendingChangesSummary();
    expect(summary.renamedSheets).toEqual([{ sheetKey: 'sheet_players', beforeName: '角色表', afterName: '英雄表' }]);
    expect(summary.modifiedSheets.find(item => item.sheetKey === 'sheet_players')!.metaChanged).toEqual([
      'name',
      'sourceData',
      'exportConfig',
    ]);
    expect(summary.totals.sheetsRenamed).toBe(1);

    service.reorderSheet('sheet_items', 2);
    summary = service.getPendingChangesSummary();
    expect(summary.reorderedSheets).toBe(true);
    expect(summary.totals.sheetsRenamed).toBe(1);

    service.deleteSheet('sheet_items');
    summary = service.getPendingChangesSummary();
    expect(summary.removedSheets).toEqual([{ sheetKey: 'sheet_items', name: '物品表', rowCount: 2, columnCount: 2 }]);
    expect(summary.totals.sheetsRemoved).toBe(1);
    expect(summary.dirtySheetKeys).not.toContain('sheet_items');
  });
});

describe('VisualizerService — commit and discard', () => {
  it('commits the draft as the new baseline and clears history', () => {
    const service = createService();
    service.editCell('sheet_players', '1', '备注', '骑士');
    service.addSheet({ name: '敌人表', key: 'sheet_enemies' });
    const committed = service.commit();
    expect((committed.sheet_players as TableSheet).content[1][3]).toBe('骑士');
    expect(committed.sheet_enemies).toBeDefined();
    expect(service.hasPendingChanges()).toBe(false);
    expect(service.getTableViews().every(view => !view.dirty)).toBe(true);
    expect(service.canUndo).toBe(false);
    expect(service.canRedo).toBe(false);
    expect(service.undoDepth).toBe(0);
    expect((service.getDatabase().sheet_players as TableSheet).content[1][3]).toBe('骑士');

    service.editCell('sheet_players', '1', '备注', '国王');
    expect(service.discardChanges()).toBe(true);
    expect(service.getTableViewModel('sheet_players')!.rows[0].cells[2].value).toBe('骑士');
    expect(service.hasPendingChanges()).toBe(false);
    expect(service.canUndo).toBe(false);
    expect(service.discardChanges()).toBe(false);
  });

  it('discards edits, deletions, added sheets, and restores history state', () => {
    const service = createService();
    service.deleteSheet('sheet_items');
    service.addSheet({ name: '临时表' });
    service.renameSheet('sheet_players', '英雄表');
    expect(service.discardChanges()).toBe(true);
    const views = service.getTableViews();
    expect(views.map(view => view.sheetKey)).toEqual(['sheet_items', 'sheet_players']);
    expect(views.map(view => view.sheetName)).toEqual(['物品表', '角色表']);
    expect(service.hasPendingChanges()).toBe(false);
    expect(service.getSelectedSheetKey()).toBe('sheet_items');
  });
});

describe('VisualizerService — JSON import/export', () => {
  it('roundtrips the full database and single sheets', () => {
    const service = createService();
    const fullJson = service.exportJson();
    const parsed = JSON.parse(fullJson);
    expect(Object.keys(parsed).sort()).toEqual(['mate', 'sheet_items', 'sheet_players']);

    const target = new VisualizerService();
    target.load(JSON.parse(fullJson));
    expect(target.getTableViews().map(view => [view.sheetKey, view.sheetName])).toEqual([
      ['sheet_items', '物品表'],
      ['sheet_players', '角色表'],
    ]);
    expect(target.getTableViewModel('sheet_players')!.rows[0].cells.map(cell => cell.value)).toEqual(['阿明', '20', '剑士']);

    const singleJson = service.exportJson('sheet_players', { pretty: false });
    const singleParsed = JSON.parse(singleJson);
    expect(singleParsed.sheetKey).toBe('sheet_players');
    expect(singleParsed.sheet.name).toBe('角色表');
    expect(singleJson).not.toContain('\n');

    const receiver = new VisualizerService();
    receiver.load({ mate: JSON.parse(JSON.stringify(DEFAULT_MATE_CONFIG)) });
    const added = receiver.importJson(singleJson);
    expect(added).toMatchObject({ ok: true, importedSheetKeys: ['sheet_players'], importedRowCount: 2 });
    expect(receiver.getTableViewModel('sheet_players')!.sheetName).toBe('角色表');

    const override = receiver.importJson(singleJson, { targetSheetKey: 'sheet_copy' });
    expect(override.ok).toBe(true);
    const copy = receiver.getDatabase().sheet_copy as TableSheet;
    expect(copy.uid).toBe('sheet_copy');
    expect(copy.name).toBe('角色表');

    const rawImport = receiver.importJson(JSON.stringify(service.getDatabase().sheet_items), { targetSheetKey: 'sheet_items_raw' });
    expect(rawImport.ok).toBe(true);
    expect(receiver.getTableViewModel('sheet_items_raw')!.rowCount).toBe(2);

    expect(() => service.exportJson('missing')).toThrow(/不存在/);
  });

  it('imports full databases in replace and merge modes as undoable mutations', () => {
    const service = createService();
    service.editCell('sheet_players', '1', '备注', '骑士');
    const replacement = makeDatabase();
    replacement.sheet_players = makeSheet('sheet_players', '角色表', ['姓名', '年龄', '备注'], [['新角色', '1', '游侠']], 1);
    delete replacement.sheet_items;
    (replacement as Record<string, unknown>).sheet_extra = makeSheet('sheet_extra', '额外表', ['列'], [['值']], 2);

    const replaced = service.importJson(JSON.stringify(replacement));
    expect(replaced.ok).toBe(true);
    expect(replaced.importedSheetKeys).toEqual(['sheet_players', 'sheet_extra']);
    expect(service.getTableViews().map(view => view.sheetKey)).toEqual(['sheet_players', 'sheet_extra']);
    expect(service.getTableViewModel('sheet_players')!.rows[0].cells.map(cell => cell.value)).toEqual(['新角色', '1', '游侠']);
    const summary = service.getPendingChangesSummary();
    expect(summary.removedSheets.map(item => item.sheetKey)).toEqual(['sheet_items']);
    expect(summary.modifiedSheets.map(item => item.sheetKey)).toEqual(['sheet_players']);
    expect(summary.addedSheets.map(item => item.sheetKey)).toEqual(['sheet_extra']);

    expect(service.undo()).toBe(true);
    expect(service.getTableViewModel('sheet_players')!.rows[0].cells[2].value).toBe('骑士');

    const mergePayload = {
      mate: JSON.parse(JSON.stringify(DEFAULT_MATE_CONFIG)),
      sheet_players: makeSheet('sheet_players', '角色表', ['姓名', '年龄', '备注'], [['合并角色', '2', '']], 0),
      sheet_merged: makeSheet('sheet_merged', '合并表', ['列'], [['x']], 0),
    };
    const merged = service.importJson(JSON.stringify(mergePayload), { mode: 'merge' });
    expect(merged.ok).toBe(true);
    expect(service.getTableViews().map(view => view.sheetKey)).toEqual(['sheet_items', 'sheet_players', 'sheet_merged']);
    expect(service.getTableViewModel('sheet_players')!.rows[0].cells[0].value).toBe('合并角色');
    expect(service.getTableViewModel('sheet_items')!.rowCount).toBe(2);
    expect(service.getTableViewModel('sheet_merged')!.sheetName).toBe('合并表');
  });

  it('rejects malformed JSON payloads with a result error', () => {
    const service = createService();
    expect(service.importJson('')).toMatchObject({ ok: false, importedSheetKeys: [] });
    expect(service.importJson('{bad').ok).toBe(false);
    expect(service.importJson('{"foo":1}').ok).toBe(false);
    expect(service.importJson('{"sheetKey":"bad","sheet":' + JSON.stringify(makeSheet('bad', 'x', ['a'], [], 0)) + '}').ok).toBe(false);
    expect(service.getTableViews()).toHaveLength(2);
    expect(() => service.importJson('{}', {})).not.toThrow();
  });
});

describe('VisualizerService — CSV export/import', () => {
  it('escapes and parses RFC 4180 fields', () => {
    expect(formatCsv([['a,b', 'he said "hi"', 'line1\nline2', 'plain']])).toBe(
      '"a,b","he said ""hi""","line1\nline2",plain',
    );
    expect(formatCsv([['a', 'b'], ['c', 'd']])).toBe('a,b\r\nc,d');
    expect(formatCsv([['a', 'b'], ['c', 'd']], { lineEnding: '\n' })).toBe('a,b\nc,d');

    const rows = [['名称', '备注'], ['带,逗号', '含"引号"'], ['多行\n内容', ''], ['', 'x|y']];
    const encoded = formatCsv(rows);
    expect(parseCsv(encoded)).toEqual(rows);
    expect(parseCsv('\uFEFFa,b\r\n1,2\r\n')).toEqual([['a', 'b'], ['1', '2']]);
    expect(parseCsv('')).toEqual([]);
    expect(parseCsv('a,"b\nc"')).toEqual([['a', 'b\nc']]);
    expect(parseCsv('a,b\n')).toEqual([['a', 'b']]);
    expect(parseCsv('""')).toEqual([['']]);
  });

  it('exports sheet data with header/row-id/column options', () => {
    const service = createService();
    expect(service.exportCsv('sheet_players')).toBe('姓名,年龄,备注\r\n阿明,20,剑士\r\n小红,18,法师');
    expect(service.exportCsv('sheet_players', { includeRowId: true })).toBe(
      'row_id,姓名,年龄,备注\r\n1,阿明,20,剑士\r\n2,小红,18,法师',
    );
    expect(service.exportCsv('sheet_players', { columns: ['备注', '姓名'], includeHeader: false, lineEnding: '\n' }))
      .toBe('剑士,阿明\n法师,小红');
  });

  it('imports CSV by header name, preserves row_id, and supports replace/append', () => {
    const service = createService();
    const byName = service.importCsv('sheet_players', '年龄,姓名,备注\r\n99,新人,测试\r\n');
    expect(byName).toMatchObject({ ok: true, importedSheetKeys: ['sheet_players'], importedRowCount: 1 });
    let view = service.getTableViewModel('sheet_players')!;
    expect(view.rowCount).toBe(1);
    expect(view.rows[0].isTemporary).toBe(true);
    expect(view.rows[0].cells.map(cell => cell.value)).toEqual(['新人', '99', '测试']);
    expect(view.rows[0].rowId.startsWith(VISUALIZER_TEMP_ROW_PREFIX)).toBe(true);

    const appended = service.importCsv('sheet_players', 'row_id,姓名,年龄,备注\r\n7,加入,30,弓手\r\n7,冲突,31,\r\n', { mode: 'append' });
    expect(appended.ok).toBe(true);
    view = service.getTableViewModel('sheet_players')!;
    expect(view.rowCount).toBe(3);
    expect(view.rows[1].rowId).toBe('7');
    expect(view.rows[1].cells.map(cell => cell.value)).toEqual(['加入', '30', '弓手']);
    expect(view.rows[2].rowId).not.toBe('7');
    expect(view.rows[2].isTemporary).toBe(true);

    const positional = service.importCsv('sheet_players', 'CSV头A,CSV头B,CSV头C\nP1,P2,P3', { mode: 'append' });
    expect(positional.ok).toBe(true);
    view = service.getTableViewModel('sheet_players')!;
    expect(view.rows[3].cells.map(cell => cell.value)).toEqual(['P1', 'P2', 'P3']);

    const headerless = service.importCsv('sheet_players', '无头A,无头B\n', { hasHeader: false });
    expect(headerless.ok).toBe(true);
    view = service.getTableViewModel('sheet_players')!;
    expect(view.rows[0].cells.map(cell => cell.value)).toEqual(['无头A', '无头B', '']);
  });

  it('adopts headers and reports empty/missing-sheet/duplicate errors', () => {
    const service = createService();
    const adopted = service.importCsv('sheet_items', '名称,价格\n剑,100\n盾,50\n', { adoptHeaders: true });
    expect(adopted.ok).toBe(true);
    let view = service.getTableViewModel('sheet_items')!;
    expect(view.headers).toEqual(['名称', '价格']);
    expect(view.rows.map(row => row.cells.map(cell => cell.value))).toEqual([['剑', '100'], ['盾', '50']]);

    const appendedAdopt = service.importCsv('sheet_items', 'row_id,名称,价格\n9,弓,80\n', { mode: 'append', adoptHeaders: true });
    expect(appendedAdopt.ok).toBe(true);
    view = service.getTableViewModel('sheet_items')!;
    expect(view.rowCount).toBe(3);
    expect(view.rows[2].rowId).toBe('9');

    expect(service.importCsv('sheet_items', '   ').ok).toBe(false);
    expect(service.importCsv('missing', 'a,b').ok).toBe(false);
    expect(service.importCsv('sheet_items', 'A,A\n1,2', { adoptHeaders: true }).ok).toBe(false);
    expect(service.getTableViewModel('sheet_items')!.rowCount).toBe(3);

    expect(service.importCsv('sheet_items', '名称,价格\n新剑,1').ok).toBe(true);
    service.undo();
    expect(service.getTableViewModel('sheet_items')!.headers).toEqual(['名称', '价格']);
  });
});

describe('VisualizerService — Markdown export/import', () => {
  it('formats and parses Markdown tables with escaping', () => {
    expect(formatMarkdownTable([['名称', '备注'], ['甲', 'a|b'], ['乙', 'line1\nline2'], ['丙', 'back\\slash']])).toBe(
      '| 名称 | 备注 |\n| --- | --- |\n| 甲 | a\\|b |\n| 乙 | line1<br>line2 |\n| 丙 | back\\\\slash |',
    );
    const rows = [['名称', '备注'], ['甲', 'a|b'], ['乙', 'line1\nline2'], ['丙', 'back\\slash'], ['丁', '']];
    expect(parseMarkdownTable(formatMarkdownTable(rows))).toEqual(rows);
    expect(parseMarkdownTable('| A | B |\n| :--- | ---: |\n| 1 | 2 |')).toEqual([['A', 'B'], ['1', '2']]);
    expect(parseMarkdownTable('')).toEqual([]);
    expect(parseMarkdownTable('text without table')).toEqual([]);
    expect(formatMarkdownTable([])).toBe('');
  });

  it('exports and imports Markdown tables into sheets', () => {
    const service = createService();
    const markdown = service.exportMarkdown('sheet_players');
    expect(markdown).toBe('| 姓名 | 年龄 | 备注 |\n| --- | --- | --- |\n| 阿明 | 20 | 剑士 |\n| 小红 | 18 | 法师 |');
    expect(service.exportMarkdown('sheet_players', { columns: ['备注'], includeRowId: true })).toBe(
      '| row_id | 备注 |\n| --- | --- |\n| 1 | 剑士 |\n| 2 | 法师 |',
    );

    const roundtrip = service.exportMarkdown('sheet_players');
    const receiver = createService();
    const imported = receiver.importMarkdown('sheet_players', roundtrip);
    expect(imported).toMatchObject({ ok: true, importedRowCount: 2 });
    const view = receiver.getTableViewModel('sheet_players')!;
    expect(view.dirty).toBe(true);
    expect(view.rows.map(row => row.cells.map(cell => cell.value))).toEqual([
      ['阿明', '20', '剑士'],
      ['小红', '18', '法师'],
    ]);

    service.editCell('sheet_items', '1', '名称', '含|管道');
    const escaped = service.exportMarkdown('sheet_items');
    const appended = service.importMarkdown('sheet_items', escaped, { mode: 'append' });
    expect(appended.ok).toBe(true);
    expect(service.getTableViewModel('sheet_items')!.rows[2].cells[0].value).toBe('含|管道');

    const adopted = service.importMarkdown('sheet_items', '| 新列A | 新列B |\n| --- | --- |\n| x | y |', { adoptHeaders: true });
    expect(adopted.ok).toBe(true);
    expect(service.getTableViewModel('sheet_items')!.headers).toEqual(['新列A', '新列B']);
    expect(service.importMarkdown('sheet_items', 'no table here').ok).toBe(false);
    expect(service.importMarkdown('missing', '| a |\n| --- |').ok).toBe(false);
  });
});




// ─── Additional regression coverage ────────────────────────────────────────

describe('VisualizerService — import validation and column metadata regressions', () => {
  it('preserves single empty CSV rows and skips trailing blank lines', () => {
    expect(formatCsv([['']])).toBe('""');
    expect(parseCsv('a,b\r\n\r\n')).toEqual([['a', 'b']]);
    const rows = [['备注'], ['a'], ['']];
    expect(parseCsv(formatCsv(rows))).toEqual(rows);
  });

  it('roundtrips literal <br> text and keeps separator-like data rows in Markdown', () => {
    const rows = [['名称', '备注'], ['甲', 'a<br>b'], ['乙', '&lt;']];
    expect(parseMarkdownTable(formatMarkdownTable(rows))).toEqual(rows);
    expect(parseMarkdownTable('| 值 |\n| --- |\n| --- |')).toEqual([['值'], ['---']]);
  });

  it('rejects malformed imported sheets and database payloads without mutating the draft', () => {
    const service = createService();
    const before = JSON.stringify(service.getDatabase());
    const base = makeSheet('sheet_bad', '坏表', ['A'], [['1']], 0);
    const malformedSheets: TableSheet[] = [
      { ...base, content: [['row_id', 'A'], 'oops'] as unknown as TableRow[] },
      { ...base, content: [['姓名', '年龄'], ['阿明', '20']] as unknown as TableRow[] },
      { ...base, content: [['row_id', 'A', 'A']] },
      { ...base, content: [['row_id', 'A'], ['1', 'x'], ['1', 'y']] },
      { ...base, content: [['row_id', 'row_id']] },
      { ...base, content: [['row_id', 'A'], ['', 'x']] },
    ];
    for (const sheet of malformedSheets) {
      const result = service.importJson(JSON.stringify(sheet), { targetSheetKey: 'sheet_imported' });
      expect(result.ok).toBe(false);
      expect(result.importedSheetKeys).toEqual([]);
    }
    expect(service.importJson(JSON.stringify({ sheet_ghost: 123 })).ok).toBe(false);
    expect(service.importJson(JSON.stringify({ mate: 'bad' })).ok).toBe(false);
    expect(JSON.stringify(service.getDatabase())).toBe(before);
    expect(service.canUndo).toBe(false);
  });

  it('keeps sourceData.ddl aligned with add/rename/delete and adoptHeaders', () => {
    const service = createService();
    const sheetKey = 'sheet_players';
    expect(service.addColumn(sheetKey, '职业', { at: 0 })).toBe(0);
    let ddl = (service.getDatabase()[sheetKey] as TableSheet).sourceData.ddl!;
    expect(ddl).toContain('职业');
    expect(service.validateDdl(ddl, sheetKey).valid).toBe(true);

    expect(service.renameColumn(sheetKey, '职业', '身份')).toBe(true);
    ddl = (service.getDatabase()[sheetKey] as TableSheet).sourceData.ddl!;
    expect(ddl).toContain('身份');
    expect(ddl).not.toContain('职业');
    expect(service.validateDdl(ddl, sheetKey).valid).toBe(true);

    expect(service.deleteColumn(sheetKey, '身份')).toBe(true);
    ddl = (service.getDatabase()[sheetKey] as TableSheet).sourceData.ddl!;
    expect(ddl).not.toContain('身份');
    expect(service.validateDdl(ddl, sheetKey).valid).toBe(true);

    const adopted = service.importCsv(sheetKey, '名称,等级,说明\n剑,9,利刃\n', { adoptHeaders: true });
    expect(adopted.ok).toBe(true);
    ddl = (service.getDatabase()[sheetKey] as TableSheet).sourceData.ddl!;
    expect(ddl).toContain('名称');
    expect(ddl).toContain('等级');
    expect(ddl).toContain('说明');
    expect(service.validateDdl(ddl, sheetKey).valid).toBe(true);
  });

  it('rejects reserved row_id headers and prunes export index metadata on delete', () => {
    const service = createService();
    expect(() => service.addColumn('sheet_players', 'row_id')).toThrow(/row_id/);
    expect(() => service.renameColumn('sheet_players', '备注', 'ROW_ID')).toThrow(/row_id/);
    expect(() => service.addSheet({ name: '坏表', headers: ['row_id'] })).toThrow(/row_id/);

    service.updateExportConfig('sheet_players', {
      extraIndexEnabled: true,
      extraIndexColumns: ['备注', '姓名'],
      extraIndexColumnModes: { 备注: 'index_only' },
    });
    expect(service.deleteColumn('sheet_players', '备注')).toBe(true);
    const config = (service.getDatabase().sheet_players as TableSheet).exportConfig;
    expect(config.extraIndexColumns).toEqual(['姓名']);
    expect(config.extraIndexColumnModes).toEqual({});
  });

  it('maps partially matching CSV headers without dropping unmatched columns', () => {
    const service = createService();
    const result = service.importCsv('sheet_players', '姓名,年龄,简介\n阿明,20,剑士', { mode: 'append' });
    expect(result.ok).toBe(true);
    const rows = service.getTableViewModel('sheet_players')!.rows;
    expect(rows[rows.length - 1].cells.map(cell => cell.value)).toEqual(['阿明', '20', '剑士']);
  });
});
