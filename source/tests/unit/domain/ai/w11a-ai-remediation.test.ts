/**
 * W11-A remediation tests (BEHAVIOR-DIFF AI-01/03/06/07/08/09/10/11/12/13/14/
 * 15/16/17 + PR-37), written against the `d681465c` legacy semantics:
 * reasoning-effort default, loud missing-preset failure, legacy apiConfig /
 * nonPrefill fallbacks, scoped unique-session + per-runtime OpenCode session,
 * Gemini `store:false`, CORS guidance, conditional stream_options, Chinese
 * log source labels, tavern logged headers, cache-write tokens, context
 * budget + host tokenizer + worldbook tiers, transitional extraPrompts and
 * bodyParams sequence/stream_options merging, localized endpoint validation.
 */
import { describe, expect, it, vi } from 'vitest';
import type {
  ApiPresetConfig,
  ISettingsDomain,
  ProfileSettingsState,
} from '../../../../src/domain/contracts';
import {
  AiGatewayService,
  assertSafeHttpEndpoint as assertSafeFromBarrel,
  buildOpencodeSessionHeader,
  buildProtocolRequest,
  buildTavernProxyRequest,
  buildUniqueSessionHeader,
  effectiveContextBudgetTokens,
  extractUsageMetadata,
  trimMessagesToContextLimit,
  type AiCallLogFinishEvent,
  type AiCallLogStartEvent,
} from '../../../../src/domain/ai';
import {
  directUnreachableHint,
  extractCustomIncludeHeadersForLog,
} from '../../../../src/domain/ai/protocol-adapter';
import {
  createDefaultApiPreset,
  createDefaultProfileSettings,
  normalizeReasoningEffort,
} from '../../../../src/domain/settings/defaults';
import {
  normalizeApiPreset,
  normalizeExtraPromptsConfig,
  resolveEffectiveApiPreset,
  resolveLegacyApiConfigPreset,
  validateHttpEndpoint,
} from '../../../../src/domain/settings/api-preset-manager';
import { assertSafeHttpEndpoint } from '../../../../src/ui-bridge/v3-facades';
import {
  formatApiCallSourceLabel_ACU,
} from '../../../../src/presentation-v2/composables/useApiCallLogViewer';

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

function makeProfile(overrides: Partial<ProfileSettingsState> = {}): ProfileSettingsState {
  const base = createDefaultProfileSettings();
  return { ...base, ...overrides };
}

function openAiOk(content = 'ok'): Response {
  return new Response(
    JSON.stringify({
      choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 },
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  );
}

function sseOk(): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n'));
      controller.enqueue(encoder.encode('data: [DONE]\n\n'));
      controller.close();
    },
  });
  return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
}

function settingsStub(partial: {
  resolveApiPreset?: ISettingsDomain['resolveApiPreset'];
  profile?: ProfileSettingsState;
}): ISettingsDomain {
  const stub = {
    resolveApiPreset: partial.resolveApiPreset ?? ((): ApiPresetConfig | null => null),
    getActiveProfile: (): ProfileSettingsState =>
      partial.profile ?? makeProfile(),
    getSnapshot: (): ReturnType<ISettingsDomain['getSnapshot']> => {
      throw new Error('not implemented in stub');
    },
  };
  return stub as unknown as ISettingsDomain;
}

// ─── AI-01 reasoning effort default ─────────────────────────────────────────

describe('AI-01 reasoningEffort default restored to medium', () => {
  it('normalizeReasoningEffort(undefined/null/empty) returns medium; explicit auto honored', () => {
    expect(normalizeReasoningEffort(undefined)).toBe('medium');
    expect(normalizeReasoningEffort(null)).toBe('medium');
    expect(normalizeReasoningEffort('')).toBe('medium');
    expect(normalizeReasoningEffort('auto')).toBe('auto');
    expect(normalizeReasoningEffort('AUTO')).toBe('auto');
    expect(normalizeReasoningEffort('high')).toBe('high');
    expect(normalizeReasoningEffort(false)).toBe('false');
    expect(normalizeReasoningEffort('none')).toBe('false');
  });

  it('createDefaultApiPreset and normalizeApiPreset default to medium', () => {
    expect(createDefaultApiPreset().reasoningEffort).toBe('medium');
    expect(createDefaultApiPreset({ reasoningEffort: 'auto' }).reasoningEffort).toBe('auto');
    const normalized = normalizeApiPreset({
      id: 'p-x',
      name: 'X',
      endpoint: 'https://api.example.com/v1',
      model: 'm',
    });
    expect(normalized.reasoningEffort).toBe('medium');
    const explicitAuto = normalizeApiPreset({
      id: 'p-y',
      name: 'Y',
      endpoint: 'https://api.example.com/v1',
      model: 'm',
      reasoningEffort: 'auto',
    });
    expect(explicitAuto.reasoningEffort).toBe('auto');
  });

  it('protocol builder falls back to medium when the field is unset at runtime', () => {
    const preset = makePreset() as unknown as Record<string, unknown>;
    delete preset['reasoningEffort'];
    const req = buildProtocolRequest(preset as unknown as ApiPresetConfig, [
      { role: 'user', content: 'hi' },
    ]);
    expect(req.body['reasoning_effort']).toBe('medium');
  });
});

// ─── AI-03 missing preset fails loudly ──────────────────────────────────────

describe('AI-03 explicitly requested missing preset fails loudly', () => {
  const presets = [
    makePreset({ id: 'p1', name: 'One' }),
    makePreset({ id: 'p2', name: 'Two' }),
  ];

  it('resolveEffectiveApiPreset throws Chinese error for a missing explicit id', () => {
    const profile = makeProfile({ apiPresets: presets, activeApiPresetId: 'p1' });
    expect(() => resolveEffectiveApiPreset(profile, 'plot', 'missing-preset')).toThrow(
      '所选 API 预设「missing-preset」已不存在，请重新选择。',
    );
  });

  it('resolveEffectiveApiPreset throws for a dangling feature binding', () => {
    const profile = makeProfile({
      apiPresets: presets,
      activeApiPresetId: 'p1',
      featurePresetIds: { plot: 'gone-preset' },
    });
    expect(() => resolveEffectiveApiPreset(profile, 'plot')).toThrow(
      '所选 API 预设「gone-preset」已不存在，请重新选择。',
    );
  });

  it('gateway refuses a silently-fallback resolver result for an explicit presetId', async () => {
    const fetchFn = vi.fn(async () => openAiOk());
    const gateway = new AiGatewayService({
      fetchFn,
      settings: settingsStub({
        // Simulates a stale resolver that falls back to another preset.
        resolveApiPreset: () => presets[0] ?? null,
      }),
    });
    await expect(
      gateway.complete({
        messages: [{ role: 'user', content: 'hi' }],
        presetId: 'deleted-preset',
      }),
    ).rejects.toThrow('所选 API 预设「deleted-preset」已不存在，请重新选择。');
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('gateway throws the Chinese missing-preset error when resolution returns null', async () => {
    const fetchFn = vi.fn(async () => openAiOk());
    const gateway = new AiGatewayService({ fetchFn, settings: settingsStub({}) });
    await expect(
      gateway.complete({
        messages: [{ role: 'user', content: 'hi' }],
        presetId: 'nope',
      }),
    ).rejects.toThrow('所选 API 预设「nope」已不存在，请重新选择。');
    expect(fetchFn).not.toHaveBeenCalled();
  });
});

// ─── AI-06 legacy fallbacks ─────────────────────────────────────────────────

describe('AI-06 legacy apiConfig and global nonPrefillSupport fallbacks', () => {
  it('resolveEffectiveApiPreset falls back to sections.apiConfig when no presets exist', () => {
    const profile = makeProfile({
      apiPresets: [],
      sections: {
        apiConfig: {
          url: 'https://legacy.example.com/v1',
          apiKey: 'sk-legacy',
          model: 'legacy-model',
          max_tokens: 1234,
          streamingEnabled: true,
        },
      },
    });
    const resolved = resolveEffectiveApiPreset(profile);
    expect(resolved?.endpoint).toBe('https://legacy.example.com/v1');
    expect(resolved?.model).toBe('legacy-model');
    expect(resolved?.apiKey).toBe('sk-legacy');
    expect(resolved?.stream).toBe(true);
    expect(resolved?.maxTokens).toBe(1234);
  });

  it('returns null when the legacy mirror has no endpoint', () => {
    const profile = makeProfile({ apiPresets: [], sections: { apiConfig: { model: 'm' } } });
    expect(resolveLegacyApiConfigPreset(profile)).toBeNull();
    expect(resolveEffectiveApiPreset(profile)).toBeNull();
  });

  it('inherits global sections.nonPrefillSupport only when the preset does not set it', () => {
    const preset = makePreset({ id: 'p1', name: 'One' });
    const profile = makeProfile({
      apiPresets: [preset],
      activeApiPresetId: 'p1',
      sections: { nonPrefillSupport: true },
    });
    expect(resolveEffectiveApiPreset(profile)?.nonPrefillSupport).toBe(true);

    const explicitFalse = makeProfile({
      apiPresets: [{ ...preset, nonPrefillSupport: false }],
      activeApiPresetId: 'p1',
      sections: { nonPrefillSupport: true },
    });
    expect(resolveEffectiveApiPreset(explicitFalse)?.nonPrefillSupport).toBe(false);
  });

  it('protocol builder honors the nonPrefillSupport option over the preset', () => {
    const messages = [{ role: 'assistant' as const, content: 'prefilled' }];
    const rewritten = buildProtocolRequest(makePreset(), messages, { nonPrefillSupport: true });
    const body = rewritten.body as { messages: Array<{ role: string; content: string }> };
    expect(body.messages[0]?.role).toBe('user');
    expect(body.messages[0]?.content).toContain('助手：');

    const untouched = buildProtocolRequest(makePreset(), messages);
    const plainBody = untouched.body as { messages: Array<{ role: string; content: string }> };
    expect(plainBody.messages[0]?.role).toBe('assistant');
  });

  it('gateway falls back to legacy sections.apiConfig when the resolver returns null', async () => {
    let capturedUrl = '';
    const gateway = new AiGatewayService({
      fetchFn: async (url) => {
        capturedUrl = String(url);
        return openAiOk('legacy-ok');
      },
      settings: settingsStub({
        resolveApiPreset: () => null,
        profile: makeProfile({
          apiPresets: [],
          sections: {
            apiConfig: {
              url: 'https://legacy.example.com/v1',
              apiKey: 'sk-legacy',
              model: 'legacy-model',
            },
          },
        }),
      }),
    });
    const result = await gateway.complete({
      messages: [{ role: 'user', content: 'hi' }],
    });
    expect(result.content).toBe('legacy-ok');
    expect(capturedUrl).toContain('legacy.example.com');
  });

  it('gateway applies legacy global nonPrefillSupport from the active profile', async () => {
    let sentBody: Record<string, unknown> | undefined;
    const preset = makePreset();
    const gateway = new AiGatewayService({
      fetchFn: async (_url, init) => {
        sentBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return openAiOk('ok');
      },
      settings: settingsStub({
        resolveApiPreset: () => preset,
        profile: makeProfile({ sections: { nonPrefillSupport: true } }),
      }),
    });
    await gateway.complete({
      messages: [{ role: 'assistant', content: 'prefill-me' }],
    });
    const sent = (sentBody?.['messages'] ?? []) as Array<{ role: string; content: string }>;
    expect(sent[0]?.role).toBe('user');
    expect(sent[0]?.content).toContain('prefill-me');
  });
});

// ─── AI-07 / AI-08 session headers ──────────────────────────────────────────

describe('AI-07/08 unique session scope and OpenCode Go per-runtime session', () => {
  it('unique session header is scoped by character/chat, not shared per endpoint', () => {
    const preset = makePreset({ uniqueSessionHeaderEnabled: true });
    const charA = buildUniqueSessionHeader(preset, 'table-fill', 'gpt-4o', {}, 'char-a');
    const charB = buildUniqueSessionHeader(preset, 'table-fill', 'gpt-4o', {}, 'char-b');
    const charAAgain = buildUniqueSessionHeader(preset, 'table-fill', 'gpt-4o', {}, 'char-a');
    expect(charA['x-unbirthdb-session']).toBe(charAAgain['x-unbirthdb-session']);
    expect(charA['x-unbirthdb-session']).not.toBe(charB['x-unbirthdb-session']);

    const byCardA = buildUniqueSessionHeader(preset, 'table-fill', 'gpt-4o', {}, undefined, undefined, {
      characterCardKey: 'card-a',
    });
    const byCardB = buildUniqueSessionHeader(preset, 'table-fill', 'gpt-4o', {}, undefined, undefined, {
      characterCardKey: 'card-b',
    });
    expect(byCardA['x-unbirthdb-session']).not.toBe(byCardB['x-unbirthdb-session']);
  });

  it('connection-test feature key differs from the default feature key', () => {
    const preset = makePreset({ uniqueSessionHeaderEnabled: true });
    const viaRequest = buildProtocolRequest(preset, [{ role: 'user', content: 'hi' }], {
      isConnectionTest: true,
      sessionScope: 'char-a',
    });
    const viaDefault = buildProtocolRequest(preset, [{ role: 'user', content: 'hi' }], {
      sessionScope: 'char-a',
    });
    expect(viaRequest.headers['x-unbirthdb-session']).toBeDefined();
    expect(viaRequest.headers['x-unbirthdb-session']).not.toBe(
      viaDefault.headers['x-unbirthdb-session'],
    );

    const direct = buildUniqueSessionHeader(preset, undefined, 'gpt-4o', {}, 'char-a', undefined, {
      isConnectionTest: true,
    });
    expect(direct['x-unbirthdb-session']).toBe(viaRequest.headers['x-unbirthdb-session']);
  });

  it('OpenCode Go session id is a per-runtime random UUID (memoized per endpoint/ns/model)', () => {
    const first = buildOpencodeSessionHeader('https://opencode.ai/zen/go/v1', 'table-fill', 'gpt-5', {});
    const second = buildOpencodeSessionHeader('https://opencode.ai/zen/go/v1/', 'table-fill', 'gpt-5', {});
    expect(first['x-opencode-session']).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    expect(first['x-opencode-session']).toBe(second['x-opencode-session']);

    const otherModel = buildOpencodeSessionHeader('https://opencode.ai/zen/go/v1', 'table-fill', 'other-model', {});
    expect(otherModel['x-opencode-session']).not.toBe(first['x-opencode-session']);
  });
});

// ─── AI-09 / AI-10 / AI-11 ──────────────────────────────────────────────────

describe('AI-09/10/11 gemini store flag, CORS guidance, conditional stream_options', () => {
  it('gemini_interactions direct body includes store: false', () => {
    const req = buildProtocolRequest(
      makePreset({
        protocol: 'gemini',
        customApiFormat: 'gemini_interactions',
        endpoint: 'https://generativelanguage.googleapis.com',
        model: 'gemini-3-pro',
      }),
      [{ role: 'user', content: 'hi' }],
    );
    expect(req.body['store']).toBe(false);
  });

  it('directNetwork hint carries host, CORS reason and tavern fallback guidance', () => {
    const hint = directUnreachableHint('https://api.example.com/v1', 'Failed to fetch');
    expect(hint).toContain('连不上 api.example.com');
    expect(hint).toContain('跨域');
    expect(hint).toContain('经酒馆转接发送');
  });

  it('gateway wraps direct fetch failures into the CORS guidance', async () => {
    const gateway = new AiGatewayService({
      fetchFn: async () => {
        throw new TypeError('Failed to fetch');
      },
    });
    await expect(
      gateway.complete({
        presetOverride: makePreset({ sendChannel: 'direct' }),
        messages: [{ role: 'user', content: 'hi' }],
      }),
    ).rejects.toThrow(/连不上 api\.example\.com[\s\S]*跨域[\s\S]*经酒馆转接发送/);
  });

  it('gateway does not CORS-wrap tavern-proxy failures', async () => {
    const gateway = new AiGatewayService({
      getHostRequestHeaders: () => ({ 'X-CSRF-Token': 'csrf-1' }),
      fetchFn: async () => {
        throw new TypeError('Failed to fetch');
      },
    });
    await expect(
      gateway.complete({
        presetOverride: makePreset({ sendChannel: 'tavern' }),
        messages: [{ role: 'user', content: 'hi' }],
      }),
    ).rejects.toThrow('Failed to fetch');
  });

  it('gateway attaches stream_options only when explicitly requested', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const fetchFn = async (_url: unknown, init?: RequestInit): Promise<Response> => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return sseOk();
    };
    const gateway = new AiGatewayService({ fetchFn: fetchFn as typeof fetch });
    const preset = makePreset({ stream: true });

    await gateway.complete({
      presetOverride: preset,
      messages: [{ role: 'user', content: 'hi' }],
      stream: true,
    });
    expect(bodies[0]?.['stream_options']).toBeUndefined();

    await gateway.complete({
      presetOverride: preset,
      messages: [{ role: 'user', content: 'hi' }],
      stream: true,
      includeStreamUsage: true,
    });
    expect(bodies[1]?.['stream_options']).toEqual({ include_usage: true });
  });
});

// ─── AI-12 / AI-13 / AI-14 ──────────────────────────────────────────────────

describe('AI-12/13/14 log labels, tavern logged headers, cache-write tokens', () => {
  it('maps internal namespaces to Chinese source labels', () => {
    expect(formatApiCallSourceLabel_ACU('table-fill')).toBe('填表');
    expect(formatApiCallSourceLabel_ACU('plot')).toBe('剧情推进');
    expect(formatApiCallSourceLabel_ACU('agent-decision')).toBe('Agent 决策');
    expect(formatApiCallSourceLabel_ACU('connection-test')).toBe('连接测试');
    expect(formatApiCallSourceLabel_ACU('support-assistant')).toBe('AI 客服');
    expect(formatApiCallSourceLabel_ACU('template-assistant')).toBe('改表助手');
    expect(formatApiCallSourceLabel_ACU('content-optimization')).toBe('正文替换');
    expect(formatApiCallSourceLabel_ACU('token-savings')).toBe('Token 节省');
    expect(formatApiCallSourceLabel_ACU('decision-recall')).toBe('纪要召回');
    expect(formatApiCallSourceLabel_ACU('continuation')).toBe('智能续写');
    expect(formatApiCallSourceLabel_ACU('cont-42')).toBe('智能续写');
    expect(formatApiCallSourceLabel_ACU('vector')).toBe('向量交火');
    expect(formatApiCallSourceLabel_ACU('something-else')).toBe('something-else');
    expect(formatApiCallSourceLabel_ACU('')).toBe('');
  });

  it('extractCustomIncludeHeadersForLog parses tavern custom_include_headers lines', () => {
    const parsed = extractCustomIncludeHeadersForLog({
      custom_include_headers: 'Authorization: Bearer sk-x\nX-Custom: hello',
      model: 'm',
    });
    expect(parsed['Authorization']).toBe('Bearer sk-x');
    expect(parsed['X-Custom']).toBe('hello');
  });

  it('gateway logs custom_include_headers for tavern calls without sending them as fetch headers', async () => {
    const starts: AiCallLogStartEvent[] = [];
    let fetchHeaders: Record<string, string> | undefined;
    const gateway = new AiGatewayService({
      getHostRequestHeaders: () => ({ 'X-CSRF-Token': 'csrf-1' }),
      onCallLogStart: (event) => {
        starts.push(event);
      },
      fetchFn: async (_url, init) => {
        fetchHeaders = (init?.headers ?? {}) as Record<string, string>;
        return openAiOk('ok');
      },
    });
    await gateway.complete({
      presetOverride: makePreset({
        sendChannel: 'tavern',
        apiKey: 'sk-relay-secret',
        customHeaders: { 'X-Custom-Upstream': 'up-value' },
      }),
      messages: [{ role: 'user', content: 'hi' }],
    });
    expect(starts).toHaveLength(1);
    expect(starts[0]?.requestHeaders['Authorization']).toContain('Bearer sk-relay-secret');
    expect(starts[0]?.requestHeaders['X-Custom-Upstream']).toBe('up-value');
    expect(starts[0]?.requestHeaders['X-CSRF-Token']).toBe('csrf-1');
    // The actual fetch to the tavern endpoint still sends only host headers.
    expect(fetchHeaders?.['Authorization']).toBeUndefined();
    expect(fetchHeaders?.['X-CSRF-Token']).toBe('csrf-1');
  });

  it('extracts cacheWriteTokens from Anthropic-style usage payloads', () => {
    const usage = extractUsageMetadata({
      prompt_tokens: 100,
      completion_tokens: 20,
      cache_read_input_tokens: 30,
      cache_creation_input_tokens: 45,
    });
    expect(usage?.cachedPromptTokens).toBe(30);
    expect(usage?.cacheWriteTokens).toBe(45);
  });

  it('gateway finish-event usage carries cacheWriteTokens', async () => {
    const finishes: AiCallLogFinishEvent[] = [];
    const gateway = new AiGatewayService({
      onCallLogFinish: (event) => {
        finishes.push(event);
      },
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
            usage: {
              prompt_tokens: 10,
              completion_tokens: 5,
              cache_creation_input_tokens: 7,
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
    });
    await gateway.complete({
      presetOverride: makePreset(),
      messages: [{ role: 'user', content: 'hi' }],
    });
    expect(finishes[0]?.usage?.cacheWriteTokens).toBe(7);
  });
});

// ─── AI-15 context budget / tokenizer / tiers ───────────────────────────────

describe('AI-15 context budget formula, host tokenizer, worldbook tiers', () => {
  it('does not halve the budget when maxTokens meets or exceeds the limit', () => {
    expect(effectiveContextBudgetTokens(32768, 60000)).toBe(32768);
    expect(effectiveContextBudgetTokens(1000, 999999)).toBe(1000);
    expect(effectiveContextBudgetTokens(80, 20)).toBe(60);
    expect(effectiveContextBudgetTokens(0, 100)).toBe(0);
  });

  it('trimmer uses the host tokenizer callback when provided', () => {
    const byLength = (text: string): number => text.length;
    const messages = [
      { role: 'system' as const, content: 'S' },
      { role: 'user' as const, content: 'TASK' },
      { role: 'user' as const, content: 'A'.repeat(60), worldbookTier: 'agent_skill' as const },
      { role: 'user' as const, content: 'B'.repeat(55), worldbookTier: 'primary_blue' as const },
    ];
    const trimmed = trimMessagesToContextLimit(messages, 110, 0, {
      countTokens: byLength,
      worldbookTiers: [undefined, undefined, 'agent_skill', 'primary_blue'],
      rng: () => 0,
    });
    const joined = trimmed.map(m => m.content).join(' ');
    expect(joined).not.toContain('A'.repeat(20));
    expect(joined).toContain('B'.repeat(20));
    expect(joined).toContain('TASK');
  });

  it('gateway forwards worldbook tiers + host tokenizer into trimming', async () => {
    let sentBody: Record<string, unknown> | undefined;
    const gateway = new AiGatewayService({
      fetchFn: async (_url, init) => {
        sentBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return openAiOk('ok');
      },
    });
    await gateway.complete({
      presetOverride: makePreset({ contextLimitTokens: 110, maxTokens: 60000 }),
      messages: [
        { role: 'system', content: 'S' },
        { role: 'user', content: 'TASK' },
        { role: 'user', content: 'A'.repeat(60) },
        { role: 'user', content: 'B'.repeat(55) },
      ],
      countTokens: (text) => text.length,
      worldbookTiers: [undefined, undefined, 'agent_skill', 'primary_blue'],
    });
    const sent = JSON.stringify(sentBody?.['messages'] ?? []);
    expect(sent).not.toContain('A'.repeat(20));
    expect(sent).toContain('B'.repeat(20));
    expect(sent).toContain('TASK');
  });
});

// ─── AI-16 / AI-17 ──────────────────────────────────────────────────────────

describe('AI-16 transitional extraPrompts shapes enable nothing implicitly', () => {
  it('bare true and bare { enabled: true } return no targets', () => {
    const bare = normalizeExtraPromptsConfig({
      scopeGuardTargets: true,
      safetyReviewTargets: { enabled: true },
    });
    expect(bare.scopeGuardTargets).toEqual([]);
    expect(bare.safetyReviewTargets).toEqual([]);

    const preset = normalizeApiPreset({
      id: 'p-trans',
      name: 'Transitional',
      endpoint: 'https://api.example.com/v1',
      model: 'm',
      extraPrompts: { scopeGuardTargets: true },
    });
    expect(preset.extraPrompts.scopeGuardTargets).toEqual([]);
  });

  it('explicit target flags still work, including { enabled: true, targets }', () => {
    const config = normalizeExtraPromptsConfig({
      scopeGuardTargets: { enabled: true, targets: { fill: true, plot: true } },
      safetyReviewTargets: { fill: true },
    });
    expect(config.scopeGuardTargets).toEqual(expect.arrayContaining(['fill', 'plot']));
    expect(config.scopeGuardTargets.length).toBeLessThan(9);
    expect(config.safetyReviewTargets).toEqual(['fill']);
  });
});

describe('AI-17 bodyParams sequence and stream_options merging', () => {
  it('merges plugin stream_options into user stream_options (mapping root)', () => {
    const req = buildTavernProxyRequest(
      makePreset({
        sendChannel: 'tavern',
        stream: true,
        bodyParams: 'stream_options:\n  include_usage: false\n  custom_flag: keep-me',
      }),
      [{ role: 'user', content: 'hi' }],
      { stream: true, includeStreamUsage: true },
    );
    const parsed = JSON.parse(String(req.body['custom_include_body'])) as Record<string, unknown>;
    expect(parsed['stream_options']).toEqual({ include_usage: true, custom_flag: 'keep-me' });
  });

  it('handles YAML sequence roots without dropping plugin fields', () => {
    const req = buildTavernProxyRequest(
      makePreset({
        sendChannel: 'tavern',
        stream: true,
        bodyParams: '- top_k: 40\n- stream_options:\n    include_usage: false\n    custom_flag: keep-me',
      }),
      [{ role: 'user', content: 'hi' }],
      { stream: true, includeStreamUsage: true },
    );
    const parsed = JSON.parse(String(req.body['custom_include_body'])) as Record<string, unknown>;
    expect(parsed['top_k']).toBe(40);
    expect(parsed['stream_options']).toEqual({ include_usage: true, custom_flag: 'keep-me' });
  });
});

// ─── PR-37 localized endpoint validation ────────────────────────────────────

describe('PR-37 localized endpoint validation (LAN allowed, metadata/credentials blocked)', () => {
  it('protocol-adapter allows LAN/self-hosted http and blocks metadata + credentials in Chinese', () => {
    expect(() => assertSafeFromBarrel('http://192.168.1.10:3000/v1')).not.toThrow();
    expect(() => assertSafeFromBarrel('http://10.0.0.5:8080/v1')).not.toThrow();
    expect(() => assertSafeFromBarrel('http://172.16.0.2:11434/v1')).not.toThrow();
    expect(() => assertSafeFromBarrel('http://localhost:8080/v1')).not.toThrow();
    expect(() => assertSafeFromBarrel('http://printer.local:3000/v1')).not.toThrow();
    expect(() => assertSafeFromBarrel('http://169.254.169.254/latest/meta-data/')).toThrow(/元数据/);
    expect(() => assertSafeFromBarrel('https://user:pass@api.example.com/v1')).toThrow(/凭据/);
    expect(() => assertSafeFromBarrel('javascript:alert(1)')).toThrow(/仅支持/);
    expect(() => assertSafeFromBarrel('')).toThrow(/为空/);
  });

  it('ui-bridge facade unifies the same Chinese messages', () => {
    expect(() => assertSafeHttpEndpoint('http://192.168.1.10:3000/v1')).not.toThrow();
    expect(() => assertSafeHttpEndpoint('http://169.254.169.254/latest/meta-data/')).toThrow(/元数据/);
    expect(() => assertSafeHttpEndpoint('https://user:pass@api.example.com/v1')).toThrow(/凭据/);
    expect(() => assertSafeHttpEndpoint('ftp://example.com/v1')).toThrow(/仅支持/);
    expect(() => assertSafeHttpEndpoint('')).toThrow(/为空/);
  });

  it('validateHttpEndpoint reports Chinese reasons and blocks embedded credentials', () => {
    expect(validateHttpEndpoint('http://192.168.1.10:3000/v1').valid).toBe(true);
    const credentialed = validateHttpEndpoint('https://user:pass@api.example.com/v1');
    expect(credentialed.valid).toBe(false);
    expect(credentialed.reason).toContain('凭据');
    const ftp = validateHttpEndpoint('ftp://example.com/v1');
    expect(ftp.valid).toBe(false);
    expect(ftp.reason).toContain('仅支持');
  });
});
