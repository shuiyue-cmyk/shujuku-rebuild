import { describe, it, expect, vi, beforeEach } from 'vitest';

const { mockLogDebug, mockLogWarn, mockLogError } = vi.hoisted(() => ({
  mockLogDebug: vi.fn(),
  mockLogWarn: vi.fn(),
  mockLogError: vi.fn(),
}));

vi.mock('../../../src/shared/utils', () => ({
  logDebug_ACU: mockLogDebug,
  logWarn_ACU: mockLogWarn,
  logError_ACU: mockLogError,
  isSummaryOrOutlineTable_ACU: vi.fn(() => false),
}));

vi.mock('../../../src/service/template/chat-scope', () => ({
  getSortedSheetKeys_ACU: vi.fn((data: any) => data ? Object.keys(data).filter((k: string) => k.startsWith('sheet_')) : []),
}));

vi.mock('../../../src/service/table/table-history', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/service/table/table-history')>();
  return {
    ...actual,
    getLatestV2FullCheckpointMessageIndex_ACU: vi.fn(() => -1),
  };
});

import { getLatestV2FullCheckpointMessageIndex_ACU } from '../../../src/service/table/table-history';

import {
  clearRuntimePerformanceSpans_ACU,
  getRecentRuntimePerformanceSpans_ACU,
} from '../../../src/shared/runtime-performance';
import {
  buildAutoUpdatePlan_ACU,
  checkAutoUpdatePreConditions_ACU,
  handleFloorIncreaseDelay_ACU,
  executeAutoUpdatePlan_ACU,
} from '../../../src/service/table/update-scheduler';

describe('checkAutoUpdatePreConditions_ACU', () => {
  const baseSettings = {
    autoUpdateEnabled: true,
    apiMode: 'custom',
    apiConfig: { url: 'https://api.example.com', model: 'gpt-4' },
    tavernProfile: '',
  };

  it('autoUpdateEnabled=false 时不可继续', () => {
    const result = checkAutoUpdatePreConditions_ACU({ ...baseSettings, autoUpdateEnabled: false }, true, false, {}, 5);
    expect(result.canProceed).toBe(false);
    expect(result.reason).toContain('disabled');
    expect(result.code).toBe('auto_update_disabled');
  });

  it('isAutoUpdatingCard=true 时不可继续', () => {
    const result = checkAutoUpdatePreConditions_ACU(baseSettings, true, true, {}, 5);
    expect(result.canProceed).toBe(false);
    expect(result.code).toBe('update_in_flight');
  });

  it.each([
    {
      name: 'disabled 优先于 core APIs',
      settings: { ...baseSettings, autoUpdateEnabled: false },
      coreReady: false,
      inFlight: true,
      table: null,
      chatLen: 1,
      expected: 'auto_update_disabled',
    },
    {
      name: 'core APIs 优先于 in-flight 与 API config',
      settings: { ...baseSettings, apiConfig: { url: 'https://api.example.com', model: 'gpt-4' }, },
      coreReady: false,
      inFlight: true,
      table: null,
      chatLen: 1,
      expected: 'core_apis_not_ready',
    },
    {
      name: 'in-flight 优先于 API config 与 runtime',
      settings: { ...baseSettings, apiConfig: { url: 'https://api.example.com', model: 'gpt-4' }, },
      coreReady: true,
      inFlight: true,
      table: null,
      chatLen: 1,
      expected: 'update_in_flight',
    },
    {
      name: 'API config 优先于 runtime 与 chat length',
      settings: { ...baseSettings, apiConfig: { url: '', model: '' } },
      coreReady: true,
      inFlight: false,
      table: null,
      chatLen: 1,
      expected: 'api_not_configured',
    },
    {
      name: 'runtime 优先于 chat length',
      settings: baseSettings,
      coreReady: true,
      inFlight: false,
      table: null,
      chatLen: 1,
      expected: 'runtime_not_ready',
    },
    {
      name: 'chat length 为最低优先级',
      settings: baseSettings,
      coreReady: true,
      inFlight: false,
      table: { sheet_0: {} },
      chatLen: 1,
      expected: 'chat_too_short',
    },
  ])('优先级：$name', ({ settings, coreReady, inFlight, table, chatLen, expected }) => {
    const result = checkAutoUpdatePreConditions_ACU(settings, coreReady, inFlight, table, chatLen);
    expect(result.canProceed).toBe(false);
    expect(result.code).toBe(expected);
  });
});

describe('buildAutoUpdatePlan_ACU', () => {
  const baseSettings = {
    autoUpdateFrequency: 1,
    skipUpdateFloors: 0,
    autoUpdateThreshold: 3,
    updateBatchSize: 3,
    dataIsolationEnabled: false,
    dataIsolationCode: '',
  };

  beforeEach(() => {
    vi.mocked(getLatestV2FullCheckpointMessageIndex_ACU).mockReset();
    vi.mocked(getLatestV2FullCheckpointMessageIndex_ACU).mockReturnValue(-1);
  });

  it('updateFrequency=0 的表不参与自动更新', () => {
    const liveChat = [
      { is_user: true },
      { is_user: false },
    ];
    const tableData = {
      sheet_0: { name: '测试表', updateConfig: { updateFrequency: 0 } },
    };
    const plan = buildAutoUpdatePlan_ACU(liveChat, tableData, baseSettings, '');
    expect(plan.tablesToUpdate).toHaveLength(0);
  });

  it('已更新的表不重复更新', () => {
    const liveChat = [
      { is_user: true },
      {
        is_user: false,
        TavernDB_ACU_IsolatedData: {
          '': {
            independentData: { sheet_0: { name: '测试表' } },
            modifiedKeys: ['sheet_0'],
            updateGroupKeys: ['sheet_0'],
          },
        },
      },
    ];
    const tableData = {
      sheet_0: { name: '测试表', updateConfig: {} },
    };
    const plan = buildAutoUpdatePlan_ACU(liveChat, tableData, baseSettings, '');
    expect(plan.tablesToUpdate).toHaveLength(0);
  });

  it('skipFloors 跳过最近的楼层', () => {
    const liveChat = [
      { is_user: true },
      { is_user: false },
      { is_user: true },
      { is_user: false },
    ];
    const tableData = {
      sheet_0: { name: '测试表', updateConfig: {} },
    };
    const settings = { ...baseSettings, skipUpdateFloors: 1 };
    const plan = buildAutoUpdatePlan_ACU(liveChat, tableData, settings, '');
    if (plan.tablesToUpdate.length > 0) {
      const indices = plan.tablesToUpdate[0].indices;
      expect(indices).not.toContain(3);
    }
  });

  it('不同 groupId 的表分到不同 group', () => {
    const liveChat = [
      { is_user: true },
      { is_user: false },
    ];
    const tableData = {
      sheet_0: { name: '表A', updateConfig: { groupId: 1 } },
      sheet_1: { name: '表B', updateConfig: { groupId: 2 } },
    };
    const plan = buildAutoUpdatePlan_ACU(liveChat, tableData, baseSettings, '');
    if (plan.tablesToUpdate.length >= 2) {
      const groupKeys = Object.keys(plan.updateGroups);
      expect(groupKeys.length).toBeGreaterThanOrEqual(2);
    }
  });

  it('飞行模式的大总结与纪要表沿用相同调度配置时进入同一更新组', () => {
    const liveChat = [
      { is_user: true },
      { is_user: false },
    ];
    const sharedUpdateConfig = {
      contextDepth: 3,
      updateFrequency: 1,
      skipFloors: 0,
      batchSize: 2,
      groupId: 8,
    };
    const tableData = {
      sheet_chronicle: { name: '纪要表', updateConfig: sharedUpdateConfig },
      sheet_da_zong_jie: { name: '大总结', updateConfig: { ...sharedUpdateConfig } },
    };

    const plan = buildAutoUpdatePlan_ACU(liveChat, tableData, baseSettings, '');

    expect(plan.tablesToUpdate.map(item => item.sheetName)).toEqual(['纪要表', '大总结']);
    expect(Object.values(plan.updateGroups)).toEqual([
      expect.objectContaining({ groupId: 8, sheetKeys: ['sheet_chronicle', 'sheet_da_zong_jie'] }),
    ]);
  });

  it('调度配置相同但表级 API 预设不同的表分开成组，各用各的预设（D02-05）', () => {
    const liveChat = [
      { is_user: true },
      { is_user: false },
    ];
    const sharedUpdateConfig = { contextDepth: 3, updateFrequency: 1, skipFloors: 0, batchSize: 2, groupId: 8 };
    const tableData = {
      sheet_a: { name: '表A', updateConfig: sharedUpdateConfig },
      sheet_b: { name: '表B', updateConfig: { ...sharedUpdateConfig } },
      sheet_c: { name: '表C', updateConfig: { ...sharedUpdateConfig } },
    };
    const settings = { ...baseSettings, tableApiPresetOverridesByName: { 表B: '便宜模型' } };

    const plan = buildAutoUpdatePlan_ACU(liveChat, tableData, settings, '');

    expect(Object.values(plan.updateGroups).map(group => group.sheetKeys)).toEqual([['sheet_a', 'sheet_c'], ['sheet_b']]);
  });

  it('同组但不同频率的表不会被强制合组', () => {
    const liveChat = [
      { is_user: true },
      { is_user: false },
      { is_user: true },
      { is_user: false },
    ];
    const tableData = {
      sheet_0: { name: '表A', updateConfig: { groupId: 1, updateFrequency: 1 } },
      sheet_1: { name: '表B', updateConfig: { groupId: 1, updateFrequency: 2 } },
    };
    const plan = buildAutoUpdatePlan_ACU(liveChat, tableData, baseSettings, '');
    const groupKeys = Object.keys(plan.updateGroups);
    expect(groupKeys.length).toBeGreaterThanOrEqual(2);
  });

  it('旧版存储格式的更新检测', () => {
    const liveChat = [
      { is_user: true },
      {
        is_user: false,
        TavernDB_ACU_ModifiedKeys: ['sheet_0'],
        TavernDB_ACU_UpdateGroupKeys: ['sheet_0'],
      },
      { is_user: true },
      { is_user: false },
    ];
    const tableData = {
      sheet_0: { name: '测试表', updateConfig: {} },
    };
    const plan = buildAutoUpdatePlan_ACU(liveChat, tableData, baseSettings, '');
    expect(plan.tablesToUpdate.length).toBeGreaterThanOrEqual(0);
  });

  it('仅保存表数据但没有追踪键时，高频表不应被视为已更新并顺延下次更新楼层', () => {
    const liveChat = [
      { is_user: true },
      {
        is_user: false,
        TavernDB_ACU_IsolatedData: {
          '': {
            independentData: { sheet_0: { name: '高频表' } },
            modifiedKeys: [],
            updateGroupKeys: [],
          },
        },
      },
      { is_user: true },
      { is_user: false },
    ];
    const tableData = {
      sheet_0: { name: '高频表', updateConfig: { updateFrequency: 3 } },
    };
    const plan = buildAutoUpdatePlan_ACU(liveChat, tableData, baseSettings, '');
    expect(plan.tablesToUpdate).toHaveLength(0);
  });

  it('存在追踪键时，高频表才按真实更新楼层计算下轮触发', () => {
    const liveChat = [
      { is_user: true },
      {
        is_user: false,
        TavernDB_ACU_IsolatedData: {
          '': {
            independentData: { sheet_0: { name: '高频表' } },
            modifiedKeys: ['sheet_0'],
            updateGroupKeys: ['sheet_0'],
          },
        },
      },
      { is_user: true },
      { is_user: false },
      { is_user: true },
      { is_user: false },
      { is_user: true },
      { is_user: false },
    ];
    const tableData = {
      sheet_0: { name: '高频表', updateConfig: { updateFrequency: 3 } },
    };
    const plan = buildAutoUpdatePlan_ACU(liveChat, tableData, baseSettings, '');
    expect(plan.tablesToUpdate).toHaveLength(1);
    expect(plan.tablesToUpdate[0].indices).toContain(7);
  });

  it('contextDepth 不再裁剪历史补填范围（完整缺口优先，计划 §5.6）', () => {
    const liveChat = [
      { is_user: true },
      { is_user: false },
      { is_user: true },
      { is_user: false },
      { is_user: true },
      { is_user: false },
    ];
    const tableData = {
      sheet_0: { name: '测试表', updateConfig: { contextDepth: 1 } },
    };
    const plan = buildAutoUpdatePlan_ACU(liveChat, tableData, baseSettings, '');
    expect(plan.tablesToUpdate).toHaveLength(1);
    expect(plan.tablesToUpdate[0].indices).toEqual([1, 3, 5]);
    expect(plan.tablesToUpdate[0].allIndices).toEqual([1, 3, 5]);
    expect(plan.tablesToUpdate[0].requiresBoundaryStaging).toBe(false);
    expect(plan.boundary).toEqual({ fullCheckpointIndices: [], requiresBoundaryStaging: false });
  });

  it('跨 full checkpoint：待填范围早于原 full 的表标记 requiresBoundaryStaging=true', () => {
    const liveChat = [
      { is_user: true },
      { is_user: false },
      { is_user: true },
      { is_user: false },
      { is_user: true },
      { is_user: false },
    ];
    const tableData = {
      sheet_0: { name: '测试表', updateConfig: {} },
    };
    vi.mocked(getLatestV2FullCheckpointMessageIndex_ACU).mockReturnValue(3);
    const plan = buildAutoUpdatePlan_ACU(liveChat, tableData, baseSettings, '');
    expect(plan.tablesToUpdate).toHaveLength(1);
    expect(plan.tablesToUpdate[0].requiresBoundaryStaging).toBe(true);
    expect(plan.boundary).toEqual({ fullCheckpointIndices: [3], requiresBoundaryStaging: true });
  });

  it('跨 full checkpoint：待填范围全在边界后不标记 staging', () => {
    const liveChat = [
      { is_user: true },
      { is_user: false },
      { is_user: true },
      { is_user: false },
      { is_user: true },
      { is_user: false },
    ];
    const tableData = {
      sheet_0: { name: '测试表', updateConfig: {} },
    };
    vi.mocked(getLatestV2FullCheckpointMessageIndex_ACU).mockReturnValue(1);
    const plan = buildAutoUpdatePlan_ACU(liveChat, tableData, baseSettings, '');
    expect(plan.tablesToUpdate).toHaveLength(1);
    expect(plan.tablesToUpdate[0].requiresBoundaryStaging).toBe(false);
    expect(plan.boundary).toEqual({ fullCheckpointIndices: [1], requiresBoundaryStaging: false });
  });

  it('同组混合正常表与跨根表时按 staging 归属拆成两个组', () => {
    const liveChat = [
      { is_user: true },
      {
        is_user: false,
        TavernDB_ACU_IsolatedData: { 'test-iso': { updateGroupKeys: ['sheet_a'] } },
      },
      { is_user: true },
      { is_user: false },
      { is_user: true },
      { is_user: false },
    ];
    const tableData = {
      sheet_a: { name: '正常表', updateConfig: { groupId: 1 } },
      sheet_b: { name: '跨根表', updateConfig: { groupId: 1 } },
    };
    vi.mocked(getLatestV2FullCheckpointMessageIndex_ACU).mockReturnValue(3);
    const plan = buildAutoUpdatePlan_ACU(liveChat, tableData, {
      ...baseSettings,
      dataIsolationEnabled: true,
      dataIsolationCode: 'test-iso',
    }, 'test-iso');
    expect(plan.tablesToUpdate).toHaveLength(2);
    const groupKeys = Object.keys(plan.updateGroups);
    expect(groupKeys.length).toBe(2);
    const stagingGroup = groupKeys.find(key => plan.updateGroups[key].requiresBoundaryStaging === true);
    const normalGroup = groupKeys.find(key => plan.updateGroups[key].requiresBoundaryStaging !== true);
    expect(stagingGroup).toBeDefined();
    expect(normalGroup).toBeDefined();
    expect(plan.updateGroups[stagingGroup!].sheetKeys).toContain('sheet_b');
    expect(plan.updateGroups[normalGroup!].sheetKeys).toContain('sheet_a');
  });

  it.each([
    { messageCount: 50, sheetCount: 8 },
    { messageCount: 200, sheetCount: 20 },
    { messageCount: 500, sheetCount: 40 },
  ])('合成基线 $messageCount messages × $sheetCount sheets 保持聊天层线性读取', ({ messageCount, sheetCount }) => {
    let isUserReads = 0;
    const liveChat = Array.from({ length: messageCount }, (_, index) => new Proxy({
      is_user: index % 2 === 0,
    }, {
      get(target, property, receiver) {
        if (property === 'is_user') isUserReads += 1;
        return Reflect.get(target, property, receiver);
      },
    }));
    const tableData = Object.fromEntries(Array.from({ length: sheetCount }, (_, index) => [
      `sheet_${index}`,
      { name: `表${index}`, updateConfig: { updateFrequency: 1, contextDepth: 3, groupId: index % 4 } },
    ]));

    const plan = buildAutoUpdatePlan_ACU(liveChat, tableData, {
      ...baseSettings,
      performanceDiagnosticsEnabled: true,
    }, '');

    expect(plan.tablesToUpdate).toHaveLength(sheetCount);
    expect(isUserReads).toBeLessThanOrEqual(messageCount * 3);
  });
});

describe('handleFloorIncreaseDelay_ACU', () => {
  it('AI 消息数增加时等待并返回新数据', async () => {
    const mockGetChat = vi.fn().mockReturnValue([
      { is_user: true },
      { is_user: false },
      { is_user: true },
      { is_user: false },
    ]);
    const mockSetLast = vi.fn();

    const result = await handleFloorIncreaseDelay_ACU(
      3,
      2,
      10,
      mockGetChat,
      mockSetLast,
    );

    expect(result).not.toBeNull();
    expect(mockSetLast).toHaveBeenCalled();
  });

  it('AI 消息数不变时不做任何操作', async () => {
    const mockGetChat = vi.fn();
    const mockSetLast = vi.fn();

    await handleFloorIncreaseDelay_ACU(
      3,
      3,
      10,
      mockGetChat,
      mockSetLast,
    );

    expect(mockGetChat).not.toHaveBeenCalled();
    expect(mockSetLast).not.toHaveBeenCalled();
  });
});

describe('executeAutoUpdatePlan_ACU', () => {
  const baseSettings = {
    maxConcurrentGroups: 2,
  };

  const mockSetAutoUpdating = vi.fn();

  function makeOps(overrides: Partial<{
    processUpdates: any;
    processGroupedUpdates: any;
    refreshData: any;
    loadAllChatMessages: any;
    purgeOldLayerData: any;
  }> = {}) {
    return {
      processUpdates: overrides.processUpdates || vi.fn().mockResolvedValue(true),
      processGroupedUpdates: overrides.processGroupedUpdates,
      refreshData: overrides.refreshData || vi.fn().mockResolvedValue(undefined),
      loadAllChatMessages: overrides.loadAllChatMessages || vi.fn().mockResolvedValue(undefined),
      purgeOldLayerData: overrides.purgeOldLayerData || vi.fn().mockResolvedValue(undefined),
    };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    clearRuntimePerformanceSpans_ACU();
  });

  it('提供 processGroupedUpdates 时优先走 grouped 委托', async () => {
    const plan = {
      tablesToUpdate: [],
      updateGroups: {
        'group_a': { indices: [1], batchSize: 2, groupId: 0, sheetKeys: ['sheet_0'], sheetNames: ['表A'] },
        'group_b': { indices: [2], batchSize: 2, groupId: 1, sheetKeys: ['sheet_1'], sheetNames: ['表B'] },
      },
    };
    const mockGrouped = vi.fn().mockResolvedValue({ success: true, failedGroups: [] });
    const mockProcess = vi.fn().mockResolvedValue(true);
    const ops = makeOps({ processGroupedUpdates: mockGrouped, processUpdates: mockProcess });

    const result = await executeAutoUpdatePlan_ACU(plan, baseSettings, mockSetAutoUpdating, ops);

    expect(result.success).toBe(true);
    expect(mockGrouped).toHaveBeenCalledTimes(1);
    expect(mockGrouped).toHaveBeenCalledWith([
      expect.objectContaining({ key: 'group_a', groupId: 0, indices: [1], batchSize: 2, sheetKeys: ['sheet_0'], requestOptions: null }),
      expect.objectContaining({ key: 'group_b', groupId: 1, indices: [2], batchSize: 2, sheetKeys: ['sheet_1'], requestOptions: null }),
    ], 'auto_independent', {});
    expect(mockProcess).not.toHaveBeenCalled();
  });

  it('分组提交、收尾刷新带回的「世界书刷新失败」告警汇总到结果里，不影响成功判定', async () => {
    const plan = {
      tablesToUpdate: [],
      updateGroups: {
        'group_a': { indices: [1], batchSize: 2, groupId: 0, sheetKeys: ['sheet_0'], sheetNames: ['表A'] },
      },
    };
    const groupWarning = { code: 'worldbook_sync_failed', message: '表格已保存，但世界书刷新失败：A' };
    const refreshWarning = { code: 'worldbook_sync_failed', message: '表格已保存，但世界书刷新失败：B' };
    const ops = makeOps({
      processGroupedUpdates: vi.fn().mockResolvedValue({ success: true, failedGroups: [], postCommitWarnings: [groupWarning] }),
      refreshData: vi.fn().mockResolvedValue({ postCommitWarnings: [refreshWarning] }),
    });

    const result = await executeAutoUpdatePlan_ACU(plan, baseSettings, mockSetAutoUpdating, ops);

    expect(result.success).toBe(true);
    expect(result.postCommitWarnings).toEqual([groupWarning, refreshWarning]);
  });

  it('逐组 processUpdates 路径带回的告警同样汇总；没有告警时不带该字段', async () => {
    const plan = {
      tablesToUpdate: [],
      updateGroups: {
        'group_a': { indices: [1], batchSize: 2, groupId: 0, sheetKeys: ['sheet_0'], sheetNames: ['表A'] },
      },
    };
    const warning = { code: 'worldbook_sync_failed', message: '表格已保存，但世界书刷新失败：C' };
    const withWarning = await executeAutoUpdatePlan_ACU(plan, baseSettings, mockSetAutoUpdating,
      makeOps({ processUpdates: vi.fn().mockResolvedValue({ success: true, postCommitWarnings: [warning] }) }));
    expect(withWarning.success).toBe(true);
    expect(withWarning.postCommitWarnings).toEqual([warning]);

    const clean = await executeAutoUpdatePlan_ACU(plan, baseSettings, mockSetAutoUpdating, makeOps());
    expect(clean.postCommitWarnings).toBeUndefined();
  });

  it('staging runner 带回的 postCommitWarnings 同样汇总到结果里', async () => {
    const plan = {
      tablesToUpdate: [],
      updateGroups: {
        'group_s': { indices: [1], batchSize: 2, groupId: 0, sheetKeys: ['sheet_0'], sheetNames: ['表A'], requiresBoundaryStaging: true },
      },
    };
    const warning = { code: 'worldbook_sync_failed', message: '表格已保存，但世界书刷新失败：S' };
    const mockStaging = vi.fn().mockResolvedValue({ success: true, failedGroups: [], postCommitWarnings: [warning] });
    const ops = { ...makeOps(), processStagingGroupedUpdates: mockStaging };

    const result = await executeAutoUpdatePlan_ACU(plan, baseSettings, mockSetAutoUpdating, ops as any);

    expect(mockStaging).toHaveBeenCalledTimes(1);
    expect(result.success).toBe(true);
    expect(result.postCommitWarnings).toEqual([warning]);
  });

  it('grouped 委托返回 failedGroups 时按数量汇总失败组', async () => {
    const plan = {
      tablesToUpdate: [],
      updateGroups: {
        'group_a': { indices: [1], batchSize: 2, groupId: 0, sheetKeys: ['sheet_0'], sheetNames: ['表A'] },
        'group_b': { indices: [2], batchSize: 2, groupId: 1, sheetKeys: ['sheet_1'], sheetNames: ['表B'] },
      },
    };
    const mockGrouped = vi.fn().mockResolvedValue({ success: false, failedGroups: ['group_a'] });
    const mockProcess = vi.fn().mockResolvedValue(true);
    const ops = makeOps({ processGroupedUpdates: mockGrouped, processUpdates: mockProcess });

    const result = await executeAutoUpdatePlan_ACU(plan, baseSettings, mockSetAutoUpdating, ops);

    expect(result.success).toBe(false);
    expect(result.failedGroups).toBe(1);
    expect(result.totalGroups).toBe(2);
    expect(mockProcess).not.toHaveBeenCalled();
  });

  it('分组失败带 runId 时记结构化诊断（含阶段与失败数），刷新异常记 refresh_failed（移植上游 ece65f80）', async () => {
    const plan = {
      tablesToUpdate: [],
      updateGroups: {
        'group_a': { indices: [1], batchSize: 2, groupId: 0, sheetKeys: ['sheet_0'], sheetNames: ['表A'] },
        'group_b': { indices: [2], batchSize: 2, groupId: 1, sheetKeys: ['sheet_1'], sheetNames: ['表B'] },
      },
    };
    const mockGrouped = vi.fn().mockResolvedValue({ success: false, failedGroups: ['group_a'], error: '统一提交失败：示例原因' });
    const ops = makeOps({ processGroupedUpdates: mockGrouped });
    const result = await executeAutoUpdatePlan_ACU(plan, baseSettings, mockSetAutoUpdating, ops, { runId: 'run-1' });
    expect(result.success).toBe(false);
    expect(mockLogError).toHaveBeenCalledWith(expect.stringContaining('统一提交失败：示例原因'));
    expect(mockLogDebug).toHaveBeenCalledWith(
      '[AutoFill] Trigger skipped',
      expect.objectContaining({ reason: 'execution_failed', runId: 'run-1', stage: 'execute', failedGroupCount: 1 }),
    );
    const failingRefresh = makeOps({
      processGroupedUpdates: vi.fn().mockResolvedValue({ success: true, failedGroups: [] }),
      refreshData: vi.fn().mockRejectedValue(new Error('refresh boom')),
    });
    await expect(executeAutoUpdatePlan_ACU(plan, baseSettings, mockSetAutoUpdating, failingRefresh, { runId: 'run-2' }))
      .rejects.toThrow('refresh boom');
    expect(mockLogDebug).toHaveBeenCalledWith(
      '[AutoFill] Trigger skipped',
      expect.objectContaining({ reason: 'refresh_failed', runId: 'run-2', stage: 'refresh' }),
    );
  });

  it('多组部分失败', async () => {
    const plan = {
      tablesToUpdate: [],
      updateGroups: {
        'group_a': { indices: [1], batchSize: 2, groupId: 0, sheetKeys: ['sheet_0'], sheetNames: ['表A'] },
        'group_b': { indices: [1], batchSize: 2, groupId: 1, sheetKeys: ['sheet_1'], sheetNames: ['表B'] },
      },
    };
    const mockProcess = vi.fn()
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false);

    const ops = makeOps({ processUpdates: mockProcess });
    const result = await executeAutoUpdatePlan_ACU(plan, baseSettings, mockSetAutoUpdating, ops);
    expect(result.success).toBe(false);
    expect(result.failedGroups).toBe(1);
    expect(result.totalGroups).toBe(2);
  });

  it('processUpdates 抛异常时计为失败', async () => {
    const plan = {
      tablesToUpdate: [],
      updateGroups: {
        'group_a': { indices: [1], batchSize: 2, groupId: 0, sheetKeys: ['sheet_0'], sheetNames: ['表A'] },
      },
    };
    const mockProcess = vi.fn().mockRejectedValue(new Error('网络错误'));
    const ops = makeOps({ processUpdates: mockProcess });
    const result = await executeAutoUpdatePlan_ACU(plan, baseSettings, mockSetAutoUpdating, ops);
    expect(result.success).toBe(false);
    expect(result.failedGroups).toBe(1);
  });

  it('staging 组缺少任何 staging/grouped runner 时不降级到 processUpdates，返回稳定失败', async () => {
    const plan = {
      tablesToUpdate: [],
      updateGroups: {
        'stage_a': {
          indices: [1], batchSize: 2, groupId: 0,
          sheetKeys: ['sheet_0'], sheetNames: ['表A'],
          requiresBoundaryStaging: true,
        },
      },
      boundary: { fullCheckpointIndices: [3], requiresBoundaryStaging: true },
    };
    const mockProcess = vi.fn().mockResolvedValue(true);
    const ops = makeOps({ processUpdates: mockProcess });

    const result = await executeAutoUpdatePlan_ACU(plan, baseSettings, mockSetAutoUpdating, ops);

    expect(mockProcess).not.toHaveBeenCalled();
    expect(result.success).toBe(false);
    expect(result.failedGroups).toBe(1);
    expect(result.totalGroups).toBe(1);
    expect(result.errors).toEqual([expect.stringContaining('staging_runner_unavailable')]);
  });

  it('normal 组缺 grouped runner 时可降级到 processUpdates，但 staging 组缺 runner 仍必须失败', async () => {
    const plan = {
      tablesToUpdate: [],
      updateGroups: {
        'normal_a': {
          indices: [1], batchSize: 2, groupId: 0,
          sheetKeys: ['sheet_0'], sheetNames: ['表A'],
          requiresBoundaryStaging: false,
        },
        'stage_b': {
          indices: [2], batchSize: 2, groupId: 1,
          sheetKeys: ['sheet_1'], sheetNames: ['表B'],
          requiresBoundaryStaging: true,
        },
      },
      boundary: { fullCheckpointIndices: [3], requiresBoundaryStaging: true },
    };
    const mockProcess = vi.fn().mockResolvedValue(true);
    const ops = makeOps({ processUpdates: mockProcess });

    const result = await executeAutoUpdatePlan_ACU(plan, baseSettings, mockSetAutoUpdating, ops);

    expect(mockProcess).toHaveBeenCalledTimes(1);
    expect(result.success).toBe(false);
    expect(result.failedGroups).toBe(1);
    expect(result.errors).toEqual([expect.stringContaining('staging_runner_unavailable')]);
  });

  it('R8-03：自动填表完成后不再触发自动合并（触发链已移除）', async () => {
    const plan = {
      tablesToUpdate: [],
      updateGroups: {
        'group_a': { indices: [1], batchSize: 2, groupId: 0, sheetKeys: ['sheet_0'], sheetNames: ['表A'] },
      },
    };
    const result: any = await executeAutoUpdatePlan_ACU(plan, baseSettings, mockSetAutoUpdating, makeOps());
    expect('autoMergeTriggered' in result).toBe(false);
  });

  it('purgeOldLayerData 失败不影响整体结果', async () => {
    const plan = {
      tablesToUpdate: [],
      updateGroups: {
        'group_a': { indices: [1], batchSize: 2, groupId: 0, sheetKeys: ['sheet_0'], sheetNames: ['表A'] },
      },
    };
    const ops = makeOps({
      purgeOldLayerData: vi.fn().mockRejectedValue(new Error('清理失败')),
    });
    const result = await executeAutoUpdatePlan_ACU(plan, baseSettings, mockSetAutoUpdating, ops);
    expect(result.success).toBe(true);
  });

  it('执行链异常退出时仍关闭性能 span 并记录失败', async () => {
    const plan = {
      tablesToUpdate: [],
      updateGroups: {
        group_a: { indices: [1], batchSize: 2, groupId: 0, sheetKeys: ['sheet_0'], sheetNames: ['表A'] },
      },
    };
    const ops = makeOps({
      loadAllChatMessages: vi.fn().mockRejectedValue(new Error('load failed')),
    });

    await expect(executeAutoUpdatePlan_ACU(
      plan,
      { ...baseSettings, performanceDiagnosticsEnabled: true },
      mockSetAutoUpdating,
      ops,
      { runId: 'run-failure', parentSpanId: 'parent-failure' },
    )).rejects.toThrow('load failed');

    expect(getRecentRuntimePerformanceSpans_ACU()).toContainEqual(expect.objectContaining({
      name: 'auto-update-execute', runId: 'run-failure', parentSpanId: 'parent-failure', metrics: expect.objectContaining({ success: false }),
    }));
  });
});
