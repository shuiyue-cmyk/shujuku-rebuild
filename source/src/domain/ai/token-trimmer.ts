/**
 * domain/ai/token-trimmer.ts — Lightweight CJK-aware token estimation and
 * context-limit message trimming.
 *
 * Pure functions only. Zero global mutable state.
 */

import type { AiChatMessage } from '../contracts';

const CJK_CHAR_PATTERN =
  /[\u3000-\u303F\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF\uFF00-\uFFEF]/;

const MESSAGE_FRAMING_TOKENS = 4;
const REPLY_PRIMING_TOKENS = 2;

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

/**
 * Trims oldest non-system messages when estimated tokens exceed the available budget
 * (`contextLimitTokens - reserveOutputTokens`), preserving leading contiguous `system`
 * messages and the most recent conversational turns.
 */
export function trimMessagesToContextLimit(
  messages: readonly AiChatMessage[],
  contextLimitTokens: number,
  reserveOutputTokens = 0,
): AiChatMessage[] {
  if (
    !Number.isFinite(contextLimitTokens) ||
    contextLimitTokens <= 0 ||
    messages.length === 0
  ) {
    return [...messages];
  }

  const reserve = Number.isFinite(reserveOutputTokens) && reserveOutputTokens > 0
    ? Math.floor(reserveOutputTokens)
    : 0;
  const budget = Math.max(0, Math.floor(contextLimitTokens) - reserve);

  if (estimateMessagesTokens(messages) <= budget) {
    return [...messages];
  }

  let leadingSystemEnd = 0;
  while (leadingSystemEnd < messages.length) {
    const msg = messages[leadingSystemEnd];
    if (!msg || msg.role !== 'system') break;
    leadingSystemEnd += 1;
  }

  const leadingSystem = messages.slice(0, leadingSystemEnd);
  const rest = messages.slice(leadingSystemEnd);

  if (rest.length === 0) {
    return [...leadingSystem];
  }

  let usedTokens = REPLY_PRIMING_TOKENS;
  for (const msg of leadingSystem) {
    usedTokens += MESSAGE_FRAMING_TOKENS + estimateTextTokens(msg.content);
  }

  const keptReversed: AiChatMessage[] = [];
  for (let i = rest.length - 1; i >= 0; i -= 1) {
    const msg = rest[i];
    if (!msg) continue;
    const msgTokens = MESSAGE_FRAMING_TOKENS + estimateTextTokens(msg.content);
    if (usedTokens + msgTokens > budget) {
      break;
    }
    keptReversed.push(msg);
    usedTokens += msgTokens;
  }

  // Never drop every conversational message if at least one exists.
  if (keptReversed.length === 0) {
    const last = rest[rest.length - 1];
    if (last) {
      keptReversed.push(last);
    }
  }

  keptReversed.reverse();
  return [...leadingSystem, ...keptReversed];
}
