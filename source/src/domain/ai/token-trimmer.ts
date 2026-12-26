/**
 * domain/ai/token-trimmer.ts — Lightweight CJK-aware token estimation and
 * context-limit message trimming.
 *
 * Semantics restored from `d681465c` (`context-limit-trimmer.ts`): when a preset
 * `contextLimitTokens` is exceeded, trimmable content is shed FIRST — the 5-tier
 * worldbook priority random minimal reduction (`agent_skill` → extra greenlight
 * → main greenlight → extra bluelight → main bluelight) when structured tier
 * metadata is provided, otherwise `trimmable` blocks; conversation messages are
 * only a fallback and the output reserve may never consume the whole budget
 * (the legacy default `maxTokens: 60000` against `contextLimitTokens: 32768`
 * used to collapse the budget to 0 and keep only the last message).
 *
 * Pure functions only. Zero global mutable state.
 */

import type { AiChatMessage, WorldbookTrimTier } from '../contracts';

const CJK_CHAR_PATTERN =
  /[\u3000-\u303F\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF\uFF00-\uFFEF]/;

const MESSAGE_FRAMING_TOKENS = 4;
const REPLY_PRIMING_TOKENS = 2;

const TRIMMABLE_SEGMENT_PATTERN =
  /<!--\s*trimmable\s*-->[\s\S]*?<!--\s*\/trimmable\s*-->|<trimmable>[\s\S]*?<\/trimmable>/gi;

/**
 * Estimates token count for arbitrary text using a fast CJK-aware heuristic.
 * CJK ideographs/kana/hangul/fullwidth symbols count ~1.5 tokens each; other
 * characters count ~0.25 tokens each (4 chars ≈ 1 token).
 */
/** Optional host tokenizer callback (AI-15): returns the token count for a text. */
export type CountTokensFn = (text: string) => number;

function runHostCounter(text: string, countTokens: CountTokensFn | undefined): number | undefined {
  if (!countTokens) return undefined;
  try {
    const value = Number(countTokens(text));
    return Number.isFinite(value) && value >= 0 ? Math.ceil(value) : undefined;
  } catch {
    return undefined;
  }
}

export function estimateTextTokens(text: string, countTokens?: CountTokensFn): number {
  if (!text) return 0;

  const hosted = runHostCounter(text, countTokens);
  if (hosted !== undefined) {
    return hosted;
  }

  let cjkCount = 0;
  let otherCount = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text.charAt(i);
    if (CJK_CHAR_PATTERN.test(ch)) {
      cjkCount += 1;
    } else {
      otherCount += 1;
    }
  }

  return Math.max(1, Math.ceil(cjkCount * 1.5 + otherCount * 0.25));
}

/**
 * Estimates total token count for a chat message list including per-message framing.
 * When a host tokenizer callback is provided it measures every message text.
 */
export function estimateMessagesTokens(
  messages: readonly AiChatMessage[],
  countTokens?: CountTokensFn,
): number {
  if (messages.length === 0) return 0;

  let total = REPLY_PRIMING_TOKENS;
  for (const message of messages) {
    total += MESSAGE_FRAMING_TOKENS + estimateTextTokens(message.content, countTokens);
  }
  return total;
}

function messageTokens(message: AiChatMessage, countTokens?: CountTokensFn): number {
  return MESSAGE_FRAMING_TOKENS + estimateTextTokens(message.content, countTokens);
}

/**
 * Effective input budget for a context limit (AI-15 safe output reservation).
 *
 * Legacy `d681465c` compared the prompt directly against `contextLimitTokens`
 * with NO output-reserve subtraction. Safe reservation therefore must never
 * halve the budget merely because the preset default `maxTokens` (60000)
 * exceeds the limit: when the requested output reserve meets or exceeds the
 * whole limit, the reserve is ignored and the full limit remains the input
 * budget (`limit=32768, maxTokens=60000` → budget 32768, not 16384). Only a
 * genuine sub-limit reserve is subtracted, still capped at half the limit so
 * the budget can never collapse to zero.
 */
export function effectiveContextBudgetTokens(
  contextLimitTokens: number,
  reserveOutputTokens = 0,
): number {
  if (!Number.isFinite(contextLimitTokens) || contextLimitTokens <= 0) {
    return 0;
  }
  const limit = Math.floor(contextLimitTokens);
  const rawReserve =
    Number.isFinite(reserveOutputTokens) && reserveOutputTokens > 0 ? Math.floor(reserveOutputTokens) : 0;
  if (rawReserve >= limit) {
    return limit;
  }
  const reserve = Math.min(rawReserve, Math.floor(limit * 0.5));
  return Math.max(1, limit - reserve);
}

/** Strips the single largest marked trimmable segment; returns null when none remain. */
function stripLargestTrimmableSegment(content: string): string | null {
  let best: { index: number; length: number } | null = null;
  for (const match of content.matchAll(TRIMMABLE_SEGMENT_PATTERN)) {
    const length = match[0].length;
    if (!best || length > best.length) {
      best = { index: match.index ?? 0, length };
    }
  }
  if (!best) return null;
  return `${content.slice(0, best.index)}${content.slice(best.index + best.length)}`;
}

// ─── 5-tier worldbook priority trimming (legacy `d681465c` semantics) ───────

/**
 * Worldbook trim tiers in drop order (least valuable first):
 * `agent_skill` (agent-greenlit entries) → extra greenlight → main-book
 * greenlight → extra bluelight (constant) → main-book bluelight (constant,
 * dropped last). Mirrors legacy `ContextTrimTier_ACU`.
 */
export type ContextTrimTier = WorldbookTrimTier;

export const CONTEXT_TRIM_TIER_ORDER: readonly ContextTrimTier[] = [
  'agent_skill',
  'additional_green',
  'primary_green',
  'additional_blue',
  'primary_blue',
];

export const CONTEXT_TRIM_TIER_LABELS: Readonly<Record<ContextTrimTier, string>> = {
  agent_skill: 'Agent Skill',
  additional_green: '附加绿灯',
  primary_green: '主书绿灯',
  additional_blue: '附加蓝灯',
  primary_blue: '主书蓝灯',
};

const CONTEXT_TRIM_TIER_SET: ReadonlySet<string> = new Set(CONTEXT_TRIM_TIER_ORDER);

function isContextTrimTier(value: unknown): value is ContextTrimTier {
  return typeof value === 'string' && CONTEXT_TRIM_TIER_SET.has(value);
}

export interface TierTrimItem {
  readonly id: string;
  readonly tokens: number;
}

/**
 * A chat message carrying structured worldbook tier metadata at runtime
 * (`worldbookTier`, or the legacy alias field `trimTier`). The canonical
 * typed path is `TrimMessagesOptions.worldbookTiers`; runtime fields are
 * honored for callers that tag rendered worldbook messages directly.
 */
export interface AiChatMessageWithWorldbookTier extends AiChatMessage {
  readonly worldbookTier?: ContextTrimTier;
  readonly trimTier?: ContextTrimTier;
}

function readRuntimeWorldbookTier(message: AiChatMessage): ContextTrimTier | undefined {
  const record = message as unknown as Record<string, unknown>;
  const primary = record['worldbookTier'];
  if (isContextTrimTier(primary)) return primary;
  const alias = record['trimTier'];
  return isContextTrimTier(alias) ? alias : undefined;
}

function pickRandomIndex(length: number, rng: () => number): number {
  if (length <= 1) return 0;
  const raw = Number(rng());
  const clamped = Number.isFinite(raw) ? Math.min(0.999999999999, Math.max(0, raw)) : 0;
  return Math.floor(clamped * length);
}

/**
 * Within one tier, picks the FEWEST entries whose combined tokens reach
 * `neededTokens`, choosing randomly among minimal combinations (legacy
 * `selectMinimalRandomDropsForTier_ACU`). If the whole tier cannot reach
 * `neededTokens`, every positive-token item is returned.
 */
export function selectMinimalRandomDropsForTier(
  items: readonly TierTrimItem[],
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
    const chosen = singles[pickRandomIndex(singles.length, rng)];
    return chosen ? [chosen.id] : [];
  }

  if (kMin === 2) {
    const asc = [...positive].sort((a, b) => a.tokens - b.tokens);
    const n = asc.length;
    const minPartner = new Array<number>(n).fill(n);
    let right = n - 1;
    let totalPairs = 0;
    for (let i = 0; i < n - 1; i += 1) {
      const current = asc[i];
      if (!current) continue;
      while (right > i + 1) {
        const partner = asc[right - 1];
        if (!partner || current.tokens + partner.tokens < neededTokens) break;
        right -= 1;
      }
      const startJ = Math.max(i + 1, right);
      const startItem = asc[startJ];
      if (startItem && current.tokens + startItem.tokens >= neededTokens) {
        minPartner[i] = startJ;
        totalPairs += n - startJ;
      }
    }
    if (totalPairs > 0) {
      let targetRank = pickRandomIndex(totalPairs, rng);
      for (let i = 0; i < n - 1; i += 1) {
        const minPartnerValue = minPartner[i] ?? n;
        const count = minPartnerValue < n ? n - minPartnerValue : 0;
        if (targetRank < count) {
          const j = minPartnerValue + targetRank;
          const first = asc[i];
          const second = asc[j];
          if (first && second) return [first.id, second.id];
          break;
        }
        targetRank -= count;
      }
    }
    const first = desc[0];
    const second = desc[1];
    return first && second ? [first.id, second.id] : [];
  }

  const pool = [...desc];
  const picked: string[] = [];
  let remainingNeeded = neededTokens;
  for (let slotsLeft = kMin; slotsLeft > 0; slotsLeft -= 1) {
    const extraNeeded = slotsLeft - 1;
    let topOthers = 0;
    for (let idx = 0; idx < extraNeeded; idx += 1) {
      topOthers += pool[idx]?.tokens ?? 0;
    }
    const feasibleIndices: number[] = [];
    for (let idx = 0; idx < pool.length; idx += 1) {
      const candidateTokens = pool[Math.max(idx, extraNeeded)]?.tokens ?? 0;
      if (topOthers + candidateTokens >= remainingNeeded) {
        feasibleIndices.push(idx);
      }
    }
    const chosenPos = feasibleIndices.length > 0
      ? feasibleIndices[pickRandomIndex(feasibleIndices.length, rng)] ?? 0
      : 0;
    const chosen = pool[chosenPos];
    if (!chosen) break;
    pool.splice(chosenPos, 1);
    picked.push(chosen.id);
    remainingNeeded = Math.max(0, remainingNeeded - chosen.tokens);
  }
  return picked;
}

function isRecordValue(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function normalizeBookNameForMatch(value: unknown): string {
  return String(value ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
}

/** Stable identity of a worldbook entry for trim bookkeeping (`book\0uid`). */
export function getWorldbookEntryTrimKey(entry: unknown): string {
  if (!isRecordValue(entry)) return '\u0000';
  const bookName = String(entry['bookName'] ?? entry['book'] ?? '').trim();
  const uid = String(entry['uid'] ?? '').trim();
  return `${bookName}\u0000${uid}`;
}

/**
 * Classifies a worldbook entry into its trim tier (legacy
 * `classifyWorldbookEntryForTrim_ACU`): agent-greenlit entries first, then
 * primary-book vs additional-book × constant (blue) vs keyword (green).
 * Database-generated entries are never trimmable (`null`).
 */
export function classifyWorldbookEntryForTrim(
  entry: unknown,
  primaryBookName: string | null | undefined,
  agentGreenlightKeys: ReadonlySet<string>,
): ContextTrimTier | null {
  if (!isRecordValue(entry)) return null;
  if (entry['isDatabaseGenerated'] === true || entry['databaseGenerated'] === true) return null;
  const key = getWorldbookEntryTrimKey(entry);
  if (agentGreenlightKeys.has(key)) return 'agent_skill';
  const primaryNorm = normalizeBookNameForMatch(primaryBookName ?? '');
  const entryBookNorm = normalizeBookNameForMatch(entry['bookName'] ?? entry['book'] ?? '');
  const isPrimary = primaryNorm.length > 0 && entryBookNorm === primaryNorm;
  const isConstant = String(entry['type'] ?? '').trim().toLowerCase() === 'constant';
  if (isPrimary) return isConstant ? 'primary_blue' : 'primary_green';
  return isConstant ? 'additional_blue' : 'additional_green';
}

// Legacy `_ACU`-suffixed aliases (deterministic constants/functions, not state).
export type ContextTrimTier_ACU = ContextTrimTier;
export const CONTEXT_TRIM_TIER_ORDER_ACU: readonly ContextTrimTier[] = CONTEXT_TRIM_TIER_ORDER;
export const CONTEXT_TRIM_TIER_LABELS_ACU: Readonly<Record<ContextTrimTier, string>> = CONTEXT_TRIM_TIER_LABELS;
export const selectMinimalRandomDropsForTier_ACU = selectMinimalRandomDropsForTier;
export const classifyWorldbookEntryForTrim_ACU = classifyWorldbookEntryForTrim;
export const getWorldbookEntryTrimKey_ACU = getWorldbookEntryTrimKey;

export interface TrimMessagesOptions {
  /** Estimated tokens already committed to tool definitions; deducted from the budget. */
  readonly toolsTokens?: number;
  /**
   * Structured worldbook tier metadata. Either a map from ORIGINAL message
   * index to tier, or a parallel array indexed the same way. When present
   * for any message, whole tiered messages are shed tier-by-tier
   * (`agent_skill` first … `primary_blue` last) with minimal random drops
   * per tier before the `trimmable`-flag fallback runs. Runtime
   * `worldbookTier`/`trimTier` fields on messages are honored too; the
   * explicit option wins over runtime fields.
   */
  readonly worldbookTiers?:
    | ReadonlyMap<number, ContextTrimTier>
    | readonly (ContextTrimTier | undefined | null)[];
  /** Random source for minimal-drop selection within a tier. Default `Math.random`. */
  readonly rng?: () => number;
  /** Optional host tokenizer callback; when provided it replaces the heuristic estimator (AI-15). */
  readonly countTokens?: CountTokensFn;
}

/**
 * Trims messages to a context limit with legacy-aligned priorities:
 * 1. Marked trimmable segments (`<!-- trimmable -->...<!-- /trimmable -->` /
 *    `<trimmable>...</trimmable>`) are stripped largest-first, preserving the
 *    surrounding task text.
 * 2. When structured worldbook tier metadata is provided (options
 *    `worldbookTiers` or runtime `worldbookTier`/`trimTier` fields), whole
 *    tiered messages are shed tier-by-tier in `CONTEXT_TRIM_TIER_ORDER`
 *    (`agent_skill` → extra greenlight → main greenlight → extra bluelight
 *    → main bluelight), dropping the fewest messages that reach the needed
 *    reduction (random among minimal combinations). Without tier metadata
 *    this stage is skipped entirely.
 * 3. Whole messages flagged `trimmable` (worldbook blobs) are dropped next,
 *    largest first.
 * 4. Only then are oldest history messages shed, preserving the leading system
 *    block, the first task message when it fits alongside the tail, and the
 *    most recent turns. If nothing can fit, the leading system block plus the
 *    first/last messages are sent as-is (legacy "send anyway" semantics)
 *    instead of silently discarding the task.
 */
export function trimMessagesToContextLimit(
  messages: readonly AiChatMessage[],
  contextLimitTokens: number,
  reserveOutputTokens = 0,
  options?: TrimMessagesOptions,
): AiChatMessage[] {
  if (
    !Number.isFinite(contextLimitTokens) ||
    contextLimitTokens <= 0 ||
    messages.length === 0
  ) {
    return [...messages];
  }

  let budget = effectiveContextBudgetTokens(contextLimitTokens, reserveOutputTokens);
  const rawToolsTokens = options?.toolsTokens;
  const toolsTokens =
    typeof rawToolsTokens === 'number' && Number.isFinite(rawToolsTokens) && rawToolsTokens > 0
      ? Math.floor(rawToolsTokens)
      : 0;
  if (toolsTokens > 0) {
    const floor = Math.max(1, Math.floor(Math.floor(contextLimitTokens) * 0.25));
    budget = Math.max(floor, budget - toolsTokens);
  }

  let working: AiChatMessage[] = messages.map(m => ({ ...m }));
  // Original-index alignment for tier metadata (stage 2 below splices both).
  const origIndices: number[] = messages.map((_m, index) => index);
  const tierByOriginalIndex: readonly (ContextTrimTier | undefined)[] = messages.map((message, index) => {
    const fromOptions = options?.worldbookTiers;
    if (fromOptions instanceof Map) {
      const mapped = fromOptions.get(index);
      if (isContextTrimTier(mapped)) return mapped;
    } else if (Array.isArray(fromOptions)) {
      const mapped = fromOptions[index];
      if (isContextTrimTier(mapped)) return mapped;
    }
    return readRuntimeWorldbookTier(message);
  });
  const rng = options?.rng ?? Math.random;
  const countTokens = options?.countTokens;
  const measure = (msgs: readonly AiChatMessage[]): number => estimateMessagesTokens(msgs, countTokens);
  if (measure(working) <= budget) {
    return working;
  }

  // Stage 1: strip inline marked-trimmable segments, largest first.
  for (;;) {
    let bestIndex = -1;
    let bestLength = 0;
    let bestStripped: string | null = null;
    for (let i = 0; i < working.length; i += 1) {
      const msg = working[i];
      if (!msg) continue;
      const stripped = stripLargestTrimmableSegment(msg.content);
      if (stripped !== null && stripped.length < msg.content.length) {
        const saved = msg.content.length - stripped.length;
        if (saved > bestLength) {
          bestLength = saved;
          bestIndex = i;
          bestStripped = stripped;
        }
      }
    }
    if (bestIndex < 0 || bestStripped === null) break;
    const target = working[bestIndex];
    if (!target) break;
    working[bestIndex] = { ...target, content: bestStripped };
    if (measure(working) <= budget) {
      return working;
    }
  }

  // Stage 2: 5-tier worldbook trimming when structured tier metadata exists.
  // Per tier (drop order), shed the fewest messages that cover the remaining
  // overage, randomly chosen among minimal combinations (legacy semantics).
  if (tierByOriginalIndex.some(tier => tier !== undefined)) {
    for (const tier of CONTEXT_TRIM_TIER_ORDER) {
      if (measure(working) <= budget) {
        return working;
      }
      const items: TierTrimItem[] = [];
      for (let position = 0; position < working.length; position += 1) {
        const originalIndex = origIndices[position];
        if (originalIndex === undefined || tierByOriginalIndex[originalIndex] !== tier) continue;
        const msg = working[position];
        if (!msg) continue;
        const tokens = messageTokens(msg, countTokens);
        if (tokens > 0) items.push({ id: String(position), tokens });
      }
      if (items.length === 0) continue;
      const needed = measure(working) - budget;
      if (needed <= 0) return working;
      const picked = selectMinimalRandomDropsForTier(items, needed, rng);
      const dropPositions = picked
        .map(id => Number(id))
        .filter(position => Number.isInteger(position) && position >= 0 && position < working.length)
        .sort((a, b) => b - a);
      for (const position of dropPositions) {
        working.splice(position, 1);
        origIndices.splice(position, 1);
      }
      if (working.length === 0 || measure(working) <= budget) {
        return working;
      }
    }
  }

  // Stage 3: drop whole messages flagged trimmable, largest first.
  for (;;) {
    let bestIndex = -1;
    let bestTokens = 0;
    for (let i = 0; i < working.length; i += 1) {
      const msg = working[i];
      if (!msg || msg.trimmable !== true) continue;
      const tokens = messageTokens(msg, countTokens);
      if (tokens > bestTokens) {
        bestTokens = tokens;
        bestIndex = i;
      }
    }
    if (bestIndex < 0) break;
    working.splice(bestIndex, 1);
    origIndices.splice(bestIndex, 1);
    if (working.length === 0 || measure(working) <= budget) {
      return working;
    }
  }

  // Stage 4: shed oldest history, preserving leading system + first task + tail.
  let leadingSystemEnd = 0;
  while (leadingSystemEnd < working.length) {
    const msg = working[leadingSystemEnd];
    if (!msg || msg.role !== 'system') break;
    leadingSystemEnd += 1;
  }

  const leadingSystem = working.slice(0, leadingSystemEnd);
  const rest = working.slice(leadingSystemEnd);
  if (rest.length === 0) {
    return [...leadingSystem];
  }

  let usedTokens = REPLY_PRIMING_TOKENS;
  for (const msg of leadingSystem) {
    usedTokens += messageTokens(msg, countTokens);
  }

  // Protect the first non-system (task) message when it fits with the tail;
  // a first message that alone cannot fit is treated as history.
  const first = rest[0];
  const last = rest[rest.length - 1];
  let protectedFirst: AiChatMessage | undefined;
  if (first) {
    const tailTokens = last && last !== first ? messageTokens(last, countTokens) : 0;
    if (rest.length === 1 || usedTokens + messageTokens(first, countTokens) + tailTokens <= budget) {
      protectedFirst = first;
      usedTokens += messageTokens(first, countTokens);
    }
  }

  const pool = protectedFirst ? rest.slice(1) : rest;
  const keptReversed: AiChatMessage[] = [];
  for (let i = pool.length - 1; i >= 0; i -= 1) {
    const msg = pool[i];
    if (!msg) continue;
    const tokens = messageTokens(msg, countTokens);
    if (usedTokens + tokens > budget) {
      break;
    }
    keptReversed.push(msg);
    usedTokens += tokens;
  }

  // Never drop every conversational message when one exists: keep the last
  // message even when it alone exceeds the budget (send-as-is semantics).
  if (keptReversed.length === 0 && !protectedFirst) {
    const fallback = pool[pool.length - 1];
    if (fallback) {
      keptReversed.push(fallback);
    }
  }

  keptReversed.reverse();
  return [...leadingSystem, ...(protectedFirst ? [protectedFirst] : []), ...keptReversed];
}
