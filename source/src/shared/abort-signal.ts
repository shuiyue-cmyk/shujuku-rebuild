function abortReason_ACU(signal: AbortSignal): unknown {
    if (signal.reason !== undefined) return signal.reason;
    if (typeof DOMException === 'function') return new DOMException('本轮已停止。', 'AbortError');
    return Object.assign(new Error('本轮已停止。'), { name: 'AbortError' });
}

// 部分移动端 WebView 支持 AbortController，但缺少 throwIfAborted 和 reason。
export function throwIfAborted_ACU(signal?: AbortSignal | null): void {
    if (signal?.aborted) throw abortReason_ACU(signal);
}

/** 等待可协作取消的任务；迟到 Promise 仍被观察，副作用由任务内信号/身份检查阻断。 */
export async function runWithAbortSignal_ACU<T>(
    signal: AbortSignal | undefined,
    run: () => Promise<T>,
): Promise<T> {
    throwIfAborted_ACU(signal);
    if (!signal) return run();
    return new Promise<T>((resolve, reject) => {
        const abort = () => reject(abortReason_ACU(signal));
        signal.addEventListener('abort', abort, { once: true });
        Promise.resolve().then(() => {
            throwIfAborted_ACU(signal);
            return run();
        }).then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
    });
}
