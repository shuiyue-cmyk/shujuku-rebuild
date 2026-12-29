/**
 * API 页集成：预设选择/默认、草稿保存与当前聊天绑定、新建首个预设、加载模型探活参数、思考强度档位。
 *
 * @vitest-environment jsdom
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { byText, flush, mountV3, STORAGE_KEY } from './v3-harness';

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

async function mountApiPage(settings = createSettings()) {
  const fetchModels = vi.fn(async () => ({ success: true, models: ['m1'] }));
  const testConnection = vi.fn(async (): Promise<any> => ({ ok: true, elapsedMs: 1234, reply: '连接成功' }));
  vi.doMock('../../src/service/ai/ai-service', async () => {
    const actual = await vi.importActual<any>('../../src/service/ai/ai-service');
    return { ...actual, getConnectionManagerProfiles_ACU: () => [], fetchAvailableModels_ACU: fetchModels, testApiConnection_ACU: testConnection };
  });
  const ctx = await mountV3({ settings, uiState: { router: { activePageId: 'api' } } });
  cleanup = ctx.mount.__resetAcuV2MountForTests;
  const page = () => document.querySelector<HTMLElement>('[data-ub-main]')!;
  const input = (label: string) => page().querySelector<HTMLInputElement>(`[data-ub-row="${label}"] input`)!;
  return { ...ctx, fetchModels, testConnection, page, input };
}

function typeValue(el: HTMLInputElement, value: string): void {
  el.value = value;
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

let cleanup: (() => void) | null = null;
afterEach(() => {
  cleanup?.();
  cleanup = null;
  vi.doUnmock('../../src/service/ai/ai-service');
  vi.doUnmock('../../src/service/ai/opencode-go-usage');
});

describe('API 页', () => {
  it('默认精简说明，保留计费提醒，显示说明时保留草稿并记住偏好', async () => {
    const { page, input } = await mountApiPage();
    const connection = page().querySelector('#api-connection')!;
    expect(page().querySelector('.ub-page__lead')).toBeNull();
    expect(connection.querySelector('[data-ub-row="发送方式"] .ub-row__hint')).toBeNull();
    expect(connection.querySelector('[data-ub-row="决策模型"]')!.textContent?.trim()).toBe('决策模型');
    expect(connection.textContent).toContain('计费');
    expect(page().querySelector('.ub-api__savebar')).toBeNull();
    typeValue(input('预设名称'), '草稿');
    document.querySelector<HTMLButtonElement>('.ub-rail button[title="外观与界面"]')!.click();
    await flush();
    const toggle = document.querySelector<HTMLButtonElement>('[role="switch"][aria-label="显示操作说明"]')!;
    toggle.click();
    await flush();
    expect(connection.querySelector('[data-ub-row="发送方式"] .ub-row__hint')).not.toBeNull();
    expect(input('预设名称').value).toBe('草稿');
    expect(page().querySelector('.ub-api__savebar')).not.toBeNull();
    expect(JSON.parse(localStorage.getItem(STORAGE_KEY)!).appearance.showHelp).toBe(true);
    toggle.click();
    await flush();
    expect(connection.querySelector('[data-ub-row="发送方式"] .ub-row__hint')).toBeNull();
    expect(connection.textContent).toContain('计费');
    const channel = connection.querySelector<HTMLSelectElement>('select[aria-label="发送方式"]')!;
    channel.value = 'direct';
    channel.dispatchEvent(new Event('change', { bubbles: true }));
    await flush();
    expect(connection.textContent).toContain('直连需服务商允许跨域');
    byText<HTMLButtonElement>('button', '放弃修改', page())!.click();
    await flush();
    expect(input('预设名称').value).toBe('beta');
    expect(page().querySelector('.ub-api__savebar')).toBeNull();
  });

  it('把其他服务的草稿端点改成 OpenCode Go 不会用旧密钥查用量', async () => {
    const fetchUsage = vi.fn(async () => {
      const meter = { percent: 5, limited: false, resetsAt: Date.now() };
      return { rolling: meter, weekly: meter, monthly: meter };
    });
    vi.doMock('../../src/service/ai/opencode-go-usage', async importOriginal => ({
      ...await importOriginal<typeof import('../../src/service/ai/opencode-go-usage')>(),
      fetchOpencodeGoUsage_ACU: fetchUsage,
    }));
    const settings = createSettings();
    settings.apiPresets[1].apiConfig.apiKey = 'previous-service-test-key';
    const { input, page } = await mountApiPage(settings);
    typeValue(input('端点（基础 URL）'), 'https://opencode.ai/zen/go/v1');
    await flush();
    await new Promise(resolve => setTimeout(resolve, 550));
    expect(fetchUsage).not.toHaveBeenCalled();

    typeValue(input('API 密钥'), 'go-test-key');
    await flush();
    byText<HTMLButtonElement>('button', '保存当前预设', page())!.click();
    await vi.waitFor(() => expect(fetchUsage).toHaveBeenCalledExactlyOnceWith('https://opencode.ai/zen/go/v1', 'go-test-key', expect.any(AbortSignal)));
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
    expect((testConnection.mock.calls[0] as any[])[0]).toMatchObject({ url: 'https://beta.test', model: 'draft-model' });
    expect(settings.apiPresets.find((preset: any) => preset.name === 'beta').apiConfig.model).toBe('beta-model');
    expect(page().textContent).toContain('连接成功（1.2 秒）：连接成功');

    testConnection.mockResolvedValueOnce({ ok: false, elapsedMs: 300, status: 401, error: 'API请求失败: 401 invalid key' });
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
    resolveTest?.({ ok: true, elapsedMs: 20_000, reply: '这是 beta 端点的回复' });
    await flush();

    expect(page().textContent).not.toContain('这是 beta 端点的回复');
    expect(page().textContent).not.toContain('连接成功');
  });

  it('「加载模型」按草稿的接口协议探活：customApiFormat 透传', { timeout: 60_000 }, async () => {
    const settings = createSettings();
    settings.apiPresets[1].apiConfig.customApiFormat = 'claude_messages';
    const { page, fetchModels } = await mountApiPage(settings);
    byText<HTMLButtonElement>('button', '加载模型', page())!.click();
    await flush();
    expect(fetchModels).toHaveBeenCalledTimes(1);
    expect(fetchModels).toHaveBeenCalledWith('https://beta.test', '', 'claude_messages', { force: true });
  });

  it('G02-03：加载模型后切预设 / 新建草稿，模型下拉不残留在新表单下', { timeout: 60_000 }, async () => {
    const { page } = await mountApiPage();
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
    const { page, input } = await mountApiPage();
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
    const { page, fetchModels } = await mountApiPage();
    let resolveModels: ((value: any) => void) | null = null;
    fetchModels.mockImplementationOnce(() => new Promise(resolve => { resolveModels = resolve; }));
    byText<HTMLButtonElement>('button', '加载模型', page())!.click();
    await flush();

    page().querySelector<HTMLButtonElement>('.ub-picker__trigger')!.click();
    await flush();
    byText<HTMLElement>('.ub-picker-panel__item', 'alpha')!.click();
    await flush();
    resolveModels?.({ success: true, models: ['beta-only-model'] });
    await flush();

    expect(page().textContent).not.toContain('beta-only-model');
    expect(page().querySelector('select[aria-label="模型列表"]')).toBeNull();
  });

  it('G02-03：加载失败的报错文案同样不随预设切换残留', { timeout: 60_000 }, async () => {
    const { page, fetchModels } = await mountApiPage();
    fetchModels.mockResolvedValueOnce({ success: false, error: '模型列表加载失败：501' });
    byText<HTMLButtonElement>('button', '加载模型', page())!.click();
    await flush();
    expect(page().textContent).toContain('模型列表加载失败：501');

    page().querySelector<HTMLButtonElement>('.ub-picker__trigger')!.click();
    await flush();
    byText<HTMLElement>('.ub-picker-panel__item', 'alpha')!.click();
    await flush();
    expect(page().textContent).not.toContain('模型列表加载失败：501');
  });

  it('未设置接口协议的旧预设探活回退 openai_compat', { timeout: 60_000 }, async () => {
    const { page, fetchModels } = await mountApiPage();
    byText<HTMLButtonElement>('button', '加载模型', page())!.click();
    await flush();
    expect(fetchModels).toHaveBeenCalledWith('https://beta.test', '', 'openai_compat', { force: true });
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

      const state = await import('../../src/service/runtime/state-manager');
      state._set_isAutoUpdatingCard_ACU(true);
      await flush();
      expect(fetchMock).toHaveBeenCalledTimes(1);
      state._set_isAutoUpdatingCard_ACU(false);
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

      const state = await import('../../src/service/runtime/state-manager');
      state._set_isAutoUpdatingCard_ACU(true);
      state._set_isAutoUpdatingCard_ACU(false);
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
