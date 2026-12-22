/**
 * host-style-skin — 按界面风格给面板外的插件弹窗套外观。
 * 每套风格一个样式节点：当前风格写入，其余清空，节点不增不减。
 */
import type { AcuHostStyleSkin } from './effective-theme';
import { applyHostAstraSkin } from './host-astra-skin';
import { applyHostClaudeSkin } from './host-claude-skin';
import { applyHostMinimaxSkin } from './host-minimax-skin';

export function applyHostStyleSkin_ACU(skin: AcuHostStyleSkin | null): void {
  applyHostClaudeSkin(skin?.style === 'claude' ? skin.colorScheme : null);
  applyHostMinimaxSkin(skin?.style === 'minimax' ? skin.colorScheme : null);
  applyHostAstraSkin(skin?.style === 'astra' ? skin.colorScheme : null);
}
