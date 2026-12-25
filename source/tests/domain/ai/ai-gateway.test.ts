import { describe, expect, it, vi } from 'vitest';
import type { ApiPresetConfig, ISettingsDomain } from '@domain/contracts';
import {
  AiGatewayService,
  ApiCallLogBuffer,
  ProviderResponseError,
  SAFETY_REVIEW_PROMPT,
  SCOPE_GUARD_PROMPT,
  estimateMessagesTokens,
  estimateTextTokens,
  redactEndpointToHost,
  trimMessagesToContextLimit,
} from '@domain/ai';

function makePreset(overrides: Partial<ApiPresetConfig> = {}): ApiPresetConfig {
  return {
    id: 'preset-main',
    name: 'Main OpenAI',
    protocol: 'openai',
    endpoint: 'https://user:pass@api.example.com/v1?secret=query-token',
    apiKey: 'sk-live-1234567890abcdef',
    model: 'gpt-4o-mini',
    stream: false,
    reasoningEffort: 'auto',
    temperature: 0.5,
    maxTokens: 512,
    contextLimitTokens: 0,
    maxConcurrency: 0,
    rateLimitRpm: 0,
    customHeaders: {},
    extraPrompts: {
      scopeGuardTargets: ['fill'],
      safetyReviewTargets: ['fill'],
    },
    ...overrides,
  };
}

function makeOpenAiOkResponse(content: string): Response {
  return new Response(
    JSON.stringify({
      choices: [
        {
          message: { role: 'assistant', content },
          finish_reason: 'stop',
        },
      ],
      usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 },
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  );
}

describe('token-trimmer', () => {
  it('estimates CJK text higher than equal-length ASCII', () => {
    const ascii = estimateTextTokens('abcdefgh');
    const cjk = estimateTextTokens('你好世界你好世界');
    expect(estimateTextTokens('')).toBe(0);
    expect(cjk).toBeGreaterThan(ascii);
  });

  it('preserves leading system messages and most recent turns when over budget', () => {
    const messages = [
      { role: 'system' as const, content: 'System instruction' },
      { role: 'user' as const, content: 'Old message '.repeat(30) },
      { role: 'assistant' as const, content: 'Old reply '.repeat(30) },
      { role: 'user' as const, content: 'Latest question' },
      { role: 'assistant' as const, content: 'Latest answer' },
    ];

    const trimmed = trimMessagesToContextLimit(messages, 80, 20);
    expect(trimmed[0]).toEqual(messages[0]);
    expect(trimmed[trimmed.length - 1]).toEqual(messages[4]);
    expect(trimmed.length).toBeLessThan(messages.length);
    expect(estimateMessagesTokens(trimmed)).toBeLessThanOrEqual(60);
  });
});

describe('ApiCallLogBuffer', () => {
  it('redacts endpoints and enforces bounded ring buffer capacity', () => {
    expect(redactEndpointToHost('https://user:pass@api.openai.com/v1/chat?key=secret#frag')).toBe(
      'https://api.openai.com',
    );

    const buffer = new ApiCallLogBuffer({ maxEntries: 2, clock: { now: () => 1000 } });
    const id1 = buffer.startEntry({
      namespace: 'table-fill',
      presetId: 'p1',
      presetName: 'P1',
      protocol: 'openai',
      endpoint: 'https://user:pw@example.com/v1?api_key=abc',
      model: 'gpt-4o',
      requestMessageCount: 2,
    });
    const id2 = buffer.startEntry({
      namespace: 'plot',
      presetId: 'p1',
      presetName: 'P1',
      protocol: 'openai',
      endpoint: 'https://example.com/v1',
      model: 'gpt-4o',
      requestMessageCount: 3,
    });
    buffer.startEntry({
      namespace: 'summary',
      presetId: 'p1',
      presetName: 'P1',
      protocol: 'openai',
      endpoint: 'https://example.com/v1',
      model: 'gpt-4o',
      requestMessageCount: 4,
    });

    buffer.finishEntry(id2, { status: 'success', responseChars: 42 });
    const entries = buffer.getEntries();
    expect(entries).toHaveLength(2);
    expect(entries.find(e => e.id === id1)).toBeUndefined();
    expect(entries[0]?.status).toBe('success');
    expect(entries[0]?.endpointHost).toBe('https://example.com');
  });
});

describe('AiGatewayService', () => {
  it('completes request via settings preset, injects extra prompts, and records redacted log', async () => {
    const preset = makePreset();
    let capturedBody: Record<string, unknown> | undefined;

    const settings = {
      resolveApiPreset: vi.fn(() => preset),
    } as unknown as ISettingsDomain;

    const fetchFn = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return makeOpenAiOkResponse('Done!');
    });

    let now = 1_000;
    const gateway = new AiGatewayService({
      settings,
      fetchFn,
      clock: { now: () => (now += 25) },
    });

    const result = await gateway.complete({
      namespace: 'table-fill',
      role: 'table',
      messages: [
        { role: 'system', content: 'Base system' },
        { role: 'user', content: 'Fill rows' },
      ],
    });

    expect(result.content).toBe('Done!');
    expect(result.model).toBe('gpt-4o-mini');
    expect(result.protocol).toBe('openai');
    expect(result.usage).toEqual({ promptTokens: 20, completionTokens: 10, totalTokens: 30 });

    const sentMessages = capturedBody?.messages as Array<{ role: string; content: string }>;
    expect(sentMessages).toEqual([
      { role: 'system', content: 'Base system' },
      { role: 'system', content: SCOPE_GUARD_PROMPT },
      { role: 'system', content: SAFETY_REVIEW_PROMPT },
      { role: 'user', content: 'Fill rows' },
    ]);

    const logs = gateway.getCallLogs();
    expect(logs).toHaveLength(1);
    expect(logs[0]?.status).toBe('success');
    expect(logs[0]?.namespace).toBe('table-fill');
    expect(logs[0]?.endpointHost).toBe('https://api.example.com');
    expect(logs[0]?.endpointHost).not.toContain('query-token');
    expect(logs[0]?.endpointHost).not.toContain('user:pass');
    expect(logs[0]?.responseChars).toBe(5);
  });

  it('never injects extra prompts on testConnection', async () => {
    const preset = makePreset();
    let capturedMessages: Array<{ role: string; content: string }> = [];

    const gateway = new AiGatewayService({
      fetchFn: async (_url, init) => {
        const body = JSON.parse(String(init?.body)) as {
          messages: Array<{ role: string; content: string }>;
        };
        capturedMessages = body.messages;
        return makeOpenAiOkResponse('ok');
      },
    });

    const res = await gateway.testConnection(preset);
    expect(res.ok).toBe(true);
    expect(res.reply).toBe('ok');
    expect(capturedMessages).toEqual([{ role: 'user', content: '这是一条连接测试，请只回复「连接成功」。' }]);
    expect(gateway.getCallLogs()[0]?.namespace).toBe('connection-test');
  });

  it('routes sendChannel=tavern through /api/backends/chat-completions/generate with host CSRF headers', async () => {
    let capturedUrl = '';
    let capturedInit: RequestInit | undefined;
    const gateway = new AiGatewayService({
      getHostRequestHeaders: () => ({ 'X-CSRF-Token': 'tt-csrf-token' }),
      fetchFn: async (url, init) => {
        capturedUrl = String(url);
        capturedInit = init;
        return makeOpenAiOkResponse('连接成功');
      },
    });

    const preset = makePreset({
      protocol: 'anthropic',
      customApiFormat: 'claude_messages',
      sendChannel: 'tavern',
      endpoint: 'https://relay.example.com/v1',
      apiKey: 'sk-relay',
      model: 'claude-sonnet-4-5',
    });

    const res = await gateway.testConnection(preset);
    expect(res.ok).toBe(true);
    expect(res.reply).toBe('连接成功');
    expect(capturedUrl).toBe('/api/backends/chat-completions/generate');
    expect(capturedInit?.headers).toEqual({
      'X-CSRF-Token': 'tt-csrf-token',
      'Content-Type': 'application/json',
    });
    expect(capturedInit?.credentials).toBeUndefined();
    const body = JSON.parse(String(capturedInit?.body)) as Record<string, unknown>;
    expect(body).toMatchObject({
      chat_completion_source: 'custom',
      reverse_proxy: 'https://relay.example.com/v1',
      proxy_password: 'sk-relay',
      custom_url: '',
      custom_api_format: 'claude_messages',
      model: 'claude-sonnet-4-5',
      max_tokens: 512,
      stream: false,
    });
    expect(String(body.custom_include_headers)).toContain('Authorization: Bearer sk-relay');
  });

  it('testConnection caps maxTokens at 1024, honors preset.stream, and enforces 60s timeout', async () => {
    vi.useFakeTimers();
    try {
      const encoder = new TextEncoder();
      let capturedBody: Record<string, unknown> | undefined;
      const streamGateway = new AiGatewayService({
        fetchFn: async (_url, init) => {
          capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"连接成功"}}]}\n\n'));
              controller.enqueue(encoder.encode('data: [DONE]\n\n'));
              controller.close();
            },
          });
          return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
        },
      });
      const streamRes = await streamGateway.testConnection(
        makePreset({ maxTokens: 8192, stream: true }),
      );
      expect(streamRes.ok).toBe(true);
      expect(streamRes.reply).toBe('连接成功');
      expect(capturedBody?.max_tokens).toBe(1024);
      expect(capturedBody?.stream).toBe(true);

      const timeoutGateway = new AiGatewayService({
        fetchFn: (_url, init) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => {
              const err = new Error('aborted');
              err.name = 'AbortError';
              reject(err);
            });
          }),
      });
      const pending = timeoutGateway.testConnection(makePreset());
      await vi.advanceTimersByTimeAsync(60_000);
      const timeoutRes = await pending;
      expect(timeoutRes.ok).toBe(false);
      expect(timeoutRes.error).toContain('60 秒');
    } finally {
      vi.useRealTimers();
    }
  });

  it('testConnection returns ok with empty reply when thinking model emits no content', async () => {
    const gateway = new AiGatewayService({
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            choices: [{ message: { role: 'assistant', content: '', reasoning_content: 'deep thought' } }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
    });
    const res = await gateway.testConnection(makePreset({ maxTokens: 2048 }));
    expect(res.ok).toBe(true);
    expect(res.reply).toBe('');
  });

  it('routes sendChannel=direct directly to provider URL without host CSRF headers', async () => {
    let capturedUrl = '';
    let capturedInit: RequestInit | undefined;
    const gateway = new AiGatewayService({
      getHostRequestHeaders: () => ({ 'X-CSRF-Token': 'should-not-leak' }),
      fetchFn: async (url, init) => {
        capturedUrl = String(url);
        capturedInit = init;
        return new Response(
          JSON.stringify({
            content: [{ type: 'text', text: '连接成功' }],
            stop_reason: 'end_turn',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      },
    });

    const preset = makePreset({
      protocol: 'anthropic',
      customApiFormat: 'claude_messages',
      sendChannel: 'direct',
      endpoint: 'https://api.anthropic.com',
      apiKey: 'sk-ant-direct',
      model: 'claude-sonnet-4-5',
    });

    const res = await gateway.testConnection(preset);
    expect(res.ok).toBe(true);
    expect(res.reply).toBe('连接成功');
    expect(capturedUrl).toBe('https://api.anthropic.com/v1/messages');
    expect(capturedInit?.credentials).toBe('omit');
    const headers = capturedInit?.headers as Record<string, string>;
    expect(headers['X-CSRF-Token']).toBeUndefined();
    expect(headers['anthropic-dangerous-direct-browser-access']).toBe('true');
    expect(headers['x-api-key']).toBe('sk-ant-direct');
  });

  it('retries transient 429 errors with exponential backoff and succeeds', async () => {
    const sleepCalls: number[] = [];
    let attempt = 0;

    const gateway = new AiGatewayService({
      retryBaseDelayMs: 100,
      sleep: async ms => {
        sleepCalls.push(ms);
      },
      fetchFn: async () => {
        attempt += 1;
        if (attempt < 3) {
          return new Response('Rate limited', { status: 429 });
        }
        return makeOpenAiOkResponse('Recovered');
      },
    });

    const result = await gateway.complete({
      presetOverride: makePreset(),
      messages: [{ role: 'user', content: 'retry me' }],
      maxRetries: 2,
    });

    expect(result.content).toBe('Recovered');
    expect(attempt).toBe(3);
    expect(sleepCalls).toEqual([100, 200]);
  });

  it('does not retry non-retryable 401 errors and sanitizes error message', async () => {
    let calls = 0;
    const gateway = new AiGatewayService({
      sleep: async () => {},
      fetchFn: async () => {
        calls += 1;
        return new Response('Invalid API key sk-secretkey1234567890', { status: 401 });
      },
    });

    let caught: unknown;
    try {
      await gateway.complete({
        presetOverride: makePreset(),
        messages: [{ role: 'user', content: 'hi' }],
        maxRetries: 3,
      });
    } catch (err: unknown) {
      caught = err;
    }

    expect(calls).toBe(1);
    expect(caught).toBeInstanceOf(ProviderResponseError);
    expect((caught as ProviderResponseError).status).toBe(401);
    expect((caught as ProviderResponseError).message).not.toContain('sk-secretkey1234567890');
    expect(gateway.getCallLogs()[0]?.status).toBe('error');
  });

  it('records aborted status and stops immediately when AbortSignal fires', async () => {
    const controller = new AbortController();
    const gateway = new AiGatewayService({
      fetchFn: async (_url, init) => {
        controller.abort();
        const err = new Error('Aborted');
        err.name = 'AbortError';
        if (init?.signal?.aborted) {
          throw err;
        }
        return makeOpenAiOkResponse('never');
      },
    });

    await expect(
      gateway.complete({
        presetOverride: makePreset(),
        messages: [{ role: 'user', content: 'hi' }],
        signal: controller.signal,
        maxRetries: 3,
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });

    expect(gateway.getCallLogs()[0]?.status).toBe('aborted');
  });

  it('enforces preset maxConcurrency across parallel complete() calls', async () => {
    const preset = makePreset({ maxConcurrency: 1 });
    let active = 0;
    let peak = 0;

    const gateway = new AiGatewayService({
      fetchFn: async () => {
        active += 1;
        peak = Math.max(peak, active);
        await new Promise<void>(resolve => setTimeout(resolve, 15));
        active -= 1;
        return makeOpenAiOkResponse('ok');
      },
    });

    const results = await Promise.all([
      gateway.complete({ presetOverride: preset, messages: [{ role: 'user', content: '1' }] }),
      gateway.complete({ presetOverride: preset, messages: [{ role: 'user', content: '2' }] }),
      gateway.complete({ presetOverride: preset, messages: [{ role: 'user', content: '3' }] }),
    ]);

    expect(results).toHaveLength(3);
    expect(peak).toBe(1);
    expect(gateway.getCallLogs()).toHaveLength(3);
  });

  it('supports streaming completion with onToken callback', async () => {
    const tokens: string[] = [];
    const encoder = new TextEncoder();
    const gateway = new AiGatewayService({
      fetchFn: async () => {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"A"}}]}\n\n'));
            controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"B"}}]}\n\n'));
            controller.enqueue(encoder.encode('data: [DONE]\n\n'));
            controller.close();
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        });
      },
    });

    const result = await gateway.complete({
      presetOverride: makePreset({ stream: true }),
      messages: [{ role: 'user', content: 'stream' }],
      onToken: chunk => tokens.push(chunk),
    });

    expect(tokens).toEqual(['A', 'B']);
    expect(result.content).toBe('AB');
    expect(gateway.getCallLogs()[0]?.responseChars).toBe(2);
  });

  it('caps effective rate limit to 3 RPM when publicServiceMode is enabled', async () => {
    let now = 0;
    const sleepCalls: number[] = [];
    const gateway = new AiGatewayService({
      clock: { now: () => now },
      sleep: async ms => {
        sleepCalls.push(ms);
        now += ms;
      },
      fetchFn: async () => makeOpenAiOkResponse('ok'),
    });

    const preset = makePreset({ publicServiceMode: true, rateLimitRpm: 10 });
    for (let i = 0; i < 4; i += 1) {
      await gateway.complete({ presetOverride: preset, messages: [{ role: 'user', content: String(i) }] });
    }
    expect(sleepCalls).toEqual([60_000]);

    const lowerSleepCalls: number[] = [];
    let lowerNow = 0;
    const lowerGateway = new AiGatewayService({
      clock: { now: () => lowerNow },
      sleep: async ms => {
        lowerSleepCalls.push(ms);
        lowerNow += ms;
      },
      fetchFn: async () => makeOpenAiOkResponse('ok'),
    });
    const lowerPreset = makePreset({ publicServiceMode: true, rateLimitRpm: 2 });
    for (let i = 0; i < 3; i += 1) {
      await lowerGateway.complete({ presetOverride: lowerPreset, messages: [{ role: 'user', content: String(i) }] });
    }
    expect(lowerSleepCalls).toEqual([60_000]);
  });

  it('passes customApiFormat into direct SSE parsing for openai_responses and gemini_interactions', async () => {
    const encoder = new TextEncoder();
    const responsesTokens: string[] = [];
    const gateway = new AiGatewayService({
      fetchFn: async url => {
        if (String(url).includes('/responses')) {
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(
                encoder.encode('data: {"type":"response.output_text.delta","delta":"Resp"}\n\n'),
              );
              controller.enqueue(
                encoder.encode('data: {"type":"response.completed","response":{"status":"completed","usage":{"input_tokens":5,"output_tokens":2}}}\n\n'),
              );
              controller.close();
            },
          });
          return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
        }
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              encoder.encode('data: {"event_type":"content.delta","delta":{"type":"text","text":"Inter"}}\n\n'),
            );
            controller.enqueue(
              encoder.encode('data: {"event_type":"interaction.complete","interaction":{"status":"completed","usage":{"total_input_tokens":6,"total_output_tokens":3}}}\n\n'),
            );
            controller.close();
          },
        });
        return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
      },
    });

    const respRes = await gateway.complete({
      presetOverride: makePreset({
        sendChannel: 'direct',
        customApiFormat: 'openai_responses',
        endpoint: 'https://api.openai.com/v1',
        stream: true,
        jsonFormatOutput: true,
      }),
      expectJson: true,
      messages: [{ role: 'user', content: 'hi' }],
      onToken: chunk => responsesTokens.push(chunk),
    });
    expect(responsesTokens).toEqual(['Resp']);
    expect(respRes.content).toBe('Resp');
    expect(respRes.usage).toEqual({ promptTokens: 5, completionTokens: 2, totalTokens: 7 });

    const interRes = await gateway.complete({
      presetOverride: makePreset({
        protocol: 'gemini',
        sendChannel: 'direct',
        customApiFormat: 'gemini_interactions',
        endpoint: 'https://generativelanguage.googleapis.com',
        model: 'gemini-3-pro',
        stream: true,
      }),
      messages: [{ role: 'user', content: 'hi' }],
    });
    expect(interRes.content).toBe('Inter');
    expect(interRes.usage).toEqual({ promptTokens: 6, completionTokens: 3, totalTokens: 9 });
  });
});
