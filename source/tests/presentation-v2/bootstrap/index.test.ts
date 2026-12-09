// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  registerUiSurface: vi.fn(),
  registerMenu: vi.fn(),
  installApi: vi.fn(),
  openShell: vi.fn(async () => true),
  openVisualizer: vi.fn(async () => true),
  refreshVisualizer: vi.fn(async () => undefined),
  isVisualizerActive: vi.fn(() => true),
}));

vi.mock('../../../src/shared/ui-surface-registry', () => ({
  registerUiSurface_ACU: h.registerUiSurface,
}));
vi.mock('../../../src/presentation-v2/bootstrap/menu-button', () => ({
  registerAcuV2MenuButton: h.registerMenu,
}));
vi.mock('../../../src/presentation-v2/surfaces/visualizer/open-visualizer-surface', () => ({
  installAutoCardUpdaterV2Api_ACU: h.installApi,
  openAcuV2Shell_ACU: h.openShell,
  openVisualizerSurface_ACU: h.openVisualizer,
  requestVisualizerExternalRefresh_ACU: h.refreshVisualizer,
  isVisualizerSurfaceActive_ACU: h.isVisualizerActive,
}));

describe('applySavedThemeToHostSurfaces_ACU', () => {
  it('启动时把已保存的主题写进主题样式节点，宿主浮层不必等面板打开', async () => {
    localStorage.setItem('acu_v2_ui_state', JSON.stringify({ theme: { activeId: 'creamy-minimal' } }));
    const { applySavedThemeToHostSurfaces_ACU } = await import('../../../src/presentation-v2/bootstrap');
    applySavedThemeToHostSurfaces_ACU();
    const css = document.getElementById('acu-v2-theme')?.textContent || '';
    expect(css).toContain('.acu-host-surface');
    expect(css).toContain('color-scheme: light;');
    expect(document.getElementById('acu-v2-host-claude-skin')).toBeNull();
    localStorage.clear();
  });

  it('保存的是 Claude 风格：启动时宿主浮层就用 Claude 配色与 Claude 弹窗外观', async () => {
    localStorage.setItem('acu_v2_ui_state', JSON.stringify({
      theme: { activeId: 'jirai-kei' },
      appearance: { uiStyle: 'claude', claudeColorMode: 'dark' },
    }));
    const { applySavedThemeToHostSurfaces_ACU } = await import('../../../src/presentation-v2/bootstrap');
    applySavedThemeToHostSurfaces_ACU();
    const css = document.getElementById('acu-v2-theme')?.textContent || '';
    expect(css.toLowerCase()).toContain('--acu-accent: #d97757');
    expect(css).toContain('color-scheme: dark;');
    expect(document.getElementById('acu-v2-host-claude-skin')?.textContent).toContain('rgba(0, 0, 0, 0.55)');
    localStorage.clear();
  });

  it('保存的是 Minimax 风格：启动时宿主浮层就用 Minimax 配色与 Minimax 弹窗外观', async () => {
    localStorage.setItem('acu_v2_ui_state', JSON.stringify({
      theme: { activeId: 'jirai-kei' },
      appearance: { uiStyle: 'minimax', claudeColorMode: 'dark' },
    }));
    const { applySavedThemeToHostSurfaces_ACU } = await import('../../../src/presentation-v2/bootstrap');
    applySavedThemeToHostSurfaces_ACU();
    const css = document.getElementById('acu-v2-theme')?.textContent || '';
    expect(css.toLowerCase()).toContain('--acu-accent: #8c9eff');
    expect(css).toContain('color-scheme: dark;');
    expect(document.getElementById('acu-v2-host-minimax-skin')?.textContent).toContain('.acu-hd-dialog');
    expect(document.getElementById('acu-v2-host-claude-skin')?.textContent || '').toBe('');
    localStorage.clear();
  });
});

describe('applySavedThemeToHostSurfaces_ACU 跟随系统', () => {
  it('Claude 风格跟随系统：面板还没打开过，系统切深色时宿主浮层也跟着切', async () => {
    let dark = false;
    const listeners: Array<(e: { matches: boolean }) => void> = [];
    (window as any).matchMedia = vi.fn(() => ({
      get matches() { return dark; },
      addEventListener: (_: string, cb: (e: { matches: boolean }) => void) => listeners.push(cb),
      removeEventListener() {},
    }));
    localStorage.setItem('acu_v2_ui_state', JSON.stringify({ appearance: { uiStyle: 'claude', claudeColorMode: 'system' } }));
    vi.resetModules();
    const { applySavedThemeToHostSurfaces_ACU } = await import('../../../src/presentation-v2/bootstrap');
    applySavedThemeToHostSurfaces_ACU();
    expect(document.getElementById('acu-v2-theme')?.textContent).toContain('color-scheme: light;');

    dark = true;
    listeners.forEach(cb => cb({ matches: true }));
    expect(document.getElementById('acu-v2-theme')?.textContent).toContain('color-scheme: dark;');
    expect(document.getElementById('acu-v2-host-claude-skin')?.textContent).toContain('rgba(0, 0, 0, 0.55)');

    // 重复调用不重复挂监听
    applySavedThemeToHostSurfaces_ACU();
    expect(listeners).toHaveLength(1);
    delete (window as any).matchMedia;
    localStorage.clear();
  });
});

describe('bootstrapAcuV2', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('注册 V2 UI surface 后再安装公开桥接与菜单', async () => {
    const { bootstrapAcuV2 } = await import('../../../src/presentation-v2/bootstrap');

    bootstrapAcuV2();

    expect(h.registerUiSurface).toHaveBeenCalledTimes(1);
    expect(h.installApi).toHaveBeenCalledTimes(1);
    expect(h.registerMenu).toHaveBeenCalledTimes(1);
    expect(h.registerUiSurface.mock.invocationCallOrder[0])
      .toBeLessThan(h.installApi.mock.invocationCallOrder[0]);
    expect(h.installApi.mock.invocationCallOrder[0])
      .toBeLessThan(h.registerMenu.mock.invocationCallOrder[0]);

    const handlers = h.registerUiSurface.mock.calls[0][0];
    await expect(handlers.openSettings()).resolves.toBe(true);
    await expect(handlers.openVisualizer()).resolves.toBe(true);
    await expect(handlers.refreshVisualizer()).resolves.toBeUndefined();

    expect(h.openShell).toHaveBeenCalledTimes(1);
    expect(h.openVisualizer).toHaveBeenCalledWith({ source: 'external-api' });
    expect(h.refreshVisualizer).toHaveBeenCalledTimes(1);
  });
});
