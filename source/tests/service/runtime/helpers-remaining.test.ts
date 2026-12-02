/**
 * tests/service/runtime/helpers-remaining.test.ts
 * 辅助函数集入口文件 单元测试（handleChatCompletionReady_ACU）
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const {
  mockSettings,
  mockCurrentJsonTableData,
  mockLogDebug,
  mockParseRandomTags,
  mockReplaceRandomVariables,
  mockPendingFinalGenerationGreenlightsRef,
  mockSetPendingFinalGenerationGreenlights,
  mockParseCalcTags,
  mockParseMaxTags,
  mockParseMinTags,
  mockReplaceCalcVariables,
  mockReplaceMaxVariables,
  mockReplaceMinVariables,
  mockReplaceDbSqlVariables,
  mockParseIfBlockRecursive,
  mockGetLatestAIMessageContent,
  mockGetPlotFromHistory,
  mockGetWorldbookContentForPlot,
  mockGetAgentControlledWorldbookEntriesForFinalPrompt,
  mockGetWorldbookSnapshot,
  mockIsWorldbookTakeoverActive,
  mockEnsureHydrated,
} = vi.hoisted(() => {
  const mockPendingFinalGenerationGreenlightsRef = { value: [] as any[] };
  return {
    mockSettings: { promptTemplateSettings: { enabled: true, maxNestingDepth: 10, debugMode: false } } as any,
    mockCurrentJsonTableData: { sheet_0: { name: '表', content: [['row_id']] } } as any,
    mockLogDebug: vi.fn(),
    mockParseRandomTags: vi.fn((s: string) => s),
    mockReplaceRandomVariables: vi.fn((s: string) => s),
    mockPendingFinalGenerationGreenlightsRef,
    mockSetPendingFinalGenerationGreenlights: vi.fn((value: any) => {
      mockPendingFinalGenerationGreenlightsRef.value = Array.isArray(value) ? value : [];
    }),
    mockParseCalcTags: vi.fn((s: string) => s),
    mockParseMaxTags: vi.fn((s: string) => s),
    mockParseMinTags: vi.fn((s: string) => s),
    mockReplaceCalcVariables: vi.fn((s: string) => s),
    mockReplaceMaxVariables: vi.fn((s: string) => s),
    mockReplaceMinVariables: vi.fn((s: string) => s),
    mockReplaceDbSqlVariables: vi.fn((s: string) => s),
    mockParseIfBlockRecursive: vi.fn((s: string) => s),
    mockGetLatestAIMessageContent: vi.fn(() => ''),
    mockGetPlotFromHistory: vi.fn(() => null),
    mockGetWorldbookContentForPlot: vi.fn(),
    mockGetAgentControlledWorldbookEntriesForFinalPrompt: vi.fn(),
    mockGetWorldbookSnapshot: vi.fn(),
    mockIsWorldbookTakeoverActive: vi.fn(() => false),
    mockEnsureHydrated: vi.fn(async () => undefined),
  };
});

vi.mock('../../../src/service/runtime/state-manager', () => ({
  get settings_ACU() { return mockSettings; },
  get currentJsonTableData_ACU() { return mockCurrentJsonTableData; },
  get pendingFinalGenerationGreenlights_ACU() { return mockPendingFinalGenerationGreenlightsRef.value; },
  _set_pendingFinalGenerationGreenlights_ACU: mockSetPendingFinalGenerationGreenlights,
}));

vi.mock('../../../src/shared/utils', () => ({
  logDebug_ACU: mockLogDebug,
}));

vi.mock('../../../src/service/runtime/template-vars', () => ({
  parseRandomTags_ACU: mockParseRandomTags,
  replaceRandomVariables_ACU: mockReplaceRandomVariables,
  parseCalcTags_ACU: mockParseCalcTags,
  parseMaxTags_ACU: mockParseMaxTags,
  parseMinTags_ACU: mockParseMinTags,
  replaceCalcVariables_ACU: mockReplaceCalcVariables,
  replaceMaxVariables_ACU: mockReplaceMaxVariables,
  replaceMinVariables_ACU: mockReplaceMinVariables,
  parseIfBlockRecursive_ACU: mockParseIfBlockRecursive,
  parseIfBlocksInContent_ACU: vi.fn(),
  getLatestAIMessageContent_ACU: mockGetLatestAIMessageContent,
  getLatestUserMessageContent_ACU: vi.fn(() => ''),
  composeSeedMatchContent_ACU: (userContent: string, aiContent: string) => [userContent, aiContent].filter(Boolean).join('\n'),
  replaceDbSqlVariables: mockReplaceDbSqlVariables,
}));

vi.mock('../../../src/service/runtime/plot-runtime', () => ({
  formatOutlineTableForPlot_ACU: vi.fn(),
  formatSummaryIndexForPlot_ACU: vi.fn(),
  loadPresetAndCleanCharacterData_ACU: vi.fn(),
  getPlotFromHistory_ACU: mockGetPlotFromHistory,
  runOptimizationLogic_ACU: vi.fn(),
  getWorldbookContentForPlot_ACU: mockGetWorldbookContentForPlot,
  getAgentControlledWorldbookEntriesForFinalPrompt_ACU: mockGetAgentControlledWorldbookEntriesForFinalPrompt,
}));

vi.mock('../../../src/service/agent/agent-worldbook-takeover', () => ({
  isWorldbookTakeoverActive_ACU: mockIsWorldbookTakeoverActive,
  getPlotAgentWorldbookSnapshot_ACU: mockGetWorldbookSnapshot,
  ensurePlotAgentWorldbookSnapshotHydrated_ACU: mockEnsureHydrated,
}));

vi.mock('../../../src/service/runtime/helpers-context-tags', () => ({
  getDefaultPlotContextExtractRules_ACU: vi.fn(),
  getDefaultPlotContextExcludeRules_ACU: vi.fn(),
  applyExcludeRulesToText_ACU: vi.fn(),
  applyContextTagFilters_ACU: vi.fn(),
}));

vi.mock('../../../src/service/runtime/helpers-table-lock', () => ({
  getTableLocksForSheet_ACU: vi.fn(),
  saveTableLocksForSheet_ACU: vi.fn(),
  toggleRowLock_ACU: vi.fn(),
  toggleColLock_ACU: vi.fn(),
  toggleCellLock_ACU: vi.fn(),
  isSpecialIndexLockEnabled_ACU: vi.fn(),
  setSpecialIndexLockEnabled_ACU: vi.fn(),
  getSummaryIndexColumnIndex_ACU: vi.fn(),
  formatSummaryIndexCode_ACU: vi.fn(),
  applySummaryIndexSequenceToTable_ACU: vi.fn(),
  applySpecialIndexSequenceToSummaryTables_ACU: vi.fn(),
}));

vi.mock('../../../src/service/runtime/helpers-data-merge', () => ({
  mergeAllIndependentTables_ACU: vi.fn(),
  formatJsonToReadable_ACU: vi.fn(),
  shouldSuppressWorldbookInjection_ACU: vi.fn(),
  maybeLiftWorldbookSuppression_ACU: vi.fn(),
  fillFirstLayerWithTemplateData_ACU: vi.fn(),
  getEffectiveAutoUpdateThreshold_ACU: vi.fn(),
  isNewChatGreetingStage_ACU: vi.fn(),
  isSingleAiNoUserChat_ACU: vi.fn(),
  buildTemplateBaseStateDataForLocalStorage_ACU: vi.fn(),
  seedGreetingLocalDataFromTemplate_ACU: vi.fn(),
  parseReadableToJson_ACU: vi.fn(),
  GREETING_LOCAL_BASE_STATE_MARKER_ACU: '__GREETING_LOCAL_BASE_STATE__',
}));

import { createPromptTemplateProcessor_ACU, handleChatCompletionReady_ACU, resolveBlockedTextCompletionWorldbookEntries_ACU } from '../../../src/service/runtime/helpers-remaining';
import {
  getAgentWorldbookRuntimeRevision_ACU,
  resetAgentWorldbookRuntime_ACU,
  setAgentWorldbookNativeFallback_ACU,
  setLoadedAgentWorldbookControl_ACU,
} from '../../../src/service/agent/agent-worldbook-runtime-state';

describe('文本补全的正文处理', () => {
  it('展开数据库变量并保留宿主已经生成的角色格式', () => {
    mockReplaceDbSqlVariables.mockImplementationOnce(text => text.replace('{[db.name]}', '北城'));
    const render = createPromptTemplateProcessor_ACU();
    expect(render('### User\n{[db.name]}\n### Assistant\n')).toBe('### User\n北城\n### Assistant\n');
  });

  it('只按已接管的条目过滤，即使剧情范围包含另一册同编号条目', async () => {
    resetAgentWorldbookRuntime_ACU();
    mockGetWorldbookSnapshot.mockReturnValueOnce({
      active: true, books: { 城市: [{ uid: 1 }, { uid: 2 }, { uid: 3, takeoverStatus: 'pending' }] },
    });
    mockGetAgentControlledWorldbookEntriesForFinalPrompt.mockResolvedValue([{ bookName: '人物', uid: 1 }]);
    const blocked = await resolveBlockedTextCompletionWorldbookEntries_ACU([{ bookName: '城市', uid: 2 }]);
    expect(blocked).toEqual(new Set(['城市\u00001']));
    expect(mockGetAgentControlledWorldbookEntriesForFinalPrompt).not.toHaveBeenCalled();
    expect(mockEnsureHydrated).toHaveBeenCalledWith({ required: true });
  });

  it('冷启动无法读取接管记录时，向发送层报告失败', async () => {
    mockEnsureHydrated.mockRejectedValueOnce(new Error('接管记录读取失败'));
    await expect(resolveBlockedTextCompletionWorldbookEntries_ACU([])).rejects.toThrow('接管记录读取失败');
    expect(mockGetWorldbookSnapshot).not.toHaveBeenCalled();
  });

  it('原生世界书回退时不对实际命中的条目施加接管过滤', async () => {
    resetAgentWorldbookRuntime_ACU();
    setAgentWorldbookNativeFallback_ACU(true);
    try {
      expect(await resolveBlockedTextCompletionWorldbookEntries_ACU([])).toEqual(new Set());
    } finally {
      resetAgentWorldbookRuntime_ACU();
    }
  });
});

beforeEach(() => {
  vi.clearAllMocks();
  mockParseRandomTags.mockImplementation((s: string) => s);
  mockReplaceRandomVariables.mockImplementation((s: string) => s);
  mockParseCalcTags.mockImplementation((s: string) => s);
  mockParseMaxTags.mockImplementation((s: string) => s);
  mockParseMinTags.mockImplementation((s: string) => s);
  mockReplaceCalcVariables.mockImplementation((s: string) => s);
  mockReplaceMaxVariables.mockImplementation((s: string) => s);
  mockReplaceMinVariables.mockImplementation((s: string) => s);
  mockParseIfBlockRecursive.mockImplementation((s: string) => s);
  mockGetPlotFromHistory.mockReturnValue(null);
  mockSettings.promptTemplateSettings = { enabled: true, maxNestingDepth: 10, debugMode: false };
  mockPendingFinalGenerationGreenlightsRef.value = [];
  mockIsWorldbookTakeoverActive.mockReturnValue(false);
  mockGetWorldbookContentForPlot.mockResolvedValue('');
  mockGetAgentControlledWorldbookEntriesForFinalPrompt.mockResolvedValue([]);
  resetAgentWorldbookRuntime_ACU();
});

describe('handleChatCompletionReady_ACU', () => {

  // ── 上游 1.3.6：Agent 未开启 / 本轮已回退原生时不过滤正文里的原生条目 ──
  describe('Agent 世界书运行期开关', () => {
    const blockedEntry = { bookName: '世界书', uid: 'controlled', comment: '受控条目', content: '受控条目正文' };
    const makeData = () => ({
      messages: [
        { role: 'system', content: '系统提示\n\n# 受控条目\n受控条目正文\n\n其他系统提示' },
        { role: 'user', content: '当前输入' },
      ],
    });
    const original = makeData().messages;

    beforeEach(() => {
      mockIsWorldbookTakeoverActive.mockReturnValue(true);
      mockGetAgentControlledWorldbookEntriesForFinalPrompt.mockResolvedValue([blockedEntry]);
    });

    it('确认没开 Agent 时不过滤正文原生条目，也不去水合接管快照', async () => {
      setLoadedAgentWorldbookControl_ACU({ enabled: false, mode: 'disabled' } as any, getAgentWorldbookRuntimeRevision_ACU());
      const data = makeData();
      await handleChatCompletionReady_ACU(data);
      expect(data.messages).toEqual(original);
      expect(mockGetAgentControlledWorldbookEntriesForFinalPrompt).not.toHaveBeenCalled();
      expect(mockEnsureHydrated).not.toHaveBeenCalled();
    });

    it('本轮 Agent 失败已回退原生世界书时不过滤正文原生条目', async () => {
      setLoadedAgentWorldbookControl_ACU({ enabled: true, mode: 'agent' } as any, getAgentWorldbookRuntimeRevision_ACU());
      setAgentWorldbookNativeFallback_ACU(true);
      const data = makeData();
      await handleChatCompletionReady_ACU(data);
      expect(data.messages).toEqual(original);
    });

    it('开关还没读到时保持原行为：接管活跃就过滤', async () => {
      const data = makeData();
      await handleChatCompletionReady_ACU(data);
      expect(data.messages[0].content).toBe('系统提示\n\n其他系统提示');
    });
  });

  it('seed 匹配内容组合用户+AI 输入（e6f8ef38：AI-only 会漏用户触发的 seed 条件）', async () => {
    const { getLatestUserMessageContent_ACU } = await import('../../../src/service/runtime/template-vars');
    vi.mocked(getLatestUserMessageContent_ACU).mockReturnValue('玩家：发动突袭');
    mockGetLatestAIMessageContent.mockReturnValue('AI：战况推进');
    const data = { messages: [{ content: '<seed:突袭>命中</seed>' }] };
    await handleChatCompletionReady_ACU(data);
    // context.seedContent 必须含用户楼内容（mock compose=user\nAI join）；调用点回退成 AI-only 即红。
    const call = mockParseIfBlockRecursive.mock.calls.find(c => c.some(a => a && typeof a === 'object' && 'seedContent' in (a as any)));
    expect(call).toBeTruthy();
    const ctx = call!.find(a => a && typeof a === 'object' && 'seedContent' in (a as any)) as any;
    expect(ctx.seedContent).toContain('玩家：发动突袭');
    expect(ctx.seedContent).toContain('AI：战况推进');
  });

  it('处理数组类型的 message.content（多模态）', async () => {
    mockParseRandomTags.mockReturnValue('processed');
    mockReplaceRandomVariables.mockReturnValue('processed');
    mockParseCalcTags.mockReturnValue('processed');
    mockParseMaxTags.mockReturnValue('processed');
    mockParseMinTags.mockReturnValue('processed');
    mockReplaceCalcVariables.mockReturnValue('processed');
    mockReplaceMaxVariables.mockReturnValue('processed');
    mockReplaceMinVariables.mockReturnValue('processed');
    mockParseIfBlockRecursive.mockReturnValue('processed');

    const data = {
      messages: [{
        content: [
          { type: 'text', text: '原始文本' },
          { type: 'image_url', image_url: 'http://img.png' },
        ],
      }],
    };
    await handleChatCompletionReady_ACU(data);

    expect(mockParseRandomTags).toHaveBeenCalledWith('原始文本');
    expect(data.messages[0].content[0].text).toBe('processed');
    // image_url 部分不应被处理
    expect(data.messages[0].content[1].image_url).toBe('http://img.png');
  });



  it('正文蓝灯 allowlist 中的原生世界书内容会保留且不手工重复注入', async () => {
    mockPendingFinalGenerationGreenlightsRef.value = [{ bookName: '世界书', uid: 'allowed', reason: '正文需要' }];
    mockGetAgentControlledWorldbookEntriesForFinalPrompt.mockResolvedValue([
      { bookName: '世界书', uid: 'allowed', comment: '放行绿灯', content: '放行内容' },
    ]);

    const data = {
      messages: [
        { role: 'system', content: '系统提示\n\n# 放行绿灯\n放行内容\n\n其他系统提示' },
        { role: 'user', content: '当前输入' },
      ],
    };

    await handleChatCompletionReady_ACU(data);

    expect(mockGetAgentControlledWorldbookEntriesForFinalPrompt).toHaveBeenCalledWith({});
    expect(data.messages).toEqual([
      { role: 'system', content: '系统提示\n\n# 放行绿灯\n放行内容\n\n其他系统提示' },
      { role: 'user', content: '当前输入' },
    ]);
    expect(mockLogDebug).not.toHaveBeenCalledWith('[提示词模板] 已过滤酒馆原生正文世界书绿灯片段，数量:', expect.any(Number));
  });

  it('正文蓝灯反向过滤只删除未被 Agent 放行的受控原生 skill 条目', async () => {
    mockPendingFinalGenerationGreenlightsRef.value = [{ bookName: '世界书', uid: 'allowed' }];
    mockGetAgentControlledWorldbookEntriesForFinalPrompt.mockResolvedValue([
      { bookName: '世界书', uid: 'allowed', comment: '放行绿灯', content: '放行内容' },
      { bookName: '世界书', uid: 'blocked', comment: '未放行绿灯', content: '未放行但被原生触发的内容' },
    ]);

    const data = {
      messages: [
        { role: 'system', content: '系统提示\n\n# 未放行绿灯\n未放行但被原生触发的内容\n\n# 放行绿灯\n放行内容\n\n其他系统提示' },
        { role: 'user', content: '当前输入' },
      ],
    };

    await handleChatCompletionReady_ACU(data);

    expect(data.messages).toEqual([
      { role: 'system', content: '系统提示\n\n# 放行绿灯\n放行内容\n\n其他系统提示' },
      { role: 'user', content: '当前输入' },
    ]);
    expect(mockLogDebug).toHaveBeenCalledWith('[提示词模板] 已过滤酒馆原生正文世界书绿灯片段，数量:', 1);
  });

  it('冷启动初判未接管时会先水合快照再复判，复判接管活跃则执行过滤', async () => {
    mockEnsureHydrated.mockClear();
    // 初判（内存快照为空）返回 false，水合后复判返回 true。
    mockIsWorldbookTakeoverActive.mockReturnValueOnce(false).mockReturnValue(true);
    mockPendingFinalGenerationGreenlightsRef.value = [];
    mockGetAgentControlledWorldbookEntriesForFinalPrompt.mockResolvedValue([
      { bookName: '世界书', uid: 'blocked-cold-start', comment: '冷启动条目', content: '冷启动时必须过滤的原生内容' },
    ]);

    const data = {
      messages: [
        { role: 'system', content: '系统提示\n\n# 冷启动条目\n冷启动时必须过滤的原生内容\n\n其他系统提示' },
        { role: 'user', content: '当前输入' },
      ],
    };

    await handleChatCompletionReady_ACU(data);

    expect(mockEnsureHydrated).toHaveBeenCalledTimes(1);
    expect(data.messages).toEqual([
      { role: 'system', content: '系统提示\n\n其他系统提示' },
      { role: 'user', content: '当前输入' },
    ]);
  });

  it('Agent 接管启用但本轮正文蓝灯为空时会过滤全部受控原生 skill 条目', async () => {
    mockIsWorldbookTakeoverActive.mockReturnValue(true);
    mockPendingFinalGenerationGreenlightsRef.value = [];
    mockGetAgentControlledWorldbookEntriesForFinalPrompt.mockResolvedValue([
      { bookName: '世界书', uid: 'blocked-empty-allowlist', comment: '空放行绿灯', content: '空放行时也必须过滤的原生内容' },
    ]);

    const data = {
      messages: [
        { role: 'system', content: '系统提示\n\n# 空放行绿灯\n空放行时也必须过滤的原生内容\n\n其他系统提示' },
        { role: 'user', content: '当前输入' },
      ],
    };

    await handleChatCompletionReady_ACU(data);

    expect(mockGetAgentControlledWorldbookEntriesForFinalPrompt).toHaveBeenCalledWith({});
    expect(data.messages).toEqual([
      { role: 'system', content: '系统提示\n\n其他系统提示' },
      { role: 'user', content: '当前输入' },
    ]);
    expect(mockLogDebug).toHaveBeenCalledWith('[提示词模板] 已过滤酒馆原生正文世界书绿灯片段，数量:', 1);
  });

  it('正文蓝灯过滤不会删除普通用户消息中的相同文本', async () => {
    mockPendingFinalGenerationGreenlightsRef.value = [{ bookName: '世界书', uid: 'allowed' }];
    mockGetAgentControlledWorldbookEntriesForFinalPrompt.mockResolvedValue([
      { bookName: '世界书', uid: 'blocked', comment: '用户提到的绿灯', content: '用户正文里的相同句子' },
    ]);

    const data = {
      messages: [
        { role: 'system', content: '系统提示' },
        { role: 'user', content: '用户正文里的相同句子' },
      ],
    };

    await handleChatCompletionReady_ACU(data);

    expect(data.messages).toEqual([
      { role: 'system', content: '系统提示' },
      { role: 'user', content: '用户正文里的相同句子' },
    ]);
  });

  it('正文蓝灯过滤不会删除普通 system 消息中的裸相同文本', async () => {
    mockPendingFinalGenerationGreenlightsRef.value = [{ bookName: '世界书', uid: 'allowed' }];
    mockGetAgentControlledWorldbookEntriesForFinalPrompt.mockResolvedValue([
      { bookName: '世界书', uid: 'blocked', comment: '普通系统提示同文', content: '这段系统提示恰好与世界书相同' },
    ]);

    const data = {
      messages: [
        { role: 'system', content: '系统前缀\n\n这段系统提示恰好与世界书相同\n\n系统后缀' },
        { role: 'user', content: '当前输入' },
      ],
    };

    await handleChatCompletionReady_ACU(data);

    expect(data.messages).toEqual([
      { role: 'system', content: '系统前缀\n\n这段系统提示恰好与世界书相同\n\n系统后缀' },
      { role: 'user', content: '当前输入' },
    ]);
    expect(mockLogDebug).not.toHaveBeenCalledWith('[提示词模板] 已过滤酒馆原生正文世界书绿灯片段，数量:', expect.any(Number));
  });

  it('正文蓝灯过滤会删除 worldInfo 标识消息中的裸相同文本', async () => {
    mockPendingFinalGenerationGreenlightsRef.value = [{ bookName: '世界书', uid: 'allowed' }];
    mockGetAgentControlledWorldbookEntriesForFinalPrompt.mockResolvedValue([
      { bookName: '世界书', uid: 'blocked', comment: '原生裸内容', content: '原生 worldInfo 只保留正文内容' },
    ]);

    const data = {
      messages: [
        { role: 'system', identifier: 'worldInfoBefore', content: '原生 worldInfo 只保留正文内容' },
        { role: 'user', content: '当前输入' },
      ],
    };

    await handleChatCompletionReady_ACU(data);

    expect(data.messages).toEqual([
      { role: 'system', identifier: 'worldInfoBefore', content: '' },
      { role: 'user', content: '当前输入' },
    ]);
    expect(mockLogDebug).toHaveBeenCalledWith('[提示词模板] 已过滤酒馆原生正文世界书绿灯片段，数量:', 1);
  });

  it('正文蓝灯过滤不会重复注入已经存在的插件 Agent 消息', async () => {
    mockPendingFinalGenerationGreenlightsRef.value = [{ bookName: '世界书', uid: 'injected-safe' }];
    mockGetAgentControlledWorldbookEntriesForFinalPrompt.mockResolvedValue([
      { bookName: '世界书', uid: 'injected-safe', comment: '已注入', content: '已注入内容' },
    ]);

    const data = {
      messages: [
        { role: 'system', content: '[ACU Agent Greenlight: 已注入]\n已注入内容', injected: true },
        { role: 'user', content: '当前输入' },
      ],
    };

    await handleChatCompletionReady_ACU(data);

    expect(data.messages).toEqual([
      { role: 'system', content: '[ACU Agent Greenlight: 已注入]\n已注入内容', injected: true },
      { role: 'user', content: '当前输入' },
    ]);
  });


  it('处理管线按正确顺序执行', async () => {
    const callOrder: string[] = [];
    mockParseRandomTags.mockImplementation((s: string) => { callOrder.push('parseRandom'); return s; });
    mockReplaceRandomVariables.mockImplementation((s: string) => { callOrder.push('replaceRandom'); return s; });
    mockParseCalcTags.mockImplementation((s: string) => { callOrder.push('parseCalc'); return s; });
    mockParseMaxTags.mockImplementation((s: string) => { callOrder.push('parseMax'); return s; });
    mockParseMinTags.mockImplementation((s: string) => { callOrder.push('parseMin'); return s; });
    mockReplaceCalcVariables.mockImplementation((s: string) => { callOrder.push('replaceCalc'); return s; });
    mockReplaceMaxVariables.mockImplementation((s: string) => { callOrder.push('replaceMax'); return s; });
    mockReplaceMinVariables.mockImplementation((s: string) => { callOrder.push('replaceMin'); return s; });
    // 生产 processPromptTemplateContent_ACU 在 replaceMin 之后、parseIf 之前调
    // replaceDbSqlVariables（SQLite 模式的 {[db]/[sql]} 值替换）；顺序用例必须覆盖它，
    // 移除或调换这一步时，顺序断言必须失败。
    mockReplaceDbSqlVariables.mockImplementation((s: string) => { callOrder.push('replaceDbSql'); return s; });
    mockParseIfBlockRecursive.mockImplementation((s: string) => { callOrder.push('parseIf'); return s; });

    const data = { messages: [{ content: '测试内容' }] };
    await handleChatCompletionReady_ACU(data);

    expect(callOrder).toEqual([
      'parseRandom', 'replaceRandom',
      'parseCalc', 'parseMax', 'parseMin',
      'replaceCalc', 'replaceMax', 'replaceMin',
      'replaceDbSql',
      'parseIf',
    ]);
  });
});
