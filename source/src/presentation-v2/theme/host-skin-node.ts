import { getAcuHostDocument } from '../bootstrap/host-document';

/** 复用已有节点以保持样式顺序。未启用过的风格无需创建空节点。 */
export function setHostSkinCss(id: string, css: string): void {
  const doc = getAcuHostDocument();
  let style = doc.getElementById(id);
  if (!style) {
    if (!css) return;
    style = doc.createElement('style');
    style.id = id;
    (doc.head || doc.body).appendChild(style);
  }
  if (style.textContent !== css) style.textContent = css;
}
