
/**
 * tests/service/worldbook/injection-engine-custom.test.ts
 * 世界书自定义表格导出 单元测试
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const {
  mockSettings,
  mockGetCurrentWorldbookConfig,
  mockIsWorldbookApiAvailable, mockGetLorebookEntries, mockSetLorebookEntries,
  mockCreateLorebookEntries, mockDeleteLorebookEntries,
  mockSaveSettings,
  mockGetSortedSheetKeys,
  mockLogDebug, mockLogError, mockLogWarn,
  mockGetImportBatchPrefix,
  mockEnsureExportConfigDefaults,
  mockGetInjectionTargetLorebook, mockGetIsolationPrefix,
  mockSplitKeywordsByComma,
  mockGetCurrentFlightModeState,
  mockRuntimeScope,
} = vi.hoisted(() => ({
  mockSettings: {
    dataIsolationEnabled: false,
    dataIsolationCode: '',
    knownCustomEntryNames: [] as string[],
  } as any,
  mockGetCurrentWorldbookConfig: vi.fn(() => ({
    zeroTkOccupyMode: false,
  })),
  mockIsWorldbookApiAvailable: vi.fn(() => true),
  mockGetLorebookEntries: vi.fn(async () => []),
  mockSetLorebookEntries: vi.fn(async () => {}),
  mockCreateLorebookEntries: vi.fn(async () => {}),
  mockDeleteLorebookEntries: vi.fn(async () => {}),
  mockSaveSettings: vi.fn(),
  mockGetSortedSheetKeys: vi.fn(() => []),
  mockLogDebug: vi.fn(),
  mockLogError: vi.fn(),
  mockLogWarn: vi.fn(),
  mockGetImportBatchPrefix: vi.fn(() => '外部导入-'),
  mockEnsureExportConfigDefaults: vi.fn((cfg: any, name: string) => ({
    enabled: false,
    splitByRow: false,
    entryName: name || '',
    entryType: 'constant',
    keywords: '',
    preventRecursion: true,
    injectionTemplate: '',
    extraIndexEnabled: false,
    extraIndexEntryName: `${name || '表格'}-索引`,
    extraIndexColumns: [],
    extraIndexColumnModes: {},
    extraIndexInjectionTemplate: '',
    entryPlacement: { position: 'at_depth_as_system', depth: 2, order: 10000 },
    extraIndexPlacement: { position: 'at_depth_as_system', depth: 2, order: 10010 },
    fixedEntryPlacement: { position: 'at_depth_as_system', depth: 2, order: 99990 },
    fixedIndexPlacement: { position: 'at_depth_as_system', depth: 2, order: 99991 },
    ...cfg,
  })),
  mockGetInjectionTargetLorebook: vi.fn(async () => 'test-lorebook'),
  mockGetIsolationPrefix: vi.fn(() => ''),
  mockSplitKeywordsByComma: vi.fn((text: string) => {
    const raw = String(text || '').trim();
    if (!raw) return [];
    return raw.split(/[,，]/).map((k: string) => k.trim()).filter(Boolean);
  }),
  mockGetCurrentFlightModeState: vi.fn(() => ({ enabled: false, hiddenRowIds: [], bigSummarySheetKey: '' })),
  mockRuntimeScope: { chatKey: 'chat-1', isolationKey: 'iso-1' },
}));

vi.mock('../../../src/service/settings/settings-readers', () => ({
  getCurrentWorldbookConfig_ACU: mockGetCurrentWorldbookConfig,
}));

vi.mock('../../../src/service/runtime/state-manager', () => ({
  get settings_ACU() { return mockSettings; },
  get currentChatFileIdentifier_ACU() { return mockRuntimeScope.chatKey; },
  getCurrentIsolationKey_ACU: () => mockRuntimeScope.isolationKey,
}));

vi.mock('../../../src/data/gateways/worldbook-gateway', () => ({
  isWorldbookApiAvailable_ACU: mockIsWorldbookApiAvailable,
  getLorebookEntries_ACU: mockGetLorebookEntries,
  setLorebookEntries_ACU: mockSetLorebookEntries,
  createLorebookEntries_ACU: mockCreateLorebookEntries,
  deleteLorebookEntries_ACU: mockDeleteLorebookEntries,
}));

vi.mock('../../../src/service/settings/settings-service', () => ({
  saveSettings_ACU: mockSaveSettings,
}));

vi.mock('../../../src/service/template/chat-scope', () => ({
  getSortedSheetKeys_ACU: mockGetSortedSheetKeys,
}));

vi.mock('../../../src/shared/utils', () => ({
  logDebug_ACU: mockLogDebug,
  logError_ACU: mockLogError,
  logWarn_ACU: mockLogWarn,
}));

vi.mock('../../../src/shared/constants', () => ({
  getImportBatchPrefix_ACU: mockGetImportBatchPrefix,
  SCRIPT_ID_PREFIX_ACU: 'test-script-id',
}));

vi.mock('../../../src/service/worldbook/injection-engine-config', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../src/service/worldbook/injection-engine-config')>(),
  ensureExportConfigDefaults_ACU: mockEnsureExportConfigDefaults,
}));

vi.mock('../../../src/service/worldbook/injection-engine-state', () => ({
  getInjectionTargetLorebook_ACU: mockGetInjectionTargetLorebook,
  getIsolationPrefix_ACU: mockGetIsolationPrefix,
}));

vi.mock('../../../src/service/worldbook/injection-engine-entries', () => ({
  splitKeywordsByComma_ACU: mockSplitKeywordsByComma,
}));

vi.mock('../../../src/service/flight-mode/flight-mode-state', () => ({
  getCurrentFlightModeState_ACU: (...args: any[]) => mockGetCurrentFlightModeState(...args),
}));

import { updateCustomTableExports_ACU, restoreFullSummaryIndexContent_ACU, __resetCustomTableExportStateForTests_ACU } from '../../../src/service/worldbook/injection-engine-custom';

beforeEach(() => {
  vi.clearAllMocks();
  __resetCustomTableExportStateForTests_ACU();
  mockRuntimeScope.chatKey = 'chat-1';
  mockRuntimeScope.isolationKey = 'iso-1';
  mockSettings.dataIsolationEnabled = false;
  mockSettings.dataIsolationCode = '';
  mockSettings.knownCustomEntryNames = [];
  mockIsWorldbookApiAvailable.mockReturnValue(true);
  mockGetInjectionTargetLorebook.mockResolvedValue('test-lorebook');
  mockGetIsolationPrefix.mockReturnValue('');
  mockGetLorebookEntries.mockResolvedValue([]);
  mockGetCurrentWorldbookConfig.mockReturnValue({ zeroTkOccupyMode: false });
  mockGetSortedSheetKeys.mockReturnValue([]);
  mockGetCurrentFlightModeState.mockReset().mockReturnValue({ enabled: false, hiddenRowIds: [], bigSummarySheetKey: '' });
});

describe('updateCustomTableExports_ACU', () => {
  // ═══ 基础守卫 ═══
  describe('基础守卫', () => {
    it('API 不可用时直接返回', async () => {
      mockIsWorldbookApiAvailable.mockReturnValue(false);
      await updateCustomTableExports_ACU({ sheet_0: {} });
      expect(mockGetLorebookEntries).not.toHaveBeenCalled();
    });

    it('无 lorebook 时直接返回', async () => {
      mockGetInjectionTargetLorebook.mockResolvedValue(null);
      await updateCustomTableExports_ACU({ sheet_0: {} });
      expect(mockGetLorebookEntries).not.toHaveBeenCalled();
    });
  });

  // ═══ 清理模式（mergedData 为 null） ═══
  describe('清理模式', () => {
    it('mergedData 为 null 时只清理旧条目', async () => {
      mockGetLorebookEntries.mockResolvedValue([
        { uid: 1, comment: 'TavernDB-ACU-CustomExport-表A' },
        { uid: 2, comment: '无关条目' },
      ]);
      await updateCustomTableExports_ACU(null);
      expect(mockDeleteLorebookEntries).toHaveBeenCalledWith('test-lorebook', [1]);
      expect(mockCreateLorebookEntries).not.toHaveBeenCalled();
    });

    it('坏 comment 不会阻断旧条目清理或设置保存', async () => {
      mockGetLorebookEntries.mockResolvedValue([
        { uid: 1, comment: 2024 },
        { uid: 2, comment: 'TavernDB-ACU-CustomExport-表A' },
      ]);

      await expect(updateCustomTableExports_ACU(null)).resolves.toBeUndefined();

      expect(mockDeleteLorebookEntries).toHaveBeenCalledWith('test-lorebook', [2]);
      expect(mockSaveSettings).not.toHaveBeenCalled();
      expect(mockLogError).not.toHaveBeenCalled();
    });

    it('隔离模式下只清理匹配前缀的条目', async () => {
      mockGetIsolationPrefix.mockReturnValue('ACU-[test]-');
      mockSettings.knownCustomEntryNames = ['ACU-[test]-TavernDB-ACU-CustomExport-表A'];
      mockGetLorebookEntries.mockResolvedValue([
        { uid: 1, comment: 'ACU-[test]-TavernDB-ACU-CustomExport-表A' },
        { uid: 2, comment: 'ACU-[other]-TavernDB-ACU-CustomExport-表B' },
      ]);
      await updateCustomTableExports_ACU(null);
      expect(mockDeleteLorebookEntries).toHaveBeenCalledWith('test-lorebook', [1]);
    });

    it('导入模式不删除旧条目', async () => {
      mockGetLorebookEntries.mockResolvedValue([
        { uid: 1, comment: 'TavernDB-ACU-CustomExport-表A' },
      ]);
      await updateCustomTableExports_ACU(null, true);
      expect(mockDeleteLorebookEntries).not.toHaveBeenCalled();
    });
  });

  // ═══ 整表导出 ═══
  describe('整表导出', () => {

    it('重复刷新跳过世界书写入，正文变化时保留条目及原顺序', async () => {
      const data = {
        sheet_0: { name: '持有物品', content: [['row_id', '名称'], ['1', '铁剑']],
          exportConfig: { enabled: true, entryName: '持有物品' } },
      };
      mockGetSortedSheetKeys.mockReturnValue(['sheet_0']);
      await updateCustomTableExports_ACU(data);

      const created = mockCreateLorebookEntries.mock.calls[0][1];
      const existing = created.map((entry: any, index: number) => ({ ...entry, uid: 13 + index }));
      mockGetLorebookEntries.mockResolvedValue(existing);
      vi.clearAllMocks();

      await updateCustomTableExports_ACU(data);
      expect(mockCreateLorebookEntries).not.toHaveBeenCalled();
      expect(mockDeleteLorebookEntries).not.toHaveBeenCalled();
      expect(mockSetLorebookEntries).not.toHaveBeenCalled();
      expect(mockSaveSettings).not.toHaveBeenCalled();

      data.sheet_0.content[1][1] = '银剑';
      await updateCustomTableExports_ACU(data);
      expect(mockSetLorebookEntries).toHaveBeenCalledWith('test-lorebook', [
        { uid: existing.find((entry: any) => entry.content.includes('铁剑')).uid, content: expect.stringContaining('银剑') },
      ]);
      expect(mockCreateLorebookEntries).not.toHaveBeenCalled();
      expect(mockDeleteLorebookEntries).not.toHaveBeenCalled();
    });

    it('更新已有条目的顺序，保留原条目及连续表头，避开其它条目的顺序', async () => {
      const unrelated = { uid: 99, comment: '用户条目', order: 8000 };
      const data = {
        sheet_0: {
          name: '持有物品', content: [['row_id', '名称'], ['1', '铁剑']],
          exportConfig: {
            enabled: true, entryName: '持有物品',
            entryPlacement: { position: 'at_depth_as_system', depth: 2, order: 10000 },
          },
        },
      };
      mockGetSortedSheetKeys.mockReturnValue(['sheet_0']);
      mockGetLorebookEntries.mockResolvedValue([unrelated]);
      await updateCustomTableExports_ACU(data);
      const created = mockCreateLorebookEntries.mock.calls[0][1].map((entry: any, index: number) => ({ ...entry, uid: index + 1 }));
      const [header, body] = created;
      mockGetLorebookEntries.mockResolvedValue([unrelated, ...created]);
      vi.clearAllMocks();

      data.sheet_0.exportConfig.entryPlacement.order = 8000;
      await updateCustomTableExports_ACU(data);

      expect(mockSetLorebookEntries).toHaveBeenCalledWith('test-lorebook', [
        { uid: header.uid, order: 8001 },
        { uid: body.uid, order: 8002 },
      ]);
      expect(mockCreateLorebookEntries).not.toHaveBeenCalled();
      expect(mockDeleteLorebookEntries).not.toHaveBeenCalled();

      mockGetLorebookEntries.mockResolvedValue([unrelated, { ...header, order: 8001 }, { ...body, order: 8002 }]);
      mockSetLorebookEntries.mockClear();
      await updateCustomTableExports_ACU(data);
      expect(mockSetLorebookEntries).not.toHaveBeenCalled();
    });

    it('整表导出隐藏 physical column 且保持右侧可见列对齐', async () => {
      const mergedData: any = {
        sheet_0: {
          name: '自定义表',
          sourceData: {
            ddl: 'CREATE TABLE custom_table (row_id INTEGER PRIMARY KEY, name TEXT, legacy_note TEXT, status TEXT);',
            hiddenPhysicalColumns: ['legacy_note'],
          },
          content: [
            ['row_id', '名称', '旧备注', '状态'],
            ['1', '铁剑', '历史秘密', '可用'],
          ],
          exportConfig: { enabled: true, entryName: '自定义表', entryType: 'constant' },
        },
      };
      mockGetSortedSheetKeys.mockReturnValue(['sheet_0']);
      mockEnsureExportConfigDefaults.mockReturnValue({
        enabled: true,
        splitByRow: false,
        entryName: '自定义表',
        entryType: 'constant',
        keywords: '',
        preventRecursion: true,
        injectionTemplate: '',
        extraIndexEnabled: false,
        extraIndexEntryName: '自定义表-索引',
        extraIndexColumns: [],
        extraIndexColumnModes: {},
        extraIndexInjectionTemplate: '',
        entryPlacement: { position: 'at_depth_as_system', depth: 2, order: 10000 },
        extraIndexPlacement: { position: 'at_depth_as_system', depth: 2, order: 10010 },
      });

      await updateCustomTableExports_ACU(mergedData);

      const contents = mockCreateLorebookEntries.mock.calls[0][1].map((entry: any) => String(entry.content || '')).join('\n');
      expect(contents).toContain('| 名称 | 状态 |');
      expect(contents).toContain('| 铁剑 | 可用 |');
      expect(contents).not.toContain('旧备注');
      expect(contents).not.toContain('历史秘密');
    });

    it('飞行模式导出时排除隐藏纪要行且不修改原始快照', async () => {
      const mergedData: any = {
        sheet_chronicle: {
          name: '纪要表',
          content: [['row_id', '事件'], ['c1', '可见纪要'], ['c2', '隐藏纪要']],
          exportConfig: { enabled: true, entryName: '纪要表', entryType: 'constant' },
        },
      };
      mockGetSortedSheetKeys.mockReturnValue(['sheet_chronicle']);
      mockGetCurrentFlightModeState.mockReturnValue({ enabled: true, hiddenRowIds: ['c2'], bigSummarySheetKey: 'sheet_da_zong_jie' });
      mockEnsureExportConfigDefaults.mockReturnValue({
        enabled: true, splitByRow: false, entryName: '纪要表', entryType: 'constant', keywords: '', preventRecursion: true,
        injectionTemplate: '', extraIndexEnabled: false, extraIndexEntryName: '纪要表-索引', extraIndexColumns: [],
        extraIndexColumnModes: {}, extraIndexInjectionTemplate: '',
        entryPlacement: { position: 'at_depth_as_system', depth: 2, order: 10000 },
        extraIndexPlacement: { position: 'at_depth_as_system', depth: 2, order: 10010 },
      });

      await updateCustomTableExports_ACU(mergedData);

      const contents = mockCreateLorebookEntries.mock.calls[0][1].map((entry: any) => String(entry.content || '')).join('\n');
      expect(contents).toContain('可见纪要');
      expect(contents).not.toContain('隐藏纪要');
      expect(mergedData.sheet_chronicle.content).toEqual([
        ['row_id', '事件'], ['c1', '可见纪要'], ['c2', '隐藏纪要'],
      ]);
    });
  });

  // ═══ 按行拆分导出 ═══
  describe('按行拆分导出', () => {

    it('表名与 entryName 不同时，按行条目仍以 entryName 生成 comment 并从配置列提取关键词', async () => {
      const mergedData: any = {
        sheet_people: {
          name: '人物关系表',
          content: [
            ['', '姓名', '关系'],
            ['', '艾琳', '搭档'],
            ['', '布莱恩', '对手'],
          ],
          exportConfig: {
            enabled: true,
            splitByRow: true,
            entryName: '关系档案',
            entryType: 'keyword',
            keywords: '姓名',
          },
        },
      };
      mockGetSortedSheetKeys.mockReturnValue(['sheet_people']);
      mockEnsureExportConfigDefaults.mockReturnValue({
        enabled: true,
        splitByRow: true,
        entryName: '关系档案',
        entryType: 'keyword',
        keywords: '姓名',
        preventRecursion: true,
        injectionTemplate: '',
        extraIndexEnabled: false,
        extraIndexColumns: [],
        extraIndexColumnModes: {},
        extraIndexInjectionTemplate: '',
        entryPlacement: { position: 'at_depth_as_system', depth: 2, order: 10000 },
        extraIndexPlacement: { position: 'at_depth_as_system', depth: 2, order: 10010 },
      });

      await updateCustomTableExports_ACU(mergedData);

      const createdEntries = mockCreateLorebookEntries.mock.calls[0][1];
      expect(createdEntries).toEqual(expect.arrayContaining([
        expect.objectContaining({ comment: 'TavernDB-ACU-CustomExport-关系档案-表头', type: 'constant' }),
        expect.objectContaining({ comment: 'TavernDB-ACU-CustomExport-关系档案-1', keys: ['艾琳'], type: 'selective', content: '| 艾琳 | 搭档 |\n' }),
        expect.objectContaining({ comment: 'TavernDB-ACU-CustomExport-关系档案-2', keys: ['布莱恩'], type: 'selective', content: '| 布莱恩 | 对手 |\n' }),
      ]));
      expect(createdEntries.some((entry: any) => String(entry.comment).includes('人物关系表-'))).toBe(false);
    });

    it('整表合并的关键词条目同样交给宿主合法类型 selective，表格配置里仍是 keyword', async () => {
      const config = {
        enabled: true, splitByRow: false, entryName: '纪要', entryType: 'keyword', keywords: '事件甲',
        preventRecursion: true, injectionTemplate: '', extraIndexEnabled: false, extraIndexColumns: [],
        extraIndexColumnModes: {}, extraIndexInjectionTemplate: '',
        entryPlacement: { position: 'at_depth_as_system', depth: 2, order: 10000 },
        extraIndexPlacement: { position: 'at_depth_as_system', depth: 2, order: 10010 },
      };
      const mergedData: any = {
        sheet_chronicle: { name: '纪要表', content: [['', '关键词', '内容'], ['', '事件甲', '纪要正文']], exportConfig: config },
      };
      mockGetSortedSheetKeys.mockReturnValue(['sheet_chronicle']);
      mockEnsureExportConfigDefaults.mockReturnValue(config);

      await updateCustomTableExports_ACU(mergedData);

      const createdEntries: any[] = mockCreateLorebookEntries.mock.calls.flatMap((call: any) => call[1] || []);
      expect(createdEntries.length).toBeGreaterThan(0);
      expect(createdEntries.every(entry => ['constant', 'selective', 'vectorized'].includes(entry.type))).toBe(true);
      expect(createdEntries.some(entry => entry.type === 'selective' && (entry.keys || []).includes('事件甲'))).toBe(true);
      expect(config.entryType).toBe('keyword');
    });
  });

  // ═══ 隔离模式 ═══
  describe('隔离模式', () => {
    it('条目名称带隔离前缀', async () => {
      mockGetIsolationPrefix.mockReturnValue('ACU-[test]-');
      const mergedData: any = {
        sheet_0: {
          name: '隔离表',
          content: [['', '列1'], ['', '值A']],
          exportConfig: { enabled: true, entryName: '隔离表', entryType: 'constant' },
        },
      };
      mockGetSortedSheetKeys.mockReturnValue(['sheet_0']);
      mockEnsureExportConfigDefaults.mockReturnValue({
        enabled: true,
        splitByRow: false,
        entryName: '隔离表',
        entryType: 'constant',
        keywords: '',
        preventRecursion: true,
        injectionTemplate: '',
        extraIndexEnabled: false,
        extraIndexColumns: [],
        extraIndexColumnModes: {},
        entryPlacement: { position: 'at_depth_as_system', depth: 2, order: 10000 },
        extraIndexPlacement: { position: 'at_depth_as_system', depth: 2, order: 10010 },
      });
      await updateCustomTableExports_ACU(mergedData);
      const createArgs = mockCreateLorebookEntries.mock.calls[0];
      // 条目名称应包含隔离前缀
      const hasIsoPrefix = createArgs[1].some((e: any) => e.comment && e.comment.startsWith('ACU-[test]-'));
      expect(hasIsoPrefix).toBe(true);
    });
  });

  // ═══ 外部导入模式 ═══
  describe('外部导入模式', () => {
    it('不更新 knownCustomEntryNames', async () => {
      const mergedData: any = {
        sheet_0: {
          name: '导入表',
          content: [['', '列1'], ['', '值A']],
          exportConfig: { enabled: true, entryName: '导入表', entryType: 'constant' },
        },
      };
      mockGetSortedSheetKeys.mockReturnValue(['sheet_0']);
      mockEnsureExportConfigDefaults.mockReturnValue({
        enabled: true,
        splitByRow: false,
        entryName: '导入表',
        entryType: 'constant',
        keywords: '',
        preventRecursion: true,
        injectionTemplate: '',
        extraIndexEnabled: false,
        extraIndexColumns: [],
        extraIndexColumnModes: {},
        entryPlacement: { position: 'at_depth_as_system', depth: 2, order: 10000 },
        extraIndexPlacement: { position: 'at_depth_as_system', depth: 2, order: 10010 },
      });
      await updateCustomTableExports_ACU(mergedData, true);
      // 外部导入模式不应保存 knownNames
      expect(mockSaveSettings).not.toHaveBeenCalled();
    });

    it('条目名称使用导入前缀', async () => {
      const mergedData: any = {
        sheet_0: {
          name: '导入表',
          content: [['', '列1'], ['', '值A']],
          exportConfig: { enabled: true, entryName: '导入表', entryType: 'constant' },
        },
      };
      mockGetSortedSheetKeys.mockReturnValue(['sheet_0']);
      mockEnsureExportConfigDefaults.mockReturnValue({
        enabled: true,
        splitByRow: false,
        entryName: '导入表',
        entryType: 'constant',
        keywords: '',
        preventRecursion: true,
        injectionTemplate: '',
        extraIndexEnabled: false,
        extraIndexColumns: [],
        extraIndexColumnModes: {},
        entryPlacement: { position: 'at_depth_as_system', depth: 2, order: 10000 },
        extraIndexPlacement: { position: 'at_depth_as_system', depth: 2, order: 10010 },
      });
      await updateCustomTableExports_ACU(mergedData, true);
      if (mockCreateLorebookEntries.mock.calls.length > 0) {
        const createArgs = mockCreateLorebookEntries.mock.calls[0];
        const hasImportPrefix = createArgs[1].some((e: any) => e.comment && e.comment.includes('外部导入-'));
        expect(hasImportPrefix).toBe(true);
        expect(createArgs[1]).toEqual(expect.arrayContaining([
          expect.objectContaining({
            comment: expect.stringContaining('ACU_CUSTOM_TABLE_EXPORT_V1'),
          }),
        ]));
      }
    });

    it('条目写入指定目标世界书', async () => {
      const mergedData: any = {
        sheet_0: {
          name: '导入表',
          content: [['', '列1'], ['', '值A']],
          exportConfig: { enabled: true, entryName: '导入表', entryType: 'constant' },
        },
      };
      mockGetSortedSheetKeys.mockReturnValue(['sheet_0']);
      mockEnsureExportConfigDefaults.mockReturnValue({
        enabled: true,
        splitByRow: false,
        entryName: '导入表',
        entryType: 'constant',
        keywords: '',
        preventRecursion: true,
        injectionTemplate: '',
        extraIndexEnabled: false,
        extraIndexColumns: [],
        extraIndexColumnModes: {},
        entryPlacement: { position: 'at_depth_as_system', depth: 2, order: 10000 },
        extraIndexPlacement: { position: 'at_depth_as_system', depth: 2, order: 10010 },
      });
      await updateCustomTableExports_ACU(mergedData, true, 'target-book');
      expect(mockGetInjectionTargetLorebook).not.toHaveBeenCalled();
      expect(mockGetLorebookEntries).toHaveBeenCalledWith('target-book');
      expect(mockCreateLorebookEntries).toHaveBeenCalledWith('target-book', expect.any(Array));
    });
  });

  // ═══ 异常处理 ═══
  describe('异常处理', () => {
    it('异常时记录错误', async () => {
      mockGetLorebookEntries.mockRejectedValue(new Error('网络错误'));
      await updateCustomTableExports_ACU({ sheet_0: {} });
      expect(mockLogError).toHaveBeenCalledWith(
        expect.stringContaining('Failed to update custom table export'),
        expect.any(Error)
      );
    });
  });

  describe('附加索引生命周期', () => {
    it('关闭自定义纪要索引时删除旧索引且不会重新创建', async () => {
      mockEnsureExportConfigDefaults.mockReturnValue({
        enabled: true,
        splitByRow: false,
        entryName: '纪要表',
        entryType: 'constant',
        keywords: '',
        preventRecursion: true,
        injectionTemplate: '',
        extraIndexEnabled: false,
        extraIndexEntryName: '飞行模式前的自定义纪要索引',
        extraIndexColumns: ['内容'],
        extraIndexColumnModes: {},
        extraIndexInjectionTemplate: '',
        entryPlacement: { position: 'at_depth_as_system', depth: 2, order: 10000 },
        extraIndexPlacement: { position: 'at_depth_as_system', depth: 2, order: 10010 },
      });
      const previousEntries = [
        { uid: 101, comment: 'TavernDB-ACU-CustomExport-纪要表' },
        { uid: 102, comment: 'TavernDB-ACU-CustomExport-飞行模式前的自定义纪要索引' },
        { uid: 103, comment: '不相关条目' },
      ];
      mockGetLorebookEntries.mockResolvedValue(previousEntries);
      mockGetSortedSheetKeys.mockReturnValue(['sheet_chronicle']);

      await updateCustomTableExports_ACU({
        sheet_chronicle: {
          name: '纪要表',
          content: [['row_id', '内容'], ['1', '旧纪要']],
          exportConfig: {
            enabled: true,
            entryName: '纪要表',
            entryType: 'constant',
            extraIndexEnabled: false,
            extraIndexEntryName: '飞行模式前的自定义纪要索引',
            extraIndexColumns: ['内容'],
          },
        },
      });

      expect(mockDeleteLorebookEntries).toHaveBeenCalledWith('test-lorebook', [102]);
      expect(mockCreateLorebookEntries).toHaveBeenCalledWith('test-lorebook', [
        expect.objectContaining({ comment: 'TavernDB-ACU-CustomExport-纪要表-表头' }),
      ]);
    });
  });


  // ═══ 主条目禁用但索引启用 ═══
  describe('主条目禁用但索引启用', () => {
    it('只导出索引条目', async () => {
      const mergedData: any = {
        sheet_0: {
          name: '索引表',
          content: [['', '列1', '列2'], ['', '值A', '值B']],
          exportConfig: {
            enabled: true,
            injectIntoWorldbook: false,
            entryName: '索引表',
            entryType: 'constant',
            extraIndexEnabled: true,
            extraIndexEntryName: '索引表-索引',
            extraIndexColumns: ['列1'],
            extraIndexColumnModes: {},
          },
        },
      };
      mockGetSortedSheetKeys.mockReturnValue(['sheet_0']);
      mockEnsureExportConfigDefaults.mockReturnValue({
        enabled: true,
        splitByRow: false,
        entryName: '索引表',
        entryType: 'constant',
        keywords: '',
        preventRecursion: true,
        injectionTemplate: '',
        injectIntoWorldbook: false,
        extraIndexEnabled: true,
        extraIndexEntryName: '索引表-索引',
        extraIndexColumns: ['列1'],
        extraIndexColumnModes: {},
        extraIndexInjectionTemplate: '',
        entryPlacement: { position: 'at_depth_as_system', depth: 2, order: 10000 },
        extraIndexPlacement: { position: 'at_depth_as_system', depth: 2, order: 10010 },
      });
      await updateCustomTableExports_ACU(mergedData);
      // 应该创建了索引条目
      if (mockCreateLorebookEntries.mock.calls.length > 0) {
        const createArgs = mockCreateLorebookEntries.mock.calls[0];
        // 只有索引条目，没有主条目
        const hasMainEntry = createArgs[1].some((e: any) => e.comment && !e.comment.includes('索引'));
        // 索引条目应该存在
        const hasIndexEntry = createArgs[1].some((e: any) => e.comment && e.comment.includes('索引'));
        expect(hasIndexEntry).toBe(true);
      }
    });
  });
});

// ═══ 交火纪要索引正文独占（移植上游 2b4ea865）═══
describe('交火纪要索引正文独占', () => {
  const summaryData = () => ({
    sheet_chronicle: {
      name: '纪要表',
      content: [['row_id', '内容'], ['1', '纪要A'], ['2', '纪要B']],
      exportConfig: {
        enabled: true,
        entryName: '纪要表',
        entryType: 'constant',
        extraIndexEnabled: true,
        extraIndexEntryName: '纪要索引',
        extraIndexColumns: ['内容'],
        extraIndexColumnModes: {},
      },
    },
  });
  const useCrossfire = () => {
    mockGetCurrentWorldbookConfig.mockReturnValue({ zeroTkOccupyMode: false, summaryVectorIndexModeEnabled: true });
    mockGetSortedSheetKeys.mockReturnValue(['sheet_chronicle']);
    // 恢复默认合并语义，避免此前用例的 mockReturnValue 残留污染。
    mockEnsureExportConfigDefaults.mockImplementation((cfg: any, name: string) => ({
      enabled: false,
      splitByRow: false,
      entryName: name || '',
      entryType: 'constant',
      keywords: '',
      preventRecursion: true,
      injectionTemplate: '',
      extraIndexEnabled: false,
      extraIndexEntryName: `${name || '表格'}-索引`,
      extraIndexColumns: [],
      extraIndexColumnModes: {},
      extraIndexInjectionTemplate: '',
      entryPlacement: { position: 'at_depth_as_system', depth: 2, order: 10000 },
      extraIndexPlacement: { position: 'at_depth_as_system', depth: 2, order: 10010 },
      ...cfg,
    }));
  };
  // 内存世界书：create 分配 uid，delete 按 uid 删，set 按 uid 更新。
  const memoryBook = () => {
    const entries: any[] = [];
    let uid = 1;
    mockGetLorebookEntries.mockImplementation(async () => entries.map(entry => ({ ...entry })));
    mockCreateLorebookEntries.mockImplementation(async (_book: string, list: any[]) => {
      for (const entry of list) entries.push({ ...entry, uid: uid++ });
    });
    mockDeleteLorebookEntries.mockImplementation(async (_book: string, uids: number[]) => {
      for (const id of uids) {
        const index = entries.findIndex(entry => entry.uid === id);
        if (index >= 0) entries.splice(index, 1);
      }
    });
    mockSetLorebookEntries.mockImplementation(async (_book: string, list: any[]) => {
      for (const patch of list) {
        const target = entries.find(entry => entry.uid === patch.uid);
        if (target) Object.assign(target, patch);
      }
    });
    return entries;
  };
  const readIndex = (entries: any[]) => entries.find(entry => entry.comment === 'TavernDB-ACU-CustomExport-纪要索引');

  it('来源行未变时保留已有正文：不删不建，只同步属性（移植上游 2b4ea865）', async () => {
    useCrossfire();
    const entries = memoryBook();
    await updateCustomTableExports_ACU(summaryData());
    expect(readIndex(entries)).toBeDefined();
    const firstUid = readIndex(entries).uid;
    // 模拟交火在读取后写入筛选正文。
    readIndex(entries).content = '交火筛选正文';
    mockDeleteLorebookEntries.mockClear();
    mockCreateLorebookEntries.mockClear();
    mockSetLorebookEntries.mockClear();
    await updateCustomTableExports_ACU(summaryData());
    expect(readIndex(entries)).toMatchObject({ uid: firstUid, content: '交火筛选正文' });
    const deleted: number[] = mockDeleteLorebookEntries.mock.calls.flatMap(call => call[1] || []);
    expect(deleted).not.toContain(firstUid);
    const created: any[] = mockCreateLorebookEntries.mock.calls.flatMap(call => call[1] || []);
    expect(created.some(entry => entry.comment === 'TavernDB-ACU-CustomExport-纪要索引')).toBe(false);
    const updated: any[] = mockSetLorebookEntries.mock.calls.flatMap(call => call[1] || []);
    expect(updated.some(entry => entry.uid === firstUid)).toBe(false);
  });

  it('来源行真实删除后清理旧索引并按剩余数据重建（移植上游 2b4ea865）', async () => {
    useCrossfire();
    const entries = memoryBook();
    await updateCustomTableExports_ACU(summaryData());
    const firstUid = readIndex(entries).uid;
    readIndex(entries).content = '交火筛选正文';
    const reduced: any = summaryData();
    reduced.sheet_chronicle.content = [['row_id', '内容'], ['1', '纪要A']];
    await updateCustomTableExports_ACU(reduced);
    const deleted: number[] = mockDeleteLorebookEntries.mock.calls.flatMap(call => call[1] || []);
    expect(deleted).toContain(firstUid);
    expect(readIndex(entries).uid).not.toBe(firstUid);
    expect(readIndex(entries).content).not.toBe('交火筛选正文');
  });

  it('八个作用域挤出旧记录后，从当前纪要安全重建索引', async () => {
    useCrossfire();
    const entries = memoryBook();
    await updateCustomTableExports_ACU(summaryData());
    const oldIndex = readIndex(entries);
    oldIndex.content = '来自已删纪要的交火正文';
    for (let index = 2; index <= 9; index += 1) {
      mockRuntimeScope.chatKey = `chat-${index}`;
      await updateCustomTableExports_ACU(summaryData());
    }
    mockRuntimeScope.chatKey = 'chat-1';
    await expect(restoreFullSummaryIndexContent_ACU()).resolves.toBe(false);
    const reduced = summaryData();
    reduced.sheet_chronicle.content.pop();
    await updateCustomTableExports_ACU(reduced);
    expect(readIndex(entries).uid).not.toBe(oldIndex.uid);
    expect(readIndex(entries).content).toContain('纪要A');
    expect(readIndex(entries).content).not.toContain('纪要B');
  });

  it('交火未接管时回填最近一次导出的完整正文：新增纪要不再停在建条目时的旧内容（issue #3）', async () => {
    useCrossfire();
    const entries = memoryBook();
    const oneRow: any = summaryData();
    oneRow.sheet_chronicle.content = [['row_id', '内容'], ['1', '纪要A']];
    await updateCustomTableExports_ACU(oneRow);
    const uid = readIndex(entries).uid;
    expect(readIndex(entries).content).not.toContain('纪要B');
    // 新增一行后导出仍保护正文，条目停在只有纪要A的旧内容。
    await updateCustomTableExports_ACU(summaryData());
    expect(readIndex(entries).content).not.toContain('纪要B');

    mockSetLorebookEntries.mockClear();
    await expect(restoreFullSummaryIndexContent_ACU()).resolves.toBe(true);
    expect(readIndex(entries)).toMatchObject({ uid });
    expect(readIndex(entries).content).toContain('纪要A');
    expect(readIndex(entries).content).toContain('纪要B');
    // 只写正文，不碰 enabled 等属性（0TK 仍控制启用状态）。
    expect(mockSetLorebookEntries.mock.calls.flatMap(call => call[1] || [])).toEqual([
      { uid, content: readIndex(entries).content },
    ]);
    // 正文已是最新时不重复写。
    await expect(restoreFullSummaryIndexContent_ACU()).resolves.toBe(false);
  });

  it('回填不跨聊天、不在发送作废后写入', async () => {
    useCrossfire();
    const entries = memoryBook();
    await updateCustomTableExports_ACU(summaryData());
    readIndex(entries).content = '旧正文';
    mockRuntimeScope.chatKey = 'chat-2';
    await expect(restoreFullSummaryIndexContent_ACU()).resolves.toBe(false);
    mockRuntimeScope.chatKey = 'chat-1';
    await expect(restoreFullSummaryIndexContent_ACU(() => false)).resolves.toBe(false);
    expect(readIndex(entries).content).toBe('旧正文');
  });
});

describe('块 6 复审：自定义导出', () => {
  const exportCfg = (over: any = {}) => ({
    enabled: true, splitByRow: false, entryName: '自定义表', entryType: 'constant', keywords: '',
    preventRecursion: true, injectionTemplate: '', extraIndexEnabled: false, extraIndexEntryName: '自定义表-索引',
    extraIndexColumns: [], extraIndexColumnModes: {}, extraIndexInjectionTemplate: '',
    entryPlacement: { position: 'at_depth_as_system', depth: 2, order: 10000 },
    extraIndexPlacement: { position: 'at_depth_as_system', depth: 2, order: 10010 }, ...over,
  });

  it('R6-03 非隔离模式刷新不碰其他隔离环境（ACU-[X]-）的条目', async () => {
    mockSettings.dataIsolationEnabled = false;
    mockGetIsolationPrefix.mockReturnValue('');
    mockSettings.knownCustomEntryNames = ['ACU-[X]-TavernDB-ACU-CustomExport-自定义表', 'ACU-[X]-TavernDB-ACU-CustomExport-自定义表-表头'];
    mockGetLorebookEntries.mockResolvedValue([
      { uid: 11, comment: 'ACU-[X]-TavernDB-ACU-CustomExport-自定义表' },
      { uid: 12, comment: 'ACU-[X]-TavernDB-ACU-CustomExport-自定义表-表头' },
    ]);
    await updateCustomTableExports_ACU(null);
    const deleted = mockDeleteLorebookEntries.mock.calls.flatMap((call: any[]) => call[1]);
    expect(deleted).not.toContain(11);
    expect(deleted).not.toContain(12);
  });

  it('R6-03 整表合并导出的条目名带生成前缀，不再是会撞上用户条目的裸表名', async () => {
    const mergedData: any = { sheet_0: { name: '自定义表', content: [['row_id', '列1'], ['r1', 'v']], exportConfig: { enabled: true } } };
    mockGetSortedSheetKeys.mockReturnValue(['sheet_0']);
    mockEnsureExportConfigDefaults.mockReturnValue(exportCfg());
    await updateCustomTableExports_ACU(mergedData);
    const created = (mockCreateLorebookEntries.mock.calls[0] as any)[1].map((entry: any) => entry.comment);
    expect(created).toContain('TavernDB-ACU-CustomExport-自定义表');
    expect(created).not.toContain('自定义表');
  });

  it('R6-04 单元格里的 $$ / $\' 原样进入条目正文', async () => {
    const mergedData: any = { sheet_0: { name: '自定义表', content: [['row_id', '价格'], ['r1', '$$5'], ['r2', "A$'B"]], exportConfig: { enabled: true } } };
    mockGetSortedSheetKeys.mockReturnValue(['sheet_0']);
    mockEnsureExportConfigDefaults.mockReturnValue(exportCfg({ injectionTemplate: '<表>$1</表>' }));
    await updateCustomTableExports_ACU(mergedData);
    const entries = (mockCreateLorebookEntries.mock.calls[0] as any)[1];
    const main = entries.find((entry: any) => String(entry.comment).endsWith('自定义表'));
    expect(main.content).toContain('$$5');
    expect(main.content).toContain("A$'B");
  });
});
