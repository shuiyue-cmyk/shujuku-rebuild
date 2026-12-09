/**
 * host-minimax-skin — Minimax 风格下面板外插件弹窗（提示条、确认框、正文替换对话框）的外观开关。
 *
 * @vitest-environment jsdom
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { applyHostMinimaxSkin, HOST_MINIMAX_SKIN_STYLE_ID } from '../../../src/presentation-v2/theme/host-minimax-skin';

const node = () => document.getElementById(HOST_MINIMAX_SKIN_STYLE_ID) as HTMLStyleElement | null;

beforeEach(() => {
  document.head.innerHTML = '';
});

describe('applyHostMinimaxSkin', () => {
  it('Minimax 风格：注入覆盖确认框、正文替换对话框、进行中遮罩与提示条的样式，只作用于插件弹窗', () => {
    applyHostMinimaxSkin('light');
    const css = node()!.textContent!;
    for (const selector of ['.acu-hd-dialog', '.acu-hd-busy', '.acu-hd-btn--soft', '#toast-container > .acu-toast.toast.acu-host-surface']) {
      expect(css).toContain(selector);
    }
    expect(css).toContain('border-radius: 12px');
    expect(css).toContain('rgba(8, 10, 16, 0.50)');
  });

  it('深色：遮罩按深色取值', () => {
    applyHostMinimaxSkin('dark');
    expect(node()!.textContent).toContain('rgba(0, 0, 0, 0.60)');
  });

  it('切回其他风格：清空样式，不残留覆盖；从未开启过时不建节点', () => {
    applyHostMinimaxSkin(null);
    expect(node()).toBeNull();
    applyHostMinimaxSkin('light');
    applyHostMinimaxSkin(null);
    expect(node()!.textContent).toBe('');
  });
});
