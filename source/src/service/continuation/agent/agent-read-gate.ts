
import { AGENT_HISTORY_TOKEN_BUDGET_DEFAULT_ACU } from './agent-model';
import { countAgentTokens_ACU, type TokenCounter_ACU } from './agent-token-budget';

export interface AgentGateItem_ACU {
  label: string;
  text: string;
}

export interface AgentReadGateState_ACU {
  grantedTokens: number;
}

export function createAgentReadGateState_ACU(): AgentReadGateState_ACU {
  return { grantedTokens: 0 };
}

export interface AgentReadGateConfig_ACU {
  historyTokenBudget: number;
  readTokenBudget: number | string;
  fallbackTokens: number;
}

export interface AgentReadBudgetResolution_ACU {
  effectiveMaxReadTokens: number;
  effectiveFallbackTokens: number;
  basis: 'fixed' | 'history-budget-percent';
}

export function resolveAgentReadBudget_ACU(config: AgentReadGateConfig_ACU): AgentReadBudgetResolution_ACU {
  const percentBase = config.historyTokenBudget > 0 ? config.historyTokenBudget : AGENT_HISTORY_TOKEN_BUDGET_DEFAULT_ACU;
  let effectiveMaxReadTokens = 0;
  let basis: AgentReadBudgetResolution_ACU['basis'] = 'history-budget-percent';
  const raw = config.readTokenBudget;
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 1) {
    effectiveMaxReadTokens = Math.floor(raw);
    basis = 'fixed';
  } else if (typeof raw === 'string' && /^(?:\d+(?:\.\d+)?|\.\d+)%$/.test(raw.trim())) {
    const percent = Number(raw.trim().slice(0, -1));
    if (Number.isFinite(percent) && percent >= 1 && percent <= 100) {
      effectiveMaxReadTokens = Math.floor(percentBase * (percent / 100));
    }
  }
  if (!Number.isFinite(effectiveMaxReadTokens) || effectiveMaxReadTokens < 1) {
    effectiveMaxReadTokens = Math.floor(percentBase * 0.2);
    basis = 'history-budget-percent';
  }
  const configuredFallback = Number.isFinite(config.fallbackTokens) && config.fallbackTokens >= 1 ? Math.floor(config.fallbackTokens) : 6000;
  return { effectiveMaxReadTokens, effectiveFallbackTokens: Math.min(configuredFallback, effectiveMaxReadTokens), basis };
}

export type AgentReadGateRejectReason_ACU = 'read-batch-too-large' | 'near-compaction-overflow';

export interface AgentReadGateDecision_ACU {
  allowed: boolean;
  reason?: AgentReadGateRejectReason_ACU;
  batchTokens: number;
  itemTokens: number[];
  report: string;
}

function buildRejectionReport_ACU(
  reason: AgentReadGateRejectReason_ACU,
  items: readonly AgentGateItem_ACU[],
  itemTokens: readonly number[],
  batchTokens: number,
  state: AgentReadGateState_ACU,
  budget: AgentReadBudgetResolution_ACU,
  historyTokenBudget: number,
  contextTokens: number,
): string {
  const itemLines = items.map((item, index) => `- ${item.label}：实测 ${itemTokens[index]} tokens`);
  const lines: string[] = ['【读取被门禁打回：内容未注入，不要原样重试】'];
  if (reason === 'read-batch-too-large') {
    lines.push(`原因：本次 read/search 工具批次需要 ${batchTokens} tokens，超过单批次上限 ${budget.effectiveMaxReadTokens} tokens。该上限不跨批次累计；缩小本批内容后可在下一轮继续读取。`);
  } else {
    const headroom = Math.max(0, historyTokenBudget - contextTokens);
    lines.push(`原因：上下文临近总结阈值。当前上下文实测 ${contextTokens} tokens，总结阈值 ${historyTokenBudget} tokens（阈值前余量 ${headroom} tokens）；本批次 ${batchTokens} tokens 会把完整上下文推过阈值。精读兜底额度 ${budget.effectiveFallbackTokens} tokens 也不是越过阈值的豁免，请持续缩小读取范围，直到单批次不超过该额度且总量仍留有余量。`);
  }
  lines.push('本批次各目标的实测大小：', ...itemLines);
  const nextLimit = reason === 'near-compaction-overflow' ? budget.effectiveFallbackTokens : budget.effectiveMaxReadTokens;
  lines.push(`修正协议：先用 search 定位相关剧情，再用更小的目标重试——正文改用更窄的 $STORY_RANGE 区间，表格改按 $TABLE:表名:起始行-结束行 分段读，模块改按 ID 精读（如 $HOOKS_LEDGER:H001），让下一次请求落在 ${nextLimit} tokens 内。`);
  return lines.join('\n');
}

export async function gateAgentReadBatch_ACU(
  items: readonly AgentGateItem_ACU[],
  state: AgentReadGateState_ACU,
  config: AgentReadGateConfig_ACU,
  contextTokens: number,
  count: TokenCounter_ACU = countAgentTokens_ACU,
): Promise<AgentReadGateDecision_ACU> {
  const itemTokens = await Promise.all(items.map(item => count(item.text)));
  const batchTokens = itemTokens.reduce((sum, tokens) => sum + tokens, 0);
  if (!items.length) return { allowed: true, batchTokens: 0, itemTokens: [], report: '' };

  const budget = resolveAgentReadBudget_ACU(config);
  const decide = (reason: AgentReadGateRejectReason_ACU): AgentReadGateDecision_ACU => ({
    allowed: false,
    reason,
    batchTokens,
    itemTokens,
    report: buildRejectionReport_ACU(reason, items, itemTokens, batchTokens, state, budget, config.historyTokenBudget, contextTokens),
  });

  if (batchTokens > budget.effectiveMaxReadTokens) return decide('read-batch-too-large');
  if (config.historyTokenBudget > 0 && contextTokens > 0 && contextTokens + batchTokens > config.historyTokenBudget) {
    return decide('near-compaction-overflow');
  }
  void state;
  return { allowed: true, batchTokens, itemTokens, report: '' };
}
