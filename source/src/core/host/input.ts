/**
 * Host chat input and send helpers built on native DOM/host APIs only
 * (no jQuery or TavernHelper dependency).
 */

import { getHostWindow, getSillyTavernContext } from './bridge';

const TEXTAREA_ID = 'send_textarea';
const SEND_BUTTON_ID = 'send_but';

function getHostDocument(): Document | null {
  try {
    const doc = (getHostWindow() as unknown as { document?: Document }).document;
    if (doc) return doc;
  } catch {
    // fall through to the ambient document lookup
  }
  try {
    return typeof document !== 'undefined' ? document : null;
  } catch {
    return null;
  }
}

export function getSendTextarea(): HTMLTextAreaElement | null {
  try {
    const element = getHostDocument()?.getElementById(TEXTAREA_ID);
    return element ? (element as HTMLTextAreaElement) : null;
  } catch {
    return null;
  }
}

export function getSendButton(): HTMLElement | null {
  try {
    const element = getHostDocument()?.getElementById(SEND_BUTTON_ID);
    return element ? (element as HTMLElement) : null;
  } catch {
    return null;
  }
}

/**
 * Writes the host send textarea and dispatches a bubbling native `input` event so
 * host auto-height and draft listeners (which listen natively) stay in sync.
 */
export function setHostInputText(text: string): boolean {
  const textarea = getSendTextarea();
  if (!textarea) return false;
  try {
    textarea.value = text === null || text === undefined ? '' : String(text);
    const view = textarea.ownerDocument?.defaultView;
    const EventCtor = view?.Event ?? (typeof Event !== 'undefined' ? Event : null);
    if (EventCtor) {
      textarea.dispatchEvent(new EventCtor('input', { bubbles: true }));
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Triggers a host send: clicks the native send button when present, otherwise falls
 * back to the host `generate('normal')` entry point.
 */
export function triggerHostSend(): boolean {
  const button = getSendButton();
  if (button) {
    try {
      if (typeof button.click === 'function') {
        button.click();
        return true;
      }
    } catch {
      // fall through to host generate fallback
    }
  }
  return triggerHostGenerate('normal');
}

function triggerHostGenerate(type: 'normal' | 'regenerate'): boolean {
  try {
    const context = getSillyTavernContext() as unknown as { generate?: unknown } | undefined;
    const fromContext = context && typeof context.generate === 'function' ? context.generate : null;
    const hostWindow = getHostWindow() as unknown as { Generate?: unknown };
    const fromWindow = typeof hostWindow.Generate === 'function' ? hostWindow.Generate : null;
    const generate = fromContext ?? fromWindow;
    if (typeof generate !== 'function') return false;
    const thisArg = fromContext ? context : hostWindow;
    void (generate as (...args: unknown[]) => unknown).call(thisArg, type);
    return true;
  } catch {
    return false;
  }
}
