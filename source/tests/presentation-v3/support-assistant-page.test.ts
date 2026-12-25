/**
 * AI 客服页面：高手模式独立入口、基础模式同列入口、Agent 按需查知识库与脱敏诊断交互测试。
 *
 * @vitest-environment jsdom
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { byText, createV3Settings, flush, mountV3 } from './v3-harness';

describe('AI 客服 · 高手模式独立入口与基础模式同列入口', () => {
  afterEach(async () => {
    vi.restoreAllMocks();
    const mount = await import('../../src/presentation-v2/bootstrap/mount');
    mount.__resetAcuV2MountForTests();
  });

  it('高手模式侧栏展示「AI 客服」独立入口，Agent 按需调阅知识库并返回回复', async () => {
    const settings = createV3Settings();
    const ctx = await mountV3({ settings });
    const spy = vi.spyOn(ctx.runtime.services.ai, 'complete').mockImplementation(async () => {
      if (spy.mock.calls.length === 1) {
        return {
          content: '<kb_lookup>table-fill-modes</kb_lookup>',
          model: 'gpt-4',
          protocol: 'openai',
          durationMs: 12,
          logId: 'support-1',
        };
      }
      return {
        content: '请检查填表工作台的自动更新开关与触发间隔。',
        model: 'gpt-4',
        protocol: 'openai',
        durationMs: 15,
        logId: 'support-2',
      };
    });

    const navBtn = document.querySelector<HTMLElement>('.ub-nav__item[data-page-id="ai-support"]');
    expect(navBtn).not.toBeNull();
    expect(navBtn?.textContent).toContain('AI 客服');

    ctx.router.setActivePage('ai-support');
    await flush();

    // 开启附带脱敏诊断开关
    const diagSwitch = document.querySelector<HTMLButtonElement>('button[role="switch"][aria-label="附带脱敏诊断与最近报错"]');
    expect(diagSwitch).not.toBeNull();
    expect(diagSwitch?.getAttribute('aria-checked')).toBe('false');
    diagSwitch!.click();
    await flush();
    expect(diagSwitch?.getAttribute('aria-checked')).toBe('true');

    // 通过快捷提问发送问题
    const chip = byText<HTMLButtonElement>('.ub-support__chip', '发完消息没有自动填表');
    expect(chip).not.toBeNull();
    chip!.click();
    await flush(6);

    expect(spy).toHaveBeenCalledTimes(2);
    const firstReq = spy.mock.calls[0]![0];
    expect(firstReq.messages[0]!.content).toContain('回复遵循 JPL Publication 95-9(NASA-CR-198884)');
    expect(document.body.textContent).toContain('请检查填表工作台的自动更新开关与触发间隔。');
    expect(document.body.textContent).toContain('Agent 按需查阅专题');
    expect(document.body.textContent).toContain('Auto, Manual & Group Fill / Catch-Up');
    expect(document.body.textContent).toContain('已带脱敏诊断');
    expect(ctx.errors).toEqual([]);
  });

  it('基础模式侧栏与基础配置同列显示 AI 客服独立入口，点击可进入', async () => {
    const settings = createV3Settings();
    const ctx = await mountV3({
      settings,
      uiState: {
        uiMode: { mode: 'basic' },
        router: { activePageId: 'basic-config' },
      },
    });
    await flush();

    const navItems = Array.from(document.querySelectorAll<HTMLElement>('.ub-rail .ub-nav__item'));
    expect(navItems.map(el => el.getAttribute('data-page-id'))).toEqual(['basic-config', 'ai-support']);
    expect(ctx.router.visiblePagesByGroup.overview.map(p => p.id)).toEqual(['basic-config', 'ai-support']);

    navItems[1].click();
    await flush();
    expect(ctx.router.activePageId).toBe('ai-support');
    expect(document.body.textContent).toContain('AI 客服');
    expect(ctx.errors).toEqual([]);
  });

  it('fetchCustomModels honors sendChannel tavern via proxy status POST and falls back to direct GET with anthropic header', async () => {
    const settings = createV3Settings();
    const ctx = await mountV3({ settings });
    vi.spyOn(ctx.runtime.services.host, 'getRequestHeaders').mockReturnValue({
      'X-CSRF-Token': 'csrf-123',
    });

    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const target = String(url);
      if (target === '/api/backends/chat-completions/status') {
        expect(init?.method).toBe('POST');
        return new Response(JSON.stringify({ data: [{ id: 'gpt-4o-mini' }] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ data: [{ id: 'claude-sonnet-4' }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    try {
      const { useSupportAssistantStore } = await import('../../src/presentation-v2/stores/support-assistant-store');
      const store = useSupportAssistantStore();

      // Default sendChannel === 'tavern'
      store.updateCustomApiConfig({
        url: 'https://api.example.com/v1',
        apiKey: 'sk-test-key',
        customApiFormat: 'openai_compat',
        sendChannel: 'tavern',
        model: '',
      });
      await store.fetchCustomModels();

      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [tavernUrl, tavernInit] = fetchMock.mock.calls[0]!;
      expect(String(tavernUrl)).toBe('/api/backends/chat-completions/status');
      expect((tavernInit?.headers as Record<string, string>)['X-CSRF-Token']).toBe('csrf-123');
      const body = JSON.parse(String(tavernInit?.body)) as Record<string, unknown>;
      expect(body.chat_completion_source).toBe('custom');
      expect(body.custom_api_format).toBe('openai_compat');
      expect(body.reverse_proxy).toBe('https://api.example.com/v1');
      expect(store.fetchedModels).toEqual(['gpt-4o-mini']);

      // Direct channel with Claude format sends anthropic-dangerous-direct-browser-access header
      store.updateCustomApiConfig({
        url: 'https://api.anthropic.com/v1',
        apiKey: 'sk-ant-test',
        customApiFormat: 'claude_messages',
        sendChannel: 'direct',
        model: '',
      });
      await store.fetchCustomModels();

      expect(fetchMock).toHaveBeenCalledTimes(2);
      const [directUrl, directInit] = fetchMock.mock.calls[1]!;
      expect(String(directUrl)).toBe('https://api.anthropic.com/v1/models');
      expect(directInit?.method).toBe('GET');
      const directHeaders = directInit?.headers as Record<string, string>;
      expect(directHeaders['anthropic-dangerous-direct-browser-access']).toBe('true');
      expect(directHeaders['x-api-key']).toBe('sk-ant-test');
      expect(store.fetchedModels).toEqual(['claude-sonnet-4']);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
