/**
 * domain/vector/keyword-generation.ts — Crossfire keyword generation pipeline
 * restored from baseline `d681465c` (`generateKeywords_ACU`).
 *
 * Pure helpers plus one orchestrated helper whose AI call is injected as a
 * callback, so `VectorDomainService` can resolve the configured API preset
 * (by id or name) through the Wave 1 AI gateway without this module knowing
 * about settings internals. Zero global mutable state.
 */

import { NOOP_LOGGER, type Logger } from '../../core/contracts';
import type { AiChatMessage } from '../contracts';
import type { VectorKeywordPromptSegment } from './vector-config';

export interface KeywordChatMessageLike {
  readonly is_user?: boolean;
  readonly mes?: string;
}

/**
 * Builds the recent-conversation context block exactly like baseline
 * `buildRecentContext_ACU`: last `pairCount * 2 + 2` messages (min 2),
 * HTML tags stripped, rendered as `用户: ...` / `AI: ...` lines.
 */
export function buildRecentContextFromChat(
  messages: readonly KeywordChatMessageLike[],
  pairCount: number,
): string {
  if (!Array.isArray(messages) || messages.length === 0) return '';
  const safePairs = Number.isFinite(pairCount) ? Math.max(1, Math.floor(pairCount)) : 1;
  const limit = Math.max(2, Math.min(messages.length, safePairs * 2 + 2));
  return messages
    .slice(Math.max(0, messages.length - limit))
    .map(message => {
      const role = message?.is_user === true ? '用户' : 'AI';
      const text = String(message?.mes ?? '').replace(/<[^>]+>/g, '').trim();
      return text ? `${role}: ${text}` : '';
    })
    .filter(Boolean)
    .join('\n');
}

/**
 * Renders prompt segments with `$RECENT_CONTEXT` / `$USER_INPUT` substitution
 * (baseline `renderKeywordPromptMessages_ACU`). Invalid roles fall back to
 * `user` like the baseline; empty segments are dropped.
 */
export function renderKeywordPromptMessages(
  segments: readonly VectorKeywordPromptSegment[],
  variables: { readonly recentContext: string; readonly userInput: string },
): AiChatMessage[] {
  const allowed: ReadonlySet<string> = new Set(['system', 'assistant', 'user']);
  return (Array.isArray(segments) ? segments : [])
    .map(segment => {
      const roleText = String(segment?.role ?? '').trim().toLowerCase();
      const role = (allowed.has(roleText) ? roleText : 'user') as AiChatMessage['role'];
      const content = String(segment?.content ?? '')
        .trim()
        .replace(/\$RECENT_CONTEXT/g, variables.recentContext)
        .replace(/\$USER_INPUT/g, variables.userInput);
      return { role, content };
    })
    .filter(segment => segment.content.length > 0);
}

function extractTaggedContent(text: string, tagName: string): string {
  const pattern = new RegExp(`<${tagName}[^>]*>([\\s\\S]*?)</${tagName}>`, 'i');
  const match = String(text ?? '').match(pattern);
  return match?.[1] ? String(match[1]).trim() : '';
}

function stripThinkingBlocks(text: string): string {
  return String(text ?? '')
    .replace(/<thinking[^>]*>[\s\S]*?<\/thinking>/gi, '')
    .replace(/<thought[^>]*>[\s\S]*?<\/thought>/gi, '')
    .replace(/<think(?![a-z])[^>]*>[\s\S]*?<\/think(?![a-z])>/gi, '')
    .replace(/<\/?(?:thinking|thought|think(?![a-z]))[^>]*>/gi, '')
    .trim();
}

/**
 * Parses AI reply keywords (baseline `parseKeywords_ACU`): prefers the
 * `<keywords>...</keywords>` block, falls back to a `关键词：` prefix,
 * splits on Chinese/ASCII separators, dedupes, caps at 24.
 */
export function parseKeywordsFromAiReply(text: string): string[] {
  const normalized = String(text ?? '').trim();
  let keywordContent = extractTaggedContent(normalized, 'keywords');
  if (!keywordContent) {
    const stripped = stripThinkingBlocks(normalized);
    const fallbackMatch = stripped.match(/关键词[：:]\s*([\s\S]+?)$/i);
    if (fallbackMatch?.[1]) {
      keywordContent = fallbackMatch[1].trim();
    }
  }
  if (!keywordContent) return [];
  const seen = new Set<string>();
  const keywords: string[] = [];
  for (const rawItem of keywordContent.replace(/<[^>]+>/g, '').split(/[，,、\n;；|]/g)) {
    const item = rawItem.replace(/^[-*\d.、\s]+/, '').trim();
    if (!item || seen.has(item)) continue;
    seen.add(item);
    keywords.push(item);
    if (keywords.length >= 24) break;
  }
  return keywords;
}

/**
 * Baseline query composition: `[userInput, keywords.join('，')]` joined with
 * `\n关键词：`. With no keywords this is exactly the raw user input.
 */
export function buildKeywordsQueryText(userInput: string, keywords: readonly string[]): string {
  const cleaned = keywords.map(k => String(k ?? '').trim()).filter(Boolean);
  return [String(userInput ?? '').trim(), cleaned.join('，')].filter(Boolean).join('\n关键词：');
}

export interface GenerateCrossfireKeywordsOptions {
  readonly enabled: boolean;
  readonly promptGroup: readonly VectorKeywordPromptSegment[];
  readonly maxAttempts: number;
  readonly userInput: string;
  readonly recentContext: string;
  /** Resolves `presetRef` (api preset id or name, possibly empty) and returns reply text. */
  readonly callPreset: (messages: readonly AiChatMessage[], presetRef: string, signal?: AbortSignal) => Promise<string>;
  readonly presetRef?: string;
  readonly signal?: AbortSignal;
  readonly logger?: Logger;
}

/**
 * Baseline `generateKeywords_ACU` orchestration: disabled -> `[]` with no AI
 * call; empty rendered prompt -> `[]`; otherwise up to `maxAttempts` calls,
 * first reply yielding keywords wins; failures are logged and degrade to
 * `[]` (callers fall back to the raw user input, never blocking generation).
 */
export async function generateCrossfireKeywords(options: GenerateCrossfireKeywordsOptions): Promise<string[]> {
  if (options.enabled !== true) return [];
  const logger = options.logger ?? NOOP_LOGGER;
  const userInput = String(options.userInput ?? '').trim();
  if (!userInput) return [];
  const messages = renderKeywordPromptMessages(options.promptGroup, {
    recentContext: String(options.recentContext ?? ''),
    userInput,
  });
  if (messages.length === 0) return [];
  const attempts = Math.max(1, Math.floor(Number(options.maxAttempts) || 1));
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    if (options.signal?.aborted) return [];
    try {
      const reply = await options.callPreset(messages, String(options.presetRef ?? ''), options.signal);
      const keywords = parseKeywordsFromAiReply(reply ?? '');
      if (keywords.length > 0) return keywords;
      logger.warn(`[VectorDomain] keyword generation attempt ${attempt}/${attempts} returned no <keywords>`);
    } catch (error) {
      if (options.signal?.aborted || (error instanceof Error && error.name === 'AbortError')) {
        return [];
      }
      const message = error instanceof Error ? error.message : String(error);
      logger.warn(`[VectorDomain] keyword generation failed ${attempt}/${attempts}:`, message);
    }
  }
  return [];
}
