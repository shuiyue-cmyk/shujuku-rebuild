/**
 * domain/ai/token-trimmer.ts — Lightweight CJK-aware token estimation and
 * context-limit message trimming.
 *
 * Semantics restored from `d681465c` (`context-limit-trimmer.ts`): when a preset
 * `contextLimitTokens` is exceeded, trimmable content is shed FIRST; conversation
 * messages are only a fallback and the output reserve may never consume the whole
 * budget (the legacy default `maxTokens: 60000` against `contextLimitTokens: 32768`
 * used to collapse the budget to 0 and keep only the last message).
 *
 * Pure functions only. Zero global mutable state.
 */

import type { AiChatMessage } from '../contracts';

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
export function estimateTextTokens(text: string): number {
  if (!text) return 0;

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
 */
export function estimateMessagesTokens(messages: readonly AiChatMessage[]): number {
  if (messages.length === 0) return 0;

  let total = REPLY_PRIMING_TOKENS;
  for (const message of messages) {
    total += MESSAGE_FRAMING_TOKENS + estimateTextTokens(message.content);
  }
  return total;
}

function messageTokens(message: AiChatMessage): number {
  return MESSAGE_FRAMING_TOKENS + estimateTextTokens(message.content);
}

/**
 * Effective input budget for a context limit. The output reserve is capped at
 * half the limit so `contextLimitTokens < maxTokens` can never zero the budget:
 * at least half of the limit always remains available for input.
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

export interface TrimMessagesOptions {
  /** Estimated tokens already committed to tool definitions; deducted from the budget. */
  readonly toolsTokens?: number;
}

/**
 * Trims messages to a context limit with legacy-aligned priorities:
 * 1. Marked trimmable segments (`<!-- trimmable -->...<!-- /trimmable -->` /
 *    `<trimmable>...</trimmable>`) are stripped largest-first, preserving the
 *    surrounding task text.
 * 2. Whole messages flagged `trimmable` (worldbook blobs) are dropped next.
 * 3. Only then are oldest history messages shed, preserving the leading system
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
  if (estimateMessagesTokens(working) <= budget) {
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
    if (estimateMessagesTokens(working) <= budget) {
      return working;
    }
  }

  // Stage 2: drop whole messages flagged trimmable, largest first.
  for (;;) {
    let bestIndex = -1;
    let bestTokens = 0;
    for (let i = 0; i < working.length; i += 1) {
      const msg = working[i];
      if (!msg || msg.trimmable !== true) continue;
      const tokens = messageTokens(msg);
      if (tokens > bestTokens) {
        bestTokens = tokens;
        bestIndex = i;
      }
    }
    if (bestIndex < 0) break;
    working.splice(bestIndex, 1);
    if (working.length === 0 || estimateMessagesTokens(working) <= budget) {
      return working;
    }
  }

  // Stage 3: shed oldest history, preserving leading system + first task + tail.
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
    usedTokens += messageTokens(msg);
  }

  // Protect the first non-system (task) message when it fits with the tail;
  // a first message that alone cannot fit is treated as history.
  const first = rest[0];
  const last = rest[rest.length - 1];
  let protectedFirst: AiChatMessage | undefined;
  if (first) {
    const tailTokens = last && last !== first ? messageTokens(last) : 0;
    if (rest.length === 1 || usedTokens + messageTokens(first) + tailTokens <= budget) {
      protectedFirst = first;
      usedTokens += messageTokens(first);
    }
  }

  const pool = protectedFirst ? rest.slice(1) : rest;
  const keptReversed: AiChatMessage[] = [];
  for (let i = pool.length - 1; i >= 0; i -= 1) {
    const msg = pool[i];
    if (!msg) continue;
    const tokens = messageTokens(msg);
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
