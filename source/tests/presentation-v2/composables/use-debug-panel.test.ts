// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest';
import { type App, createApp, defineComponent, h } from 'vue';
import { createPinia, setActivePinia } from 'pinia';
import { useDebugPanel } from '../../../src/presentation-v2/composables/useDebugPanel';
import { getAllLogs, isDebugLogEnabled, pushLog, setDebugLogEnabled } from '../../../src/shared/log-buffer';

const mounted: Array<{ app: App<Element>; el: HTMLElement }> = [];

function mountPanel() {
  let panel: ReturnType<typeof useDebugPanel> | null = null;
  const wrapper = defineComponent({
    setup() {
      panel = useDebugPanel();
      return () => h('div');
    },
  });
  const el = document.createElement('div');
  document.body.appendChild(el);
  const app = createApp(wrapper);
  app.mount(el);
  mounted.push({ app, el });
  if (!panel) throw new Error('panel not mounted');
  return panel;
}

function unmountAll() {
  while (mounted.length > 0) {
    const entry = mounted.pop()!;
    entry.app.unmount();
    entry.el.remove();
  }
  document.body.innerHTML = '';
}

beforeEach(() => {
  unmountAll();
  setActivePinia(createPinia());
  setDebugLogEnabled(false);
  const probe = mountPanel();
  if (probe.active.value) probe.toggleDebug();
  unmountAll();
  setDebugLogEnabled(false);
});

describe('useDebugPanel 跨 UI 开关', () => {
  it('关 UI 不停采集：重开后仍显示采集中', () => {
    const first = mountPanel();
    expect(first.active.value).toBe(false);

    first.toggleDebug();
    expect(first.active.value).toBe(true);
    expect(isDebugLogEnabled()).toBe(true);

    unmountAll();
    expect(isDebugLogEnabled()).toBe(true);

    const second = mountPanel();
    expect(second.active.value).toBe(true);
    expect(second.statusLabel.value).toBe('采集中');

    second.toggleDebug();
    expect(isDebugLogEnabled()).toBe(false);
  });

  it('重开后按钮作用于真实状态：点一次是停止而不是重开洗日志', () => {
    const first = mountPanel();
    first.toggleDebug();
    expect(isDebugLogEnabled()).toBe(true);
    unmountAll();

    const second = mountPanel();
    expect(second.active.value).toBe(true);
    second.toggleDebug();
    expect(second.active.value).toBe(false);
    expect(isDebugLogEnabled()).toBe(false);
  });

  it('复现：开始采集后写入的日志，关 UI 重开后仍在缓冲区', () => {
    const first = mountPanel();
    first.toggleDebug();
    pushLog('debug', ['[repro] 采集中的标记日志']);
    const before = getAllLogs().length;
    expect(before).toBeGreaterThan(0);
    unmountAll();

    mountPanel();
    expect(getAllLogs().length).toBe(before);
    expect(getAllLogs().some(e => e.message.includes('[repro]'))).toBe(true);
  });

  it('复现：全新开始不清空缓冲区，采集前的旧日志跟着一起导出', () => {
    setDebugLogEnabled(true);
    pushLog('debug', ['[repro] 采集前旧日志']);
    setDebugLogEnabled(false);
    expect(getAllLogs().length).toBeGreaterThan(0);

    const panel = mountPanel();
    expect(panel.active.value).toBe(false);
    panel.toggleDebug();
    expect(getAllLogs().some(e => e.message.includes('[repro]'))).toBe(true);
    panel.toggleDebug();
  });
});
