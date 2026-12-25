import { describe, expect, it } from 'vitest';
import type { ApiPresetConfig } from '@domain/contracts';
import {
  ProviderResponseError,
  assertSafeHttpEndpoint,
  buildDirectModelListRequest,
  buildOpencodeSessionHeader,
  buildProtocolRequest,
  buildTavernProxyRequest,
  buildUniqueSessionHeader,
  parseProtocolJsonResponse,
  parseProtocolSseStream,
  sanitizeProviderErrorText,
  stripManagedClientHeaders,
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
        { includeStreamUsage: true },
      );
      expect(highReq.body.reasoning_effort).toBe('high');
      expect(highReq.body.stream).toBe(true);
      expect(highReq.body.stream_options).toEqual({ include_usage: true });

      const defaultStreamReq = buildProtocolRequest(
        makePreset({ reasoningEffort: 'high', stream: true }),
        [{ role: 'user', content: 'hi' }],
      );
      expect(defaultStreamReq.body.stream_options).toBeUndefined();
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
      // Modern Claude control: output_config.effort (legacy d681465c), no budget_tokens thinking.
      expect(req.body.output_config).toEqual({ effort: 'medium' });
      expect(req.body.thinking).toBeUndefined();
      expect(req.body.temperature).toBe(0.5);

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
      ).toBeUndefined();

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
      ).toBeUndefined();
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
        finishReason: 'stop',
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
        finishReason: 'stop',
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
        finishReason: 'stop',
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
        finishReason: 'stop',
        usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
      });
    });
  });

  describe('assertSafeHttpEndpoint (W6-B LAN relaxation)', () => {
    it('allows http/https LAN, loopback, .local/.lan, IPv6 ULA/link-local, public http, and relative paths', () => {
      const allowed = [
        'https://api.example.com/v1',
        'http://192.168.1.10:3000/v1',
        'http://10.0.0.5:8080/v1',
        'http://172.16.0.2:11434/v1',
        'https://192.168.1.5/v1',
        'https://10.0.0.1/v1',
        'http://my-relay.example.com/v1',
        'http://localhost:8080/v1',
        'http://127.0.0.1:11434/v1',
        'http://[::1]:8080/v1',
        'http://[fd00::1]:8080/v1',
        'http://[fc00::1]:8080/v1',
        'http://[fe80::1]:8080/v1',
        'http://printer.local:3000/v1',
        'http://relay.lan/v1',
        'http://[::ffff:192.168.1.10]:3000/v1',
        // Existing domain-layer behavior: embedded credentials are allowed
        // here (redacted in logs); the ui-bridge facade stays strict.
        'https://user:pass@api.example.com/v1',
        '/api/backends/chat-completions/generate',
        './relative/path',
      ];
      for (const url of allowed) {
        expect(() => assertSafeHttpEndpoint(url), url).not.toThrow();
      }
    });

    it('blocks dangerous schemes, metadata endpoints, and reserved ranges', () => {
      const blocked = [
        'javascript:alert(1)',
        'file:///etc/passwd',
        'data:text/plain;base64,SGVsbG8=',
        'vbscript:msgbox(1)',
        'ftp://example.com/v1',
        'http://169.254.169.254/latest/meta-data/',
        'https://169.254.169.254/v1',
        'http://metadata.google.internal/computeMetadata/v1/',
        'https://metadata.google.internal./v1',
        'http://[::ffff:169.254.169.254]/v1',
        'http://0.0.0.0/v1',
        'http://224.0.0.1/v1',
        'http://[::]/v1',
        '//evil.example.com/v1',
        '',
      ];
      for (const url of blocked) {
        expect(() => assertSafeHttpEndpoint(url), url).toThrow();
      }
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

  describe('publicServiceMode client header stripping', () => {
    it('strips managed spoofing headers from direct and tavern proxy requests', () => {
      const spoofingHeaders = {
        'User-Agent': 'claude-cli/2.1.332',
        'X-Stainless-Lang': 'js',
        'x-stainless-os': 'Windows',
        'anthropic-beta': 'interleaved-thinking-2025-05-14',
        'x-app': 'cli',
        'HTTP-Referer': 'https://opencode.ai/',
        'X-Title': 'opencode',
        'X-OpenRouter-Title': 'OpenClaw',
        originator: 'codex_cli_rs',
        'APP-Code': 'DMCY9912',
        session_id: 'spoof-session',
        version: '1.0.0',
        'X-Client-Name': 'fake-cli',
        'X-Keep-Me': 'ok',
      };

      const directCleaned = stripManagedClientHeaders(spoofingHeaders);
      expect(directCleaned).toEqual({ 'X-Keep-Me': 'ok' });

      const directReq = buildProtocolRequest(
        makePreset({
          publicServiceMode: true,
          customHeaders: spoofingHeaders,
        }),
        [{ role: 'user', content: 'hi' }],
      );
      expect(directReq.headers['X-Keep-Me']).toBe('ok');
      expect(directReq.headers.Authorization).toBe('Bearer sk-test-secret-1234567890abcdef');
      expect(directReq.headers['User-Agent']).toBeUndefined();
      expect(directReq.headers['X-Stainless-Lang']).toBeUndefined();
      expect(directReq.headers['anthropic-beta']).toBeUndefined();
      expect(directReq.headers['x-app']).toBeUndefined();
      expect(directReq.headers['HTTP-Referer']).toBeUndefined();
      expect(directReq.headers['X-Title']).toBeUndefined();
      expect(directReq.headers['originator']).toBeUndefined();
      expect(directReq.headers['session_id']).toBeUndefined();
      expect(directReq.headers['version']).toBeUndefined();
      expect(directReq.headers['X-Client-Name']).toBeUndefined();

      const tavernReq = buildTavernProxyRequest(
        makePreset({
          publicServiceMode: true,
          requestHeadersRaw: Object.entries(spoofingHeaders)
            .map(([k, v]) => `${k}: ${v}`)
            .join('\n'),
        }),
        [{ role: 'user', content: 'hi' }],
      );
      const includeLines = String(tavernReq.body.custom_include_headers);
      expect(includeLines).toContain('Authorization: Bearer sk-test-secret-1234567890abcdef');
      expect(includeLines).toContain('X-Keep-Me: ok');
      expect(includeLines.toLowerCase()).not.toContain('user-agent:');
      expect(includeLines.toLowerCase()).not.toContain('x-stainless-');
      expect(includeLines.toLowerCase()).not.toContain('anthropic-beta:');
      expect(includeLines.toLowerCase()).not.toContain('x-app:');
      expect(includeLines.toLowerCase()).not.toContain('http-referer:');
      expect(includeLines.toLowerCase()).not.toContain('x-title:');
      expect(includeLines.toLowerCase()).not.toContain('originator:');
      expect(includeLines.toLowerCase()).not.toContain('session_id:');
      expect(includeLines.toLowerCase()).not.toContain('version:');
      expect(includeLines.toLowerCase()).not.toContain('x-client-');
    });
  });

  describe('uniqueSessionHeader', () => {
    it('attaches deterministic UUID header when enabled and respects manual override', () => {
      const preset = makePreset({
        uniqueSessionHeaderEnabled: true,
      });
      const h1 = buildUniqueSessionHeader(preset, 'table-fill', 'gpt-4o', {});
      const h2 = buildUniqueSessionHeader(preset, 'table-fill', 'gpt-4o', {});
      const hDiffNs = buildUniqueSessionHeader(preset, 'plot', 'gpt-4o', {});
      expect(h1['x-unbirthdb-session']).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
      );
      expect(h1['x-unbirthdb-session']).toBe(h2['x-unbirthdb-session']);
      expect(h1['x-unbirthdb-session']).not.toBe(hDiffNs['x-unbirthdb-session']);

      const manual = buildUniqueSessionHeader(preset, 'table-fill', 'gpt-4o', {
        'X-UnbirthDB-Session': 'manual-value',
      });
      expect(manual['X-UnbirthDB-Session']).toBe('manual-value');
      expect(manual['x-unbirthdb-session']).toBeUndefined();

      const customNameReq = buildProtocolRequest(
        makePreset({
          uniqueSessionHeaderEnabled: true,
          uniqueSessionHeaderName: 'X-Custom-Session',
        }),
        [{ role: 'user', content: 'hi' }],
        { namespace: 'table-fill', sessionScope: 'card-abc' },
      );
      expect(customNameReq.headers['X-Custom-Session']).toMatch(/^[0-9a-f-]{36}$/);

      const tavernReq = buildTavernProxyRequest(
        makePreset({
          uniqueSessionHeaderEnabled: true,
          uniqueSessionHeaderName: 'X-Tavern-Session',
        }),
        [{ role: 'user', content: 'hi' }],
        { namespace: 'plot', sessionScope: 'card-abc' },
      );
      expect(String(tavernReq.body.custom_include_headers)).toMatch(/X-Tavern-Session: [0-9a-f-]{36}/);

      const tavernOverride = buildTavernProxyRequest(
        makePreset({
          uniqueSessionHeaderEnabled: true,
          uniqueSessionHeaderName: 'X-Tavern-Session',
          requestHeadersRaw: 'x-tavern-session: manual-tavern',
        }),
        [{ role: 'user', content: 'hi' }],
        { namespace: 'plot' },
      );
      expect(String(tavernOverride.body.custom_include_headers)).toContain('x-tavern-session: manual-tavern');
      expect(String(tavernOverride.body.custom_include_headers).match(/x-tavern-session:/gi)).toHaveLength(1);
    });
  });

  describe('nonPrefillSupport & jsonFormatOutput & promptPostProcessing', () => {
    it('rewrites assistant messages to user with 助手： prefix when nonPrefillSupport is enabled', () => {
      const msgs = [
        { role: 'system' as const, content: 'sys' },
        { role: 'user' as const, content: 'hello' },
        { role: 'assistant' as const, content: 'partial answer' },
      ];
      const directReq = buildProtocolRequest(makePreset({ nonPrefillSupport: true }), msgs);
      expect(directReq.body.messages).toEqual([
        { role: 'system', content: 'sys' },
        { role: 'user', content: 'hello' },
        { role: 'user', content: '助手：\npartial answer' },
      ]);

      const tavernReq = buildTavernProxyRequest(makePreset({ nonPrefillSupport: true }), msgs);
      expect(tavernReq.body.messages).toEqual([
        { role: 'system', content: 'sys' },
        { role: 'user', content: 'hello' },
        { role: 'user', content: '助手：\npartial answer' },
      ]);
    });

    it('attaches response_format json_object when jsonFormatOutput && expectJson unless overridden', () => {
      const preset = makePreset({ jsonFormatOutput: true });
      const offReq = buildProtocolRequest(preset, [{ role: 'user', content: 'hi' }]);
      expect(offReq.body.response_format).toBeUndefined();

      const openaiReq = buildProtocolRequest(preset, [{ role: 'user', content: 'hi' }], { expectJson: true });
      expect(openaiReq.body.response_format).toEqual({ type: 'json_object' });

      const overrideReq = buildProtocolRequest(
        makePreset({
          jsonFormatOutput: true,
          bodyParams: 'response_format:\n  type: json_schema',
        }),
        [{ role: 'user', content: 'hi' }],
        { expectJson: true },
      );
      expect(overrideReq.body.response_format).toEqual({ type: 'json_schema' });

      const responsesReq = buildProtocolRequest(
        makePreset({ customApiFormat: 'openai_responses', jsonFormatOutput: true }),
        [{ role: 'user', content: 'hi' }],
        { expectJson: true },
      );
      expect(responsesReq.body.response_format).toEqual({ type: 'json_object' });

      const tavernReq = buildTavernProxyRequest(
        makePreset({ jsonFormatOutput: true, bodyParams: 'top_k: 40' }),
        [{ role: 'user', content: 'hi' }],
        { expectJson: true },
      );
      expect(JSON.parse(String(tavernReq.body.custom_include_body))).toEqual({
        response_format: { type: 'json_object' },
        top_k: 40,
      });

      const tavernOverride = buildTavernProxyRequest(
        makePreset({ jsonFormatOutput: true, bodyParams: 'response_format:\n  type: text' }),
        [{ role: 'user', content: 'hi' }],
        { expectJson: true },
      );
      expect(String(tavernOverride.body.custom_include_body)).toBe('response_format:\n  type: text');
    });

    it('omits custom_prompt_post_processing when promptPostProcessing is empty string in tavern proxy request', () => {
      const emptyReq = buildTavernProxyRequest(
        makePreset({ promptPostProcessing: '' }),
        [{ role: 'user', content: 'hi' }],
      );
      expect('custom_prompt_post_processing' in emptyReq.body).toBe(false);

      const defaultReq = buildTavernProxyRequest(
        makePreset({ promptPostProcessing: undefined }),
        [{ role: 'user', content: 'hi' }],
      );
      expect(defaultReq.body.custom_prompt_post_processing).toBe('strict');
    });

    it('aligns tavern reasoning_effort and thinking controls with master resolveReasoningControl_ACU', () => {
      const claudeOff = buildTavernProxyRequest(
        makePreset({
          protocol: 'anthropic',
          customApiFormat: 'claude_messages',
          model: 'claude-sonnet-4-5',
          reasoningEffort: 'false',
        }),
        [{ role: 'user', content: 'hi' }],
      );
      expect('reasoning_effort' in claudeOff.body).toBe(false);
      expect(JSON.parse(String(claudeOff.body.custom_include_body))).toEqual({
        thinking: { type: 'disabled' },
      });

      const claudeMinimal = buildTavernProxyRequest(
        makePreset({
          protocol: 'anthropic',
          customApiFormat: 'claude_messages',
          endpoint: 'https://opencode.ai/zen/go/v1',
          model: 'minimax-m3',
          reasoningEffort: 'minimal',
        }),
        [{ role: 'user', content: 'hi' }],
      );
      expect(claudeMinimal.body.reasoning_effort).toBe('low');
      expect(JSON.parse(String(claudeMinimal.body.custom_include_body))).toEqual({
        thinking: { type: 'adaptive' },
      });

      const claudeUltra = buildTavernProxyRequest(
        makePreset({
          protocol: 'anthropic',
          customApiFormat: 'claude_messages',
          model: 'claude-opus-4-5',
          reasoningEffort: 'ultra',
        }),
        [{ role: 'user', content: 'hi' }],
      );
      expect(claudeUltra.body.reasoning_effort).toBe('max');
      expect(claudeUltra.body.custom_include_body).toBe('');

      const responsesOff = buildTavernProxyRequest(
        makePreset({ customApiFormat: 'openai_responses', reasoningEffort: 'false' }),
        [{ role: 'user', content: 'hi' }],
      );
      expect(responsesOff.body.reasoning_effort).toBe('none');

      const goOpenAiOff = buildTavernProxyRequest(
        makePreset({
          customApiFormat: 'openai_compat',
          endpoint: 'https://opencode.ai/zen/go/v1',
          reasoningEffort: 'false',
        }),
        [{ role: 'user', content: 'hi' }],
      );
      expect(goOpenAiOff.body.reasoning_effort).toBe('none');

      const geminiArgonMax = buildTavernProxyRequest(
        makePreset({
          protocol: 'gemini',
          customApiFormat: 'gemini_generate_content',
          model: 'gemini-4-argon',
          reasoningEffort: 'max',
        }),
        [{ role: 'user', content: 'hi' }],
      );
      expect(geminiArgonMax.body.reasoning_effort).toBe('high');

      const geminiNeonUltra = buildTavernProxyRequest(
        makePreset({
          protocol: 'gemini',
          customApiFormat: 'gemini_interactions',
          model: 'gemini-4-neon',
          reasoningEffort: 'ultra',
        }),
        [{ role: 'user', content: 'hi' }],
      );
      // Legacy tavern adaptation: ultra maps to max for non-Argon Gemini models.
      expect(geminiNeonUltra.body.reasoning_effort).toBe('max');
    });

    it('omits illegal Claude thinking budget when maxTokens <= 1024 and attaches Bearer for third-party proxies', () => {
      const lowMax = buildProtocolRequest(
        makePreset({
          protocol: 'anthropic',
          endpoint: 'https://relay.example.com/anthropic',
          model: 'claude-sonnet-4-5',
          reasoningEffort: 'medium',
          maxTokens: 1024,
        }),
        [{ role: 'user', content: 'hi' }],
      );
      expect(lowMax.url).toBe('https://relay.example.com/anthropic/messages');
      expect(lowMax.body.thinking).toBeUndefined();
      expect(lowMax.headers['x-api-key']).toBe('sk-test-secret-1234567890abcdef');
      expect(lowMax.headers.Authorization).toBe('Bearer sk-test-secret-1234567890abcdef');

      const geminiProxy = buildProtocolRequest(
        makePreset({
          protocol: 'gemini',
          endpoint: 'https://relay.example.com/gemini',
          model: 'gemini-3-pro',
          reasoningEffort: 'high',
        }),
        [{ role: 'user', content: 'hi' }],
      );
      expect(geminiProxy.url).toBe('https://relay.example.com/gemini/v1beta/models/gemini-3-pro:generateContent');
      expect(geminiProxy.headers['x-goog-api-key']).toBe('sk-test-secret-1234567890abcdef');
      expect(geminiProxy.headers.Authorization).toBe('Bearer sk-test-secret-1234567890abcdef');
    });

    it('builds direct model list requests aligned with master without injecting /v1', () => {
      const zhipu = buildDirectModelListRequest(
        'https://open.bigmodel.cn/api/paas/v4',
        'sk-zhipu',
        'openai_compat',
      );
      expect(zhipu.url).toBe('https://open.bigmodel.cn/api/paas/v4/models');
      expect(Object.fromEntries(zhipu.headers)).toMatchObject({
        Accept: 'application/json',
        Authorization: 'Bearer sk-zhipu',
      });

      const geminiOfficial = buildDirectModelListRequest(
        'https://generativelanguage.googleapis.com',
        'AIza-official',
        'gemini_generate_content',
      );
      expect(geminiOfficial.url).toBe('https://generativelanguage.googleapis.com/v1beta/models');
      const geminiOfficialHeaders = Object.fromEntries(geminiOfficial.headers);
      expect(geminiOfficialHeaders['x-goog-api-key']).toBe('AIza-official');
      expect(geminiOfficialHeaders.Authorization).toBeUndefined();

      const claudeProxy = buildDirectModelListRequest(
        'https://relay.example.com/anthropic',
        'sk-relay-claude',
        'claude_messages',
      );
      expect(claudeProxy.url).toBe('https://relay.example.com/anthropic/models');
      expect(Object.fromEntries(claudeProxy.headers)).toMatchObject({
        'x-api-key': 'sk-relay-claude',
        Authorization: 'Bearer sk-relay-claude',
        'anthropic-version': '2023-06-01',
        'anthropic-dangerous-direct-browser-access': 'true',
      });

      const goList = buildDirectModelListRequest(
        'https://opencode.ai/zen/go/v1',
        'oc_sk_123',
        'openai_compat',
      );
      expect(goList.url).toBe('https://opencode.ai/zen/go/v1/models');
      expect(Object.fromEntries(goList.headers)['x-opencode-session']).toMatch(/^[0-9a-f-]{36}$/);
    });
  });

  describe('parseProtocolSseStream — openai_responses & gemini_interactions', () => {
    it('parses openai_responses SSE deltas, reasoning, and completion usage', async () => {
      const tokens: string[] = [];
      const res = makeSseResponse([
        'event: response.reasoning_summary_text.delta\ndata: {"type":"response.reasoning_summary_text.delta","delta":"Plan "}\n\n',
        'event: response.reasoning_text.delta\ndata: {"type":"response.reasoning_text.delta","delta":"details"}\n\n',
        'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"Hello "}\n\n',
        'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"Responses"}\n\n',
        'event: response.completed\ndata: {"type":"response.completed","response":{"status":"completed","usage":{"input_tokens":14,"output_tokens":6,"total_tokens":20}}}\n\n',
      ]);

      const parsed = await parseProtocolSseStream(
        'openai',
        res,
        chunk => tokens.push(chunk),
        'openai_responses',
      );
      expect(tokens).toEqual(['Hello ', 'Responses']);
      expect(parsed).toEqual({
        content: 'Hello Responses',
        reasoningContent: 'Plan details',
        finishReason: 'stop',
        usage: { promptTokens: 14, completionTokens: 6, totalTokens: 20 },
      });
    });

    it('parses gemini_interactions content.delta and interaction.complete SSE events', async () => {
      const tokens: string[] = [];
      const res = makeSseResponse([
        'event: content.delta\ndata: {"event_type":"content.delta","delta":{"type":"thought","text":"thinking..."}}\n\n',
        'event: content.delta\ndata: {"event_type":"content.delta","delta":{"type":"text","text":"Gem "}}\n\n',
        'event: content.delta\ndata: {"event_type":"content.delta","delta":{"type":"text","text":"Inter"}}\n\n',
        'event: interaction.complete\ndata: {"event_type":"interaction.complete","interaction":{"status":"completed","usage":{"total_input_tokens":18,"total_output_tokens":7}}}\n\n',
      ]);

      const parsed = await parseProtocolSseStream(
        'gemini',
        res,
        chunk => tokens.push(chunk),
        'gemini_interactions',
      );
      expect(tokens).toEqual(['Gem ', 'Inter']);
      expect(parsed).toEqual({
        content: 'Gem Inter',
        reasoningContent: 'thinking...',
        finishReason: 'stop',
        usage: { promptTokens: 18, completionTokens: 7, totalTokens: 25 },
      });
    });

    it('rejects interaction.complete with incomplete status as truncated output', async () => {
      const res = makeSseResponse([
        'event: interaction.complete\ndata: {"event_type":"interaction.complete","interaction":{"status":"incomplete","outputs":[{"type":"text","text":"Fallback reply"}],"usage":{"input_tokens":10,"output_tokens":4}}}\n\n',
      ]);

      await expect(parseProtocolSseStream('gemini', res, undefined, 'gemini_interactions')).rejects.toThrow(
        ProviderResponseError,
      );
    });
  });
});
