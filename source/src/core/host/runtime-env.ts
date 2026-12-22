/**
 * Host runtime environment detection and single-instance guard.
 *
 * Layer: core/host (imports only core/). No TavernHelper / jQuery / toastr coupling.
 */

import { APP_ROOT_ID, INSTANCE_FLAG } from '../constants';
import type { HostEnvironment } from '../types/host';
import { logWarn } from '../utils/logger';

interface RuntimeGlobals {
  __TAURITAVERN__?: unknown;
  SillyTavern?: { getContext?: unknown };
  Luker?: { getContext?: unknown };
  document?: Document | null;
  [key: string]: unknown;
}

function resolveRuntimeWindow(): Window {
  return (typeof window !== 'undefined' ? window : globalThis) as unknown as Window;
}

/**
 * Detects the host platform. TauriTavern injects `__TAURITAVERN__`; SillyTavern (and
 * compatible forks exposing Luker's context accessor) provide `getContext()`.
 */
export function detectHostEnvironment(hostWindow: Window = resolveRuntimeWindow()): HostEnvironment {
  try {
    const globals = hostWindow as unknown as RuntimeGlobals;
    if (globals.__TAURITAVERN__) return 'tauri-tavern';
    if (
      typeof globals.SillyTavern?.getContext === 'function'
      || typeof globals.Luker?.getContext === 'function'
    ) {
      return 'silly-tavern';
    }
    return 'unknown';
  } catch {
    return 'unknown';
  }
}

/** True when running inside a recognized host (SillyTavern / TauriTavern extension context). */
export function isExtensionMode(): boolean {
  return detectHostEnvironment() !== 'unknown';
}

/**
 * A marked instance is only considered alive while its V2 UI root exists in the host
 * document. Hot-reloading/re-enabling removes the DOM root but leaves the window flag
 * behind, so a missing root allows takeover.
 */
function isPreviousInstanceDomRootAlive(hostWindow: RuntimeGlobals): boolean {
  try {
    const doc = hostWindow.document;
    if (!doc) return true;
    return !!doc.getElementById(APP_ROOT_ID);
  } catch {
    return true;
  }
}

/**
 * Acquires the process-wide instance flag. Returns `true` when another live instance
 * owns it (caller must skip initialization), `false` when this instance should proceed.
 */
export function checkAndMarkInstance(): boolean {
  const hostWindow = resolveRuntimeWindow() as unknown as RuntimeGlobals;
  if (hostWindow[INSTANCE_FLAG]) {
    if (!isPreviousInstanceDomRootAlive(hostWindow)) {
      logWarn('[HostRuntime] 检测到历史实例标记，但 UI 根节点(#acu-app-v2)已不在文档中，判定旧实例已卸载，允许本实例接管。');
      hostWindow[INSTANCE_FLAG] = true;
      return false;
    }
    logWarn('[HostRuntime] 检测到另一个实例已在运行，跳过初始化。请勿重复安装本插件。');
    return true;
  }
  hostWindow[INSTANCE_FLAG] = true;
  return false;
}

/** Rolls back the instance mark on early abort (e.g. host readiness timeout). */
export function releaseInstanceMark(): void {
  const hostWindow = resolveRuntimeWindow() as unknown as RuntimeGlobals;
  try {
    delete hostWindow[INSTANCE_FLAG];
  } catch {
    hostWindow[INSTANCE_FLAG] = false;
  }
}
