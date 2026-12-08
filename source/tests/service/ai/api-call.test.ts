/**
 * tests/service/ai/api-call.test.ts
 * AI 调用编排 单元测试
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { parse } from 'yaml';
import { setDebugLogEnabled } from '../../../src/shared/log-buffer';

const { mockSettings, mockGetHeaders, mockHandleApiResponse, mockRateLimitSlot, mockGetCharacterCardKey } = vi.hoisted(() => ({
  mockSettings: {
    apiMode: 'custom',
    apiConfig: { url: 'https://api.example.com', model: 'gpt-4', apiKey: 'sk-test', max_tokens: 4096 },
    tavernProfile: 'default',
    plotApiPreset: '',
    streamingEnabled: false,
    apiPresets: [] as any[],
  } as any,
  mockGetHeaders: vi.fn(() => ({ 'X-Custom': 'test' })),
  mockHandleApiResponse: vi.fn(),
  mockRateLimitSlot: vi.fn(async () => {}),
  mockGetCharacterCardKey: vi.fn<() => string | null>(() => 'char:default-card.png'),
}));

vi.mock('../../../src/service/ai/prompt-builder', () => ({
  handleApiResponse_ACU: mockHandleApiResponse,
  extractAiUsageMetadata_ACU: vi.fn(() => null),
}));

vi.mock('../../../src/service/runtime/state-manager', () => ({
  settings_ACU: mockSettings,
}));

vi.mock('../../../src/data/gateways/ai-gateway', () => ({
  getHostRequestHeaders_ACU: mockGetHeaders,
}));

vi.mock('../../../src/data/gateways/host-state-gateway', () => ({
  getCurrentCharacterCardKey_ACU: mockGetCharacterCardKey,
}));

vi.mock('../../../src/service/ai/preset-rate-limiter', () => ({
  acquirePresetRateLimitSlot_ACU: mockRateLimitSlot,
}));

// log 打点 mock 掉防噪；assertSafeHttpEndpoint_ACU 保留真身——
// 调用编排必须真实通过 SSRF 守卫（V4-b：此前 vi.fn() mock 让守卫在测试里永不生效）。
vi.mock('../../../src/shared/utils', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/shared/utils')>();
  return {
    ...actual,
    logDebug_ACU: vi.fn(),
    logWarn_ACU: vi.fn(),
  };
});

// mock fetch
const mockFetch = vi.fn();
vi.stubGlobal('fetch', mockFetch);

import {
  callApiWithPlotPreset_ACU,
  callAIWithPreset_ACU,
  callAIWithResolvedPreset_ACU,
  buildCustomApiRequestBody_ACU,
  postChatCompletion_ACU,
  postChatCompletionTurn_ACU,
  withOpencodeSessionHeader_ACU,
  normalizeOpencodeSessionNamespace_ACU,
  normalizeOpencodeSessionModel_ACU,
  buildUniqueSessionId_ACU,
  withUniqueSessionHeader_ACU,
  AgentApiHttpError_ACU,
  isRetryableAiRequestError_ACU,
  JSON_OBJECT_RESPONSE_FORMAT_ACU,
  composeCustomIncludeBody_ACU,
  __clearComposeIncludeBodyCacheForTests_ACU,
} from '../../../src/service/ai/api-call';

import {
  DEFAULT_UNIQUE_SESSION_HEADER_NAME_ACU,
  isValidUniqueSessionHeaderName_ACU,
  normalizeUniqueSessionHeaderName_ACU,
  resolveUniqueSessionHeaderName_ACU,
  normalizePreset_ACU,
  resolveApiConfigByPreset_ACU,
  __clearPresetResolveCacheForTests_ACU,
} from '../../../src/service/settings/api-preset-service';
import { buildDirectProviderRequest_ACU } from '../../../src/service/ai/direct-send';
import { resolveContinuationApiPreset_ACU } from '../../../src/service/continuation/api-preset';
import { createDefaultExtraPromptsConfig_ACU, SAFETY_REVIEW_PROMPT_ACU, SCOPE_GUARD_PROMPT_ACU } from '../../../src/service/ai/scope-guard-prompt';
import { callContinuationInternalAi_ACU } from '../../../src/service/continuation/internal-ai-call';
import {
  apiPresetDraftFromPreset,
  apiPresetFromDraft,
  createEmptyApiPresetDraft,
} from '../../../src/presentation-v2/composables/useApiPresetManagement';
import { resetPresetConcurrencyLimiter_ACU } from '../../../src/service/ai/preset-concurrency-limiter';

beforeEach(() => {
  vi.clearAllMocks();
  mockSettings.apiMode = 'custom';
  mockSettings.apiConfig = { url: 'https://api.example.com', model: 'gpt-4', apiKey: 'sk-test', max_tokens: 4096 };
  mockSettings.tavernProfile = 'default';
  mockSettings.plotApiPreset = '';
  mockSettings.streamingEnabled = false;
  mockSettings.apiPresets = [];
  mockSettings.defaultApiPresetName = '';
  mockSettings.apiPresetBindingsByChat = undefined;
  mockGetCharacterCardKey.mockReturnValue('char:default-card.png');
  __clearPresetResolveCacheForTests_ACU();
  __clearComposeIncludeBodyCacheForTests_ACU();
  resetPresetConcurrencyLimiter_ACU();
});

// ═══ resolveApiConfigByPreset_ACU memo ═══
describe('resolveApiConfigByPreset_ACU memo', () => {

  it('预设内容变化即失效', () => {
    mockSettings.apiPresets = [
      { name: '备忘', apiMode: 'custom', apiConfig: { url: 'https://m1.com', model: 'mm' } },
    ];
    expect(resolveApiConfigByPreset_ACU('备忘').apiConfig.url).toBe('https://m1.com');
    mockSettings.apiPresets = [
      { name: '备忘', apiMode: 'custom', apiConfig: { url: 'https://m2.com', model: 'mm' } },
    ];
    expect(resolveApiConfigByPreset_ACU('备忘').apiConfig.url).toBe('https://m2.com');
  });
});

// ═══ composeCustomIncludeBody_ACU memo ═══
describe('composeCustomIncludeBody_ACU memo', () => {
  it('同输入复用组装结果，diagnostic 每次新对象', () => {
    const a = composeCustomIncludeBody_ACU('{"x": 1}', { prompt_cache_key: 'k' });
    const b = composeCustomIncludeBody_ACU('{"x": 1}', { prompt_cache_key: 'k' });
    expect(b).toEqual(a);
    expect(b.diagnostic).not.toBe(a.diagnostic);
    expect(JSON.parse(b.value)).toMatchObject({ x: 1, prompt_cache_key: 'k' });
  });
});

// ═══ callAIWithPreset_ACU ═══
describe('callAIWithPreset_ACU', () => {
  it('空消息数组返回 null', async () => {
    const result = await callAIWithPreset_ACU([]);
    expect(result).toBeNull();
  });

  it('custom API non-success response preserves HTTP status for retry owners', async () => {
    mockSettings.apiConfig = { url: 'https://api.example.com', model: 'gpt-4', apiKey: 'sk-test' };
    mockFetch.mockResolvedValue({ ok: false, status: 429, text: () => Promise.resolve('rate limited') });

    const error = await callAIWithPreset_ACU([{ role: 'user', content: '你好' }]).catch(e => e);

    expect(error).toBeInstanceOf(AgentApiHttpError_ACU);
    expect(error).toMatchObject({ name: 'AgentApiHttpError_ACU', status: 429 });
    expect(error.message).toBe('API请求失败: 429 rate limited');
    expect(isRetryableAiRequestError_ACU(new AgentApiHttpError_ACU(429, 'rate limited'))).toBe(true);
    expect(isRetryableAiRequestError_ACU(new AgentApiHttpError_ACU(401, 'unauthorized'))).toBe(false);
  });

  it('postChatCompletion_ACU 是唯一的 HTTP 状态携带点，5xx 与 4xx 走同一类型', async () => {
    mockFetch.mockResolvedValue({ ok: false, status: 503, text: () => Promise.resolve('upstream down') });

    const error = await postChatCompletion_ACU({ stream: false }).catch(e => e);

    expect(error).toBeInstanceOf(AgentApiHttpError_ACU);
    expect(error.status).toBe(503);
    expect(isRetryableAiRequestError_ACU(error)).toBe(true);
  });

  it('上游错误体进入 AgentApiHttpError 前脱敏敏感值并限长', async () => {
    const leakedBody = [
      'Authorization: Bearer bearer-secret-value',
      'api-key: api-secret-value',
      'Cookie: session=cookie-secret-value; theme=dark',
      'x'.repeat(5000),
    ].join('\n');
    mockFetch.mockResolvedValue({ ok: false, status: 502, text: () => Promise.resolve(leakedBody) });

    const error = await postChatCompletion_ACU({ stream: false }).catch(e => e);

    expect(error).toBeInstanceOf(AgentApiHttpError_ACU);
    expect(error.status).toBe(502);
    expect(error.message).toContain('***');
    expect(error.message).not.toContain('bearer-secret-value');
    expect(error.message).not.toContain('api-secret-value');
    expect(error.message).not.toContain('cookie-secret-value');
    expect(error.message.length).toBeLessThanOrEqual(2100);
  });

  // 展示脱敏的形态缺口——Gemini 转接把密钥放进 ?key= 查询参数，
  // 上游/中转可能把请求 URL 或密钥原文回显进错误体；裸 sk-/AIza 回显同样要挡住。
  it('上游错误体回显 ?key= 查询参数与裸 sk-/AIza 密钥时同样脱敏', async () => {
    const leakedBody = [
      'POST https://relay.example.com/v1beta/models?key=AIzaSyD-REAL-LOOKING-SECRET-abcdef → 403',
      'Incorrect API key provided: sk-abcdefghijklmnopqrstuvwxyz0123456789',
    ].join('\n');
    mockFetch.mockResolvedValue({ ok: false, status: 403, text: () => Promise.resolve(leakedBody) });

    const error = await postChatCompletion_ACU({ stream: false }).catch(e => e);

    expect(error).toBeInstanceOf(AgentApiHttpError_ACU);
    expect(error.message).not.toContain('AIzaSyD-REAL-LOOKING-SECRET-abcdef');
    expect(error.message).not.toContain('sk-abcdefghijklmnopqrstuvwxyz0123456789');
    expect(error.message).toContain('key=***');
    expect(error.message).toContain('sk-***');
  });

  it('postChatCompletionTurn_ACU 取回正文与 tool_calls（填表工具调用可选项）', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({
        choices: [{ message: {
          content: '分析完毕',
          reasoning_content: '保留工具调用的思考上下文',
          tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'table_sql', arguments: '{"sql":"UPDATE t SET a = 1;"}' } }],
        } }],
      }),
    });

    const turn = await postChatCompletionTurn_ACU({ stream: false });
    expect(turn?.content).toBe('分析完毕');
    expect(turn?.toolCalls).toEqual([{ id: 'call_1', name: 'table_sql', arguments: '{"sql":"UPDATE t SET a = 1;"}' }]);
    expect(turn?.reasoningContent).toBe('保留工具调用的思考上下文');
  });

  it('postChatCompletionTurn_ACU 无 tool_calls 时 toolCalls 为空数组（走正文兜底）', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ choices: [{ message: { content: '<tableEdit>\nUPDATE t SET a = 1;\n</tableEdit>' } }] }),
    });

    const turn = await postChatCompletionTurn_ACU({ stream: false });
    expect(turn?.toolCalls).toEqual([]);
    expect(turn?.content).toContain('<tableEdit>');
  });

  it('postChatCompletionTurn_ACU 非 OpenAI 形态取不到内容时返回 null（调用方按可重试处理）', async () => {
    mockFetch.mockResolvedValue({ ok: true, json: () => Promise.resolve({ foo: 1 }) });

    await expect(postChatCompletionTurn_ACU({ stream: false })).resolves.toBeNull();
  });

  it('包含服务商错误的工具回合立即失败，即使还有工具调用', async () => {
    mockFetch.mockResolvedValue(new Response(JSON.stringify({
      error: { message: 'invalid model (configuration, not a network error)' },
      choices: [{ message: { tool_calls: [{ function: { name: 'table_sql', arguments: '{}' } }] } }],
    })));

    const error = await postChatCompletionTurn_ACU({ stream: false }).catch(error => error);
    expect(error).toMatchObject({ message: expect.stringContaining('invalid model') });
    expect(isRetryableAiRequestError_ACU(error)).toBe(false);
  });

  it('isRetryableAiRequestError_ACU 只放行瞬时失败，AbortError 一律立停', () => {
    const aborted = Object.assign(new Error('The user aborted a request.'), { name: 'AbortError' });
    expect(isRetryableAiRequestError_ACU(aborted)).toBe(false);
    // AbortError 即便带 500 status 也不能重试：那是用户主动停止，不是服务端抖动。
    expect(isRetryableAiRequestError_ACU(Object.assign(new Error('aborted'), { name: 'AbortError', status: 500 }))).toBe(false);

    expect(isRetryableAiRequestError_ACU(Object.assign(new Error('gateway'), { status: 502 }))).toBe(true);
    expect(isRetryableAiRequestError_ACU(Object.assign(new Error('bad request'), { status: 400 }))).toBe(false);
    expect(isRetryableAiRequestError_ACU(Object.assign(new Error('slow'), { name: 'TimeoutError' }))).toBe(true);
    expect(isRetryableAiRequestError_ACU(new TypeError('Failed to fetch'))).toBe(true);
    expect(isRetryableAiRequestError_ACU(new Error('connection reset by peer'))).toBe(true);
    expect(isRetryableAiRequestError_ACU(new Error('response is not valid JSON'))).toBe(false);
    expect(isRetryableAiRequestError_ACU('network error')).toBe(false);
    expect(isRetryableAiRequestError_ACU(null)).toBe(false);
  });

  // 跟上游 0d9cc1a5：TypeError 只在带网络失败特征时算瞬时故障；程序错误重试也不会好，只会白等几轮。
  it('isRetryableAiRequestError_ACU：程序错误的 TypeError 不重试，连接层错误码与浏览器网络失败照常重试', () => {
    expect(isRetryableAiRequestError_ACU(new TypeError("Cannot read properties of undefined (reading 'choices')"))).toBe(false);
    expect(isRetryableAiRequestError_ACU(new TypeError('x is not a function'))).toBe(false);

    expect(isRetryableAiRequestError_ACU(new TypeError('Load failed'))).toBe(true);
    expect(isRetryableAiRequestError_ACU(new TypeError('NetworkError when attempting to fetch resource.'))).toBe(true);
    expect(isRetryableAiRequestError_ACU(Object.assign(new Error('connect refused'), { code: 'ECONNREFUSED' }))).toBe(true);
    expect(isRetryableAiRequestError_ACU(Object.assign(new TypeError('fetch failed'), { cause: { code: 'UND_ERR_SOCKET' } }))).toBe(true);
    expect(isRetryableAiRequestError_ACU(Object.assign(new TypeError('terminated'), { cause: { message: 'other side closed' } }))).toBe(true);
    // WebKit / iOS 与 TT 原生层的说法
    expect(isRetryableAiRequestError_ACU(new TypeError('The network connection was lost.'))).toBe(true);
    expect(isRetryableAiRequestError_ACU(new TypeError('The Internet connection appears to be offline.'))).toBe(true);
    expect(isRetryableAiRequestError_ACU(new Error('error sending request for url (https://x/v1/chat/completions)'))).toBe(true);
  });

  it('408 Request Timeout 可重试，401/403/404 保持终态', () => {
    expect(isRetryableAiRequestError_ACU(Object.assign(new Error('timeout'), { status: 408 }))).toBe(true);
    expect(isRetryableAiRequestError_ACU(new AgentApiHttpError_ACU(408, 'request timeout'))).toBe(true);
    expect(isRetryableAiRequestError_ACU(new AgentApiHttpError_ACU(401, 'unauthorized'))).toBe(false);
    expect(isRetryableAiRequestError_ACU(new AgentApiHttpError_ACU(403, 'forbidden'))).toBe(false);
    expect(isRetryableAiRequestError_ACU(new AgentApiHttpError_ACU(404, 'not found'))).toBe(false);
  });

  it('内部超时中文错误挂 TimeoutError 名后可重试（不依赖文案正则）', () => {
    const timeout = Object.assign(new Error('内部AI请求超时，已中断'), { name: 'TimeoutError' });
    expect(isRetryableAiRequestError_ACU(timeout)).toBe(true);
    const plain = new Error('内部AI请求超时，已中断');
    expect(isRetryableAiRequestError_ACU(plain)).toBe(false);
  });

  it('自定义 API 模式把 signal 传给 fetch', async () => {
    mockSettings.apiConfig = { url: 'https://api.example.com', model: 'gpt-4', apiKey: 'sk-test' };
    mockFetch.mockResolvedValue({ ok: true });
    mockHandleApiResponse.mockResolvedValue('AI 回复');
    const controller = new AbortController();
    const result = await callAIWithPreset_ACU([{ role: 'user', content: '你好' }], '', undefined, controller.signal);
    expect(result).toBe('AI 回复');
    expect(mockFetch).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ signal: controller.signal }));
  });

  it('custom 分支 signal 已 abort 时仍先发请求，handleApiResponse 拒绝中断', async () => {
    mockSettings.apiConfig = { url: 'https://api.example.com', model: 'gpt-4', apiKey: 'sk-test' };
    const controller = new AbortController();
    controller.abort();
    mockFetch.mockRejectedValue(new DOMException('aborted', 'AbortError'));
    await expect(
      callAIWithPreset_ACU([{ role: 'user', content: '你好' }], '', undefined, controller.signal),
    ).rejects.toThrow();
  });

});

// ═══ buildCustomApiRequestBody_ACU ═══
describe('buildCustomApiRequestBody_ACU', () => {
  it('附加提示词（预设级）：默认不附加时消息逐字不变；按该预设各提示词勾选的功能独立附加', () => {
    const messages = [{ role: 'SYSTEM', content: '你是助手' }, { role: 'USER', content: '填表' }, { role: 'assistant', content: '收到' }];
    const off = buildCustomApiRequestBody_ACU(messages, { url: 'https://api.example.com', model: 'm', apiKey: 'k' });
    expect(off.messages).toEqual([{ role: 'system', content: '你是助手' }, { role: 'user', content: '填表' }, { role: 'assistant', content: '收到' }]);

    const extraPrompts = createDefaultExtraPromptsConfig_ACU();
    extraPrompts.scopeGuard.fill = true;
    const cfg = { url: 'https://api.example.com', model: 'm', apiKey: 'k', extraPrompts };

    const on = buildCustomApiRequestBody_ACU(messages, cfg, { nonPrefillSupport: true, sessionNamespace: 'table-fill' });
    expect(on.messages).toEqual([
      { role: 'system', content: '你是助手' },
      { role: 'system', content: SCOPE_GUARD_PROMPT_ACU },
      { role: 'user', content: '填表' },
      { role: 'user', content: '助手：\n收到' },
    ]);
    expect(messages).toHaveLength(3);

    // 未勾选的功能、不带功能标识的连接测试都不附加
    expect(buildCustomApiRequestBody_ACU(messages, cfg, { sessionNamespace: 'plot' }).messages).toHaveLength(3);
    expect(buildCustomApiRequestBody_ACU(messages, cfg).messages).toHaveLength(3);

    // 另一预设默认不附加，互不影响
    const otherCfg = { url: 'https://api.example.com', model: 'm2', apiKey: 'k' };
    expect(buildCustomApiRequestBody_ACU(messages, otherCfg, { sessionNamespace: 'table-fill' }).messages).toHaveLength(3);
  });

  it('附加提示词（预设级）：每个提示词可分别附加到不同功能，同功能都勾时执行边界在前、安全审查在后', () => {
    const messages = [{ role: 'system', content: '你是助手' }, { role: 'user', content: '内容' }];
    const extraPrompts = createDefaultExtraPromptsConfig_ACU();
    extraPrompts.scopeGuard.fill = true;
    extraPrompts.safetyReview.plot = true;
    const cfg = { url: 'https://api.example.com', model: 'm', apiKey: 'k', extraPrompts };

    expect(buildCustomApiRequestBody_ACU(messages, cfg, { sessionNamespace: 'table-fill' }).messages).toEqual([
      { role: 'system', content: '你是助手' },
      { role: 'system', content: SCOPE_GUARD_PROMPT_ACU },
      { role: 'user', content: '内容' },
    ]);
    expect(buildCustomApiRequestBody_ACU(messages, cfg, { sessionNamespace: 'plot' }).messages).toEqual([
      { role: 'system', content: '你是助手' },
      { role: 'system', content: SAFETY_REVIEW_PROMPT_ACU },
      { role: 'user', content: '内容' },
    ]);

    extraPrompts.safetyReview.fill = true;
    expect(buildCustomApiRequestBody_ACU(messages, cfg, { sessionNamespace: 'table-fill' }).messages).toEqual([
      { role: 'system', content: '你是助手' },
      { role: 'system', content: SCOPE_GUARD_PROMPT_ACU },
      { role: 'system', content: SAFETY_REVIEW_PROMPT_ACU },
      { role: 'user', content: '内容' },
    ]);

    extraPrompts.scopeGuard.fill = false;
    extraPrompts.safetyReview.fill = false;
    expect(buildCustomApiRequestBody_ACU(messages, cfg, { sessionNamespace: 'table-fill' }).messages, '一个都不勾时请求逐字不变').toEqual(messages);
  });

  it('插件请求一律标为后台请求：宿主把上游错误作为 502 返回，而不是包成一条「助手回复」', () => {
    const body = buildCustomApiRequestBody_ACU(
      [{ role: 'user', content: 'test' }],
      { url: 'https://api.example.com', model: 'gpt-4', apiKey: 'sk-test', bodyParams: 'type: chat' },
    );
    expect(body.type).toBe('quiet');
  });

  it('预设密钥走反向代理密码：TT 不再改用自己「自定义」连接里存的密钥（Claude 协议 x-api-key、Gemini key 参数都取它）', () => {
    const body = buildCustomApiRequestBody_ACU(
      [{ role: 'user', content: 'test' }],
      { url: 'https://opencode.ai/zen/go/v1', model: 'qwen3.8-flash', apiKey: 'preset-key\r\n', customApiFormat: 'claude_messages' as any },
    );
    expect(body.custom_url).toBe('');
    expect(body.reverse_proxy).toBe('https://opencode.ai/zen/go/v1');
    expect(body.proxy_password).toBe('preset-key');
    // 兼容 OpenAI 系协议照旧带 Authorization（与 TT 按代理密码生成的值一致）
    expect(body.custom_include_headers).toContain('Authorization: Bearer preset-key');

    // 预设没填密钥：照旧填 custom_url，让 TT 回退到它「自定义」连接里存的密钥
    const keyless = buildCustomApiRequestBody_ACU(
      [{ role: 'user', content: 'test' }],
      { url: 'https://api.example.com/v1', model: 'm', apiKey: '' },
    );
    expect(keyless.custom_url).toBe('https://api.example.com/v1');
    expect(keyless.proxy_password).toBe('');
  });

  it('max_tokens=0 不被回退为 20000', () => {
    const body = buildCustomApiRequestBody_ACU(
      [{ role: 'user', content: 'test' }],
      { url: 'https://api.example.com', model: 'gpt-4', apiKey: 'sk-test', max_tokens: 0 },
    );
    expect(body.max_tokens).toBe(0);
  });

  it('custom_api_format 缺省回退 openai_compat，预设值白名单透传', () => {
    const defaultBody = buildCustomApiRequestBody_ACU(
      [{ role: 'user', content: 'test' }],
      { url: 'https://api.example.com', model: 'gpt-4' },
    );
    expect(defaultBody.chat_completion_source).toBe('custom');
    expect(defaultBody.custom_api_format).toBe('openai_compat');

    const claudeBody = buildCustomApiRequestBody_ACU(
      [{ role: 'user', content: 'test' }],
      { url: 'https://api.example.com', model: 'gpt-4', customApiFormat: 'claude_messages' as any },
    );
    expect(claudeBody.custom_api_format).toBe('claude_messages');

    const invalidBody = buildCustomApiRequestBody_ACU(
      [{ role: 'user', content: 'test' }],
      { url: 'https://api.example.com', model: 'gpt-4', customApiFormat: 'unknown_format' as any },
    );
    expect(invalidBody.custom_api_format).toBe('openai_compat');
  });

  it('promptPostProcessing 缺省时默认 strict（向后兼容旧版写死 strict 的行为）', () => {
    const body = buildCustomApiRequestBody_ACU(
      [{ role: 'system', content: '中部 system' }, { role: 'user', content: 'test' }],
      { url: 'https://api.example.com', model: 'gpt-4' },
    );
    expect(body.custom_prompt_post_processing).toBe('strict');
  });

  it('promptPostProcessing 显式空串（未选择）时省略该字段（后端原样透传消息）', () => {
    const body = buildCustomApiRequestBody_ACU(
      [{ role: 'system', content: '中部 system' }, { role: 'user', content: 'test' }],
      { url: 'https://api.example.com', model: 'gpt-4', promptPostProcessing: '' },
    );
    expect(body).not.toHaveProperty('custom_prompt_post_processing');
  });

  it('promptPostProcessing 合法值原样透传', () => {
    for (const value of ['merge', 'semi', 'strict', 'single', 'merge_tools', 'semi_tools', 'strict_tools']) {
      const body = buildCustomApiRequestBody_ACU(
        [{ role: 'user', content: 'test' }],
        { url: 'https://api.example.com', model: 'gpt-4', promptPostProcessing: value },
      );
      expect(body.custom_prompt_post_processing).toBe(value);
    }
  });

  it('promptPostProcessing 非法值降级 strict（不让 TT 后端 fail-fast）', () => {
    const body = buildCustomApiRequestBody_ACU(
      [{ role: 'user', content: 'test' }],
      { url: 'https://api.example.com', model: 'gpt-4', promptPostProcessing: 'fake-mode' },
    );
    expect(body.custom_prompt_post_processing).toBe('strict');
  });

  // TT 转接 Claude Messages / Gemini generateContent 时，只有请求带 use_sysprompt 才把开头连续的 system
  // 放进协议的系统提示字段；不带就降成 user 并与相邻 user 合并，提示词预设的 system 被改写。
  // 其余协议 TT 自己保留 system（OpenAI 原样、Responses / Interactions 按 system 处理），不带该键。
  it('Claude Messages 与 Gemini generateContent 转接时带 use_sysprompt，其余协议不带', () => {
    const build = (customApiFormat: string) => buildCustomApiRequestBody_ACU(
      [{ role: 'system', content: 'sys' }, { role: 'user', content: 'test' }],
      { url: 'https://api.example.com', model: 'm', customApiFormat: customApiFormat as any },
    );
    expect(build('claude_messages').use_sysprompt).toBe(true);
    expect(build('gemini_generate_content').use_sysprompt).toBe(true);
    for (const format of ['openai_compat', 'openai_responses', 'gemini_interactions']) {
      expect(build(format)).not.toHaveProperty('use_sysprompt');
    }
  });

  it('preserve_multiple_system 缺省为 true，显式 false 原样透传（移植上游 e1876435）', () => {
    const def = buildCustomApiRequestBody_ACU(
      [{ role: 'user', content: 'test' }],
      { url: 'https://api.example.com', model: 'gpt-4' },
    );
    expect(def.preserve_multiple_system).toBe(true);
    const off = buildCustomApiRequestBody_ACU(
      [{ role: 'user', content: 'test' }],
      { url: 'https://api.example.com', model: 'gpt-4', preserveMultipleSystem: false },
    );
    expect(off.preserve_multiple_system).toBe(false);
  });

  it('tools 随 toolChoice 顶层透传（填表原生工具调用可选项）', () => {
    const tools = [{ type: 'function', function: { name: 'table_sql', parameters: { type: 'object', properties: { sql: { type: 'string' } }, required: ['sql'] } } }];
    const body = buildCustomApiRequestBody_ACU(
      [{ role: 'user', content: 'test' }],
      { url: 'https://api.example.com', model: 'gpt-4' },
      { tools, toolChoice: 'auto' },
    );
    expect(body.tools).toEqual(tools);
    expect(body.tool_choice).toBe('auto');
  });

  it('tools 非法形态一律省略（fail-closed，不发送残缺工具定义）', () => {
    for (const tools of [null, {}, 'tools', [{ type: 'function' }], [{ function: { name: '' } }]]) {
      const body = buildCustomApiRequestBody_ACU(
        [{ role: 'user', content: 'test' }],
        { url: 'https://api.example.com', model: 'gpt-4' },
        { tools: tools as any },
      );
      expect(body).not.toHaveProperty('tools');
    }
  });

  it('不传 tools 时请求体无 tools 键（默认行为零变化）', () => {
    const body = buildCustomApiRequestBody_ACU(
      [{ role: 'user', content: 'test' }],
      { url: 'https://api.example.com', model: 'gpt-4' },
    );
    expect(body).not.toHaveProperty('tools');
    expect(body).not.toHaveProperty('tool_choice');
  });

  it('reasoning_effort 七档原样透传（minimal 最低、ultra 最高）', () => {
    for (const value of ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']) {
      const body = buildCustomApiRequestBody_ACU(
        [{ role: 'user', content: 'test' }],
        { url: 'https://api.example.com', model: 'gpt-4', reasoningEffort: value },
      );
      expect(body.reasoning_effort).toBe(value);
    }
  });

  it('reasoningEffort=false 传布尔 false 关闭思考', () => {
    const body = buildCustomApiRequestBody_ACU(
      [{ role: 'user', content: 'test' }],
      { url: 'https://api.example.com', model: 'gpt-4', reasoningEffort: 'false' },
    );
    expect(body.reasoning_effort).toBe(false);
  });

  it('reasoningEffort=auto 时省略 reasoning_effort 参数', () => {
    const body = buildCustomApiRequestBody_ACU(
      [{ role: 'user', content: 'test' }],
      { url: 'https://api.example.com', model: 'gpt-4', reasoningEffort: 'auto' },
    );
    expect(body).not.toHaveProperty('reasoning_effort');
  });

  it('OpenCode Go 端点自动补 x-opencode-session 头，同端点会话 id 稳定', () => {
    const cfg = { url: 'https://opencode.ai/zen/go/v1/chat/completions', model: 'mimo-v2.5', apiKey: 'sk-go' };
    const first = buildCustomApiRequestBody_ACU([{ role: 'user', content: 'test' }], cfg);
    const second = buildCustomApiRequestBody_ACU([{ role: 'user', content: 'test' }], { ...cfg });
    const pick = (b: any) => String(b.custom_include_headers).split('\n').find((l: string) => /^x-opencode-session\s*:/i.test(l));
    expect(pick(first)).toMatch(/^x-opencode-session: [0-9a-f-]{36}$/i);
    expect(pick(second)).toBe(pick(first));
  });

  it('非 Go 端点不补 x-opencode-session 头', () => {
    const body = buildCustomApiRequestBody_ACU(
      [{ role: 'user', content: 'test' }],
      { url: 'https://api.example.com', model: 'gpt-4', apiKey: 'sk-x' },
    );
    expect(String(body.custom_include_headers)).not.toMatch(/x-opencode-session/i);
  });

  it('同主机非 Go 路径不补 x-opencode-session 头', () => {
    const body = buildCustomApiRequestBody_ACU(
      [{ role: 'user', content: 'test' }],
      { url: 'https://opencode.ai/zen/v1/chat/completions', model: 'm', apiKey: 'sk-x' },
    );
    expect(String(body.custom_include_headers)).not.toMatch(/x-opencode-session/i);
  });

  it('Go 新地址 /inference/go/（Gemini 4 Argon 只在这条路径上）同样补会话头', () => {
    const body = buildCustomApiRequestBody_ACU(
      [{ role: 'user', content: 'test' }],
      { url: 'https://opencode.ai/inference/go/v1', model: 'gemini-4-argon-contributor', apiKey: 'sk-go', customApiFormat: 'gemini_generate_content' as any },
    );
    expect(String(body.custom_include_headers)).toMatch(/^x-opencode-session: [0-9a-f-]{36}$/im);
    expect(body.custom_api_format).toBe('gemini_generate_content');
    const notGo = buildCustomApiRequestBody_ACU(
      [{ role: 'user', content: 'test' }],
      { url: 'https://opencode.ai/inference/v1', model: 'm', apiKey: 'sk-x' },
    );
    expect(String(notGo.custom_include_headers)).not.toMatch(/x-opencode-session/i);
  });

  it('Gemini 3.6+ / 4.x（含中转前缀别名）走 Gemini 协议时，结尾的 assistant 预填改为 user，其余消息不动', () => {
    const msgs = [
      { role: 'system', content: 's' },
      { role: 'user', content: 'u1' },
      { role: 'assistant', content: 'a1' },
      { role: 'user', content: 'u2' },
      { role: 'assistant', content: '<thinking>' },
    ];
    const roles = (model: string, format = 'gemini_generate_content') => buildCustomApiRequestBody_ACU(
      msgs, { url: 'https://opencode.ai/inference/go/v1', model, apiKey: 'k', customApiFormat: format as any },
    ).messages.map((m: any) => m.role);
    expect(roles('gemini-4-argon-contributor')).toEqual(['system', 'user', 'assistant', 'user', 'user']);
    expect(roles('relay/gemini-3.6-flash')).toEqual(['system', 'user', 'assistant', 'user', 'user']);
    expect(roles('gemini-3.5-flash-lite')).toEqual(['system', 'user', 'assistant', 'user', 'user']);
    // 仍支持预填的旧模型、非 Gemini 协议：原样保留
    expect(roles('gemini-3.5-flash')).toEqual(['system', 'user', 'assistant', 'user', 'assistant']);
    expect(roles('gemini-2.5-pro')).toEqual(['system', 'user', 'assistant', 'user', 'assistant']);
    expect(roles('gemini-4-argon-contributor', 'openai_compat')).toEqual(['system', 'user', 'assistant', 'user', 'assistant']);
    const body = buildCustomApiRequestBody_ACU(msgs, { url: 'https://x.test/v1', model: 'gemini-4-argon', apiKey: 'k', customApiFormat: 'gemini_generate_content' as any });
    expect(body.messages[4]).toEqual({ role: 'user', content: '<thinking>' });
  });

  it('Gemini 4 Argon 走 Gemini 协议时思考强度收敛到它支持的 low/medium/high；ultra 在 Gemini 协议下按 max 发', () => {
    const effort = (reasoningEffort: string, model = 'gemini-4-argon-contributor', format = 'gemini_generate_content') => buildCustomApiRequestBody_ACU(
      [{ role: 'user', content: 't' }],
      { url: 'https://x.test/v1', model, apiKey: 'k', customApiFormat: format as any, reasoningEffort },
    ).reasoning_effort;
    expect(effort('minimal')).toBe('low');
    expect(effort('low')).toBe('low');
    expect(effort('medium')).toBe('medium');
    expect(effort('high')).toBe('high');
    expect(effort('xhigh')).toBe('high');
    expect(effort('max')).toBe('high');
    expect(effort('ultra')).toBe('high');
    expect(effort('ultra', 'gemini-2.5-pro')).toBe('max');
    expect(effort('minimal', 'gemini-2.5-pro')).toBe('minimal');
    expect(effort('ultra', 'gemini-4-argon-contributor', 'openai_compat')).toBe('ultra');
    expect(effort('minimal', 'gemini-4-argon-contributor', 'openai_compat')).toBe('minimal');
  });

  describe('Claude 协议 / 关闭思考按上游认的字段发', () => {
    const GO = 'https://opencode.ai/inference/go/v1';
    const build = (reasoningEffort: string, model: string, format: string, url = GO, bodyParams = '') => buildCustomApiRequestBody_ACU(
      [{ role: 'user', content: 't' }],
      { url, model, apiKey: 'k', customApiFormat: format as any, reasoningEffort, bodyParams },
    );
    const includeBody = (body: any) => (body.custom_include_body ? parse(body.custom_include_body) : {});

    it('Claude 协议的 effort 只认 low~max：minimal 按 low、ultra 按 max 发，其余原样', () => {
      const effort = (value: string, url = GO) => build(value, 'minimax-m3', 'claude_messages', url).reasoning_effort;
      expect(effort('minimal')).toBe('low');
      expect(effort('ultra')).toBe('max');
      for (const value of ['low', 'medium', 'high', 'xhigh', 'max']) expect(effort(value)).toBe(value);
      expect(effort('ultra', 'https://api.anthropic.com/v1')).toBe('max');
    });

    it('Go 上 Claude 协议的非 Claude 模型（MiniMax M3 等不带 thinking 就不思考）补 thinking: adaptive', () => {
      expect(includeBody(build('high', 'minimax-m3', 'claude_messages')).thinking).toEqual({ type: 'adaptive' });
      expect(includeBody(build('minimal', 'qwen3.8-max', 'claude_messages')).thinking).toEqual({ type: 'adaptive' });
      // Claude 模型自己按 effort 思考；非 Go 端点、非 Claude 协议都不补
      expect(includeBody(build('high', 'claude-haiku-5-5', 'claude_messages'))).not.toHaveProperty('thinking');
      expect(includeBody(build('high', 'minimax-m3', 'claude_messages', 'https://api.minimaxi.com/anthropic'))).not.toHaveProperty('thinking');
      expect(includeBody(build('high', 'glm-5.3', 'openai_compat'))).not.toHaveProperty('thinking');
      // Auto 不传思考参数
      expect(includeBody(build('auto', 'minimax-m3', 'claude_messages'))).not.toHaveProperty('thinking');
    });

    it('用户在自定义请求体里写了 thinking 时以用户为准', () => {
      const body = build('high', 'minimax-m3', 'claude_messages', GO, 'thinking:\n  type: enabled\n  budget_tokens: 2048');
      expect(includeBody(body).thinking).toEqual({ type: 'enabled', budget_tokens: 2048 });
    });

    it('关闭思考：Claude 协议改发 thinking: disabled 且不带 effort；Responses 与 Go 的兼容接口发 none', () => {
      const claude = build('false', 'minimax-m3', 'claude_messages', 'https://api.anthropic.com/v1');
      expect(claude).not.toHaveProperty('reasoning_effort');
      expect(includeBody(claude).thinking).toEqual({ type: 'disabled' });
      expect(build('false', 'gpt-6-luna', 'openai_responses', 'https://api.openai.com/v1').reasoning_effort).toBe('none');
      expect(build('false', 'kimi-k3', 'openai_compat').reasoning_effort).toBe('none');
      // 其他 OpenAI 兼容端点保持布尔 false
      expect(build('false', 'gpt-4', 'openai_compat', 'https://api.example.com').reasoning_effort).toBe(false);
    });
  });

  it('用户已显式写 x-opencode-session 时不覆盖', () => {
    const body = buildCustomApiRequestBody_ACU(
      [{ role: 'user', content: 'test' }],
      { url: 'https://opencode.ai/zen/go/v1/chat/completions', model: 'm', requestHeaders: 'x-opencode-session: my-own-id' },
    );
    const hits = String(body.custom_include_headers).split('\n').filter((l: string) => /^x-opencode-session\s*:/i.test(l));
    expect(hits).toEqual(['x-opencode-session: my-own-id']);
  });

  it('命名空间隔离会话：不同功能不同 id，同功能稳定', () => {
    const cfg = { url: 'https://opencode.ai/zen/go/v1/chat/completions', model: 'm', apiKey: 'sk-go' };
    const pick = (b: any) => String(b.custom_include_headers).split('\n').find((l: string) => /^x-opencode-session\s*:/i.test(l));
    const plot = buildCustomApiRequestBody_ACU([{ role: 'user', content: 't' }], cfg, { sessionNamespace: 'plot-ns-test' });
    const plotAgain = buildCustomApiRequestBody_ACU([{ role: 'user', content: 't' }], cfg, { sessionNamespace: 'plot-ns-test' });
    const fill = buildCustomApiRequestBody_ACU([{ role: 'user', content: 't' }], cfg, { sessionNamespace: 'fill-ns-test' });
    const shared = buildCustomApiRequestBody_ACU([{ role: 'user', content: 't' }], cfg);
    expect(pick(plot)).toMatch(/^x-opencode-session: [0-9a-f-]{36}$/i);
    expect(pick(plotAgain)).toBe(pick(plot));
    expect(pick(fill)).not.toBe(pick(plot));
    expect(pick(shared)).not.toBe(pick(plot));
    expect(pick(shared)).not.toBe(pick(fill));
  });

  it('normalizeOpencodeSessionNamespace_ACU 大小写归一、非法置空', () => {
    expect(normalizeOpencodeSessionNamespace_ACU('Plot')).toBe('plot');
    expect(normalizeOpencodeSessionNamespace_ACU('  agent-decision_2 ')).toBe('agent-decision_2');
    expect(normalizeOpencodeSessionNamespace_ACU('a b')).toBe('');
    expect(normalizeOpencodeSessionNamespace_ACU('')).toBe('');
    expect(normalizeOpencodeSessionNamespace_ACU(undefined)).toBe('');
  });

  it('withOpencodeSessionHeader_ACU 命名空间直通：同值稳定、异值隔离', () => {
    const url = 'https://opencode.ai/zen/go/v1/chat/completions';
    const pick = (h: string) => h.split('\n').find((l) => /^x-opencode-session\s*:/i.test(l));
    const a = pick(withOpencodeSessionHeader_ACU('', url, 'direct-ns-a'));
    const a2 = pick(withOpencodeSessionHeader_ACU('', url, 'direct-ns-a'));
    const b = pick(withOpencodeSessionHeader_ACU('', url, 'direct-ns-b'));
    expect(a).toMatch(/^x-opencode-session: [0-9a-f-]{36}$/i);
    expect(a2).toBe(a);
    expect(b).not.toBe(a);
  });

  it('同端点同功能换模型隔离会话（中途换预设不串缓存）', () => {
    const url = 'https://opencode.ai/zen/go/v1/chat/completions';
    const pick = (h: string) => h.split('\n').find((l) => /^x-opencode-session\s*:/i.test(l));
    const m1 = pick(withOpencodeSessionHeader_ACU('', url, 'model-ns', 'mimo-v2.5-pro'));
    const m1Again = pick(withOpencodeSessionHeader_ACU('', url, 'model-ns', 'mimo-v2.5-pro'));
    const m2 = pick(withOpencodeSessionHeader_ACU('', url, 'model-ns', 'mimo-v2.5-flash'));
    expect(m1Again).toBe(m1);
    expect(m2).not.toBe(m1);
  });

  it('normalizeOpencodeSessionModel_ACU 去前缀归一、超长置空', () => {
    expect(normalizeOpencodeSessionModel_ACU('models/mimo-v2.5-Pro')).toBe('mimo-v2.5-pro');
    expect(normalizeOpencodeSessionModel_ACU('  Mimo-V2.5-Pro  ')).toBe('mimo-v2.5-pro');
    expect(normalizeOpencodeSessionModel_ACU('x'.repeat(129))).toBe('');
    expect(normalizeOpencodeSessionModel_ACU(undefined)).toBe('');
  });

  it('build 经模型区分会话：同预设同模型稳定，换模型隔离', () => {
    const base = { url: 'https://opencode.ai/zen/go/v1/chat/completions', apiKey: 'sk-go' };
    const pick = (b: any) => String(b.custom_include_headers).split('\n').find((l: string) => /^x-opencode-session\s*:/i.test(l));
    const a = buildCustomApiRequestBody_ACU([{ role: 'user', content: 't' }], { ...base, model: 'mimo-v2.5-pro' }, { sessionNamespace: 'model-build-ns' });
    const a2 = buildCustomApiRequestBody_ACU([{ role: 'user', content: 't' }], { ...base, model: 'models/mimo-v2.5-pro' }, { sessionNamespace: 'model-build-ns' });
    const b = buildCustomApiRequestBody_ACU([{ role: 'user', content: 't' }], { ...base, model: 'mimo-v2.5-flash' }, { sessionNamespace: 'model-build-ns' });
    expect(pick(a2)).toBe(pick(a));
    expect(pick(b)).not.toBe(pick(a));
  });

  it('temperature=0 不被回退为 1.0', () => {
    const body = buildCustomApiRequestBody_ACU(
      [{ role: 'user', content: 'test' }],
      { url: 'https://api.example.com', model: 'gpt-4', temperature: 0 },
    );
    expect(body.temperature).toBe(0);
  });

  it('bodyParams 作为 SillyTavern custom_include_body 透传给最终 provider', () => {
    const body = buildCustomApiRequestBody_ACU(
      [{ role: 'user', content: 'test' }],
      { url: 'https://api.example.com', model: 'gpt-4', temperature: 1.0, top_p: 0.95, max_tokens: 20000, bodyParams: 'temperature:0.3\ntop_p:0.5\nmax_tokens:100' },
    );
    expect(body.temperature).toBe(1.0);
    expect(body.top_p).toBe(0.95);
    expect(body.max_tokens).toBe(20000);
    expect(body.custom_include_body).toBe('temperature:0.3\ntop_p:0.5\nmax_tokens:100');
  });

  it('bodyParams 保留 YAML 对象值给 SillyTavern 解析', () => {
    const body = buildCustomApiRequestBody_ACU(
      [{ role: 'user', content: 'test' }],
      { url: 'https://api.example.com', model: 'gpt-4', bodyParams: 'response_format:\n  type: json_object\nmetadata:\n  source: acu' },
    );
    expect(body.custom_include_body).toBe('response_format:\n  type: json_object\nmetadata:\n  source: acu');
    expect(body).not.toHaveProperty('response_format');
    expect(body).not.toHaveProperty('metadata');
  });

  it('bodyParams 保留数组和布尔 YAML 给 SillyTavern 解析', () => {
    const body = buildCustomApiRequestBody_ACU(
      [{ role: 'user', content: 'test' }],
      { url: 'https://api.example.com', model: 'gpt-4', bodyParams: 'stop:\n  - </json>\nparallel_tool_calls: false' },
    );
    expect(body.custom_include_body).toBe('stop:\n  - </json>\nparallel_tool_calls: false');
    expect(body).not.toHaveProperty('parallel_tool_calls');
  });

  it('overrides.responseFormat 作为结构化对象注入 custom_include_body', () => {
    const responseFormat = {
      type: 'json_schema',
      json_schema: { name: 'table_edit_ops_response', strict: true, schema: { type: 'object' } },
    };
    const body = buildCustomApiRequestBody_ACU(
      [{ role: 'user', content: 'test' }],
      { url: 'https://api.example.com', model: 'gpt-4' },
      { responseFormat },
    );
    expect(parse(body.custom_include_body)).toEqual({ response_format: responseFormat });
    // response_format 只走 custom_include_body 合并，不直接挂在请求体顶层。
    expect(body).not.toHaveProperty('response_format');
  });

  it('overrides.responseFormat 与 YAML mapping 共存时按对象语义合并', () => {
    const responseFormat = { type: 'json_schema', json_schema: { name: 'x', strict: true, schema: {} } };
    const body = buildCustomApiRequestBody_ACU(
      [{ role: 'user', content: 'test' }],
      { url: 'https://api.example.com', model: 'gpt-4', bodyParams: 'temperature: 0.3' },
      { responseFormat },
    );
    expect(parse(body.custom_include_body)).toEqual({ temperature: 0.3, response_format: responseFormat });
  });

  it('bodyParams 为 JSON 对象时仍注入插件字段，并保留用户 stream_options 子字段', () => {
    mockSettings.streamingEnabled = true;
    const body = buildCustomApiRequestBody_ACU(
      [{ role: 'user', content: 'test' }],
      { url: 'https://api.example.com', model: 'gpt-4', bodyParams: '{"stop":["</json>"],"stream_options":{"trace":true}}' },
      { promptCacheKey: 'cache-key', includeStreamUsage: true },
    );
    expect(parse(body.custom_include_body)).toEqual({
      stop: ['</json>'],
      stream_options: { trace: true, include_usage: true },
      prompt_cache_key: 'cache-key',
    });
  });

  it('YAML sequence 按 SillyTavern 顺序浅合并对象项，忽略非对象项', () => {
    const body = buildCustomApiRequestBody_ACU(
      [{ role: 'user', content: 'test' }],
      { url: 'https://api.example.com', model: 'gpt-4', bodyParams: '- {temperature: 0.2, metadata: {source: first}}\n- ignored\n- {temperature: 0.4, top_p: 0.6}' },
      { promptCacheKey: 'cache-key' },
    );
    expect(parse(body.custom_include_body)).toEqual({
      temperature: 0.4,
      metadata: { source: 'first' },
      top_p: 0.6,
      prompt_cache_key: 'cache-key',
    });
  });

  it('非法 YAML 或标量根节点保留用户原文并跳过插件字段', () => {
    const invalid = 'metadata: [';
    const invalidBody = buildCustomApiRequestBody_ACU(
      [{ role: 'user', content: 'test' }],
      { url: 'https://api.example.com', model: 'gpt-4', bodyParams: invalid },
      { promptCacheKey: 'cache-key' },
    );
    const scalar = 'plain scalar';
    const scalarBody = buildCustomApiRequestBody_ACU(
      [{ role: 'user', content: 'test' }],
      { url: 'https://api.example.com', model: 'gpt-4', bodyParams: scalar },
      { promptCacheKey: 'cache-key' },
    );
    expect(invalidBody.custom_include_body).toBe(invalid);
    expect(scalarBody.custom_include_body).toBe(scalar);
  });

  it('excludeBodyParams 与预设显式配置冲突时按排除优先（不再自动剔除，A2 连带项）', async () => {
    const body = buildCustomApiRequestBody_ACU(
      [{ role: 'user', content: 'test' }],
      { url: 'https://api.example.com', model: 'gpt-4', temperature: 1.0, excludeBodyParams: 'temperature,top_p' },
    );
    expect(body.temperature).toBe(1.0);
    expect(body.top_p).toBe(0.95);
    // 用户显式排除清单原样透传（temperature 冲突仅 warn，不删键）；排除由后端在发往上游前执行。
    expect(body.custom_exclude_body).toBe('- temperature\n- top_p');
    expect(body).toHaveProperty('max_tokens');
  });

  it('bodyParams 与 excludeBodyParams 同名时两者均原样透传，由后端定序', async () => {
    const body = buildCustomApiRequestBody_ACU(
      [{ role: 'user', content: 'test' }],
      { url: 'https://api.example.com', model: 'gpt-4', temperature: 1.0, bodyParams: 'temperature:0.3', excludeBodyParams: 'temperature' },
    );
    expect(body.temperature).toBe(1.0);
    expect(body.custom_include_body).toBe('temperature:0.3');
    // 旧行为会因冲突把排除键删成空串；新行为尊重用户排除意图。
    expect(body.custom_exclude_body).toBe('- temperature');
  });



  it('overrides.maxTokens 优先于 effectiveApiConfig', () => {
    const body = buildCustomApiRequestBody_ACU(
      [{ role: 'user', content: 'test' }],
      { url: 'https://api.example.com', model: 'gpt-4', max_tokens: 9999 },
      { maxTokens: 100 },
    );
    expect(body.max_tokens).toBe(100);
  });

  it('messages 的 role 已为小写时不改变内容，也不改动调用方数组', () => {
    const original = [{ role: 'user', content: '你好' }];
    const body = buildCustomApiRequestBody_ACU(original, { url: 'https://api.example.com', model: 'gpt-4' });
    expect(body.messages).toEqual([{ role: 'user', content: '你好' }]);
    expect(original).toEqual([{ role: 'user', content: '你好' }]);
    expect(body.messages).not.toBe(original);
    expect(body.messages[0]).not.toBe(original[0]);
  });

  it('缺失或非字符串 role、数组/原始值等异常消息原样保留，不静默改造成 undefined', () => {
    const input = [
      { content: '缺 role' },
      { role: null, content: 'role 为 null' },
      { role: 123, content: 'role 为数字' },
      ['x'],
      'raw string',
      null,
    ] as any[];
    const body = buildCustomApiRequestBody_ACU(input, { url: 'https://api.example.com', model: 'gpt-4' });
    // 边界契约：仅字符串 role 归一化；缺失/非字符串/数组/原始值原样保留，交由后端校验
    expect(body.messages).toEqual([
      { content: '缺 role' },
      { role: null, content: 'role 为 null' },
      { role: 123, content: 'role 为数字' },
      ['x'],
      'raw string',
      null,
    ]);
  });

  it('非预填充支持开启时 assistant 消息改写为 user 并加「助手：」前缀', () => {
    mockSettings.nonPrefillSupport = true;
    const input = [
      { role: 'system', content: '你是改表助手。' },
      { role: 'assistant', content: '收到。' },
      { role: 'user', content: '请改表。' },
    ];
    const body = buildCustomApiRequestBody_ACU(input, { url: 'https://api.example.com', model: 'gpt-4' });
    expect(body.messages).toEqual([
      { role: 'system', content: '你是改表助手。' },
      { role: 'user', content: '助手：\n收到。' },
      { role: 'user', content: '请改表。' },
    ]);
    // 不原地修改调用方
    expect(input[1]).toEqual({ role: 'assistant', content: '收到。' });
    delete mockSettings.nonPrefillSupport;
  });

  it('非预填充支持关闭时 assistant 消息保持原样', () => {
    delete mockSettings.nonPrefillSupport;
    delete mockSettings.nonPrefillGlobal;
    const input = [
      { role: 'assistant', content: '收到。' },
    ];
    const body = buildCustomApiRequestBody_ACU(input, { url: 'https://api.example.com', model: 'gpt-4' });
    expect(body.messages).toEqual([{ role: 'assistant', content: '收到。' }]);
  });

  it('overrides 传入 nonPrefillSupport 时优先于全局设置（预设级）', () => {
    mockSettings.nonPrefillSupport = false;
    const input = [{ role: 'assistant', content: '收到。' }];
    // 全局关闭但预设开启 → 应用转换
    const onBody = buildCustomApiRequestBody_ACU(input, { url: 'https://api.example.com', model: 'gpt-4' }, { nonPrefillSupport: true });
    expect(onBody.messages).toEqual([{ role: 'user', content: '助手：\n收到。' }]);
    // 全局开启但预设关闭 → 不转换
    mockSettings.nonPrefillSupport = true;
    const offBody = buildCustomApiRequestBody_ACU(input, { url: 'https://api.example.com', model: 'gpt-4' }, { nonPrefillSupport: false });
    expect(offBody.messages).toEqual([{ role: 'assistant', content: '收到。' }]);
    delete mockSettings.nonPrefillSupport;
  });

  it('非预填充兼容开启时保留原生工具调用和配对回执', () => {
    const call = { id: 'call_fill', type: 'function', function: { name: 'table_sql', arguments: '{"sql":"UPDATE t SET a = 1;"}' } };
    const input = [
      { role: 'assistant', content: '普通预填' },
      { role: 'assistant', content: '', tool_calls: [call], reasoning_content: '工具调用上下文' },
      { role: 'tool', tool_call_id: 'call_fill', content: '{"status":"accepted"}' },
    ];

    const body = buildCustomApiRequestBody_ACU(input, { url: 'https://api.example.com', model: 'gpt-4' }, { nonPrefillSupport: true });

    expect(body.messages[0].role).toBe('user');
    expect(body.messages.slice(1)).toEqual(input.slice(1));
  });
});

// ═══ callAIWithPreset_ACU 自定义模式最终发送 body 层面：role 小写化回归 ═══
describe('callAIWithPreset_ACU 自定义模式 role 归一化', () => {
  it('改表助手大写的 SYSTEM/USER 消息在最终 fetch body 中归一为小写', async () => {
    mockFetch.mockResolvedValue({ ok: true });
    mockHandleApiResponse.mockResolvedValue('AI 回复');
    const messages = [
      { role: 'SYSTEM', content: '你是 visualizer 内的模板改表助手。' },
      { role: 'USER', content: '以下是全局表格结构：$3' },
    ];
    const result = await callAIWithPreset_ACU(messages, '');
    expect(result).toBe('AI 回复');
    expect(mockFetch).toHaveBeenCalledTimes(1);
    const fetchBody = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(fetchBody.messages).toEqual([
      { role: 'system', content: '你是 visualizer 内的模板改表助手。' },
      { role: 'user', content: '以下是全局表格结构：$3' },
    ]);
    // 调用方原始数组未被原地修改
    expect(messages).toEqual([
      { role: 'SYSTEM', content: '你是 visualizer 内的模板改表助手。' },
      { role: 'USER', content: '以下是全局表格结构：$3' },
    ]);
  });
});

// ═══ callApiWithPlotPreset_ACU 温度透传 ═══
describe('callApiWithPlotPreset_ACU 温度透传', () => {

  it('显式空名跟随当前配置、不被全局固定预设覆盖；undefined 才继承；名称去空格（移植上游 ece65f80）', async () => {
    mockSettings.plotApiPreset = '预设C';
    mockSettings.apiConfig = { url: 'https://api.example.com', model: 'gpt-4', apiKey: 'sk-test', temperature: 0.5 };
    mockSettings.apiPresets = [
      { name: '预设C', apiMode: 'custom', apiConfig: { url: 'https://api.example.com', model: 'gpt-4', temperature: 0.2 }, tavernProfile: '' },
    ];
    mockFetch.mockResolvedValue({ ok: true });
    mockHandleApiResponse.mockResolvedValue('AI 回复');
    await callApiWithPlotPreset_ACU([{ role: 'user', content: '你好' }], '');
    expect(JSON.parse(mockFetch.mock.calls[0][1].body).temperature).toBe(0.5);
    await callApiWithPlotPreset_ACU([{ role: 'user', content: '你好' }], undefined as any);
    expect(JSON.parse(mockFetch.mock.calls[1][1].body).temperature).toBe(0.2);
    await callApiWithPlotPreset_ACU([{ role: 'user', content: '你好' }], '  预设C  ');
    expect(JSON.parse(mockFetch.mock.calls[2][1].body).temperature).toBe(0.2);
  });
});

// ═══ callAIWithPreset_ACU 参数透传 ═══
describe('callAIWithPreset_ACU 参数透传', () => {

  it('custom 分支 fetch body max_tokens=0 不被回退', async () => {
    mockSettings.apiConfig = { url: 'https://api.example.com', model: 'gpt-4', apiKey: 'sk-test', max_tokens: 0 };
    mockFetch.mockResolvedValue({ ok: true });
    mockHandleApiResponse.mockResolvedValue('AI 回复');
    await callAIWithPreset_ACU([{ role: 'user', content: '你好' }]);
    const fetchBody = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(fetchBody.max_tokens).toBe(0);
  });
});

// ═══ callAIWithResolvedPreset_ACU 传输超时（V3-c：租约不能被挂死的 transport 无限占用）═══
describe('callAIWithResolvedPreset_ACU 传输超时', () => {
  const resolved = {
    apiMode: 'custom',
    apiConfig: { url: 'https://api.example.com', model: 'gpt-4', max_tokens: 4096 },
    tavernProfile: 'default',
  };

  it('外部 signal 在场时将取消并入超时控制器（fetch 收到的是合并后的 signal）', async () => {
    const controller = new AbortController();
    mockFetch.mockResolvedValue({ ok: true });
    mockHandleApiResponse.mockResolvedValue('正文');
    const result = await callAIWithResolvedPreset_ACU([{ role: 'user', content: '你好' }], resolved, controller.signal);
    expect(result).toBe('正文');
    const passed = mockFetch.mock.calls[0][1].signal;
    expect(passed).toBeTruthy();
    expect(passed).not.toBe(controller.signal);
    expect(passed.aborted).toBe(false);
  });

  it('外部 abort 立即中断挂起的 fetch 并按取消上报', async () => {
    const controller = new AbortController();
    mockFetch.mockImplementation((_url: string, init: any) => new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => {
        const err = new Error('aborted');
        err.name = 'AbortError';
        reject(err);
      });
    }));
    const pending = callAIWithResolvedPreset_ACU([{ role: 'user', content: '你好' }], resolved, controller.signal);
    await Promise.resolve();
    controller.abort();
    await expect(pending).rejects.toThrow('请求已取消');
  });

  it('transport 挂死时按 120s 超时兜底中断，错误文案区分超时', async () => {
    vi.useFakeTimers();
    try {
      // 流式请求的 fetch 阶段限时等待响应头；非流式请求按输出上限计时。
      mockSettings.streamingEnabled = true;
      mockFetch.mockImplementation((_url: string, init: any) => new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => {
          const err = new Error('aborted');
          err.name = 'AbortError';
          reject(err);
        });
      }));
      const pending = callAIWithResolvedPreset_ACU([{ role: 'user', content: '你好' }], resolved);
      const guarded = pending.catch((error: Error) => error);
      await vi.advanceTimersByTimeAsync(120_000);
      const failure = await guarded;
      expect(failure).toBeInstanceOf(Error);
      expect((failure as Error).message).toContain('内部 AI 请求超时');
      expect((failure as Error).message).toContain('120');
    } finally {
      vi.useRealTimers();
    }
  });

  it('非流式响应体读取期间外部 abort 仍上报用户取消且不重试', async () => {
    const controller = new AbortController();
    mockFetch.mockResolvedValue({ ok: true });
    let rejectBody!: (error: unknown) => void;
    mockHandleApiResponse.mockImplementation(() => new Promise((_resolve, reject) => { rejectBody = reject; }));

    const pending = callAIWithResolvedPreset_ACU([{ role: 'user', content: '你好' }], resolved, controller.signal);
    await vi.waitFor(() => expect(mockHandleApiResponse).toHaveBeenCalled());
    controller.abort();
    const abortError = new DOMException('body read aborted', 'AbortError');
    rejectBody(abortError);

    const failure = await pending.catch((error: Error) => error);
    expect(failure.name).toBe('AbortError');
    expect(failure.message).toBe('请求已取消');
    expect(isRetryableAiRequestError_ACU(failure)).toBe(false);
  });

  it('流式响应体读取期间内部超时映射为 TimeoutError', async () => {
    vi.useFakeTimers();
    try {
      mockSettings.streamingEnabled = true;
      mockFetch.mockResolvedValue({ ok: true });
      let rejectBody!: (error: unknown) => void;
      mockHandleApiResponse.mockImplementation(() => new Promise((_resolve, reject) => { rejectBody = reject; }));

      const pending = callAIWithResolvedPreset_ACU([{ role: 'user', content: '你好' }], resolved);
      await vi.waitFor(() => expect(mockHandleApiResponse).toHaveBeenCalled());
      await vi.advanceTimersByTimeAsync(120_000);
      const abortError = new DOMException('stream body read aborted', 'AbortError');
      rejectBody(abortError);

      const failure = await pending.catch((error: Error) => error);
      expect(failure.name).toBe('TimeoutError');
      expect(failure.message).toContain('内部 AI 请求超时');
      expect(isRetryableAiRequestError_ACU(failure)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('R8-02：流式持续出字时 120s 是空闲超时而非墙钟上限，长生成不被掐断', async () => {
    vi.useFakeTimers();
    try {
      mockSettings.streamingEnabled = true;
      mockFetch.mockResolvedValue({ ok: true });
      let resolveBody!: (value: string) => void;
      let onProgress: (() => void) | undefined;
      mockHandleApiResponse.mockImplementation((_res: unknown, _stream: unknown, _usage: unknown, opts?: { onProgress?: () => void }) => {
        onProgress = opts?.onProgress;
        return new Promise((resolve) => { resolveBody = resolve; });
      });

      const pending = callAIWithResolvedPreset_ACU([{ role: 'user', content: '你好' }], resolved);
      await vi.waitFor(() => expect(mockHandleApiResponse).toHaveBeenCalled());
      expect(typeof onProgress).toBe('function');
      for (let elapsed = 0; elapsed < 300_000; elapsed += 30_000) {
        await vi.advanceTimersByTimeAsync(30_000);
        onProgress?.();
      }
      resolveBody('很长的正文');
      await expect(pending).resolves.toBe('很长的正文');
    } finally {
      vi.useRealTimers();
    }
  });

  it('R8-02：非流式请求的超时按输出上限放宽，8192 token 的慢生成 130s 返回不被掐断', async () => {
    vi.useFakeTimers();
    try {
      mockSettings.streamingEnabled = false;
      let resolveFetch!: (value: unknown) => void;
      const abortableFetch = (_url: string, init: any) => new Promise((resolve, reject) => {
        resolveFetch = resolve;
        init.signal.addEventListener('abort', () => {
          const err = new Error('aborted');
          err.name = 'AbortError';
          reject(err);
        });
      });
      mockFetch.mockImplementation(abortableFetch);
      mockHandleApiResponse.mockResolvedValue('慢正文');
      const slow = { ...resolved, apiConfig: { ...resolved.apiConfig, max_tokens: 8192 } };

      const pending = callAIWithResolvedPreset_ACU([{ role: 'user', content: '你好' }], slow);
      await vi.waitFor(() => expect(mockFetch).toHaveBeenCalled());
      await vi.advanceTimersByTimeAsync(130_000);
      resolveFetch({ ok: true });
      await expect(pending).resolves.toBe('慢正文');

      // 响应头先到、正文慢读（130s）的非流式请求不得被误缩回 120s 超时。
      let resolveSlowBody!: (value: string) => void;
      mockFetch.mockImplementationOnce(abortableFetch);
      mockHandleApiResponse.mockImplementationOnce((_resp: any, _stream: boolean) => new Promise((resolve, reject) => {
        resolveSlowBody = resolve;
        const lastCall = mockFetch.mock.calls[mockFetch.mock.calls.length - 1];
        lastCall?.[1]?.signal?.addEventListener('abort', () => {
          const err = new Error('aborted');
          err.name = 'AbortError';
          reject(err);
        });
      }));
      const slowBodyPending = callAIWithResolvedPreset_ACU([{ role: 'user', content: '你好' }], slow);
      await vi.waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(2));
      resolveFetch({ ok: true });
      await vi.advanceTimersByTimeAsync(130_000);
      resolveSlowBody('慢响应体正文');
      await expect(slowBodyPending).resolves.toBe('慢响应体正文');

      // 真挂死仍有上限：远超输出上限所需时长后按超时中断。
      const hung = callAIWithResolvedPreset_ACU([{ role: 'user', content: '你好' }], slow).catch((error: Error) => error);
      await vi.advanceTimersByTimeAsync(600_000);
      const failure = await hung;
      expect((failure as Error).name).toBe('TimeoutError');
    } finally {
      vi.useRealTimers();
    }
  });
});

// ═══ callAIWithResolvedPreset_ACU 基础路径（V4-a：限流/配置校验/错误路径此前零覆盖）═══
describe('callAIWithResolvedPreset_ACU 基础路径', () => {
  const resolved = {
    apiMode: 'custom',
    apiConfig: { url: 'https://api.example.com', model: 'gpt-4', max_tokens: 4096 },
    tavernProfile: 'default',
  };

  it('空消息数组直接拒绝，不触达限流与 fetch', async () => {
    await expect(callAIWithResolvedPreset_ACU([], resolved)).rejects.toThrow('内部 AI 消息必须是非空数组');
    expect(mockRateLimitSlot).not.toHaveBeenCalled();
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('URL 或模型未配置时按自定义路径拒绝', async () => {
    const broken = { ...resolved, apiConfig: { model: 'gpt-4' } };
    await expect(callAIWithResolvedPreset_ACU([{ role: 'user', content: '你好' }], broken)).rejects.toThrow('自定义 API 的 URL 或模型未配置');
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('publicServiceMode 预设先过限流闸再发请求（以预设名计数）', async () => {
    mockFetch.mockResolvedValue({ ok: true });
    mockHandleApiResponse.mockResolvedValue('正文');
    const publicService = { ...resolved, presetName: '公益站A', publicServiceMode: true };
    const result = await callAIWithResolvedPreset_ACU([{ role: 'user', content: '你好' }], publicService);
    expect(result).toBe('正文');
    expect(mockRateLimitSlot).toHaveBeenCalledWith('公益站A', expect.anything());
    // 无 publicServiceMode 的调用不占限流闸
    expect(mockRateLimitSlot).toHaveBeenCalledTimes(1);
  });

  it('非 2xx 响应抛出带状态码的受控错误', async () => {
    mockFetch.mockResolvedValue({ ok: false, status: 500, text: async () => 'backend down' });
    await expect(callAIWithResolvedPreset_ACU([{ role: 'user', content: '你好' }], resolved)).rejects.toThrow('API 请求失败: 500 backend down');
  });

  it('R8-08：非 2xx 错误携带 status，401 判为不可重试、503 可重试', async () => {
    mockFetch.mockResolvedValue({ ok: false, status: 401, text: async () => 'bad key' });
    const unauthorized: any = await callAIWithResolvedPreset_ACU([{ role: 'user', content: '你好' }], resolved).catch(error => error);
    expect(unauthorized.status).toBe(401);
    expect(isRetryableAiRequestError_ACU(unauthorized)).toBe(false);
    mockFetch.mockResolvedValue({ ok: false, status: 503, text: async () => 'busy' });
    const busy: any = await callAIWithResolvedPreset_ACU([{ role: 'user', content: '你好' }], resolved).catch(error => error);
    expect(busy.status).toBe(503);
    expect(isRetryableAiRequestError_ACU(busy)).toBe(true);
  });

  it('响应解析出空白内容时返回 null 而非空串', async () => {
    mockFetch.mockResolvedValue({ ok: true });
    mockHandleApiResponse.mockResolvedValue('   ');
    const result = await callAIWithResolvedPreset_ACU([{ role: 'user', content: '你好' }], resolved);
    expect(result).toBeNull();
  });

  it('将合成缓存键、usage 订阅与用户 stream_options 合并后发送给宿主', async () => {
    mockSettings.streamingEnabled = true;
    mockHandleApiResponse.mockResolvedValue('宿主边界回复');
    mockFetch.mockResolvedValue({ ok: true });
    const onUsage = vi.fn();

    await expect(callAIWithResolvedPreset_ACU(
      [{ role: 'user', content: '合成宿主边界验证' }],
      {
        apiMode: 'custom',
        apiConfig: {
          url: 'https://resolved.example', apiKey: '', model: 'resolved-model', useMainApi: false,
          max_tokens: 222, temperature: 0,
          bodyParams: '{"metadata":{"source":"synthetic"},"stream_options":{"trace":true}}',
          excludeBodyParams: '', requestHeaders: '',
        },
        tavernProfile: '',
      },
      undefined,
      { onUsage },
      { promptCacheKey: 'acu-cont-v2-12345678-abcdef01-deadbeef' },
    )).resolves.toBe('宿主边界回复');

    expect(mockFetch).toHaveBeenCalledWith('/api/backends/chat-completions/generate', expect.objectContaining({
      method: 'POST', body: expect.any(String),
    }));
    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(parse(body.custom_include_body)).toEqual({
      metadata: { source: 'synthetic' },
      stream_options: { trace: true, include_usage: true },
      prompt_cache_key: 'acu-cont-v2-12345678-abcdef01-deadbeef',
    });
  });
});

describe('__ACU_DEBUG_LAST_API_BODY__ 调试快照脱敏（fix1 扩面）', () => {
  const readDebugSnapshot = (): any => (globalThis as any).__ACU_DEBUG_LAST_API_BODY__;
  const clearDebugSnapshot = () => {
    delete (globalThis as any).__ACU_DEBUG_LAST_API_BODY__;
    delete (globalThis as any).__ACU_DEBUG_LAST_API_BODY_AT__;
  };

  beforeEach(() => {
    clearDebugSnapshot();
  });

  afterEach(() => {
    setDebugLogEnabled(false);
    clearDebugSnapshot();
  });

  it('头名保留、值打码：Basic / x-api-key / api-key / 自动补的 x-opencode-session；Bearer 行为不变', () => {
    setDebugLogEnabled(true);
    const body = buildCustomApiRequestBody_ACU(
      [{ role: 'user', content: 'test' }],
      {
        url: 'https://opencode.ai/zen/go/v1/chat/completions',
        model: 'm',
        apiKey: 'sk-bearer-real',
        requestHeaders: ['Authorization: Basic dXNlcjpwYXNz', 'x-api-key: sk-x-real', 'api-key: sk-plain-real', 'X-Keep-Visible: yes'].join('\n'),
      },
    );

    // 真实请求体不脱敏（调试快照之外零影响）。
    const realHeaders = String(body.custom_include_headers);
    expect(realHeaders).toContain('Authorization: Bearer sk-bearer-real');
    expect(realHeaders).toContain('Authorization: Basic dXNlcjpwYXNz');
    expect(realHeaders).toContain('x-api-key: sk-x-real');

    const snapshot = readDebugSnapshot();
    expect(snapshot).toBeTruthy();
    const headers = String(snapshot.custom_include_headers);
    expect(headers).toContain('Authorization: Bearer ***');
    expect(headers).toContain('Authorization: Basic ***');
    expect(headers).toContain('x-api-key: ***');
    expect(headers).toContain('api-key: ***');
    expect(headers).not.toContain('sk-bearer-real');
    expect(headers).not.toContain('dXNlcjpwYXNz');
    expect(headers).not.toContain('sk-x-real');
    expect(headers).not.toContain('sk-plain-real');
    // 自动补的会话头同样打码，头名保留。
    const sessionLines = headers.split('\n').filter((line: string) => /x-opencode-session/i.test(line));
    expect(sessionLines).toHaveLength(1);
    expect(sessionLines[0]).toMatch(/^x-opencode-session: \*\*\*$/i);
    // 非敏感头原样保留。
    expect(headers).toContain('X-Keep-Visible: yes');
  });

  it('custom_include_body 黑名单键（api[_-]?key/token/secret）递归打码，白名单键不动', () => {
    setDebugLogEnabled(true);
    buildCustomApiRequestBody_ACU(
      [{ role: 'user', content: 'test' }],
      {
        url: 'https://api.example.com',
        model: 'gpt-4',
        bodyParams: JSON.stringify({
          api_key: 'k1', 'api-key': 'k2', apiKey: 'k3', access_token: 't1', client_secret: 's1',
          keep_me: 'visible',
          nested: { token: 't2', deep: { apiKey: 'k4' }, list: [{ secret: 's2' }, { plain: 'ok' }] },
        }),
      },
    );

    const includeBody = JSON.parse(readDebugSnapshot().custom_include_body);
    expect(includeBody.api_key).toBe('***');
    expect(includeBody['api-key']).toBe('***');
    expect(includeBody.apiKey).toBe('***');
    expect(includeBody.access_token).toBe('***');
    expect(includeBody.client_secret).toBe('***');
    expect(includeBody.keep_me).toBe('visible');
    expect(includeBody.nested.token).toBe('***');
    expect(includeBody.nested.deep.apiKey).toBe('***');
    expect(includeBody.nested.list[0].secret).toBe('***');
    expect(includeBody.nested.list[1].plain).toBe('ok');
  });

  it('非 JSON 原文走 "key":"value" 正则兜底，无法定位时保持原样', () => {
    setDebugLogEnabled(true);
    const raw = 'broken json {"api_token":"leak-me","plain":"keep-me"} trailing';
    buildCustomApiRequestBody_ACU(
      [{ role: 'user', content: 'test' }],
      { url: 'https://api.example.com', model: 'gpt-4', bodyParams: raw },
    );

    const stored = String(readDebugSnapshot().custom_include_body);
    expect(stored).toContain('"api_token":"***"');
    expect(stored).not.toContain('leak-me');
    expect(stored).toContain('"plain":"keep-me"');

    // 完全无法定位敏感键形态的原文保持原样（仅影响调试快照，不影响真实请求）。
    const plain = 'plain text not json';
    buildCustomApiRequestBody_ACU(
      [{ role: 'user', content: 'test' }],
      { url: 'https://api.example.com', model: 'gpt-4', bodyParams: plain },
    );
    expect(String(readDebugSnapshot().custom_include_body)).toBe(plain);
  });
});

describe('x-opencode-session 头检测一致性（fix2）', () => {
  const goConfig = (requestHeaders: string) => ({
    url: 'https://opencode.ai/zen/go/v1/chat/completions',
    model: 'mimo-v2.5',
    apiKey: 'sk-go',
    requestHeaders,
  });
  const sessionLinesOf = (headersText: string) => headersText.split('\n').filter(line => /^[ \t]*x-opencode-session\s*:/i.test(line));

  it('X-Opencode-Session 大小写变体不重复补头，用户值原样保留', () => {
    const body = buildCustomApiRequestBody_ACU([{ role: 'user', content: 'test' }], goConfig('X-Opencode-Session: user-case-id'));
    expect(sessionLinesOf(String(body.custom_include_headers))).toEqual(['X-Opencode-Session: user-case-id']);
  });

  it('行首空白缩进的 x-opencode-session 也不重复补头', () => {
    const body = buildCustomApiRequestBody_ACU([{ role: 'user', content: 'test' }], goConfig('X-Custom: on\n  X-Opencode-Session: indented-id'));
    const lines = sessionLinesOf(String(body.custom_include_headers));
    expect(lines).toEqual(['  X-Opencode-Session: indented-id']);
    // 没有自动补出的第二条 UUID 会话头。
    expect(lines.some(line => /x-opencode-session:\s+[0-9a-f-]{36}/i.test(line))).toBe(false);
  });

  it('既有语义保持：未写会话头时自动补一条；非 Go 端点不补', () => {
    const auto = buildCustomApiRequestBody_ACU([{ role: 'user', content: 'test' }], { url: 'https://opencode.ai/zen/go/v1/chat/completions', model: 'm', apiKey: 'sk-go' });
    const autoLines = sessionLinesOf(String(auto.custom_include_headers));
    expect(autoLines).toHaveLength(1);
    expect(autoLines[0]).toMatch(/^x-opencode-session: [0-9a-f-]{36}$/i);

    const plain = buildCustomApiRequestBody_ACU([{ role: 'user', content: 'test' }], { url: 'https://api.example.com', model: 'm', apiKey: 'sk-x' });
    expect(sessionLinesOf(String(plain.custom_include_headers))).toHaveLength(0);
  });
});

describe('callAIWithPreset_ACU maxTokensOverride 校验（fix3）', () => {
  it('非法覆盖值（NaN/0/负数/Infinity）按未传处理回退预设配置链，不产垃圾 max_tokens', async () => {
    mockSettings.apiConfig = { url: 'https://api.example.com', model: 'gpt-4', apiKey: 'sk-test', max_tokens: 777 };
    mockFetch.mockResolvedValue({ ok: true });
    mockHandleApiResponse.mockResolvedValue('ok');
    for (const invalid of [Number.NaN, 0, -5, Number.POSITIVE_INFINITY]) {
      mockFetch.mockClear();
      await callAIWithPreset_ACU([{ role: 'user', content: '你好' }], '', invalid as any);
      const body = JSON.parse(mockFetch.mock.calls[0][1].body);
      expect(body.max_tokens).toBe(777);
    }
  });

  it('合法覆盖值逐字透传；config max_tokens=0 透传契约不破', async () => {
    mockSettings.apiConfig = { url: 'https://api.example.com', model: 'gpt-4', apiKey: 'sk-test', max_tokens: 4096 };
    mockFetch.mockResolvedValue({ ok: true });
    mockHandleApiResponse.mockResolvedValue('ok');
    await callAIWithPreset_ACU([{ role: 'user', content: '你好' }], '', 555);
    const firstBody = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(firstBody.max_tokens).toBe(555);

    // config max_tokens=0 透传契约（与 buildCustomApiRequestBody 既有 :216 用例同语义）。
    mockSettings.apiConfig = { url: 'https://api.example.com', model: 'gpt-4', apiKey: 'sk-test', max_tokens: 0 };
    await callAIWithPreset_ACU([{ role: 'user', content: '你好' }], '');
    const secondBody = JSON.parse(mockFetch.mock.calls[1][1].body);
    expect(secondBody.max_tokens).toBe(0);
  });
});

// ═══ jsonFormatOutput 开关门控（与 MVU 格式化输出同参） ═══
// 铁律：开关关闭时行为与现状逐字一致；只有「需要明确返回 JSON」的调用点才传 needsJsonFormat。
describe('jsonFormatOutput 开关门控（与 MVU 格式化输出同参）', () => {
  const JSON_PRESET_CONFIG = { url: 'https://json.test', model: 'm-json', apiKey: 'sk-json', max_tokens: 4096 };

  function lastSentBody(): any {
    const call = mockFetch.mock.calls.at(-1);
    expect(call).toBeDefined();
    return JSON.parse(String(call[1].body));
  }

  function primeFetchOk(value = 'AI 回复'): void {
    mockFetch.mockResolvedValue({ ok: true });
    mockHandleApiResponse.mockResolvedValue(value);
  }

  it('常量与 MVU 同参且冻结', () => {
    expect(JSON_OBJECT_RESPONSE_FORMAT_ACU).toEqual({ type: 'json_object' });
    expect(Object.isFrozen(JSON_OBJECT_RESPONSE_FORMAT_ACU)).toBe(true);
  });

  it('callAIWithPreset：开关开 + needsJson → custom_include_body 含 response_format json_object', async () => {
    mockSettings.apiPresets = [
      { name: 'json开', apiMode: 'custom', apiConfig: { ...JSON_PRESET_CONFIG }, jsonFormatOutput: true },
    ];
    primeFetchOk();
    const result = await callAIWithPreset_ACU([{ role: 'user', content: 'hi' }], 'json开', undefined, undefined, { needsJsonFormat: true });
    expect(result).toBe('AI 回复');
    const sent = lastSentBody();
    expect(parse(sent.custom_include_body)).toEqual(expect.objectContaining({ response_format: { type: 'json_object' } }));
    expect(sent).not.toHaveProperty('response_format');
  });

  it('resolved：开关开 + needsJson → 附加 response_format json_object', async () => {
    primeFetchOk('resolved 回复');
    const result = await callAIWithResolvedPreset_ACU(
      [{ role: 'user', content: 'hi' }],
      { apiMode: 'custom', apiConfig: { ...JSON_PRESET_CONFIG }, tavernProfile: '', presetName: 'r-json', jsonFormatOutput: true },
      null,
      undefined,
      { needsJsonFormat: true },
    );
    expect(result).toBe('resolved 回复');
    const sent = lastSentBody();
    expect(parse(sent.custom_include_body)).toEqual(expect.objectContaining({ response_format: { type: 'json_object' } }));
    expect(sent).not.toHaveProperty('response_format');
  });

  it('internal-ai-call：needsJsonFormat 透传进 extras（与 minOutputTokens 同式）', async () => {
    primeFetchOk('内部 AI 回复');
    const preset: any = {
      presetName: 'route-json', source: 'fixed', reason: 'fixed_preset',
      apiMode: 'custom', apiConfig: { ...JSON_PRESET_CONFIG }, tavernProfile: '', jsonFormatOutput: true,
    };
    const identity: any = { source: 'agent_main', requestId: 'jsonfmt-a', chatIdentity: 'chat-a', taskId: 't', stageId: 's', revision: 1 };
    const result = await callContinuationInternalAi_ACU(
      [{ role: 'user', content: 'hi' }], preset, identity, null, { needsJsonFormat: true },
    );
    expect(result).toBe('内部 AI 回复');
    expect(parse(lastSentBody().custom_include_body)).toEqual(expect.objectContaining({ response_format: { type: 'json_object' } }));
  });

  it('归一白名单：缺省 false、真值保持、非 true 真值归一 false', () => {
    expect(normalizePreset_ACU({ name: 'a', apiMode: 'custom', apiConfig: {} })!.jsonFormatOutput).toBe(false);
    expect(normalizePreset_ACU({ name: 'a', apiMode: 'custom', apiConfig: {}, jsonFormatOutput: true })!.jsonFormatOutput).toBe(true);
    for (const v of [1, 'yes', {}, []]) {
      expect(normalizePreset_ACU({ name: 'a', apiMode: 'custom', apiConfig: {}, jsonFormatOutput: v })!.jsonFormatOutput).toBe(false);
    }
  });

  it('resolve：预设取预设值，空名与悬挂引用回退恒 false', () => {
    mockSettings.apiPresets = [
      { name: 'json开', apiMode: 'custom', apiConfig: { ...JSON_PRESET_CONFIG }, jsonFormatOutput: true },
      { name: 'json关', apiMode: 'custom', apiConfig: { ...JSON_PRESET_CONFIG } },
    ];
    expect(resolveApiConfigByPreset_ACU('json开').jsonFormatOutput).toBe(true);
    expect(resolveApiConfigByPreset_ACU('json关').jsonFormatOutput).toBe(false);
    expect(resolveApiConfigByPreset_ACU('').jsonFormatOutput).toBe(false);
    expect(resolveApiConfigByPreset_ACU('不存在的预设').jsonFormatOutput).toBe(false);
  });
});

// ═══ enhancedThinking 已移除（增强思考下线） ═══
// 判别力用例：遗留开关在各层一律无残留——build 不插 system 前缀，预设/解析/草稿/续写均不携带该字段。
describe('enhancedThinking 已移除', () => {
  const ET_PRESET_CONFIG = { url: 'https://et.test', model: 'm-et', apiKey: 'sk-et', max_tokens: 4096 };

  function lastSentBody(): any {
    const call = mockFetch.mock.calls.at(-1);
    expect(call).toBeDefined();
    return JSON.parse(String(call[1].body));
  }

  it('build：即使传入遗留 enhancedThinking 覆盖也不插入 system 前缀', () => {
    const body = buildCustomApiRequestBody_ACU(
      [{ role: 'user', content: 'hi' }],
      { ...ET_PRESET_CONFIG },
      { enhancedThinking: true } as any,
    );
    expect(body.messages).toEqual([{ role: 'user', content: 'hi' }]);
  });

  it('callAIWithPreset：遗留 enhancedThinking 预设不再插入首条 system', async () => {
    mockSettings.apiPresets = [
      { name: 'et开', apiMode: 'custom', apiConfig: { ...ET_PRESET_CONFIG }, enhancedThinking: true },
    ];
    mockFetch.mockResolvedValue({ ok: true });
    mockHandleApiResponse.mockResolvedValue('AI 回复');
    await callAIWithPreset_ACU([{ role: 'user', content: 'hi' }], 'et开');
    expect(lastSentBody().messages).toEqual([{ role: 'user', content: 'hi' }]);
  });

  it('resolved：遗留 enhancedThinking 不再插入首条 system', async () => {
    mockFetch.mockResolvedValue({ ok: true });
    mockHandleApiResponse.mockResolvedValue('AI 回复');
    await callAIWithResolvedPreset_ACU(
      [{ role: 'user', content: 'hi' }],
      { apiMode: 'custom', apiConfig: { ...ET_PRESET_CONFIG }, tavernProfile: '', presetName: 'r-et', enhancedThinking: true } as any,
    );
    expect(lastSentBody().messages).toEqual([{ role: 'user', content: 'hi' }]);
  });

  it('归一化丢弃遗留 enhancedThinking 字段', () => {
    expect('enhancedThinking' in (normalizePreset_ACU({ name: 'a', apiMode: 'custom', apiConfig: {} }) as any)).toBe(false);
    expect('enhancedThinking' in (normalizePreset_ACU({ name: 'a', apiMode: 'custom', apiConfig: {}, enhancedThinking: true }) as any)).toBe(false);
  });

  it('draft 不再携带 enhancedThinking 字段', () => {
    expect('enhancedThinking' in (createEmptyApiPresetDraft() as any)).toBe(false);
    const draft = apiPresetDraftFromPreset({
      name: 'e', apiMode: 'custom',
      apiConfig: { url: 'https://e.test', apiKey: '', model: 'm', max_tokens: 1, temperature: 1 },
      enhancedThinking: true,
    } as any);
    expect('enhancedThinking' in (draft as any)).toBe(false);
    expect('enhancedThinking' in (apiPresetFromDraft(draft) as any)).toBe(false);
  });

  it('resolve 与 continuation 不再返回 enhancedThinking 字段', () => {
    mockSettings.apiPresets = [
      { name: 'et开', apiMode: 'custom', apiConfig: { ...ET_PRESET_CONFIG }, enhancedThinking: true },
    ];
    expect('enhancedThinking' in (resolveApiConfigByPreset_ACU('et开') as any)).toBe(false);
    expect('enhancedThinking' in (resolveApiConfigByPreset_ACU('') as any)).toBe(false);
    expect('enhancedThinking' in (resolveApiConfigByPreset_ACU('不存在的预设') as any)).toBe(false);
    const deps: any = { resolvePreset: (name: string) => resolveApiConfigByPreset_ACU(name) };
    const on = resolveContinuationApiPreset_ACU(
      { apiPresetMode: 'fixed', fixedApiPresetName: 'et开' } as any, 'agent_loop', deps,
    );
    expect('enhancedThinking' in (on as any)).toBe(false);
    const current = resolveContinuationApiPreset_ACU(
      { apiPresetMode: 'current', fixedApiPresetName: '' } as any, 'agent_loop', deps,
    );
    expect('enhancedThinking' in (current as any)).toBe(false);
  });
});

describe('预设级并发限制（maxConcurrency）', () => {
  function createDeferred<T = void>() {
    let resolve!: (value: T | PromiseLike<T>) => void;
    const promise = new Promise<T>((res) => { resolve = res; });
    return { promise, resolve };
  }

  it('callAIWithPreset_ACU：未配置并发限制时不排队，并发发出', async () => {
    const gates = [createDeferred<any>(), createDeferred<any>(), createDeferred<any>()];
    let idx = 0;
    mockFetch.mockImplementation(() => gates[idx++].promise);
    mockHandleApiResponse.mockResolvedValue('回复');
    mockSettings.apiPresets = [
      { name: '不限并发', apiMode: 'custom', apiConfig: { url: 'https://api.example.com', model: 'gpt-4', apiKey: 'sk' } },
    ];

    const calls = [
      callAIWithPreset_ACU([{ role: 'user', content: '1' }], '不限并发'),
      callAIWithPreset_ACU([{ role: 'user', content: '2' }], '不限并发'),
      callAIWithPreset_ACU([{ role: 'user', content: '3' }], '不限并发'),
    ];
    await vi.waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(3));
    gates.forEach(g => g.resolve({ ok: true }));
    expect(await Promise.all(calls)).toEqual(['回复', '回复', '回复']);
  });

  it('callAIWithPreset_ACU / callApiWithPlotPreset_ACU / callAIWithResolvedPreset_ACU：按预设并发上限排队，且在响应解析完成前持续占用槽位', async () => {
    const fetch1 = createDeferred<any>();
    const parse1 = createDeferred<string>();
    const fetch2 = createDeferred<any>();
    const fetch3 = createDeferred<any>();

    mockSettings.apiPresets = [
      {
        name: '限流预设',
        apiMode: 'custom',
        apiConfig: { url: 'https://api.example.com', model: 'gpt-4', apiKey: 'sk', maxConcurrency: 1 },
      },
    ];

    mockFetch
      .mockImplementationOnce(() => fetch1.promise)
      .mockImplementationOnce(() => fetch2.promise)
      .mockImplementationOnce(() => fetch3.promise);
    mockHandleApiResponse
      .mockImplementationOnce(() => parse1.promise)
      .mockResolvedValueOnce('回复2')
      .mockResolvedValueOnce('回复3');

    const p1 = callAIWithPreset_ACU([{ role: 'user', content: '1' }], '限流预设');
    const p2 = callApiWithPlotPreset_ACU([{ role: 'user', content: '2' }], '限流预设');
    const p3 = callAIWithResolvedPreset_ACU(
      [{ role: 'user', content: '3' }],
      {
        apiMode: 'custom',
        apiConfig: { url: 'https://api.example.com', model: 'gpt-4', apiKey: 'sk', maxConcurrency: 1 },
        tavernProfile: 'default',
        presetName: '限流预设',
      },
    );

    await vi.waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(1));
    // fetch1 已返回但响应体仍在 parse1 解析中，槽位尚未释放，p2 不能发起
    fetch1.resolve({ ok: true });
    await vi.waitFor(() => expect(mockHandleApiResponse).toHaveBeenCalledTimes(1));
    await Promise.resolve();
    expect(mockFetch).toHaveBeenCalledTimes(1);

    // parse1 完成后才释放槽位，放行 p2
    parse1.resolve('回复1');
    expect(await p1).toBe('回复1');
    await vi.waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(2));

    fetch2.resolve({ ok: true });
    expect(await p2).toBe('回复2');
    await vi.waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(3));

    fetch3.resolve({ ok: true });
    expect(await p3).toBe('回复3');
  });

  it('空预设名（当前配置）与当前活动预设共享同一个并发桶', async () => {
    const sharedConfig = { url: 'https://shared.example.com', model: 'gpt-4', apiKey: 'sk', max_tokens: 4096, maxConcurrency: 1 };
    mockSettings.apiConfig = { ...sharedConfig };
    mockSettings.defaultApiPresetName = '当前预设';
    mockSettings.apiPresets = [
      { name: '当前预设', apiMode: 'custom', apiConfig: { ...sharedConfig } },
    ];

    const gate1 = createDeferred<any>();
    const gate2 = createDeferred<any>();
    mockFetch.mockImplementationOnce(() => gate1.promise).mockImplementationOnce(() => gate2.promise);
    mockHandleApiResponse.mockResolvedValue('ok');

    const p1 = callAIWithPreset_ACU([{ role: 'user', content: 'named' }], '当前预设');
    const p2 = callAIWithPreset_ACU([{ role: 'user', content: 'current' }], '');

    await vi.waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(1));
    await Promise.resolve();
    expect(mockFetch).toHaveBeenCalledTimes(1);

    gate1.resolve({ ok: true });
    expect(await p1).toBe('ok');
    await vi.waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(2));
    gate2.resolve({ ok: true });
    expect(await p2).toBe('ok');
  });

  it('排队期间不占用公益站限速配额，排队中被取消也不会消耗配额', async () => {
    const gate1 = createDeferred<any>();
    const ac2 = new AbortController();
    mockFetch.mockImplementation(() => gate1.promise);
    mockHandleApiResponse.mockResolvedValue('正文');

    const resolvedPreset = {
      apiMode: 'custom',
      apiConfig: { url: 'https://api.example.com', model: 'gpt-4', max_tokens: 4096, maxConcurrency: 1 },
      tavernProfile: 'default',
      presetName: '公益并发预设',
      publicServiceMode: true,
    };

    const p1 = callAIWithResolvedPreset_ACU([{ role: 'user', content: '1' }], resolvedPreset);
    const p2 = callAIWithResolvedPreset_ACU([{ role: 'user', content: '2' }], resolvedPreset, ac2.signal);

    await vi.waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(1));
    // 只有 p1 获得了并发槽位并申请了限速配额，排队中的 p2 尚未申请限速配额
    expect(mockRateLimitSlot).toHaveBeenCalledTimes(1);

    ac2.abort();
    const err2 = await p2.catch((e: Error) => e);
    expect((err2 as Error).name).toBe('AbortError');
    expect(mockRateLimitSlot).toHaveBeenCalledTimes(1);

    gate1.resolve({ ok: true });
    expect(await p1).toBe('正文');
    expect(mockRateLimitSlot).toHaveBeenCalledTimes(1);
  });
});

// ═══ 独特会话请求头（x-unbirthdb-session） ═══
describe('unique session header', () => {
  const UUID_V5_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

  function extractHeaderValue(headersText: string, headerName: string): string | null {
    const escaped = headerName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const match = headersText.match(new RegExp(`^[ \\t]*${escaped}\\s*:\\s*(.+)$`, 'im'));
    return match ? match[1].trim() : null;
  }

  it('校验与归一化会话请求头名称（允许空串、合法自定义名；拒绝空白、冒号、非 ASCII 与保留标头）', () => {
    expect(DEFAULT_UNIQUE_SESSION_HEADER_NAME_ACU).toBe('x-unbirthdb-session');
    expect(isValidUniqueSessionHeaderName_ACU('')).toBe(true);
    expect(isValidUniqueSessionHeaderName_ACU('x-unbirthdb-session')).toBe(true);
    expect(isValidUniqueSessionHeaderName_ACU('x-mytag-session')).toBe(true);
    expect(isValidUniqueSessionHeaderName_ACU('X_Session_ID')).toBe(true);

    expect(isValidUniqueSessionHeaderName_ACU('bad header')).toBe(false);
    expect(isValidUniqueSessionHeaderName_ACU('x-bad:val')).toBe(false);
    expect(isValidUniqueSessionHeaderName_ACU('中文头')).toBe(false);
    expect(isValidUniqueSessionHeaderName_ACU('Authorization')).toBe(false);
    expect(isValidUniqueSessionHeaderName_ACU('x-api-key')).toBe(false);
    expect(isValidUniqueSessionHeaderName_ACU('Cookie')).toBe(false);

    expect(normalizeUniqueSessionHeaderName_ACU('  x-mytag-session  ')).toBe('x-mytag-session');
    expect(normalizeUniqueSessionHeaderName_ACU('Authorization')).toBe('');
    expect(resolveUniqueSessionHeaderName_ACU('')).toBe('x-unbirthdb-session');
    expect(resolveUniqueSessionHeaderName_ACU('x-custom-session')).toBe('x-custom-session');
    expect(resolveUniqueSessionHeaderName_ACU('x-api-key')).toBe('x-unbirthdb-session');
  });

  it('默认关闭时不附加会话头；开启后附加默认或自定义头名与稳定 RFC4122 UUID', () => {
    const offBody = buildCustomApiRequestBody_ACU(
      [{ role: 'user', content: 'hi' }],
      { url: 'https://api.example.com', model: 'gpt-4', apiKey: 'sk' },
      { sessionNamespace: 'table-fill' },
    );
    expect(extractHeaderValue(offBody.custom_include_headers, 'x-unbirthdb-session')).toBeNull();

    const body1 = buildCustomApiRequestBody_ACU(
      [{ role: 'user', content: 'hi' }],
      { url: 'https://api.example.com', model: 'gpt-4', apiKey: 'sk', uniqueSessionHeaderEnabled: true },
      { sessionNamespace: 'table-fill', sessionSubScope: 'group:0:sheets:sheet_0' },
    );
    const body2 = buildCustomApiRequestBody_ACU(
      [{ role: 'user', content: 'hi' }],
      { url: 'https://api.example.com', model: 'gpt-4', apiKey: 'sk', uniqueSessionHeaderEnabled: true },
      { sessionNamespace: 'table-fill', sessionSubScope: 'group:0:sheets:sheet_0' },
    );
    const id1 = extractHeaderValue(body1.custom_include_headers, 'x-unbirthdb-session');
    const id2 = extractHeaderValue(body2.custom_include_headers, 'x-unbirthdb-session');
    expect(id1).toMatch(UUID_V5_REGEX);
    expect(id2).toBe(id1);

    const customBody = buildCustomApiRequestBody_ACU(
      [{ role: 'user', content: 'hi' }],
      {
        url: 'https://api.example.com',
        model: 'gpt-4',
        apiKey: 'sk',
        uniqueSessionHeaderEnabled: true,
        uniqueSessionHeaderName: 'x-myproxy-session',
      },
      { sessionNamespace: 'table-fill', sessionSubScope: 'group:0:sheets:sheet_0' },
    );
    expect(extractHeaderValue(customBody.custom_include_headers, 'x-unbirthdb-session')).toBeNull();
    expect(extractHeaderValue(customBody.custom_include_headers, 'x-myproxy-session')).toBe(id1);
  });

  it('按角色卡隔离、按功能隔离、按剧情阶段+任务隔离、按填表分组隔离', () => {
    mockGetCharacterCardKey.mockReturnValue('char:alice.png');
    const aliceFillG1 = buildUniqueSessionId_ACU({ sessionNamespace: 'table-fill', sessionSubScope: 'group:1:sheets:sheet_a,sheet_b' });
    const aliceFillG2 = buildUniqueSessionId_ACU({ sessionNamespace: 'table-fill', sessionSubScope: 'group:2:sheets:sheet_c' });
    const alicePlotS1T1 = buildUniqueSessionId_ACU({ sessionNamespace: 'plot', sessionSubScope: 'stage:1:task:task_1' });
    const alicePlotS1T2 = buildUniqueSessionId_ACU({ sessionNamespace: 'plot', sessionSubScope: 'stage:1:task:task_2' });
    const alicePlotS2T1 = buildUniqueSessionId_ACU({ sessionNamespace: 'plot', sessionSubScope: 'stage:2:task:task_1' });
    const aliceAgent = buildUniqueSessionId_ACU({ sessionNamespace: 'agent-decision' });
    const aliceReplace = buildUniqueSessionId_ACU({ sessionNamespace: 'content-replace' });
    const aliceSummary = buildUniqueSessionId_ACU({ sessionNamespace: 'summary' });
    const aliceTest = buildUniqueSessionId_ACU({ callSource: '连接测试' });

    const aliceAll = [
      aliceFillG1, aliceFillG2,
      alicePlotS1T1, alicePlotS1T2, alicePlotS2T1,
      aliceAgent, aliceReplace, aliceSummary, aliceTest,
    ];
    for (const id of aliceAll) expect(id).toMatch(UUID_V5_REGEX);
    expect(new Set(aliceAll).size).toBe(aliceAll.length);

    mockGetCharacterCardKey.mockReturnValue('char:bob.png');
    const bobFillG1 = buildUniqueSessionId_ACU({ sessionNamespace: 'table-fill', sessionSubScope: 'group:1:sheets:sheet_a,sheet_b' });
    const bobPlotS1T1 = buildUniqueSessionId_ACU({ sessionNamespace: 'plot', sessionSubScope: 'stage:1:task:task_1' });
    expect(bobFillG1).not.toBe(aliceFillG1);
    expect(bobPlotS1T1).not.toBe(alicePlotS1T1);

    mockGetCharacterCardKey.mockReturnValue('group:42');
    const groupFillG1 = buildUniqueSessionId_ACU({ sessionNamespace: 'table-fill', sessionSubScope: 'group:1:sheets:sheet_a,sheet_b' });
    expect(groupFillG1).not.toBe(aliceFillG1);
    expect(groupFillG1).not.toBe(bobFillG1);
  });

  it('智能续写使用角色卡级作用域：同角色卡同角色不同 chatIdentity 仍得同一会话 ID', async () => {
    mockGetCharacterCardKey.mockReturnValue('char:alice.png');
    mockFetch.mockImplementation(async () => ({ ok: true }));
    mockHandleApiResponse.mockResolvedValue('ok');

    const preset = {
      presetName: '测试预设',
      source: 'fixed' as const,
      reason: 'fixed_preset' as const,
      apiMode: 'custom' as const,
      apiConfig: {
        url: 'https://api.example.com',
        apiKey: 'sk',
        model: 'gpt-4',
        max_tokens: 4096,
        temperature: 1,
        bodyParams: '',
        excludeBodyParams: '',
        requestHeaders: '',
        customApiFormat: 'openai_compat' as const,
        promptPostProcessing: 'strict' as const,
        uniqueSessionHeaderEnabled: true,
      },
      tavernProfile: '',
    };

    await callContinuationInternalAi_ACU(
      [{ role: 'user', content: '1' }],
      preset,
      { requestId: 'r1', source: 'outline', chatIdentity: 'chat-A' },
      null,
      { cacheScope: 'outline' },
    );
    const bodyChatA = JSON.parse(mockFetch.mock.calls[0][1].body);

    await callContinuationInternalAi_ACU(
      [{ role: 'user', content: '2' }],
      preset,
      { requestId: 'r2', source: 'outline', chatIdentity: 'chat-B' },
      null,
      { cacheScope: 'outline' },
    );
    const bodyChatB = JSON.parse(mockFetch.mock.calls[1][1].body);

    await callContinuationInternalAi_ACU(
      [{ role: 'user', content: '3' }],
      preset,
      { requestId: 'r3', source: 'beatPlanner', chatIdentity: 'chat-A' },
      null,
      { cacheScope: 'beatPlanner' },
    );
    const bodyBeat = JSON.parse(mockFetch.mock.calls[2][1].body);

    const idOutlineA = extractHeaderValue(bodyChatA.custom_include_headers, 'x-unbirthdb-session');
    const idOutlineB = extractHeaderValue(bodyChatB.custom_include_headers, 'x-unbirthdb-session');
    const idBeatA = extractHeaderValue(bodyBeat.custom_include_headers, 'x-unbirthdb-session');
    expect(idOutlineA).toMatch(UUID_V5_REGEX);
    expect(idOutlineB).toBe(idOutlineA);
    expect(idBeatA).not.toBe(idOutlineA);
  });

  it('尊重用户在附加请求标头手写的同名头，并与 OpenCode Go 会话头及直接发送兼容', () => {
    const manualBody = buildCustomApiRequestBody_ACU(
      [{ role: 'user', content: 'hi' }],
      {
        url: 'https://api.example.com',
        model: 'gpt-4',
        apiKey: 'sk',
        requestHeaders: 'X-UnbirthDB-Session: manual-123',
        uniqueSessionHeaderEnabled: true,
      },
      { sessionNamespace: 'table-fill' },
    );
    const manualMatches = manualBody.custom_include_headers.match(/x-unbirthdb-session\s*:/gi) || [];
    expect(manualMatches).toHaveLength(1);
    expect(extractHeaderValue(manualBody.custom_include_headers, 'x-unbirthdb-session')).toBe('manual-123');

    // 当用户把会话头名改写成 x-opencode-session 且端点是 OpenCode Go 时，不会再生成第二条 x-opencode-session
    const goOverride = buildCustomApiRequestBody_ACU(
      [{ role: 'user', content: 'hi' }],
      {
        url: 'https://opencode.ai/zen/go/v1',
        model: 'glm-5',
        apiKey: 'sk',
        uniqueSessionHeaderEnabled: true,
        uniqueSessionHeaderName: 'x-opencode-session',
      },
      { sessionNamespace: 'table-fill' },
    );
    const opencodeMatches = goOverride.custom_include_headers.match(/x-opencode-session\s*:/gi) || [];
    expect(opencodeMatches).toHaveLength(1);

    // 默认头名与 OpenCode Go 会话头共存
    const goCoexist = buildCustomApiRequestBody_ACU(
      [{ role: 'user', content: 'hi' }],
      {
        url: 'https://opencode.ai/zen/go/v1',
        model: 'glm-5',
        apiKey: 'sk',
        uniqueSessionHeaderEnabled: true,
      },
      { sessionNamespace: 'table-fill' },
    );
    expect(extractHeaderValue(goCoexist.custom_include_headers, 'x-unbirthdb-session')).toMatch(UUID_V5_REGEX);
    expect(extractHeaderValue(goCoexist.custom_include_headers, 'x-opencode-session')).toBeTruthy();

    // 直接发送通道透传会话请求头
    const directBody = buildCustomApiRequestBody_ACU(
      [{ role: 'user', content: 'hi' }],
      {
        url: 'https://api.example.com/v1',
        model: 'gpt-4',
        apiKey: 'sk',
        sendChannel: 'direct',
        uniqueSessionHeaderEnabled: true,
      },
      { sessionNamespace: 'table-fill', sessionSubScope: 'group:1:sheets:sheet_1' },
    );
    const directReq = buildDirectProviderRequest_ACU(directBody);
    const directHeader = directReq.headers.find(([k]) => k.toLowerCase() === 'x-unbirthdb-session');
    expect(directHeader?.[1]).toMatch(UUID_V5_REGEX);

    expect(withUniqueSessionHeader_ACU('', { uniqueSessionHeaderEnabled: false })).toBe('');
  });
});
