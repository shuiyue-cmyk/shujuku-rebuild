import { expect, it, vi } from 'vitest';

it('重载时重新读取模拟设置，日志缓冲区与上一次加载相互独立', async () => {
  vi.doMock('../../src/shared/v2-ui-state', () => ({ readWarnLogEnabled: () => true }));
  const first = await import('../../src/shared/log-buffer');
  first.pushLog('warn', ['第一次加载']);
  expect(first.getLogCount()).toBe(1);

  vi.resetModules();
  vi.doMock('../../src/shared/v2-ui-state', () => ({ readWarnLogEnabled: () => false }));
  const second = await import('../../src/shared/log-buffer');
  expect(second.isWarnLogEnabled()).toBe(false);
  expect(second.getLogCount()).toBe(0);
  expect(first.getLogCount()).toBe(1);
});
