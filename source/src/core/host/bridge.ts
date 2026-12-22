/**
 * Host bridge: live SillyTavern/TauriTavern context access and readiness.
 *
 * Core contracts require only `SillyTavern.getContext()` and, on TauriTavern,
 * `__TAURITAVERN__.ready`; TavernHelper/jQuery/toastr are never required here.
 */

import {
  HOST_READY_POLL_INTERVAL_MS,
  HOST_READY_TIMEOUT_MS,
} from '../constants';
import type { HostContext } from '../types/host';
import { detectHostEnvironment } from './runtime-env';

interface HostWindowGlobals {
  SillyTavern?: {
    getContext?: () => unknown;
    [key: string]: unknown;
  };
  Luker?: {
    getContext?: () => unknown;
    [key: string]: unknown;
  };
  __TAURITAVERN__?: {
    ready?: unknown;
    [key: string]: unknown;
  } | null;
  __TAURITAVERN_MAIN_READY__?: unknown;
  [key: string]: unknown;
}

export interface TauriReadyState {
  /** `true` only for a non-promise truthy ready flag. */
  ready: boolean;
  promise: Promise<unknown> | null;
}

/** Main host window; falls back to `globalThis` outside a windowed environment. */
export function getHostWindow(): Window {
  return (typeof window !== 'undefined' ? window : globalThis) as unknown as Window;
}

function getHostGlobals(): HostWindowGlobals {
  return getHostWindow() as unknown as HostWindowGlobals;
}

function resolveRawSillyTavern(): { getContext?: () => unknown; [key: string]: unknown } | undefined {
  try {
    const globals = getHostGlobals();
    const st = globals.SillyTavern;
    if (st && (typeof st === 'object' || typeof st === 'function')) {
      return st as { getContext?: () => unknown; [key: string]: unknown };
    }
    const luker = globals.Luker;
    if (luker && (typeof luker === 'object' || typeof luker === 'function')) {
      return luker as { getContext?: () => unknown; [key: string]: unknown };
    }
    return undefined;
  } catch {
    return undefined;
  }
}

const liveContextProxies = new WeakMap<object, HostContext>();

/**
 * Wraps `SillyTavern.getContext()` in a live Proxy so every property read reflects the
 * latest host snapshot, matching the legacy context facade.
 */
function createLiveContextProxy(raw: { getContext: () => unknown }): HostContext {
  const cached = liveContextProxies.get(raw);
  if (cached) return cached;

  const readSnapshot = (): unknown => {
    try {
      return raw.getContext();
    } catch {
      return undefined;
    }
  };

  const proxy = new Proxy({} as HostContext, {
    get(_target, property) {
      const snapshot = readSnapshot();
      if (snapshot === null || snapshot === undefined) return undefined;
      try {
        return (snapshot as Record<PropertyKey, unknown>)[property];
      } catch {
        return undefined;
      }
    },
    has(_target, property) {
      const snapshot = readSnapshot();
      if (snapshot === null || (typeof snapshot !== 'object' && typeof snapshot !== 'function')) return false;
      try {
        return property in (snapshot as object);
      } catch {
        return false;
      }
    },
    ownKeys() {
      const snapshot = readSnapshot();
      if (snapshot === null || (typeof snapshot !== 'object' && typeof snapshot !== 'function')) return [];
      try {
        return Reflect.ownKeys(snapshot as object);
      } catch {
        return [];
      }
    },
    getOwnPropertyDescriptor(_target, property) {
      const snapshot = readSnapshot();
      if (snapshot === null || (typeof snapshot !== 'object' && typeof snapshot !== 'function')) return undefined;
      try {
        const descriptor = Reflect.getOwnPropertyDescriptor(snapshot as object, property);
        return descriptor ? { ...descriptor, configurable: true } : undefined;
      } catch {
        return undefined;
      }
    },
  });

  liveContextProxies.set(raw, proxy);
  return proxy;
}

/** Live SillyTavern context; `undefined` when no host context surface exists. */
export function getSillyTavernContext(): HostContext | undefined {
  try {
    const raw = resolveRawSillyTavern();
    if (!raw) return undefined;
    if (typeof raw.getContext === 'function') {
      return createLiveContextProxy(raw as { getContext: () => unknown });
    }
    // Legacy fallback: a raw host object without getContext is exposed as-is.
    return raw as unknown as HostContext;
  } catch {
    return undefined;
  }
}

/** Context snapshot has the core fields required before initialization. */
export function isHostContextReady(): boolean {
  try {
    const context = getSillyTavernContext();
    return !!(context?.eventSource && context?.eventTypes && typeof context?.saveSettingsDebounced === 'function');
  } catch {
    return false;
  }
}

export function isTauriRuntime(): boolean {
  return detectHostEnvironment() === 'tauri-tavern';
}

/** Reads TauriTavern's ready flag, which may be a boolean, truthy object, or Promise. */
export function getTauriReadyState(): TauriReadyState {
  try {
    const globals = getHostGlobals();
    const tauri = globals.__TAURITAVERN__;
    const rawReady = ((tauri && typeof tauri === 'object' ? tauri.ready : undefined) || globals.__TAURITAVERN_MAIN_READY__) as unknown;
    if (rawReady && typeof (rawReady as { then?: unknown }).then === 'function') {
      return { ready: false, promise: Promise.resolve(rawReady as PromiseLike<unknown>) };
    }
    return { ready: Boolean(rawReady), promise: null };
  } catch {
    return { ready: false, promise: null };
  }
}

/**
 * Single-shot TauriTavern readiness check. A rejected promise resolves `false` so the
 * caller's polling loop can retry until its overall deadline.
 */
export async function awaitTauriReady(timeoutMs: number): Promise<boolean> {
  const { ready, promise } = getTauriReadyState();
  if (ready) return true;
  if (!promise) return false;

  const outcome = await new Promise<'resolved' | 'rejected' | 'timeout'>((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (value: 'resolved' | 'rejected' | 'timeout'): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      resolve(value);
    };
    timer = setTimeout(() => finish('timeout'), Math.max(0, timeoutMs));
    promise.then(
      () => finish('resolved'),
      () => finish('rejected'),
    );
  });

  if (outcome === 'resolved') return true;
  if (outcome === 'rejected') return false;
  return getTauriReadyState().ready;
}

function waitTick(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Waits until the host context snapshot is ready and, on TauriTavern, its async ABI is
 * also ready. Host kind is re-evaluated every poll because TT's ABI can appear late.
 */
export async function waitForHostReady(maxWaitMs: number = HOST_READY_TIMEOUT_MS): Promise<boolean> {
  const budget = Number.isFinite(maxWaitMs) ? Math.max(0, maxWaitMs) : HOST_READY_TIMEOUT_MS;
  const start = Date.now();

  while (Date.now() - start < budget) {
    const tauri = isTauriRuntime();
    if (isHostContextReady()) {
      if (!tauri) return true;
      const remaining = Math.max(0, budget - (Date.now() - start));
      if (await awaitTauriReady(remaining)) return true;
    }
    if (Date.now() - start >= budget) break;
    await waitTick(HOST_READY_POLL_INTERVAL_MS);
  }

  const finalTauri = isTauriRuntime();
  return finalTauri
    ? getTauriReadyState().ready && isHostContextReady()
    : isHostContextReady();
}
