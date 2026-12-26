/**
 * ui-bridge/host-surface.ts — Host toast surface registry, DOM fallback toast,
 * build watermark badge, TauriTavern readiness helpers, and error origin classifier.
 *
 * Instance-scoped registry with pure standalone DOM/host utilities.
 * Zero legacy imports, zero `any`.
 */

import { ACU_HOST_SURFACE_CLASS, TT_MOBILE_SURFACE, applyTtMobileSurface } from './constants';

export type UiToastKind = 'info' | 'success' | 'warning' | 'error';

export type UiToastCategory =
  | 'error'
  | 'table_ok'
  | 'plan_ok'
  | 'planning'
  | 'manual_table'
  | 'merge_table'
  | 'import';

export interface UiToastAction {
  readonly label: string;
  readonly onClick: () => void | Promise<void>;
}

export interface UiToastPayload {
  readonly kind: UiToastKind;
  readonly text: string;
  readonly title?: string;
  readonly category?: UiToastCategory;
  /** Explicit mute override: `false` bypasses "静默提示框"; `true` respects it. */
  readonly muteable?: boolean;
  /** Marks a live progress toast that bypasses dedupe and stays until dismissed. */
  readonly persistent?: boolean;
  readonly action?: UiToastAction;
  readonly durationMs?: number;
}

export interface UiToastHandle {
  update(text: string, kind?: UiToastKind): void;
  dismiss(): void;
}

export interface UiSurfaceHandler {
  readonly openSettings?: (pageId?: string) => boolean | void | Promise<boolean | void>;
  readonly openVisualizer?: () => boolean | void | Promise<boolean | void>;
  readonly refreshVisualizer?: () => void | Promise<void>;
  readonly isVisualizerActive?: () => boolean;
  readonly showToast?: (payload: UiToastPayload) => UiToastHandle | void;
}

export const BUILD_BADGE_ELEMENT_ID = 'acu-build-stamp-badge';
export const HOST_TOAST_CONTAINER_ID = 'acu-host-toast-container';
export const HOST_TOAST_STYLE_ID = 'acu-host-toast-style';

const CORE_TOAST_CATEGORIES: ReadonlySet<UiToastCategory> = new Set([
  'error',
  'table_ok',
  'plan_ok',
  'planning',
  'manual_table',
  'merge_table',
  'import',
]);

/**
 * Decides whether a toast should be displayed given the "静默提示框" toggle.
 * Matches legacy `d681465c` `_acuShouldShowToast_ACU`:
 * - When `toastMuteEnabled` is `false`: ALL toasts show.
 * - When `toastMuteEnabled` is `true`: errors, actions, `muteable: false`,
 *   core execution categories (fill/plan/recall/merge/import), and matching
 *   core keywords still show; ordinary chatter is muted.
 */
export function shouldShowToastByMutePolicy(
  payload: UiToastPayload,
  toastMuteEnabled: boolean,
): boolean {
  if (!toastMuteEnabled) return true;
  if (payload.muteable === false) return true;
  if (payload.action) return true;
  if (payload.kind === 'error') return true;
  if (payload.category && CORE_TOAST_CATEGORIES.has(payload.category)) return true;

  const combined = `${payload.title ?? ''}\n${payload.text ?? ''}`
    .replace(/<[^>]*>/g, '')
    .replace(/\s+/g, ' ')
    .toLowerCase();
  const has = (kw: string): boolean => combined.includes(kw.toLowerCase());
  if (has('正在规划')) return true;
  if (payload.kind === 'success' && (has('填表') || has('规划'))) return true;
  if (payload.kind === 'success' && has('更新') && has('成功')) return true;
  const allowKeywords = ['手动填表', '手动更新', '合并', '外部导入', '导入', '注入'];
  if (allowKeywords.some(k => has(k))) return true;
  return false;
}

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

/**
 * Build metadata readers. The dot-access expressions below are matched
 * literally by the rollup `@rollup/plugin-replace` build step and inlined as
 * string constants; computed-property access (`win['__ACU_BUILD_STAMP__']`)
 * would silently miss the replacement and always fall back. The dynamic
 * window read remains as a secondary source for dev/tests.
 */
export function readBuildStamp(): string {
  try {
    const stamp = (globalThis as unknown as Record<string, unknown>).__ACU_BUILD_STAMP__;
    if (typeof stamp === 'string' && stamp.trim().length > 0) return stamp.trim();
  } catch {
    // fall through to window fallback
  }
  const win = resolveWindow();
  const raw = win ? win['__ACU_BUILD_STAMP__'] : undefined;
  return typeof raw === 'string' && raw.trim().length > 0 ? raw.trim() : 'dev';
}

export function readBuildVersion(): string {
  try {
    const version = (globalThis as unknown as Record<string, unknown>).__ACU_BUILD_VERSION__;
    if (typeof version === 'string' && version.trim().length > 0) return version.trim();
  } catch {
    // fall through to window fallback
  }
  const win = resolveWindow();
  const raw = win ? win['__ACU_BUILD_VERSION__'] : undefined;
  return typeof raw === 'string' && raw.trim().length > 0 ? raw.trim() : 'unknown';
}

const TAURI_VERSION_CACHE_KEY = '__ACU_TAURI_VERSION__';

/** Synchronous read of the host version cached by any successful `readTauriVersion`. */
export function readCachedTauriVersion(win?: Record<string, unknown> | null): string {
  try {
    const target = resolveWindow(win);
    const raw = target ? target[TAURI_VERSION_CACHE_KEY] : undefined;
    return typeof raw === 'string' && raw.trim().length > 0 ? raw.trim() : 'unavailable';
  } catch {
    return 'unavailable';
  }
}

function stashTauriVersion(target: Record<string, unknown>, version: string): void {
  try {
    target[TAURI_VERSION_CACHE_KEY] = version;
  } catch {
    // cache failure must not break the read path
  }
  try {
    (globalThis as unknown as Record<string, unknown>)[TAURI_VERSION_CACHE_KEY] = version;
  } catch {
    // ignore
  }
}

const HOST_TOAST_DEDUP_WINDOW_MS = 1_200;
const hostToastDedupByDocument = new WeakMap<Document, Map<string, number>>();

const HOST_TOAST_KIND_ACCENT: Readonly<Record<UiToastKind, string>> = {
  info: '#2F5FD0',
  success: '#2E8B57',
  warning: '#C68A1E',
  error: '#D14343',
};

const HOST_TOAST_DEFAULT_DURATION_MS: Readonly<Record<UiToastKind, number>> = {
  info: 2600,
  success: 2600,
  warning: 4000,
  error: 5000,
};

function ensureHostToastStyles(targetDoc: Document): void {
  try {
    if (targetDoc.getElementById(HOST_TOAST_STYLE_ID)) return;
    const parent = targetDoc.head ?? targetDoc.body ?? targetDoc.documentElement;
    if (!parent) return;
    const style = targetDoc.createElement('style');
    style.id = HOST_TOAST_STYLE_ID;
    style.textContent = `
#${HOST_TOAST_CONTAINER_ID} {
  position: fixed;
  top: calc(12px + env(safe-area-inset-top, 0px));
  right: calc(12px + env(safe-area-inset-right, 0px));
  z-index: 2147483640;
  display: flex;
  flex-direction: column;
  gap: 8px;
  pointer-events: none;
  max-width: min(420px, calc(100vw - 24px));
}
@media (max-width: 520px) {
  #${HOST_TOAST_CONTAINER_ID} {
    left: 50%;
    right: auto;
    transform: translateX(-50%);
    width: min(420px, calc(100vw - 24px));
  }
}
#${HOST_TOAST_CONTAINER_ID} > .acu-toast {
  --acu-toast-tone: var(--acu-accent, #2F5FD0);
  pointer-events: auto;
  border-radius: 14px;
  padding: 10px 14px;
  border: 1px solid var(--acu-border, rgba(28, 27, 24, 0.14));
  border-left: 3px solid var(--acu-toast-tone);
  background: var(--acu-bg-1, rgba(30, 30, 36, 0.94));
  color: var(--acu-text-1, #f4f4f6);
  box-shadow: var(--acu-shadow, 0 12px 32px rgba(0, 0, 0, 0.22));
  backdrop-filter: blur(12px);
  -webkit-backdrop-filter: blur(12px);
  font-family: var(--acu-font-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif);
  font-size: 13.5px;
  line-height: 1.5;
  display: flex;
  align-items: center;
  gap: 10px;
}
#${HOST_TOAST_CONTAINER_ID} > .acu-toast--success { --acu-toast-tone: var(--acu-ok, #2E8B57); }
#${HOST_TOAST_CONTAINER_ID} > .acu-toast--warning { --acu-toast-tone: var(--acu-warn, #C68A1E); }
#${HOST_TOAST_CONTAINER_ID} > .acu-toast--error { --acu-toast-tone: var(--acu-danger, #D14343); }
#${HOST_TOAST_CONTAINER_ID} .acu-toast__body { flex: 1 1 auto; min-width: 0; }
#${HOST_TOAST_CONTAINER_ID} .toast-title { font-weight: 600; font-size: 12.5px; opacity: 0.88; margin-bottom: 2px; }
#${HOST_TOAST_CONTAINER_ID} .toast-message { overflow-wrap: anywhere; }
#${HOST_TOAST_CONTAINER_ID} .acu-toast-action {
  flex: 0 0 auto;
  cursor: pointer;
  border: 1px solid currentColor;
  background: transparent;
  color: inherit;
  border-radius: 8px;
  padding: 3px 9px;
  font-size: 12px;
  line-height: 1.3;
  white-space: nowrap;
}
#${HOST_TOAST_CONTAINER_ID} .toast-close-button {
  flex: 0 0 auto;
  cursor: pointer;
  border: none;
  background: transparent;
  color: inherit;
  opacity: 0.65;
  font-size: 15px;
  line-height: 1;
  padding: 2px 4px;
}
#${HOST_TOAST_CONTAINER_ID} .toast-close-button:hover { opacity: 1; }
`;
    parent.appendChild(style);
  } catch {
    // Style injection failure must never prevent toast rendering.
  }
}

/**
 * Renders a themed host-page toast styled with `ACU_HOST_SURFACE_CLASS` and
 * returns a live handle supporting `update(text, kind?)` and `dismiss()`.
 * Returns `null` if no DOM document is available or rendering fails.
 */
export function showHostToastWithHandle(
  payload: UiToastPayload,
  doc?: Document | null,
): UiToastHandle | null {
  const targetDoc = resolveDocument(doc);
  if (!targetDoc) return null;
  const normalizedText = String(payload.text ?? '').trim();
  if (!normalizedText) return null;

  try {
    const parent = targetDoc.body ?? targetDoc.documentElement;
    if (!parent) return null;

    ensureHostToastStyles(targetDoc);

    let container = targetDoc.getElementById(HOST_TOAST_CONTAINER_ID);
    if (!container) {
      container = targetDoc.createElement('div');
      container.id = HOST_TOAST_CONTAINER_ID;
      container.className = `acu-host-toast-container ${ACU_HOST_SURFACE_CLASS}`;
      applyTtMobileSurface(container, TT_MOBILE_SURFACE.Backdrop);
      container.setAttribute('aria-live', 'polite');
      container.style.cssText = [
        'position:fixed',
        'top:calc(12px + env(safe-area-inset-top, 0px))',
        'right:calc(12px + env(safe-area-inset-right, 0px))',
        'z-index:2147483640',
        'display:flex',
        'flex-direction:column',
        'gap:8px',
        'pointer-events:none',
      ].join(';');
      parent.appendChild(container);
    }

    // Short-window dedupe for non-persistent toasts (persistent progress
    // toasts always render fresh and clear their slot on dismiss).
    const dedupKey = `${payload.kind}\n${payload.title ?? ''}\n${normalizedText}`;
    let dedupSeen = hostToastDedupByDocument.get(targetDoc);
    if (!dedupSeen) {
      dedupSeen = new Map<string, number>();
      hostToastDedupByDocument.set(targetDoc, dedupSeen);
    }
    if (!payload.persistent) {
      const now = Date.now();
      for (const [oldKey, ts] of dedupSeen) {
        if (now - ts >= HOST_TOAST_DEDUP_WINDOW_MS || dedupSeen.size > 128) {
          dedupSeen.delete(oldKey);
        }
      }
      const lastShownAt = dedupSeen.get(dedupKey);
      if (lastShownAt !== undefined && now - lastShownAt < HOST_TOAST_DEDUP_WINDOW_MS) {
        return {
          update: () => {},
          dismiss: () => {},
        };
      }
      dedupSeen.set(dedupKey, now);
    }

    let currentKind: UiToastKind = payload.kind;
    const toast = targetDoc.createElement('div');
    const applyKindVisual = (kind: UiToastKind): void => {
      currentKind = kind;
      const accent = HOST_TOAST_KIND_ACCENT[kind];
      toast.className = `acu-toast acu-toast--${kind} ${ACU_HOST_SURFACE_CLASS}`;
      toast.setAttribute('role', kind === 'error' ? 'alert' : 'status');
      toast.dataset['kind'] = kind;
      toast.style.cssText = [
        'pointer-events:auto',
        'padding:10px 14px',
        'border-radius:14px',
        'font-size:13.5px',
        'line-height:1.5',
        'max-width:420px',
        'box-shadow:var(--acu-shadow, 0 12px 32px rgba(0,0,0,0.22))',
        'background:var(--acu-bg-1, rgba(30,30,36,0.94))',
        'color:var(--acu-text-1, #f4f4f6)',
        'border:1px solid var(--acu-border, rgba(255,255,255,0.18))',
        `border-left:3px solid ${accent}`,
        'display:flex',
        'align-items:center',
        'gap:10px',
      ].join(';');
    };
    applyKindVisual(currentKind);

    const bodyEl = targetDoc.createElement('div');
    bodyEl.className = 'acu-toast__body';
    if (payload.title && payload.title.trim().length > 0) {
      const titleEl = targetDoc.createElement('div');
      titleEl.className = 'toast-title';
      titleEl.textContent = payload.title.trim();
      bodyEl.appendChild(titleEl);
    }
    const textEl = targetDoc.createElement('div');
    textEl.className = 'toast-message';
    textEl.textContent = normalizedText;
    bodyEl.appendChild(textEl);
    toast.appendChild(bodyEl);

    let timerHandle: ReturnType<typeof globalThis.setTimeout> | null = null;
    let dismissed = false;
    const dismiss = (): void => {
      if (dismissed) return;
      dismissed = true;
      if (timerHandle !== null) {
        globalThis.clearTimeout(timerHandle);
        timerHandle = null;
      }
      dedupSeen?.delete(dedupKey);
      try {
        toast.remove();
      } catch {
        // Ignore detached removal errors.
      }
    };

    if (payload.action) {
      const btn = targetDoc.createElement('button');
      btn.type = 'button';
      btn.className = 'acu-toast-action';
      btn.textContent = payload.action.label;
      btn.style.cssText = 'cursor:pointer;border:1px solid currentColor;background:transparent;color:inherit;border-radius:6px;padding:3px 8px;font-size:12px;';
      const actionHandler = payload.action.onClick;
      btn.addEventListener('click', () => {
        try {
          void actionHandler();
        } finally {
          dismiss();
        }
      });
      toast.appendChild(btn);
    }

    if (!payload.persistent) {
      const closeBtn = targetDoc.createElement('button');
      closeBtn.type = 'button';
      closeBtn.className = 'toast-close-button';
      closeBtn.setAttribute('aria-label', '关闭通知');
      closeBtn.textContent = '×';
      closeBtn.addEventListener('click', () => dismiss());
      toast.appendChild(closeBtn);
    }

    container.appendChild(toast);

    const durationMs = payload.persistent
      ? 0
      : (payload.durationMs ?? HOST_TOAST_DEFAULT_DURATION_MS[payload.kind]);
    if (durationMs > 0 && typeof globalThis.setTimeout === 'function') {
      timerHandle = globalThis.setTimeout(() => dismiss(), durationMs);
    }

    return {
      update: (nextText: string, nextKind?: UiToastKind) => {
        if (dismissed) return;
        const trimmed = String(nextText ?? '').trim();
        if (trimmed) textEl.textContent = trimmed;
        if (nextKind && nextKind !== currentKind) {
          applyKindVisual(nextKind);
        }
      },
      dismiss,
    };
  } catch {
    return null;
  }
}

/**
 * Renders a lightweight DOM fallback toast styled with `ACU_HOST_SURFACE_CLASS`.
 * Returns `false` if no DOM document is available or rendering fails.
 */
export function showHostToast(payload: UiToastPayload, doc?: Document | null): boolean {
  return showHostToastWithHandle(payload, doc) !== null;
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

  showToastWithHandle(payload: UiToastPayload, doc?: Document | null): UiToastHandle | null {
    const toastFn = this.handler?.showToast;
    if (toastFn) {
      try {
        const res = toastFn(payload);
        return res ? res : { update: () => {}, dismiss: () => {} };
      } catch {
        // Fall through to DOM host toast on handler error.
      }
    }
    return showHostToastWithHandle(payload, doc);
  }

  showToast(payload: UiToastPayload, doc?: Document | null): boolean {
    return this.showToastWithHandle(payload, doc) !== null;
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
  const first = tauri ? tauri['ready'] : undefined;
  const firstIsPromise =
    first !== null &&
    typeof first === 'object' &&
    'then' in first &&
    typeof (first as { then?: unknown }).then === 'function';
  // `ready: false` is a boolean placeholder, not absence: fall back to the
  // main-ready flag with `||` semantics (never `??`, which would pin `false`).
  const candidate = firstIsPromise ? first : (first || target['__TAURITAVERN_MAIN_READY__']);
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

  let timer: ReturnType<typeof globalThis.setTimeout> | null = null;
  const outcome: 'resolved' | 'rejected' | 'timeout' = await Promise.race([
    promise.then(() => 'resolved' as const, () => 'rejected' as const),
    new Promise<'timeout'>(resolve => {
      timer = globalThis.setTimeout(() => resolve('timeout'), Math.max(0, timeoutMs));
    }),
  ]).finally(() => {
    if (timer !== null) {
      globalThis.clearTimeout(timer);
      timer = null;
    }
  });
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
          if (version) {
            stashTauriVersion(target, version);
            return version;
          }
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
    const version = extractTauriVersionField(info);
    if (version) stashTauriVersion(target, version);
    return version;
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

function escapeHostVersionHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Builds the modal upgrade warning body (three-part version labelling:
 * host / extension / required baseline) with the concrete 2.4.0 risks.
 */
export function buildTauriVersionWarningHtml(
  currentVersion: string,
  requiredVersion: string = REQUIRED_TAURITAVERN_VERSION,
  extensionVersion: string = readBuildVersion(),
): string {
  const current = escapeHostVersionHtml(String(currentVersion || '未知'));
  const required = escapeHostVersionHtml(String(requiredVersion || ''));
  const extension = escapeHostVersionHtml(String(extensionVersion || '未知'));
  return [
    '<h3>建议升级 TauriTavern</h3>',
    `<p>宿主版本（TauriTavern）：<b>${current}</b>；扩展版本（UnbirthDB）：<b>${extension}</b>；本插件适配与验证的要求基线：<b>${required}</b>。</p>`,
    '<p>检测到宿主版本低于要求基线。TauriTavern 2.4.0 修复了两个会影响你的问题：一是扩展的确认框不弹出、被直接当作「确定」执行；二是 Android 上的证书安全漏洞（RUSTSEC-2026-0381，可能让连接 API 时的加密被冒充）。更早的版本还可能出现楼层识别偏差、填表或追平异常。</p>',
    `<p>请把宿主升级到 <b>${required}</b> 或更高版本后重新加载页面（扩展不用动）。可在 TauriTavern 内检查更新，或从官方 Releases 下载：<br>github.com/Darkatse/TauriTavern/releases</p>`,
  ].join('');
}

/**
 * On TauriTavern runtimes, reads the client version once per window lifecycle
 * and displays an upgrade notice if strictly lower than `requiredVersion` (`2.4.0`).
 * Prefers the modal `callGenericPopup` (baseline semantics) and only falls
 * back to a toast when the popup API is unavailable. The window is marked
 * notified only after a successful read (compliant or actually reminded);
 * a transient read failure leaves it unmarked so a later call can retry.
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

  try {
    const version = await readTauriVersion(target, options?.fetchFn);
    const required = options?.requiredVersion ?? REQUIRED_TAURITAVERN_VERSION;
    if (version === null) {
      // Transient read failure: do not burn the once-per-window reminder.
      return false;
    }
    if (!isTauriVersionOutdated(version, required)) {
      notifiedTauriWindows.add(target);
      return false;
    }

    const plainText = `检测到当前 TauriTavern 版本 (${version}) 低于要求基线 (${required})。2.4.0 修复了扩展确认框不弹出被当作「确定」执行、以及 Android 证书漏洞 (RUSTSEC-2026-0381) 等问题，请尽快升级宿主 (github.com/Darkatse/TauriTavern/releases)，扩展不用动。`;
    options?.logger?.warn(`[TauriTavern版本检查] ${plainText}`);

    // Modal first (baseline): an 8s toast is too easy to miss for a
    // confirmation-bypass security issue.
    const st = isRecord(target['SillyTavern']) ? target['SillyTavern'] : null;
    const getContext = st && typeof st['getContext'] === 'function' ? st['getContext'] : null;
    let ctx: unknown = null;
    try {
      ctx = getContext ? (getContext as () => unknown).call(st) : null;
    } catch {
      ctx = null;
    }
    const popup = isRecord(ctx) && typeof ctx['callGenericPopup'] === 'function'
      ? (ctx['callGenericPopup'] as (content: string, type?: number, input?: string) => unknown)
      : null;
    if (popup && isRecord(ctx)) {
      const popupTypeRaw = isRecord(ctx['POPUP_TYPE']) ? ctx['POPUP_TYPE']['TEXT'] : undefined;
      const popupType = typeof popupTypeRaw === 'number' ? popupTypeRaw : 1;
      try {
        void popup.call(ctx, buildTauriVersionWarningHtml(version, required), popupType, '');
        notifiedTauriWindows.add(target);
        return true;
      } catch {
        // fall through to toast
      }
    }

    const shown = options?.surfaceRegistry
      ? options.surfaceRegistry.showToast({ kind: 'warning', text: plainText, durationMs: 15_000 }, options.doc)
      : showHostToast({ kind: 'warning', text: plainText, durationMs: 15_000 }, options?.doc);
    if (shown) {
      notifiedTauriWindows.add(target);
      return true;
    }
    return false;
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
