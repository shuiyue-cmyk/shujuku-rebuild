/**
 * W1-E regression tests: AI gateway, five protocol adapters, token trimmer,
 * native tools/tool_choice, stream-truncation detection, Gemini trailing
 * prefill rewrite, limiter bypass, timeout guard, SSRF guard, and call-log
 * response fields. Written against the `d681465c` legacy semantics.
 */
import { describe, expect, it, vi } from 'vitest';
import type { ApiPresetConfig, ISettingsDomain } from '@domain/contracts';
import {
  AiGatewayService,
  ProviderResponseError,
  adaptGeminiReasoningEffort,
  assertSafeHttpEndpoint,
  buildProtocolRequest,
  buildTavernProxyRequest,
  buildUniqueSessionHeader,
  effectiveContextBudgetTokens,
  fetchOpencodeGoUsage,
  geminiRejectsTrailingModelTurn,
  isIncompleteFinishReason,
  normalizeFinishReason,
  parseProtocolJsonResponse,
  parseProtocolSseStream,
  trimMessagesToContextLimit,
  type AiCallLogFinishEvent,
} from '@domain/ai';
import {
  CONTEXT_TRIM_TIER_ORDER,
  classifyWorldbookEntryForTrim,
  getWorldbookEntryTrimKey,
  selectMinimalRandomDropsForTier,
  type AiChatMessageWithWorldbookTier,
} from '@domain/ai/token-trimmer';

function makePreset(overrides: Partial<ApiPresetConfig> = {}): ApiPresetConfig {
  return {
    id: 'preset-main',
    name: 'Main',
    protocol: 'openai',
    endpoint: 'https://api.example.com/v1',
    apiKey: 'sk-test-secret',
    model: 'gpt-4o-mini',
    stream: false,
    reasoningEffort: 'auto',
    temperature: 0.5,
    maxTokens: 512,
    contextLimitTokens: 0,
    maxConcurrency: 0,
    rateLimitRpm: 0,
    customHeaders: {},
    extraPrompts: { scopeGuardTargets: [], safetyReviewTargets: [] },
    ...overrides,
  };
}

const TABLE_SQL_TOOL = {
  type: 'function' as const,
  function: {
    name: 'table_sql',
    description: 'submit sql',
    parameters: {
      type: 'object',
      properties: { sql: { type: 'string' } },
      required: ['sql'],
    },
  },
};

function openAiOk(content: string): Response {
  return new Response(
    JSON.stringify({
      choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  );
}

function sseResponse(chunks: string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
  return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
}

// ─── P0-1 / C2: context-limit trimming ──────────────────────────────────────

describe('token-trimmer context limit (P0-1)', () => {
  it('never collapses the budget to zero when contextLimitTokens < maxTokens', () => {
    expect(effectiveContextBudgetTokens(32768, 60000)).toBe(16384);
    expect(effectiveContextBudgetTokens(1000, 999999)).toBeGreaterThanOrEqual(500);
    expect(effectiveContextBudgetTokens(0, 100)).toBe(0);
  });

  it('strips marked trimmable worldbook segments before touching the task text', () => {
    const worldbook = 'W'.repeat(4000);
    const messages = [
      { role: 'system' as const, content: 'sys' },
      { role: 'user' as const, content: `TASK-BEGIN <!-- trimmable -->${worldbook}<!-- /trimmable --> TASK-END` },
      { role: 'user' as const, content: 'tail question' },
    ];
    const trimmed = trimMessagesToContextLimit(messages, 600, 0);
    const user = trimmed.find(m => m.content.includes('TASK-BEGIN'));
    expect(user?.content).toContain('TASK-END');
    expect(user?.content).not.toContain(worldbook.slice(0, 100));
  });

  it('drops trimmable-flagged messages before history and the first task message', () => {
    const messages = [
      { role: 'system' as const, content: 'sys' },
      { role: 'user' as const, content: 'THE-TASK', trimmable: false },
      { role: 'user' as const, content: 'WORLDBOOK-BLOB '.repeat(200), trimmable: true },
      { role: 'assistant' as const, content: 'recent answer' },
    ];
    const trimmed = trimMessagesToContextLimit(messages, 200, 0);
    expect(trimmed.map(m => m.content)).toContain('THE-TASK');
    expect(trimmed.map(m => m.content).join(' ')).not.toContain('WORLDBOOK-BLOB');
    expect(trimmed[trimmed.length - 1]?.content).toBe('recent answer');
  });

  it('keeps leading system + first task + tail when the first task fits the budget', () => {
    const messages = [
      { role: 'system' as const, content: 'sys' },
      { role: 'user' as const, content: 'FIRST-TASK-INSTRUCTION' },
      { role: 'user' as const, content: 'old '.repeat(2000) },
      { role: 'assistant' as const, content: 'latest tail' },
    ];
    const trimmed = trimMessagesToContextLimit(messages, 300, 0);
    const contents = trimmed.map(m => m.content);
    expect(contents[0]).toBe('sys');
    expect(contents).toContain('FIRST-TASK-INSTRUCTION');
    expect(contents).toContain('latest tail');
    expect(contents.join(' ')).not.toContain('old old old');
  });

  it('gateway: contextLimitTokens below maxTokens does not discard the task', async () => {
    let sentBody: Record<string, unknown> | undefined;
    const gateway = new AiGatewayService({
      fetchFn: async (_url, init) => {
        sentBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return openAiOk('done');
      },
    });
    await gateway.complete({
      presetOverride: makePreset({ contextLimitTokens: 32768, maxTokens: 60000 }),
      messages: [
        { role: 'system', content: 'sys' },
        { role: 'user', content: 'FILL-TASK-PAYLOAD' },
        { role: 'user', content: 'HISTORY '.repeat(20000) },
        { role: 'assistant', content: 'tail' },
      ],
    });
    const sent = JSON.stringify(sentBody?.messages ?? []);
    expect(sent).toContain('FILL-TASK-PAYLOAD');
    expect(sent).toContain('tail');
  });

  it('5-tier trimming drops agent_skill before primary_blue (options metadata)', () => {
    const agentMsg = `AGENT-SKILL-${'A'.repeat(388)}`;
    const blueMsg = `PRIMARY-BLUE-${'B'.repeat(387)}`;
    const messages = [
      { role: 'system' as const, content: 'sys' },
      { role: 'user' as const, content: 'THE-TASK' },
      { role: 'user' as const, content: agentMsg },
      { role: 'user' as const, content: blueMsg },
    ];
    const trimmed = trimMessagesToContextLimit(messages, 150, 0, {
      worldbookTiers: [undefined, undefined, 'agent_skill', 'primary_blue'],
      rng: () => 0,
    });
    const contents = trimmed.map(m => m.content);
    expect(contents).toContain('THE-TASK');
    expect(contents.join(' ')).not.toContain('AGENT-SKILL');
    expect(contents.join(' ')).toContain('PRIMARY-BLUE');
  });

  it('tier stage beats trimmable-largest fallback; runtime worldbookTier field honored', () => {
    const messages: AiChatMessageWithWorldbookTier[] = [
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'THE-TASK' },
      { role: 'user', content: `AGENT-${'G'.repeat(194)}`, worldbookTier: 'agent_skill' },
      { role: 'user', content: `BLUE-${'B'.repeat(795)}`, worldbookTier: 'primary_blue', trimmable: true },
    ];
    const trimmed = trimMessagesToContextLimit(messages, 230, 0, { rng: () => 0 });
    const joined = trimmed.map(m => m.content).join(' ');
    expect(joined).not.toContain('AGENT-');
    expect(joined).toContain('BLUE-');
    expect(joined).toContain('THE-TASK');
  });

  it('classifies worldbook entries into the legacy 5 tiers', () => {
    expect(CONTEXT_TRIM_TIER_ORDER).toEqual([
      'agent_skill',
      'additional_green',
      'primary_green',
      'additional_blue',
      'primary_blue',
    ]);
    const agentEntry = { bookName: 'Main', uid: 'a1', type: '' };
    const agentKeys = new Set([getWorldbookEntryTrimKey(agentEntry)]);
    expect(classifyWorldbookEntryForTrim(agentEntry, 'Main', agentKeys)).toBe('agent_skill');
    expect(classifyWorldbookEntryForTrim({ bookName: 'Main', uid: '1', type: 'constant' }, 'Main', new Set())).toBe('primary_blue');
    expect(classifyWorldbookEntryForTrim({ bookName: 'Main', uid: '2', type: '' }, 'Main', new Set())).toBe('primary_green');
    expect(classifyWorldbookEntryForTrim({ bookName: 'Extra', uid: '3', type: 'constant' }, 'Main', new Set())).toBe('additional_blue');
    expect(classifyWorldbookEntryForTrim({ book: 'Extra', uid: '4' }, 'Main', new Set())).toBe('additional_green');
    expect(
      classifyWorldbookEntryForTrim({ bookName: 'Main', uid: '5', databaseGenerated: true }, 'Main', new Set()),
    ).toBeNull();
  });

  it('selects fewest-token-sufficient drops per tier, random among minimal combos', () => {
    const items = [
      { id: 'a', tokens: 10 },
      { id: 'b', tokens: 10 },
      { id: 'c', tokens: 10 },
      { id: 'd', tokens: 10 },
    ];
    // Needed 15 → minimal is any pair; rng pins which pair.
    expect(selectMinimalRandomDropsForTier(items, 15, () => 0)).toEqual(['a', 'b']);
    expect(selectMinimalRandomDropsForTier(items, 15, () => 0.999)).toEqual(['c', 'd']);
    // One big item beats two small ones (fewest count wins).
    const mixed = [
      { id: 'small1', tokens: 10 },
      { id: 'big', tokens: 100 },
      { id: 'small2', tokens: 10 },
    ];
    expect(selectMinimalRandomDropsForTier(mixed, 50, () => 0)).toEqual(['big']);
    // Whole tier cannot cover the need → all positive items drop.
    expect(selectMinimalRandomDropsForTier(items, 40, () => 0)).toEqual(['a', 'b', 'c', 'd']);
    expect(selectMinimalRandomDropsForTier(items, 0, () => 0)).toEqual([]);
  });
});

// ─── P0-2 / C3: truncation, incomplete finish, empty responses ──────────────

describe('stream truncation & incomplete finish detection (P0-2)', () => {
  it('rejects an OpenAI SSE stream that ends without a terminal marker', async () => {
    const res = sseResponse([
      'data: {"choices":[{"delta":{"content":"partial"}}]}\n\n',
    ]);
    const err = await parseProtocolSseStream('openai', res).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProviderResponseError);
    expect((err as ProviderResponseError).retryable).toBe(true);
    expect((err as ProviderResponseError).message).toContain('结束标记');
  });

  it('rejects finish_reason=length streams and non-streaming length finishes', async () => {
    const res = sseResponse([
      'data: {"choices":[{"delta":{"content":"cut "},"finish_reason":"length"}]}\n\n',
      'data: [DONE]\n\n',
    ]);
    await expect(parseProtocolSseStream('openai', res)).rejects.toThrow(ProviderResponseError);

    expect(() =>
      parseProtocolJsonResponse('openai', {
        choices: [{ message: { role: 'assistant', content: 'cut' }, finish_reason: 'length' }],
      }),
    ).toThrow(ProviderResponseError);
  });

  it('rejects empty responses unless allowEmpty (connection-test semantics)', async () => {
    const emptyStream = sseResponse(['data: [DONE]\n\n']);
    await expect(parseProtocolSseStream('openai', emptyStream)).rejects.toThrow(ProviderResponseError);

    expect(() =>
      parseProtocolJsonResponse('openai', {
        choices: [{ message: { role: 'assistant', content: '' }, finish_reason: 'stop' }],
      }),
    ).toThrow(ProviderResponseError);

    const allowed = parseProtocolJsonResponse(
      'openai',
      { choices: [{ message: { role: 'assistant', content: '', reasoning_content: 'thinking' } }] },
      { allowEmpty: true },
    );
    expect(allowed.content).toBe('');
    expect(allowed.reasoningContent).toBe('thinking');
  });

  it('rejects Gemini safety/incomplete finishes and Anthropic max_tokens stops', async () => {
    const geminiStream = sseResponse([
      'data: {"candidates":[{"content":{"parts":[{"text":"x"}]},"finishReason":"SAFETY"}]}\n\n',
    ]);
    await expect(parseProtocolSseStream('gemini', geminiStream)).rejects.toThrow(ProviderResponseError);

    expect(() =>
      parseProtocolJsonResponse('anthropic', {
        content: [{ type: 'text', text: 'partial' }],
        stop_reason: 'max_tokens',
      }),
    ).toThrow(ProviderResponseError);

    expect(normalizeFinishReason('MAX_TOKENS')).toBe('length');
    expect(normalizeFinishReason('end_turn')).toBe('stop');
    expect(normalizeFinishReason('tool_use')).toBe('tool_calls');
    expect(isIncompleteFinishReason('SAFETY')).toBe(true);
    expect(isIncompleteFinishReason('stop')).toBe(false);
  });

  it('gateway surfaces truncated streams as errors instead of success', async () => {
    const gateway = new AiGatewayService({
      fetchFn: async () => sseResponse(['data: {"choices":[{"delta":{"content":"half"}}]}\n\n']),
    });
    await expect(
      gateway.complete({
        presetOverride: makePreset({ stream: true }),
        messages: [{ role: 'user', content: 'hi' }],
      }),
    ).rejects.toThrow(ProviderResponseError);
    expect(gateway.getCallLogs()[0]?.status).toBe('error');
  });
});

// ─── P0-4 / C4: Gemini trailing assistant rewrite ───────────────────────────

describe('Gemini trailing model-turn rewrite (P0-4)', () => {
  it('classifies rejecting models like the legacy baseline', () => {
    expect(geminiRejectsTrailingModelTurn('gemini-4-argon')).toBe(true);
    expect(geminiRejectsTrailingModelTurn('relay/gemini-3.6-flash')).toBe(true);
    expect(geminiRejectsTrailingModelTurn('gemini-3.5-flash-lite')).toBe(true);
    expect(geminiRejectsTrailingModelTurn('gemini-3.5-pro')).toBe(false);
    expect(geminiRejectsTrailingModelTurn('gemini-2.5-pro')).toBe(false);
    expect(geminiRejectsTrailingModelTurn('gpt-4o')).toBe(false);
  });

  it('rewrites trailing assistant to user for tavern Gemini 4 and direct Gemini 3.6+', () => {
    const messages = [
      { role: 'user' as const, content: 'optimize this' },
      { role: 'assistant' as const, content: 'prefilled draft' },
    ];
    const tavern = buildTavernProxyRequest(
      makePreset({
        protocol: 'gemini',
        customApiFormat: 'gemini_generate_content',
        sendChannel: 'tavern',
        endpoint: 'https://generativelanguage.googleapis.com',
        model: 'gemini-4-argon',
      }),
      messages,
    );
    const tavernMessages = tavern.body.messages as Array<{ role: string; content: string }>;
    expect(tavernMessages[tavernMessages.length - 1]).toEqual({ role: 'user', content: 'prefilled draft' });

    const direct = buildProtocolRequest(
      makePreset({
        protocol: 'gemini',
        sendChannel: 'direct',
        endpoint: 'https://generativelanguage.googleapis.com',
        model: 'gemini-3.6-pro',
      }),
      messages,
    );
    const contents = direct.body.contents as Array<{ role: string }>;
    expect(contents[contents.length - 1]?.role).toBe('user');

    const legacy = buildProtocolRequest(
      makePreset({
        protocol: 'gemini',
        sendChannel: 'direct',
        endpoint: 'https://generativelanguage.googleapis.com',
        model: 'gemini-2.5-pro',
      }),
      messages,
    );
    const legacyContents = legacy.body.contents as Array<{ role: string }>;
    expect(legacyContents[legacyContents.length - 1]?.role).toBe('model');
  });

  it('adapts tavern Gemini reasoning like the legacy baseline (argon / ultra)', () => {
    expect(adaptGeminiReasoningEffort('minimal', 'gemini-4-argon')).toBe('low');
    expect(adaptGeminiReasoningEffort('max', 'gemini-4-argon')).toBe('high');
    expect(adaptGeminiReasoningEffort('ultra', 'gemini-3-pro')).toBe('max');
    expect(adaptGeminiReasoningEffort('ultra', 'gemini-4-neon')).toBe('max');
  });
});

// ─── P0-5 / C5: native tools request serialization ──────────────────────────

describe('native tools request serialization (P0-3)', () => {
  it('serializes OpenAI direct tools + tool_choice and omits invalid tools', () => {
    const req = buildProtocolRequest(makePreset(), [{ role: 'user', content: 'hi' }], {
      tools: [TABLE_SQL_TOOL],
      toolChoice: { type: 'function', function: { name: 'table_sql' } },
    });
    expect(req.body.tools).toEqual([TABLE_SQL_TOOL]);
    expect(req.body.tool_choice).toEqual({ type: 'function', function: { name: 'table_sql' } });

    const invalid = buildProtocolRequest(makePreset(), [{ role: 'user', content: 'hi' }], {
      tools: [{ type: 'function', function: { name: '' } }],
    });
    expect('tools' in invalid.body).toBe(false);
  });

  it('serializes Responses tools flat with function tool_choice', () => {
    const req = buildProtocolRequest(
      makePreset({ customApiFormat: 'openai_responses', endpoint: 'https://api.openai.com/v1' }),
      [{ role: 'user', content: 'hi' }],
      { tools: [TABLE_SQL_TOOL], toolChoice: { type: 'function', function: { name: 'table_sql' } } },
    );
    expect(req.body.tools).toEqual([
      {
        type: 'function',
        name: 'table_sql',
        description: 'submit sql',
        parameters: TABLE_SQL_TOOL.function.parameters,
      },
    ]);
    expect(req.body.tool_choice).toEqual({ type: 'function', name: 'table_sql' });
  });

  it('serializes Claude tools with input_schema and mapped tool_choice', () => {
    const named = buildProtocolRequest(
      makePreset({ protocol: 'anthropic', endpoint: 'https://api.anthropic.com', model: 'claude-sonnet-4-5' }),
      [{ role: 'user', content: 'hi' }],
      { tools: [TABLE_SQL_TOOL], toolChoice: { type: 'function', function: { name: 'table_sql' } } },
    );
    expect(named.body.tools).toEqual([
      { name: 'table_sql', description: 'submit sql', input_schema: TABLE_SQL_TOOL.function.parameters },
    ]);
    expect(named.body.tool_choice).toEqual({ type: 'tool', name: 'table_sql' });

    const required = buildProtocolRequest(
      makePreset({ protocol: 'anthropic', endpoint: 'https://api.anthropic.com', model: 'claude-sonnet-4-5' }),
      [{ role: 'user', content: 'hi' }],
      { tools: [TABLE_SQL_TOOL], toolChoice: 'required' },
    );
    expect(required.body.tool_choice).toEqual({ type: 'any' });
  });

  it('serializes Gemini generateContent declarations + toolConfig and Interactions tools', () => {
    const gc = buildProtocolRequest(
      makePreset({
        protocol: 'gemini',
        sendChannel: 'direct',
        endpoint: 'https://generativelanguage.googleapis.com',
        model: 'gemini-3-pro',
      }),
      [{ role: 'user', content: 'hi' }],
      { tools: [TABLE_SQL_TOOL], toolChoice: 'required' },
    );
    expect(gc.body.tools).toEqual([
      {
        function_declarations: [
          { name: 'table_sql', description: 'submit sql', parameters: TABLE_SQL_TOOL.function.parameters },
        ],
      },
    ]);
    expect(gc.body.toolConfig).toEqual({ functionCallingConfig: { mode: 'ANY' } });

    const inter = buildProtocolRequest(
      makePreset({
        protocol: 'gemini',
        customApiFormat: 'gemini_interactions',
        sendChannel: 'direct',
        endpoint: 'https://generativelanguage.googleapis.com',
        model: 'gemini-3-pro',
      }),
      [{ role: 'user', content: 'hi' }],
      { tools: [TABLE_SQL_TOOL], toolChoice: 'required' },
    );
    expect(inter.body.tools).toEqual([
      {
        type: 'function',
        name: 'table_sql',
        description: 'submit sql',
        parameters: TABLE_SQL_TOOL.function.parameters,
      },
    ]);
    expect((inter.body.generation_config as Record<string, unknown>).tool_choice).toBe('any');

    const interNamed = buildProtocolRequest(
      makePreset({
        protocol: 'gemini',
        customApiFormat: 'gemini_interactions',
        sendChannel: 'direct',
        endpoint: 'https://generativelanguage.googleapis.com',
        model: 'gemini-3-pro',
      }),
      [{ role: 'user', content: 'hi' }],
      { tools: [TABLE_SQL_TOOL], toolChoice: { type: 'function', function: { name: 'table_sql' } } },
    );
    expect((interNamed.body.generation_config as Record<string, unknown>).tool_choice).toEqual({
      type: 'function',
      name: 'table_sql',
    });
  });

  it('routes protocol custom presets through resolveCustomApiFormat (P2-12)', () => {
    const claude = buildProtocolRequest(
      makePreset({
        protocol: 'custom',
        customApiFormat: 'claude_messages',
        endpoint: 'https://api.anthropic.com',
        model: 'claude-sonnet-4-5',
      }),
      [{ role: 'user', content: 'hi' }],
      { tools: [TABLE_SQL_TOOL], toolChoice: { type: 'function', function: { name: 'table_sql' } } },
    );
    expect(claude.headers['x-api-key']).toBe('sk-test-secret');
    expect(claude.headers['anthropic-version']).toBeDefined();
    expect(claude.body.tool_choice).toEqual({ type: 'tool', name: 'table_sql' });
    expect(claude.body.messages).toBeDefined();

    const geminiGc = buildProtocolRequest(
      makePreset({
        protocol: 'custom',
        customApiFormat: 'gemini_generate_content',
        sendChannel: 'direct',
        endpoint: 'https://generativelanguage.googleapis.com',
        model: 'gemini-3-pro',
      }),
      [{ role: 'user', content: 'hi' }],
      { tools: [TABLE_SQL_TOOL], toolChoice: { type: 'function', function: { name: 'table_sql' } } },
    );
    expect(geminiGc.body.contents).toBeDefined();
    expect(geminiGc.body.toolConfig).toEqual({
      functionCallingConfig: { mode: 'ANY', allowedFunctionNames: ['table_sql'] },
    });
  });

  it('passes tools/tool_choice at the top level of the tavern proxy body', () => {
    const req = buildTavernProxyRequest(
      makePreset({ sendChannel: 'tavern' }),
      [{ role: 'user', content: 'hi' }],
      { tools: [TABLE_SQL_TOOL], toolChoice: 'auto' },
    );
    expect(req.body.tools).toEqual([TABLE_SQL_TOOL]);
    expect(req.body.tool_choice).toBe('auto');
  });
});

// ─── P0-5 / C5: native tools response extraction ────────────────────────────

describe('native tools response extraction (P0-3)', () => {
  it('extracts non-streaming tool calls from all five protocol shapes', () => {
    const openai = parseProtocolJsonResponse('openai', {
      choices: [
        {
          message: {
            role: 'assistant',
            content: '',
            tool_calls: [
              { id: 'call_1', type: 'function', function: { name: 'table_sql', arguments: '{"sql":"INSERT INTO t VALUES (1);"}' } },
            ],
          },
          finish_reason: 'tool_calls',
        },
      ],
    });
    expect(openai.toolCalls?.[0]?.function.name).toBe('table_sql');
    expect(openai.toolCalls?.[0]?.id).toBe('call_1');
    expect(openai.finishReason).toBe('tool_calls');

    const anthropic = parseProtocolJsonResponse('anthropic', {
      content: [{ type: 'tool_use', id: 'toolu_1', name: 'table_sql', input: { sql: 'DELETE FROM t;' } }],
      stop_reason: 'tool_use',
    });
    expect(anthropic.toolCalls?.[0]?.name).toBe('table_sql');
    expect(anthropic.toolCalls?.[0]?.arguments).toBe('{"sql":"DELETE FROM t;"}');

    const gemini = parseProtocolJsonResponse('gemini', {
      candidates: [
        {
          content: { parts: [{ functionCall: { name: 'table_sql', args: { sql: 'UPDATE t SET a=1;' } } }] },
          finishReason: 'STOP',
        },
      ],
    });
    expect(gemini.toolCalls?.[0]?.function.name).toBe('table_sql');
    expect(gemini.toolCalls?.[0]?.arguments).toBe('{"sql":"UPDATE t SET a=1;"}');

    const responses = parseProtocolJsonResponse('openai', {
      status: 'completed',
      output: [
        { type: 'function_call', call_id: 'call_9', name: 'table_sql', arguments: '{"sql":"INSERT INTO x VALUES (2);"}' },
      ],
    });
    expect(responses.toolCalls?.[0]?.id).toBe('call_9');
    expect(responses.finishReason).toBe('tool_calls');
  });

  it('assembles streaming OpenAI delta tool_calls by index', async () => {
    const parsed = await parseProtocolSseStream(
      'openai',
      sseResponse([
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"table_sql","arguments":"{\\"sql\\":"}}]}}]}\n\n',
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"INSERT INTO t VALUES (1);\\"}"}}]},"finish_reason":"tool_calls"}]}\n\n',
        'data: [DONE]\n\n',
      ]),
    );
    expect(parsed.toolCalls).toHaveLength(1);
    expect(parsed.toolCalls?.[0]?.function.name).toBe('table_sql');
    expect(parsed.toolCalls?.[0]?.arguments).toBe('{"sql":"INSERT INTO t VALUES (1);"}');
    expect(parsed.finishReason).toBe('tool_calls');
  });

  it('assembles streaming Anthropic tool_use blocks and Responses function calls', async () => {
    const anthropic = await parseProtocolSseStream(
      'anthropic',
      sseResponse([
        'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"toolu_1","name":"table_sql","input":{}}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\\"sql\\":\\"DELETE FROM t;\\"}"}}\n\n',
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"}}\n\n',
        'event: message_stop\ndata: {"type":"message_stop"}\n\n',
      ]),
    );
    expect(anthropic.toolCalls?.[0]?.name).toBe('table_sql');
    expect(anthropic.toolCalls?.[0]?.arguments).toContain('DELETE FROM t;');

    const responses = await parseProtocolSseStream(
      'openai',
      sseResponse([
        'event: response.output_item.added\ndata: {"type":"response.output_item.added","output_index":0,"item":{"type":"function_call","call_id":"call_9","name":"table_sql","arguments":""}}\n\n',
        'event: response.function_call_arguments.delta\ndata: {"type":"response.function_call_arguments.delta","item_id":"call_9","delta":"{\\"sql\\":"}\n\n',
        'event: response.function_call_arguments.delta\ndata: {"type":"response.function_call_arguments.delta","item_id":"call_9","delta":"\\"UPDATE t SET a=1;\\"}"}\n\n',
        'event: response.completed\ndata: {"type":"response.completed","response":{"status":"completed","usage":{"input_tokens":3,"output_tokens":2}}}\n\n',
      ]),
      undefined,
      'openai_responses',
    );
    expect(responses.toolCalls).toHaveLength(1);
    expect(responses.toolCalls?.[0]?.id).toBe('call_9');
    expect(responses.toolCalls?.[0]?.arguments).toBe('{"sql":"UPDATE t SET a=1;"}');
  });

  it('harvests function_call items from the terminal Interactions payload when no delta arrived (P1-10)', async () => {
    const fromOutputs = await parseProtocolSseStream(
      'gemini',
      sseResponse([
        'data: {"type":"interaction.complete","interaction":{"status":"completed","outputs":[{"type":"function_call","id":"call_1","name":"table_sql","arguments":{"sql":"INSERT INTO t VALUES (1);"}}]}}\n\n',
      ]),
      undefined,
      'gemini_interactions',
    );
    expect(fromOutputs.toolCalls).toHaveLength(1);
    expect(fromOutputs.toolCalls?.[0]?.id).toBe('call_1');
    expect(fromOutputs.toolCalls?.[0]?.function.name).toBe('table_sql');
    expect(fromOutputs.toolCalls?.[0]?.function.arguments).toBe('{"sql":"INSERT INTO t VALUES (1);"}');

    const fromSteps = await parseProtocolSseStream(
      'gemini',
      sseResponse([
        'data: {"type":"interaction.completed","steps":[{"type":"function_call","call_id":"call_2","name":"table_sql","arguments":"{\\"sql\\":\\"DELETE FROM t;\\"}"}]}\n\n',
      ]),
      undefined,
      'gemini_interactions',
    );
    expect(fromSteps.toolCalls).toHaveLength(1);
    expect(fromSteps.toolCalls?.[0]?.id).toBe('call_2');
    expect(fromSteps.toolCalls?.[0]?.function.arguments).toContain('DELETE FROM t;');

    // Delta-collected calls win: the terminal harvest must not duplicate them.
    const fromDelta = await parseProtocolSseStream(
      'gemini',
      sseResponse([
        'data: {"type":"content.delta","delta":{"type":"function_call","id":"call_3","name":"table_sql","arguments":"{\\"sql\\":\\"UPDATE t SET a=1;\\"}"}}\n\n',
        'data: {"type":"interaction.complete","interaction":{"status":"completed","outputs":[{"type":"function_call","id":"call_3","name":"table_sql","arguments":{"sql":"UPDATE t SET a=1;"}}]}}\n\n',
      ]),
      undefined,
      'gemini_interactions',
    );
    expect(fromDelta.toolCalls).toHaveLength(1);
    expect(fromDelta.toolCalls?.[0]?.id).toBe('call_3');
  });

  it('gateway returns toolCalls end-to-end (table_sql round)', async () => {
    const gateway = new AiGatewayService({
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: '',
                  tool_calls: [
                    { id: 'call_7', type: 'function', function: { name: 'table_sql', arguments: '{"sql":"INSERT INTO t VALUES (3);"}' } },
                  ],
                },
                finish_reason: 'tool_calls',
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
    });
    const result = await gateway.complete({
      presetOverride: makePreset(),
      messages: [{ role: 'user', content: 'fill' }],
      tools: [TABLE_SQL_TOOL],
      toolChoice: 'auto',
    });
    expect(result.toolCalls?.[0]?.function.name).toBe('table_sql');
    expect(gateway.getCallLogs()[0]?.responseToolCalls).toHaveLength(1);
  });
});

// ─── P0-7 / C7: call-log response fields ────────────────────────────────────

describe('call log response fields (P0-7)', () => {
  it('populates responseText/responseToolCalls/rawResponse with redaction on success', async () => {
    const finishEvents: AiCallLogFinishEvent[] = [];
    const gateway = new AiGatewayService({
      onCallLogFinish: event => finishEvents.push(event),
      fetchFn: async () => openAiOk('hello sk-live-1234567890abcdef world'),
    });
    const result = await gateway.complete({
      presetOverride: makePreset(),
      messages: [{ role: 'user', content: 'hi' }],
    });
    expect(result.content).toContain('hello');

    const entry = gateway.getCallLogs()[0];
    expect(entry?.responseText).toBe('hello sk-live-1234567890abcdef world');
    expect(entry?.rawResponse).toContain('hello');
    expect(entry?.rawResponse).not.toContain('sk-live-1234567890abcdef');
    expect(entry?.channel).toBe('direct');
    expect(finishEvents[0]?.responseText).toBe(entry?.responseText);
    expect(finishEvents[0]?.responseRawText).toBe(entry?.rawResponse);
  });

  it('records raw SSE text for streaming calls', async () => {
    const gateway = new AiGatewayService({
      fetchFn: async () =>
        sseResponse([
          'data: {"choices":[{"delta":{"content":"AB"}}]}\n\n',
          'data: [DONE]\n\n',
        ]),
    });
    await gateway.complete({
      presetOverride: makePreset({ stream: true }),
      messages: [{ role: 'user', content: 'hi' }],
    });
    const entry = gateway.getCallLogs()[0];
    expect(entry?.responseText).toBe('AB');
    expect(entry?.rawResponse).toContain('[DONE]');
  });
});

// ─── P1: limiter bypass, timeout, retry ownership, stream_options, thinking ─

describe('gateway limiters, timeout, retries (P1)', () => {
  it('testConnection bypasses the public-service 3 RPM limiter', async () => {
    let now = 0;
    const sleepCalls: number[] = [];
    const gateway = new AiGatewayService({
      clock: { now: () => now },
      sleep: async ms => {
        sleepCalls.push(ms);
        now += ms;
      },
      fetchFn: async () => openAiOk('ok'),
    });
    const preset = makePreset({ publicServiceMode: true, rateLimitRpm: 10 });
    for (let i = 0; i < 3; i += 1) {
      await gateway.complete({ presetOverride: preset, messages: [{ role: 'user', content: String(i) }] });
    }
    const res = await gateway.testConnection(preset);
    expect(res.ok).toBe(true);
    expect(sleepCalls).toEqual([]);
  });

  it('testConnection bypasses the concurrency queue while a call is in flight', async () => {
    let releaseFirst: (() => void) | undefined;
    const firstGate = new Promise<void>(resolve => {
      releaseFirst = resolve;
    });
    const controller = new AbortController();
    const gateway = new AiGatewayService({
      fetchFn: async (_url, init) => {
        const body = String(init?.body ?? '');
        if (body.includes('连接测试')) return openAiOk('连接成功');
        await firstGate;
        return openAiOk('first');
      },
    });
    const preset = makePreset({ maxConcurrency: 1 });
    const first = gateway.complete({
      presetOverride: preset,
      messages: [{ role: 'user', content: 'hold-the-slot' }],
      signal: controller.signal,
    });
    // Give the first call a tick to occupy the single concurrency slot.
    await new Promise(resolve => setTimeout(resolve, 10));
    const res = await gateway.testConnection(preset);
    expect(res.ok).toBe(true);
    expect(res.reply).toBe('连接成功');
    controller.abort();
    releaseFirst?.();
    await first.catch(() => undefined);
  });

  it('gateway default maxRetries is 0 (no retry stacking)', async () => {
    let calls = 0;
    const gateway = new AiGatewayService({
      sleep: async () => {},
      fetchFn: async () => {
        calls += 1;
        return new Response('Rate limited', { status: 429 });
      },
    });
    await expect(
      gateway.complete({ presetOverride: makePreset(), messages: [{ role: 'user', content: 'hi' }] }),
    ).rejects.toThrow(ProviderResponseError);
    expect(calls).toBe(1);
  });

  it('non-streaming timeout guard produces a retryable TimeoutError', async () => {
    const gateway = new AiGatewayService({
      timeoutMs: 40,
      fetchFn: (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            const err = new Error('aborted');
            err.name = 'AbortError';
            reject(err);
          });
        }),
    });
    const err = await gateway
      .complete({ presetOverride: makePreset(), messages: [{ role: 'user', content: 'hi' }] })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).name).toBe('TimeoutError');
  });

  it('streaming idle timeout guard fires when chunks stop arriving', async () => {
    const encoder = new TextEncoder();
    const gateway = new AiGatewayService({
      fetchFn: async (_url, init) => {
        const stream = new ReadableStream<Uint8Array>({
          start(streamController) {
            streamController.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"A"}}]}\n\n'));
            init?.signal?.addEventListener('abort', () => {
              try {
                streamController.error(new Error('aborted'));
              } catch {
                // already closed
              }
            });
          },
        });
        return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
      },
    });
    const err = await gateway
      .complete({
        presetOverride: makePreset({ stream: true }),
        messages: [{ role: 'user', content: 'hi' }],
        streamIdleTimeoutMs: 40,
      })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).name).toBe('TimeoutError');
  });

  it('injects tavern stream_options.include_usage only when streaming usage is requested', () => {
    const streaming = buildTavernProxyRequest(
      makePreset({ sendChannel: 'tavern', stream: true }),
      [{ role: 'user', content: 'hi' }],
      { stream: true, includeStreamUsage: true },
    );
    expect(JSON.parse(String(streaming.body.custom_include_body)).stream_options).toEqual({
      include_usage: true,
    });

    const plain = buildTavernProxyRequest(
      makePreset({ sendChannel: 'tavern', stream: true }),
      [{ role: 'user', content: 'hi' }],
      { stream: true },
    );
    expect(String(plain.body.custom_include_body)).not.toContain('stream_options');
  });

  it("sends reasoning effort 'none' for direct Responses when thinking is off", () => {
    const req = buildProtocolRequest(
      makePreset({
        customApiFormat: 'openai_responses',
        endpoint: 'https://api.openai.com/v1',
        reasoningEffort: 'false',
      }),
      [{ role: 'user', content: 'hi' }],
    );
    expect(req.body.reasoning).toEqual({ effort: 'none' });
  });

  it('uses output_config.effort + adaptive thinking for direct Claude on OpenCode Go', () => {
    const goReq = buildProtocolRequest(
      makePreset({
        protocol: 'anthropic',
        endpoint: 'https://opencode.ai/zen/go/v1',
        model: 'minimax-m3',
        reasoningEffort: 'minimal',
        maxTokens: 8192,
      }),
      [{ role: 'user', content: 'hi' }],
    );
    expect(goReq.body.output_config).toEqual({ effort: 'low' });
    expect(goReq.body.thinking).toEqual({ type: 'adaptive' });

    const claudeReq = buildProtocolRequest(
      makePreset({
        protocol: 'anthropic',
        endpoint: 'https://api.anthropic.com',
        model: 'claude-opus-4-5',
        reasoningEffort: 'ultra',
        maxTokens: 8192,
      }),
      [{ role: 'user', content: 'hi' }],
    );
    expect(claudeReq.body.output_config).toEqual({ effort: 'max' });
    expect(claudeReq.body.thinking).toBeUndefined();

    const lowMax = buildProtocolRequest(
      makePreset({
        protocol: 'anthropic',
        endpoint: 'https://relay.example.com/anthropic',
        model: 'claude-sonnet-4-5',
        reasoningEffort: 'medium',
        maxTokens: 256,
      }),
      [{ role: 'user', content: 'hi' }],
    );
    expect(lowMax.body.output_config).toEqual({ effort: 'medium' });
  });
});

// ─── P1/P2: SSRF, top_p, session scope, prompt cache, misc legacy parity ────

describe('SSRF guard, top_p, session scope, prompt cache (P1/P2)', () => {
  it('enforces assertSafeHttpEndpoint semantics (W6-B LAN relaxation)', () => {
    // Public https and LAN/self-hosted http are all allowed on TauriTavern.
    expect(() => assertSafeHttpEndpoint('https://api.example.com/v1')).not.toThrow();
    expect(() => assertSafeHttpEndpoint('http://localhost:8080/v1')).not.toThrow();
    expect(() => assertSafeHttpEndpoint('http://192.168.1.10:3000/v1')).not.toThrow();
    expect(() => assertSafeHttpEndpoint('http://10.0.0.5:8080/v1')).not.toThrow();
    expect(() => assertSafeHttpEndpoint('http://172.16.0.2:11434/v1')).not.toThrow();
    expect(() => assertSafeHttpEndpoint('https://192.168.1.5/v1')).not.toThrow();
    expect(() => assertSafeHttpEndpoint('http://my-relay.example.com/v1')).not.toThrow();
    expect(() => assertSafeHttpEndpoint('/api/backends/chat-completions/generate')).not.toThrow();
    // Existing domain-layer credential-in-URL behavior is preserved (allowed;
    // the ui-bridge facade layer remains the strict credential gate).
    expect(() => assertSafeHttpEndpoint('https://user:pass@api.example.com/v1')).not.toThrow();
    // Dangerous schemes and metadata endpoints stay blocked.
    expect(() => assertSafeHttpEndpoint('javascript:alert(1)')).toThrow();
    expect(() => assertSafeHttpEndpoint('file:///etc/passwd')).toThrow();
    expect(() => assertSafeHttpEndpoint('data:text/plain;base64,SGVsbG8=')).toThrow();
    expect(() => assertSafeHttpEndpoint('http://169.254.169.254/latest/meta-data/')).toThrow();
    expect(() => assertSafeHttpEndpoint('https://metadata.google.internal/computeMetadata/v1/')).toThrow();
  });

  it('gateway allows LAN http endpoints but rejects metadata endpoints before fetching', async () => {
    const fetchFn = vi.fn(async () => openAiOk('ok'));
    const gateway = new AiGatewayService({ fetchFn });
    const lanResult = await gateway.complete({
      presetOverride: makePreset({ endpoint: 'http://192.168.1.10:3000/v1' }),
      messages: [{ role: 'user', content: 'hi' }],
    });
    expect(lanResult.content).toBe('ok');
    expect(fetchFn).toHaveBeenCalledTimes(1);
    await expect(
      gateway.complete({
        presetOverride: makePreset({ endpoint: 'http://169.254.169.254/latest/meta-data/' }),
        messages: [{ role: 'user', content: 'hi' }],
      }),
    ).rejects.toThrow();
    const res = await gateway.testConnection(makePreset({ endpoint: 'http://metadata.google.internal/v1' }));
    expect(res.ok).toBe(false);
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it('restores the legacy default top_p 0.95 (direct Claude excluded)', () => {
    const openai = buildProtocolRequest(makePreset(), [{ role: 'user', content: 'hi' }]);
    expect(openai.body.top_p).toBe(0.95);

    const tavern = buildTavernProxyRequest(makePreset({ sendChannel: 'tavern' }), [
      { role: 'user', content: 'hi' },
    ]);
    expect(tavern.body.top_p).toBe(0.95);

    const override = buildProtocolRequest(makePreset({ topP: 0.5 }), [{ role: 'user', content: 'hi' }]);
    expect(override.body.top_p).toBe(0.5);

    const claude = buildProtocolRequest(
      makePreset({ protocol: 'anthropic', endpoint: 'https://api.anthropic.com', temperature: 1 }),
      [{ role: 'user', content: 'hi' }],
    );
    expect('top_p' in claude.body).toBe(false);
  });

  it('seeds the unique session header from scope + feature + subScope', () => {
    const preset = makePreset({ uniqueSessionHeaderEnabled: true });
    const a = buildUniqueSessionHeader(preset, 'table-fill', 'gpt-4o', {}, 'card-A', 'group:1');
    const b = buildUniqueSessionHeader(preset, 'table-fill', 'gpt-4o', {}, 'card-A', 'group:1');
    const c = buildUniqueSessionHeader(preset, 'table-fill', 'gpt-4o', {}, 'card-A', 'group:2');
    const d = buildUniqueSessionHeader(preset, 'table-fill', 'gpt-4o', {}, 'card-B', 'group:1');
    expect(a['x-unbirthdb-session']).toBe(b['x-unbirthdb-session']);
    expect(a['x-unbirthdb-session']).not.toBe(c['x-unbirthdb-session']);
    expect(a['x-unbirthdb-session']).not.toBe(d['x-unbirthdb-session']);
  });

  it('injects a validated prompt_cache_key for tavern and direct OpenAI', () => {
    const tavern = buildTavernProxyRequest(
      makePreset({ sendChannel: 'tavern' }),
      [{ role: 'user', content: 'hi' }],
      { promptCacheKey: 'cache-key_123' },
    );
    expect(JSON.parse(String(tavern.body.custom_include_body)).prompt_cache_key).toBe('cache-key_123');

    const direct = buildProtocolRequest(makePreset(), [{ role: 'user', content: 'hi' }], {
      promptCacheKey: 'cache-key_123',
    });
    expect(direct.body.prompt_cache_key).toBe('cache-key_123');

    const invalid = buildProtocolRequest(makePreset(), [{ role: 'user', content: 'hi' }], {
      promptCacheKey: 'bad key/with slash',
    });
    expect('prompt_cache_key' in invalid.body).toBe(false);
  });

  it('throws on malformed direct bodyParams / request headers instead of silently dropping them', () => {
    expect(() =>
      buildProtocolRequest(makePreset({ bodyParams: 'a: *undefined_alias' }), [
        { role: 'user', content: 'hi' },
      ]),
    ).toThrow('附加主体参数');
    expect(() =>
      buildProtocolRequest(makePreset({ requestHeadersRaw: 'NoColonLine' }), [
        { role: 'user', content: 'hi' },
      ]),
    ).toThrow('附加请求标头');
  });

  it('strips the models/ prefix in the tavern proxy body and uses the Chinese error prefix', async () => {
    const req = buildTavernProxyRequest(
      makePreset({ sendChannel: 'tavern', model: 'models/gemini-3-pro', protocol: 'gemini' }),
      [{ role: 'user', content: 'hi' }],
    );
    expect(req.body.model).toBe('gemini-3-pro');

    const gateway = new AiGatewayService({
      fetchFn: async () => new Response('nope', { status: 401 }),
    });
    const err = await gateway
      .complete({ presetOverride: makePreset(), messages: [{ role: 'user', content: 'hi' }] })
      .catch((e: unknown) => e);
    expect((err as Error).message.startsWith('API请求失败: 401')).toBe(true);
  });

  it('testConnection returns the legacy note for thinking-only empty replies', async () => {
    const gateway = new AiGatewayService({
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            choices: [{ message: { role: 'assistant', content: '', reasoning_content: 'deep thought' } }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
    });
    const res = await gateway.testConnection(makePreset());
    expect(res.ok).toBe(true);
    expect(res.reply).toBe('');
    expect(res.note).toContain('没有返回正文');
  });

  it('fetchOpencodeGoUsage distinguishes auth failures from non-Go endpoints', async () => {
    await expect(
      fetchOpencodeGoUsage('https://opencode.ai/zen/go/v1', 'key', {
        fetchFn: async () => new Response('Unauthorized', { status: 401 }),
      }),
    ).rejects.toThrow('API 密钥无效');
    await expect(
      fetchOpencodeGoUsage('https://api.openai.com/v1', 'key', {
        fetchFn: async () => new Response('{}', { status: 200 }),
      }),
    ).resolves.toBeNull();
  });

  it('settings preset resolution still drives complete() via ISettingsDomain', async () => {
    const preset = makePreset();
    const settings = { resolveApiPreset: vi.fn(() => preset) } as unknown as ISettingsDomain;
    const gateway = new AiGatewayService({
      settings,
      fetchFn: async () => openAiOk('via-settings'),
    });
    const result = await gateway.complete({
      role: 'table',
      messages: [{ role: 'user', content: 'hi' }],
    });
    expect(result.content).toBe('via-settings');
  });
});
