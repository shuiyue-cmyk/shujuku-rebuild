
export function abortableDelay(ms: number, signal?: AbortSignal | null): Promise<void> {
  return new Promise<void>(resolve => {
    if (signal?.aborted) { resolve(); return; }

    let timer: ReturnType<typeof setTimeout> | null = null;

    const done = () => {
      if (timer !== null) { clearTimeout(timer); timer = null; }
      if (signal) {
        try { signal.removeEventListener('abort', done); } catch (_) {  }
      }
      resolve();
    };

    timer = setTimeout(done, ms);

    if (signal) {
      signal.addEventListener('abort', done, { once: true });
    }
  });
}
