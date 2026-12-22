/**
 * Injects `#acu-v2-menu-container` / `#acu-v2-menu-item` into the host
 * `#extensionsMenu`, falling back beside `#leftSendForm`. Host menus are
 * rendered asynchronously (APP_READY / MutationObserver / short poll).
 */
import {
  MENU_BUTTON_TAURI_WAIT_MS,
  MENU_CONTAINER_ID,
  MENU_ITEM_ID,
} from '@core/constants';
import {
  awaitTauriReady,
  getSillyTavernContext,
  isTauriRuntime,
  resolveHostEventName,
} from '@core/host';
import type { HostContext, HostEventSource } from '@core/types/host';
import { logDebug, logError } from '@core/utils/logger';
import { getHostDocument, getHostSource, getHostWindow } from './host-document';

const EXTENSIONS_MENU_ID = 'extensionsMenu';
const EXTENSIONS_MENU_BUTTON_ID = 'extensionsMenuButton';
const SEND_FORM_ID = 'leftSendForm';
const BOUND_FLAG = 'acuV2Bound';
const FALLBACK_POLL_ROUNDS = 6;
const FALLBACK_POLL_INTERVAL_MS = 2000;
const MENU_CLOSE_DELAY_MS = 150;

export interface MenuButtonOptions {
  onOpen?: () => void | Promise<void>;
}

let installed = false;
let initStarted = false;
let observer: MutationObserver | null = null;
let pollTimer: ReturnType<typeof setTimeout> | null = null;
let generation = 0;
let onOpenHandler: MenuButtonOptions['onOpen'];
let hostEventSource: HostEventSource | null = null;
let hostEventType = '';
let hostEventListener: (() => void) | null = null;

function readHostContext(): HostContext | undefined {
  const direct = getSillyTavernContext();
  if (direct) return direct;
  try {
    const hostWin = getHostWindow() as unknown as {
      SillyTavern?: { getContext?: () => unknown };
      Luker?: { getContext?: () => unknown };
    };
    const accessor = hostWin.SillyTavern?.getContext ?? hostWin.Luker?.getContext;
    if (typeof accessor === 'function') return accessor() as HostContext;
  } catch {
    // ignore host context discovery errors
  }
  return undefined;
}

function clearTimers(): void {
  if (pollTimer !== null) {
    clearTimeout(pollTimer);
    pollTimer = null;
  }
}

function disconnectObserver(): void {
  try {
    observer?.disconnect();
  } catch {
    // ignore host observer teardown errors
  }
  observer = null;
}

function detachHostEvent(): void {
  const source = hostEventSource;
  const listener = hostEventListener;
  if (source && listener && hostEventType) {
    try {
      const removable = source as unknown as {
        off?: (event: string, fn: () => void) => void;
        removeListener?: (event: string, fn: () => void) => void;
      };
      if (typeof removable.off === 'function') removable.off(hostEventType, listener);
      else if (typeof removable.removeListener === 'function') removable.removeListener(hostEventType, listener);
    } catch {
      // ignore
    }
  }
  hostEventSource = null;
  hostEventType = '';
  hostEventListener = null;
}

export function registerMenuButton(options: MenuButtonOptions = {}): void {
  onOpenHandler = options.onOpen;
  const run = ++generation;
  resetRuntimeState(false);

  const start = (): void => {
    if (run !== generation) return;
    startMenuButtonInit(run);
  };

  if (isTauriRuntime()) {
    void awaitTauriReady(MENU_BUTTON_TAURI_WAIT_MS).then(start, start);
    return;
  }
  start();
}

function startMenuButtonInit(run: number): void {
  if (initStarted || installed) return;
  initStarted = true;
  if (tryInsertMenuButton()) return;
  subscribeAppReady(run);
  watchExtensionsMenu();
  scheduleFallbackPoll(run, 0);
}

function subscribeAppReady(run: number): void {
  try {
    const context = readHostContext();
    const eventSource = context?.eventSource;
    if (!eventSource) return;
    const appReady = resolveHostEventName('APP_READY', context?.eventTypes) || 'app_ready';
    const handler = (): void => {
      if (run !== generation) return;
      tryInsertMenuButton();
    };
    hostEventSource = eventSource;
    hostEventType = appReady;
    hostEventListener = handler;
    if (typeof eventSource.once === 'function') eventSource.once(appReady, handler);
    else if (typeof eventSource.on === 'function') eventSource.on(appReady, handler);
  } catch {
    // Event source unavailable: observer + poll still cover registration.
  }
}

function watchExtensionsMenu(): void {
  try {
    const doc = getHostDocument();
    if (!doc?.body || observer) return;
    const hostWin = getHostWindow() as unknown as { MutationObserver?: typeof MutationObserver };
    const ObserverCtor = hostWin.MutationObserver
      ?? (typeof MutationObserver !== 'undefined' ? MutationObserver : null);
    if (typeof ObserverCtor !== 'function') return;
    const currentObserver = new ObserverCtor(() => {
      if (installed) {
        disconnectObserver();
        return;
      }
      try {
        if (getHostDocument()?.getElementById(EXTENSIONS_MENU_ID)) tryInsertMenuButton();
      } catch {
        // ignore
      }
    });
    observer = currentObserver;
    currentObserver.observe(doc.body, { childList: true, subtree: true });
  } catch {
    // Observation unavailable: fallback poll remains.
  }
}

function scheduleFallbackPoll(run: number, retry: number): void {
  if (installed || run !== generation) return;
  if (retry >= FALLBACK_POLL_ROUNDS) {
    insertFallbackOrGiveUp();
    return;
  }
  pollTimer = setTimeout(() => {
    pollTimer = null;
    if (installed || run !== generation) return;
    if (tryInsertMenuButton()) return;
    scheduleFallbackPoll(run, retry + 1);
  }, FALLBACK_POLL_INTERVAL_MS);
}

function tryInsertMenuButton(): boolean {
  if (installed) return true;
  let doc: Document | null = null;
  try {
    doc = getHostDocument();
  } catch {
    return false;
  }
  if (!doc) return false;
  const existing = doc.getElementById(MENU_CONTAINER_ID);
  if (existing) {
    const item = existing.querySelector(`#${MENU_ITEM_ID}`) ?? existing;
    ensureClickBound(item);
    markInstalled('exists');
    return true;
  }
  const menu = doc.getElementById(EXTENSIONS_MENU_ID);
  if (!menu) return false;
  menu.appendChild(buildMenuButton(doc));
  markInstalled(getHostSource());
  return true;
}

function insertFallbackOrGiveUp(): void {
  if (installed) return;
  let doc: Document | null = null;
  try {
    doc = getHostDocument();
  } catch {
    doc = null;
  }
  const sendForm = doc?.getElementById(SEND_FORM_ID);
  if (doc && sendForm?.parentNode) {
    const container = buildMenuButton(doc);
    sendForm.parentNode.insertBefore(container, sendForm.nextSibling);
    markInstalled('fallback-leftSendForm');
    logDebug('[MenuButton] #extensionsMenu 缺失，菜单按钮已挂到 #leftSendForm 旁。');
    return;
  }
  disconnectObserver();
  clearTimers();
  logError('[MenuButton] 菜单按钮注册中止：#extensionsMenu 与 #leftSendForm 均不存在。');
}

function markInstalled(where: string): void {
  installed = true;
  disconnectObserver();
  clearTimers();
  detachHostEvent();
  logDebug(`[MenuButton] menu button registered into ${where}`);
}

function buildMenuButton(doc: Document): HTMLElement {
  const container = doc.createElement('div');
  container.id = MENU_CONTAINER_ID;
  container.className = 'extension_container interactable';
  container.tabIndex = 0;

  const item = doc.createElement('div');
  item.id = MENU_ITEM_ID;
  item.className = 'list-group-item flex-container flexGap5 interactable';
  item.title = '打开 UnbirthDB';

  const icon = doc.createElement('div');
  icon.className = 'fa-fw fa-solid fa-database extensionsMenuExtensionButton';
  const label = doc.createElement('span');
  label.textContent = 'UnbirthDB';
  item.appendChild(icon);
  item.appendChild(label);

  ensureClickBound(item);
  container.appendChild(item);
  return container;
}

function ensureClickBound(item: Element): void {
  const el = item as HTMLElement;
  if (el.dataset && el.dataset[BOUND_FLAG] === '1') return;
  try {
    if (el.dataset) el.dataset[BOUND_FLAG] = '1';
  } catch {
    // dataset unavailable; installed flag prevents duplicate binding.
  }
  item.addEventListener('click', handleMenuClick);
}

async function handleMenuClick(event: Event): Promise<void> {
  event.stopPropagation();
  try {
    const doc = getHostDocument();
    const menuButton = doc.getElementById(EXTENSIONS_MENU_BUTTON_ID);
    const menu = doc.getElementById(EXTENSIONS_MENU_ID);
    if (menuButton && menu && isMenuVisible(menu)) {
      (menuButton as HTMLElement).click();
      await new Promise<void>((resolve) => setTimeout(resolve, MENU_CLOSE_DELAY_MS));
    }
  } catch {
    // Closing the host menu is best-effort.
  }
  try {
    if (onOpenHandler) {
      await onOpenHandler();
      return;
    }
    const hostApi = (getHostWindow() as unknown as { AutoCardUpdaterV2API?: { open?: () => unknown } }).AutoCardUpdaterV2API;
    const globalApi = (globalThis as unknown as { AutoCardUpdaterV2API?: { open?: () => unknown } }).AutoCardUpdaterV2API;
    const opener = hostApi?.open ?? globalApi?.open;
    if (typeof opener === 'function') await opener();
  } catch (error) {
    logError('[MenuButton] 打开面板失败。', error);
  }
}

function isMenuVisible(menu: Element): boolean {
  try {
    const view = menu.ownerDocument?.defaultView;
    if (view && typeof view.getComputedStyle === 'function') {
      return view.getComputedStyle(menu).display !== 'none';
    }
  } catch {
    return true;
  }
  return (menu as HTMLElement).style?.display !== 'none';
}

function resetRuntimeState(removeDom: boolean): void {
  clearTimers();
  disconnectObserver();
  detachHostEvent();
  installed = false;
  initStarted = false;
  if (!removeDom) return;
  try {
    const doc = getHostDocument();
    doc.getElementById(MENU_CONTAINER_ID)?.remove();
  } catch {
    // ignore
  }
}

export function resetMenuButtonForTests(): void {
  generation += 1;
  onOpenHandler = undefined;
  resetRuntimeState(true);
}
