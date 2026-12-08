/**
 * 高级工具页「API 调用日志」集成测试：列表展示、筛选、详情抽屉、导出与清空。
 *
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flush, mountV3 } from './v3-harness';

let cleanup: (() => void) | null = null;

beforeEach(() => {
  localStorage.clear();
  vi.restoreAllMocks();
});

afterEach(() => {
  cleanup?.();
  cleanup = null;
  vi.unstubAllGlobals();
});

async function mountAdvancedToolsWithApiLogs() {
  const ctx = await mountV3({
    uiState: { router: { activePageId: 'advanced-tools' } },
  });
  cleanup = () => ctx.mount.__resetAcuV2MountForTests();

  const apiCallLog = await import('../../src/shared/api-call-log');
  apiCallLog.clearApiCallLogs_ACU();

  const id1 = apiCallLog.startApiCallLog_ACU({
    channel: 'tavern',
    kind: 'chat',
    source: '剧情推进',
    presetName: '转接预设',
    model: 'gpt-4o',
    format: 'openai_compat',
    stream: false,
    url: 'https://relay.example.com/v1',
    proxyPath: '/api/backends/chat-completions/generate',
    requestHeaders: [['Authorization', 'Bearer sk-tavern-secret-1234567890']],
    requestMessages: [{ role: 'user', content: '推进下一章剧情' }],
    requestBody: { model: 'gpt-4o', proxy_password: 'sk-tavern-secret-1234567890' },
  });
  apiCallLog.finishApiCallLog_ACU(id1, {
    status: 'success',
    httpStatus: 200,
    responseText: '下一章剧情大纲已生成',
    responseRawText: '{"choices":[{"message":{"content":"下一章剧情大纲已生成"}}]}',
    usage: { promptTokens: 500, completionTokens: 120 },
  });

  const id2 = apiCallLog.startApiCallLog_ACU({
    channel: 'direct',
    kind: 'chat',
    source: '填表',
    presetName: '直连Claude',
    model: 'claude-sonnet-4-5',
    format: 'claude_messages',
    stream: true,
    url: 'https://api.anthropic.com/v1/messages',
    requestHeaders: [
      ['x-api-key', 'sk-ant-direct-secret-999999'],
      ['anthropic-version', '2023-06-01'],
    ],
    requestMessages: [
      { role: 'system', content: '你是表格更新助手' },
      { role: 'user', content: '把背包里的长剑数量加一' },
    ],
    requestBody: { model: 'claude-sonnet-4-5', max_tokens: 2000 },
  });
  apiCallLog.finishApiCallLog_ACU(id2, {
    status: 'error',
    httpStatus: 401,
    responseRawText: '{"error":{"message":"invalid x-api-key"}}',
    error: 'API请求失败: 401 invalid x-api-key',
  });

  await flush(6);
  // 等待 rAF 批处理刷新列表
  await new Promise(resolve => setTimeout(resolve, 40));
  await flush(4);
  return { ...ctx, apiCallLog };
}

function section(): HTMLElement {
  const el = document.querySelector<HTMLElement>('#at-api-logs');
  expect(el).not.toBeNull();
  return el!;
}

describe('AdvancedToolsPage API 调用日志', () => {
  it('展示直连与酒馆转接记录，并支持按发送方式、状态、功能与关键词筛选', async () => {
    const { errors } = await mountAdvancedToolsWithApiLogs();
    expect(errors).toEqual([]);

    const root = section();
    expect(root.textContent).toContain('API 调用日志');
    expect(root.textContent).toContain('共 2 条');
    expect(root.textContent).toContain('直连 1 条');

    const items = () => Array.from(root.querySelectorAll<HTMLButtonElement>('.ub-acl__item'));
    expect(items()).toHaveLength(2);
    // 最新记录排在最前
    expect(items()[0].textContent).toContain('claude-sonnet-4-5');
    expect(items()[0].textContent).toContain('直连');
    expect(items()[0].textContent).toContain('失败 401');
    expect(items()[1].textContent).toContain('gpt-4o');
    expect(items()[1].textContent).toContain('酒馆转接');

    // 按发送方式筛选「数据库直接发送」
    const channelSelect = root.querySelector<HTMLSelectElement>('select[aria-label="发送方式"]')!;
    channelSelect.value = 'direct';
    channelSelect.dispatchEvent(new Event('change', { bubbles: true }));
    await flush();
    expect(items()).toHaveLength(1);
    expect(items()[0].textContent).toContain('claude-sonnet-4-5');

    // 切回全部，按关键词搜回复内容
    channelSelect.value = 'all';
    channelSelect.dispatchEvent(new Event('change', { bubbles: true }));
    const search = root.querySelector<HTMLInputElement>('input[aria-label="搜索 API 调用日志"]')!;
    search.value = '剧情大纲';
    search.dispatchEvent(new Event('input', { bubbles: true }));
    await new Promise(resolve => setTimeout(resolve, 180));
    await flush();
    expect(items()).toHaveLength(1);
    expect(items()[0].textContent).toContain('gpt-4o');
  });

  it('点击记录打开详情抽屉，可切换回复/提示词/原始请求/原始响应且密钥已打码', async () => {
    await mountAdvancedToolsWithApiLogs();
    const root = section();
    const firstItem = root.querySelector<HTMLButtonElement>('.ub-acl__item')!;
    firstItem.click();
    await flush();

    const sheet = document.querySelector<HTMLElement>('.ub-sheet');
    expect(sheet).not.toBeNull();
    expect(sheet!.textContent).toContain('填表 · claude-sonnet-4-5');
    expect(sheet!.textContent).toContain('数据库直接发送');
    expect(sheet!.textContent).toContain('API请求失败: 401 invalid x-api-key');

    const clickTab = async (label: string) => {
      const btn = Array.from(sheet!.querySelectorAll<HTMLButtonElement>('[aria-label="调用详情视图"] button'))
        .find(el => el.textContent?.includes(label));
      expect(btn).not.toBeUndefined();
      btn!.click();
      await flush();
    };

    await clickTab('提示词');
    expect(sheet!.textContent).toContain('你是表格更新助手');
    expect(sheet!.textContent).toContain('把背包里的长剑数量加一');

    await clickTab('原始请求');
    expect(sheet!.textContent).toContain('x-api-key:');
    expect(sheet!.textContent).toContain('***');
    expect(sheet!.textContent).not.toContain('sk-ant-direct-secret-999999');
    expect(sheet!.textContent).toContain('anthropic-version:');
    expect(sheet!.textContent).toContain('2023-06-01');

    await clickTab('原始响应');
    expect(sheet!.textContent).toContain('invalid x-api-key');
  });

  it('导出与清空功能正常工作', async () => {
    await mountAdvancedToolsWithApiLogs();
    const root = section();

    let exportedPayload = '';
    const OrigBlob = globalThis.Blob;
    (globalThis as any).Blob = class {
      constructor(parts: any[]) { exportedPayload = String(parts[0]); }
    };
    const origCreate = URL.createObjectURL;
    URL.createObjectURL = vi.fn(() => 'blob:api-log-export');
    URL.revokeObjectURL = vi.fn();
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);

    try {
      const exportBtn = Array.from(root.querySelectorAll<HTMLButtonElement>('button'))
        .find(el => el.textContent?.trim() === '导出')!;
      exportBtn.click();
      await flush();
    } finally {
      (globalThis as any).Blob = OrigBlob;
      URL.createObjectURL = origCreate;
    }

    const parsed = JSON.parse(exportedPayload);
    expect(parsed.count).toBe(2);
    expect(exportedPayload).not.toContain('sk-ant-direct-secret-999999');
    expect(exportedPayload).not.toContain('sk-tavern-secret-1234567890');

    const clearBtn = Array.from(root.querySelectorAll<HTMLButtonElement>('button'))
      .find(el => el.textContent?.trim() === '清空')!;
    clearBtn.click();
    await flush();

    expect(root.textContent).toContain('共 0 条');
    expect(root.textContent).toContain('暂无 API 调用记录');
  });

  it('可切换持久保存条数（1 / 3 / 5 / 10 / 20）并即时持久化偏好与最近 N 条', async () => {
    const { apiCallLog } = await mountAdvancedToolsWithApiLogs();
    const root = section();

    const persistSelect = root.querySelector<HTMLSelectElement>('select[aria-label="持久保存条数"]');
    expect(persistSelect).not.toBeNull();
    expect(Array.from(persistSelect!.options).map(o => o.value)).toEqual(['1', '3', '5', '10', '20']);
    expect(persistSelect!.value).toBe('5');

    persistSelect!.value = '1';
    persistSelect!.dispatchEvent(new Event('change', { bubbles: true }));
    await flush();
    await apiCallLog.flushApiCallLogPersistence_ACU();

    expect(apiCallLog.getApiCallLogPersistLimit_ACU()).toBe(1);
    expect(root.textContent).toContain('最近 1 条会持久保存');
    // 内存中原有 2 条仍完整保留
    expect(root.querySelectorAll('.ub-acl__item')).toHaveLength(2);
  });
});
