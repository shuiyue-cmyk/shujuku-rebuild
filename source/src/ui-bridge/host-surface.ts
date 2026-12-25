/**
 * ui-bridge/host-surface.ts — Host toast surface registry, DOM fallback toast,
 * build watermark badge, TauriTavern readiness helpers, and error origin classifier.
 *
 * Instance-scoped registry with pure standalone DOM/host utilities.
 * Zero legacy imports, zero `any`.
 */

import { ACU_HOST_SURFACE_CLASS, TT_MOBILE_SURFACE, applyTtMobileSurface } from './constants';

export type UiToastKind = 'info' | 'success' | 'warning' | 'error';

export interface UiToastAction {
  readonly label: string;
  readonly onClick: () => void | Promise<void>;
}

export interface UiToastPayload {
  readonly kind: UiToastKind;
  readonly text: string;
  readonly action?: UiToastAction;
  readonly durationMs?: number;
}

export interface UiSurfaceHandler {
  readonly openSettings?: (pageId?: string) => boolean | void | Promise<boolean | void>;
  readonly openVisualizer?: () => boolean | void | Promise<boolean | void>;
  readonly refreshVisualizer?: () => void | Promise<void>;
  readonly isVisualizerActive?: () => boolean;
  readonly showToast?: (payload: UiToastPayload) => void;
}

export const BUILD_BADGE_ELEMENT_ID = 'acu-build-stamp-badge';
export const HOST_TOAST_CONTAINER_ID = 'acu-host-toast-container';

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function resolveDocument(explicit?: Document | null): Document | null {
  if (explicit !== undefined) {
    return explicit;
  }
  if (typeof document !== 'undefined') {
    return document;
  }
  return null;
}

function resolveWindow(explicit?: Record<string, unknown> | null): Record<string, unknown> | null {
  if (explicit !== undefined) {
    return explicit;
  }
  if (typeof globalThis !== 'undefined' && typeof globalThis === 'object') {
    return globalThis as Record<string, unknown>;
  }
  return null;
}

function readBuildStamp(): string {
  const win = resolveWindow();
  const raw = win ? win['__ACU_BUILD_STAMP__'] : undefined;
  return typeof raw === 'string' && raw.trim().length > 0 ? raw.trim() : 'dev';
}

/**
 * Renders a lightweight DOM fallback toast styled with `ACU_HOST_SURFACE_CLASS`.
 * Returns `false` if no DOM document is available or rendering fails.
 */
export function showHostToast(payload: UiToastPayload, doc?: Document | null): boolean {
  const targetDoc = resolveDocument(doc);
  if (!targetDoc) return false;

  try {
    const parent = targetDoc.body ?? targetDoc.documentElement;
    if (!parent) return false;

    let container = targetDoc.getElementById(HOST_TOAST_CONTAINER_ID);
    if (!container) {
      container = targetDoc.createElement('div');
      container.id = HOST_TOAST_CONTAINER_ID;
      container.className = `acu-host-toast-container ${ACU_HOST_SURFACE_CLASS}`;
      applyTtMobileSurface(container, TT_MOBILE_SURFACE.Backdrop);
      container.setAttribute('aria-live', 'polite');
      container.style.cssText = [
        'position:fixed',
        'top:16px',
        'right:16px',
        'z-index:2147483640',
        'display:flex',
        'flex-direction:column',
        'gap:8px',
        'pointer-events:none',
      ].join(';');
      parent.appendChild(container);
    }

    const toast = targetDoc.createElement('div');
    toast.className = `acu-toast acu-toast--${payload.kind} ${ACU_HOST_SURFACE_CLASS}`;
    toast.setAttribute('role', payload.kind === 'error' ? 'alert' : 'status');
    toast.dataset['kind'] = payload.kind;
    toast.style.cssText = [
      'pointer-events:auto',
      'padding:8px 12px',
      'border-radius:6px',
      'font-size:13px',
      'line-height:1.4',
      'max-width:360px',
      'box-shadow:0 4px 12px rgba(0,0,0,0.2)',
      'background:rgba(30,30,36,0.94)',
      'color:#f4f4f6',
      'display:flex',
      'align-items:center',
      'gap:8px',
    ].join(';');

    const textEl = targetDoc.createElement('span');
    textEl.textContent = payload.text;
    toast.appendChild(textEl);

    if (payload.action) {
      const btn = targetDoc.createElement('button');
      btn.type = 'button';
      btn.textContent = payload.action.label;
      btn.style.cssText = 'cursor:pointer;border:1px solid currentColor;background:transparent;color:inherit;border-radius:4px;padding:2px 6px;font-size:12px;';
      const actionHandler = payload.action.onClick;
      btn.addEventListener('click', () => {
        try {
          void actionHandler();
        } finally {
          toast.remove();
        }
      });
      toast.appendChild(btn);
    }

    container.appendChild(toast);

    const durationMs = payload.durationMs ?? 3500;
    if (durationMs > 0 && typeof globalThis.setTimeout === 'function') {
      globalThis.setTimeout(() => {
        try {
          toast.remove();
        } catch {
          // Ignore detached removal errors.
        }
      }, durationMs);
    }

    return true;
  } catch {
    return false;
  }
}

/**
 * Installs the diagnostic build watermark badge (hidden by default until panel opens).
 */
export function installGlobalBuildBadge(doc?: Document | null, stamp?: string): boolean {
  const targetDoc = resolveDocument(doc);
  if (!targetDoc) return false;

  try {
    if (targetDoc.getElementById(BUILD_BADGE_ELEMENT_ID)) {
      return true;
    }
    const parent = targetDoc.body ?? targetDoc.documentElement;
    if (!parent) return false;

    const badge = targetDoc.createElement('div');
    badge.id = BUILD_BADGE_ELEMENT_ID;
    badge.className = ACU_HOST_SURFACE_CLASS;
    badge.textContent = `UnbirthDB·${stamp && stamp.trim() ? stamp.trim() : readBuildStamp()}`;
    badge.style.cssText = [
      'position:fixed',
      'bottom:calc(2px + env(safe-area-inset-bottom, 0px))',
      'right:calc(6px + env(safe-area-inset-right, 0px))',
      'z-index:2147483600',
      'font-size:10px',
      'line-height:1',
      'opacity:0.55',
      'pointer-events:none',
      'color:#9a9a9a',
      'mix-blend-mode:difference',
      'user-select:none',
      'font-family:monospace',
      'display:none',
    ].join(';');
    parent.appendChild(badge);
    return true;
  } catch {
    return false;
  }
}

/**
 * Toggles visibility of the diagnostic build watermark badge.
 */
export function setGlobalBuildBadgeVisible(visible: boolean, doc?: Document | null): void {
  const targetDoc = resolveDocument(doc);
  if (!targetDoc) return;
  try {
    const badge = targetDoc.getElementById(BUILD_BADGE_ELEMENT_ID);
    if (badge) {
      badge.style.display = visible ? '' : 'none';
    }
  } catch {
    // Diagnostic helper must never throw.
  }
}

/**
 * Registry binding the active UI surface handler with safe DOM toast fallback.
 */
export class UiSurfaceRegistry {
  private handler: UiSurfaceHandler | null = null;

  register(handler: UiSurfaceHandler): () => void {
    this.handler = handler;
    return () => {
      if (this.handler === handler) {
        this.handler = null;
      }
    };
  }

  unregister(handler?: UiSurfaceHandler): void {
    if (!handler || this.handler === handler) {
      this.handler = null;
    }
  }

  getHandler(): UiSurfaceHandler | null {
    return this.handler;
  }

  showToast(payload: UiToastPayload, doc?: Document | null): boolean {
    const toastFn = this.handler?.showToast;
    if (toastFn) {
      try {
        toastFn(payload);
        return true;
      } catch {
        // Fall through to DOM host toast on handler error.
      }
    }
    return this.showHostToast(payload, doc);
  }

  showHostToast(payload: UiToastPayload, doc?: Document | null): boolean {
    return showHostToast(payload, doc);
  }

  installGlobalBuildBadge(doc?: Document | null, stamp?: string): boolean {
    return installGlobalBuildBadge(doc, stamp);
  }

  setGlobalBuildBadgeVisible(visible: boolean, doc?: Document | null): void {
    setGlobalBuildBadgeVisible(visible, doc);
  }
}

// ─── TauriTavern Host Readiness, Version Gate & Runtime Diagnostics ────────

export const REQUIRED_TAURITAVERN_VERSION = '2.4.0';

export interface TauriReadyState {
  readonly ready: boolean;
  readonly promise: Promise<unknown> | null;
}

export interface PanelRuntimeSnapshot {
  readonly profile: string | null;
  readonly runtime: Record<string, unknown> | null;
  readonly manager: string;
}

export interface NotifyTauriVersionOptions {
  readonly surfaceRegistry?: UiSurfaceRegistry;
  readonly logger?: { warn(message: string, ...args: unknown[]): void };
  readonly fetchFn?: typeof fetch;
  readonly requiredVersion?: string;
  readonly doc?: Document | null;
  readonly force?: boolean;
}

const notifiedTauriWindows = new WeakSet<Record<string, unknown>>();

/**
 * Returns `true` when running inside a TauriTavern runtime exposing `__TAURITAVERN__`.
 */
export function isTauriRuntime(win?: Record<string, unknown> | null): boolean {
  const target = resolveWindow(win);
  if (!target) return false;
  return Boolean(target['__TAURITAVERN__']);
}

/**
 * Parses a dotted semantic version string (optional leading `v`, ignores
 * pre-release/build suffixes) into numeric segments. Returns `null` when unreadable.
 */
export function parseVersionParts(value: unknown): number[] | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().replace(/^[vV]/, '');
  if (!trimmed) return null;
  const core = trimmed.split(/[-+]/, 1)[0] ?? '';
  if (!core) return null;
  const rawParts = core.split('.');
  if (rawParts.length === 0) return null;
  const parsed: number[] = [];
  for (const part of rawParts) {
    if (!/^\d+$/.test(part)) return null;
    const num = Number(part);
    if (!Number.isSafeInteger(num) || num < 0) return null;
    parsed.push(num);
  }
  return parsed;
}

/**
 * Compares two version strings segment-by-segment. Returns `-1`, `0`, `1`,
 * or `null` when either input cannot be parsed.
 */
export function compareVersions(a: unknown, b: unknown): number | null {
  const partsA = parseVersionParts(a);
  const partsB = parseVersionParts(b);
  if (!partsA || !partsB) return null;
  const len = Math.max(partsA.length, partsB.length);
  for (let i = 0; i < len; i += 1) {
    const segA = partsA[i] ?? 0;
    const segB = partsB[i] ?? 0;
    if (segA < segB) return -1;
    if (segA > segB) return 1;
  }
  return 0;
}

/**
 * Returns `true` strictly when `version` is parseable and lower than `required`.
 * Fail-open: returns `false` when unreadable.
 */
export function isTauriVersionOutdated(
  version: unknown,
  required: string = REQUIRED_TAURITAVERN_VERSION,
): boolean {
  const cmp = compareVersions(version, required);
  return cmp !== null && cmp < 0;
}

/**
 * Reads TauriTavern's readiness flag or Promise from `__TAURITAVERN__.ready`
 * or `__TAURITAVERN_MAIN_READY__`.
 */
export function getTauriReadyState(win?: Record<string, unknown> | null): TauriReadyState {
  const target = resolveWindow(win);
  if (!target) return { ready: false, promise: null };
  const tauri = isRecord(target['__TAURITAVERN__']) ? target['__TAURITAVERN__'] : null;
  const candidate = (tauri ? tauri['ready'] : undefined) ?? target['__TAURITAVERN_MAIN_READY__'];
  if (candidate !== null && typeof candidate === 'object' && 'then' in candidate) {
    const thenFn = (candidate as { then?: unknown }).then;
    if (typeof thenFn === 'function') {
      return { ready: false, promise: candidate as Promise<unknown> };
    }
  }
  return { ready: Boolean(candidate), promise: null };
}

function isSillyTavernContextReady(win: Record<string, unknown>): boolean {
  try {
    const st = isRecord(win['SillyTavern']) ? win['SillyTavern'] : null;
    if (!st || typeof st['getContext'] !== 'function') {
      return false;
    }
    const ctx: unknown = (st['getContext'] as () => unknown).call(st);
    if (!isRecord(ctx)) return false;
    return Boolean(
      ctx['eventSource']
      && ctx['eventTypes']
      && typeof ctx['saveSettingsDebounced'] === 'function',
    );
  } catch {
    return false;
  }
}

/**
 * Awaits TauriTavern's readiness Promise/flag up to `timeoutMs`.
 * Returns `false` on rejection or timeout without throwing.
 */
export async function awaitTauriReady(
  win?: Record<string, unknown> | null,
  timeoutMs = 15_000,
): Promise<boolean> {
  const target = resolveWindow(win);
  if (!target) return false;
  const { ready, promise } = getTauriReadyState(target);
  if (ready) return true;
  if (!promise) return false;

  const outcome: 'resolved' | 'rejected' | 'timeout' = await Promise.race([
    promise.then(() => 'resolved' as const, () => 'rejected' as const),
    new Promise<'timeout'>(resolve => {
      globalThis.setTimeout(() => resolve('timeout'), Math.max(0, timeoutMs));
    }),
  ]);
  if (outcome === 'resolved') return true;
  if (outcome === 'rejected') return false;
  return getTauriReadyState(target).ready;
}

/**
 * Waits until the host SillyTavern context (and TauriTavern ABI when present)
 * is ready, bounded by `maxWaitMs`. Re-evaluates `isTauriRuntime(win)` on every
 * poll iteration to tolerate late-injected `__TAURITAVERN__`, and retries after
 * transient `ready` Promise rejections. Never throws.
 */
export async function waitForHostReady(
  win?: Record<string, unknown> | null,
  maxWaitMs = 15_000,
): Promise<boolean> {
  const target = resolveWindow(win);
  if (!target) return false;

  const budgetMs = Math.max(0, maxWaitMs);
  const start = Date.now();

  while (Date.now() - start < budgetMs) {
    const tauri = isTauriRuntime(target);
    if (isSillyTavernContextReady(target)) {
      if (!tauri) return true;
      const remaining = Math.max(0, budgetMs - (Date.now() - start));
      if (await awaitTauriReady(target, remaining)) {
        return true;
      }
    }
    const remainingAfter = budgetMs - (Date.now() - start);
    if (remainingAfter <= 0) break;
    await new Promise<void>(resolve => {
      globalThis.setTimeout(resolve, Math.min(100, remainingAfter));
    });
  }

  const finalIsTauri = isTauriRuntime(target);
  return finalIsTauri
    ? getTauriReadyState(target).ready && isSillyTavernContextReady(target)
    : isSillyTavernContextReady(target);
}

function extractTauriVersionField(info: unknown): string | null {
  if (!isRecord(info)) return null;
  const raw = info['tauriVersion'];
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Reads the TauriTavern client version (`info.tauriVersion` ONLY — never `pkgVersion`).
 * Prefers same-origin `GET /version`, falling back to
 * `__TAURITAVERN__.invoke.safeInvoke('get_client_version')`.
 * Fail-open: returns `null` on non-TT runtimes, missing APIs, or errors.
 */
export async function readTauriVersion(
  win?: Record<string, unknown> | null,
  fetchFn?: typeof fetch,
): Promise<string | null> {
  const target = resolveWindow(win);
  if (!target || !isTauriRuntime(target)) return null;

  const resolvedFetch: typeof fetch | null =
    fetchFn
    ?? (typeof target['fetch'] === 'function'
      ? (target['fetch'] as typeof fetch).bind(target)
      : typeof globalThis.fetch === 'function'
        ? globalThis.fetch
        : null);

  if (resolvedFetch) {
    try {
      const controller = typeof AbortController === 'function' ? new AbortController() : null;
      const timer = controller ? globalThis.setTimeout(() => controller.abort(), 5_000) : null;
      try {
        const response = await resolvedFetch(
          '/version',
          controller ? { method: 'GET', signal: controller.signal } : { method: 'GET' },
        );
        if (response && response.ok !== false && typeof response.json === 'function') {
          const info: unknown = await response.json();
          const version = extractTauriVersionField(info);
          if (version) return version;
        }
      } finally {
        if (timer !== null) {
          globalThis.clearTimeout(timer);
        }
      }
    } catch {
      // Fall through to safeInvoke fallback.
    }
  }

  const tauri = isRecord(target['__TAURITAVERN__']) ? target['__TAURITAVERN__'] : null;
  const invokeObj = tauri && isRecord(tauri['invoke']) ? tauri['invoke'] : null;
  const safeInvoke = invokeObj && typeof invokeObj['safeInvoke'] === 'function'
    ? (invokeObj['safeInvoke'] as (cmd: string) => Promise<unknown>)
    : null;
  if (!safeInvoke) return null;

  try {
    const info: unknown = await safeInvoke.call(invokeObj, 'get_client_version');
    return extractTauriVersionField(info);
  } catch {
    return null;
  }
}

/**
 * Safely reads TauriTavern's panel runtime diagnostics from
 * `localStorage['tt:panelRuntimeProfile']` and `__TAURITAVERN_PANEL_RUNTIME__`.
 * Never throws.
 */
export function readPanelRuntimeSnapshot(
  win?: Record<string, unknown> | null,
): PanelRuntimeSnapshot {
  const target = resolveWindow(win);
  let profile: string | null = null;
  let runtime: Record<string, unknown> | null = null;
  let manager = 'absent';

  if (target) {
    try {
      const storage = target['localStorage'];
      if (storage && typeof storage === 'object' && typeof (storage as { getItem?: unknown }).getItem === 'function') {
        const stored = (storage as { getItem: (key: string) => unknown }).getItem('tt:panelRuntimeProfile');
        if (typeof stored === 'string' && stored.length > 0) {
          profile = stored;
        }
      }
    } catch {
      // SecurityError or restricted WebView storage: keep profile null.
    }

    try {
      const candidate = target['__TAURITAVERN_PANEL_RUNTIME__'];
      if (isRecord(candidate)) {
        runtime = candidate;
        const count = candidate['parkedCount'] ?? candidate['activeCount'] ?? null;
        manager = count === null ? 'present' : `present (count=${String(count)})`;
      } else if (candidate) {
        manager = 'present';
      }
    } catch {
      manager = 'unreadable';
    }
  }

  return { profile, runtime, manager };
}

/**
 * On TauriTavern runtimes, reads the client version once per window lifecycle
 * and displays an upgrade notice if strictly lower than `requiredVersion` (`2.4.0`).
 * Fail-open, non-blocking, silent on non-TT runtimes or compliant versions.
 */
export async function notifyTauriVersionIfOutdated(
  win?: Record<string, unknown> | null,
  options?: NotifyTauriVersionOptions,
): Promise<boolean> {
  const target = resolveWindow(win);
  if (!target || !isTauriRuntime(target)) return false;

  if (!options?.force && notifiedTauriWindows.has(target)) {
    return false;
  }
  notifiedTauriWindows.add(target);

  try {
    const version = await readTauriVersion(target, options?.fetchFn);
    const required = options?.requiredVersion ?? REQUIRED_TAURITAVERN_VERSION;
    if (!isTauriVersionOutdated(version, required)) {
      return false;
    }

    const text = `检测到当前 TauriTavern 版本 (${version}) 低于推荐最低版本 (${required})，部分功能可能受限，建议尽快升级。`;
    options?.logger?.warn(`[TauriTavern版本检查] ${text}`);

    const payload: UiToastPayload = {
      kind: 'warning',
      text,
      durationMs: 8_000,
    };
    if (options?.surfaceRegistry) {
      options.surfaceRegistry.showToast(payload, options.doc);
    } else if (!showHostToast(payload, options?.doc)) {
      const st = isRecord(target['SillyTavern']) ? target['SillyTavern'] : null;
      const getContext = st && typeof st['getContext'] === 'function' ? st['getContext'] : null;
      const ctx = getContext ? (getContext as () => unknown).call(st) : null;
      const popup = isRecord(ctx) && typeof ctx['callGenericPopup'] === 'function'
        ? (ctx['callGenericPopup'] as (content: string, type?: number) => unknown)
        : null;
      if (popup) {
        void popup.call(ctx, text, 1);
      }
    }
    return true;
  } catch {
    return false;
  }
}

// ─── Global Error Origin Classification ─────────────────────────────────────

export type GlobalErrorOrigin = 'own' | 'foreign' | 'unknown';

/**
 * Strips query string and hash fragment from a script URL.
 */
export function normalizeScriptUrl(url: unknown): string {
  const text = typeof url === 'string' ? url.trim() : String(url ?? '').trim();
  if (!text) return '';
  return text.replace(/[?#].*$/, '');
}

function safeDecodeUri(text: string): string {
  try {
    return decodeURI(text);
  } catch {
    return text;
  }
}

/**
 * Classifies an uncaught error as originating from this extension (`'own'`),
 * another script/host (`'foreign'`), or indeterminate (`'unknown'`).
 */
export function classifyErrorOrigin(
  stack: unknown,
  ownScriptUrl: string,
  filename?: string,
): GlobalErrorOrigin {
  const normalizedOwn = normalizeScriptUrl(ownScriptUrl);
  if (!normalizedOwn) return 'unknown';

  const locations: string[] = [];
  if (filename && /^(?:[a-z][a-z0-9+.-]*:\/\/|blob:)/i.test(filename)) {
    locations.push(filename);
  }

  const stackText = typeof stack === 'string' ? stack : String(stack ?? '');
  for (const line of stackText.split('\n')) {
    const trimmed = line.trim();
    if (!/^\s*at\s/.test(line) && !/^[^()]*@(?:[a-z][a-z0-9+.-]*:\/\/|blob:)/i.test(trimmed)) {
      continue;
    }
    const match = /(?:[a-z][a-z0-9+.-]*:\/\/|blob:).*?(?=:\d+(?::\d+)?\)?\s*$)/i.exec(line);
    if (match && match[0]) {
      locations.push(match[0]);
    }
  }

  const targetDecoded = safeDecodeUri(normalizedOwn);
  if (locations.some(loc => safeDecodeUri(normalizeScriptUrl(loc)) === targetDecoded)) {
    return 'own';
  }
  return locations.length > 0 ? 'foreign' : 'unknown';
}
