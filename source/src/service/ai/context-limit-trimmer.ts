/**
 * service/ai/context-limit-trimmer.ts — API 预设级上下文上限裁剪引擎
 *
 * 当设置了预设级 `contextLimitTokens` 且待发送消息超出上限时，按 5 级优先级
 * 依次随机抽取最小削减条数的世界书条目丢弃，尽量压回上限以内；
 * 全丢完仍超限时照常发送，并统一弹出提醒与记录告警日志。
 */

import { countTextTokens_ACU } from './token-counter';
import { withExtraPrompts_ACU, type ExtraPromptsConfig_ACU } from './scope-guard-prompt';
import { normalizeContextLimitTokens_ACU } from '../../shared/token-estimate';
import { isDatabaseGeneratedLorebookEntry_ACU } from '../worldbook/worldbook-placeholder-classification';
import { normalizeLorebookNameForMatch_ACU } from '../../data/gateways/worldbook-gateway';
import { getCharLorebooks_ACU, getCurrentCharacterWorldbookBinding_ACU } from '../../data/gateways/character-gateway';
import { showUiSurfaceToast_ACU } from '../../shared/ui-surface-registry';
import { logWarn_ACU } from '../../shared/utils';

export type ContextTrimTier_ACU =
  | 'agent_skill'
  | 'additional_green'
  | 'primary_green'
  | 'additional_blue'
  | 'primary_blue';

export const CONTEXT_TRIM_TIER_ORDER_ACU: readonly ContextTrimTier_ACU[] = [
  'agent_skill',
  'additional_green',
  'primary_green',
  'additional_blue',
  'primary_blue',
];

const CONTEXT_TRIM_TIER_LABELS_ACU: Readonly<Record<ContextTrimTier_ACU, string>> = {
  agent_skill: 'Agent Skill',
  additional_green: '附加绿灯',
  primary_green: '主书绿灯',
  additional_blue: '附加蓝灯',
  primary_blue: '主书蓝灯',
};

export interface CollectedWorldbookEntriesMeta_ACU {
  entries: any[];
  primaryBookName?: string | null;
  agentGreenlightKeys: string[];
}

export interface WorldbookTrimCandidateSource_ACU {
  entries: any[];
  occurrences: number;
  primaryBookName?: string | null;
  agentGreenlightKeys?: Iterable<string>;
}

export interface TierTrimItem_ACU {
  id: string;
  tokens: number;
}

export interface ContextLimitTrimResult_ACU<TMsg> {
  messages: TMsg[];
  triggered: boolean;
  beforeTokens: number;
  afterTokens: number;
  limitTokens?: number;
  droppedKeys: string[];
  droppedCount: number;
  droppedByTier: Partial<Record<ContextTrimTier_ACU, number>>;
  stillOverLimit: boolean;
}

export interface TrimWorldbookContextOptions_ACU<TMsg extends { role: string; content: string }> {
  limitTokens?: unknown;
  initialMessages: TMsg[];
  sources: WorldbookTrimCandidateSource_ACU[];
  renderMessages: (droppedKeys: ReadonlySet<string>) => TMsg[] | Promise<TMsg[]>;
  sourceLabel: string;
  presetName?: string;
  extraPrompts?: ExtraPromptsConfig_ACU;
  sessionNamespace?: string;
  countTokens?: (text: string) => Promise<number>;
  resolvePrimaryBookName?: () => Promise<string | null>;
  rng?: () => number;
  notify?: (text: string) => void;
}

const MAX_TRIM_PASSES_ACU = 5;

export function getWorldbookEntryTrimKey_ACU(entry: any): string {
  const bookName = String(entry?.bookName || entry?.book || '').trim();
  const uid = String(entry?.uid ?? '').trim();
  return `${bookName}\u0000${uid}`;
}

export function formatWorldbookEntriesText_ACU(entries: readonly any[]): string {
  return (Array.isArray(entries) ? entries : [])
    .map(entry => String(entry?.content || '').trim())
    .filter(chunk => chunk.length > 0)
    .join('\n\n')
    .trim();
}

export function filterCollectedWorldbookEntries_ACU(
  entries: readonly any[] | undefined | null,
  droppedKeys: ReadonlySet<string>,
): any[] {
  if (!Array.isArray(entries) || entries.length === 0) return [];
  if (droppedKeys.size === 0) return [...entries];
  return entries.filter(entry => !droppedKeys.has(getWorldbookEntryTrimKey_ACU(entry)));
}

export function resolvePresetApiConfigFromSettings_ACU(settings: any, presetName: string): any {
  const normalized = String(presetName || '').trim();
  const presets = Array.isArray(settings?.apiPresets) ? settings.apiPresets : [];
  const matched = normalized
    ? presets.find((item: any) => String(item?.name || '').trim() === normalized)
    : null;
  return matched?.apiConfig ?? settings?.apiConfig;
}

export function classifyWorldbookEntryForTrim_ACU(
  entry: any,
  primaryBookName: string | null | undefined,
  agentGreenlightKeySet: ReadonlySet<string>,
): ContextTrimTier_ACU | null {
  if (!entry || isDatabaseGeneratedLorebookEntry_ACU(entry)) return null;
  const key = getWorldbookEntryTrimKey_ACU(entry);
  if (agentGreenlightKeySet.has(key)) return 'agent_skill';

  const primaryNorm = normalizeLorebookNameForMatch_ACU(primaryBookName || '');
  const entryBookNorm = normalizeLorebookNameForMatch_ACU(entry?.bookName || entry?.book || '');
  const isPrimary = !!primaryNorm && entryBookNorm === primaryNorm;
  const isConstant = String(entry?.type || '').trim().toLowerCase() === 'constant';

  if (isPrimary) return isConstant ? 'primary_blue' : 'primary_green';
  return isConstant ? 'additional_blue' : 'additional_green';
}

function pickRandomIndex_ACU(length: number, rng: () => number): number {
  if (length <= 1) return 0;
  const raw = Number(rng());
  const clamped = Number.isFinite(raw) ? Math.min(0.999999999999, Math.max(0, raw)) : 0;
  return Math.floor(clamped * length);
}

/**
 * 在同档候选中按「最少条数优先 + 达标组合内随机」抽取要丢弃的条目 id。
 * 若整档总和仍不足 `neededTokens`，则返回该档全部正 token 候选。
 */
export function selectMinimalRandomDropsForTier_ACU(
  items: readonly TierTrimItem_ACU[],
  neededTokens: number,
  rng: () => number = Math.random,
): string[] {
  if (!Array.isArray(items) || items.length === 0 || !Number.isFinite(neededTokens) || neededTokens <= 0) {
    return [];
  }
  const positive = items.filter(item => item && item.id && Number.isFinite(item.tokens) && item.tokens > 0);
  if (positive.length === 0) return [];

  const totalTokens = positive.reduce((sum, item) => sum + item.tokens, 0);
  if (totalTokens <= neededTokens) {
    return positive.map(item => item.id);
  }

  const desc = [...positive].sort((a, b) => b.tokens - a.tokens);
  let kMin = 0;
  let acc = 0;
  for (const item of desc) {
    acc += item.tokens;
    kMin += 1;
    if (acc >= neededTokens) break;
  }

  if (kMin <= 1) {
    const singles = desc.filter(item => item.tokens >= neededTokens);
    return [singles[pickRandomIndex_ACU(singles.length, rng)].id];
  }

  if (kMin === 2) {
    const asc = [...positive].sort((a, b) => a.tokens - b.tokens);
    const n = asc.length;
    const minPartner = new Array<number>(n).fill(n);
    let right = n - 1;
    let totalPairs = 0;
    for (let i = 0; i < n - 1; i += 1) {
      while (right > i + 1 && asc[i].tokens + asc[right - 1].tokens >= neededTokens) {
        right -= 1;
      }
      const startJ = Math.max(i + 1, right);
      if (startJ < n && asc[i].tokens + asc[startJ].tokens >= neededTokens) {
        minPartner[i] = startJ;
        totalPairs += n - startJ;
      }
    }
    if (totalPairs > 0) {
      let targetRank = pickRandomIndex_ACU(totalPairs, rng);
      for (let i = 0; i < n - 1; i += 1) {
        const count = minPartner[i] < n ? n - minPartner[i] : 0;
        if (targetRank < count) {
          const j = minPartner[i] + targetRank;
          return [asc[i].id, asc[j].id];
        }
        targetRank -= count;
      }
    }
    return [desc[0].id, desc[1].id];
  }

  const pool = [...desc];
  const picked: string[] = [];
  let remainingNeeded = neededTokens;
  for (let slotsLeft = kMin; slotsLeft > 0; slotsLeft -= 1) {
    const extraNeeded = slotsLeft - 1;
    const feasibleIndices: number[] = [];
    for (let idx = 0; idx < pool.length; idx += 1) {
      let maxOthers = 0;
      let taken = 0;
      for (let k = 0; k < pool.length && taken < extraNeeded; k += 1) {
        if (k === idx) continue;
        maxOthers += pool[k].tokens;
        taken += 1;
      }
      if (taken === extraNeeded && pool[idx].tokens + maxOthers >= remainingNeeded) {
        feasibleIndices.push(idx);
      }
    }
    const chosenPos = feasibleIndices.length > 0
      ? feasibleIndices[pickRandomIndex_ACU(feasibleIndices.length, rng)]
      : 0;
    const [chosen] = pool.splice(chosenPos, 1);
    picked.push(chosen.id);
    remainingNeeded = Math.max(0, remainingNeeded - chosen.tokens);
  }
  return picked;
}

async function resolveDefaultPrimaryBookName_ACU(): Promise<string | null> {
  try {
    if (typeof getCurrentCharacterWorldbookBinding_ACU === 'function') {
      const binding = await getCurrentCharacterWorldbookBinding_ACU();
      if (binding?.primary) return binding.primary;
    }
  } catch {
    // 裸环境或旧接口退回 getCharLorebooks
  }
  try {
    if (typeof getCharLorebooks_ACU === 'function') {
      const charLorebooks = await getCharLorebooks_ACU({ type: 'primary' });
      const primary = String(charLorebooks?.primary || '').trim();
      return primary || null;
    }
    return null;
  } catch {
    return null;
  }
}

function createMemoizedTokenCounter_ACU(
  baseCounter: (text: string) => Promise<number> = countTextTokens_ACU,
): (text: string) => Promise<number> {
  const cache = new Map<string, number>();
  return async (text: string) => {
    const key = String(text ?? '');
    if (!key) return 0;
    const cached = cache.get(key);
    if (cached !== undefined) return cached;
    const count = await baseCounter(key);
    cache.set(key, count);
    return count;
  };
}

async function measureOutboundMessagesTokens_ACU<TMsg extends { role: string; content: string }>(
  messages: readonly TMsg[],
  countTokens: (text: string) => Promise<number>,
  extraPrompts?: ExtraPromptsConfig_ACU,
  sessionNamespace?: string,
): Promise<number> {
  const outbound = withExtraPrompts_ACU([...messages], extraPrompts, sessionNamespace);
  const counts = await Promise.all(outbound.map(msg => countTokens(String(msg?.content ?? ''))));
  return counts.reduce((sum, n) => sum + n, 0);
}

function buildContextLimitNotice_ACU(params: {
  sourceLabel: string;
  beforeTokens: number;
  afterTokens: number;
  limitTokens: number;
  droppedCount: number;
  droppedByTier: Partial<Record<ContextTrimTier_ACU, number>>;
  stillOverLimit: boolean;
}): string {
  const { sourceLabel, beforeTokens, afterTokens, limitTokens, droppedCount, droppedByTier, stillOverLimit } = params;
  const prefix = `【${sourceLabel}】上下文触发上限（${beforeTokens}/${limitTokens} token）`;
  if (droppedCount === 0) {
    return `${prefix}，当前无可削减的世界书条目，已照常发送。`;
  }
  const tierSummary = CONTEXT_TRIM_TIER_ORDER_ACU
    .filter(tier => (droppedByTier[tier] || 0) > 0)
    .map(tier => `${CONTEXT_TRIM_TIER_LABELS_ACU[tier]} ${droppedByTier[tier]} 条`)
    .join('、');
  if (stillOverLimit) {
    return `${prefix}，已削减全部可裁剪的 ${droppedCount} 条世界书（${tierSummary}），当前约 ${afterTokens} token（仍超上限，已照常发送）。`;
  }
  return `${prefix}，已随机削减 ${droppedCount} 条世界书（${tierSummary}），当前约 ${afterTokens} token。`;
}

export async function trimWorldbookContextIfNeeded_ACU<TMsg extends { role: string; content: string }>(
  options: TrimWorldbookContextOptions_ACU<TMsg>,
): Promise<ContextLimitTrimResult_ACU<TMsg>> {
  const limitTokens = normalizeContextLimitTokens_ACU(options.limitTokens);
  if (limitTokens === undefined) {
    return {
      messages: options.initialMessages,
      triggered: false,
      beforeTokens: 0,
      afterTokens: 0,
      droppedKeys: [],
      droppedCount: 0,
      droppedByTier: {},
      stillOverLimit: false,
    };
  }

  const countTokens = createMemoizedTokenCounter_ACU(options.countTokens);
  const beforeTokens = await measureOutboundMessagesTokens_ACU(
    options.initialMessages,
    countTokens,
    options.extraPrompts,
    options.sessionNamespace,
  );

  if (beforeTokens <= limitTokens) {
    return {
      messages: options.initialMessages,
      triggered: false,
      beforeTokens,
      afterTokens: beforeTokens,
      limitTokens,
      droppedKeys: [],
      droppedCount: 0,
      droppedByTier: {},
      stillOverLimit: false,
    };
  }

  // 仅在确实超限时解析主世界书与收集可裁剪条目
  let primaryBookName: string | null | undefined;
  const candidateMap = new Map<string, { entry: any; occurrences: number; isAgentSkill: boolean }>();

  for (const source of options.sources) {
    if (!source || source.occurrences <= 0 || !Array.isArray(source.entries) || source.entries.length === 0) continue;
    if (primaryBookName === undefined && source.primaryBookName) {
      primaryBookName = source.primaryBookName;
    }
    const greenlights = new Set(source.agentGreenlightKeys ? [...source.agentGreenlightKeys] : []);
    for (const entry of source.entries) {
      if (isDatabaseGeneratedLorebookEntry_ACU(entry)) continue;
      const key = getWorldbookEntryTrimKey_ACU(entry);
      if (!key || key.startsWith('\u0000') || key.endsWith('\u0000')) continue;
      const existing = candidateMap.get(key);
      if (existing) {
        existing.occurrences += source.occurrences;
        if (greenlights.has(key)) existing.isAgentSkill = true;
      } else {
        candidateMap.set(key, {
          entry,
          occurrences: source.occurrences,
          isAgentSkill: greenlights.has(key),
        });
      }
    }
  }

  if (primaryBookName === undefined && candidateMap.size > 0) {
    primaryBookName = options.resolvePrimaryBookName
      ? await options.resolvePrimaryBookName()
      : await resolveDefaultPrimaryBookName_ACU();
  }

  const entriesByTier = new Map<ContextTrimTier_ACU, Array<{ key: string; entry: any; occurrences: number; measuredTokens?: number }>>();
  for (const tier of CONTEXT_TRIM_TIER_ORDER_ACU) entriesByTier.set(tier, []);

  for (const [key, record] of candidateMap.entries()) {
    const tier = classifyWorldbookEntryForTrim_ACU(
      record.entry,
      primaryBookName,
      record.isAgentSkill ? new Set([key]) : new Set<string>(),
    );
    if (!tier) continue;
    entriesByTier.get(tier)!.push({ key, entry: record.entry, occurrences: record.occurrences });
  }

  const droppedKeys = new Set<string>();
  const droppedByTier: Partial<Record<ContextTrimTier_ACU, number>> = {};
  let currentMessages = options.initialMessages;
  let currentTokens = beforeTokens;
  const rng = options.rng ?? Math.random;

  for (let pass = 0; pass < MAX_TRIM_PASSES_ACU && currentTokens > limitTokens; pass += 1) {
    let remainingExcess = currentTokens - limitTokens;
    let addedInPass = false;

    for (const tier of CONTEXT_TRIM_TIER_ORDER_ACU) {
      if (remainingExcess <= 0) break;
      const tierPool = entriesByTier.get(tier)!.filter(item => !droppedKeys.has(item.key));
      if (tierPool.length === 0) continue;

      const tierItems: TierTrimItem_ACU[] = [];
      const tokenByKey = new Map<string, number>();
      await Promise.all(tierPool.map(async item => {
        if (item.measuredTokens === undefined) {
          const singleTokens = await countTokens(String(item.entry?.content || '').trim());
          item.measuredTokens = singleTokens * item.occurrences;
        }
        tierItems.push({ id: item.key, tokens: item.measuredTokens });
        tokenByKey.set(item.key, item.measuredTokens);
      }));

      const picked = selectMinimalRandomDropsForTier_ACU(tierItems, remainingExcess, rng);
      if (picked.length === 0) continue;

      for (const key of picked) {
        if (droppedKeys.has(key)) continue;
        droppedKeys.add(key);
        droppedByTier[tier] = (droppedByTier[tier] || 0) + 1;
        remainingExcess -= tokenByKey.get(key) || 0;
        addedInPass = true;
      }
    }

    if (!addedInPass) break;
    currentMessages = await options.renderMessages(droppedKeys);
    currentTokens = await measureOutboundMessagesTokens_ACU(
      currentMessages,
      countTokens,
      options.extraPrompts,
      options.sessionNamespace,
    );
  }

  const stillOverLimit = currentTokens > limitTokens;
  const notice = buildContextLimitNotice_ACU({
    sourceLabel: options.sourceLabel,
    beforeTokens,
    afterTokens: currentTokens,
    limitTokens,
    droppedCount: droppedKeys.size,
    droppedByTier,
    stillOverLimit,
  });
  logWarn_ACU(`[上下文限制] ${notice}（预设=${options.presetName || '当前配置'}）`);
  try {
    if (options.notify) options.notify(notice);
    else showUiSurfaceToast_ACU({ kind: 'warning', text: notice });
  } catch {
    // UI 提示异常不能阻断请求发送
  }

  return {
    messages: currentMessages,
    triggered: true,
    beforeTokens,
    afterTokens: currentTokens,
    limitTokens,
    droppedKeys: [...droppedKeys],
    droppedCount: droppedKeys.size,
    droppedByTier,
    stillOverLimit,
  };
}
