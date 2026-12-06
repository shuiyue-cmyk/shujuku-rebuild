/**
 * API 调用日志采集集成测试：覆盖数据库直接发送、经酒馆转接、流式、失败、拉取模型、向量化与重排。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { mockSettings, mockGetHeaders } = vi.hoisted(() => ({
  mockSettings: {
    apiMode: 'custom',
    apiConfig: {},
    streamingEnabled: false,
    apiPresets: [] as any[],
  } as any,
  mockGetHeaders: vi.fn(() => ({ 'X-CSRF-Token': 'secret-host-csrf' })),
}));

vi.mock('../../../src/service/runtime/state-manager', () => ({ settings_ACU: mockSettings }));
vi.mock('../../../src/data/gateways/ai-gateway', () => ({ getHostRequestHeaders_ACU: mockGetHeaders }));
vi.mock('../../../src/service/ai/preset-rate-limiter', () => ({ acquirePresetRateLimitSlot_ACU: vi.fn(async () => {}) }));
vi.mock('../../../src/shared/utils', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/shared/utils')>();
  return { ...actual, logDebug_ACU: vi.fn(), logWarn_ACU: vi.fn(), logError_ACU: vi.fn() };
});

const mockFetch = vi.fn();
vi.stubGlobal('fetch', mockFetch);

import {
  buildCustomApiRequestBody_ACU,
  callAIWithPreset_ACU,
  postChatCompletion_ACU,
  testApiConnection_ACU,
} from '../../../src/service/ai/api-call';
import { __clearModelListCacheForTests_ACU, fetchAvailableModels_ACU } from '../../../src/service/ai/ai-service';
import { createEmbeddings_ACU } from '../../../src/data/gateways/vector-embedding-gateway';
import { createRerankScores_ACU } from '../../../src/data/gateways/vector-rerank-gateway';
import { _resetApiCallLogsForTesting_ACU, getAllApiCallLogs_ACU } from '../../../src/shared/api-call-log';

beforeEach(() => {
  mockFetch.mockReset();
  mockGetHeaders.mockClear();
  _resetApiCallLogsForTesting_ACU();
  __clearModelListCacheForTests_ACU();
  mockSettings.apiPresets = [];
  mockSettings.apiConfig = {};
  mockSettings.streamingEnabled = false;
});

describe('API 调用日志自动采集', () => {
  it('连接测试拒绝服务商返回的错误，即使状态码为 200，日志和提示均脱敏', async () => {
    mockFetch.mockResolvedValueOnce(new Response(JSON.stringify({
      type: 'error', error: { message: 'invalid credentials (Bearer short-secret)' },
    })));

    const result = await testApiConnection_ACU({
      url: 'https://api.anthropic.com/v1', model: 'claude-test',
      sendChannel: 'direct', customApiFormat: 'claude_messages',
    });

    expect(result).toMatchObject({ ok: false, error: 'API请求失败: invalid credentials (Bearer ***)' });
    const [entry] = getAllApiCallLogs_ACU();
    expect(entry).toMatchObject({ status: 'error', httpStatus: 200 });
    expect(JSON.stringify(entry)).not.toContain('short-secret');
  });

  it('数据库直接发送（非流式 Claude）：记录实际发给上游的请求体、原始回复、用量与脱敏标头', async () => {
    const claudeReply = {
      id: 'msg_direct_1',
      type: 'message',
      content: [{ type: 'text', text: '直连回复成功' }],
      usage: { input_tokens: 42, output_tokens: 18 },
    };
    mockFetch.mockResolvedValueOnce(new Response(JSON.stringify(claudeReply), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }));

    const body = buildCustomApiRequestBody_ACU(
      [{ role: 'system', content: '系统指令' }, { role: 'user', content: '你好' }],
      {
        url: 'https://api.anthropic.com/v1',
        apiKey: 'sk-ant-secret-key-999999999',
        model: 'claude-sonnet-4-5',
        max_tokens: 1000,
        sendChannel: 'direct',
        customApiFormat: 'claude_messages',
      },
      { sessionNamespace: 'table-fill', presetName: '直连Claude' },
    );

    const text = await postChatCompletion_ACU(body);
    expect(text).toBe('直连回复成功');

    const logs = getAllApiCallLogs_ACU();
    expect(logs).toHaveLength(1);
    const entry = logs[0];
    expect(entry.channel).toBe('direct');
    expect(entry.status).toBe('success');
    expect(entry.httpStatus).toBe(200);
    expect(entry.source).toBe('填表');
    expect(entry.presetName).toBe('直连Claude');
    expect(entry.format).toBe('claude_messages');
    expect(entry.url).toBe('https://api.anthropic.com/v1/messages');
    expect(entry.responseText).toBe('直连回复成功');
    expect(entry.responseRawText).toContain('msg_direct_1');
    expect(entry.usage).toEqual({ promptTokens: 42, completionTokens: 18 });
    expect(entry.requestMessages).toHaveLength(2);
    expect(entry.requestBodyText).toContain('"system"');
    expect(entry.requestBodyText).not.toContain('reverse_proxy');
    expect(JSON.stringify(entry)).not.toContain('sk-ant-secret-key-999999999');
    expect(entry.requestHeaders.find(h => h.name.toLowerCase() === 'x-api-key')?.value).toBe('***');
  });

  it('数据库直接发送（流式 SSE）：完整记录流式正文、思考内容、用量与 SSE 原文', async () => {
    const sse = [
      'data: {"choices":[{"delta":{"reasoning_content":"先想一下"}}]}',
      'data: {"choices":[{"delta":{"content":"你好，"}}]}',
      'data: {"choices":[{"delta":{"content":"世界"},"finish_reason":"stop"}]}',
      'data: {"choices":[],"usage":{"prompt_tokens":100,"completion_tokens":20}}',
      'data: [DONE]',
      '',
    ].join('\n');
    mockFetch.mockResolvedValueOnce(new Response(sse, {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream' },
    }));

    const body = buildCustomApiRequestBody_ACU(
      [{ role: 'user', content: '打个招呼' }],
      {
        url: 'https://api.example.com/v1',
        apiKey: 'sk-stream-secret-1234567890',
        model: 'gpt-5',
        streamingEnabled: true,
        sendChannel: 'direct',
        customApiFormat: 'openai_compat',
      },
      { sessionNamespace: 'plot', presetName: '剧情直连' },
    );

    const content = await postChatCompletion_ACU(body);
    expect(content).toBe('你好，世界');

    const [entry] = getAllApiCallLogs_ACU();
    expect(entry.channel).toBe('direct');
    expect(entry.stream).toBe(true);
    expect(entry.status).toBe('success');
    expect(entry.source).toBe('剧情推进');
    expect(entry.responseText).toBe('你好，世界');
    expect(entry.reasoningText).toBe('先想一下');
    expect(entry.responseRawText).toContain('data: [DONE]');
    expect(entry.usage).toEqual({ promptTokens: 100, completionTokens: 20 });
  });

  it('数据库直接发送（HTTP 401 与网络跨域失败）：分别记录错误状态、状态码与提示', async () => {
    mockFetch.mockResolvedValueOnce(new Response('{"error":{"message":"invalid key sk-leak-1234567890123456"}}', { status: 401 }));
    const res = await testApiConnection_ACU({
      url: 'https://api.example.com/v1',
      apiKey: 'sk-leak-1234567890123456',
      model: 'gpt-4',
      sendChannel: 'direct',
    });
    expect(res.ok).toBe(false);

    mockFetch.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    const res2 = await testApiConnection_ACU({
      url: 'https://cors-blocked.example.com/v1',
      apiKey: 'sk-cors-test',
      model: 'gpt-4',
      sendChannel: 'direct',
    });
    expect(res2.ok).toBe(false);

    const logs = getAllApiCallLogs_ACU();
    expect(logs).toHaveLength(2);
    expect(logs[0].source).toBe('连接测试');
    expect(logs[0].status).toBe('error');
    expect(logs[0].httpStatus).toBe(401);
    expect(JSON.stringify(logs[0])).not.toContain('sk-leak-1234567890123456');

    expect(logs[1].status).toBe('error');
    expect(logs[1].error).toContain('cors-blocked.example.com');
    expect(logs[1].error).toContain('经酒馆转接发送');
  });

  it('经酒馆转接发送同样被记录，并标注转发路由与脱敏代理密码', async () => {
    mockSettings.apiConfig = {
      url: 'https://relay.example.com/v1',
      apiKey: 'sk-tavern-relay-secret-123456',
      model: 'gpt-4o',
      sendChannel: 'tavern',
    };
    mockFetch.mockResolvedValueOnce(new Response(JSON.stringify({
      choices: [{ message: { content: '酒馆转接完成' } }],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }));

    const reply = await callAIWithPreset_ACU([{ role: 'user', content: '检查' }], '', undefined, null, { sessionNamespace: 'content-replace' });
    expect(reply).toBe('酒馆转接完成');

    const [entry] = getAllApiCallLogs_ACU();
    expect(entry.channel).toBe('tavern');
    expect(entry.proxyPath).toBe('/api/backends/chat-completions/generate');
    expect(entry.url).toBe('https://relay.example.com/v1');
    expect(entry.source).toBe('正文替换');
    expect(entry.status).toBe('success');
    expect(entry.responseText).toBe('酒馆转接完成');
    expect(JSON.stringify(entry)).not.toContain('sk-tavern-relay-secret-123456');
    expect(JSON.stringify(entry)).not.toContain('secret-host-csrf');
  });

  it('拉取模型列表、向量化与向量重排直连请求均写入 API 调用日志', async () => {
    mockFetch.mockResolvedValueOnce(new Response(JSON.stringify({
      data: [{ id: 'model-a' }, { id: 'model-b' }],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    const models = await fetchAvailableModels_ACU('https://models.example.com/v1', 'sk-model-key-1234567890', 'openai_compat', { sendChannel: 'direct', force: true });
    expect(models.success).toBe(true);

    mockFetch.mockResolvedValueOnce(new Response(JSON.stringify({
      data: [{ index: 0, embedding: [0.1, 0.2, 0.3] }],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    await createEmbeddings_ACU({
      endpoint: 'https://embed.example.com/v1/embeddings',
      apiKey: 'sk-embed-key-1234567890',
      model: 'text-embedding-3-small',
      input: ['测试文本'],
    });

    mockFetch.mockResolvedValueOnce(new Response(JSON.stringify({
      results: [{ index: 0, relevance_score: 0.91 }],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    await createRerankScores_ACU({
      endpoint: 'https://rerank.example.com/v1/rerank',
      apiKey: 'sk-rerank-key-1234567890',
      model: 'bge-reranker',
      query: '主角',
      documents: ['主角拿到长剑'],
    });

    const logs = getAllApiCallLogs_ACU();
    expect(logs.map(l => [l.kind, l.source, l.channel, l.status])).toEqual([
      ['models', '拉取模型', 'direct', 'success'],
      ['embedding', '向量化', 'direct', 'success'],
      ['rerank', '向量重排', 'direct', 'success'],
    ]);
    expect(logs[0].responseText).toContain('获取到 2 个模型');
    expect(logs[1].responseText).toContain('返回 1 条向量（维度 3）');
    expect(logs[2].responseText).toContain('返回 1 条重排评分');
    expect(JSON.stringify(logs)).not.toContain('sk-model-key-1234567890');
    expect(JSON.stringify(logs)).not.toContain('sk-embed-key-1234567890');
    expect(JSON.stringify(logs)).not.toContain('sk-rerank-key-1234567890');
  });
});
