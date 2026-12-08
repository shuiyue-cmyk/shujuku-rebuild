/**
 * shared/api-call-log.ts 单元测试：环形缓冲、状态流转、脱敏、持久化与来源映射。
 *
 * @vitest-environment jsdom
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  API_CALL_LOG_PERSIST_LIMIT_OPTIONS_ACU,
  DEFAULT_API_CALL_LOG_PERSIST_LIMIT_ACU,
  _resetApiCallLogsForTesting_ACU,
  clearApiCallLogs_ACU,
  finishApiCallLog_ACU,
  flushApiCallLogPersistence_ACU,
  getAllApiCallLogs_ACU,
  getApiCallLogCapacity_ACU,
  getApiCallLogCount_ACU,
  getApiCallLogPersistLimit_ACU,
  hydrateApiCallLogs_ACU,
  resolveApiCallSourceLabel_ACU,
  setApiCallLogPersistLimit_ACU,
  startApiCallLog_ACU,
  subscribeApiCallLogs_ACU,
  updateApiCallLog_ACU,
} from '../../src/shared/api-call-log';

beforeEach(() => {
  _resetApiCallLogsForTesting_ACU();
});

describe('api-call-log store', () => {
  it('记录开始→更新→完成全生命周期并触发订阅通知', () => {
    const listener = vi.fn();
    const unsub = subscribeApiCallLogs_ACU(listener);

    const id = startApiCallLog_ACU({
      channel: 'direct',
      kind: 'chat',
      source: '填表',
      presetName: '主力直连',
      model: 'claude-sonnet-4-5',
      format: 'claude_messages',
      stream: false,
      url: 'https://api.anthropic.com/v1/messages',
      requestMessages: [
        { role: 'system', content: '你是填表助手' },
        { role: 'user', content: '更新装备表' },
      ],
      requestBody: { model: 'claude-sonnet-4-5', messages: [{ role: 'user', content: '更新装备表' }] },
    });

    expect(getApiCallLogCount_ACU()).toBe(1);
    expect(getAllApiCallLogs_ACU()[0].status).toBe('pending');

    updateApiCallLog_ACU(id, { httpStatus: 200 });
    finishApiCallLog_ACU(id, {
      status: 'success',
      responseText: '已完成更新',
      responseRawText: '{"id":"msg_1","content":[{"type":"text","text":"已完成更新"}]}',
      usage: { promptTokens: 120, completionTokens: 35, cachedTokens: 60 },
    });

    const [entry] = getAllApiCallLogs_ACU();
    expect(entry.status).toBe('success');
    expect(entry.httpStatus).toBe(200);
    expect(entry.durationMs).toBeGreaterThanOrEqual(0);
    expect(entry.finishedAt).toBeGreaterThanOrEqual(entry.startedAt);
    expect(entry.responseText).toBe('已完成更新');
    expect(entry.usage).toEqual({ promptTokens: 120, completionTokens: 35, cachedTokens: 60 });
    expect(listener).toHaveBeenCalledTimes(3);

    clearApiCallLogs_ACU();
    expect(getApiCallLogCount_ACU()).toBe(0);
    expect(listener).toHaveBeenCalledTimes(4);
    unsub();
  });

  it('所有敏感凭据在请求头、URL、请求体、响应体与错误文案中均被彻底打码', () => {
    const id = startApiCallLog_ACU({
      channel: 'tavern',
      kind: 'chat',
      source: '剧情推进',
      model: 'gemini-3-pro',
      url: 'https://generativelanguage.googleapis.com/v1beta/models?key=AIzaSecretGeminiKey1234567890',
      requestHeaders: [
        ['Authorization', 'Bearer sk-super-secret-token-1234567890'],
        ['x-api-key', 'ant-secret-key-999'],
        ['x-goog-api-key', 'AIzaSecretGeminiKey1234567890'],
        ['X-CSRF-Token', 'csrf-secret-value'],
        ['x-opencode-session', 'session-uuid-1234'],
        ['Content-Type', 'application/json'],
      ],
      requestBody: {
        model: 'gemini-3-pro',
        proxy_password: 'sk-proxy-password-secret',
        custom_include_headers: 'Authorization: Bearer sk-header-secret-1234567890\nX-Custom: keep-me',
        custom_include_body: JSON.stringify({ api_key: 'inline-body-secret', top_k: 40 }),
      },
    });

    finishApiCallLog_ACU(id, {
      status: 'error',
      httpStatus: 401,
      responseRawText: 'Upstream echoed Authorization: Bearer sk-echoed-secret-1234567890 and ?key=AIzaEchoedKey12345678901234',
      error: 'API 请求失败: 401 sk-echoed-secret-1234567890',
    });

    const [entry] = getAllApiCallLogs_ACU();
    const serialized = JSON.stringify(entry);

    for (const secret of [
      'sk-super-secret-token-1234567890',
      'ant-secret-key-999',
      'AIzaSecretGeminiKey1234567890',
      'csrf-secret-value',
      'session-uuid-1234',
      'sk-proxy-password-secret',
      'sk-header-secret-1234567890',
      'inline-body-secret',
      'sk-echoed-secret-1234567890',
      'AIzaEchoedKey12345678901234',
    ]) {
      expect(serialized).not.toContain(secret);
    }

    expect(entry.requestHeaders.find(h => h.name === 'Authorization')?.value).toBe('Bearer ***');
    expect(entry.requestHeaders.find(h => h.name === 'x-api-key')?.value).toBe('***');
    expect(entry.requestHeaders.find(h => h.name === 'Content-Type')?.value).toBe('application/json');
    expect(entry.requestBodyText).toContain('X-Custom: keep-me');
    const parsedBody = JSON.parse(entry.requestBodyText!);
    expect(parsedBody.custom_include_body).toContain('"top_k":40');
    expect(parsedBody.proxy_password).toBe('***');
  });

  it('超过容量上限时按 FIFO 淘汰最旧记录', () => {
    const cap = getApiCallLogCapacity_ACU();
    for (let i = 0; i < cap + 15; i += 1) {
      startApiCallLog_ACU({
        channel: 'direct',
        kind: 'chat',
        source: '填表',
        model: `model-${i}`,
        url: `https://api.example.com/${i}`,
      });
    }
    const all = getAllApiCallLogs_ACU();
    expect(all.length).toBe(cap);
    expect(all[0].model).toBe('model-15');
    expect(all[all.length - 1].model).toBe(`model-${cap + 14}`);
  });

  it('保留首次采集的原始上游响应体，不被后续归一化结果覆盖', () => {
    const id = startApiCallLog_ACU({
      channel: 'direct',
      kind: 'chat',
      source: '填表',
      model: 'claude-3-7',
      url: 'https://api.anthropic.com/v1/messages',
    });
    finishApiCallLog_ACU(id, {
      status: 'success',
      httpStatus: 200,
      responseRawText: '{"type":"message","content":[{"type":"text","text":"raw-claude"}]}',
      responseText: 'raw-claude',
    });
    updateApiCallLog_ACU(id, {
      responseRawText: '{"choices":[{"message":{"content":"normalized"}}]}',
    });
    const [entry] = getAllApiCallLogs_ACU();
    expect(entry.responseRawText).toContain('raw-claude');
    expect(entry.responseRawText).not.toContain('normalized');
  });

  it('命名空间映射为可读功能名称', () => {
    expect(resolveApiCallSourceLabel_ACU('table-fill')).toBe('填表');
    expect(resolveApiCallSourceLabel_ACU('plot')).toBe('剧情推进');
    expect(resolveApiCallSourceLabel_ACU('cont-outline-abc123')).toBe('智能续写');
    expect(resolveApiCallSourceLabel_ACU('agent-decision')).toBe('Agent 决策');
    expect(resolveApiCallSourceLabel_ACU(undefined, '连接测试')).toBe('连接测试');
    expect(resolveApiCallSourceLabel_ACU('')).toBe('AI 调用');
  });
});

describe('api-call-log persistence', () => {
  it('支持 1 / 3 / 5 / 10 / 20 五档持久化条数，超出部分仅留内存并在刷新后只恢复最近 N 条', async () => {
    expect([...API_CALL_LOG_PERSIST_LIMIT_OPTIONS_ACU]).toEqual([1, 3, 5, 10, 20]);
    expect(getApiCallLogPersistLimit_ACU()).toBe(DEFAULT_API_CALL_LOG_PERSIST_LIMIT_ACU);
    expect(setApiCallLogPersistLimit_ACU(999)).toBe(DEFAULT_API_CALL_LOG_PERSIST_LIMIT_ACU);

    expect(setApiCallLogPersistLimit_ACU(3)).toBe(3);
    for (let i = 1; i <= 8; i += 1) {
      const id = startApiCallLog_ACU({
        channel: 'direct',
        kind: 'chat',
        source: '填表',
        model: `model-${i}`,
        url: `https://api.example.com/${i}`,
      });
      finishApiCallLog_ACU(id, { status: 'success', httpStatus: 200, responseText: `reply-${i}` });
    }
    await flushApiCallLogPersistence_ACU();

    // 内存中保留全部 8 条（超出持久条数的部分留在内存）
    expect(getAllApiCallLogs_ACU().map(e => e.model)).toEqual([
      'model-1', 'model-2', 'model-3', 'model-4', 'model-5', 'model-6', 'model-7', 'model-8',
    ]);

    // 模拟刷新页面（保留存储，清空内存）
    _resetApiCallLogsForTesting_ACU({ keepStorage: true });
    expect(getApiCallLogPersistLimit_ACU()).toBe(3);
    await hydrateApiCallLogs_ACU();
    expect(getAllApiCallLogs_ACU().map(e => e.model)).toEqual(['model-6', 'model-7', 'model-8']);

    // 调小到 1 条：内存仍保留当前 3 条，但持久化只保留最新 1 条
    setApiCallLogPersistLimit_ACU(1);
    await flushApiCallLogPersistence_ACU();
    expect(getAllApiCallLogs_ACU().map(e => e.model)).toEqual(['model-6', 'model-7', 'model-8']);

    _resetApiCallLogsForTesting_ACU({ keepStorage: true });
    expect(getApiCallLogPersistLimit_ACU()).toBe(1);
    await hydrateApiCallLogs_ACU();
    expect(getAllApiCallLogs_ACU().map(e => e.model)).toEqual(['model-8']);
  });

  it('刷新前未完成的 pending 记录恢复后收口为已取消，且清空操作同步清理本地存储', async () => {
    setApiCallLogPersistLimit_ACU(5);
    startApiCallLog_ACU({
      channel: 'direct',
      kind: 'chat',
      source: '智能续写',
      model: 'claude-sonnet-4-5',
      url: 'https://api.anthropic.com/v1/messages',
    });
    await flushApiCallLogPersistence_ACU();

    _resetApiCallLogsForTesting_ACU({ keepStorage: true });
    await hydrateApiCallLogs_ACU();
    const [restored] = getAllApiCallLogs_ACU();
    expect(restored.status).toBe('aborted');
    expect(restored.error).toContain('尚未完成');

    clearApiCallLogs_ACU();
    await flushApiCallLogPersistence_ACU();

    _resetApiCallLogsForTesting_ACU({ keepStorage: true });
    await hydrateApiCallLogs_ACU();
    expect(getAllApiCallLogs_ACU()).toEqual([]);
  });

  it('新会话尚未打开日志页就发新请求时，先合并旧持久记录再落盘，不覆盖历史', async () => {
    setApiCallLogPersistLimit_ACU(5);
    const oldId = startApiCallLog_ACU({
      channel: 'direct',
      kind: 'chat',
      source: '填表',
      model: 'old-model',
      url: 'https://api.example.com/old',
    });
    finishApiCallLog_ACU(oldId, { status: 'success', httpStatus: 200, responseText: 'old-ok' });
    await flushApiCallLogPersistence_ACU();

    // 模拟刷新后尚未手动 hydrate 就立即发起新请求
    _resetApiCallLogsForTesting_ACU({ keepStorage: true });
    const newId = startApiCallLog_ACU({
      channel: 'direct',
      kind: 'chat',
      source: '填表',
      model: 'new-model',
      url: 'https://api.example.com/new',
    });
    finishApiCallLog_ACU(newId, { status: 'success', httpStatus: 200, responseText: 'new-ok' });
    await flushApiCallLogPersistence_ACU();

    expect(getAllApiCallLogs_ACU().map(e => e.model)).toEqual(['old-model', 'new-model']);

    _resetApiCallLogsForTesting_ACU({ keepStorage: true });
    await hydrateApiCallLogs_ACU();
    expect(getAllApiCallLogs_ACU().map(e => e.model)).toEqual(['old-model', 'new-model']);
  });
});

describe('api-call-log 总字符预算与持久化防抖', () => {
  const fallbackKey = 'acu_api_call_log_entries_v1';

  it('总字符超预算时淘汰最旧条目并保留最新条目', () => {
    const bigText = 'x'.repeat(400_000);
    const ids: number[] = [];
    for (let i = 0; i < 40; i += 1) {
      const id = startApiCallLog_ACU({ channel: 'direct', kind: 'chat', source: '填表', model: `m-${i}`, url: 'https://api.example.com', requestBody: bigText });
      finishApiCallLog_ACU(id, { status: 'success', httpStatus: 200, responseText: bigText });
      ids.push(id);
    }
    const logs = getAllApiCallLogs_ACU();
    expect(logs.length).toBeLessThan(40);
    expect(logs.length).toBeGreaterThan(1);
    expect(logs[logs.length - 1].id).toBe(ids[ids.length - 1]);
    const total = logs.reduce((sum, e) => sum + (e.requestBodyText?.length ?? 0) + (e.responseText?.length ?? 0), 0);
    expect(total).toBeLessThanOrEqual(20_000_000);
  });

  it('小条目仍按容量 FIFO，不受字符预算影响', () => {
    const capacity = getApiCallLogCapacity_ACU();
    for (let i = 0; i < capacity + 5; i += 1) {
      startApiCallLog_ACU({ channel: 'direct', kind: 'chat', source: '填表', model: `m-${i}`, url: 'https://api.example.com' });
    }
    const logs = getAllApiCallLogs_ACU();
    expect(logs).toHaveLength(capacity);
    expect(logs[0].model).toBe('m-5');
  });

  it('持久化按 300ms 窗口合并，flush 立即落盘', async () => {
    vi.useFakeTimers();
    try {
      const setItem = vi.spyOn(Storage.prototype, 'setItem');
      const persistWrites = () => setItem.mock.calls.filter(([key]) => key === fallbackKey).length;

      const id = startApiCallLog_ACU({ channel: 'direct', kind: 'chat', source: '填表', model: 'm', url: 'https://api.example.com' });
      updateApiCallLog_ACU(id, { httpStatus: 200 });
      finishApiCallLog_ACU(id, { status: 'success', responseText: 'ok' });
      await vi.advanceTimersByTimeAsync(299);
      expect(persistWrites()).toBe(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(persistWrites()).toBe(1);

      updateApiCallLog_ACU(id, { responseText: 'later' });
      await flushApiCallLogPersistence_ACU();
      expect(persistWrites()).toBe(2);
      await vi.advanceTimersByTimeAsync(1000);
      expect(persistWrites()).toBe(2);
      setItem.mockRestore();
    } finally {
      vi.useRealTimers();
    }
  });

  it('清空优先于尚在防抖中的保存', async () => {
    startApiCallLog_ACU({ channel: 'direct', kind: 'chat', source: '填表', model: 'm', url: 'https://api.example.com' });
    await flushApiCallLogPersistence_ACU();
    expect(localStorage.getItem(fallbackKey)).not.toBeNull();

    updateApiCallLog_ACU(1, { httpStatus: 200 });
    clearApiCallLogs_ACU();
    await flushApiCallLogPersistence_ACU();
    expect(localStorage.getItem(fallbackKey)).toBeNull();
  });
});