import { describe, expect, it } from 'vitest';
import {
  createDefaultGameTemplate,
  createDefaultRomanceTemplate,
  createDefaultTemplate,
  DEFAULT_GAME_TEMPLATE,
  DEFAULT_MATE_CONFIG,
  DEFAULT_ROMANCE_TEMPLATE,
  DEFAULT_SHEETS_MAP,
  DEFAULT_TEMPLATE_PRESET,
  listBuiltinTemplatePresets,
  relaxDefaultTableDdl,
  ROMANCE_SHEET_OVERRIDES,
} from '../../src/core/defaults/templates';
import {
  getTableSheets,
  isTableMate,
  isTableSheet,
  type TableDatabase,
  type TableSheet,
} from '../../src/core/types/table';
import { sha256Hex } from '../../src/core/utils/sha256';

const SHEET_KEYS = [
  'sheet_dCudvUnH',
  'sheet_DpKcVGqg',
  'sheet_NcBlYRH5',
  'sheet_lEARaBa8',
  'sheet_in05z9vz',
  'sheet_etak47Ve',
  'sheet_3NoMc1wI',
  'sheet_OptionsNew',
];

const GAME_HEADERS: Record<string, string[]> = {
  sheet_dCudvUnH: ['row_id', '主角当前所在地点', '当前时间', '上轮场景时间', '经过的时间'],
  sheet_DpKcVGqg: ['row_id', '人物名称', '性别/年龄', '外貌特征', '职业/身份', '过往经历', '性格特点'],
  sheet_NcBlYRH5: ['row_id', '姓名', '性别/年龄', '一句话介绍', '外貌特征', '持有的重要物品', '是否离场', '过往经历'],
  sheet_lEARaBa8: ['row_id', '技能名称', '技能类型', '等级/阶段', '效果描述'],
  sheet_in05z9vz: ['row_id', '物品名称', '数量', '描述/效果', '类别'],
  sheet_etak47Ve: ['row_id', '任务名称', '任务类型', '发布者', '详细描述', '当前进度', '任务时限', '奖励', '惩罚'],
  sheet_3NoMc1wI: ['row_id', '时间跨度', '地点', '纪要', '概览', '编码索引'],
  sheet_OptionsNew: ['row_id', '选项一', '选项二', '选项三', '选项四'],
};

const ROMANCE_HEADERS: Record<string, string[]> = {
  sheet_dCudvUnH: ['row_id', '全局状态', '当前详细地点', '当前次要地区', '当前主要地区', '上轮场景时间', '经过的时间', '当前时间'],
  sheet_DpKcVGqg: ['row_id', '姓名', '性别', '年龄', '外貌特征', '身份', '近况', '所在地点', '随身财物'],
  sheet_NcBlYRH5: ['row_id', '姓名', '性别', '年龄', '一句话介绍', '外貌特征', '穿着打扮', '所在地点', '在场状态', '人际关系', '过往经历', '交互选项'],
  sheet_3NoMc1wI: ['row_id', '编码索引', '时间跨度', '概览', '纪要', '重要对话'],
};

// SHA-256 of the legacy built templates serialized with JSON.stringify after
// dropping the legacy runtime-only `updateConfig.groupId: -1` sentinel.
const LEGACY_GAME_TEMPLATE_JSON_SHA256 = 'a24039d34bdf2af39c20f95c49b683d4cc71d0cd4e2a54a68af791edc9a76906';
const LEGACY_ROMANCE_TEMPLATE_JSON_SHA256 = '556842ef1293ea706774768310f4e3a905a9916fb7a8703b0b9ee4564877f8d8';

function sheetKeysOf(template: TableDatabase): string[] {
  return Object.keys(template).filter(key => key.startsWith('sheet_'));
}

function sheetOf(template: TableDatabase, sheetKey: string): TableSheet {
  return template[sheetKey] as TableSheet;
}

describe('core/defaults/templates — default sheets map', () => {
  it('exposes the 8 legacy default sheets keyed by their persisted uid', () => {
    expect(Object.keys(DEFAULT_SHEETS_MAP)).toEqual(SHEET_KEYS);
    for (const sheetKey of SHEET_KEYS) {
      const sheet = DEFAULT_SHEETS_MAP[sheetKey];
      expect(isTableSheet(sheet)).toBe(true);
      expect(sheet.uid).toBe(sheetKey);
      expect(sheet.content).toHaveLength(1);
      expect(sheet.content[0]).toEqual(GAME_HEADERS[sheetKey]);
      expect(sheet.content[0][0]).toBe('row_id');
      expect(Object.keys(sheet.updateConfig)).toEqual([
        'uiSentinel',
        'contextDepth',
        'updateFrequency',
        'batchSize',
        'skipFloors',
      ]);
      expect(sheet.updateConfig).toEqual({
        uiSentinel: -1,
        contextDepth: -1,
        updateFrequency: -1,
        batchSize: -1,
        skipFloors: -1,
      });
    }
  });

  it('keeps exact Chinese sheet names and order numbers', () => {
    const expected = [
      ['sheet_dCudvUnH', '全局数据表', 0],
      ['sheet_DpKcVGqg', '主角信息表', 1],
      ['sheet_NcBlYRH5', '重要角色表', 2],
      ['sheet_lEARaBa8', '主角技能表', 3],
      ['sheet_in05z9vz', '背包物品表', 4],
      ['sheet_etak47Ve', '任务与事件表', 5],
      ['sheet_3NoMc1wI', '纪要表', 6],
      ['sheet_OptionsNew', '选项表', 7],
    ] as const;
    for (const [sheetKey, name, orderNo] of expected) {
      expect(DEFAULT_SHEETS_MAP[sheetKey].name).toBe(name);
      expect(DEFAULT_SHEETS_MAP[sheetKey].orderNo).toBe(orderNo);
    }
  });

  it('ports prompts and export configurations faithfully', () => {
    const options = DEFAULT_SHEETS_MAP.sheet_OptionsNew;
    expect(options.sourceData.note).toContain('记录每轮主角可以进行的动作选项。此表有且仅有一行。');
    expect(options.sourceData.note).toContain('选项四');
    expect(options.exportConfig.injectIntoWorldbook).toBe(false);
    expect(options.exportConfig.entryName).toBe('选项表');

    const chronicle = DEFAULT_SHEETS_MAP.sheet_3NoMc1wI;
    expect(chronicle.sourceData.initNode).toBe('故事初始化时，插入一条新记录用于记录初始化剧情。');
    expect(chronicle.sourceData.deleteNode).toBe('禁止删除。');
    expect(chronicle.sourceData.updateNode).toBe('禁止操作。');
    expect(chronicle.exportConfig).toMatchObject({
      enabled: true,
      splitByRow: true,
      entryName: '纪要',
      entryType: 'keyword',
      keywords: '编码索引',
      injectionTemplate: '<记忆回溯>\n$1\n</记忆回溯>',
      extraIndexEntryName: '纪要索引',
      extraIndexColumns: ['概览', '编码索引'],
      extraIndexColumnModes: { 概览: 'index_only', 编码索引: 'both' },
    });
    expect(chronicle.exportConfig.entryPlacement).toEqual({ position: 'at_depth_as_system', depth: 999, order: 10000 });
    expect(chronicle.exportConfig.fixedIndexPlacement).toEqual({ position: 'at_depth_as_system', depth: 9999, order: 99988 });

    const importantChars = DEFAULT_SHEETS_MAP.sheet_NcBlYRH5;
    expect(importantChars.exportConfig.entryName).toBe('重要人物表');
    expect(importantChars.exportConfig.extraIndexInjectionTemplate).toBe('以下为已经登场过的角色：\n<已登场角色>\n$1\n</已登场角色>');
  });

  it('relaxes authored DDL for every default sheet', () => {
    for (const [sheetKey, sheet] of Object.entries(DEFAULT_SHEETS_MAP)) {
      const ddl = sheet.sourceData.ddl ?? '';
      expect(ddl, sheetKey).toMatch(/^CREATE TABLE \w+ \(/);
      expect(ddl, sheetKey).toContain('row_id INTEGER PRIMARY KEY');
      expect(ddl, sheetKey).not.toMatch(/\bNOT\s+NULL\b/i);
      expect(ddl, sheetKey).not.toMatch(/\bUNIQUE\b/i);
      expect(ddl, sheetKey).not.toMatch(/\bCHECK\b/i);
      expect(ddl, sheetKey).not.toMatch(/\bDEFAULT\b/i);
      expect(ddl, sheetKey).not.toMatch(/,\n\);/);
    }
    expect(DEFAULT_SHEETS_MAP.sheet_dCudvUnH.sourceData.ddl).toBe(
      [
        'CREATE TABLE global_state ( -- 全局数据表',
        '  row_id INTEGER PRIMARY KEY, -- 行号',
        '  current_location TEXT, -- 主角当前所在地点',
        '  cur_time TEXT, -- 当前时间',
        '  prev_scene_time TEXT, -- 上轮场景时间',
        '  elapsed_time TEXT -- 经过的时间',
        ');',
      ].join('\n'),
    );
    expect(DEFAULT_SHEETS_MAP.sheet_in05z9vz.sourceData.ddl).toContain('  quantity TEXT, -- 数量\n');
  });
});

describe('core/defaults/templates — assembled templates', () => {
  it('builds the game template from mate plus the 8 relaxed sheets', () => {
    expect(DEFAULT_GAME_TEMPLATE.mate).toEqual(DEFAULT_MATE_CONFIG);
    expect(isTableMate(DEFAULT_GAME_TEMPLATE.mate)).toBe(true);
    expect(sheetKeysOf(DEFAULT_GAME_TEMPLATE)).toEqual(SHEET_KEYS);
    expect(Object.keys(DEFAULT_GAME_TEMPLATE)).toEqual([...SHEET_KEYS, 'mate']);

    for (const sheetKey of SHEET_KEYS) {
      const sheet = sheetOf(DEFAULT_GAME_TEMPLATE, sheetKey);
      expect(sheet).toEqual(DEFAULT_SHEETS_MAP[sheetKey]);
      expect(isTableSheet(sheet)).toBe(true);
      expect(sheet.sourceData.note.length).toBeGreaterThan(0);
      expect(sheet.sourceData.initNode.length).toBeGreaterThan(0);
      expect(sheet.sourceData.deleteNode.length).toBeGreaterThan(0);
      expect(sheet.sourceData.updateNode.length).toBeGreaterThan(0);
      expect(sheet.sourceData.insertNode.length).toBeGreaterThan(0);
    }
    expect(getTableSheets(DEFAULT_GAME_TEMPLATE).map(entry => entry.sheetKey)).toEqual(SHEET_KEYS);
    expect(sha256Hex(JSON.stringify(DEFAULT_GAME_TEMPLATE))).toBe(LEGACY_GAME_TEMPLATE_JSON_SHA256);
  });

  it('builds the romance template by overriding matching sheet names while reusing key/uid/orderNo', () => {
    expect(sheetKeysOf(DEFAULT_ROMANCE_TEMPLATE)).toEqual(SHEET_KEYS);
    expect(Object.keys(DEFAULT_ROMANCE_TEMPLATE)).toEqual([...SHEET_KEYS, 'mate']);
    expect(DEFAULT_ROMANCE_TEMPLATE.mate).toEqual(DEFAULT_MATE_CONFIG);

    for (const [sheetKey, headers] of Object.entries(ROMANCE_HEADERS)) {
      const baseSheet = sheetOf(DEFAULT_GAME_TEMPLATE, sheetKey);
      const sheet = sheetOf(DEFAULT_ROMANCE_TEMPLATE, sheetKey);
      expect(sheet.uid).toBe(baseSheet.uid);
      expect(sheet.uid).toBe(sheetKey);
      expect(sheet.orderNo).toBe(baseSheet.orderNo);
      expect(sheet.name).toBe(baseSheet.name);
      expect(sheet.content[0]).toEqual(headers);
      expect(isTableSheet(sheet)).toBe(true);
      expect(sheet.sourceData.ddl).toMatch(/^CREATE TABLE \w+ \(/);
      expect(sheet.sourceData.ddl).toContain('row_id INTEGER PRIMARY KEY');
      expect(sheet.sourceData.ddl).not.toMatch(/\bNOT\s+NULL\b/i);
    }

    expect(sheetOf(DEFAULT_ROMANCE_TEMPLATE, 'sheet_dCudvUnH').sourceData.ddl).toContain('story_state TEXT, -- 全局状态');
    expect(sheetOf(DEFAULT_ROMANCE_TEMPLATE, 'sheet_DpKcVGqg').sourceData.ddl).toContain('CREATE TABLE protagonist_info');
    expect(sheetOf(DEFAULT_ROMANCE_TEMPLATE, 'sheet_NcBlYRH5').sourceData.ddl).toContain('CREATE TABLE important_non_romance');
    expect(sheetOf(DEFAULT_ROMANCE_TEMPLATE, 'sheet_3NoMc1wI').sourceData.ddl).toContain('code_index TEXT, -- 编码索引');
    expect(sheetOf(DEFAULT_ROMANCE_TEMPLATE, 'sheet_dCudvUnH').exportConfig.fixedEntryPlacement.position)
      .toBe('before_character_definition');
    expect(sheetOf(DEFAULT_ROMANCE_TEMPLATE, 'sheet_NcBlYRH5').exportConfig.extraIndexPlacement)
      .toEqual({ position: 'at_depth_as_system', depth: 10000, order: 8010 });
    expect(sheetOf(DEFAULT_ROMANCE_TEMPLATE, 'sheet_3NoMc1wI').sourceData.note).toContain('重要对话');
  });

  it('keeps the non-overridden sheets identical between game and romance presets', () => {
    for (const sheetKey of ['sheet_lEARaBa8', 'sheet_in05z9vz', 'sheet_etak47Ve', 'sheet_OptionsNew']) {
      expect(sheetOf(DEFAULT_ROMANCE_TEMPLATE, sheetKey)).toEqual(sheetOf(DEFAULT_GAME_TEMPLATE, sheetKey));
    }
    for (const sheetKey of SHEET_KEYS) {
      expect(sheetOf(DEFAULT_ROMANCE_TEMPLATE, sheetKey).updateConfig).not.toHaveProperty('groupId');
    }
    expect(sha256Hex(JSON.stringify(DEFAULT_ROMANCE_TEMPLATE))).toBe(LEGACY_ROMANCE_TEMPLATE_JSON_SHA256);
  });

  it('exposes the 4 romance override sheets under their historical keys', () => {
    expect(Object.keys(ROMANCE_SHEET_OVERRIDES)).toEqual([
      'sheet_global_data',
      'sheet_protagonist',
      'sheet_important_non_romance',
      'sheet_summary',
    ]);
    expect(ROMANCE_SHEET_OVERRIDES.sheet_summary.content[0]).toEqual(ROMANCE_HEADERS.sheet_3NoMc1wI);
    for (const override of Object.values(ROMANCE_SHEET_OVERRIDES)) {
      expect(override.sourceData.ddl).not.toMatch(/\bCHECK\b/i);
      expect(override.updateConfig).not.toHaveProperty('groupId');
    }
  });
});

describe('core/defaults/templates — presets and clone factories', () => {
  it('returns fresh deep clones from every factory', () => {
    const game = createDefaultGameTemplate();
    expect(game).toEqual(DEFAULT_GAME_TEMPLATE);
    expect(game).not.toBe(DEFAULT_GAME_TEMPLATE);

    const romance = createDefaultRomanceTemplate();
    expect(romance).toEqual(DEFAULT_ROMANCE_TEMPLATE);
    expect(romance).not.toBe(DEFAULT_ROMANCE_TEMPLATE);

    expect(createDefaultTemplate('game')).toEqual(DEFAULT_GAME_TEMPLATE);
    expect(createDefaultTemplate('romance')).toEqual(DEFAULT_ROMANCE_TEMPLATE);
    expect(createDefaultTemplate()).toEqual(DEFAULT_ROMANCE_TEMPLATE);

    const first = createDefaultRomanceTemplate();
    const second = createDefaultRomanceTemplate();
    expect(first).not.toBe(second);
    expect(first.mate).not.toBe(second.mate);
    expect(first.mate.globalInjectionConfig.readableEntryPlacement)
      .not.toBe(second.mate.globalInjectionConfig.readableEntryPlacement);
    const firstSheet = sheetOf(first, 'sheet_dCudvUnH');
    const secondSheet = sheetOf(second, 'sheet_dCudvUnH');
    expect(firstSheet).not.toBe(secondSheet);
    expect(firstSheet.sourceData).not.toBe(secondSheet.sourceData);
    expect(firstSheet.content).not.toBe(secondSheet.content);
    expect(firstSheet.content[0]).not.toBe(secondSheet.content[0]);
    expect(firstSheet.updateConfig).not.toBe(secondSheet.updateConfig);
    expect(firstSheet.exportConfig).not.toBe(secondSheet.exportConfig);
    expect(firstSheet.exportConfig.entryPlacement).not.toBe(secondSheet.exportConfig.entryPlacement);
    expect(firstSheet.exportConfig.extraIndexColumns).not.toBe(secondSheet.exportConfig.extraIndexColumns);
  });

  it('isolates constants and default sheet definitions from caller mutations', () => {
    const mutated = createDefaultGameTemplate();
    const mutatedSheet = sheetOf(mutated, 'sheet_OptionsNew');
    mutatedSheet.name = '被改掉的表名';
    mutatedSheet.content[0][1] = '被改掉的表头';
    mutatedSheet.content.push(['1', 'A', 'B', 'C', 'D']);
    mutatedSheet.sourceData.ddl = 'DROP TABLE options;';
    mutatedSheet.sourceData.note = '';
    mutatedSheet.exportConfig.entryPlacement.order = -1;
    mutatedSheet.updateConfig.batchSize = 99;
    mutated.mate.globalInjectionConfig.wrapperPlacement.order = -1;
    delete mutated.sheet_dCudvUnH;

    expect(sheetOf(DEFAULT_GAME_TEMPLATE, 'sheet_OptionsNew').name).toBe('选项表');
    expect(DEFAULT_SHEETS_MAP.sheet_OptionsNew.name).toBe('选项表');
    expect(DEFAULT_MATE_CONFIG.globalInjectionConfig.wrapperPlacement.order).toBe(99980);

    const fresh = createDefaultGameTemplate();
    expect(sheetKeysOf(fresh)).toEqual(SHEET_KEYS);
    expect(sheetOf(fresh, 'sheet_OptionsNew')).toEqual(DEFAULT_SHEETS_MAP.sheet_OptionsNew);
    expect(fresh.mate).toEqual(DEFAULT_MATE_CONFIG);
    expect(fresh).toEqual(DEFAULT_GAME_TEMPLATE);

    const mutatedRomance = createDefaultRomanceTemplate();
    const romanceSheet = sheetOf(mutatedRomance, 'sheet_dCudvUnH');
    romanceSheet.name = 'changed';
    romanceSheet.content.push(['1']);
    delete mutatedRomance.sheet_3NoMc1wI;
    expect(createDefaultRomanceTemplate()).toEqual(DEFAULT_ROMANCE_TEMPLATE);
  });

  it('keeps the game template independent from the default sheets map and romance template', () => {
    expect(sheetOf(DEFAULT_GAME_TEMPLATE, 'sheet_dCudvUnH')).not.toBe(DEFAULT_SHEETS_MAP.sheet_dCudvUnH);
    expect(sheetOf(DEFAULT_ROMANCE_TEMPLATE, 'sheet_dCudvUnH')).not.toBe(sheetOf(DEFAULT_GAME_TEMPLATE, 'sheet_dCudvUnH'));
    expect(sheetOf(DEFAULT_ROMANCE_TEMPLATE, 'sheet_dCudvUnH')).not.toBe(DEFAULT_SHEETS_MAP.sheet_dCudvUnH);
    expect(sheetOf(DEFAULT_ROMANCE_TEMPLATE, 'sheet_3NoMc1wI').sourceData)
      .not.toBe(sheetOf(DEFAULT_GAME_TEMPLATE, 'sheet_3NoMc1wI').sourceData);
  });

  it('lists built-in template presets with the legacy default preset marked', () => {
    const presets = listBuiltinTemplatePresets();
    expect(presets.map(preset => preset.id)).toEqual(['game', 'romance']);
    expect(DEFAULT_TEMPLATE_PRESET).toBe('romance');
    for (const preset of presets) {
      expect(preset.name.length).toBeGreaterThan(0);
      expect(preset.description.length).toBeGreaterThan(0);
    }
    expect(presets.filter(preset => preset.isDefault).map(preset => preset.id)).toEqual([DEFAULT_TEMPLATE_PRESET]);

    presets[0].name = 'mutated';
    presets.push({ id: 'game', name: 'x', description: 'x', isDefault: false });
    const next = listBuiltinTemplatePresets();
    expect(next).toHaveLength(2);
    expect(next[0].name).toBe('游戏默认模板');
  });
});

describe('core/defaults/templates — relaxDefaultTableDdl', () => {
  it('drops column/table constraints and trailing commas before the closing parenthesis', () => {
    const ddl = `CREATE TABLE test_table (
  row_id INTEGER PRIMARY KEY CHECK (row_id > 0), -- 行号
  name TEXT NOT NULL UNIQUE, -- 名称
  status TEXT DEFAULT 'active', -- 状态
  UNIQUE (name)
);`;

    const relaxed = relaxDefaultTableDdl(ddl);

    expect(relaxed).not.toContain(',\n);');
    expect(relaxed).toContain('row_id INTEGER PRIMARY KEY, -- 行号');
    expect(relaxed).toContain('name TEXT, -- 名称');
    expect(relaxed).toContain('status TEXT -- 状态');
    expect(relaxed).not.toMatch(/\bNOT\s+NULL\b/i);
    expect(relaxed).not.toMatch(/\bUNIQUE\b/i);
    expect(relaxed).not.toMatch(/\bCHECK\b/i);
    expect(relaxed).not.toMatch(/\bDEFAULT\b/i);
  });

  it('keeps a closing-line comment and removes the comma on the preceding column', () => {
    const ddl = `CREATE TABLE test_table (
  row_id INTEGER PRIMARY KEY, -- 行号
  value TEXT,
  PRIMARY KEY (row_id)
); -- end`;

    const relaxed = relaxDefaultTableDdl(ddl);

    expect(relaxed).toContain('value TEXT\n); -- end');
    expect(relaxed).not.toContain('value TEXT,\n); -- end');
  });

  it('drops table-level constraints and preserves indentation plus column comments', () => {
    const ddl = `CREATE TABLE sample (
  row_id INTEGER PRIMARY KEY, -- 行号
  title TEXT NOT NULL, -- 标题
  score INTEGER DEFAULT 0, -- 评分
  CONSTRAINT fk_owner FOREIGN KEY (owner_id) REFERENCES owners(id)
);`;

    expect(relaxDefaultTableDdl(ddl)).toBe([
      'CREATE TABLE sample (',
      '  row_id INTEGER PRIMARY KEY, -- 行号',
      '  title TEXT, -- 标题',
      '  score TEXT -- 评分',
      ');',
    ].join('\n'));
  });

  it('handles columns without comments, mixed-case row_id and blank lines', () => {
    const ddl = 'CREATE TABLE t (\n  ROW_ID INTEGER PRIMARY KEY,\n  label TEXT NOT NULL,\n  extra TEXT\n);';
    expect(relaxDefaultTableDdl(ddl)).toBe(
      'CREATE TABLE t (\n  row_id INTEGER PRIMARY KEY,\n  label TEXT,\n  extra TEXT\n);',
    );
    expect(relaxDefaultTableDdl('')).toBe('');
    expect(relaxDefaultTableDdl('   ')).toBe('   ');
  });
});
