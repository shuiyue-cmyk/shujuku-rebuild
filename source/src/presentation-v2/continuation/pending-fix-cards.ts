/**
 * pending-fix-cards.ts — Pure view-model builder for continuation pending-fix cards.
 *
 * Zero legacy imports.
 */
import {
  CONTINUATION_MATERIAL_MODULE_LABELS_ACU,
  type ContinuationMaterialModule_ACU,
} from './material-module-labels';

export interface AgentPendingFixViolationView {
  readonly message: string;
  readonly [key: string]: unknown;
}

export interface AgentPendingFixItem {
  readonly module: ContinuationMaterialModule_ACU;
  readonly attempts: number;
  readonly violations: readonly AgentPendingFixViolationView[];
  readonly lastError: string;
  readonly agentName?: string;
  readonly firstFailedAtIndex: number;
}

export interface ContinuationPendingFixCard_ACU {
  module: ContinuationMaterialModule_ACU;
  title: string;
  attempts: number;
  detail: string;
  meta: string;
}

/** 空数组不产生卡片，资料面板据此整段隐藏。 */
export function buildContinuationPendingFixCards_ACU(
  fixes: readonly AgentPendingFixItem[] | null | undefined,
): ContinuationPendingFixCard_ACU[] {
  return (fixes ?? []).map(item => ({
    module: item.module,
    title: CONTINUATION_MATERIAL_MODULE_LABELS_ACU[item.module] ?? item.module,
    attempts: item.attempts,
    detail: item.violations.map(violation => violation.message).filter(Boolean).join('；') || item.lastError,
    meta: `${item.agentName || '未记录角色'} · 第 ${item.attempts} 次 · 自楼层 ${item.firstFailedAtIndex} · ${item.lastError}`,
  }));
}
