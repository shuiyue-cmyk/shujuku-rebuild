import { createRenderer, type App as VueApp, type Component } from 'vue';
import { attachFrontendStyleHost } from '../build/sfc-style-runtime';

let cachedRenderer: ReturnType<typeof createRenderer<Node, Element>> | null = null;
let cachedDoc: Document | null = null;

function setProp(el: Element, key: string, prevValue: unknown, nextValue: unknown): void {
  if (key === 'class') {
    el.setAttribute('class', typeof nextValue === 'string' ? nextValue : '');
  } else if (key === 'style') {
    const htmlEl = el as HTMLElement;
    if (typeof nextValue === 'string') {
      htmlEl.style.cssText = nextValue;
    } else if (nextValue && typeof nextValue === 'object') {
      if (prevValue && typeof prevValue === 'object') {
        for (const k of Object.keys(prevValue as Record<string, unknown>)) {
          if (!(k in (nextValue as Record<string, unknown>))) {
            htmlEl.style.removeProperty(k.startsWith('--') ? k : k.replace(/[A-Z]/g, m => `-${m.toLowerCase()}`));
          }
        }
      }
      for (const [k, v] of Object.entries(nextValue as Record<string, unknown>)) {
        const cssKey = k.startsWith('--') ? k : k.replace(/[A-Z]/g, m => `-${m.toLowerCase()}`);
        if (v == null || v === false) htmlEl.style.removeProperty(cssKey);
        else htmlEl.style.setProperty(cssKey, String(v));
      }
    } else {
      htmlEl.removeAttribute('style');
    }
  } else if (key.startsWith('on') && key.length > 2) {
    const eventName = key[2].toLowerCase() + key.slice(3);
    if (typeof prevValue === 'function') {
      el.removeEventListener(eventName, prevValue as EventListener);
    }
    if (typeof nextValue === 'function') {
      el.addEventListener(eventName, nextValue as EventListener);
    }
  } else if (key === 'value' || key === 'checked' || key === 'disabled' || key === 'selected' || key === 'indeterminate') {
    (el as any)[key] = nextValue;
    if (key === 'disabled') {
      if (nextValue) el.setAttribute('disabled', '');
      else el.removeAttribute('disabled');
    }
  } else if (nextValue === null || nextValue === undefined || nextValue === false) {
    el.removeAttribute(key);
  } else if (nextValue === true) {
    el.setAttribute(key, '');
  } else {
    el.setAttribute(key, String(nextValue));
  }
}

export function createFrontendHostApp(rootComponent: Component, rootProps: Record<string, unknown> | null, doc: Document): VueApp {
  attachFrontendStyleHost(doc);
  if (!cachedRenderer || cachedDoc !== doc) {
    cachedDoc = doc;
    cachedRenderer = createRenderer<Node, Element>({
      patchProp: (el, key, prev, next) => setProp(el, key, prev, next),
      insert: (child, parent, anchor) => parent.insertBefore(child, anchor ?? null),
      remove: (child) => { child.parentNode?.removeChild(child); },
      createElement: (tag, namespace) =>
        namespace === 'svg'
          ? doc.createElementNS('http://www.w3.org/2000/svg', tag)
          : doc.createElement(tag),
      createText: (text) => doc.createTextNode(text),
      createComment: (text) => doc.createComment(text),
      setText: (node, text) => { node.nodeValue = text; },
      setElementText: (el, text) => { el.textContent = text; },
      parentNode: (node) => node.parentNode as Element | null,
      nextSibling: (node) => node.nextSibling,
      querySelector: (selector) => doc.querySelector(selector),
    });
  }
  return cachedRenderer.createApp(rootComponent, rootProps);
}

export function resetFrontendHostRendererForTests(): void {
  cachedRenderer = null;
  cachedDoc = null;
}
