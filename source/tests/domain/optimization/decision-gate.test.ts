import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AiCompletionRequest, AiCompletionResult, IAiGateway } from '@domain/contracts';
import {
  DEFAULT_DECISION_GATE_DIRECTIVE,
  DEFAULT_DECISION_GATE_TIMEOUT_MS,
  MAX_DECISION_GATE_TIMEOUT_MS,
  MIN_DECISION_GATE_TIMEOUT_MS,
  createDefaultDecisionGateSettings,
  evaluateDecisionGate,
  isAbortError,
  isDeadlineTimeoutError,
  normalizeDecisionGateSettings,
  parseDecisionGateResponse,
  runWithDeadline,
} from '@domain/optimization/decision-gate';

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

function makeCompletionResult(content: string, model = 'gate-model'): AiCompletionResult {
  return {
    content,
    model,
    protocol: 'openai',
    durationMs: 10,
    logId: 'log-1',
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('decision-gate settings', () => {
  it('creates valid defaults', () => {
    const defaults = createDefaultDecisionGateSettings();
    expect(defaults).toEqual({
      enabled: false,
      provider: 'default_preset',
      endpoint: '',
      apiKey: '',
      model: '',
      timeoutMs: DEFAULT_DECISION_GATE_TIMEOUT_MS,
      directive: DEFAULT_DECISION_GATE_DIRECTIVE,
    });
  });

  it('normalizes valid and invalid inputs safely', () => {
    expect(normalizeDecisionGateSettings(null)).toEqual(createDefaultDecisionGateSettings());

    const normalized = normalizeDecisionGateSettings({
      enabled: true,
      provider: 'siliconflow',
      endpoint: '  https://api.example.com/v1  ',
      apiKey: 'secret-key',
      model: '  fast-judge  ',
      timeoutMs: 50,
      directive: 'Custom judge prompt',
    });

    expect(normalized).toEqual({
      enabled: true,
      provider: 'siliconflow',
      endpoint: 'https://api.example.com/v1',
      apiKey: 'secret-key',
      model: 'fast-judge',
      timeoutMs: MIN_DECISION_GATE_TIMEOUT_MS,
      directive: 'Custom judge prompt',
    });

    const clampedHigh = normalizeDecisionGateSettings({
      provider: 'invalid-provider',
      timeoutMs: 999_999,
      directive: '   ',
    });
    expect(clampedHigh.provider).toBe('default_preset');
    expect(clampedHigh.timeoutMs).toBe(MAX_DECISION_GATE_TIMEOUT_MS);
    expect(clampedHigh.directive).toBe(DEFAULT_DECISION_GATE_DIRECTIVE);
  });
});

describe('parseDecisionGateResponse', () => {
  it('parses raw and fenced JSON decisions', () => {
    expect(parseDecisionGateResponse('{"optimize": true, "reason": "repetitive phrasing"}')).toEqual({
      shouldOptimize: true,
      reason: 'repetitive phrasing',
    });
    expect(parseDecisionGateResponse('```json\n{"optimize": false, "reason": "already crisp"}\n```')).toEqual({
      shouldOptimize: false,
      reason: 'already crisp',
    });
    expect(parseDecisionGateResponse('Note: {"shouldOptimize": false}')).toEqual({
      shouldOptimize: false,
      reason: 'skipped',
    });
  });

  it('parses YES/NO lines and rejects ambiguous output', () => {
    expect(parseDecisionGateResponse('YES')).toEqual({ shouldOptimize: true, reason: 'approved' });
    expect(parseDecisionGateResponse('no: already concise')).toEqual({
      shouldOptimize: false,
      reason: 'already concise',
    });
    expect(parseDecisionGateResponse('YES - needs better pacing')).toEqual({
      shouldOptimize: true,
      reason: 'needs better pacing',
    });
    expect(parseDecisionGateResponse('Yesterday was sunny')).toBeNull();
    expect(parseDecisionGateResponse('   ')).toBeNull();
    expect(parseDecisionGateResponse('maybe later')).toBeNull();
  });
});

describe('runWithDeadline', () => {
  it('resolves promptly and clears the deadline timer on completion', async () => {
    vi.useFakeTimers();
    const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout');

    const value = await runWithDeadline(async () => 'done', 5_000);
    expect(value).toBe('done');
    expect(clearTimeoutSpy).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('aborts with DeadlineTimeoutError when exceeding timeout and cleans up timer', async () => {
    vi.useFakeTimers();
    const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout');
    let observedAbort = false;

    const promise = runWithDeadline(
      (signal) =>
        new Promise<string>((resolve) => {
          signal.addEventListener('abort', () => {
            observedAbort = true;
          });
          setTimeout(() => resolve('too late'), 10_000);
        }),
      250,
    );

    const assertion = expect(promise).rejects.toSatisfy((error: unknown) =>
      isDeadlineTimeoutError(error),
    );
    await vi.advanceTimersByTimeAsync(250);
    await assertion;

    expect(observedAbort).toBe(true);
    expect(clearTimeoutSpy).toHaveBeenCalled();
  });

  it('propagates external abort immediately and clears the deadline timer', async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    let observedAbort = false;

    const promise = runWithDeadline(
      (signal) =>
        new Promise<string>(() => {
          signal.addEventListener('abort', () => {
            observedAbort = true;
          });
        }),
      10_000,
      controller.signal,
    );

    controller.abort();
    await expect(promise).rejects.toSatisfy((error: unknown) => isAbortError(error));
    expect(observedAbort).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('rejects immediately if external signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    const fn = vi.fn(async () => 'never');

    await expect(runWithDeadline(fn, 1_000, controller.signal)).rejects.toSatisfy((error: unknown) =>
      isAbortError(error),
    );
    expect(fn).not.toHaveBeenCalled();
  });
});

describe('evaluateDecisionGate', () => {
  it('skips AI call when gate is disabled', async () => {
    const aiGateway = createMockAiGateway(async () => makeCompletionResult('NO'));
    const outcome = await evaluateDecisionGate({
      content: 'Some assistant reply.',
      settings: createDefaultDecisionGateSettings(),
      aiGateway,
    });

    expect(outcome).toEqual({
      shouldOptimize: true,
      skipped: true,
      reason: 'gate_disabled',
      durationMs: 0,
    });
    expect(aiGateway.complete).not.toHaveBeenCalled();
  });

  it('calls aiGateway with content-replace namespace and parses JSON / YES / NO responses', async () => {
    let now = 1000;
    const clock = { now: () => now };
    const aiGateway = createMockAiGateway(async (request) => {
      expect(request.namespace).toBe('content-replace');
      expect(request.role).toBe('optimization');
      expect(request.signal).toBeInstanceOf(AbortSignal);
      now += 42;
      return makeCompletionResult('{"optimize": false, "reason": "text is clear"}');
    });

    const outcome = await evaluateDecisionGate({
      content: 'Clear and concise text.',
      recentContext: 'Previous turn context.',
      settings: { ...createDefaultDecisionGateSettings(), enabled: true, timeoutMs: 5000 },
      aiGateway,
      clock,
    });

    expect(outcome).toEqual({
      shouldOptimize: false,
      skipped: false,
      reason: 'text is clear',
      durationMs: 42,
    });
    expect(aiGateway.complete).toHaveBeenCalledTimes(1);
    const sentReq = vi.mocked(aiGateway.complete).mock.calls[0]?.[0];
    expect(sentReq?.messages[1]?.content).toContain('Previous turn context.');
    expect(sentReq?.messages[1]?.content).toContain('Clear and concise text.');
  });

  it('fails safe with shouldOptimize=true on parse error or non-abort error', async () => {
    const parseFailGateway = createMockAiGateway(async () => makeCompletionResult('???'));
    const parseOutcome = await evaluateDecisionGate({
      content: 'Draft text',
      settings: { ...createDefaultDecisionGateSettings(), enabled: true },
      aiGateway: parseFailGateway,
    });
    expect(parseOutcome.shouldOptimize).toBe(true);
    expect(parseOutcome.skipped).toBe(false);
    expect(parseOutcome.reason).toContain('parse_error');

    const errorGateway = createMockAiGateway(async () => {
      throw new Error('network down');
    });
    const errorOutcome = await evaluateDecisionGate({
      content: 'Draft text',
      settings: { ...createDefaultDecisionGateSettings(), enabled: true },
      aiGateway: errorGateway,
    });
    expect(errorOutcome.shouldOptimize).toBe(true);
    expect(errorOutcome.skipped).toBe(false);
    expect(errorOutcome.reason).toContain('network down');
  });

  it('fails safe on deadline timeout while rethrowing external aborts', async () => {
    vi.useFakeTimers();
    const slowGateway = createMockAiGateway(
      () => new Promise<AiCompletionResult>(() => {}),
    );

    const timeoutPromise = evaluateDecisionGate({
      content: 'Draft text',
      settings: { ...createDefaultDecisionGateSettings(), enabled: true, timeoutMs: 200 },
      aiGateway: slowGateway,
    });
    await vi.advanceTimersByTimeAsync(200);
    const timeoutOutcome = await timeoutPromise;
    expect(timeoutOutcome.shouldOptimize).toBe(true);
    expect(timeoutOutcome.skipped).toBe(false);
    expect(timeoutOutcome.reason).toContain('timeout');

    const controller = new AbortController();
    const abortPromise = evaluateDecisionGate({
      content: 'Draft text',
      settings: { ...createDefaultDecisionGateSettings(), enabled: true, timeoutMs: 5_000 },
      aiGateway: slowGateway,
      signal: controller.signal,
    });
    controller.abort();
    await expect(abortPromise).rejects.toSatisfy((error: unknown) => isAbortError(error));
  });
});
