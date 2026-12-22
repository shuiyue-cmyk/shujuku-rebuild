import { describe, expect, it } from 'vitest';

import type { PromptSegment } from '../../src/core/types/ai';
import type { ChatMessage } from '../../src/core/types/host';
import { createAbortError } from '../../src/core/utils/abort';
import {
  OptimizationCacheStore,
  type StorageLike,
} from '../../src/data/storage/caches';
import {
  ContentOptimizationService,
  DEFAULT_OPTIMIZATION_PRESET_NAME,
  OPTIMIZATION_TARGET_CHANGED_MESSAGE,
  applyContextTagFilters,
  applyOptimizationsWithStats,
  buildOptimizationPromptMessages,
  filterOptimizationsByExcludeRules,
  findParagraphMatch,
  normalizeBoundaryRules,
  normalizeOptimizationConfig,
  parseOptimizationResponse,
  reconcileMvuBlocksWithFloor,
  resolveOptimizationPromptPreset,
  stripMvuUpdateBlocks,
  type OptimizationAiCompletionOptions,
  type OptimizationAiMessage,
  type OptimizationAiPort,
  type OptimizationChatPort,
  type OptimizationConfigInput,
  type OptimizationDecisionGateOutcome,
  type OptimizationDecisionGatePort,
  type OptimizationMessagePatch,
  type OptimizationProgressEvent,
} from '../../src/services/optimization';

// ─── Test helpers ───────────────────────────────────────────────────────────

function memoryStorage(): StorageLike {
  const map = new Map<string, string>();
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      map.set(key, value);
    },
    removeItem: (key) => {
      map.delete(key);
    },
  };
}

function createCache() {
  const clock = { now: 1_000 };
  const windowHost: Record<string, unknown> = {};
  const storage = memoryStorage();
  const cacheStore = new OptimizationCacheStore({
    window: windowHost,
    storage,
    now: () => clock.now,
  });
  return { cacheStore, windowHost, storage, clock };
}

function createFakeChat(messages: ChatMessage[], chatKey = 'chat-1') {
  let key = chatKey;
  let failNextWrite = false;
  const writes: Array<{ index: number; patch: OptimizationMessagePatch }> = [];
  const port: OptimizationChatPort = {
    getChatKey: () => key,
    getMessages: () => messages,
    saveMessage: async (index, patch) => {
      if (failNextWrite) {
        failNextWrite = false;
        return false;
      }
      const message = messages[index];
      if (!message) return false;
      message.mes = patch.mes;
      message.extra = { ...patch.extra };
      writes.push({ index, patch });
      return true;
    },
  };
  return {
    port,
    messages,
    writes,
    setChatKey: (value: string) => {
      key = value;
    },
    failNextWrite: () => {
      failNextWrite = true;
    },
  };
}

type AiHandler = (messages: OptimizationAiMessage[], options: OptimizationAiCompletionOptions) => Promise<string> | string;

function createFakeAi(handler: AiHandler) {
  const calls: Array<{ messages: OptimizationAiMessage[]; options: OptimizationAiCompletionOptions }> = [];
  const port: OptimizationAiPort = {
    complete: async (messages, options) => {
      calls.push({ messages: messages.map((message) => ({ ...message })), options });
      return await handler(messages, options);
    },
  };
  return { port, calls };
}

function aiMessage(mes: string, messageId: string | number = 'm1', extra: Record<string, unknown> = {}): ChatMessage {
  return {
    mes,
    message_id: messageId as string,
    name: '助手',
    is_user: false,
    is_system: false,
    swipe_id: 0,
    extra,
  };
}

function userMessage(mes = '用户输入', messageId = 'u1'): ChatMessage {
  return { mes, message_id: messageId, name: '用户', is_user: true, is_system: false };
}

function baseConfig(overrides: Partial<OptimizationConfigInput> = {}): OptimizationConfigInput {
  return {
    enabled: true,
    minLength: 1,
    retryCount: 1,
    loopCount: 1,
    maxOptimizations: 10,
    ...overrides,
  };
}

function optimizationReply(
  items: Array<{ original: string; optimized: string; plan?: string; reason?: string }>,
  summary = '总体说明',
): string {
  return JSON.stringify({
    optimizations: items.map((item) => ({
      type: 'replace',
      original: item.original,
      plan: item.plan ?? '润色',
      ...(item.reason !== undefined ? { reason: item.reason } : {}),
      optimized: item.optimized,
    })),
    summary,
  });
}

function createService(
  handler: AiHandler,
  options: {
    messages?: ChatMessage[];
    chatKey?: string;
    config?: OptimizationConfigInput;
    decisionGate?: OptimizationDecisionGatePort;
    now?: () => number;
    sleep?: (ms: number, signal?: AbortSignal | null) => Promise<void>;
    progressListeners?: Array<(event: OptimizationProgressEvent) => void>;
  } = {},
) {
  const chat = createFakeChat(options.messages ?? [userMessage(), aiMessage('这是第一句需要优化的正文内容。')], options.chatKey);
  const ai = createFakeAi(handler);
  const cache = createCache();
  const service = new ContentOptimizationService({
    ai: ai.port,
    chat: chat.port,
    cacheStore: cache.cacheStore,
    defaultConfig: options.config,
    decisionGate: options.decisionGate,
    now: options.now ?? (() => cache.clock.now),
    sleep: options.sleep ?? (async () => {}),
    progressListeners: options.progressListeners,
  });
  return { service, chat, ai, cache };
}

const STORY_MESSAGE = '这是第一句需要优化的正文内容。';
const OPTIMIZED_MESSAGE = '这是第一句优化之后的正文内容。';

// ─── Config normalization & preset resolution ───────────────────────────────

describe('optimization config normalization and presets', () => {
  it('fills legacy defaults and clamps numeric limits', () => {
    const defaults = normalizeOptimizationConfig({});
    expect(defaults.enabled).toBe(false);
    expect(defaults.apiPreset).toBe('');
    expect(defaults.seamlessMode).toBe(true);
    expect(defaults.autoApply).toBe(true);
    expect(defaults.showDiff).toBe(true);
    expect(defaults.parallelMode).toBe(false);
    expect(defaults.ignoreMvuUpdate).toBe(false);
    expect(defaults.minLength).toBe(100);
    expect(defaults.maxOptimizations).toBe(10);
    expect(defaults.loopCount).toBe(1);
    expect(defaults.retryCount).toBe(3);
    expect(defaults.promptGroup.length).toBe(5);
    expect(defaults.decisionGate.enabled).toBe(false);
    expect(defaults.decisionGate.threshold).toBe(50);

    const clamped = normalizeOptimizationConfig({
      maxOptimizations: 1000,
      loopCount: 99,
      retryCount: 0,
      minLength: 0,
    });
    expect(clamped.maxOptimizations).toBe(100);
    expect(clamped.loopCount).toBe(10);
    expect(clamped.retryCount).toBe(3);
    expect(clamped.minLength).toBe(100);
    expect(normalizeOptimizationConfig({ maxOptimizations: -5, loopCount: -2 }).maxOptimizations).toBe(1);
    expect(normalizeOptimizationConfig({ loopCount: 0 }).loopCount).toBe(1);
  });

  it('normalizes prompt presets, rules and decision gate settings', () => {
    const config = normalizeOptimizationConfig({
      promptGroup: [{ role: 'USER', content: 'ACTIVE $CONTENT' }],
      promptPresets: [
        { name: '文艺', promptGroup: [{ role: 'USER', content: 'ART $CONTENT' }] },
        { name: '默认预设', promptGroup: [{ role: 'USER', content: 'SHOULD_SKIP' }] },
        { name: '  ', promptGroup: [] },
      ],
      excludeRules: [{ start: '<sys>', end: '</sys>' }, { start: '<sys>', end: '</sys>' }, { start: '', end: 'x' }],
      decisionGate: { enabled: true, provider: 'siliconflow', threshold: 72 },
    });
    expect(config.promptPresets.map((preset) => preset.name)).toEqual(['文艺']);
    expect(config.promptPresets[0].promptGroup[0].content).toBe('ART $CONTENT');
    expect(config.excludeRules).toEqual([{ start: '<sys>', end: '</sys>' }]);
    expect(config.decisionGate.enabled).toBe(true);
    expect(config.decisionGate.provider).toBe('siliconflow');
    expect(config.decisionGate.threshold).toBe(72);
    expect(config.decisionGate.model).toBeTruthy();
  });

  it('resolves active, named and unknown prompt presets', () => {
    const config = normalizeOptimizationConfig({
      promptGroup: [{ role: 'USER', content: 'ACTIVE $CONTENT' }],
      promptPresets: [
        { name: '文艺', promptGroup: [{ role: 'USER', content: 'ART $CONTENT' }] },
        { name: '简洁', promptGroup: [{ role: 'USER', content: 'BRIEF $CONTENT' }] },
      ],
    });
    expect(resolveOptimizationPromptPreset(config, '')).toEqual({
      name: DEFAULT_OPTIMIZATION_PRESET_NAME,
      promptGroup: [expect.objectContaining({ content: 'ACTIVE $CONTENT' })],
    });
    expect(resolveOptimizationPromptPreset(config, '默认预设')?.promptGroup[0].content).toBe('ACTIVE $CONTENT');
    expect(resolveOptimizationPromptPreset(config, '文艺')?.promptGroup[0].content).toBe('ART $CONTENT');
    expect(resolveOptimizationPromptPreset(config, '简洁')?.promptGroup[0].content).toBe('BRIEF $CONTENT');
    expect(resolveOptimizationPromptPreset(config, '不存在')).toBeNull();

    const messages = buildOptimizationPromptMessages({
      content: '正文',
      config,
      promptPresetName: '文艺',
    });
    expect(messages).toHaveLength(1);
    expect(messages[0].content).toBe('ART 正文');
  });
});

// ─── Prompt assembly ────────────────────────────────────────────────────────

describe('optimization prompt assembly', () => {
  it('uses default prompt, strips MVU blocks from $CONTENT and lowercases roles', () => {
    const config = normalizeOptimizationConfig({});
    const content = '正文段落在这里。<UpdateVariable>\n{"hp": 3}\n</UpdateVariable>';
    const messages = buildOptimizationPromptMessages({ content, config });
    expect(messages.map((message) => message.role)).toEqual(['system', 'user', 'assistant', 'user', 'assistant']);
    const allContent = messages.map((message) => message.content).join('\n');
    expect(allContent).toContain('正文段落在这里。');
    expect(allContent).not.toContain('UpdateVariable');
    expect(allContent).not.toContain('{"hp": 3}');
    expect(allContent).toContain('优化项数量：1-10个');
  });

  it('substitutes placeholders, rewrites max count, skips disabled segments and protects untrusted values', () => {
    const config = normalizeOptimizationConfig({});
    const promptGroup: PromptSegment[] = [
      {
        role: 'USER',
        content: 'ITEM_LIMIT 优化项数量：1-10个 | $CONTENT | $1 | $5 | $6 | $7 | $8 | $U | $C | $MISSING',
        deletable: true,
      },
      { role: 'SYSTEM', content: 'DISABLED_SEGMENT $CONTENT', deletable: true, enabled: false },
    ];
    const seenTemplates: string[] = [];
    const content = '正文里有 $C级 和 $1 字样';
    const messages = buildOptimizationPromptMessages({
      content,
      config,
      promptGroup,
      maxOptimizations: 3,
      context: {
        worldbook: '世界书',
        summaryIndex: '纪要索引',
        previousPlot: '上轮规划',
        recentMessages: '前文',
        userMessage: '用户刚才说',
        userDescription: '用户设定 $C',
        characterDescription: '角色描述 $1',
        transformTemplate: (template) => {
          seenTemplates.push(template);
          return template.replace('ITEM_LIMIT', 'ITEM_OK');
        },
      },
    });
    expect(messages).toHaveLength(1);
    const output = messages[0].content;
    expect(seenTemplates).toHaveLength(1);
    expect(seenTemplates[0]).not.toContain('正文里有 $C级');
    expect(output).toContain('ITEM_OK 优化项数量：1-3个');
    expect(output).toContain('正文里有 $C级 和 $1 字样');
    expect(output).toContain('| 世界书 | 纪要索引 | 上轮规划 | 前文 | 用户刚才说 | 用户设定 $C | 角色描述 $1 | $MISSING');
    expect(output).not.toContain('DISABLED_SEGMENT');
  });

  it('replaces missing placeholder values with empty strings', () => {
    const config = normalizeOptimizationConfig({});
    const messages = buildOptimizationPromptMessages({
      content: '正文',
      config,
      promptGroup: [{ role: 'user', content: '[$1][$5][$8][$U][$C][$CONTENT]', deletable: true }],
      context: { userMessage: '' },
    });
    expect(messages[0].content).toBe('[][][][][][正文]');
  });
});

// ─── Response parser ────────────────────────────────────────────────────────

describe('optimization response parser', () => {
  it('parses items, supports plan aliases and discards invalid or excess items', () => {
    const response = JSON.stringify({
      optimizations: [
        { type: 'replace', original: ' 原句一 ', optimized: ' 改句一 ', plan: ' 方案 ' },
        { type: 'replace', original: '原句二', optimized: '改句二', reason: '理由二' },
        { type: 'replace', original: '原句三', optimized: '改句三', strategy: '策略三' },
        { type: 'replace', original: '原句四', optimized: '改句四', description: '描述四' },
        { type: 'replace', original: '原句五', optimized: '改句五', note: '备注五' },
        { type: 'other', original: '原句六', optimized: '改句六' },
        { type: 'replace', original: '', optimized: '改句七' },
        { type: 'replace', original: '原句八', optimized: '改句八' },
      ],
      summary: '总结',
    });
    const parsed = parseOptimizationResponse(response, 5);
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    expect(parsed.summary).toBe('总结');
    expect(parsed.optimizations).toHaveLength(5);
    expect(parsed.optimizations[0]).toEqual({ type: 'replace', original: '原句一', optimized: '改句一', plan: '方案' });
    expect(parsed.optimizations[1].plan).toBe('理由二');
    expect(parsed.optimizations[2].plan).toBe('策略三');
    expect(parsed.optimizations[3].plan).toBe('描述四');
    expect(parsed.optimizations[4].plan).toBe('备注五');
  });

  it('accepts code fences and trailing commas', () => {
    const response = '```json\n{\n "optimizations": [\n  {"type":"replace","original":"旧句子","optimized":"新句子","plan":"润色",},\n ],\n "summary":"好",\n}\n```';
    const parsed = parseOptimizationResponse(response, 10);
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    expect(parsed.optimizations).toEqual([{ type: 'replace', original: '旧句子', optimized: '新句子', plan: '润色' }]);
    expect(parsed.summary).toBe('好');
  });

  it('salvages items from malformed output', () => {
    const malformed = `prefix noise
{
  "optimizations": [
    {"type":"replace","original":"第一段原文内容","optimized":"第一段优化后的内容","reason":"更流畅"},
    {"type":"replace","original":"第二段原文","optimized":"第二段优化后的内容","note":"更简洁"}
  ],
  "summary":"整体优化"
`;
    const parsed = parseOptimizationResponse(malformed, 10);
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    expect(parsed.optimizations).toHaveLength(2);
    expect(parsed.optimizations[0]).toEqual({
      type: 'replace',
      original: '第一段原文内容',
      optimized: '第一段优化后的内容',
      plan: '更流畅',
    });
    expect(parsed.optimizations[1].plan).toBe('更简洁');
    expect(parsed.summary).toBe('整体优化');
  });

  it('returns a failure when no JSON can be recovered', () => {
    const parsed = parseOptimizationResponse('完全不是 JSON 的回复', 10);
    expect(parsed.success).toBe(false);
    if (parsed.success) return;
    expect(parsed.error).toBeTruthy();
  });
});

// ─── Pure text helpers ──────────────────────────────────────────────────────

describe('optimization text helpers', () => {
  it('strips and reconciles MVU update blocks', () => {
    const closed = '正文一<UpdateVariable>{"a":1}</UpdateVariable>正文二';
    expect(stripMvuUpdateBlocks(closed)).toBe('正文一\n正文二');
    const unclosed = '正文一<JSONPatch>[{"op":"add"}]';
    expect(stripMvuUpdateBlocks(unclosed)).toBe('正文一');
    expect(stripMvuUpdateBlocks('无变量块')).toBe('无变量块');

    const oldContent = '旧正文<UpdateVariable>{"hp":1}</UpdateVariable>';
    const same = '新正文<UpdateVariable>{"hp":1}</UpdateVariable>';
    expect(reconcileMvuBlocksWithFloor(oldContent, same)).toBeNull();
    expect(reconcileMvuBlocksWithFloor(oldContent, '新正文')).toBe('新正文\n\n<UpdateVariable>{"hp":1}</UpdateVariable>');
    expect(reconcileMvuBlocksWithFloor('无块', '新正文<UpdateVariable>{"hp":2}</UpdateVariable>')).toBeNull();
  });

  it('filters and applies optimizations while protecting exclude rules and MVU blocks', () => {
    const content = '<system>系统提示内容</system>这是一段需要优化的话。<UpdateVariable>{"a":1}</UpdateVariable>';
    const options = { excludeTags: 'system' };
    const items = [
      { type: 'replace' as const, original: '系统提示内容', optimized: '系统提示修改', plan: '改' },
      { type: 'replace' as const, original: '这是一段需要优化的话。', optimized: '这是一段打磨后的话。', plan: '润色' },
      { type: 'replace' as const, original: '<UpdateVariable>{"a":1}</UpdateVariable>', optimized: '<UpdateVariable>{"a":2}</UpdateVariable>', plan: '改变量' },
    ];
    const filtered = filterOptimizationsByExcludeRules(content, items, options);
    expect(filtered.kept).toHaveLength(1);
    expect(filtered.kept[0].original).toBe('这是一段需要优化的话。');
    expect(filtered.dropped).toHaveLength(2);
    expect(filtered.dropped[0].reason).toContain('命中排除段');

    const applied = applyOptimizationsWithStats(content, filtered.kept, { ...options, alreadyFiltered: true });
    expect(applied.appliedCount).toBe(1);
    expect(applied.content).toBe('<system>系统提示内容</system>这是一段打磨后的话。<UpdateVariable>{"a":1}</UpdateVariable>');

    const allApplied = applyOptimizationsWithStats(content, items, options);
    expect(allApplied.appliedCount).toBe(1);
    expect(allApplied.failedCount).toBe(2);
    expect(allApplied.content).toContain('{"a":1}');

    const sameBoundary = applyOptimizationsWithStats('前**受保护内容**后正文', [
      { type: 'replace', original: '受保护内容', optimized: '被改写内容', plan: '改' },
    ], { excludeRules: [{ start: '**', end: '**' }] });
    expect(sameBoundary.appliedCount).toBe(0);
    expect(sameBoundary.failedCount).toBe(1);
    expect(sameBoundary.content).toBe('前**受保护内容**后正文');
  });

  it('preserves surrounding punctuation when replacing matched text', () => {
    const content = '「这是一个需要优化的长句子。」后面还有内容';
    const applied = applyOptimizationsWithStats(content, [
      { type: 'replace', original: '这是一个需要优化的长句子。', optimized: '这是改写完成的长句子。', plan: '润色' },
    ]);
    expect(applied.appliedCount).toBe(1);
    expect(applied.content).toBe('「这是改写完成的长句子。」后面还有内容');
  });

  it('keeps original boundary punctuation and strips duplicate punctuation from optimized text', () => {
    const withTrailingOptimizedPunctuation = applyOptimizationsWithStats('「这是需要优化的一段话。」后面', [
      { type: 'replace', original: '这是需要优化的一段话', optimized: '这是改写之后的一段话。', plan: '润色' },
    ]);
    expect(withTrailingOptimizedPunctuation.appliedCount).toBe(1);
    expect(withTrailingOptimizedPunctuation.content).toBe('「这是改写之后的一段话。」后面');

    const withoutOptimizedPunctuation = applyOptimizationsWithStats('「旧句子。」后面', [
      { type: 'replace', original: '旧句子。', optimized: '新句子', plan: '润色' },
    ]);
    expect(withoutOptimizedPunctuation.appliedCount).toBe(1);
    expect(withoutOptimizedPunctuation.content).toBe('「新句子。」后面');
  });

  it('fuzzy-matches paragraphs after punctuation removal and reports misses', () => {
    const content = '“这一段，包含了很多标点符号，并且需要被识别出来！”后面';
    const match = findParagraphMatch('这一段包含了很多标点符号并且需要被识别出来', content);
    expect(match.start).toBeGreaterThanOrEqual(0);
    expect(match.method).toContain('关键词匹配');
    expect(findParagraphMatch('短句', content).start).toBe(-1);
    const noMatch = applyOptimizationsWithStats(content, [
      { type: 'replace', original: '完全不存在的一段原文内容', optimized: '替换', plan: '改' },
    ]);
    expect(noMatch.appliedCount).toBe(0);
    expect(noMatch.failedCount).toBe(1);
    expect(noMatch.failedItems).toHaveLength(1);
  });

  it('applies extract/exclude context tag filters', () => {
    const content = '前文<recall>第一次召回</recall>中间<recall>第二次召回内容</recall><note>注释</note>结尾';
    const extracted = applyContextTagFilters(content, { extractTags: 'recall' });
    expect(extracted).toBe('<recall>第二次召回内容</recall>');
    const excluded = applyContextTagFilters(content, { excludeTags: 'note' });
    expect(excluded).not.toContain('注释');
    expect(excluded).toContain('第二次召回内容');
    expect(applyContextTagFilters('<a>1</a><a>2</a><b>x</b>', {
      extractRules: [{ start: '<b', end: '</b>' }],
      excludeRules: [{ start: '<b', end: '</b>' }],
    })).toBe('');
    expect(normalizeBoundaryRules([{ begin: '<x', close: '</x>' }, '<y|</y>'], 'z')).toEqual([
      { start: '<x', end: '</x>' },
      { start: '<y', end: '</y>' },
    ]);
    expect(normalizeBoundaryRules([], 'sys, note')).toEqual([
      { start: '<sys', end: '</sys>' },
      { start: '<note', end: '</note>' },
    ]);
  });
});

// ─── Low-level optimizeContent ──────────────────────────────────────────────

describe('optimizeContent', () => {
  it('runs one LLM round, applies suggestions and reports summary', async () => {
    const { service, ai } = createService(() =>
      optimizationReply([{ original: STORY_MESSAGE, optimized: OPTIMIZED_MESSAGE }], '提升流畅度'),
    );
    const result = await service.optimizeContent({
      content: STORY_MESSAGE,
      config: baseConfig({ apiPreset: 'preset-a', loopCount: 3 }),
    });
    expect(result.success).toBe(true);
    expect(result.status).toBe('ok');
    expect(result.optimizedContent).toBe(OPTIMIZED_MESSAGE);
    expect(result.summary).toBe('提升流畅度');
    expect(result.appliedCount).toBe(1);
    expect(result.optimizations).toHaveLength(1);
    expect(result.originalContent).toBe(STORY_MESSAGE);
    // optimizeContent is the single-loop primitive; callers own loopCount orchestration.
    expect(ai.calls).toHaveLength(1);
    expect(ai.calls[0].options.presetName).toBe('preset-a');
    expect(ai.calls[0].options.namespace).toBe('content-replace');
    expect(ai.calls[0].options.needsJsonFormat).toBe(true);
    expect(ai.calls[0].messages.every((message) => message.role === message.role.toLowerCase())).toBe(true);
  });

  it('retries failed and empty API responses with exponential backoff', async () => {
    const sleeps: number[] = [];
    let attempt = 0;
    const { service, ai } = createService(
      () => {
        attempt += 1;
        if (attempt === 1) throw new Error('网络失败');
        if (attempt === 2) return '';
        return optimizationReply([{ original: STORY_MESSAGE, optimized: OPTIMIZED_MESSAGE }]);
      },
      { sleep: async (ms) => { sleeps.push(ms); } },
    );
    const result = await service.optimizeContent({ content: STORY_MESSAGE, config: baseConfig({ retryCount: 3 }) });
    expect(result.success).toBe(true);
    expect(ai.calls).toHaveLength(3);
    expect(sleeps).toEqual([1000, 2000]);
  });

  it('returns retryExhausted after all API attempts fail', async () => {
    const { service, ai } = createService(() => {
      throw new Error('持续失败');
    });
    const result = await service.optimizeContent({ content: STORY_MESSAGE, config: baseConfig({ retryCount: 2 }) });
    expect(result.success).toBe(false);
    expect(result.status).toBe('error');
    expect(result.retryExhausted).toBe(true);
    expect(result.error).toBe('持续失败');
    expect(ai.calls).toHaveLength(2);
  });

  it('re-requests the AI when output JSON cannot be parsed', async () => {
    const sleeps: number[] = [];
    let attempt = 0;
    const { service, ai } = createService(
      () => {
        attempt += 1;
        if (attempt === 1) return '不是 JSON';
        return optimizationReply([{ original: STORY_MESSAGE, optimized: OPTIMIZED_MESSAGE }]);
      },
      { sleep: async (ms) => { sleeps.push(ms); } },
    );
    const result = await service.optimizeContent({ content: STORY_MESSAGE, config: baseConfig({ retryCount: 2 }) });
    expect(result.success).toBe(true);
    expect(result.optimizedContent).toBe(OPTIMIZED_MESSAGE);
    expect(ai.calls).toHaveLength(2);
    expect(sleeps).toEqual([1000]);
  });

  it('flags no-op when suggestions do not match the content', async () => {
    const { service } = createService(() =>
      optimizationReply([{ original: '原文中不存在的一段话', optimized: '替换' }]),
    );
    const result = await service.optimizeContent({ content: STORY_MESSAGE, config: baseConfig() });
    expect(result.success).toBe(false);
    expect(result.noOp).toBe(true);
    expect(result.status).toBe('noop');
    expect(result.error).toBe('AI 返回的优化建议均未匹配到正文');
    expect(result.failedCount).toBe(1);
  });

  it('treats empty suggestions as a benign no-op', async () => {
    const { service } = createService(() => optimizationReply([], '无需修改'));
    const result = await service.optimizeContent({ content: STORY_MESSAGE, config: baseConfig() });
    expect(result.success).toBe(true);
    expect(result.status).toBe('noop');
    expect(result.noOp).toBe(true);
    expect(result.optimizations).toEqual([]);
    expect(result.optimizedContent).toBe(STORY_MESSAGE);
    expect(result.appliedCount).toBe(0);
    expect(result.summary).toBe('无需修改');
  });

  it('drops suggestions hitting exclude rules and treats all-dropped as no-op', async () => {
    const content = '<system>系统提示内容</system>正文里需要优化的一句话。';
    const reply = optimizationReply([
      { original: '系统提示内容', optimized: '系统提示修改' },
      { original: '正文里需要优化的一句话。', optimized: '正文里优化后的一句话。' },
    ]);
    const { service } = createService(() => reply, { config: baseConfig({ excludeTags: 'system' }) });
    const result = await service.optimizeContent({ content, config: baseConfig({ excludeTags: 'system' }) });
    expect(result.success).toBe(true);
    expect(result.optimizations).toHaveLength(1);
    expect(result.optimizedContent).toBe('<system>系统提示内容</system>正文里优化后的一句话。');
    expect(result.appliedCount).toBe(1);
    expect(result.failedCount).toBe(0);

    const allDropped = await service.optimizeContent({
      content: '<system>系统提示内容</system>正文。',
      config: baseConfig({ excludeTags: 'system' }),
    });
    expect(allDropped.success).toBe(true);
    expect(allDropped.status).toBe('noop');
    expect(allDropped.optimizations).toEqual([]);
    expect(allDropped.optimizedContent).toBe('<system>系统提示内容</system>正文。');
  });

  it('keeps MVU blocks out of the prompt and untouched by writeback', async () => {
    const content = '故事第一句需要优化。\n<UpdateVariable>{"a":1}</UpdateVariable>';
    const { service, ai } = createService(() =>
      optimizationReply([{ original: '故事第一句需要优化。', optimized: '故事第一句优化完成。' }]),
    );
    const result = await service.optimizeContent({ content, config: baseConfig() });
    expect(result.success).toBe(true);
    expect(result.optimizedContent).toBe('故事第一句优化完成。\n<UpdateVariable>{"a":1}</UpdateVariable>');
    const promptText = ai.calls[0].messages.map((message) => message.content).join('\n');
    expect(promptText).toContain('故事第一句需要优化。');
    expect(promptText).not.toContain('UpdateVariable');
  });

  it('honors maxOptimizations and request.maxLength caps', async () => {
    const reply = optimizationReply([
      { original: '第一句需要优化的内容。', optimized: '第一句优化后的内容。' },
      { original: '第二句需要优化的内容。', optimized: '第二句优化后的内容。' },
    ]);
    const content = '第一句需要优化的内容。第二句需要优化的内容。';
    const { service } = createService(() => reply);
    const limited = await service.optimizeContent({ content, config: baseConfig({ maxOptimizations: 1 }) });
    expect(limited.optimizations).toHaveLength(1);
    expect(limited.optimizedContent).toBe('第一句优化后的内容。第二句需要优化的内容。');

    const viaRequest = await service.optimizeContent({
      content,
      config: baseConfig({ maxOptimizations: 10 }),
      maxLength: 1,
    });
    expect(viaRequest.optimizations).toHaveLength(1);
    expect(viaRequest.optimizedContent).toBe('第一句优化后的内容。第二句需要优化的内容。');
  });

  it('uses the selected prompt preset and reports unknown presets', async () => {
    const config = baseConfig({
      promptGroup: [{ role: 'USER', content: 'ACTIVE::$CONTENT', deletable: true }],
      promptPresets: [{ name: '文艺', promptGroup: [{ role: 'USER', content: 'ART::$CONTENT', deletable: true }] }],
    });
    const { service, ai } = createService(() =>
      optimizationReply([{ original: STORY_MESSAGE, optimized: OPTIMIZED_MESSAGE }]),
    );
    const ok = await service.optimizeContent({ content: STORY_MESSAGE, config, promptPresetName: '文艺' });
    expect(ok.success).toBe(true);
    expect(ai.calls[0].messages[0].content).toBe(`ART::${STORY_MESSAGE}`);

    const missing = await service.optimizeContent({ content: STORY_MESSAGE, config, promptPresetName: '没有这个' });
    expect(missing.success).toBe(false);
    expect(missing.status).toBe('error');
    expect(missing.error).toContain('未找到正文优化预设');
  });
});

// ─── Manual message optimization, apply & undo ──────────────────────────────

describe('optimizeMessage, applyOptimization and undoOptimization', () => {
  it('returns a preview without writing until explicitly applied, then snapshots and restores', async () => {
    const { service, chat, cache } = createService(
      () => optimizationReply([{ original: STORY_MESSAGE, optimized: OPTIMIZED_MESSAGE }]),
      { config: baseConfig() },
    );
    const expected = service.captureTarget(1);
    expect(expected?.messageId).toBe('m1');

    const preview = await service.optimizeMessage(1);
    expect(preview.success).toBe(true);
    expect(preview.status).toBe('ok');
    expect(preview.applied).toBe(false);
    expect(preview.requiresConfirmation).toBe(true);
    expect(preview.optimizedContent).toBe(OPTIMIZED_MESSAGE);
    expect(chat.writes).toHaveLength(0);
    expect(chat.messages[1].mes).toBe(STORY_MESSAGE);
    expect(service.getOriginalContent(1)).toBeNull();
    expect(cache.cacheStore.loadBase()).toBeNull();

    const applied = await service.applyOptimization(1, preview, { expected });
    expect(applied.success).toBe(true);
    expect(applied.applied).toBe(true);
    expect(applied.content).toBe(OPTIMIZED_MESSAGE);
    expect(chat.writes).toHaveLength(1);
    expect(chat.messages[1].mes).toBe(OPTIMIZED_MESSAGE);
    const extra = chat.messages[1].extra as Record<string, unknown>;
    expect(extra._acu_original_content).toBe(STORY_MESSAGE);
    expect(extra._acu_last_optimized_at).toBe(1_000);
    expect(extra._acu_last_optimized_message_id).toBe('m1');
    const base = service.getLastOptimizationBase();
    expect(base).toMatchObject({
      messageIndex: 1,
      messageId: 'm1',
      baseContent: STORY_MESSAGE,
      chatKey: 'chat-1',
    });
    expect(service.getOriginalContent(1)).toBe(STORY_MESSAGE);

    const undone = await service.undoOptimization(1);
    expect(undone.success).toBe(true);
    expect(undone.content).toBe(STORY_MESSAGE);
    expect(chat.messages[1].mes).toBe(STORY_MESSAGE);
    expect(chat.messages[1].extra?._acu_original_content).toBe(STORY_MESSAGE);
    expect(chat.messages[1].extra?._acu_last_optimized_at).toBeUndefined();
    expect(chat.messages[1].extra?._acu_last_optimized_message_id).toBeUndefined();
    expect(service.getOriginalContent(1)).toBe(STORY_MESSAGE);
  });

  it('writes immediately when apply is requested and skips user/disabled/missing messages', async () => {
    const { service, chat } = createService(
      () => optimizationReply([{ original: STORY_MESSAGE, optimized: OPTIMIZED_MESSAGE }]),
      { config: baseConfig() },
    );
    const result = await service.optimizeMessage(1, { apply: true });
    expect(result.applied).toBe(true);
    expect(result.requiresConfirmation).toBe(false);
    expect(chat.messages[1].mes).toBe(OPTIMIZED_MESSAGE);
    expect(service.getOriginalContent(1)).toBe(STORY_MESSAGE);

    const userResult = await service.optimizeMessage(0);
    expect(userResult.status).toBe('skipped');
    expect(userResult.skipReason).toBe('user_message');

    const missing = await service.optimizeMessage(99);
    expect(missing.status).toBe('skipped');
    expect(missing.skipReason).toBe('missing_message');

    const disabledService = createService(() => {
      throw new Error('should not be called');
    }, { config: baseConfig({ enabled: false }) }).service;
    const disabled = await disabledService.optimizeMessage(1);
    expect(disabled.status).toBe('skipped');
    expect(disabled.skipReason).toBe('disabled');
    expect(disabled.success).toBe(false);
  });

  it('keeps the earliest original snapshot across repeated optimizations', async () => {
    const { service, chat } = createService(
      (messages) => {
        const text = messages.map((message) => message.content).join('\n');
        if (text.includes('第一版内容')) {
          return optimizationReply([{ original: '第一版内容', optimized: '第二版内容。' }]);
        }
        return optimizationReply([{ original: STORY_MESSAGE, optimized: '第一版内容。' }]);
      },
      { config: baseConfig(), messages: [userMessage(), aiMessage(STORY_MESSAGE)] },
    );
    const first = await service.optimizeMessage(1, { apply: true });
    expect(first.applied).toBe(true);
    expect(chat.messages[1].mes).toBe('第一版内容。');
    const second = await service.optimizeMessage(1, { apply: true });
    expect(second.applied).toBe(true);
    expect(chat.messages[1].mes).toBe('第二版内容。');
    expect(chat.messages[1].extra?._acu_original_content).toBe(STORY_MESSAGE);
    expect(service.getLastOptimizationBase()?.baseContent).toBe(STORY_MESSAGE);
    expect(service.getOriginalContent(1)).toBe(STORY_MESSAGE);
  });

  it('rejects writeback when the floor changed or the write fails', async () => {
    const { service, chat, cache } = createService(
      () => optimizationReply([{ original: STORY_MESSAGE, optimized: OPTIMIZED_MESSAGE }]),
      { config: baseConfig() },
    );
    const expected = service.captureTarget(1);
    const preview = await service.optimizeMessage(1);
    chat.messages[1].mes = '用户滑动后的新内容';
    const changed = await service.applyOptimization(1, preview, { expected });
    expect(changed.success).toBe(false);
    expect(changed.applied).toBe(false);
    expect(changed.targetChanged).toBe(true);
    expect(changed.error).toBe(OPTIMIZATION_TARGET_CHANGED_MESSAGE);
    expect(chat.messages[1].mes).toBe('用户滑动后的新内容');
    expect(chat.writes).toHaveLength(0);
    expect(cache.cacheStore.loadBase()).toBeNull();

    chat.messages[1].mes = STORY_MESSAGE;
    chat.failNextWrite();
    const failed = await service.applyOptimization(1, OPTIMIZED_MESSAGE, { expected: service.captureTarget(1), originalContent: STORY_MESSAGE });
    expect(failed.success).toBe(false);
    expect(failed.applied).toBe(false);
    expect(failed.error).toBe('正文优化结果写回失败');
    expect(chat.messages[1].mes).toBe(STORY_MESSAGE);
    expect(cache.cacheStore.loadBase()).toBeNull();
  });

  it('preserves an MVU tail appended while the AI call was in flight', async () => {
    const tail = '\n\n<UpdateVariable>{"hp":2}</UpdateVariable>';
    const { service, chat } = createService(
      () => {
        chat.messages[1].mes = STORY_MESSAGE + tail;
        return optimizationReply([{ original: STORY_MESSAGE, optimized: OPTIMIZED_MESSAGE }]);
      },
      { config: baseConfig(), messages: [userMessage(), aiMessage(STORY_MESSAGE)] },
    );
    const result = await service.optimizeMessage(1, { apply: true });
    expect(result.applied).toBe(true);
    expect(chat.messages[1].mes).toBe(OPTIMIZED_MESSAGE + tail);
    expect(chat.messages[1].extra?._acu_original_content).toBe(STORY_MESSAGE);
    expect(service.getOriginalContent(1)).toBe(STORY_MESSAGE);
  });

  it('keeps an existing MVU block in the floor content during writeback', async () => {
    const block = '<UpdateVariable>{"hp":1}</UpdateVariable>';
    const original = `${STORY_MESSAGE}\n${block}`;
    const { service, chat } = createService(
      () => optimizationReply([{ original: STORY_MESSAGE, optimized: OPTIMIZED_MESSAGE }]),
      { config: baseConfig(), messages: [userMessage(), aiMessage(original)] },
    );
    const result = await service.optimizeMessage(1, { apply: true });
    expect(result.applied).toBe(true);
    expect(chat.messages[1].mes).toBe(`${OPTIMIZED_MESSAGE}\n${block}`);
    expect(service.getOriginalContent(1)).toBe(original);
  });

  it('scopes the base cache to the current chat and never matches by index alone', async () => {
    const { service, cache, chat } = createService(
      () => optimizationReply([{ original: STORY_MESSAGE, optimized: OPTIMIZED_MESSAGE }]),
      { config: baseConfig() },
    );
    cache.cacheStore.saveBase({
      messageIndex: 1,
      messageId: 'm1',
      baseContent: '其他聊天的原文',
      chatKey: 'other-chat',
      updatedAt: 1,
    });
    expect(service.getLastOptimizationBase()).toBeNull();
    expect(service.getOriginalContent(1)).toBeNull();

    cache.cacheStore.saveBase({
      messageIndex: 5,
      messageId: 'different-message-id',
      baseContent: '别的楼层原文',
      chatKey: 'chat-1',
      updatedAt: 2,
    });
    expect(service.getOriginalContent(1)).toBeNull();

    // Legacy entries without chatKey remain accepted.
    cache.cacheStore.saveBase({
      messageIndex: 1,
      messageId: 'm1',
      baseContent: '旧版无聊天章原文',
      chatKey: '',
      updatedAt: 3,
    });
    expect(service.getLastOptimizationBase()?.baseContent).toBe('旧版无聊天章原文');
    expect(service.getOriginalContent(1)).toBe('旧版无聊天章原文');

    chat.messages[1].extra = { _acu_original_content: 'extra 中的原文' };
    cache.cacheStore.clearBase();
    expect(service.getOriginalContent(1)).toBe('extra 中的原文');
  });

  it('runs config.loopCount rounds and accumulates optimizations', async () => {
    let round = 0;
    const { service, chat, ai } = createService(
      () => {
        round += 1;
        if (round === 1) return optimizationReply([{ original: STORY_MESSAGE, optimized: '第一轮内容。' }]);
        return optimizationReply([{ original: '第一轮内容。', optimized: '第二轮内容。' }]);
      },
      { config: baseConfig({ loopCount: 2 }), messages: [userMessage(), aiMessage(STORY_MESSAGE)] },
    );
    const result = await service.optimizeMessage(1, { apply: true });
    expect(result.success).toBe(true);
    expect(result.applied).toBe(true);
    expect(result.optimizations).toHaveLength(2);
    expect(result.optimizedContent).toBe('第二轮内容。');
    expect(result.summary).toBe('共 2 轮优化，累计 2 处改进');
    expect(ai.calls).toHaveLength(2);
    expect(chat.messages[1].mes).toBe('第二轮内容。');

    const undone = await service.undoOptimization(1);
    expect(undone.success).toBe(true);
    expect(chat.messages[1].mes).toBe(STORY_MESSAGE);
  });

  it('keeps earlier loop results when a later loop fails', async () => {
    let round = 0;
    const { service, chat } = createService(
      () => {
        round += 1;
        if (round === 1) return optimizationReply([{ original: STORY_MESSAGE, optimized: '第一轮内容。' }]);
        throw new Error('第二轮失败');
      },
      { config: baseConfig({ loopCount: 2, retryCount: 1 }), messages: [userMessage(), aiMessage(STORY_MESSAGE)] },
    );
    const result = await service.optimizeMessage(1, { apply: true });
    expect(result.success).toBe(true);
    expect(result.applied).toBe(true);
    expect(result.optimizedContent).toBe('第一轮内容。');
    expect(chat.messages[1].mes).toBe('第一轮内容。');
  });
});

// ─── Auto-after-generation chain ────────────────────────────────────────────

function fakeDecisionGate(
  handler: (text: string, config: unknown, options: { signal?: AbortSignal | null }) =>
    | OptimizationDecisionGateOutcome
    | Promise<OptimizationDecisionGateOutcome>,
) {
  const calls: Array<{ text: string; config: unknown }> = [];
  const port: OptimizationDecisionGatePort = {
    judge: async (text, config, options) => {
      calls.push({ text, config });
      return await handler(text, config, options);
    },
  };
  return { port, calls };
}

describe('autoOptimizeAfterGeneration', () => {
  it('applies, snapshots and records the processed fingerprint to block duplicate events', async () => {
    const { service, chat, ai, cache } = createService(
      () => optimizationReply([{ original: STORY_MESSAGE, optimized: OPTIMIZED_MESSAGE }]),
      { config: baseConfig() },
    );
    const first = await service.autoOptimizeAfterGeneration(1);
    expect(first.success).toBe(true);
    expect(first.status).toBe('ok');
    expect(first.applied).toBe(true);
    expect(first.optimizedContent).toBe(OPTIMIZED_MESSAGE);
    expect(chat.messages[1].mes).toBe(OPTIMIZED_MESSAGE);
    expect(chat.messages[1].extra?._acu_original_content).toBe(STORY_MESSAGE);
    expect(service.getOriginalContent(1)).toBe(STORY_MESSAGE);
    const processed = cache.cacheStore.findProcessed('content_replacement', 'm1', 'chat-1');
    expect(processed?.contentHash).toBe(service.computeAutoContentHash(OPTIMIZED_MESSAGE));
    expect(ai.calls).toHaveLength(1);

    const duplicate = await service.autoOptimizeAfterGeneration(1);
    expect(duplicate.status).toBe('skipped');
    expect(duplicate.skipped).toBe(true);
    expect(duplicate.skipReason).toBe('duplicate');
    expect(duplicate.success).toBe(true);
    expect(ai.calls).toHaveLength(1);

    // Appending an MVU block does not change the duplicate fingerprint.
    chat.messages[1].mes = `${OPTIMIZED_MESSAGE}\n\n<UpdateVariable>{"x":1}</UpdateVariable>`;
    const duplicateWithMvu = await service.autoOptimizeAfterGeneration(1);
    expect(duplicateWithMvu.skipReason).toBe('duplicate');
    expect(ai.calls).toHaveLength(1);

    // Different story content runs again.
    chat.messages[1].mes = '换成了全新的故事正文内容。';
    const rerun = await service.autoOptimizeAfterGeneration(1, {
      config: baseConfig(),
    });
    expect(ai.calls).toHaveLength(2);
    expect(rerun.skipped).not.toBe(true);
  });

  it('does not apply the duplicate guard to manual optimization', async () => {
    const { service, ai } = createService(
      () => optimizationReply([{ original: STORY_MESSAGE, optimized: OPTIMIZED_MESSAGE }]),
      { config: baseConfig() },
    );
    await service.autoOptimizeAfterGeneration(1);
    expect(ai.calls).toHaveLength(1);
    const manual = await service.optimizeMessage(1);
    expect(ai.calls).toHaveLength(2);
    expect(manual.status).toBe('noop');
  });

  it('skips disabled, user, missing and too-short content', async () => {
    const neverCalled = createService(() => {
      throw new Error('must not call AI');
    }, { config: baseConfig() });
    const disabled = await neverCalled.service.autoOptimizeAfterGeneration(1, { config: baseConfig({ enabled: false }) });
    expect(disabled.status).toBe('skipped');
    expect(disabled.skipReason).toBe('disabled');
    expect(disabled.success).toBe(false);

    const user = await neverCalled.service.autoOptimizeAfterGeneration(0);
    expect(user.skipReason).toBe('user_message');

    const missing = await neverCalled.service.autoOptimizeAfterGeneration(99);
    expect(missing.skipReason).toBe('missing_message');

    const shortService = createService(() => {
      throw new Error('must not call AI');
    }, { messages: [userMessage(), aiMessage('太短')] });
    const tooShort = await shortService.service.autoOptimizeAfterGeneration(1, {
      config: baseConfig({ minLength: 10 }),
    });
    expect(tooShort.skipReason).toBe('too_short');
    expect(tooShort.success).toBe(false);
  });

  it('checks minLength after extract filtering', async () => {
    const { service, ai } = createService(
      () => {
        throw new Error('must not call AI');
      },
      {
        messages: [userMessage(), aiMessage('<recall>短</recall>这里是很长很长的正文内容但会被提取规则过滤掉')],
        config: baseConfig({ minLength: 10, extractTags: 'recall' }),
      },
    );
    const result = await service.autoOptimizeAfterGeneration(1);
    expect(result.skipReason).toBe('too_short');
    expect(ai.calls).toHaveLength(0);
  });

  it('returns a confirmation preview when neither autoApply nor seamlessMode is enabled', async () => {
    const { service, chat, cache, ai } = createService(
      () => optimizationReply([{ original: STORY_MESSAGE, optimized: OPTIMIZED_MESSAGE }]),
      { config: baseConfig({ autoApply: false, seamlessMode: false }) },
    );
    const result = await service.autoOptimizeAfterGeneration(1);
    expect(result.success).toBe(true);
    expect(result.applied).toBe(false);
    expect(result.requiresConfirmation).toBe(true);
    expect(result.optimizedContent).toBe(OPTIMIZED_MESSAGE);
    expect(chat.writes).toHaveLength(0);
    expect(cache.cacheStore.loadBase()).toBeNull();
    expect(cache.cacheStore.findProcessed('content_replacement', 'm1', 'chat-1')).toBeNull();
    expect(ai.calls).toHaveLength(1);

    const applied = await service.applyOptimization(1, result, { expected: service.captureTarget(1) });
    expect(applied.applied).toBe(true);
    expect(chat.messages[1].mes).toBe(OPTIMIZED_MESSAGE);
    expect(service.getOriginalContent(1)).toBe(STORY_MESSAGE);
  });

  it('records processed after a decision gate rejects and fail-opens on gate errors', async () => {
    const skipGate = fakeDecisionGate(() => ({ replace: false, choice: '不好', goodProbability: 0.2 }));
    const skippedSetup = createService(
      () => optimizationReply([{ original: STORY_MESSAGE, optimized: OPTIMIZED_MESSAGE }]),
      { config: baseConfig({ decisionGate: { enabled: true, threshold: 60 } }), decisionGate: skipGate.port },
    );
    const skipped = await skippedSetup.service.autoOptimizeAfterGeneration(1);
    expect(skipped.status).toBe('skipped');
    expect(skipped.skipReason).toBe('decision_gate');
    expect(skipped.success).toBe(true);
    expect(skipped.decisionGate?.replace).toBe(false);
    expect(skippedSetup.ai.calls).toHaveLength(0);
    expect(skipGate.calls).toHaveLength(1);
    expect((skipGate.calls[0].config as { threshold: number }).threshold).toBe(60);
    expect(skipGate.calls[0].text).toBe(STORY_MESSAGE);
    expect(skippedSetup.cache.cacheStore.findProcessed('content_replacement', 'm1', 'chat-1')).not.toBeNull();

    const duplicate = await skippedSetup.service.autoOptimizeAfterGeneration(1);
    expect(duplicate.skipReason).toBe('duplicate');
    expect(skipGate.calls).toHaveLength(1);

    const errorGate = fakeDecisionGate(() => {
      throw new Error('判定服务不可用');
    });
    const errorSetup = createService(
      () => optimizationReply([{ original: STORY_MESSAGE, optimized: OPTIMIZED_MESSAGE }]),
      { config: baseConfig({ decisionGate: { enabled: true } }), decisionGate: errorGate.port },
    );
    const failOpen = await errorSetup.service.autoOptimizeAfterGeneration(1);
    expect(failOpen.success).toBe(true);
    expect(failOpen.applied).toBe(true);
    expect(failOpen.decisionGate?.error).toBe('判定服务不可用');
    expect(errorSetup.chat.messages[1].mes).toBe(OPTIMIZED_MESSAGE);

    const disabledGate = fakeDecisionGate(() => ({ replace: false, disabled: true }));
    const disabledSetup = createService(
      () => optimizationReply([{ original: STORY_MESSAGE, optimized: OPTIMIZED_MESSAGE }]),
      { config: baseConfig({ decisionGate: { enabled: true } }), decisionGate: disabledGate.port },
    );
    const continued = await disabledSetup.service.autoOptimizeAfterGeneration(1);
    expect(continued.applied).toBe(true);
    expect(disabledSetup.ai.calls).toHaveLength(1);
  });

  it('aborts writeback cleanly when the floor changes during generation', async () => {
    const { service, chat, cache } = createService(
      () => {
        chat.messages[1].mes = '用户在生成期间改写了这一楼';
        return optimizationReply([{ original: STORY_MESSAGE, optimized: OPTIMIZED_MESSAGE }]);
      },
      { config: baseConfig() },
    );
    const result = await service.autoOptimizeAfterGeneration(1);
    expect(result.success).toBe(false);
    expect(result.status).toBe('error');
    expect(result.targetChanged).toBe(true);
    expect(result.applied).toBe(false);
    expect(result.error).toBe(OPTIMIZATION_TARGET_CHANGED_MESSAGE);
    expect(chat.messages[1].mes).toBe('用户在生成期间改写了这一楼');
    expect(chat.writes).toHaveLength(0);
    expect(cache.cacheStore.loadBase()).toBeNull();
    expect(cache.cacheStore.findProcessed('content_replacement', 'm1', 'chat-1')).toBeNull();
  });

  it('preserves an MVU tail appended during generation and records the live fingerprint', async () => {
    const tail = '\n\n<UpdateVariable>{"hp":5}</UpdateVariable>';
    const { service, chat, cache } = createService(
      () => {
        chat.messages[1].mes = STORY_MESSAGE + tail;
        return optimizationReply([{ original: STORY_MESSAGE, optimized: OPTIMIZED_MESSAGE }]);
      },
      { config: baseConfig() },
    );
    const result = await service.autoOptimizeAfterGeneration(1);
    expect(result.applied).toBe(true);
    expect(chat.messages[1].mes).toBe(OPTIMIZED_MESSAGE + tail);
    expect(chat.messages[1].extra?._acu_original_content).toBe(STORY_MESSAGE);
    const processed = cache.cacheStore.findProcessed('content_replacement', 'm1', 'chat-1');
    expect(processed?.contentHash).toBe(service.computeAutoContentHash(OPTIMIZED_MESSAGE + tail));
    expect(processed?.contentHash).toBe(service.computeAutoContentHash(OPTIMIZED_MESSAGE));

    const duplicate = await service.autoOptimizeAfterGeneration(1);
    expect(duplicate.skipReason).toBe('duplicate');
  });

  it('does not mark processed or snapshot when the write fails', async () => {
    const { service, chat, cache } = createService(
      () => optimizationReply([{ original: STORY_MESSAGE, optimized: OPTIMIZED_MESSAGE }]),
      { config: baseConfig() },
    );
    chat.failNextWrite();
    const result = await service.autoOptimizeAfterGeneration(1);
    expect(result.success).toBe(false);
    expect(result.applied).toBe(false);
    expect(result.error).toBe('正文优化结果写回失败');
    expect(chat.messages[1].mes).toBe(STORY_MESSAGE);
    expect(cache.cacheStore.findProcessed('content_replacement', 'm1', 'chat-1')).toBeNull();
    expect(cache.cacheStore.loadBase()).toBeNull();
  });

  it('undo removes the processed fingerprint so the floor can be auto-optimized again', async () => {
    const { service, chat, cache, ai } = createService(
      (messages) => {
        const prompt = messages.map((message) => message.content).join('\n');
        if (prompt.includes(STORY_MESSAGE)) {
          return optimizationReply([{ original: STORY_MESSAGE, optimized: OPTIMIZED_MESSAGE }]);
        }
        return optimizationReply([{ original: OPTIMIZED_MESSAGE, optimized: '再次优化后的内容' }]);
      },
      { config: baseConfig() },
    );
    await service.autoOptimizeAfterGeneration(1);
    expect(cache.cacheStore.findProcessed('content_replacement', 'm1', 'chat-1')).not.toBeNull();
    const undone = await service.undoOptimization(1);
    expect(undone.success).toBe(true);
    expect(undone.removedProcessedCount).toBe(1);
    expect(chat.messages[1].mes).toBe(STORY_MESSAGE);
    expect(cache.cacheStore.findProcessed('content_replacement', 'm1', 'chat-1')).toBeNull();
    const rerun = await service.autoOptimizeAfterGeneration(1);
    expect(rerun.applied).toBe(true);
    expect(ai.calls).toHaveLength(2);
    expect(chat.messages[1].mes).toBe(OPTIMIZED_MESSAGE);
  });
});

// ─── Parallel candidate comparison ──────────────────────────────────────────

async function waitUntil(condition: () => boolean, attempts = 100): Promise<void> {
  for (let index = 0; index < attempts; index += 1) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  throw new Error('waitUntil timed out');
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function parallelConfig(overrides: Partial<OptimizationConfigInput> = {}): OptimizationConfigInput {
  return baseConfig({
    promptGroup: [{ role: 'USER', content: 'STYLE_A $CONTENT', deletable: true }],
    promptPresets: [
      { name: '甲', promptGroup: [{ role: 'USER', content: 'STYLE_A $CONTENT', deletable: true }] },
      { name: '乙', promptGroup: [{ role: 'USER', content: 'STYLE_B $CONTENT', deletable: true }] },
    ],
    ...overrides,
  });
}

describe('compareCandidates', () => {
  it('runs named presets concurrently and returns metrics without writing back', async () => {
    const deferreds: Record<'STYLE_A' | 'STYLE_B', ReturnType<typeof deferred<string>>> = {
      STYLE_A: deferred<string>(),
      STYLE_B: deferred<string>(),
    };
    let inFlight = 0;
    let maxInFlight = 0;
    const { service, chat, cache, ai } = createService(
      async (messages) => {
        const style: 'STYLE_A' | 'STYLE_B' = messages.some((message) => message.content.includes('STYLE_A'))
          ? 'STYLE_A'
          : 'STYLE_B';
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        try {
          return await deferreds[style].promise;
        } finally {
          inFlight -= 1;
        }
      },
      { config: parallelConfig() },
    );

    const comparisonPromise = service.compareCandidates({
      messageIndex: 1,
      presetNames: ['甲', '乙'],
      concurrency: 2,
    });
    await waitUntil(() => ai.calls.length === 2);
    expect(maxInFlight).toBe(2);

    const replyA = optimizationReply([{ original: STORY_MESSAGE, optimized: '甲优化后的正文内容。' }], '甲总结');
    const replyB = optimizationReply([{ original: STORY_MESSAGE, optimized: '乙优化之后的正文内容更长一些。' }], '乙总结');
    deferreds.STYLE_A.resolve(replyA);
    deferreds.STYLE_B.resolve(replyB);
    const result = await comparisonPromise;

    expect(result.success).toBe(true);
    expect(result.status).toBe('ok');
    expect(result.candidates.map((candidate) => candidate.name)).toEqual(['甲', '乙']);
    const first = result.candidates[0];
    const second = result.candidates[1];
    expect(first.optimizedContent).toBe('甲优化后的正文内容。');
    expect(second.optimizedContent).toBe('乙优化之后的正文内容更长一些。');
    expect(first.metrics).toEqual({
      originalLength: STORY_MESSAGE.length,
      optimizedLength: '甲优化后的正文内容。'.length,
      characterDelta: '甲优化后的正文内容。'.length - STORY_MESSAGE.length,
      optimizationCount: 1,
      appliedCount: 1,
      failedCount: 0,
    });
    expect(second.metrics.characterDelta).toBe('乙优化之后的正文内容更长一些。'.length - STORY_MESSAGE.length);
    expect(first.result.summary).toBe('甲总结');
    expect(second.result.summary).toBe('乙总结');

    expect(chat.writes).toHaveLength(0);
    expect(chat.messages[1].mes).toBe(STORY_MESSAGE);
    expect(cache.cacheStore.loadBase()).toBeNull();
    expect(cache.cacheStore.findProcessed('content_replacement', 'm1', 'chat-1')).toBeNull();
  });

  it('supports explicit candidate prompt groups and per-candidate API presets', async () => {
    const { service, ai } = createService(
      () => optimizationReply([{ original: STORY_MESSAGE, optimized: OPTIMIZED_MESSAGE }]),
      { config: baseConfig() },
    );
    const result = await service.compareCandidates({
      content: STORY_MESSAGE,
      candidates: [
        {
          name: '候选一',
          apiPreset: 'api-a',
          promptGroup: [{ role: 'USER', content: 'A::$CONTENT', deletable: true }],
        },
        {
          name: '候选二',
          apiPreset: 'api-b',
          promptGroup: [{ role: 'USER', content: 'B::$CONTENT', deletable: true }],
        },
      ],
    });
    expect(result.success).toBe(true);
    expect(result.candidates.map((candidate) => candidate.name)).toEqual(['候选一', '候选二']);
    expect(ai.calls.map((call) => call.options.presetName).sort()).toEqual(['api-a', 'api-b']);
    const promptTexts = ai.calls.map((call) => call.messages[0].content);
    expect(promptTexts.some((text) => text === `A::${STORY_MESSAGE}`)).toBe(true);
    expect(promptTexts.some((text) => text === `B::${STORY_MESSAGE}`)).toBe(true);
  });

  it('uses the target message content and preceding user input from the chat', async () => {
    const targetContent = '目标楼层的正文内容需要被优化。';
    const { service, chat, ai } = createService(
      () => optimizationReply([{ original: targetContent, optimized: '目标楼层的正文内容优化好了。' }]),
      {
        messages: [userMessage('我要看冒险故事'), aiMessage(targetContent)],
        config: baseConfig({
          promptGroup: [{ role: 'USER', content: 'U8=$8\nCONTENT=$CONTENT', deletable: true }],
        }),
      },
    );
    const result = await service.compareCandidates({ messageIndex: 1 });
    expect(result.success).toBe(true);
    expect(result.candidates).toHaveLength(1);
    expect(result.candidates[0].name).toBe(DEFAULT_OPTIMIZATION_PRESET_NAME);
    expect(result.candidates[0].optimizedContent).toBe('目标楼层的正文内容优化好了。');
    expect(ai.calls[0].messages[0].content).toBe(`U8=我要看冒险故事\nCONTENT=${targetContent}`);
    expect(chat.writes).toHaveLength(0);
    expect(chat.messages[1].mes).toBe(targetContent);
  });

  it('reports unknown presets as failed candidates without calling the AI', async () => {
    const { service, ai } = createService(
      () => optimizationReply([{ original: STORY_MESSAGE, optimized: OPTIMIZED_MESSAGE }]),
      { config: baseConfig() },
    );
    const result = await service.compareCandidates({ content: STORY_MESSAGE, presetNames: ['不存在'] });
    expect(result.success).toBe(false);
    expect(result.status).toBe('error');
    expect(result.candidates).toHaveLength(1);
    expect(result.candidates[0].result.success).toBe(false);
    expect(result.candidates[0].error).toContain('未找到正文优化预设');
    expect(ai.calls).toHaveLength(0);
  });

  it('cancels an already-aborted comparison and cancels in-flight candidates via service.cancel', async () => {
    const abortedController = new AbortController();
    abortedController.abort('停止对比');
    const idle = createService(
      () => optimizationReply([]),
      { config: parallelConfig() },
    );
    const preAborted = await idle.service.compareCandidates({
      content: STORY_MESSAGE,
      presetNames: ['甲'],
      signal: abortedController.signal,
    });
    expect(preAborted.cancelled).toBe(true);
    expect(preAborted.status).toBe('cancelled');
    expect(preAborted.cancelReason).toBe('停止对比');
    expect(preAborted.candidates).toEqual([]);
    expect(idle.ai.calls).toHaveLength(0);

    const pending = createService(
      (_messages, options) =>
        new Promise<string>((_resolve, reject) => {
          if (options.signal?.aborted) {
            reject(createAbortError('aborted'));
            return;
          }
          options.signal?.addEventListener('abort', () => reject(createAbortError('aborted')));
        }),
      { config: parallelConfig() },
    );
    const comparisonPromise = pending.service.compareCandidates({
      content: STORY_MESSAGE,
      presetNames: ['甲', '乙'],
    });
    await waitUntil(() => pending.ai.calls.length === 2);
    const cancelOutcome = pending.service.cancel('取消候选');
    expect(cancelOutcome.abortedRuns).toBe(1);
    const cancelled = await comparisonPromise;
    expect(cancelled.cancelled).toBe(true);
    expect(cancelled.status).toBe('cancelled');
    expect(cancelled.cancelReason).toBe('取消候选');
    expect(cancelled.candidates).toHaveLength(2);
    expect(cancelled.candidates.every((candidate) => candidate.result.cancelled === true)).toBe(true);
    expect(pending.service.getActiveRunCount()).toBe(0);
  });

  it('fails cleanly when messageIndex is missing from the chat', async () => {
    const { service, ai } = createService(
      () => optimizationReply([]),
      { config: parallelConfig(), messages: [userMessage()] },
    );
    const result = await service.compareCandidates({ messageIndex: 5 });
    expect(result.success).toBe(false);
    expect(result.status).toBe('error');
    expect(result.error).toBe('消息不存在');
    expect(ai.calls).toHaveLength(0);
  });
});

// ─── Abort, cancellation & progress ─────────────────────────────────────────

function abortAwarePendingAi() {
  return (_messages: OptimizationAiMessage[], options: OptimizationAiCompletionOptions) =>
    new Promise<string>((_resolve, reject) => {
      if (options.signal?.aborted) {
        reject(createAbortError('aborted'));
        return;
      }
      options.signal?.addEventListener('abort', () => reject(createAbortError('aborted')));
    });
}

describe('cancellation and abort handling', () => {
  it('returns a cancelled result when the external AbortSignal fires during the AI call', async () => {
    const controller = new AbortController();
    const { service, ai } = createService(abortAwarePendingAi(), { config: baseConfig() });
    const run = service.optimizeContent({
      content: STORY_MESSAGE,
      config: baseConfig(),
      signal: controller.signal,
    });
    await waitUntil(() => ai.calls.length === 1);
    expect(service.isRunning()).toBe(true);
    expect(service.getActiveRunCount()).toBe(1);

    controller.abort('手动停止');
    const result = await run;
    expect(result.success).toBe(false);
    expect(result.cancelled).toBe(true);
    expect(result.status).toBe('cancelled');
    expect(result.cancelReason).toBe('手动停止');
    expect(result.error).toBe('手动停止');
    expect(service.isRunning()).toBe(false);
    expect(service.getActiveRunCount()).toBe(0);
  });

  it('service.cancel aborts every active run and tracked external request', async () => {
    const { service, ai } = createService(abortAwarePendingAi(), { config: baseConfig() });
    const tracked = service.trackAbort();
    expect(tracked.signal.aborted).toBe(false);
    const run = service.optimizeContent({ content: STORY_MESSAGE, config: baseConfig() });
    await waitUntil(() => ai.calls.length === 1);

    const outcome = service.cancel('紧急停止');
    expect(outcome).toEqual({ cancelled: true, reason: '紧急停止', abortedRuns: 1 });
    expect(tracked.signal.aborted).toBe(true);
    tracked.release();

    const result = await run;
    expect(result.cancelled).toBe(true);
    expect(result.cancelReason).toBe('紧急停止');
    expect(result.status).toBe('cancelled');
    expect(service.getActiveRunCount()).toBe(0);
  });

  it('short-circuits an already-aborted signal without calling the AI', async () => {
    const controller = new AbortController();
    controller.abort('已取消');
    const { service, ai } = createService(abortAwarePendingAi(), { config: baseConfig() });
    const result = await service.optimizeContent({
      content: STORY_MESSAGE,
      config: baseConfig(),
      signal: controller.signal,
    });
    expect(result.cancelled).toBe(true);
    expect(result.status).toBe('cancelled');
    expect(result.cancelReason).toBe('已取消');
    expect(ai.calls).toHaveLength(0);
    expect(service.getActiveRunCount()).toBe(0);
  });

  it('observes abort during retry backoff without issuing another request', async () => {
    const controller = new AbortController();
    const sleeps: number[] = [];
    const { service, ai } = createService(
      () => {
        throw new Error('网络错误');
      },
      {
        config: baseConfig({ retryCount: 2 }),
        sleep: async (ms) => {
          sleeps.push(ms);
          controller.abort('等待中取消');
        },
      },
    );
    const result = await service.optimizeContent({
      content: STORY_MESSAGE,
      config: baseConfig({ retryCount: 2 }),
      signal: controller.signal,
    });
    expect(result.cancelled).toBe(true);
    expect(result.cancelReason).toBe('等待中取消');
    expect(ai.calls).toHaveLength(1);
    expect(sleeps).toEqual([1000]);
  });

  it('leaves no partial writeback when auto optimization is aborted', async () => {
    const controller = new AbortController();
    const { service, chat, cache, ai } = createService(abortAwarePendingAi(), { config: baseConfig() });
    const run = service.autoOptimizeAfterGeneration(1, { signal: controller.signal });
    await waitUntil(() => ai.calls.length === 1);
    controller.abort('取消自动优化');
    const result = await run;
    expect(result.cancelled).toBe(true);
    expect(result.cancelReason).toBe('取消自动优化');
    expect(chat.writes).toHaveLength(0);
    expect(chat.messages[1].mes).toBe(STORY_MESSAGE);
    expect(cache.cacheStore.loadBase()).toBeNull();
    expect(cache.cacheStore.findProcessed('content_replacement', 'm1', 'chat-1')).toBeNull();
  });

  it('isolates concurrent runs so aborting one does not cancel the other', async () => {
    const deferredB = deferred<string>();
    let callCount = 0;
    const { service, ai } = createService(
      (_messages, options) => {
        callCount += 1;
        if (callCount === 1) {
          return new Promise<string>((_resolve, reject) => {
            options.signal?.addEventListener('abort', () => reject(createAbortError('aborted')));
          });
        }
        return deferredB.promise;
      },
      { config: baseConfig() },
    );
    const controllerA = new AbortController();
    const runA = service.optimizeContent({ content: '第一段正文内容。', config: baseConfig(), signal: controllerA.signal });
    const runB = service.optimizeContent({ content: '第二段正文内容。', config: baseConfig() });
    await waitUntil(() => ai.calls.length === 2);

    controllerA.abort('只停止A');
    const resultA = await runA;
    expect(resultA.cancelled).toBe(true);
    expect(resultA.cancelReason).toBe('只停止A');
    expect(service.getActiveRunCount()).toBe(1);

    deferredB.resolve(optimizationReply([{ original: '第二段正文内容。', optimized: '第二段优化内容。' }]));
    const resultB = await runB;
    expect(resultB.success).toBe(true);
    expect(resultB.optimizedContent).toBe('第二段优化内容。');
    expect(service.getActiveRunCount()).toBe(0);
  });

  it('handles cache helper edge cases fail-open', () => {
    const { service, cache } = createService(() => optimizationReply([]), { config: baseConfig() });
    expect(service.computeAutoContentHash('故事<UpdateVariable>{"a":1}</UpdateVariable>')).toBe(
      service.computeAutoContentHash('故事'),
    );
    expect(service.shouldSkipDuplicateAutoOptimization(null, '内容')).toBe(false);
    expect(service.shouldSkipDuplicateAutoOptimization('m1', '')).toBe(false);
    expect(service.shouldSkipDuplicateAutoOptimization('m1', '内容')).toBe(false);
    expect(service.recordAutoOptimizationProcessed({ messageId: null, content: '内容' })).toBeNull();
    expect(service.recordAutoOptimizationProcessed({ messageId: 'm1', content: '' })).toBeNull();
    const recorded = service.recordAutoOptimizationProcessed({ messageIndex: 2, messageId: 'm2', content: '新内容', chatKey: 'chat-1' });
    expect(recorded?.contentHash).toBe(service.computeAutoContentHash('新内容'));
    expect(service.shouldSkipDuplicateAutoOptimization('m2', '新内容')).toBe(true);
    expect(cache.cacheStore.loadProcessed('content_replacement')).toHaveLength(1);
  });
});

describe('progress events', () => {
  it('emits ordered lifecycle events with consistent runId and timestamps', async () => {
    const events: OptimizationProgressEvent[] = [];
    const { service } = createService(
      () => optimizationReply([{ original: STORY_MESSAGE, optimized: OPTIMIZED_MESSAGE }]),
      { config: baseConfig() },
    );
    const result = await service.optimizeContent({
      content: STORY_MESSAGE,
      config: baseConfig(),
      onProgress: (event) => events.push(event),
    });
    expect(result.success).toBe(true);
    const types = events.map((event) => event.type);
    expect(types).toEqual(expect.arrayContaining([
      'started',
      'loop-started',
      'request-attempt',
      'response-received',
      'parsed',
      'completed',
    ]));
    expect(types.indexOf('started')).toBeLessThan(types.indexOf('loop-started'));
    expect(types.indexOf('loop-started')).toBeLessThan(types.indexOf('request-attempt'));
    expect(types.indexOf('parsed')).toBeLessThan(types.indexOf('completed'));
    expect(events.every((event) => typeof event.timestamp === 'number' && event.runId === result.runId)).toBe(true);
    expect(events.find((event) => event.type === 'parsed')?.optimizationCount).toBe(1);
    expect(events.find((event) => event.type === 'parsed')?.loop).toBe(1);
    expect(events.find((event) => event.type === 'parsed')?.totalLoops).toBe(1);
    expect(events.find((event) => event.type === 'completed')?.status).toBe('ok');
  });

  it('notifies subscribed listeners, isolates listener errors and supports unsubscribe', async () => {
    const seen: OptimizationProgressEventType[] = [];
    const { service } = createService(
      () => optimizationReply([{ original: STORY_MESSAGE, optimized: OPTIMIZED_MESSAGE }]),
      {
        config: baseConfig(),
        progressListeners: [
          () => {
            throw new Error('监听器异常');
          },
        ],
      },
    );
    const unsubscribe = service.onProgress((event) => seen.push(event.type));
    const result = await service.optimizeMessage(1, { apply: true });
    expect(result.applied).toBe(true);
    expect(seen).toContain('applied');
    expect(seen).toContain('completed');

    const completedBefore = seen.filter((type) => type === 'completed').length;
    unsubscribe();
    await service.optimizeMessage(1);
    expect(seen.filter((type) => type === 'completed')).toHaveLength(completedBefore);
  });
});


