// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';

const { mockLogError, mockLogDebug } = vi.hoisted(() => ({
  mockLogError: vi.fn(),
  mockLogDebug: vi.fn(),
}));

vi.mock('../../../src/shared/utils', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/shared/utils')>();
  return { ...actual, logError_ACU: mockLogError, logDebug_ACU: mockLogDebug };
});

type MenuButtonModule = typeof import('../../../src/presentation-v2/bootstrap/menu-button');
type HostApiModule = typeof import('../../../src/shared/host-api');

async function freshImport(): Promise<{ menuButton: MenuButtonModule; hostApi: HostApiModule }> {
  vi.resetModules();
  const [menuButton, hostApi] = await Promise.all([
    import('../../../src/presentation-v2/bootstrap/menu-button'),
    import('../../../src/shared/host-api'),
  ]);
  return { menuButton, hostApi };
}

function makeEventSource() {
  const listeners = new Map<string, Array<(...args: any[]) => void>>();
  const push = (ev: string, fn: (...args: any[]) => void): void => {
    listeners.set(ev, [...(listeners.get(ev) ?? []), fn]);
  };
  return {
    listeners,
    once: vi.fn(push),
    on: vi.fn(push),
    emit(ev: string, ...args: any[]): void {
      for (const fn of listeners.get(ev) ?? []) fn(...args);
    },
  };
}

afterEach(() => {
  document.body.innerHTML = '';
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe('menu-button 事件驱动注入', () => {
  it('APP_READY 后注入（TT dev once APP_READY 门控；同步断言隔离 observer 路径）', async () => {
    const { menuButton, hostApi } = await freshImport();
    document.body.innerHTML = '';
    const eventSource = makeEventSource();
    hostApi._set_SillyTavern_API_ACU({ eventSource, eventTypes: { APP_READY: 'app_ready' } } as any);

    menuButton.registerAcuV2MenuButton();
    expect(document.getElementById('acu-v2-menu-container')).toBeNull();
    expect(eventSource.once).toHaveBeenCalledWith('app_ready', expect.any(Function));

    eventSource.emit('app_ready');
    expect(document.getElementById('acu-v2-menu-container')).toBeNull();

    const menu = document.createElement('div');
    menu.id = 'extensionsMenu';
    document.body.appendChild(menu);
    eventSource.emit('app_ready');
    const container = document.getElementById('acu-v2-menu-container');
    expect(container).not.toBeNull();
    expect(menu.contains(container)).toBe(true);
    expect(document.getElementById('acu-v2-menu-item')).not.toBeNull();

    menuButton.registerAcuV2MenuButton();
    eventSource.emit('app_ready');
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(document.querySelectorAll('#acu-v2-menu-container')).toHaveLength(1);
  });

  it('MutationObserver 触发注入（TT 运行时后注入 #extensionsMenu）', async () => {
    const { menuButton, hostApi } = await freshImport();
    document.body.innerHTML = '';
    hostApi._set_SillyTavern_API_ACU(undefined);

    menuButton.registerAcuV2MenuButton();
    expect(document.getElementById('acu-v2-menu-container')).toBeNull();

    const menu = document.createElement('div');
    menu.id = 'extensionsMenu';
    document.body.appendChild(menu);
    await new Promise(resolve => setTimeout(resolve, 0));

    const container = document.getElementById('acu-v2-menu-container');
    expect(container).not.toBeNull();
    expect(menu.contains(container)).toBe(true);
    expect(mockLogDebug).toHaveBeenCalledWith(expect.stringContaining('menu button registered'));
    expect(mockLogDebug).toHaveBeenCalledWith(expect.stringContaining('面板运行时'));
  });

  it('TT 下 ready 未解决时不抢跑，解决后才注入（T3 helper 替换内联等待的语义锁）', async () => {
    const { menuButton, hostApi } = await freshImport();
    document.body.innerHTML = '';
    hostApi._set_SillyTavern_API_ACU(undefined);
    let resolveReady!: () => void;
    (window as any).__TAURITAVERN__ = { ready: new Promise<void>((r) => { resolveReady = r; }) };
    try {
      const menu = document.createElement('div');
      menu.id = 'extensionsMenu';
      document.body.appendChild(menu);

      menuButton.registerAcuV2MenuButton();
      await new Promise(resolve => setTimeout(resolve, 20));
      expect(document.getElementById('acu-v2-menu-container')).toBeNull();

      resolveReady();
      await new Promise(resolve => setTimeout(resolve, 20));
      expect(document.getElementById('acu-v2-menu-container')).not.toBeNull();
    } finally {
      delete (window as any).__TAURITAVERN__;
    }
  });

  it('主容器长期缺失时走备用入口（挂 #leftSendForm 旁，wandButton 同宿主）', async () => {
    vi.useFakeTimers();
    try {
      const { menuButton, hostApi } = await freshImport();
      document.body.innerHTML = '<form id="leftSendForm"></form>';
      hostApi._set_SillyTavern_API_ACU(undefined);

      menuButton.registerAcuV2MenuButton();
      expect(document.getElementById('acu-v2-menu-container')).toBeNull();

      await vi.advanceTimersByTimeAsync(6 * 2000 + 500);

      const container = document.getElementById('acu-v2-menu-container');
      expect(container).not.toBeNull();
      expect(container?.previousElementSibling?.id).toBe('leftSendForm');
      expect(mockLogDebug).toHaveBeenCalledWith(expect.stringContaining('fallback'));
    } finally {
      vi.useRealTimers();
    }
  });

  it('双锚点缺失则放弃并记错（#extensionsMenu 与 #leftSendForm 都没有）', async () => {
    vi.useFakeTimers();
    try {
      const { menuButton, hostApi } = await freshImport();
      document.body.innerHTML = '';
      hostApi._set_SillyTavern_API_ACU(undefined);

      menuButton.registerAcuV2MenuButton();
      await vi.advanceTimersByTimeAsync(6 * 2000 + 500);

      expect(document.getElementById('acu-v2-menu-container')).toBeNull();
      expect(mockLogError).toHaveBeenCalledWith(expect.stringContaining('both missing'));
    } finally {
      vi.useRealTimers();
    }
  });
});
