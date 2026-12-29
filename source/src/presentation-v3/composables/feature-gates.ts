/**
 * 功能页入口显隐与暂停标记同步：直接复用 page-registry 的单一计算入口，
 * 避免与 router-store 初始化口径漂移，读取失败时保留旧态不误判为关闭。
 */
import { evaluateFeatureGatesFromSettings_ACU } from '../../presentation-v2/router/page-registry';
import type { useRouterStore } from '../../presentation-v2/stores/router-store';

export function syncFeaturePageGates_UB(
  router: ReturnType<typeof useRouterStore>,
  contentReplaceEnabled: boolean,
  plotEnabled: boolean,
): void {
  const next = evaluateFeatureGatesFromSettings_ACU(router.featureGates, {
    contentReplaceEnabled,
    plotEnabled,
  });
  for (const [gate, enabled] of Object.entries(next)) {
    router.syncFeatureGate(gate, enabled);
  }
}
