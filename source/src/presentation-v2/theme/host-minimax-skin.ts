/**
 * host-minimax-skin — Minimax 风格下面板外插件弹窗的外观。
 *
 * 面板外弹窗（插件提示条、手动填表确认框、正文替换对比 / 结果对话框与进行中遮罩）挂在酒馆页面上，
 * 不在面板根节点之内，读不到面板的 data-ub-style。它们本就带 .acu-host-surface 并读 --acu-* 令牌，
 * Minimax 风格下令牌已是 Minimax 配色；这里只把几何改成与面板一致（线框为主，浮层 12、卡片 8、控件 6）。
 */
import { ACU_HOST_SURFACE_CLASS_ACU } from '../../shared/constants';
import { getAcuHostDocument } from '../bootstrap/host-document';
import type { AcuV2ColorScheme } from './theme-types';

export const HOST_MINIMAX_SKIN_STYLE_ID = 'acu-v2-host-minimax-skin';

const S = `.${ACU_HOST_SURFACE_CLASS_ACU}`;
const DIALOG = `:is(${S}.acu-hd-dialog, ${S} .acu-hd-dialog)`;
const TOAST = `#toast-container > .acu-toast.toast${S}`;

export function buildHostMinimaxSkinCss(colorScheme: AcuV2ColorScheme): string {
  const scrim = colorScheme === 'dark' ? 'rgba(0, 0, 0, 0.60)' : 'rgba(8, 10, 16, 0.50)';
  return `/* UnbirthDB：Minimax 风格下的面板外弹窗 */
:is(${S}.acu-hd-layer, ${S}.acu-hd-scrim) {
  background: ${scrim};
}

${DIALOG},
${S} .acu-hd-busy {
  border-color: var(--acu-border-2);
  border-radius: 12px;
}

${DIALOG} .acu-hd-glyph {
  border-radius: 6px;
}

${DIALOG} .acu-hd-meta {
  border-radius: 4px;
}

${DIALOG} .acu-hd-item {
  border-color: var(--acu-border-2);
  border-radius: 8px;
  background: var(--acu-bg-0);
}

${DIALOG} .acu-hd-item__plan {
  border-radius: 6px;
}

${S} .acu-hd-actions .acu-hd-btn {
  border-radius: 6px;
}

${S} .acu-hd-actions .acu-hd-btn--soft {
  border-color: color-mix(in srgb, var(--acu-accent) 40%, transparent);
  background: transparent;
  color: var(--acu-accent);
}

${S} .acu-hd-actions .acu-hd-btn--soft:hover:not(:disabled) {
  background: color-mix(in srgb, var(--acu-accent) 12%, transparent);
}

${TOAST} {
  border-color: var(--acu-border-2) !important;
  border-radius: 12px !important;
  background: var(--acu-bg-1) !important;
  -webkit-backdrop-filter: none;
  backdrop-filter: none;
}

${TOAST} :is(.acu-toast-action, .qrf-abort-btn) {
  border-radius: 6px !important;
}
`;
}

/** colorScheme 为 null 表示不是 Minimax 风格：清空样式节点，弹窗回到各自的默认外观。 */
export function applyHostMinimaxSkin(colorScheme: AcuV2ColorScheme | null): void {
  const doc = getAcuHostDocument();
  let style = doc.getElementById(HOST_MINIMAX_SKIN_STYLE_ID) as HTMLStyleElement | null;
  if (!style) {
    if (colorScheme === null) return;
    style = doc.createElement('style');
    style.id = HOST_MINIMAX_SKIN_STYLE_ID;
    (doc.head || doc.body).appendChild(style);
  }
  const css = colorScheme === null ? '' : buildHostMinimaxSkinCss(colorScheme);
  if (style.textContent !== css) style.textContent = css;
}
