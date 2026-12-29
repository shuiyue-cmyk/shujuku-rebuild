import { afterEach, describe, expect, it, vi } from 'vitest';

const mock = vi.hoisted(() => ({
  listeners: new Map<string, Set<(...args: any[]) => void>>(),
  fillRunEnded: new Set<() => void>(),
  resetCalled: 0,
  loadMsgsCalled: 0,
  refreshCalled: 0,
  abortCalled: 0,
}));

vi.mock('../../src/shared/host-api', () => ({
  attemptToLoadCoreApis_ACU: () => true,
  SillyTavern_API_ACU: {
    eventTypes: {
      CHAT_CHANGED: 'chat_changed',
      GENERATION_ENDED: 'generation_ended',
      APP_READY: 'app_ready',
    },
    eventSource: {
      on: (name: string, fn: (...args: any[]) => void) => {
        if (!mock.listeners.has(name)) mock.listeners.set(name, new Set());
        mock.listeners.get(name)!.add(fn);
      },
      removeListener: (name: string, fn: (...args: any[]) => void) => {
        mock.listeners.get(name)?.delete(fn);
      },
    },
  },
}));
vi.mock('../../src/service/settings/settings-service', () => ({
  loadSettings_ACU: vi.fn(),
  applyTemplateScopeForCurrentChat_ACU: vi.fn(),
}));
vi.mock('../../src/service/runtime/state-manager', () => ({
  onTableFillRunEnded_ACU: (fn: () => void) => {
    mock.fillRunEnded.add(fn);
    return () => { mock.fillRunEnded.delete(fn); };
  },
}));
vi.mock('../../src/service/worldbook/injection-engine-state', () => ({
  resetScriptStateForNewChat_ACU: vi.fn(async () => { mock.resetCalled += 1; }),
}));
vi.mock('../../src/service/template/chat-scope', () => ({}));
vi.mock('../../src/service/worldbook/pipeline', () => ({
  loadAllChatMessages_ACU: vi.fn(async () => { mock.loadMsgsCalled += 1; }),
  refreshMergedDataAndNotify_ACU: vi.fn(async () => { mock.refreshCalled += 1; return { canonicalData: null }; }),
}));
vi.mock('../../src/service/table/storage-mode', () => ({
  isSqliteMode: () => false,
}));
vi.mock('../../src/service/table/table-storage-strategy', () => ({
  hydrateStorageProviderFromSnapshot_ACU: vi.fn(async () => ({ ok: true })),
  reloadStorageProvider: vi.fn(async () => ({ ok: true })),
}));

import {
  disposeFrontendHostLifecycleForTests,
  installFrontendHostLifecycle,
  isFrontendHostLifecycleInstalled,
  setFrontendChatSwitchAbortHandler,
  subscribeFrontendLifecycle,
} from '../../src/frontend/runtime/host-lifecycle';

describe('独立前端宿主生命周期', () => {
  afterEach(() => {
    disposeFrontendHostLifecycleForTests();
    mock.listeners.clear();
    mock.fillRunEnded.clear();
    mock.resetCalled = 0;
    mock.loadMsgsCalled = 0;
    mock.refreshCalled = 0;
    mock.abortCalled = 0;
  });

  it('幂等安装监听，重复调用不会重复注册', () => {
    expect(installFrontendHostLifecycle()).toBe(true);
    expect(isFrontendHostLifecycleInstalled()).toBe(true);
    expect(installFrontendHostLifecycle()).toBe(false);
    expect(mock.listeners.get('chat_changed')?.size).toBe(1);
    expect(mock.fillRunEnded.size).toBe(1);
  });

  it('切聊时触发中止处理器并按顺序重建', async () => {
    installFrontendHostLifecycle();
    setFrontendChatSwitchAbortHandler(() => { mock.abortCalled += 1; });
    const events: string[] = [];
    subscribeFrontendLifecycle((reason) => events.push(reason));

    for (const fn of mock.listeners.get('chat_changed') || []) {
      fn('story-next.jsonl');
    }
    await new Promise((r) => setTimeout(r, 20));

    expect(mock.abortCalled).toBe(1);
    expect(mock.resetCalled).toBe(1);
    expect(mock.loadMsgsCalled).toBe(1);
    expect(mock.refreshCalled).toBe(1);
    expect(events).toContain('chat_changed');
  });

  it('后台自动填表结束后通知界面刷新', () => {
    installFrontendHostLifecycle();
    const events: string[] = [];
    subscribeFrontendLifecycle((reason) => events.push(reason));
    for (const fn of mock.fillRunEnded) fn();
    expect(events).toEqual(['fill_ended']);
  });
});
