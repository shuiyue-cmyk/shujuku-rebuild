import { describe, expect, it, vi } from 'vitest';
import type { AiCompletionRequest, AiCompletionResult, IAiGateway } from '@domain/contracts';
import {
  DEFAULT_MIN_CONTENT_LENGTH,
  DEFAULT_OPTIMIZATION_CACHE_SIZE,
  DEFAULT_OPTIMIZATION_PARALLEL_COUNT,
  MAX_OPTIMIZATION_PARALLEL_COUNT,
  OptimizationCache,
  createDefaultContentOptimizationSettings,
  normalizeContentOptimizationSettings,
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
  it('returns defaults and normalizes fields cleanly', () => {
    const defaults = createDefaultContentOptimizationSettings();
    expect(defaults.enabled).toBe(false);
    expect(defaults.parallelCount).toBe(DEFAULT_OPTIMIZATION_PARALLEL_COUNT);
    expect(defaults.minContentLength).toBe(DEFAULT_MIN_CONTENT_LENGTH);

    const normalized = normalizeContentOptimizationSettings({
      enabled: true,
      autoApply: true,
      parallelCount: 99,
      minContentLength: -5,
      presetId: '  preset-polish  ',
      decisionGate: { enabled: true, timeoutMs: 2500 },
    });

    expect(normalized.enabled).toBe(true);
    expect(normalized.autoApply).toBe(true);
    expect(normalized.parallelCount).toBe(MAX_OPTIMIZATION_PARALLEL_COUNT);
    expect(normalized.minContentLength).toBe(0);
    expect(normalized.presetId).toBe('preset-polish');
    expect(normalized.decisionGate.enabled).toBe(true);
    expect(normalized.decisionGate.timeoutMs).toBe(2500);
  });
});

describe('OptimizationCache', () => {
  it('stores, gets, pops, clears, and evicts least-recently-used entries', () => {
    const cache = new OptimizationCache(3);
    cache.set('m1', 'orig-1');
    cache.set('m2', 'orig-2');
    cache.set('m3', 'orig-3');
    expect(cache.size).toBe(3);

    // Touch m1 so m2 becomes least recently used
    expect(cache.get('m1')).toBe('orig-1');
    cache.set('m4', 'orig-4');

    expect(cache.size).toBe(3);
    expect(cache.has('m2')).toBe(false);
    expect(cache.get('m2')).toBeNull();
    expect(cache.has('m1')).toBe(true);
    expect(cache.has('m3')).toBe(true);
    expect(cache.has('m4')).toBe(true);

    // Pop removes entry for undo restore
    expect(cache.pop('m3')).toBe('orig-3');
    expect(cache.has('m3')).toBe(false);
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
    expect(cache.has('msg-4')).toBe(false);
    expect(cache.has('msg-5')).toBe(true);

    const zeroCache = new OptimizationCache(0);
    zeroCache.set('a', 'b');
    expect(zeroCache.size).toBe(0);
    expect(zeroCache.get('a')).toBeNull();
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
        decisionGate: {
          ...createDefaultContentOptimizationSettings().decisionGate,
          enabled: true,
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

  it('generates parallel candidates, bypasses gate when requested, and caches original before returning', async () => {
    const cache = new OptimizationCache();
    let inFlight = 0;
    let peakInFlight = 0;
    let callSeq = 0;

    const aiGateway = createMockAiGateway(async (request) => {
      expect(request.namespace).toBe('content-replace');
      expect(request.role).toBe('optimization');
      expect(request.presetId).toBe('polish-v1');

      callSeq += 1;
      const id = callSeq;
      inFlight += 1;
      peakInFlight = Math.max(peakInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 15));
      inFlight -= 1;
      return makeCompletionResult(`candidate-${id}`, `model-${id}`);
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
    expect(result.candidates.map((c) => c.index)).toEqual([0, 1, 2]);
    expect(result.selectedContent).toBe('candidate-1');
    expect(result.gateOutcome).toBeUndefined();
    expect(cache.get('m-par')).toBe(original);
    expect(cache.pop('m-par')).toBe(original);
    expect(cache.get('m-par')).toBeNull();
  });

  it('handles abort and AI errors gracefully', async () => {
    const cache = new OptimizationCache();
    const controller = new AbortController();
    const slowGateway = createMockAiGateway(async () => {
      await new Promise((resolve) => setTimeout(resolve, 100));
      return makeCompletionResult('late');
    });

    const abortPromise = runContentOptimization({
      messageId: 'm-abort',
      content: 'This message is definitely long enough to optimize.',
      settings: { ...createDefaultContentOptimizationSettings(), enabled: true },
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
      settings: { ...createDefaultContentOptimizationSettings(), enabled: true },
      aiGateway: errorGateway,
      cache,
    });
    expect(errored.status).toBe('error');
    expect(errored.error).toContain('rate limited');
    expect(cache.has('m-err')).toBe(false);
  });
});
