
export type AcuHostKind = 'tauritavern' | 'luker' | 'sillytavern';

function tauriWindow(): any {
  return (typeof window !== 'undefined' ? window : globalThis) as any;
}

export function getAcuHostKind(): AcuHostKind {
  const w = tauriWindow();
  if (w.__TAURITAVERN__) return 'tauritavern';
  if (w.Luker?.getContext) return 'luker';
  return 'sillytavern';
}

export function isAcuTauriRuntime(): boolean {
  return getAcuHostKind() === 'tauritavern';
}

export function getAcuTauriReady(): { ready: boolean; promise: Promise<void> | null } {
  const w = tauriWindow();
  const ready = w.__TAURITAVERN__?.ready || w.__TAURITAVERN_MAIN_READY__;
  if (ready && typeof ready.then === 'function') {
    return { ready: false, promise: ready as Promise<void> };
  }
  return { ready: Boolean(ready), promise: null };
}

export async function awaitAcuTauriReady_ACU(timeoutMs: number): Promise<boolean> {
  const { ready, promise } = getAcuTauriReady();
  if (ready) return true;
  if (!promise) return false;
  const outcome: 'resolved' | 'rejected' | 'timeout' = await Promise.race([
    promise.then(() => 'resolved' as const, () => 'rejected' as const),
    new Promise<'timeout'>((r) => setTimeout(() => r('timeout'), Math.max(0, timeoutMs))),
  ]);
  if (outcome === 'resolved') return true;
  if (outcome === 'rejected') return false;
  return getAcuTauriReady().ready;
}

export async function waitForAcuHostReady(maxWaitMs = 15000): Promise<boolean> {
  const start = Date.now();

  const getContextReady = (): boolean => {
    try {
      const w = tauriWindow();
      if (typeof w.SillyTavern?.getContext !== 'function') return false;
      const ctx = w.SillyTavern.getContext();
      return !!(ctx?.eventSource && ctx?.eventTypes && typeof ctx?.saveSettingsDebounced === 'function');
    } catch {
      return false;
    }
  };

  while (Date.now() - start < maxWaitMs) {
    const isTauri = isAcuTauriRuntime();
    if (getContextReady()) {
      // TauriTavern 的上下文可能先于主窗口接桥完成，仍须等宿主就绪信号。
      if (!isTauri) return true;
      if (await awaitAcuTauriReady_ACU(Math.max(0, maxWaitMs - (Date.now() - start)))) return true;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  const finalIsTauri = isAcuTauriRuntime();
  return finalIsTauri ? (getAcuTauriReady().ready && getContextReady()) : getContextReady();
}

export const ACU_REQUIRED_TAURITAVERN_VERSION = '2.4.0';

export function parseAcuVersionParts(value: unknown): [number, number, number] | null {
  const text = String(value ?? '').trim().replace(/^v/i, '');
  const match = text.match(/^(\d+)\.(\d+)\.(\d+)/);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

export function compareAcuVersions(a: unknown, b: unknown): number | null {
  const left = parseAcuVersionParts(a);
  const right = parseAcuVersionParts(b);
  if (!left || !right) return null;
  for (let i = 0; i < 3; i += 1) {
    if (left[i] !== right[i]) return left[i] < right[i] ? -1 : 1;
  }
  return 0;
}

function stashAcuTauriVersion_ACU(version: string): void {
  try { (globalThis as any).__ACU_TAURI_VERSION__ = version; } catch {  }
}

export async function readAcuTauriVersion(): Promise<string | null> {
  if (!isAcuTauriRuntime()) return null;
  try {
    const fetchFn = (globalThis as any).fetch;
    if (typeof fetchFn === 'function') {
      const response = await fetchFn('/version');
      const info = await (response as any)?.json?.();
      const version = typeof info?.tauriVersion === 'string' ? info.tauriVersion.trim() : '';
      if (version) {
        stashAcuTauriVersion_ACU(version);
        return version;
      }
    }
  } catch {  }
  const w = tauriWindow();
  const safeInvoke = w.__TAURITAVERN__?.invoke?.safeInvoke;
  if (typeof safeInvoke !== 'function') return null;
  try {
    const info = await safeInvoke('get_client_version');
    const version = typeof info?.tauriVersion === 'string' ? info.tauriVersion.trim() : '';
    if (!version) return null;
    stashAcuTauriVersion_ACU(version);
    return version;
  } catch {
    return null;
  }
}

export function readCachedAcuTauriVersion_ACU(): string {
  try {
    const version = (globalThis as any).__ACU_TAURI_VERSION__;
    return typeof version === 'string' && version ? version : 'unavailable';
  } catch {
    return 'unavailable';
  }
}

export function readPanelRuntimeSnapshot_ACU(): { profile: string; manager: string } {
  let profile = 'unavailable';
  try {
    const stored = (globalThis as any).localStorage?.getItem?.('tt:panelRuntimeProfile');
    if (typeof stored === 'string' && stored) profile = stored;
  } catch {
    profile = 'unreadable';
  }
  let manager = 'absent';
  try {
    const runtime = (globalThis as any).__TAURITAVERN_PANEL_RUNTIME__;
    if (runtime) {
      const count = (runtime as any).parkedCount ?? (runtime as any).activeCount ?? null;
      manager = count === null ? 'present' : `present (count=${String(count)})`;
    }
  } catch {
    manager = 'unreadable';
  }
  return { profile, manager };
}

export function isAcuTauriVersionOutdated(
  version: unknown,
  required: string = ACU_REQUIRED_TAURITAVERN_VERSION,
): boolean {
  const compared = compareAcuVersions(version, required);
  return compared === null ? false : compared < 0;
}
