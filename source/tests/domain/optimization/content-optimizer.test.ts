import { describe, expect, it, vi } from 'vitest';
import type { ColumnInfo, ISqliteEngine } from '@core/contracts';
import { createEmptySheet, type TableCatalog, type TableSheet } from '@core/table-model';
import type { AiCompletionRequest, AiCompletionResult, IAiGateway } from '@domain/contracts';
import {
  DEFAULT_CONTENT_OPTIMIZATION_PROMPT_GROUP,
  DEFAULT_MIN_CONTENT_LENGTH,
  DEFAULT_OPTIMIZATION_CACHE_SIZE,
  DEFAULT_OPTIMIZATION_PARALLEL_COUNT,
  MAX_OPTIMIZATION_LOOP_COUNT,
  MAX_OPTIMIZATION_PARALLEL_COUNT,
  OptimizationCache,
  applyContextTagFilters,
  applyOptimizationPatchesWithStats,
  createDefaultContentOptimizationSettings,
  createOptimizationTemplateGuard,
  extractKeywords,
  findParagraphMatch,
  interpolateOptimizationTemplate,
  normalizeContentOptimizationSettings,
  parseOptimizationPatches,
  removePunctuation,
  runContentOptimization,
  stripMvuUpdateBlocks,
  syncOptimizationCountLine,
  trimPunctuation,
} from '@domain/optimization/content-optimizer';

function createMockAiGateway(
  completeImpl: (request: AiCompletionRequest) => Promise<AiCompletionResult>,
): IAiGateway {
  return {
    complete: vi.fn(completeImpl),
    testConnection: vi.fn(async () => ({ ok: true, latencyMs: 1, model: 'test-model' })),
    fetchOpencodeGoUsage: vi.fn(async () => null),
    getCallLogs: vi.fn(() => []),
    clearCallLogs: vi.fn(),
    dispose: vi.fn(),
  };
}

function makeCompletionResult(content: string, model = 'opt-model'): AiCompletionResult {
  return {
    content,
    model,
    protocol: 'openai',
    durationMs: 15,
    logId: 'log-opt',
  };
}

describe('content optimization settings', () => {
  it('returns d681465c-aligned defaults (autoApply: true, minContentLength: 100, parallelCount: 1, full promptGroup)', () => {
    const defaults = createDefaultContentOptimizationSettings();
    expect(defaults.enabled).toBe(false);
    expect(defaults.autoApply).toBe(true);
    expect(defaults.parallelCount).toBe(DEFAULT_OPTIMIZATION_PARALLEL_COUNT);
    expect(defaults.parallelCount).toBe(1);
    expect(defaults.parallelMode).toBe(false);
    expect(defaults.minContentLength).toBe(DEFAULT_MIN_CONTENT_LENGTH);
    expect(defaults.minContentLength).toBe(100);
    expect(defaults.promptGroup).toHaveLength(DEFAULT_CONTENT_OPTIMIZATION_PROMPT_GROUP.length);

    // parallelMode MUST NOT mutate parallelCount to 2!
    const normalized = normalizeContentOptimizationSettings({
      enabled: true,
      parallelMode: true,
      minContentLength: -5,
      presetId: '  preset-polish  ',
      decisionGate: { enabled: true, timeoutMs: 2500 },
    });
    expect(normalized.parallelMode).toBe(true);
    expect(normalized.parallelCount).toBe(1);
    expect(normalized.minContentLength).toBe(0);
    expect(normalized.presetId).toBe('preset-polish');

    const clampedHigh = normalizeContentOptimizationSettings({ parallelCount: 99 });
    expect(clampedHigh.parallelCount).toBe(MAX_OPTIMIZATION_PARALLEL_COUNT);
  });

  it('accepts extract/exclude rules as UI-saved arrays AND as strings (W2-E P0-4)', () => {
    const fromArrays = normalizeContentOptimizationSettings({
      extractRules: [{ start: '<content>', end: '</content>' }, { start: ' ', end: ' ' }],
      excludeRules: [{ start: '<tableEdit>', end: '</tableEdit>' }],
      loopCount: 10,
    });
    expect(JSON.parse(fromArrays.extractRules ?? '[]')).toEqual([{ start: '<content>', end: '</content>' }]);
    expect(JSON.parse(fromArrays.excludeRules ?? '[]')).toEqual([{ start: '<tableEdit>', end: '</tableEdit>' }]);
    expect(fromArrays.loopCount).toBe(MAX_OPTIMIZATION_LOOP_COUNT);

    const fromString = normalizeContentOptimizationSettings({
      extractRules: 'START||END',
      excludeRules: JSON.stringify([{ start: '<x>', end: '</x>' }]),
    });
    expect(JSON.parse(fromString.extractRules ?? '[]')).toEqual([{ start: 'START', end: 'END' }]);
    expect(JSON.parse(fromString.excludeRules ?? '[]')).toEqual([{ start: '<x>', end: '</x>' }]);

    const clampedLoop = normalizeContentOptimizationSettings({ loopCount: 99 });
    expect(clampedLoop.loopCount).toBe(MAX_OPTIMIZATION_LOOP_COUNT);
  });

  it('applyContextTagFilters uses last-match extraction + full exclusion removal', () => {
    const settings = normalizeContentOptimizationSettings({
      extractTags: 'content',
      excludeTags: 'secret',
    });
    const text = '<content>first</content> middle <content>last</content> <secret>gone</secret> tail';
    // No explicit extractRules => legacy extractTags fallback, last <content> only.
    expect(applyContextTagFilters(text, settings)).toBe('<content>last</content>');
  });
});

describe('OptimizationCache', () => {
  it('stores, gets, pops, clears, and evicts least-recently-used entries', () => {
    const cache = new OptimizationCache(3);
    cache.set('m1', 'orig-1');
    cache.set('m2', 'orig-2');
    cache.set('m3', 'orig-3');
    expect(cache.size).toBe(3);

    expect(cache.get('m1')).toBe('orig-1');
    cache.set('m4', 'orig-4');

    expect(cache.size).toBe(3);
    expect(cache.has('m2')).toBe(false);
    expect(cache.has('m1')).toBe(true);
    expect(cache.pop('m3')).toBe('orig-3');
    expect(cache.pop('m3')).toBeNull();

    cache.clear();
    expect(cache.size).toBe(0);
  });

  it('defaults to 100 entries and handles maxSize 0 cleanly', () => {
    const cache = new OptimizationCache();
    for (let i = 0; i < DEFAULT_OPTIMIZATION_CACHE_SIZE + 5; i += 1) {
      cache.set(`msg-${i}`, `content-${i}`);
    }
    expect(cache.size).toBe(DEFAULT_OPTIMIZATION_CACHE_SIZE);
    expect(cache.has('msg-0')).toBe(false);
    expect(cache.has('msg-5')).toBe(true);

    const zeroCache = new OptimizationCache(0);
    zeroCache.set('a', 'b');
    expect(zeroCache.size).toBe(0);
  });

  it('isolates originals by (chatId, messageId) and setIfAbsent never overwrites the first original', () => {
    const cache = new OptimizationCache();
    cache.setForChat('chatA', '0', 'A floor three original');
    cache.setForChat('chatB', '0', 'B floor three original');
    expect(cache.getForChat('chatA', '0')).toBe('A floor three original');
    expect(cache.getForChat('chatB', '0')).toBe('B floor three original');
    expect(cache.get('0')).toBeNull();

    // First-original-wins: optimizing already-optimized text must not replace the base.
    expect(cache.setIfAbsent('0', 'SHOULD NOT WIN', 'chatA')).toBe(false);
    expect(cache.getForChat('chatA', '0')).toBe('A floor three original');
    expect(cache.setIfAbsent('1', 'A floor four original', 'chatA')).toBe(true);

    cache.clearChat('chatA');
    expect(cache.getForChat('chatA', '0')).toBeNull();
    expect(cache.getForChat('chatB', '0')).toBe('B floor three original');
  });
});

describe('runContentOptimization', () => {
  it('returns disabled when feature is off and skipped_by_gate when below min length', async () => {
    const cache = new OptimizationCache();
    const aiGateway = createMockAiGateway(async () => makeCompletionResult('rewritten'));

    const disabledResult = await runContentOptimization({
      messageId: 'm1',
      content: 'Long enough text to be optimized normally.',
      settings: createDefaultContentOptimizationSettings(),
      aiGateway,
      cache,
    });
    expect(disabledResult.status).toBe('disabled');
    expect(aiGateway.complete).not.toHaveBeenCalled();

    const shortResult = await runContentOptimization({
      messageId: 'm2',
      content: 'Too short',
      settings: {
        ...createDefaultContentOptimizationSettings(),
        enabled: true,
        minContentLength: 20,
      },
      aiGateway,
      cache,
    });
    expect(shortResult.status).toBe('skipped_by_gate');
    expect(shortResult.gateOutcome?.reason).toBe('below_min_length');
    expect(aiGateway.complete).not.toHaveBeenCalled();
  });

  it('skips optimization when decision gate returns NO and does not cache original', async () => {
    const cache = new OptimizationCache();
    const aiGateway = createMockAiGateway(async () => makeCompletionResult('NO: already great'));

    const result = await runContentOptimization({
      messageId: 'm-skip',
      content: 'This message is already crisp and evocative in every way.',
      settings: {
        ...createDefaultContentOptimizationSettings(),
        enabled: true,
        minContentLength: 10,
        decisionGate: {
          ...createDefaultContentOptimizationSettings().decisionGate,
          enabled: true,
          provider: 'default_preset',
        },
      },
      aiGateway,
      cache,
    });

    expect(result.status).toBe('skipped_by_gate');
    expect(result.gateOutcome?.shouldOptimize).toBe(false);
    expect(result.candidates).toHaveLength(0);
    expect(cache.has('m-skip')).toBe(false);
    expect(aiGateway.complete).toHaveBeenCalledTimes(1);
  });

  it('applies structured JSON targeted replacements while protecting <UpdateVariable> and <thinking> blocks', async () => {
    const cache = new OptimizationCache();
    const aiGateway = createMockAiGateway(async () =>
      makeCompletionResult(
        JSON.stringify({
          optimizations: [
            {
              type: 'replace',
              original: '他走得很快。',
              plan: '增强画面感',
              optimized: '他的脚步急促地敲击着青石板。',
            },
          ],
          summary: '润色动作描写',
        }),
      ),
    );

    const original = '<thinking>内部思考不应被改动</thinking><content>夜幕降临。他走得很快。街角响起钟声。</content><UpdateVariable>gold=10</UpdateVariable>';
    const result = await runContentOptimization({
      messageId: 'm-json',
      content: original,
      bypassGate: true,
      settings: {
        ...createDefaultContentOptimizationSettings(),
        enabled: true,
        minContentLength: 10,
        extractTags: 'content',
      },
      aiGateway,
      cache,
    });

    expect(result.status).toBe('ok');
    expect(result.selectedContent).toBe(
      '<thinking>内部思考不应被改动</thinking><content>夜幕降临。他的脚步急促地敲击着青石板。街角响起钟声。</content><UpdateVariable>gold=10</UpdateVariable>',
    );
    expect(cache.get('m-json')).toBe(original);
  });

  it('generates parallel candidates, bypasses gate when requested, and caches original before returning', async () => {
    const cache = new OptimizationCache();
    let inFlight = 0;
    let peakInFlight = 0;
    let callSeq = 0;

    const aiGateway = createMockAiGateway(async (request) => {
      expect(request.namespace).toBe('content-replace');
      expect(request.role).toBe('optimization');
      expect(request.presetId).toBe('polish-v1');
      expect(request.expectJson).toBe(true);

      callSeq += 1;
      const id = callSeq;
      inFlight += 1;
      peakInFlight = Math.max(peakInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 15));
      inFlight -= 1;
      return makeCompletionResult(
        JSON.stringify({
          optimizations: [
            { type: 'replace', original: 'Original draft', plan: 'vary', optimized: `candidate-${id} draft` },
          ],
          summary: 'vary',
        }),
        `model-${id}`,
      );
    });

    const original = 'Original draft message that needs richer phrasing and smoother flow.';
    const result = await runContentOptimization({
      messageId: 'm-par',
      content: original,
      recentContext: 'Earlier dialogue turn.',
      bypassGate: true,
      settings: {
        ...createDefaultContentOptimizationSettings(),
        enabled: true,
        minContentLength: 10,
        parallelCount: 3,
        presetId: 'polish-v1',
        decisionGate: {
          ...createDefaultContentOptimizationSettings().decisionGate,
          enabled: true,
        },
      },
      aiGateway,
      cache,
    });

    expect(result.status).toBe('ok');
    expect(peakInFlight).toBe(3);
    expect(result.candidates).toHaveLength(3);
    expect(result.selectedContent).toBe('candidate-1 draft message that needs richer phrasing and smoother flow.');
    expect(result.appliedCount).toBe(1);
    expect(result.noChange).toBe(false);
    expect(cache.get('m-par')).toBe(original);
  });

  it('handles abort and AI errors gracefully with retryCount', async () => {
    const cache = new OptimizationCache();
    const controller = new AbortController();
    const slowGateway = createMockAiGateway(async () => {
      await new Promise((resolve) => setTimeout(resolve, 100));
      return makeCompletionResult('late');
    });

    const abortPromise = runContentOptimization({
      messageId: 'm-abort',
      content: 'This message is definitely long enough to optimize.',
      settings: { ...createDefaultContentOptimizationSettings(), enabled: true, minContentLength: 10 },
      aiGateway: slowGateway,
      cache,
      signal: controller.signal,
    });
    controller.abort();
    const aborted = await abortPromise;
    expect(aborted.status).toBe('aborted');
    expect(cache.has('m-abort')).toBe(false);

    const errorGateway = createMockAiGateway(async () => {
      throw new Error('rate limited');
    });
    const errored = await runContentOptimization({
      messageId: 'm-err',
      content: 'This message is definitely long enough to optimize.',
      retryDelayMs: 0,
      settings: {
        ...createDefaultContentOptimizationSettings(),
        enabled: true,
        minContentLength: 10,
        // Baseline semantics: retryCount is the TOTAL attempt count.
        retryCount: 2,
      },
      aiGateway: errorGateway,
      cache,
    });
    expect(errored.status).toBe('error');
    expect(errorGateway.complete).toHaveBeenCalledTimes(2);
    expect(errored.error).toContain('rate limited');
    expect(cache.has('m-err')).toBe(false);
  });

  it('REJECTS non-JSON / malformed / empty responses instead of writing raw garbage (W2-E P0-6)', async () => {
    const cache = new OptimizationCache();
    const settings = {
      ...createDefaultContentOptimizationSettings(),
      enabled: true,
      minContentLength: 10,
      retryCount: 2,
    };
    const content = 'This message is definitely long enough to optimize thoroughly.';

    for (const [label, reply] of [
      ['plain refusal text', '抱歉，我无法按照要求优化这段正文。'],
      ['malformed JSON', '{"optimizations": [{"original": "x", "optimized": "y" 완}'],
      ['empty response', '   '],
    ] as const) {
      const gateway = createMockAiGateway(async () => makeCompletionResult(reply));
      const result = await runContentOptimization({
        messageId: `m-bad-${label}`,
        content,
        settings,
        aiGateway: gateway,
        cache,
        retryDelayMs: 0,
        bypassGate: true,
      });
      expect(result.status, label).toBe('error');
      expect(result.selectedContent, label).toBeNull();
      expect(cache.has(`m-bad-${label}`), label).toBe(false);
      expect(gateway.complete, label).toHaveBeenCalledTimes(2);
    }
    expect(parseOptimizationPatches('抱歉，我无法优化。')).toBeNull();
    expect(parseOptimizationPatches('{"optimizations": []}')).toEqual([]);
  });

  it('reports noChange when the model proposes no optimizations and keeps the original cache (P2-3)', async () => {
    const cache = new OptimizationCache();
    const gateway = createMockAiGateway(async () =>
      makeCompletionResult(JSON.stringify({ optimizations: [], summary: '已经很好' })),
    );
    const content = 'This prose is already crisp and needs no changes at all.';
    const result = await runContentOptimization({
      messageId: 'm-noop',
      content,
      bypassGate: true,
      retryDelayMs: 0,
      settings: { ...createDefaultContentOptimizationSettings(), enabled: true, minContentLength: 10 },
      aiGateway: gateway,
      cache,
    });
    expect(result.status).toBe('ok');
    expect(result.noChange).toBe(true);
    expect(result.appliedCount).toBe(0);
    expect(result.selectedContent).toBe(content);
  });

  it('testMode runs even when disabled, bypasses min-length, and does not pollute the cache (P1-8)', async () => {
    const cache = new OptimizationCache();
    const gateway = createMockAiGateway(async () =>
      makeCompletionResult(
        JSON.stringify({
          optimizations: [{ type: 'replace', original: 'short draft', plan: 'x', optimized: 'short polished draft' }],
        }),
      ),
    );
    const result = await runContentOptimization({
      messageId: '__test__',
      content: 'a short draft here',
      testMode: true,
      retryDelayMs: 0,
      settings: createDefaultContentOptimizationSettings(), // enabled: false, minContentLength: 100
      aiGateway: gateway,
      cache,
    });
    expect(result.status).toBe('ok');
    expect(result.selectedContent).toBe('a short polished draft here');
    expect(cache.has('__test__')).toBe(false);
  });

  it('interpolates $1/$5/$6/$7/$8/$U/$C single-pass without re-scanning content (P1-6/P1-7)', () => {
    const out = interpolateOptimizationTemplate(
      'WB=$1 IDX=$5 PREV=$6 REC=$7 USER=$8 P=$U C=$C BODY=$CONTENT',
      'price is $1 and $5 and {{content}} literal',
      undefined,
      {
        worldbookText: 'world',
        summaryIndexText: 'summary',
        previousPlotHistory: 'prev',
        recentAiText: 'recent',
        userMessage: 'hello user',
        userPersona: 'persona',
        characterDescription: 'char',
      },
    );
    expect(out).toBe(
      'WB=world IDX=summary PREV=prev REC=recent USER=hello user P=persona C=char BODY=price is $1 and $5 and {{content}} literal',
    );
  });

  it('extracts the LAST <content> block when several are present (P2-5)', async () => {
    const cache = new OptimizationCache();
    const seenBodies: string[] = [];
    const gateway = createMockAiGateway(async (request) => {
      seenBodies.push(request.messages.map(m => m.content).join('\n'));
      return makeCompletionResult(
        JSON.stringify({
          optimizations: [{ type: 'replace', original: 'second block', plan: 'x', optimized: 'SECOND BLOCK' }],
        }),
      );
    });
    const original = '<content>first block</content><content>second block</content>';
    const result = await runContentOptimization({
      messageId: 'm-last',
      content: original,
      bypassGate: true,
      retryDelayMs: 0,
      settings: {
        ...createDefaultContentOptimizationSettings(),
        enabled: true,
        minContentLength: 10,
        extractTags: 'content',
      },
      aiGateway: gateway,
      cache,
    });
    expect(result.status).toBe('ok');
    expect(seenBodies[0]).toContain('second block');
    expect(seenBodies[0]).not.toContain('first block');
    expect(result.selectedContent).toBe('<content>first block</content><content>SECOND BLOCK</content>');
  });
});

describe('W7-A #26 fuzzy + keyword paragraph matching', () => {
  it('removes punctuation, extracts keywords, and trims span punctuation (d681465c helpers)', () => {
    expect(removePunctuation('他走得很快，脚步声！abc123')).toBe('他走得很快脚步声abc123');
    expect(extractKeywords('他走得很快脚步声回荡在巷子里', 5)).toHaveLength(5);
    expect(trimPunctuation('“你好。”')).toEqual({ trimmed: '你好', prefix: '“', suffix: '。”' });
    expect(trimPunctuation('你好')).toEqual({ trimmed: '你好', prefix: '', suffix: '' });
  });

  it('findParagraphMatch: exact first, then punctuation-stripped fuzzy, short text rejected', () => {
    expect(findParagraphMatch('走得很快', '他走得很快。')).toEqual({ start: 1, end: 5, method: '精确匹配' });

    const full = '他走得很快，脚步声回荡在巷子里。夜风穿过空无一人的长街，远处传来更声。';
    const fuzzy = findParagraphMatch('他走得很快脚步声回荡在巷子里', full);
    expect(fuzzy.start).toBe(0);
    expect(fuzzy.end).toBe('他走得很快，脚步声回荡在巷子里'.length);
    expect(fuzzy.method).toContain('关键词匹配');

    // Cleaned original below 10 chars never fuzzy-matches.
    expect(findParagraphMatch('他走得快', '他走，得快！后面还有很多正文内容继续展开。')).toEqual({
      start: -1,
      end: -1,
      method: null,
    });
    expect(findParagraphMatch('根本不存在的原文片段啊', '完全无关的正文内容在这里。')).toMatchObject({
      start: -1,
      end: -1,
    });
  });

  it('apply preserves original leading/trailing punctuation and never rewrites quotes', () => {
    const quoted = '他回头看了一眼，说：“她说‘别等我’。”';
    const appliedQuotes = applyOptimizationPatchesWithStats(quoted, [
      { type: 'replace', original: quoted, optimized: '他回头望了一眼，说：“她说‘别等我’。”' },
    ]);
    expect(appliedQuotes.content).toBe('他回头望了一眼，说：“她说‘别等我’。”');
    expect(appliedQuotes.appliedCount).toBe(1);

    const fuzzyText = '引言。他走得很快，脚步声回荡在巷子里。后续文字继续展开描写。';
    const appliedFuzzy = applyOptimizationPatchesWithStats(fuzzyText, [
      {
        type: 'replace',
        original: '他走得很快脚步声回荡在巷子里',
        optimized: '他的步子迈得飞快，脚步声在小巷里回荡',
      },
    ]);
    expect(appliedFuzzy.appliedCount).toBe(1);
    // The matched span excludes the trailing 。, which stays in place after the rewrite.
    expect(appliedFuzzy.content).toBe('引言。他的步子迈得飞快，脚步声在小巷里回荡。后续文字继续展开描写。');
  });
});

describe('W7-A #27 balanced-brace cleanup, salvage, and alias fields', () => {
  it('parses trailing-comma JSON and raw-newline string values', () => {
    expect(parseOptimizationPatches(
      '{"optimizations":[{"original":"a draft","optimized":"a polished","plan":"x",},],"summary":"s",}',
    )).toEqual([{ type: undefined, original: 'a draft', plan: 'x', optimized: 'a polished' }].map(item => ({
      ...(item.type !== undefined ? { type: item.type } : {}),
      original: item.original,
      plan: item.plan,
      optimized: item.optimized,
    })));

    const withRawNewline = '{"optimizations":[{"original":"line one\nline two","optimized":"changed","plan":"p"}]}';
    expect(parseOptimizationPatches(withRawNewline)).toEqual([
      { original: 'line one\nline two', plan: 'p', optimized: 'changed' },
    ]);
  });

  it('extracts the balanced object amid prose and braces inside strings', () => {
    const reply = '好的，这是结果：{"optimizations":[{"original":"含}括号的原文","optimized":"改写后文本","reason":"别名原因"}]} 后记 {} 说明';
    expect(parseOptimizationPatches(reply)).toEqual([
      { original: '含}括号的原文', plan: '别名原因', optimized: '改写后文本' },
    ]);
  });

  it('accepts every plan alias field', () => {
    for (const alias of ['plan', 'reason', 'strategy', 'description', 'note'] as const) {
      const reply = JSON.stringify({
        optimizations: [{ original: '原句在这里', optimized: '改句在这里', [alias]: `via-${alias}` }],
      });
      expect(parseOptimizationPatches(reply)?.[0]?.plan, alias).toBe(`via-${alias}`);
    }
  });

  it('salvages valid items from partially malformed JSON', () => {
    const broken = '{"optimizations":[{"original":"甲句原文","optimized":"乙句改写","strategy":"策略说明"},{bad json here}],"summary": broken}';
    expect(parseOptimizationPatches(broken)).toEqual([
      { type: 'replace', original: '甲句原文', plan: '策略说明', optimized: '乙句改写' },
    ]);
  });

  it('still rejects totally non-JSON garbage', () => {
    expect(parseOptimizationPatches('抱歉，我无法优化这段正文，真的很抱歉。')).toBeNull();
    expect(parseOptimizationPatches('}{')).toBeNull();
    expect(parseOptimizationPatches('{"foo": 1}')).toBeNull();
    expect(parseOptimizationPatches('')).toBeNull();
  });

  it('runContentOptimization applies trailing-comma JSON instead of failing', async () => {
    const cache = new OptimizationCache();
    const gateway = createMockAiGateway(async () => makeCompletionResult(
      '{"optimizations":[{"original":"needs polish","optimized":"polished","reason":"tighten",},]}',
    ));
    const result = await runContentOptimization({
      messageId: 'm-trailing',
      content: 'This draft needs polish badly.',
      bypassGate: true,
      retryDelayMs: 0,
      settings: { ...createDefaultContentOptimizationSettings(), enabled: true, minContentLength: 10 },
      aiGateway: gateway,
      cache,
    });
    expect(result.status).toBe('ok');
    expect(result.selectedContent).toBe('This draft polished badly.');
  });
});

describe('W7-A #28/#50 MVU stripping, no sent placeholders, overlap-protected write-back', () => {
  it('stripMvuUpdateBlocks removes all three MVU tags incl. unclosed tails', () => {
    expect(stripMvuUpdateBlocks('甲。<UpdateVariable>x</UpdateVariable>乙。\n\n<JSONPatch>[]</JSONPatch>'))
      .toBe('甲。\n乙。');
    expect(stripMvuUpdateBlocks('正文<VariableUpdate>abc</VariableUpdate>继续<updatevariable>未闭合尾巴'))
      .toBe('正文\n继续');
    expect(stripMvuUpdateBlocks('没有块的纯正文。')).toBe('没有块的纯正文。');
  });

  it('never sends internal placeholders or MVU content to the model, and preserves MVU on write-back', async () => {
    const cache = new OptimizationCache();
    const seen: string[] = [];
    const gateway = createMockAiGateway(async (request) => {
      seen.push(request.messages.map(m => m.content).join('\n'));
      return makeCompletionResult(JSON.stringify({
        optimizations: [{ type: 'replace', original: '他走得很快', plan: 'x', optimized: '他迈步如飞' }],
      }));
    });
    const original = '他走得很快。\n<UpdateVariable>gold=999</UpdateVariable>\n林荫道两旁花影摇曳。\n<VariableUpdate>hp=1</VariableUpdate>\n<JSONPatch>[{"op":"set"}]</JSONPatch>\n</content-tail';
    const content = `${original}他继续往前走。\n<UpdateVariable>未闭合变量尾巴`;
    const result = await runContentOptimization({
      messageId: 'm-mvu',
      content,
      bypassGate: true,
      retryDelayMs: 0,
      settings: { ...createDefaultContentOptimizationSettings(), enabled: true, minContentLength: 10 },
      aiGateway: gateway,
      cache,
    });
    expect(result.status).toBe('ok');
    expect(result.selectedContent).toBe(content.replace('他走得很快', '他迈步如飞'));
    const sent = seen.join('\n');
    expect(sent).not.toContain('__UDB_PROT');
    expect(sent).not.toContain('__UDB_GUARD');
    expect(sent).not.toContain('\u0000');
    expect(sent).not.toContain('gold=999');
    expect(sent).not.toContain('未闭合变量尾巴');
    expect(sent).not.toContain('"op"');
    expect(sent).toContain('林荫道两旁花影摇曳');
  });

  it('drops patches landing in protected tag spans (thinking) while applying prose patches', async () => {
    const cache = new OptimizationCache();
    const seen: string[] = [];
    const gateway = createMockAiGateway(async (request) => {
      seen.push(request.messages.map(m => m.content).join('\n'));
      return makeCompletionResult(JSON.stringify({
        optimizations: [
          { type: 'replace', original: '秘密思考原文', plan: 'bad', optimized: '被改写思考' },
          { type: 'replace', original: '他走得很快', plan: 'good', optimized: '他快步走着' },
        ],
      }));
    });
    const result = await runContentOptimization({
      messageId: 'm-think',
      content: '<thinking>秘密思考原文</thinking>他走得很快，步伐稳健有力。',
      bypassGate: true,
      retryDelayMs: 0,
      settings: { ...createDefaultContentOptimizationSettings(), enabled: true, minContentLength: 10 },
      aiGateway: gateway,
      cache,
    });
    expect(result.status).toBe('ok');
    expect(result.selectedContent).toBe('<thinking>秘密思考原文</thinking>他快步走着，步伐稳健有力。');
    expect(result.appliedCount).toBe(1);
    // Thinking text is visible to the model (not placeholder-masked), just write-protected.
    expect(seen.join('\n')).toContain('秘密思考原文');
    expect(seen.join('\n')).not.toContain('__UDB_PROT');
  });

  it('guard tokens carry per-call random collision-checked nonces, never a fixed constant', () => {
    const reserved = '模板 __UDB_GUARD_probe_0__ 预置碰撞文本';
    const guardA = createOptimizationTemplateGuard([reserved]);
    const tokenA = guardA.protect('不可信正文甲');
    const tokenB = guardA.protect('不可信正文乙');
    expect(tokenA).not.toBe(tokenB);
    expect(tokenA).not.toContain('__UDB_PROT');
    expect(reserved).not.toContain(tokenA);
    expect(guardA.restore(`前${tokenA}中${tokenB}后`)).toBe('前不可信正文甲中不可信正文乙后');

    const guardB = createOptimizationTemplateGuard([reserved]);
    const tokenC = guardB.protect('不可信正文甲');
    expect(tokenC).not.toBe(tokenA);
  });
});

function buildOptimizationTestCatalog(): TableCatalog {
  const sheet = createEmptySheet({
    uid: 'sheet_chars',
    name: '角色表',
    headers: ['row_id', '姓名', '阵营', '生命值'],
    orderNo: 1,
    ddl: `CREATE TABLE juesebiao ( -- 角色表
      row_id INTEGER PRIMARY KEY, -- 行号
      xing_ming TEXT, -- 姓名
      zhen_ying TEXT, -- 阵营
      sheng_ming_zhi INTEGER, -- 生命值
      hp INTEGER -- 生命值
    );`,
  });
  sheet.content.push([1, '爱丽丝', '友方', 120]);
  return {
    mate: {
      type: 'chatSheets',
      version: 1,
      updateConfigUiSentinel: -1,
      globalInjectionConfig: {
        readableEntryPlacement: { position: 'at_depth_as_system', depth: 2, order: 100 },
        wrapperPlacement: { position: 'at_depth_as_system', depth: 2, order: 99 },
      },
    },
    sheet_chars: sheet as TableSheet,
  };
}

describe('W7-A #29 dynamic template evaluation + count-line sync', () => {
  it('syncs any configured count range to maxOptimizations', () => {
    expect(syncOptimizationCountLine('优化项数量：1-10个', 3)).toBe('优化项数量：1-3个');
    expect(syncOptimizationCountLine('优化项数量：1-5个\n只输出需要的部分', 3)).toContain('优化项数量：1-3个');
    expect(syncOptimizationCountLine('没有数量行', 3)).toBe('没有数量行');
  });

  it('evaluates <random>/<calc>/<max>/<min>, {[sql...]}, and <if> in the prompt; content stays literal', async () => {
    const cache = new OptimizationCache();
    const seen: string[] = [];
    const gateway = createMockAiGateway(async (request) => {
      seen.push(request.messages.map(m => m.content).join('\n'));
      return makeCompletionResult(JSON.stringify({
        optimizations: [{ type: 'replace', original: '的字面标签需要保留', plan: 'x', optimized: '的字面标签已被优化' }],
      }));
    });

    const engine: ISqliteEngine = {
      isOpen: true,
      init: async (): Promise<void> => undefined,
      open: async (): Promise<void> => undefined,
      exportBytes: (): Uint8Array => new Uint8Array(),
      query: vi.fn(() => ({ columns: ['xing_ming'], values: [['爱丽丝']] })),
      run: (): { changes: number } => ({ changes: 0 }),
      runBatch: (): { totalChanges: number; statementsExecuted: number } => ({ totalChanges: 0, statementsExecuted: 0 }),
      transaction: <T>(fn: () => T): T => fn(),
      getTableNames: (): string[] => ['juesebiao'],
      getTableColumns: (): ColumnInfo[] => [],
      tableExists: (): boolean => true,
      close: (): void => undefined,
      dispose: (): void => undefined,
    };
    const queryFn = vi.mocked(engine.query);

    const result = await runContentOptimization({
      messageId: 'm-tpl',
      content: '正文含<random min="1" max="1"/>与<if seed="战斗">内层</if>的字面标签需要保留。',
      bypassGate: true,
      retryDelayMs: 0,
      rng: () => 0,
      sqliteEngine: engine,
      catalog: buildOptimizationTestCatalog(),
      seedContent: '进入战斗面对敌人',
      settings: {
        ...createDefaultContentOptimizationSettings(),
        enabled: true,
        minContentLength: 10,
        maxOptimizations: 3,
        promptGroup: [
          { role: 'system', content: '你是文本优化助手。优化项数量：1-10个。' },
          {
            role: 'user',
            content: '随机=<random min="5" max="5"/> 计算=<calc id="total" expr="2+3"/>total=$calc:total 最大=<max id="mx" values="3,9,5"/>mx=$max:mx 条件=<if seed="战斗">FIGHT<else>PEACE</if> 姓名={[sql "SELECT 姓名 FROM 角色表 WHERE row_id = 1"]} 正文：$CONTENT',
          },
        ],
      },
      aiGateway: gateway,
      cache,
    });

    expect(result.status).toBe('ok');
    expect(result.selectedContent).toContain('的字面标签已被优化');
    const sent = seen.join('\n');
    expect(sent).toContain('优化项数量：1-3个');
    expect(sent).toContain('随机=5');
    expect(sent).toContain('total=5');
    expect(sent).toContain('mx=9');
    expect(sent).toContain('条件=FIGHT');
    expect(sent).not.toContain('PEACE');
    expect(sent).toContain('姓名=爱丽丝');
    expect(queryFn).toHaveBeenCalled();
    expect(sent).not.toContain('{[sql');
    expect(sent).not.toContain('<calc');
    expect(sent).not.toContain('__UDB_GUARD');
    // The content's own template-looking tags are literal text, never evaluated.
    expect(sent).toContain('<random min="1" max="1"/>');
    expect(sent).toContain('<if seed="战斗">内层</if>');
  });
});
