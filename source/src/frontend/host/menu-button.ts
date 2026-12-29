import { getFrontendHostDocument, getFrontendHostWindow } from './host-document';

export const FRONTEND_MENU_BUTTON_ID = 'acu-frontend-menu-button';

export function registerFrontendMenuButton(onOpen: () => void): () => void {
  const doc = getFrontendHostDocument();
  const win = getFrontendHostWindow();
  let observer: MutationObserver | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;
  let disposed = false;

  const stopWatching = () => {
    observer?.disconnect();
    observer = null;
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  };

  const tryMount = (): boolean => {
    if (disposed) return true;
    if (doc.getElementById(FRONTEND_MENU_BUTTON_ID)) return true;

    const menu = doc.getElementById('extensionsMenu');
    if (menu) {
      const item = doc.createElement('div');
      item.id = FRONTEND_MENU_BUTTON_ID;
      item.className = 'list-group-item flex-container flexGap5 interactable';
      item.setAttribute('role', 'button');
      item.setAttribute('tabindex', '0');
      item.setAttribute('title', '打开 UnbirthDB（新前端）');
      const icon = doc.createElement('i');
      icon.className = 'fa-solid fa-database';
      icon.setAttribute('aria-hidden', 'true');
      const label = doc.createElement('span');
      label.textContent = 'UnbirthDB';
      item.append(icon, label);
      item.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        onOpen();
      });
      item.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          onOpen();
        }
      });
      menu.appendChild(item);
      stopWatching();
      return true;
    }

    const fallbackAnchor = doc.getElementById('leftSendForm');
    if (fallbackAnchor?.parentElement) {
      const btn = doc.createElement('button');
      btn.id = FRONTEND_MENU_BUTTON_ID;
      btn.type = 'button';
      btn.setAttribute('aria-label', '打开 UnbirthDB');
      btn.title = '打开 UnbirthDB（新前端）';
      btn.textContent = 'DB';
      btn.style.cssText = 'min-width:44px;min-height:44px;border-radius:10px;border:1px solid var(--acu-border,#d0d5dd);background:var(--acu-bg-1,#fff);color:var(--acu-text-1,#182230);font-weight:600;cursor:pointer;';
      btn.addEventListener('click', () => onOpen());
      fallbackAnchor.parentElement.insertBefore(btn, fallbackAnchor);
      stopWatching();
      return true;
    }

    return false;
  };

  if (!tryMount()) {
    const body = doc.body || doc.documentElement;
    if (typeof MutationObserver === 'function' && body) {
      observer = new MutationObserver(() => { tryMount(); });
      observer.observe(body, { childList: true, subtree: true });
    }
    let attempts = 0;
    timer = setInterval(() => {
      attempts += 1;
      if (tryMount() || attempts > 20) stopWatching();
    }, 500);
    const stEventSource = (win as any)?.SillyTavern?.getContext?.()?.eventSource;
    const appReady = (win as any)?.SillyTavern?.getContext?.()?.eventTypes?.APP_READY;
    if (stEventSource && appReady) {
      const handler = () => { tryMount(); };
      if (typeof stEventSource.once === 'function') stEventSource.once(appReady, handler);
      else if (typeof stEventSource.on === 'function') stEventSource.on(appReady, handler);
    }
  }

  return () => {
    disposed = true;
    stopWatching();
    doc.getElementById(FRONTEND_MENU_BUTTON_ID)?.remove();
  };
}
