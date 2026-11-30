import { logDebug_ACU, logError_ACU } from '../../shared/utils';
import { SillyTavern_API_ACU } from '../../shared/host-api';
import { getAcuHostDocument, getAcuHostWindow, getAcuHostSource } from './host-document';
import { openAcuV2App } from './mount';
import { isAcuTauriRuntime, awaitAcuTauriReady_ACU, readPanelRuntimeSnapshot_ACU } from '../../shared/host-bridge';

const MENU_CONTAINER_ID = 'acu-v2-menu-container';
const MENU_ITEM_ID = 'acu-v2-menu-item';
const SEND_FORM_ID = 'leftSendForm';
const EXTENSIONS_MENU_ID = 'extensionsMenu';
const EXTENSIONS_MENU_BUTTON_ID = 'extensionsMenuButton';
const BOUND_FLAG = 'acuV2Bound';
const FALLBACK_POLL_ROUNDS = 6;
const FALLBACK_POLL_INTERVAL_MS = 2000;
const MENU_CLOSE_DELAY_MS = 150;

let menuButtonInstalled_ACU = false;
let menuButtonInitStarted_ACU = false;
let menuButtonObserver_ACU: MutationObserver | null = null;

const MENU_BUTTON_TAURI_WAIT_MS_ACU = 15000;

export function registerAcuV2MenuButton(): void {
  if (isAcuTauriRuntime()) {
    void awaitAcuTauriReady_ACU(MENU_BUTTON_TAURI_WAIT_MS_ACU).then(() => startMenuButtonInit_ACU());
    return;
  }
  startMenuButtonInit_ACU();
}

function startMenuButtonInit_ACU(): void {
  if (menuButtonInitStarted_ACU) return;
  menuButtonInitStarted_ACU = true;
  if (tryInsertMenuButton_ACU()) return;
  subscribeAppReadyOnce_ACU();
  watchExtensionsMenuOnce_ACU();
  scheduleFallbackPoll_ACU(0);
}

function subscribeAppReadyOnce_ACU(): void {
  try {
    const api = SillyTavern_API_ACU as any;
    const eventSource = api?.eventSource;
    if (!eventSource) return;
    const appReady = api?.eventTypes?.APP_READY ?? 'app_ready';
    const handler = (): void => { tryInsertMenuButton_ACU(); };
    if (typeof eventSource.once === 'function') {
      eventSource.once(appReady, handler);
    } else if (typeof eventSource.on === 'function') {
      eventSource.on(appReady, handler);
    }
  } catch {
  }
}

function watchExtensionsMenuOnce_ACU(): void {
  try {
    const doc = getAcuHostDocument();
    if (!doc?.body || menuButtonObserver_ACU) return;
    const hostWin = getAcuHostWindow() as any;
    const ObserverCtor = hostWin?.MutationObserver ?? (typeof MutationObserver !== 'undefined' ? MutationObserver : null);
    if (typeof ObserverCtor !== 'function') return;
    const observer = new ObserverCtor(() => {
      if (menuButtonInstalled_ACU) {
        disconnectMenuButtonObserver_ACU();
        return;
      }
      let menu: Element | null = null;
      try {
        menu = getAcuHostDocument()?.getElementById(EXTENSIONS_MENU_ID);
      } catch {
        menu = null;
      }
      if (menu) tryInsertMenuButton_ACU();
    });
    menuButtonObserver_ACU = observer;
    observer.observe(doc.body, { childList: true, subtree: true });
  } catch {
  }
}

function disconnectMenuButtonObserver_ACU(): void {
  try {
    menuButtonObserver_ACU?.disconnect();
  } catch {
  }
  menuButtonObserver_ACU = null;
}

function scheduleFallbackPoll_ACU(retry: number): void {
  if (menuButtonInstalled_ACU) return;
  if (retry >= FALLBACK_POLL_ROUNDS) {
    insertFallbackOrGiveUp_ACU();
    return;
  }
  setTimeout(() => {
    if (menuButtonInstalled_ACU) return;
    if (tryInsertMenuButton_ACU()) return;
    scheduleFallbackPoll_ACU(retry + 1);
  }, FALLBACK_POLL_INTERVAL_MS);
}

function tryInsertMenuButton_ACU(): boolean {
  if (menuButtonInstalled_ACU) return true;
  let doc: Document | null = null;
  try {
    doc = getAcuHostDocument();
  } catch {
    return false;
  }
  if (!doc) return false;
  const existing = doc.getElementById(MENU_CONTAINER_ID);
  if (existing) {
    const item = existing.querySelector(`#${MENU_ITEM_ID}`) ?? existing;
    ensureClickBound_ACU(item);
    markMenuButtonInstalled_ACU('exists');
    return true;
  }
  const menu = doc.getElementById(EXTENSIONS_MENU_ID);
  if (!menu) return false;
  menu.appendChild(buildMenuButton_ACU(doc));
  markMenuButtonInstalled_ACU(getAcuHostSource());
  return true;
}

function insertFallbackOrGiveUp_ACU(): void {
  if (menuButtonInstalled_ACU) return;
  let doc: Document | null = null;
  try {
    doc = getAcuHostDocument();
  } catch {
    doc = null;
  }
  const sendForm = doc?.getElementById(SEND_FORM_ID);
  if (doc && sendForm?.parentNode) {
    const button = buildMenuButton_ACU(doc);
    sendForm.parentNode.insertBefore(button, sendForm.nextSibling);
    markMenuButtonInstalled_ACU('fallback-leftSendForm');
    logDebug_ACU('[ACU-V2] menu button registered beside #leftSendForm (#extensionsMenu missing, fallback entry).');
    return;
  }
  disconnectMenuButtonObserver_ACU();
  logError_ACU('[ACU-V2] menu button registration aborted: #extensionsMenu and #leftSendForm both missing.');
}

function markMenuButtonInstalled_ACU(where: string): void {
  menuButtonInstalled_ACU = true;
  disconnectMenuButtonObserver_ACU();
  logDebug_ACU(`[ACU-V2] menu button registered into ${where}`);
  try {
    const snapshot = readPanelRuntimeSnapshot_ACU();
    logDebug_ACU(`[ACU-V2] 面板运行时快照：profile=${snapshot.profile}，manager=${snapshot.manager}。`);
  } catch {  }
}

function buildMenuButton_ACU(doc: Document): HTMLElement {
  const container = doc.createElement('div');
  container.className = 'extension_container interactable';
  container.id = MENU_CONTAINER_ID;
  container.tabIndex = 0;
  const item = doc.createElement('div');
  item.className = 'list-group-item flex-container flexGap5 interactable';
  item.id = MENU_ITEM_ID;
  item.title = '打开 UnbirthDB';
  item.innerHTML =
    '<div class="fa-fw fa-solid fa-database extensionsMenuExtensionButton"></div>' +
    '<span>UnbirthDB</span>';
  ensureClickBound_ACU(item);
  container.appendChild(item);
  return container;
}

function ensureClickBound_ACU(item: Element): void {
  const el = item as HTMLElement;
  if (el.dataset && el.dataset[BOUND_FLAG] === '1') return;
  try {
    if (el.dataset) el.dataset[BOUND_FLAG] = '1';
  } catch {
  }
  item.addEventListener('click', handleClick);
}

async function handleClick(event: Event): Promise<void> {
  event.stopPropagation();
  let doc: Document | null = null;
  try {
    doc = getAcuHostDocument();
  } catch {
    doc = null;
  }
  if (doc) {
    const menuButton = doc.getElementById(EXTENSIONS_MENU_BUTTON_ID);
    const menu = doc.getElementById(EXTENSIONS_MENU_ID);
    if (menuButton && menu && isMenuVisible_ACU(menu)) {
      menuButton.click();
      await new Promise(resolve => setTimeout(resolve, MENU_CLOSE_DELAY_MS));
    }
  }
  await openAcuV2App();
}

function isMenuVisible_ACU(menu: Element): boolean {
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
