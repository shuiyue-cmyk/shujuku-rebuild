/**
 * Reactive toast + confirm bus. Pure-Vue hosts consume `useToastState()` and
 * `useConfirmState()`; no HTML strings or jQuery are used. `showUiToast`
 * routes panel-open toasts through an optional registered panel handler and
 * falls back to a host-surface overlay, host toastr, then logging.
 */
import { computed, ref, type ComputedRef, type Ref } from 'vue';
import type {
  ConfirmDialogOptions,
  ToastAction,
  ToastItem,
  ToastKind,
  ToastOptions,
  UiToastPayload,
} from '@core/types/ui';
import { logDebug, logWarn } from '@core/utils/logger';
import { getHostDocument, getHostWindow } from './host-document';

export const TOAST_DEDUPE_WINDOW_MS = 1200;
export const PANEL_MAX_TOASTS = 4;
export const HOST_MAX_TOASTS = 4;
export const PANEL_TOAST_DURATION_BY_KIND: Readonly<Record<ToastKind, number>> = {
  info: 2600,
  success: 2600,
  warning: 4000,
  error: 5000,
};
export const HOST_TOAST_DURATION_BY_KIND: Readonly<Record<ToastKind, number>> = {
  info: 1500,
  success: 1500,
  warning: 2000,
  error: 4000,
};

export interface ShowToastOptions extends ToastOptions {
  /** Overrides the default kind-based auto-dismiss duration. */
  durationMs?: number;
}

export interface ConfirmRequest extends ConfirmDialogOptions {
  id: string;
  createdAt: number;
}

export type PanelToastHandler = (payload: UiToastPayload) => boolean | void;
export type HostToastRenderer = (payload: UiToastPayload) => boolean;

// ── Reactive panel toast state ──────────────────────────────────────────────

const toastItems = ref<ToastItem[]>([]);
const toastTimers = new Map<string, ReturnType<typeof setTimeout>>();
const recentKeys = new Map<string, number>();
let nextToastId = 1;

let muteProvider: () => boolean = () => false;
let panelToastHandler: PanelToastHandler | null = null;
let customHostRenderer: HostToastRenderer | null = null;
let hostRendererInstalled = false;

export function setToastMuteProvider(provider: () => boolean): void {
  muteProvider = provider;
}

export function registerPanelToastHandler(handler: PanelToastHandler | null): void {
  panelToastHandler = handler;
}

export function registerHostToastRenderer(renderer: HostToastRenderer | null): void {
  customHostRenderer = renderer;
}

function isMuteEnabled(): boolean {
  try {
    return muteProvider() === true;
  } catch {
    return false;
  }
}

function shouldMute(kind: ToastKind, options: Pick<ToastOptions, 'muteable' | 'action'>): boolean {
  if (kind !== 'info' && kind !== 'success') return false;
  if (options.muteable === false || options.action) return false;
  return isMuteEnabled();
}

function normalizeText(text: unknown): string {
  return String(text ?? '').trim();
}

function pruneRecentKeys(now: number): void {
  for (const [key, timestamp] of recentKeys) {
    if (now - timestamp < TOAST_DEDUPE_WINDOW_MS) break;
    if (recentKeys.size < 256) break;
    recentKeys.delete(key);
  }
}

function isDuplicate(kind: ToastKind, text: string): boolean {
  const now = Date.now();
  pruneRecentKeys(now);
  const key = `${kind}|${text.slice(0, 160)}`;
  const last = recentKeys.get(key);
  if (last !== undefined && now - last < TOAST_DEDUPE_WINDOW_MS) return true;
  recentKeys.set(key, now);
  return false;
}

function resolveDuration(
  kind: ToastKind,
  options: ToastOptions,
  defaults: Readonly<Record<ToastKind, number>>,
): number {
  const raw = options.durationMs;
  return typeof raw === 'number' && Number.isFinite(raw)
    ? Math.max(0, Math.trunc(raw))
    : defaults[kind];
}

function clearToastTimer(id: string): void {
  const timer = toastTimers.get(id);
  if (timer === undefined) return;
  clearTimeout(timer);
  toastTimers.delete(id);
}

function makeToastItem(kind: ToastKind, text: string, options: ToastOptions): ToastItem {
  const id = `toast-${nextToastId++}`;
  const durationMs = resolveDuration(kind, options, PANEL_TOAST_DURATION_BY_KIND);
  return {
    id,
    kind,
    text,
    createdAt: Date.now(),
    durationMs,
    dismissible: options.dismissible !== false,
    action: options.action,
  };
}

function pruneToMax(list: ToastItem[], maxItems: number): ToastItem[] {
  const max = Math.max(1, Math.trunc(maxItems));
  if (list.length <= max) return list;
  const removed = list.slice(0, list.length - max);
  for (const item of removed) clearToastTimer(item.id);
  return list.slice(list.length - max);
}

export function showToast(
  payload: UiToastPayload,
  options?: ShowToastOptions,
): string | null;
export function showToast(
  kind: ToastKind,
  text: string,
  options?: ShowToastOptions,
): string | null;
export function showToast(
  kindOrPayload: ToastKind | UiToastPayload,
  second?: string | ShowToastOptions,
  third?: ShowToastOptions,
): string | null {
  try {
    const isPayloadCall = typeof kindOrPayload !== 'string';
    const options: ShowToastOptions = isPayloadCall
      ? ((second as ShowToastOptions | undefined) ?? {})
      : ((third as ShowToastOptions | undefined) ?? {});
    const kind: ToastKind = isPayloadCall ? kindOrPayload.kind : kindOrPayload;
    const rawText = isPayloadCall ? kindOrPayload.text : (second as string | undefined);
    const payloadAction = isPayloadCall ? kindOrPayload.action : undefined;
    const normalized = normalizeText(rawText);
    if (!normalized) return null;

    const action: ToastAction | undefined = options.action ?? (payloadAction
      ? { label: payloadAction.label, onClick: payloadAction.onClick }
      : undefined);
    if (shouldMute(kind, { muteable: options.muteable, action })) return null;
    if (isDuplicate(kind, normalized)) return null;

    const item = makeToastItem(kind, normalized, { ...options, action });
    toastItems.value = pruneToMax([...toastItems.value, item], options.maxItems ?? PANEL_MAX_TOASTS);
    if (toastItems.value.some((current) => current.id === item.id) && item.durationMs > 0) {
      toastTimers.set(item.id, setTimeout(() => dismissToast(item.id), item.durationMs));
    }
    return item.id;
  } catch (error) {
    logWarn('[ToastBus] showToast 失败:', error);
    return null;
  }
}

export function dismissToast(id: string): void {
  clearToastTimer(id);
  toastItems.value = toastItems.value.filter((item) => item.id !== id);
}

export function clearToasts(): void {
  for (const id of [...toastTimers.keys()]) clearToastTimer(id);
  toastItems.value = [];
}

// ── Host-surface overlay toasts ─────────────────────────────────────────────

const hostTimers = new Map<string, ReturnType<typeof setTimeout>>();
let hostContainer: HTMLElement | null = null;

function ensureHostContainer(doc: Document): HTMLElement {
  if (hostContainer?.isConnected && hostContainer.ownerDocument === doc) return hostContainer;
  let container = doc.getElementById('acu-host-toast-container');
  if (!container) {
    container = doc.createElement('div');
    container.id = 'acu-host-toast-container';
    container.className = 'acu-host-surface';
    container.style.cssText =
      'position:fixed;top:calc(14px + env(safe-area-inset-top, 0px));right:14px;z-index:2147483600;display:flex;flex-direction:column;gap:8px;pointer-events:none;max-width:min(360px,calc(100vw - 28px));';
    (doc.body || doc.documentElement).appendChild(container);
  }
  hostContainer = container as HTMLElement;
  return hostContainer;
}

function removeHostToastElement(id: string): void {
  try {
    const doc = getHostDocument();
    doc.querySelector?.(`[data-ub-toast-id="${id}"]`)?.remove();
  } catch {
    // ignore
  }
}

function renderHostSurfaceToastDom(payload: UiToastPayload): boolean {
  const doc = getHostDocument();
  if (!doc?.body && !doc?.documentElement) return false;
  const container = ensureHostContainer(doc);
  const item = makeToastItem(payload.kind, normalizeText(payload.text), {
    action: payload.action
      ? { label: payload.action.label, onClick: payload.action.onClick }
      : undefined,
    durationMs: HOST_TOAST_DURATION_BY_KIND[payload.kind],
  });

  while (container.children.length >= HOST_MAX_TOASTS) {
    container.firstElementChild?.remove();
  }

  const toast = doc.createElement('div');
  toast.className = `acu-toast acu-toast--${item.kind}`;
  toast.setAttribute('role', 'status');
  toast.setAttribute('data-ub-toast-id', item.id);
  toast.style.cssText =
    'pointer-events:auto;display:flex;align-items:center;gap:8px;padding:10px 12px;border-radius:12px;border:1px solid var(--acu-border,rgba(0,0,0,0.12));background:var(--acu-bg-1,#fff);color:var(--acu-text-1,#1c1b18);box-shadow:var(--acu-shadow,0 8px 24px rgba(0,0,0,0.18));font:13px/1.45 var(--acu-font-ui,sans-serif);';

  const message = doc.createElement('span');
  message.className = 'acu-toast__message';
  message.textContent = item.text;
  message.style.cssText = 'flex:1 1 auto;min-width:0;overflow-wrap:anywhere;';
  toast.appendChild(message);

  if (item.action) {
    const actionButton = doc.createElement('button');
    actionButton.type = 'button';
    actionButton.className = 'acu-toast-action';
    actionButton.textContent = item.action.label;
    actionButton.addEventListener('click', () => {
      try {
        void item.action?.onClick();
      } catch (error) {
        logWarn('[ToastBus] toast action 回调失败:', error);
      }
      if (item.action?.dismissOnClick !== false) dismissHostToast(item.id);
    });
    toast.appendChild(actionButton);
  }

  if (item.dismissible) {
    const closeButton = doc.createElement('button');
    closeButton.type = 'button';
    closeButton.className = 'acu-toast-close';
    closeButton.textContent = '×';
    closeButton.setAttribute('aria-label', '关闭');
    closeButton.addEventListener('click', () => dismissHostToast(item.id));
    toast.appendChild(closeButton);
  }

  container.appendChild(toast);
  if (item.durationMs > 0) {
    hostTimers.set(item.id, setTimeout(() => dismissHostToast(item.id), item.durationMs));
  }
  return true;
}

function dismissHostToast(id: string): void {
  const timer = hostTimers.get(id);
  if (timer !== undefined) {
    clearTimeout(timer);
    hostTimers.delete(id);
  }
  removeHostToastElement(id);
}

function tryHostToastr(payload: UiToastPayload): boolean {
  try {
    const hostWin = getHostWindow() as unknown as {
      toastr?: Record<string, ((message: string, title?: string, options?: unknown) => void) | undefined>;
    };
    const fn = hostWin.toastr?.[payload.kind];
    if (typeof fn === 'function') {
      fn(
        payload.text,
        undefined,
        payload.action ? { onclick: () => { void payload.action?.onClick(); } } : undefined,
      );
      return true;
    }
  } catch {
    // Host toastr is optional.
  }
  return false;
}

/** Install the built-in host overlay renderer (idempotent). */
export function installHostToastRenderer(): void {
  if (hostRendererInstalled) return;
  hostRendererInstalled = true;
}

/** Shows a toast on the host page surface. Never throws. Returns whether displayed. */
export function showHostSurfaceToast(payload: UiToastPayload): boolean {
  try {
    const text = normalizeText(payload.text);
    if (!text) return false;
    if (shouldMute(payload.kind, { action: payload.action ? { label: payload.action.label, onClick: payload.action.onClick } : undefined })) {
      return false;
    }
    if (isDuplicate(payload.kind, text)) return false;

    if (customHostRenderer) {
      try {
        const handled = customHostRenderer({ ...payload, text });
        if (handled) return true;
      } catch (error) {
        logWarn('[ToastBus] 自定义宿主 toast 渲染器失败，回退内置浮层:', error);
      }
    }
    if (renderHostSurfaceToastDom({ ...payload, text })) return true;
    if (tryHostToastr({ ...payload, text })) return true;
    return false;
  } catch (error) {
    logWarn('[ToastBus] showHostSurfaceToast 失败:', error);
    return false;
  }
}

/** Unified toast entry: panel handler → host surface overlay → host toastr → log. */
export function showUiToast(payload: UiToastPayload): void {
  try {
    const text = normalizeText(payload?.text);
    if (!text) return;
    if (panelToastHandler) {
      try {
        const handled = panelToastHandler({ ...payload, text });
        if (handled !== false) return;
      } catch (error) {
        logWarn('[ToastBus] 面板 toast 通道失败，回退宿主提示:', error);
      }
    }
    if (showHostSurfaceToast({ ...payload, text })) return;
    logWarn(`[Toast:${payload.kind}] ${text}`);
  } catch (error) {
    try {
      logWarn('[ToastBus] showUiToast 失败:', error);
    } catch {
      // Never throw from the toast channel.
    }
  }
}

// ── Confirm dialogs (pure-Vue queue) ────────────────────────────────────────

const confirmQueue = ref<ConfirmRequest[]>([]);
const confirmResolvers = new Map<string, (accepted: boolean) => void>();
let nextConfirmId = 1;

const activeConfirm = computed<ConfirmRequest | null>(() => confirmQueue.value[0] ?? null);

export function requestConfirm(options: ConfirmDialogOptions): Promise<boolean> {
  const id = `confirm-${nextConfirmId++}`;
  const request: ConfirmRequest = { ...options, id, createdAt: Date.now() };
  return new Promise<boolean>((resolve) => {
    confirmResolvers.set(id, resolve);
    confirmQueue.value = [...confirmQueue.value, request];
  });
}

export function resolveConfirm(id: string, accepted: boolean): boolean {
  const resolver = confirmResolvers.get(id);
  if (!resolver) return false;
  confirmResolvers.delete(id);
  confirmQueue.value = confirmQueue.value.filter((item) => item.id !== id);
  resolver(accepted === true);
  return true;
}

export function cancelAllConfirms(): void {
  const pending = [...confirmQueue.value];
  confirmQueue.value = [];
  for (const request of pending) {
    const resolver = confirmResolvers.get(request.id);
    confirmResolvers.delete(request.id);
    resolver?.(false);
  }
}

export const showHostConfirm = requestConfirm;

// ── Public hooks ────────────────────────────────────────────────────────────

export function useToastState(): {
  toasts: Ref<ToastItem[]>;
  items: Ref<ToastItem[]>;
  showToast: typeof showToast;
  dismissToast: typeof dismissToast;
  clearToasts: typeof clearToasts;
} {
  return {
    toasts: toastItems,
    items: toastItems,
    showToast,
    dismissToast,
    clearToasts,
  };
}

export function useConfirmState(): {
  queue: Ref<ConfirmRequest[]>;
  active: ComputedRef<ConfirmRequest | null>;
  current: ComputedRef<ConfirmRequest | null>;
  pendingCount: ComputedRef<number>;
  requestConfirm: typeof requestConfirm;
  resolveConfirm: typeof resolveConfirm;
} {
  return {
    queue: confirmQueue,
    active: activeConfirm,
    current: activeConfirm,
    pendingCount: computed(() => confirmQueue.value.length),
    requestConfirm,
    resolveConfirm,
  };
}

export const toastBus = {
  toasts: toastItems,
  items: toastItems,
  showToast,
  dismissToast,
  clearToasts,
  requestConfirm,
  resolveConfirm,
  cancelAllConfirms,
  confirmQueue,
  activeConfirm,
  showUiToast,
  showHostSurfaceToast,
  showHostConfirm,
  useToastState,
  useConfirmState,
};

export function resetToastBusForTests(): void {
  clearToasts();
  for (const id of [...hostTimers.keys()]) dismissHostToast(id);
  hostTimers.clear();
  try {
    hostContainer?.remove();
    hostContainer = null;
  } catch {
    // ignore
  }
  recentKeys.clear();
  cancelAllConfirms();
  nextToastId = 1;
  nextConfirmId = 1;
  panelToastHandler = null;
  customHostRenderer = null;
  hostRendererInstalled = false;
  muteProvider = () => false;
}
