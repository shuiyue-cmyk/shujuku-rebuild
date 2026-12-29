export type FrontendHostSource = 'window' | 'top' | 'parent';

let cachedDoc: Document | null = null;
let cachedWin: Window | null = null;
let cachedSource: FrontendHostSource = 'window';

function resolveHost(): { win: Window; doc: Document; source: FrontendHostSource } {
  if (cachedDoc && cachedWin) {
    return { win: cachedWin, doc: cachedDoc, source: cachedSource };
  }
  if (typeof window === 'undefined') {
    throw new Error('[UnbirthDB Frontend] 宿主 window 不可用');
  }
  const candidates: Array<{ source: FrontendHostSource; win: Window | null }> = [
    { source: 'window', win: window },
    { source: 'parent', win: window.parent && window.parent !== window ? window.parent : null },
    { source: 'top', win: window.top && window.top !== window ? window.top : null },
  ];
  // 优先挂在当前窗口；若处于 iframe 且父窗口可访问则挂在主文档。
  let chosenWin: Window = window;
  let chosenSource: FrontendHostSource = 'window';
  for (const item of candidates) {
    if (!item.win) continue;
    try {
      if (item.win.document?.body) {
        chosenWin = item.win;
        chosenSource = item.source;
        if (item.source !== 'window') break;
      }
    } catch {
      // 跨域 iframe 忽略
    }
  }
  cachedWin = chosenWin;
  cachedDoc = chosenWin.document;
  cachedSource = chosenSource;
  return { win: cachedWin, doc: cachedDoc, source: cachedSource };
}

export function getFrontendHostDocument(): Document {
  return resolveHost().doc;
}

export function getFrontendHostWindow(): Window {
  return resolveHost().win;
}

export function getFrontendHostSource(): FrontendHostSource {
  return resolveHost().source;
}

export function isCompactViewport(win: Window = getFrontendHostWindow()): boolean {
  const width = win.visualViewport?.width || win.innerWidth || 0;
  return width > 0 && width <= 760;
}

export function resetFrontendHostCacheForTests(): void {
  cachedDoc = null;
  cachedWin = null;
  cachedSource = 'window';
}
