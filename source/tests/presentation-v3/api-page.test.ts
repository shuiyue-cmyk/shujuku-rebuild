/**
 * API 页集成：预设选择/默认、草稿保存与当前聊天绑定、新建首个预设、加载模型探活参数、思考强度档位。
 *
 * @vitest-environment jsdom
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { byText, flush, mountV3 } from './v3-harness';

function createSettings(): any {
  return {
    apiMode: 'custom',
    apiConfig: { url: 'https://alpha.test', apiKey: '', model: 'ma', max_tokens: 1000, temperature: 0.7 },
    tavernProfile: '',
    streamingEnabled: false,
    apiPresets: [
      { name: 'alpha', apiMode: 'custom', apiConfig: { url: 'https://alpha.test', apiKey: '', model: 'ma', max_tokens: 1000, temperature: 0.7 } },
      { name: 'beta', apiMode: 'custom', apiConfig: { url: 'https://beta.test', apiKey: '', model: 'beta-model', max_tokens: 60000, temperature: 1 } },
    ],
    defaultApiPresetName: 'alpha',
    apiPresetBindingsByChat: { 'chat-v3': { presetName: 'beta', updatedAt: 1 } },
    tableApiPresetOverridesByName: {},
    contentOptimizationSettings: { apiPreset: '' },
  };
}

async function mountApiPage(
  settings = createSettings(),
  options?: { fetchImpl?: typeof fetch; chatId?: string; hostContext?: Record<string, unknown> },
) {
  const testConnection = vi.fn(async (): Promise<any> => ({ ok: true, latencyMs: 1234, model: 'draft-model', reply: '连接成功' }));
  if (options?.fetchImpl) {
    vi.stubGlobal('fetch', options.fetchImpl);
  }
  const ctx = await mountV3({
    settings,
    chatId: options?.chatId,
    hostContext: options?.hostContext,
    uiState: { router: { activePageId: 'api' } },
    onRuntimeReady: runtime => {
      vi.spyOn(runtime.services.ai, 'testConnection').mockImplementation(testConnection);
    },
  });
  cleanup = ctx.mount.__resetAcuV2MountForTests;
  const page = () => document.querySelector<HTMLElement>('[data-ub-main]')!;
  const input = (label: string) => page().querySelector<HTMLInputElement>(`[data-ub-row="${label}"] input`)!;
  return { ...ctx, testConnection, page, input };
}

function typeValue(el: HTMLInputElement, value: string): void {
  el.value = value;
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

let cleanup: (() => void) | null = null;
afterEach(() => {
  cleanup?.();
  cleanup = null;
  vi.unstubAllGlobals();
});

describe('API 页', () => {
  it('把其他服务的草稿端点改成 OpenCode Go 不会用旧密钥查用量', async () => {
    const meter = { status: 'ok', percent: 5, resetsAt: new Date().toISOString() };
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      usage: { rolling: meter, weekly: meter, monthly: meter },
    }), { status: 200 }));
    const settings = createSettings();
    settings.apiPresets[1].apiConfig.apiKey = 'previous-service-test-key';
    const { input, page } = await mountApiPage(settings, { fetchImpl: fetchMock });
    typeValue(input('端点（基础 URL）'), 'https://opencode.ai/zen/go/v1');
    await flush();
    await new Promise(resolve => setTimeout(resolve, 550));
    expect(fetchMock).not.toHaveBeenCalled();

    typeValue(input('API 密钥'), 'go-test-key');
    await flush();
    byText<HTMLButtonElement>('button', '保存当前预设', page())!.click();
    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(String(fetchMock.mock.calls[0]?.[0])).toBe('https://opencode.ai/inference/go/v1/usage');
      expect((fetchMock.mock.calls[0]?.[1] as RequestInit | undefined)?.headers).toMatchObject({
        Authorization: 'Bearer go-test-key',
      });
    });
  });

  it('改名后保存当前预设，并同步当前聊天绑定', { timeout: 60_000 }, async () => {
    const { page, input, settings } = await mountApiPage();
    typeValue(input('预设名称'), 'beta-renamed');
    await flush();
    const save = byText<HTMLButtonElement>('button', '保存当前预设', page())!;
    expect(save.disabled).toBe(false);
    save.click();
    await flush();
    expect(settings.apiPresets.some((preset: any) => preset.name === 'beta-renamed')).toBe(true);
    expect(settings.apiPresetBindingsByChat['chat-v3'].presetName).toBe('beta-renamed');
    expect(document.body.textContent).toContain('已保存当前 API 预设');
  });

  it('不合步进的数值（温度 0.73）也能保存：不交给浏览器原生校验去静默拦截', { timeout: 60_000 }, async () => {
    const { page, input, settings } = await mountApiPage();
    typeValue(input('温度'), '0.73');
    await flush();
    byText<HTMLButtonElement>('button', '保存当前预设', page())!.click();
    await flush();
    expect(settings.apiPresets.find((preset: any) => preset.name === 'beta').apiConfig.temperature).toBe(0.73);
  });

  it('预设选择器可切换当前聊天，点星标设为全局默认', { timeout: 60_000 }, async () => {
    const { page, settings } = await mountApiPage();
    const trigger = page().querySelector<HTMLButtonElement>('.ub-picker__trigger')!;
    trigger.click();
    await flush();
    byText<HTMLElement>('.ub-picker-panel__item', 'alpha')!.click();
    await flush();
    expect(settings.apiPresetBindingsByChat['chat-v3'].presetName).toBe('alpha');

    trigger.click();
    await flush();
    byText<HTMLElement>('.ub-picker-panel__item', 'beta')!.querySelector<HTMLButtonElement>('.ub-picker-panel__star')!.click();
    await flush();
    expect(settings.defaultApiPresetName).toBe('beta');
  });

  it('点「+」新建后再选回已保存的预设（含当前这个），下面的表单载入该预设内容', { timeout: 60_000 }, async () => {
    const { page, input } = await mountApiPage();
    page().querySelector<HTMLButtonElement>('button[title="新建预设"]')!.click();
    await flush();
    expect(input('预设名称').value).toBe('');
    // 新建状态下选择器不再显示旧预设名，免得看上去「已选中」却是空表单
    expect(page().querySelector('.ub-picker__trigger')!.textContent).not.toContain('beta');

    const trigger = page().querySelector<HTMLButtonElement>('.ub-picker__trigger')!;
    trigger.click();
    await flush();
    byText<HTMLElement>('.ub-picker-panel__item', 'beta')!.click();
    await flush();

    expect(input('预设名称').value).toBe('beta');
    expect(input('端点（基础 URL）').value).toBe('https://beta.test');
    expect(page().textContent).not.toContain('正在新建预设');
  });

  it('没有预设时给出提示；新建并保存第一个预设后自动选中', { timeout: 60_000 }, async () => {
    const empty = createSettings();
    empty.apiPresets = [];
    empty.defaultApiPresetName = '';
    empty.apiPresetBindingsByChat = {};
    const { page, input, settings } = await mountApiPage(empty);
    expect(page().textContent).toContain('暂无可用 API 预设');

    page().querySelector<HTMLButtonElement>('button[title="新建预设"]')!.click();
    await flush();
    typeValue(input('预设名称'), 'first-api');
    typeValue(input('端点（基础 URL）'), 'https://first.test');
    typeValue(page().querySelector<HTMLInputElement>('[data-ub-row="模型名"] input')!, 'first-model');
    await flush();
    byText<HTMLButtonElement>('button', '保存并选中预设', page())!.click();
    await flush();
    expect(settings.apiPresets.some((preset: any) => preset.name === 'first-api')).toBe(true);
    expect(settings.apiPresetBindingsByChat['chat-v3'].presetName).toBe('first-api');
    expect(document.body.textContent).toContain('已保存当前 API 预设');
  });

  it('「测试连接」用未保存的填写内容发测试，显示成功回复与耗时；失败时显示原因', { timeout: 60_000 }, async () => {
    const { page, input, testConnection, settings } = await mountApiPage();
    typeValue(input('模型名'), 'draft-model');
    await flush();
    byText<HTMLButtonElement>('button', '测试连接', page())!.click();
    await flush();
    expect(testConnection).toHaveBeenCalledTimes(1);
    expect((testConnection.mock.calls[0] as any[])[0]).toMatchObject({ endpoint: 'https://beta.test', model: 'draft-model' });
    expect(settings.apiPresets.find((preset: any) => preset.name === 'beta').apiConfig.model).toBe('beta-model');
    expect(page().textContent).toContain('连接成功（1.2 秒）：连接成功');

    testConnection.mockResolvedValueOnce({ ok: false, latencyMs: 300, error: 'API请求失败: 401 invalid key' });
    byText<HTMLButtonElement>('button', '测试连接', page())!.click();
    await flush();
    expect(page().textContent).toContain('连接失败（300 毫秒）：API请求失败: 401 invalid key');
  });

  it('测试连接在途时切到别的预设，迟到的结果不显示在新预设下', { timeout: 60_000 }, async () => {
    const { page, testConnection } = await mountApiPage();
    let resolveTest: ((value: any) => void) | null = null;
    testConnection.mockImplementationOnce(() => new Promise(resolve => { resolveTest = resolve; }));
    byText<HTMLButtonElement>('button', '测试连接', page())!.click();
    await flush();

    page().querySelector<HTMLButtonElement>('.ub-picker__trigger')!.click();
    await flush();
    byText<HTMLElement>('.ub-picker-panel__item', 'alpha')!.click();
    await flush();
    resolveTest?.({ ok: true, latencyMs: 20_000, reply: '这是 beta 端点的回复' });
    await flush();

    expect(page().textContent).not.toContain('这是 beta 端点的回复');
    expect(page().textContent).not.toContain('连接成功');
  });

  it('「加载模型」直接发送模式按草稿接口协议探活：customApiFormat 透传', { timeout: 60_000 }, async () => {
    const fetchModels = vi.fn(async () => new Response(JSON.stringify({ data: [{ id: 'm1' }] }), { status: 200 }));
    const settings = createSettings();
    settings.apiPresets[1].apiConfig.customApiFormat = 'claude_messages';
    settings.apiPresets[1].apiConfig.apiKey = 'sk-claude';
    settings.apiPresets[1].apiConfig.sendChannel = 'direct';
    const { page } = await mountApiPage(settings, { fetchImpl: fetchModels });
    byText<HTMLButtonElement>('button', '加载模型', page())!.click();
    await flush();
    expect(fetchModels).toHaveBeenCalledTimes(1);
    expect(String(fetchModels.mock.calls[0]?.[0])).toBe('https://beta.test/models');
    expect(Object.fromEntries(new Headers((fetchModels.mock.calls[0]?.[1] as RequestInit)?.headers).entries())).toMatchObject({
      'x-api-key': 'sk-claude',
      authorization: 'Bearer sk-claude',
      'anthropic-version': '2023-06-01',
      'anthropic-dangerous-direct-browser-access': 'true',
    });
  });

  it('「加载模型」经酒馆转接（默认）调用 /api/backends/chat-completions/status 并携带 TT 契约与 CSRF 头', { timeout: 60_000 }, async () => {
    const fetchModels = vi.fn(async () => new Response(JSON.stringify({ data: [{ id: 'tt-model-1' }, { id: 'tt-model-2' }] }), { status: 200 }));
    const settings = createSettings();
    settings.apiPresets[1].apiConfig.customApiFormat = 'claude_messages';
    settings.apiPresets[1].apiConfig.apiKey = 'sk-tt-claude';
    const { page } = await mountApiPage(settings, {
      fetchImpl: fetchModels,
      hostContext: { getRequestHeaders: () => ({ 'X-CSRF-Token': 'tt-status-csrf' }) },
    });
    byText<HTMLButtonElement>('button', '加载模型', page())!.click();
    await flush();

    expect(fetchModels).toHaveBeenCalledTimes(1);
    expect(String(fetchModels.mock.calls[0]?.[0])).toBe('/api/backends/chat-completions/status');
    const init = fetchModels.mock.calls[0]?.[1] as RequestInit;
    expect(init.method).toBe('POST');
    expect(init.headers).toMatchObject({
      'X-CSRF-Token': 'tt-status-csrf',
      'Content-Type': 'application/json',
    });
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    expect(body).toMatchObject({
      reverse_proxy: 'https://beta.test',
      proxy_password: 'sk-tt-claude',
      chat_completion_source: 'custom',
      custom_api_format: 'claude_messages',
      custom_url: '',
    });
    expect(String(body.custom_include_headers)).toContain('Authorization: Bearer sk-tt-claude');
    const select = page().querySelector('select[aria-label="模型列表"]');
    expect(select).not.toBeNull();
    expect(select?.textContent).toContain('tt-model-1');
    expect(select?.textContent).toContain('tt-model-2');
  });

  it('未打开聊天（chatId 为空）时新建并保存首个预设：自动设为默认并保持编辑态不回退空态', { timeout: 60_000 }, async () => {
    const empty = createSettings();
    empty.apiPresets = [];
    empty.defaultApiPresetName = '';
    empty.apiPresetBindingsByChat = {};
    const { page, input, settings } = await mountApiPage(empty, { chatId: '' });
    expect(page().textContent).toContain('暂无可用 API 预设');

    page().querySelector<HTMLButtonElement>('button[title="新建预设"]')!.click();
    await flush();
    typeValue(input('预设名称'), 'no-chat-first');
    typeValue(input('端点（基础 URL）'), 'https://first.example.com/v1');
    typeValue(input('API 密钥'), 'sk-first');
    typeValue(page().querySelector<HTMLInputElement>('[data-ub-row="模型名"] input')!, 'first-model');
    await flush();
    byText<HTMLButtonElement>('button', '保存并选中预设', page())!.click();
    await flush();

    expect(settings.apiPresets.some((preset: any) => preset.name === 'no-chat-first')).toBe(true);
    expect(settings.defaultApiPresetName).toBe('no-chat-first');
    expect(page().textContent).not.toContain('暂无可用 API 预设');
    expect(input('预设名称').value).toBe('no-chat-first');
    expect(input('端点（基础 URL）').value).toBe('https://first.example.com/v1');
    expect(page().querySelector<HTMLInputElement>('[data-ub-row="模型名"] input')!.value).toBe('first-model');
    expect(document.body.textContent).toContain('已保存当前 API 预设');
  });

  it('G02-03：加载模型后切预设 / 新建草稿，模型下拉不残留在新表单下', { timeout: 60_000 }, async () => {
    const fetchModels = vi.fn(async () => new Response(JSON.stringify({ data: [{ id: 'm1' }] }), { status: 200 }));
    const { page } = await mountApiPage(createSettings(), { fetchImpl: fetchModels });
    byText<HTMLButtonElement>('button', '加载模型', page())!.click();
    await flush();
    expect(page().querySelector('select[aria-label="模型列表"]')).not.toBeNull();

    // 切到 alpha：beta 端点加载出来的模型下拉必须整份清掉
    page().querySelector<HTMLButtonElement>('.ub-picker__trigger')!.click();
    await flush();
    byText<HTMLElement>('.ub-picker-panel__item', 'alpha')!.click();
    await flush();
    expect(page().textContent).not.toContain('m1');
    expect(page().querySelector('select[aria-label="模型列表"]')).toBeNull();

    // 切回 beta 重新加载后点「+」新建：新建草稿同样不沿用
    byText<HTMLButtonElement>('button', '加载模型', page())!.click();
    await flush();
    expect(page().querySelector('select[aria-label="模型列表"]')).not.toBeNull();
    page().querySelector<HTMLButtonElement>('button[title="新建预设"]')!.click();
    await flush();
    expect(page().querySelector('select[aria-label="模型列表"]')).toBeNull();
  });

  it('加载模型后改名保存：保存的还是这份内容，模型下拉保留', { timeout: 60_000 }, async () => {
    const fetchModels = vi.fn(async () => new Response(JSON.stringify({ data: [{ id: 'm1' }] }), { status: 200 }));
    const { page, input } = await mountApiPage(createSettings(), { fetchImpl: fetchModels });
    byText<HTMLButtonElement>('button', '加载模型', page())!.click();
    await flush();
    expect(page().querySelector('select[aria-label="模型列表"]')).not.toBeNull();

    typeValue(input('预设名称'), 'beta-renamed');
    await flush();
    byText<HTMLButtonElement>('button', '保存当前预设', page())!.click();
    await flush();
    expect(document.body.textContent).toContain('已保存当前 API 预设');
    expect(page().querySelector('select[aria-label="模型列表"]')).not.toBeNull();
  });

  it('G02-03：加载模型在途时切预设，迟到的模型列表不挂到新预设下', { timeout: 60_000 }, async () => {
    let resolveModels: ((value: Response) => void) | null = null;
    const fetchModels = vi.fn(() => new Promise<Response>(resolve => { resolveModels = resolve; }));
    const { page } = await mountApiPage(createSettings(), { fetchImpl: fetchModels });
    byText<HTMLButtonElement>('button', '加载模型', page())!.click();
    await flush();

    page().querySelector<HTMLButtonElement>('.ub-picker__trigger')!.click();
    await flush();
    byText<HTMLElement>('.ub-picker-panel__item', 'alpha')!.click();
    await flush();
    resolveModels?.(new Response(JSON.stringify({ data: [{ id: 'beta-only-model' }] }), { status: 200 }));
    await flush();

    expect(page().textContent).not.toContain('beta-only-model');
    expect(page().querySelector('select[aria-label="模型列表"]')).toBeNull();
  });

  it('G02-03：加载失败的报错文案同样不随预设切换残留', { timeout: 60_000 }, async () => {
    const fetchModels = vi.fn(async () => new Response('', { status: 501 }));
    const { page } = await mountApiPage(createSettings(), { fetchImpl: fetchModels });
    byText<HTMLButtonElement>('button', '加载模型', page())!.click();
    await flush();
    expect(page().textContent).toContain('HTTP 501');

    page().querySelector<HTMLButtonElement>('.ub-picker__trigger')!.click();
    await flush();
    byText<HTMLElement>('.ub-picker-panel__item', 'alpha')!.click();
    await flush();
    expect(page().textContent).not.toContain('HTTP 501');
  });

  it('未设置接口协议的旧预设直接发送探活回退 openai_compat', { timeout: 60_000 }, async () => {
    const fetchModels = vi.fn(async () => new Response(JSON.stringify({ data: [{ id: 'm1' }] }), { status: 200 }));
    const settings = createSettings();
    settings.apiPresets[1].apiConfig.apiKey = 'sk-oai';
    settings.apiPresets[1].apiConfig.sendChannel = 'direct';
    const { page } = await mountApiPage(settings, { fetchImpl: fetchModels });
    byText<HTMLButtonElement>('button', '加载模型', page())!.click();
    await flush();
    expect(String(fetchModels.mock.calls[0]?.[0])).toBe('https://beta.test/models');
    expect(Object.fromEntries(new Headers((fetchModels.mock.calls[0]?.[1] as RequestInit)?.headers).entries())).toMatchObject({
      authorization: 'Bearer sk-oai',
    });
  });

  it('经酒馆转接 /status 处理 cancelled、空列表、内嵌 error，不带客户端伪装头且写入 apiCallLogStore', async () => {
    const fetchModels = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ cancelled: true, data: [] }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ data: [] }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: { message: 'bad upstream' } }), { status: 200 }));
    const settings = createSettings();
    settings.apiPresets[1].apiConfig.apiKey = 'sk-status-test';
    settings.apiPresets[1].apiConfig.requestHeaders = 'User-Agent: claude-cli/2.1.0\nX-Spoof: 1';
    const { page, mount } = await mountApiPage(settings, {
      fetchImpl: fetchModels,
      hostContext: { getRequestHeaders: () => ({ 'X-CSRF-Token': 'csrf-status' }) },
    });
    const { getUiBridge } = await import('../../src/ui-bridge');
    const logStore = getUiBridge()!.apiCallLogStore;
    logStore.clear();

    // 1. cancelled === true
    byText<HTMLButtonElement>('button', '加载模型', page())!.click();
    await flush();
    expect(page().textContent).toContain('信任并连接');
    const firstBody = JSON.parse(String((fetchModels.mock.calls[0]?.[1] as RequestInit)?.body)) as Record<string, unknown>;
    expect(String(firstBody.custom_include_headers)).toBe('Authorization: Bearer sk-status-test');
    expect(String(firstBody.custom_include_headers)).not.toContain('User-Agent');
    expect(String(firstBody.custom_include_headers)).not.toContain('X-Spoof');

    // 2. empty model list
    byText<HTMLButtonElement>('button', '加载模型', page())!.click();
    await flush();
    expect(page().textContent).toContain('未能解析模型数据或列表为空。');

    // 3. embedded error in HTTP 200
    byText<HTMLButtonElement>('button', '加载模型', page())!.click();
    await flush();
    expect(page().textContent).toContain('bad upstream');

    const modelLogs = logStore.getEntries().filter(entry => entry.kind === 'models');
    expect(modelLogs).toHaveLength(3);
    expect(modelLogs.map(entry => entry.status)).toEqual(['aborted', 'error', 'error']);
    expect(JSON.stringify(modelLogs)).not.toContain('sk-status-test');
    expect(JSON.stringify(modelLogs)).not.toContain('csrf-status');
    void mount;
  });

  it('testConnectionForConfig 在 HTTP 200 但正文为空时给出思考占满提示并透传 publicServiceMode', async () => {
    const { page, testConnection } = await mountApiPage();
    testConnection.mockResolvedValueOnce({ ok: true, latencyMs: 500, model: 'thinking-model', reply: '' });
    byText<HTMLButtonElement>('button', '测试连接', page())!.click();
    await flush();
    expect(page().textContent).toContain('已接通，但模型没有返回正文');
    expect((testConnection.mock.calls[0] as any[])[0]).toMatchObject({ publicServiceMode: false });
  });

  describe('OpenCode Go 用量', () => {
    function goSettings(): any {
      const settings = createSettings();
      const beta = settings.apiPresets.find((preset: any) => preset.name === 'beta');
      beta.apiConfig.url = 'https://opencode.ai/zen/go/v1';
      beta.apiConfig.apiKey = 'oc_sk_test';
      return settings;
    }

    function usageBody(rollingPercent: number, weeklyStatus = 'ok'): any {
      return {
        usage: {
          rolling: { status: 'ok', percent: rollingPercent, resetsAt: '2026-11-09T15:04:53.000Z' },
          weekly: { status: weeklyStatus, percent: 64, resetsAt: '2026-11-16T00:00:00.000Z' },
          monthly: { status: 'ok', percent: 93, resetsAt: '2026-11-09T19:38:32.000Z' },
        },
      };
    }

    /** 地址 / 密钥变动后停手片刻才查（含打开页面载入预设那一下）。 */
    async function waitQuery(): Promise<void> {
      await flush();
      await new Promise(resolve => setTimeout(resolve, 700));
      await flush();
    }

    function usageRow(page: () => HTMLElement): HTMLElement | null {
      return page().querySelector<HTMLElement>('[data-ub-row="Go 用量"]');
    }

    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it('端点是 Go、填了密钥：显示三个周期的用量；一轮填表结束后刷新一次', { timeout: 60_000 }, async () => {
      const fetchMock = vi.fn()
        .mockResolvedValueOnce(new Response(JSON.stringify(usageBody(60)), { status: 200 }))
        .mockResolvedValueOnce(new Response(JSON.stringify(usageBody(72, 'rate-limited')), { status: 200 }));
      vi.stubGlobal('fetch', fetchMock);
      const { page } = await mountApiPage(goSettings());
      await waitQuery();

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(fetchMock.mock.calls[0][0]).toBe('https://opencode.ai/inference/go/v1/usage');
      const row = usageRow(page)!;
      expect(row).not.toBeNull();
      expect(row.textContent).toContain('5 小时');
      expect(row.textContent).toContain('60%');
      expect(row.textContent).toContain('本周');
      expect(row.textContent).toContain('本月');
      expect(row.textContent).toContain('93%');

      const { notifyTableFillRunEnded } = await import('../../src/ui-bridge');
      notifyTableFillRunEnded();
      await flush();

      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(usageRow(page)!.textContent).toContain('72%');
      expect(usageRow(page)!.textContent).toContain('已限流');
    });

    it('查询失败时在这一行说明原因', { timeout: 60_000 }, async () => {
      vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 403 })));
      const { page } = await mountApiPage(goSettings());
      await waitQuery();
      expect(usageRow(page)!.textContent).toContain('没有订阅 OpenCode Go');
    });

    it('不是 Go 端点或没填密钥时不显示、不查询', { timeout: 60_000 }, async () => {
      const fetchMock = vi.fn();
      vi.stubGlobal('fetch', fetchMock);
      const settings = goSettings();
      settings.apiPresets.find((preset: any) => preset.name === 'beta').apiConfig.apiKey = '';
      const { page, input } = await mountApiPage(settings);
      await waitQuery();
      expect(usageRow(page)).toBeNull();

      typeValue(input('端点（基础 URL）'), 'https://opencode.ai/zen/v1');
      typeValue(input('API 密钥'), 'oc_sk_test');
      await waitQuery();
      expect(usageRow(page)).toBeNull();
      expect(fetchMock).not.toHaveBeenCalled();

      const { notifyTableFillRunEnded } = await import('../../src/ui-bridge');
      notifyTableFillRunEnded();
      await flush();
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('查询在途时切到别的预设：旧预设迟到的结果不显示', { timeout: 60_000 }, async () => {
      let resolveFirst: ((value: Response) => void) | null = null;
      const fetchMock = vi.fn()
        .mockImplementationOnce(() => new Promise<Response>(resolve => { resolveFirst = resolve; }))
        .mockImplementation(async () => new Response(JSON.stringify(usageBody(11)), { status: 200 }));
      vi.stubGlobal('fetch', fetchMock);
      const settings = goSettings();
      const alpha = settings.apiPresets.find((preset: any) => preset.name === 'alpha');
      alpha.apiConfig.url = 'https://opencode.ai/zen/go/v1';
      alpha.apiConfig.apiKey = 'oc_sk_alpha';
      const { page } = await mountApiPage(settings);
      await waitQuery();
      expect(fetchMock).toHaveBeenCalledTimes(1);

      page().querySelector<HTMLButtonElement>('.ub-picker__trigger')!.click();
      await flush();
      byText<HTMLElement>('.ub-picker-panel__item', 'alpha')!.click();
      await waitQuery();
      expect(usageRow(page)!.textContent).toContain('11%');

      resolveFirst!(new Response(JSON.stringify(usageBody(60)), { status: 200 }));
      await flush();
      expect(usageRow(page)!.textContent).toContain('11%');
      expect(usageRow(page)!.textContent).not.toContain('60%');
    });

    it('改了密钥：保存前不查询新密钥', { timeout: 60_000 }, async () => {
      const fetchMock = vi.fn(async () => new Response(JSON.stringify(usageBody(60)), { status: 200 }));
      vi.stubGlobal('fetch', fetchMock);
      const { page, input } = await mountApiPage(goSettings());
      await waitQuery();
      expect(usageRow(page)!.textContent).toContain('60%');

      typeValue(input('API 密钥'), 'oc_sk_other');
      await flush();
      expect(usageRow(page)).toBeNull();
      await waitQuery();
      expect(fetchMock).toHaveBeenCalledTimes(1);

      byText<HTMLButtonElement>('button', '保存当前预设', page())!.click();
      await waitQuery();
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect((fetchMock.mock.calls[1] as any[])[1].headers.Authorization).toBe('Bearer oc_sk_other');
    });
  });

  describe('附加提示词（API 页最下方，多选下拉样式，默认不附加，按预设独立保存）', () => {
    const triggerOf = (page: () => HTMLElement, label: string) =>
      page().querySelector<HTMLButtonElement>(`button.ub-mselect__trigger[aria-label="${label}"]`)!;
    const portal = () => document.querySelector<HTMLElement>('#ub-portal')!;

    it('位于表单最下方，默认不附加；每条提示词独立多选目标，按预设保存与切换回显', { timeout: 60_000 }, async () => {
      const { page, settings } = await mountApiPage();

      // 位于表单最下方（最后一个 section），采用多选下拉而非开关
      const formSections = [...page().querySelectorAll<HTMLElement>('form > section[data-ub-section]')];
      expect(formSections.at(-1)?.dataset.ubSection).toBe('api-extra-prompts');
      expect(page().querySelector('[data-ub-section="api-extra-prompts"] [role="switch"]')).toBeNull();

      // 默认均为「不附加」
      expect(triggerOf(page, '执行边界提示词').textContent?.trim()).toBe('不附加');
      expect(triggerOf(page, '安全审查提示词').textContent?.trim()).toBe('不附加');

      // 为执行边界提示词选择「填表」
      triggerOf(page, '执行边界提示词').click();
      await flush();
      portal().querySelector<HTMLElement>('[data-mselect-value="fill"]')!.click();
      await flush();
      byText<HTMLButtonElement>('button', '完成', portal())!.click();
      await flush();
      expect(triggerOf(page, '执行边界提示词').textContent?.trim()).toBe('填表');

      // 为安全审查提示词多选「剧情推进」「智能续写」「Agent」
      triggerOf(page, '安全审查提示词').click();
      await flush();
      portal().querySelector<HTMLElement>('[data-mselect-value="plot"]')!.click();
      portal().querySelector<HTMLElement>('[data-mselect-value="continuation"]')!.click();
      await flush();
      expect(triggerOf(page, '安全审查提示词').textContent?.trim()).toBe('剧情推进、智能续写');
      portal().querySelector<HTMLElement>('[data-mselect-value="agent"]')!.click();
      await flush();
      expect(triggerOf(page, '安全审查提示词').textContent?.trim()).toBe('剧情推进、智能续写 等 3 项');
      // 点「不附加」清空再重新只选剧情推进与智能续写
      portal().querySelector<HTMLElement>('[data-mselect-clear]')!.click();
      await flush();
      expect(triggerOf(page, '安全审查提示词').textContent?.trim()).toBe('不附加');
      portal().querySelector<HTMLElement>('[data-mselect-value="plot"]')!.click();
      portal().querySelector<HTMLElement>('[data-mselect-value="continuation"]')!.click();
      await flush();
      byText<HTMLButtonElement>('button', '完成', portal())!.click();
      await flush();

      // 保存到当前预设 beta，并同步到当前运行配置
      byText<HTMLButtonElement>('button', '保存当前预设', page())!.click();
      await flush();
      const savedBeta = settings.apiPresets.find((p: any) => p.name === 'beta');
      expect(savedBeta.apiConfig.extraPrompts.scopeGuard.fill).toBe(true);
      expect(savedBeta.apiConfig.extraPrompts.scopeGuard.plot).toBe(false);
      expect(savedBeta.apiConfig.extraPrompts.safetyReview.fill).toBe(false);
      expect(savedBeta.apiConfig.extraPrompts.safetyReview.plot).toBe(true);
      expect(savedBeta.apiConfig.extraPrompts.safetyReview.continuation).toBe(true);
      expect(settings.apiConfig.extraPrompts).toEqual(savedBeta.apiConfig.extraPrompts);

      // 切到预设 alpha：alpha 保持自己独立的「不附加」状态
      page().querySelector<HTMLButtonElement>('.ub-picker__trigger')!.click();
      await flush();
      byText<HTMLElement>('.ub-picker-panel__item', 'alpha')!.click();
      await flush();
      expect(triggerOf(page, '执行边界提示词').textContent?.trim()).toBe('不附加');
      expect(triggerOf(page, '安全审查提示词').textContent?.trim()).toBe('不附加');

      // 切回预设 beta：完整回显已保存的各提示词目标
      page().querySelector<HTMLButtonElement>('.ub-picker__trigger')!.click();
      await flush();
      byText<HTMLElement>('.ub-picker-panel__item', 'beta')!.click();
      await flush();
      expect(triggerOf(page, '执行边界提示词').textContent?.trim()).toBe('填表');
      expect(triggerOf(page, '安全审查提示词').textContent?.trim()).toBe('剧情推进、智能续写');
    });
  });

  describe('并发限制', () => {
    it('留空保存不写入 maxConcurrency 键；正整数正常保存与回显；非法值阻止保存并提示', { timeout: 60_000 }, async () => {
      const { page, input, settings } = await mountApiPage();

      const concurrencyInput = input('并发限制');
      expect(concurrencyInput).toBeTruthy();
      expect(concurrencyInput.placeholder).toBe('不限制');
      expect(concurrencyInput.value).toBe('');

      // 留空保存（改一下温度触发 dirty）
      typeValue(input('温度'), '0.9');
      await flush();
      byText<HTMLButtonElement>('button', '保存当前预设', page())!.click();
      await flush();
      const savedEmpty = settings.apiPresets.find((p: any) => p.name === 'beta');
      expect('maxConcurrency' in savedEmpty.apiConfig).toBe(false);

      // 非法值 0 / 1.5 / -2 均阻止保存并提示
      for (const bad of ['0', '1.5', '-2']) {
        typeValue(input('并发限制'), bad);
        await flush();
        byText<HTMLButtonElement>('button', '保存当前预设', page())!.click();
        await flush();
        expect(page().textContent).toContain('并发限制必须为正整数，或留空表示不限制。');
        expect('maxConcurrency' in settings.apiPresets.find((p: any) => p.name === 'beta').apiConfig).toBe(false);
      }

      // 正整数保存并持久化，切预设再切回完整回显
      typeValue(input('并发限制'), '4');
      await flush();
      byText<HTMLButtonElement>('button', '保存当前预设', page())!.click();
      await flush();
      expect(settings.apiPresets.find((p: any) => p.name === 'beta').apiConfig.maxConcurrency).toBe(4);
      expect(settings.apiConfig.maxConcurrency).toBe(4);

      page().querySelector<HTMLButtonElement>('.ub-picker__trigger')!.click();
      await flush();
      byText<HTMLElement>('.ub-picker-panel__item', 'alpha')!.click();
      await flush();
      expect(input('并发限制').value).toBe('');

      page().querySelector<HTMLButtonElement>('.ub-picker__trigger')!.click();
      await flush();
      byText<HTMLElement>('.ub-picker-panel__item', 'beta')!.click();
      await flush();
      expect(input('并发限制').value).toBe('4');
    });
  });
});
