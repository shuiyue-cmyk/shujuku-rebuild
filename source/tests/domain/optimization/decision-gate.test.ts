import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AiCompletionRequest, AiCompletionResult, IAiGateway } from '@domain/contracts';
import {
  DEFAULT_DECISION_GATE_DIRECTIVE,
  DEFAULT_DECISION_GATE_THRESHOLD,
  DEFAULT_DECISION_GATE_TIMEOUT_MS,
  DEFAULT_OPENROUTER_DECISION_MODEL,
  DEFAULT_SILICONFLOW_DECISION_MODEL,
  MAX_DECISION_GATE_TIMEOUT_MS,
  MIN_DECISION_GATE_TIMEOUT_MS,
  buildDecisionGateRequestBody,
  createDefaultDecisionGateSettings,
  evaluateDecisionGate,
  hasDecisionGateApiKey,
  isAbortError,
  isDeadlineTimeoutError,
  normalizeDecisionGateSettings,
  parseDecisionGateResponse,
  collectMvuBlockRanges,
  resolveDecisionGateApiKey,
  runWithDeadline,
  stripMvuBlocksForGate,
} from '@domain/optimization/decision-gate';
import { DecisionApiClient, OPENROUTER_DECISION_URL } from '@domain/recall/decision-api-client';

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
  it('creates valid defaults aligned with d681465c (openrouter / ~typesafe/jev-latest / SemIf / 50%)', () => {
    const defaults = createDefaultDecisionGateSettings();
    expect(defaults).toEqual({
      enabled: false,
      provider: 'openrouter',
      endpoint: OPENROUTER_DECISION_URL,
      apiKey: '',
      model: DEFAULT_OPENROUTER_DECISION_MODEL,
      siliconflowModel: DEFAULT_SILICONFLOW_DECISION_MODEL,
      timeoutMs: DEFAULT_DECISION_GATE_TIMEOUT_MS,
      directive: DEFAULT_DECISION_GATE_DIRECTIVE,
      threshold: DEFAULT_DECISION_GATE_THRESHOLD,
    });
  });

  it('normalizes valid and invalid inputs safely', () => {
    expect(normalizeDecisionGateSettings(null)).toEqual(createDefaultDecisionGateSettings());

    const normalized = normalizeDecisionGateSettings({
      enabled: true,
      provider: 'siliconflow',
      endpoint: '  https://api.example.com/v1/systemone  ',
      apiKey: 'openrouter-secret-key',
      siliconflowApiKey: 'secret-key',
      model: '  fast-judge  ',
      timeoutMs: 50,
      threshold: 75,
      directive: 'Custom judge prompt',
    });

    expect(normalized.enabled).toBe(true);
    expect(normalized.provider).toBe('siliconflow');
    expect(normalized.endpoint).toBe('https://api.example.com/v1/systemone');
    // SiliconFlow resolves ONLY its own key — never the OpenRouter `apiKey`.
    expect(normalized.apiKey).toBe('secret-key');
    expect(normalized.timeoutMs).toBe(MIN_DECISION_GATE_TIMEOUT_MS);
    expect(normalized.threshold).toBe(75);
    expect(normalized.directive).toBe('Custom judge prompt');

    const clampedHigh = normalizeDecisionGateSettings({
      provider: 'invalid-provider',
      timeoutMs: 999_999,
      directive: '   ',
    });
    expect(clampedHigh.provider).toBe('openrouter');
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

  it('calls DecisionApiClient directly for openrouter/siliconflow/aihubmix with threshold check', async () => {
    const captured: Array<{ url: string; init: RequestInit; body: Record<string, unknown> }> = [];
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      captured.push({
        url: String(input),
        init: init ?? {},
        body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
      });
      return new Response(
        JSON.stringify({
          model: '~typesafe/jev-latest',
          answers: {
            quality: {
              choice: '好',
              probabilities: { 好: 0.62, 不好: 0.38 },
            },
          },
        }),
        { status: 200 },
      );
    });

    const aiGateway = createMockAiGateway(async () => {
      throw new Error('Should NOT call aiGateway for openrouter decision gate');
    });

    const passOutcome = await evaluateDecisionGate({
      content: '<UpdateVariable>x=1</UpdateVariable>Clear narrative text.',
      settings: {
        ...createDefaultDecisionGateSettings(),
        enabled: true,
        apiKey: 'sk-or-test',
        threshold: 60,
      },
      aiGateway,
      decisionClient: new DecisionApiClient({ fetchFn: fetchMock }),
    });

    expect(passOutcome.shouldOptimize).toBe(true);
    expect(aiGateway.complete).not.toHaveBeenCalled();
    expect(captured[0]?.url).toBe(OPENROUTER_DECISION_URL);
    expect(captured[0]?.url).not.toContain('/chat/completions');
    expect(captured[0]?.init.credentials).toBe('omit');
    expect(captured[0]?.init.redirect).toBe('error');
    // Real Decision/SystemOne protocol (d681465c): state + instructions/criteria.
    expect(captured[0]?.body['state']).toBe('Clear narrative text.');
    expect(captured[0]?.body['input']).toBeUndefined();
    expect(captured[0]?.body['questions']).toEqual({
      quality: {
        type: 'choice',
        instructions: '这篇文章写得好不好？',
        criteria: { 好: '这篇文章写得好', 不好: '这篇文章写得不好' },
      },
    });

    // Higher threshold (70%) -> should skip optimization (62% < 70%)
    const skipOutcome = await evaluateDecisionGate({
      content: 'Clear narrative text.',
      settings: {
        ...createDefaultDecisionGateSettings(),
        enabled: true,
        apiKey: 'sk-or-test',
        threshold: 70,
      },
      decisionClient: new DecisionApiClient({ fetchFn: fetchMock }),
    });
    expect(skipOutcome.shouldOptimize).toBe(false);
  });

  it('calls aiGateway for default_preset fallback and parses JSON / YES / NO responses', async () => {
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
      settings: {
        ...createDefaultDecisionGateSettings(),
        enabled: true,
        provider: 'default_preset',
        timeoutMs: 5000,
      },
      aiGateway,
      clock,
    });

    expect(outcome).toEqual({
      shouldOptimize: false,
      skipped: false,
      reason: 'text is clear',
      durationMs: 42,
    });
  });

  it('fails safe with shouldOptimize=true on parse error or non-abort error', async () => {
    const parseFailGateway = createMockAiGateway(async () => makeCompletionResult('???'));
    const parseOutcome = await evaluateDecisionGate({
      content: 'Draft text',
      settings: { ...createDefaultDecisionGateSettings(), enabled: true, provider: 'default_preset' },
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
      settings: { ...createDefaultDecisionGateSettings(), enabled: true, provider: 'default_preset' },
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
      settings: { ...createDefaultDecisionGateSettings(), enabled: true, provider: 'default_preset', timeoutMs: 200 },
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
      settings: { ...createDefaultDecisionGateSettings(), enabled: true, provider: 'default_preset', timeoutMs: 5_000 },
      aiGateway: slowGateway,
      signal: controller.signal,
    });
    controller.abort();
    await expect(abortPromise).rejects.toSatisfy((error: unknown) => isAbortError(error));
  });
});

describe('decision-gate security & protocol (W2-E)', () => {
  it('builds the d681465c decision body ({ state, instructions, criteria })', () => {
    expect(buildDecisionGateRequestBody('SemIf', '正文内容')).toEqual({
      model: 'SemIf',
      state: '正文内容',
      questions: {
        quality: {
          type: 'choice',
          instructions: '这篇文章写得好不好？',
          criteria: { 好: '这篇文章写得好', 不好: '这篇文章写得不好' },
        },
      },
    });
  });

  it('NEVER sends the OpenRouter key to SiliconFlow when the SF key is empty', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => {
      throw new Error('fetch must not be called without a SiliconFlow key');
    });
    const normalized = normalizeDecisionGateSettings({
      enabled: true,
      provider: 'siliconflow',
      apiKey: 'sk-or-very-secret',
      siliconflowApiKey: '',
      siliconflowModel: 'SemIf',
    });
    expect(normalized.apiKey).toBe('');
    expect(resolveDecisionGateApiKey(normalized)).toBe('');
    expect(hasDecisionGateApiKey(normalized)).toBe(false);

    const outcome = await evaluateDecisionGate({
      content: 'Some assistant reply that is long enough.',
      settings: normalized,
      decisionClient: new DecisionApiClient({ fetchFn: fetchMock }),
    });
    expect(outcome.reason).toBe('missing_api_key');
    expect(outcome.shouldOptimize).toBe(true);
    expect(outcome.skipped).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();

    // Even a hand-built settings object with the OR key in `apiKey` and no
    // `siliconflowApiKey` must not leak it to api.siliconflow.cn.
    const manual = await evaluateDecisionGate({
      content: 'Some assistant reply that is long enough.',
      settings: {
        ...createDefaultDecisionGateSettings(),
        enabled: true,
        provider: 'siliconflow',
        endpoint: 'https://api.siliconflow.cn/v1/systemone',
        apiKey: 'sk-or-very-secret',
        model: 'SemIf',
      },
      decisionClient: new DecisionApiClient({ fetchFn: fetchMock }),
    });
    expect(manual.reason).toBe('missing_api_key');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('uses the SiliconFlow key (and only it) when one is configured', async () => {
    const seenAuth: string[] = [];
    const fetchMock = vi.fn<typeof fetch>(async (_input, init) => {
      seenAuth.push(String((init?.headers as Record<string, string> | undefined)?.['Authorization'] ?? ''));
      return new Response(
        JSON.stringify({
          model: 'SemIf',
          answers: { quality: { choice: '好', probabilities: { 好: 0.9, 不好: 0.1 } } },
        }),
        { status: 200 },
      );
    });
    const settings = normalizeDecisionGateSettings({
      enabled: true,
      provider: 'siliconflow',
      apiKey: 'sk-or-very-secret',
      siliconflowApiKey: 'sk-sf-own-key',
      threshold: 50,
    });
    const outcome = await evaluateDecisionGate({
      content: 'Clear narrative text.',
      settings,
      decisionClient: new DecisionApiClient({ fetchFn: fetchMock }),
    });
    expect(outcome.shouldOptimize).toBe(true);
    expect(seenAuth).toEqual(['Bearer sk-sf-own-key']);
  });
});

describe('W7-A #31 complete MVU stripping before scoring', () => {
  it('strips UpdateVariable/VariableUpdate/JSONPatch incl. unclosed and case variants', () => {
    expect(stripMvuBlocksForGate('甲<VariableUpdate>v</VariableUpdate>乙<JSONPatch>[]</JSONPatch>丙<updatevariable>尾'))
      .toBe('甲\n乙\n丙');
    expect(stripMvuBlocksForGate('甲。<UpdateVariable>x</UpdateVariable>乙。\n\n<JSONPatch>[]</JSONPatch>'))
      .toBe('甲。\n乙。');
    expect(stripMvuBlocksForGate('纯正文没有块。')).toBe('纯正文没有块。');
    expect(collectMvuBlockRanges('正文<JSONPatch>[{"a":1}]')).toEqual([
      { start: 2, end: '正文<JSONPatch>[{"a":1}]'.length },
    ]);
  });

  it('direct Decision path sends only MVU-stripped prose', async () => {
    const bodies: Record<string, unknown>[] = [];
    const fetchMock = vi.fn<typeof fetch>(async (_input, init) => {
      bodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
      return new Response(JSON.stringify({
        model: '~typesafe/jev-latest',
        answers: { quality: { choice: '好', probabilities: { 好: 0.9, 不好: 0.1 } } },
      }), { status: 200 });
    });

    const outcome = await evaluateDecisionGate({
      content: '正文散文在这里。<VariableUpdate>secretVar=1</VariableUpdate>中段散文。<JSONPatch>[{"op":"set"}]</JSONPatch>继续散文。<UpdateVariable>未闭合尾巴',
      settings: {
        ...createDefaultDecisionGateSettings(),
        enabled: true,
        apiKey: 'sk-or-test',
        threshold: 50,
      },
      decisionClient: new DecisionApiClient({ fetchFn: fetchMock }),
    });

    expect(outcome.shouldOptimize).toBe(true);
    expect(bodies[0]?.['state']).toBe('正文散文在这里。\n中段散文。\n继续散文。');
    expect(JSON.stringify(bodies)).not.toContain('secretVar');
    expect(JSON.stringify(bodies)).not.toContain('未闭合尾巴');
  });

  it('gateway fallback path also strips MVU before scoring', async () => {
    const seen: string[] = [];
    const aiGateway = createMockAiGateway(async (request) => {
      seen.push(request.messages.map(m => m.content).join('\n'));
      return makeCompletionResult('YES');
    });

    const outcome = await evaluateDecisionGate({
      content: '正文散文。<UpdateVariable>gold=999</UpdateVariable><JSONPatch>patchdata</JSONPatch>仍然散文。<VariableUpdate>未闭合',
      settings: {
        ...createDefaultDecisionGateSettings(),
        enabled: true,
        provider: 'default_preset',
      },
      aiGateway,
    });

    expect(outcome.shouldOptimize).toBe(true);
    const sent = seen.join('\n');
    expect(sent).toContain('正文散文。');
    expect(sent).toContain('仍然散文。');
    expect(sent).not.toContain('gold=999');
    expect(sent).not.toContain('patchdata');
    expect(sent).not.toContain('未闭合');
  });
});

