import { describe, expect, it, vi } from 'vitest';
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
  createDefaultContentOptimizationSettings,
  interpolateOptimizationTemplate,
  normalizeContentOptimizationSettings,
  parseOptimizationPatches,
  runContentOptimization,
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
