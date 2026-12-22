import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AiGatewayError,
  buildClaudeRequestBody,
  buildGeminiRequestBody,
  buildResponsesRequestBody,
  detectDirectProtocol,
  extractProviderError,
  extractUsage,
  fetchAvailableModels,
  getHostRequestHeaders,
  isAiGatewayError,
  normalizeCompletionPayload,
  resolveDirectEndpoint,
  resolveModelsEndpoint,
  sendDirectCompletion,
  sendTavernCompletion,
} from '../../src/data/gateways/ai-gateway';
import {
  DEFAULT_EMBEDDING_BATCH_SIZE,
  DEFAULT_EMBEDDING_TIMEOUT_MS,
  VectorEmbeddingError,
  fetchEmbeddings,
  isVectorEmbeddingError,
  l2NormalizeEmbedding,
} from '../../src/data/gateways/vector-embedding-gateway';
import {
  DEFAULT_RERANK_BATCH_SIZE,
  DEFAULT_RERANK_TIMEOUT_MS,
  MAX_RERANK_BATCH_SIZE,
  MAX_RERANK_DOCUMENT_CHARS,
  MIN_RERANK_BATCH_SIZE,
  VectorRerankError,
  fetchRerankScores,
  isVectorRerankError,
  normalizeRerankBatchSize,
  splitRerankDocumentsIntoBatches,
} from '../../src/data/gateways/vector-rerank-gateway';

type AnyRecord = Record<string, unknown>;

function jsonResponse(
  body: unknown,
  init: { status?: number; statusText?: string; headers?: Record<string, string> } = {},
): Response {
  return new Response(JSON.stringify(body), {
    status: init.status ?? 200,
    statusText: init.statusText ?? 'OK',
    headers: { 'Content-Type': 'application/json', ...init.headers },
  });
}

function textResponse(
  body: string,
  init: { status?: number; statusText?: string; headers?: Record<string, string> } = {},
): Response {
  return new Response(body, {
    status: init.status ?? 200,
    statusText: init.statusText ?? 'OK',
    headers: init.headers,
  });
}

function stubFetch(impl: (url: string, init: RequestInit) => Promise<Response> | Response) {
  const mock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => impl(String(input), init ?? {}));
  vi.stubGlobal('fetch', mock);
  return mock;
}

function stubSseFetch(body: string, status = 200) {
  return stubFetch(async () => textResponse(body, { status, headers: { 'Content-Type': 'text/event-stream' } }));
}

function sseLines(events: unknown[]): string {
  return events.map((event) => `data: ${typeof event === 'string' ? event : JSON.stringify(event)}\n\n`).join('');
}

function bodyOf(call: unknown[]): AnyRecord {
  return JSON.parse(String((call[1] as RequestInit).body)) as AnyRecord;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.restoreAllMocks();
  const g = globalThis as AnyRecord;
  delete g.SillyTavern;
  delete g.TavernHelper;
  delete g.SillyTavern_API_ACU;
});

// ─── AI gateway: protocol / endpoint resolution ───────────────────────────

describe('ai-gateway: protocol and endpoint resolution', () => {
  it('detects protocols from endpoint paths', () => {
    expect(detectDirectProtocol('https://api.test/v1/chat/completions')).toBe('openai_compat');
    expect(detectDirectProtocol('https://api.test/v1/messages')).toBe('claude_messages');
    expect(detectDirectProtocol('https://api.test/v1/messages/')).toBe('claude_messages');
    expect(detectDirectProtocol('https://gemini.test/v1beta/models/gemini-x:generateContent')).toBe('gemini_generate_content');
    expect(detectDirectProtocol('https://gemini.test/v1beta/models/gemini-x:streamGenerateContent')).toBe('gemini_generate_content');
    expect(detectDirectProtocol('https://api.test/v1/responses')).toBe('openai_responses');
    expect(detectDirectProtocol('https://api.test/v1beta/interactions')).toBe('gemini_interactions');
    expect(detectDirectProtocol('not a url?x=1')).toBe('openai_compat');
  });

  it('resolves endpoints for each protocol without duplicating path suffixes', () => {
    expect(resolveDirectEndpoint('https://api.test/v1', 'openai_compat')).toBe('https://api.test/v1/chat/completions');
    expect(resolveDirectEndpoint('https://api.test/v1/chat/completions', 'openai_compat'))
      .toBe('https://api.test/v1/chat/completions');
    expect(resolveDirectEndpoint('https://api.test/v1', 'openai_responses')).toBe('https://api.test/v1/responses');
    expect(resolveDirectEndpoint('https://api.test/v1/responses', 'openai_responses')).toBe('https://api.test/v1/responses');
    expect(resolveDirectEndpoint('https://api.anthropic.com/v1', 'claude_messages')).toBe('https://api.anthropic.com/v1/messages');
    expect(resolveDirectEndpoint('https://api.anthropic.com/v1/messages', 'claude_messages'))
      .toBe('https://api.anthropic.com/v1/messages');
    expect(resolveDirectEndpoint('https://api.test/v1', 'gemini_interactions')).toBe('https://api.test/v1/interactions');
    expect(resolveDirectEndpoint('https://api.test/v1beta/interactions', 'gemini_interactions'))
      .toBe('https://api.test/v1beta/interactions');
    expect(resolveDirectEndpoint('https://generativelanguage.googleapis.com', 'gemini_interactions'))
      .toBe('https://generativelanguage.googleapis.com/v1beta/interactions');
  });

  it('resolves Gemini generateContent model paths, streaming and SSE flags', () => {
    expect(resolveDirectEndpoint('https://gemini.test/v1beta', 'gemini_generate_content', {
      model: 'gemini-2.5-pro',
      stream: false,
    })).toBe('https://gemini.test/v1beta/models/gemini-2.5-pro:generateContent');
    expect(resolveDirectEndpoint('https://gemini.test/v1beta', 'gemini_generate_content', {
      model: 'models/gemini-2.5-pro',
      stream: true,
    })).toBe('https://gemini.test/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse');
    expect(resolveDirectEndpoint('https://gemini.test/v1beta/models', 'gemini_generate_content', {
      model: 'gemini-x',
    })).toBe('https://gemini.test/v1beta/models/gemini-x:generateContent');
    expect(resolveDirectEndpoint('https://gemini.test/v1beta/models/gemini-x:generateContent', 'gemini_generate_content', {
      model: 'gemini-x',
      stream: true,
    })).toBe('https://gemini.test/v1beta/models/gemini-x:streamGenerateContent?alt=sse');
    expect(resolveDirectEndpoint('https://gemini.test/v1beta/models/gemini-x:streamGenerateContent?alt=sse', 'gemini_generate_content', {
      model: 'gemini-x',
      stream: true,
    })).toBe('https://gemini.test/v1beta/models/gemini-x:streamGenerateContent?alt=sse');
    expect(() => resolveDirectEndpoint('https://gemini.test/v1beta', 'gemini_generate_content', {}))
      .toThrow('Gemini 请求需要 model');
    expect(() => resolveDirectEndpoint('   ', 'openai_compat')).toThrow('API 端点地址为空');
  });
});

// ─── AI gateway: request body builders ────────────────────────────────────

describe('ai-gateway: request body builders', () => {
  it('converts generic chat payloads into Anthropic Messages shape', () => {
    const body = buildClaudeRequestBody({
      model: 'claude-x',
      max_completion_tokens: 128,
      temperature: 0.3,
      top_p: 0.9,
      top_k: 5,
      stream: true,
      stop: ['STOP'],
      reasoning_effort: 'high',
      system: 'base system',
      messages: [
        { role: 'system', content: 'extra system' },
        { role: 'developer', content: 'developer system' },
        { role: 'user', content: 'u1' },
        { role: 'user', content: [{ type: 'text', text: 'u2' }, 'plain'] },
        {
          role: 'assistant',
          content: 'a1',
          tool_calls: [{ id: 'c1', type: 'function', function: { name: 'lookup', arguments: '{"q":1}' } }],
        },
        { role: 'tool', tool_call_id: 'c1', content: 'tool result' },
        { role: 'assistant', content: [{ type: 'text', text: 'a2' }] },
      ],
      tools: [{ type: 'function', function: { name: 'lookup', description: 'd', parameters: { type: 'object' } } }],
      tool_choice: { type: 'function', function: { name: 'lookup' } },
    });

    expect(body.model).toBe('claude-x');
    expect(body.max_tokens).toBe(128);
    expect(body.temperature).toBe(0.3);
    expect(body.top_p).toBe(0.9);
    expect(body.stream).toBe(true);
    expect(body.output_config).toEqual({ effort: 'high' });
    expect(body).not.toHaveProperty('stop');
    expect(body).not.toHaveProperty('top_k');
    expect(body).not.toHaveProperty('reasoning_effort');
    expect(body).not.toHaveProperty('max_completion_tokens');
    expect(body.system).toEqual([
      { type: 'text', text: 'base system' },
      { type: 'text', text: 'extra system' },
      { type: 'text', text: 'developer system' },
    ]);
    expect(body.tools).toEqual([
      { name: 'lookup', description: 'd', input_schema: { type: 'object' } },
    ]);
    expect(body.tool_choice).toEqual({ type: 'tool', name: 'lookup' });
    expect(body.messages).toEqual([
      {
        role: 'user',
        content: [{ type: 'text', text: 'u1' }, { type: 'text', text: 'u2' }, { type: 'text', text: 'plain' }],
      },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'a1' },
          { type: 'tool_use', id: 'c1', name: 'lookup', input: { q: 1 } },
        ],
      },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c1', content: 'tool result' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'a2' }] },
    ]);

    expect(buildClaudeRequestBody({ messages: [{ role: 'user', content: 'x' }], tool_choice: 'auto' }).tool_choice)
      .toEqual({ type: 'auto' });
    expect(buildClaudeRequestBody({ messages: [{ role: 'user', content: 'x' }], tool_choice: 'required' }).tool_choice)
      .toEqual({ type: 'any' });
    expect(buildClaudeRequestBody({ messages: [{ role: 'user', content: 'x' }], tool_choice: 'none' }).tool_choice)
      .toEqual({ type: 'none' });
    expect(() => buildClaudeRequestBody({ messages: [{ role: 'system', content: 'only system' }] }))
      .toThrow('Claude 直接发送需要至少一条有内容的对话消息');
  });

  it('converts generic chat payloads into OpenAI Responses shape and passes native payloads through', () => {
    const body = buildResponsesRequestBody({
      model: 'm',
      stream: true,
      max_tokens: 64,
      reasoning_effort: 'low',
      messages: [
        { role: 'system', content: 's' },
        { role: 'assistant', content: 'a' },
        { role: 'user', content: [{ type: 'text', text: 'u' }] },
        { role: 'user', content: '' },
      ],
      tools: [{ type: 'function', function: { name: 'f', description: 'd', parameters: { type: 'object' } } }],
      tool_choice: { type: 'function', function: { name: 'f' } },
      custom: 'keep',
    });

    expect(body).toMatchObject({
      model: 'm',
      stream: true,
      max_output_tokens: 64,
      reasoning: { effort: 'low' },
      custom: 'keep',
      input: [
        { role: 'developer', content: 's' },
        { role: 'assistant', content: 'a' },
        { role: 'user', content: 'u' },
      ],
      tools: [{ type: 'function', name: 'f', description: 'd', parameters: { type: 'object' } }],
      tool_choice: { type: 'function', name: 'f' },
    });
    expect(body).not.toHaveProperty('messages');
    expect(body).not.toHaveProperty('max_tokens');
    expect(body).not.toHaveProperty('reasoning_effort');

    const native = { model: 'm', input: [{ role: 'user', content: 'x' }] };
    expect(buildResponsesRequestBody(native)).toEqual(native);
  });

  it('converts generic chat payloads into Gemini generateContent shape and passes native payloads through', () => {
    const body = buildGeminiRequestBody({
      model: 'g',
      stream: true,
      max_tokens: 100,
      temperature: 0.5,
      top_p: 0.8,
      top_k: 10,
      messages: [
        { role: 'system', content: 'sys1' },
        { role: 'developer', content: 'sys2' },
        { role: 'user', content: 'u1' },
        { role: 'assistant', content: 'a1', tool_calls: [{ function: { name: 'f', arguments: '{"a":1}' } }] },
        { role: 'tool', name: 'f', content: 'res' },
      ],
      tools: [{ type: 'function', function: { name: 'f', description: 'd', parameters: { type: 'object' } } }],
      tool_choice: 'required',
      safetySettings: [{ category: 'x' }],
      cachedContent: 'cached-1',
    });

    expect(body).toEqual({
      contents: [
        { role: 'user', parts: [{ text: 'u1' }] },
        {
          role: 'model',
          parts: [{ text: 'a1' }, { functionCall: { name: 'f', args: { a: 1 } } }],
        },
        { role: 'user', parts: [{ functionResponse: { name: 'f', response: { result: 'res' } } }] },
      ],
      generationConfig: { maxOutputTokens: 100, temperature: 0.5, topP: 0.8, topK: 10 },
      systemInstruction: { parts: [{ text: 'sys1\n\nsys2' }] },
      safetySettings: [{ category: 'x' }],
      cachedContent: 'cached-1',
      tools: [{ functionDeclarations: [{ name: 'f', description: 'd', parameters: { type: 'object' } }] }],
      toolConfig: { functionCallingConfig: { mode: 'ANY' } },
    });

    expect(buildGeminiRequestBody({ messages: [{ role: 'user', content: 'x' }], tool_choice: 'none' }).toolConfig)
      .toEqual({ functionCallingConfig: { mode: 'NONE' } });
    expect(buildGeminiRequestBody({ messages: [{ role: 'user', content: 'x' }], tool_choice: 'auto' }).toolConfig)
      .toEqual({ functionCallingConfig: { mode: 'AUTO' } });
    expect(buildGeminiRequestBody({
      messages: [{ role: 'user', content: 'x' }],
      tool_choice: { type: 'function', function: { name: 'f' } },
    }).toolConfig).toEqual({ functionCallingConfig: { mode: 'ANY', allowedFunctionNames: ['f'] } });

    expect(buildGeminiRequestBody({ messages: [] }).contents).toEqual([{ role: 'user', parts: [{ text: '' }] }]);

    const native = buildGeminiRequestBody({
      model: 'g',
      stream: true,
      stream_options: {},
      contents: [{ role: 'user', parts: [{ text: 'native' }] }],
      generationConfig: { temperature: 0.1 },
    });
    expect(native).toEqual({
      contents: [{ role: 'user', parts: [{ text: 'native' }] }],
      generationConfig: { temperature: 0.1 },
    });
  });
});

// ─── AI gateway: response normalization ───────────────────────────────────

describe('ai-gateway: response parsing helpers', () => {
  it('normalizes OpenAI chat completions including reasoning, tools, truncation and usage', () => {
    const parsed = normalizeCompletionPayload({
      model: 'gpt-x',
      choices: [{
        message: {
          content: 'hello',
          reasoning_content: 'thinking',
          tool_calls: [{ id: 'c1', type: 'function', function: { name: 'f', arguments: '{"a":1}' } }],
        },
        finish_reason: 'tool_calls',
      }],
      usage: { prompt_tokens: 5, completion_tokens: 6, prompt_tokens_details: { cached_tokens: 2 } },
    }, 'openai_compat');
    expect(parsed).toMatchObject({
      text: 'hello',
      reasoningText: 'thinking',
      toolCalls: [{ id: 'c1', name: 'f', arguments: '{"a":1}' }],
      finishReason: 'tool_calls',
      truncated: false,
      usage: { promptTokens: 5, completionTokens: 6, cachedTokens: 2 },
      model: 'gpt-x',
    });

    const truncated = normalizeCompletionPayload({
      choices: [{ message: { content: 'partial' }, finish_reason: 'length' }],
    }, 'openai_compat');
    expect(truncated.truncated).toBe(true);
  });

  it('normalizes Claude, Gemini, Responses and Interactions payloads', () => {
    expect(normalizeCompletionPayload({
      model: 'claude-x',
      content: [
        { type: 'text', text: 'ok' },
        { type: 'thinking', thinking: 'hmm' },
        { type: 'tool_use', id: 't1', name: 'f', input: { a: 1 } },
      ],
      stop_reason: 'end_turn',
      usage: { input_tokens: 1, output_tokens: 2, cache_read_input_tokens: 1, cache_creation_input_tokens: 2 },
    }, 'claude_messages')).toMatchObject({
      text: 'ok',
      reasoningText: 'hmm',
      toolCalls: [{ id: 't1', name: 'f', arguments: '{"a":1}' }],
      finishReason: 'end_turn',
      truncated: false,
      usage: { promptTokens: 1, completionTokens: 2, cachedTokens: 1, cacheWriteTokens: 2 },
      model: 'claude-x',
    });

    expect(normalizeCompletionPayload({
      candidates: [{
        content: {
          parts: [
            { text: 'gx' },
            { text: 'gthink', thought: true },
            { functionCall: { name: 'g', args: { b: 2 } } },
          ],
        },
        finishReason: 'STOP',
      }],
      usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 4, cachedContentTokenCount: 1 },
      modelVersion: 'gemini-x',
    }, 'gemini_generate_content')).toMatchObject({
      text: 'gx',
      reasoningText: 'gthink',
      toolCalls: [{ name: 'g', arguments: '{"b":2}' }],
      finishReason: 'STOP',
      truncated: false,
      usage: { promptTokens: 3, completionTokens: 4, cachedTokens: 1 },
      model: 'gemini-x',
    });

    expect(normalizeCompletionPayload({
      promptFeedback: { blockReason: 'SAFETY' },
      candidates: [],
    }, 'gemini_generate_content')).toMatchObject({ finishReason: 'SAFETY', truncated: true });

    expect(normalizeCompletionPayload({
      status: 'completed',
      model: 'resp-m',
      output: [
        { type: 'message', content: [{ type: 'output_text', text: 'yo' }, { type: 'refusal', refusal: 'no' }] },
        { type: 'function_call', call_id: 'call-1', name: 'f', arguments: '{"x":1}' },
      ],
      usage: { input_tokens: 2, output_tokens: 3 },
    }, 'openai_responses')).toMatchObject({
      text: 'yo',
      reasoningText: 'no',
      toolCalls: [{ id: 'call-1', name: 'f', arguments: '{"x":1}' }],
      finishReason: 'completed',
      truncated: false,
      usage: { promptTokens: 2, completionTokens: 3 },
      model: 'resp-m',
    });

    expect(normalizeCompletionPayload({
      status: 'incomplete',
      incomplete_details: { reason: 'max_output_tokens' },
      output: [{ type: 'message', content: [{ type: 'output_text', text: 'cut' }] }],
    }, 'openai_responses')).toMatchObject({
      text: 'cut',
      finishReason: 'max_output_tokens',
      truncated: true,
    });

    expect(normalizeCompletionPayload({
      status: 'completed',
      model: 'inter-m',
      steps: [
        { type: 'model_output', content: [{ type: 'text', text: 'z' }, { type: 'thought', text: 'w' }] },
        { type: 'function_call', id: 'i1', name: 'f', arguments: '{}' },
      ],
      usage: { input_tokens: 1, output_tokens: 1 },
    }, 'gemini_interactions')).toMatchObject({
      text: 'z',
      reasoningText: 'w',
      toolCalls: [{ id: 'i1', name: 'f', arguments: '{}' }],
      truncated: false,
      usage: { promptTokens: 1, completionTokens: 1 },
      model: 'inter-m',
    });

    expect(normalizeCompletionPayload({
      status: 'requires_continuation',
      outputs: [{ type: 'text', text: 'partial' }],
    }, 'gemini_interactions')).toMatchObject({
      text: 'partial',
      finishReason: 'requires_continuation',
      truncated: true,
    });

    expect(normalizeCompletionPayload('plain text', 'openai_compat')).toEqual({
      text: 'plain text',
      reasoningText: '',
      toolCalls: [],
      truncated: false,
    });
    expect(normalizeCompletionPayload({ content: 'c', stop_reason: 'end_turn', model: 'm' }, 'openai_compat'))
      .toMatchObject({ text: 'c', finishReason: 'end_turn', model: 'm' });
    expect(normalizeCompletionPayload({ text: 't' }, 'openai_compat')).toMatchObject({ text: 't' });
  });

  it('extracts provider errors and token usage across provider shapes', () => {
    expect(extractProviderError({ error: { code: 'c', message: 'm' } })).toEqual({ code: 'c', message: 'm' });
    expect(extractProviderError({ type: 'error', response: { error: { type: 't', message: 'inner' } } }))
      .toEqual({ code: 't', message: 'inner' });
    expect(extractProviderError({ type: 'response.failed', response: { message: 'failed' } }))
      .toEqual({ code: null, message: 'failed' });
    expect(extractProviderError({ error: 'string error' })).toEqual({ code: null, message: 'string error' });
    expect(extractProviderError({ status: 'failed' })).toEqual({
      code: null,
      message: '模型服务返回了错误。',
    });
    expect(extractProviderError({ ok: true })).toBeNull();
    expect(extractProviderError(null)).toBeNull();

    expect(extractUsage({ prompt_tokens: 10, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 3 } }))
      .toEqual({ promptTokens: 10, completionTokens: 5, cachedTokens: 3 });
    expect(extractUsage({ input_tokens: 4, output_tokens: 6, cache_read_input_tokens: 1, cache_creation_input_tokens: 2 }))
      .toEqual({ promptTokens: 4, completionTokens: 6, cachedTokens: 1, cacheWriteTokens: 2 });
    expect(extractUsage({ total_input_tokens: 7, total_output_tokens: 8 }))
      .toEqual({ promptTokens: 7, completionTokens: 8 });
    expect(extractUsage({ prompt_tokens: -1, completion_tokens: 1.5 })).toBeUndefined();
    expect(extractUsage('bad')).toBeUndefined();
  });
});

// ─── AI gateway: direct completion ────────────────────────────────────────

describe('ai-gateway: sendDirectCompletion', () => {
  it('sends an OpenAI-compatible request and normalizes the JSON response', async () => {
    const fetchMock = stubFetch(async () => jsonResponse({
      model: 'gpt-x',
      choices: [{
        message: {
          content: 'hi',
          reasoning_content: 'why',
          tool_calls: [{ id: 'c1', type: 'function', function: { name: 'f', arguments: '{"a":1}' } }],
        },
        finish_reason: 'tool_calls',
      }],
      usage: { prompt_tokens: 5, completion_tokens: 6, prompt_tokens_details: { cached_tokens: 2 } },
    }));

    const result = await sendDirectCompletion(
      'https://api.test/v1',
      { model: 'm', messages: [{ role: 'user', content: 'hi' }], max_tokens: 10 },
      { 'X-Test': '1' },
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://api.test/v1/chat/completions');
    expect(init.method).toBe('POST');
    expect(init.redirect).toBe('error');
    expect(init.credentials).toBe('omit');
    const headers = new Headers(init.headers);
    expect(headers.get('content-type')).toBe('application/json');
    expect(headers.get('x-test')).toBe('1');
    expect(JSON.parse(String(init.body))).toMatchObject({ model: 'm', max_tokens: 10 });

    expect(result).toMatchObject({
      text: 'hi',
      reasoningText: 'why',
      toolCalls: [{ id: 'c1', name: 'f', arguments: '{"a":1}' }],
      finishReason: 'tool_calls',
      truncated: false,
      usage: { promptTokens: 5, completionTokens: 6, cachedTokens: 2 },
      model: 'gpt-x',
      httpStatus: 200,
      streamed: false,
    });
    expect(typeof result.durationMs).toBe('number');
    expect(result.rawText).toContain('"hi"');
  });

  it('adds Anthropic headers and parses Claude JSON responses', async () => {
    const fetchMock = stubFetch(async () => jsonResponse({
      model: 'claude-x',
      content: [{ type: 'text', text: 'ok' }, { type: 'thinking', thinking: 'hmm' }],
      stop_reason: 'end_turn',
      usage: { input_tokens: 1, output_tokens: 2 },
    }));

    const result = await sendDirectCompletion(
      'https://api.anthropic.com/v1/messages',
      { model: 'claude-x', messages: [{ role: 'user', content: 'hi' }] },
    );

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://api.anthropic.com/v1/messages');
    const headers = new Headers(init.headers);
    expect(headers.get('anthropic-version')).toBe('2023-06-01');
    expect(headers.get('anthropic-dangerous-direct-browser-access')).toBe('true');
    expect(JSON.parse(String(init.body))).toMatchObject({
      model: 'claude-x',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    });
    expect(result).toMatchObject({ text: 'ok', reasoningText: 'hmm', finishReason: 'end_turn', httpStatus: 200 });
  });

  it('handles Gemini, Responses and Interactions JSON endpoints', async () => {
    const geminiFetch = stubFetch(async () => jsonResponse({
      candidates: [{ content: { parts: [{ text: 'gx' }] }, finishReason: 'STOP' }],
    }));
    const gemini = await sendDirectCompletion(
      'https://gemini.test/v1beta/models/gemini-x:generateContent',
      { model: 'gemini-x', messages: [{ role: 'user', content: 'hi' }] },
    );
    expect(geminiFetch.mock.calls[0][0]).toBe('https://gemini.test/v1beta/models/gemini-x:generateContent');
    expect(gemini.text).toBe('gx');

    const responsesFetch = stubFetch(async () => jsonResponse({
      status: 'completed',
      output: [{ type: 'message', content: [{ type: 'output_text', text: 'rx' }] }],
    }));
    const responses = await sendDirectCompletion(
      'https://api.test/v1/responses',
      { model: 'mr', messages: [{ role: 'user', content: 'hi' }] },
    );
    expect(responsesFetch.mock.calls[0][0]).toBe('https://api.test/v1/responses');
    expect(responses.text).toBe('rx');

    const interactionsFetch = stubFetch(async () => jsonResponse({
      status: 'completed',
      steps: [{ type: 'model_output', content: [{ type: 'text', text: 'ix' }] }],
    }));
    const interactions = await sendDirectCompletion(
      'https://api.test/v1beta/interactions',
      { model: 'mi', messages: [{ role: 'user', content: 'hi' }] },
    );
    expect(interactionsFetch.mock.calls[0][0]).toBe('https://api.test/v1beta/interactions');
    expect(interactions.text).toBe('ix');
  });

  it('accumulates OpenAI SSE streams with reasoning, tools, usage and finish reason', async () => {
    const sse = [
      'data: {"choices":[{"delta":{"content":"He"}}],"model":"gpt-stream"}',
      '',
      'data: {"choices":[{"delta":{"content":"llo","reasoning_content":"think"}}]}',
      '',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c1","function":{"name":"f","arguments":"{\\"a\\""}}]}}]}',
      '',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":":1}"}}]}}]}',
      '',
      'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}',
      '',
      'data: {"choices":[],"usage":{"prompt_tokens":3,"completion_tokens":2}}',
      '',
      'data: [DONE]',
      '',
    ].join('\n');
    stubFetch(async () => textResponse(sse, { headers: { 'Content-Type': 'text/event-stream' } }));

    const result = await sendDirectCompletion(
      'https://api.test/v1',
      { model: 'm', stream: true, messages: [{ role: 'user', content: 'hi' }] },
    );

    expect(result).toMatchObject({
      text: 'Hello',
      reasoningText: 'think',
      toolCalls: [{ id: 'c1', name: 'f', arguments: '{"a":1}' }],
      finishReason: 'stop',
      truncated: false,
      usage: { promptTokens: 3, completionTokens: 2 },
      model: 'gpt-stream',
      streamed: true,
      httpStatus: 200,
    });
  });

  it('accumulates Claude, Responses, Gemini and Interactions SSE streams', async () => {
    const claudeSse = sseLines([
      { type: 'message_start', message: { model: 'claude-x', usage: { input_tokens: 10, output_tokens: 0 } } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '你好' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: '想想' } },
      { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'tu_1', name: 'lookup' } },
      { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"q":"a"}' } },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 5 } },
      { type: 'message_stop' },
    ]);
    stubSseFetch(claudeSse);
    const claude = await sendDirectCompletion(
      'https://api.anthropic.com/v1/messages',
      { model: 'claude-x', messages: [{ role: 'user', content: 'hi' }] },
    );
    expect(claude).toMatchObject({
      text: '你好',
      reasoningText: '想想',
      toolCalls: [{ id: 'tu_1', name: 'lookup', arguments: '{"q":"a"}' }],
      finishReason: 'end_turn',
      usage: { promptTokens: 10, completionTokens: 5 },
      model: 'claude-x',
      streamed: true,
    });

    const responsesSse = sseLines([
      { type: 'response.output_text.delta', delta: 'hi' },
      { type: 'response.reasoning_summary_text.delta', delta: 'think' },
      { type: 'response.completed', response: { status: 'completed', model: 'resp-m', usage: { input_tokens: 1, output_tokens: 2 } } },
    ]);
    stubSseFetch(responsesSse);
    const responses = await sendDirectCompletion(
      'https://api.test/v1/responses',
      { model: 'mr', stream: true, messages: [{ role: 'user', content: 'hi' }] },
    );
    expect(responses).toMatchObject({
      text: 'hi',
      reasoningText: 'think',
      finishReason: 'completed',
      usage: { promptTokens: 1, completionTokens: 2 },
      model: 'resp-m',
      streamed: true,
    });

    const geminiSse = sseLines([
      {
        candidates: [{
          content: { parts: [{ text: 'ga' }, { text: 'gthought', thought: true }, { functionCall: { name: 'g', args: { x: 1 } } }] },
          finishReason: 'STOP',
        }],
        usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 3 },
        modelVersion: 'gemini-m',
      },
    ]);
    stubSseFetch(geminiSse);
    const gemini = await sendDirectCompletion(
      'https://gemini.test/v1beta/models/gemini-x:streamGenerateContent?alt=sse',
      { model: 'gemini-x', stream: true, messages: [{ role: 'user', content: 'hi' }] },
    );
    expect(gemini).toMatchObject({
      text: 'ga',
      reasoningText: 'gthought',
      toolCalls: [{ name: 'g', arguments: '{"x":1}' }],
      finishReason: 'STOP',
      usage: { promptTokens: 2, completionTokens: 3 },
      model: 'gemini-m',
      streamed: true,
    });

    const interactionsSse = sseLines([
      { event_type: 'step.delta', delta: { type: 'text', text: 'ia' } },
      { event_type: 'interaction.completed', interaction: { status: 'completed', model: 'inter-m', usage: { input_tokens: 2, output_tokens: 4 } } },
    ]);
    stubSseFetch(interactionsSse);
    const interactions = await sendDirectCompletion(
      'https://api.test/v1beta/interactions',
      { model: 'mi', stream: true, messages: [{ role: 'user', content: 'hi' }] },
    );
    expect(interactions).toMatchObject({
      text: 'ia',
      finishReason: 'completed',
      usage: { promptTokens: 2, completionTokens: 4 },
      model: 'inter-m',
      streamed: true,
    });
  });

  it('rejects incomplete SSE streams, truncated finishes, empty responses and provider errors', async () => {
    stubSseFetch('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n');
    await expect(sendDirectCompletion('https://api.test/v1', { model: 'm', stream: true, messages: [] }))
      .rejects.toMatchObject({ kind: 'incomplete' });

    stubSseFetch('data: {"choices":[{"delta":{"content":"partial"},"finish_reason":"length"}]}\n\ndata: [DONE]\n\n');
    await expect(sendDirectCompletion('https://api.test/v1', { model: 'm', stream: true, messages: [] }))
      .rejects.toMatchObject({ kind: 'incomplete' });

    stubSseFetch(sseLines([{ type: 'error', error: { message: 'bad upstream' } }]));
    await expect(sendDirectCompletion('https://api.test/v1', { model: 'm', stream: true, messages: [] }))
      .rejects.toMatchObject({ kind: 'provider', message: 'API请求失败: bad upstream' });

    stubFetch(async () => jsonResponse({ choices: [{ message: { content: '' }, finish_reason: 'stop' }] }));
    await expect(sendDirectCompletion('https://api.test/v1', { model: 'm', messages: [] }))
      .rejects.toMatchObject({ kind: 'empty_response' });

    stubFetch(async () => jsonResponse({ error: { code: 'bad', message: 'nope' } }));
    await expect(sendDirectCompletion('https://api.test/v1', { model: 'm', messages: [] }))
      .rejects.toMatchObject({ kind: 'provider', providerCode: 'bad', providerMessage: 'nope', httpStatus: 200 });

    stubFetch(async () => jsonResponse({ choices: [{ message: { content: 'partial' }, finish_reason: 'length' }] }));
    await expect(sendDirectCompletion('https://api.test/v1', { model: 'm', messages: [] }))
      .rejects.toMatchObject({ kind: 'incomplete' });

    stubFetch(async () => jsonResponse({ status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, output: [] }));
    await expect(sendDirectCompletion('https://api.test/v1/responses', { model: 'm', messages: [] }))
      .rejects.toMatchObject({ kind: 'incomplete' });

    stubFetch(async () => jsonResponse({ status: 'requires_continuation', steps: [{ type: 'text', text: 'x' }] }));
    await expect(sendDirectCompletion('https://api.test/v1beta/interactions', { model: 'm', messages: [] }))
      .rejects.toMatchObject({ kind: 'incomplete' });
  });

  it('maps HTTP errors, invalid JSON and network failures to typed gateway errors', async () => {
    stubFetch(async () => jsonResponse(
      { error: { code: 'rate_limit', message: 'slow down' } },
      { status: 429, statusText: 'Too Many Requests', headers: { 'Retry-After': '2' } },
    ));
    await expect(sendDirectCompletion('https://api.test/v1', { model: 'm', messages: [] })).rejects.toMatchObject({
      name: 'AiGatewayError',
      kind: 'http',
      httpStatus: 429,
      providerCode: 'rate_limit',
      providerMessage: 'slow down',
      retryAfterMs: 2000,
      message: 'API请求失败: 429 slow down',
    });
    try {
      await sendDirectCompletion('https://api.test/v1', { model: 'm', messages: [] });
    } catch (error) {
      expect(isAiGatewayError(error)).toBe(true);
      expect(error).toBeInstanceOf(AiGatewayError);
    }

    stubFetch(async () => textResponse('server exploded', { status: 503, statusText: 'Service Unavailable' }));
    await expect(sendDirectCompletion('https://api.test/v1', { model: 'm', messages: [] })).rejects.toMatchObject({
      kind: 'http',
      httpStatus: 503,
      providerMessage: 'server exploded',
      message: 'API请求失败: 503 server exploded',
    });

    stubFetch(async () => textResponse('', { status: 500, statusText: 'Internal Error' }));
    await expect(sendDirectCompletion('https://api.test/v1', { model: 'm', messages: [] })).rejects.toMatchObject({
      kind: 'http',
      message: 'API请求失败: 500 Internal Error',
    });

    stubFetch(async () => textResponse('<html>not json</html>', { status: 200, headers: { 'Content-Type': 'text/html' } }));
    await expect(sendDirectCompletion('https://api.test/v1', { model: 'm', messages: [] }))
      .rejects.toMatchObject({ kind: 'invalid_response' });

    stubFetch(async () => { throw new Error('boom'); });
    await expect(sendDirectCompletion('https://api.test/v1', { model: 'm', messages: [] }))
      .rejects.toMatchObject({ kind: 'network', message: 'API 请求网络失败：boom' });
  });

  it('parses a JSON body returned alongside an event-stream content type as non-streamed', async () => {
    stubFetch(async () => textResponse(JSON.stringify({
      choices: [{ message: { content: 'json-body' }, finish_reason: 'stop' }],
    }), { headers: { 'Content-Type': 'text/event-stream' } }));
    const result = await sendDirectCompletion('https://api.test/v1', { model: 'm', stream: true, messages: [] });
    expect(result).toMatchObject({ text: 'json-body', streamed: false });
  });

  it('honors pre-aborted and mid-flight abort signals', async () => {
    const reason = new Error('stop-now');
    const controller = new AbortController();
    controller.abort(reason);
    const fetchMock = stubFetch(async () => jsonResponse({}));
    await expect(sendDirectCompletion('https://api.test/v1', { model: 'm', messages: [] }, {}, controller.signal))
      .rejects.toBe(reason);
    expect(fetchMock).not.toHaveBeenCalled();

    const live = new AbortController();
    const liveReason = new Error('cancel-live');
    stubFetch((_url, init) => new Promise<Response>((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => {
        reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
      });
      setTimeout(() => live.abort(liveReason), 0);
    }));
    await expect(sendDirectCompletion('https://api.test/v1', { model: 'm', messages: [] }, {}, live.signal))
      .rejects.toBe(liveReason);
  });
});

// ─── AI gateway: Tavern completion, headers and model list ────────────────

describe('ai-gateway: host headers and Tavern completion', () => {
  it('reads host request headers from the legacy API object, then context, and degrades to {}', () => {
    const g = globalThis as AnyRecord;
    g.SillyTavern_API_ACU = { getRequestHeaders: () => ({ 'X-A': '1' }) };
    expect(getHostRequestHeaders()).toEqual({ 'X-A': '1' });

    delete g.SillyTavern_API_ACU;
    g.SillyTavern = { getContext: () => ({ getRequestHeaders: () => ({ 'X-B': '2' }) }) };
    expect(getHostRequestHeaders()).toEqual({ 'X-B': '2' });

    g.SillyTavern = { getContext: () => ({ getRequestHeaders: () => { throw new Error('host down'); } }) };
    expect(getHostRequestHeaders()).toEqual({});
    delete g.SillyTavern;
    expect(getHostRequestHeaders()).toEqual({});
  });

  it('routes Tavern completions through generateRaw and maps camelCase options', async () => {
    const generateRaw = vi.fn(async (config: AnyRecord) => {
      expect(config.ordered_prompts).toEqual([
        { role: 'system', content: 'sys' },
        { role: 'user', content: 'hi' },
      ]);
      expect(config.generation_id).toBe('gen-1');
      expect(config.should_stream).toBe(true);
      expect(config.should_silence).toBe(true);
      expect(config.temperature).toBe(0.2);
      expect(config).not.toHaveProperty('generationId');
      expect(config).not.toHaveProperty('shouldStream');
      expect(config).not.toHaveProperty('shouldSilence');
      return 'tavern-ok';
    });
    (globalThis as AnyRecord).TavernHelper = { generateRaw };

    const result = await sendTavernCompletion(
      [{ role: 'system', content: 'sys' }, { role: 'user', content: 'hi' }],
      { generationId: 'gen-1', shouldStream: true, shouldSilence: true, temperature: 0.2 },
    );
    expect(result).toMatchObject({
      text: 'tavern-ok',
      reasoningText: '',
      toolCalls: [],
      truncated: false,
      rawText: 'tavern-ok',
      streamed: true,
    });
    expect(typeof result.durationMs).toBe('number');
  });

  it('respects explicit ordered_prompts and uses context.generateRaw as fallback', async () => {
    const generateRaw = vi.fn(async (config: AnyRecord) => {
      expect(config.ordered_prompts).toEqual(['preset-prompt']);
      return 'ctx-ok';
    });
    (globalThis as AnyRecord).SillyTavern = { getContext: () => ({ generateRaw }) };
    const result = await sendTavernCompletion(
      [{ role: 'user', content: 'hi' }],
      { ordered_prompts: ['preset-prompt'], generation_id: 'keep-id' },
    );
    expect(result.text).toBe('ctx-ok');
    expect(generateRaw).toHaveBeenCalledWith(expect.objectContaining({
      ordered_prompts: ['preset-prompt'],
      generation_id: 'keep-id',
    }));
  });

  it('supports generateQuietPrompt with single and multi-message prompt text', async () => {
    const generateQuietPrompt = vi.fn(async () => 'quiet-ok');
    (globalThis as AnyRecord).SillyTavern = { getContext: () => ({ generateQuietPrompt }) };

    const single = await sendTavernCompletion([{ role: 'user', content: 'only' }], { skipWian: true });
    expect(single.text).toBe('quiet-ok');
    expect(generateQuietPrompt).toHaveBeenLastCalledWith('only', false, true);

    await sendTavernCompletion(
      [
        { role: 'system', content: 's' },
        { role: 'user', content: '' },
        { role: 'assistant', content: 'a' },
      ],
      { quietToLoud: true, quietImage: 'img.png', responseLength: 120 },
    );
    expect(generateQuietPrompt).toHaveBeenLastCalledWith(
      'system:\ns\n\nassistant:\na',
      true,
      false,
      'img.png',
      undefined,
      120,
      undefined,
    );
  });

  it('reports empty results, provider failures, missing APIs and cancellation', async () => {
    (globalThis as AnyRecord).TavernHelper = { generateRaw: vi.fn(async () => '   ') };
    await expect(sendTavernCompletion([{ role: 'user', content: 'x' }]))
      .rejects.toMatchObject({ kind: 'empty_response' });

    (globalThis as AnyRecord).TavernHelper = { generateRaw: vi.fn(async () => { throw new Error('host broke'); }) };
    await expect(sendTavernCompletion([{ role: 'user', content: 'x' }]))
      .rejects.toMatchObject({ kind: 'provider', message: '酒馆转接发送失败：host broke' });

    delete (globalThis as AnyRecord).TavernHelper;
    delete (globalThis as AnyRecord).SillyTavern;
    await expect(sendTavernCompletion([{ role: 'user', content: 'x' }]))
      .rejects.toMatchObject({ kind: 'host_unavailable' });

    const reason = new Error('cancel-gen');
    const controller = new AbortController();
    controller.abort(reason);
    await expect(sendTavernCompletion([{ role: 'user', content: 'x' }], {}, controller.signal)).rejects.toBe(reason);

    const stopGenerationById = vi.fn();
    (globalThis as AnyRecord).TavernHelper = {
      generateRaw: vi.fn(() => new Promise(() => undefined)),
      stopGenerationById,
    };
    const live = new AbortController();
    const liveReason = new Error('stop-generation');
    const pending = sendTavernCompletion(
      [{ role: 'user', content: 'x' }],
      { generationId: 'gen-9' },
      live.signal,
    );
    live.abort(liveReason);
    await expect(pending).rejects.toBe(liveReason);
    expect(stopGenerationById).toHaveBeenCalledWith('gen-9');
  });
});

describe('ai-gateway: model list', () => {
  it('resolves model list endpoints across providers and preserves queries', () => {
    expect(resolveModelsEndpoint('')).toBe('');
    expect(resolveModelsEndpoint('https://api.test/v1')).toBe('https://api.test/v1/models');
    expect(resolveModelsEndpoint('https://api.test/v1/')).toBe('https://api.test/v1/models');
    expect(resolveModelsEndpoint('https://api.test/v1/chat/completions')).toBe('https://api.test/v1/models');
    expect(resolveModelsEndpoint('https://api.test/v1/responses')).toBe('https://api.test/v1/models');
    expect(resolveModelsEndpoint('https://api.test/v1/messages')).toBe('https://api.test/v1/models');
    expect(resolveModelsEndpoint('https://api.test/v1/rerank')).toBe('https://api.test/v1/models');
    expect(resolveModelsEndpoint('https://api.test/v1/embeddings')).toBe('https://api.test/v1/models');
    expect(resolveModelsEndpoint('https://api.test/v1/models')).toBe('https://api.test/v1/models');
    expect(resolveModelsEndpoint('https://api.test')).toBe('https://api.test/models');
    expect(resolveModelsEndpoint('https://api.test/v1/chat/completions?foo=1')).toBe('https://api.test/v1/models?foo=1');
    expect(resolveModelsEndpoint('https://generativelanguage.googleapis.com')).toBe('https://generativelanguage.googleapis.com/v1beta/models');
    expect(resolveModelsEndpoint('https://generativelanguage.googleapis.com/v1beta')).toBe('https://generativelanguage.googleapis.com/v1beta/models');
    expect(resolveModelsEndpoint('https://gemini.test/v1beta/models/gemini-2:generateContent?alt=sse&key=abc'))
      .toBe('https://gemini.test/v1beta/models?key=abc');
    expect(resolveModelsEndpoint('https://gemini.test/v1beta/models/gemini-2:streamGenerateContent'))
      .toBe('https://gemini.test/v1beta/models');
  });

  it('fetches and normalizes model ids', async () => {
    const fetchMock = stubFetch(async () => jsonResponse({
      object: 'list',
      data: [{ id: 'gpt-4' }, { id: 'models/gpt-3.5' }, { id: 'gpt-4' }, { name: 'gemini-x' }],
    }));
    const result = await fetchAvailableModels('https://api.test/v1', { Authorization: 'Bearer k' });
    expect(result).toEqual({ success: true, models: ['gpt-4', 'gpt-3.5', 'gemini-x'] });
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://api.test/v1/models');
    expect(init.method).toBe('GET');
    expect(init.redirect).toBe('error');
    const headers = new Headers(init.headers);
    expect(headers.get('accept')).toBe('application/json');
    expect(headers.get('authorization')).toBe('Bearer k');

    stubFetch(async () => jsonResponse({ models: [{ name: 'models/g2' }] }));
    expect(await fetchAvailableModels('https://api.test/v1')).toEqual({ success: true, models: ['g2'] });

    stubFetch(async () => jsonResponse(['a', { model: 'models/b' }]));
    expect(await fetchAvailableModels('https://api.test/v1')).toEqual({ success: true, models: ['a', 'b'] });

    stubFetch(async () => jsonResponse({ data: [] }));
    expect(await fetchAvailableModels('https://api.test/v1'))
      .toEqual({ success: false, error: '未能解析模型数据或列表为空。' });
  });

  it('maps model list failures to structured errors', async () => {
    expect(await fetchAvailableModels('   ')).toEqual({ success: false, error: '请输入API基础URL。' });

    const aborted = new AbortController();
    aborted.abort();
    expect(await fetchAvailableModels('https://api.test/v1', {}, aborted.signal))
      .toEqual({ success: false, error: '模型列表请求已取消。' });

    stubFetch(async () => textResponse(JSON.stringify({ message: 'Unauthorized' }), { status: 401, statusText: 'Unauthorized' }));
    const unauthorized = await fetchAvailableModels('https://api.test/v1');
    expect(unauthorized.success).toBe(false);
    expect(unauthorized.error).toContain('API端点状态检查失败: 401 Unauthorized');
    expect(unauthorized.error).toContain('请检查 API Key');

    stubFetch(async () => textResponse(JSON.stringify({ message: 'missing' }), { status: 404, statusText: 'Not Found' }));
    const notFound = await fetchAvailableModels('https://api.test/v1');
    expect(notFound.success).toBe(false);
    expect(notFound.error).toContain('请检查接口地址是否完整');

    stubFetch(async () => jsonResponse({ cancelled: true }));
    const cancelled = await fetchAvailableModels('https://api.test/v1');
    expect(cancelled.success).toBe(false);
    expect(cancelled.error).toContain('已取消连接自定义端点');

    stubFetch(async () => jsonResponse({ error: { message: 'bad key' } }));
    expect(await fetchAvailableModels('https://api.test/v1'))
      .toEqual({ success: false, error: 'API请求失败: bad key' });

    stubFetch(async () => textResponse('not json', { status: 200 }));
    expect(await fetchAvailableModels('https://api.test/v1'))
      .toEqual({ success: false, error: '模型列表响应不是合法 JSON。' });

    stubFetch(async () => { throw new Error('offline'); });
    const offline = await fetchAvailableModels('https://api.test/v1');
    expect(offline.success).toBe(false);
    expect(offline.error).toBe('API 请求网络失败：offline');

    const live = new AbortController();
    stubFetch((_url, init) => new Promise<Response>((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => {
        reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
      });
      setTimeout(() => live.abort(), 0);
    }));
    expect(await fetchAvailableModels('https://api.test/v1', {}, live.signal))
      .toEqual({ success: false, error: '模型列表请求已取消。' });
  });
});

// ─── Vector embedding gateway ─────────────────────────────────────────────

describe('vector-embedding-gateway: helpers', () => {
  it('L2-normalizes vectors and tolerates zero or non-finite values', () => {
    const normalized = l2NormalizeEmbedding([3, 4]);
    expect(normalized[0]).toBeCloseTo(0.6);
    expect(normalized[1]).toBeCloseTo(0.8);
    expect(l2NormalizeEmbedding([0, 0])).toEqual([0, 0]);
    expect(l2NormalizeEmbedding([Number.NaN, 3])).toEqual([0, 1]);
    expect(l2NormalizeEmbedding([])).toEqual([]);
  });

  it('exports defaults and validates required config before calling fetch', async () => {
    expect(DEFAULT_EMBEDDING_BATCH_SIZE).toBe(30);
    expect(DEFAULT_EMBEDDING_TIMEOUT_MS).toBe(45_000);
    const fetchMock = stubFetch(async () => jsonResponse({}));

    await expect(fetchEmbeddings({ model: 'm' }, ['x'])).rejects.toMatchObject({
      name: 'VectorEmbeddingError',
      kind: 'request',
      message: '缺少 embeddingEndpoint，无法生成纪要向量索引。',
    });
    await expect(fetchEmbeddings({ endpoint: 'https://e.test/v1' }, ['x'])).rejects.toMatchObject({
      kind: 'request',
      message: '缺少 embeddingModel，无法生成纪要向量索引。',
    });
    expect(await fetchEmbeddings({ endpoint: 'https://e.test/v1', model: 'm' }, [])).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('vector-embedding-gateway: requests and batching', () => {
  it('batches OpenAI-compatible requests, restores global indices and merges headers/body', async () => {
    const fetchMock = stubFetch(async (_url, init) => {
      const body = JSON.parse(String(init.body)) as { input: string[] };
      return jsonResponse({
        data: body.input
          .map((text, index) => ({ index, embedding: [Number(text.slice(1)), 1] }))
          .reverse(),
      });
    });

    const results = await fetchEmbeddings({
      endpoint: 'https://embed.test/v1',
      apiKey: 'sk-x',
      model: 'm',
      batchSize: 2,
      concurrency: 1,
      headers: { 'content-type': 'application/x-custom', 'X-Extra': '1' },
      extraBody: { dimensions: 4 },
    }, ['t0', 't1', 't2', 't3', 't4']);

    expect(results.map((item) => item.index)).toEqual([0, 1, 2, 3, 4]);
    expect(results.map((item) => item.embedding[0])).toEqual([0, 1, 2, 3, 4]);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    const requests = fetchMock.mock.calls.map((call) => {
      const init = call[1] as RequestInit;
      const headers = Object.fromEntries(Object.entries(init.headers as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]));
      return { url: String(call[0]), method: init.method, body: JSON.parse(String(init.body)) as AnyRecord, headers };
    });
    for (const request of requests) {
      expect(request.url).toBe('https://embed.test/v1/embeddings');
      expect(request.method).toBe('POST');
      expect(request.body.model).toBe('m');
      expect(request.body.dimensions).toBe(4);
      expect(request.headers['content-type']).toBe('application/x-custom');
      expect(request.headers.authorization).toBe('Bearer sk-x');
      expect(request.headers['x-extra']).toBe('1');
    }
    const inputTexts = requests.map((request) => request.body.input as string[]).sort((a, b) => a[0].localeCompare(b[0]));
    expect(inputTexts).toEqual([['t0', 't1'], ['t2', 't3'], ['t4']]);
  });

  it('supports persisted field aliases and default/timeout settings', async () => {
    const fetchMock = stubFetch(async (_url, init) => {
      const body = JSON.parse(String(init.body)) as { input: string[] };
      return jsonResponse({ data: body.input.map((_text, index) => ({ index, embedding: [1] })) });
    });
    const results = await fetchEmbeddings({
      embeddingEndpoint: 'https://embed.test/v1',
      embeddingApiKey: 'sk-alias',
      embeddingModel: 'alias-model',
      summaryIndexArchiveMaxConcurrency: 2,
    }, ['a', 'b', 'c']);
    expect(results).toHaveLength(3);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const firstHeaders = (fetchMock.mock.calls[0][1] as RequestInit).headers as Record<string, string>;
    expect(firstHeaders.Authorization).toBe('Bearer sk-alias');
    expect((JSON.parse(String((fetchMock.mock.calls[0][1] as RequestInit).body)) as AnyRecord).model).toBe('alias-model');
  });

  it('limits concurrent batch requests', async () => {
    let active = 0;
    let maxActive = 0;
    stubFetch(async (_url, init) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active -= 1;
      const body = JSON.parse(String(init.body)) as { input: string[] };
      return jsonResponse({ data: body.input.map((_text, index) => ({ index, embedding: [1] })) });
    });
    const results = await fetchEmbeddings({
      endpoint: 'https://embed.test/v1',
      model: 'm',
      batchSize: 2,
      concurrency: 2,
    }, Array.from({ length: 8 }, (_, index) => `t${index}`));
    expect(results).toHaveLength(8);
    expect(maxActive).toBe(2);
  });

  it('resolves endpoint formats and supports Ollama legacy and batch modes', async () => {
    const seenUrls: string[] = [];
    const openAiFetch = stubFetch(async (url, init) => {
      seenUrls.push(url);
      const body = JSON.parse(String(init.body)) as { input?: string[]; prompt?: string };
      if (body.prompt !== undefined) return jsonResponse({ embedding: [9, 8] });
      if (Array.isArray(body.input) && url.endsWith('/api/embed')) {
        return jsonResponse({ embeddings: body.input.map((_item, index) => [index, 1]) });
      }
      return jsonResponse({ data: (body.input ?? []).map((_item, index) => ({ index, embedding: [1] })) });
    });

    await fetchEmbeddings({ endpoint: 'https://embed.test', model: 'm' }, ['a']);
    expect(seenUrls.pop()).toBe('https://embed.test/v1/embeddings');
    await fetchEmbeddings({ endpoint: 'https://embed.test/v1', model: 'm' }, ['a']);
    expect(seenUrls.pop()).toBe('https://embed.test/v1/embeddings');
    await fetchEmbeddings({ endpoint: 'https://embed.test/v1/embeddings', model: 'm' }, ['a']);
    expect(seenUrls.pop()).toBe('https://embed.test/v1/embeddings');
    await fetchEmbeddings({ endpoint: 'https://proxy.test/openai', model: 'm' }, ['a']);
    expect(seenUrls.pop()).toBe('https://proxy.test/openai/embeddings');

    const legacy = await fetchEmbeddings({ endpoint: 'https://ollama.test/api', model: 'm', batchSize: 5 }, ['a', 'b', 'c']);
    expect(legacy.map((item) => item.embedding)).toEqual([[9, 8], [9, 8], [9, 8]]);
    expect(openAiFetch).toHaveBeenCalledTimes(4 + 3);
    const legacyCalls = openAiFetch.mock.calls.slice(4).map((call) => ({
      url: String(call[0]),
      body: JSON.parse(String((call[1] as RequestInit).body)) as AnyRecord,
    }));
    expect(legacyCalls.map((call) => call.url)).toEqual([
      'https://ollama.test/api/embeddings',
      'https://ollama.test/api/embeddings',
      'https://ollama.test/api/embeddings',
    ]);
    expect(legacyCalls.map((call) => call.body.prompt)).toEqual(['a', 'b', 'c']);
    expect(legacyCalls[0].body.input).toBeUndefined();

    const forcedOllama = await fetchEmbeddings({ endpoint: 'https://ollama.test', model: 'm', format: 'ollama' }, ['a']);
    expect(forcedOllama).toEqual([{ index: 0, embedding: [9, 8] }]);
    expect(String(openAiFetch.mock.calls.at(-1)?.[0])).toBe('https://ollama.test/api/embeddings');

    const batched = await fetchEmbeddings({ endpoint: 'https://ollama.test/api/embed', model: 'm' }, ['a', 'b']);
    expect(batched).toEqual([
      { index: 0, embedding: [0, 1] },
      { index: 1, embedding: [1, 1] },
    ]);
    const batchBody = JSON.parse(String((openAiFetch.mock.calls.at(-1)?.[1] as RequestInit).body)) as AnyRecord;
    expect(batchBody).toEqual({ model: 'm', input: ['a', 'b'] });
  });
});

describe('vector-embedding-gateway: error classification and cancellation', () => {
  it.each([
    [401, 'credential', null],
    [403, 'credential', null],
    [400, 'request', null],
    [404, 'request', null],
    [422, 'request', null],
    [413, 'limited-retryable', null],
    [408, 'retryable', null],
    [429, 'retryable', 3000],
    [500, 'retryable', null],
    [503, 'retryable', null],
  ] as const)('classifies HTTP %i as %s', async (status, kind, retryAfterMs) => {
    stubFetch(async () => jsonResponse(
      { error: { code: `code-${status}`, message: `msg-${status}` } },
      { status, headers: status === 429 ? { 'Retry-After': '3' } : {} },
    ));
    const error = await fetchEmbeddings({
      endpoint: 'https://embed.test/v1',
      apiKey: 'sk-secret-xyz',
      model: 'm',
    }, ['x']).catch((value) => value as VectorEmbeddingError);

    expect(isVectorEmbeddingError(error)).toBe(true);
    expect(error).toMatchObject({
      name: 'VectorEmbeddingError',
      kind,
      httpStatus: status,
      providerCode: `code-${status}`,
      providerMessage: `msg-${status}`,
      endpoint: 'https://embed.test/v1/embeddings',
      model: 'm',
    });
    if (retryAfterMs !== null) expect(error.retryAfterMs).toBe(retryAfterMs);
    expect(error.message).toContain(`msg-${status}`);
    expect(error.message).not.toContain('sk-secret-xyz');
  });

  it('masks secrets echoed back by the provider in embedding errors', async () => {
    const secret = 'sk-secret-embed-0123456789abcdef';
    stubFetch(async () => jsonResponse(
      { error: { code: 'invalid_key', message: `Incorrect API key provided: ${secret}` } },
      { status: 401 },
    ));
    const error = await fetchEmbeddings({
      endpoint: 'https://embed.test/v1',
      apiKey: secret,
      model: 'm',
    }, ['x']).catch((value) => value as VectorEmbeddingError);
    expect(error.message).not.toContain(secret);
    expect(error.providerMessage).not.toContain(secret);
    expect(error.message).toContain('sk-***');
  });

  it('parses non-JSON HTTP error bodies and provider-contract failures', async () => {
    stubFetch(async () => textResponse('gateway down', { status: 502, statusText: 'Bad Gateway' }));
    await expect(fetchEmbeddings({ endpoint: 'https://e.test/v1', model: 'm' }, ['x'])).rejects.toMatchObject({
      kind: 'retryable',
      httpStatus: 502,
      providerCode: null,
      providerMessage: 'gateway down',
      message: 'Embedding 请求失败 502: gateway down',
    });

    stubFetch(async () => jsonResponse({ error: { code: 'bad', message: 'invalid' } }));
    await expect(fetchEmbeddings({ endpoint: 'https://e.test/v1', model: 'm' }, ['x'])).rejects.toMatchObject({
      kind: 'provider-contract',
      httpStatus: 200,
      providerCode: 'bad',
      providerMessage: 'invalid',
    });

    stubFetch(async () => textResponse('<html>oops</html>', { status: 200 }));
    await expect(fetchEmbeddings({ endpoint: 'https://e.test/v1', model: 'm' }, ['x'])).rejects.toMatchObject({
      kind: 'provider-contract',
      httpStatus: 200,
    });

    stubFetch(async () => jsonResponse({ data: [{ index: 0, embedding: [] }] }));
    await expect(fetchEmbeddings({ endpoint: 'https://e.test/v1', model: 'm' }, ['x'])).rejects.toMatchObject({
      kind: 'provider-contract',
      message: 'Embedding 响应中没有可用向量。',
    });

    stubFetch(async () => jsonResponse({ data: [{ index: 0, embedding: [1] }] }));
    await expect(fetchEmbeddings({ endpoint: 'https://e.test/v1', model: 'm', batchSize: 5 }, ['a', 'b']))
      .rejects.toMatchObject({ kind: 'provider-contract', message: 'Embedding 响应条数不完整：期望 2 条，实际 1 条。' });

    stubFetch(async () => jsonResponse({
      data: [{ index: 0, embedding: [1] }, { index: 0, embedding: [2] }],
    }));
    await expect(fetchEmbeddings({ endpoint: 'https://e.test/v1', model: 'm' }, ['a', 'b']))
      .rejects.toMatchObject({ kind: 'provider-contract', message: 'Embedding 响应索引重复：index=0。' });

    stubFetch(async () => jsonResponse({
      data: [{ index: 0, embedding: [1] }, { index: 5, embedding: [2] }],
    }));
    await expect(fetchEmbeddings({ endpoint: 'https://e.test/v1', model: 'm' }, ['a', 'b']))
      .rejects.toMatchObject({
        kind: 'provider-contract',
        message: 'Embedding 响应索引越界：index=5，本批共 2 条输入。',
      });

    stubFetch(async () => jsonResponse({
      data: [{ index: 0, embedding: [1, 2] }, { index: 1, embedding: [1, 2, 3] }],
    }));
    await expect(fetchEmbeddings({ endpoint: 'https://e.test/v1', model: 'm' }, ['a', 'b']))
      .rejects.toMatchObject({
        kind: 'provider-contract',
        message: 'Embedding 维度不一致：期望全部为 2，实际为 2、3。',
      });
  });

  it('classifies network failures and timeouts', async () => {
    stubFetch(async () => { throw new Error('ECONNREFUSED'); });
    await expect(fetchEmbeddings({ endpoint: 'https://e.test/v1', model: 'm' }, ['x'])).rejects.toMatchObject({
      kind: 'retryable',
      message: 'Embedding 请求网络失败：ECONNREFUSED',
    });

    vi.useFakeTimers();
    const fetchMock = vi.fn((_url: string, init: RequestInit = {}) => new Promise<Response>((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => {
        reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
      });
    }));
    vi.stubGlobal('fetch', fetchMock);
    const promise = fetchEmbeddings({ endpoint: 'https://e.test/v1', model: 'm', timeoutMs: 1000 }, ['x']);
    const errorPromise = promise.catch((error) => error as VectorEmbeddingError);
    await vi.advanceTimersByTimeAsync(1000);
    const error = await errorPromise;
    expect(error).toMatchObject({ kind: 'retryable' });
    expect(error.message).toContain('超时（1000ms');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('honors external abort signals', async () => {
    const reason = new Error('external-stop');
    const controller = new AbortController();
    controller.abort(reason);
    const fetchMock = stubFetch(async () => jsonResponse({ data: [] }));
    await expect(fetchEmbeddings({ endpoint: 'https://e.test/v1', model: 'm' }, ['x'], controller.signal))
      .rejects.toBe(reason);
    expect(fetchMock).not.toHaveBeenCalled();

    const live = new AbortController();
    const liveReason = new Error('external-live');
    stubFetch((_url, init) => new Promise<Response>((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => {
        reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
      });
      setTimeout(() => live.abort(liveReason), 0);
    }));
    await expect(fetchEmbeddings({ endpoint: 'https://e.test/v1', model: 'm' }, ['x'], live.signal))
      .rejects.toBe(liveReason);
  });
});

// ─── Vector rerank gateway ────────────────────────────────────────────────

describe('vector-rerank-gateway: helpers and validation', () => {
  it('normalizes batch sizes and splits documents into offsets', () => {
    expect(DEFAULT_RERANK_BATCH_SIZE).toBe(300);
    expect(MIN_RERANK_BATCH_SIZE).toBe(10);
    expect(MAX_RERANK_BATCH_SIZE).toBe(500);
    expect(DEFAULT_RERANK_TIMEOUT_MS).toBe(30_000);
    expect(MAX_RERANK_DOCUMENT_CHARS).toBe(2000);
    expect(normalizeRerankBatchSize(undefined)).toBe(300);
    expect(normalizeRerankBatchSize('abc')).toBe(300);
    expect(normalizeRerankBatchSize(0)).toBe(300);
    expect(normalizeRerankBatchSize(-5)).toBe(300);
    expect(normalizeRerankBatchSize(1)).toBe(10);
    expect(normalizeRerankBatchSize(99999)).toBe(500);
    expect(normalizeRerankBatchSize(250.7)).toBe(250);
    expect(normalizeRerankBatchSize('bad', 50)).toBe(50);

    expect(splitRerankDocumentsIntoBatches([], 10)).toEqual([]);
    const batches = splitRerankDocumentsIntoBatches(Array.from({ length: 25 }, (_, i) => `d${i}`), 10);
    expect(batches.map((batch) => batch.offset)).toEqual([0, 10, 20]);
    expect(batches.map((batch) => batch.documents.length)).toEqual([10, 10, 5]);
  });

  it('validates config and returns early for empty input', async () => {
    const fetchMock = stubFetch(async () => jsonResponse({ results: [] }));
    await expect(fetchRerankScores({ model: 'm' }, 'q', ['a'])).rejects.toMatchObject({
      name: 'VectorRerankError',
      kind: 'request',
      message: '缺少 rerankEndpoint，无法执行向量重排。',
    });
    await expect(fetchRerankScores({ endpoint: 'https://r.test/v1/rerank' }, 'q', ['a'])).rejects.toMatchObject({
      kind: 'request',
      message: '缺少 rerankModel，无法执行向量重排。',
    });
    expect(await fetchRerankScores({ endpoint: 'https://r.test', model: 'm' }, '  ', ['a'])).toEqual([]);
    expect(await fetchRerankScores({ endpoint: 'https://r.test', model: 'm' }, 'q', [])).toEqual([]);
    expect(await fetchRerankScores({ endpoint: 'https://r.test', model: 'm' }, 'q', ['', '  '])).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('vector-rerank-gateway: requests, batching and responses', () => {
  it('resolves rerank endpoints and sends trimmed/truncated documents with headers and instruction', async () => {
    const urls: string[] = [];
    const fetchMock = stubFetch(async (url, init) => {
      urls.push(url);
      const body = JSON.parse(String(init.body)) as { documents: string[] };
      return jsonResponse({ results: body.documents.map((_doc, index) => ({ index, relevance_score: 0.5 })) });
    });

    await fetchRerankScores({ endpoint: 'https://rerank.test', model: 'm' }, 'q', ['a']);
    expect(urls.pop()).toBe('https://rerank.test/v1/rerank');
    await fetchRerankScores({ endpoint: 'https://rerank.test/v1', model: 'm' }, 'q', ['a']);
    expect(urls.pop()).toBe('https://rerank.test/v1/rerank');
    await fetchRerankScores({ endpoint: 'https://rerank.test/v1/rerank/', model: 'm' }, 'q', ['a']);
    expect(urls.pop()).toBe('https://rerank.test/v1/rerank');
    await fetchRerankScores({ endpoint: 'https://rerank.test/v1beta', model: 'm' }, 'q', ['a']);
    expect(urls.pop()).toBe('https://rerank.test/v1beta/rerank');
    await fetchRerankScores({ endpoint: 'https://rerank.test/custom', model: 'm' }, 'q', ['a']);
    expect(urls.pop()).toBe('https://rerank.test/custom/rerank');

    const detail = await fetchRerankScores({
      rerankEndpoint: 'https://rerank.test/v1/rerank',
      rerankApiKey: 'sk-r',
      rerankModel: 'rm',
      rerankInstruction: 'rank it',
      rerankBatchSize: 10,
      headers: { 'X-Extra': '1' },
      extraBody: { return_documents: false, model: 'ignored' },
    }, '  query  ', ['  doc-a  ', 'x'.repeat(2500)]);
    expect(detail).toHaveLength(2);
    const lastCall = fetchMock.mock.calls.at(-1) as [string, RequestInit];
    const headers = lastCall[1].headers as Record<string, string>;
    expect(headers['Content-Type']).toBe('application/json');
    expect(headers.Authorization).toBe('Bearer sk-r');
    expect(headers['X-Extra']).toBe('1');
    const body = JSON.parse(String(lastCall[1].body)) as AnyRecord;
    expect(body).toEqual({
      return_documents: false,
      model: 'rm',
      query: 'query',
      documents: ['doc-a', 'x'.repeat(2000)],
      instruction: 'rank it',
    });
  });

  it('accepts all supported response shapes and score/index field aliases', async () => {
    const shapes: Array<{ payload: unknown; score: number }> = [
      { payload: { results: [{ index: 0, relevance_score: 0.9 }] }, score: 0.9 },
      { payload: { data: { results: [{ document_index: 0, score: 0.8 }] } }, score: 0.8 },
      { payload: { data: [{ documentIndex: 0, relevanceScore: 0.7 }] }, score: 0.7 },
      { payload: { output: { results: [{ index: 0, rerank_score: 0.6 }] } }, score: 0.6 },
      { payload: { outputs: [{ index: 0, score: 0.5 }] }, score: 0.5 },
    ];
    for (const shape of shapes) {
      stubFetch(async () => jsonResponse(shape.payload));
      const result = await fetchRerankScores({ endpoint: 'https://r.test/v1/rerank', model: 'm' }, 'q', ['doc']);
      expect(result).toEqual([{ index: 0, relevanceScore: shape.score }]);
    }

    stubFetch(async () => jsonResponse({
      results: [{ index: 0, relevance_score: 0.9 }, { documentIndex: null, rerank_score: 0 }],
    }));
    expect(await fetchRerankScores({ endpoint: 'https://r.test/v1/rerank', model: 'm' }, 'q', ['a', 'b']))
      .toEqual([{ index: 0, relevanceScore: 0.9 }, { index: 1, relevanceScore: 0 }]);

    stubFetch(async () => jsonResponse({
      results: [{ index: 0, score: 0.9 }, { index: 1, rerank_score: null }],
    }));
    await expect(fetchRerankScores({ endpoint: 'https://r.test/v1/rerank', model: 'm' }, 'q', ['a', 'b']))
      .rejects.toMatchObject({
        kind: 'provider-contract',
        message: expect.stringContaining('Rerank 返回条数不完整'),
      });
  });

  it('splits large document lists, restores global offsets and checks full coverage', async () => {
    const fetchMock = stubFetch(async (_url, init) => {
      const body = JSON.parse(String(init.body)) as { documents: string[]; query: string; model: string };
      expect(body.query).toBe('q');
      expect(body.model).toBe('m');
      return jsonResponse({
        results: body.documents.map((doc, index) => ({ index, relevance_score: Number(doc.slice(1)) / 100 })),
      });
    });
    const documents = Array.from({ length: 25 }, (_, index) => `d${index}`);
    const results = await fetchRerankScores({
      endpoint: 'https://r.test/v1/rerank',
      model: 'm',
      batchSize: 10,
    }, 'q', documents);

    expect(fetchMock).toHaveBeenCalledTimes(3);
    const sizes = fetchMock.mock.calls
      .map((call) => (JSON.parse(String((call[1] as RequestInit).body)) as { documents: string[] }).documents.length)
      .sort((a, b) => b - a);
    expect(sizes).toEqual([10, 10, 5]);
    expect(results).toHaveLength(25);
    const byIndex = new Map(results.map((item) => [item.index, item.relevanceScore]));
    expect(byIndex.get(0)).toBeCloseTo(0);
    expect(byIndex.get(10)).toBeCloseTo(0.1);
    expect(byIndex.get(24)).toBeCloseTo(0.24);
  });

  it('rejects truncated, duplicate and out-of-range results', async () => {
    stubFetch(async () => jsonResponse({
      results: [{ index: 0, relevance_score: 0.9 }, { index: 1, relevance_score: 0.7 }],
    }));
    await expect(fetchRerankScores({
      endpoint: 'https://r.test/v1/rerank',
      model: 'm',
    }, 'q', ['a', 'b', 'c'])).rejects.toMatchObject({
      kind: 'provider-contract',
      message: expect.stringContaining('期望 3 条，实际 2 条'),
    });

    stubFetch(async () => jsonResponse({
      results: [{ index: 0, relevance_score: 0.9 }, { index: 0, relevance_score: 0.8 }],
    }));
    await expect(fetchRerankScores({
      endpoint: 'https://r.test/v1/rerank',
      model: 'm',
    }, 'q', ['a', 'b'])).rejects.toMatchObject({ kind: 'provider-contract' });

    stubFetch(async () => jsonResponse({
      results: [{ index: 0, relevance_score: 0.9 }, { index: 5, relevance_score: 0.5 }],
    }));
    await expect(fetchRerankScores({
      endpoint: 'https://r.test/v1/rerank',
      model: 'm',
    }, 'q', ['a', 'b'])).rejects.toMatchObject({
      kind: 'provider-contract',
      message: 'Rerank 返回越界索引：index=5，本批共 2 条文档。',
    });
  });
});

describe('vector-rerank-gateway: errors, timeouts and aborts', () => {
  it('maps HTTP, provider contract and network failures with batch labels', async () => {
    stubFetch(async () => textResponse('over limit', { status: 503, statusText: 'Service Unavailable' }));
    await expect(fetchRerankScores({
      endpoint: 'https://r.test/v1/rerank',
      model: 'm',
    }, 'q', ['a'])).rejects.toMatchObject({
      kind: 'http',
      httpStatus: 503,
      message: 'Rerank 请求失败（第 1/1 批，1 条）: 503 over limit',
    });

    stubFetch(async () => textResponse('<html>oops</html>', { status: 200 }));
    await expect(fetchRerankScores({ endpoint: 'https://r.test/v1/rerank', model: 'm' }, 'q', ['a']))
      .rejects.toMatchObject({ kind: 'provider-contract', message: expect.stringContaining('不是合法 JSON') });

    stubFetch(async () => jsonResponse({ error: { message: 'quota exceeded' } }));
    await expect(fetchRerankScores({ endpoint: 'https://r.test/v1/rerank', model: 'm' }, 'q', ['a']))
      .rejects.toMatchObject({
        kind: 'provider-contract',
        message: 'Rerank 请求失败（第 1/1 批，1 条）: quota exceeded',
      });

    stubFetch(async () => jsonResponse({ error: 'string error' }));
    await expect(fetchRerankScores({ endpoint: 'https://r.test/v1/rerank', model: 'm' }, 'q', ['a']))
      .rejects.toMatchObject({ message: 'Rerank 请求失败（第 1/1 批，1 条）: string error' });

    stubFetch(async () => { throw new Error('socket hang up'); });
    const error = await fetchRerankScores({
      endpoint: 'https://r.test/v1/rerank',
      model: 'm',
    }, 'q', ['a']).catch((value) => value as VectorRerankError);
    expect(isVectorRerankError(error)).toBe(true);
    expect(error).toMatchObject({
      name: 'VectorRerankError',
      kind: 'network',
      message: 'Rerank 请求网络失败（第 1/1 批，1 条）：socket hang up',
    });
  });

  it('masks secrets echoed back by the provider in rerank errors', async () => {
    const secret = 'sk-secret-rerank-0123456789abcdef';
    stubFetch(async () => textResponse(`invalid key ${secret}`, { status: 401, statusText: 'Unauthorized' }));
    const error = await fetchRerankScores({
      endpoint: 'https://r.test/v1/rerank',
      model: 'm',
    }, 'q', ['a']).catch((value) => value as VectorRerankError);
    expect(error.message).not.toContain(secret);
    expect(error.message).toContain('sk-***');
  });

  it('reports one failing batch with its batch label', async () => {
    let calls = 0;
    stubFetch(async (_url, init) => {
      calls += 1;
      const documents = (JSON.parse(String(init.body)) as { documents: string[] }).documents;
      if (calls === 2) return textResponse('busy', { status: 503, statusText: 'Service Unavailable' });
      return jsonResponse({ results: documents.map((_doc, index) => ({ index, relevance_score: 0.5 })) });
    });
    await expect(fetchRerankScores({
      endpoint: 'https://r.test/v1/rerank',
      model: 'm',
      batchSize: 10,
    }, 'q', Array.from({ length: 20 }, (_, index) => `d${index}`))).rejects.toThrow(/第 [12]\/2 批.*503/);
  });

  it('times out stalled requests and honors abort signals', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn((_url: string, init: RequestInit = {}) => new Promise<Response>((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => {
        reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
      });
    }));
    vi.stubGlobal('fetch', fetchMock);
    const promise = fetchRerankScores({
      endpoint: 'https://r.test/v1/rerank',
      model: 'm',
      timeoutMs: 1000,
    }, 'q', ['a']);
    const errorPromise = promise.catch((value) => value as VectorRerankError);
    await vi.advanceTimersByTimeAsync(1000);
    const error = await errorPromise;
    expect(error).toMatchObject({ kind: 'timeout' });
    expect(error.message).toBe('Rerank 请求超时（1000ms，第 1/1 批，1 条），已中断。');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    vi.useRealTimers();

    const reason = new Error('pre-aborted');
    const preAborted = new AbortController();
    preAborted.abort(reason);
    await expect(fetchRerankScores(
      { endpoint: 'https://r.test/v1/rerank', model: 'm' },
      'q',
      ['a'],
      preAborted.signal,
    )).rejects.toBe(reason);

    const live = new AbortController();
    const liveReason = new Error('rerank-cancel');
    stubFetch((_url, init) => new Promise<Response>((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => {
        reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
      });
      setTimeout(() => live.abort(liveReason), 0);
    }));
    await expect(fetchRerankScores(
      { endpoint: 'https://r.test/v1/rerank', model: 'm' },
      'q',
      ['a'],
      live.signal,
    )).rejects.toBe(liveReason);
  });
});
