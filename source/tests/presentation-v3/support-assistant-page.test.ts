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
    const apiCall = await import('../../src/service/ai/api-call');
    let round = 0;
    const spy = vi.spyOn(apiCall, 'postChatCompletionTurn_ACU').mockImplementation(async () => {
      round += 1;
      if (round === 1) {
        return {
          content: '',
          toolCalls: [
            {
              id: 'ui_kb_1',
              name: 'read_support_kb',
              arguments: JSON.stringify({ topic_ids: ['form-fill'] }),
            },
          ],
        };
      }
      return {
        content: '请检查填表工作台的自动更新开关与触发间隔。',
        toolCalls: [],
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
    const chip = byText<HTMLButtonElement>('.ub-support__chip', '没有自动填表');
    expect(chip?.title).toContain('发完消息没有自动填表');
    chip!.click();
    await flush(6);

    expect(document.querySelector('.ub-support__feed')?.textContent).toContain(chip!.title);
    expect(spy).toHaveBeenCalledTimes(2);
    const firstBody: any = spy.mock.calls[0][0];
    expect(firstBody.messages[0].content).toContain('回复遵循 JPL Publication 95-9(NASA-CR-198884)');
    expect(document.body.textContent).toContain('请检查填表工作台的自动更新开关与触发间隔。');
    expect(document.body.textContent).toContain('Agent 按需查阅专题');
    expect(document.body.textContent).toContain('填表工作台');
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
});
