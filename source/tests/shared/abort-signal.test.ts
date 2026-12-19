import { expect, it, vi } from 'vitest';
import { runWithAbortSignal_ACU } from '../../src/shared/abort-signal';

function legacySignal() {
  const controller = new AbortController();
  Object.defineProperties(controller.signal, {
    throwIfAborted: { value: undefined },
    reason: { value: undefined },
  });
  return controller;
}

it('旧 WebView 缺少取消检查方法时仍能正常执行', async () => {
  await expect(runWithAbortSignal_ACU(legacySignal().signal, async () => 42)).resolves.toBe(42);
});

it.each(['before', 'queued', 'running'])('旧 WebView 在 %s 取消时返回标准停止错误', async stage => {
  const controller = legacySignal();
  const run = vi.fn(() => new Promise<void>(() => {}));
  if (stage === 'before') controller.abort();
  const result = runWithAbortSignal_ACU(controller.signal, run);
  if (stage === 'running') await Promise.resolve();
  controller.abort();
  await expect(result).rejects.toMatchObject({ name: 'AbortError' });
  expect(run).toHaveBeenCalledTimes(stage === 'running' ? 1 : 0);
});

it('有原生取消原因时保留原对象', async () => {
  const controller = new AbortController();
  const reason = new Error('终止');
  controller.abort(reason);
  await expect(runWithAbortSignal_ACU(controller.signal, async () => 1)).rejects.toBe(reason);
});
