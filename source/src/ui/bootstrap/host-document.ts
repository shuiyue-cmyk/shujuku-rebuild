/**
 * Resolves the outermost same-origin accessible host window/document.
 * The extension may run inside a chat floor iframe; visible UI (root node,
 * theme styles, SFC styles, menu entry) must mount on the host page document.
 */
import { logWarn } from '@core/utils/logger';

export type HostDocumentSource = 'parent-document' | 'current-document';

export interface ResolvedHost {
  window: Window;
  document: Document;
  source: HostDocumentSource;
}

let cachedHost: ResolvedHost | null = null;

function currentWindow(): Window {
  return (typeof window !== 'undefined' ? window : globalThis) as unknown as Window;
}

function probeOutermostAccessibleHost(): ResolvedHost | null {
  if (typeof window === 'undefined') return null;
  let current: Window = window;
  let outermost: { window: Window; document: Document } | null = null;

  while (current) {
    try {
      const doc = current.document;
      if (!doc || !doc.body) break;
      outermost = { window: current, document: doc };
      const parent = current.parent;
      if (!parent || parent === current) break;
      current = parent as Window;
    } catch (error) {
      logWarn('[HostDocument] 访问 parent 失败（可能跨域），回退到当前文档。', error);
      break;
    }
  }

  if (!outermost || outermost.window === window) return null;
  return { window: outermost.window, document: outermost.document, source: 'parent-document' };
}

export function resolveHost(): ResolvedHost {
  if (cachedHost) return cachedHost;
  const fromParent = probeOutermostAccessibleHost();
  if (fromParent) {
    cachedHost = fromParent;
    return cachedHost;
  }
  const win = currentWindow();
  cachedHost = {
    window: win,
    document: win.document,
    source: 'current-document',
  };
  return cachedHost;
}

export function getHostWindow(): Window {
  return resolveHost().window;
}

export function getHostDocument(): Document {
  return resolveHost().document;
}

export function getHostSource(): HostDocumentSource {
  return resolveHost().source;
}

export function resolveHostWindow(): Window {
  return getHostWindow();
}

export function resolveHostDocument(): Document {
  return getHostDocument();
}

export function resetHostDocumentCache(): void {
  cachedHost = null;
}

export const resetHostCacheForTests = resetHostDocumentCache;
