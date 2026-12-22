// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  abortableDelay,
  combineAbortSignals,
  createAbortError,
  getAbortReason,
  isAbortError,
  throwIfAborted,
} from '../../src/core/utils/abort';
import {
  createSerialQueue,
  debounce,
  runWithConcurrency,
  throttle,
} from '../../src/core/utils/concurrency';
import {
  deepClone,
  deepMerge,
  extractJsonFromText,
  isPlainObject,
  safeJsonParse,
  stableStringify,
} from '../../src/core/utils/json';
import { escapeHtml, sanitizeToastHtml, stripHtmlTags } from '../../src/core/utils/html';
import { sha256Hex } from '../../src/core/utils/sha256';
import { estimateTokens, truncateToTokenBudget } from '../../src/core/utils/token-estimate';

function createLegacyAbortController(): AbortController {
  const controller = new AbortController();
  Object.defineProperties(controller.signal, {
    reason: { value: undefined },
    throwIfAborted: { value: undefined },
  });
  return controller;
}

async function withoutNativeAbortSignalAny<T>(run: () => Promise<T> | T): Promise<T> {
  const descriptor = Object.getOwnPropertyDescriptor(AbortSignal, 'any');
  Object.defineProperty(AbortSignal, 'any', { value: undefined, configurable: true, writable: true });
  try {
    return await run();
  } finally {
    if (descriptor) Object.defineProperty(AbortSignal, 'any', descriptor);
    else delete (AbortSignal as { any?: unknown }).any;
  }
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// ═══════════════════════════════════════════════════════════════
// abort.ts
// ═══════════════════════════════════════════════════════════════
describe('abort utilities', () => {
  it('isAbortError 识别 DOMException、同名 Error 与普通对象，不误判其他错误', () => {
    expect(isAbortError(new DOMException('stop', 'AbortError'))).toBe(true);
    const namedError = new Error('stop');
    namedError.name = 'AbortError';
    expect(isAbortError(namedError)).toBe(true);
    expect(isAbortError({ name: 'AbortError' })).toBe(true);
    expect(isAbortError(new Error('boom'))).toBe(false);
    expect(isAbortError(null)).toBe(false);
    expect(isAbortError(undefined)).toBe(false);
    expect(isAbortError('AbortError')).toBe(false);
  });

  it('createAbortError 默认产出 name=AbortError 与固定文案，可自定义文案', () => {
    const standard = createAbortError();
    expect(standard.name).toBe('AbortError');
    expect(standard.message).toBe('本轮已停止。');
    expect(isAbortError(standard)).toBe(true);

    const custom = createAbortError('自定义停止');
    expect(custom.name).toBe('AbortError');
    expect(custom.message).toBe('自定义停止');
  });

  it('createAbortError 在缺少 DOMException 的旧环境回退为普通 Error', () => {
    vi.stubGlobal('DOMException', undefined);
    const error = createAbortError('旧环境');
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe('AbortError');
    expect(error.message).toBe('旧环境');
  });

  it('throwIfAborted 对未取消与空信号不抛错，对已取消信号抛出原因对象', () => {
    expect(() => throwIfAborted(undefined)).not.toThrow();
    expect(() => throwIfAborted(null)).not.toThrow();
    const controller = new AbortController();
    expect(() => throwIfAborted(controller.signal)).not.toThrow();

    const reason = new Error('自定义原因');
    controller.abort(reason);
    let caught: unknown;
    try {
      throwIfAborted(controller.signal);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBe(reason);
  });

  it('旧 WebView 信号缺少 reason 时抛出标准 AbortError', () => {
    const controller = createLegacyAbortController();
    controller.abort();
    let caught: unknown;
    try {
      throwIfAborted(controller.signal);
    } catch (error) {
      caught = error;
    }
    expect(isAbortError(caught)).toBe(true);
    expect((caught as Error).message).toBe('本轮已停止。');
  });

  it('getAbortReason 优先返回 signal.reason，缺失时创建 AbortError', () => {
    const controller = new AbortController();
    const reason = { code: 'stop' };
    controller.abort(reason);
    expect(getAbortReason(controller.signal)).toBe(reason);

    const legacyController = createLegacyAbortController();
    legacyController.abort();
    expect(isAbortError(getAbortReason(legacyController.signal))).toBe(true);
    expect(isAbortError(getAbortReason(controller.signal))).toBe(false);
  });
});

describe('combineAbortSignals', () => {
  it('空列表与空值输入返回永不中止的信号', () => {
    expect(combineAbortSignals([]).aborted).toBe(false);
    expect(combineAbortSignals([null, undefined]).aborted).toBe(false);
  });

  it('任一输入信号中止时合并信号随之中止并保留原因', () => {
    const first = new AbortController();
    const second = new AbortController();
    const combined = combineAbortSignals([null, first.signal, second.signal, undefined]);
    expect(combined.aborted).toBe(false);

    const reason = new Error('取消');
    second.abort(reason);
    expect(combined.aborted).toBe(true);
    expect(combined.reason).toBe(reason);
  });

  it('已中止的输入信号使合并信号立即中止', () => {
    const first = new AbortController();
    const second = new AbortController();
    const reason = new Error('早停');
    first.abort(reason);
    const combined = combineAbortSignals([second.signal, first.signal]);
    expect(combined.aborted).toBe(true);
    expect(combined.reason).toBe(reason);
  });

  it('旧 WebView 缺少 AbortSignal.any 时走手动回退并保留首个中止原因', async () => {
    await withoutNativeAbortSignalAny(() => {
      const first = new AbortController();
      const second = new AbortController();
      const combined = combineAbortSignals([first.signal, second.signal]);
      expect(combined.aborted).toBe(false);

      const reason = new Error('回退取消');
      first.abort(reason);
      expect(combined.aborted).toBe(true);
      expect(combined.reason).toBe(reason);

      // 第二个信号随后中止不应覆盖首个原因。
      second.abort(new Error('迟到原因'));
      expect(combined.reason).toBe(reason);
    });
  });

  it('旧 WebView 回退路径支持已中止信号与缺少 reason 的旧信号', async () => {
    await withoutNativeAbortSignalAny(() => {
      const first = new AbortController();
      const second = new AbortController();
      const reason = new Error('已取消');
      first.abort(reason);
      const combined = combineAbortSignals([second.signal, first.signal]);
      expect(combined.aborted).toBe(true);
      expect(combined.reason).toBe(reason);

      const legacy = createLegacyAbortController();
      const legacyCombined = combineAbortSignals([legacy.signal]);
      legacy.abort();
      expect(legacyCombined.aborted).toBe(true);
      expect(isAbortError(legacyCombined.reason)).toBe(true);
    });
  });

  it('AbortSignal.any 抛错时回退到手动合并', async () => {
    const descriptor = Object.getOwnPropertyDescriptor(AbortSignal, 'any');
    Object.defineProperty(AbortSignal, 'any', {
      value: () => { throw new TypeError('broken'); },
      configurable: true,
      writable: true,
    });
    try {
      const controller = new AbortController();
      const combined = combineAbortSignals([controller.signal]);
      const reason = new Error('回退');
      controller.abort(reason);
      expect(combined.aborted).toBe(true);
      expect(combined.reason).toBe(reason);
    } finally {
      if (descriptor) Object.defineProperty(AbortSignal, 'any', descriptor);
      else delete (AbortSignal as { any?: unknown }).any;
    }
  });
});

describe('abortableDelay', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it('未中止时等待指定毫秒后 resolve', async () => {
    const controller = new AbortController();
    let resolved = false;
    const promise = abortableDelay(50, controller.signal).then(() => {
      resolved = true;
    });
    await vi.advanceTimersByTimeAsync(49);
    expect(resolved).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await promise;
    expect(resolved).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('等待期间中止立即 resolve（不 reject）并清理定时器', async () => {
    const controller = new AbortController();
    const promise = abortableDelay(10_000, controller.signal);
    controller.abort();
    await expect(promise).resolves.toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('已中止信号立即 resolve 且不创建定时器', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(abortableDelay(10_000, controller.signal)).resolves.toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
  });
});

// ═══════════════════════════════════════════════════════════════
// concurrency.ts
// ═══════════════════════════════════════════════════════════════
describe('runWithConcurrency', () => {
  it('结果按输入顺序返回，与任务完成先后无关', async () => {
    const delays = [30, 5, 20, 1, 10];
    const result = await runWithConcurrency(delays, 3, async (ms, index) => {
      await new Promise<void>((resolve) => setTimeout(resolve, ms));
      return `${index}:${ms}`;
    });
    expect(result).toEqual(['0:30', '1:5', '2:20', '3:1', '4:10']);
  });

  it('同时运行的任务数不超过上限', async () => {
    let running = 0;
    let peak = 0;
    await runWithConcurrency(Array.from({ length: 10 }, (_, index) => index), 4, async () => {
      running += 1;
      peak = Math.max(peak, running);
      await new Promise<void>((resolve) => setTimeout(resolve, 2));
      running -= 1;
    });
    expect(peak).toBe(4);
  });

  it('limit 非正数或非法值按 1 处理，超过任务数时不超过任务数', async () => {
    let running = 0;
    let peak = 0;
    await runWithConcurrency([1, 2, 3], 0, async (item) => {
      running += 1;
      peak = Math.max(peak, running);
      await Promise.resolve();
      running -= 1;
      return item;
    });
    expect(peak).toBe(1);

    let unexpectedPeak = 0;
    await runWithConcurrency([1, 2], Number.NaN, async (item, index) => {
      unexpectedPeak = Math.max(unexpectedPeak, index === 0 ? 1 : 2);
      return item;
    });
    expect(unexpectedPeak).toBe(2);
    await expect(runWithConcurrency([], 4, async () => 1)).resolves.toEqual([]);
  });

  it('空输入不调用 worker', async () => {
    const worker = vi.fn(async () => 1);
    await expect(runWithConcurrency([], 3, worker)).resolves.toEqual([]);
    expect(worker).not.toHaveBeenCalled();
  });

  it('任一任务失败时整体 reject，并停止调度新任务', async () => {
    const started: number[] = [];
    let resolveFirst!: (value: string) => void;
    const firstPending = new Promise<string>((resolve) => {
      resolveFirst = resolve;
    });
    const result = runWithConcurrency([0, 1, 2, 3], 2, async (item) => {
      started.push(item);
      if (item === 0) return firstPending;
      if (item === 1) throw new Error('boom');
      return `ok-${item}`;
    });
    await expect(result).rejects.toThrow('boom');
    expect(started).toEqual([0, 1]);
    resolveFirst('late');
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(started).toEqual([0, 1]);
  });

  it('worker 同步抛错也整体 reject', async () => {
    const started: number[] = [];
    const result = runWithConcurrency([0, 1, 2], 2, (item) => {
      started.push(item);
      if (item === 1) throw new Error('sync-boom');
      return Promise.resolve(item);
    });
    await expect(result).rejects.toThrow('sync-boom');
    expect(started).toEqual([0, 1]);
  });

  it('已中止信号在启动前直接 reject 且不调用 worker', async () => {
    const controller = new AbortController();
    const reason = new Error('pre-aborted');
    controller.abort(reason);
    const worker = vi.fn(async () => 1);
    await expect(runWithConcurrency([1, 2], 2, worker, controller.signal)).rejects.toBe(reason);
    expect(worker).not.toHaveBeenCalled();
  });

  it('运行中中止立即以原因 reject，并停止调度新任务', async () => {
    const controller = new AbortController();
    const started: number[] = [];
    const pending: Array<() => void> = [];
    const result = runWithConcurrency([0, 1, 2, 3], 2, (item) => {
      started.push(item);
      return new Promise<number>((resolve) => {
        pending.push(() => resolve(item));
      });
    }, controller.signal);
    expect(started).toEqual([0, 1]);

    const reason = new Error('abort-running');
    controller.abort(reason);
    await expect(result).rejects.toBe(reason);
    for (const release of pending) release();
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(started).toEqual([0, 1]);
  });

  it('旧 WebView 中止信号缺少 reason 时以 AbortError reject', async () => {
    const controller = createLegacyAbortController();
    controller.abort();
    await expect(runWithConcurrency([1], 1, async () => 1, controller.signal))
      .rejects.toMatchObject({ name: 'AbortError' });
  });
});

describe('createSerialQueue', () => {
  it('任务按入队顺序串行执行并返回各自结果', async () => {
    const queue = createSerialQueue();
    const order: string[] = [];
    const first = queue.run(async () => {
      order.push('start-1');
      await new Promise<void>((resolve) => setTimeout(resolve, 20));
      order.push('end-1');
      return 1;
    });
    const second = queue.run(async () => {
      order.push('start-2');
      return 2;
    });
    expect(queue.pending).toBe(2);
    await expect(Promise.all([first, second])).resolves.toEqual([1, 2]);
    expect(order).toEqual(['start-1', 'end-1', 'start-2']);
    expect(queue.pending).toBe(0);
  });

  it('前一个任务失败不会阻断后续任务，调用方收到对应错误', async () => {
    const queue = createSerialQueue();
    const events: string[] = [];
    const failing = queue.run(() => {
      events.push('fail-start');
      throw new Error('nope');
    });
    const next = queue.run(() => {
      events.push('next');
      return 'ok';
    });
    await expect(failing).rejects.toThrow('nope');
    await expect(next).resolves.toBe('ok');
    expect(events).toEqual(['fail-start', 'next']);
    expect(queue.pending).toBe(0);
  });

  it('whenIdle 等待所有已入队任务结束', async () => {
    const queue = createSerialQueue();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let idle = false;
    const task = queue.run(async () => {
      await gate;
      return 'done';
    });
    const idlePromise = queue.whenIdle().then(() => {
      idle = true;
    });
    await Promise.resolve();
    expect(idle).toBe(false);
    expect(queue.pending).toBe(1);
    release();
    await expect(task).resolves.toBe('done');
    await idlePromise;
    expect(idle).toBe(true);
    expect(queue.pending).toBe(0);
  });

  it('异步任务完成前不启动下一个任务', async () => {
    const flushMicrotasks = async (): Promise<void> => {
      for (let index = 0; index < 10; index += 1) await Promise.resolve();
    };
    const queue = createSerialQueue();
    const started: number[] = [];
    const releaseStack: Array<() => void> = [];
    const tasks = [0, 1, 2].map((value) => queue.run(() => new Promise<number>((resolve) => {
      started.push(value);
      releaseStack.push(() => resolve(value));
    })));
    await flushMicrotasks();
    expect(started).toEqual([0]);
    releaseStack[0]();
    await flushMicrotasks();
    expect(started).toEqual([0, 1]);
    releaseStack[1]();
    await flushMicrotasks();
    expect(started).toEqual([0, 1, 2]);
    releaseStack[2]();
    await expect(Promise.all(tasks)).resolves.toEqual([0, 1, 2]);
  });
});

describe('debounce', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it('等待期结束后仅以最后一次参数调用一次', () => {
    const fn = vi.fn((_value: string): void => {});
    const debounced = debounce(fn, 100);
    debounced('a');
    debounced('b');
    debounced('c');
    expect(fn).not.toHaveBeenCalled();
    expect(debounced.pending).toBe(true);
    vi.advanceTimersByTime(99);
    expect(fn).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(fn).toHaveBeenCalledTimes(1);
    expect(fn).toHaveBeenCalledWith('c');
    expect(debounced.pending).toBe(false);
  });

  it('重复调用重置等待计时', () => {
    const fn = vi.fn((_value: string): void => {});
    const debounced = debounce(fn, 100);
    debounced('a');
    vi.advanceTimersByTime(80);
    debounced('b');
    vi.advanceTimersByTime(80);
    expect(fn).not.toHaveBeenCalled();
    vi.advanceTimersByTime(20);
    expect(fn).toHaveBeenCalledTimes(1);
    expect(fn).toHaveBeenCalledWith('b');
  });

  it('cancel 丢弃待执行调用，flush 立即执行并清理状态', () => {
    const fn = vi.fn((_value: string): void => {});
    const debounced = debounce(fn, 100);
    debounced('a');
    debounced.cancel();
    expect(debounced.pending).toBe(false);
    vi.advanceTimersByTime(200);
    expect(fn).not.toHaveBeenCalled();

    debounced('b');
    debounced.flush();
    expect(fn).toHaveBeenCalledTimes(1);
    expect(fn).toHaveBeenCalledWith('b');
    expect(debounced.pending).toBe(false);
    vi.advanceTimersByTime(200);
    expect(fn).toHaveBeenCalledTimes(1);
  });
});

describe('throttle', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it('窗口内首次立即执行，后续调用合并为最后一次尾随调用', () => {
    const fn = vi.fn((_value: string): void => {});
    const throttled = throttle(fn, 100);
    throttled('a');
    expect(fn).toHaveBeenCalledTimes(1);
    expect(fn).toHaveBeenLastCalledWith('a');
    throttled('b');
    throttled('c');
    expect(fn).toHaveBeenCalledTimes(1);
    expect(throttled.pending).toBe(true);
    vi.advanceTimersByTime(100);
    expect(fn).toHaveBeenCalledTimes(2);
    expect(fn).toHaveBeenLastCalledWith('c');
    expect(throttled.pending).toBe(false);
  });

  it('尾随调用执行后开启新的冷却窗口', () => {
    const fn = vi.fn((_value: string): void => {});
    const throttled = throttle(fn, 100);
    throttled('a');
    vi.advanceTimersByTime(50);
    throttled('b');
    vi.advanceTimersByTime(50);
    expect(fn).toHaveBeenCalledTimes(2);
    expect(fn).toHaveBeenLastCalledWith('b');

    throttled('c');
    expect(fn).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(99);
    expect(fn).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(1);
    expect(fn).toHaveBeenCalledTimes(3);
    expect(fn).toHaveBeenLastCalledWith('c');
  });

  it('窗口结束且无尾随调用后，下一次调用立即执行', () => {
    const fn = vi.fn((_value: string): void => {});
    const throttled = throttle(fn, 100);
    throttled('a');
    vi.advanceTimersByTime(100);
    expect(fn).toHaveBeenCalledTimes(1);
    throttled('b');
    expect(fn).toHaveBeenCalledTimes(2);
    expect(fn).toHaveBeenLastCalledWith('b');
  });

  it('cancel 丢弃尾随调用；flush 立即执行并结束冷却窗口', () => {
    const fn = vi.fn((_value: string): void => {});
    const throttled = throttle(fn, 100);
    throttled('a');
    throttled('b');
    throttled.cancel();
    expect(throttled.pending).toBe(false);
    vi.advanceTimersByTime(200);
    expect(fn).toHaveBeenCalledTimes(1);

    throttled('c');
    throttled('d');
    throttled.flush();
    expect(fn).toHaveBeenCalledTimes(3);
    expect(fn).toHaveBeenLastCalledWith('d');
    expect(throttled.pending).toBe(false);

    throttled('e');
    expect(fn).toHaveBeenCalledTimes(4);
    expect(fn).toHaveBeenLastCalledWith('e');
  });
});

// ═══════════════════════════════════════════════════════════════
// json.ts
// ═══════════════════════════════════════════════════════════════
describe('safeJsonParse', () => {
  it('解析合法 JSON，失败或非法输入返回 fallback', () => {
    expect(safeJsonParse<{ a: number }>('{"a":1}')).toEqual({ a: 1 });
    expect(safeJsonParse('[1,2]')).toEqual([1, 2]);
    expect(safeJsonParse('not json')).toBeNull();
    expect(safeJsonParse('not json', { ok: false })).toEqual({ ok: false });
    expect(safeJsonParse('', { fallback: true })).toEqual({ fallback: true });
    expect(safeJsonParse(undefined as unknown as string, 'fallback')).toBe('fallback');
  });
});

describe('extractJsonFromText', () => {
  it('解析整段 JSON 对象、数组与嵌套结构', () => {
    expect(extractJsonFromText('{"a":1}')).toEqual({ a: 1 });
    expect(extractJsonFromText('  [1, 2, {"nested": {"deep": true}}] ')).toEqual([1, 2, { nested: { deep: true } }]);
    const payload = {
      message: '包含 } 与 { 以及 "引号" 的文本',
      nested: { items: [{ id: 1 }, { id: 2 }] },
    };
    expect(extractJsonFromText(JSON.stringify(payload))).toEqual(payload);
  });

  it('从 Markdown 围栏中提取 JSON（json 标签、无标签、行内围栏、围栏内标量）', () => {
    const fenced = '说明文字\n```json\n{"name":"测试","count":2}\n```\n结束';
    expect(extractJsonFromText(fenced)).toEqual({ name: '测试', count: 2 });

    const generic = '```\n[{"a":1}]\n```';
    expect(extractJsonFromText(generic)).toEqual([{ a: 1 }]);

    const inline = '前文```json {"ok":true}```后文';
    expect(extractJsonFromText(inline)).toEqual({ ok: true });

    const scalar = '```json\n"hello"\n```';
    expect(extractJsonFromText(scalar)).toBe('hello');
  });

  it('容忍尾随逗号，同时保留字符串内部的逗号与括号', () => {
    const withTrailing = '{"a":1, "b":[1,2,], "c":{"d":3,},}';
    expect(extractJsonFromText(withTrailing)).toEqual({ a: 1, b: [1, 2], c: { d: 3 } });

    const inString = '{"text":"保留 ,} 与 ,] 原样",}';
    expect(extractJsonFromText(inString)).toEqual({ text: '保留 ,} 与 ,] 原样' });

    expect(extractJsonFromText('[1,2,3,]')).toEqual([1, 2, 3]);
    expect(extractJsonFromText('结果：\n```json\n{"list":[{"id":1},],}\n```')).toEqual({ list: [{ id: 1 }] });
  });

  it('跳过散文中的无效花括号与未闭合花括号，提取后续配平的嵌套 JSON', () => {
    const withNoise = '前面的说明 {不是 JSON} 以及 [另一个] 然后结果是 {"outer":{"inner":{"value":42}}} 谢谢';
    expect(extractJsonFromText(withNoise)).toEqual({ outer: { inner: { value: 42 } } });

    const unclosed = 'if (x) { 未闭合 {"ok": true}';
    expect(extractJsonFromText(unclosed)).toEqual({ ok: true });

    const multiple = '{"first":1} 然后 {"second":2}';
    expect(extractJsonFromText(multiple)).toEqual({ first: 1 });
  });

  it('找不到 JSON 时返回 fallback 或 null', () => {
    expect(extractJsonFromText('没有 JSON 内容')).toBeNull();
    expect(extractJsonFromText('', { fallback: 1 })).toEqual({ fallback: 1 });
    expect(extractJsonFromText(null, 'fallback')).toBe('fallback');
    expect(extractJsonFromText(undefined)).toBeNull();
    expect(extractJsonFromText('{invalid')).toBeNull();
  });
});

describe('deepClone', () => {
  it('深拷贝嵌套对象与数组，结果相等且互不共享引用', () => {
    const original = { a: 1, nested: { list: [1, { b: 2 }] } };
    const clone = deepClone(original);
    expect(clone).toEqual(original);
    expect(clone).not.toBe(original);
    expect(clone.nested).not.toBe(original.nested);
    expect(clone.nested.list).not.toBe(original.nested.list);
    expect(clone.nested.list[1]).not.toBe(original.nested.list[1]);
    clone.nested.list.push(3);
    expect(original.nested.list).toHaveLength(2);
  });

  it('null/undefined 原样返回', () => {
    expect(deepClone(null)).toBeNull();
    expect(deepClone(undefined)).toBeUndefined();
  });
});

describe('stableStringify', () => {
  it('对象键排序稳定，数组保持原顺序', () => {
    const left = { b: 1, a: { d: [3, { z: 1, y: 2 }], c: 2 } };
    const right = { a: { c: 2, d: [3, { y: 2, z: 1 }] }, b: 1 };
    expect(stableStringify(left)).toBe(stableStringify(right));
    expect(stableStringify(left)).toBe('{"a":{"c":2,"d":[3,{"y":2,"z":1}]},"b":1}');
    expect(stableStringify([2, 1])).toBe('[2,1]');
  });

  it('保留自有 __proto__ 键且不污染原型', () => {
    const value: unknown = JSON.parse('{"b":1,"__proto__":{"polluted":true},"a":2}');
    const text = stableStringify(value);
    expect(text).toBe('{"__proto__":{"polluted":true},"a":2,"b":1}');
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });
});

describe('isPlainObject', () => {
  it('识别普通对象与 null 原型对象，拒绝数组、内建对象与类实例', () => {
    expect(isPlainObject({})).toBe(true);
    expect(isPlainObject({ a: 1 })).toBe(true);
    expect(isPlainObject(Object.create(null))).toBe(true);
    expect(isPlainObject([])).toBe(false);
    expect(isPlainObject(null)).toBe(false);
    expect(isPlainObject(undefined)).toBe(false);
    expect(isPlainObject('text')).toBe(false);
    expect(isPlainObject(42)).toBe(false);
    expect(isPlainObject(new Date())).toBe(false);
    expect(isPlainObject(() => undefined)).toBe(false);
    class Sample { value = 1; }
    expect(isPlainObject(new Sample())).toBe(false);
  });
});

describe('deepMerge', () => {
  it('深度合并对象并覆盖标量，不修改输入对象', () => {
    const target = { a: 1, nested: { keep: true, replace: 'old' }, list: [1, 2] };
    const source = { nested: { replace: 'new', added: 2 }, list: [3], extra: { x: 1 } };
    const merged = deepMerge(target, source);
    expect(merged).toEqual({
      a: 1,
      nested: { keep: true, replace: 'new', added: 2 },
      list: [3],
      extra: { x: 1 },
    });
    expect(target).toEqual({ a: 1, nested: { keep: true, replace: 'old' }, list: [1, 2] });
    expect(merged).not.toBe(target);
    expect(merged.nested).not.toBe(target.nested);
    expect(merged.nested).not.toBe(source.nested);
  });

  it('source 对象遇到非对象 target 时整体替换，source 数组替换 target 数组', () => {
    const replaced = deepMerge({ a: null as unknown, b: { y: 2 } }, { a: { deep: 1 }, b: [1] });
    expect(replaced).toEqual({ a: { deep: 1 }, b: [1] });
    expect(deepMerge({ a: 1 }, 'not-object' as unknown)).toEqual({ a: 1 });
  });

  it('跳过 __proto__/constructor/prototype 键，防止原型污染', () => {
    const malicious = JSON.parse(
      '{"__proto__":{"polluted":true},"constructor":{"prototype":{"polluted":true}},"prototype":{"polluted":true},"safe":1}',
    );
    const target: Record<string, unknown> = { existing: 1 };
    const merged = deepMerge(target, malicious);
    expect(merged).toEqual({ existing: 1, safe: 1 });
    expect(Object.prototype.hasOwnProperty.call(merged, '__proto__')).toBe(false);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();

    const nested = deepMerge({ nested: { ok: 1 } }, { nested: JSON.parse('{"__proto__":{"polluted":true},"keep":2}') });
    expect(nested).toEqual({ nested: { ok: 1, keep: 2 } });
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });
});

// ═══════════════════════════════════════════════════════════════
// html.ts
// ═══════════════════════════════════════════════════════════════
describe('escapeHtml', () => {
  it('转义五种 HTML 特殊字符', () => {
    expect(escapeHtml('a&b')).toBe('a&amp;b');
    expect(escapeHtml('a<b')).toBe('a&lt;b');
    expect(escapeHtml('a>b')).toBe('a&gt;b');
    expect(escapeHtml('a"b')).toBe('a&quot;b');
    expect(escapeHtml("a'b")).toBe('a&#039;b');
    expect(escapeHtml('<script>alert("xss")</script>')).toBe(
      '&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;',
    );
  });

  it('空字符串、非字符串返回空串，纯文本不变', () => {
    expect(escapeHtml('')).toBe('');
    expect(escapeHtml(null as unknown as string)).toBe('');
    expect(escapeHtml(undefined as unknown as string)).toBe('');
    expect(escapeHtml(123 as unknown as string)).toBe('');
    expect(escapeHtml('hello world 你好')).toBe('hello world 你好');
  });
});

describe('stripHtmlTags', () => {
  it('移除标签并保留文本内容', () => {
    expect(stripHtmlTags('<div>你好<b>世界</b></div>')).toBe('你好世界');
    expect(stripHtmlTags('<a href="x">链接</a><br><p>第二段</p>')).toBe('链接第二段');
    expect(stripHtmlTags('<img src="x" onerror="alert(1)">')).toBe('');
  });

  it('不把没有闭合尖括号的比较符号当标签', () => {
    expect(stripHtmlTags('a < b')).toBe('a < b');
  });

  it('空字符串与非字符串返回空串', () => {
    expect(stripHtmlTags('')).toBe('');
    expect(stripHtmlTags(null as unknown as string)).toBe('');
  });
});

describe('sanitizeToastHtml', () => {
  it('骰子形状 div/span/table + style/class 原样通过', () => {
    const dice = '<div style="display:flex; gap:6px"><span style="font-weight:600">掷骰结果</span>'
      + '<table style="border-collapse:collapse"><tbody><tr><td style="padding:2px 8px; border:1px solid #999" colspan="2">6</td></tr></tbody></table></div>';
    expect(sanitizeToastHtml(dice)).toBe(dice);
  });

  it('裸 <tr> 由解析器补齐 tbody，与直写 innerHTML 的最终 DOM 一致', () => {
    const out = sanitizeToastHtml('<table style="border-collapse:collapse"><tr><td>6</td></tr></table>');
    expect(out).toBe('<table style="border-collapse:collapse"><tbody><tr><td>6</td></tr></tbody></table>');
  });

  it('保留插件按钮标识、style 与排版，剥除 on* 事件属性', () => {
    const shape = '<div>正文替换完成<button id="acu-opt-stop-btn" style="border: 1px solid #7d4940; cursor: pointer;">取消优化</button><br><small style="opacity:0.7">摘要文本</small></div>';
    expect(sanitizeToastHtml(shape)).toBe(shape);

    const withEvents = '<div onclick="alert(1)" onmouseover="x()" style="color:red" class="t">文本</div>';
    expect(sanitizeToastHtml(withEvents)).toBe('<div style="color:red" class="t">文本</div>');
  });

  it('危险标签连内容整个移除', () => {
    expect(sanitizeToastHtml('<div>a<script>alert(1)</script>b</div>')).toBe('<div>ab</div>');
    const dirty = '<div>x<style>.p{color:red}</style><iframe src="https://evil.test"></iframe>'
      + '<object data="x"></object><embed src="y"><link rel="stylesheet" href="z"><meta http-equiv="refresh" content="0"></div>';
    expect(sanitizeToastHtml(dirty)).toBe('<div>x</div>');
  });

  it('a href 与 img src 走 URL 白名单并剥离混淆协议', () => {
    expect(sanitizeToastHtml('<a href="javascript:alert(1)">点我</a>')).toBe('<a>点我</a>');
    expect(sanitizeToastHtml('<a href="data:text/html;base64,PHNjcmlwdD4=">点我</a>')).toBe('<a>点我</a>');
    expect(sanitizeToastHtml('<a href="java&#9;script:alert(1)">点我</a>')).toBe('<a>点我</a>');
    expect(sanitizeToastHtml('<a href="https://example.com/doc">文档</a>')).toBe('<a href="https://example.com/doc">文档</a>');

    expect(sanitizeToastHtml('<img src="https://example.com/a.png">')).toBe('<img src="https://example.com/a.png">');
    expect(sanitizeToastHtml('<img src="data:image/png;base64,iVBOR">')).toBe('<img src="data:image/png;base64,iVBOR">');
    expect(sanitizeToastHtml('<img src="data:image/svg+xml;base64,PHN2Zz4=">')).toBe('<img>');
    expect(sanitizeToastHtml('<img src="data:text/html,<script>alert(1)</script>">')).toBe('<img>');
    expect(sanitizeToastHtml('<img src="javascript:alert(1)">')).toBe('<img>');
  });

  it('未知标签解包保留内部合法内容，未知属性与非法按钮属性剥除', () => {
    expect(sanitizeToastHtml('<custom-el>前<b>中</b>后</custom-el>')).toBe('前<b>中</b>后');

    const cell = '<table><tbody><tr><td colspan="2" rowspan="1" width="10" formaction="x" srcdoc="y">v</td></tr></tbody></table>';
    expect(sanitizeToastHtml(cell)).toBe('<table><tbody><tr><td colspan="2" rowspan="1" width="10">v</td></tr></tbody></table>');

    expect(sanitizeToastHtml('<button id="acu-opt-stop" type="button">停止</button>'))
      .toBe('<button id="acu-opt-stop" type="button">停止</button>');
    expect(sanitizeToastHtml('<button id="external" type="submit">提交</button>')).toBe('<button>提交</button>');
  });

  it('style 仅保留白名单声明，position 等危险声明被移除', () => {
    expect(sanitizeToastHtml('<div style="position:fixed;color:red">x</div>')).toBe('<div style="color:red">x</div>');
    expect(sanitizeToastHtml('<div style="display:flex; background-image:url(x)">x</div>')).toBe('<div style="display:flex">x</div>');
  });

  it('纯文本原样返回，孤立 < 按解析器语义转义', () => {
    expect(sanitizeToastHtml('没有标记的普通消息')).toBe('没有标记的普通消息');
    expect(sanitizeToastHtml('普通消息 < 提示')).toBe('普通消息 &lt; 提示');
  });

  it('非 DOM 环境返回空串', () => {
    vi.stubGlobal('DOMParser', undefined);
    expect(sanitizeToastHtml('<div>文本</div>')).toBe('');
    vi.unstubAllGlobals();
    expect(sanitizeToastHtml('<div>文本</div>')).toBe('<div>文本</div>');
  });
});

// ═══════════════════════════════════════════════════════════════
// sha256.ts
// ═══════════════════════════════════════════════════════════════
describe('sha256Hex', () => {
  it('与 FIPS 180-4 / Node crypto 测试向量一致', () => {
    expect(sha256Hex('')).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
    expect(sha256Hex('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    expect(sha256Hex('The quick brown fox jumps over the lazy dog'))
      .toBe('d7a8fbb307d7809469ca9abcb0082e4f8d5651e46d3cdb762d02d0bf37c9e592');
    expect(sha256Hex('a'.repeat(55))).toBe('9f4390f8d30c2dd92ec9f095b65e2b9ae9b0a925a5258e241c9f1e910f734318');
    expect(sha256Hex('a'.repeat(56))).toBe('b35439a4ac6f0948b6d6f9e3c6af0f5f590ce20f1bde7090ef7970686ec6738a');
    expect(sha256Hex('a'.repeat(64))).toBe('ffe054fe7ae0cb6dc65c3af9b61d5209f439851db43d0ba5997337df154668eb');
  });

  it('UTF-8 编码与 Web Crypto 一致（中文、emoji、长文本、孤立代理项）', () => {
    expect(sha256Hex('中文')).toBe('72726d8818f693066ceb69afa364218b692e62ea92b385782363780f47529c21');
    expect(sha256Hex('数据库重构😀')).toBe('e0faa51a76547c9b79f3f101bd35bcfd8410b1398eb378a881ab603fa00b600f');
    expect(sha256Hex('x'.repeat(1000))).toBe('44f8354494a5ba03ba1792a8d3e9c534c47a9181980fde7a3f44b06ef2ae7c7f');
    expect(sha256Hex('\uD800')).toBe(sha256Hex('\uFFFD'));
  });

  it('输出恒为 64 位小写十六进制且确定性可复现', () => {
    const first = sha256Hex('内容寻址原文');
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(sha256Hex('内容寻址原文')).toBe(first);
    expect(sha256Hex('内容寻址原义')).not.toBe(first);
  });
});

// ═══════════════════════════════════════════════════════════════
// token-estimate.ts
// ═══════════════════════════════════════════════════════════════
describe('estimateTokens', () => {
  it('空字符串与非字符串返回 0', () => {
    expect(estimateTokens('')).toBe(0);
    expect(estimateTokens(null as unknown as string)).toBe(0);
    expect(estimateTokens(undefined as unknown as string)).toBe(0);
  });

  it('纯 CJK 文本延续旧版 ceil(字符数 / 1.5) 回退口径', () => {
    for (const sample of ['你好', '你好世界', '数据库重构测试', '一二三四五六七八九十', '你好，世界。']) {
      expect(estimateTokens(sample)).toBe(Math.ceil(sample.length / 1.5));
    }
  });

  it('拉丁文本按约 4 字符 / token 估算', () => {
    expect(estimateTokens('a')).toBe(1);
    expect(estimateTokens('abc')).toBe(1);
    expect(estimateTokens('abcd')).toBe(1);
    expect(estimateTokens('abcde')).toBe(2);
    expect(estimateTokens('hello world')).toBe(3);
  });

  it('中英混排按各自权重合并后向上取整', () => {
    expect(estimateTokens('你好abcde')).toBe(3);
    expect(estimateTokens('数据库hello')).toBe(4);
  });
});

describe('truncateToTokenBudget', () => {
  it('预算非正数、NaN 或空文本返回空串；Infinity 原样返回', () => {
    expect(truncateToTokenBudget('abc', 0)).toBe('');
    expect(truncateToTokenBudget('abc', -3)).toBe('');
    expect(truncateToTokenBudget('abc', Number.NaN)).toBe('');
    expect(truncateToTokenBudget('abc', undefined as unknown as number)).toBe('');
    expect(truncateToTokenBudget('', 5)).toBe('');
    expect(truncateToTokenBudget('你好世界', Infinity)).toBe('你好世界');
  });

  it('预算内文本原样返回', () => {
    expect(truncateToTokenBudget('你好', 5)).toBe('你好');
    expect(truncateToTokenBudget('hello', 2)).toBe('hello');
    expect(truncateToTokenBudget('abcdef', 10)).toBe('abcdef');
  });

  it('按 CJK 与拉丁权重截取最长前缀', () => {
    expect(truncateToTokenBudget('abcdefghij', 2)).toBe('abcdefgh');
    expect(truncateToTokenBudget('一二三四五六七八九十', 3)).toBe('一二三四');
    expect(truncateToTokenBudget('一二三四五六七八九十', 4)).toBe('一二三四五六');
    expect(truncateToTokenBudget('你好abcde', 2)).toBe('你好ab');
  });

  it('截断结果满足预算且再追加下一个字符即超预算', () => {
    const text = '你好世界abcde😀测试123456';
    for (let budget = 0; budget <= 12; budget += 1) {
      const truncated = truncateToTokenBudget(text, budget);
      expect(text.startsWith(truncated)).toBe(true);
      expect(estimateTokens(truncated)).toBeLessThanOrEqual(budget);
      if (truncated.length < text.length) {
        const nextChar = Array.from(text.slice(truncated.length))[0];
        expect(estimateTokens(truncated + nextChar)).toBeGreaterThan(budget);
      }
    }
  });

  it('不拆分 UTF-16 代理对', () => {
    expect(truncateToTokenBudget('😀abcdef', 1)).toBe('😀ab');
    expect(truncateToTokenBudget('abc😀', 1)).toBe('abc');
  });
});
