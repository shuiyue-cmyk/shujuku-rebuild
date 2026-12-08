const INJECTED_STYLE_DATA_KEY = 'data-acu-v2-sfc';

let styleNode: HTMLStyleElement | null = null;
const styles = new Map<string, string>();

// Vue 虚拟样式模块可能早于面板加载；此时只登记，等宿主挂载再一次写入。
export function injectSfcStyle(css: string, key: string): void {
  if (styles.has(key)) return;
  styles.set(key, css);
  if (styleNode) styleNode.append('\n', css);
}

export function setSfcStyleHost({ document: doc }: { document: Document }): void {
  if (styleNode?.ownerDocument === doc && styleNode.isConnected) return;
  styleNode?.remove();
  styleNode = doc.createElement('style');
  styleNode.setAttribute(INJECTED_STYLE_DATA_KEY, '');
  styleNode.textContent = [...styles.values()].join('\n');
  doc.head.appendChild(styleNode);
}

export function __resetSfcStyleRuntimeForTests(): void {
  styleNode?.remove();
  styleNode = null;
  styles.clear();
}
