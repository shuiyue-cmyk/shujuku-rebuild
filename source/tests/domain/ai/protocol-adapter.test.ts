import { describe, expect, it } from 'vitest';
import type { ApiPresetConfig } from '@domain/contracts';
import {
  ProviderResponseError,
  buildOpencodeSessionHeader,
  buildProtocolRequest,
  buildTavernProxyRequest,
  parseProtocolJsonResponse,
  parseProtocolSseStream,
  sanitizeProviderErrorText,
} from '@domain/ai';

function makePreset(overrides: Partial<ApiPresetConfig> = {}): ApiPresetConfig {
  return {
    id: 'p1',
    name: 'Test Preset',
    protocol: 'openai',
    endpoint: 'https://api.openai.com/v1',
    apiKey: 'sk-test-secret-1234567890abcdef',
    model: 'gpt-4o',
    stream: false,
    reasoningEffort: 'auto',
    temperature: 0.7,
    maxTokens: 1024,
    contextLimitTokens: 0,
    maxConcurrency: 0,
    rateLimitRpm: 0,
    customHeaders: {},
    extraPrompts: { scopeGuardTargets: [], safetyReviewTargets: [] },
    ...overrides,
  };
}

function makeSseResponse(chunks: string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream' },
  });
}

describe('protocol-adapter', () => {
  describe('buildOpencodeSessionHeader', () => {
    it('attaches deterministic UUID only for OpenCode Go endpoints', () => {
      const headers1 = buildOpencodeSessionHeader(
        'https://opencode.ai/zen/go/v1',
        'table-fill',
        'gpt-5',
        { 'Content-Type': 'application/json' },
      );
      const headers2 = buildOpencodeSessionHeader(
        'https://opencode.ai/zen/go/v1/',
        'table-fill',
        'gpt-5',
        { 'Content-Type': 'application/json' },
      );
      expect(headers1['x-opencode-session']).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
      );
      expect(headers1['x-opencode-session']).toBe(headers2['x-opencode-session']);

      const differentNs = buildOpencodeSessionHeader(
        'https://opencode.ai/zen/go/v1',
        'plot',
        'gpt-5',
        {},
      );
      expect(differentNs['x-opencode-session']).not.toBe(headers1['x-opencode-session']);
    });

    it('respects user-supplied x-opencode-session (case-insensitive)', () => {
      const headers = buildOpencodeSessionHeader(
        'https://opencode.ai/inference/go/v1',
        'table-fill',
        'gemini-4-argon',
        { 'X-Opencode-Session': 'user-custom-session' },
      );
      expect(headers['X-Opencode-Session']).toBe('user-custom-session');
      expect(headers['x-opencode-session']).toBeUndefined();
    });

    it('does not attach header for non-Go endpoints', () => {
      const openai = buildOpencodeSessionHeader(
        'https://api.openai.com/v1',
        'table-fill',
        'gpt-4o',
        { Authorization: 'Bearer x' },
      );
      const zenNonGo = buildOpencodeSessionHeader(
        'https://opencode.ai/zen/v1',
        'table-fill',
        'gpt-4o',
        {},
      );
      expect(openai['x-opencode-session']).toBeUndefined();
      expect(zenNonGo['x-opencode-session']).toBeUndefined();
    });
  });

  describe('buildProtocolRequest', () => {
    it('builds OpenAI request with reasoning_effort handling', () => {
      const autoReq = buildProtocolRequest(
        makePreset({ reasoningEffort: 'auto' }),
        [{ role: 'user', content: 'hi' }],
      );
      expect(autoReq.url).toBe('https://api.openai.com/v1/chat/completions');
      expect(autoReq.headers.Authorization).toBe('Bearer sk-test-secret-1234567890abcdef');
      expect('reasoning_effort' in autoReq.body).toBe(false);

      const disabledReq = buildProtocolRequest(
        makePreset({ reasoningEffort: 'false' }),
        [{ role: 'user', content: 'hi' }],
      );
      expect(disabledReq.body.reasoning_effort).toBe(false);

      const goDisabledReq = buildProtocolRequest(
        makePreset({
          endpoint: 'https://opencode.ai/zen/go/v1',
          reasoningEffort: 'false',
        }),
        [{ role: 'user', content: 'hi' }],
        { namespace: 'table-fill' },
      );
      expect(goDisabledReq.body.reasoning_effort).toBe('none');
      expect(goDisabledReq.headers['x-opencode-session']).toBeDefined();

      const highReq = buildProtocolRequest(
        makePreset({ reasoningEffort: 'high', stream: true }),
        [{ role: 'user', content: 'hi' }],
      );
      expect(highReq.body.reasoning_effort).toBe('high');
      expect(highReq.body.stream).toBe(true);
      expect(highReq.body.stream_options).toEqual({ include_usage: true });
    });

    it('builds Anthropic request extracting leading system and mapping thinking', () => {
      const req = buildProtocolRequest(
        makePreset({
          protocol: 'anthropic',
          endpoint: 'https://api.anthropic.com',
          model: 'claude-3-7-sonnet',
          reasoningEffort: 'medium',
          maxTokens: 8192,
          temperature: 0.5,
        }),
        [
          { role: 'system', content: 'lead-1' },
          { role: 'system', content: 'lead-2' },
          { role: 'user', content: 'u1' },
          { role: 'system', content: 'mid-sys' },
          { role: 'assistant', content: 'a1' },
        ],
      );

      expect(req.url).toBe('https://api.anthropic.com/v1/messages');
      expect(req.headers['x-api-key']).toBe('sk-test-secret-1234567890abcdef');
      expect(req.headers['anthropic-version']).toBe('2023-06-01');
      expect(req.headers['anthropic-dangerous-direct-browser-access']).toBe('true');
      expect(req.body.system).toEqual([
        { type: 'text', text: 'lead-1' },
        { type: 'text', text: 'lead-2' },
      ]);
      // Consecutive user + mid-sys merged into single user turn
      expect(req.body.messages).toEqual([
        {
          role: 'user',
          content: [
            { type: 'text', text: 'u1' },
            { type: 'text', text: 'mid-sys' },
          ],
        },
        {
          role: 'assistant',
          content: [{ type: 'text', text: 'a1' }],
        },
      ]);
      expect(req.body.thinking).toEqual({ type: 'enabled', budget_tokens: 4096 });
      // Anthropic disallows non-1 temperature when thinking is enabled
      expect('temperature' in req.body).toBe(false);

      const disabledReq = buildProtocolRequest(
        makePreset({
          protocol: 'anthropic',
          endpoint: 'https://api.anthropic.com/v1',
          reasoningEffort: 'false',
          temperature: 0.5,
        }),
        [{ role: 'user', content: 'hi' }],
      );
      expect(disabledReq.url).toBe('https://api.anthropic.com/v1/messages');
      expect(disabledReq.body.thinking).toEqual({ type: 'disabled' });
      expect(disabledReq.body.temperature).toBe(0.5);
    });

    it('builds Gemini request with systemInstruction, model role, and thinkingConfig', () => {
      const req25 = buildProtocolRequest(
        makePreset({
          protocol: 'gemini',
          endpoint: 'https://generativelanguage.googleapis.com',
          model: 'gemini-2.5-pro',
          reasoningEffort: 'low',
        }),
        [
          { role: 'system', content: 'sys' },
          { role: 'user', content: 'hello' },
          { role: 'assistant', content: 'world' },
        ],
      );

      expect(req25.url).toBe(
        'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:generateContent',
      );
      expect(req25.headers['x-goog-api-key']).toBe('sk-test-secret-1234567890abcdef');
      expect(req25.body.systemInstruction).toEqual({ parts: [{ text: 'sys' }] });
      expect(req25.body.contents).toEqual([
        { role: 'user', parts: [{ text: 'hello' }] },
        { role: 'model', parts: [{ text: 'world' }] },
      ]);
      expect(
        (req25.body.generationConfig as Record<string, unknown>).thinkingConfig,
      ).toEqual({ thinkingBudget: 2048 });

      const req3Stream = buildProtocolRequest(
        makePreset({
          protocol: 'gemini',
          endpoint: 'https://generativelanguage.googleapis.com/v1beta',
          model: 'models/gemini-3-pro',
          reasoningEffort: 'xhigh',
          stream: true,
        }),
        [{ role: 'user', content: 'hi' }],
      );
      expect(req3Stream.url).toBe(
        'https://generativelanguage.googleapis.com/v1beta/models/gemini-3-pro:streamGenerateContent?alt=sse',
      );
      expect(
        (req3Stream.body.generationConfig as Record<string, unknown>).thinkingConfig,
      ).toEqual({ thinkingLevel: 'high' });

      const reqDisabled = buildProtocolRequest(
        makePreset({
          protocol: 'gemini',
          endpoint: 'https://generativelanguage.googleapis.com',
          model: 'gemini-2.5-flash',
          reasoningEffort: 'false',
        }),
        [{ role: 'user', content: 'hi' }],
      );
      expect(
        (reqDisabled.body.generationConfig as Record<string, unknown>).thinkingConfig,
      ).toEqual({ thinkingBudget: 0 });
    });

    it('builds TauriTavern proxy request with CSRF headers and exact custom-connection body', () => {
      const req = buildTavernProxyRequest(
        makePreset({
          protocol: 'anthropic',
          customApiFormat: 'claude_messages',
          sendChannel: 'tavern',
          endpoint: 'https://relay.example.com/v1',
          apiKey: 'sk-relay-abc',
          model: 'claude-sonnet-4-5',
          reasoningEffort: 'high',
          bodyParams: 'top_k: 40',
          excludeBodyParams: 'top_p, frequency_penalty',
          requestHeadersRaw: 'X-Custom: hello',
          promptPostProcessing: 'strict',
        }),
        [{ role: 'user', content: 'ping' }],
        {
          hostRequestHeaders: { 'X-CSRF-Token': 'csrf-123' },
          namespace: 'table-fill',
          maxTokens: 64,
          stream: false,
        },
      );

      expect(req.url).toBe('/api/backends/chat-completions/generate');
      expect(req.headers).toEqual({
        'X-CSRF-Token': 'csrf-123',
        'Content-Type': 'application/json',
      });
      expect(req.body).toMatchObject({
        model: 'claude-sonnet-4-5',
        max_tokens: 64,
        stream: false,
        chat_completion_source: 'custom',
        type: 'quiet',
        reverse_proxy: 'https://relay.example.com/v1',
        proxy_password: 'sk-relay-abc',
        custom_url: '',
        custom_api_format: 'claude_messages',
        custom_include_body: 'top_k: 40',
        custom_exclude_body: '- top_p\n- frequency_penalty',
        custom_prompt_post_processing: 'strict',
        reasoning_effort: 'high',
        use_sysprompt: true,
      });
      expect(String(req.body.custom_include_headers)).toContain('Authorization: Bearer sk-relay-abc');
      expect(String(req.body.custom_include_headers)).toContain('X-Custom: hello');
    });

    it('builds openai_responses and gemini_interactions direct requests and applies body overrides', () => {
      const respReq = buildProtocolRequest(
        makePreset({
          customApiFormat: 'openai_responses',
          endpoint: 'https://api.openai.com/v1',
          model: 'gpt-5',
          reasoningEffort: 'medium',
          bodyParams: 'parallel_tool_calls: false',
          excludeBodyParams: 'temperature',
        }),
        [
          { role: 'system', content: 'sys' },
          { role: 'user', content: 'hello' },
        ],
      );
      expect(respReq.url).toBe('https://api.openai.com/v1/responses');
      expect(respReq.body.max_output_tokens).toBe(1024);
      expect(respReq.body.reasoning).toEqual({ effort: 'medium' });
      expect(respReq.body.parallel_tool_calls).toBe(false);
      expect('temperature' in respReq.body).toBe(false);

      const interReq = buildProtocolRequest(
        makePreset({
          protocol: 'gemini',
          customApiFormat: 'gemini_interactions',
          endpoint: 'https://generativelanguage.googleapis.com',
          model: 'gemini-3-pro',
          reasoningEffort: 'high',
        }),
        [
          { role: 'system', content: 'be concise' },
          { role: 'user', content: 'hi' },
        ],
      );
      expect(interReq.url).toBe('https://generativelanguage.googleapis.com/v1beta/interactions');
      expect(interReq.headers['x-goog-api-key']).toBe('sk-test-secret-1234567890abcdef');
      expect(interReq.body.system_instruction).toBe('be concise');
      expect(interReq.body.input).toEqual([{ type: 'user_input', content: [{ type: 'text', text: 'hi' }] }]);
    });
  });

  describe('parseProtocolJsonResponse', () => {
    it('parses OpenAI JSON response with reasoning and usage', () => {
      const parsed = parseProtocolJsonResponse('openai', {
        choices: [
          {
            message: {
              role: 'assistant',
              content: 'answer',
              reasoning_content: 'thought',
            },
            finish_reason: 'stop',
          },
        ],
        usage: {
          prompt_tokens: 100,
          completion_tokens: 50,
          total_tokens: 150,
          prompt_tokens_details: { cached_tokens: 20 },
          completion_tokens_details: { reasoning_tokens: 15 },
        },
      });
      expect(parsed).toEqual({
        content: 'answer',
        reasoningContent: 'thought',
        finishReason: 'stop',
        usage: {
          promptTokens: 100,
          completionTokens: 50,
          totalTokens: 150,
          cachedPromptTokens: 20,
          reasoningTokens: 15,
        },
      });
    });

    it('parses Anthropic JSON response with thinking and cache usage', () => {
      const parsed = parseProtocolJsonResponse('anthropic', {
        content: [
          { type: 'thinking', thinking: 'step 1' },
          { type: 'text', text: 'final ' },
          { type: 'text', text: 'reply' },
        ],
        stop_reason: 'end_turn',
        usage: {
          input_tokens: 80,
          output_tokens: 40,
          cache_read_input_tokens: 30,
        },
      });
      expect(parsed).toEqual({
        content: 'final reply',
        reasoningContent: 'step 1',
        finishReason: 'end_turn',
        usage: {
          promptTokens: 80,
          completionTokens: 40,
          totalTokens: 120,
          cachedPromptTokens: 30,
        },
      });
    });

    it('parses Gemini JSON response with thought parts and usageMetadata', () => {
      const parsed = parseProtocolJsonResponse('gemini', {
        candidates: [
          {
            content: {
              parts: [
                { text: 'internal', thought: true },
                { text: 'visible reply' },
              ],
            },
            finishReason: 'STOP',
          },
        ],
        usageMetadata: {
          promptTokenCount: 60,
          candidatesTokenCount: 25,
          totalTokenCount: 100,
          thoughtsTokenCount: 15,
          cachedContentTokenCount: 10,
        },
      });
      expect(parsed).toEqual({
        content: 'visible reply',
        reasoningContent: 'internal',
        finishReason: 'STOP',
        usage: {
          promptTokens: 60,
          completionTokens: 25,
          totalTokens: 100,
          reasoningTokens: 15,
          cachedPromptTokens: 10,
        },
      });
    });

    it('throws sanitized ProviderResponseError on embedded error payload', () => {
      expect(() =>
        parseProtocolJsonResponse('openai', {
          error: { message: 'Bad key sk-1234567890abcdefghijklmnop' },
        }),
      ).toThrow(ProviderResponseError);

      try {
        parseProtocolJsonResponse('openai', {
          error: { message: 'Bad key sk-1234567890abcdefghijklmnop' },
        });
      } catch (err: unknown) {
        expect(err).toBeInstanceOf(ProviderResponseError);
        const msg = (err as ProviderResponseError).message;
        expect(msg).not.toContain('sk-1234567890abcdefghijklmnop');
        expect(msg).toContain('sk-***');
      }
    });
  });

  describe('parseProtocolSseStream', () => {
    it('parses OpenAI SSE stream across split chunks', async () => {
      const tokens: string[] = [];
      const res = makeSseResponse([
        'data: {"choices":[{"delta":{"reasoning_content":"think"}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"Hel',
        'lo "}}]}\n\ndata: {"choices":[{"delta":{"content":"world"},"finish_reason":"stop"}]}\n\n',
        'data: {"choices":[],"usage":{"prompt_tokens":12,"completion_tokens":8,"total_tokens":20}}\n\n',
        'data: [DONE]\n\n',
      ]);

      const parsed = await parseProtocolSseStream('openai', res, chunk => tokens.push(chunk));
      expect(tokens).toEqual(['Hello ', 'world']);
      expect(parsed).toEqual({
        content: 'Hello world',
        reasoningContent: 'think',
        finishReason: 'stop',
        usage: { promptTokens: 12, completionTokens: 8, totalTokens: 20 },
      });
    });

    it('parses Anthropic SSE stream with message_start/delta/stop', async () => {
      const tokens: string[] = [];
      const res = makeSseResponse([
        'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":50,"output_tokens":0}}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"thinking_delta","thinking":"hmm"}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Hi "}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Claude"}}\n\n',
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":15}}\n\n',
        'event: message_stop\ndata: {"type":"message_stop"}\n\n',
      ]);

      const parsed = await parseProtocolSseStream('anthropic', res, chunk => tokens.push(chunk));
      expect(tokens).toEqual(['Hi ', 'Claude']);
      expect(parsed).toEqual({
        content: 'Hi Claude',
        reasoningContent: 'hmm',
        finishReason: 'end_turn',
        usage: { promptTokens: 50, completionTokens: 15, totalTokens: 65 },
      });
    });

    it('parses Gemini SSE stream with thoughts and usageMetadata', async () => {
      const tokens: string[] = [];
      const res = makeSseResponse([
        'data: {"candidates":[{"content":{"parts":[{"text":"plan","thought":true}]}}]}\n\n',
        'data: {"candidates":[{"content":{"parts":[{"text":"Gem"}]}}]}\n\n',
        'data: {"candidates":[{"content":{"parts":[{"text":"ini"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":10,"candidatesTokenCount":5,"totalTokenCount":15}}\n\n',
      ]);

      const parsed = await parseProtocolSseStream('gemini', res, chunk => tokens.push(chunk));
      expect(tokens).toEqual(['Gem', 'ini']);
      expect(parsed).toEqual({
        content: 'Gemini',
        reasoningContent: 'plan',
        finishReason: 'STOP',
        usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
      });
    });
  });

  describe('sanitizeProviderErrorText', () => {
    it('redacts bearer tokens, query keys, sk- keys, and AIza keys', () => {
      const sanitized = sanitizeProviderErrorText(
        'Failed Authorization: Bearer my-secret-token ?key=abc123 sk-1234567890abcdefgh AIzaSy1234567890abcdef',
      );
      expect(sanitized).not.toContain('my-secret-token');
      expect(sanitized).not.toContain('abc123');
      expect(sanitized).not.toContain('sk-1234567890abcdefgh');
      expect(sanitized).not.toContain('AIzaSy1234567890abcdef');
    });
  });
});
