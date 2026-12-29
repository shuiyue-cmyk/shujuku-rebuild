const STYLE_ATTR = 'data-acu-frontend-style';

let styleEl: HTMLStyleElement | null = null;
const registered = new Map<string, string>();

export function injectFrontendStyle(css: string, key: string): void {
  if (registered.has(key)) return;
  registered.set(key, css);
  if (styleEl) styleEl.append('\n', css);
}

export function attachFrontendStyleHost(doc: Document): void {
  if (styleEl?.ownerDocument === doc && styleEl.isConnected) return;
  styleEl?.remove();
  styleEl = doc.createElement('style');
  styleEl.setAttribute(STYLE_ATTR, '');
  styleEl.textContent = [...registered.values()].join('\n');
  (doc.head || doc.documentElement).appendChild(styleEl);
}

export function resetFrontendStyleHostForTests(): void {
  styleEl?.remove();
  styleEl = null;
  registered.clear();
}
