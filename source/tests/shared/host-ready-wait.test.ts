import { afterEach, describe, expect, it, vi } from 'vitest';

import { waitForAcuHostReady } from '../../src/shared/host-bridge';

const g = globalThis as any;

function installFakeWindow(value: any): void {
  g.window = value;
}

function readyContext(): any {
  return { eventSource: {}, eventTypes: {}, saveSettingsDebounced: () => {} };
}

afterEach(() => {
  delete g.window;
  vi.restoreAllMocks();
});

describe('awaitAcuTauriReady_ACU（T3 抽出的唯一等待器）', () => {

  it('promise 解决为真、拒绝为假（不抛）', async () => {
    const mod = await import('../../src/shared/host-bridge') as any;
    installFakeWindow({ __TAURITAVERN__: { ready: Promise.resolve() } });
    await expect(mod.awaitAcuTauriReady_ACU(500)).resolves.toBe(true);
    const rejected = Promise.reject(new Error('tt down'));
    rejected.catch(() => {});
    installFakeWindow({ __TAURITAVERN__: { ready: rejected } });
    await expect(mod.awaitAcuTauriReady_ACU(500)).resolves.toBe(false);
  });

  it('永不解决的 promise 超时为假（不挂起）', async () => {
    const mod = await import('../../src/shared/host-bridge') as any;
    installFakeWindow({ __TAURITAVERN__: { ready: new Promise<void>(() => {}) } });
    await expect(mod.awaitAcuTauriReady_ACU(60)).resolves.toBe(false);
  });
});

describe('waitForAcuHostReady（语义锁）', () => {
  it('ST 上下文就绪即真（非 TT 不碰 TT 等待）', async () => {
    installFakeWindow({ SillyTavern: { getContext: () => readyContext() } });
    await expect(waitForAcuHostReady(500)).resolves.toBe(true);
  });

  it('迟到的 TT 其 ready promise 会被等待（而非按固化非 TT 直接放行）', async () => {
    let resolveReady!: () => void;
    installFakeWindow({});
    setTimeout(() => {
      g.window = {
        SillyTavern: { getContext: () => readyContext() },
        __TAURITAVERN__: { ready: new Promise<void>((r) => { resolveReady = r; }) },
      };
      setTimeout(resolveReady, 300);
    }, 20);
    const start = Date.now();
    await expect(waitForAcuHostReady(2000)).resolves.toBe(true);
    expect(Date.now() - start).toBeGreaterThanOrEqual(250);
  });

  it('拒绝恢复：ready 拒绝后出现就绪仍为真（不许拒绝即 abort）', async () => {
    const rejected = Promise.reject(new Error('tt down'));
    rejected.catch(() => {});
    installFakeWindow({
      SillyTavern: { getContext: () => readyContext() },
      __TAURITAVERN__: { ready: rejected },
    });
    setTimeout(() => { g.window.__TAURITAVERN__ = { ready: true }; }, 30);
    await expect(waitForAcuHostReady(1000)).resolves.toBe(true);
  });

  it('超时返回尾判（全未就绪为假，且不挂起）', async () => {
    installFakeWindow({});
    await expect(waitForAcuHostReady(80)).resolves.toBe(false);
  });
});
