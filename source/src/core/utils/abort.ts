const DEFAULT_ABORT_MESSAGE = '本轮已停止。';

/** 旧 WebView 可能缺少 DOMException 构造器；始终返回名为 AbortError 的错误。 */
export function createAbortError(message = DEFAULT_ABORT_MESSAGE): Error {
  if (typeof DOMException === 'function') {
    try {
      return new DOMException(message, 'AbortError') as unknown as Error;
    } catch {
      // 某些旧环境暴露 DOMException 但构造失败，回退到普通 Error。
    }
  }
  const error = new Error(message);
  error.name = 'AbortError';
  return error;
}

export function isAbortError(error: unknown): error is { name: 'AbortError' } {
  return typeof error === 'object' && error !== null && (error as { name?: unknown }).name === 'AbortError';
}

/** 保留 abort(reason) 传入的原对象；旧 WebView 缺少 signal.reason 时回退到新 AbortError。 */
export function getAbortReason(signal: AbortSignal): unknown {
  const reason = (signal as { reason?: unknown }).reason;
  return reason !== undefined ? reason : createAbortError();
}

// 不依赖 signal.throwIfAborted / signal.reason，移动端 WebView 同样可用。
export function throwIfAborted(signal?: AbortSignal | null): void {
  if (signal?.aborted) throw getAbortReason(signal);
}

/**
 * 等待指定毫秒数；signal 中止时立即 resolve（不 reject），与旧版 abortableDelay 契约一致。
 */
export function abortableDelay(ms: number, signal?: AbortSignal | null): Promise<void> {
  return new Promise<void>((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    let timer: ReturnType<typeof setTimeout> | null = null;
    const finish = (): void => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (signal) {
        try {
          signal.removeEventListener('abort', finish);
        } catch {
          // 忽略个别 WebView 的 removeEventListener 异常。
        }
      }
      resolve();
    };
    const delayMs = Number.isFinite(ms) ? Math.max(0, ms) : 0;
    timer = setTimeout(finish, delayMs);
    if (signal) signal.addEventListener('abort', finish, { once: true });
  });
}

interface AbortSignalConstructorWithAny {
  any?: (signals: AbortSignal[]) => AbortSignal;
}

/**
 * 合并多个中止信号；优先使用 AbortSignal.any，旧 WebView 走手动监听回退。
 */
export function combineAbortSignals(signals: readonly (AbortSignal | null | undefined)[]): AbortSignal {
  const validSignals = signals.filter((signal): signal is AbortSignal => Boolean(signal));
  const nativeAny = typeof AbortSignal === 'function'
    ? (AbortSignal as AbortSignalConstructorWithAny).any
    : undefined;
  if (typeof nativeAny === 'function') {
    try {
      return nativeAny.call(AbortSignal, validSignals);
    } catch {
      // 不完整的实现回退到手动合并。
    }
  }
  return combineAbortSignalsManually(validSignals);
}

function combineAbortSignalsManually(signals: readonly AbortSignal[]): AbortSignal {
  const controller = new AbortController();
  if (signals.length === 0) return controller.signal;

  const alreadyAborted = signals.find((signal) => signal.aborted);
  if (alreadyAborted) {
    controller.abort(getAbortReason(alreadyAborted));
    return controller.signal;
  }

  const removers: Array<() => void> = [];
  const onAbort = (event: Event): void => {
    const source = event.currentTarget as AbortSignal | null;
    for (const remove of removers.splice(0)) remove();
    controller.abort(source ? getAbortReason(source) : createAbortError());
  };
  for (const signal of signals) {
    signal.addEventListener('abort', onAbort, { once: true });
    removers.push(() => signal.removeEventListener('abort', onAbort));
  }
  return controller.signal;
}
