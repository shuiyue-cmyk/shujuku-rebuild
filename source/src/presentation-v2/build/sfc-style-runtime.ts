
const INJECTED_STYLE_DATA_KEY = 'data-acu-v2-sfc';

interface SfcStyleHost {
  document: Document;
}

let host: SfcStyleHost | null = null;
const pendingStyles = new Map<string, string>();
const flushedKeys = new Set<string>();

function defaultHost(): SfcStyleHost | null {
  if (typeof document === 'undefined') return null;
  return { document };
}

function flushTo(target: SfcStyleHost) {
  for (const [key, css] of pendingStyles) {
    if (flushedKeys.has(key)) continue;
    appendStyleNode(target.document, key, css);
    flushedKeys.add(key);
  }
  pendingStyles.clear();
}

function appendStyleNode(doc: Document, key: string, css: string) {
  const existing = doc.querySelector(`style[${INJECTED_STYLE_DATA_KEY}="${cssKeyAttr(key)}"]`);
  if (existing) return;
  const style = doc.createElement('style');
  style.setAttribute(INJECTED_STYLE_DATA_KEY, cssKeyAttr(key));
  style.textContent = css;
  doc.head.appendChild(style);
}

function cssKeyAttr(key: string): string {
  return key.replace(/[^a-zA-Z0-9_\-:.]/g, '_');
}

export function injectSfcStyle(css: string, key: string): void {
  if (flushedKeys.has(key)) return;
  if (host) {
    appendStyleNode(host.document, key, css);
    flushedKeys.add(key);
    return;
  }
  pendingStyles.set(key, css);
  const fallback = defaultHost();
  if (fallback) {
    flushTo(fallback);
    return;
  }
}

export function setSfcStyleHost(nextHost: SfcStyleHost): void {
  host = nextHost;
  if (typeof document !== 'undefined' && nextHost.document !== document) {
    const stale = document.querySelectorAll(`style[${INJECTED_STYLE_DATA_KEY}]`);
    stale.forEach(node => {
      const key = node.getAttribute(INJECTED_STYLE_DATA_KEY) || '';
      const css = node.textContent || '';
      node.parentNode?.removeChild(node);
      const newNode = nextHost.document.createElement('style');
      newNode.setAttribute(INJECTED_STYLE_DATA_KEY, key);
      newNode.textContent = css;
      nextHost.document.head.appendChild(newNode);
    });
  }
  flushTo(nextHost);
}

export function __resetSfcStyleRuntimeForTests(): void {
  host = null;
  pendingStyles.clear();
  flushedKeys.clear();
}
