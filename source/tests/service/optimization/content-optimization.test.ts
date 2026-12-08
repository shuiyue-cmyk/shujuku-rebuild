/**
 * tests/service/optimization/content-optimization.test.ts
 * 正文优化服务 单元测试
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const {
  mockSettings,
  mockSaveCache,
  mockLoadCache,
  mockFindProcessed,
  mockRecordProcessed,
  mockFilterExclusions,
  mockChatKey,
} = vi.hoisted(() => ({
  mockSettings: {
    contentOptimizationSettings: { maxOptimizations: 10, loopCount: 1, retryCount: 3 },
    plotSettings: {},
  } as any,
  mockSaveCache: vi.fn(),
  mockLoadCache: vi.fn(() => null),
  // 自动替换「已处理集合」存储适配器桩
  mockFindProcessed: vi.fn(() => null),
  mockRecordProcessed: vi.fn(() => null),
  // 写回保护桩：默认全部保留（等价于未配置排除规则）
  mockFilterExclusions: vi.fn((content: string, optimizations: any[]) => ({
    kept: optimizations,
    dropped: [],
    ranges: [],
  })),
  // 聊天作用域可拨：正文优化基准按 chatKey 隔离，用例里靠它模拟「切聊天」。
  mockChatKey: { value: 'test-chat' },
}));

vi.mock('../../../src/shared/defaults-json.js', () => ({
  DEFAULT_CONTENT_OPTIMIZATION_PROMPT_GROUP_ACU: [],
}));

vi.mock('../../../src/service/runtime/state-manager', () => ({
  settings_ACU: mockSettings,
  currentJsonTableData_ACU: null,
  get currentChatFileIdentifier_ACU() { return mockChatKey.value; },
}));

vi.mock('../../../src/data/gateways/chat-gateway', () => ({
  getChatArray_ACU: vi.fn(() => []),
}));

vi.mock('../../../src/data/gateways/host-state-gateway', () => ({
  getPersonaDescription_ACU: vi.fn(() => ''),
  getCharDescription_ACU: vi.fn(() => ''),
}));

vi.mock('../../../src/service/ai/api-call', () => ({
  callAIWithPreset_ACU: vi.fn(),
}));

vi.mock('../../../src/shared/text-optimization', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/shared/text-optimization')>();
  const mockApplyOptimizations = vi.fn((content: string) => content);
  return {
    stripMvuUpdateBlocks_ACU: actual.stripMvuUpdateBlocks_ACU,
    applyOptimizations_ACU: mockApplyOptimizations,
    applyOptimizationsWithStats_ACU: vi.fn((content: string) => {
      const nextContent = mockApplyOptimizations(content);
      return {
        content: nextContent,
        appliedCount: nextContent === content ? 0 : 1,
        failedCount: nextContent === content ? 1 : 0,
        failedItems: [],
        effectiveCount: 1,
      };
    }),
    filterOptimizationsByExcludeRules_ACU: mockFilterExclusions,
  };
});

vi.mock('../../../src/shared/utils', () => ({
  logDebug_ACU: vi.fn(),
  logError_ACU: vi.fn(),
  logWarn_ACU: vi.fn(),
}));

vi.mock('../../../src/data/storage/optimization-cache-storage', () => ({
  saveOptimizationBaseToCache_ACU: mockSaveCache,
  loadOptimizationBaseFromCache_ACU: mockLoadCache,
  findAutoOptimizationProcessedEntry_ACU: mockFindProcessed,
  recordAutoOptimizationProcessed_ACU: mockRecordProcessed,
}));

vi.mock('../../../src/service/runtime/helpers-remaining', () => ({
  formatOutlineTableForPlot_ACU: vi.fn(() => ''),
  formatSummaryIndexForPlot_ACU: vi.fn(() => ({ success: false })),
  getLatestAIMessageContent_ACU: vi.fn(() => ''),
  getLatestUserMessageContent_ACU: vi.fn(() => ''),
  composeSeedMatchContent_ACU: (userContent: string, aiContent: string) => [userContent, aiContent].filter(Boolean).join('\n'),
  getPlotFromHistory_ACU: vi.fn(() => ''),
  getWorldbookContentForPlot_ACU: vi.fn(async () => ''),
  parseCalcTags_ACU: vi.fn((s: string) => s),
  parseIfBlockRecursive_ACU: vi.fn((s: string) => s),
  parseMaxTags_ACU: vi.fn((s: string) => s),
  parseMinTags_ACU: vi.fn((s: string) => s),
  parseRandomTags_ACU: vi.fn((s: string) => s),
  replaceCalcVariables_ACU: vi.fn((s: string) => s),
  replaceMaxVariables_ACU: vi.fn((s: string) => s),
  replaceMinVariables_ACU: vi.fn((s: string) => s),
  replaceRandomVariables_ACU: vi.fn((s: string) => s),
}));

vi.mock('../../../src/shared/defaults', () => ({
  buildDefaultContentOptimizationPromptGroup_ACU: vi.fn(() => []),
  defaultVectorMemoryConfig_ACU: {
    enabled: false,
    threshold: 50,
    archiveTriggerCount: 9,
    archiveBatchSize: 3,
    archiveMaxConcurrency: 3,
    summaryIndexArchiveMaxConcurrency: 30,
    summaryIndexArchiveEmbeddingConcurrency: 3,
    topK: 200,
    minScore: 0.45,
    embeddingEndpoint: '',
    embeddingApiKey: '',
    embeddingModel: '',
    rerankEndpoint: '',
    rerankApiKey: '',
    rerankModel: '',
  },
}));

vi.mock('../../../src/service/runtime/template-vars/sql-query-var', () => ({
  replaceDbSqlVariables: vi.fn((s: string) => s),
}));

import { sha256HexSync_ACU } from '../../../src/shared/sha256-sync';
import { registerUiSurface_ACU, resetUiSurfaceRegistryForTests_ACU } from '../../../src/shared/ui-surface-registry';
import {
  setLastOptimizationBase_ACU,
  getLastOptimizationBase_ACU,
  computeAutoOptimizationContentHash_ACU,
  shouldSkipDuplicateAutoContentOptimization_ACU,
  recordAutoContentOptimizationProcessed_ACU,
  cancelContentOptimization_ACU,
  ensureOptimizationNotCancelled_ACU,
  _set_contentOptimizationAbortRequested_ACU,
  _set_optimizationProgressToast_ACU,
  optimizationProgressToast_ACU,
} from '../../../src/service/optimization/content-optimization';

beforeEach(() => {
  vi.clearAllMocks();
  _set_contentOptimizationAbortRequested_ACU(false);
  mockLoadCache.mockReturnValue(null);
});

// ═══ getLastOptimizationBase_ACU ═══
describe('getLastOptimizationBase_ACU', () => {

  it('无内存缓存时从持久化缓存加载', () => {
    mockLoadCache.mockReturnValue({ messageIndex: 2, baseContent: '持久化内容' });
    // 先清除内存缓存
    setLastOptimizationBase_ACU({ baseContent: '' });
    const result = getLastOptimizationBase_ACU();
    expect(result).not.toBeNull();
    expect(result!.baseContent).toBe('持久化内容');
  });

  it('写入时盖上当前聊天章', () => {
    mockChatKey.value = 'chat-a';
    const result = setLastOptimizationBase_ACU({ messageIndex: 2, messageId: 'm2', baseContent: '甲楼原文' });
    expect(result.chatKey).toBe('chat-a');
    mockChatKey.value = 'test-chat';
  });

  it('切聊天后外来基准作废：内存镜像与持久层都不命中', () => {
    mockChatKey.value = 'chat-a';
    setLastOptimizationBase_ACU({ messageIndex: 2, messageId: 'm2', baseContent: '甲楼原文' });
    mockChatKey.value = 'chat-b';
    mockLoadCache.mockReturnValue(null);
    expect(getLastOptimizationBase_ACU()).toBeNull();

    // 持久层里带着上一个聊天章的条目同样不得回放给当前聊天。
    mockLoadCache.mockReturnValue({ messageIndex: 2, messageId: 'm2', baseContent: '甲楼原文', chatKey: 'chat-a' });
    expect(getLastOptimizationBase_ACU()).toBeNull();

    mockChatKey.value = 'test-chat';
    mockLoadCache.mockReturnValue(null);
  });

  it('旧版本未盖章的缓存保持可用（不炸既有「重新优化」）', () => {
    setLastOptimizationBase_ACU({ baseContent: '' });
    mockLoadCache.mockReturnValue({ messageIndex: 1, baseContent: '遗留原文' });
    expect(getLastOptimizationBase_ACU()?.baseContent).toBe('遗留原文');
    mockLoadCache.mockReturnValue(null);
  });
});

// ═══ cancelContentOptimization_ACU ═══
describe('cancelContentOptimization_ACU', () => {
  it('取消优化', () => {
    const result = cancelContentOptimization_ACU();
    expect(result.cancelled).toBe(true);
    expect(result.reason).toContain('终止');
  });

  it('自定义取消原因', () => {
    const result = cancelContentOptimization_ACU('自定义原因');
    expect(result.reason).toBe('自定义原因');
  });
});

// ═══ ensureOptimizationNotCancelled_ACU ═══
describe('ensureOptimizationNotCancelled_ACU', () => {
  it('未取消时不抛错', () => {
    _set_contentOptimizationAbortRequested_ACU(false);
    expect(() => ensureOptimizationNotCancelled_ACU()).not.toThrow();
  });

  it('已取消时抛错', () => {
    cancelContentOptimization_ACU();
    expect(() => ensureOptimizationNotCancelled_ACU()).toThrow('终止');
  });
});

// ═══ _set_contentOptimizationAbortRequested_ACU ═══
describe('_set_contentOptimizationAbortRequested_ACU', () => {
  it('设置为 true 后 ensureOptimizationNotCancelled 抛错', () => {
    _set_contentOptimizationAbortRequested_ACU(true);
    expect(() => ensureOptimizationNotCancelled_ACU()).toThrow();
  });
  it('设置为 false 后 ensureOptimizationNotCancelled 不抛错', () => {
    _set_contentOptimizationAbortRequested_ACU(false);
    expect(() => ensureOptimizationNotCancelled_ACU()).not.toThrow();
  });
});

// ═══ _set_optimizationProgressToast_ACU ═══
describe('_set_optimizationProgressToast_ACU', () => {
  it('设置 toast 值后变量更新为该值', () => {
    const toast = { message: '优化中...' };
    _set_optimizationProgressToast_ACU(toast);
    expect(optimizationProgressToast_ACU).toBe(toast);
    expect(optimizationProgressToast_ACU.message).toBe('优化中...');
  });
});

// ═══ performContentOptimization_ACU ═══
describe('performContentOptimization_ACU', () => {

  it('所有建议都未匹配时返回 no-op 失败，不生成可写回正文', async () => {
    const { callAIWithPreset_ACU } = await import('../../../src/service/ai/api-call');
    const { applyOptimizationsWithStats_ACU } = await import('../../../src/shared/text-optimization');
    vi.mocked(callAIWithPreset_ACU).mockResolvedValue(JSON.stringify({
      optimizations: [{ type: 'replace', original: '不存在的文本', optimized: '新文本', plan: '改写' }],
      summary: '无匹配',
    }));
    vi.mocked(applyOptimizationsWithStats_ACU).mockReturnValueOnce({
      content: '原始内容',
      appliedCount: 0,
      failedCount: 1,
      failedItems: [],
      effectiveCount: 1,
    });

    const { performContentOptimization_ACU } = await import('../../../src/service/optimization/content-optimization');
    const result = await performContentOptimization_ACU('原始内容', { currentLoop: 1 });
    expect(result).toMatchObject({ success: false, noOp: true });
    expect(result).not.toHaveProperty('optimizedContent');
  });

  it('最大替换项数同步进提示词数量行（默认 1-10 按配置改写）', async () => {
    const { callAIWithPreset_ACU } = await import('../../../src/service/ai/api-call');
    const { applyOptimizations_ACU } = await import('../../../src/shared/text-optimization');
    vi.mocked(callAIWithPreset_ACU).mockResolvedValue(JSON.stringify({
      optimizations: [{ type: 'replace', original: '旧文本', optimized: '新文本', plan: '优化计划' }],
      summary: '优化总结',
    }));
    vi.mocked(applyOptimizations_ACU).mockReturnValue('优化后的内容');
    mockSettings.contentOptimizationSettings = {
      maxOptimizations: 20, loopCount: 1, retryCount: 1,
      promptGroup: [{ role: 'user', content: '优化项数量：1-10个\n$CONTENT' }],
    };

    const { performContentOptimization_ACU } = await import('../../../src/service/optimization/content-optimization');
    const result = await performContentOptimization_ACU('原始内容', { currentLoop: 1 });
    expect(result.success).toBe(true);
    expect(result.optimizedContent).toBe('优化后的内容');
    const sent = vi.mocked(callAIWithPreset_ACU).mock.calls[0][0] as any[];
    const text = sent.map(m => String(m.content)).join('\n');
    expect(text).toContain('优化项数量：1-20个');
    expect(text).not.toContain('优化项数量：1-10个');
  });

  it('R8-05：正文里的 $5/$C/$1/$& 与模板标签原样送出，只有可信模板里的占位符和标签被处理', async () => {
    const { callAIWithPreset_ACU } = await import('../../../src/service/ai/api-call');
    const helpers = await import('../../../src/service/runtime/helpers-remaining');
    vi.mocked(helpers.getWorldbookContentForPlot_ACU).mockResolvedValueOnce('WORLDBOOK-DUMP');
    vi.mocked(helpers.parseIfBlockRecursive_ACU).mockImplementation((s: string) => s.replace(/<if>[\s\S]*?<\/if>/g, ''));
    vi.mocked(callAIWithPreset_ACU).mockResolvedValue(JSON.stringify({ optimizations: [], summary: '无' }));
    mockSettings.contentOptimizationSettings = {
      maxOptimizations: 10, loopCount: 1, retryCount: 1,
      promptGroup: [{ role: 'user', content: '世界书：$1<if>模板条件</if>\n正文：$CONTENT' }],
    };
    const userText = "他花了$5买了酒，是个$C级冒险者，单价$1。$& $' <if>正文条件</if>";

    const { performContentOptimization_ACU } = await import('../../../src/service/optimization/content-optimization');
    await performContentOptimization_ACU(userText, { currentLoop: 1 });
    const sent = String((vi.mocked(callAIWithPreset_ACU).mock.calls[0][0] as any[])[0].content);
    expect(sent).toBe(`世界书：WORLDBOOK-DUMP\n正文：${userText}`);
    vi.mocked(helpers.parseIfBlockRecursive_ACU).mockImplementation((s: string) => s);
  });

  it('R8-11：取消后不再发出排队中的重试，在途请求收到 abort 信号', async () => {
    const { callAIWithPreset_ACU } = await import('../../../src/service/ai/api-call');
    mockSettings.contentOptimizationSettings = { maxOptimizations: 10, loopCount: 1, retryCount: 3, promptGroup: [{ role: 'user', content: '$CONTENT' }] };
    const mod = await import('../../../src/service/optimization/content-optimization');
    let seenSignal: AbortSignal | undefined;
    vi.mocked(callAIWithPreset_ACU).mockImplementation(async (_m: any, _p: any, _t: any, signal: any) => {
      seenSignal = signal;
      mod.cancelContentOptimization_ACU('测试取消');
      throw new Error('网络错误');
    });

    await expect(mod.performContentOptimization_ACU('原始内容', { currentLoop: 1 })).rejects.toThrow('用户终止正文优化');
    expect(callAIWithPreset_ACU).toHaveBeenCalledTimes(1);
    expect(seenSignal?.aborted).toBe(true);
  });

  it('重试退避等待期间取消会立即终止，无需等满退避时间', async () => {
    vi.useFakeTimers();
    try {
      const { callAIWithPreset_ACU } = await import('../../../src/service/ai/api-call');
      mockSettings.contentOptimizationSettings = { maxOptimizations: 10, loopCount: 1, retryCount: 3, promptGroup: [{ role: 'user', content: '$CONTENT' }] };
      const mod = await import('../../../src/service/optimization/content-optimization');
      vi.mocked(callAIWithPreset_ACU).mockRejectedValue(new Error('网络错误'));

      const run = mod.performContentOptimization_ACU('原始内容', { currentLoop: 1 });
      const settled = run.then(() => 'resolved', (error: Error) => error.message);
      await vi.advanceTimersByTimeAsync(0);
      expect(callAIWithPreset_ACU).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(1);

      mod.cancelContentOptimization_ACU('测试取消');
      await vi.advanceTimersByTimeAsync(0);
      await expect(settled).resolves.toBe('用户终止正文优化');
      expect(callAIWithPreset_ACU).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('R8-11：之前的取消不影响之后新发起的优化', async () => {
    const { callAIWithPreset_ACU } = await import('../../../src/service/ai/api-call');
    mockSettings.contentOptimizationSettings = { maxOptimizations: 10, loopCount: 1, retryCount: 1, promptGroup: [{ role: 'user', content: '$CONTENT' }] };
    const mod = await import('../../../src/service/optimization/content-optimization');
    mod.cancelContentOptimization_ACU('旧取消');
    vi.mocked(callAIWithPreset_ACU).mockResolvedValue('');
    const result = await mod.performContentOptimization_ACU('原始内容', { currentLoop: 1 });
    expect(result.success).toBe(false);
    expect(callAIWithPreset_ACU).toHaveBeenCalledTimes(1);
  });

  it('API 返回空响应时所有重试失败', async () => {
    const { callAIWithPreset_ACU } = await import('../../../src/service/ai/api-call');
    vi.mocked(callAIWithPreset_ACU).mockResolvedValue('');

    mockSettings.contentOptimizationSettings = { maxOptimizations: 10, loopCount: 1, retryCount: 1 };
    const { performContentOptimization_ACU } = await import('../../../src/service/optimization/content-optimization');
    const result = await performContentOptimization_ACU('内容', {});
    expect(result.success).toBe(false);
    expect(result.retryExhausted).toBe(true);
  });

  it('API 抛错时重试后失败', async () => {
    const { callAIWithPreset_ACU } = await import('../../../src/service/ai/api-call');
    vi.mocked(callAIWithPreset_ACU).mockRejectedValue(new Error('网络错误'));

    mockSettings.contentOptimizationSettings = { maxOptimizations: 10, loopCount: 1, retryCount: 1 };
    const { performContentOptimization_ACU } = await import('../../../src/service/optimization/content-optimization');
    const result = await performContentOptimization_ACU('内容', {});
    expect(result.success).toBe(false);
  });

  it('seed 匹配内容组合用户+AI 输入（composeSeedMatchContent：AI-only 会漏用户触发的 seed 条件）', async () => {
    const helpers = await import('../../../src/service/runtime/helpers-remaining');
    const { callAIWithPreset_ACU } = await import('../../../src/service/ai/api-call');
    const { applyOptimizations_ACU } = await import('../../../src/shared/text-optimization');
    vi.mocked(callAIWithPreset_ACU).mockResolvedValue(JSON.stringify({
      optimizations: [{ type: 'replace', original: '旧文本', optimized: '新文本', plan: '优化计划' }],
      summary: '优化总结',
    }));
    vi.mocked(applyOptimizations_ACU).mockReturnValue('优化后的内容');
    vi.mocked(helpers.getLatestUserMessageContent_ACU).mockReturnValue('玩家：发动突袭');
    vi.mocked(helpers.getLatestAIMessageContent_ACU).mockReturnValue('AI：战况推进');
    // 提示词必须非空，否则 messages.forEach 不执行，条件模板分支根本走不到。
    mockSettings.contentOptimizationSettings = {
      maxOptimizations: 10, loopCount: 1, retryCount: 1,
      promptGroup: [{ role: 'user', content: '<seed:突袭>请优化正文</seed>' }],
    };

    const { performContentOptimization_ACU } = await import('../../../src/service/optimization/content-optimization');
    const result = await performContentOptimization_ACU('原始内容', { currentLoop: 1 });
    expect(result.success).toBe(true);

    // context.seedContent 必须含用户楼内容（mock compose=user\nAI join）；
    // 调用点回退成 AI-only（content-optimization.ts 的 composeSeedMatchContent_ACU 少传实参）即红。
    const call = vi.mocked(helpers.parseIfBlockRecursive_ACU).mock.calls
      .find(c => c.some(a => a && typeof a === 'object' && 'seedContent' in (a as any)));
    expect(call).toBeTruthy();
    const ctx = call!.find(a => a && typeof a === 'object' && 'seedContent' in (a as any)) as any;
    expect(ctx.seedContent).toContain('玩家：发动突袭');
    expect(ctx.seedContent).toContain('AI：战况推进');
  });
});

// ═══ [W2] 标签排除规则 · 写回保护接线（performContentOptimization_ACU）═══
describe('标签排除规则写回保护接线（performContentOptimization_ACU）', () => {
  const COMMENT_RULES = [{ start: '<!--', end: '-->' }];

  beforeEach(() => {
    // 上游用例用 mockReturnValue 覆盖过实现，这里显式恢复默认「全部保留」实现
    mockFilterExclusions.mockImplementation((content: string, optimizations: any[]) => ({
      kept: optimizations,
      dropped: [],
      ranges: [],
    }));
  });

  it('命中排除段的建议被丢弃：不进入 result.optimizations、不参与写回、不占「共 N 处改进」', async () => {
    const { callAIWithPreset_ACU } = await import('../../../src/service/ai/api-call');
    const { applyOptimizationsWithStats_ACU } = await import('../../../src/shared/text-optimization');
    const content = '夜色漫过屋檐。<!-- 作者注：伏笔保持原样 -->';
    const kept = [{ type: 'replace', original: '夜色漫过屋檐', optimized: '夜色漫过瓦檐', plan: '改写' }];
    const dropped = [{ index: 2, original: '伏笔保持原样', reason: '命中排除段 9-26', range: { start: 9, end: 26 } }];

    mockSettings.contentOptimizationSettings = {
      maxOptimizations: 10, loopCount: 1, retryCount: 1,
      excludeRules: COMMENT_RULES, excludeTags: '',
    };
    mockFilterExclusions.mockReturnValue({ kept, dropped, ranges: [{ start: 9, end: 26 }] });
    vi.mocked(callAIWithPreset_ACU).mockResolvedValue(JSON.stringify({
      optimizations: [
        { type: 'replace', original: '夜色漫过屋檐', optimized: '夜色漫过瓦檐', plan: '改写' },
        { type: 'replace', original: '伏笔保持原样', optimized: '伏笔被改写', plan: '不该动' },
      ],
      summary: '两条建议',
    }));

    const { performContentOptimization_ACU } = await import('../../../src/service/optimization/content-optimization');
    const result = await performContentOptimization_ACU(content, { currentLoop: 1 });

    expect(result.success).toBe(true);
    // 计数口径：调用方按 result.optimizations.length 统计「共 N 处改进」→ 丢弃项不占数
    expect(result.optimizations).toHaveLength(1);
    expect(result.optimizations[0].original).toBe('夜色漫过屋檐');
    // 排除规则确实透传到了写回保护
    expect(mockFilterExclusions).toHaveBeenCalledWith(
      content,
      expect.any(Array),
      { excludeRules: COMMENT_RULES, excludeTags: '' },
    );
    // 写回只喂保留下来的建议，并带上排除规则（标明已预过滤）：前面的建议改过正文后仍要按当前正文复核排除段
    expect(vi.mocked(applyOptimizationsWithStats_ACU).mock.calls.some(call => call[1] === kept
      && (call[2] as any)?.excludeRules === COMMENT_RULES && (call[2] as any)?.alreadyFiltered === true)).toBe(true);
  });

  it('送给替换模型的 $CONTENT 不含 MVU 变量块（省字数、免得模型去改变量）', async () => {
    const { callAIWithPreset_ACU } = await import('../../../src/service/ai/api-call');
    const defaults = await import('../../../src/shared/defaults-json.js');
    (defaults as any).DEFAULT_CONTENT_OPTIMIZATION_PROMPT_GROUP_ACU.splice(0, Infinity, { role: 'user', content: '正文：$CONTENT' });
    mockSettings.contentOptimizationSettings = { maxOptimizations: 10, loopCount: 1, retryCount: 1 };
    vi.mocked(callAIWithPreset_ACU).mockClear();
    vi.mocked(callAIWithPreset_ACU).mockResolvedValue(JSON.stringify({ optimizations: [], summary: '无' }));

    const { performContentOptimization_ACU } = await import('../../../src/service/optimization/content-optimization');
    await performContentOptimization_ACU('她推开门。<UpdateVariable>_.set("a", 1, 2);</UpdateVariable>', { currentLoop: 1 });

    const sent = JSON.stringify(vi.mocked(callAIWithPreset_ACU).mock.calls[0][0]);
    expect(sent).toContain('她推开门。');
    expect(sent).not.toContain('UpdateVariable');
    (defaults as any).DEFAULT_CONTENT_OPTIMIZATION_PROMPT_GROUP_ACU.splice(0, Infinity);
  });

  it('未配置排除规则时行为不变：全部建议原样透传（回归锁）', async () => {
    const { callAIWithPreset_ACU } = await import('../../../src/service/ai/api-call');
    const content = '普通正文，没有任何注释段。';
    const parsed = [{ type: 'replace', original: '普通正文', optimized: '更好的正文', plan: '改写' }];

    mockSettings.contentOptimizationSettings = { maxOptimizations: 10, loopCount: 1, retryCount: 1 };
    vi.mocked(callAIWithPreset_ACU).mockResolvedValue(JSON.stringify({
      optimizations: parsed, summary: '一条建议',
    }));

    const { performContentOptimization_ACU } = await import('../../../src/service/optimization/content-optimization');
    const result = await performContentOptimization_ACU(content, { currentLoop: 1 });

    expect(result.success).toBe(true);
    expect(result.optimizations).toHaveLength(1);
    expect(result.optimizations).toEqual(parsed);
    expect(mockFilterExclusions).toHaveBeenCalledWith(
      content, expect.any(Array), { excludeRules: undefined, excludeTags: undefined },
    );
  });
});

// ═══ [W1] 自动正文替换 · 已处理集合判重（service 层入口）═══
describe('自动替换判重 service 入口', () => {
  beforeEach(() => {
    mockFindProcessed.mockReturnValue(null);
  });

  it('messageId 缺失 → 直接放行，不查记录', () => {
    expect(shouldSkipDuplicateAutoContentOptimization_ACU(null, '正文')).toBe(false);
    expect(shouldSkipDuplicateAutoContentOptimization_ACU(undefined, '正文')).toBe(false);
    expect(mockFindProcessed).not.toHaveBeenCalled();
  });

  it('内容为空 → 放行（宁多跑一次，绝不误拦）', () => {
    expect(shouldSkipDuplicateAutoContentOptimization_ACU(11, '')).toBe(false);
    expect(shouldSkipDuplicateAutoContentOptimization_ACU(11, null as any)).toBe(false);
    expect(mockFindProcessed).not.toHaveBeenCalled();
  });

  it('无该楼记录 → 放行', () => {
    mockFindProcessed.mockReturnValue(null);
    expect(shouldSkipDuplicateAutoContentOptimization_ACU(11, '优化后的正文')).toBe(false);
    expect(mockFindProcessed).toHaveBeenCalledWith(11, 'test-chat');
  });

  it('有记录且内容指纹一致 → 跳过（内容未变）', () => {
    mockFindProcessed.mockReturnValue({
      messageIndex: 3, messageId: '11',
      contentHash: computeAutoOptimizationContentHash_ACU('优化后的正文'),
      chatKey: 'test-chat', updatedAt: 1,
    });
    expect(shouldSkipDuplicateAutoContentOptimization_ACU(11, '优化后的正文')).toBe(true);
  });

  it('指纹不含 MVU 变量块：判定/替换后 MVU 才追加变量块，重复事件仍判重命中；续写等正文变化照常放行', () => {
    mockFindProcessed.mockReturnValue({
      messageIndex: 3, messageId: '11',
      contentHash: computeAutoOptimizationContentHash_ACU('她推开门。'),
      chatKey: 'test-chat', updatedAt: 1,
    });
    expect(shouldSkipDuplicateAutoContentOptimization_ACU(11, '她推开门。\n\n<UpdateVariable>_.set("a", 1, 2);</UpdateVariable>')).toBe(true);
    expect(shouldSkipDuplicateAutoContentOptimization_ACU(11, '她推开门。她又回头看了一眼。')).toBe(false);
  });

  it('有记录但内容已变化 → 放行（正常执行并随后更新记录）', () => {
    mockFindProcessed.mockReturnValue({
      messageIndex: 3, messageId: '11',
      contentHash: computeAutoOptimizationContentHash_ACU('优化后的正文'),
      chatKey: 'test-chat', updatedAt: 1,
    });
    expect(shouldSkipDuplicateAutoContentOptimization_ACU(11, '优化后的正文！被改过了')).toBe(false);
  });

  it('登记：按写回后内容计算 sha256 指纹并交给存储层（复用仓内 helper）', () => {
    mockRecordProcessed.mockImplementation((payload: any) => payload);
    const recorded = recordAutoContentOptimizationProcessed_ACU({
      messageIndex: 4, messageId: 12, content: '写回后的正文',
    });

    expect(mockRecordProcessed).toHaveBeenCalledTimes(1);
    const payload = mockRecordProcessed.mock.calls[0][0] as any;
    expect(payload.messageId).toBe(12);
    expect(payload.messageIndex).toBe(4);
    expect(payload.contentHash).toBe(sha256HexSync_ACU('写回后的正文'));
    expect(payload.chatKey).toBe('test-chat');
    expect(payload.updatedAt).toBeGreaterThan(0);
    expect(recorded).toMatchObject({ messageId: 12 });
  });

  it('登记：messageId / 内容缺失时不写记录', () => {
    expect(recordAutoContentOptimizationProcessed_ACU({ messageId: null, content: 'x' })).toBeNull();
    expect(recordAutoContentOptimizationProcessed_ACU({ content: 'x' })).toBeNull();
    expect(recordAutoContentOptimizationProcessed_ACU({ messageId: 5, content: '' })).toBeNull();
    expect(recordAutoContentOptimizationProcessed_ACU()).toBeNull();
    expect(mockRecordProcessed).not.toHaveBeenCalled();
  });

  it('指纹与内容一一对应：不同内容不同指纹，相同内容相同指纹', () => {
    expect(computeAutoOptimizationContentHash_ACU('A')).toBe(computeAutoOptimizationContentHash_ACU('A'));
    expect(computeAutoOptimizationContentHash_ACU('A')).not.toBe(computeAutoOptimizationContentHash_ACU('B'));
    expect(computeAutoOptimizationContentHash_ACU(null as any)).toBe(sha256HexSync_ACU(''));
  });
});

describe('performContentOptimization_ACU 上下文上限裁剪', () => {
  it('准备世界书期间取消会立即结束，迟到内容不会进入发送环节', async () => {
    const { callAIWithPreset_ACU } = await import('../../../src/service/ai/api-call');
    const { getWorldbookContentForPlot_ACU } = await import('../../../src/service/runtime/helpers-remaining');
    const { performContentOptimization_ACU } = await import('../../../src/service/optimization/content-optimization');
    let finishRead!: (text: string) => void;
    vi.mocked(getWorldbookContentForPlot_ACU).mockImplementationOnce(() => new Promise(resolve => { finishRead = resolve; }));
    const running = performContentOptimization_ACU('原正文');
    const cancelled = expect(running).rejects.toThrow('用户终止正文优化');
    await Promise.resolve();
    expect(finishRead).toBeTypeOf('function');
    cancelContentOptimization_ACU();
    finishRead('迟到的世界书');
    await cancelled;
    expect(callAIWithPreset_ACU).not.toHaveBeenCalled();
  });

  it('预设配置 contextLimitTokens 且超限时削减 $1 世界书条目并触发弹窗', async () => {
    const { callAIWithPreset_ACU } = await import('../../../src/service/ai/api-call');
    const helpers = await import('../../../src/service/runtime/helpers-remaining');
    const { performContentOptimization_ACU } = await import('../../../src/service/optimization/content-optimization');
    const showToast = vi.fn();
    registerUiSurface_ACU({
      openSettings: async () => true,
      openVisualizer: async () => true,
      refreshVisualizer: async () => {},
      showToast,
    });
    const prevPresets = mockSettings.apiPresets;
    const prevPresetName = mockSettings.contentOptimizationSettings.apiPreset;
    const prevPromptGroup = mockSettings.contentOptimizationSettings.promptGroup;
    try {
      mockSettings.apiPresets = [{
        name: 'opt-limit',
        apiMode: 'custom',
        apiConfig: { url: 'https://opt.test/v1', model: 'm', contextLimitTokens: 80 },
      }];
      mockSettings.contentOptimizationSettings.apiPreset = 'opt-limit';
      mockSettings.contentOptimizationSettings.promptGroup = [
        { role: 'USER', content: '正文：$CONTENT\n世界书：$1' },
      ];
      const entries = [
        { bookName: '附加书', uid: 1, type: 'keyword', comment: '绿灯', content: 'OPT_DROP_'.repeat(30) },
        { bookName: '主书', uid: 2, type: 'constant', comment: '蓝灯', content: 'OPT_KEEP' },
      ];
      vi.mocked(helpers.getWorldbookContentForPlot_ACU).mockImplementationOnce(async (_cfg: any, _msg: any, _extra: any, opts: any) => {
        opts?.onCollected?.({ entries, primaryBookName: '主书', agentGreenlightKeys: [] });
        return `${entries[0].content}\n\n${entries[1].content}`;
      });
      vi.mocked(callAIWithPreset_ACU).mockResolvedValueOnce('{"optimizations":[],"summary":"ok"}');

      await performContentOptimization_ACU('短正文');

      const sentMessages = vi.mocked(callAIWithPreset_ACU).mock.calls[0][0];
      expect(sentMessages[0].content).not.toContain('OPT_DROP_');
      expect(sentMessages[0].content).toContain('OPT_KEEP');
      expect(showToast).toHaveBeenCalledWith(expect.objectContaining({
        kind: 'warning',
        text: expect.stringContaining('【正文优化】上下文触发上限'),
      }));
    } finally {
      mockSettings.apiPresets = prevPresets;
      mockSettings.contentOptimizationSettings.apiPreset = prevPresetName;
      mockSettings.contentOptimizationSettings.promptGroup = prevPromptGroup;
      resetUiSurfaceRegistryForTests_ACU();
    }
  });
});
