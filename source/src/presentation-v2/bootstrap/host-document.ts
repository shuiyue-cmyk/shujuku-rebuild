import { logWarn_ACU } from '../../shared/utils';

const PARENT_PROBE_MARKER = '[ACU-V2] host-document parent probe';

export type HostDocumentSource = 'parent-document' | 'current-document';

export interface ResolvedHost {
  window: Window;
  document: Document;
  source: HostDocumentSource;
}

let cachedHost: ResolvedHost | null = null;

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
    } catch (err) {
      logWarn_ACU(`${PARENT_PROBE_MARKER}: parent inaccessible (likely cross-origin), falling back. ${(err as Error)?.message ?? err}`);
      break;
    }
  }

  if (!outermost || outermost.window === window) return null;
  return { window: outermost.window, document: outermost.document, source: 'parent-document' };
}

export function resolveAcuHost(): ResolvedHost {
  if (cachedHost) return cachedHost;
  const fromParent = probeOutermostAccessibleHost();
  if (fromParent) {
    cachedHost = fromParent;
    return cachedHost;
  }
  cachedHost = {
    window,
    document: window.document,
    source: 'current-document',
  };
  return cachedHost;
}

export function getAcuHostWindow(): Window {
  return resolveAcuHost().window;
}

export function getAcuHostDocument(): Document {
  return resolveAcuHost().document;
}

export function getAcuHostSource(): HostDocumentSource {
  return resolveAcuHost().source;
}

export function __resetHostDocumentCacheForTests(): void {
  cachedHost = null;
}
