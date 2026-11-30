import { describe, expect, it } from 'vitest';

describe('readPanelRuntimeSnapshot_ACU', () => {
  it('宿主键全缺失时收敛为 unavailable，不抛错', async () => {
    delete (globalThis as any).__TAURITAVERN_PANEL_RUNTIME__;
    const mod = await import('../../src/shared/host-bridge') as any;
    expect(typeof mod.readPanelRuntimeSnapshot_ACU).toBe('function');
    expect(mod.readPanelRuntimeSnapshot_ACU()).toEqual({ profile: 'unavailable', manager: 'absent' });
  });

  it('读到 profile 与 manager 时如实返回', async () => {
    const g = globalThis as any;
    const prevStorage = g.localStorage;
    const prevRuntime = g.__TAURITAVERN_PANEL_RUNTIME__;
    g.localStorage = { getItem: (key: string) => (key === 'tt:panelRuntimeProfile' ? 'compact' : null) };
    g.__TAURITAVERN_PANEL_RUNTIME__ = { parkedCount: 2 };
    try {
      const mod = await import('../../src/shared/host-bridge') as any;
      expect(mod.readPanelRuntimeSnapshot_ACU()).toEqual({ profile: 'compact', manager: expect.stringContaining('2') });
    } finally {
      if (prevStorage === undefined) delete g.localStorage; else g.localStorage = prevStorage;
      if (prevRuntime === undefined) delete g.__TAURITAVERN_PANEL_RUNTIME__; else g.__TAURITAVERN_PANEL_RUNTIME__ = prevRuntime;
    }
  });

  it('localStorage 抛错（如隐私模式）时不抛错，profile 记 unreadable', async () => {
    const g = globalThis as any;
    const prevStorage = g.localStorage;
    g.localStorage = { getItem: () => { throw new Error('denied'); } };
    try {
      const mod = await import('../../src/shared/host-bridge') as any;
      expect(mod.readPanelRuntimeSnapshot_ACU().profile).toBe('unreadable');
    } finally {
      if (prevStorage === undefined) delete g.localStorage; else g.localStorage = prevStorage;
    }
  });
});
