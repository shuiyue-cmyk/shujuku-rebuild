/**
 * Vue 3 custom renderer bound to the host document. Vue's default DOM renderer
 * uses the ambient `document` (the iframe when embedded), so mounting the shell
 * requires a renderer whose node operations target the host document.
 */
import {
  createRenderer,
  nodeOps,
  patchProp,
  type App as VueApp,
  type Component,
  type Renderer,
  type RendererOptions,
} from 'vue';
import { setSfcStyleHost } from '../build/sfc-style-runtime';

const SVG_NS = 'http://www.w3.org/2000/svg';
const MATHML_NS = 'http://www.w3.org/1998/Math/MathML';

type HostContainer = Element | ShadowRoot;

interface CachedRenderer {
  document: Document;
  renderer: Renderer<HostContainer>;
}

let cachedRenderer: CachedRenderer | null = null;
const trustedHtmlPolicies = new WeakMap<Document, { createHTML(value: string): string }>();

function toTrustedHtml(doc: Document, content: string): string {
  const trustedTypesApi = (doc.defaultView as unknown as { trustedTypes?: unknown })?.trustedTypes as
    | { createPolicy?: (name: string, rules: { createHTML(value: string): string }) => { createHTML(value: string): string } }
    | undefined;
  if (!trustedTypesApi || typeof trustedTypesApi.createPolicy !== 'function') return content;
  const existing = trustedHtmlPolicies.get(doc);
  if (existing) return existing.createHTML(content);
  try {
    const policy = trustedTypesApi.createPolicy('acu-v2-vue', {
      createHTML: (value: string) => value,
    });
    trustedHtmlPolicies.set(doc, policy);
    return policy.createHTML(content);
  } catch {
    return content;
  }
}

function createHostNodeOps(doc: Document): typeof nodeOps {
  return {
    ...nodeOps,
    createElement: (tag: string, namespace?: string | null, is?: string, props?: Record<string, unknown> | null) => {
      const el = namespace === 'svg'
        ? doc.createElementNS(SVG_NS, tag)
        : namespace === 'mathml'
          ? doc.createElementNS(MATHML_NS, tag)
          : is
            ? doc.createElement(tag, { is })
            : doc.createElement(tag);

      if (tag === 'select' && props && props.multiple != null) {
        el.setAttribute('multiple', String(props.multiple));
      }
      return el;
    },
    createText: (text: string) => doc.createTextNode(text),
    createComment: (text: string) => doc.createComment(text),
    querySelector: (selector: string) => doc.querySelector(selector),
    insertStaticContent: (
      content: string,
      parent: Node,
      anchor: Node | null,
      namespace?: string | null,
      start?: Node,
      end?: Node,
    ) => {
      const before = anchor ? anchor.previousSibling : parent.lastChild;
      if (start && (start === end || start.nextSibling)) {
        let node: Node | null = start;
        while (node) {
          parent.insertBefore(node.cloneNode(true), anchor);
          if (node === end) break;
          node = node.nextSibling;
        }
      } else {
        const templateContainer = doc.createElement('template');
        templateContainer.innerHTML = toTrustedHtml(
          doc,
          namespace === 'svg'
            ? `<svg>${content}</svg>`
            : namespace === 'mathml'
              ? `<math>${content}</math>`
              : content,
        );

        const template = templateContainer.content;
        if (namespace === 'svg' || namespace === 'mathml') {
          const wrapper = template.firstChild;
          if (wrapper) {
            while (wrapper.firstChild) template.appendChild(wrapper.firstChild);
            template.removeChild(wrapper);
          }
        }
        parent.insertBefore(template, anchor);
      }

      return [
        before ? before.nextSibling : parent.firstChild,
        anchor ? anchor.previousSibling : parent.lastChild,
      ] as unknown as [Node, Node];
    },
  } as typeof nodeOps;
}

/** Returns the cached renderer for `doc`; binds the SFC style host on first use. */
export function createHostVueRenderer(doc: Document): Renderer<HostContainer> {
  setSfcStyleHost({ document: doc });
  if (cachedRenderer?.document === doc) return cachedRenderer.renderer;

  const options: RendererOptions<Node, HostContainer> = {
    patchProp: patchProp as unknown as RendererOptions<Node, HostContainer>['patchProp'],
    ...createHostNodeOps(doc),
  } as RendererOptions<Node, HostContainer>;
  const renderer = createRenderer<Node, HostContainer>(options);
  cachedRenderer = { document: doc, renderer };
  return renderer;
}

export function createHostDocumentApp(
  rootComponent: Component,
  rootProps: Record<string, unknown>,
  doc: Document,
): VueApp {
  return createHostVueRenderer(doc).createApp(rootComponent, rootProps);
}

export function resetHostRendererForTests(): void {
  cachedRenderer = null;
}

export const resetHostRendererCacheForTests = resetHostRendererForTests;
